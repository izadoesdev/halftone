/** @jsxImportSource preact */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { formatDevError } from "../src/core/site-errors";
import { devSite } from "../src/dev/site";
import { start } from "../src/server/serve";
import { isValidElement } from "preact";
import { decodeProps, encodeProps, reviveProps } from "../src/core/props";
import { launchChrome } from "./_chrome";
import { rmSafe, scanFiles, skipIfNoChromium, typeCheck } from "./_platform";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");

function mkSite(files: Record<string, string>) {
  const dir = mkdtempSync(join(import.meta.dir, ".use-client-"));
  symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "uc-test", private: true, type: "module" }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

async function withChromium(
  fn: (page: {
    goto: (url: string) => Promise<void>;
    eval: (expr: string) => Promise<unknown>;
    waitFor: (expr: string, ms?: number) => Promise<void>;
    collectGarbage: () => Promise<unknown>;
    tap: (selector: string) => Promise<void>;
    type: (text: string) => Promise<unknown>;
  }) => Promise<void>,
) {
  const chrome = await launchChrome();
  const tab = await chrome.newTab();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = rej;
  });
  let seq = 1;
  const cdp = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((res, rej) => {
      const id = seq++;
      const onMsg = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: unknown };
        if (msg.id !== id) return;
        ws.removeEventListener("message", onMsg);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result ?? {});
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });
  try {
    await cdp("Page.enable");
    const evalExpr = async (expr: string) => {
      const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
      const res = r.result as { value?: unknown } | undefined;
      return res?.value;
    };
    const waitFor = async (expr: string, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try {
          if (await evalExpr(expr)) return;
        } catch (error) {
          // The page went away while it was asked, as it does on a navigation: ask the next one.
          if (!/navigated|Execution context was destroyed|Cannot find context/.test(String(error))) throw error;
        }
        await Bun.sleep(25);
      }
      throw new Error("Timed out waiting for: " + expr);
    };
    const goto = async (url: string) => {
      await cdp("Page.navigate", { url });
      await waitFor("document.readyState === 'complete'");
    };
    const tap = async (selector: string) => {
      const at = JSON.parse(
        String(
          await evalExpr(`(() => {
            const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
            return JSON.stringify({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
          })()`),
        ),
      ) as { x: number; y: number };
      for (const type of ["mousePressed", "mouseReleased"]) {
        await cdp("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
      }
    };
    await fn({
      goto,
      eval: evalExpr,
      waitFor,
      tap,
      type: (text) => cdp("Input.insertText", { text }),
      collectGarbage: () => cdp("HeapProfiler.collectGarbage"),
    });
  } finally {
    ws.close();
    await chrome.close();
  }
}

/** The text of every script that a page names ahead. `shown` is in the page itself. */
async function preloadedCode(origin: string, path: string, shown: string, headers = {}) {
  const html = await (await fetch(origin + path, { headers })).text();
  expect(html, path).toContain(shown);
  const urls: string[] = [];
  await new HTMLRewriter()
    .on('link[rel="modulepreload"]', { element: (link) => void urls.push(link.getAttribute("href")!) })
    .transform(new Response(html))
    .text();
  const files = await Promise.all(urls.map((url) => fetch(origin + url)));
  expect(files.map((file) => file.status)).toEqual(files.map(() => 200));
  return (await Promise.all(files.map((file) => file.text()))).join("\n");
}

test("islands on screen first are named in the HTML, so their code does not wait for the entry script", async () => {
  // Bigger than Preact, so its own file is the one worth a head start.
  const filler = Array.from({ length: 2000 }, () => Bun.randomUUIDv7()).join("");
  const widget = (label: string) =>
    `"use client";\nimport { useState } from "preact/hooks";\nexport default function Widget() { const [n] = useState(0); return <b title={n ? "${filler}" : undefined}>${label} {n}</b>; }\n`;
  const dir = mkSite({
    "Lead.tsx": widget("LEAD_CODE"),
    "Below.tsx": widget("BELOW_CODE"),
    "site.tsx": `import Lead from "./Lead";
import Below from "./Below";
const Body = () => <main><nav><Lead /></nav><h1>Title</h1><p>Text</p><Below /></main>;
const meta = { title: "t" };
export default { visitor: null, pages: [
  { path: "/", meta, body: <Body /> },
  { path: "/shared", meta, revalidate: 60, render: () => <Body /> },
  { path: "/live", meta, render: () => <Body /> },
  { path: "/below", meta, render: () => <main><h1>Title</h1><Below /></main> },
] };
`,
  });
  const cli = join(repoRoot, "src/cli.ts");
  try {
    for (const build of ["first", "from cache"]) {
      const built = Bun.spawnSync([process.execPath, cli, "build", "."], { cwd: dir, stderr: "pipe" });
      expect(built.exitCode, built.stderr.toString()).toBe(0);
      using server = await start(dir, 0);
      const origin = server.url.origin;
      for (const path of ["/", "/shared", "/live"]) {
        const code = await preloadedCode(origin, path, "BELOW_CODE");
        expect(code, `${build} build, ${path}`).toContain("LEAD_CODE");
        expect(code, `${build} build, ${path}`).not.toContain("BELOW_CODE");
      }
      expect(await preloadedCode(origin, "/below", "BELOW_CODE")).not.toContain("BELOW_CODE");
    }
  } finally {
    await rmSafe(dir);
  }
});

test("a file that Bloodjet loads by itself and the site imports too is one module, on the server and in the browser", async () => {
  const dir = mkSite({
    "api/hits.ts": `export const hits: string[] = [];\nexport const POST = () => new Response(String(hits.push("hit")));\n`,
    "First.tsx": `"use client";\nexport const shared = { text: "ONE_COPY" };\nexport default () => <b>{shared.text}</b>;\n`,
    "Second.tsx": `"use client";\nimport First, { shared } from "./First";\nexport default () => <i title={shared.text}><First /></i>;\n`,
    "site.tsx": `import First from "./First";
import Second from "./Second";
import { hits } from "./api/hits";
const render = () => <main><h1>Hits: {hits.length}</h1><First /><Second /></main>;
export default { visitor: null, pages: [{ path: "/", meta: { title: "t" }, render }] };
`,
  });
  try {
    await publish(dir);
    using server = await start(dir, 0);
    const headers = { "Sec-Fetch-Site": "same-origin" };
    expect(await (await fetch(new URL("/api/hits", server.url), { method: "POST", headers })).text()).toBe("1");
    expect(await (await fetch(server.url)).text()).toContain("<h1>Hits: 1</h1>");
    const scripts = scanFiles("dist/**/*.js", dir).map((name) => readFileSync(join(dir, name), "utf8"));
    expect(scripts.join("\n").split("ONE_COPY")).toHaveLength(2);
  } finally {
    await rmSafe(dir);
  }
});

test("a page switch names the components in the props of an island that starts at once, and a first page doesn't", async () => {
  const part = (label: string) => `"use client";\nexport default () => <b title="${label}">part</b>;`;
  const dir = mkSite({
    "Shell.tsx": `"use client";\nexport const hydrate = "load";\nexport default ({ children }) => <main>{children}</main>;`,
    "Inside.tsx": part("INSIDE_CODE"),
    "Other.tsx": part("OTHER_CODE"),
    "site.tsx": `import Shell from "./Shell";
import Inside from "./Inside";
import Other from "./Other";
const meta = { title: "t" };
const inside = <Shell><h1>Title</h1><Inside /></Shell>;
export default { navigation: true, visitor: null, pages: [
  { path: "/", meta, body: <h1>Home</h1> },
  { path: "/live", meta, render: () => inside },
  { path: "/titled", meta, render: () => ({ meta: { title: "Its own" }, body: inside }) },
  { path: "/other", meta, render: () => <Shell><Other /></Shell> },
] };
`,
  });
  try {
    await publish(dir, { json: true });
    using server = await start(dir, 0);
    // The second visit is made in a shorter way.
    for (const path of ["/live", "/live", "/titled", "/titled"]) {
      const onSwitch = await preloadedCode(server.url.origin, path, "INSIDE_CODE", { "X-Bloodjet-Nav": "1" });
      expect(onSwitch, path).toContain("INSIDE_CODE");
      expect(onSwitch, path).not.toContain("OTHER_CODE");
      expect(await preloadedCode(server.url.origin, path, "INSIDE_CODE"), path).not.toContain("INSIDE_CODE");
    }
  } finally {
    await rmSafe(dir);
  }
});

test.skipIf(skipIfNoChromium("late-page"))(
  "a client layout answers clicks before the code of the client page inside it has arrived",
  async () => {
    const dir = mkSite({
      "shared.ts": `import { createContext } from "preact";\nexport const Theme = createContext("none");\n`,
      "Layout.tsx": `"use client";
import { useId, useState } from "preact/hooks";
import { Theme } from "./shared";
export const loadPage = () => import("./Page");
export function Item({ children }: { children?: unknown }) { return <li class="item">{children as never}</li>; }
export default function Layout({ children }: { children?: unknown }) {
  const [theme, setTheme] = useState("light");
  const [open, setOpen] = useState(false);
  const before = useId();
  const items = [children].flat().filter((child) => (child as { type?: unknown } | null)?.type === Item).length;
  return <Theme.Provider value={theme}>
    <button id="theme" type="button" onClick={() => setTheme("dark")}>{theme}</button>
    <button id="menu" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>menu</button>
    <p id="ids" data-before={before}>{items} items</p>
    {children as never}
  </Theme.Provider>;
}
`,
      "Page.tsx": `"use client";
import { useContext, useId, useState } from "preact/hooks";
import { Theme } from "./shared";
import "./page.css";
export default function Page({ start }: { start: number }) {
  const theme = useContext(Theme);
  const [n, setN] = useState(start);
  const id = useId();
  return <main><h1>PAGE_CODE</h1><label for={id}>Name</label><input id={id} /><button id="count" type="button" onClick={() => setN(n + 1)}>{theme}:{n}</button></main>;
}
`,
      "page.css": "#count { color: rgb(1, 2, 3); }",
      "site.tsx": `import Layout, { Item } from "./Layout";
import Page from "./Page";
const meta = { title: "t" };
const Body = () => <Layout><Item>one</Item><Page start={1} /><Item>two</Item></Layout>;
export default { visitor: null, pages: [{ path: "/", meta, body: <Body /> }, { path: "/live", meta, render: () => <Body /> }] };
`,
    });
    const cli = join(repoRoot, "src/cli.ts");
    let release = Promise.withResolvers<void>();
    try {
      const built = Bun.spawnSync([process.execPath, cli, "build", "."], { cwd: dir, stderr: "pipe" });
      expect(built.exitCode, built.stderr.toString()).toBe(0);
      using site = await start(dir, 0);
      using slow = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          const { pathname } = new URL(request.url);
          const answer = await fetch(new URL(pathname, site.url));
          const body = await answer.text();
          if (pathname.endsWith(".js") && body.includes("PAGE_CODE")) await release.promise;
          return new Response(body, { headers: { "content-type": answer.headers.get("content-type")! } });
        },
      });
      await withChromium(async (tab) => {
        for (const path of ["/", "/live"]) {
          release = Promise.withResolvers<void>();
          await tab.goto(new URL(path, slow.url).href);
          await tab.eval(
            `window.kept = document.querySelector("#count"); window.html = document.querySelector("main").outerHTML`,
          );
          await tab.waitFor(
            `(document.querySelector("#menu").click(), document.querySelector("#menu").getAttribute("aria-expanded") === "true")`,
          );
          await tab.eval(`document.querySelector("#theme").click()`);
          await tab.waitFor(`document.querySelector("#theme").textContent === "dark"`);
          expect(await tab.eval(`document.querySelector("#ids").textContent`)).toBe("2 items");
          expect(await tab.eval(`document.querySelector("main").outerHTML === window.html`)).toBe(true);

          release.resolve();
          await tab.waitFor(`document.querySelector("#count").textContent === "dark:1"`);
          await tab.eval(`document.querySelector("#count").click()`);
          await tab.waitFor(`document.querySelector("#count").textContent === "dark:2"`);
          const after = (await tab.eval(`(() => {
            const input = document.querySelector("input");
            return {
              sameNode: document.querySelector("#count") === window.kept,
              labelled: document.querySelector("label").htmlFor === input.id,
              ownId: input.id !== document.querySelector("#ids").dataset.before,
              pages: document.querySelectorAll("main").length,
              order: [...document.querySelectorAll(".item, main")].map((node) => node.tagName).join(),
              color: getComputedStyle(document.querySelector("#count")).color,
            };
          })()`)) as Record<string, unknown>;
          expect(after, path).toEqual({
            sameNode: true,
            labelled: true,
            ownId: true,
            pages: 1,
            order: "LI,MAIN,LI",
            color: "rgb(1, 2, 3)",
          });
        }
      });
    } finally {
      release.resolve();
      await rmSafe(dir);
    }
  },
  30_000,
);

