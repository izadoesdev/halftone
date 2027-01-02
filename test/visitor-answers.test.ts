import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { cookiesAfter } from "../src/core/cookies";
import { start } from "../src/server/serve";
import { launchChrome, openPage } from "./_chrome";
import { rmSafe, skipIfNoChromium } from "./_platform";

/*
 * An answer belongs to whoever sent for it. When it arrives, somebody else can be at the same browser. `TEST_BROWSER=firefox`
 * or `webkit` takes that one from the Playwright that `TEST_PLAYWRIGHT` names.
 */

const root = mkdtempSync(join(tmpdir(), "bj-answers-"));
afterAll(() => rmSafe(root));
const src = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));

type Tab = {
  run<T>(code: string): Promise<T>;
  runFirst(code: string): Promise<unknown>;
  open(url: string): Promise<unknown>;
};
type OpenTabs = {
  /** Two tabs of a browser of their own. */
  withTabs<T>(use: (tab: Tab, other: Tab) => Promise<T>): Promise<T>;
  close(): Promise<unknown>;
};

async function launch(): Promise<OpenTabs> {
  const name = Bun.env.TEST_BROWSER;
  if (!name) {
    const chrome = await launchChrome();
    return {
      async withTabs(use) {
        const context = await chrome.newContext();
        const tab = await openPage(chrome, context);
        const other = await openPage(chrome, context);
        // While a tab goes to another host, Chrome may never answer what was asked before.
        const run = <T>(code: string) =>
          Promise.race([
            tab.run<T>(code),
            Bun.sleep(5000).then((): never => {
              throw new Error("The tab gave no answer");
            }),
          ]);
        try {
          return await use({ ...tab, run }, other);
        } finally {
          await chrome.closeContext(context);
        }
      },
      close: chrome.close,
    };
  }
  const browser = await (await import(Bun.env.TEST_PLAYWRIGHT!))[name].launch();
  const withTabs: OpenTabs["withTabs"] = async (use) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const open = async (): Promise<Tab> => {
      const page = await context.newPage();
      return {
        run: (code) => page.evaluate(code),
        runFirst: (code) => page.addInitScript(code),
        open: (url) => page.goto(url).catch(() => {}),
      };
    };
    try {
      return await use(await open(), await open());
    } finally {
      await context.close();
    }
  };
  return { withTabs, close: () => browser.close() };
}

/** Safari keeps no secure cookie of a page without HTTPS, so the other browsers come through a proxy. */
async function overHttps(dir: string) {
  let site: URL;
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  await Bun.$`openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -keyout ${key} -out ${cert}`.quiet();
  const proxy = Bun.serve({
    port: 0,
    tls: { key: Bun.file(key), cert: Bun.file(cert) },
    idleTimeout: 60,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.delete("accept-encoding");
      const { method, body } = request;
      return fetch(new URL(pathname + search, site), { method, headers, body, redirect: "manual" });
    },
  });
  return { url: proxy.url, stop: () => proxy.stop(true), leadsTo: (url: URL) => void (site = url) };
}

async function until(tab: Tab, condition: string, seconds = 15): Promise<void> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(50))
    // The tab may be between two pages.
    if (await tab.run<boolean>(`Boolean(${condition})`).catch(() => false)) return;
  throw new Error(`Never became true: ${condition}`);
}

const STORAGES = {
  fine: "",
  blocked: `Object.defineProperty(globalThis, "sessionStorage", { get() { throw new DOMException("no", "SecurityError"); } });`,
  // Each piece has a name of its own: one that grows is written anew with every piece, which takes most of a small machine.
  full: `if (!sessionStorage.f0) for (let size = 6_000_000, piece = 0; size >= 1; size = Math.floor(size / 2))
    for (;;) try { sessionStorage["f" + piece] = "x".repeat(size); piece++; } catch { break; }`,
};
/** `bare` is a request that knows nothing of this rule, so the table has to find its answer in somebody else's page. */
const KINDS = ["call", "form", "form fails", "result", "upload", "move", "move fails", "bare", "live text"] as const;
/** These lead to another address, which belongs to the sender as much as any text. */
const LEADING = [
  "endpoint leads on",
  "form leads on",
  "late part leads on",
  "result leads on",
  "move leads on",
  "move leads away",
] as const;
/** Who sends it from which page, and who is there when the answer comes. Some answers sign their sender in or out themselves. */
const TURNS = [
  ["nobody", "/", "nobody"],
  ["nobody", "/", "bob"],
  ["nobody", "/mine/", "bob"],
  ["ann", "/mine/", "ann"],
  ["ann", "/mine/", "bob"],
  ["ann", "/mine/", "nobody"],
  ["ann", "/", "ann"],
  ["ann", "/", "bob"],
  ["ann", "/", "nobody"],
  ["ann, signed in since,", "/", "ann"],
  ["ann, signed in since,", "/", "bob"],
  ["ann, signed in since,", "/", "nobody"],
  ["nobody", "/", "ann by the answer"],
  ["ann", "/", "nobody by the answer"],
  ["ann", "/mine/", "nobody by the answer"],
  ["nobody", "/", "bob, then ann by the answer"],
  ["ann", "/mine/", "bob, then nobody by the answer"],
] as const;

