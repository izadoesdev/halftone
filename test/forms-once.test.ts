import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { setFormStore } from "../src/batteries/form-press";
import { fail, formAction, type FormFailure } from "../src/batteries/forms";
import { memoryOnceStore, OneTimeKeys } from "../src/batteries/places";
import { publish } from "../src/build/build";
import { redisAtomicStore, sqliteAtomicStore } from "../src/core/atomic-store";
import { withoutFormSigns } from "../src/core/form-address";
import { readFormFlash, setFormFlash } from "../src/core/form-flash";
import { arrivingBodies, bodyMemory } from "../src/core/body-memory";
import { runRequestScope } from "../src/core/request-scope";
import type { VisitorSource } from "../src/core/visitor";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { launchChrome, openPage } from "./_chrome";
import { freePort } from "./security/helpers";
import { startOwnRedis } from "./_redis";
import { useDataFolder } from "./_data-folder";
import { IS_LINUX, REDIS_BIN, rmSafe, skipIfNoChromium } from "./_platform";

/*
 * A form runs once, and only the browser that sent it gets its answer. A form of a private page runs only for the visitor
 * the page was made for.
 */

type Run = { text: string; user: string; url: string };
type Desk = { runs: Run[]; passes: number; refuses: boolean; failures: number; gate?: Promise<void>; next?: number };
const desk: Desk = { runs: [], passes: 0, refuses: false, failures: 0 };
Object.assign(globalThis, { orderDesk: desk });

const SITE = `
import { fail, formAction, actions, actionUrl } from ${JSON.stringify(`${import.meta.dir}/../src/batteries/forms`)};
import { createSession } from ${JSON.stringify(`${import.meta.dir}/../src/batteries/session`)};
import { Form } from "bloodjet/navigation";
import { Defer, redirect } from "bloodjet";
const sessions = createSession({ store: ":memory:" });
const desk = globalThis.orderDesk;
const who = async (ctx) => ((await sessions.get(ctx)) && ctx.cookies.get("__Host-bloodjet_session")) || "nobody";
const action = actions({
  order: formAction(async ({ text, how }, ctx) => {
    const user = await who(ctx);
    const order = desk.runs.push({ text, user, url: ctx.request.url + " " + ctx.publicUrl + " " + JSON.stringify(ctx.searchParams) });
    await desk.gate;
    if (text?.startsWith("busy")) await Bun.sleep(1500);
    if (desk.failures > 0 && desk.failures--) return fail("Try again");
    if (how === "sign in") await sessions.regenerate(ctx, { name: "ann" });
    if (how === "sign out") await sessions.clear(ctx);
    if (how === "page") return new Response("Your key: " + order);
    if (how === "forgets") ctx.cookies.delete("wizard_step");
    if (how === "no cookie") return redirect("/orders/" + order + "/", 303, [["X-Order", String(order)]]);
    ctx.cookies.set("own", String(order));
    return redirect("/orders/" + order + "/", 303, [
      ["X-Order", String(order)],
      ["Set-Cookie", "sent=" + order + "; Path=/"],
      ["Set-Cookie", "sent-too=" + order + "; Path=/"],
      ...(how?.startsWith("line ") ? [["Set-Cookie", how.slice(5)]] : []),
    ]);
  }, { keep: ["text"] }),
});
const Button = () => <Form action="other"><button formAction={actionUrl("order", "/shared/")}>Order</button></Form>;
const page = (path, rest) => ({ path, meta: { title: path }, action, render: () => <Form action="order"><input name="text" /></Form>, ...rest });
export default {
  visitor: sessions,
  middleware: async ({ method, url }, ctx, next) => {
    if (url.endsWith("/who/")) return new Response(await who(ctx));
    ctx.cookies.set("pass", String(++desk.passes));
    if (desk.refuses && method === "POST") return new Response("Not now", { status: 403 });
    return next();
  },
  pages: [
    { path: "/", meta: { title: "Home" }, body: "Home" },
    page("/private/"),
    page("/shared/", { revalidate: 300 }),
    page("/late/", { render: () => <Defer fallback="Wait">{async () => (await Bun.sleep(5), <Form action="order"><input name="text" /></Form>)}</Defer> }),
    page("/words/", { render: ({ result }) => (
      <main data-already-sent="around" data-see-result="النتيجة" data-other-visitor="">
        code {result?.code} {result?.values?.text}
        <Form action="order" data-already-sent="أُرسل من قبل"><input name="text" /></Form>
      </main>
    ) }),
    page("/wrapped/", { action: (request, ctx) => action(request, ctx) }),
    page("/wrapped/shared/", { revalidate: 300, action: (request, ctx) => action(request, ctx) }),
    page("/buttons/", { revalidate: 300, render: () => <Button /> }),
    { path: "/static/", meta: { title: "Static" }, body: <Button /> },
    page("/plain/", { render: () => <form method="post" action="?_action=order"><input name="text" /></form> }),
    { path: "/own/", meta: { title: "Own" }, action: () => new Response("own"), render: () => "Own" },
    { path: "/orders/[id]/", meta: { title: "Order" }, render: async () => (await Bun.sleep(desk.next ?? 0), "Order") },
    { path: "/in/", meta: { title: "In" }, render: async (ctx) => (await sessions.regenerate(ctx, { name: ctx.searchParams.name }), "In") },
    { path: "/out/", meta: { title: "Out" }, render: async (ctx) => (await sessions.clear(ctx), "Out") },
  ],
};`;

const HOOK = `export const POST = () => new Response("hook");`;
const NOTES = `
import { defineAction, fail } from ${JSON.stringify(`${import.meta.dir}/../src/batteries/forms`)};
const desk = globalThis.orderDesk;
export const POST = defineAction(async ({ text, how }, { context }) => {
  const order = desk.runs.push({ text, user: "", url: "" });
  await desk.gate;
  if (desk.failures > 0 && desk.failures--) return fail("Try again");
  context.cookies.set("own", String(order));
  if (how === "forgets") context.cookies.delete("wizard_step");
  if (how === "long") return { order, text: "x".repeat(70_000) };
  if (how === "own") return new Response("Your key: " + order);
  return { order };
});`;
useDataFolder();
const root = `${import.meta.dir}/.forms-once-${Bun.randomUUIDv7()}`;
let origin = "";
let server: Awaited<ReturnType<typeof start>>;
beforeAll(async () => {
  await Bun.write(`${root}/site.tsx`, SITE);
  await Bun.write(`${root}/api/hook.ts`, HOOK);
  await Bun.write(`${root}/api/notes.ts`, NOTES);
  await Bun.write(`${root}/routes/hook/route.ts`, HOOK);
  await publish(root);
  server = await start(root, 0);
  origin = server.url.origin;
});
afterAll(async () => {
  await server?.stop(true);
  await rmSafe(root);
});
beforeEach(
  () => void Object.assign(desk, { runs: [], passes: 0, refuses: false, failures: 0, gate: undefined, next: 0 }),
);

type OpenForm = { url: string; fields: Record<string, string>; user: string };
type Sent = {
  status: number;
  location: string | null;
  order: string | null;
  cookies: string[];
  html: string;
  response: Response;
};

/** Does what a browser without JavaScript does with cookies, a 307, and a second click that ends the first navigation. */
class Browser {
  jar = new Map<string, string>();
  private clicks = 0;
  /** With `page`, a script sends its forms, and that is what it adds to the key. */
  constructor(
    readonly takesCookies = true,
    readonly page?: string,
  ) {}

  /** Whoever signs in again is another visitor, and one whose session was replaced is nobody. */
  user = async () => (await this.ask(`${origin}/who/`)).text();
  take({ headers }: Response) {
    for (const line of this.takesCookies ? headers.getSetCookie() : []) {
      const { name, value } = Bun.Cookie.parse(line);
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
  }
  ask(url: string, init: RequestInit = {}, headers: Record<string, string> = {}) {
    const cookie = [...this.jar].map((pair) => pair.join("=")).join("; ");
    return fetch(url, { redirect: "manual", ...init, headers: { cookie, ...headers } });
  }
  async open(path: string): Promise<OpenForm> {
    const answer = await this.ask(origin + path);
    expect(answer.status, path).toBe(200);
    this.take(answer);
    return this.formIn(await answer.text(), origin + path);
  }
  async formIn(html: string, base: string): Promise<OpenForm> {
    const [, action = ""] = /<form\b[^>]*\baction="?([^"\s>]+)/.exec(html) ?? [];
    const token = /name="?_token"? value="([^"]+)"/.exec(html)?.[1];
    const url = new URL(action.replaceAll("&amp;", "&"), base).href;
    return { url, fields: token ? { _token: token } : {}, user: await this.user() };
  }
  signIn = (name: string) => this.open(`/in/?name=${name}`);
  signOut = () => this.open("/out/");
  /** Undefined when a later click ended this one before the server was asked for the second time. */
  async press({ url, fields }: OpenForm, more: Record<string, string>, arrives = true): Promise<Sent | undefined> {
    const click = ++this.clicks;
    const { page } = this;
    const [key, mark = ""] = (fields._token ?? "of a script").split(".");
    const headers: Record<string, string> = page
      ? { Origin: new URL(url).origin, "Sec-Fetch-Site": "same-origin", "X-Bloodjet-Form": "html" }
      : { Origin: new URL(url).origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate" };
    const sent = page ? { ...fields, _token: `${key}.${mark}.${page}` } : fields;
    const send = (to: string) =>
      this.ask(to, { method: "POST", body: new URLSearchParams({ ...sent, ...more }) }, headers);
    let answer = await send(url);
    if (answer.status === 307) {
      this.take(answer);
      if (click !== this.clicks) return undefined;
      answer = await send(new URL(answer.headers.get("location")!, url).href);
      expect(answer.status).not.toBe(307);
    }
    if (arrives) this.take(answer);
    const { status, headers: got } = answer;
    const cookies = got.getSetCookie().map((line) => line.split(";", 1)[0]!);
    return {
      status,
      location: got.get("location"),
      order: got.get("x-order"),
      cookies,
      html: await answer.text(),
      response: answer,
    };
  }
}

