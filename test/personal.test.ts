import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dev } from "../src/dev/server";
import { visitorOfHtml } from "../src/core/document-mark";
import { publish } from "../src/build/build";
import { personal } from "../src/index";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

const roots: string[] = [];
afterAll(() => roots.forEach(rmSafe));
const src = (path: string) => JSON.stringify(resolve("src", path));

/** `name` keeps apart what two copies of the site do in one process. */
async function build(site: string) {
  const root = mkdtempSync(join(tmpdir(), "bj-personal-"));
  roots.push(root);
  await Bun.write(join(root, "site.tsx"), site);
  await publish(root);
  return root;
}

const key = `__bj_personal_${Bun.randomUUIDv7()}`;
const seen = {
  renders: 0,
  writes: [] as string[],
  isStoreDown: false,
  failsToRenew: false,
  answersAfter: 0,
  touchesAfter: 0,
  reads: 0,
};
Reflect.set(globalThis, key, seen);

const SITE = `import { ErrorBoundary, personal, redirect, notFound } from ${src("index")};
import { memoryCacheStore } from ${src("server/public-server")};
const seen = globalThis[${JSON.stringify(key)}];
const inner = (seen.inner ??= memoryCacheStore());
const cache = { ...inner, shared: true, version: undefined,
  set: (key, entry, ...rest) => { seen.writes.push(entry.value); return inner.set(key, entry, ...rest); } };

const who = (cookies) => cookies.get("who") ?? "nobody";
const Cart = personal("cart", async ({ currency }, { cookies }) => <b>{who(cookies)} pays in {currency}</b>);
const Now = personal("now", (_props, { cookies }) => <i>{who(cookies)}</i>);
const Slow = personal("slow", async ({ ms, text }, { cookies }) => (await Bun.sleep(ms), <u>{text}:{who(cookies)}</u>));
const Moved = personal("moved", () => redirect("/elsewhere/"), { error: (error) => <p>{error.message}</p> });
const Gone = personal("gone", async () => { throw notFound; }, { error: (error) => <p>{error.message}</p> });
const Baker = personal("baker", (_props, { cookies }) => { cookies.set("a", "b"); }, { error: (error) => <p>{error.message}</p> });
const Raw = personal("raw", (_props, { cookies }) => <div dangerouslySetInnerHTML={{ __html: "<em>" + who(cookies) + "</em>" }} />);
const Nested = personal("nested", () => <Now />, { error: (error) => <p>{error.message}</p> });

const page = (path, render, more) => ({ path, meta: { title: path }, render, revalidate: 60, ...more });
export default { cache, visitor: null, csp: true, pages: [
  page("/", () => (seen.renders++, <main>
    <h1>Shop</h1><Cart currency="EUR" /><div dangerouslySetInnerHTML={{ __html: "<!--x:0--><div data-bj-late='p0'></div>" }} />
    <Slow ms={20} text="second" fallback={<span>wait 2</span>} /><Slow ms={1} text="first" fallback={<span>wait 1</span>} /><Now />
  </main>)),
  page("/errors/", () => <main><Moved /><Gone /><Baker /><Nested /></main>),
  page("/raw/", () => <main><Raw /><Raw fallback="wait" /></main>),
  page("/dropped/", () => <main><ErrorBoundary fallback="instead"><Now /><Broken /></ErrorBoundary></main>),
  page("/bad/", () => <main><Cart currency={new Date(0)} /></main>, { error: ({ error }) => <p>{error.message}</p> }),
] };
function Broken() { throw new Error("broken"); }
`;