const SITE = `import { Defer, redirect } from ${src("index.tsx")};
import { fail, formAction } from ${src("batteries/forms")};
import { Form } from ${src("render/navigation")};
import Kit from "./kit";
/** Each login is a session of its own, and one that has ended is nobody's, whatever the browser still sends. */
const ended = new Set();
export const who = (cookies) => { const sid = cookies.get("sid"); return sid && !ended.has(sid) ? sid.split("-")[0] : "nobody"; };
export const sign = (cookies, user) => {
  ended.add(cookies.get("sid"));
  if (user === "nobody") cookies.delete("sid"); else cookies.set("sid", user + "-" + crypto.randomUUID(), { path: "/", httpOnly: false });
};
/** As many answers do. It says nothing about who somebody is. */
export const remember = (cookies) => cookies.set("theme", crypto.randomUUID(), { path: "/" });
const gates = (globalThis.$gates ??= {});
export const waitFor = (gate) => (gates[gate] ??= Promise.withResolvers()).promise;
const visited = (globalThis.$visited ??= new Set());
const action = formAction(async ({ gate, fails, signs, to, isLate }, { cookies }) => {
  const sender = who(cookies);
  if (!isLate) await waitFor(gate);
  if (signs) sign(cookies, signs);
  remember(cookies);
  if (isLate) return fail("late " + gate + " " + to);
  if (to) return redirect(to);
  return fails ? fail("answer for " + sender) : { ok: true, data: "answer for " + sender };
}, { maxBytes: 9999 });
const Fields = () => <><input name="gate" /><input name="fails" /><input name="signs" /><input name="to" /><input name="isLate" /><button>Send</button></>;
const page = (path, isShared) => ({ path, meta: { title: path }, action, revalidate: isShared ? 60 : undefined,
  render: async (ctx) => {
    const { result } = ctx, late = /late (\\S+) ([^"]+)/.exec(JSON.stringify(result ?? "")), gate = !isShared && ctx.searchParams.gate;
    if (gate) await waitFor(gate);
    const said = (it) => it?.ok ? "answer for " + (isShared ? "everybody" : who(ctx.cookies)) : JSON.stringify(it ?? "");
    return <main>
    <h1>{isShared ? "page of everybody" : "page of " + who(ctx.cookies)}</h1>
    <p>{said(result)}</p>
    <script type="text/plain" /><div data-live-id="text">{gate && said({ ok: true })}</div>
    <Form id="move"><Fields /></Form>
    <Form id="form"><p>{said(result)}</p>
      {late && <Defer fallback="soon">{async () => { await waitFor(late[1]); throw redirect(late[2]); }}</Defer>}<Fields /></Form>
    <Form id="result"><Fields /></Form>
    <textarea id="note" /><Kit />
  </main>; } });
export default {
  navigation: true, origin: ORIGIN,
  visitor: ({ headers }) => { const user = who(new Bun.CookieMap(headers.get("cookie") ?? "")); return user === "nobody" ? null : user; },
  pages: [page("/", true), page("/mine/"), { path: "/else/", meta: { title: "Else" }, body: "else" },
    { path: "/goal/", meta: { title: "Goal" }, render: ({ searchParams }) => (visited.add(searchParams.from), <h1>goal</h1>) }],
};`;

const KIT = `import { callAction, enhanceForm } from ${src("client/forms-client.ts")};
import { askForPage } from ${src("client/ask-for-page.ts")};
import { showText } from ${src("batteries/realtime-text.client.ts")};
import { uploadFile } from ${src("batteries/uploads.client.ts")};
export default (el) => {
  const show = (what) => el.append(typeof what === "string" ? what : JSON.stringify(what));
  const byId = (id) => document.getElementById(id);
  enhanceForm(byId("form"));
  enhanceForm(byId("result"), { onResult: show });
  const post = (gate, signs) => "/api/slow?gate=" + gate + (signs ? "&signs=" + signs : "");
  const send = (id, fails, host, isLate) => (gate, signs) => {
    const { elements } = byId(id);
    elements.to.value = host === undefined ? "" : host + "/goal/?from=" + gate; elements.isLate.value = isLate ? "1" : "";
    elements.gate.value = gate; elements.signs.value = signs; elements.fails.value = fails ? "1" : "";
    byId(id).requestSubmit();
  };
  globalThis.$isForHtml = (html) => askForPage(async (ask) => {
    const answer = await ask("", {}, async () => new Response(html));
    answer.markIn(html);
    return answer.mayUse();
  }, true);
  globalThis.$send = {
    call: (gate, signs) => callAction(post(gate, signs), {}).then(show),
    upload: (gate, signs) => uploadFile(post(gate, signs), new Blob(["x"]), { method: "POST" }).then(({ text }) => show(text), () => {}),
    bare: (gate, signs) => fetch(post(gate, signs), { method: "POST" }).then((answer) => answer.text()).then(show),
    "endpoint leads on": (gate, signs) =>
      callAction(post(gate, signs) + "&to=" + encodeURIComponent("/goal/?from=" + gate), {}).then(({ redirect }) => redirect && __bloodjetNav.push(redirect)),
    "live text": (gate) => {
      history.replaceState(null, "", "?gate=" + gate);
      void showText(document.querySelector("[data-live-id]"), { m: "text", l: "text" }).onResync();
    },
    "form leads on": send("form", false, ""), "late part leads on": send("form", false, "", true),
    "result leads on": send("result", false, ""), "move leads on": send("move", false, ""),
    "move leads away": send("move", false, location.origin.replace("localhost", "127.0.0.1")),
    form: send("form"), "form fails": send("form", true), result: send("result", true), move: send("move"), "move fails": send("move", true),
  };
};`;

/** What each document showed while somebody else was there, and what it showed at all. */
const WATCH = `(() => {
  const noted = globalThis.$noted = { wrong: [], answers: [] };
  const look = () => {
    const shown = document.documentElement && getComputedStyle(document.documentElement).display !== "none" ? document.body?.textContent ?? "" : "";
    const here = (document.cookie.match(/(?:^|; )sid=(\\w+)/) ?? [])[1] ?? "nobody";
    for (const [, of] of shown.matchAll(/answer for ([a-z]+?)(?=[^a-z]|$|Send)/g)) {
      if (!noted.answers.includes(of)) noted.answers.push(of);
      if (of !== "everybody" && of !== here && !globalThis.$signsIn) noted.wrong.push(of + "'s answer before " + here);
    }
  };
  new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  setInterval(look, 30);
})();`;

const OF_SITE = {
  "kit.tsx": `import { enhance } from ${src("index.tsx")};
export default enhance(import.meta, () => <output />, "./kit.client.ts");`,
  "kit.client.ts": KIT,
  "api/slow.ts": `import { remember, sign, waitFor, who } from "../site";
export const POST = async ({ url }, { cookies }) => {
  const { gate, signs, to } = Object.fromEntries(new URL(url).searchParams);
  const sender = who(cookies);
  await waitFor(gate);
  if (signs) sign(cookies, signs);
  remember(cookies);
  return to ? new Response(null, { status: 303, headers: { Location: to } }) : Response.json({ ok: true, data: "answer for " + sender });
};`,
  "api/sign.ts": `import { sign } from "../site";
export const GET = ({ url }, { cookies }) => {
  sign(cookies, new URL(url).search.slice(1));
  return new Response("signed");
};`,
};