const ASKS = "This form was already sent. If nothing happened, send it again.";
const runsOf = (text: string) => desk.runs.filter((run) => run.text === text);
/** The orders that an answer tells about. */
const ordersIn = ({ location, order, cookies, html }: Sent) =>
  [
    /\/orders\/(\d+)\//.exec(location ?? "")?.[1],
    order,
    ...cookies.map((it) => /^(?:own|sent)=(\d+)$/.exec(it)?.[1]),
    ...[...html.matchAll(/\/orders\/(\d+)\//g)].map(([, id]) => id),
  ].flatMap((id) => (id ? Number(id) : []));

let redis: Awaited<ReturnType<typeof startOwnRedis>> | undefined;
afterAll(() => redis?.stop());
const STORES = {
  memory: async () => undefined,
  SQLite: async () => sqliteAtomicStore("forms"),
  Redis: async () => redisAtomicStore((redis ??= await startOwnRedis()).url),
};
const storesHere = REDIS_BIN ? (["memory", "SQLite", "Redis"] as const) : (["memory", "SQLite"] as const);
const inStore = test.each(storesHere);
afterEach(() => setFormStore());

inStore(
  "whatever visitors press, lose and take from each other, a form runs once and for its own visitor (%s)",
  async (kind) => {
    setFormStore(await STORES[kind]());
    const seed = Number(process.env.FORMS_SEED ?? Math.floor(Math.random() * 1e9));
    console.log(`FORMS_SEED=${seed}`);
    let state = seed;
    const random = (below: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return (state >>> 8) % below;
    };
    const pick = <T>(items: readonly T[]) => items[random(items.length)]!;

    const browsers = Array.from({ length: 5 }, () => new Browser());
    const presses: { form: OpenForm; by: Browser; text: string; isShared: boolean }[] = [];
    const click = async ({ form, by, text, isShared }: (typeof presses)[number]) => {
      const before = runsOf(text).length;
      const user = await by.user();
      const mayRun = isShared || form.user === user;
      const how = pick(["", "", "sign in"]);
      const clicks = Array.from({ length: 1 + random(3) }, () => by.press(form, { text, how }, random(3) > 0));
      const answers = (await Promise.all(clicks)).filter((it) => it !== undefined);
      const ran = runsOf(text);
      const story = JSON.stringify({ seed, text, isShared, how, user, madeFor: form.user, answers, ran });
      expect(ran.length - before, story).toBeLessThanOrEqual(mayRun ? 1 : 0);
      if (!before && mayRun) expect(ran.length, story).toBe(1);
      // The same again with other fields is another press, and the text is the same only here.
      for (const run of ran.slice(before)) expect(run.user, story).toBe(user);
      for (const order of answers.flatMap(ordersIn)) expect(desk.runs[order - 1]!.text, story).toBe(text);
    };
    for (let turn = 0; turn < 600; turn++) {
      const by = pick(browsers);
      const what = random(10);
      if (what === 0) await by.signIn(pick(["ann", "bob"]));
      else if (what === 1) await by.signOut();
      else if (what < 4 && presses.length) {
        // Back and send again, or with the page of somebody else.
        const earlier = pick(presses);
        const isOwn = random(2) > 0;
        await click(isOwn ? earlier : { ...earlier, by, text: `${turn} taken` });
      } else {
        const isShared = random(3) === 0;
        const press = { form: await by.open(isShared ? "/shared/" : "/private/"), by, text: `${turn}`, isShared };
        presses.push(press);
        if (random(4) === 0) await (random(2) ? by.signIn("bob") : by.signOut());
        await click(press);
      }
    }
    expect(desk.runs.length).toBeGreaterThan(200);
  },
  60_000,
);

const SIGNED_IN = /^__Host-bloodjet_session=.+/;
const realNow = performance.now.bind(performance);
/** For what lasts a while in memory. */
function setClock(now: () => number): void {
  spyOn(performance, "now").mockImplementation(now);
}
const resetClock = () => spyOn(performance, "now").mockRestore();
/** Longer than a double click takes. */
const waitTwoSeconds = () => setClock(() => realNow() + 2000);
afterEach(() => {
  resetClock();
  setSystemTime();
});
const isRepeat = (answer: Sent | undefined, to: Sent | undefined) =>
  expect({ ...answer, cookies: ownOf(answer) }).toMatchObject({
    order: to!.order,
    cookies: ownOf(to),
    location: to!.location,
  });
/** The same answer for a browser that has its cookies already. */
const isLedAgain = (answer: Sent | undefined, to: Sent | undefined) =>
  expect({ ...answer, cookies: ownOf(answer) }).toMatchObject({
    order: to!.order,
    cookies: [],
    location: to!.location,
  });
const ownOf = (answer: Sent | undefined) =>
  answer!.cookies.filter((it) => /^(?:own|sent|__Host-bloodjet)/.test(it)).sort();
const status = (answer: Sent | undefined) => [answer?.status, answer?.location, answer?.order];

test("an answer that got lost is given again whole, and after one that arrived the form asks and can be sent on purpose", async () => {
  const ann = new Browser();
  const form = await ann.open("/private/");
  const fields = { text: "in", how: "sign in" };
  const lost = await ann.press(form, fields, false);
  expect(ownOf(lost)).toHaveLength(4);
  const again = await ann.press(form, fields, false);
  isRepeat(again, lost);
  // Middleware ran for both, and its cookie is the new one.
  expect([lost, again].map((it) => it!.cookies.find((cookie) => cookie.startsWith("pass=")))).toEqual([
    "pass=2",
    "pass=3",
  ]);

  const arrived = await ann.press(form, fields);
  isRepeat(arrived, lost);
  isLedAgain(await ann.press(form, fields), lost);
  waitTwoSeconds();
  const back = await ann.press(form, fields);
  // Another form was sent since.
  await ann.press(await ann.open("/private/"), { text: "other" });
  const asks = await ann.press(form, fields);
  for (const it of [back, asks]) {
    expect([it!.status, ownOf(it)]).toEqual([409, []]);
    expect(it!.html).toContain(`<p role="alert">${ASKS} <a href="${lost!.location}">See the result</a></p>`);
  }
  const renewed = await ann.formIn(asks!.html, form.url);
  const [before, after] = [form.fields._token, renewed.fields._token];
  expect(after).not.toBe(before);
  expect(desk.runs.map(({ text }) => text)).toEqual(["in", "other"]);
  await ann.press(renewed, fields);
  expect(runsOf("in")).toHaveLength(2);
});

test("a guest who presses Sign in twice is signed in, although the first press ended the session of the guest", async () => {
  for (const path of ["/private/", "/shared/"]) {
    const guest = new Browser();
    await guest.signIn("guest");
    await guest.press(await guest.open(path), { text: "first" });
    const form = await guest.open(path);
    const lost = await guest.press(form, { text: "in", how: "sign in" }, false);
    isRepeat(await guest.press(form, { text: "in", how: "sign in" }), lost);
    expect(lost!.cookies).toContain(`__Host-bloodjet_session=${await guest.user()}`);
  }
  expect(runsOf("in")).toHaveLength(2);
});

test.skipIf(skipIfNoChromium("forms-once")).each(["", "navigation: true,"])(
  "a guest who clicks twice in Chrome runs the form once and is signed in, however far apart the clicks are (%s)",
  async (setting) => {
    const folder = `${root}/chrome${setting.length}`;
    await Bun.write(`${folder}/site.tsx`, SITE.replace("export default {", `export default { ${setting}`));
    await publish(folder);
    const own = await start(folder, 0);
    const chrome = await launchChrome();
    try {
      const cases = [
        [0, 0, 0],
        [0, 15, 0],
        [0, 40, 200],
        [0, 150, 200],
        [80, 70, 0],
        [80, 120, 200],
        [300, 15, 0],
        [300, 150, 200],
      ] as const;
      for (const path of ["/private/", "/shared/"]) {
        for (const [works, apart, next] of cases) {
          Object.assign(desk, { runs: [], next });
          using page = await openPage(chrome, await chrome.newContext());
          await page.open(`${own.url.origin}/who/`);
          await page.waitFor("document.body?.textContent === 'nobody'");
          await page.run("fetch('/in/?name=guest').then((answer) => answer.text())");
          await page.open(own.url.origin + path);
          await page.waitFor(
            `document.readyState === "complete" && document.forms[0] ${setting && "&& window.__bloodjetNav"}`,
          );
          desk.gate = Bun.sleep(works);
          await page.runSoon(`
            const form = document.querySelector("form");
            form.insertAdjacentHTML("beforeend", '<input name="how" value="sign in"><button>Go</button>');
            const button = form.querySelector("button");
            button.click();
            setTimeout(() => button.click(), ${apart});
          `);
          await page.waitFor(`document.readyState === "complete" && location.pathname.startsWith("/orders/")`);
          const user = await page.run(`fetch("/who/").then((answer) => answer.text())`);
          const name = [path, works, apart].join();
          expect(desk.runs, name).toHaveLength(1);
          expect(user, name).not.toBe("nobody");
          expect(user, name).not.toBe(desk.runs[0]!.user);
        }
        if (!setting) continue;
        // The first form of a new browser, whose answer never arrives. Without credentials no cookie of it does either.
        Object.assign(desk, { runs: [], next: 0, gate: undefined });
        using page = await openPage(chrome, await chrome.newContext());
        await page.open(own.url.origin + path);
        await page.waitFor(`document.readyState === "complete" && document.forms[0] && window.__bloodjetNav`);
        await page.run(`(() => {
          const real = window.fetch;
          window.fetch = async (url, init) => {
            window.fetch = real;
            await real(url, { ...init, credentials: "omit" });
            throw new TypeError("lost");
          };
          const form = document.querySelector("form");
          form.insertAdjacentHTML("beforeend", '<input name="how" value="sign in"><button>Go</button>');
          form.querySelector("button").click();
        })()`);
        await page.waitFor(`document.querySelector("form [role=alert]")`);
        await page.runSoon(`document.querySelector("form button").click()`);
        await page.waitFor(`location.pathname === "/orders/1/"`);
        expect(desk.runs, path).toHaveLength(1);
        expect(await page.run(`fetch("/who/").then((answer) => answer.text())`), path).not.toBe("nobody");
      }
    } finally {
      await chrome.close();
      await own.stop(true);
    }
  },
  60_000,
);

test("what a second press gets when the browser has become somebody else, or the form has no key", async () => {
  type Between = (by: Browser, form: OpenForm) => Promise<unknown>;
  const nothing: Between = async () => {};
  const waits: Between = async () => waitTwoSeconds();
  const toBob: Between = (by) => by.signIn("bob");
  const other: Between = async (by) => by.press(await by.open("/private/"), { text: "other" });
  const cases: [
    path: string,
    how: string,
    arrives: boolean,
    between: Between,
    gets: (string | number | null)[],
    runs: number,
  ][] = [
    ["/private/", "", false, nothing, [303, "/orders/1/", "1"], 1],
    ["/private/", "", true, nothing, [303, "/orders/1/", "1"], 1],
    ["/private/", "", true, waits, [409, null, null], 1],
    // Nothing is said about the order of another visitor.
    ["/private/", "", false, toBob, [409, null, null], 1],
    ["/private/", "", true, toBob, [409, null, null], 1],
    // Signed in, and out again.
    ["/private/", "sign in", true, (by) => by.signOut(), [409, null, null], 1],
    ["/private/", "", true, other, [409, null, null], 1],
    ["/shared/", "", false, nothing, [303, "/orders/1/", "1"], 1],
    ["/shared/", "", true, nothing, [303, "/orders/1/", "1"], 1],
    ["/shared/", "", true, waits, [409, null, null], 1],
    ["/shared/", "", true, other, [303, "/orders/3/", "3"], 2],
  ];
  for (const [path, how, arrives, between, gets, runs] of cases) {
    desk.runs = [];
    const by = new Browser();
    const form = await by.open(path);
    await by.press(form, { text: "a", how }, arrives);
    await between(by, form);
    const name = [path, how, arrives, between.toString()].join();
    expect(status(await by.press(form, { text: "a", how })), name).toEqual(gets);
    expect(runsOf("a"), name).toHaveLength(runs);
    resetClock();
  }
});

/** The form in an answer, as somebody without JavaScript sends it again. */
const sameFormIn = async (by: Browser, answer: Sent | undefined, form: OpenForm) => by.formIn(answer!.html, form.url);

inStore(
  "a press that waited long enough hears that the form still runs, and the same form asks again (%s)",
  async (kind) => {
    setFormStore(await STORES[kind]());
    for (const path of ["/private/", "/shared/"]) {
      Object.assign(desk, { runs: [], gate: undefined });
      const ann = new Browser();
      await ann.press(await ann.open("/private/"), { text: "before", how: "page" });
      const form = await ann.open(path);
      const { promise, resolve } = Promise.withResolvers<void>();
      desk.gate = promise;
      const first = ann.press(form, { text: "a" }, false);
      while (!runsOf("a").length) await Bun.sleep(1);
      // Every look at the clock is half a second later.
      const later = spyOn(performance, "now").mockImplementation(() => realNow() + later.mock.calls.length * 500);
      const waited = await ann.press(form, { text: "a" });
      later.mockRestore();
      expect(waited).toMatchObject({
        status: 409,
        html: expect.stringContaining("This form is still being worked on."),
      });
      const again = await sameFormIn(ann, waited, form);
      resolve();
      await first;
      expect(status(await ann.press(again, { text: "a" })), path).toEqual([303, "/orders/2/", "2"]);
      expect(runsOf("a"), path).toHaveLength(1);
    }
  },
);

test("a store that is away stops no form, and what it keeps says nothing about anybody", async () => {
  const kept: string[] = [];
  setFormStore({ swap: (_key, _held, value) => void kept.push(value) });
  const ann = new Browser();
  await ann.press(await ann.open("/private/"), { text: "secret tea", how: "sign in" });
  expect(kept.length).toBeGreaterThan(1);
  for (const hidden of [...ann.jar.values(), "orders", "secret"].filter((it) => it.length > 5))
    expect(kept.join()).not.toContain(hidden);
  setFormStore({ swap: () => Promise.reject(new Error("The store is away")) });
  expect(status(await ann.press(await ann.open("/private/"), { text: "a" }))).toEqual([303, "/orders/2/", "2"]);
});

/** Each line is what somebody without JavaScript does with a form that is the same for everybody, and how often it runs. */
async function pressShared(urls: string[], countRuns: (text: string) => number | Promise<number>) {
  let sends = 0;
  const form = (): OpenForm => ({ url: urls[sends++ % urls.length]!, fields: {}, user: "" });
  type Press = (text: string, arrives?: boolean) => Promise<Sent | undefined>;
  type Steps = (press: Press, inOtherTab: Press, text: string) => Promise<(Sent | undefined)[]>;
  /** A second press that the server can't be sure about gets no answer, but it doesn't run either. */
  const same = "one answer, and who doesn't get it is asked";
  const table: [what: string, runs: number, answers: string, steps: Steps][] = [
    ["twice at once", 1, same, (press, other, text) => Promise.all([press(text), other(text)])],
    [
      "again after the answer got lost",
      1,
      same,
      async (press, _, text) => [await press(text, false), await press(text)],
    ],
    [
      "in two tabs, and one answer got lost",
      1,
      same,
      async (press, other, text) => [
        ...(await Promise.all([press(text, false), other(text, false)])),
        await press(text),
      ],
    ],
    [
      "again while it runs, after the answer to another form",
      1,
      same,
      async (press, _, text) => {
        const first = press(`busy ${text}`, false);
        while (!(await countRuns(`busy ${text}`))) await Bun.sleep(5);
        await press(`${text} between`);
        const second = await press(`busy ${text}`);
        return [await first, second];
      },
    ],
    [
      "on purpose after its answer and one to another form",
      2,
      "two answers",
      async (press, _, text) => {
        const first = await press(text);
        await press(`${text} between`);
        return [first, await press(text)];
      },
    ],
    [
      "once more with another text",
      1,
      "two answers",
      (press, other, text) => Promise.all([press(text), other(`${text}!`)]),
    ],
  ];
  await Promise.all(
    table.map(async ([what, runs, expected, steps], nr) => {
      const text = `shared${nr}`;
      const [browser, tab] = [new Browser(), new Browser()];
      await browser.press(form(), { text: `${text} first` });
      const press: Press = (text, arrives) => {
        // As the browser was when somebody clicked, because no answer has arrived yet.
        return browser.press(form(), { text }, arrives);
      };
      const inOtherTab: Press = (text, arrives) => {
        tab.jar = new Map(browser.jar);
        return tab.press(form(), { text }, arrives);
      };
      const answers = await steps(press, inOtherTab, text);
      const story = JSON.stringify([what, answers]);
      const ran = await countRuns(what.includes("while it runs") ? `busy ${text}` : text);
      expect(ran, story).toBe(runs);
      const led = answers.filter((it) => it?.status === 303);
      for (const it of answers)
        if (!led.includes(it)) expect([it?.status, it?.html.includes(ASKS)], story).toEqual([409, true]);
      expect(led.length, story).toBeGreaterThanOrEqual(expected === same ? 1 : 2);
      expect(new Set(led.map((it) => it?.location)).size, story).toBe(expected === same ? 1 : 2);
    }),
  );
}

inStore("a form of a page for everybody runs once for each time that somebody means it (%s)", async (kind) => {
  setFormStore(await STORES[kind]());
  await pressShared([`${origin}/shared/?_action=order&_shared`], (text) => runsOf(text).length);
});

test("it does during development too, where the cookie of a browser has another name", async () => {
  const folder = `${root}/in-dev`;
  await Bun.write(
    `${folder}/site.tsx`,
    `import { redirect } from "bloodjet"; import { formAction } from "bloodjet/forms"; import { Form } from "bloodjet/navigation";
    const action = formAction(async ({ text }) => {
      globalThis.orderDesk.runs.push({ text, user: "", url: "" });
      await Bun.sleep(text.startsWith("busy") ? 1500 : 20);
      return redirect("/done/?" + text + "-" + Math.random());
    });
    export default { visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: <p>Home</p> },
      { path: "/ask/", meta: { title: "Ask" }, action, revalidate: 60, render: () => <Form><input name="text" /></Form> },
    ] };`,
  );
  using server = await dev(folder, 0, { logBuilds: false });
  await pressShared([`http://localhost:${server.port}/ask/?_shared`], (text) => runsOf(text).length);
});

/** Presses every form on all servers at once, and counts in a file that they share. */
async function pressOnServers(env: Record<string, string>[], origins: string[]) {
  const folder = `${root}/servers-${Bun.randomUUIDv7()}`;
  await Bun.write(
    `${folder}/site.tsx`,
    `
import { appendFileSync } from "node:fs";
import { redirect } from "bloodjet";
import { formAction } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";
import { sqliteAtomicStore } from ${JSON.stringify(`${import.meta.dir}/../src/batteries/ratelimit`)};
const action = formAction(async ({ text }) => {
  appendFileSync(${JSON.stringify(`${folder}/runs`)}, text + "\\n");
  await Bun.sleep(text.startsWith("busy") ? 1500 : 20);
  return redirect("/done/?" + text + "-" + process.pid + "-" + Math.random());
});
export default {
  visitor: null,
  forms: Bun.env.FORMS_STORE ? { store: sqliteAtomicStore(Bun.env.FORMS_STORE) } : undefined,
  pages: [{ path: "/", meta: { title: "Home" }, action, render: () => <Form><input name="text" /></Form> }],
};`,
  );
  await Bun.write(`${folder}/package.json`, `{ "name": "forms" }`);
  await publish(folder);
  const servers = env.map((own) =>
    Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", folder], {
      env: { ...process.env, NODE_ENV: "production", FORMS_STORE: "forms", ...own },
      stdout: "ignore",
      stderr: "inherit",
    }),
  );
  try {
    const processes = new Set<string>();
    for (const at of origins) while (!(await fetch(at).catch(() => undefined))?.ok) await Bun.sleep(50);
    const browser = `${crypto.randomUUID()}.${crypto.randomUUID()}`;
    const send = async (at: string, text: string) => {
      const answer = await fetch(at, {
        method: "POST",
        redirect: "manual",
        // Another connection each time, so that the workers share them.
        headers: {
          Origin: new URL(at).origin,
          Connection: "close",
          cookie: `bj_sent=${browser}; __Host-bj_sent=${browser}`,
        },
        body: new URLSearchParams({ text, _token: `${text}.0` }),
      });
      const to = answer.headers.get("location") ?? String(answer.status);
      processes.add(to.split("-")[1]!);
      return to;
    };
    const texts = Array.from({ length: 40 }, (_, nr) => `press${nr}`);
    for (const text of texts) {
      const answers = await Promise.all(
        Array.from({ length: 6 }, (_, nr) => send(origins[nr % origins.length]!, text)),
      );
      // All of them get the answer of the one that ran.
      expect(new Set(answers).size, answers.join()).toBe(1);
    }
    const ran = async () => (await Bun.file(`${folder}/runs`).text()).trim().split("\n");
    expect(await ran()).toEqual(texts);
    expect(processes.size).toBeGreaterThan(1);
    await pressShared(
      origins.map((at) => `${at}?_shared`),
      async (text) => (await ran()).filter((it) => it === text).length,
    );
  } finally {
    for (const server of servers) server.kill("SIGTERM");
    await Promise.all(servers.map((server) => server.exited));
  }
  return folder;
}
const at = (port: number) => `http://127.0.0.1:${port}/`;

