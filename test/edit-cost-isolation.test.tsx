import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as hostPreact from "preact";
import * as hostPreactHooks from "preact/hooks";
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
      rmSync(dirs.pop()!, { recursive: true, force: true });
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
      `import { useState } from "preact/hooks";
import { island } from "bloodjet";
export default island(import.meta, function Counter({ label = "old" }: { label?: string }) {
  const [n, setN] = useState(0);
  return <button data-counter={label} onClick={() => setN(n + 1)}>{label}:{n}</button>;
}, "load");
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
  secrets: ["dev-secret-value-at-least-32-chars-long"],
});

function Consumer() {
  return <span data-theme={useContext(ThemeCtx)}>{useContext(ThemeCtx)}</span>;
}

export default {
  origin: "https://iso.test",
  realtime: rt,
  middleware: async (_req: Request, ctx: { locals: Record<string, unknown> }, next: () => Promise<Response>) => {
    ctx.locals.session = await sess.get(ctx as never);
    return next();
  },
  pages: [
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
        const val = await cached("iso-k", () => "cached-v1", { ttl: 60 });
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
      render: async (
        _req: Request,
        ctx: { cookies: { get: (k: string) => string | undefined }; locals: Record<string, unknown> },
      ) => {
        const v = await cached("bad", () => ctx.cookies.get("u") ?? String(ctx.locals.x ?? "none"));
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
      expect(await (await fetch(`${base}/api/ping`)).text()).toBe("pong-v1");
      const rt1 = await (await fetch(`${base}/live-rt/`)).text();
      expect(rt1).toContain("cached-v1");
      expect(rt1).toContain('data-live-id="rt-box"');
      expect((await fetch(`${base}/leak-check/`, { headers: { Cookie: "u=alice" } })).status).toBe(500);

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
      const nonDevScripts = [...h2.matchAll(/<script[^>]+src="([^"]+)"/g)]
        .map((m) => m[1])
        .filter((s) => !s.endsWith("/dev.js"));
      expect(nonDevScripts).toHaveLength(0);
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
import * as bj from "bloodjet";
export const NmCtx = p.createContext("nm-default");
export const NmReactCtx = r.createContext("nm-react-default");
export const nmRefs = { p, h, r, bj };
export function useNm() { return h.useContext(NmCtx) + ":" + r.useContext(NmReactCtx); }
`,
    );
    write(
      wsPkg,
      "index.mjs",
      'import * as p from "preact";\nimport * as bj from "bloodjet";\nexport const WsCtx = p.createContext("ws-default");\nexport const wsRefs = { p, bj };\n',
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
import * as p from "preact";
import * as h from "preact/hooks";
import * as compat from "preact/compat";
import * as reactMod from "react";
import * as bj from "bloodjet";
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
    tsx: { p, h, compat, reactMod, bj },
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
export default bj.island(import.meta, Widget, "load");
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
      expect((rec.tsx.bj as typeof hostBloodjet).island).toBe(hostBloodjet.island);
      expect((rec.nm.bj as typeof hostBloodjet).island).toBe(hostBloodjet.island);
      expect((rec.ws.bj as typeof hostBloodjet).island).toBe(hostBloodjet.island);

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
  pages: [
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
});
