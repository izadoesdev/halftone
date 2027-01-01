import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { type ChromeInstance, launchChrome, openPage } from "./_chrome";
import { rmSafe, skipIfNoChromium } from "./_platform";

const root = mkdtempSync(join(tmpdir(), "bj-ahead-"));
const src = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
/** What of the site has run, and what a browser asked for: "page" or "page, ahead". */
const ran: string[] = [];
const other = Bun.serve({ port: 0, fetch: () => (ran.push("other server"), new Response("from another server")) });
let sites: Record<"prefetch" | "prerender", Awaited<ReturnType<typeof start>>>;

beforeAll(async () => {
  Object.assign(globalThis, { $ran: ran });
  const startSite = async (prefetch: string) => {
    const dir = join(root, prefetch);
    await Bun.write(
      join(dir, "routes/leave/route.ts"),
      `export const GET = () => (globalThis.$ran.push("endpoint"), new Response("left"));`,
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
      `import { personal } from ${src("index.tsx")};
import { composeMiddleware } from ${src("server/public-server.ts")};
import { rateLimit } from ${src("batteries/ratelimit.ts")};
const ran = (what) => void globalThis.$ran.push(what);
const user = ({ cookies }) => cookies.get("sid") ?? "nobody";
const Mine = personal("mine-${prefetch}", (_props, context) => (ran("personal part"), <b>{user(context)}</b>));
const page = (path, rest) => ({ path, meta: { title: path }, ...rest });
const links = <nav>{["account", "news", "limited", "gone"].map((name) => <p><a id={name} href={"/" + name + "/"}>{name}</a></p>)}</nav>;
export default {
  prefetch: ${prefetch === "prerender" ? '"prerender"' : "true"},
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  middleware: composeMiddleware(
    { match: "/limited", handle: rateLimit({ limit: 1000, window: "1m" }) },
    { match: "/members", handle: (_request, _context, next) => (ran("middleware"), next()) },
  ),
  redirects: [{ from: "/for-some/", to: "/news/", when: { cookies: { sid: "ann" } } }],
  rewrites: [{ from: "/elsewhere/", to: ${JSON.stringify(other.url.href)} }],
  headers: [{ match: "/marked/", set: { "X-Marked": "yes" }, when: { cookies: { sid: "ann" } } }],
  pages: [
    page("/", { body: <><h1>home</h1>{links}</> }),
    page("/news/", { revalidate: 60, render: () => <h1>news</h1> }),
    page("/limited/", { body: <h1>limited</h1> }),
    page("/marked/", { body: <h1>marked</h1> }),
    page("/members/", { body: <h1>members</h1> }),
    page("/mixed/", { revalidate: 60, render: () => <><h1>mixed</h1><Mine /></> }),
    page("/unlisted/", { sitemap: false, render: () => <h1>unlisted</h1> }),
    page("/unlisted-static/", { sitemap: false, body: <h1>unlisted</h1> }),
    page("/noindex/", { meta: { title: "Noindex", robots: "noindex" }, render: () => <h1>noindex</h1> }),
    page("/[team]/partly/", { render: () => <h1>partly</h1> }),
    page("/members/live/", { render: () => <h1>members live</h1> }),
    page("/account/", { render: (context) => (ran("page"), <h1>{user(context)}</h1>) }),
  ],
};`,
    );
    await publish(dir);
    return start(dir, 0);
  };
  sites = { prefetch: await startSite("prefetch"), prerender: await startSite("prerender") };
}, 60_000);
afterAll(async () => {
  await Promise.all([sites.prefetch.stop(true), sites.prerender.stop(true), other.stop(true)]);
  await rmSafe(root);
});