test("two servers with one store run a form once between them", async () => {
  const ports = [freePort(), freePort()];
  await pressOnServers(
    ports.map((port) => ({ PORT: String(port) })),
    ports.map(at),
  );
}, 30_000);

test.skipIf(!IS_LINUX)(
  "the processes of WORKERS run a form once between them, without a setting",
  async () => {
    const port = freePort();
    const folder = await pressOnServers([{ PORT: String(port), WORKERS: "3", FORMS_STORE: "" }], [at(port)]);
    // Such a site has to run where `.data/` can't be written.
    expect(existsSync(`${folder}/.data/limits`)).toBe(false);
  },
  30_000,
);

test.skipIf(!IS_LINUX)(
  "a form runs once in all workers, also when one stops or is killed in the middle of it or the main process hangs",
  async () => {
    const folder = `${root}/workers`;
    await Bun.write(
      `${folder}/site.tsx`,
      `
import { appendFileSync, existsSync } from "node:fs";
import { redirect } from "bloodjet";
import { formAction } from "bloodjet/forms";
const action = formAction(async ({ text }) => {
  appendFileSync(${JSON.stringify(`${folder}/runs`)}, text + " " + process.pid + "\\n");
  while (text.startsWith("slow") && !existsSync(${JSON.stringify(`${folder}/go on`)})) await Bun.sleep(5);
  return redirect("/done/?" + text + "-" + process.pid);
});
export default {
  visitor: null,
  middleware: async (req, ctx, next) => {
    const answer = await next();
    answer.headers.set("X-Worker", String(process.pid));
    return answer;
  },
  pages: [{ path: "/", meta: { title: "Home" }, action, render: () => "Home" }],
};`,
    );
    await Bun.write(`${folder}/package.json`, `{ "name": "workers" }`);
    await publish(folder);
    const port = freePort();
    const main = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", folder], {
      env: { ...process.env, NODE_ENV: "production", PORT: String(port), WORKERS: "3" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const log = new Response(main.stderr).text();
    try {
      // The first worker answers before the others have started, and the main process says when all of them have.
      for await (const said of main.stdout) if (Buffer.from(said).includes(at(port))) break;
      const browser = `${crypto.randomUUID()}.${crypto.randomUUID()}`;
      const press = async (text: string, signal?: AbortSignal) => {
        const answer = await fetch(at(port), {
          method: "POST",
          redirect: "manual",
          signal,
          headers: { Origin: new URL(at(port)).origin, Connection: "close", cookie: `__Host-bj_sent=${browser}` },
          body: new URLSearchParams({ text, _token: `${text}.0` }),
        });
        return [answer.headers.get("location"), answer.headers.get("x-worker")];
      };
      const ran = async (text: string) => {
        const runs = (await Bun.file(`${folder}/runs`).text()).split("\n").map((line) => line.split(" "));
        return runs.flatMap(([name, pid]) => (name === text ? Number(pid) : []));
      };
      const untilItRuns = async (text: string) => {
        while (!(await Bun.file(`${folder}/runs`).exists()) || !(await ran(text)).length) await Bun.sleep(5);
        return (await ran(text))[0]!;
      };

      // Every worker gives the answer of the one that ran it.
      const answers = await Promise.all(Array.from({ length: 30 }, () => press("shared")));
      expect(new Set(answers.map(([to]) => to)).size).toBe(1);
      expect(new Set(answers.map(([, by]) => by)).size).toBeGreaterThan(1);

      // One that is told to stop finishes its form, and another one still hears of it.
      const first = press("slow-stopped");
      const stopped = await untilItRuns("slow-stopped");
      process.kill(stopped, "SIGTERM");
      // It closes connections whose form it hasn't read yet, and such a form can be sent again.
      const others = Array.from({ length: 10 }, () =>
        press("slow-stopped").catch((error) => {
          if (error.code !== "ECONNRESET") throw error;
          return press("slow-stopped");
        }),
      );
      // By then all of them wait for the one that runs.
      await Promise.race([...others, Bun.sleep(200)]);
      await Bun.write(`${folder}/go on`, "");
      const [answer] = await first;
      const heard = await Promise.all(others);
      expect(answer).toBe(`/done/?slow-stopped-${stopped}`);
      expect(new Set(heard.map(([to]) => to))).toEqual(new Set([answer!]));
      expect(heard.some(([, by]) => by !== String(stopped))).toBe(true);
      expect(await ran("slow-stopped")).toHaveLength(1);
      await Bun.file(`${folder}/go on`).delete();

      // Nobody knows how far one came that was killed.
      const lost = press("slow-killed").catch(() => "no answer");
      process.kill(await untilItRuns("slow-killed"), "SIGKILL");
      expect(await lost).toBe("no answer");
      await expect(press("slow-killed", AbortSignal.timeout(1500))).rejects.toThrow();
      expect(await ran("slow-killed")).toHaveLength(1);
      await Bun.write(`${folder}/go on`, "");

      // As with any store that is away the form runs, and what was said meanwhile counts once the main process is back.
      main.kill("SIGSTOP");
      const startedAt = performance.now();
      const [to, ofHung] = await press("hangs");
      expect(to).toStartWith("/done/?hangs-");
      // Two seconds each for whether it ran, that it did, and that the other workers forget their pages.
      expect(performance.now() - startedAt).toBeLessThan(9000);
      main.kill("SIGCONT");
      // It has read all that this worker said before once it answers something newer.
      for (let nr = 0, by; by !== ofHung; nr++) [, by] = await press(`later${nr}`);
      expect((await press("hangs"))[0]).toBe(to!);
      expect(await ran("hangs")).toHaveLength(1);
      // The press that waited for the killed one didn't run it either while the main process was silent.
      expect(await ran("slow-killed")).toHaveLength(1);
    } finally {
      main.kill("SIGCONT");
      main.kill("SIGTERM");
      await main.exited;
    }
    expect(await log).toContain("The store of Site.forms failed, so a form that is sent twice may run twice");
  },
  40_000,
);

test("two computers that started from one copy of a browser never get each other's answer", async () => {
  const ann = new Browser();
  await ann.press(await ann.open("/private/"), { text: "first" });
  const bob = new Browser();
  bob.jar = new Map(ann.jar);
  const form = await ann.open("/shared/");
  const ofAnn = await ann.press(form, { text: "a" }, false);
  expect(status(ofAnn)).toEqual([303, "/orders/2/", "2"]);
  // Nothing tells Bob from Ann pressing twice, so he hears nothing of hers, and his next press runs.
  const ofBob = await bob.press(form, { text: "a" });
  expect([ofBob!.status, ofBob!.html.includes(ASKS), ordersIn(ofBob!), ownOf(ofBob)]).toEqual([409, true, [], []]);
  expect(status(await bob.press(await sameFormIn(bob, ofBob, form), { text: "a" }))).toEqual([303, "/orders/3/", "3"]);
});

test("the first form that a script sends is known again when the browser has its cookie", async () => {
  const ann = new Browser();
  const { url, fields } = await ann.open("/private/");
  const send = async () => {
    const body = new URLSearchParams({ ...fields, text: "a" });
    const answer = await ann.ask(url, { method: "POST", body }, { Origin: origin });
    ann.take(answer);
    return [answer.status, answer.headers.get("location"), answer.headers.get("x-order")];
  };
  const answers = [await send(), await send()];
  waitTwoSeconds();
  expect([...answers, await send()]).toEqual([
    [303, "/orders/1/", "1"],
    [303, "/orders/1/", "1"],
    [409, null, null],
  ]);
});

test("the first form of a new browser that a script sends is answered again whole, and only to the page that sent it", async () => {
  for (const path of ["/private/", "/shared/"]) {
    desk.runs = [];
    const fields = { text: "in", how: "sign in" };
    const ann = new Browser(true, "page of ann");
    const form = await ann.open(path);
    const lost = await ann.press(form, fields, false);
    expect(ownOf(lost)).toHaveLength(4);
    // Whoever got the same page from a cache has the same key, and knows what is in the form.
    for (const page of ["page of bob", ""]) {
      const bob = new Browser(true, page);
      const refused = await bob.ask(
        form.url,
        {
          method: "POST",
          body: new URLSearchParams({ ...fields, _token: `${form.fields._token ?? "of a script."}.${page}` }),
        },
        { Origin: origin },
      );
      expect([refused.status, refused.headers.getSetCookie().filter((it) => SIGNED_IN.test(it))]).toEqual([409, []]);
      expect(await refused.text()).not.toContain("/orders/");
    }
    isRepeat(await ann.press(form, fields), lost);
    expect(lost!.cookies).toContain(`__Host-bloodjet_session=${await ann.user()}`);
    isLedAgain(await ann.press(form, fields), lost);
    waitTwoSeconds();
    expect((await ann.press(form, fields))!.status, path).toBe(409);
    resetClock();

    // The second click comes while the first one still runs.
    const cy = new Browser(true, "page of cy");
    const twice = await cy.open(path);
    const { promise, resolve } = Promise.withResolvers<void>();
    desk.gate = promise;
    const clicks = [cy.press(twice, { ...fields, text: "twice" }), cy.press(twice, { ...fields, text: "twice" })];
    while (!runsOf("twice").length) await Bun.sleep(1);
    resolve();
    const [first, second] = await Promise.all(clicks);
    isRepeat(second, first);
    expect(runsOf("in")).toHaveLength(1);
    expect(runsOf("twice")).toHaveLength(1);
  }
});

test.each(storesHere.filter((kind) => kind !== "SQLite"))(
  "servers whose clocks differ agree on what a double click is, and on the page after a form (%s)",
  async (kind) => {
    setFormStore(await STORES[kind]());
    /** The next request goes to a server whose clock is so many seconds ahead. Its timers run as fast as here. */
    const toServer = (ahead: number) => setSystemTime(new Date(Date.now() + ahead * 1000));
    for (const ahead of [25, -25]) {
      const ann = new Browser();
      const [quick, slow] = [await ann.open("/private/"), await ann.open("/private/")];
      const first = await ann.press(quick, { text: `quick ${ahead}` });
      toServer(ahead);
      isLedAgain(await ann.press(quick, { text: `quick ${ahead}` }), first);
      setSystemTime();
      await ann.press(slow, { text: `slow ${ahead}` });
      await Bun.sleep(1100);
      toServer(ahead);
      expect((await ann.press(slow, { text: `slow ${ahead}` }))!.status).toBe(409);
      setSystemTime();
    }
    const cookies = new Bun.CookieMap();
    setFormFlash(cookies, "/orders/1/", "order");
    const [[name, value] = []] = cookies;
    const shows = (path: string) =>
      readFormFlash(new Request(`https://own.example${path}`, { headers: { cookie: `${name}=${value}` } }));
    for (const ahead of [65, -65]) {
      toServer(ahead);
      expect([shows("/orders/1/"), shows("/orders/2/")]).toEqual([{ ok: true, action: "order" }, undefined]);
      setSystemTime();
    }
  },
);

test("a script's first form runs once, also when a form in another tab brings the cookie in the middle of it", async () => {
  for (const isSlow of [true, false]) {
    const ann = new Browser();
    const [form, other] = [await ann.open("/private/"), await ann.open("/private/")];
    const send = ({ url, fields }: OpenForm, text: string) =>
      ann.ask(url, { method: "POST", body: new URLSearchParams({ ...fields, text }) }, { Origin: origin });
    const { promise, resolve } = Promise.withResolvers<void>();
    if (isSlow) desk.gate = promise;
    const text = isSlow ? "slow" : "lost";
    const first = send(form, text);
    while (!runsOf(text).length) await Bun.sleep(1);
    desk.gate = undefined;
    ann.take(await send(other, "quick"));
    const again = send(form, text);
    resolve();
    expect([(await first).status, (await again).status]).toEqual([303, 409]);
    expect(runsOf(text)).toHaveLength(1);
  }
});

test("a page says in its own words why a form didn't run, on the form or around it, and may say nothing", async () => {
  const alerts = async (url: string, by: Browser, form: OpenForm) =>
    (await by.press({ ...form, url }, { text: "a" }))!.html.match(/<p role="alert">.*?<\/p>/g);
  const ann = new Browser();
  const form = await ann.open("/words/");
  await ann.press(form, { text: "a" });
  await ann.press(await ann.open("/private/"), { text: "other" });
  expect(await alerts(form.url, ann, form)).toEqual([
    '<p role="alert">أُرسل من قبل <a href="/orders/1/">النتيجة</a></p>',
  ]);
  await ann.signIn("ann");
  // Nothing that was typed for another visitor goes back, and the page can read the code.
  const other = await ann.press(form, { text: "typed before" });
  expect(other!.html).toContain("code other-visitor");
  expect(other!.html).not.toContain("typed before");
  expect(other!.html).not.toContain('role="alert"');
});

test("middleware that refuses the second press has the last word, and nothing of the first answer goes out", async () => {
  const ann = new Browser();
  const form = await ann.open("/private/");
  await ann.press(form, { text: "a" }, false);
  desk.refuses = true;
  const refused = await ann.press(form, { text: "a" });
  expect([...status(refused), refused!.html, ownOf(refused)]).toEqual([403, null, null, "Not now", []]);
});

test("whoever signed out in another tab isn't signed in again by going back and sending the form", async () => {
  /** What can happen between the two tabs, each in its own order. */
  const mixed = <T>(a: T[], b: T[]): T[][] =>
    a.length && b.length
      ? [...mixed(a.slice(1), b).map((it) => [a[0]!, ...it]), ...mixed(a, b.slice(1)).map((it) => [b[0]!, ...it])]
      : [[...a, ...b]];
  const orders = [...mixed(["in", "in arrives"], ["out", "out arrives"]), ...mixed(["in", "in arrives"], ["link"])];
  expect(orders).toHaveLength(9);
  let runs = 0;
  const kinds = [false, true].flatMap((isGuest) => [false, true].map((isLate) => ({ isGuest, isLate })));
  for (const { order, isGuest, isLate } of orders.flatMap((order) => kinds.map((kind) => ({ order, ...kind })))) {
    const ann = new Browser();
    // Signing in ends the session of a guest, so their next click comes with one that is over.
    if (isGuest) await ann.signIn("guest");
    // So that every order starts with a browser that is known.
    await ann.press(await ann.open("/private/"), { text: "first" });
    const [signIn, signOut] = [await ann.open("/private/"), await ann.open("/shared/")];
    const answers: Record<string, Sent> = {};
    for (const step of order) {
      if (step === "link") await ann.signOut();
      else if (step.endsWith("arrives")) ann.take(answers[step.split(" ")[0]!]!.response);
      else
        answers[step] = (await ann.press(
          step === "in" ? signIn : signOut,
          { text: step, how: `sign ${step}` },
          false,
        ))!;
    }
    const user = await ann.user();
    if (isLate) waitTwoSeconds();
    const again = await ann.press(signIn, { text: "in", how: "sign in" });
    expect(ownOf(again), order.join()).toEqual([]);
    expect(await ann.user(), order.join()).toBe(user);
    resetClock();
    // A guest who signed out first is nobody, and the page wasn't made for nobody.
    if (!isGuest || order.indexOf("in") < order.findIndex((step) => step === "out" || step === "link")) runs++;
    expect(runsOf("in"), order.join()).toHaveLength(runs);
  }
});

test("what Bloodjet adds to the address of a form never reaches the site, however it is encoded", () => {
  const encode = (name: string) =>
    [...name]
      .map((it) =>
        Math.random() < 0.5
          ? it
          : `%${it.charCodeAt(0).toString(16)[Math.random() < 0.5 ? "toUpperCase" : "toLowerCase"]()}`,
      )
      .join("");
  const others = ["a=1", "_sharedx=1", "x_b", "b=%5Fshared", "q=a%20b", "", "_action=order"];
  for (let round = 0; round < 500; round++) {
    const own = others.filter(() => Math.random() < 0.5);
    const all = [...own];
    for (const name of ["_shared", "_b"])
      all.splice(Math.floor(Math.random() * (all.length + 1)), 0, encode(name) + ["", "=", "=1"][round % 3]!);
    expect(withoutFormSigns(`?${all.join("&")}`), all.join("&")).toBe(own.length ? `?${own.join("&")}` : "");
    const search = own.length ? `?${own.join("&")}` : "";
    expect(withoutFormSigns(search)).toBe(search);
  }
});

test("every field, the address and each part of a file make another press, however they are written", async () => {
  const ann = new Browser();
  const { url, fields } = await ann.open("/private/");
  const file = (name: string, type: string, text: string) => new File([text], name, { type });
  const presses: [string, [string, string | File][]][] = [
    [
      url,
      [
        ["text", "x"],
        ["b", "2"],
      ],
    ],
    [url, [["text", "x&b=2"]]],
    [
      url,
      [
        ["text", "x"],
        ["b", "2"],
        ["b", ""],
      ],
    ],
    [
      url,
      [
        ["b", "2"],
        ["text", "x"],
      ],
    ],
    [
      `${url}&team=1`,
      [
        ["text", "x"],
        ["b", "2"],
      ],
    ],
    [
      `${url}&team=2`,
      [
        ["text", "x"],
        ["b", "2"],
      ],
    ],
    [
      url,
      [
        ["text", "x"],
        ["doc", file("a.txt", "text/plain", "aaa")],
      ],
    ],
    [
      url,
      [
        ["text", "x"],
        ["doc", file("a.txt", "text/plain", "bbb")],
      ],
    ],
    [
      url,
      [
        ["text", "x"],
        ["doc", file("b.txt", "text/plain", "aaa")],
      ],
    ],
    [
      url,
      [
        ["text", "x"],
        ["doc", file("a.txt", "text/html", "aaa")],
      ],
    ],
  ];
  const send = ([to, entries]: (typeof presses)[number]) => {
    const body = new FormData();
    for (const [name, value] of [...Object.entries(fields), ...entries]) body.append(name, value);
    return ann.ask(to, { method: "POST", body }, { Origin: origin });
  };
  for (let round = 0; round < 2; round++) {
    for (const press of presses) expect((await send(press)).status).toBeOneOf(round ? [409] : [303]);
    expect(desk.runs).toHaveLength(presses.length);
  }
});

test("of three presses while the first one fails, one more runs", async () => {
  const ann = new Browser();
  const form = await ann.open("/private/");
  await ann.press(form, { text: "first" });
  desk.failures = 1;
  const { promise, resolve } = Promise.withResolvers<void>();
  desk.gate = promise;
  const answers = [1, 2, 3].map(() => ann.press(form, { text: "a" }, false));
  while (!runsOf("a").length) await Bun.sleep(1);
  resolve();
  expect((await Promise.all(answers)).map((it) => it!.status).sort()).toEqual([303, 303, 422]);
  expect(runsOf("a")).toHaveLength(2);
});

test("an answer that is a page is given once, and the second press asks", async () => {
  const ann = new Browser();
  const form = await ann.open("/private/");
  const fields = { text: "key", how: "page" };
  expect((await ann.press(form, fields, false))!.html).toBe("Your key: 1");
  const again = await ann.press(form, fields);
  expect([again!.status, again!.html.includes(ASKS), again!.html.includes("Your key")]).toEqual([409, true, false]);
});

test("a browser that is new sends its form twice, once more and never again, and nobody else does", async () => {
  const navigates = { Origin: origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate" };
  const send = (
    path: string,
    headers: Record<string, string> = navigates,
    body: BodyInit = new URLSearchParams({ text: "a" }),
  ) => fetch(origin + path, { method: "POST", redirect: "manual", headers, body });
  const first = await send("/shared/?_action=order&_shared&team=1");
  expect([first.status, first.headers.get("location"), first.headers.get("cache-control")]).toEqual([
    307,
    "?_action=order&_shared&team=1&_b=1",
    "private, no-store",
  ]);
  expect(first.headers.getSetCookie().join()).toMatch(/^__Host-bj_sent=[^;]+; .*HttpOnly.*SameSite=Lax/);
  expect(first.headers.getSetCookie().join()).not.toMatch(/Max-Age|Expires/);
  // Nothing of the site ran, not even middleware.
  expect([desk.runs, desk.passes]).toEqual([[], 0]);
  // Scripts, curl and webhooks, a request for the second time, and what isn't the action of a page.
  const { "Sec-Fetch-Mode": _, ...script } = navigates;
  expect((await send("/shared/?_action=order&_shared", script)).status).toBe(303);
  expect((await send("/shared/?_action=order&_shared", {})).status).toBe(303);
  expect((await send("/shared/?_action=order&_shared&_b=1&team=2")).status).toBe(303);
  expect(desk.runs.at(-1)!.url).not.toMatch(/_b|_shared/);
  expect(desk.runs.at(-1)!.url).toContain("team=2");
  // The site gets the query as the browser wrote it, which it may have signed.
  const query = "?q=%FF&flag&p=a/b&c=%2B+%20&_action=order";
  const asked = await send(`/shared/${query}`);
  expect(asked.headers.get("location")).toBe(`${query}&_b=1`);
  await send(`/shared/${query}&_shared&_b=1`);
  expect(desk.runs.at(-1)!.url).toStartWith(`${origin}/shared/${query} `);
  // A cookie that we didn't write is none.
  for (const cookie of ["a.b.c", "x".repeat(5000), `${crypto.randomUUID()}.${"y".repeat(36)}`]) {
    expect((await send("/private/", { ...navigates, cookie: `__Host-bj_sent=${cookie}` })).status).toBe(307);
  }
  expect((await send("/api/hook")).status).toBe(200);
  expect((await send("/hook")).status).toBe(200);
  expect((await send("/own/")).status).toBe(200);
  expect((await send("/orders/1/")).status).toBe(405);
  // No path can lead it to another host.
  const answer = await send("//evil.example/shared/?_action=order");
  expect(answer.headers.get("location") ?? "").not.toMatch(/^[\\/]{2}/);
});

test("a form that a function of the site passes on to a formAction() runs once too, for a browser that is new", async () => {
  for (const path of ["/wrapped/", "/wrapped/shared/"]) {
    const guest = new Browser();
    const form = await guest.open(path);
    const presses = await Promise.all([1, 2, 3].map(() => guest.press(form, { text: path })));
    const answer = presses.findLast((it) => it !== undefined);
    expect([answer?.status, ordersIn(answer!)[0]]).toEqual([303, desk.runs.length]);
    isRepeat(await guest.press(form, { text: path }, false), { ...answer!, cookies: [] });
    expect(runsOf(path)).toHaveLength(1);
  }
});

test("a new browser gets no answer before its whole form has arrived, and one that is too large a refusal at once", async () => {
  const { port } = new URL(origin);
  const send = async (stated: number) => {
    let heard = "";
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: Number(port),
      socket: { data: (_, piece) => void (heard += piece) },
    });
    socket.write(
      `POST /shared/?_action=order HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nSec-Fetch-Site: same-origin\r\nSec-Fetch-Mode: navigate\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${stated}\r\n\r\ntext=`,
    );
    await Bun.sleep(150);
    return { socket, heard: () => heard };
  };
  const form = await send(20_005);
  expect(form.heard()).toBe("");
  // It is thrown away, so it takes no room from others.
  expect(arrivingBodies.heldBytes + bodyMemory.heldBytes).toBe(0);
  form.socket.write("a".repeat(20_000));
  while (!form.heard()) await Bun.sleep(5);
  expect(form.heard()).toStartWith("HTTP/1.1 307 ");
  form.socket.end();
  // More than the largest limit in any other test.
  const large = await send(2 ** 52);
  while (!large.heard()) await Bun.sleep(5);
  expect(large.heard()).toStartWith("HTTP/1.1 413 ");
  large.socket.end();
  expect(desk.runs).toEqual([]);
});