async function openSite(site = SITE, files: Record<string, string> = OF_SITE) {
  const dir = mkdtempSync(join(root, "site-"));
  const proxy = Bun.env.TEST_BROWSER ? await overHttps(dir) : undefined;
  await Bun.write(join(dir, "site.tsx"), site.replace("ORIGIN", JSON.stringify(proxy?.url.origin) ?? "undefined"));
  for (const [name, source] of Object.entries(files)) await Bun.write(join(dir, name), source);
  await publish(dir);
  const server = await start(dir, 0);
  proxy?.leadsTo(server.url);
  return {
    url: proxy?.url ?? server.url,
    [Symbol.dispose]: () => void Promise.all([proxy?.stop(), server.stop(true)]),
  };
}

const pass = (gate: string) => {
  const gates = (globalThis as { $gates?: Record<string, PromiseWithResolvers<void>> }).$gates!;
  (gates[gate] ??= Promise.withResolvers<void>()).resolve();
};
async function signAs(tab: Tab, user: string): Promise<void> {
  const sign = () => tab.run(`fetch("/api/sign?${user}").then((answer) => answer.text())`);
  // The page of this tab may load anew for whoever came before, and that cuts off what it sends.
  await sign().catch(sign);
}
const SHOWS = `getComputedStyle(document.documentElement).display !== "none" && document.querySelector("h1")?.textContent`;

test.each(Object.keys(STORAGES) as (keyof typeof STORAGES)[])(
  "an answer goes to whoever sent for it and to nobody who came after them, with %s storage",
  async (storage) => {
    if (skipIfNoChromium("visitor-answers")) return;
    using site = await openSite();
    const browser = await launch();
    const at = (path: string) => new URL(path, site.url).href;
    const cases = [...KINDS, ...LEADING]
      .flatMap((kind) => TURNS.map((turn) => ({ kind, turn })))
      .filter(
        // Its text is the same for everybody there, and a page that is only asked for signs nobody in.
        ({ kind, turn: [, path, then] }) => kind !== "live text" || (path !== "/" && !then.endsWith("by the answer")),
      );
    const visited = () => (globalThis as { $visited?: Set<string> }).$visited!;
    const wrong: string[] = [];
    let found = 0;
    const play = async ({ kind, turn: [by, path, then] }: (typeof cases)[number], tab: Tab, other: Tab) => {
      const [sender] = by.split(",") as [string];
      const what = `${kind}, sent by ${by} on ${path}, ${then} is there`;
      const [there, signs = ""] = then.endsWith(" by the answer")
        ? [then.split(", ")[0]!, then.split(" ").at(-4)!]
        : [then];
      const isBetween = Boolean(signs) && then.includes(",");
      const signsItself = Boolean(signs) && !isBetween;
      await other.open(at("/else/"));
      if (by === sender) await signAs(other, sender);
      await tab.runFirst(WATCH + STORAGES[storage]);
      await tab.open(at(path));
      await until(tab, `globalThis.$send && globalThis.__bloodjetNav?.push`);
      if (by !== sender) await signAs(other, sender);
      const gate = crypto.randomUUID();
      const began = await tab.run<number>("performance.timeOrigin");
      await tab.run(`void (globalThis.$signsIn = ${signsItself}, $send["${kind}"]("${gate}", "${signs}"))`);
      await Bun.sleep(150);
      if (then !== sender && !signsItself) {
        await signAs(other, there);
        await Bun.sleep(1300);
        // Nothing cuts off what is on its way, and a resync has only asked for the page.
        if (!/bare|live/.test(kind) && (await tab.run<number>("performance.timeOrigin").catch(() => 0)) !== began)
          wrong.push(`${what}: the page is gone before the answer is there`);
        // A guest who signs in may still see their own page.
        const shown = await tab.run<string | false>(SHOWS).catch(() => false as const);
        if (sender !== "nobody" && shown === `page of ${sender}` && kind !== "bare")
          wrong.push(`${what}: the page stays while the answer is on its way`);
      }
      pass(gate);
      const noted = () =>
        tab.run<{ wrong: string[]; answers: string[] }>("globalThis.$noted").catch(() => ({ wrong: [], answers: [] }));
      const isOwn = then === sender || signsItself;
      // One that signs somebody in comes with their page, except for a script that only asked for the answer.
      const leadsOn = / leads /.test(kind);
      const isShown = isOwn && !leadsOn && !(signsItself && /form|move/.test(kind));
      for (const end = Date.now() + 8000; isShown && !(await noted()).answers.length && Date.now() < end; )
        await Bun.sleep(50);
      for (const end = Date.now() + 8000; isOwn && leadsOn && !visited().has(gate) && Date.now() < end; )
        await Bun.sleep(50);
      if (!isShown) await Bun.sleep(900);
      if (leadsOn && visited().has(gate) !== isOwn)
        wrong.push(`${what}: ${isOwn ? "nobody follows" : `${then} follows`} the address in the answer`);
      const seen = await noted();
      const isSameDocument = (await tab.run<number>("performance.timeOrigin").catch(() => 0)) === began;
      if (leadsOn && !isOwn) {
        await until(tab, `(${SHOWS}) === "${path === "/" ? "page of everybody" : `page of ${signs || then}`}"`).catch(
          () => wrong.push(`${what}: they don't get the page that it came from`),
        );
      }
      if (kind === "bare" && seen.wrong.length) found++;
      else if (seen.wrong.length) wrong.push(`${what}: ${seen.wrong[0]}`);
      if (isShown && isSameDocument && !seen.answers.length) wrong.push(`${what}: it never arrived`);
    };
    try {
      const queue = cases.values();
      await Promise.all(
        Array.from({ length: 16 }, async () => {
          for (const it of queue) await browser.withTabs((tab, other) => play(it, tab, other));
        }),
      );
    } finally {
      await browser.close();
    }
    expect(wrong).toEqual([]);
    expect(found).toBeGreaterThan(0);
  },
  Bun.env.TEST_BROWSER ? 480_000 : 300_000,
);

test("a <Live> text that a page asked for again while somebody was here for a moment never goes into it", async () => {
  if (skipIfNoChromium("visitor-resync")) return;
  using site = await openSite();
  const browser = await launch();
  try {
    await browser.withTabs(async (tab, other) => {
      await other.open(new URL("/else/", site.url).href);
      await tab.runFirst(WATCH);
      await tab.open(new URL("/mine/", site.url).href);
      await until(tab, "globalThis.$send");
      const began = await tab.run("performance.timeOrigin");
      const gate = crypto.randomUUID();
      await signAs(other, "bob");
      await tab.run(`void $send["live text"]("${gate}")`);
      await Bun.sleep(50);
      await signAs(other, "nobody");
      pass(gate);
      await Bun.sleep(1500);
      expect(await tab.run<{ wrong: string[] }>("$noted")).toMatchObject({ wrong: [] });
      if ((await tab.run("performance.timeOrigin")) !== began) await until(tab, "globalThis.$isForHtml");
      // A proxy may have dropped the header that says whose an answer is.
      const isFor = (mark: string) => tab.run<boolean>(`$isForHtml("<!--bj-visitor ${mark}--><p>")`);
      expect([await isFor("0"), await isFor("f".repeat(32))]).toEqual([true, false]);
    });
  } finally {
    await browser.close();
  }
}, 30_000);

