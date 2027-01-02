import { afterEach, describe, expect, test } from "bun:test";
import { rmSafeSync } from "./_platform";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as hostPreact from "preact";
import * as hostPreactHooks from "preact/hooks";
import { launchChrome } from "./_chrome";
import { buildPackagePathFilter } from "../src/dev/framework-sharing";
import { dev } from "../src/dev/server";
import { devSite } from "../src/dev/site";
import * as hostBloodjet from "../src/index";

const dirs: string[] = [];
function makeTmp(name: string) {
  const dir = resolve(import.meta.dir, `.edit-cost-${name}-${Bun.randomUUIDv7()}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}
function write(root: string, rel: string, content: string) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

afterEach(() => {
  while (dirs.length) {
    try {
      rmSafeSync(dirs.pop()!);
    } catch {
      // Best-effort temp directory cleanup after each test.
    }
  }
});

describe("dev/project-graph: isolation, single-copy invariants, concurrency, and 1,000-edit memory", () => {
  test("module-level state never leaks across rebuilds: removed islands, pages, actions, realtime, session, and providers are gone", async () => {
    const dir = makeTmp("isolation");
    write(
      dir,
      "Counter.tsx",
      `"use client";
import { useState } from "preact/hooks";

export const hydrate = "load";
export default function Counter({ label = "old" }: { label?: string }) {
  const [n, setN] = useState(0);
  return <button data-counter={label} onClick={() => setN(n + 1)}>{label}:{n}</button>;
}
`,
    );
    write(
      dir,
      "api/ping.ts",
      'export const GET = () => new Response("pong-v1");\nexport const POST = () => new Response("posted-v1");\n',
    );
    write(
      dir,
      "site.tsx",
      `import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { cached } from "bloodjet/server";
import { createRealtime, Live } from "bloodjet/realtime";
import { createSession, sqliteSessionStore } from "bloodjet/session";
import Counter from "./Counter";

const ThemeCtx = createContext("default-theme");
const rt = createRealtime();
const updates = rt.channel("updates");
const sess = createSession<{ user?: string }>({
  store: sqliteSessionStore(":memory:"),
});

function Consumer() {
  return <span data-theme={useContext(ThemeCtx)}>{useContext(ThemeCtx)}</span>;
}

const getIsoK = cached("iso-k", () => "cached-v1", { ttl: 60 });

export default {
  origin: "https://iso.test",
  realtime: rt,
  middleware: async (_req: Request, ctx: { locals: Record<string, unknown> }, next: () => Promise<Response>) => {
    ctx.locals.session = await sess.get(ctx as never);
    return next();
  },
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Home v1", description: "d" },
      body: (
        <main>
          <h1>Home v1</h1>
          <ThemeCtx.Provider value="dark-v1"><Consumer /></ThemeCtx.Provider>
          <Counter label="old" />
        </main>
      ),
    },
    { path: "/removed/", meta: { title: "Removed", description: "d" }, body: <main><h1>Gone Soon</h1></main> },
    {
      path: "/live-rt/",
      meta: { title: "RT", description: "d" },
      body: null,
      render: async () => {
        const val = await getIsoK();
        return (
          <main>
            <p data-cached={val}>{val}</p>
            <Live channel={updates} params={{}} id="rt-box">rt-v1</Live>
          </main>
        );
      },
    },
    {
      path: "/leak-check/",
      meta: { title: "Leak", description: "d" },
      body: null,
      render: async (ctx: { cookies: { get: (k: string) => string | undefined } }) => {
        const v = await cached("bad", () => ctx.cookies.get("u") ?? "none")();
        return <p>{v}</p>;
      },
    },
  ],
};
`,
    );

    const server = dev(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const h1 = await (await fetch(`${base}/`)).text();
      expect(h1).toContain("Home v1");
      expect(h1).toContain('data-theme="dark-v1"');
      expect(h1).toContain('data-counter="old"');
      expect((await fetch(`${base}/removed/`)).status).toBe(200);
      const scriptsOf = (html: string) =>
        [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]).filter((s) => !s.endsWith("/dev.js"));
      expect(scriptsOf(h1)).not.toHaveLength(0);
      expect(await (await fetch(`${base}/api/ping`)).text()).toBe("pong-v1");
      expect(await (await fetch(`${base}/api/ping`, { method: "POST" })).text()).toBe("posted-v1");
      const rt1 = await (await fetch(`${base}/live-rt/`)).text();
      expect(rt1).toContain("cached-v1");
      expect(rt1).toContain('data-live-id="rt-box"');
      const leak = await fetch(`${base}/leak-check/`, { headers: { Cookie: "u=alice" } });
      expect(leak.status).toBe(500);
      expect(await leak.text()).toContain("cached()");

      rmSync(join(dir, "Counter.tsx"));
      rmSync(join(dir, "api/ping.ts"));
      write(
        dir,
        "site.tsx",
        `import { createContext } from "preact";