test.each(["/private/", "/shared/"])("a browser that refuses cookies can still send the form of %s", async (path) => {
  const bob = new Browser(false);
  const sent = await bob.press(await bob.open(path), { text: "a" });
  expect(sent!.status).toBe(303);
  expect(runsOf("a")).toHaveLength(1);
});

test("the form in the answer of a shared page is for one visitor, as it is on a private page", async () => {
  const [ann, bob] = [new Browser(), new Browser()];
  const shared = await ann.open("/shared/");
  expect([shared.fields, shared.url]).toEqual([{}, `${origin}/shared/?_action=order&_shared`]);
  desk.failures = 2;
  const forms = [ann, bob].map(async (by) => by.formIn((await by.press(shared, { text: "a" }))!.html, shared.url));
  const [ofAnn, ofBob] = await Promise.all(forms);
  expect(ofAnn!.fields._token).toMatch(/^[\w-]{20,}\.0$/);
  expect(ofAnn!.url).not.toContain("_shared");
  expect(ofBob!.fields._token).not.toBe(ofAnn!.fields._token);
  await bob.signIn("bob");
  expect(status(await bob.press(ofAnn!, { text: "of Ann" }))).toEqual([409, null, null]);
  expect(status(await ann.press(ofAnn!, { text: "of Ann" }))).toEqual([303, "/orders/3/", "3"]);
  // The page that everybody gets is still the same.
  expect((await bob.open("/shared/")).fields).toEqual({});
});

