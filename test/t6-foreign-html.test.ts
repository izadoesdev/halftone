import { afterAll, beforeAll, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { publish } from "../src/build/build";
import { decodeEntities } from "../src/core/entities";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { type ChromeInstance, launchChrome, openPage } from "./_chrome";
import { skipIfNoChromium } from "./_platform";
import { createTempTracker, createVercelSimulator } from "./security/helpers";

// Navigation, forms and a refresh put HTML from the server into the open page, where it runs as the site. That is only
// for pages Bloodjet rendered. HTML from anyone else loads in full, so the headers it was sent with hold.

const { mkProject, cleanup } = createTempTracker();
let chrome: ChromeInstance;
let stranger: ReturnType<typeof Bun.serve>;
const letters = globalThis as { t6Letter?: string; t6Stranger?: string };

/** What a stranger writes: a copy of the site's own page, with every mark a page can carry. */
const LETTER = `<!doctype html><html><head><meta name="bloodjet-build" content="BUILD"><title>Letter</title></head>
  <body><main id="letter"><form method="post"><p id="answer">Hi</p>
  <img src="data:," onerror="document.title='RAN AS '+origin"></form></main></body></html>`;

beforeAll(async () => {
  chrome = await launchChrome();
  // Another Bloodjet site, or a server that says it is one.
  stranger = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(letters.t6Letter, {
        headers: {
          "Content-Type": "text/html",
          "X-Bloodjet-Page": "1",
          "X-Bloodjet-Build": "1",
          "Content-Security-Policy": "sandbox allow-scripts",
        },
      }),
  });
  letters.t6Stranger = stranger.url.href;
});
afterAll(async () => {
  await chrome?.close();
  stranger?.stop(true);
  await cleanup();
});

const CLI = resolve(import.meta.dir, "../src/cli.ts");
async function run(args: string[], cwd: string) {
  const child = Bun.spawn([process.execPath, ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(await Bun.readableStreamToText(child.stderr));
}

const NAV = (paths: readonly string[]) => `<nav>${paths.map((path) => `<a href="${path}">${path}</a>`).join("")}</nav>`;

const FOREIGN = [
  "/route",
  "/route-error",
  "/passed-on",
  "/proxied/",
  "/by-middleware/",
  "/page-response/",
  "/upload/",
  "/upload.html",
  "/redirect-to-route",
];
const STRICTER = ["/strict/a/", "/strict-by-middleware/", "/strict-by-rule/"];
const RENDERED = [
  "/static/",
  "/live/",
  "/streamed/",
  "/shared/",
  "/copied-by-middleware/",
  "/rewritten-by-middleware/",
  "/missing/",
];

const FILES = {
  "public/upload/index.html": LETTER,
  "public/upload.html": LETTER,
  "routes/route/route.ts": `
    const letter = () => new Response(globalThis.t6Letter, {
      headers: { "Content-Type": "text/html", "Content-Security-Policy": "sandbox allow-scripts", "X-Bloodjet-Page": "1" },
    });
    export const GET = letter;
    export const POST = letter;`,
  "routes/route-error/route.ts": `
    export const GET = () => new Response(globalThis.t6Letter, { status: 422, headers: { "Content-Type": "TEXT/HTML" } });`,
  "routes/passed-on/route.ts": `export const GET = () => fetch(globalThis.t6Stranger);`,
  "routes/passed-on-for-all/route.ts": `
    export const GET = () => new Response("Sorry", {
      status: 503,
      headers: {
        "Content-Type": "text/plain",
        "X-Content-Type-Options": "nosniff",
        "X-Bloodjet-Back": "1 someone session",
      },
    });`,
  "routes/redirect-to-route/route.ts": `export const GET = () => new Response(null, { status: 302, headers: { Location: "/route" } });`,
};

/** `behindMiddleware`: a static host can't run middleware, so a build for one takes only live pages there. */
const site = (options: string, behindMiddleware = "{ body }") => `
  import { Defer } from "bloodjet";
  const links = <div dangerouslySetInnerHTML={{ __html: ${JSON.stringify(NAV([...FOREIGN, ...STRICTER, ...RENDERED, "/strict/b/"]))} }} />;
  const body = <main>{links}<form method="post" action="/route"><button id="send">Send</button></form></main>;
  const page = (path, more) => ({ path, meta: { title: path }, ...more });
  export default {
    ${options}
    rewrites: [{ from: "/proxied/", to: globalThis.t6Stranger }],
    headers: [{ match: "/strict-by-rule/", set: { "Permissions-Policy": "geolocation=()" } }],
    middleware: { match: ["/by-middleware", "/strict-by-middleware", "/copied-by-middleware", "/rewritten-by-middleware"], handle: async (request, context, next) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/by-middleware/") {
        await next();
        return fetch(globalThis.t6Stranger);
      }
      const response = await next();
      if (pathname === "/strict-by-middleware/") response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
      if (pathname === "/copied-by-middleware/") return new Response(response.body, { headers: new Headers(response.headers) });
      if (pathname === "/rewritten-by-middleware/")
        return new HTMLRewriter().on("main", { element: (main) => main.setAttribute("data-rewritten", "yes") }).transform(response);
      return response;
    } },
    visitor: null, pages: [
      page("/", { body }),
      page("/static/", { body }),
      page("/live/", { render: () => body }),
      page("/streamed/", {
        render: () => <main>{links}<Defer fallback="wait">{async () => (await Bun.sleep(30), "late")}</Defer></main>,
        action: () => ({ answer: "saved" }),
      }),
      page("/shared/", { revalidate: 60, render: () => body }),
      page("/by-middleware/", ${behindMiddleware}),
      page("/copied-by-middleware/", ${behindMiddleware}),
      page("/rewritten-by-middleware/", { render: () => body }),
      page("/page-response/", { render: () => fetch(globalThis.t6Stranger) }),
      page("/strict-by-middleware/", ${behindMiddleware}),
      page("/strict-by-rule/", { body }),
      page("/strict/a/", { render: () => ({ body, headers: { "Content-Security-Policy": "form-action 'none'" } }) }),
      page("/strict/b/", { revalidate: 60, render: () => ({ body, headers: { "Content-Security-Policy": "form-action 'none'" } }) }),
      page("/404", { body }),
    ],
  };`;

const buildOf = async (origin: string) =>
  /name="?bloodjet-build"? content="?([^">\s]+)/.exec(await (await fetch(origin)).text())![1]!;