import { useContext } from "preact/hooks";

const ThemeCtx = createContext("fallback-v2");
function Consumer() {
  return <span data-theme={useContext(ThemeCtx)}>{useContext(ThemeCtx)}</span>;
}

export default {
  origin: "https://iso.test",
  pages: [
    { path: "/", meta: { title: "Home v2", description: "d" }, body: <main><h1>Home v2</h1><Consumer /></main> },
  ],
};
`,
      );

      let h2 = "";
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        h2 = await (await fetch(`${base}/`)).text();
        if (h2.includes("Home v2")) break;
        await Bun.sleep(15);
      }
      expect(h2).toContain("Home v2");
      expect(h2).toContain('data-theme="fallback-v2"');
      expect(h2).not.toContain('data-counter="old"');
      expect(scriptsOf(h2)).toHaveLength(0);
      expect((await fetch(`${base}/removed/`)).status).toBe(404);
      expect((await fetch(`${base}/live-rt/`)).status).toBe(404);
      expect((await fetch(`${base}/api/ping`)).status).toBe(404);
      const postAfter = await fetch(`${base}/api/ping`, { method: "POST" });
      expect([404, 405]).toContain(postAfter.status);
      expect(await postAfter.text()).not.toContain("posted-v1");
    } finally {
      await server.stop(true);
    }
  });

  test("user .tsx, .mjs, user src/, symlinked workspace pkg, preact/compat, react alias, and node_modules pkg share one preact and bloodjet copy while reloading user src/ fresh", async () => {
    const dir = makeTmp("single-copy");
    const wsPkg = makeTmp("ws-pkg");
    const probeKey = `__bj_single_copy_${Bun.randomUUIDv7().replaceAll("-", "_")}`;

    write(dir, "node_modules/fake-ui/package.json", '{"name":"fake-ui","type":"module","main":"index.mjs"}');
    write(
      dir,
      "node_modules/fake-ui/index.mjs",
      `import * as p from "preact";
import * as h from "preact/hooks";
import * as r from "react";
import { Image } from "bloodjet";
export const NmCtx = p.createContext("nm-default");
export const NmReactCtx = r.createContext("nm-react-default");
export const nmRefs = { p, h, r, bj: { Image } };
export function useNm() { return h.useContext(NmCtx) + ":" + r.useContext(NmReactCtx); }
`,
    );
    symlinkSync(
      resolve(import.meta.dir, ".."),
      join(dir, "node_modules/bloodjet"),
      process.platform === "win32" ? "junction" : "dir",
    );
    write(
      wsPkg,
      "index.mjs",
      'import * as p from "preact";\nimport { Image } from "bloodjet";\nexport const WsCtx = p.createContext("ws-default");\nexport const wsRefs = { p, bj: { Image } };\n',
    );
    symlinkSync(wsPkg, join(dir, "linked-ws"), process.platform === "win32" ? "junction" : "dir");
    write(
      dir,
      "local.mjs",
      'import * as p from "preact";\nimport * as h from "preact/hooks";\nexport const LocalCtx = p.createContext("local-default");\nexport const localRefs = { p, h };\n',
    );
    write(dir, "src/index.ts", 'export const USER_SRC = "user-src-v1";\n');

    write(
      dir,
      "Widget.tsx",
      `/** @jsxImportSource react */
"use client";
import * as p from "preact";
import * as h from "preact/hooks";
import * as compat from "preact/compat";
import * as reactMod from "react";
import { Image } from "bloodjet";
import { NmCtx, NmReactCtx, nmRefs, useNm } from "fake-ui";
import { WsCtx, wsRefs } from "./linked-ws/index.mjs";
import { LocalCtx, localRefs } from "./local.mjs";
import { USER_SRC } from "./src/index";