test("a button that runs another action of a shared page works without JavaScript", async () => {
  const ann = new Browser();
  for (const path of ["/buttons/", "/static/"]) {
    const html = await (await ann.ask(origin + path)).text();
    const url = new URL(/<button formaction="?([^"\s>]+)/i.exec(html)![1]!.replaceAll("&amp;", "&"), origin + path)
      .href;
    expect(status(await ann.press({ url, fields: {}, user: "" }, { text: path }))[1]).toStartWith("/orders/");
  }
  expect(desk.runs.map(({ text }) => text)).toEqual(["/buttons/", "/static/"]);
});

test("a plain form runs for nobody, and the author hears it before a visitor does", async () => {
  const ann = new Browser();
  const plain = await ann.open("/plain/");
  expect(status(await ann.press(plain, { text: "a" }))).toEqual([409, null, null]);
  expect(desk.runs).toEqual([]);
  await Bun.write(`${root}/dev/site.tsx`, SITE);
  using inDev = await dev(`${root}/dev`, 0);
  const headers = { Origin: inDev.url.origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate" };
  const body = new URLSearchParams({ text: "a" });
  const answer = await fetch(new URL("/plain/?_action=order&_b=1", inDev.url), { method: "POST", headers, body });
  expect(answer.status).toBe(500);
  expect(await answer.text()).toContain("import { Form } from");
  expect(desk.runs).toEqual([]);
});

/** Sends a form without a server, so that thousands of them are quick and time can stand still. */
async function sendTo(
  action: ReturnType<typeof formAction>,
  peerIp: string,
  fields: Record<string, string | File>,
  cookie = "",
  visitorSource: VisitorSource = null,
) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  const request = new Request("http://localhost/shop/", { method: "POST", headers: { cookie }, body });
  return runRequestScope({ request, locals: {}, peerIp, visitorSource }, async ({ cookies }) => {
    const answer = await action(request, { params: {}, locals: {}, cookies, result: undefined } as never);
    const [browser] = cookies.toSetCookieHeaders().filter((line) => line.includes("bj_sent="));
    return {
      status: (answer as Response).status,
      values: answer instanceof Response ? undefined : (answer as FormFailure).values,
      cookie: browser?.split(";", 1)[0],
      cookies: cookies.toSetCookieHeaders().join(),
    };
  });
}