// Chrome never held them. Safari does in one of four loads, so this needs `TEST_BROWSER=webkit` to fail without it.
/** Who the visitor is with each kind of login, and what signs somebody in, changes their organization or signs them out. */
const LOGINS = {
  "createSession()": "sessions",
  "a function that reads two createSession()":
    "async (request) => { const it = await sessions.get(request); if (it?.name) return it.name + ' ' + it.org; return (await carts.get(request))?.name ?? null; }",
  "a login from elsewhere": "elsewhere",
  "a login from elsewhere beside createSession()":
    "async (request) => elsewhere(request) ?? ((await sessions.get(request))?.name ?? null)",
  "a login from elsewhere, asked before a createSession() that has none":
    "async (request) => elsewhere(request) ?? ((await sessions.get(request))?.name ?? null)",
};
const WAYS_OUT_ELSEWHERE = ["clear", "cookie", "replaced", "guest", "empty", "another"];
const WAYS_OUT = {
  "createSession()": ["clear", "revokeAll", "cookie"],
  "a function that reads two createSession()": [
    "clear",
    "revokeAll",
    "cookie",
    "guest",
    "empty",
    "clear, then guest",
    "clear, then empty",
    "revokeAll, then guest",
  ],
  "a login from elsewhere": WAYS_OUT_ELSEWHERE,
  "a login from elsewhere beside createSession()": WAYS_OUT_ELSEWHERE,
  "a login from elsewhere, asked before a createSession() that has none": WAYS_OUT_ELSEWHERE,
};
/** What an answer does to a cookie that isn't the login. */
const TOUCHES = ["deletes", "sets", "empties", "deletes the basket", "renews the basket"] as const;
const loginSite = (login: keyof typeof LOGINS) => `import { redirect } from ${src("index.tsx")};
import { createSession } from ${src("batteries/session")};
import { formAction } from ${src("batteries/forms")};
import { Form } from ${src("render/navigation")};
import Kit from "./kit";
const isElsewhere = ${login.startsWith("a login from elsewhere")};
const isBeside = ${login.endsWith("beside createSession()")};
const sessions = createSession({ store: ":memory:" });
const carts = createSession({ store: ":memory:", name: "cart" });
const live = new Map();
const elsewhere = ({ headers }) => { const it = live.get(new Bun.CookieMap(headers.get("cookie") ?? "").get("sid")); return it ? it.name + " " + it.org : null; };
export const who = async (ctx) => {
  const it = isElsewhere ? live.get(ctx.cookies.get("sid")) : await sessions.get(ctx);
  return it?.name ? it : { name: "nobody", org: 0 };
};
const gates = (globalThis.$gates ??= {});
const visited = (globalThis.$visited ??= new Set());
export const act = async (ctx, what, gate) => {
  const { cookies } = ctx;
  const sid = cookies.get("sid");
  const sender = await who(ctx);
  if (gate) await (gates[gate] ??= Promise.withResolvers()).promise;
  if (what === "deletes") cookies.delete("wizard_step");
  if (what === "sets") cookies.set("wizard_step", "3");
  if (what === "empties") cookies.set("wizard_step", "");
  if (what === "deletes the basket") cookies.delete("basket");
  if (what === "renews the basket") cookies.set("basket", crypto.randomUUID());
  const [verb, name] = what.split(" ");
  if (verb === "in") {
    cookies.set("wizard_step", "2");
    cookies.set("basket", crypto.randomUUID());
    if (isElsewhere) { live.delete(sid); const id = crypto.randomUUID(); live.set(id, { name, org: 1 }); cookies.set("sid", id, { httpOnly: true }); if (isBeside) await sessions.set(ctx, { basket: 1 }); }
    else { const id = crypto.randomUUID(); await sessions.regenerate(ctx, { name, org: 1, id }, { userId: id }); await carts.set(ctx, { basket: 1 }); }
  }
  if (what === "org") {
    if (isElsewhere) { live.set(sid, { ...sender, org: 2 }); cookies.set("wizard_step", "4"); }
    else await sessions.set(ctx, { ...sender, org: 2 });
  }
  if (what === "clear") { if (isElsewhere) { live.delete(sid); cookies.delete("sid"); } else await sessions.clear(ctx); }
  if (what === "revokeAll") await sessions.revokeAll(sender.id);
  if (what === "cookie") cookies.delete(isElsewhere ? "sid" : sessions.name);
  if (what === "guest") { if (isElsewhere) { live.delete(sid); cookies.set("sid", crypto.randomUUID()); } else await sessions.regenerate(ctx, {}, { userId: "a guest" }); }
  if (what === "empty") { if (isElsewhere) { live.delete(sid); cookies.set("sid", ""); } else await sessions.set(ctx, {}); }
  if (what === "another") { live.delete(sid); cookies.set("guest_sid", crypto.randomUUID()); }
  if (what === "replaced") { live.delete(sid); cookies.set("sid", "none"); }
  const [first, second] = what.split(", then ");
  if (second) for (const step of [first, second]) await act(ctx, step);
  return "answer for " + sender.name;
};
export default {
  navigation: true, origin: ORIGIN, visitor: ${LOGINS[login]},
  pages: [
    { path: "/mine/", meta: { title: "Mine" },
      action: formAction(async ({ what, gate, to }, ctx) => { const data = await act(ctx, what, gate); return to ? redirect(to) : { ok: true, data }; }),
      render: async (ctx) => { const { name, org } = await who(ctx); return <main><h1>{"page of " + name + " in " + org}</h1>
        <Form id="form"><input name="what" /><input name="gate" /><input name="to" /><button>Send</button></Form><textarea id="note" /><Kit /></main>; } },
    { path: "/", meta: { title: "Home" }, body: "home" },
    { path: "/else/", meta: { title: "Else" }, body: "else" },
    { path: "/goal/", meta: { title: "Goal" }, render: ({ searchParams }) => (visited.add(searchParams.from), <h1>goal</h1>) },
  ],
};`;
const LOGIN_FILES = {
  "kit.tsx": OF_SITE["kit.tsx"],
  "kit.client.ts": `import { callAction } from ${src("client/forms-client.ts")};
export default (el) => {
  globalThis.$call = (what, gate = "") => callAction("/api/act?" + new URLSearchParams({ what, gate }), {}).then((it) => el.append(JSON.stringify(it)));
  globalThis.$form = (what, gate, to) => {
    const form = document.getElementById("form");
    for (const [name, value] of Object.entries({ what, gate, to })) form.elements[name].value = value;
    form.requestSubmit();
  };
};`,
  "api/act.ts": `import { act } from "../site";
export const POST = async (request, ctx) => {
  const { what, gate } = Object.fromEntries(new URL(request.url).searchParams);
  return Response.json({ ok: true, data: await act(ctx, what, gate) });
};`,
};