function Inner() {
  const fromNm = useNm();
  const fromWs = h.useContext(WsCtx);
  const fromLocal = reactMod.useContext(LocalCtx);
  return <div data-res={fromNm + "|" + fromWs + "|" + fromLocal + "|" + USER_SRC}>{fromNm}|{fromWs}|{fromLocal}|{USER_SRC}</div>;
}

function Widget() {
  (globalThis as Record<string, unknown>)[${JSON.stringify(probeKey)}] = {
    tsx: { p, h, compat, reactMod, bj: { Image } },
    nm: nmRefs,
    ws: wsRefs,
    local: localRefs,
  };
  return (
    <NmCtx.Provider value="nm-ok">
      <NmReactCtx.Provider value="nm-react-ok">
        <WsCtx.Provider value="ws-ok">
          <LocalCtx.Provider value="local-ok">
            <Inner />
          </LocalCtx.Provider>
        </WsCtx.Provider>
      </NmReactCtx.Provider>
    </NmCtx.Provider>
  );
}
export const hydrate = "load";
export default Widget;
`,
    );
    write(
      dir,
      "site.tsx",
      `import Widget from "./Widget";
import { USER_SRC } from "./src/index";
export default {
  origin: "https://single.test",
  pages: [{ path: "/", meta: { title: "Single", description: "d" }, body: <main><p>{USER_SRC}</p><Widget /></main> }],
};
`,
    );

    const site = devSite(dir);
    try {
      const snap1 = await site.load();
      expect(await snap1.files.get("/index.html")!.text()).toContain("nm-ok:nm-react-ok|ws-ok|local-ok|user-src-v1");

      const rec = Reflect.get(globalThis, probeKey) as Record<string, Record<string, unknown>>;
      expect(rec).toBeDefined();
      expect((rec.tsx.p as typeof hostPreact).options).toBe(hostPreact.options);
      expect((rec.nm.p as typeof hostPreact).options).toBe(hostPreact.options);
      expect((rec.ws.p as typeof hostPreact).options).toBe(hostPreact.options);
      expect((rec.local.p as typeof hostPreact).options).toBe(hostPreact.options);
      expect((rec.tsx.h as typeof hostPreactHooks).useState).toBe(hostPreactHooks.useState);
      expect((rec.nm.h as typeof hostPreactHooks).useState).toBe(hostPreactHooks.useState);
      expect((rec.local.h as typeof hostPreactHooks).useState).toBe(hostPreactHooks.useState);
      expect((rec.tsx.reactMod as typeof hostPreactHooks).useState).toBe(hostPreactHooks.useState);
      expect((rec.nm.r as typeof hostPreactHooks).useState).toBe(hostPreactHooks.useState);
      expect((rec.tsx.compat as { forwardRef: unknown }).forwardRef).toBe(
        (rec.tsx.reactMod as { forwardRef: unknown }).forwardRef,
      );
      expect((rec.nm.r as { forwardRef: unknown }).forwardRef).toBe(
        (rec.tsx.compat as { forwardRef: unknown }).forwardRef,
      );
      expect((rec.tsx.bj as typeof hostBloodjet).Image).toBe(hostBloodjet.Image);
      expect((rec.nm.bj as typeof hostBloodjet).Image).toBe(hostBloodjet.Image);
      expect((rec.ws.bj as typeof hostBloodjet).Image).toBe(hostBloodjet.Image);

      write(dir, "src/index.ts", 'export const USER_SRC = "user-src-v2-updated";\n');
      site.touch("src/index.ts");
      const snap2 = await site.check(new Set(["/"]));
      expect(await snap2.files.get("/index.html")!.text()).toContain("user-src-v2-updated");
    } finally {
      Reflect.deleteProperty(globalThis, probeKey);
      site.close();
    }
  });

  test("live request doing dynamic import() concurrently with a rebuild stays isolated and shares one preact", async () => {
    const dir = makeTmp("concurrent-dyn");
    write(
      dir,
      "dyn.ts",
      'import { options } from "preact";\nexport const ver = "dyn-v1";\nexport const opts = options;\n',
    );
    write(dir, "banner.ts", 'export const BANNER = "b1";\n');
    write(
      dir,
      "site.tsx",
      `import { BANNER } from "./banner";