test("what a script sends as JSON is a call, which runs each time, and an action can refuse it", async () => {
  const items: unknown[] = [];
  const send = (accept?: "form") => {
    const action = formAction(({ item }) => void items.push(item), { accept });
    const headers = { "content-type": "application/json" };
    const request = new Request("http://localhost/shop/", { method: "POST", headers, body: '{"item":"tea"}' });
    return runRequestScope({ request, locals: {}, visitorSource: null }, ({ cookies }) =>
      action(request, { params: {}, locals: {}, cookies, result: undefined } as never),
    );
  };
  expect([await send(), await send(), await send("form")].map((it) => (it as { status: number }).status)).toEqual([
    303, 303, 415,
  ]);
  expect(items).toEqual(["tea", "tea"]);
});

test("the fields of a form that a script sends to an endpoint run once, for its visitor, and every press hears the same", async () => {
  const ann = new Browser(true, "a-page");
  const note = async (by: Browser, form: OpenForm, more: Record<string, string>, arrives = true) =>
    (await by.press({ ...form, url: `${origin}/api/notes` }, more, arrives))!;
  for (const path of ["/private/", "/shared/"]) {
    const form = { ...(await ann.open(path)) };
    // A shared page has no key of its own, and its script makes one.
    form.fields = { _token: form.fields._token ?? `${crypto.randomUUID()}.` };
    const open = Promise.withResolvers<void>();
    desk.gate = open.promise;
    const presses = [note(ann, form, { text: path }, false), note(ann, form, { text: path }, false)];
    while (!runsOf(path).length) await Bun.sleep(5);
    open.resolve();
    const [first, second] = await Promise.all(presses);
    const third = await note(ann, form, { text: path });
    const order = desk.runs.findIndex((run) => run.text === path) + 1;
    for (const it of [first!, second!, third]) {
      expect([it.status, it.html]).toEqual([200, JSON.stringify({ ok: true, data: { order } })]);
      expect(it.response.headers.get("content-type")).toStartWith("application/json");
      expect(it.cookies).toContain(`own=${order}`);
    }
    expect(runsOf(path)).toHaveLength(1);
  }
  desk.gate = undefined;

  // What can't be given again isn't run again either.
  for (const how of ["long", "own"]) {
    const form = await ann.open("/private/");
    expect((await note(ann, form, { text: how, how })).status).toBe(200);
    const again = await note(ann, form, { text: how, how });
    expect([again.status, JSON.parse(again.html).code]).toEqual([409, "already-sent"]);
    expect(runsOf(how)).toHaveLength(1);
  }

  desk.failures = 1;
  const failing = await ann.open("/private/");
  expect((await note(ann, failing, { text: "fails" })).status).toBe(422);
  expect((await note(ann, failing, { text: "fails" })).status).toBe(200);
  expect(runsOf("fails")).toHaveLength(2);

  const ofAnn = await ann.open("/private/");
  await ann.signIn("bob");
  const refused = await note(ann, ofAnn, { text: "of ann" });
  expect([refused.status, JSON.parse(refused.html).code]).toEqual([409, "other-visitor"]);
  expect(refused.html).not.toContain("of ann");
  expect(runsOf("of ann")).toHaveLength(0);

  // Another program sends fields without a key, and each time counts.
  for (let times = 0; times < 2; times++) {
    const answer = await fetch(`${origin}/api/notes`, { method: "POST", body: new URLSearchParams({ text: "plain" }) });
    expect(((await answer.json()) as { ok: boolean }).ok).toBe(true);
  }
  expect(runsOf("plain")).toHaveLength(2);
});

test("while the site can't say who a visitor is, a form of theirs doesn't run, and later the same form does", async () => {
  let runs = 0;
  const action = formAction(() => void runs++);
  const send = (visitorSource: VisitorSource) => sendTo(action, "10.0.0.9", { _token: "k.0" }, "", visitorSource);
  const away = () => Promise.reject(new Error("The session store is away"));
  expect((await send(away)).status).toBe(503);
  expect(runs).toBe(0);
  await send(() => null);
  expect(runs).toBe(1);
});