test.each(Object.keys(LOGINS) as (keyof typeof LOGINS)[])(
  "only an answer that signs its sender in or out does so, and then every tab hears it, with %s",
  async (login) => {
    if (skipIfNoChromium("visitor-logins")) return;
    using site = await openSite(loginSite(login), LOGIN_FILES);
    const browser = await launch();
    const at = (path: string) => new URL(path, site.url).href;
    const visited = () => (globalThis as { $visited?: Set<string> }).$visited!;
    const shows = (name: string, org = name === "nobody" ? 0 : 1) => `(${SHOWS}) === "page of ${name} in ${org}"`;
    const isReady = `globalThis.$call && globalThis.__bloodjetNav?.push`;
    const act = async (tab: Tab, what: string) => {
      const send = () => tab.run(`fetch("/api/act?what=${what}&gate=", { method: "POST" }).then((it) => it.text())`);
      await send().catch(send);
    };
    const textOf = (tab: Tab) => tab.run<string>("document.body.textContent");
    const began = (tab: Tab) => tab.run<number>("performance.timeOrigin").catch(() => 0);
    const wrong: string[] = [];
    const start = async (tab: Tab, other: Tab) => {
      await other.open(at("/else/"));
      await act(other, "in ann");
      await tab.open(at("/mine/"));
      await until(tab, `${isReady} && ${shows("ann")}`);
    };

    /** Somebody else is there when it comes. */
    const late = (touch: (typeof TOUCHES)[number], kind: "call" | "form", then: "bob" | "nobody") =>
      browser.withTabs(async (tab, other) => {
        const what = `${touch} by ${kind}, ${then} is there`;
        await start(tab, other);
        const gate = crypto.randomUUID();
        const to = `/goal/?from=${gate}`;
        await tab.run(
          `void ${kind === "call" ? `$call("${touch}", "${gate}")` : `$form("${touch}", "${gate}", "${to}")`}`,
        );
        await Bun.sleep(150);
        await act(other, then === "bob" ? "in bob" : "clear");
        await other.open(at("/mine/"));
        await until(other, `${isReady} && ${shows(then)}`);
        await other.run(`void (document.getElementById("note").value = "typed")`);
        const before = await began(other);
        await Bun.sleep(700);
        pass(gate);
        await until(tab, `${isReady} && ${shows(then)}`).catch(() => wrong.push(`${what}: no page of theirs`));
        await Bun.sleep(900);
        if (visited().has(gate)) wrong.push(`${what}: they follow the address`);
        if (/answer for/.test(await textOf(tab))) wrong.push(`${what}: they see the answer`);
        // Of a login from elsewhere only its cookies tell, and a long one can be it.
        if (login.startsWith("a login from elsewhere") && touch.endsWith("the basket")) return;
        const typed = await other.run<string>(`document.getElementById("note").value`);
        if (typed !== "typed" || (await began(other)) !== before) wrong.push(`${what}: their own page is gone`);
      });

    /** The other tab only looks on. */
    const signsOut = (way: string, kind: "call" | "form") =>
      browser.withTabs(async (tab, other) => {
        const what = `${way} by ${kind}`;
        await start(tab, other);
        await other.open(at("/mine/"));
        await until(other, `${isReady} && ${shows("ann")}`);
        const gate = crypto.randomUUID();
        pass(gate);
        await tab.run(
          `void ${kind === "call" ? `$call("${way}", "${gate}")` : `$form("${way}", "${gate}", "/goal/?from=${gate}")`}`,
        );
        await until(other, shows("nobody")).catch(() => wrong.push(`${what}: the other tab stays`));
        if (kind !== "form") return;
        await until(tab, `(${SHOWS}) === "goal"`).catch(() => wrong.push(`${what}: the sender isn't led on`));
      });

    const changesPlace = () =>
      browser.withTabs(async (tab, other) => {
        await start(tab, other);
        await other.open(at("/mine/"));
        await until(other, `${isReady} && ${shows("ann")}`);
        await tab.run(`void $call("org")`);
        if (login !== "createSession()")
          await until(other, `${isReady} && ${shows("ann", 2)}`).catch(() => wrong.push("org: the other tab stays"));
        const gate = crypto.randomUUID();
        pass(gate);
        await Bun.sleep(1500);
        await until(tab, isReady);
        await tab.run(`void $form("sets", "${gate}", "/goal/?from=${gate}")`);
        await until(tab, `(${SHOWS}) === "goal"`).catch(() => wrong.push("org: the next form doesn't work"));
      });

    const plays = [
      ...TOUCHES.flatMap((touch) =>
        (["call", "form"] as const).flatMap((kind) =>
          (["bob", "nobody"] as const).map((then) => () => late(touch, kind, then)),
        ),
      ),
      ...WAYS_OUT[login].flatMap((way) => (["call", "form"] as const).map((kind) => () => signsOut(way, kind))),
      changesPlace,
    ].values();
    try {
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          for (const play of plays) await play();
        }),
      );
    } finally {
      await browser.close();
    }
    expect(wrong).toEqual([]);
  },
  Bun.env.TEST_BROWSER ? 240_000 : 90_000,
);