test("a browser that fetches ahead gets only what is for everybody, and nothing made for one visitor starts to run", async () => {
  const ask = (path: string, headers: Record<string, string>) =>
    fetch(new URL(path, sites.prefetch.url), { redirect: "manual", headers: { cookie: "sid=ann", ...headers } });
  const waysToAsk: Record<string, string>[] = [
    { "Sec-Purpose": "prefetch" },
    { "Sec-Purpose": "prefetch;prerender" },
    { Purpose: "prefetch" },
  ];
  for (const headers of waysToAsk) {
    for (const path of ["/", "/news/", "/limited/"])
      expect([path, (await ask(path, headers)).status]).toEqual([path, 200]);
    for (const [path, page] of [
      ["/news", "/news/"],
      ["/news/index.md", "/news.md"],
    ] as const)
      expect((await ask(path, headers)).headers.get("location")).toBe(page);
    ran.length = 0;
    const forOne = [
      "/account/",
      "/members/",
      "/mixed/",
      "/for-some/",
      "/elsewhere/",
      "/marked/",
      "/leave",
      "/gone/",
      "/members",
    ];
    for (const path of forOne) {
      const answer = await ask(path, headers);
      expect([path, answer.status, await answer.text()]).toEqual([path, 425, ""]);
      expect(answer.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(ran).toEqual([]);
  }
  // Our own client looks at who is there before it shows what it has.
  const own = await ask("/account/", { "x-bloodjet-prefetch": "1", "x-bloodjet-nav": "1" });
  expect([own.status, ran]).toEqual([200, ["page"]]);
});

const rulesOf = async (path: string) => {
  const html = await (await fetch(new URL(path, sites.prefetch.url))).text();
  const { and } = JSON.parse(html.match(/<script type="speculationrules">([^<]+)</)![1]!).prefetch[0].where;
  type Rule = { href_matches?: string; or?: Rule[]; not?: Rule };
  const fits = (rule: Rule, pathname: string): boolean =>
    rule.or
      ? rule.or.some((one) => fits(one, pathname))
      : new URLPattern({ pathname: rule.href_matches ?? "/-" }).test({ pathname });
  return (pathname: string) => and.every((rule: Rule) => (rule.not ? !fits(rule.not, pathname) : fits(rule, pathname)));
};

test("the page asks a browser to fetch ahead only what it would get", async () => {
  const isNamed = await rulesOf("/");
  expect(["/", "/news/", "/limited/"].filter((path) => !isNamed(path))).toEqual([]);
  expect(["/account/", "/members/", "/leave", "/leave/"].filter(isNamed)).toEqual([]);
});

test("the page tells nobody the address of a page that is kept from strangers or search engines", async () => {
  const html = await (await fetch(sites.prefetch.url)).text();
  expect(["members", "leave", "unlisted", "noindex", "partly"].filter((address) => html.includes(address))).toEqual([]);
  const headers = { "Sec-Purpose": "prefetch" };
  for (const path of ["/members/live/", "/unlisted/", "/noindex/"])
    expect([path, (await fetch(new URL(path, sites.prefetch.url), { headers })).status]).toEqual([path, 425]);
});

const withChrome = async (run: (chrome: ChromeInstance) => Promise<void>) => {
  const chrome = await launchChrome();
  await run(chrome).finally(() => chrome.close());
};
const shows = (text: string) => `document.querySelector("h1")?.textContent === "${text}"`;
/** Without what our rules leave out, as a site can have rules of its own. */
const RULE_FOR_ALL = (kind: string) => `addEventListener("DOMContentLoaded", () => {
  const rules = document.createElement("script");
  rules.type = "speculationrules";
  rules.textContent = '{"${kind}":[{"where":{"href_matches":"/*"},"eagerness":"moderate"}]}';
  document.head.append(rules);
})`;

for (const kind of ["prefetch", "prerender"] as const) {
  test(`after a sign-out a click never shows what the browser had fetched ahead for the one before (${kind})`, async () => {
    if (skipIfNoChromium(`ahead-${kind}`)) return;
    await withChrome(async (chrome) => {
      const url = (path: string) => new URL(path, sites[kind].url).href;
      for (const next of ["", "bob"]) {
        const context = await chrome.newContext();
        using elsewhere = await openPage(chrome, context);
        await elsewhere.open(url("/api/sign?ann"));
        await elsewhere.waitFor(`document.cookie.includes("bj_visitor")`);
        using tab = await openPage(chrome, context);
        await tab.runFirst(RULE_FOR_ALL(kind));
        await tab.open(url("/"));
        await tab.waitFor(shows("home"));
        await tab.pointAt("#account");
        await Bun.sleep(500);
        await elsewhere.run(`fetch("/api/sign?${next}").then(() => {})`);
        await tab.click("#account");
        await tab.waitFor(`location.pathname === "/account/" && document.querySelector("h1")`);
        expect(await tab.run<string>(`document.querySelector("h1").textContent`)).toBe(next || "nobody");
      }
    });
  }, 30_000);
}

test("a click shows a page for everybody that was fetched ahead without asking again, and a dead link leads to the 404", async () => {
  if (skipIfNoChromium("ahead-used")) return;
  await withChrome(async (chrome) => {
    using tab = await openPage(chrome, await chrome.newContext());
    for (const path of ["news", "limited"]) {
      await tab.open(sites.prefetch.url.href);
      await tab.waitFor(shows("home"));
      await tab.pointAt(`#${path}`);
      await Bun.sleep(500);
      await tab.click(`#${path}`);
      await tab.waitFor(shows(path));
      expect(await tab.run<string>(`performance.getEntriesByType("navigation")[0].deliveryType`)).toBe(
        "navigational-prefetch",
      );
    }
    await tab.open(sites.prefetch.url.href);
    await tab.waitFor(shows("home"));
    await tab.pointAt("#gone");
    await Bun.sleep(500);
    await tab.click("#gone");
    await tab.waitFor(`location.pathname === "/gone/"`);
  });
}, 30_000);