test("a visitor who sends thousands of forms doesn't make another visitor's double click run twice", async () => {
  const orders: string[] = [];
  const isPaid = Promise.withResolvers<void>();
  const order = formAction(async ({ item }) => {
    orders.push(String(item));
    if (item === "slow") await isPaid.promise;
  });
  const send = (peerIp: string, item: string, key: string) => sendTo(order, peerIp, { item, _token: `${key}.0` });
  await send("192.0.2.1", "book", "one");
  const first = send("192.0.2.1", "slow", "two");
  while (!orders.includes("slow")) await Bun.sleep(1);
  for (let sent = 0; sent < 17_000; sent += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, i) => send("192.0.2.66", "flood", `${sent + i}`)));
  }
  const again = [send("192.0.2.1", "book", "one"), send("192.0.2.1", "slow", "two")];
  isPaid.resolve();
  expect((await first).status).toBe(303);
  expect((await Promise.all(again)).map((it) => it.status)).toEqual([409, 409]);
  expect(orders.filter((item) => item !== "flood")).toEqual(["book", "slow"]);
});

test("a form that runs for minutes stays claimed, and a server that dies holds it for one minute at most", async () => {
  const kept: { held?: string; value: string; forMs: number }[] = [];
  setFormStore({ swap: (_key, held, value, forMs) => void kept.push({ held, value, forMs }) });
  const { promise, resolve } = Promise.withResolvers<void>();
  let isRunning = false;
  const slow = formAction(async () => ((isRunning = true), promise));
  const timers = spyOn(globalThis, "setInterval");
  const stopped = spyOn(globalThis, "clearInterval");
  const answer = sendTo(slow, "192.0.2.1", { _token: "slow.0" });
  while (!isRunning) await Bun.sleep(1);
  const [say, every] = timers.mock.calls[0]!;
  const [claim] = kept;
  expect(claim!.forMs).toBeLessThanOrEqual(60_000);
  // Twice in that time may fail, and the form is still claimed.
  expect(every).toBeLessThanOrEqual(claim!.forMs / 3);
  (say as () => void)();
  expect(kept.at(-1)).toEqual({ ...claim!, held: claim!.value });
  resolve();
  await answer;
  expect(stopped).toHaveBeenCalledWith(timers.mock.results[0]!.value);
  timers.mockRestore();
  stopped.mockRestore();
});

test("the cookies of an answer are forgotten after 30 seconds, and that the form ran is not", async () => {
  let orders = 0;
  const order = formAction((_input, { cookies }) => cookies.set("order", String(++orders)));
  const { cookie } = await sendTo(order, "192.0.2.1", { _token: "first.0" });
  const send = () => sendTo(order, "192.0.2.1", { item: "tea", _token: "second.0" }, cookie);
  jest.useFakeTimers();
  try {
    await send();
    jest.advanceTimersByTime(29_000);
    expect(await send()).toMatchObject({ status: 303, cookies: expect.stringContaining("order=2") });
    jest.advanceTimersByTime(2_000);
    expect(await send()).toMatchObject({ status: 409, cookies: expect.not.stringContaining("order=") });
  } finally {
    jest.useRealTimers();
  }
  expect(orders).toBe(2);
});

test("a second press gets the first answer, also when the validator would find the name taken by then", async () => {
  const names = new Set<unknown>();
  const signUp = formAction(
    async ({ name }) => (names.has(name) ? fail({ name: "Taken" }) : { name }),
    async ({ name }, { cookies }) => {
      names.add(name);
      cookies.set("login", String(name));
    },
  );
  const { cookie } = await sendTo(signUp, "192.0.2.1", { name: "first", _token: "one.0" });
  const send = (key: string) => sendTo(signUp, "192.0.2.1", { name: "ann", _token: `${key}.0` }, cookie);
  for (const answer of [await send("two"), await send("two")]) {
    expect(answer).toMatchObject({ status: 303, cookies: expect.stringContaining("login=ann") });
  }
  expect((await send("three")).status).toBe(422);
});

test("a form of another visitor reaches no validator, and nothing of it comes back", async () => {
  const seen: unknown[] = [];
  const save = formAction(
    (input) => (seen.push(input), fail({ text: "Too short" })),
    () => {},
    { keep: ["text"] },
  );
  const answer = await sendTo(save, "192.0.2.1", { text: "of Ann", _token: "key.mark-of-ann" });
  expect([answer.status, JSON.stringify(answer).includes("of Ann"), seen]).toEqual([409, false, []]);
});

test("nothing of a form stays in memory once it is answered, only that it ran", async () => {
  const files: WeakRef<object>[] = [];
  const save = formAction(({ file }) => void files.push(new WeakRef(file as File)));
  for (let sent = 0; sent < 20; sent++) {
    await sendTo(save, "192.0.2.1", { file: new File(["secret"], "a.txt"), _token: `${sent}.0` });
  }
  for (let round = 0; round < 5; round++) {
    await Bun.sleep(1);
    Bun.gc(true);
  }
  expect(files).toHaveLength(20);
  // The last ones may still be on the stack.
  expect(files.filter((file) => file.deref()).length).toBeLessThan(5);
});

test("a flood from all networks of one holder of addresses makes nobody else's form forgotten", () => {
  const group = () => Math.floor(Math.random() * 0x10000).toString(16);
  const store = memoryOnceStore();
  const hold = (key: string, holder: string) => store.swap(key, undefined, "sent", 600_000, holder);
  const others = Array.from({ length: 300 }, (_, index) => ({
    key: `other-${index}`,
    holder: index % 2 ? `203.0.${index % 256}.7` : `2a00:${group()}:${group()}:${group()}:0:0:0:0/64`,
  }));
  const flood = (length: number) => {
    const networks = Array.from({ length: 5 }, () => `2001:${group()}`);
    for (let sent = 0; sent < length; sent++) {
      const network = networks[sent % networks.length]!;
      hold(`flood-${crypto.randomUUID()}`, `${network}:${group()}:${group()}:0:0:0:0/64`);
    }
  };
  // Some come before the flood, some while it goes on and some once everything is full.
  for (const part of [others.slice(0, 100), others.slice(100, 200), others.slice(200)]) {
    for (const { key, holder } of part) hold(key, holder);
    flood(20_000);
  }
  expect(others.filter(({ key }) => store.swap(key, undefined, "again", 1000) === undefined)).toEqual([]);
});

test("what is remembered has a limit in size, and whoever takes the most of it loses theirs first", () => {
  const kept = new OneTimeKeys<{ keys: string[]; holder: string; expiresAt: number }>(10);
  const add = (key: string, holder: string, places: number) =>
    kept.add({ keys: [key], holder, expiresAt: Number.POSITIVE_INFINITY }, places);
  add("small", "ann", 1);
  for (const key of ["a", "b", "c"]) add(key, "flood", 4);
  expect(["small", "a", "b", "c"].map((key) => Boolean(kept.get(key)))).toEqual([true, false, true, true]);

  // What ran out makes room before anything that didn't.
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const later = new OneTimeKeys<{ keys: string[]; holder: string; expiresAt: number }>(10);
  later.add({ keys: ["old"], holder: "bob", expiresAt: 500 });
  clock.mockReturnValue(2000);
  for (const key of ["a", "b"]) later.add({ keys: [key], holder: "ann", expiresAt: 9000 }, 5);
  expect(["old", "a", "b"].map((key) => Boolean(later.get(key)))).toEqual([false, true, true]);
  clock.mockRestore();
});

test("a second click within a second of the first, or of its end when it takes longer, gets the same answer", async () => {
  for (const works of [0, 5000]) {
    const ann = new Browser();
    const form = await ann.open("/private/");
    const { promise, resolve } = Promise.withResolvers<void>();
    desk.gate = promise;
    const start = realNow();
    const at = (ms: number) => setClock(() => start + works + ms);
    setClock(() => start);
    const text = `takes ${works}`;
    const first = ann.press(form, { text });
    while (!runsOf(text).length) await new Promise((next) => setImmediate(next));
    at(0);
    resolve();
    isRepeat(await ann.press(form, { text }), await first);
    at(900);
    isLedAgain(await ann.press(form, { text }), await first);
    at(1100);
    expect((await ann.press(form, { text }))!.status).toBe(409);
    expect(runsOf(text)).toHaveLength(1);
    resetClock();
  }
});

test("a double click gets the same answer when the session ended elsewhere while the first one ran", async () => {
  for (const how of ["", "no cookie"]) {
    const text = `ends ${how}`;
    const open = Promise.withResolvers<void>();
    desk.gate = open.promise;
    const [ann, laptop] = [new Browser(), new Browser()];
    await ann.signIn("ann");
    laptop.jar = new Map(ann.jar);
    const form = await ann.open("/private/");
    const pressing = ann.press(form, { text, how }, false);
    while (!runsOf(text).length) await Bun.sleep(5);
    await laptop.signOut();
    open.resolve();
    const first = await pressing;
    expect(await ann.user()).toBe("nobody");
    isRepeat(await ann.press(form, { text, how }), first);
    // Whoever opens a page after that is somebody else.
    await ann.open("/private/");
    const ofGuest = (await ann.press(form, { text, how }))!;
    expect([how, ofGuest.status, ordersIn(ofGuest)]).toEqual([how, 409, []]);
    expect(runsOf(text)).toHaveLength(1);
  }
});

test("a repeated answer never puts an older cookie back over a newer one, and brings those that got lost", async () => {
  for (const arrives of [true, false]) {
    const ann = new Browser();
    ann.jar.set("own", "0");
    const form = await ann.open("/private/");
    const fields = { text: `${arrives}`, how: "sign in" };
    const first = await ann.press(form, fields, arrives);
    // A page renews one of them in the meantime.
    ann.jar.set("own", "newer");
    const again = await ann.press(form, fields);
    expect(again!.location).toBe(first!.location);
    expect(ann.jar.get("own")).toBe("newer");
    expect(ann.jar.get("sent")).toBe(first!.order!);
    expect(await ann.user()).not.toBe("nobody");
    expect(runsOf(fields.text)).toHaveLength(1);
  }

  // A form elsewhere never brings this one, so nothing tells whether it changed. It came with the answer.
  const ann = new Browser();
  const form = await ann.open("/private/");
  const fields = { text: "basket", how: "line basket=old; Path=/basket/" };
  expect((await ann.press(form, fields))!.cookies).toContain("basket=old");
  ann.jar.delete("basket");
  const again = await ann.press(form, fields);
  expect([again!.status, again!.cookies.includes("basket=old")]).toEqual([303, false]);
});