test("the form of somebody whose login from elsewhere may have ended on its own tells the next one nothing", async () => {
  using site = await openSite(loginSite("a login from elsewhere"), LOGIN_FILES);
  const { origin } = new URL(site.url);
  for (const touch of TOUCHES) {
    const jar = new Map<string, string>();
    const ask = async (path: string, form?: Record<string, string>, cookies = jar) => {
      const answer = await fetch(new URL(path, origin), {
        method: form ? "POST" : "GET",
        body: form && new URLSearchParams(form),
        redirect: "manual",
        tls: { rejectUnauthorized: false },
        headers: {
          cookie: [...cookies].map((pair) => pair.join("=")).join("; "),
          ...(form && { origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate" }),
        },
      });
      for (const { name, value } of answer.headers.getSetCookie().map((line) => Bun.Cookie.parse(line)))
        if (value) cookies.set(name, value);
        else cookies.delete(name);
      return answer;
    };
    await ask("/api/act?what=in ann", {});
    const [, token = ""] = /name="_token" value="([^"]+)/.exec(await (await ask("/mine/")).text()) ?? [];
    const gate = crypto.randomUUID();
    const press = async () => {
      const form = { _token: token, what: touch, gate, to: `/goal/?from=${gate}` };
      const answer = await ask("/mine/", form);
      return answer.status === 307
        ? ask(new URL(answer.headers.get("location")!, `${origin}/mine/`).href, form)
        : answer;
    };
    const first = press();
    await Bun.sleep(100);
    await ask("/api/act?what=clear", {}, new Map(jar));
    pass(gate);
    expect([touch, (await first).headers.get("location")]).toEqual([touch, `/goal/?from=${gate}`]);
    await ask("/mine/");
    const ofGuest = await press();
    expect([touch, ofGuest.status, ofGuest.headers.get("location")]).toEqual([touch, 409, null]);
    expect(await ofGuest.text()).not.toContain("/goal/?from=");
  }
});

test("the scripts of a page run once, and while a part of it is still on its way", async () => {
  if (skipIfNoChromium("late-part-scripts")) return;
  const dir = mkdtempSync(join(root, "parts-"));
  const proxy = Bun.env.TEST_BROWSER ? await overHttps(dir) : undefined;
  await Bun.write(
    join(dir, "kit.tsx"),
    `import { enhance } from ${src("index.tsx")};
export default enhance(import.meta, () => <output />, "./kit.client.ts");`,
  );
  await Bun.write(
    join(dir, "kit.client.ts"),
    `globalThis.$runs = (globalThis.$runs ?? 0) + 1; export default () => { globalThis.$isReady = true; };`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { Defer } from ${src("index.tsx")};
import Kit from "./kit";
const text = "Something to read. ".repeat(100);
export default {
  navigation: true, visitor: null, csp: { directives: { "script-src": ["'self'", "'nonce'", "'strict-dynamic'"] } }, origin: ${JSON.stringify(proxy?.url.origin)},
  pages: [{ path: "/", meta: { title: "Home" }, render: () => <main><Kit /><p>{text}</p>
    <Defer fallback="soon">{async () => { await globalThis.$lastPart.promise; return <b id="late">late</b>; }}</Defer></main> }],
};`,
  );
  const lastPart = Promise.withResolvers<void>();
  Object.assign(globalThis, { $lastPart: lastPart });
  await publish(dir);
  using site = await start(dir, 0);
  proxy?.leadsTo(site.url);
  const browser = await launch();
  const started = "globalThis.$isReady";
  try {
    const tabs = Array.from({ length: 12 }, () =>
      browser.withTabs(async (tab) => {
        // It counts as open once its last part is there.
        const opened = tab.open((proxy?.url ?? site.url).href);
        const isInTime = await until(tab, started, 8).then(
          () => tab.run<boolean>(`!document.getElementById("late")`),
          () => false,
        );
        await lastPart.promise;
        await opened;
        await until(tab, `document.getElementById("late") && ${started}`);
        return [isInTime, await tab.run<number>("$runs")];
      }),
    );
    await Bun.sleep(9000);
    lastPart.resolve();
    expect(await Promise.all(tabs)).toEqual(tabs.map(() => [true, 1]));
  } finally {
    await browser.close();
    await proxy?.stop();
  }
}, 60_000);

/** A page with a part that waits for its gate, and with a form, a form of `enhance()` and a link. */
async function openLateSite() {
  const dir = mkdtempSync(join(root, "late-"));
  const proxy = Bun.env.TEST_BROWSER ? await overHttps(dir) : undefined;
  await Bun.write(
    join(dir, "kit.tsx"),
    `import { enhance } from ${src("index.tsx")};
export default enhance(import.meta, () => <output />, "./kit.client.ts");`,
  );
  await Bun.write(
    join(dir, "kit.client.ts"),
    `import { enhanceForm } from ${src("client/forms-client.ts")};
export default () => { enhanceForm(document.getElementById("enhanced")); globalThis.$isReady = true; };`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { Defer } from ${src("index.tsx")};
import { formAction } from ${src("batteries/forms")};
import { Form } from ${src("render/navigation")};
import Kit from "./kit";
const gates = (globalThis.$gates ??= {});
const who = (cookies) => cookies.get("sid") ?? "nobody";
const Late = ({ gate, children }) => <Defer fallback="soon">{async () => { await (gate && (gates[gate] ??= Promise.withResolvers()).promise); return <b id="late">{children}</b>; }}</Defer>;
const Said = ({ result }) => <p class="said">{result ? "answered" : "asked"}</p>;
export default {
  navigation: true, origin: ${JSON.stringify(proxy?.url.origin)},
  visitor: ({ headers }) => { const user = who(new Bun.CookieMap(headers.get("cookie") ?? "")); return user === "unknown" ? undefined : user === "nobody" ? null : user; },
  pages: [
    { path: "/", meta: { title: "Home" }, action: formAction(() => ({ ok: true })), render: ({ cookies, result, searchParams }) => <main>
      <Form id="form"><Said result={result} /><button>Send</button></Form>
      <Form id="asks" method="get" action="/goal/"><button>Find</button></Form>
      <Form id="enhanced"><Said result={result} /><button>Send</button></Form>
      <a id="link" href="/goal/">goal</a><Kit />
      <Late gate={!result && searchParams.gate}>late for {who(cookies)}</Late></main> },
    { path: "/goal/", meta: { title: "Goal" }, render: () => <main><p class="said">answered</p><Late>late</Late></main> },
  ],
};`,
  );
  await publish(dir);
  const site = await start(dir, 0);
  proxy?.leadsTo(site.url);
  return { url: proxy?.url ?? site.url, [Symbol.dispose]: () => void Promise.all([proxy?.stop(), site.stop(true)]) };
}

// Safari leaves a page unfinished once a form is sent from it, so this needs `TEST_BROWSER=webkit` to fail without it.
test("what is sent from a page while a part of it is still on its way gets its answer", async () => {
  if (skipIfNoChromium("sent-while-loading")) return;
  using site = await openLateSite();
  const browser = await launch();
  const press = { form: "#form button", asks: "#asks button", enhanced: "#enhanced button", link: "#link" };
  const tries = Object.entries(press).flatMap(([kind, button]) =>
    Array.from({ length: Bun.env.TEST_BROWSER === "webkit" ? 20 : 2 }, (_, i) => ({ kind, button, i })),
  );
  const stuck: string[] = [];
  const queue = tries.values();
  try {
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (const { kind, button, i } of queue) {
          await browser.withTabs(async (tab) => {
            const gate = crypto.randomUUID();
            const opened = tab.open(new URL(`/?gate=${gate}`, site.url).href);
            await until(tab, `globalThis.$isReady && document.readyState === "loading"`);
            await Bun.sleep(i * 20);
            // The script that handles moves comes only once somebody points at a link.
            if (i % 2) {
              await tab.run(
                `void document.getElementById("link").dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))`,
              );
              await until(tab, "globalThis.__bloodjetNav?.push");
            }
            await tab.run(`void setTimeout(() => document.querySelector("${button}").click())`);
            const answer = `document.querySelector(${kind === "enhanced" ? `"#enhanced .said"` : `".said"`})?.textContent === "answered"`;
            // Safari draws a page with so little text only once it is whole, and a move waits for that.
            if (kind === "link") await Bun.sleep(500).then(() => pass(gate));
            try {
              await until(tab, answer, 8);
              pass(gate);
              await opened;
              await until(tab, `${answer} && document.getElementById("late") && document.readyState === "complete"`, 8);
            } catch (error) {
              stuck.push(`${kind} ${i}: ${error}`);
            }
          });
        }
      }),
    );
    expect(stuck).toEqual([]);
  } finally {
    await browser.close();
  }
}, 120_000);

