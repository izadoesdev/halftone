import {
  appendSetCookies,
  cookieNameOf,
  cookieText,
  type CookieOrigin,
  isInsecureDevCookie,
  cookieWritesSoFar,
  putBeforeJar,
  readCookieIn,
  repeatCookies,
  resolveCookieOptions,
  takeSetCookieHeaders,
} from "../core/cookies";
import { FOR_EVERYBODY, SENT_AGAIN, withoutFormSigns } from "../core/form-address";
import type { OnceStore } from "../core/atomic-store";
import { openJson, sealJson } from "../core/crypto";
import { withTimeout } from "../core/http-utils";
import { logError } from "../core/log-error";
import { queryOf } from "../core/query";
import { headersInPlaceOf } from "../core/redirect";
import { intervalDetached, type RequestScope } from "../core/request-scope";
import { isPromise, markInBrowser, visitorByAnswer } from "../core/visitor";
import { isFormNavigation } from "../routing/origin";
import { memoryOnceStore } from "./places";
import { onceInMain } from "./worker-sync";

/*
 * A form runs once, and only the browser that sent it gets its answer. The pattern is Stripe's Idempotency-Key: a key
 * that is claimed before the work. Here a press is every field of a form with its key, or with the browser when it has none.
 */

const REMEMBERED_MS = 600_000;
/** Whoever runs a form says every third of this time that it still does. */
const CLAIMED_MS = 60_000;
const WAITED_MS = 10_000;
/** How long the cookies and headers of an answer are kept. It never decides who somebody is. */
const ANSWER_KEPT_MS = 30_000;
/** Whoever clicks twice wants what the first click did. Later it can be a wanted second one, so the form asks. */
const DOUBLE_CLICK_MS = 1000;
/**
 * With this before its name, an answer is kept for a double click after the first one arrived, so without cookies. The
 * store forgets it in time. The clocks of two servers can differ by more than that second.
 */
const FOR_DOUBLE_CLICK = "again:";
/** As long as a store of the cache gets. */
const ANSWERS_WITHIN_MS = 2000;
/** A longer address can hold what the visitor wrote. */
const MAX_ADDRESS = 2048;
/** A longer one isn't given again. */
const MAX_TEXT = 65_536;

/**
 * What a browser is known by, in a cookie that only the answer to a form sets, never a page. So a cache that hands one page
 * to several visitors has none to give away. `receipt` changes with every answer: an old one says that the last answer
 * didn't arrive, so a form that comes with the receipt of an earlier press is no new one. `nonce` is for one press of a form
 * that has no key of its own. It never decides whether a form runs, only who gets the answer: two computers set up from one
 * copy have the same browser. Anything but UUIDs counts as no cookie.
 *
 * `page` isn't in the cookie. The script of a page makes it up and sends it along, and it knows a browser without the cookie.
 * The key of a form can't do that: whoever got the same page from a cache has the same one.
 */
type Browser = { id: string; receipt: string; nonce: string; page?: string };
const IDS_RE = /^[\da-f-]{36}(?:\.[\da-f-]{36}){1,2}$/;
const cookieName = (scope?: CookieOrigin) => (isInsecureDevCookie(scope) ? "bj_sent" : "__Host-bj_sent");

function readBrowser(cookies: string, scope?: CookieOrigin): Browser {
  const value = (cookies.includes("bj_sent=") && readCookieIn(cookies, cookieName(scope))) || "";
  const [id = "", receipt = "", nonce = ""] = IDS_RE.test(value) ? value.split(".") : [];
  return { id, receipt, nonce };
}
const writeBrowser = ({ id, receipt, nonce }: Browser, scope?: CookieOrigin): string =>
  new Bun.Cookie({
    ...resolveCookieOptions(cookieName(scope), { secure: !isInsecureDevCookie(scope) }),
    value: [id, receipt, nonce].filter(Boolean).join("."),
  }).serialize();

/** What only the browser that sent a form can know. */
const proofOf = ({ id, page }: Browser): string => id || page || "";

/** Whether it comes from a `<form>` in a page, also when our script sends it. */
export const isFromPage = (req: Request): boolean =>
  isFormNavigation(req) || req.headers.has("x-bloodjet-nav") || req.headers.get("x-bloodjet-form") === "html";