test.skipIf(skipIfNoChromium("left-page-is-freed"))(
  "a client layout that stays on screen does not keep the pages it has left in memory",
  async () => {
    const dir = mkSite({
      "App.tsx": `"use client";
import { createContext } from "preact";
import { useContext, useRef, useState } from "preact/hooks";
const Route = createContext({ page: "first", open: (_page: string) => {} });
function Title() {
  const [node, setNode] = useState<Element | null>(null);
  return <h1 ref={setNode}>{node ? "measured" : "new"}</h1>;
}
const title = <Title />;
function First() {
  const [node, setNode] = useState<Element | null>(null);
  return <main id="first" ref={setNode}>{title}<p>{node ? "ready" : "waiting"}</p></main>;
}
function Note() {
  const nodes = useRef<Element[]>([]);
  return <footer ref={(node) => { if (node) nodes.current.push(node); }}>note</footer>;
}
function Switch({ children }: { children?: unknown }) {
  const { page } = useContext(Route);
  return page === "first" ? children as never : <main id={page}>{page}</main>;
}
function Frame({ children }: { children?: unknown }) {
  const [clicks, setClicks] = useState(0);
  return <section><button id="frame" type="button" onClick={() => setClicks(clicks + 1)}>{clicks}</button><div>{children as never}</div></section>;
}
function Router({ children }: { children?: unknown }) {
  const [page, open] = useState("first");
  return <Route.Provider value={{ page, open }}>
    <button id="second" type="button" onClick={() => open("second")}>second</button>
    {children as never}
  </Route.Provider>;
}
export default function App() {
  return <Router><Frame><Switch><First /><Note /></Switch></Frame></Router>;
}
`,
      "site.tsx": `import App from "./App";
const meta = { title: "t" };
export default { visitor: null, pages: [{ path: "/", meta, body: <App /> }, { path: "/live", meta, render: () => <App /> }] };
`,
    });
    try {
      const built = Bun.spawnSync([process.execPath, join(repoRoot, "src/cli.ts"), "build", "."], {
        cwd: dir,
        stderr: "pipe",
      });
      expect(built.exitCode, built.stderr.toString()).toBe(0);
      using site = await start(dir, 0);
      await withChromium(async (tab) => {
        for (const path of ["/", "/live"]) {
          await tab.goto(new URL(path, site.url).href);
          await tab.waitFor(`document.querySelector("#first")?.textContent === "measuredready"`);
          await tab.eval(
            `window.left = ["#first", "h1", "footer"].map((at) => new WeakRef(document.querySelector(at))); 0`,
          );
          await tab.eval(`document.querySelector("#frame").click()`);
          await tab.waitFor(`document.querySelector("#frame").textContent === "1"`);
          await tab.eval(`document.querySelector("#second").click()`);
          await tab.waitFor(`document.querySelector("#second + section main").textContent === "second"`);

          let kept: unknown;
          for (let tries = 0; tries < 20 && kept !== 0; tries++) {
            await tab.collectGarbage();
            kept = await tab.eval("window.left.filter((node) => node.deref()).length");
          }
          expect(kept, path).toBe(0);
          await tab.eval(`document.querySelector("#frame").click()`);
          await tab.waitFor(`document.querySelector("#frame").textContent === "2"`);
        }
      });
    } finally {
      await rmSafe(dir);
    }
  },
  30_000,
);

test.skipIf(skipIfNoChromium("live-children-script-url"))(
  "a link a live page passes into an island never gets a script address, however often the island draws it",
  async () => {
    const dir = mkSite({
      "Toggle.tsx": `"use client";
import { useState } from "preact/hooks";
export default function Toggle({ children }: { children?: unknown }) {
  const [shown, setShown] = useState(true);
  return <section><button id="toggle" type="button" onClick={() => setShown(!shown)}>{shown ? "hide" : "show"}</button>{shown && (children as never)}</section>;
}
`,
      "site.tsx": `import Toggle from "./Toggle";
const meta = { title: "t" };
const Body = ({ url }: { url: string }) => <Toggle><a id="link" href={url} title="kept">link</a></Toggle>;
export default { visitor: null, pages: [{ path: "/", meta, render: ({ request }) => <Body url={new URL(request.url).searchParams.get("next") ?? "/"} /> }] };
`,
    });
    try {
      const built = Bun.spawnSync([process.execPath, join(repoRoot, "src/cli.ts"), "build", "."], {
        cwd: dir,
        stderr: "pipe",
      });
      expect(built.exitCode, built.stderr.toString()).toBe(0);
      using site = await start(dir, 0);
      await withChromium(async (tab) => {
        await tab.goto(new URL("/?next=javascript:window.ran=1", site.url).href);
        // A click before the island has started does nothing, so click until the link is gone.
        await tab.waitFor(`!document.querySelector("#link") || (document.querySelector("#toggle").click(), false)`);
        await tab.eval(`document.querySelector("#toggle").click()`);
        await tab.waitFor(`document.querySelector("#link")`);
        expect(await tab.eval(`document.querySelector("#link").title`)).toBe("kept");
        expect(await tab.eval(`document.querySelector("#link").getAttribute("href")`)).toBeNull();
      });
    } finally {
      await rmSafe(dir);
    }
  },
  30_000,
);

test.skipIf(skipIfNoChromium("early-input"))(
  "what a visitor does before the code of an island or of a page inside it runs counts once it does",
  async () => {
    const panel = (name: string, code: string) => `"use client";
import { useState } from "preact/hooks";
export default function ${name}({ id, children }: { id: string; children?: unknown }) {
  const [taps, setTaps] = useState(0);
  const [presses, setPresses] = useState(0);
  const [on, setOn] = useState(false);
  const [text, setText] = useState("");
  const [sent, setSent] = useState(0);
  return <section id={id} data-code="${code}">
    <button class="tap" type="button" onPointerDown={() => setPresses((n) => n + 1)} onClick={() => setTaps((n) => n + 1)}>tap</button>
    <button class="gone" type="button" onClick={() => setTaps((n) => n + 100)}>gone</button>
    <a class="link" href="#there" onClick={() => setTaps((n) => n + 1000)}>link</a>
    <input class="check" type="checkbox" checked={on} onChange={(event) => setOn(event.currentTarget.checked)} />
    <input class="text" value={text} onInput={(event) => setText(event.currentTarget.value)} />
    <form onSubmit={(event) => { event.preventDefault(); setSent((n) => n + 1); }}><button class="send">send</button></form>
    <output>{JSON.stringify({ taps, presses, on, text, sent })}</output>
    {children as never}
  </section>;
}
`;
    const cli = join(repoRoot, "src/cli.ts");
    for (const navigation of [false, true]) {
      const dir = mkSite({
        "Layout.tsx": panel("Layout", "LAYOUT_CODE"),
        "Page.tsx": panel("Page", "PAGE_CODE"),
        "site.tsx": `import Layout from "./Layout";
import Page from "./Page";
const meta = { title: "t" };
const Body = () => <Layout id="layout"><Page id="page" /></Layout>;
export default { navigation: ${navigation}, visitor: null, pages: [{ path: "/", meta, body: <Body /> }, { path: "/live", meta, render: () => <Body /> }] };
`,
      });
      let release = Promise.withResolvers<void>();
      try {
        const built = Bun.spawnSync([process.execPath, cli, "build", "."], { cwd: dir, stderr: "pipe" });
        expect(built.exitCode, built.stderr.toString()).toBe(0);
        using site = await start(dir, 0);
        using slow = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          async fetch(request) {
            const { pathname } = new URL(request.url);
            const answer = await fetch(new URL(pathname, site.url));
            const body = await answer.text();
            if (pathname.endsWith(".js") && /LAYOUT_CODE|PAGE_CODE/.test(body)) await release.promise;
            return new Response(body, { headers: { "content-type": answer.headers.get("content-type")! } });
          },
        });
        await withChromium(async (tab) => {
          for (const path of ["/", "/live"]) {
            for (const id of ["layout", "page"]) {
              release = Promise.withResolvers<void>();
              await tab.goto(new URL(`${path}?${id}`, slow.url).href);
              await tab.eval(`document.querySelector("#${id} > .tap").click()`);
              for (const action of [
                ".tap",
                "form > .send",
                "form > .send",
                ".tap",
                ".gone",
                ".link",
                ".check",
                ".text",
              ])
                await tab.tap(`#${id} > ${action}`);
              await tab.type("hello");
              await tab.eval(`document.querySelector("#${id} > .text").setSelectionRange(2, 2)`);
              await tab.eval(`document.querySelector("#${id} > .gone").style.display = "none"`);
              const state = `document.querySelector("#${id} > output").textContent`;
              expect(await tab.eval(state)).toBe('{"taps":0,"presses":0,"on":false,"text":"","sent":0}');

              release.resolve();
              await tab.waitFor(`${state} === '{"taps":2,"presses":2,"on":true,"text":"hello","sent":1}'`);
              await tab.type("!");
              await tab.waitFor(`${state} === '{"taps":2,"presses":2,"on":true,"text":"he!llo","sent":1}'`);
              expect(await tab.eval("location.hash")).toBe("#there");
              const other = id === "page" ? "layout" : "page";
              expect(await tab.eval(`document.querySelector("#${other} > output").textContent`)).toBe(
                '{"taps":0,"presses":0,"on":false,"text":"","sent":0}',
              );
              await tab.tap(`#${id} > .tap`);
              await tab.waitFor(`${state} === '{"taps":3,"presses":3,"on":true,"text":"he!llo","sent":1}'`);
            }
          }
        });
      } finally {
        release.resolve();
        await rmSafe(dir);
      }
    }
  },
  45_000,
);

