import { runRequestScope } from "../src/core/request-scope";
import { PAGE_HEADER } from "../src/core/page-mark";
import { asset, markFinishedPage } from "../src/http/delivery";
import { brotliDecompressSync } from "node:zlib";
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { startBlood } from "../src/blood/start";
import { publish } from "../src/build/build";
import { visitorOfHtml } from "../src/core/document-mark";
import { settleVisitorOfPage, visitorAtExit, visitorOf } from "../src/core/visitor";
import { dev } from "../src/dev/server";
import { createFunction, start } from "../src/server/serve";
import { launchChrome, openPage } from "./_chrome";
import { rawHttpRequest } from "./security/helpers";
import { allInGroups, hasPinnedBlood, rmSafe, skipIfNoChromium } from "./_platform";

const root = mkdtempSync(join(tmpdir(), "bj-visitor-"));
afterAll(() => rmSafe(root));
const src = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));

const SEEDS = (Bun.env.TEST_VISITOR_SEEDS ?? "1,2,3,4,5,6,7,8").split(",").map(Number);
const peopleOf = (seed: number) => ["ann", "bob", "eve"].map((name) => name + seed);
const PEOPLE = SEEDS.flatMap(peopleOf);

/** Everything that belongs to somebody names them in `data-of`, and a form also says for whom it was made. */
function writeSite(log: string, port: number, origin: string): void {
  writeFileSync(
    join(root, "live.ts"),
    `import { createRealtime } from ${src("batteries/realtime")};
export const rt = createRealtime({
  recheckMs: 2000,
  auth: (_request, cookies) => {
    const sid = cookies.get("sid");
    return sid && !globalThis.$ended?.has(sid) ? { id: sid.split("~")[0] } : null;
  },
});
const mail = rt.channel("mail:[user]", {
  authorize: ({ auth, params }) => auth?.id === params.user,
  onMessage: ({ auth, params, data }) => fetch(${JSON.stringify(log)}, {
    method: "POST", body: JSON.stringify({ madeFor: params.user, text: data, by: auth.id, path: "live" }),
  }),
});
setInterval(() => ${JSON.stringify(PEOPLE)}.forEach((user) => mail.publish({ user }, "mail")), 200).unref();`,
  );
  // Straight to the site, because what stands between passes no sockets on. Cookies belong to a host, whatever the port.
  writeFileSync(
    join(root, "mail.ts"),
    `import { connect } from ${src("batteries/realtime.client")};
export default (el) => {
  const live = connect("ws://" + location.hostname + ":${port}/_bloodjet/rt");
  const seen = globalThis.$seen ??= new Set();
  globalThis.$rooms = Object.fromEntries(${JSON.stringify(PEOPLE)}.map((user) =>
    [user, live.join("mail:" + user, { onMessage: () => { seen.add(user); el.textContent = user; }, onError() {} })]));
  return () => live.close();
};`,
  );
  writeFileSync(
    join(root, "note.tsx"),
    `import { Form } from ${src("render/navigation")};
export default function Note({ of }) {
  return <Form id="note" action="save"><input type="hidden" name="madeFor" value={of} /><input name="text" /><button>Send</button></Form>;
}`,
  );
  writeFileSync(
    join(root, "site.tsx"),
    `import { enhance, personal, redirect } from ${src("index.tsx")};
import { actions } from ${src("batteries/forms")};
import Note from "./note";
import { rt } from "./live";
const Mail = enhance(import.meta, () => <output />, "./mail.ts");
// A login is "ann~7". The number is another one after each renewal. Those that ended here are still in the browser.
const ended = (globalThis.$ended ??= new Set());
const userOf = (cookies) => (ended.has(cookies.get("sid")) ? undefined : cookies.get("sid")?.split("~")[0]) || "nobody";
const LiveNote = enhance(import.meta, Note, ${src("client/forms-client.ts")});
const Mine = ({ cookies, path }) => <section data-of={userOf(cookies)}>{userOf(cookies)} at {path}<LiveNote of={userOf(cookies)} /><Mail /></section>;
const OwnMine = personal("visitor-mine", (_props, { cookies }) => <Mine cookies={cookies} path="/part/" />);
const Shell = ({ children, cookies }) => <div><nav data-of={cookies && userOf(cookies)} />{children}</div>;
const Plain = ({ children }) => <div><nav />{children}</div>;
const action = actions({
  async save(request, { cookies, path }) {
    const { madeFor, text } = Object.fromEntries(await request.formData());
    await fetch(${JSON.stringify(log)}, { method: "POST", body: JSON.stringify({ madeFor, text, by: userOf(cookies), path }) });
    if (text.endsWith("go")) return redirect("/b/");
    return { ok: true };
  },
  async enter(request, { cookies }) {
    signIn(cookies, String((await request.formData()).get("user")));
    return redirect("/a/");
  },
  leave(_request, { cookies }) {
    cookies.delete("sid");
    return redirect("/");
  },
});
const SAME_SITE = ["lax", "strict", "none"];
/** How strict a login is follows from its number. */
export const signIn = (cookies, sid) => cookies.set("sid", sid, { httpOnly: true, secure: true, sameSite: SAME_SITE[sid.split("~")[1] % 3] });
const mine = (path) => ({ path, layout: Shell, meta: { title: path }, action, render: ({ cookies }) => <Mine cookies={cookies} path={path} /> });
export default {
  navigation: true,
  realtime: rt,
  allowedOrigins: [${JSON.stringify(origin)}],
  visitor(request) {
    const cookies = new Bun.CookieMap(request.headers.get("cookie") ?? "");
    if (cookies.has("broken")) throw new Error("the store of the sessions is down");
    const user = userOf(cookies);
    return user === "nobody" ? null : user;
  },
  middleware: { match: ["/renew/", "/ad/"], handle: (_request, { cookies, path }, next) => {
    if (path === "/ad/") cookies.delete("utm_source");
    else if (userOf(cookies) !== "nobody") cookies.set("sid", userOf(cookies) + "~" + crypto.randomUUID(), { httpOnly: true });
    return next();
  } },
  pages: [
    mine("/a/"), mine("/b/"), mine("/renew/"), mine("/ad/"),
    { path: "/", layout: Plain, meta: { title: "Shared" }, revalidate: 60, action, render: () => <><LiveNote of="everybody" /><Mail /></> },
    { path: "/part/", layout: false, meta: { title: "Part" }, revalidate: 60, action,
      render: () => <main>For everybody<OwnMine /></main> },
  ],
};`,
  );
  // Where another site sends people back to, with their name in its answer.
  mkdirSync(join(root, "api"), { recursive: true });
  writeFileSync(
    join(root, "api/callback.ts"),
    `import { getContext } from ${src("server/public-server")};
import { redirect } from ${src("index.tsx")};
import { signIn } from "../site";
export const originCheck = false;
const answer = (request) => {
  const { cookies } = getContext();
  const user = new URL(request.url).searchParams.get("user");
  if (user) signIn(cookies, user);
  else cookies.delete("sid");
  return redirect("/a/");
};
export const GET = answer;
export const POST = answer;`,
  );
}

/** What stands between a browser and the site: it holds answers back and loses headers, and hears what an action did. */
function serveBetween(site: () => URL) {
  const ran: { madeFor: string; text: string; by: string; path: string }[] = [];
  const counts: Record<string, number> = {};
  /** What has no answer yet, and how far it is. */
  const open = new Map<Request, { what: string; since: number }>();
  const server = Bun.serve({
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const url = new URL(request.url);
      const isAt = (part: string) =>
        void open.set(request, { what: `${request.method} ${url.pathname}${url.search}, ${part}`, since: Date.now() });
      if (url.pathname === "/ran") {
        ran.push(await request.json());
        return new Response();
      }
      if (url.pathname === "/api/file")
        return new Response("a file", { headers: { "Content-Disposition": "attachment; filename=a.txt" } });
      const cookies = new Bun.CookieMap(request.headers.get("cookie") ?? "");
      using _end = { [Symbol.dispose]: () => void open.delete(request) };
      isAt("which the site has not answered");
      const answer = await fetch(new URL(url.pathname + url.search, site()), {
        method: request.method,
        headers: request.headers,
        body: request.body ? await request.arrayBuffer() : undefined,
        redirect: "manual",
        decompress: false,
      } as RequestInit);
      const headers = new Headers(answer.headers);
      const what = `${request.method} ${answer.status}`;
      counts[what] = (counts[what] ?? 0) + 1;
      if (cookies.has("strips")) for (const name of ["x-bloodjet-visitor", "server-timing"]) headers.delete(name);
      isAt("which has only the start of its answer");
      const body = await answer.arrayBuffer();
      isAt("which is held back");
      if (cookies.has("slow")) await Bun.sleep(Math.random() * 400);
      return new Response(answer.status === 304 || answer.status === 204 ? null : body, {
        status: answer.status,
        headers,
      });
    },
  });
  // Another origin, with a login page. Cookies belong to a host, whatever the port.
  const login = Bun.serve({
    port: 0,
    fetch: ({ url }) => {
      const { pathname, search } = new URL(url);
      if (pathname === "/send") {
        const { action, method } = Object.fromEntries(new URL(url).searchParams);
        const form = `<form action="${action}" method="${method}"><input name="user" value="${new URL(action!).searchParams.get("user") ?? ""}"></form>`;
        return new Response(`${form}<script>document.forms[0].submit()</script>`, {
          headers: { "Content-Type": "text/html" },
        });
      }
      if (pathname === "/away") return new Response("away", { headers: { "Content-Type": "text/html" } });
      const headers = { Location: new URL("/a/", server.url).href, "Set-Cookie": decodeURIComponent(search.slice(1)) };
      return new Response(null, { status: 303, headers });
    },
  });
  const stop = () => void [server, login].forEach((it) => it.stop(true));
  return { server, login, ran, counts, open, stop, [Symbol.dispose]: stop };
}

/** The same numbers again for the same seed, so that a failure can be repeated. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (part: number) => next() < part,
    one: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!,
  };
}

/** Notes in the page whose things it has shown since its last full load. A variable of a script would still hold them. */
const LOOK = `(() => {
  const seen = globalThis.$seen ??= new Set();
  for (const { dataset } of document.querySelectorAll("[data-of]")) seen.add(dataset.of);
  return { path: location.pathname, isHidden: getComputedStyle(document.documentElement).display === "none", isLeaving: globalThis[Symbol.for("bj.visitor")]?.leavingUntil > Date.now(), readyState: document.readyState, began: new Date(performance.timeOrigin).toISOString(), seen: [...seen], cookie: document.cookie, mark: globalThis.$bjVisitor, openedAt: performance.getEntriesByType("navigation")[0]?.name, openedFor: document.firstChild?.data, loadedFor: sessionStorage.bjVisitor, row: +sessionStorage.bjRow || 0, sends: globalThis[Symbol.for("bj.visitor")]?.busy, typed: document.querySelector("#note [name=text]")?.value ?? "" };
})()`;
interface Look {
  path: string;
  /** Until the next page is here, nobody sees this one. */
  isHidden: boolean;
  /** A guest's page stays on screen meanwhile. */
  isLeaving: boolean;
  seen: string[];
  cookie: string;
  mark?: string;
  /** Loads in this tab without ten seconds between them. After twenty a page stays, as the docs say. */
  row: number;
  typed: string;
}

async function freePort(): Promise<number> {
  await using server = Bun.serve({ port: 0, fetch: () => new Response() });
  return server.port!;
}

const STEPS = Number(Bun.env.TEST_VISITOR_STEPS ?? 40);
/** The longest step takes about 15 s. */
const STEP_MS = 30_000;
/** Where the people of one seed are. */
interface Progress {
  steps: string[];
  tabs: { report(look: string): Promise<string> }[];
  step: string;
  since: number;
}

/**
 * Three people take turns at one browser with three tabs. After each step nobody may see or have sent what belongs to
 * another, and nobody counts as one of them.
 */