type Page = Awaited<ReturnType<typeof openPage>>;

/** Follows a link and says whether the open document stayed. */
async function follow(page: Page, from: string, path: string) {
  await page.open(from);
  await page.waitFor("window.__bloodjetNav?.push");
  await page.run(`window.isSame = true; document.querySelector('a[href="${path}"]').click()`);
  const arrived = path === "/redirect-to-route" ? "/route" : path;
  await page.waitFor(
    `location.pathname === "${arrived}" && document.readyState === "complete" && !document.documentElement.hasAttribute("data-bj-loading")`,
  );
  await page.waitFor(`!window.isSame || document.title !== "/"`);
  return page.run<{ stayed: boolean; title: string; isLetter: boolean }>(
    "({ stayed: window.isSame === true, title: document.title, isLetter: !!document.getElementById('letter') })",
  );
}

test("the dev server and the published site mark the same pages", async () => {
  const root = await mkProject("t6-dev", { ...FILES, "site.tsx": site("navigation: true,") });
  letters.t6Letter = LETTER;
  await publish(root, { json: true });
  using published = await start(root, 0);
  using local = await dev(root, 0);
  for (const { url } of [published, local]) {
    const marked: string[] = [];
    for (const path of [...FOREIGN, ...STRICTER, ...RENDERED])
      if ((await fetch(new URL(path, url))).headers.get("X-Bloodjet-Page") === "1") marked.push(path);
    expect(marked).toEqual(RENDERED);
    for (const method of ["GET", "HEAD"]) {
      const { status, headers } = await fetch(new URL("/passed-on-for-all", url), { method });
      expect([status, headers.get("X-Bloodjet-Back")]).toEqual([503, null]);
    }
    const answer = await fetch(new URL("/streamed/", url), {
      method: "POST",
      body: new URLSearchParams({ text: "x" }),
      headers: { Origin: url.origin, "Sec-Fetch-Site": "same-origin" },
    });
    expect(answer.headers.get("X-Bloodjet-Page")).toBe("1");
  }
});

const browserTest = test.skipIf(skipIfNoChromium());

