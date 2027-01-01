import { getCacheStore, memoryCacheStore, setCacheStore } from "../batteries/cache";
import { errorTaker } from "../core/log-error";
import { scheduleDetached } from "../core/request-scope";
import { writeErr } from "../core/terminal";
import type { TestClient } from "./test-helpers";

export interface VisitorLeak {
  /** The address that showed it. */
  page: string;
  /** Who saw it. */
  seenBy: "signed-out visitor" | "first visitor";
  /** Words that came from another visitor's page. */
  words: string[];
}

export interface VisitorCheck {
  leaks: VisitorLeak[];
  /** Pages that could not be compared, or not between the two visitors, with the reason. */
  skipped: { page: string; reason: string; status?: number }[];
}

type Words = Set<string>;
/** The words one visitor was shown, by page. */
type Visit = Map<string, Words>;
type Observer = { client: TestClient; name: VisitorLeak["seenBy"] };

const PAGE_TIMEOUT_MS = 10_000;
// Only a suspicious site is loaded again. By then a clock shows another millisecond, and then another second.
const CLOCK_TICKS_MS = [0, 5, 1100];
// Session libraries and hand-written code read these. Every value is unique, so seeing it on a page proves where it came from.
const COMMON_COOKIES = ["session", "session_id", "sid", "token", "auth", "user", "user_id", "username", "name", "who"];

/** `10`, `42s`, `2026` or `29T19`: clocks and counters change by themselves, so they never prove a leak. */
const isTimeOrCount = (word: string): boolean => /^\d{1,4}\p{L}{0,4}\d{0,2}$/u.test(word);

const splitWords = (text: string): string[] => text.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

/** Words such as "minutes", "ago" or "Tuesday", which appear on a page because time passed. */
function clockWords(locale: string): Words {
  const ago = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const agoDigits = new Intl.RelativeTimeFormat(locale);
  const units = ["second", "minute", "hour", "day", "week", "month", "year"] as const;
  const counts = [0, 1, 2, 3, 5, 11, 20];
  const relative = units.flatMap((unit) =>
    counts.flatMap((n) => [ago.format(-n, unit), ago.format(n, unit), agoDigits.format(-n, unit)]),
  );
  // One date in every month, which also covers every weekday and both halves of the day.
  const dates = Array.from({ length: 12 }, (_, month) => new Date(2026, month, 1 + month, month * 2));
  const styles = (["full", "medium"] as const).map(
    (dateStyle) => new Intl.DateTimeFormat(locale, { dateStyle, timeStyle: "short", hour12: true }),
  );
  return new Set(
    [...relative, ...styles.flatMap((style) => dates.map((date) => style.format(date)))].flatMap(splitWords),
  );
}

const clockWordsByLocale = new Map<string, Words>();

function clockWordsFor(html: string): Words {
  let locale = "en";
  new HTMLRewriter()
    .on("html", { element: (element) => void (locale = element.getAttribute("lang") || locale) })
    .transform(html);
  let words = clockWordsByLocale.get(locale);
  if (!words) {
    words = clockWords("en");
    try {
      words = words.union(clockWords(locale));
    } catch {
      // A `lang` that isn't a real language code has no clock words of its own.
    }
    clockWordsByLocale.set(locale, words);
  }
  return words;
}

const wordsIn = (text: string): Words =>
  new Set(splitWords(text).filter((word) => !isTimeOrCount(word))).difference(clockWordsFor(text));

const union = (visits: Iterable<Visit>): Words =>
  new Set([...visits].flatMap((visit) => [...visit.values()]).flatMap((words) => [...words]));

function madeUpVisitor(app: TestClient): TestClient {
  const id = "visitor" + Bun.randomUUIDv7("hex").slice(-12);
  return app.session({ cookies: Object.fromEntries(COMMON_COOKIES.map((name) => [name, id])) });
}

async function readPage(client: TestClient, page: string): Promise<{ status: number; words: Words }> {
  const response = await client.get(page);
  const { status } = response;
  if (status >= 500) {
    await response.body?.cancel();
    throw Object.assign(new Error(`answered ${status}`), { status });
  }
  return { status, words: wordsIn(`${response.headers.get("location") ?? ""} ${await response.text()}`) };
}

/** Prints each error once, with the pages it hit, because every page is loaded many times. */
class ErrorsOnce {
  private readonly found = new Map<string, { text: string; pages: Set<string> }>();
  private isPrinted = false;

  /** The same error can come from another page or with another label, so only the place that threw it counts of its stack. */
  add(page: string, text: string, description: string): void {
    if (this.isPrinted) return writeErr(text);
    const isFrame = (line = "") => /^\s+at /.test(line);
    const key = description
      .split("\n")
      .filter((line, i, lines) => !isFrame(line) || !isFrame(lines[i - 1]))
      .join("\n");
    const known = this.found.get(key);
    if (known) known.pages.add(page);
    else this.found.set(key, { text, pages: new Set([page]) });
  }