/**
 * A browser without the cookie is told to send its form again, and gets it with that. A form of a shared page gets a new
 * nonce each time. Before middleware, so nothing of the site runs twice.
 */
export function bringCookie(origin: CookieOrigin, search: string): Response | undefined {
  const req = origin.originalRequest;
  if (req.method !== "POST" || !isFormNavigation(req)) return undefined;
  const asked = queryOf(search);
  const { id, receipt, nonce } = readBrowser(cookieText(req.headers), origin);
  if (asked.has(SENT_AGAIN) || (id && (nonce || !asked.has(FOR_EVERYBODY)))) return undefined;
  const browser = {
    id: id || crypto.randomUUID(),
    receipt: receipt || crypto.randomUUID(),
    nonce: crypto.randomUUID(),
  };
  const cookie = writeBrowser(browser, origin);
  // Only the query, so that no path can be read as another host. The site gets it as the browser wrote it.
  const again = [search.slice(1), `${SENT_AGAIN}=1`].filter(Boolean).join("&");
  return new Response(null, { status: 307, headers: { Location: `?${again}`, "Set-Cookie": cookie } });
}

/** With what the browser sent under its name. */
type KeptCookie = [line: string, sent: string];
/** What the action answered. Middleware runs again around a repeat, so nothing of it is in here. */
type Answer = {
  status: number;
  headers: [string, string][];
  body?: string;
  own: KeptCookie[];
  cookies: KeptCookie[];
};
type Press = {
  browser: Browser;
  visitor: string;
  mark: string;
  /** Where the answer leads to, if it does. */
  address?: string;
  /** Where the answer is kept, for as long as it is. Only one that leads to an address or is a text can be given again. */
  answer?: string;
  /** What the answer left the browser with. */
  left?: { id: string; receipt: string; visitor: string | undefined };
};

let store = onceInMain ?? memoryOnceStore();
let isOfSite = false;
export function setFormStore(ofSite?: OnceStore): void {
  store = ofSite ?? onceInMain ?? memoryOnceStore();
  isOfSite = Boolean(ofSite);
  quietUntil = 0;
}
const NO_ANSWER = Symbol();
let quietUntil = 0;
/** A store that is away stops no form, and the log says so once a minute. */
const swap = async (...asked: Parameters<OnceStore["swap"]>): Promise<string | undefined | typeof NO_ANSWER> => {
  try {
    const change = store.swap(...asked);
    if (!isPromise(change)) return change;
    const answer = await withTimeout<string | undefined | typeof NO_ANSWER>(change, ANSWERS_WITHIN_MS, NO_ANSWER);
    if (answer === NO_ANSWER) throw new Error(`It gave no answer within ${ANSWERS_WITHIN_MS / 1000} s`);
    return answer;
  } catch (error) {
    if (performance.now() >= quietUntil) {
      quietUntil = performance.now() + 60_000;
      logError(error, "[bloodjet] The store of Site.forms failed, so a form that is sent twice may run twice");
    }
    return NO_ANSWER;
  }
};

export type SentForm = {
  scope: RequestScope;
  /** The random part of the form's key. A form of a shared page has none until a script gives it one. */
  key: string;
  /** What a script of the page sent along. */
  page?: string;
  entries: readonly [string, unknown][];
  visitor: string;
  holder: string;
};

const HASHED_AT_ONCE = 1024 * 1024;
/** The file is in memory by now, within the limit of its action. Between two parts of it other visitors get their turn. */
async function addFile(hash: Bun.CryptoHasher, file: File): Promise<void> {
  for (let at = 0; at < file.size; at += HASHED_AT_ONCE) {
    if (at) await new Promise((resolve) => setImmediate(resolve));
    hash.update(file.slice(at, at + HASHED_AT_ONCE));
  }
}

/** Every part is told from the next one, a file by its size, so no two forms look the same. */
async function pressName({ scope, key, entries }: SentForm, secret: string): Promise<string> {
  const { pathname, search } = new URL(scope.originalRequest.url);
  const fields = entries.map(([name, value]) =>
    value instanceof File ? [name, value.name, value.type, value.size] : [name, value],
  );
  const hash = new Bun.CryptoHasher("sha256", secret);
  hash.update(JSON.stringify([pathname, withoutFormSigns(search), key, fields]));
  for (const [, value] of entries) if (value instanceof File) await addFile(hash, value);
  return hash.digest("base64url");
}