export default {
  origin: "https://conc.test",
  visitor: null, pages: [
    { path: "/", meta: { title: "Home", description: "d" }, body: <main><h1>{BANNER}</h1></main> },
    {
      path: "/slow/",
      meta: { title: "Slow", description: "d" },
      body: null,
      render: async () => {
        await Bun.sleep(25);
        const mod = await import("./dyn.ts");
        const same = mod.opts === (globalThis as Record<string, unknown>).__concHostOpts;
        return <main><p>{BANNER}:{mod.ver}:{String(same)}</p></main>;
      },
    },
  ],
};
`,
    );
    (globalThis as Record<string, unknown>).__concHostOpts = hostPreact.options;
    const server = dev(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    try {
      expect(await (await fetch(`${base}/`)).text()).toContain("b1");
      const inflight = fetch(`${base}/slow/`).then((r) => r.text());
      await Bun.sleep(5);
      write(dir, "banner.ts", 'export const BANNER = "b2";\n');
      write(
        dir,
        "dyn.ts",
        'import { options } from "preact";\nexport const ver = "dyn-v2";\nexport const opts = options;\n',
      );
      const [slowHtml, homeV2] = await Promise.all([
        inflight,
        (async () => {
          const end = Date.now() + 3000;
          while (Date.now() < end) {
            const t = await (await fetch(`${base}/`)).text();
            if (t.includes("b2")) return t;
            await Bun.sleep(10);
          }
          return "";
        })(),
      ]);
      expect(slowHtml).toContain(":true</p>");
      expect(homeV2).toContain("b2");
      expect(await (await fetch(`${base}/slow/`)).text()).toContain("b2:dyn-v2:true");
    } finally {
      Reflect.deleteProperty(globalThis, "__concHostOpts");
      await server.stop(true);
    }
  });

  test("memory stays level over 1,000 consecutive dev content edits", async () => {
    const dir = makeTmp("mem1000");
    write(dir, "article.ts", 'export const BODY = "rev-0";\n');
    write(
      dir,
      "site.tsx",
      `import { BODY } from "./article";