test("whatever people do at one browser, nobody sees or sends what belongs to another", async () => {
  if (skipIfNoChromium("visitors")) return;
  let site: Bun.Server<unknown>;
  using between = serveBetween(() => site.url);
  const sitePort = await freePort();
  writeSite(new URL("/ran", between.server.url).href, sitePort, between.server.url.origin);
  await publish(root);
  site = await start(root, sitePort);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  const at = (path: string) => new URL(path, between.server.url).href;
  // For a browser that is another site, and `localhost` with another port isn't.
  const anotherSite = new URL(between.login.url);
  anotherSite.hostname = "127.0.0.1";
  const sendFromAnotherSite = (method: string, path: string) =>
    `${anotherSite.href}send?${new URLSearchParams({ method, action: at(path) })}`;

  const play = async (seed: number, progress: Progress) => {
    const begin = (step: string) => void Object.assign(progress, { step, since: Date.now() });
    const { chance, one } = random(seed);
    const people = peopleOf(seed);
    const context = await chrome.newContext();
    const tabs = await Promise.all([0, 1, 2].map(() => openPage(chrome, context)));
    progress.tabs = tabs;
    const { steps } = progress;
    // Whoever the browser is by its login. A sign-in may still be on its way, or have been given up.
    let person = "nobody";
    let sid = "";
    let mark = "";
    const ended = ((globalThis as { $ended?: Set<string> }).$ended ??= new Set());
    const lookWho = async () => {
      // In this order, so that a sign-in between the two leaves the mark of the one before.
      mark = (await tabs[0]!.cookie(at("/"), "__Host-bj_visitor")) ?? "";
      sid = (await tabs[0]!.cookie(at("/"), "sid")) ?? "";
      person = (!ended.has(sid) && sid.split("~")[0]) || "nobody";
    };
    const soon = (tab: (typeof tabs)[number], code: string) => tab.runSoon(code).catch(() => {});
    const setCookie = (tab: (typeof tabs)[number], name: string, isOn: boolean) =>
      tab.run(`void (document.cookie = "${name}=1; path=/; max-age=${isOn ? 999 : 0}")`).catch(() => {});
    // The page may have waited for a sign-in on its way. Then it isn't `person` any more who does this.
    const isStillMe = () => `(document.cookie.split("__Host-bj_visitor=")[1] ?? "").split(";")[0] === "${mark}"`;
    const press = (tab: (typeof tabs)[number], end: string) =>
      soon(
        tab,
        `if (!${isStillMe()}) return;
        const form = document.querySelector("#note"); if (!form) return;
        const at = [document.querySelector("[data-of]:not(:empty)")?.dataset.of, globalThis.$bjVisitor, document.cookie].join();
        form.elements.text.value = "${person}|" + at + "|${end}"; form.requestSubmit();`,
      );
    const change = (user: string) => (user === "nobody" ? "leave" : "enter");
    let logins = 0;
    const loginOf = (user: string) => `${user}~${++logins}`;
    const callback = (user: string) => `/api/callback${user === "nobody" ? "" : `?user=${loginOf(user)}`}`;
    const sign = {
      // The site's own form, sent by a script or by the browser itself.
      form: (tab: (typeof tabs)[number], user: string) =>
        soon(
          tab,
          `const form = document.createElement("form"); form.method = "post"; form.action = "/a/?_action=${change(user)}";
          form.innerHTML = '<input name="user" value="${loginOf(user)}">'; document.body.append(form); form.submit();`,
        ),
      fetch: (tab: (typeof tabs)[number], user: string) =>
        soon(
          tab,
          `fetch("/a/?_action=${change(user)}", { method: "POST", redirect: "manual", body: new URLSearchParams({ user: "${loginOf(user)}" }) })`,
        ),
      elsewhere: (tab: (typeof tabs)[number], user: string) =>
        tab.open(
          `${between.login.url}?${encodeURIComponent(user === "nobody" ? "sid=; Max-Age=0; Path=/" : `sid=${loginOf(user)}; Path=/; HttpOnly`)}`,
        ),
      get: (tab: (typeof tabs)[number], user: string) => tab.open(sendFromAnotherSite("get", callback(user))),
      post: (tab: (typeof tabs)[number], user: string) => tab.open(sendFromAnotherSite("post", callback(user))),
    };

    const follow = (tab: (typeof tabs)[number], path: string) =>
      soon(
        tab,
        `const link = document.createElement("a"); link.href = "${path}"; document.body.append(link); link.click(); link.remove();`,
      );
    /** In another tab than this one. Whoever is there goes as often as somebody comes. */
    const signElsewhere = async (number: number, step: number) => {
      await lookWho();
      const user = person === "nobody" ? one(people) : "nobody";
      steps.push(`${step}. in another tab: ${user} signs in by fetch`);
      await sign.fetch(tabs[(number + 1) % tabs.length]!, user);
      await Bun.sleep(100);
    };

    const check = async (isQuiet: boolean) => {
      const story = () => `seed ${seed}, now ${person}:\n${steps.join("\n")}`;
      const lookAt = (tab: (typeof tabs)[number]) => tab.run<Look>(LOOK).catch(() => undefined);
      // A page on its way is late on a busy computer. One that nothing brings is still wrong after ten seconds.
      const isLate = (look?: Look) =>
        look?.seen.length === 1 && look.seen[0] !== person && !look.isHidden && !look.isLeaving && !ended.has(sid);
      let looks = await Promise.all(tabs.map(lookAt));
      for (const end = Date.now() + 10_000; isQuiet && looks.some(isLate) && Date.now() < end; ) {
        await Bun.sleep(250);
        await lookWho();
        looks = await Promise.all(tabs.map(lookAt));
      }
      for (const look of looks) {
        if (!look) continue;
        expect(look.seen.length, `one document showed ${look.seen}, ${story()}`).toBeLessThan(2);
        // No browser hears of a login that only the server ended, until it asks for something.
        if (!isQuiet || look.isHidden || (look.isLeaving && `${look.seen}` === "nobody")) continue;
        if (!look.seen.length || ended.has(sid)) continue;
        // An answer to a request from before the sign-in came after it and took the mark away. A guest's page stays then.
        if (sid && !mark && `${look.seen}` === "nobody") continue;
        expect(look.seen, `${JSON.stringify(look)}, ${story()}`).toEqual([person]);
        const [writer] = look.typed.split("|");
        if (writer) expect([person, "nobody"], `${JSON.stringify(look)}, ${story()}`).toContain(writer);
      }
      for (const { madeFor, text, by, path } of between.ran) {
        if (!people.includes(by) && !people.includes(text.split("|")[0]!) && !people.includes(madeFor)) continue;
        const what = `${text} on ${path}, made for ${madeFor}, ran for ${by}, ${story()}`;
        const [writer, at = ""] = text.split("|");
        // Whoever signs out while they send from a guest's page sends as a guest.
        if (madeFor === "everybody" && by === "nobody" && at.split(",")[1] === "0") continue;
        if (madeFor === "everybody") expect([by, "nobody"], what).toContain(writer!);
        else {
          // Whom the text names is only for whom the test took them: somebody may have signed in just before.
          expect(madeFor, what).toBe(by);
        }
      }
      if (looks.some((look) => look && look.row > 10)) {
        // No person goes on for twenty changes without a rest, and a page that is ten seconds old begins a new row.
        begin("a rest");
        steps.push("a rest");
        await Bun.sleep(10_500);
      }
    };

    await Promise.all(tabs.map((tab) => tab.open(at("/a/"))));
    await Promise.all(tabs.map((tab) => tab.waitFor(`document.readyState === "complete"`)));
    for (let step = 0; step < STEPS; step++) {
      const [number, tab] = one([...tabs.entries()]);
      const path = one(["/a/", "/b/", "/renew/", "/", "/part/"]);
      const kind = one([
        "move",
        "move",
        "move",
        "send",
        "send",
        "talk",
        "talk",
        "talk",
        "sign",
        "sign",
        "turns",
        "away",
        "download",
        "back",
        "forward",
        "reload",
        "open",
        "weather",
        "expire",
        "attack",
        "attack",
      ]);
      begin(`${step}. tab ${number}: ${kind} ${path}`);
      if (kind === "move") await follow(tab, path);
      else if (kind === "download") {
        await follow(tab, "/api/file");
        await Bun.sleep(100);
        if (chance(0.6)) await signElsewhere(number, step);
      } else if (kind === "away") {
        await tab.open(new URL("/away", between.login.url).href);
        await tab.waitFor(`document.body?.textContent === "away"`);
        if (chance(0.6)) await signElsewhere(number, step);
        await soon(tab, "history.back()");
      } else if (kind === "turns") {
        // One tab stays open while others come and go.
        await tab.open(at(path));
        for (let turn = 0; turn < 4; turn++) {
          await signElsewhere(number, step);
          await Bun.sleep(1700);
          await lookWho();
          await check(true);
          // Mostly to a page of their own while somebody is here, and to one for everybody while nobody is.
          await follow(tab, (person === "nobody") === chance(0.8) ? "/" : "/a/");
          await Bun.sleep(700);
        }
      } else if (kind === "send") await press(tab, one(["go", "stay"]));
      else if (kind === "talk")
        await soon(tab, `if (${isStillMe()}) globalThis.$rooms?.["${person}"]?.send("${person}|live")`);
      else if (kind === "back" || kind === "forward") await soon(tab, `history.${kind}()`);
      else if (kind === "reload") await soon(tab, "location.reload()");
      else if (kind === "open") await tab.open(at(path));
      else if (kind === "weather") {
        const name = one(["slow", "slow", "strips", "broken"]);
        await setCookie(tab, name, name !== "broken" && chance(0.7));
        steps.push(`${step}. ${name}`);
      } else if (kind === "attack") {
        // Another website sends requests from a tab of its own. That is nobody's sign-in, so the open pages stay.
        await Bun.sleep(1700);
        await lookWho();
        const others = tabs.filter((it) => it !== tab);
        const stateOf = async () => ({
          mark: await tab.cookie(at("/"), "__Host-bj_visitor"),
          key: await tab.cookie(at("/"), "__Host-bj_visitor_key"),
          began: await Promise.all(others.map((it) => it.run("performance.timeOrigin").catch(() => 0))),
        });
        const before = await stateOf();
        const way = one(["post", "get", "fetch"]);
        const target = one(["/ad/", "/ad/", "/a/", "/renew/"]);
        steps.push(`${step}. tab ${number}: another site sends ${way} ${target}`);
        if (way === "fetch") {
          await tab.open(`${anotherSite.href}away`);
          await tab.run(
            `fetch("${at(target)}", { method: "POST", mode: "no-cors", credentials: "include" }).then(() => {}, () => {})`,
          );
        } else await tab.open(sendFromAnotherSite(way, target));
        await Bun.sleep(900);
        // A page that it opens is one of the site's own, and may find out that a login is over.
        if (way !== "get" && !ended.has(sid))
          expect(await stateOf(), `seed ${seed}, now ${person}:\n${steps.join("\n")}`).toEqual(before);
      } else if (kind === "expire") {
        if (sid) ended.add(sid);
        steps.push(`${step}. the server ends ${sid}`);
      } else {
        const user = one([...people, "nobody"].filter((name) => name !== person));
        const way = one(["form", "fetch", "elsewhere", "get", "post"] as const);
        steps.push(`${step}. tab ${number}: ${user} signs in by ${way}`);
        await sign[way](tab, user);
      }
      if (!["sign", "weather", "expire"].includes(kind)) steps.push(`${step}. tab ${number}: ${kind} ${path}`);
      const isLong = ["turns", "away", "download", "attack"].includes(kind);
      const isQuiet = isLong || chance(kind === "sign" ? 0.6 : 0.3);
      await Bun.sleep(isQuiet ? 1700 : one([5, 60, 200]));
      await lookWho();
      await check(isQuiet);
      // Back also goes to where a tab was before the site, and to pages of the browser itself.
      for (const it of tabs)
        if (await it.run(`origin === "null"`).catch(() => false)) {
          steps.push(`${step}. tab ${tabs.indexOf(it)} had left the site`);
          await it.open(at("/a/"));
        }
    }
    // A page that was hidden because the next one was on its way doesn't stay so when none comes, as after a download.
    for (const tab of tabs) {
      begin(`tab ${tabs.indexOf(tab)} is shown at the end`);
      await tab.waitFor(`origin === "null" || !${LOOK}.isHidden`, 25);
    }
    for (const tab of tabs) tab[Symbol.dispose]();
  };
  /** Fails with all there is to know when a step doesn't end. The time limit of a test would say nothing. */
  const watch = async (seed: number) => {
    const progress: Progress = { steps: [], tabs: [], step: "the tabs open", since: Date.now() };
    let isDone = false;
    const playing = play(seed, progress).finally(() => {
      isDone = true;
    });
    const failing = (async () => {
      while (!isDone && Date.now() - progress.since < STEP_MS) await Bun.sleep(200);
      if (isDone) return playing;
      const reports = await Promise.all(progress.tabs.map((tab) => tab.report(LOOK)));
      const open = [...between.open.values()].map(({ what, since }) => `${what} for ${Date.now() - since} ms`);
      throw new Error(
        [
          `seed ${seed} got no further at "${progress.step}"`,
          ...progress.steps,
          ...reports.map((report, number) => `tab ${number}: ${report}`),
          `without an answer: ${open.join(", ") || "nothing"}`,
          `Chrome said: ${chrome.said()}`,
          `open at the site: ${site.pendingRequests} requests and ${site.pendingWebSockets} live connections`,
        ].join("\n"),
      );
    })();
    await Promise.race([playing, failing]);
  };
  await Promise.all(SEEDS.map(watch));
  // Before both stop, so that a log tells whether all of them had ended.
  console.log(between.counts);
  between.stop();
  await site.stop(true);
  // A run in which nothing was sent and nothing refused would prove nothing.
  const heard = between.ran.filter(({ path }) => path === "live").length;
  console.log({ heard });
  expect(heard).toBeGreaterThan(SEEDS.length / 2);
  expect(between.ran.length).toBeGreaterThan(SEEDS.length);
}, 240_000);

test("a page that the browser kept whole for Back shows nothing of whoever signed out in another tab", async () => {
  if (skipIfNoChromium("visitor-restored")) return;
  const dir = mkdtempSync(join(root, "restored-"));
  mkdirSync(join(dir, "api"));
  writeFileSync(
    join(dir, "api/sign.ts"),
    `export const GET = ({ url }, { cookies }) => {
  if (url.endsWith("?in")) cookies.set("sid", "ann");
  else cookies.delete("sid");
  return new Response();
};`,
  );
  writeFileSync(
    join(dir, "site.tsx"),
    `export default {
  navigation: true,
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>home</h1> },
    { path: "/account/", meta: { title: "Account" }, render: ({ cookies }) => <h1>{cookies.get("sid") ?? "nobody"}</h1> },
  ],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  using elsewhere = Bun.serve({ port: 0, fetch: () => new Response("elsewhere") });
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  const context = await chrome.newContext();
  const shows = (text: string) => `document.querySelector("h1")?.textContent === "${text}"`;
  for (const isSignedOut of [false, true]) {
    using tab = await openPage(chrome, context);
    using other = await openPage(chrome, context);
    await tab.open(site.url.href);
    await tab.waitFor("globalThis.__bloodjetNav?.push");
    await tab.run(`fetch("/api/sign?in").then(() => {})`);
    // A page for everybody may be kept, and it is the same document that shows the account now.
    await tab.run(`void __bloodjetNav.push("/account/")`);
    await tab.waitFor(shows("ann"));
    // After Bloodjet's own listener, and before the first frame.
    await tab.run(`addEventListener("pageshow", ({ persisted }) => {
      sessionStorage.shown = persisted + " " + (getComputedStyle(document.documentElement).display === "none" ? "nothing" : document.querySelector("h1").textContent);
    })`);
    await tab.open(elsewhere.url.href);
    await tab.waitFor(`document.body?.textContent === "elsewhere"`);
    await other.open(site.url.href);
    await other.waitFor(shows("home"));
    if (isSignedOut) await other.run(`fetch("/api/sign").then(() => {})`);
    await tab.runSoon("history.back()");
    await tab.waitFor(`sessionStorage.shown && ${shows(isSignedOut ? "nobody" : "ann")}`);
    expect(await tab.run<string>("sessionStorage.shown")).toBe(isSignedOut ? "true nothing" : "true ann");
  }
}, 30_000);

test("a finished page is for everybody where sessions renew all the time and nothing else has a say", async () => {
  const dir = mkdtempSync(join(root, "finished-"));
  await Bun.write(
    join(dir, "site.tsx"),
    `import { createSession } from ${src("batteries/session")};
export const sessions = createSession({ store: ":memory:", rolling: 0 });
export default {
  navigation: true,
  visitor: sessions,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>home</h1> },
    { path: "/finished/", meta: { title: "Finished" }, body: <h1>{"For everybody. ".repeat(20)}</h1> },
    { path: "/in/", meta: { title: "In" }, render: async (page) => {
      const userId = new URL(page.request.url).search.slice(1);
      await sessions.set(page, { userId });
      return <h1>{userId}</h1>;
    } },
    { path: "/account/", meta: { title: "Account" }, render: async (page) => <h1>{(await sessions.get(page)).userId}</h1> },
  ],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  const at = (path: string) => new URL(path, site.url).href;
  const signIn = async (who: string) => {
    const lines = (await fetch(at(`/in/?${who}`))).headers.getSetCookie().map((line) => Bun.Cookie.parse(line));
    const mark = lines.find(({ name }) => name.endsWith("bj_visitor"))!.value;
    return { cookie: lines.map(({ name, value }) => `${name}=${value}`).join("; "), mark };
  };
  const ann = await signIn("ann");
  const bob = await signIn("bob");
  // The session is due with every request. A page that asks for it renews it, and a finished one doesn't ask.
  const account = await fetch(at("/account/"), { headers: { cookie: ann.cookie } });
  expect(account.headers.getSetCookie().join()).toContain("bloodjet_session=");
  const plain = await (await fetch(at("/finished/"))).text();
  const softMove = { "x-bloodjet-nav": "1", "X-Bloodjet-Visitor": ann.mark };
  for (const encoding of ["br", "gzip", "identity", "br"]) {
    for (const headers of [{}, softMove]) {
      const answer = await fetch(at("/finished/"), {
        headers: { cookie: ann.cookie, "Accept-Encoding": encoding, ...headers },
      });
      expect([answer.status, answer.headers.getSetCookie(), answer.headers.get("X-Bloodjet-Visitor")]).toEqual([
        200,
        [],
        null,
      ]);
      expect(await answer.text()).toBe(plain);
    }
    // Ann's page asks, and the browser is Bob's by now.
    const headers = { cookie: bob.cookie, "Accept-Encoding": encoding, ...softMove };
    const refused = await fetch(at("/finished/"), { headers });
    expect([refused.status, await refused.text()]).toEqual([409, ""]);
  }

  if (skipIfNoChromium("visitor-finished")) return;
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  const context = await chrome.newContext();
  using tab = await openPage(chrome, context);
  using other = await openPage(chrome, context);
  const shows = (text: string) => `document.querySelector("h1")?.textContent.startsWith("${text}")`;
  const move = (path: string) => tab.run(`void __bloodjetNav.push("${path}")`);
  await tab.open(at("/in/?ann"));
  await tab.waitFor("globalThis.__bloodjetNav?.push");
  await move("/account/");
  await tab.waitFor(shows("ann"));
  await move("/finished/");
  await tab.waitFor(shows("For everybody"));
  await other.open(at("/in/?bob"));
  // Back from what everybody may see to what was Ann's, and forward again.
  await tab.runSoon("history.back()");
  await tab.waitFor(shows("bob"));
  await tab.runSoon("history.forward()");
  await tab.waitFor(shows("For everybody"));
  await tab.waitFor("globalThis.__bloodjetNav?.push");
  await move("/account/");
  await tab.waitFor(shows("bob"));
}, 30_000);