/**
 * What is there while a form runs, with a random part that tells whose it is. Another press gets the place when whoever
 * runs this one stops saying that it still does.
 */
const RUNS = "runs:";

/**
 * Only who has the browser's cookie or the key of the form can read what is kept, so a store of the site can't. What stays
 * in the memory of the server or of its main process is not sealed.
 */
const secretsOf = (secret: string) => [new Bun.CryptoHasher("sha256").update(secret).digest("hex")];
const seal = (kept: Press | Answer, secret: string) =>
  isOfSite ? sealJson(kept, secretsOf(secret), { purpose: "form" }) : JSON.stringify(kept);
const open = <T extends Press | Answer>(kept: string | undefined | typeof NO_ANSWER, secret: string): T | undefined => {
  if (!kept || kept === NO_ANSWER) return undefined;
  return isOfSite ? openJson<T>(kept, secretsOf(secret), { purpose: "form" })?.data : JSON.parse(kept);
};

/** As a hash, because it can be a session. */
function sentUnderNameOf(line: string, scope: RequestScope, secret: string): string {
  // Not parsed: that throws for a line that a browser would only ignore.
  const name = cookieNameOf(line);
  const value = readCookieIn(scope.arrivedCookies, name);
  return new Bun.CryptoHasher("sha256", secret).update(JSON.stringify([name, value])).digest("base64url");
}

export type Claim =
  /** `text` is the body of the answer, if it can be given again. */
  | { is: "new"; finish: (answer?: Response, text?: string) => Promise<void> }
  /** The action ran, and this browser gets its answer, which can lead to an address. */
  | { is: "answered"; answer: Response; address?: string }
  | { is: "running" }
  | { is: "sent"; address?: string }
  | { is: "of-another" };