test("only the browser that sent a form hears where it led, and only while its visitor is there", async () => {
  const [ann, laptop] = [new Browser(), new Browser()];
  await ann.signIn("ann");
  const form = await ann.open("/private/");
  // She is signed in with the same session on both.
  laptop.jar = new Map(ann.jar);
  const lost = await ann.press(form, { text: "a" }, false);
  const elsewhere = await laptop.press(form, { text: "a" });
  expect([elsewhere!.status, ordersIn(elsewhere!)]).toEqual([409, []]);
  waitTwoSeconds();
  isRepeat(await ann.press(form, { text: "a" }), lost);
  expect(ordersIn((await ann.press(form, { text: "a" }))!)).toEqual([Number(lost!.order)]);
  await ann.signIn("bob");
  const toBob = await ann.press(form, { text: "a" });
  expect([toBob!.status, ordersIn(toBob!)]).toEqual([409, []]);
  expect(runsOf("a")).toHaveLength(1);
});

test("whoever is there after a session ended elsewhere, while its form ran, hears nothing of the answer", async () => {
  for (const url of ["/private/", "/api/notes"])
    for (const hasOpened of [true, false])
      for (const [isLater, how] of [
        [false, ""],
        [true, ""],
        [false, "forgets"],
        [true, "forgets"],
      ] as const) {
        const text = `${url} ${hasOpened} ${isLater} ${how}`;
        const open = Promise.withResolvers<void>();
        desk.gate = open.promise;
        const isCall = url === "/api/notes";
        const [ann, laptop] = [new Browser(true, isCall ? "a-page" : undefined), new Browser()];
        await ann.signIn("ann");
        laptop.jar = new Map(ann.jar);
        ann.jar.set("wizard_step", "2");
        const page = await ann.open("/private/");
        const form = isCall ? { ...page, url: origin + url } : page;
        const first = ann.press(form, { text, how });
        while (!runsOf(text).length) await Bun.sleep(5);
        await laptop.signOut();
        open.resolve();
        expect(ordersIn((await first)!), text).not.toBeEmpty();
        // A guest opens a page at this browser, or presses in the one that is still there.
        if (hasOpened) await ann.open("/private/");
        if (isLater) waitTwoSeconds();
        const ofGuest = (await ann.press(form, { text, how }))!;
        resetClock();
        expect([text, ofGuest.status, ordersIn(ofGuest)]).toEqual([text, 409, []]);
        if (isCall) expect(JSON.parse(ofGuest.html), text).toMatchObject({ ok: false, code: "other-visitor" });
        expect(ofGuest.html, text).not.toContain('"order"');
        expect(runsOf(text), text).toHaveLength(1);
      }
});

test("a cookie that no browser would take doesn't make a form fail that ran", async () => {
  for (const line of ["flag", "a b=c; Path=/", "=x", "flag; Path=/"]) {
    const ann = new Browser();
    const form = await ann.open("/private/");
    const lost = await ann.press(form, { text: line, how: `line ${line}` }, false);
    expect(lost!.status, line).toBe(303);
    const again = await ann.press(form, { text: line, how: `line ${line}` }, false);
    isRepeat(again, lost);
    expect(again!.response.headers.getSetCookie(), line).toContain(line);
    expect(runsOf(line), line).toHaveLength(1);
  }
});

test("a form that ran is remembered and answered, also when its answer can't be kept", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  const { update } = Bun.CryptoHasher.prototype;
  // The first thing of the answer that is worked on.
  using _breaks = spyOn(Bun.CryptoHasher.prototype, "update").mockImplementation(function (
    this: Bun.CryptoHasher,
    ...of
  ) {
    if (String(of[0]).startsWith('["own"')) throw new Error("No room");
    return update.apply(this, of);
  });
  for (const path of ["/private/", "/shared/"]) {
    const ann = new Browser();
    const form = await ann.open(path);
    const first = await ann.press(form, { text: path });
    expect(first!.status, path).toBe(303);
    const second = await ann.press(form, { text: path });
    expect([second!.status, second!.html.includes(ASKS)], path).toEqual([409, true]);
    expect(runsOf(path), path).toHaveLength(1);
  }
  expect(log.mock.calls.map(String)).toEqual([1, 2].map(() => expect.stringContaining("No room")));
});

test("a store that fails or falls silent after the claim costs the visitor no answer, and is reported once", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  const fails = () => Promise.reject(new Error("The store is away"));
  const isSilent = () => new Promise<never>(() => {});
  // What happens to the answer and the one for a double click, then to the note that the form ran.
  for (const [answer, ran, second] of [
    [fails, undefined, ASKS],
    [isSilent, undefined, ASKS],
    [fails, fails, "This form is still being worked on."],
  ] as const) {
    log.mockClear();
    const store = sqliteAtomicStore(":memory:");
    const breaks = [undefined, answer, answer, ran];
    setFormStore({ swap: (...change) => (breaks.shift() ?? (() => store.swap(...change)))() });
    const ann = new Browser();
    const form = await ann.open("/private/");
    const text = `${answer}${ran}`;
    expect((await ann.press(form, { text }))!.status, text).toBe(303);
    const later = spyOn(performance, "now").mockImplementation(() => realNow() + later.mock.calls.length * 500);
    const asks = await ann.press(form, { text });
    later.mockRestore();
    expect([asks!.status, asks!.html.includes(second)], text).toEqual([409, true]);
    expect(runsOf(text), text).toHaveLength(1);
    expect(log, text).toHaveBeenCalledTimes(1);
  }
});

test("a press that waits for the first one doesn't run the form when the store fails meanwhile, and gets the first answer", async () => {
  using _ = spyOn(console, "error").mockImplementation(() => {});
  const store = sqliteAtomicStore(":memory:");
  let isAway = false;
  let failures = 0;
  const found: unknown[] = [];
  setFormStore({
    swap: async (...change) => {
      if (isAway) throw new Error(`The store is away ${++failures}`);
      found.push(await store.swap(...change));
      return found.at(-1) as string | undefined;
    },
  });
  const ann = new Browser();
  const { promise, resolve } = Promise.withResolvers<void>();
  desk.gate = promise;
  const form = await ann.open("/private/");
  const first = ann.press(form, { text: "a" });
  while (!runsOf("a").length) await Bun.sleep(1);
  const second = ann.press(form, { text: "a" });
  while (!found.some((it) => String(it).startsWith("runs:"))) await Bun.sleep(1);
  isAway = true;
  while (failures < 3) await Bun.sleep(1);
  isAway = false;
  resolve();
  isRepeat(await second, await first);
  expect(runsOf("a")).toHaveLength(1);
});

test("a form that comes after the rest of its page runs once, also when the browser moved to that page", async () => {
  const moved: Record<string, string> = { "X-Bloodjet-Nav": "1", "X-Bloodjet-Parts": "1" };
  for (const headers of [{}, moved]) {
    const ann = new Browser();
    await ann.signIn("ann");
    const answer = await ann.ask(`${origin}/late/`, {}, headers);
    ann.take(answer);
    const form = await ann.formIn(await answer.text(), `${origin}/late/`);
    const text = JSON.stringify(headers);
    const lost = await ann.press(form, { text }, false);
    isRepeat(await ann.press(form, { text }), lost);
    expect([lost!.status, runsOf(text)], text).toEqual([303, [expect.objectContaining({ user: form.user })]]);
    // The part is Ann's too, not only the page around it.
    await ann.signIn("bob");
    expect((await ann.press(form, { text: `${text} as Bob` }))!.status, text).toBe(409);
    expect(runsOf(`${text} as Bob`), text).toEqual([]);
  }
});

test("a page that is the answer to a form and loads itself again doesn't send that form once more", async () => {
  if (skipIfNoChromium("answer reloads")) return;
  const src = `${import.meta.dir}/../src`;
  const runs: string[] = [];
  Object.assign(globalThis, { answerRuns: runs });
  const button = (name: string, hydrate: string) =>
    `"use client";
    import { useRouter } from "bloodjet/navigation";
    export const hydrate = ${JSON.stringify(hydrate)};
    export default function ${name}() {
      const router = useRouter();
      return <button id="${name}" data-words="the words of ${name}" onClick={() => router.refresh()}>Again</button>;
    }`;
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  for (const navigation of [true, false]) {
    const folder = `${import.meta.dir}/.forms-once-reload-${Bun.randomUUIDv7()}`;
    await Bun.write(`${folder}/Late.tsx`, button("Late", "visible"));
    await Bun.write(`${folder}/Now.tsx`, button("Now", "load"));
    await Bun.write(
      `${folder}/site.tsx`,
      `import { fail, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      import { Form } from "bloodjet/navigation";
      import Late from "./Late";
      import Now from "./Now";
      const action = formAction(({ text }) => {
        globalThis.answerRuns.push(text);
        return text === "refused" ? fail("Refused") : { ok: true };
      }, { keep: ["text"] });
      export default { navigation: ${navigation}, visitor: null, pages: [{
        path: "/", meta: { title: "Home" }, action,
        render: ({ result }) => <main>
          <p id="result">{result ? "answered" : "fresh"}</p>
          <Form reload><input name="text" value={result?.values?.text} /><button id="send">Send</button></Form><Now /><Late />
        </main>,
      }] };`,
    );
    await publish(folder);
    const late: string[] = [];
    for (const name of new Bun.Glob("**/*.js").scanSync(`${folder}/dist`)) {
      const text = await Bun.file(`${folder}/dist/${name}`).text();
      if (text.includes("the words of Late") && !text.includes("the words of Now")) late.push(`*${name}`);
    }
    expect(late).toHaveLength(1);
    const site = await start(folder, 0);
    try {
      for (const [text, isLost] of [
        ["refused", true],
        ["refused", false],
        ["taken", true],
        ["taken", false],
      ] as const) {
        runs.length = 0;
        using page = await openPage(chrome, await chrome.newContext());
        const seen = () =>
          page.run<unknown>(
            `[document.querySelector("#result").textContent, document.querySelector("[name=text]").value]`,
          );
        await page.open(site.url.href);
        await page.waitFor(`document.readyState === "complete"`);
        if (isLost) await page.blockRequests(late);
        await page.run(`document.querySelector("[name=text]").value = "${text}"`);
        await page.runSoon(`window.isOld = true; document.querySelector("#send").click()`);
        await page.waitFor(`!window.isOld && document.readyState === "complete"`);
        // Long enough for a page that is going to load itself again.
        if (isLost) await Bun.sleep(700);
        const what = `${navigation} ${text} ${isLost}`;
        expect(runs, what).toEqual([text]);
        if (text === "refused") expect(await seen(), what).toEqual(["answered", text]);
        if (isLost) continue;
        await page.runSoon(`document.querySelector("#Now").click()`);
        await page.waitFor(`document.querySelector("#result")?.textContent === "fresh"`);
        expect(runs, what).toEqual([text]);
      }
    } finally {
      await site.stop(true);
      await rmSafe(folder);
    }
  }
}, 60_000);