export default {
  origin: "https://mem.test",
  markdown: false,
  llms: false,
  pages: [
    { path: "/", meta: { title: "Mem", description: "d" }, body: <main><h1>{BODY}</h1></main> },
    ...Array.from({ length: 10 }, (_, i) => ({
      path: \`/p\${i}/\`,
      meta: { title: \`P\${i}\`, description: "d" },
      body: <main><p>static-{i}</p></main>,
    })),
  ],
};
`,
    );

    const site = devSite(dir);
    try {
      const priority = new Set(["/"]);
      let snap = await site.load(priority);
      await snap.complete?.();
      for (let i = 1; i <= 20; i++) {
        write(dir, "article.ts", `export const BODY = "warm-${i}";\n`);
        site.touch("article.ts");
        snap = await site.check(priority);
        await snap.complete?.();
      }
      Bun.gc(true);
      const heap0 = process.memoryUsage().heapUsed;
      const rss0 = process.memoryUsage().rss;

      for (let i = 1; i <= 1000; i++) {
        write(dir, "article.ts", `export const BODY = "rev-${i}";\n`);
        site.touch("article.ts");
        snap = await site.check(priority);
      }
      await snap.complete?.();
      expect(await snap.files.get("/index.html")!.text()).toContain("rev-1000");

      Bun.gc(true);
      const heapDeltaMb = (process.memoryUsage().heapUsed - heap0) / (1024 * 1024);
      const rssDeltaMb = (process.memoryUsage().rss - rss0) / (1024 * 1024);
      expect(heapDeltaMb, `heap grew ${heapDeltaMb.toFixed(1)} MB over 1,000 edits`).toBeLessThan(40);
      expect(rssDeltaMb, `rss grew ${rssDeltaMb.toFixed(1)} MB over 1,000 edits`).toBeLessThan(60);
    } finally {
      site.close();
    }
  }, 60_000);

  test("buildPackagePathFilter matches POSIX and Windows backslashes/drive-case inside Bloodjet pkg and rejects user src/", () => {
    const winRe = buildPackagePathFilter("C:\\Users\\dev\\halftone", true);
    expect(winRe.test("C:\\Users\\dev\\halftone\\src\\index.tsx")).toBe(true);
    expect(winRe.test("c:\\users\\dev\\halftone\\src\\index.tsx")).toBe(true);
    expect(winRe.test("C:/Users/dev/halftone/src/index.tsx")).toBe(true);
    expect(winRe.test("..\\src\\index.tsx")).toBe(true);
    expect(winRe.test("./local.ts")).toBe(true);
    expect(winRe.test("C:\\Users\\dev\\my-app\\src\\index.tsx")).toBe(false);
    expect(winRe.test("C:/Users/dev/halftone-other/src/index.tsx")).toBe(false);

    const posixRe = buildPackagePathFilter("/opt/bloodjet", false);
    expect(posixRe.test("/opt/bloodjet/src/index.tsx")).toBe(true);
    expect(posixRe.test("../src/index.tsx")).toBe(true);
    expect(posixRe.test("/home/user/app/src/index.tsx")).toBe(false);
    expect(posixRe.test("/opt/bloodjet-app/src/index.tsx")).toBe(false);
  });

  test("WebSocket HTML push delivers fresh static HTML directly, skips live routes, and settles on the second of two quick edits", async () => {
    const dir = makeTmp("ws-push");
    write(dir, "data.ts", 'export const TEXT = "init-0";\n');
    write(
      dir,
      "site.tsx",
      `import { TEXT } from "./data";
export default {
  origin: "https://ws.test",
  visitor: null, pages: [
    { path: "/", meta: { title: "Static", description: "d" }, body: <main><h1>{TEXT}</h1></main> },
    { path: "/live/", meta: { title: "Live", description: "d" }, body: null, render: () => <main><h1>live-{TEXT}</h1></main> },
  ],
};
`,
    );

    const server = dev(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    const wsUrl = `ws://127.0.0.1:${server.port}/_bloodjet/dev.js`;
    try {
      expect(await (await fetch(`${base}/`)).text()).toContain("init-0");
      const openWs = (path: string) =>
        new Promise<{ ws: WebSocket; msgs: Record<string, unknown>[] }>((resolveWs, rejectWs) => {
          const msgs: Record<string, unknown>[] = [];
          const ws = new WebSocket(wsUrl, { headers: { Origin: base } } as never);
          ws.onopen = () => {
            ws.send(JSON.stringify({ path }));
            resolveWs({ ws, msgs });
          };
          ws.onmessage = (ev) => {
            msgs.push(JSON.parse(String(ev.data)));
          };
          ws.onerror = rejectWs;
        });

      const staticTab = await openWs("/");
      const liveTab = await openWs("/live/");
      await Bun.sleep(60);
      staticTab.msgs.length = 0;
      liveTab.msgs.length = 0;

      // Two quick edits in a row: the tab must end on the second edit's HTML.
      write(dir, "data.ts", 'export const TEXT = "quick-edit-1";\n');
      await Bun.sleep(5);
      write(dir, "data.ts", 'export const TEXT = "quick-edit-2";\n');

      const deadline = Date.now() + 3000;
      while (
        Date.now() < deadline &&
        (!staticTab.msgs.some((m) => String(m.html ?? "").includes("quick-edit-2")) || !liveTab.msgs.length)
      ) {
        await Bun.sleep(10);
      }

      const finalStaticMsg = staticTab.msgs.at(-1);
      const finalLiveMsg = liveTab.msgs.at(-1);
      expect(finalStaticMsg?.path).toBe("/");
      expect(typeof finalStaticMsg?.html).toBe("string");
      expect(String(finalStaticMsg?.html)).toContain("quick-edit-2");
      expect(String(finalStaticMsg?.html)).not.toContain("quick-edit-1");
      expect(finalLiveMsg?.html).toBeUndefined();
      expect(typeof finalLiveMsg?.id).toBe("string");

      staticTab.ws.close();
      liveTab.ws.close();
    } finally {
      await server.stop(true);
    }
  });

  test("Chromium: two quick pushed edits end on the second and a navigated tab ignores pushed HTML for the previous page", async () => {
    const dir = makeTmp("ws-push-chrome");
    write(dir, "content.ts", 'export const VER = "v0";\n');
    write(
      dir,
      "site.tsx",
      `import { VER } from "./content";
export default {
  origin: "https://push-chrome.test",
  navigation: true,
  pages: [
    { path: "/", meta: { title: "Home", description: "d" }, body: <main><h1>Home</h1></main> },
    { path: "/a/", meta: { title: "Page A", description: "d" }, body: <main><h1 data-page="a">PageA-{VER}</h1><a id="to-b" href="/b/">Go B</a></main> },
    { path: "/b/", meta: { title: "Page B", description: "d" }, body: <main><h1 data-page="b">PageB-{VER}</h1></main> },
  ],
};
`,
    );

    const server = dev(dir, 0);
    const chrome = await launchChrome();
    if (!chrome) {
      await server.stop(true);
      return;
    }
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const list = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()) as {
        webSocketDebuggerUrl?: string;
        type?: string;
      }[];
      const pageTarget = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? list[0]!;
      const cdpWs = new WebSocket(pageTarget.webSocketDebuggerUrl!);
      await new Promise<void>((res, rej) => {
        cdpWs.onopen = () => res();
        cdpWs.onerror = rej;
      });
      let seq = 0;
      const pending = new Map<number, { res: (v: unknown) => void; rej: (e: unknown) => void }>();
      cdpWs.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: unknown };
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.rej(msg.error);
          else p.res(msg.result);
        }
      };
      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<unknown>((res, rej) => {
          const id = ++seq;
          pending.set(id, { res, rej });
          cdpWs.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async <T,>(expression: string): Promise<T> =>
        (
          (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
            result?: { value?: T };
          }
        )?.result?.value as T;
      const waitFor = async (expression: string, ms = 5000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (await evalJs<boolean>(expression)) return;
          await Bun.sleep(15);
        }
        throw new Error(`Timed out waiting for: ${expression}`);
      };

      await send("Page.enable");
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const OrigWS = window.WebSocket;
          window.__fetches = [];
          window.__dropNextPathSend = false;
          const origFetch = window.fetch.bind(window);
          window.fetch = (...args) => { window.__fetches.push(String(args[0])); return origFetch(...args); };
          window.WebSocket = class extends OrigWS {
            send(data) {
              if (typeof data === "string" && data.includes('"path"')) window.__saidWhere = true;
              if (window.__dropNextPathSend && typeof data === "string" && data.includes('"path"')) {
                window.__dropNextPathSend = false;
                return;
              }
              return super.send(data);
            }
          };
        })();`,
      });
      await send("Page.navigate", { url: `${base}/a/` });
      await waitFor('document.querySelector("h1")?.textContent === "PageA-v0"');
      // Until the server knows which page is open, the page fetches an edit itself.
      await waitFor("window.__saidWhere");
      await Bun.sleep(150);
      await evalJs('window.__marker = "alive"; window.__fetches.length = 0;');

      // 1. One edit arrives over the socket, with no reload and no HTTP fetch.
      write(dir, "content.ts", 'export const VER = "v0-edited";\n');
      await waitFor('document.querySelector("h1")?.textContent === "PageA-v0-edited"');
      expect(await evalJs<string>("window.__marker")).toBe("alive");
      expect((await evalJs<string[]>("window.__fetches")).filter((u) => !u.includes("/_bloodjet/"))).toEqual([]);

      // Two quick edits settle on the second without reloading. If they overlap mid-build the tab may fetch the page instead.
      write(dir, "content.ts", 'export const VER = "v1";\n');
      await Bun.sleep(5);
      write(dir, "content.ts", 'export const VER = "v2";\n');
      await waitFor('document.querySelector("h1")?.textContent === "PageA-v2"');
      expect(await evalJs<string>("window.__marker")).toBe("alive");

      // 2. Navigate to /b/ while dropping the client's updated { path: "/b/" } message so the server still pushes /a/'s HTML:
      //    liveReload must reject the mismatched /a/ push, fetch /b/, and keep Page B content.
      await evalJs("window.__dropNextPathSend = true; document.getElementById('to-b').click();");
      await waitFor('location.pathname === "/b/" && document.querySelector("h1")?.textContent === "PageB-v2"');
      expect(await evalJs<string>("window.__marker")).toBe("alive");
      await evalJs("window.__fetches.length = 0;");

      write(dir, "content.ts", 'export const VER = "v3";\n');
      await waitFor('document.querySelector("h1")?.textContent === "PageB-v3"');
      expect(await evalJs<string>("window.__marker")).toBe("alive");
      expect(await evalJs<string>("document.querySelector('h1')?.getAttribute('data-page')")).toBe("b");
      expect(await evalJs<string>("document.body.innerHTML")).not.toContain("PageA-v3");
      expect(await evalJs<string[]>("window.__fetches")).toContain(`${base}/b/`);

      cdpWs.close();
    } finally {
      await chrome.close();
      await server.stop(true);
    }
  }, 30_000);
});