browserTest.each([
  ["", "a machine without a name"],
  ["csp: true,", "a machine without a name"],
  ["", "CF_PAGES"],
])(
  "navigation puts only pages Bloodjet rendered into the open page (options: %p, built on %s)",
  async (options, machine) => {
    const behind = machine === "CF_PAGES" ? "{ render: () => body }" : undefined;
    const root = await mkProject("t6", { ...FILES, "site.tsx": site(`navigation: true, ${options}`, behind) });
    if (machine === "CF_PAGES") Bun.env.CF_PAGES = "1";
    await publish(root, { json: true }).finally(() => delete Bun.env.CF_PAGES);
    using server = await start(root, 0);
    using page = await openPage(chrome);
    const origin = server.url.origin;
    letters.t6Letter = LETTER.replace("BUILD", await buildOf(origin));

    const policy = (await fetch(`${origin}/route`)).headers.get("content-security-policy") ?? "";
    expect(policy.split(", ")[0]).toBe("sandbox allow-scripts");
    expect(policy.split(", ").length).toBe(options ? 2 : 1);

    const stayed: Record<string, boolean> = {};
    for (const path of [...FOREIGN, ...STRICTER, ...RENDERED]) {
      const arrived = await follow(page, `${origin}/`, path);
      stayed[path] = arrived.stayed;
      expect(arrived.isLetter, path).toBe(FOREIGN.includes(path));
      const isSandboxed = !["/route-error", "/upload/", "/upload.html"].includes(path);
      if (isSandboxed) expect(arrived.title, path).not.toContain(origin);
    }
    const expected = [...FOREIGN, ...STRICTER]
      .map((path) => [path, false])
      .concat(RENDERED.map((path) => [path, true]));
    expect(stayed).toEqual(Object.fromEntries(expected));

    // Two pages with the same stricter headers can replace each other. Leaving them for a page without can't.
    expect((await follow(page, `${origin}/strict/a/`, "/strict/b/")).stayed).toBe(true);
    expect((await follow(page, `${origin}/strict/b/`, "/static/")).stayed).toBe(false);

    // A form's answer.
    await page.open(`${origin}/live/`);
    await page.waitFor("window.__bloodjetNav?.push");
    await page.run("window.isSame = true; document.getElementById('send').click()");
    await page.waitFor("!window.isSame && document.getElementById('letter')");
    expect(await page.run("document.title")).not.toContain(origin);
  },
  120_000,
);

const STATIC_FILES = (navigation: string, pages: number) => ({
  "public/upload/index.html": LETTER,
  "site.tsx": `
    const links = <div dangerouslySetInnerHTML={{ __html: ${JSON.stringify(NAV(["/upload/", "/static/", "/many/299/"]))} }} />;
    const page = (path) => ({ path, meta: { title: path }, body: <main>{links}</main> });
    export default { ${navigation} pages: [
      page("/"), page("/static/"), ...Array.from({ length: ${pages} }, (_, index) => page("/many/" + index + "/")),
    ] };`,
});

browserTest.each(["static", "vercel", "server"] as const)(
  "a host that serves the built files keeps soft navigation if the build is for one, and loads HTML from public/ in full: %s",
  async (target) => {
    // More pages than the list that every page carries.
    const root = await mkProject("t6-static", STATIC_FILES("navigation: true,", 300));
    await run([CLI, "build", ".", "--target", target], root);
    const page = (path: string) => (path.endsWith("/") ? `${path}index.html` : path);
    const serve =
      target === "vercel"
        ? await createVercelSimulator(join(root, ".vercel/output"))
        : async (request: Request) => {
            const file = Bun.file(join(root, "dist", page(new URL(request.url).pathname)));
            return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
          };
    using server = Bun.serve({ port: 0, fetch: serve });
    using tab = await openPage(chrome);
    const origin = server.url.origin;
    await Bun.write(
      join(root, target === "vercel" ? ".vercel/output/static" : "dist", "upload/index.html"),
      LETTER.replace("BUILD", await buildOf(origin)),
    );
    // Behind a Bloodjet server an answer without its mark is never one of its pages, whatever the address is.
    const keepsPages = target !== "server";
    expect((await follow(tab, `${origin}/`, "/static/")).stayed).toBe(keepsPages);
    expect((await follow(tab, `${origin}/`, "/many/299/")).stayed).toBe(keepsPages);
    expect((await follow(tab, `${origin}/`, "/upload/")).stayed).toBe(false);
  },
  120_000,
);