  print(): void {
    this.isPrinted = true;
    for (const { text, pages } of this.found.values()) writeErr(`${text}\n  On ${[...pages].join(", ")}`);
  }
}

class VisitorComparison {
  readonly leaks: VisitorLeak[] = [];
  readonly errors = new ErrorsOnce();
  /** Pages that failed, which nobody loads again. */
  readonly skipped = new Map<string, { reason: string; status?: number }>();
  /** Pages that one of the two visitors wasn't shown. A guest who is sent away is no reason not to compare those two. */
  readonly refused = new Map<string, { reason: string; status: number }>();

  constructor(
    private readonly pages: readonly string[],
    private readonly guest: TestClient,
  ) {}

  private async read(client: TestClient, page: string, visit: Visit): Promise<void> {
    if (this.skipped.has(page)) return;
    const timeout = Promise.withResolvers<never>();
    const timer = scheduleDetached(() => timeout.reject(new Error("took longer than 10 seconds")), PAGE_TIMEOUT_MS);
    try {
      const answer = errorTaker.run(
        (text, description) => this.errors.add(page, text, description),
        () => readPage(client, page),
      );
      const { status, words } = await Promise.race([answer, timeout.promise]);
      visit.set(page, words);
      if (status >= 300 && client !== this.guest) this.refused.set(page, { reason: `answered ${status}`, status });
    } catch (error) {
      const { message = String(error), status } = error as { message?: string; status?: number };
      this.skipped.set(page, { reason: message, status });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Loads every page as one visitor. */
  private async visit(client: TestClient): Promise<Visit> {
    const visit: Visit = new Map();
    await Promise.all(this.pages.map((page) => this.read(client, page, visit)));
    return visit;
  }

  /** Loads every page as both visitors at the same moment, for code that sets a variable, waits, and then reads it. */
  private async visitTogether(observer: TestClient, other: TestClient): Promise<[Visit, Visit]> {
    const visits: [Visit, Visit] = [new Map(), new Map()];
    for (const page of this.pages) {
      await Promise.all([this.read(observer, page, visits[0]), this.read(other, page, visits[1])]);
    }
    return visits;
  }

  /** Visits as `other`, then as the observer, and returns what the observer saw next to what `other` saw. */
  private async visitAfter(observer: TestClient, other: TestClient) {
    const otherVisits = [await this.visit(other)];
    // Shared pages saved during the first visit are dropped, so they are made again from what `other` left behind.
    setCacheStore(memoryCacheStore());
    otherVisits.push(await this.visit(other));
    const after = await this.visit(observer);
    const [together, otherTogether] = await this.visitTogether(observer, other);
    const shown: Visit = new Map(
      [...after].map(([page, words]) => [page, words.union(together.get(page) ?? new Set())]),
    );
    return { shown, otherWords: union([...otherVisits, otherTogether]) };
  }

  /** Reports what the observer is shown only because `other` came by. It must happen every time to count. */
  async compare(observer: Observer, other: TestClient): Promise<void> {
    const before: Visit[] = [];
    for (let i = 0; i < 2; i++) {
      setCacheStore(memoryCacheStore());
      before.push(await this.visit(observer.client));
    }
    const wordsBefore = union(before);

    let suspects: Visit | undefined;
    for (let round = 0; round < 3; round++) {
      if (round > 0) await Bun.sleep(CLOCK_TICKS_MS[round]!);
      const { shown, otherWords } = await this.visitAfter(observer.client, other);
      const found: Visit = new Map();
      for (const [page, words] of shown) {
        const leaked = words.intersection(otherWords).difference(wordsBefore);
        const again = suspects ? leaked.intersection(suspects.get(page) ?? new Set()) : leaked;
        if (again.size && !this.skipped.has(page)) found.set(page, again);
      }
      if (!found.size) return;
      suspects = found;
    }
    for (const [page, words] of suspects!) this.leaks.push({ page, seenBy: observer.name, words: [...words] });
  }
}

/**
 * Loads pages as several visitors and reports what one is shown because another came by, such as a name kept in a
 * module-level variable. Pass two clients from `app.signIn()` to check pages behind a sign-in. Without them it uses
 * made-up cookies, which a page that checks its session treats as signed out.
 *
 * It finds common mistakes and can't prove a site has none.
 */
export async function findVisitorLeaks(
  app: TestClient,
  pages: readonly string[],
  visitors: readonly [TestClient, TestClient] = [madeUpVisitor(app), madeUpVisitor(app)],
): Promise<VisitorCheck> {
  const guest = app.session();
  const comparison = new VisitorComparison(pages, guest);
  const siteStore = getCacheStore();
  try {
    const [first, second] = visitors;
    await comparison.compare({ client: guest, name: "signed-out visitor" }, first);
    await comparison.compare({ client: first, name: "first visitor" }, second);
  } finally {
    setCacheStore(siteStore);
    comparison.errors.print();
  }
  const skipped = new Map([...comparison.refused, ...comparison.skipped]);
  return { leaks: comparison.leaks, skipped: [...skipped].map(([page, why]) => ({ page, ...why })) };
}