test("a page with personal parts is made once for all servers, and each visitor gets their own parts", async () => {
  using _log = spyOn(console, "error").mockImplementation(() => {});
  const root = await build(SITE);
  using one = await start(root, 0);
  const ask = (server: { url: URL }, path: string, who: string, headers = {}) =>
    fetch(new URL(path, server.url), { headers: { cookie: `who=${who}`, ...headers } });

  const first = await (await ask(one, "/", "ann")).text();
  expect(first).toContain("<b>ann pays in EUR</b>");
  expect(seen.renders).toBe(1);
  // Both of these come late, and the faster one is the first.
  expect(first.indexOf("first:ann")).toBeGreaterThan(first.indexOf("wait 1"));
  expect(first.indexOf("second:ann")).toBeGreaterThan(first.indexOf("first:ann"));
  expect(first.endsWith("</body></html>")).toBe(true);
  expect(seen.writes).toHaveLength(1);
  expect(seen.writes[0]).not.toContain("ann");

  using two = await start(root, 0);
  const people = await Promise.all(
    Array.from({ length: 20 }, async (_, i) => ({
      name: `p${i}`,
      res: await ask(i % 2 ? one : two, "/", `p${i}`),
    })),
  );
  for (const { name, res } of people) {
    const html = await res.text();
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect([...new Set(html.match(/\bp\d+\b(?= pays|<\/)/g))]).toEqual([name]);
    const policy = res.headers.get("content-security-policy")!;
    const nonce = /nonce-([^']+)/.exec(policy)![1]!;
    // What is the same for everybody is allowed by its hash, and what is made for this answer by the nonce.
    for (const [, attributes, code] of html.matchAll(/<script([^>]*)>([^<]*)<\/script>/g)) {
      if (attributes!.includes("src=") || attributes!.includes("ld+json")) continue;
      const hash = new Bun.CryptoHasher("sha256").update(code!).digest("base64");
      expect(attributes!.includes(`nonce="${nonce}"`) || policy.includes(`sha256-${hash}`)).toBe(true);
    }
  }
  expect(seen.renders).toBe(1);

  const late = "The answer has started. Do this in middleware or an action.";
  const errors = await (await ask(two, "/errors/", "ann")).text();
  expect(errors).toContain(`The personal part &quot;moved&quot; can't redirect or answer with a status. ${late}`);
  expect(errors).toContain(`The personal part &quot;gone&quot; can't redirect or answer with a status. ${late}`);
  expect(errors).toContain(`A personal part can't change cookies. ${late}`);
  expect(errors).toContain("A personal part goes straight into a page.");

  const raw = await (await ask(two, "/raw/", "ann")).text();
  expect(raw).toContain("<div><em>ann</em></div>");
  expect(raw).toContain("&lt;em>ann&lt;/em>");
  expect(raw).not.toContain("bj-html-");
  expect(await (await ask(two, "/dropped/", "ann")).text()).toContain("<main>instead</main>");
  expect(await (await ask(two, "/bad/", "ann")).text()).toContain(
    "The personal part &quot;cart&quot; got something else than plain JSON as &quot;currency&quot;.",
  );
});

test("a personal part is made at the top of a file, once for each name", () => {
  const name = Bun.randomUUIDv7();
  personal(name, () => null);
  expect(() => personal(name, () => null)).toThrow(`Two personal parts have the name "${name}".`);
  expect(() => personal("", () => null)).toThrow(TypeError);
});

/** A random page as data, and the HTML of its `<main>` when `who` has every part. */
const TREE = `const HOSTILE = ["<!--", "-->", "</div>", "<template>", "</template>", "<b title='", "<!--0:0-->", "<div data-bj-late='p0'>", "&lt;", "\\0", "$&", "plain"];
export function treeOf(seed) {
  let state = seed + 1;
  const pick = (n) => (state = (state * 48271) % 2147483647) % n;
  let count = 0;
  const nodes = (depth) => Array.from({ length: 1 + pick(4) }, () => {
    const kind = pick(depth ? 6 : 5);
    if (kind === 5) return { box: nodes(depth - 1) };
    if (kind === 0) return { raw: HOSTILE[pick(HOSTILE.length)] + HOSTILE[pick(HOSTILE.length)] };
    if (kind === 1) return { text: "t" + pick(9) };
    return { part: { n: count++, ms: pick(3) ? pick(4) : -1, fails: !pick(5), raw: HOSTILE[pick(HOSTILE.length)] }, isLate: Boolean(pick(2)) };
  });
  return nodes(3);
}
export const htmlOf = (nodes, who) => nodes.map(({ box, raw, text, part, isLate }) => {
  if (box) return "<section>" + htmlOf(box, who) + "</section>";
  if (raw !== undefined) return "<div>" + raw + "</div>";
  if (text) return "<p>" + text + "</p>";
  const own = part.fails ? "<i>failed</i>" : "<b>" + who + " " + part.n + "</b><div>" + part.raw + "</div>";
  return isLate ? '<div style="display:contents">' + own + "</div>" : own;
}).join("").replaceAll("\\0", "\\uFFFD");`;

const SEEDS = (Bun.env.TEST_PERSONAL_SEEDS ?? Array.from({ length: 150 }, (_, i) => i).join()).split(",").map(Number);

test("any mix of parts, whatever a writer puts beside them, ends up once and in its place, on every kind of page", async () => {
  using _log = spyOn(console, "error").mockImplementation(() => {});
  const root = mkdtempSync(join(tmpdir(), "bj-personal-"));
  roots.push(root);
  await Bun.write(join(root, "tree.ts"), TREE);
  await Bun.write(
    join(root, "site.tsx"),
    `import { personal } from ${src("index")};
import { treeOf } from "./tree";
const Raw = ({ html }) => <div dangerouslySetInnerHTML={{ __html: html }} />;
const Part = personal("any-part", ({ n, ms, fails, raw }, { cookies }) => {
  const make = () => { if (fails) throw new Error("failed"); return <><b>{cookies.get("who") + " " + n}</b><Raw html={raw} /></>; };
  return ms < 0 ? make() : Bun.sleep(ms).then(make);
}, { error: <i>failed</i> });
const show = (nodes) => nodes.map(({ box, raw, text, part, isLate }) =>
  box ? <section>{show(box)}</section> : raw !== undefined ? <Raw html={raw} /> : text ? <p>{text}</p>
    : isLate ? <Part {...part} fallback={<Raw html={part.raw} />} /> : <Part {...part} />);
const page = (kind, more) => ({ path: "/" + kind + "/[seed]/", meta: { title: "T" }, ...more,
  render: ({ params }) => <main>{show(treeOf(Number(params.seed)))}</main> });
export default { visitor: null, pages: [{ path: "/", meta: { title: "Home" }, body: <p>home</p> }, page("shared", { revalidate: 60 }), page("live")] };`,
  );
  const { treeOf, htmlOf } = await import(join(root, "tree.ts"));
  await publish(root);
  using server = await start(root, 0);

  /** What each late part shows until it is there, by its number on the page. */
  const waitingIn = (nodes: any[]): string[] =>
    nodes.flatMap(({ box, part, isLate }) =>
      box ? waitingIn(box) : part ? [isLate ? `<div>${part.raw.replaceAll("\0", "\uFFFD")}</div></div>` : ""] : [],
    );
  /** Does what the script in the page does with each late part. */
  const place = (page: string, waiting: string[]) => {
    let html = page;
    for (const [, nr, token, text] of page.matchAll(/<template data-defer="p(\d+)_(\w+)">([^<]*)<\/template>/g)) {
      const box = `<div data-bj-late="p${nr}_${token}" style="display:contents">`;
      const [before, after, ...others] = html.split(box);
      expect(others).toEqual([]);
      expect(after).toStartWith(waiting[Number(nr)]!);
      const own = text!.replaceAll("&lt;", "<").replaceAll("&#xFFFD;", "\uFFFD").replaceAll("&amp;", "&");
      html = `${before}<div style="display:contents">${own}</div>${after!.slice(waiting[Number(nr)]!.length)}`;
    }
    return html;
  };

  let parts = 0;
  for (const kind of ["shared", "live"])
    await Promise.all(
      SEEDS.map(async (seed) => {
        const tree = treeOf(seed);
        const ask = async (who: string) =>
          (await fetch(new URL(`/${kind}/${seed}/`, server.url), { headers: { cookie: `who=${who}` } })).text();
        for (const who of ["ann", "bob"]) {
          const sent = await ask(who);
          const about = `${kind} ${seed} ${who}`;
          const waiting = waitingIn(tree);
          parts += waiting.length;
          const placed = place(sent, waiting);
          expect(placed.slice(placed.indexOf("<main>")), about).toStartWith(`<main>${htmlOf(tree, who)}</main>`);
          expect(sent.endsWith("</body></html>"), about).toBe(true);
        }
      }),
    );
  expect(parts).toBeGreaterThan(SEEDS.length);
});

const ACCOUNT = `import { getContext } from ${src("server/public-server")};
import { createSession } from ${src("batteries/session")};
import { personal } from ${src("index")};
const seen = globalThis[${JSON.stringify(key)}];
const { records } = seen;
const store = {
  get: (id) => {
    seen.reads++;
    if (seen.isStoreDown) throw new Error("store is down");
    return seen.answersAfter ? Bun.sleep(seen.answersAfter).then(() => records.get(id)) : records.get(id);
  },
  set: (id, record) => void records.set(id, record),
  update: (id, record) => records.has(id) && !!records.set(id, record),
  touch: (id, expiresAt) => { if (seen.failsToRenew) { seen.failsToRenew = false; throw new Error("no renewal"); }
    const touch = () => records.has(id) && !!records.set(id, { ...records.get(id), expiresAt });
    return seen.touchesAfter ? Bun.sleep(seen.touchesAfter).then(touch) : touch(); },
  delete: (id) => void records.delete(id),
};
const sessions = createSession({ store, maxAge: 1000 });
const error = (failed) => <p>{failed.message}</p>;
const tries = {
  account: async (ctx) => (await sessions.get(ctx))?.name ?? "Sign in",
  accountOfRequest: async ({ request }) => (await sessions.get(request))?.name ?? "Sign in",
  flash: async (ctx) => JSON.stringify(await sessions.consumeFlash(ctx)),
  own: (ctx) => "without a session",
  set: (ctx) => ctx.cookies.set("x", "1"),
  delete: (ctx) => ctx.cookies.delete("who"),
  context: () => getContext().cookies.set("x", "1"),
  contextLater: async () => { await 1; getContext().cookies.set("x", "1"); },
  each: (ctx) => ctx.cookies.forEach((_value, _name, jar) => jar.set("x", "1")),
  kept: (ctx) => ctx.locals.cookies.set("x", "1"),
  signIn: (ctx) => sessions.set(ctx, { name: "eve" }),
  signInAgain: (ctx) => sessions.regenerate(ctx, { name: "eve" }),
  signOut: (ctx) => sessions.clear(ctx),
};
const Try = personal("try", async ({ what }, ctx) => <p>{await tries[what](ctx) ?? "done"}</p>, { error });
const page = (path, more) => ({ path, meta: { title: path }, ...more });
const render = ({ params: { what } }) => <main><Try what={what} /><Try what={what} fallback="wait" /></main>;
export default { visitor: sessions, pages: [
  page("/", { body: <p>home</p> }), page("/in/", { render: () => <p>in</p>, action: async (_req, ctx) => { await sessions.set(ctx, { name: "ann" }); return new Response("in"); } }),
  page("/static/", { body: <main><Try what="account" /></main> }),
  page("/shared/[what]/", { render, revalidate: 60 }), page("/live/[what]/", { render }),
  page("/late/[what]/", { render: ({ params: { what } }) => <main><Try what={what} fallback="wait" /></main>, revalidate: 60 }),
], middleware: { match: "/live", handle: async (_req, { locals, cookies }, next) => {
  locals.cookies = cookies;
  const res = await next();
  // Parts may run by now, and this is none of them.
  if (cookies.has("who")) cookies.set("seen", "1");
  return res;
} } };`;

test("a part reads the cookies and the session of its visitor, changes neither, and the session is renewed before it", async () => {
  using _log = spyOn(console, "error").mockImplementation(() => {});
  const records = new Map<string, { expiresAt: number; data?: unknown }>();
  Object.assign(seen, { records });
  using server = await start(await build(ACCOUNT), 0);
  const ask = async (path: string, cookie = "") => {
    const res = await fetch(new URL(path, server.url), { headers: { cookie } });
    return {
      html: await res.text(),
      setCookies: res.headers.getSetCookie().filter((line) => !line.includes("bj_visitor")),
    };
  };
  const signedIn = await fetch(new URL("/in/", server.url), { method: "POST", headers: { origin: server.url.origin } });
  const session = signedIn.headers.getSetCookie()[0]!.split(";")[0]!;
  const [id] = [...records.keys()];
  expect(records.size).toBe(1);

  const kinds = ["/shared", "/live"];
  /** The answers of both parts of the page, as text. */
  const partsOf = (html: string) => [...html.matchAll(/(?:<|&lt;)p>(.*?)(?:<|&lt;)\/p>/g)].map(([, text]) => text);
  const refused = Array<string>(2).fill(
    "A personal part can't change cookies. The answer has started. Do this in middleware or an action.",
  );
  for (const kind of kinds) {
    for (const what of ["account", "accountOfRequest"]) {
      expect(partsOf((await ask(`${kind}/${what}/`)).html), kind).toEqual(["Sign in", "Sign in"]);
      expect(partsOf((await ask(`${kind}/${what}/`, session)).html), kind).toEqual(["ann", "ann"]);
    }
    for (const cookie of ["", session])
      expect(partsOf((await ask(`${kind}/flash/`, cookie)).html), kind).toEqual(["null", "null"]);

    for (const what of ["set", "delete", "context", "contextLater", "each", "signIn", "signInAgain", "signOut"]) {
      const { html, setCookies } = await ask(`${kind}/${what}/`, `who=ann; ${session}`);
      expect(partsOf(html), `${kind} ${what}`).toEqual(refused);
      // Only what the middleware sets itself.
      expect(
        setCookies.map((line) => line.split("=")[0]),
        `${kind} ${what}`,
      ).toEqual(kind === "/live" ? ["seen"] : []);
      expect([...records.keys()]).toEqual([id!]);
      expect(records.get(id!)!.data).toEqual({ name: "ann" });
    }
  }
  expect(partsOf((await ask("/live/kept/", "who=ann")).html)).toEqual(refused);

  for (const path of ["/static/", ...["account", "set"].flatMap((what) => kinds.map((kind) => `${kind}/${what}/`))]) {
    const soon = Date.now() + 100_000;
    records.set(id!, { ...records.get(id!)!, expiresAt: soon });
    const { setCookies } = await ask(path, session);
    // The store and the browser agree on how long it lasts.
    const lasts = Number(/max-age=(\d+)/i.exec(setCookies.join())![1]);
    expect(setCookies[0], path).toStartWith(`${session};`);
    expect(Math.abs(records.get(id!)!.expiresAt - Date.now() - lasts * 1000), path).toBeLessThan(5000);
    expect(lasts, path).toBeGreaterThan(900);
    expect((await ask(path, session)).setCookies, path).toEqual([]);
  }

  // The session is due, but its renewal failed. The part reads it and leaves its time alone.
  const due = Date.now() + 100_000;
  records.set(id!, { ...records.get(id!)!, expiresAt: due });
  seen.failsToRenew = true;
  const { html, setCookies } = await ask("/shared/account/", session);
  expect(partsOf(html)).toEqual(["ann", "ann"]);
  expect(setCookies).toEqual([]);
  expect(records.get(id!)!.expiresAt).toBe(due);

  seen.isStoreDown = true;
  for (const kind of kinds) {
    const { html } = await ask(`${kind}/account/`, session);
    expect(partsOf(html)).toEqual(["store is down", "store is down"]);
    expect(html).toEndWith("</body></html>");
  }
});

test("a session store that is slow or never answers holds a page back for two seconds, and what it says later harms nothing", async () => {
  const records = new Map<string, { expiresAt: number; data?: unknown }>();
  Object.assign(seen, { records, isStoreDown: false, failsToRenew: false, answersAfter: 0 });
  using log = spyOn(console, "error").mockImplementation(() => {});
  const unhandled: unknown[] = [];
  const note = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", note);
  try {
    using server = await start(
      await build(
        ACCOUNT.replace("visitor: sessions", "visitor: null").replace('personal("try"', 'personal("trySlow"'),
      ),
      0,
    );
    const signedIn = await fetch(new URL("/in/", server.url), {
      method: "POST",
      headers: { origin: server.url.origin },
    });
    const session = signedIn.headers.getSetCookie()[0]!.split(";")[0]!;
    const [id] = [...records.keys()];
    const readsOf = async (path: string) => {
      const from = performance.now();
      const res = await fetch(new URL(path, server.url), {
        headers: { cookie: session },
        signal: AbortSignal.timeout(20_000),
      });
      const reader = res.body!.getReader();
      let html = "";
      const until = async (text: string) => {
        while (!html.includes(text)) {
          const { value, done } = await reader.read();
          if (done) break;
          html += new TextDecoder().decode(value);
        }
        expect(html).toContain(text);
        return performance.now() - from;
      };
      return { res, until, cancel: () => reader.cancel() };
    };

    // Looking if it is time to renew and the part that asks right after it need one read, and each later part its own.
    for (const [path, reads] of [
      ["/late/own/", 1],
      ["/late/account/", 1],
      ["/live/account/", 2],
    ] as const) {
      seen.reads = 0;
      const page = await (await fetch(new URL(path, server.url), { headers: { cookie: session } })).text();
      expect(page.includes("ann")).toBe(path.endsWith("account/"));
      expect([path, seen.reads]).toEqual([path, reads]);
    }

    for (const answersAfter of [3000, 60_000]) {
      const due = Date.now() + 100_000;
      records.set(id!, { ...records.get(id!)!, expiresAt: due });
      seen.answersAfter = answersAfter;
      log.mockClear();
      await Promise.all(
        ["/shared", "/live"].map(async (kind) => {
          const own = await readsOf(`${kind}/own/`);
          const at = await own.until("</html>");
          expect(at).toBeGreaterThan(1900);
          expect(at).toBeLessThan(2900);
          expect(own.res.headers.getSetCookie()).toEqual([]);
        }),
      );
      expect(log.mock.calls.join()).toContain("The session store gave no answer in 2 s, so no session was renewed");
      // The fallback is there while the part still waits for the session.
      const account = await readsOf("/late/account/");
      expect(await account.until("wait")).toBeLessThan(2900);
      expect(account.res.headers.getSetCookie()).toEqual([]);
      if (answersAfter < 60_000) expect(await account.until("&lt;p>ann&lt;/p>")).toBeGreaterThan(4900);
      await account.cancel();
      expect(records.get(id!)!.expiresAt).toBe(due);
    }

    // The store extends the session after the page has left without the cookie. The next page brings it.
    Object.assign(seen, { answersAfter: 0, touchesAfter: 2500 });
    const due = Date.now() + 100_000;
    records.set(id!, { ...records.get(id!)!, expiresAt: due });
    await Promise.all(
      ["/shared/own/", "/live/own/"].map(async (path) => {
        const own = await readsOf(path);
        expect(await own.until("</html>")).toBeLessThan(2450);
        expect(own.res.headers.getSetCookie()).toEqual([]);
      }),
    );
    expect(records.get(id!)!.expiresAt).toBe(due);
    await Bun.sleep(700);
    expect(records.get(id!)!.expiresAt).toBeGreaterThan(due);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
    Object.assign(seen, { answersAfter: 0, touchesAfter: 0 });
  }
}, 30_000);

test("whoever looks at drafts gets a page that is written down, with its personal part, in each form and also in dev", async () => {
  const secret = "d".repeat(40);
  const site = (name: string) => `import { personal } from ${src("index")};
import { draftMode } from ${src("batteries/draft")};
const Mode = personal("${name}", (_props, ctx) => <p>drafts: {String(draftMode.isEnabled(ctx))}</p>);
export default { visitor: null, navigation: true, draftSecret: "${secret}", pages: [
  { path: "/", meta: { title: "Home" }, body: <main><Mode /></main> },
  { path: "/look/", meta: { title: "Look" }, render: () => "look",
    action: (_request, ctx) => (draftMode.enable(ctx, "${secret}", { secret: "${secret}" }), new Response("on")) },
] };`;
  const root = await build(site("draftInDev"));
  using _log = spyOn(console, "log").mockImplementation(() => {});
  using built = await start(await build(site("draftBuilt")), 0);
  using developed = dev(root, 0);
  for (const { port } of [built, developed]) {
    const origin = `http://localhost:${port}`;
    const headers = { origin, "content-type": "application/x-www-form-urlencoded" };
    const enabled = await fetch(`${origin}/look/`, { method: "POST", headers });
    const cookie = enabled.headers.getSetCookie()[0]!.split(";")[0]!;
    for (const [path, more, text] of [
      ["/", {}, "drafts: true"],
      ["/", { "x-bloodjet-nav": "1" }, "drafts: true"],
      ["/", { accept: "text/markdown" }, "# Home"],
      ["/index.md", {}, "# Home"],
    ] as const) {
      const answer = await fetch(origin + path, { headers: { cookie, ...more } });
      expect([path, answer.status]).toEqual([path, 200]);
      expect((await answer.text()).replaceAll("<!-- -->", "")).toContain(text);
      expect((await fetch(origin + path, { method: "HEAD", headers: { cookie, ...more } })).status).toBe(200);
    }
    expect((await (await fetch(origin)).text()).replaceAll("<!-- -->", "")).toContain("drafts: false");
  }
});

test("a session store that never answers makes nobody a guest and keeps nobody waiting", async () => {
  const records = new Map<string, { expiresAt: number; data?: unknown }>();
  Object.assign(seen, { records, isStoreDown: false, failsToRenew: false, answersAfter: 0 });
  using _log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const send = `page("/send/", { render: () => <p>send</p>, action: formAction(() => {}) }),`;
    const live = `realtime: createRealtime({ auth: () => ({ id: "x" }) }), pages: [${send}`;
    using server = await start(
      await build(
        `import { createRealtime } from ${src("batteries/realtime")}; import { formAction } from ${src("batteries/forms")};\n${ACCOUNT.replace("pages: [", live).replace('personal("try"', 'personal("trySilent"')}`,
      ),
      0,
    );
    const { origin } = server.url;
    const signedIn = await fetch(`${origin}/in/`, { method: "POST", headers: { origin } });
    const cookie = signedIn.headers.getSetCookie()[0]!.split(";")[0]!;
    seen.answersAfter = 60_000;
    const ask = async (path: string, init: RequestInit = {}) => {
      const from = performance.now();
      const signal = AbortSignal.timeout(20_000);
      const answer = await fetch(origin + path, { ...init, signal, headers: { cookie, origin, ...init.headers } });
      const html = path === "/late/account/" ? "" : await answer.text();
      if (!html) await answer.body?.cancel();
      return { status: answer.status, html, took: performance.now() - from };
    };
    const [late, own, livePage, form, connection] = await Promise.all([
      ask("/late/account/"),
      ask("/shared/own/"),
      ask("/live/own/"),
      ask("/send/", { method: "POST", body: new URLSearchParams() }),
      ask("/_bloodjet/rt", { headers: { accept: "text/event-stream" } }),
    ]);
    // Finding out who it is and renewing the session ask the same store, so one of the two waits.
    for (const { took } of [late, own, livePage, form, connection]) expect(took).toBeLessThan(3500);
    expect([late.status, own.status, livePage.status]).toEqual([200, 200, 200]);
    expect([form.status, connection.status]).toEqual([503, 503]);
    const guest = (await ask("/live/own/", { headers: { cookie: "" } })).html;
    expect(visitorOfHtml(guest)).toBe("0");
    for (const { html } of [own, livePage]) expect(visitorOfHtml(html)).toBe("?");
  } finally {
    seen.answersAfter = 0;
  }
}, 30_000);

test("personal() in a component stops the build, on every kind of page", async () => {
  for (const [i, more] of ["", "revalidate: 60,"].entries()) {
    const made = build(`import { personal } from ${src("index")};
      const Late = () => { const Part = personal("late-${i}", () => <i>hi</i>); return <Part />; };
      export default { visitor: null, pages: [{ path: "/", meta: { title: "T" }, ${more} ${more ? "render: () => <Late />" : "body: <Late />"} }] };`);
    if (more) {
      using server = await start(await made, 0);
      using _log = spyOn(console, "error").mockImplementation(() => {});
      expect((await fetch(server.url)).status).toBe(500);
    } else await expect(made).rejects.toThrow('personal("late-0") must be at the top of a file');
  }
});