browserTest("an enhanced form shows the answer of a page, and leaves for HTML from elsewhere", async () => {
  const root = await mkProject("t6-form", {
    "routes/route/route.ts": FILES["routes/route/route.ts"],
    "enhance.ts": `export { default } from "bloodjet/forms/client";`,
    "site.tsx": `
      import { enhance } from "bloodjet";
      const Form = enhance(import.meta, ({ to, children }) => <form method="post" action={to}>{children}</form>, "./enhance.ts");
      const page = (path, to) => ({
        path, meta: { title: path },
        render: ({ result }) => <main><Form to={to}><p id="answer">{result ?? "none"}</p><button id="send">Send</button></Form></main>,
        action: () => "saved",
      });
      export default { visitor: null, pages: [page("/", "/"), page("/away/", "/route")] };`,
  });
  await publish(root, { json: true });
  letters.t6Letter = LETTER;
  using server = await start(root, 0);
  using page = await openPage(chrome);
  const submit = async (path: string) => {
    await page.open(new URL(path, server.url).href);
    await page.waitFor(`document.readyState === "complete" && location.pathname === "${path}"`);
    await page.run("window.isSame = true; document.getElementById('send').click()");
  };
  await submit("/");
  await page.waitFor("document.getElementById('answer').textContent === 'saved'");
  expect(await page.run("window.isSame")).toBe(true);
  await submit("/away/");
  await page.waitFor("!window.isSame && document.getElementById('letter')");
  expect(await page.run("document.title")).not.toContain(server.url.origin);
});

browserTest("a refresh in dev loads HTML that a page did not render in full", async () => {
  const text = (title: string) => `export default "${title}";`;
  const root = await mkProject("t6-dev", {
    "text.ts": text("first"),
    "site.tsx": `
      import text from "./text";
      export default {
        middleware: (request, context, next) => (text === "second" ? fetch(globalThis.t6Stranger) : next()),
        visitor: null, pages: [{ path: "/", meta: { title: "Page" }, render: () => <main>{text}</main> }],
      };`,
  });
  using server = await dev(root, 0);
  // The refresh reloads by itself when the page looks different, so the letter is a copy.
  const own = await (await fetch(server.url)).text();
  letters.t6Letter = own.replace(
    ">first<",
    `><img id="letter" src="data:," onerror="document.title='RAN AS '+origin"><`,
  );
  using page = await openPage(chrome);
  await page.open(server.url.href);
  await page.waitFor("document.querySelector('main')?.textContent === 'first'");
  await page.run("window.isSame = true");
  await Bun.write(join(root, "text.ts"), text("second"));
  await page.waitFor("!window.isSame && document.getElementById('letter')");
  expect(await page.run("document.title")).not.toContain(server.url.origin);
});

test("a page with `loading` never shows HTML without the headers it was sent with", async () => {
  const root = await mkProject("t6-loading", {
    "site.tsx": `
      const page = (path, headers) => ({
        path, meta: { title: "Letter" }, loading: () => <i>wait</i>, error: () => <b>could not show it</b>,
        render: async () => (await Bun.sleep(20), new Response("<!doctype html><!--<main>comment</main>--><main><b>FROM-ELSEWHERE</b></main>", { headers: { "Content-Type": "text/html", ...headers } })),
      });
      export default { visitor: null, pages: [page("/", {}), page("/strict/", { "Content-Security-Policy": "sandbox" })] };`,
  });
  await publish(root, { json: true });
  using server = await start(root, 0);
  const read = async (path: string) => decodeEntities(await (await fetch(new URL(path, server.url))).text());
  expect(await read("/")).toContain("<main><b>FROM-ELSEWHERE</b></main></div>");
  const strict = await read("/strict/");
  expect(strict).not.toContain("FROM-ELSEWHERE");
  expect(strict).toContain("could not show it");
});