test("a part that comes with the page stays out once somebody else is there", async () => {
  if (skipIfNoChromium("late-part-of-another")) return;
  using site = await openLateSite();
  const browser = await launch();
  const setUser = (user: string) => `document.cookie = "sid=${user};path=/"`;
  const open = async (tab: Tab, other: Tab, user: string) => {
    const gate = crypto.randomUUID();
    await other.open(new URL("/goal/", site.url).href);
    await other.run(setUser(user));
    // A tab that somebody looks at waits half a second before it loads anew.
    await tab.runFirst(`Document.prototype.hasFocus = () => true;
      new MutationObserver(() => { const late = document.getElementById("late")?.textContent; if (late) localStorage[late] = document.cookie; }).observe(document, { subtree: true, childList: true });`);
    const opened = tab.open(new URL(`/?gate=${gate}`, site.url).href);
    await until(tab, `globalThis.$isReady && document.readyState === "loading"`);
    return { gate, opened };
  };
  try {
    await Promise.all([
      browser.withTabs(async (tab, other) => {
        const { gate, opened } = await open(tab, other, "ann");
        await other.run(`(async () => { ${setUser("bob")}; await (await fetch("/goal/")).text(); })()`);
        pass(gate);
        await opened;
        await until(tab, `document.getElementById("late")?.textContent === "late for bob"`);
        expect(await tab.run<string[]>("Object.keys(localStorage)")).toEqual(["late for bob"]);
      }),
      // Nobody can tell whose this page is, but it is still the same browser.
      browser.withTabs(async (tab, other) => {
        const { gate, opened } = await open(tab, other, "unknown");
        pass(gate);
        await opened;
        await until(tab, `document.getElementById("late")?.textContent === "late for unknown"`);
      }),
    ]);
  } finally {
    await browser.close();
  }
}, 60_000);

test("Back never brings what somebody else typed, whatever the storage is like", async () => {
  if (skipIfNoChromium("visitor-typed-back")) return;
  using site = await openSite();
  const browser = await launch();
  const at = (path: string) => new URL(path, site.url).href;
  const play = async (storage: keyof typeof STORAGES, path: string, tab: Tab, other: Tab) => {
    await other.open(at("/else/"));
    await signAs(other, "ann");
    await tab.runFirst(`${STORAGES[storage]}; try { localStorage.loads = +(localStorage.loads ?? 0) + 1; } catch {}`);
    await tab.open(at(path));
    await until(tab, `globalThis.$send && globalThis.__bloodjetNav?.push`);
    await tab.run(`void (document.getElementById("note").value = "typed by ann")`);
    await tab.open("data:text/html,away");
    await signAs(other, "nobody");
    await tab.run("void setTimeout(() => history.back())");
    await until(tab, `globalThis.$send && ${SHOWS}`);
    await Bun.sleep(1200);
    await until(tab, `globalThis.$send && ${SHOWS}`);
    const typed = await tab.run<string>(`document.getElementById("note").value`);
    const loads = await tab.run<number>("+localStorage.loads");
    return { typed, isEndless: loads > 5 };
  };
  try {
    const results = await Promise.all(
      (Object.keys(STORAGES) as (keyof typeof STORAGES)[]).flatMap((storage) =>
        ["/", "/mine/"].map(async (path) => [
          storage,
          path,
          await browser.withTabs((tab, other) => play(storage, path, tab, other)),
        ]),
      ),
    );
    for (const [storage, path, result] of results)
      expect([storage, path, result]).toEqual([storage, path, { typed: "", isEndless: false }]);
  } finally {
    await browser.close();
  }
}, 60_000);

/** What each page of the site does to whoever the visitor is. `sid` says that, and `_seen` says nothing. */
const WRITES = {
  "a new session every time": [`sessions`, `await sessions.regenerate(page, { n: Math.random() });`],
  "a login for another website": [
    `bySid`,
    `lines.push("sid=" + Math.random() + "; Domain=elsewhere.example; Path=/");`,
  ],
  "a login that can't be read": [`bySid`, `lines.push("sid=" + Math.random() + "; Domain=not a host");`],
  "a count for another website": [
    `bySid`,
    `for (const name of ["a", "b", "c", "d", "e"]) lines.push("_" + name + "=" + Math.random() + "; Domain=" + name + ".example; Path=/");`,
  ],
  "a line that is no cookie": [`bySid`, `lines.push("junk");`],
} as const;