test.skipIf(skipIfNoChromium("early-form"))(
  "a form that only its island can send never puts its fields in the address, and the visitor can send it again",
  async () => {
    const dir = mkSite({
      "SignIn.tsx": `"use client";
import { useEffect, useState } from "preact/hooks";
export const hydrate = "load";
export default function SignIn({ action }: { action?: string }) {
  const [sent, setSent] = useState("");
  const [isReady, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const send = (event) => { event.preventDefault(); setSent(sent + new FormData(event.currentTarget).get("password")); };
  const handler = { onSubmit: send };
  return <section data-code="SIGN_IN_CODE" data-ready={isReady}>
    <form id="sign-in" onSubmit={send}><input name="password" /><button>Sign in</button></form>
    <form data-method="post" method={undefined} action={action} onSubmit={send} />
    <form data-method="post" {...handler} />
    <form data-method="post" data-action="#" action="#" onSubmit={send} />
    <form data-method="post" data-action="" action="" onSubmit={send} />
    <form data-method="get" method="get" onSubmit={send} />
    <form data-action="/search" action="/search" onSubmit={send} />
    <form data-other />
    <output>{sent}</output>
  </section>;
}
`,
      "site.tsx": `import SignIn from "./SignIn";
const meta = { title: "t" };
export default { visitor: null, pages: [{ path: "/", meta, body: <SignIn /> }, { path: "/live", meta, render: () => <SignIn /> }] };
`,
    });
    try {
      await publish(dir, { json: true });
      for (const serve of [start, dev]) {
        await using site = await serve(dir, 0);
        let release = Promise.withResolvers<void>();
        using slow = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          async fetch(request) {
            const { pathname, search } = new URL(request.url);
            const answer = await fetch(new URL(pathname + search, site.url), {
              method: request.method,
              headers: { accept: request.headers.get("accept") ?? "" },
            });
            const body = await answer.text();
            if (pathname.endsWith(".js") && body.includes("SIGN_IN_CODE")) await release.promise;
            const headers = { "content-type": answer.headers.get("content-type") ?? "text/plain" };
            return new Response(body, { status: answer.status, headers });
          },
        });
        await withChromium(async (tab) => {
          for (const path of ["/", "/live"]) {
            release = Promise.withResolvers<void>();
            const url = new URL(path, slow.url).href;
            void tab.goto(url).catch(() => {});
            await tab.waitFor("document.querySelector('output')");
            expect(
              await tab.eval(`[...document.forms].slice(1).map((form) =>
                [form.getAttribute("method"), form.dataset.method ?? null, form.getAttribute("action"), form.dataset.action ?? null]
              ).every(([method, wanted, action, wantedAction]) => method === wanted && action === wantedAction)`),
            ).toBe(true);
            await tab.tap("#sign-in > input");
            await tab.type("hunter2");
            await tab.tap("#sign-in > button");
            await tab.waitFor("performance.getEntriesByType('navigation')[0].responseStatus === 405");
            expect(await tab.eval("location.href")).toBe(url);

            // The way back leads to the page with the form, which works once its code is there.
            release.resolve();
            await tab.waitFor("document.querySelector('a[href=\"\"]')");
            await tab.tap('a[href=""]');
            await tab.waitFor("document.querySelector('[data-ready=true]')");
            await tab.tap("#sign-in > input");
            await tab.type("hunter2");
            await tab.tap("#sign-in > button");
            await tab.waitFor("document.querySelector('output').textContent === 'hunter2'");
            expect(await tab.eval("location.href")).toBe(url);
            expect(await tab.eval(`document.querySelector("#sign-in").getAttribute("method")`)).toBe("post");
          }
        });
      }
    } finally {
      await rmSafe(dir);
    }
  },
  45_000,
);

test.skipIf(skipIfNoChromium("held-form"))(
  "a form kept until its island runs is sent the way its page expects, wherever the handler is",
  async () => {
    const dir = mkSite({
      "Forms.tsx": `"use client";
import { useState } from "preact/hooks";
export const hydrate = "idle";
export default function Forms() {
  const [sent, setSent] = useState([]);
  const note = (name) => (event) => { event.preventDefault(); setSent((all) => [...all, name]); };
  return <section data-code="FORMS_CODE">
    <form id="own" onSubmit={note("own")}><input name="password" value="hunter2" /><button>Send</button></form>
    <form id="button"><input name="password" value="hunter2" /><button onClick={note("button")}>Send</button></form>
    <div onSubmit={note("around")}><form id="around"><input name="password" value="hunter2" /><button>Send</button></form></div>
    <form id="hash" action="#top" onSubmit={note("hash")}><input name="password" value="hunter2" /><button>Send</button></form>
    <form id="get" onSubmit={note("get")}><input name="password" value="hunter2" /><button formMethod="get">Send</button></form>
    <form id="there" onSubmit={note("there")}><input name="password" value="hunter2" /><button formAction="/there">Send</button></form>
    <output>{sent.join()}</output>
  </section>;
}
`,
      "site.tsx": `import Forms from "./Forms";
export default { pages: [{ path: "/", meta: { title: "t" }, body: <Forms /> }] };
`,
    });
    let release = Promise.withResolvers<void>();
    try {
      await publish(dir, { json: true });
      using site = await start(dir, 0);
      using slow = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          const { pathname, search } = new URL(request.url);
          const answer = await fetch(new URL(pathname + search, site.url));
          const body = await answer.text();
          if (pathname.endsWith(".js") && body.includes("FORMS_CODE")) await release.promise;
          return new Response(body, { headers: { "content-type": answer.headers.get("content-type")! } });
        },
      });
      await withChromium(async (tab) => {
        for (const id of ["own", "button", "around", "hash", "get"]) {
          release = Promise.withResolvers<void>();
          await tab.goto(slow.url.href);
          await tab.tap(`#${id} > button`);
          await tab.tap(`#${id} > button`);
          release.resolve();
          await tab.waitFor("document.querySelector('output').textContent");
          await Bun.sleep(50);
          expect([
            await tab.eval("document.querySelector('output').textContent"),
            await tab.eval("location.href"),
          ]).toEqual([id, slow.url.href]);
        }
        // An address of its own needs no script. The form is a POST all the same.
        release = Promise.withResolvers<void>();
        await tab.goto(slow.url.href);
        await tab.tap("#there > button");
        await tab.waitFor("location.pathname === '/there'");
        expect(await tab.eval("location.search")).toBe("");
      });
    } finally {
      release.resolve();
      await rmSafe(dir);
    }
  },
  30_000,
);

test.skipIf(skipIfNoChromium("sleeping-island"))(
  "an island whose media query does not match sleeps, whatever the visitor does in it",
  async () => {
    const dir = mkSite({
      "Wide.tsx": `"use client";
import { useState } from "preact/hooks";
export const hydrate = "media:(min-width: 90000px)";
export default function Wide() {
  const [taps, setTaps] = useState(0);
  return <section data-code="WIDE_CODE">
    <button id="tap" type="button" onClick={() => setTaps((n) => n + 1)}>{taps}</button>
    <form onSubmit={(event) => event.preventDefault()}><input name="password" value="hunter2" /><button>Send</button></form>
  </section>;
}
`,
      "site.tsx": `import Wide from "./Wide";
export default { pages: [{ path: "/", meta: { title: "t" }, body: <Wide /> }] };
`,
    });
    try {
      await publish(dir, { json: true });
      using site = await start(dir, 0);
      const asked: string[] = [];
      using between = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          const { pathname, search } = new URL(request.url);
          const answer = await fetch(new URL(pathname + search, site.url));
          const body = await answer.text();
          asked.push(body.includes("WIDE_CODE") && pathname.endsWith(".js") ? "island" : request.method + pathname);
          return new Response(body, { headers: { "content-type": answer.headers.get("content-type")! } });
        },
      });
      await withChromium(async (tab) => {
        await tab.goto(between.url.href);
        await tab.tap("#tap");
        await tab.tap("form > button");
        await tab.waitFor("document.querySelector('[role=alert]:popover-open')");
        expect(await tab.eval("document.querySelector('#tap').textContent")).toBe("0");
        expect(await tab.eval("location.href")).toBe(between.url.href);
        expect(asked).toContain("GET/");
        expect(asked.filter((what) => what === "island" || what.startsWith("POST"))).toEqual([]);
      });
    } finally {
      await rmSafe(dir);
    }
  },
  20_000,
);

test.skipIf(skipIfNoChromium("effects-first"))(
  "the effects of a visitor's update do not wait behind timers that are due, and their errors reach the page",
  async () => {
    using elsewhere = Bun.serve({ port: 0, fetch: () => new Response("another site") });
    const dir = mkSite({
      "Load.tsx": `"use client";
import { useEffect, useState } from "preact/hooks";
export const hydrate = "load";
let timersRun = 0;
function addDueTimers() {
  timersRun = 0;
  for (let i = 0; i < 20; i++) setTimeout(() => timersRun++, 0);
  const end = performance.now() + 20;
  while (performance.now() < end);
}
export default function Load() {
  const [update, setUpdate] = useState("");
  const [before, setBefore] = useState({});
  useEffect(() => {
    if (update === "error") throw new Error("from an effect");
    if (update) setBefore((all) => ({ ...all, [update]: timersRun }));
  }, [update]);
  const start = (name) => { addDueTimers(); setUpdate(name); };
  return <section>
    <button id="press" onClick={() => start("press")}>press</button>
    <button id="later" onClick={() => setTimeout(() => start("later"), 50)}>later</button>
    <button id="error" onClick={() => start("error")}>error</button>
    <output>{JSON.stringify(before)}</output>
  </section>;
}
`,
      "site.tsx": `import Load from "./Load";
export default { pages: [{ path: "/", meta: { title: "t" }, body: <><Load /><iframe name="scheduler" src="${elsewhere.url.href}" /></> }] };
`,
    });
    try {
      await publish(dir, { json: true });
      using site = await start(dir, 0);
      await withChromium(async (tab) => {
        await tab.goto(site.url.href);
        const shown = "JSON.parse(document.querySelector('output').textContent)";
        await tab.tap("#press");
        await tab.waitFor(`${shown}.press !== undefined`);
        await tab.tap("#later");
        await tab.waitFor(`${shown}.later !== undefined`);
        // An update that no visitor asked for takes its turn.
        expect(await tab.eval(shown)).toEqual({ press: 0, later: 20 });

        await tab.eval("addEventListener('error', (event) => { window.caught = event.message; }), 0");
        await tab.tap("#error");
        await tab.waitFor("window.caught");
        expect(await tab.eval("window.caught")).toContain("from an effect");

        // In a browser without a scheduler, a frame of another site can have its name.
        await tab.goto(site.url.href);
        await tab.waitFor("frames.length === 1");
        expect(await tab.eval("delete window.scheduler && window.scheduler === frames[0]")).toBe(true);
        await tab.tap("#press");
        await tab.waitFor(`${shown}.press !== undefined`);
      });
    } finally {
      await rmSafe(dir);
    }
  },
  20_000,
);