test.skipIf(skipIfNoChromium("ahead-once"))(
  "a link whose answer can't be shown is asked for ahead once, and keeps no connection",
  async () => {
    const html = (body: string, headers = {}) =>
      new Response(body, { headers: { "Content-Type": "text/html", ...headers } });
    const large = "<p>partner</p>".padEnd(3_000_000);
    const ANSWERS: Record<string, () => Response | Promise<Response>> = {
      page: () => html(large),
      "no-store": () => html(large, { "Cache-Control": "no-store" }),
      missing: () => new Response(large, { status: 404, headers: { "Content-Type": "text/html" } }),
      failing: () => new Response(large, { status: 500, headers: { "Content-Type": "text/html" } }),
      file: () => new Response(large, { headers: { "Content-Disposition": "attachment" } }),
      data: () => Response.json(large),
      elsewhere: () => Response.redirect("http://localhost:1/", 302),
      login: () => new Response(null, { status: 302, headers: { Location: "/login/" } }),
      cut: () => html("half", { "Content-Encoding": "gzip" }),
      silent: () => new Promise(() => {}),
    };
    const names = Object.keys(ANSWERS);
    const asked: string[] = [];
    using partner = Bun.serve({
      port: 0,
      fetch(request) {
        const name = new URL(request.url).pathname.slice(1);
        asked.push(name);
        return ANSWERS[name]!();
      },
    });
    const root = await mkProject("t6-ahead", {
      "site.tsx": `
        const names = ${JSON.stringify(names)};
        const page = (path, body) => ({ path, meta: { title: path }, body: <main>{body}</main> });
        const link = (name) => <a href={"/partner/" + name + "/"}>{name}</a>;
        export default {
          navigation: true,
          rewrites: names.map((name) => ({ from: "/partner/" + name + "/", to: "${partner.url.href}" + name })),
          pages: [
            page("/", "home"), page("/login/", "login"), page("/all/", names.filter((name) => name !== "silent").map(link)),
            ...names.flatMap((name) => [
              page("/partner/" + name + "/", "covered by the rewrite"),
              page("/on/" + name + "/", <>{link(name)}<a id="next" href={"/next/" + name + "/"}>next</a></>),
              page("/next/" + name + "/", link(name)),
            ]),
          ],
        };`,
    });
    await publish(root, { json: true });
    using server = await start(root, 0);
    using page = await openPage(chrome);
    const open = async (path: string) => {
      asked.length = 0;
      await page.open(new URL(path, server.url).href);
    };
    const touch = (name: string) =>
      page.run(`(async () => {
        for (let time = 0; time < 3; time++) {
          document.querySelector('a[href="/partner/${name}/"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
          await new Promise((next) => setTimeout(next, 60));
        }
      })()`);
    const untilAsked = async (times: number) => {
      for (let wait = 0; wait < 100 && asked.length < times; wait++) await Bun.sleep(20);
      await Bun.sleep(60);
    };

    const counts: Record<string, number[]> = {};
    for (const name of names) {
      await open(`/on/${name}/`);
      await untilAsked(1);
      await touch(name);
      counts[name] = [asked.length];
      // The next page may ask again, once.
      await page.run(`document.getElementById("next").click()`);
      await page.waitFor(`location.pathname === "/next/${name}/" && !document.getElementById("next")`);
      await touch(name);
      counts[name].push(asked.length);
    }
    expect(counts).toEqual(Object.fromEntries(names.map((name) => [name, [1, 2]])));

    // A press still opens what the partner sends.
    await open("/on/page/");
    await untilAsked(1);
    await page.runSoon(`document.querySelector('a[href="/partner/page/"]').click()`);
    await page.waitFor(`document.querySelector("p")?.textContent === "partner"`);

    // More links than a browser opens connections.
    await open("/all/");
    await untilAsked(names.length - 1);
    expect(
      await page.run(`fetch("/login/", { signal: AbortSignal.timeout(4000) }).then((answer) => answer.status)`),
    ).toBe(200);
  },
  40_000,
);

/** What DOMPurify leaves of a writer's HTML, with the options in docs/security.md: tags in a text stay a text. */
const asCleaned = (hidden: string, n: number) =>
  `<div data-bj-late="theirs${n}"></div><template data-defer="theirs${n}">${Bun.escapeHTML(hidden)}</template>`;