test.each(Object.entries(WRITES))(
  "pages that all bring %s don't load each other for ever",
  async (what, [visitor, write]) => {
    const dir = mkdtempSync(join(root, "writes-"));
    await Bun.write(
      join(dir, "site.tsx"),
      `import { createSession } from ${src("batteries/session")};
const sessions = createSession({ store: ":memory:" });
const bySid = ({ headers }) => { globalThis.$asked++; return new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"); };
export default {
  navigation: true, visitor: ${visitor},
  pages: [{ path: "/", meta: { title: "Home" }, render: async (page) => {
    const lines = [];
    globalThis.$made++;
    ${write}
    return { body: <h1>home</h1>, headers: lines.map((line) => ["Set-Cookie", line]) };
  } }],
};`,
    );
    const counts = Object.assign(globalThis as { $made?: number; $asked?: number }, { $made: 0, $asked: 0 });
    await publish(dir);
    using site = await start(dir, 0);
    Object.assign(counts, { $made: 0, $asked: 0 });
    const answer = await fetch(site.url, { headers: { cookie: "sid=ann", "Sec-Fetch-Site": "same-origin" } });
    const lines = answer.headers.getSetCookie();
    const saysNobodyKnows = (all: string[]) => all.some((line) => /bj_visitor=(\?|%3F);/.test(line));
    expect([what, saysNobodyKnows(lines)]).toEqual([what, /login/.test(what)]);
    // Another website can have a browser ask as often as it likes.
    const crossSite = await fetch(site.url, { headers: { cookie: "sid=ann", "Sec-Fetch-Site": "cross-site" } });
    expect(saysNobodyKnows(crossSite.headers.getSetCookie())).toBe(false);

    if (skipIfNoChromium("visitor-writes")) return;
    await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
    const context = await chrome.newContext();
    using tab = await openPage(chrome, context);
    using other = await openPage(chrome, context);
    counts.$made = 0;
    await tab.open(site.url.href);
    await other.open(site.url.href);
    let before = -1;
    for (let quiet = 0; quiet < 8; await Bun.sleep(500)) {
      quiet = counts.$made === before ? quiet + 1 : 0;
      before = counts.$made!;
      expect(before).toBeLessThan(60);
    }
    if (/count|no cookie/.test(what)) expect(before).toBe(2);
    for (const each of [tab, other])
      expect(await each.run<string>(`getComputedStyle(document.documentElement).display`)).toBe("block");
  },
  60_000,
);

test("open tabs look again when only the browser knows who is there after a sign-out", async () => {
  if (skipIfNoChromium("visitor-planted")) return;
  const dir = mkdtempSync(join(root, "planted-"));
  await Bun.write(
    join(dir, "site.tsx"),
    `import { redirect } from ${src("index.tsx")};
import { formAction } from ${src("batteries/forms")};
import { Form } from ${src("render/navigation")};
const who = (cookie) => new Bun.CookieMap(cookie ?? "").get("sid") ?? "nobody";
export default {
  navigation: { prefetch: false },
  visitor: ({ headers }) => who(headers.get("cookie")),
  pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>home</h1> },
    { path: "/mine/", meta: { title: "Mine" },
      action: formAction((_, { cookies }) => { cookies.delete("sid"); return redirect("/"); }),
      render: ({ request }) => <><h1>{"page of " + who(request.headers.get("cookie"))}</h1><Form><button>Out</button></Form></> },
  ],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  // Chrome takes "example.localhost" for a site, and this host for a part of it.
  const at = (path: string) => `http://app.example.localhost:${site.url.port}${path}`;
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  const context = await chrome.newContext();
  using tab = await openPage(chrome, context);
  using other = await openPage(chrome, context);
  await tab.open(at("/"));
  await tab.run(`void (document.cookie = "sid=ann; path=/")`);
  // As another host of the same site can do.
  await tab.run(`void (document.cookie = "sid=planted; path=/; domain=example.localhost")`);
  for (const each of [tab, other]) {
    await each.open(at("/mine/"));
    await each.waitFor(`document.querySelector("h1")?.textContent === "page of ann" && globalThis.__bloodjetNav?.push`);
  }
  await tab.runSoon(`document.querySelector("button").click()`);
  await other.waitFor(`document.querySelector("h1")?.textContent === "page of planted"`);
  await tab.waitFor(`document.querySelector("h1")?.textContent === "home"`);
}, 60_000);

test("what an answer leaves in the cookies is what a browser makes of its lines", () => {
  const after = (arrived: string, line: string) => cookiesAfter(arrived, [line], ["localhost"], "/");
  expect(after("sid=a", "sid=b; Path = /shop")).toEqual(["sid=a"]);
  expect(after("sid=a", "sid=b; Path = /")).toEqual(["sid=b"]);
  // One without "=" has no name, so it isn't the one that is replaced.
  expect(after("sidX", "sid=b; Path=/")).toEqual(["sidX; sid=b"]);
});

test("however many cookies of one name a visitor sends, an answer makes and asks about a few jars only", async () => {
  const dir = mkdtempSync(join(root, "many-"));
  await Bun.write(
    join(dir, "site.tsx"),
    `export default {
  navigation: true,
  visitor: ({ headers }) => { globalThis.$asked++; return new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"); },
  pages: [
    { path: "/", meta: { title: "Home" }, body: "home" },
    { path: "/in/", meta: { title: "In" }, render: () => ({ body: "in", headers: ["sid=new; Path=/", "sid=x; Domain=not a host", "sid=y; Domain=elsewhere.example"].map((line) => ["Set-Cookie", line]) }) },
  ],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  const counts = globalThis as { $asked?: number };
  using copies = spyOn(Array.prototype, "toSpliced");
  for (const count of [0, 1, 2, 3, 5, 14, 1000, 2000]) {
    const cookie = Array.from({ length: count }, (_, at) => `sid=${at}`).join("; ");
    copies.mockClear();
    const jars = cookiesAfter(cookie, ["sid=x; Path=/", "sid=y; Domain=not a host"], ["localhost"], "/");
    expect([count, copies.mock.calls.length <= 8, (jars?.length ?? 0) <= 4]).toEqual([count, true, true]);
    if (count > 1000) continue;
    counts.$asked = 0;
    await (await fetch(new URL("/in/", site.url), { headers: { cookie } })).text();
    // Once for who sent it, and for the page and for the browser about what the lines make of it.
    expect(counts.$asked).toBeLessThanOrEqual(9);
  }
});