test("whoever signs out elsewhere stops no click: a slow page still comes, and after a download the page itself", async () => {
  if (skipIfNoChromium("visitor-goal")) return;
  const dir = mkdtempSync(join(root, "goal-"));
  mkdirSync(join(dir, "api"));
  const shared = globalThis as { $asked?: { path: string; answer: () => void }[]; $holds?: string };
  await Bun.write(
    join(dir, "api/sign.ts"),
    `export const GET = ({ url }, { cookies }) => {
  if (url.endsWith("?in")) cookies.set("sid", "ann");
  else cookies.delete("sid");
  return new Response();
};`,
  );
  await Bun.write(
    join(dir, "api/file.ts"),
    `export const GET = () => $asked.push({ path: "/api/file" }) && new Response("a file", { headers: { "Content-Disposition": "attachment; filename=a.txt" } });`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `const page = (path) => ({ path, meta: { title: path }, render: async ({ cookies }) => {
  await new Promise((answer) => ($asked.push({ path, answer }), $holds === path || answer()));
  return <><h1>{cookies.get("sid") ?? "nobody"}</h1><a id="slow" href="/slow/" data-bj-reload>slow</a><a id="file" href="/api/file">file</a></>;
} });
export default {
  navigation: { prefetch: false },
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  pages: [page("/"), page("/slow/")],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  const askedFor = (path: string) => shared.$asked!.filter((it) => it.path === path);

  const until = async (isTrue: () => boolean) => {
    while (!isTrue()) await Bun.sleep(5);
  };
  /**
   * Chrome tells nothing of a page while a link of it is loading, so the page does `code` itself, notes that it was hidden
   * and lets the ten seconds pass then.
   */
  const play = async (
    code: string,
    holds: string,
    story: (signOut: () => Promise<void>) => Promise<void>,
    end: string,
  ) => {
    shared.$asked = [];
    shared.$holds = "";
    const context = await chrome.newContext();
    using other = await openPage(chrome, context);
    using tab = await openPage(chrome, context);
    // How long a page that was asked for as ann is on screen after she has gone.
    await tab.runFirst(`
      let from;
      setInterval(() => {
        if (location.pathname !== "/slow/" || document.querySelector("h1")?.textContent !== "ann") return;
        if (getComputedStyle(document.documentElement).display === "none") return;
        sessionStorage.shownFor = Date.now() - (from ??= Date.now());
      }, 10)`);
    await other.open(new URL("/api/sign?in", site.url).href);
    await other.waitFor(`document.cookie.includes("bj_visitor")`);
    await tab.open(site.url.href);
    await tab.waitFor(`globalThis.__bloodjetNav?.push && document.querySelector("h1").textContent === "ann"`);
    shared.$holds = holds;
    await tab.runSoon(`
      const now = Date.now;
      const timer = setInterval(() => {
        if (getComputedStyle(document.documentElement).display !== "none") return;
        clearInterval(timer);
        sessionStorage.wasHidden = "yes";
        Date.now = () => now() + 11_000;
      }, 10);
      const click = (id) => document.getElementById(id).click();
      ${code}`);
    await story(() => other.run(`fetch("/api/sign").then(() => {})`));
    await tab.waitFor(
      `location.pathname === "${end}" && document.querySelector("h1")?.textContent === "nobody" &&
        document.readyState === "complete" && getComputedStyle(document.documentElement).display !== "none"`,
      20,
    );
    expect(await tab.run<string>("sessionStorage.wasHidden")).toBe("yes");
    expect(await tab.run<number>("+(sessionStorage.shownFor ?? 0)")).toBeLessThan(500);
  };

  // Nothing cuts the page off that is still on its way.
  await play(
    `click("slow")`,
    "/slow/",
    async (signOut) => {
      await until(() => askedFor("/slow/").length === 1);
      await signOut();
      await Bun.sleep(1500);
      askedFor("/slow/")[0]!.answer();
      // It came for ann, and the fresh one takes long too.
      await Bun.sleep(1500);
      shared.$holds = "";
      for (const { answer } of askedFor("/slow/")) answer();
    },
    "/slow/",
  );
  // It was cut off by something else, but its address brings a page.
  await play(
    `click("slow"); setTimeout(() => stop(), 200)`,
    "/slow/",
    async (signOut) => {
      await until(() => askedFor("/slow/").length === 1);
      shared.$holds = "";
      await signOut();
    },
    "/slow/",
  );
  // What comes is no page.
  await play(
    `click("file")`,
    "",
    async (signOut) => {
      await until(() => askedFor("/api/file").length === 1);
      await Bun.sleep(100);
      await signOut();
    },
    "/",
  );
  // The file takes the place of the fresh page that was on its way.
  await play(
    `const wait = setInterval(() => globalThis[Symbol.for("bj.visitor")]?.loadsAnew && (clearInterval(wait), setTimeout(click, 100, "file")), 10);`,
    "/",
    async (signOut) => {
      await signOut();
      await until(() => askedFor("/api/file").length === 1);
      shared.$holds = "";
    },
    "/",
  );
}, 60_000);

/** A site with one page that says who is signed in, and a browser. `atRequest` runs before a request for it is answered. */
async function openAccount(name: string) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const shared = globalThis as { $atRequest?: (who: string) => unknown };
  await Bun.write(
    join(dir, "api/sign.ts"),
    `export const GET = ({ url }, { cookies }) => {
  const who = new URL(url).search.slice(1);
  if (who) cookies.set("sid", who);
  else cookies.delete("sid");
  return new Response();
};`,
  );
  await Bun.write(
    join(dir, "api/file.ts"),
    `export const GET = () => new Response("a file", { headers: { "Content-Disposition": "attachment; filename=a.txt" } });`,
  );
  await Bun.write(
    join(dir, "api/style.ts"),
    `export const GET = async () => {
  await globalThis.$atStyle;
  return new Response("h1 { color: red }", { headers: { "Content-Type": "text/css" } });
};`,
  );
  await Bun.write(
    join(dir, "routes/sent/route.ts"),
    `export const GET = () => new Response("nothing here");
export const POST = async (request, { cookies }) => {
  globalThis.$sent.push(cookies.get("sid") + " sent what " + (await request.formData()).get("of") + " wrote");
  return new Response("saved");
};`,
  );
  await Bun.write(
    join(dir, "part.tsx"),
    `import { enhance } from ${src("index.tsx")};
export default enhance(import.meta, ({ of }) => <p id="part">{of}</p>, "./part.client.ts");`,
  );
  await Bun.write(join(dir, "part.client.ts"), `export default () => void (sessionStorage.partRan = "yes");`);
  await Bun.write(
    join(dir, "site.tsx"),
    `import { Defer, redirect } from ${src("index.tsx")};
import { Form } from ${src("render/navigation")};
import Part from "./part";
export default {
  navigation: true,
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  pages: [{ path: "/", meta: { title: "Account" }, render: async ({ cookies }) =>
    (await globalThis.$atRequest(cookies.get("sid") ?? "nobody")) || <><h1>{cookies.get("sid") ?? "nobody"}</h1><a id="file" href="/api/file">file</a><input id="note" /></> },
  { path: "/named/", meta: { title: "Named" }, render: async ({ cookies }) =>
    (await globalThis.$atRequest(cookies.get("sid") ?? "nobody")) || <><h1>{cookies.get("sid") ?? "nobody"}</h1><div dangerouslySetInnerHTML={{ __html: ["$bjKept", "$bjBusy", "$bjLeaving", "$bjGoal", "$bjGuest", "$bjLoadsAnew", "cookieStore", "navigation"].map((name) => '<i id="' + name + '"></i>').join("") + '<form name="documentElement"></form><form name="hasFocus"></form>' }} /></> },
  { path: "/shared/", meta: { title: "Shared" }, body: <p>For everybody</p> },
  { path: "/counted/", meta: { title: "Counted" }, render: async ({ cookies }) =>
    (await globalThis.$atRequest("counted"), cookies.set("last_visit", crypto.randomUUID()), <h1>{cookies.get("sid") ?? "nobody"}</h1>) },
  { path: "/styled/", meta: { title: "Styled" }, head: <link rel="stylesheet" href="/api/style" />, render: ({ cookies }) =>
    <h1>{cookies.get("sid") ?? "nobody"}</h1> },
  { path: "/late/", meta: { title: "Late" }, render: ({ cookies }, who = cookies.get("sid") ?? "nobody") => <><h1>{who}</h1>
    <Defer fallback="soon">{async () => (await globalThis.$atPart, <Part of={who} />)}</Defer></> },
  { path: "/send/", meta: { title: "Send" }, action: async () => (await globalThis.$atAction(), redirect("/sent", 307)),
    render: ({ cookies }) => <><h1>{cookies.get("sid") ?? "nobody"}</h1>
      <Form><input name="of" value={cookies.get("sid")} /><button>Send</button></Form></> }],
};`,
  );
  shared.$atRequest = () => {};
  await publish(dir);
  const site = await start(dir, 0);
  const chrome = await launchChrome();
  return {
    atRequest: (run: (who: string) => unknown) => void (shared.$atRequest = run),
    shows: (who: string) => `document.querySelector("h1")?.textContent === "${who}"`,
    /** A person with one tab for the page, and one from which they sign in and out. */
    async visit() {
      const context = await chrome.newContext();
      const other = await openPage(chrome, context);
      await other.open(new URL("/api/sign", site.url).href);
      const tab = await openPage(chrome, context);
      const sign = (who: string) => other.run(`fetch("/api/sign?${who}").then(() => {})`);
      return { tab, sign, open: (path = "/") => tab.open(new URL(path, site.url).href) };
    },
    async [Symbol.asyncDispose]() {
      await chrome.close();
      await site.stop(true);
    },
  };
}

test("a page that was asked for while somebody was back for a moment doesn't stay once they have gone", async () => {
  if (skipIfNoChromium("visitor-back-for-a-moment")) return;
  await using account = await openAccount("moment");
  const { tab, sign, open } = await account.visit();
  await sign("ann");
  await open();
  await tab.waitFor(`globalThis.__bloodjetNav?.push && ${account.shows("ann")}`);
  const askedAs: string[] = [];
  account.atRequest(async (who) => {
    askedAs.push(who);
    // Ann is back while the fresh page for her sign-out is asked for once more, and gone before it arrives.
    if (askedAs.length > 2) return;
    await sign(who === "ann" ? "" : "ann");
    if (who === "nobody") return new Response(null, { status: 307, headers: { Location: "/" } });
  });
  await sign("");
  await tab.waitFor(account.shows("nobody"));
  expect(askedAs).toEqual(["nobody", "ann", "nobody"]);
}, 30_000);

test("an address that is opened while the next page takes the place of this one is never lost", async () => {
  if (skipIfNoChromium("visitor-address")) return;
  await using account = await openAccount("address");
  await using away = Bun.serve({
    port: 0,
    fetch: () => new Response("<body>away", { headers: { "Content-Type": "text/html" } }),
  });
  const asked = new Map<string, () => void>();
  account.atRequest(async (who) => {
    asked.get(who)?.();
    await Bun.sleep(25);
  });
  const play = async (number: number) => {
    const who = `ann${number}`;
    const { tab, sign, open } = await account.visit();
    await sign(who);
    for (let round = 0; round < 6; round++) {
      await open();
      await tab.waitFor(`globalThis.__bloodjetNav?.push && ${account.shows(who)}`);
      const next = Promise.withResolvers<void>();
      asked.set(who, next.resolve);
      await tab.runSoon("location.reload()");
      await next.promise;
      asked.delete(who);
      // Somewhere around the moment in which the next page is here.
      await Bun.sleep(10 + (((number * 6 + round) * 7) % 40));
      void tab.open(away.url.href);
      await tab.waitFor(`document.body?.textContent === "away"`, 5);
    }
  };
  await Promise.all([0, 1, 2, 3, 4, 5].map(play));
}, 60_000);

/** Answers a WebSocket or any request with the cookies it sets. Bun shows no page the headers of a handshake. */
async function cookiesOfAnswer(url: URL, cookie: string, isWs: boolean): Promise<string[]> {
  if (!isWs) return (await fetch(url, { headers: { cookie } })).headers.getSetCookie();
  const { promise, resolve } = Promise.withResolvers<string>();
  let text = "";
  const lines = [
    `GET ${url.pathname} HTTP/1.1`,
    `Host: ${url.host}`,
    `Origin: ${url.origin}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    ...(cookie ? [`Cookie: ${cookie}`] : []),
  ];
  using _socket = await Bun.connect({
    hostname: url.hostname,
    port: +url.port,
    socket: {
      open: (socket) => void socket.write(`${lines.join("\r\n")}\r\n\r\n`),
      data(_, bytes) {
        text += bytes.toString();
        if (text.includes("\r\n\r\n")) resolve(text);
      },
    },
  }).then((it) => Object.assign(it, { [Symbol.dispose]: () => it.end() }));
  const head = (await promise).split("\r\n\r\n")[0]!;
  expect(head).toStartWith("HTTP/1.1 101");
  return [...head.matchAll(/^set-cookie: (.*)$/gim)].map(([, line]) => line!.trim());
}

test("answers that arrive in any order never bring back whoever signed out since they were asked for", async () => {
  const dir = mkdtempSync(join(root, "order-"));
  await Bun.write(
    join(dir, "live.ts"),
    `import { createRealtime } from ${src("batteries/realtime")};
export const rt = createRealtime({ auth: (_request, cookies) => (cookies.set("seen", crypto.randomUUID()), { id: "x" }) });`,
  );
  // The token is signed, so nothing on the server ends it.
  await Bun.write(
    join(dir, "api/[what].ts"),
    `export const GET = (request, { cookies, params }) => {
  const token = cookies.get("token");
  if (params.what === "other") cookies.set("seen", crypto.randomUUID());
  if (params.what === "renew" && token) cookies.set("token", token.split("~")[0] + "~" + crypto.randomUUID());
  if (params.what === "ann" || params.what === "bob") cookies.set("token", params.what);
  if (params.what === "out") cookies.delete("token");
  return new Response("", { headers: params.what === "clear" ? { "Clear-Site-Data": '"cookies"' } : {} });
};`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { rt } from "./live";
export default {
  realtime: rt,
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("token")?.split("~")[0] ?? null,
  pages: [{ path: "/", meta: { title: "Home" }, render: ({ cookies }) => (cookies.set("seen", crypto.randomUUID()), <main>home</main>) }],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  const seen = { late: 0, brokenOff: 0 };
  const play = async (seed: number) => {
    const { one, chance } = random(seed);
    const jar = new Map<string, string>();
    const steps: string[] = [];
    /** For whom each mark was made. */
    const madeFor = new Map<string, string>();
    const personIn = (cookies: ReadonlyMap<string, string>) => cookies.get("token")?.split("~")[0] ?? "nobody";
    const send = async (what: string) => {
      const before = new Map(jar);
      const path = what === "page" ? "/" : what === "socket" ? "/_bloodjet/rt" : `/api/${what}`;
      const cookie = [...before].map((pair) => pair.join("=")).join("; ");
      const lines = await cookiesOfAnswer(new URL(path, site.url), cookie, what === "socket");
      return { what, before, cookies: lines.map((line) => Bun.Cookie.parse(line)) };
    };
    const receive = ({ what, before, cookies }: Awaited<ReturnType<typeof send>>) => {
      steps.push(`${what} of ${personIn(before)} for ${personIn(jar)}`);
      const [was, wasMarked] = [personIn(jar), jar.has("__Host-bj_visitor")];
      const after = new Map(before);
      for (const browser of [jar, after]) {
        if (what === "clear") browser.clear();
        for (const { name, value, maxAge } of cookies) {
          if (value && maxAge !== 0) browser.set(name, value);
          else browser.delete(name);
        }
      }
      const written = cookies.find(({ name }) => name === "__Host-bj_visitor")?.value;
      if (written) madeFor.set(written, personIn(after));
      if (was === "nobody" && personIn(before) !== "nobody") seen.late++;
      // A login that no answer has said anything about yet gets its mark with the first one, however late that is.
      const wasRight = madeFor.get(before.get("__Host-bj_visitor") ?? "") === personIn(before);
      if (was !== "nobody" || wasMarked || !wasRight) return;
      // Whoever has gone is back only with a login, and then the next answer says so.
      if (personIn(jar) === "nobody") expect([...steps, jar.has("__Host-bj_visitor")]).toEqual([...steps, false]);
      else if (!jar.has("__Host-bj_visitor")) seen.brokenOff++;
    };
    let open: ReturnType<typeof send>[] = [];
    steps.push(`seed ${seed}`);
    for (let step = 0; step < 40; step++) {
      const next = one(["other", "other", "page", "socket", "renew", "ann", "bob", "out", "out", "clear"]);
      open.push(send(next));
      while (open.length && chance(0.5)) {
        const answer = one(open);
        open = open.filter((it) => it !== answer);
        receive(await answer);
      }
    }
    for (const answer of open) receive(await answer);
    // Once nothing is on its way any more, one answer makes everything right.
    receive(await send("page"));
    const mark = jar.get("__Host-bj_visitor");
    expect([...steps, !!mark, jar.has("__Host-bj_visitor_key")]).toEqual([
      ...steps,
      personIn(jar) !== "nobody",
      personIn(jar) !== "nobody",
    ]);
    // It stays the same mark, so no open page of theirs loads again.
    receive(await send("other"));
    receive(await send("socket"));
    expect(jar.get("__Host-bj_visitor")).toBe(mark as string);
  };
  const first = Math.floor(Math.random() * 1e9);
  for (let seed = first; seed < first + 25; seed++) await play(seed);
  expect(Math.min(seen.late, seen.brokenOff)).toBeGreaterThan(0);
}, 30_000);

test("a page that is just opening hears of a sign-in in another tab", async () => {
  if (skipIfNoChromium("visitor-opening")) return;
  await using account = await openAccount("opening");
  const play = async (wait: number) => {
    const { tab, sign, open } = await account.visit();
    // In the first moments of a page Chrome doesn't tell it of a cookie that changes.
    await tab.runFirst(`addEventListener("pageshow", () => setTimeout(() => {
      if (${account.shows("nobody")}) fetch("/api/sign?ann");
    }, ${wait}))`);
    for (let round = 0; round < 6; round++) {
      await sign("");
      await open();
      await tab.waitFor(account.shows("ann"));
    }
  };
  await Promise.all([0, 1, 2, 3, 4, 5].map(play));
}, 60_000);

test("a download that takes the place of the fresh page after a reload leaves nobody with the page of another", async () => {
  if (skipIfNoChromium("visitor-reload")) return;
  await using account = await openAccount("reload");
  const { tab, sign, open } = await account.visit();
  await sign("ann");
  await open();
  await tab.waitFor(`globalThis.__bloodjetNav?.push && ${account.shows("ann")}`);
  // What was typed comes back with a reload, so that page loads once more, and the second answer is held back.
  const answer = Promise.withResolvers<void>();
  let asked = 0;
  account.atRequest(() => (++asked === 2 ? answer.promise : undefined));
  await tab.runFirst(`
    if (performance.getEntriesByType("navigation")[0]?.type === "reload") setTimeout(() => {
      sessionStorage.atClick = getComputedStyle(document.documentElement).display;
      document.getElementById("file").click();
      const now = Date.now;
      // The time in which the page waits for a load of its own.
      setTimeout(() => { Date.now = () => now() + 11_000; }, 200);
    }, 300)`);
  await sign("");
  await tab.runSoon("location.reload()");
  await tab.waitFor("sessionStorage.atClick");
  expect(await tab.run<string>("sessionStorage.atClick")).toBe("none");
  answer.resolve();
  await sign("bob");
  await tab.waitFor(account.shows("bob"));
}, 30_000);

test("HTML of a writer can't keep a page on screen for somebody who has gone, whatever ids it has", async () => {
  if (skipIfNoChromium("visitor-named")) return;
  await using account = await openAccount("named");
  // The fresh page takes a while, and until then the old one may not be seen.
  account.atRequest((who) => (who === "nobody" ? Bun.sleep(1500) : undefined));
  const play = async (isOld: boolean) => {
    const { tab, sign, open } = await account.visit();
    // A browser without these hands out the element of that name instead.
    if (isOld) await tab.runFirst("delete globalThis.cookieStore; delete globalThis.navigation;");
    // Nobody can ask a page that waits for the next one, so it notes itself how it looks.
    await tab.runFirst(`setInterval(() => {
      if (${account.shows("ann")}) sessionStorage.look = document.querySelector("h1").getClientRects().length ? "seen" : "hidden";
    }, 50)`);
    await sign("ann");
    await open("/named/");
    await tab.waitFor(`document.readyState === "complete" && ${account.shows("ann")}`);
    await Bun.sleep(300);
    await sign("");
    // Such a browser says nothing of a cookie, so the page looks when somebody comes back to it.
    if (isOld) await tab.run(`void dispatchEvent(new Event("focus"))`);
    await tab.waitFor(account.shows("nobody"));
    expect(await tab.run<string>("sessionStorage.look")).toBe("hidden");
  };
  await Promise.all([play(false), play(true)]);
}, 30_000);

test("a page that arrives after its visitor signed out elsewhere loads again, also when it sets a cookie", async () => {
  if (skipIfNoChromium("visitor-counted")) return;
  await using account = await openAccount("counted");
  const { tab, sign, open } = await account.visit();
  await tab.runFirst(`addEventListener("pageshow", () => (sessionStorage.pages = +(sessionStorage.pages ?? 0) + 1))`);
  await sign("ann");
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  account.atRequest((who) => (who === "counted" ? (asked.resolve(), answer.promise) : undefined));
  void open("/counted/");
  await asked.promise;
  await sign("");
  answer.resolve();
  await tab.waitFor(account.shows("nobody"));
  expect(await tab.run<string>("document.cookie")).not.toContain("bj_visitor");
  await Bun.sleep(1000);
  expect(await tab.run<number>("+sessionStorage.pages")).toBeLessThan(4);
}, 30_000);

const STORAGES = {
  fine: "",
  blocked: `Object.defineProperty(globalThis, "sessionStorage", { get() { throw new DOMException("no", "SecurityError"); } });`,
  full: `for (let size = 6_000_000; size >= 1; size = Math.floor(size / 2))
    for (;;) try { sessionStorage.f = (sessionStorage.f ?? "") + "x".repeat(size); } catch { break; }`,
};

test.each(Object.entries(STORAGES))(
  "with a storage that is %s a page of somebody who has gone is never seen, and it doesn't load all the time",
  async (how, storage) => {
    if (skipIfNoChromium(`visitor-storage-${how}`)) return;
    await using account = await openAccount(`storage-${how}`);
    const { tab, sign, open } = await account.visit();
    await tab.runFirst(storage);
    // Another website can give the window its name, and a page that can't count its loads waits until it is ten seconds old.
    await tab.runFirst(`window.name = "\\nbjVisitor 0 3\\nbjRefused 1 1".repeat(5);
      const now = performance.now.bind(performance);
      performance.now = () => now() + 9000;`);
    const isSeen = `getComputedStyle(document.documentElement).display !== "none"`;
    await sign("ann");
    await open();
    await tab.waitFor(`globalThis.__bloodjetNav?.push && ${account.shows("ann")}`);
    await sign("");
    await tab.waitFor(`${account.shows("nobody")} && ${isSeen}`);
    await sign("bob");
    await tab.waitFor(`${account.shows("bob")} && ${isSeen}`);
    if (how === "fine") return;
    // A cache that goes on to show bob to everybody.
    const page = await tab.run<string>("fetch(location.href).then((answer) => answer.text())");
    let asked = 0;
    account.atRequest(() => (asked++, new Response(page, { headers: { "Content-Type": "text/html" } })));
    await sign("");
    await tab.waitFor(`!(${isSeen})`);
    for (let look = 0; look < 20; look++) {
      await Bun.sleep(200);
      // Between two pages there is none to ask.
      expect(
        await tab.run<boolean>(`document.readyState === "complete" && performance.now() > 9600 && ${isSeen}`),
      ).toBe(false);
    }
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(7);
    // Whoever it belongs to gets it back.
    await sign("bob");
    await tab.waitFor(`${account.shows("bob")} && ${isSeen}`);
  },
  30_000,
);

test("a page of somebody known by a header stays where the browser takes no cookies", async () => {
  if (skipIfNoChromium("visitor-no-cookies")) return;
  const dir = mkdtempSync(join(root, "no-cookies-"));
  await Bun.write(
    join(dir, "site.tsx"),
    `export default {
  navigation: true,
  visitor: () => "ann",
  pages: [{ path: "/", meta: { title: "Home" }, render: () => <h1>ann</h1> }],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  using tab = await openPage(chrome, await chrome.newContext());
  // As Chrome does when somebody blocks all cookies.
  await tab.runFirst(`Object.defineProperty(Navigator.prototype, "cookieEnabled", { get: () => false });
    Object.defineProperty(Document.prototype, "cookie", { get: () => "", set() {} });
    Object.defineProperty(globalThis, "sessionStorage", { get() { throw new DOMException("no", "SecurityError"); } });`);
  await tab.open(site.url.href);
  await tab.waitFor("globalThis.__bloodjetNav?.push");
  const began = await tab.run<number>("performance.timeOrigin");
  await Bun.sleep(1500);
  expect(await tab.run(`[performance.timeOrigin, getComputedStyle(document.documentElement).display]`)).toEqual([
    began,
    "block",
  ]);
}, 30_000);

test("what a guest got on a page for everybody, from whatever answers, goes when somebody signs in", async () => {
  if (skipIfNoChromium("visitor-guest-form")) return;
  const ways = ["html", "result", "call", "endpoint", "presigned", "sent"];
  // It takes no header but its own, so what a page says to its site can't go there.
  const allow = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "PUT" };
  using storage = Bun.serve({ port: 0, fetch: () => new Response(null, { headers: allow }) });
  (globalThis as { $storage?: string }).$storage = storage.url.href;
  const dir = mkdtempSync(join(root, "guest-form-"));
  await Bun.write(
    join(dir, "note.tsx"),
    `import { enhance } from ${src("index.tsx")};
const Note = ({ id, error }) => <form id={id} method="post"><input name="phone" /><output>{error}</output><button>Send</button></form>;
export default enhance(import.meta, Note, "./note.client.ts");`,
  );
  await Bun.write(
    join(dir, "note.client.ts"),
    `import { callAction, enhanceForm } from ${src("client/forms-client.ts")};
import { uploadDirect, uploadFile } from ${src("batteries/uploads.client.ts")};
const showFor = (form, ask) => { form.onsubmit = async (event) => {
  event.preventDefault();
  form.querySelector("output").textContent = await ask(form.querySelector("input").value);
}; };
const ways = {
  endpoint: (form) => showFor(form, async (phone) => (await callAction("/api/check", { phone })).data.text),
  presigned: (form) => showFor(form, async (phone) =>
    (await uploadDirect(new Blob([phone]), { presignUrl: "/api/check", completeUrl: "/api/check" })).text),
  sent: (form) => showFor(form, async (phone) => (await uploadFile("/api/check", new Blob([phone]), { method: "POST" })).json().text),
  html: (form) => enhanceForm(form),
  result: (form) => enhanceForm(form, { onResult: ({ errors }) => { form.querySelector("output").textContent = errors.phone; } }),
  call: (form) => { form.onsubmit = async (event) => {
    event.preventDefault();
    form.querySelector("output").textContent = (await callAction(location.href, new FormData(form))).errors.phone;
  }; },
};
export default (form) => { ways[form.id](form); form.dataset.ready = ""; };`,
  );
  await Bun.write(
    join(dir, "api/sign.ts"),
    `export const GET = (_request, { cookies }) => (cookies.set("sid", "ann"), new Response());`,
  );
  await Bun.write(
    join(dir, "api/check.ts"),
    `export const POST = async () => Response.json({ text: "Number 555 is taken", url: globalThis.$storage, key: "k" });`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { actions, fail } from ${src("batteries/forms")};
import Note from "./note";
const action = actions({ default: async (request) => fail({ phone: "Number " + (await request.formData()).get("phone") + " is taken" }) });
const page = (id) => ({ path: "/" + id + "/", meta: { title: id }, revalidate: 60, action, render: ({ result }) => <Note id={id} error={result?.errors?.phone?.[0]} /> });
export default {
  navigation: true,
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  pages: [{ path: "/", meta: { title: "Home" }, body: "home" }, ...${JSON.stringify(ways)}.map(page)],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  await Promise.all(
    ways.map(async (way) => {
      const context = await chrome.newContext();
      using tab = await openPage(chrome, context);
      using other = await openPage(chrome, context);
      await tab.open(new URL(`/${way}/`, site.url).href);
      await other.open(site.url.href);
      await tab.waitFor(`globalThis.__bloodjetNav?.push && document.querySelector("form[data-ready]")`);
      await tab.run(`document.querySelector("input").value = "555"; document.querySelector("form").requestSubmit()`);
      const isShown = `document.body.textContent.includes("Number 555 is taken")`;
      await tab.waitFor(isShown);
      // Nothing changes for the guest.
      await Bun.sleep(800);
      expect([way, await tab.run<boolean>(isShown)]).toEqual([way, true]);
      await other.waitFor("document.readyState === 'complete'");
      await other.run(`fetch("/api/sign").then(() => {})`);
      await tab.waitFor(`!${isShown} && document.querySelector("form[data-ready]")`);
    }),
  );
}, 30_000);

test("live parts go on however often somebody signs in and out while they connect", async () => {
  if (skipIfNoChromium("visitor-connecting")) return;
  const dir = mkdtempSync(join(root, "connecting-"));
  await Bun.write(
    join(dir, "live.ts"),
    `import { createRealtime } from ${src("batteries/realtime")};
export const rt = createRealtime({ auth: async (_request, cookies) => (await Bun.sleep(1500), { id: cookies.get("sid") ?? "nobody" }) });
export const news = rt.channel("news", { authorize: () => true });
setInterval(() => news.publish({}, "news"), 100).unref();`,
  );
  await Bun.write(
    join(dir, "api/sign.ts"),
    `export const GET = ({ url }, { cookies }) => {
  const who = new URL(url).search.slice(1);
  if (who) cookies.set("sid", who);
  else cookies.delete("sid");
  return new Response();
};`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { Live } from ${src("batteries/realtime")};
import { news, rt } from "./live";
export default {
  realtime: rt,
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  pages: [
    { path: "/", meta: { title: "Home" }, body: "home" },
    { path: "/ws/", meta: { title: "Socket" }, body: <main><Live channel={news}>-</Live></main> },
    { path: "/sse/", meta: { title: "Stream" }, body: <main><Live channel={news} transport="sse">-</Live></main> },
  ],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  const isLive = `document.querySelector("[data-live-id]")?.textContent === "news"`;
  const play = async (path: string, waits: number[]) => {
    const context = await chrome.newContext();
    using tab = await openPage(chrome, context);
    using other = await openPage(chrome, context);
    await other.open(site.url.href);
    await other.waitFor("document.readyState === 'complete'");
    await tab.runFirst(`addEventListener("pageshow", () => (sessionStorage.pages = +(sessionStorage.pages ?? 0) + 1))`);
    await tab.open(new URL(path, site.url).href);
    await tab.waitFor(`document.querySelector("[data-live-id]") && document.readyState === "complete"`);
    const loaded = performance.now();
    for (const [index, wait] of waits.entries()) {
      await Bun.sleep(wait);
      await other.run(`fetch("/api/sign?${index % 2 ? "" : "ann"}").then(() => {})`);
    }
    // The page looks half a second later who is there. By then the connection of the guest can be answered, after 1.5
    // seconds, and then ann gets a page of her own. A busy computer can be that slow.
    const isBeforeConnection = performance.now() - loaded < 700;
    await tab.waitFor(isLive, 10);
    // A page that was nobody's is ann's now as it is.
    if (waits.length === 1 && isBeforeConnection)
      expect([path, await tab.run<string>("sessionStorage.pages")]).toEqual([path, "1"]);
    // No page loads more often than somebody came or went, but for one that was asked for just before.
    expect(await tab.run<number>("+sessionStorage.pages")).toBeLessThanOrEqual(2 * waits.length);
  };
  const some = (count: number) => Array.from({ length: count }, () => 50 + Math.random() * 1500);
  await Promise.all(
    ["/ws/", "/sse/"].flatMap((path) => [
      play(path, [100]),
      // Each page that waits for its connection becomes somebody else's just before it has one.
      play(path, [200, 1700, 800]),
      play(path, some(3)),
      play(path, some(3)),
      play(path, some(5)),
      // Ann is back before the page has noticed that she was gone, but its connection was refused meanwhile.
      play(path, [1250, 811, 576, 1100, 464]),
      play(path, [1342, 463, 1091, 568, 425]),
      play(path, [1375, 422, 970, 699, 373]),
      play(path, [849, 512, 790, 715, 361]),
      play(path, [1045, 507, 804, 635, 316]),
      play(path, [1181, 1208, 690, 1249, 205]),
    ]),
  );
}, 40_000);

test("a page of whom the site couldn't tell loads once more when its live part is refused, and then stays", async () => {
  if (skipIfNoChromium("visitor-untold")) return;
  const dir = mkdtempSync(join(root, "untold-"));
  const made: string[] = ((globalThis as { $untold?: string[] }).$untold = []);
  await Bun.write(
    join(dir, "live.ts"),
    `import { createRealtime } from ${src("batteries/realtime")};
export const rt = createRealtime({ auth: () => ({ id: "ann" }) });
export const news = rt.channel("news", { authorize: () => true });`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { Live } from ${src("batteries/realtime")};
import { news, rt } from "./live";
const page = (path, transport) => ({ path, meta: { title: path }, render: () => {
  globalThis.$untold.push(path);
  return <main><Live channel={news} transport={transport}>-</Live></main>;
} });
export default {
  realtime: rt,
  visitor: ({ url }) => { if (url.includes("/_bloodjet/rt")) return "ann"; throw new Error("The database is down"); },
  pages: [{ path: "/", meta: { title: "Home" }, body: "home" }, page("/ws/"), page("/sse/", "sse"), page("/late/", "sse")],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  for (const path of ["/ws/", "/sse/", "/late/"]) {
    using tab = await openPage(chrome, await chrome.newContext());
    // The cookie that comes with the refusal can end the page before it hears of the refusal itself.
    if (path === "/late/")
      await tab.runFirst(`if (!sessionStorage.isSecond) {
        sessionStorage.isSecond = "yes";
        const listen = EventSource.prototype.addEventListener;
        EventSource.prototype.addEventListener = function (type, act) {
          if (type !== "visitor") listen.call(this, type, act);
        };
      }`);
    await tab.open(new URL(path, site.url).href);
    await Bun.sleep(2500);
    expect([path, made.filter((it) => it === path).length]).toEqual([path, 2]);
  }
}, 30_000);

test("after rt.revoke() nobody sees the open page any more, whatever its storage is like", async () => {
  if (skipIfNoChromium("visitor-revoked")) return;
  const dir = mkdtempSync(join(root, "revoked-"));
  const shared = globalThis as { $revoke?: (userId: string) => Promise<unknown>; $made?: string[] };
  const made: string[] = (shared.$made = []);
  await Bun.write(
    join(dir, "live.ts"),
    `import { createRealtime } from ${src("batteries/realtime")};
export const rt = createRealtime({ auth: (request) => ({ userId: new Bun.CookieMap(request.headers.get("cookie") ?? "").get("sid") }) });
export const news = rt.channel("news", { authorize: () => true, history: 1 });
globalThis.$revoke = (userId) => rt.revoke({ userId });`,
  );
  await Bun.write(
    join(dir, "api/sign.ts"),
    `export const GET = ({ url }, { cookies }) => (cookies.set("sid", new URL(url).search.slice(1)), new Response());`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { Live } from ${src("batteries/realtime")};
import { news, rt } from "./live";
const page = (path, transport) => ({ path, meta: { title: path }, render: ({ cookies }, sid = cookies.get("sid")) =>
  (globalThis.$made.push(sid), <main><h1>{sid}</h1><Live channel={news} transport={transport}>-</Live></main>) });
export default {
  realtime: rt,
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  pages: [{ path: "/", meta: { title: "Home" }, body: "home" }, page("/ws/"), page("/sse/", "sse")],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  await Promise.all(
    ["/ws/", "/sse/"].flatMap((path) =>
      Object.entries(STORAGES).map(async ([how, storage]) => {
        const who = `${how}-${path.replaceAll("/", "")}`;
        using tab = await openPage(chrome, await chrome.newContext());
        await tab.runFirst(storage);
        // A load that nobody can count comes once the page is ten seconds old. The revoke answers within five.
        await tab.runFirst(`const now = performance.now.bind(performance); performance.now = () => now() + 2000;`);
        await tab.open(new URL(`/api/sign?${who}`, site.url).href);
        await tab.open(new URL(path, site.url).href);
        await tab.waitFor(
          `document.querySelector("[data-live-id]") && document.querySelector("h1").textContent === "${who}"`,
        );
        await Bun.sleep(500);
        const isSeen = `getComputedStyle(document.documentElement).display !== "none"`;
        const before = await tab.run<number>("performance.timeOrigin");
        await shared.$revoke!(who);
        await tab.waitFor(`performance.timeOrigin !== ${before} || !(${isSeen})`, 6);
        await tab.waitFor(`performance.timeOrigin !== ${before} && document.querySelector("h1") && ${isSeen}`, 10);
        await Bun.sleep(1000);
        expect([who, made.filter((it) => it === who).length]).toEqual([who, 2]);
      }),
    ),
  );
}, 40_000);

test("a page that waits for its styles doesn't go into a document that is somebody else's by then", async () => {
  if (skipIfNoChromium("visitor-styled")) return;
  await using account = await openAccount("styled");
  const { tab, sign, open } = await account.visit();
  const styles = Promise.withResolvers<void>();
  const shared = globalThis as { $atStyle?: Promise<void> };
  shared.$atStyle = styles.promise;
  await open("/shared/");
  await tab.waitFor("globalThis.__bloodjetNav?.push");
  await tab.runSoon(`globalThis.__bloodjetNav.push("/styled/")`);
  await tab.waitFor(`document.querySelector("link[href='/api/style']")`);
  await sign("ann");
  // The document showed nothing but what everybody gets, so it is theirs now.
  await tab.waitFor("globalThis.$bjVisitor?.length > 1");
  styles.resolve();
  await tab.waitFor(account.shows("ann"));
}, 30_000);

test("a part that arrives once somebody else has signed in neither goes into the page nor runs", async () => {
  if (skipIfNoChromium("visitor-part")) return;
  await using account = await openAccount("part");
  const { tab, sign, open } = await account.visit();
  const part = Promise.withResolvers<void>();
  (globalThis as { $atPart?: Promise<void> }).$atPart = part.promise;
  // The page is given up at once if nobody looks at it, and otherwise a moment later.
  await tab.runFirst(`Document.prototype.hasFocus = () => true;
    new MutationObserver(() => {
      const part = document.getElementById("part");
      if (part) sessionStorage.parts = (sessionStorage.parts ?? "") + part.textContent + " ";
    }).observe(document, { childList: true, subtree: true });`);
  await sign("ann");
  await open("/shared/");
  await tab.waitFor("globalThis.__bloodjetNav?.push");
  await tab.runSoon(`globalThis.__bloodjetNav.push("/late/")`);
  await tab.waitFor(account.shows("ann"));
  await sign("bob");
  part.resolve();
  await tab.waitFor(`${account.shows("bob")} && document.getElementById("part") && sessionStorage.partRan`);
  expect(await tab.run<string>("sessionStorage.parts")).not.toContain("ann");
}, 30_000);

test("a form that its answer sends on to another address isn't sent there as whoever has signed in meanwhile", async () => {
  if (skipIfNoChromium("visitor-sent-on")) return;
  await using account = await openAccount("sent-on");
  const { tab, sign, open } = await account.visit();
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const sent: string[] = [];
  Object.assign(globalThis, { $sent: sent, $atAction: () => (asked.resolve(), answer.promise) });
  await sign("ann");
  await open("/send/");
  await tab.waitFor(`globalThis.__bloodjetNav?.push && ${account.shows("ann")}`);
  await tab.runSoon(`document.querySelector("form button").click()`);
  await asked.promise;
  await sign("bob");
  answer.resolve();
  await tab.waitFor(`!(${account.shows("ann")})`);
  expect(sent).toEqual([]);

  // Who stays the same person has it sent on.
  await open("/send/");
  await tab.waitFor(`globalThis.__bloodjetNav?.push && ${account.shows("bob")}`);
  await tab.runSoon(`document.querySelector("form button").click()`);
  while (!sent.length) await Bun.sleep(20);
  expect(sent).toEqual(["bob sent what bob wrote"]);
}, 30_000);

test("what somebody typed on a guest's page that stayed on screen goes when they sign out", async () => {
  if (skipIfNoChromium("visitor-typed")) return;
  await using account = await openAccount("typed");
  const { tab, sign, open } = await account.visit();
  await open();
  await tab.waitFor(`globalThis.__bloodjetNav?.push && ${account.shows("nobody")}`);
  // After a click the page waits for the next one, and a download never brings any.
  await tab.runSoon(`document.getElementById("file").click()`);
  await tab.waitFor(`globalThis[Symbol.for("bj.visitor")]?.leavingUntil > Date.now()`);
  await sign("ann");
  await Bun.sleep(1000);
  await tab.run(`document.getElementById("note").value = "written by ann"`);
  const isShown = `document.getElementById("note").value && getComputedStyle(document.documentElement).display !== "none"`;
  expect(await tab.run<boolean>(`!!(${isShown})`)).toBe(true);
  await sign("");
  await tab.waitFor(`!(${isShown})`, 3);
  await tab.runSoon("const now = Date.now; Date.now = () => now() + 11_000;");
  await tab.waitFor(
    `${account.shows("nobody")} && !document.getElementById("note").value && getComputedStyle(document.documentElement).display !== "none"`,
  );
}, 30_000);

test("what somebody typed on a guest's page goes with them, also where a cache gives everybody that page", async () => {
  if (skipIfNoChromium("visitor-cached")) return;
  await using account = await openAccount("cached");
  const { tab, sign, open } = await account.visit();
  await open();
  await tab.waitFor(`globalThis.__bloodjetNav?.push && ${account.shows("nobody")}`);
  const guestPage = await tab.run<string>("fetch(location.href).then((answer) => answer.text())");
  account.atRequest(() => new Response(guestPage, { headers: { "Content-Type": "text/html" } }));
  await sign("ann");
  // It loads a few times and then stays, because it would go on for ever.
  await Bun.sleep(4000);
  const note = `document.getElementById("note").value`;
  await tab.run(`${note} = "written by ann"`);
  await Bun.sleep(1000);
  expect(await tab.run<string>(note)).toBe("written by ann");
  await sign("");
  await tab.waitFor(`!${note}`);
}, 30_000);

test("what a form brings for whoever has just signed in never goes into the page of the one before", async () => {
  if (skipIfNoChromium("visitor-form")) return;
  const dir = mkdtempSync(join(root, "form-"));
  await Bun.write(
    join(dir, "note.tsx"),
    `import { enhance } from ${src("index.tsx")};
const Note = ({ of }) => <form id="note" method="post"><output>{of}</output><button>Send</button></form>;
export default enhance(import.meta, Note, "./note.client.ts");`,
  );
  await Bun.write(
    join(dir, "note.client.ts"),
    `import { enhanceForm } from ${src("client/forms-client.ts")};
export default (form) => { enhanceForm(form); form.dataset.ready = ""; };`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import Note from "./note";
const user = ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid");
export default {
  visitor: user,
  pages: [{
    path: "/",
    meta: { title: "Home" },
    render: ({ cookies }) => <Note of={cookies.get("sid") ?? "nobody"} />,
    action: (_request, { cookies }) => (cookies.set("sid", cookies.get("sid") === "ann" ? "bob" : "ann"), { ok: true }),
  }],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  using tab = await openPage(chrome, await chrome.newContext());
  // Everything each document ever showed.
  await tab.runFirst(`const seen = new Set();
    new MutationObserver(() => {
      const form = document.querySelector("form");
      if (form?.querySelector("button")?.textContent) seen.add(form.textContent);
      sessionStorage[performance.timeOrigin] = [...seen].join();
    }).observe(document, { subtree: true, childList: true, characterData: true });`);
  await tab.open(site.url.href);
  for (const [before, after] of [
    ["nobody", "ann"],
    ["ann", "bob"],
  ]) {
    const isReady = (name: string) =>
      `document.querySelector("form[data-ready]") && document.querySelector("output").textContent === "${name}"`;
    await tab.waitFor(isReady(before!));
    await tab.run(`void document.querySelector("form").requestSubmit()`);
    await tab.waitFor(isReady(after!));
  }
  const documents = await tab.run<string[]>(
    "Object.keys(sessionStorage).filter(Number).sort().map((at) => sessionStorage[at])",
  );
  expect(documents).toEqual(["nobodySend", "annSend", "bobSend"]);
}, 30_000);

test.each([
  ["start", start],
  ["dev", dev],
] as const)(
  "the first page of a guest is theirs already, also when middleware starts their session (%s)",
  async (mode, serve) => {
    const dir = join(root, `guest-${mode}`);
    await Bun.write(
      join(dir, "site.tsx"),
      `import { createSession } from ${src("batteries/session")};
const sessions = createSession({ store: ":memory:" });
export default {
  visitor: sessions,
  middleware: async (request, ctx, next) => {
    if (!request.url.endsWith("?stranger")) await sessions.set(ctx, { cart: [] });
    return next();
  },
  pages: [
    { path: "/", meta: { title: "Shop" }, render: ({ cookies }) => <main>{cookies.size}</main> },
    { path: "/finished/", meta: { title: "Finished" }, body: <main>{"For everybody. ".repeat(20)}</main> },
    { path: "/kept/", meta: { title: "Kept" }, revalidate: 60, render: () => <main>{"For everybody. ".repeat(20)}</main> },
  ],
};`,
    );
    if (mode === "start") await publish(dir);
    using server = await serve(dir, 0);
    const ask = async (path: string, encoding: string) => {
      const answer = await fetch(new URL(path, server.url), { headers: { "Accept-Encoding": encoding } });
      const html = await answer.text();
      const cookies = answer.headers.getSetCookie().map((line) => Bun.Cookie.parse(line));
      return {
        mark: visitorOfHtml(html),
        inCookie: cookies.find(({ name }) => name.endsWith("bj_visitor"))?.value,
        page: html.slice(html.indexOf("-->") + 3),
        encoding: answer.headers.get("content-encoding"),
      };
    };
    for (const path of ["/", "/finished/", "/kept/"]) {
      const { page } = await ask(path, "identity");
      for (const encoding of ["gzip", "br", "identity", "br"]) {
        const guest = await ask(path, encoding);
        expect(guest.mark).toMatch(/^\w{32}$/);
        expect([path, guest.inCookie, guest.page]).toEqual([path, guest.mark, page]);
        const stranger = await ask(`${path}?stranger`, encoding);
        expect([path, stranger.mark, stranger.inCookie]).toEqual([path, "0", undefined]);
        if (path !== "/") expect(stranger.page).toBe(page);
      }
    }
    // A finished page goes out as it is once it has a place for the mark.
    while (mode === "start" && (await ask("/finished/", "br")).encoding !== "br") await Bun.sleep(5);
  },
);

test("the browser hears who it is with private answers alone, once, and all servers call one person the same", async () => {
  const dir = join(root, "cookies");
  await Bun.write(
    join(dir, "site.tsx"),
    `const sessions = globalThis.sessionsAtServer;
const user = ({ headers }) => {
  const sid = new Bun.CookieMap(headers.get("cookie") ?? "").get("sid");
  return sessions.ended.has(sid) ? null : sid;
};
const page = (path, render, more) => ({ path, meta: { title: path }, render, ...more });
const SIGN_OUT = ["sid=; Path=/; Max-Age=0", "sid=other; Path=/other"];
export default {
  allowedOrigins: ["https://other.example"],
  visitor: user,
  pages: [
    { path: "/", meta: { title: "Home" }, body: "home" },
    page("/shared/", () => "shared", { revalidate: 60 }),
    page("/mine/", () => "mine"),
    page("/in/", ({ cookies }) => (cookies.set("sid", "ann"), "in")),
    page("/out/", ({ cookies }) => (cookies.delete("sid"), "out")),
    page("/shown/", ({ cookies }) => (cookies.delete("bj_flash_note"), "shown")),
    page("/tidy/", ({ cookies }) => (cookies.delete("utm_source"), "tidied")),
    page("/out/here/", () => new Response("", { headers: SIGN_OUT.map((line) => ["Set-Cookie", line]) })),
    page("/out/there/", () => new Response("", { headers: SIGN_OUT.toReversed().map((line) => ["Set-Cookie", line]) })),
    page("/slow/", async ({ cookies }) => (cookies.set("theme", "dark"), await sessions.end?.(), "slow")),
    page("/slow/own/", async () => (await sessions.end?.(), new Response("", { headers: { "Set-Cookie": "bj_form=1; Path=/" } }))),
    page("/clear/", () => new Response("", { headers: { "Clear-Site-Data": '"cookies"' } })),
  ],
};`,
  );
  const sessions: { ended: Set<string>; end?: () => void } = { ended: new Set() };
  Object.assign(globalThis, { sessionsAtServer: sessions });
  await publish(dir);
  using first = await start(dir, 0);
  using second = await start(dir, 0);
  const ask = async (path: string, cookie = "", from = "same-origin", server = first) => {
    const headers = { cookie, "Sec-Fetch-Site": from };
    const answer = await fetch(new URL(path, server.url), { headers });
    const lines = answer.headers.getSetCookie().filter((line) => line.startsWith("__Host-bj_"));
    const [mark, key] = lines.map((line) => Bun.Cookie.parse(line));
    const html = await answer.text();
    const pair = lines.map((line) => line.split(";")[0]).join("; ");
    return { html, lines, pair, mark, key, isPublic: /public/.test(answer.headers.get("cache-control") ?? "") };
  };

  // Two answers at once, also of two servers: the last one to arrive changes nothing.
  const [one, two] = await Promise.all([ask("/mine/", "sid=ann"), ask("/mine/", "sid=ann", "same-origin", second)]);
  expect(one.lines).toHaveLength(2);
  expect(two.lines).toEqual(one.lines);
  expect(one.mark).toMatchObject({ httpOnly: false, secure: true, path: "/" });
  expect(one.key).toMatchObject({ httpOnly: true, secure: true, path: "/" });
  expect(one.html).toStartWith(`<!--bj-visitor ${one.mark!.value}--><!doctype html>`);
  expect(one.html + one.pair).not.toContain("ann");

  // Another login of the same person at this browser is nobody new, and another person is.
  const signedIn = `sid=ann; ${one.pair}`;
  expect((await ask("/mine/", signedIn)).lines).toEqual([]);
  const next = await ask("/mine/", `sid=bob; ${one.pair}`);
  expect(next.mark!.value).not.toBe(one.mark!.value);
  // Somebody who signed in and hasn't been told yet: the answer that does it says so.
  expect((await ask("/in/")).mark?.value).toMatch(/^\w{32}$/);

  // What everybody gets says nothing, and stays the same for all.
  for (const path of ["/", "/shared/"]) {
    const [plain, forAnn] = [await ask(path), await ask(path, "sid=ann")];
    expect([path, forAnn.lines, forAnn.html, forAnn.isPublic]).toEqual([path, [], plain.html, plain.isPublic]);
    expect(forAnn.html).toStartWith("<!doctype html>");
  }

  // A request from another site may come without the login, or without the two cookies about it. Its answer says who is
  // here only when it makes the browser somebody else.
  const isSignOut = async (path: string, cookie: string, from: string) =>
    (await ask(path, cookie, from)).mark?.value === "";
  expect(await isSignOut("/mine/", one.pair, "same-origin")).toBe(true);
  for (const path of ["/mine/", "/shown/", "/tidy/", "/out/"])
    for (const cookie of [one.pair, "", "sid=ann", signedIn].slice(0, path === "/out/" ? 2 : 4))
      expect([path, cookie, (await ask(path, cookie, "cross-site")).lines]).toEqual([path, cookie, []]);
  expect((await ask("/in/", "", "cross-site")).mark?.value).toMatch(/^\w{32}$/);
  expect((await ask("/in/", signedIn, "cross-site")).lines).toEqual([]);
  expect((await ask("/in/", `sid=bob; ${next.pair}`, "cross-site")).mark?.value).toMatch(/^\w{32}$/);
  for (const from of ["same-origin", "cross-site"])
    for (const path of ["/out/", "/out/here/", "/out/there/", "/clear/"])
      expect([path, from, await isSignOut(path, signedIn, from)]).toEqual([path, from, true]);

  // The session ends while the answer is on its way, and somebody else may have signed in by then. So this answer says
  // nothing, and the next request does.
  for (const path of ["/slow/", "/slow/own/"]) {
    sessions.end = () => void sessions.ended.add("ann");
    expect([path, (await ask(path, signedIn)).lines]).toEqual([path, []]);
    sessions.end = undefined;
    expect([path, await isSignOut(path, signedIn, "same-origin")]).toEqual([path, true]);
    sessions.ended.clear();
  }
});

test("whatever a script of an open page gets says whose it is, whoever answers, and nobody else waits for that", async () => {
  const dir = join(root, "answers");
  const asked: string[] = ((globalThis as { $askedWho?: string[] }).$askedWho = []);
  const answers = `import { asset, notFound, redirect, unauthorized } from ${src("index.tsx")};
export const how = {
  text: () => new Response("text"),
  json: () => Response.json({ ok: true }),
  nothing: () => new Response(null, { status: 204 }),
  unchanged: () => new Response(null, { status: 304, headers: { ETag: '"1"' } }),
  refused: () => new Response("no", { status: 422 }),
  stream: () => new Response(async function* () { yield "a"; await Bun.sleep(5); yield "b"; }),
  events: () => new Response("data: 1\\n\\n", { headers: { "Content-Type": "text/event-stream" } }),
  cached: () => new Response("cached", { headers: { "Cache-Control": "public, max-age=60" } }),
  forged: () => new Response("forged", { headers: { "X-Bloodjet-Visitor": "0" } }),
  moved: () => redirect("/mine/"),
  movedByHand: () => Response.redirect("/mine/", 307),
  missing: () => notFound,
  thrownMissing: () => { throw notFound; },
  unauthorized: () => unauthorized,
  broken: () => { throw new Error("broken"); },
  wrong: () => ({ not: "an answer" }),
  tidied: ({ cookies }) => (cookies.delete("utm_source"), new Response("tidied")),
  in: ({ cookies }) => (cookies.set("sid", "eve"), new Response("in")),
  out: ({ cookies }) => (cookies.delete("sid"), new Response("out")),
};
export const answer = (request, ctx) => how[new URL(request.url).searchParams.get("how")](ctx);`;
  await Bun.write(join(dir, "answers.ts"), answers);
  for (const path of ["api/any.ts", "api/guarded/any.ts"])
    await Bun.write(
      join(dir, path),
      `import { answer } from ${JSON.stringify(join(dir, "answers.ts"))}; export const GET = answer; export const POST = answer;`,
    );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { personal } from "bloodjet";
import { formAction } from "bloodjet/forms";
import { answer } from "./answers";
const Name = personal("answers", async (_props, { cookies }) => <b>{cookies.get("sid")}</b>);
const page = (path, render, more) => ({ path, meta: { title: path }, render, ...more });
export default {
  navigation: true,
  visitor: ({ headers, url }) => (globalThis.$askedWho.push(url), new Bun.CookieMap(headers.get("cookie") ?? "").get("sid")),
  middleware: { match: ["/api/guarded", "/guard"], handle: async (request, ctx, next) =>
    new URL(request.url).pathname.startsWith("/guard/") ? answer(request, ctx) : new Response((await next()).body) },
  pages: [
    { path: "/", meta: { title: "Home" }, body: "home" },
    { path: "/parts/", meta: { title: "Parts" }, body: <Name /> },
    page("/shared/", () => "shared", { revalidate: 60, action: formAction(() => {}) }),
    page("/mine/", () => "mine", { action: answer }),
    page("/broken/", () => { throw new Error("broken"); }),
  ],
};`,
  );
  await publish(dir);
  using site = await start(dir, 0);
  const kinds = [...answers.matchAll(/^ {2}(\w+): /gm)].map(([, name]) => name!);
  const requests = [
    ...["/api/any", "/api/guarded/any", "/guard/any/"].flatMap((path) =>
      kinds.flatMap((how) => ["GET", "POST"].map((method) => ({ method, path: `${path}?how=${how}`, how }))),
    ),
    ...kinds.map((how) => ({ method: "POST", path: `/mine/?how=${how}`, how })),
    ...["/", "/shared/", "/mine/", "/parts/", "/broken/", "/not-here/", "/mine"].map((path) => ({
      method: "GET",
      path,
      how: "page",
    })),
    ...["/api/any", "/api/not-here", "/", "/shared/", "/mine/", "/not-here/"].flatMap((path) =>
      ["PUT", "POST", "OPTIONS", "HEAD"].map((method) => ({ method, path: `${path}?how=text`, how: "other" })),
    ),
  ];
  const { origin } = site.url;
  const send = async ({ method, path }: (typeof requests)[number], more: Record<string, string>, from = origin) => {
    const headers = { origin: from, ...more };
    const body = /P/.test(method[0]!) ? new URLSearchParams("a=1") : undefined;
    const answer = await fetch(origin + path, { method, headers, body, redirect: "manual" });
    await answer.arrayBuffer().catch(() => {});
    return answer;
  };
  const cookieOf = async (sid: string) => {
    const answer = await fetch(`${origin}/mine/`, { headers: { cookie: `sid=${sid}` } });
    const lines = answer.headers.getSetCookie().map((line) => line.split(";")[0]!);
    return { cookie: [`sid=${sid}`, ...lines].join("; "), mark: visitorOfHtml(await answer.text())! };
  };
  using _log = spyOn(console, "error").mockImplementation(() => {});
  const ann = await cookieOf("ann");
  const guest = { cookie: "", mark: "0" };
  const wrong: unknown[] = [];
  const scripts: Record<string, string>[] = [
    { "x-bloodjet-form": "1" },
    { "x-bloodjet-form": "html" },
    { "x-bloodjet-nav": "1" },
  ];
  for (const who of [ann, guest])
    for (const script of scripts)
      await allInGroups(
        requests.flatMap((request) =>
          ([{}, { "x-bloodjet-visitor": who.mark }] as Record<string, string>[]).map((ofPage) => ({ request, ofPage })),
        ),
        async ({ request, ofPage }) => {
          const answer = await send(request, { cookie: who.cookie, ...script, ...ofPage });
          const about = [request.method, request.path, script, ofPage, who.mark, answer.status];
          const says = answer.headers.get("x-bloodjet-visitor");
          const isPublic = !/private/.test(answer.headers.get("cache-control") ?? "");
          const changes = request.how === "in" || (request.how === "out" && who === ann);
          // Only what everybody gets says nothing.
          const isRight = changes
            ? /^>./.test(says ?? "") && says !== `>${who.mark}`
            : says === (isPublic ? null : who.mark);
          const isFailure = answer.status === 500 && !/broken|wrong/.test(request.path);
          if (!isRight || isFailure || (isPublic && kinds.includes(request.how))) wrong.push([...about, says]);
        },
      );
  expect(wrong).toEqual([]);

  // Another program, or a page of the site that asks by itself, gets no such header and waits for no session.
  asked.length = 0;
  await Promise.all(
    requests
      .filter(({ path, how }) => path.startsWith("/api/any") && how !== "in" && how !== "out")
      .map(async (request) => {
        const answer = await send(request, { cookie: "sid=ann" });
        expect([request.path, answer.headers.get("x-bloodjet-visitor")]).toEqual([request.path, null]);
      }),
  );
  expect(asked.filter((url) => !url.includes("tidied"))).toEqual([]);
});

test("where nobody signs in, no page, part, form or answer of one visitor leaves a trace in the next one", async () => {
  const dir = join(root, "nobody");
  await Bun.write(join(dir, "open.tsx"), `"use client"; export default () => <button>Open</button>;`);
  await Bun.write(
    join(dir, "api/given.ts"),
    `export const GET = () => new Response("given", { headers: { "X-Bloodjet-Visitor": "ann", "X-Bloodjet-Back": "1 sid" } });
export const POST = async (request) => Response.json(Object.fromEntries(await request.formData()));`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { Defer, personal, redirect } from "bloodjet";
import { Form } from "bloodjet/navigation";
import { fail, formAction } from "bloodjet/forms";
import Open from "./open";
const Cart = personal("cart-of-visitor", async (_props, { cookies }) => (await 0, <b>Cart of {cookies.get("sid") ?? "nobody"}</b>));
const Name = () => <Form action=""><input name="name" /><button>Send</button></Form>;
const action = formAction(({ name }) => name ? { saved: name } : fail({ name: "Name needed" }));
const page = (path, render, more) => ({ path, meta: { title: path }, render, ...more });
export default {
  visitor: null,
  navigation: true,
  middleware: { match: ["/watched/"], handle: ({ headers }, { cookies }, next) => {
    if (headers.has("x-greet")) cookies.set("sid", "guest");
    return next();
  } },
  pages: [
    { path: "/", meta: { title: "Home" }, body: "home" },
    page("/live/", () => <Open />),
    page("/waits/", async () => (await 0, "waits")),
    page("/late/", () => <Defer fallback="soon">{async () => (await 0, <i>late</i>)}</Defer>),
    page("/loading/", async () => (await 0, "loaded"), { loading: () => "soon" }),
    page("/shared/", () => "shared", { revalidate: 60 }),
    page("/parts/", () => <main><Cart /><Cart fallback="soon" /></main>, { revalidate: 60 }),
    page("/mine/", () => <Cart />),
    page("/watched/", () => "watched"),
    page("/form/", ({ result }) => <main><Name />{result?.saved}</main>, { action }),
    page("/shared-form/", ({ result }) => <main><Name /><Cart />{result?.saved}</main>, { action, revalidate: 60 }),
    page("/away/", () => redirect("/live/")),
    page("/breaks/", () => { throw new Error("broken on purpose"); }),
  ],
};`,
  );
  await publish(dir);
  using server = await start(dir, 0);
  const ask = async (path: string, headers: Record<string, string> = {}, body?: URLSearchParams) => {
    const address = new URL(path, server.url);
    const method = body ? "POST" : "GET";
    const sent = { origin: address.origin, "sec-fetch-site": "same-origin", ...headers };
    const answer = await fetch(address, { method, body, headers: sent, redirect: "manual" });
    const says = [
      answer.headers.get("x-bloodjet-visitor"),
      answer.headers.get("x-bloodjet-back")?.includes("sid") ?? false,
    ];
    const lines = answer.headers.getSetCookie().filter((line) => line.includes("bj_visitor"));
    return { status: answer.status, html: await answer.text(), says, lines };
  };
  const send = async (path: string, name: string, headers?: Record<string, string>) => {
    const { html } = await ask(path);
    const to = /<form[^>]* action="([^"]*)"/.exec(html)?.[1];
    const token = /name="?_token"? value="([^"]+)"/.exec(html)?.[1] ?? "";
    return ask(path + (to?.replace(/^[^?]*/, "") ?? ""), headers, new URLSearchParams({ name, _token: token }));
  };

  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const seen: Record<string, unknown>[] = [];
    const people = ["ann-of-1", "bob-of-2", "eve-of-3"];
    for (const who of people) {
      const answers: Record<string, unknown> = {};
      const note = (name: string, { status, html, says, lines }: Awaited<ReturnType<typeof ask>>) => {
        for (const other of people)
          if (other !== who) expect([name, html]).not.toEqual([name, expect.stringContaining(other)]);
        expect([name, html.includes("bj-visitor"), lines]).toEqual([name, false, []]);
        answers[name] = [status, says];
      };
      const cookie = { cookie: `sid=${who}` };
      const move = { ...cookie, "x-bloodjet-nav": "1", "x-bloodjet-visitor": "0", "x-bloodjet-parts": "1" };
      const paths = [
        "/",
        "/live/",
        "/waits/",
        "/late/",
        "/loading/",
        "/shared/",
        "/parts/",
        "/mine/",
        "/watched/",
        "/form/",
      ];
      for (const path of [...paths, "/shared-form/", "/away/", "/breaks/", "/missing/", "/live.md", "/api/given"]) {
        note(path, await ask(path, cookie));
        note(`${path} from a page`, await ask(path, move));
        note(`${path} from a page of somebody`, await ask(path, { ...move, "x-bloodjet-visitor": "f".repeat(32) }));
      }
      note("greeted", await ask("/watched/", { ...cookie, "x-greet": "1" }));
      for (const path of ["/form/", "/shared-form/"])
        for (const name of [who, ""]) {
          note(`${path} sent ${name && "well"}`, await send(path, name, cookie));
          note(`${path} sent by a page ${name && "well"}`, await send(path, name, { ...move, "x-bloodjet-form": "1" }));
        }
      note("a form for an endpoint", await ask("/api/given", cookie, new URLSearchParams({ who })));
      expect((await ask("/parts/", cookie)).html).toContain(`Cart of ${who}`);
      seen.push(answers);
    }
    expect(seen[1]).toEqual(seen[0]!);
    expect(seen[2]).toEqual(seen[0]!);
    expect(seen[0]).toMatchObject({
      "/live/": [200, [null, false]],
      "/live/ from a page": [200, ["0", false]],
      // Of another site on this host, or from before that was so.
      "/live/ from a page of somebody": [200, ["0", false]],
      "/api/given": [200, [null, false]],
      "/shared-form/ sent ": [422, [null, false]],
      "/breaks/": [500, [null, false]],
    });
  } finally {
    errors.mockRestore();
  }
});

test("a site where nobody signs in goes on beside one on the same host that has signed somebody in", async () => {
  const write = async (name: string, visitor: string) => {
    const dir = join(root, `beside-${name}`);
    await Bun.write(
      join(dir, "form.tsx"),
      `import { callAction, enhanceForm } from ${src("client/forms-client.ts")};
export default (el) => (enhanceForm(el), (globalThis.$call = () => callAction("/${name}/api/said", {})));`,
    );
    await Bun.write(join(dir, "api/said.ts"), `export const POST = () => Response.json({ ok: true, data: "called" });`);
    await Bun.write(
      join(dir, "site.tsx"),
      `import { enhance } from ${src("index.tsx")};
import { fail, formAction } from ${src("batteries/forms")};
import { Form } from ${src("render/navigation")};
const Own = enhance(import.meta, ({ note }) => <Form id="own"><b>{note}</b><input name="text" /><button>Send</button></Form>, "./form.tsx");
const action = formAction(({ text }) => fail("Not " + text));
export default {
  basePath: "/${name}", navigation: true, visitor: ${visitor},
  pages: [
    { path: "/", meta: { title: "Home" }, action, render: ({ cookies, request, result }) => {
      const user = new URL(request.url).searchParams.get("in");
      if (user) cookies.set("sid", user, { path: "/" });
      return <main><h1>home {user ?? cookies.get("sid")}</h1><p>{result?.formErrors}</p>
        <Form id="move"><input name="text" /><button>Send</button></Form><Own note={result?.formErrors?.[0]} /></main>;
    } },
    { path: "/next/", meta: { title: "Next" }, render: ({ cookies }) => <h1>next {cookies.get("sid")}</h1> },
  ],
};`,
    );
    await publish(dir);
    return start(dir, 0);
  };
  // A browser keeps one set of cookies for a host, whatever the port.
  using help = await write("help", "null");
  using shop = await write("shop", `({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid")`);

  if (skipIfNoChromium("visitor-beside")) return;
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  const context = await chrome.newContext();
  using tab = await openPage(chrome, context);
  using other = await openPage(chrome, context);
  const shows = (text: string) => `document.querySelector("h1")?.textContent.startsWith("${text}")`;
  const isReady = "globalThis.__bloodjetNav?.push && globalThis.$call";
  const signIn = async (who: string) => {
    await other.open(new URL(`/shop/?in=${who}`, shop.url).href);
    await other.waitFor(`${isReady} && ${shows(`home ${who}`)}`);
  };
  await signIn("ann");
  await tab.open(new URL("/help/", help.url).href);
  await tab.waitFor(isReady);
  await tab.run("void (globalThis.isSame = true)");
  const send = async (id: string, text: string) => {
    await tab.run(`void (document.querySelector("#${id} [name=text]").value = "${text}", ${id}.requestSubmit())`);
    await tab.waitFor(`document.querySelector("main").textContent.includes("Not ${text}")`);
  };
  await send("move", "one");
  await signIn("bob");
  // Longer than a page waits before it loads anew for somebody else.
  await Bun.sleep(900);
  await send("move", "two");
  expect(await tab.run<unknown>("$call()")).toMatchObject({ ok: true, data: "called" });
  await send("own", "three");
  await tab.run(`void __bloodjetNav.push("/help/next/")`);
  await tab.waitFor(shows("next"));
  expect(await tab.run<boolean>("globalThis.isSame === true")).toBe(true);
}, 30_000);

test("a page of another host gets a live connection where nobody signs in, and otherwise the site hears that it doesn't", async () => {
  if (skipIfNoChromium("visitor-hosts")) return;
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  for (const [name, visitor, outcome] of [
    ["none", "null", "hello"],
    ["cookie", `({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid")`, "closed"],
  ] as const) {
    const dir = join(root, `hosts-${name}`);
    const port = await freePort();
    const page = `http://127.0.0.1:${port}`;
    await Bun.write(
      join(dir, "live.ts"),
      `import { createRealtime } from ${src("batteries/realtime")};
export const rt = createRealtime({ allowedOrigins: ["${page}"], auth: () => ({ id: "anybody" }) });
const news = rt.channel("news");
setInterval(() => news.publish({}, "hello"), 50).unref();`,
    );
    await Bun.write(
      join(dir, "news.ts"),
      `import { connect } from ${src("batteries/realtime.client")};
export default (el) => {
  const live = connect("ws://localhost:${port}/_bloodjet/rt", { onStatus: (status) => status === "closed" && (el.textContent = status) });
  live.join("news", { onMessage: (text) => { el.textContent = text; } });
};`,
    );
    await Bun.write(
      join(dir, "site.tsx"),
      `import { enhance } from ${src("index.tsx")};
import { rt } from "./live";
const News = enhance(import.meta, () => <output />, "./news.ts");
export default { visitor: ${visitor}, realtime: rt, pages: [{ path: "/", meta: { title: "News" }, render: () => <News /> }] };`,
    );
    // In a process of its own, because it is said once in each.
    const build = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "build"], { cwd: dir });
    expect(build.exitCode).toBe(0);
    expect(build.stderr.toString().includes("allowedOrigins")).toBe(outcome === "closed");
    using _site = await start(dir, port);
    using tab = await openPage(chrome, await chrome.newContext());
    await tab.open(page);
    await tab.run(`document.cookie = "sid=ann; path=/"`);
    await tab.open(page);
    await tab.waitFor(`document.querySelector("output")?.textContent === "${outcome}"`);
  }
}, 30_000);

test("in development it says when Site.visitor knows nobody although a session or a live connection does", async () => {
  const dir = join(root, "hint");
  await Bun.write(
    join(dir, "live.ts"),
    `import { createRealtime } from ${src("batteries/realtime")};
export const rt = createRealtime({ auth: () => ({ id: "ann" }) });
rt.channel("news");`,
  );
  await Bun.write(
    join(dir, "site.tsx"),
    `import { rt } from "./live";
const signIn = () => new Response("in", { headers: [["Set-Cookie", "sid=ann; Path=/in; HttpOnly"], ["Set-Cookie", "x=y; Domain=not a host"]] });
export default {
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"), realtime: rt,
  pages: [{ path: "/", meta: { title: "Home" }, body: "home" }, { path: "/in/", meta: { title: "In" }, render: signIn }],
};`,
  );
  const said: string[] = [];
  using _error = spyOn(console, "error").mockImplementation((text) => void said.push(String(text)));
  using server = dev(dir, 0);
  const live = await fetch(new URL("/_bloodjet/rt?channel=news", server.url), {
    headers: { Origin: server.url.origin },
  });
  await live.body!.cancel();
  expect(said.join("\n")).toContain("Site.visitor says that nobody is signed in");
  // The second line of this answer is one that Bun can't read.
  const signedIn = await fetch(new URL("/in/", server.url), { headers: { "X-Bloodjet-Visitor": "0" } });
  expect([signedIn.status, await signedIn.text()]).toEqual([200, "in"]);
  expect(said.join("\n")).toContain(`Cookie "sid" changed who the visitor is, but it is only for /in.`);
});

test("an edit in development loads the page anew for somebody who has signed in meanwhile", async () => {
  if (skipIfNoChromium("visitor-edit")) return;
  const dir = join(root, "edit");
  const write = (title: string) =>
    Bun.write(
      join(dir, "site.tsx"),
      `const who = ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid") ?? null;
export default { visitor: who, pages: [{ path: "/", meta: { title: "Home" }, render: ({ request, cookies }) => {
  const user = new URL(request.url).search.slice(1);
  if (user) cookies.set("sid", user, { path: "/" });
  return <main><h1>${title}</h1><p>{user || who(request) || "nobody"}</p></main>;
} }] };`,
    );
  await write("before");
  using site = dev(dir, 0);
  await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
  const context = await chrome.newContext();
  using tab = await openPage(chrome, context);
  using other = await openPage(chrome, context);
  const shows = (title: string, who: string) =>
    `document.querySelector("main")?.innerHTML === "<h1>${title}</h1><p>${who}</p>"`;
  await tab.open(site.url.href);
  await tab.waitFor(shows("before", "nobody"));
  await tab.run("void (globalThis.isSame = true)");
  await write("between");
  await tab.waitFor(shows("between", "nobody"));
  expect(await tab.run<boolean>("globalThis.isSame === true")).toBe(true);
  await other.open(new URL("/?bob", site.url).href);
  await other.waitFor(shows("between", "bob"));
  await write("after");
  await tab.waitFor(shows("after", "bob"));
  expect(await tab.run<boolean>("globalThis.isSame === true")).toBe(false);
}, 30_000);

test("whose a finished page is can be written into it without changing or breaking the rest of the page", async () => {
  const lines = (count: number, line: (i: number) => string) =>
    Array.from({ length: count }, (_, i) => line(i)).join("\n");
  const letter = (i: number) => String.fromCharCode(32 + (i % 95));
  const prose = lines(300, (i) => `Line ${i} speaks of ${letter(i * 7)}${letter(i * 13)} and of ${(i * 7919) % 1009}.`);
  const list = lines(
    40,
    (i) => `<li><a href="/p/${(i * 7919) % 10007}/">Item ${(i * 31) % 997} für alle – وصف ${i}</a></li>`,
  );
  const asked = new Request("http://localhost/", { headers: { "Accept-Encoding": "br" } });
  const mark = "9".repeat(32);
  const isRight = async (html: string) => {
    const respond = await asset(undefined, new Blob([html]), { "Content-Type": "text/html", [PAGE_HEADER]: "1" });
    const write = () =>
      runRequestScope(
        { request: asked, locals: {}, visitorSource: () => "ann", visitor: { text: "ann", key: "k", mark } },
        () => markFinishedPage(respond(asked), asked),
      );
    let page = write();
    for (; !page; page = write()) await Bun.sleep(1);
    try {
      return brotliDecompressSync(await page.bytes()).toString() === `<!--bj-visitor ${mark}-->${html}`;
    } catch {
      return false;
    }
  };
  // The place for the mark is random. About one in 300 has something in common with the list.
  for (const [html, count] of [
    [`<!doctype html><p>${prose}</p>`, 20],
    [`<!doctype html><p>${list}</p>`, 1500],
  ] as const) {
    const all = await Promise.all(Array.from({ length: count }, () => isRight(html)));
    expect(all.filter((right) => !right).length).toBe(0);
  }
});

/** One of each kind of answer. Everything the site or the server behind it runs tells the log. */
/** As a host such as Vercel calls it. */
const startFunction = async (root: string, port: number) => {
  const answer = createFunction({ root });
  return Bun.serve({ port, hostname: "127.0.0.1", fetch: (request) => answer(request) });
};

async function writeOneOfEach(dir: string, log: string, hasMiddleware: boolean, hasRules: boolean): Promise<void> {
  await Bun.write(join(dir, "public/file.txt"), "a file");
  await Bun.write(
    join(dir, "log.ts"),
    `export const ran = (name) => fetch(${JSON.stringify(log)}, { method: "POST", body: name }).then(() => name);`,
  );
  const endpoint = (from: string, name: string) => `import { ran } from "${from}/log";
export const GET = async () => new Response(await ran("${name}"));
export const POST = GET;`;
  await Bun.write(join(dir, "api/transfer.ts"), endpoint("..", "endpoint"));
  await Bun.write(join(dir, "routes/transfer/route.ts"), endpoint("../..", "route"));
  await Bun.write(
    join(dir, "site.tsx"),
    `import { personal } from "bloodjet";
import { createRealtime } from ${src("batteries/realtime")};
import { draftMode } from ${src("batteries/draft")};
import { formAction } from "bloodjet/forms";
import { ran } from "./log";
const secret = "${"d".repeat(40)}";
const Cart = personal("${basename(dir)}", async () => <b>{await ran("part")}</b>);
const realtime = createRealtime({ auth: async () => (await ran("auth"), { id: "x" }) });
realtime.channel("news", { authorize: () => true });
const action = async () => { await ran("action"); };
const page = (path, render, more) => ({ path, meta: { title: path }, render, ...more });
export default {
  visitor: ({ headers }) => {
    const sid = new Bun.CookieMap(headers.get("cookie") ?? "").get("sid");
    if (sid === "down") throw new Error("the store is down");
    return sid;
  },
  navigation: true,
  draftSecret: secret,
  realtime,
  ${hasRules ? `rewrites: [{ from: "/away/*rest", to: "${log}/away/:rest" }, { from: "/inside/", to: "/api/transfer" }],` : ""}
  ${hasMiddleware ? `middleware: async (_request, _ctx, next) => (await ran("middleware"), next()),` : ""}
  pages: [
    { path: "/", meta: { title: "Home" }, body: "home" },
    { path: "/parts/", meta: { title: "Parts" }, body: <Cart /> },
    page("/live/", () => ran("page"), { action }),
    page("/kept/", () => "kept", { action, revalidate: 60 }),
    page("/kept-parts/", () => <Cart />, { revalidate: 60 }),
    page("/note/", () => "note", { action: formAction(action) }),
    page("/look/", () => "look", { action: (_request, ctx) => (draftMode.enable(ctx, secret, { secret }), new Response("on")) }),
  ],
};`,
  );
}

const ANSWERS = [
  ["POST", "/api/transfer", "endpoint"],
  ["GET", "/"],
  ["GET", "/index.md"],
  ["GET", "/file.txt"],
  ["GET", "/parts/", "part"],
  ["GET", "/live/", "page"],
  ["GET", "/live.md", "page"],
  ["GET", "/kept/"],
  ["GET", "/kept-parts/", "part"],
  ["GET", "/api/transfer", "endpoint"],
  ["GET", "/transfer", "route"],
  ["GET", "/away/", "behind"],
  ["GET", "/inside/", "endpoint"],
  ["GET", "/missing/"],
  ["POST", "/live/", "action"],
  ["POST", "/kept/", "action"],
  ["POST", "/transfer", "route"],
  ["POST", "/away/", "behind"],
  ["POST", "/inside/", "endpoint"],
  ["POST", "/missing/"],
] as const;

test.each([
  ["start", "", start],
  ["start", "behind middleware", start],
  ["dev", "", dev],
  ["dev", "behind middleware", dev],
  ["Blood", "", startBlood],
  // Without a rule, Bun and Blood answer with a file or a kept page before anything of the pipeline runs.
  ["start", "without rules", start],
  ["dev", "without rules", dev],
  ["Vercel", "without rules", startFunction],
  ["Blood", "without rules", startBlood],
] as const)(
  "nothing of the site runs for a page that is open for somebody else, whatever it asks for (%s %s)",
  async (engine, kind, serve) => {
    const middleware = kind === "behind middleware";
    const hasRules = kind !== "without rules";
    if (engine === "Blood" && !hasPinnedBlood()) return;
    const ran: string[] = [];
    using log = Bun.serve({
      port: 0,
      async fetch(request) {
        ran.push(new URL(request.url).pathname === "/" && request.method === "POST" ? await request.text() : "behind");
        return new Response("ok");
      },
    });
    const dir = join(root, `each-${engine}-${kind.length}`);
    await writeOneOfEach(dir, log.url.origin, middleware, hasRules);
    if (engine !== "dev") await publish(dir);
    using errors = spyOn(console, "error").mockImplementation(() => {});
    using server = await serve(dir, 0);
    const { origin } = server.url;
    const ask = async (method: string, path: string, cookie: string, ofPage?: string) => {
      ran.length = 0;
      const mark = ofPage === undefined ? undefined : { "X-Bloodjet-Visitor": ofPage, "X-Bloodjet-Form": "1" };
      const headers = { cookie, origin, "Sec-Fetch-Site": "same-origin", ...mark };
      const body = method === "POST" ? new URLSearchParams({ to: "eve" }) : undefined;
      const answer = await fetch(origin + path, { method, body, headers, redirect: "manual" });
      return { answer, html: await answer.text(), status: answer.status, ran: [...ran] };
    };
    const signIn = async (name: string) => {
      const { answer, html } = await ask("GET", "/live/", `sid=${name}`);
      const cookies = answer.headers.getSetCookie().map((line) => line.split(";")[0]);
      return { mark: visitorOfHtml(html)!, cookie: [`sid=${name}`, ...cookies].join("; ") };
    };
    const [ann, bob] = [await signIn("ann"), await signIn("bob")];
    const guest = { mark: "0", cookie: "" };
    const inDraft = (await ask("POST", "/look/", "")).answer.headers.getSetCookie()[0]!.split(";")[0]!;
    const own = ANSWERS.filter(([, path]) => hasRules || !/^\/(away|inside)\//.test(path));
    const answers = [...own, ["GET", "/live/", "page", inDraft], ["GET", "/parts/", "part", inDraft]] as const;

    for (const [method, path, runs, more = ""] of answers) {
      const name = `${method} ${path} ${more && "as a draft"}`;
      const expected = [middleware && "middleware", runs].filter(Boolean);
      const send = async (by: { cookie: string }, ofPage?: string) => {
        const { status, ran } = await ask(method, path, `${by.cookie}; ${more}`, ofPage);
        return [name, status, ran] as const;
      };
      for (const [by, ofPage] of [[ann, ann.mark], [guest, "0"], [ann], [guest]] as const) {
        const [, status, didRun] = await send(by, ofPage);
        expect([name, didRun.toSorted()]).toEqual([name, expected.toSorted() as string[]]);
        expect([name, status]).not.toEqual([name, 409]);
      }
      for (const [by, ofPage] of [
        [bob, ann.mark],
        [guest, ann.mark],
        [ann, "0"],
        [ann, "?"],
        [ann, ""],
      ] as const)
        expect(await send(by, ofPage)).toEqual([name, 409, []]);
      // Nobody can tell who it is. A form stays, so that it can be sent again, and a page loads in full.
      expect(await send({ cookie: "sid=down" }, ann.mark)).toEqual([name, method === "POST" ? 503 : 409, []]);
    }

    // The first form of a browser goes back for a cookie, but not that of a page of somebody else.
    ran.length = 0;
    const byBrowser = { origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate", cookie: bob.cookie };
    const form = { ...byBrowser, "Content-Type": "application/x-www-form-urlencoded" };
    const sendForm = (more = {}) => rawHttpRequest(+server.url.port, "POST", "/note/", { ...form, ...more }, "to=eve");
    const sentBack = await sendForm();
    expect([sentBack.status, sentBack.headers.get("set-cookie")]).toEqual([307, expect.stringContaining("bj_sent=")]);
    const refused = await sendForm({ "X-Bloodjet-Visitor": ann.mark });
    expect([refused.status, refused.headers.get("set-cookie"), ran]).toEqual([409, null, []]);

    // A live connection says it in its address, and gets its answer as a message.
    const connect = async (cookie: string, ofPage: string) => {
      ran.length = 0;
      const headers = { cookie, origin, accept: "text/event-stream" };
      const answer = await fetch(`${origin}/_bloodjet/rt?channel=news&visitor=${ofPage}`, { headers });
      const reader = answer.body!.getReader();
      const decoder = new TextDecoder();
      let first = "";
      while (answer.ok && !/^data:.*$/m.test(first)) first += decoder.decode((await reader.read()).value);
      await reader.cancel();
      return [answer.status, /^data: ?(.*)$/m.exec(first)?.[1], ran.includes("auth")];
    };
    if (engine !== "Vercel") {
      expect(await connect(ann.cookie, ann.mark)).toEqual([200, ann.mark, true]);
      expect(await connect(bob.cookie, ann.mark)).toEqual([200, "", false]);
      expect(await connect("sid=down", ann.mark)).toEqual([503, undefined, false]);
    }
    expect(errors).toHaveBeenCalled();
  },
  60_000,
);

test.each([
  ["start", start],
  ["dev", dev],
] as const)(
  "each page for one visitor says whose it is, and a form belongs to whom it came from (%s)",
  async (mode, serve) => {
    const dir = join(root, `whose-${mode}`);
    await Bun.write(
      join(dir, "site.tsx"),
      `import { personal } from "bloodjet";
import { Form } from "bloodjet/navigation";
import { formAction } from "bloodjet/forms";
import { draftMode } from ${src("batteries/draft")};
const secret = "${"d".repeat(40)}";
const Name = personal("${basename(dir)}", async (_props, { cookies }) => <b>{await cookies.get("sid")}</b>);
const action = formAction(() => {});
const page = (path, render, more) => ({ path, meta: { title: path }, render, ...more });
export default {
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  draftSecret: secret,
  middleware: { match: ["/cart/"], handle: ({ method }, { cookies }, next) => {
    if (method === "POST" && !cookies.has("sid")) cookies.set("sid", "guest");
    return next();
  } },
  pages: [
    { path: "/", meta: { title: "Home" }, body: "home" },
    { path: "/parts/", meta: { title: "Parts" }, body: <Name /> },
    page("/live/", () => "live"),
    page("/kept/", ({ result }) => <p>{result?.ok ? "saved" : "kept"}</p>, { action, revalidate: 60 }),
    page("/cart/", () => <Form><button>Add</button></Form>, { action }),
    page("/look/", () => "look", { action: (_request, ctx) => (draftMode.enable(ctx, secret, { secret }), new Response("on")) }),
  ],
};`,
    );
    if (mode === "start") await publish(dir);
    using server = await serve(dir, 0);
    const { origin } = server.url;
    const ask = async (path: string, cookie: string, form?: Record<string, string>) => {
      const headers = { cookie, origin, "Sec-Fetch-Site": "same-origin" };
      const init = form && { method: "POST", body: new URLSearchParams(form) };
      const answer = await fetch(origin + path, { ...init, headers, redirect: "manual" });
      const html = await answer.text();
      const cookies = answer.headers.getSetCookie().map((line) => line.split(";")[0]!);
      return { status: answer.status, html, cookies, mark: visitorOfHtml(html) };
    };
    const own = (await ask("/live/", "sid=ann")).mark;
    expect(own).toMatch(/^\w{32}$/);

    const isDraft = (await ask("/look/", "sid=ann", {})).cookies[0]!;
    const isSaved = (await ask("/kept/", "sid=ann", {})).cookies.find((line) => line.includes("bj_form="))!;
    // The key in the browser makes the marks of all its answers the same.
    const { cookies } = await ask("/live/", "sid=ann");
    const ann = ["sid=ann", ...cookies].join("; ");
    for (const [path, more, text] of [
      ["/live/", "", "live"],
      ["/parts/", "", "ann"],
      ["/live/", isDraft, "live"],
      ["/parts/", isDraft, "ann"],
      ["/kept/", isDraft, "kept"],
      ["/kept/", isSaved, "saved"],
    ] as const) {
      const { html, mark } = await ask(path, `${ann}; ${more}`);
      expect([path, more, mark]).toEqual([path, more, own]);
      expect(html).toContain(text);
    }
    expect((await ask("/kept/", ann)).mark).toBeUndefined();

    // Middleware starts a session with the first form of a guest, whose page was made before that.
    const cart = await ask("/cart/", "");
    expect(cart.mark).toBe("0");
    const token = /name="?_token"? value="?([^">\s]+)/.exec(cart.html)![1]!;
    const added = await ask("/cart/", "", { _token: token });
    expect(added.status).toBe(303);
    expect(added.cookies).toContain("sid=guest");
  },
);

test("a request waits once for who sent it, however often it has to know", async () => {
  using _log = spyOn(console, "error").mockImplementation(() => {});
  let asked = 0;
  const visitorSource = () => {
    asked++;
    return new Promise<string>(() => {});
  };
  const request = new Request("https://site.example/", { headers: { cookie: "session=ann" } });
  await runRequestScope({ request, locals: {}, visitorSource }, async (scope) => {
    scope.cookies.set("session", "bob");
    expect((await visitorOf(scope)).text).toBeUndefined();
    await settleVisitorOfPage(scope);
    expect(await visitorAtExit(scope, ["session=bob; Path=/"])).toMatchObject({ cookies: [] });
  });
  expect(asked).toBe(1);
});