/** Tells whether this press ran already, and else makes it the one that runs. Waits a while for one that is running. */
export async function claimPress(form: SentForm): Promise<Claim> {
  const { scope, key, page, visitor, holder } = form;
  const arrivedAt = performance.now();
  const mark = markInBrowser(scope);
  const browser: Browser = { ...readBrowser(scope.arrivedCookies, scope), page };
  // The key first, because the answer to another form can bring the cookie while this one is on its way.
  const secret = key || browser.id;
  // Nothing tells such a form from the next one, as with a webhook.
  if (!secret) return { is: "new", finish: async () => {} };

  const name = await pressName(form, secret);
  const claimed = RUNS + crypto.randomUUID();
  const giveUpAt = performance.now() + WAITED_MS;
  let pause = 5;
  let held: string | undefined;
  for (let found; (found = await swap(name, held, claimed, CLAIMED_MS, holder)); ) {
    const isWaiting = held === claimed;
    if (found === NO_ANSWER && !isWaiting) break;
    // Whoever saw that it runs doesn't run it too when the store fails after that.
    if (found === NO_ANSWER || found.startsWith(RUNS)) {
      if (performance.now() > giveUpAt) return { is: "running" };
      // A store that gave no answer can have given this press the place.
      held = claimed;
      await Bun.sleep(pause);
      pause = Math.min(pause * 2, 100);
      continue;
    }
    const earlier = open<Press>(found, secret);
    if (!earlier) return { is: "sent" };
    const { address, left } = earlier;
    const proof = proofOf(browser);
    const hadNoAnswer = browser.receipt === earlier.browser.receipt;
    // With another answer in between it is a new press, because a shared form looks the same each time it is opened. But
    // whoever has waited for this one pressed while it ran.
    if (!key && !hadNoAnswer && !isWaiting && browser.receipt !== left?.receipt) {
      held = found;
      continue;
    }
    const isSender =
      proof !== "" && proof === proofOf(earlier.browser) && Boolean(key || browser.nonce === earlier.browser.nonce);
    // The first press may have ended the session that this one still comes with. Whoever has its answer has the new one.
    const isReplaced = hadNoAnswer && !visitor && mark !== "" && mark === earlier.mark;
    const isSame = visitor === earlier.visitor || isReplaced;
    if (!isSame && visitor !== left?.visitor) return { is: "of-another" };
    // Whoever has signed out since isn't signed in again by it.
    const hasAnswer = browser.receipt === left?.receipt && visitor === left.visitor;
    const whole = earlier.answer;
    const keptAt = hadNoAnswer && isSender && isSame ? whole : whole && hasAnswer && FOR_DOUBLE_CLICK + whole;
    // Asks what is there without putting anything.
    const answer = keptAt && open<Answer>(await swap(keptAt, undefined, "", 0), secret);
    if (left && answer) {
      const { status, headers, body, own, cookies } = answer;
      // Its cookies came with its receipt. If that got lost, one with another value by now was changed by something newer.
      const missing = (kept: KeptCookie[]) =>
        kept.flatMap(([line, sent]) => (sentUnderNameOf(line, scope, secret) === sent ? line : []));
      repeatCookies(scope, [...missing(cookies), writeBrowser({ ...left, nonce: "" }, scope)]);
      const again = new Headers(headers);
      if (address) again.set("Location", address);
      appendSetCookies(again, missing(own));
      return { is: "answered", answer: new Response(body, { status, headers: again }), address };
    }
    const isKnown = isSender || (proof === left?.id && Boolean(key || browser.receipt === left.receipt));
    return { is: "sent", address: isKnown ? address : undefined };
  }

  // A server that ends in the middle says nothing more, and then the form can be sent again.
  const stillRuns = intervalDetached(() => void swap(name, claimed, claimed, CLAIMED_MS, holder), CLAIMED_MS / 3);
  stillRuns.unref();
  // Taken again when it ends: only what the action sets itself is part of its answer.
  const before = cookieWritesSoFar();
  /** Without an answer nothing was done, and the form can be sent again. */
  const finish = async (answer?: Response, text?: string) => {
    clearInterval(stillRuns);
    if (!answer || answer.status >= 400) return void (await swap(name, claimed, claimed, 0));
    const press: Press = { browser, visitor, mark };
    // It ran, so whatever goes wrong from here on, it is remembered and the visitor gets the answer.
    try {
      const own = answer.headers.getSetCookie();
      putBeforeJar(scope, own);
      const written = takeSetCookieHeaders(scope);
      const cookies = takeSetCookieHeaders(scope, before);
      const left = {
        id: browser.id || crypto.randomUUID(),
        receipt: crypto.randomUUID(),
        visitor: await visitorByAnswer(scope, visitor, [...own, ...written]),
      };
      press.left = left;
      repeatCookies(scope, [writeBrowser({ ...left, nonce: "" }, scope)]);
      const address = answer.status >= 300 ? answer.headers.get("location") : null;
      const leadsOn = address && address.length <= MAX_ADDRESS;
      if (leadsOn || (text !== undefined && text.length <= MAX_TEXT)) {
        if (leadsOn) press.address = address;
        press.answer = crypto.randomUUID();
        const headers = leadsOn ? headersInPlaceOf(answer) : new Headers(answer.headers);
        headers.delete("Set-Cookie");
        const withSent = (line: string): KeptCookie => [line, sentUnderNameOf(line, scope, secret)];
        const kept: Answer = {
          status: answer.status,
          headers: [...headers],
          body: text,
          own: own.map(withSent),
          cookies: cookies.map(withSent),
        };
        // From when it came, or from its end when it took longer than that.
        const tookMs = performance.now() - arrivedAt;
        const againForMs = Math.ceil(tookMs < DOUBLE_CLICK_MS ? DOUBLE_CLICK_MS - tookMs : DOUBLE_CLICK_MS);
        const forDoubleClick: Answer = { ...kept, own: [], cookies: [] };
        const isKept = Promise.all([
          swap(press.answer, undefined, seal(kept, secret), ANSWER_KEPT_MS, holder),
          swap(FOR_DOUBLE_CLICK + press.answer, undefined, seal(forDoubleClick, secret), againForMs, holder),
        ]);
        // Memory gets both in this order. Another store may not, and a press would name an answer that isn't there yet.
        if (isOfSite) await isKept;
      }
    } catch (error) {
      logError(error, "[bloodjet] A form ran, but its answer can't be given again");
    }
    await swap(name, claimed, seal(press, secret), REMEMBERED_MS, holder);
  };
  return { is: "new", finish };
}