describe('"use client" islands, build-time npm package detection, compound JSX children, and bundled deploy targets', () => {
  test.skipIf(skipIfNoChromium("use-client-chromium"))(
    "real Chromium: compound 'use client' with server JSX children + build-time npm detection (1 SSR render, conditional & transitive hooks) + 0 B static npm icons",
    async () => {
      const dir = mkSite({});
      rmSync(join(dir, "node_modules"));
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      for (const dep of ["preact", "preact-render-to-string", "@prefresh"]) {
        symlinkSync(join(repoRoot, "node_modules", dep), join(dir, "node_modules", dep));
      }
      symlinkSync(repoRoot, join(dir, "node_modules", "bloodjet"));

      // 1) Hook-calling npm package (no "use client"): counts SSR renders (must be 1, never probed twice!)
      mkdirSync(join(dir, "node_modules/fake-ui-pkg"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules/fake-ui-pkg/package.json"),
        JSON.stringify({ name: "fake-ui-pkg", type: "module", main: "./index.mjs" }),
      );
      writeFileSync(
        join(dir, "node_modules/fake-ui-pkg/index.mjs"),
        `import { createElement, useEffect, useState } from "react";
        export function HookBadge({ label }) {
          globalThis.__bjSsrCount = (globalThis.__bjSsrCount || 0) + 1;
          const [ready, setReady] = useState(false);
          const [clicks, setClicks] = useState(0);
          useEffect(() => { setReady(true); }, []);
          return createElement("button", {
            id: "pkg-btn",
            type: "button",
            "data-ready": String(ready),
            onClick: () => setClicks((c) => c + 1),
          }, label + ":" + clicks);
        }`,
      );

      // 2) Transitive-hook npm package (like @radix-ui/react-accordion -> @radix-ui/react-use-controllable-state)
      mkdirSync(join(dir, "node_modules/fake-hook-helper"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules/fake-hook-helper/package.json"),
        JSON.stringify({ name: "fake-hook-helper", type: "module", main: "./index.mjs" }),
      );
      writeFileSync(
        join(dir, "node_modules/fake-hook-helper/index.mjs"),
        `import { useState } from "react";
        export function useToggle(init) { return useState(init); }`,
      );
      mkdirSync(join(dir, "node_modules/fake-wrapper-pkg"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules/fake-wrapper-pkg/package.json"),
        JSON.stringify({ name: "fake-wrapper-pkg", type: "module", main: "./index.mjs" }),
      );
      writeFileSync(
        join(dir, "node_modules/fake-wrapper-pkg/index.mjs"),
        `import { createElement } from "react";
        import { useToggle } from "fake-hook-helper";
        export function TransitiveToggle({ initialOpen = false }) {
          const [open, setOpen] = useToggle(initialOpen);
          return createElement("button", { id: "trans-btn", type: "button", onClick: () => setOpen(!open) }, open ? "OPEN" : "CLOSED");
        }`,
      );

      // 3) Static hook-free npm icon package (like lucide-react) -> must stay 0 B JS!
      mkdirSync(join(dir, "node_modules/fake-icons-pkg"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules/fake-icons-pkg/package.json"),
        JSON.stringify({ name: "fake-icons-pkg", type: "module", main: "./index.mjs" }),
      );
      writeFileSync(
        join(dir, "node_modules/fake-icons-pkg/index.mjs"),
        `import { createElement, forwardRef } from "react";
        export const StarIcon = forwardRef((props, ref) =>
          createElement("svg", { ...props, ref, "data-icon": "star", width: 16, height: 16 }, createElement("circle", { cx: 8, cy: 8, r: 6 }))
        );`,
      );

      // Compound "use client" tabs + plain server-usable helper & constant
      writeFileSync(
        join(dir, "tabs.tsx"),
        `"use client";
        import { createContext } from "preact";
        import { useContext, useState } from "preact/hooks";
        export const TAB_PREFIX = "tab-";
        export function makeTabLabel(name: string) { return "[" + name.toUpperCase() + "]"; }
        const Ctx = createContext<{ active: string; set: (v: string) => void }>({ active: "a", set: () => {} });
        export function Tabs({ defaultValue, children }: { defaultValue: string; children?: unknown }) {
          const [active, set] = useState(defaultValue);
          return <Ctx.Provider value={{ active, set }}><div class="tabs">{children as never}</div></Ctx.Provider>;
        }
        export function TabButton({ value, children }: { value: string; children?: unknown }) {
          const { active, set } = useContext(Ctx);
          return <button id={TAB_PREFIX + value} type="button" aria-pressed={active === value} onClick={() => set(value)}>{children as never}</button>;
        }
        export function TabPanel({ value, children }: { value: string; children?: unknown }) {
          const { active } = useContext(Ctx);
          return active === value ? <div id={"panel-" + value}>{children as never}</div> : null;
        }
        export function UnusedModal() { return <div>UNUSED_MODAL_MARKER_7733</div>; }`,
      );
      writeFileSync(
        join(dir, "server-badge.tsx"),
        `export function ServerBadge({ text }: { text: string }) {
          return <span class="srv-badge" data-srv="1">{text} (SERVER_ONLY_EXPANDED)</span>;
        }`,
      );
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from "bloodjet";
        import { Tabs, TabButton, TabPanel, TAB_PREFIX, makeTabLabel } from "./tabs";
        import { ServerBadge } from "./server-badge";
        import { HookBadge } from "fake-ui-pkg";
        import { TransitiveToggle } from "fake-wrapper-pkg";
        import { StarIcon } from "fake-icons-pkg";
        export default {
          meta: { title: "UseClient", description: "Test" },
          pages: [
            {
              path: "/",
              meta: { title: "Interactive" },
              body: (
                <main>
                  <h1>{makeTabLabel("demo")} ({TAB_PREFIX})</h1>
                  <Tabs defaultValue="a">
                    <TabButton value="a">One</TabButton>
                    <TabButton value="b">Two</TabButton>
                    <TabPanel value="a"><ServerBadge text="Panel A" /></TabPanel>
                    <TabPanel value="b"><ServerBadge text="Panel B" /></TabPanel>
                  </Tabs>
                  <HookBadge label="Pkg" />
                  <TransitiveToggle />
                </main>
              ),
            },
            {
              path: "/icons/",
              meta: { title: "Icons" },
              body: <main><h1>{makeTabLabel("icons")}</h1><StarIcon /></main>,
            },
          ],
        } satisfies Site;`,
      );

      let srv: Awaited<ReturnType<typeof start>> | undefined;
      try {
        (globalThis as Record<string, unknown>).__bjSsrCount = 0;
        const files = await compile(dir);
        // Package component must have rendered EXACTLY ONCE during SSR (never probed twice!)
        expect((globalThis as Record<string, unknown>).__bjSsrCount).toBe(1);

        // Icons-only page using hook-free npm package + plain helper from "use client" file ships 0 B JS!
        const iconsHtml = await files.get("/icons/index.html")!.text();
        expect(iconsHtml).toContain("[ICONS]");
        expect(iconsHtml).toContain('data-icon="star"');
        expect(iconsHtml).not.toContain('type="module"');
        // UnusedModal & ServerBadge component code must NOT appear in any JS bundle!
        for (const [k, blob] of files) {
          if (k.endsWith(".js")) {
            const js = await blob.text();
            expect(js).not.toContain("UNUSED_MODAL_MARKER_7733");
            expect(js).not.toContain("SERVER_ONLY_EXPANDED");
          }
        }

        await publish(dir);
        srv = await start(dir, 0);
        const chrome = await launchChrome();
        const tab = await chrome.newTab();
        const ws = new WebSocket(tab.webSocketDebuggerUrl);
        await new Promise<void>((res, rej) => {
          ws.onopen = () => res();
          ws.onerror = rej;
        });
        let seq = 1;
        const cdp = (method: string, params: Record<string, unknown> = {}) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const id = seq++;
            const onMsg = (ev: MessageEvent) => {
              const msg = JSON.parse(String(ev.data)) as {
                id?: number;
                result?: Record<string, unknown>;
                error?: unknown;
              };
              if (msg.id !== id) return;
              ws.removeEventListener("message", onMsg);
              if (msg.error) reject(new Error(JSON.stringify(msg.error)));
              else resolve(msg.result ?? {});
            };
            ws.addEventListener("message", onMsg);
            ws.send(JSON.stringify({ id, method, params }));
          });
        const evalJs = async <T,>(expression: string): Promise<T> => {
          const r = (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
            result?: { value: T };
          };
          return r.result!.value;
        };
        try {
          await cdp("Page.enable");
          await cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
          for (let i = 0; i < 60; i++) {
            const ready = await evalJs<string>('document.getElementById("pkg-btn")?.getAttribute("data-ready") || ""');
            if (ready === "true") break;
            await Bun.sleep(50);
          }
          expect(await evalJs<string>('document.getElementById("pkg-btn")?.getAttribute("data-ready")')).toBe("true");
          expect(await evalJs<string>('document.getElementById("panel-a")?.textContent || ""')).toContain("Panel A");

          // Click Tab B (compound "use client" Context + revived server-expanded JSX children)
          await evalJs('document.getElementById("tab-b").click()');
          await Bun.sleep(60);
          expect(await evalJs<string>('document.getElementById("panel-b")?.textContent || ""')).toContain("Panel B");
          expect(await evalJs<boolean>('document.getElementById("panel-a") === null')).toBe(true);

          // Click direct hook-calling npm package button
          await evalJs('document.getElementById("pkg-btn").click()');
          await Bun.sleep(60);
          expect(await evalJs<string>('document.getElementById("pkg-btn")?.textContent || ""')).toBe("Pkg:1");

          // Click transitive hook-calling npm package button
          await evalJs('document.getElementById("trans-btn").click()');
          await Bun.sleep(60);
          expect(await evalJs<string>('document.getElementById("trans-btn")?.textContent || ""')).toBe("OPEN");
        } finally {
          ws.close();
          await chrome.close();
        }
      } finally {
        delete (globalThis as Record<string, unknown>).__bjSsrCount;
        srv?.stop(true);
        await rmSafe(dir);
      }
    },
    45_000,
  );

  test("docker and binary bundled targets serve live pages with 'use client' islands cleanly from any cwd", async () => {
    const dir = mkSite({
      "counter.tsx": `"use client";
        import { useState } from "preact/hooks";
        export function LiveCounter({ start }: { start: number }) {
          const [n, setN] = useState(start);
          return <button type="button" onClick={() => setN(n + 1)}>Live:{n}</button>;
        }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import { LiveCounter } from "./counter";
        export default {
          meta: { title: "Bundled" },
          visitor: null, pages: [{
            path: "/",
            render: ({ searchParams }) => <main><h1>Live</h1><LiveCounter start={Number(searchParams.n ?? 7)} /></main>,
          }],
        } satisfies Site;`,
    });
    const runDir = mkdtempSync(join(tmpdir(), "bj-uc-run-"));
    const procs: ReturnType<typeof Bun.spawn>[] = [];
    try {
      await publish(dir, { target: "docker", json: true });
      const dockerServer = join(dir, ".bloodjet/docker/server.js");
      const dPort = 4900 + Math.floor(Math.random() * 400);
      const dProc = Bun.spawn([process.execPath, dockerServer], {
        cwd: runDir,
        env: { ...process.env, PORT: String(dPort), HOST: "127.0.0.1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      procs.push(dProc);
      let dHtml = "";
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${dPort}/?n=12`);
          if (r.ok) {
            dHtml = await r.text();
            break;
          }
        } catch {}
        await Bun.sleep(100);
      }
      expect(dHtml).toContain("Live:12");
      expect(dHtml).toContain("<!--$i:");
      const dJs = /src="(\/_bloodjet\/[^"]+\.js)"/.exec(dHtml)?.[1];
      expect(dJs).toBeTruthy();
      expect((await fetch(`http://127.0.0.1:${dPort}${dJs}`)).status).toBe(200);
      dProc.kill();

      const binPath = join(dir, "dist-bin/app");
      await publish(dir, { target: "binary", outfile: binPath, json: true });
      const bPort = dPort + 1;
      const bProc = Bun.spawn([binPath], {
        cwd: runDir,
        env: { ...process.env, PORT: String(bPort), HOST: "127.0.0.1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      procs.push(bProc);
      let bHtml = "";
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${bPort}/?n=42`);
          if (r.ok) {
            bHtml = await r.text();
            break;
          }
        } catch {}
        await Bun.sleep(100);
      }
      expect(bHtml).toContain("Live:42");
      expect(bHtml).toContain("<!--$i:");
      const bJs = /src="(\/_bloodjet\/[^"]+\.js)"/.exec(bHtml)?.[1];
      expect(bJs).toBeTruthy();
      expect((await fetch(`http://127.0.0.1:${bPort}${bJs}`)).status).toBe(200);
      bProc.kill();
    } finally {
      for (const p of procs)
        try {
          p.kill();
        } catch {}
      await rmSafe(runDir);
      await rmSafe(dir);
    }
  }, 60_000);

  test('export const hydrate ("load", "idle", "only" + Fallback, "media:...") and invalid hydrate error in check & TS', async () => {
    const dir = mkSite({
      "only-box.tsx": `"use client";
        import type { Hydration } from "bloodjet";
        export const hydrate: Hydration = "only";
        export function Fallback({ label }: { label: string }) {
          return <span id="only-fb">loading:{label}</span>;
        }
        export default function OnlyBox({ label }: { label: string }) {
          return <div id="only-live">{label}</div>;
        }`,
      "media-box.tsx": `"use client";
        import type { Hydration } from "bloodjet";
        export const hydrate: Hydration = "media:(min-width: 768px)";
        export default function MediaBox() { return <p>wide</p>; }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import OnlyBox from "./only-box";
        import MediaBox from "./media-box";
        export default {
          origin: "https://example.com",
          meta: { title: "Modes", description: "Hydration modes" },
          pages: [{ path: "/", meta: { title: "Modes", description: "Modes" }, body: <main><h1>Modes</h1><OnlyBox label="chart" /><MediaBox /></main> }],
        } satisfies Site;`,
    });
    try {
      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();
      expect(html).toContain('<span id="only-fb">loading:chart</span>');
      expect(html).not.toContain('id="only-live"');
      let hasMedia = false;
      for (const [k, blob] of files) {
        if (k.endsWith(".js") && (await blob.text()).includes("(min-width: 768px)")) hasMedia = true;
      }
      expect(hasMedia).toBe(true);
    } finally {
      await rmSafe(dir);
    }

    // Invalid hydrate value -> bloodjet check error naming the file AND TypeScript error when typed as Hydration
    const bad = mkSite({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "esnext",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          jsxImportSource: "preact",
          noEmit: true,
          skipLibCheck: true,
          strict: true,
          types: ["bun"],
          paths: { bloodjet: [`${repoRoot}/src/index.tsx`] },
        },
        include: ["site.tsx", "bad-mode.tsx", "bad-typed.tsx"],
      }),
      "bad-mode.tsx": `"use client";
        import type { Hydration } from "bloodjet";
        export const hydrate: Hydration = "eager" as unknown as Hydration;
        export default function BadMode() { return <button type="button">x</button>; }`,
      "bad-typed.tsx": `"use client";
        import type { Hydration } from "bloodjet";
        export const hydrate: Hydration = "eager";
        export default function BadTyped() { return <button type="button">x</button>; }`,
      "site.tsx": `import type { Site } from "bloodjet";
        export default {
          origin: "https://example.com",
          meta: { title: "Bad", description: "Bad" },
          pages: [{ path: "/", meta: { title: "Bad", description: "Bad" }, body: <main><h1>Bad</h1></main> }],
        } satisfies Site;`,
    });
    try {
      // Importing a "use client" file with an invalid hydrate value fails loudly at build time naming the file & valid values
      await writeFileSync(
        join(bad, "site.tsx"),
        `import type { Site } from "bloodjet";
        import BadTyped from "./bad-typed";
        export default { pages: [{ path: "/", meta: { title: "Bad" }, body: <BadTyped /> }] } satisfies Site;`,
      );
      await expect(compile(bad)).rejects.toThrow(/Invalid export const hydrate.*bad-typed\.tsx.*visible/);
      // TypeScript also rejects invalid Hydration literal
      const tc = typeCheck(bad, "--no-script");
      const tcOut = tc.stdout.toString() + tc.stderr.toString();
      expect(tcOut).toContain("bad-typed.tsx");
    } finally {
      await rmSafe(bad);
    }
  });

  test("Security: single-pass $t codec blocks forged $v and $t:V payloads across server HTML, load/visible/only modes, Map/array nesting, and dev refresh", async () => {
    const forgedV = JSON.parse(
      '{"$v":["div",{"dangerouslySetInnerHTML":{"__html":"<img src=x onerror=window.__xss=1>"}}]}',
    );
    const forgedT = JSON.parse(
      '{"$t":"V","v":["div",{"dangerouslySetInnerHTML":{"__html":"<img src=x onerror=window.__xss=2>"}}]}',
    );
    const forgedO = JSON.parse(
      '{"$t":"O","v":{"$t":"V","v":["div",{"dangerouslySetInnerHTML":{"__html":"<img src=x onerror=window.__xss=3>"}}]}}',
    );

    // 1. Direct codec check (unit): genuine VNode revives, all forged payloads stay plain data even inside arrays & Map.
    const { data } = encodeProps(
      {
        children: <b>real</b>,
        forgedV,
        forgedT,
        forgedO,
        arr: [forgedV, forgedT],
        map: new Map<string, unknown>([
          ["v", forgedV],
          ["t", forgedT],
          ["o", forgedO],
        ]),
      },
      "test.tsx",
      () => null,
    );
    const decoded = decodeProps(data);
    expect(isValidElement(decoded.children)).toBe(true);
    expect(isValidElement(decoded.forgedV)).toBe(false);
    expect(isValidElement(decoded.forgedT)).toBe(false);
    expect(isValidElement(decoded.forgedO)).toBe(false);
    expect(decoded.forgedV).toEqual(forgedV);
    expect(decoded.forgedT).toEqual(forgedT);
    expect(decoded.forgedO).toEqual(forgedO);
    const arr = decoded.arr as unknown[];
    expect(isValidElement(arr[0])).toBe(false);
    expect(isValidElement(arr[1])).toBe(false);
    expect(arr[1]).toEqual(forgedT);
    const mp = decoded.map as Map<string, unknown>;
    expect(mp instanceof Map).toBe(true);
    expect(isValidElement(mp.get("v"))).toBe(false);
    expect(isValidElement(mp.get("t"))).toBe(false);
    expect(isValidElement(mp.get("o"))).toBe(false);
    expect(mp.get("t")).toEqual(forgedT);
    // Repeated reviveProps on the same raw JSON object stays safe (non-mutating).
    const rawObj = JSON.parse(data);
    const r1 = reviveProps(rawObj);
    const r2 = reviveProps(rawObj);
    expect(isValidElement(r1.forgedT)).toBe(false);
    expect(isValidElement(r2.forgedT)).toBe(false);
    expect(r2.forgedT).toEqual(forgedT);

    // 2. Real Chromium E2E across server HTML, load, visible (lazy), only (+ Fallback), and dev Fast Refresh!
    const dir = mkSite({
      "load-box.tsx": `"use client";
        import { useState } from "preact/hooks";
        import type { ComponentChildren } from "preact";
        export const hydrate = "load";
        export default function LoadBox({ children, v, t, arr, map }: {
          children?: ComponentChildren;
          v: unknown;
          t: unknown;
          arr: unknown[];
          map: Map<string, unknown>;
        }) {
          const [clicks, setClicks] = useState(0);
          return (
            <section id="load-box">
              <div id="load-children">{children}</div>
              <pre id="load-v">{JSON.stringify(v)}</pre>
              <pre id="load-t">{JSON.stringify(t)}</pre>
              <pre id="load-arr">{JSON.stringify(arr)}</pre>
              <pre id="load-map">{JSON.stringify(map.get("t"))}</pre>
              <button id="load-btn" type="button" onClick={() => setClicks((c) => c + 1)}>v1:{clicks}</button>
            </section>
          );
        }`,
      "vis-box.tsx": `"use client";
        import { useState } from "preact/hooks";
        import type { ComponentChildren } from "preact";
        export const hydrate = "visible";
        export default function VisBox({ children, v, t, map }: {
          children?: ComponentChildren;
          v: unknown;
          t: unknown;
          map: Map<string, unknown>;
        }) {
          const [ok, setOk] = useState(false);
          return (
            <section id="vis-box">
              <div id="vis-children">{children}</div>
              <pre id="vis-v">{JSON.stringify(v)}</pre>
              <pre id="vis-t">{JSON.stringify(t)}</pre>
              <pre id="vis-map">{JSON.stringify(map.get("v"))}</pre>
              <button id="vis-btn" type="button" onClick={() => setOk(true)}>{ok ? "HYDRATED" : "IDLE"}</button>
            </section>
          );
        }`,
      "only-box.tsx": `"use client";
        import type { ComponentChildren } from "preact";
        export const hydrate = "only";
        export function Fallback() { return <span id="only-fb">waiting</span>; }
        export default function OnlyBox({ children, v, t }: {
          children?: ComponentChildren;
          v: unknown;
          t: unknown;
        }) {
          return (
            <section id="only-box">
              <div id="only-children">{children}</div>
              <pre id="only-v">{JSON.stringify(v)}</pre>
              <pre id="only-t">{JSON.stringify(t)}</pre>
            </section>
          );
        }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import LoadBox from "./load-box";
        import VisBox from "./vis-box";
        import OnlyBox from "./only-box";
        const fv = JSON.parse('{"$v":["div",{"dangerouslySetInnerHTML":{"__html":"<img src=x onerror=window.__xss=1>"}}]}');
        const ft = JSON.parse('{"$t":"V","v":["div",{"dangerouslySetInnerHTML":{"__html":"<img src=x onerror=window.__xss=2>"}}]}');
        export default {
          origin: "https://example.com",
          meta: { title: "XSS Guard", description: "XSS Guard" },
          pages: [{
            path: "/",
            meta: { title: "XSS Guard", description: "XSS Guard" },
            body: (
              <main>
                <h1>XSS Guard</h1>
                <LoadBox v={fv} t={ft} arr={[fv, ft]} map={new Map([["t", ft]])}><b id="real-load">ok-load</b></LoadBox>
                <div style={{ height: "1400px" }} />
                <VisBox v={fv} t={ft} map={new Map([["v", fv]])}><em id="real-vis">ok-vis</em></VisBox>
                <OnlyBox v={fv} t={ft}><i id="real-only">ok-only</i></OnlyBox>
              </main>
            ),
          }],
        } satisfies Site;`,
    });
    try {
      await publish(dir);
      const ssrHtml = await Bun.file(join(dir, "dist/index.html")).text();
      // Server HTML must never contain unescaped injected <img> tags!
      expect(ssrHtml).not.toContain("<img src=x");
      expect(ssrHtml).toContain('<b id="real-load">ok-load</b>');
      expect(ssrHtml).toContain('<em id="real-vis">ok-vis</em>');
      expect(ssrHtml).toContain('<span id="only-fb">waiting</span>');

      using prod = await start(dir, 0);
      await withChromium(async (page) => {
        await page.goto(prod.url.href);
        await page.waitFor("!!document.querySelector('#only-box') && document.querySelector('#load-btn') !== null");
        await page.eval("document.querySelector('#load-btn').click()");
        await page.waitFor("document.querySelector('#load-btn')?.textContent === 'v1:1'");
        // Scroll lazy visible island into view and verify hydration + zero XSS!
        await page.eval("document.querySelector('#vis-box').scrollIntoView()");
        await page.waitFor(
          "(() => { const b = document.querySelector('#vis-btn'); b && b.click(); return b?.textContent === 'HYDRATED'; })()",
        );
        const state = (await page.eval(`({
          xss: window.__xss ?? null,
          imgs: document.querySelectorAll("img").length,
          loadReal: document.querySelector("#real-load")?.textContent,
          visReal: document.querySelector("#real-vis")?.textContent,
          onlyReal: document.querySelector("#real-only")?.textContent,
          loadT: document.querySelector("#load-t")?.textContent,
          loadMap: document.querySelector("#load-map")?.textContent,
          visMap: document.querySelector("#vis-map")?.textContent,
          onlyT: document.querySelector("#only-t")?.textContent,
        })`)) as Record<string, unknown>;
        expect(state.xss).toBeNull();
        expect(state.imgs).toBe(0);
        expect(state.loadReal).toBe("ok-load");
        expect(state.visReal).toBe("ok-vis");
        expect(state.onlyReal).toBe("ok-only");
        expect(String(state.loadT)).toContain('"$t":"V"');
        expect(String(state.loadMap)).toContain('"$t":"V"');
        expect(String(state.visMap)).toContain('"$v"');
        expect(String(state.onlyT)).toContain('"$t":"V"');
      });

      // Dev server + Fast Refresh edit with the same hostile payloads!
      using devSrv = dev(dir, 0);
      await withChromium(async (page) => {
        await page.goto(devSrv.url.href);
        await page.waitFor("!!document.querySelector('#only-box') && !!document.querySelector('#load-btn')");
        await page.eval("document.querySelector('#load-btn').click()");
        await page.waitFor("document.querySelector('#load-btn')?.textContent === 'v1:1'");
        // Trigger a live Fast Refresh edit on load-box.tsx
        const lbPath = join(dir, "load-box.tsx");
        writeFileSync(lbPath, readFileSync(lbPath, "utf8").replace("v1:{clicks}", "v2:{clicks}"));
        await page.waitFor("document.querySelector('#load-btn')?.textContent === 'v2:1'");
        const devState = (await page.eval(`({
          xss: window.__xss ?? null,
          imgs: document.querySelectorAll("img").length,
          loadT: document.querySelector("#load-t")?.textContent,
          loadReal: document.querySelector("#real-load")?.textContent,
        })`)) as Record<string, unknown>;
        expect(devState.xss).toBeNull();
        expect(devState.imgs).toBe(0);
        expect(String(devState.loadT)).toContain('"$t":"V"');
        expect(devState.loadReal).toBe("ok-load");
      });
    } finally {
      await rmSafe(dir);
    }
  }, 45_000);

  test("server component expansion inside client children: useContext, useId (1x SSR match), async error, throwing component & ErrorBoundary, plus export * comments", async () => {
    // 1. useContext + useId + real export * + comment/string decoys
    const uidRunsKey = "__bjUseIdRuns_" + Date.now();
    const dir = mkSite({
      "ctx.ts": `import { createContext } from "preact"; export const ThemeCtx = createContext("default-theme");`,
      "sub-client.tsx": `"use client";
        import { useState } from "preact/hooks";
        export const hydrate = "load";
        export function StarBtn() {
          const [n, setN] = useState(0);
          return <button id="star-btn" type="button" onClick={() => setN((v) => v + 1)}>star:{n}</button>;
        }`,
      "shell.tsx": `"use client";
        // decoy comment: export * from "./nope"; enhance(import.meta, Shell, "./x.ts");
        import type { ComponentChildren } from "preact";
        export const hydrate = "load";
        export const decoy = \`\nexport * from "./nope";\nenhance(import.meta, x)\n\`;
        export * from "./sub-client";
        export default function Shell({ children }: { children?: ComponentChildren }) {
          return <div id="shell">{children}</div>;
        }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import { ErrorBoundary } from "bloodjet";
        import { useContext, useId } from "preact/hooks";
        import { ThemeCtx } from "./ctx";
        import Shell, { StarBtn } from "./shell";

        function ServerCtxBadge() {
          const theme = useContext(ThemeCtx);
          return <span id="ctx-val">{theme}</span>;
        }
        function ServerIdField() {
          (globalThis as Record<string, number>)[${JSON.stringify(uidRunsKey)}] =
            ((globalThis as Record<string, number>)[${JSON.stringify(uidRunsKey)}] ?? 0) + 1;
          const id = useId();
          return <label id="uid-label" for={id}>field:{id}</label>;
        }
        function BoomChild() {
          throw new Error("boom-inside-client-children");
        }
        export default {
          origin: "https://example.com",
          meta: { title: "Expand", description: "Expand" },
          visitor: null, pages: [{
            path: "/",
            meta: { title: "Expand", description: "Expand" },
            body: (
              <main>
                <h1>Expand</h1>
                <ThemeCtx.Provider value="ocean">
                  <Shell>
                    <ServerCtxBadge />
                    <ThemeCtx.Provider value="nested-coral">
                      <span id="nested-ctx"><ServerCtxBadge /></span>
                    </ThemeCtx.Provider>
                    <ServerIdField />
                    <StarBtn />
                  </Shell>
                </ThemeCtx.Provider>
              </main>
            ),
          }, {
            path: "/boom/",
            meta: { title: "Boom", description: "Boom" },
            render: () => (
              <ErrorBoundary fallback={<p id="eb-caught">caught-boom</p>}>
                <Shell><BoomChild /></Shell>
              </ErrorBoundary>
            ),
          }],
        } satisfies Site;`,
    });
    try {
      await publish(dir);
      const html = await Bun.file(join(dir, "dist/index.html")).text();
      expect(html).toContain('<span id="ctx-val">ocean</span>');
      expect(html).toContain('<span id="nested-ctx"><span id="ctx-val">nested-coral</span></span>');
      // ServerIdField ran ONCE during SSR (never double-rendered!)
      expect((globalThis as unknown as Record<string, number>)[uidRunsKey]).toBe(1);
      const ssrFor = html.match(/id="uid-label"[^>]*for="([^"]+)"/)?.[1];
      expect(ssrFor).toBeTruthy();

      using srv = await start(dir, 0);
      expect(await (await fetch(new URL("/boom/", srv.url))).text()).toContain('<p id="eb-caught">caught-boom</p>');
      await withChromium(async (page) => {
        await page.goto(srv.url.href);
        await page.waitFor("!!document.querySelector('#star-btn')");
        await page.eval("document.querySelector('#star-btn').click()");
        await page.waitFor("document.querySelector('#star-btn')?.textContent === 'star:1'");
        const clientFor = await page.eval("document.querySelector('#uid-label')?.getAttribute('for')");
        expect(clientFor).toBe(ssrFor);
        expect(await page.eval("document.querySelector('#ctx-val')?.textContent")).toBe("ocean");
        expect(await page.eval("document.querySelector('#nested-ctx')?.textContent")).toBe("nested-coral");
      });
    } finally {
      delete (globalThis as unknown as Record<string, unknown>)[uidRunsKey];
      await rmSafe(dir);
    }

    // 2. Async server component inside client children -> clear error naming component & fix
    const asyncDir = mkSite({
      "shell.tsx": `"use client";
        import type { ComponentChildren } from "preact";
        export default function Shell({ children }: { children?: ComponentChildren }) { return <div>{children}</div>; }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import Shell from "./shell";
        async function AsyncUserCard() { return <p>async</p>; }
        export default {
          pages: [{ path: "/", meta: { title: "A" }, body: <Shell><AsyncUserCard /></Shell> }],
        } satisfies Site;`,
    });
    try {
      await expect(compile(asyncDir)).rejects.toThrow(/Async server component <AsyncUserCard>.*Await its data/);
    } finally {
      await rmSafe(asyncDir);
    }

    // 3. Uncaught throwing server component inside client children -> surfaces the real error
    const throwDir = mkSite({
      "shell.tsx": `"use client";
        import type { ComponentChildren } from "preact";
        export default function Shell({ children }: { children?: ComponentChildren }) { return <div>{children}</div>; }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import Shell from "./shell";
        function BrokenChild() { throw new Error("broken-child-failure"); }
        export default {
          pages: [{ path: "/", meta: { title: "T" }, body: <Shell><BrokenChild /></Shell> }],
        } satisfies Site;`,
    });
    try {
      await expect(compile(throwDir)).rejects.toThrow(/broken-child-failure/);
    } finally {
      await rmSafe(throwDir);
    }
  }, 45_000);

  test("live pages, Defer, and soft-nav resolve client VNode children by stable key (never positional index)", async () => {
    const dir = mkSite({
      "a.tsx": `"use client";
        import { useEffect, useState } from "preact/hooks";
        export const hydrate = "load";
        export default function CompA({ label = "A" }: { label?: string }) {
          const [n, s] = useState(0);
          const [h, setH] = useState(false);
          useEffect(() => { setH(true); }, []);
          return <button id="btn-a" data-h={h ? "1" : "0"} type="button" onClick={() => s((v) => v + 1)}>{label}:{n}</button>;
        }`,
      "b.tsx": `"use client";
        import { useEffect, useState } from "preact/hooks";
        export const hydrate = "load";
        export default function CompB({ label = "B" }: { label?: string }) {
          const [n, s] = useState(0);
          const [h, setH] = useState(false);
          useEffect(() => { setH(true); }, []);
          return <button id="btn-b" data-h={h ? "1" : "0"} type="button" onClick={() => s((v) => v + 1)}>{label}:{n}</button>;
        }`,
      "box.tsx": `"use client";
        import type { ComponentChildren } from "preact";
        export const hydrate = "load";
        export default function Box({ children }: { children?: ComponentChildren }) {
          return <section id="box">{children}</section>;
        }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import { Defer } from "bloodjet";
        import Box from "./box";
        import CompA from "./a";
        import CompB from "./b";
        export default {
          origin: "https://example.com",
          navigation: true,
          meta: { title: "StableKeys", description: "StableKeys" },
          visitor: null, pages: [
            {
              path: "/",
              meta: { title: "Live", description: "Live" },
              body: <main><h1>Live</h1><Box><CompA /></Box></main>,
              render: ({ request }) => {
                const mode = new URL(request.url).searchParams.get("mode");
                if (mode === "b") return <main><h1>Live</h1><Box><CompB label="ONLY-B" /></Box></main>;
                if (mode === "ba") return <main><h1>Live</h1><Box><CompB label="FIRST-B" /><CompA label="SECOND-A" /></Box></main>;
                return <main><h1>Live</h1><Box><CompA /></Box></main>;
              },
            },
            {
              path: "/empty-shell/",
              meta: { title: "EmptyShell", description: "EmptyShell" },
              body: <main><h1>Empty</h1><Box>static-placeholder</Box></main>,
              render: () => <main><h1>Empty</h1><Box><CompB label="FROM-EMPTY" /></Box></main>,
            },
            {
              path: "/defer/",
              meta: { title: "Defer", description: "Defer" },
              render: () => (
                <main>
                  <h1>Defer</h1>
                  <Defer fallback={<p>loading</p>}>{async () => <Box><CompB label="DEFER-B" /></Box>}</Defer>
                </main>
              ),
            },
            {
              path: "/nav-a/",
              meta: { title: "NavA", description: "NavA" },
              body: <main><h1>NavA</h1><a id="to-b" href="/nav-b/">Go B</a><Box><CompA label="NAV-A" /></Box></main>,
            },
            {
              path: "/nav-b/",
              meta: { title: "NavB", description: "NavB" },
              body: <main><h1>NavB</h1><Box><CompB label="NAV-B" /></Box></main>,
            },
          ],
        } satisfies Site;`,
    });
    try {
      await publish(dir);
      using srv = await start(dir, 0);
      await withChromium(async (page) => {
        // 1. Build saw CompA; request renders ONLY CompB -> must hydrate as CompB (never CompA!)
        await page.goto(new URL("/?mode=b", srv.url).href);
        await page.waitFor(
          "document.querySelector('#btn-b')?.textContent === 'ONLY-B:0' && document.querySelector('#btn-b')?.dataset.h === '1'",
        );
        await page.eval("document.querySelector('#btn-b').click()");
        await page.waitFor("document.querySelector('#btn-b')?.textContent === 'ONLY-B:1'");
        expect(await page.eval("document.querySelector('#btn-a')")).toBeNull();

        // 2. Request renders CompB then CompA (reversed from build!) -> both hydrate as the right component
        await page.goto(new URL("/?mode=ba", srv.url).href);
        await page.waitFor(
          "document.querySelector('#btn-b')?.textContent === 'FIRST-B:0' && document.querySelector('#btn-b')?.dataset.h === '1' && document.querySelector('#btn-a')?.textContent === 'SECOND-A:0' && document.querySelector('#btn-a')?.dataset.h === '1'",
        );
        await page.eval("document.querySelector('#btn-b').click(); document.querySelector('#btn-a').click();");
        await page.waitFor(
          "document.querySelector('#btn-b')?.textContent === 'FIRST-B:1' && document.querySelector('#btn-a')?.textContent === 'SECOND-A:1'",
        );

        // 3. Build saw plain text (no VNodes at all); live request renders CompB -> lazy props chunk loads CompB!
        await page.goto(new URL("/empty-shell/", srv.url).href);
        await page.waitFor(
          "document.querySelector('#btn-b')?.textContent === 'FROM-EMPTY:0' && document.querySelector('#btn-b')?.dataset.h === '1'",
        );
        await page.eval("document.querySelector('#btn-b').click()");
        await page.waitFor("document.querySelector('#btn-b')?.textContent === 'FROM-EMPTY:1'");

        // 4. <Defer> streaming a Box with CompB -> hydrates cleanly!
        await page.goto(new URL("/defer/", srv.url).href);
        await page.waitFor(
          "document.querySelector('#btn-b')?.textContent === 'DEFER-B:0' && document.querySelector('#btn-b')?.dataset.h === '1'",
        );
        await page.eval("document.querySelector('#btn-b').click()");
        await page.waitFor("document.querySelector('#btn-b')?.textContent === 'DEFER-B:1'");

        // 5. Soft navigation from /nav-a/ (Box<CompA>) to /nav-b/ (Box<CompB>)!
        await page.goto(new URL("/nav-a/", srv.url).href);
        await page.waitFor(
          "document.querySelector('#btn-a')?.textContent === 'NAV-A:0' && document.querySelector('#btn-a')?.dataset.h === '1'",
        );
        await page.eval("document.querySelector('#to-b').click()");
        await page.waitFor(
          "document.querySelector('#btn-b')?.textContent === 'NAV-B:0' && document.querySelector('#btn-b')?.dataset.h === '1'",
        );
        await page.eval("document.querySelector('#btn-b').click()");
        await page.waitFor("document.querySelector('#btn-b')?.textContent === 'NAV-B:1'");
      });
    } finally {
      await rmSafe(dir);
    }
  }, 45_000);

  test('a "use client" file can export * plain components: they hydrate from server and client importers alike', async () => {
    const counter = (name: string, id: string) =>
      `import { useState } from "preact/hooks";
       export function ${name}() {
         const [n, setN] = useState(0);
         return <button id="${id}" type="button" onClick={() => setN(n + 1)}>${id}:{n}</button>;
       }`;
    const dir = mkSite({
      "ui/deep.tsx": counter("Deep", "deep"),
      "ui/lazy.tsx": `"use client";\nexport const hydrate = "only";\n${counter("Lazy", "lazy")}`,
      "ui/index.ts": `export * from "./deep"; export * from "./lazy"; export { Named } from "./named"; export const Unit = "ms";`,
      "ui/named.tsx": counter("Named", "named"),
      "ui/client.ts": `"use client";\nexport const hydrate = "load";\nexport * from "./index";`,
      "panel.tsx": `"use client";
        import { Named, Unit } from "./ui/client";
        export const hydrate = "load";
        export default function Panel() { return <section id="panel"><Named />{Unit}</section>; }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import { Deep, Lazy } from "./ui/client";
        import Panel from "./panel";
        export default {
          pages: [{ path: "/", meta: { title: "Star" }, body: <main><Deep /><Lazy /><Panel /></main> }],
        } satisfies Site;`,
    });
    try {
      await publish(dir);
      using srv = await start(dir, 0);
      const html = await (await fetch(srv.url)).text();
      expect(html).toContain("deep:");
      expect(html).not.toContain("lazy:");
      await withChromium(async (page) => {
        await page.goto(srv.url.href);
        for (const id of ["deep", "named", "lazy"]) {
          await page.waitFor(`document.querySelector('#${id}')?.textContent === '${id}:0'`);
          await page.waitFor(
            `(document.querySelector('#${id}').click(), document.querySelector('#${id}').textContent !== '${id}:0')`,
          );
        }
        expect(await page.eval("document.querySelectorAll('#panel button').length")).toBe(1);
        expect(await page.eval("document.querySelector('#panel').textContent")).toContain("ms");
      });
    } finally {
      await rmSafe(dir);
    }
  }, 45_000);

  test("only client files that server code imports become islands, on every route to them", async () => {
    const leaf = (name: string) =>
      `import { useState } from "preact/hooks";
       export function ${name}() { const [n, set] = useState(0); return <button onClick={() => set(n + 1)}>${name}:{n}</button>; }`;
    const client = (source: string) => `"use client";\n${source}`;
    const chain = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `chain/c${i}.tsx`,
        client(
          i === 11
            ? "export function C11() { return <i>end</i>; }"
            : `import { C${i + 1} } from "./c${i + 1}";\nexport function C${i}() { return <b><C${i + 1} /></b>; }`,
        ),
      ]),
    );
    const dir = mkSite({
      ...chain,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact", paths: { "@/*": ["./*"] } },
      }),
      "both.tsx": client(leaf("Both")),
      "user.tsx": client(`import { Both } from "./both";\nexport function User() { return <Both />; }`),
      "lazy.tsx": client(leaf("Lazy")),
      "lazy-server.tsx": 'export const load = () => import("./lazy");',
      "in-layout.tsx": client(leaf("InLayout")),
      "in-mdx.tsx": client(leaf("InMdx")),
      "starred.tsx": client(leaf("Starred")),
      "barrel.ts": client('export * from "./starred";'),
      "part.tsx": client(leaf("Part")),
      "card.ts": client('import { Part } from "./part";\nexport const Card = { Part };'),
      "site.tsx": "export default { visitor: null };",
      "routes/layout.tsx": `import { InLayout } from "../in-layout";
        export default function Layout({ children }) { return <main><InLayout />{children}</main>; }`,
      "routes/page.tsx": `import { C0 } from "@/chain/c0";
        import { Both } from "@/both";
        import { User } from "@/user";
        import { Starred } from "@/barrel";
        import { Card } from "@/card";
        import { load } from "@/lazy-server";
        const { Lazy } = await load();
        export const live = true;
        export const meta = { title: "Live" };
        export default function Page() {
          return <div><C0 /><Both /><User /><Starred /><Card.Part /><Lazy /></div>;
        }`,
      "routes/notes/page.mdx": 'import { InMdx } from "../../in-mdx";\n\n# Notes\n\n<InMdx />\n',
    });
    try {
      const files = await compile(dir);
      const manifest = JSON.parse(await files.get("/.bloodjet")!.text());
      const names = ["C0", "Both", "User", "Starred", "Part", "Lazy", "InLayout", "InMdx"];
      expect(Object.keys(manifest.islands)).toHaveLength(names.length);

      await publish(dir);
      using srv = await start(dir, 0);
      const html = await (await fetch(srv.url)).text();
      for (const text of ["end", "Both", "Starred", "Part", "Lazy", "InLayout"]) expect(html).toContain(text);
    } finally {
      await rmSafe(dir);
    }
  }, 45_000);

  test("a client file works with every ending Bun loads, also in a folder named like node_modules", async () => {
    const endings = ["ts", "mts", "cts", "tsx", "js", "mjs", "cjs", "jsx", "ts?v=1", "cjs?v=1", "jsx?v=1"];
    const nameOf = (i: number) => `Count${i}`;
    const files = endings.map((ending, i) => [
      `my_node_modules_app/${nameOf(i)}.${ending.split("?")[0]}`,
      `"use client";
        import { h } from "preact";
        import { useState } from "preact/hooks";
        export function ${nameOf(i)}() {
          const [n, setN] = useState(0);
          return ${
            /^(?:[cm]|ts\b)/.test(ending)
              ? `h("button", { onClick: () => setN(n + 1) }, "${ending}:" + n)`
              : `<button onClick={() => setN(n + 1)}>{"${ending}:" + n}</button>`
          };
        }`,
    ]);
    const dir = mkSite({
      ...Object.fromEntries(files),
      "my_node_modules_app/site.tsx": `${endings.map((ending, i) => `import { ${nameOf(i)} } from "./${nameOf(i)}.${ending}";`).join("\n")}
        export default { pages: [{ path: "/", meta: { title: "Endings" }, body: <main>${endings.map((_, i) => `<${nameOf(i)} />`).join("")}</main> }] };`,
    });
    const site = join(dir, "my_node_modules_app");
    try {
      await publish(site);
      using built = await start(site, 0);
      using watched = dev(site, 0);
      await withChromium(async (page) => {
        const texts = "[...document.querySelectorAll('button')].map((button) => button.textContent)";
        for (const { url } of [built, watched]) {
          await page.goto(url.href);
          await page.waitFor(
            `${texts}.every((text) => text.endsWith(":1")) ||
            document.querySelectorAll("button").forEach((button) => button.textContent.endsWith(":0") && button.click())`,
            4000,
          );
          expect(await page.eval(`${texts}.join()`)).toBe(endings.map((ending) => `${ending}:1`).join());
        }
        for (const ending of ["tsx", "ts", "js", "jsx"]) {
          const file = join(site, `${nameOf(endings.indexOf(ending))}.${ending}`);
          writeFileSync(file, readFileSync(file, "utf8").replace(`"${ending}:"`, `"edited ${ending}:"`));
          await page.waitFor(`${texts}.some((text) => text.startsWith("edited ${ending}:"))`, 3000);
        }
      });
    } finally {
      await rmSafe(dir);
    }
  }, 60_000);

  test("a server-only import three client files below the island fails the build and the dev page", async () => {
    const client = (source: string) => `"use client";\n${source}`;
    for (const [specifier, reported] of [
      ["./db.server", "db.server.ts"],
      ["server-only", "server-only"],
    ]) {
      const dir = mkSite({
        "db.server.ts": 'export const query = "SELECT secret";',
        "node_modules/server-only/index.js": "export const query = 1;",
        "node_modules/server-only/package.json": JSON.stringify({ name: "server-only", main: "index.js" }),
        "c.tsx": client(
          `import * as db from "${specifier}";\nexport function C() { return <i>{String(db.query)}</i>; }`,
        ),
        "b.tsx": client('import { C } from "./c";\nexport function B() { return <C />; }'),
        "a.tsx": client('import { B } from "./b";\nexport function A() { return <B />; }'),
        "site.tsx": `import { A } from "./a";
          export default { pages: [{ path: "/", meta: { title: "Leak" }, body: <A /> }] };`,
      });
      const message = `Server-only "${reported}" cannot be imported in a browser bundle`;
      const devServer = devSite(dir);
      try {
        await expect(compile(dir)).rejects.toThrow(message);
        expect(formatDevError(await devServer.load().catch((error) => error), dir)).toContain(message);
      } finally {
        devServer.close();
        await rmSafe(dir);
      }
    }
  });

  test("code that personal() or withMeta() gets for the server never goes into a browser bundle, however a file asks for them", async () => {
    const secret = `key-${Bun.randomUUIDv7()}`;
    const load = `async () => { await fetch("http://db.internal/?${secret}"); return null; }`;
    const stops: Record<string, string> = {
      named: `import { personal } from "bloodjet"; export const Cart = personal("NAME", ${load});`,
      renamed: `import { personal as part, Image } from "bloodjet"; export const Cart = part("NAME", ${load}); export { Image };`,
      whole: `import * as all from "bloodjet"; export const Cart = all.personal("NAME", ${load});`,
      picked: `import * as all from "bloodjet"; const { personal } = all; export const Cart = personal("NAME", ${load});`,
      computed: `import * as all from "bloodjet"; export const Cart = all["perso" + "nal"]("NAME", ${load});`,
      awaited: `const { personal } = await import("bloodjet"); export const Cart = personal("NAME", ${load});`,
      through: `import { personal } from "./own"; export const Cart = personal("NAME", ${load});`,
      layout: `import { withMeta } from "bloodjet"; export const Layout = withMeta(${load}, { title: "T" });`,
      styled: `import { withStyle } from "bloodjet"; export const Layout = withStyle(${load}, "p{color:red}");`,
      enhanced: `import { enhance } from "bloodjet"; export const Menu = enhance(import.meta, ${load}, "./tag.tsx");`,
      everyName: `import { personal, withMeta, withStyle, enhance } from "bloodjet"; export const Cart = personal("NAME", ${load}); export const rest = [withMeta, withStyle, enhance];`,
      path: `import { personal } from ${JSON.stringify(join(repoRoot, "src/index.tsx"))}; export const Cart = personal("NAME", ${load});`,
      alias: `import { personal } from "@framework"; export const Cart = personal("NAME", ${load});`,
      link: `const { personal } = await import("./link.tsx"); export const Cart = personal("NAME", ${load});`,
      cached: `import { cached } from "bloodjet/server"; export const prices = cached("NAME", ${load});`,
      actions: `import { actions } from "bloodjet/forms"; export const all = actions({ buy: ${load} });`,
    };
    const builds: Record<string, string> = {
      types: `import type { Context, personal } from "bloodjet"; export type Of = [Context, typeof personal];`,
      others: `import * as all from "bloodjet"; export const Picture = all.Image; export const to = all.redirect;`,
      lazy: `export const more = () => import("bloodjet").then(({ Image }) => Image);`,
      plain: `export const load = ${load};`,
    };
    const siteOf = (name: string, shared: string, isClient = false) => {
      const dir = mkSite({
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@framework": [join(repoRoot, "src/index.tsx")] } },
        }),
        "own.ts": 'export { personal } from "bloodjet";',
        "shared.tsx": `${isClient ? '"use client";\n' : ""}export const price = (cents: number) => cents / 100;\n${shared.replace("NAME", `${name}-${isClient}-${secret}`)}`,
        "tag.tsx": `"use client";\nimport { price } from "./shared";\nexport function Tag() { return <i>{price(250)}</i>; }`,
        "site.tsx": `import { Tag } from "./tag";
          export default { visitor: null, pages: [{ path: "/", meta: { title: "Shop" }, body: <Tag /> }] };`,
      });
      symlinkSync(join(repoRoot, "src/index.tsx"), join(dir, "link.tsx"));
      return dir;
    };
    for (const [name, shared] of Object.entries({ ...stops, ...builds }))
      for (const isClient of name === "named" ? [false, true] : [false]) {
        const dir = siteOf(name, shared, isClient);
        const devServer = devSite(dir);
        try {
          const failed = await compile(dir).then(
            async (files) => {
              for (const file of files.values()) expect(await new Response(file).text(), name).not.toContain(secret);
            },
            (error) => String(error),
          );
          const inDev = await devServer.load().then(
            () => undefined,
            (error) => formatDevError(error, dir),
          );
          if (name in builds) expect([failed, inDev], name).toEqual([undefined, undefined]);
          else
            for (const text of [failed, inDev]) {
              expect(text ?? "it was built", name).toContain(name === "through" ? "own.ts" : "shared.tsx");
              expect(text, name).toMatch(/to a file of its own|Import the names it needs|Import it as "bloodjet"/);
            }
        } finally {
          devServer.close();
          await rmSafe(dir);
        }
      }
  }, 60_000);

  test("an error in an island names its file so that an editor can open it", async () => {
    const files = (island: string) => ({
      "price.tsx": `"use client";\n${island}`,
      "site.tsx": `import { Price } from "./price";
        export default { visitor: null, pages: [{ path: "/", meta: { title: "Shop" }, body: null, render: () => <Price /> }] };`,
    });
    const missing = mkSite(files('import { euro } from "./money";\nexport const Price = () => <b>{euro}</b>;'));
    const throwing = mkSite(files('export const Price = () => { throw new Error("No price"); };'));
    try {
      const error = await publish(missing).catch((error) => error);
      expect(formatDevError(error, missing)).toStartWith(
        "Error: Cannot find module './money' imported from price.tsx\n    at price.tsx:2:",
      );

      await publish(throwing);
      using server = await start(throwing, 0);
      const printed = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect((await fetch(server.url)).status).toBe(500);
        expect(printed.mock.calls.join("\n")).toMatch(/No price\n.*[\\/]price\.tsx:2:\d+/);
      } finally {
        printed.mockRestore();
      }
    } finally {
      await rmSafe(missing);
      await rmSafe(throwing);
    }
  });

  test('"use client" in .js/.mjs files hydrates cleanly, export * of unreadable names fails loudly, Windows paths work, and Preact internal fields match expandServerComponent', async () => {
    // 1. "use client" in .js file (older Next.js style) works as a real interactive island!
    const jsDir = mkSite({
      "legacy-btn.js": `"use client";
        import { h } from "preact";
        import { useState } from "preact/hooks";
        export const hydrate = "load";
        export default function LegacyBtn() {
          const [n, s] = useState(0);
          return h("button", { id: "legacy-js", type: "button", onClick: () => s(n + 1) }, "js:" + n);
        }`,
      "site.tsx": `import type { Site } from "bloodjet";
        import LegacyBtn from "./legacy-btn.js";
        export default {
          origin: "https://example.com",
          meta: { title: "JS", description: "JS" },
          pages: [{ path: "/", meta: { title: "JS", description: "JS" }, body: <main><h1>JS</h1><LegacyBtn /></main> }],
        } satisfies Site;`,
    });
    try {
      await publish(jsDir);
      using srv = await start(jsDir, 0);
      await withChromium(async (page) => {
        await page.goto(srv.url.href);
        await page.waitFor("document.querySelector('#legacy-js')?.textContent === 'js:0'");
        await page.eval("document.querySelector('#legacy-js').click()");
        await page.waitFor("document.querySelector('#legacy-js')?.textContent === 'js:1'");
      });
    } finally {
      await rmSafe(jsDir);
    }

    // 2. export * from a CommonJS file: its names can't be read, so it fails naming the file and the fix.
    const starDir = mkSite({
      "legacy.cjs": `const { h } = require("preact"); module.exports.DeadButton = () => h("button", null, "dead");`,
      "barrel.ts": `"use client";
        export * from "./legacy.cjs";`,
      "site.tsx": `import type { Site } from "bloodjet";
        import { DeadButton } from "./barrel";
        export default { pages: [{ path: "/", meta: { title: "S" }, body: <DeadButton /> }] } satisfies Site;`,
    });
    try {
      await expect(compile(starDir)).rejects.toThrow(/barrel\.ts.*DeadButton.*export \{ DeadButton \}/);
    } finally {
      await rmSafe(starDir);
    }

    // 3. Windows backslash paths normalize properly in isBloodjetInternalPath
    const { isBloodjetInternalPath } = await import("../src/core/client-boundary");
    const winSrcPath = resolve(repoRoot, "src/index.tsx").replaceAll("/", "\\");
    expect(isBloodjetInternalPath(winSrcPath)).toBe(true);
    expect(isBloodjetInternalPath("C:\\Users\\dev\\my-app\\site.tsx")).toBe(false);

    // 4. Preact internal field contract test for expandServerComponent (__v, __n, __c, __, options.__r, Context.__c)
    const { createContext, h, options } = await import("preact");
    const { useContext, useId } = await import("preact/hooks");
    const TestCtx = createContext("fallback");
    expect(typeof (TestCtx as unknown as { __c?: string }).__c).toBe("string");
    const ctxKey = (TestCtx as unknown as { __c: string }).__c;
    let seenCtx = "";
    let seenId = "";
    function Probe() {
      seenCtx = useContext(TestCtx);
      seenId = useId();
      return h("span", null, seenCtx + ":" + seenId);
    }
    const parentVNode: Record<string, unknown> = { __m: ["T", 0] };
    const el = h(Probe, null);
    const { data } = encodeProps({ children: el }, "contract.tsx", () => null, {
      vnode: parentVNode,
      context: { [ctxKey]: { props: { value: "live-ctx" }, sub: () => {} } },
    });
    expect(
      seenCtx,
      "Preact Context/__n internal field changed; update expandServerComponent in src/core/props.ts",
    ).toBe("live-ctx");
    expect(
      seenId,
      "Preact useId/__v/__c/__/__r internal field changed; update expandServerComponent in src/core/props.ts",
    ).toMatch(/^T-/);
    expect(data).toContain("live-ctx:T-");
    expect(typeof (options as Record<string, unknown>)).toBe("object");
  }, 45_000);
});