test.each([
  ["", ""],
  ["", "csp: true,"],
  ["navigation: true,", ""],
  ["navigation: true,", "csp: true,"],
])(
  "a text of a writer never becomes HTML, however the page comes, and late parts arrive (%s %s)",
  async (nav, csp) => {
    if (skipIfNoChromium("t6-text-of-writer")) return;
    const shared = globalThis as { t6Theirs?: string };
    shared.t6Theirs = "";
    const root = await mkProject("t6-writer", {
      "counter.tsx": `"use client"; export default ({ label }) => <button data-label={label}>{label}</button>;`,
      "note.tsx": `import { enhance } from "bloodjet";
      export default enhance(import.meta, ({ label }) => <i>{label}</i>, "./note.client.ts");`,
      "note.client.ts": `export default (element, { label }) => { element.dataset.label = label; };`,
      "ask.tsx": `import { enhance } from "bloodjet";
      import { Form } from "bloodjet/navigation";
      const Sender = enhance(import.meta, () => <output />, "./ask.client.ts");
      export default ({ children }) => <><Form>{children}</Form><Sender /></>;`,
      "ask.client.ts": `import { enhanceForm } from "bloodjet/forms/client"; export default () => enhanceForm(document.querySelector("form"));`,
      "parts.tsx": `import { Defer, personal } from "bloodjet";
      import Counter from "./counter"; import Note from "./note";
      export const Theirs = () => <div dangerouslySetInnerHTML={{ __html: globalThis.t6Theirs }} />;
      const Mine = personal("t6-mine${nav}${csp}", async () => (await Bun.sleep(20), <><b class="mine">mine</b><Theirs /></>));
      export const Fields = ({ result }) => <>
        <Theirs /><input name="text" /><button id="send">Send</button>
        <em>{result ? (result.ok ? "taken" : "refused") : "new"}</em>
        <Defer fallback="wait">{async () => (await Bun.sleep(20), <><b class="late">late</b><Counter label="late" /><Theirs />
          <Defer fallback="wait">{async () => <><b class="later">later</b><Note label="later" /></>}</Defer></>)}</Defer>
        <Mine fallback="wait" />
      </>;
      export const Around = () => <><Theirs /><Counter label="page" /><Note label="page" /></>;`,
      "site.tsx": `import { fail, formAction } from "bloodjet/forms";
      import { Form } from "bloodjet/navigation";
      import Ask from "./ask"; import { Around, Fields } from "./parts";
      const action = formAction(({ text }) => text === "ok" ? undefined : fail({ text: "no" }));
      const page = (path, Sender) => ({ path, meta: { title: path }, action, render: ({ result }) =>
        <main><Around /><Sender><Fields result={result} /></Sender></main> });
      export default { ${nav} ${csp} visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> }, page("/script/", Ask), page("/form/", Form),
      ] };`,
    });
    await publish(root, { json: true });
    using site = await start(root, 0);
    const honest = await (await fetch(new URL("/script/", site.url))).text();
    const island = /<!--(\$i:[^:]+):/.exec(honest)![1];
    const props = JSON.stringify({ label: "forged" });
    const notes = [...honest.matchAll(/data-e="([^"]+)"/g)].map(([, id]) => id!);
    shared.t6Theirs = [
      `<img class="forged" src="x" onerror="globalThis.ranForged = 1">`,
      `<input class="forged" name="password">`,
      `<!--${island}:0:x:theirs--><button class="forged">x</button><!--/$i-->` +
        `<script type="bj" data-bj-p="theirs" data-props='[${props}]'></script>`,
      ...notes.map((id) => `<script type="bj" data-e="${id}" data-props='${props}'></script><i class="forged">x</i>`),
    ]
      .map(asCleaned)
      .join("");

    for (const path of nav ? ["/script/", "/form/"] : ["/script/"])
      for (const isMove of nav ? [false, true] : [false]) {
        using page = await openPage(chrome, await chrome.newContext());
        await page.open(new URL(isMove ? "/" : path, site.url).href);
        if (isMove) {
          await page.waitFor("window.__bloodjetNav?.push");
          await page.run(`void window.__bloodjetNav.push("${path}")`);
        }
        const check = async (answer: string) => {
          const what = `${path} ${isMove ? "by a move" : "opened"}, ${answer}`;
          const hasAll =
            `document.querySelector("em")?.textContent === "${answer}" && !document.querySelector("main").innerText.includes("wait")` +
            ` && [".late", ".later", ".mine"].every((part) => document.querySelectorAll(part).length === 1)` +
            ` && ["page", "later"].every((label) => document.querySelector('i[data-label="' + label + '"]'))`;
          await page.waitFor(hasAll).catch(async () => {
            throw new Error(`${what}: ${await page.run("document.querySelector('main').innerHTML")}`);
          });
          await Bun.sleep(100);
          const forged = `[...document.querySelectorAll(".forged, [data-label=forged]")].map((element) => element.outerHTML)`;
          expect([what, await page.run(forged), await page.run("globalThis.ranForged ?? 0")]).toEqual([what, [], 0]);
        };
        await check("new");
        for (const [text, answer] of [
          ["", "refused"],
          ["ok", "taken"],
        ]) {
          await page.run(
            `document.querySelector("[name=text]").value = "${text}"; document.getElementById("send").click()`,
          );
          await check(answer!);
        }
      }
  },
  30_000,
);
