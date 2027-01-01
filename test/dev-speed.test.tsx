import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { resolve } from "node:path";
import { compile } from "../src/build/build";
import { devSite } from "../src/dev/site";
import { liveReload } from "../src/client/live-reload";
import { dev } from "../src/dev/server";
import { launchChrome } from "./_chrome";
import { CHROMIUM_BIN, skipIfNoChromium } from "./_platform";
import { createDashboardFixture } from "./fixtures/dashboard-200";

const tmpDirs: string[] = [];
function makeTmp(prefix: string) {
  const dir = resolve(import.meta.dir, `.${prefix}-${Bun.randomUUIDv7()}`);
  mkdirSync(dir, { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const hasNoChromium = () => skipIfNoChromium("the dev server in a browser");

async function openCdp(url: string) {
  if (hasNoChromium()) return null;
  const chrome = await launchChrome({ bin: CHROMIUM_BIN });
  const ws = new WebSocket(await chrome.firstPageWsUrl());
  await new Promise((r) => (ws.onopen = r));
  let seq = 1;
  const pending = new Map<number, (v: { result?: { result?: { value?: unknown } } }) => void>();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as { id?: number; result?: { result?: { value?: unknown } } };
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<{ result?: { result?: { value?: unknown } } }>((res) => {
      const id = seq++;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async <T = unknown>(expression: string): Promise<T> =>
    (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result
      ?.value as T;
  const waitFor = async (expr: string, timeoutMs = 8000) => {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) {
      try {
        if (await evalJs<boolean>(expr)) return;
      } catch {}
      await Bun.sleep(5);
    }
    throw new Error(`Timed out waiting for: ${expr}`);
  };
  await fetch(url);
  await send("Page.enable");
  await send("Page.navigate", { url });
  return {
    evalJs,
    waitFor,
    async close() {
      ws.close();
      await chrome.close();
    },
  };
}

async function freshCompileFiles(root: string) {
  const graph = new Bun.ModuleGraph();
  try {
    const { compile: runCompile, createBuildCache: freshCache } = await graph.import<
      typeof import("../src/build/build")
    >(resolve(import.meta.dir, "../src/build/build.tsx"));
    return await graph.run(runCompile, root, { cache: freshCache() });
  } finally {
    graph.dispose();
  }
}

async function assertSnapshotMatchesFreshBuild(root: string, devFiles: Map<string, Blob>) {
  // Compare every static HTML, CSS, Markdown, llms, and public file (dev refresh JS bundles intentionally differ
  // from prod bundles; we verify every non-refresh file matches fresh compile() byte-for-byte!).
  const fresh = await freshCompileFiles(root);
  const stripDevScript = (html: string) =>
    html
      .replace(/<script type="module" src="\/_bloodjet\/dev\.js"[^>]*><\/script>/g, "")
      .replace(/src="\/_bloodjet\/[a-z0-9-]+\.js"/g, 'src="/_bloodjet/ENTRY.js"')
      .replace(/<link rel="modulepreload" href="\/_bloodjet\/[^"]+"\/?>/g, "");

  for (const [path, freshBlob] of fresh) {
    if (path.startsWith("/_bloodjet/") && path.endsWith(".js")) continue;
    const devBlob = devFiles.get(path);
    expect(devBlob, `missing file in dev snapshot: ${path}`).toBeDefined();
    if (path.endsWith(".html")) {
      expect(stripDevScript(await devBlob!.text()), `HTML mismatch at ${path}`).toBe(
        stripDevScript(await freshBlob.text()),
      );
    } else {
      const a = new Uint8Array(await devBlob!.arrayBuffer());
      const b = new Uint8Array(await freshBlob.arrayBuffer());
      expect(Buffer.compare(a, b), `binary mismatch at ${path}`).toBe(0);
    }
  }
  // Also ensure deleted pages/public files were removed from dev snapshot!
  for (const path of devFiles.keys()) {
    if (path.startsWith("/_bloodjet/")) continue;
    expect(fresh.has(path), `stale file remained in dev snapshot: ${path}`).toBe(true);
  }
}

test("incremental isolation: CSS edits skip SSR, island edits isolate bundles, article edits reuse pages", async () => {
  const dir = makeTmp("inc-iso");
  const countDir = makeTmp("inc-count");
  const countFile = resolve(countDir, "render-count");
  writeFileSync(countFile, "0");
  writeFileSync(resolve(dir, "tokens.css"), ":root { --tone: #111; }\n");
  writeFileSync(resolve(dir, "style.css"), '@import "./tokens.css";\nbody { color: var(--tone); }\n');
  writeFileSync(
    resolve(dir, "IslandA.tsx"),
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      "function IslandA() { const [n] = useState(1); return <button>A:{n}</button>; }",
      'export const hydrate = "load"; export default IslandA;',
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "IslandB.tsx"),
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      "function IslandB() { const [n] = useState(2); return <button>B:{n}</button>; }",
      'export const hydrate = "load"; export default IslandB;',
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import IslandA from "./IslandA";',
      'import IslandB from "./IslandB";',
      `function Bump({ children }: { children?: any }) {`,
      `  const p = ${JSON.stringify(countFile)};`,
      `  writeFileSync(p, String(Number(readFileSync(p, "utf8")) + 1));`,
      `  return <main>{children}</main>;`,
      `}`,
      "export default {",
      '  style: "./style.css",',
      "  pages: [",
      '    { path: "/", meta: { title: "Home" }, body: <Bump><IslandA /></Bump> },',
      '    { path: "/b/", meta: { title: "Page B" }, body: <Bump><IslandB /></Bump> },',
      '    { path: "/c/", meta: { title: "Page C" }, body: <Bump>Static C</Bump> },',
      "  ],",
      "};",
    ].join("\n"),
  );

  const site = devSite(dir);
  try {
    const snap0 = await site.load();
    const rendersAfterCold = Number(readFileSync(countFile, "utf8"));
    expect(rendersAfterCold).toBe(3);

    const jsUrl = (html: string) =>
      [...html.matchAll(/src="(\/_bloodjet\/[^"]+\.js)"/g)].map((m) => m[1]).find((u) => !u.endsWith("/dev.js"));
    const bUrl0 = jsUrl(await snap0.files.get("/b/index.html")!.text());
    const aUrl0 = jsUrl(await snap0.files.get("/index.html")!.text());
    expect(aUrl0).toBeTruthy();
    expect(bUrl0).toBeTruthy();

    // 1. CSS edit (@import dependency) must NOT render any pages during check() OR load()!
    writeFileSync(resolve(dir, "tokens.css"), ":root { --tone: #e11d48; }\n");
    const snapCss = await site.check();
    expect(snapCss.css?.length).toBe(1);
    expect(Number(readFileSync(countFile, "utf8"))).toBe(rendersAfterCold);
    const snapCssLoaded = await site.load();
    expect(Number(readFileSync(countFile, "utf8"))).toBe(rendersAfterCold);
    await assertSnapshotMatchesFreshBuild(dir, snapCssLoaded.files);

    // 2. IslandA edit must NOT rebuild IslandB and must NOT render pages during check()!
    const rendersBeforeIsl = Number(readFileSync(countFile, "utf8"));
    writeFileSync(
      resolve(dir, "IslandA.tsx"),
      [
        '"use client";',
        'import { useState } from "preact/hooks";',

        "function IslandA() { const [n] = useState(1); return <button>A-v2:{n}</button>; }",
        'export const hydrate = "load"; export default IslandA;',
      ].join("\n"),
    );
    const snapIsl = await site.check();
    expect(snapIsl.hmr?.length).toBe(1);
    expect(snapIsl.hmr![0][0]).toBe(aUrl0!);
    expect(snapIsl.hmr![0][1]).not.toBe(aUrl0!);
    expect(Number(readFileSync(countFile, "utf8"))).toBe(rendersBeforeIsl);

    // Flushing via load() updates SSR for IslandA while IslandB's JS bundle URL stays identical!
    const snapIslLoaded = await site.load();
    const bUrl1 = jsUrl(await snapIslLoaded.files.get("/b/index.html")!.text());
    expect(bUrl1).toBe(bUrl0);
    expect(await snapIslLoaded.files.get("/index.html")!.text()).toContain("A-v2:");
    await assertSnapshotMatchesFreshBuild(dir, snapIslLoaded.files);
  } finally {
    site.close();
  }
});

test("Chromium: 200-component React-compat dashboard keeps state across nested/memo/fwdRef/ctx/root", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("dash200");
  const fx = createDashboardFixture(dir);
  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }

  try {
    await cdp.waitFor(
      'document.querySelectorAll("[data-testid^=kpi-]").length >= 100 && ' +
        "!!document.querySelector('[data-testid=\"kpi-btn-1\"]')?.__e && " +
        "!!document.querySelector('[data-testid=\"chart-zoom-3\"]')?.__e",
    );
    await Bun.sleep(150);

    // Mutate state in 4 places: DashProvider context, KpiWidget1, memo(ChartPanel3), forwardRef(DialogBody1)
    await cdp.evalJs(`(() => {
        window.__alive = "dash-session";
        const setVal = (sel, v) => {
          const el = document.querySelector(sel);
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        setVal('[data-testid="global-filter"]', "svc");
        document.querySelector('[data-testid="kpi-btn-1"]').click();
        document.querySelector('[data-testid="kpi-btn-1"]').click();
        document.querySelector('[data-testid="chart-zoom-3"]').click();
        document.querySelector('[data-testid="chart-zoom-3"]').click();
        setVal('[data-testid="dlg-input-1"]', "hello");
      })()`);

    const readState = () =>
      cdp.evalJs<{ alive: string; filter: string; kpi1: string; chart3: string; dlg1: string }>(`({
          alive: window.__alive,
          filter: document.querySelector('[data-testid="global-filter"]')?.value,
          kpi1: document.querySelector('[data-testid="kpi-val-1"]')?.textContent?.trim(),
          chart3: document.querySelector('[data-testid="chart-zoom-3"]')?.textContent?.trim(),
          dlg1: document.querySelector('[data-testid="dlg-input-1"]')?.value,
        })`);

    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });

    // 1. Nested useState component edit (KpiWidget1)
    writeFileSync(fx.kpi1, readFileSync(fx.kpi1, "utf8").replace("KPI Metric 1", "KPI Metric 1 [Edit1]"));
    await cdp.waitFor('document.querySelector(\'[data-testid="kpi-title-1"]\')?.textContent?.includes("[Edit1]")');
    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });

    // 2. Nested React.memo component edit (ChartPanel3)
    writeFileSync(fx.chart3, readFileSync(fx.chart3, "utf8").replace("Chart Series 3", "Chart Series 3 [Edit2]"));
    await cdp.waitFor('document.querySelector(\'[data-testid="chart-title-3"]\')?.textContent?.includes("[Edit2]")');
    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });

    // 3. Nested React.forwardRef component edit (DialogBody1)
    writeFileSync(fx.dialog1, readFileSync(fx.dialog1, "utf8").replace('"Dialog 1"', '"Dialog 1 [Edit3]"'));
    await cdp.waitFor('document.querySelector(\'[data-testid="dlg-title-1"]\')?.textContent?.includes("[Edit3]")');
    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });

    // 4. Shared React createContext provider edit (src/context.tsx) — must NOT unmount subtree!
    writeFileSync(fx.context, readFileSync(fx.context, "utf8").replace("Ops Telemetry", "Ops Telemetry [Edit4]"));
    await cdp.waitFor('document.querySelector(\'[data-testid="provider-title"]\')?.textContent?.includes("[Edit4]")');
    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });

    // 5. Hook-free anonymous arrow root island edit (src/DashboardApp.tsx)
    writeFileSync(
      fx.dashboardApp,
      readFileSync(fx.dashboardApp, "utf8").replace("Synthetic 200-Component Dashboard", "Synthetic Dashboard [Edit5]"),
    );
    await cdp.waitFor('document.querySelector(\'[data-testid="root-banner"]\')?.textContent?.includes("[Edit5]")');
    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 30_000);

test("Chromium: live SSR route with dynamic UUID data-props preserves island state on island edit", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("live-uuid");
  writeFileSync(
    resolve(dir, "Counter.tsx"),
    [
      '"use client";',
      'import { useEffect, useState } from "preact/hooks";',

      "function Counter({ reqId }: { reqId: string }) {",
      "  const [count, setCount] = useState(0);",
      "  const [ready, setReady] = useState(false);",
      "  useEffect(() => setReady(true), []);",
      "  return (",
      '    <div data-testid="live-counter" data-ready={String(ready)} data-req={reqId}>',
      '      <span data-testid="label">Counter v1</span>',
      '      <button data-testid="inc" onClick={() => setCount((c) => c + 1)}>{count}</button>',
      "    </div>",
      "  );",
      "}",
      'export const hydrate = "load"; export default Counter;',
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import Counter from "./Counter";',
      "export default {",
      "  visitor: null, pages: [",
      "    {",
      '      path: "/",',
      '      meta: { title: "Live UUID" },',
      '      body: <Counter reqId="static" />,',
      "      render: () => ({ body: <Counter reqId={crypto.randomUUID()} /> }),",
      "    },",
      "  ],",
      "};",
    ].join("\n"),
  );

  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }

  try {
    await cdp.waitFor(
      'document.querySelector(\'[data-testid="live-counter"]\')?.getAttribute("data-ready") === "true"',
    );
    await Bun.sleep(100);
    await cdp.evalJs(`(() => {
        window.__liveAlive = true;
        document.querySelector('[data-testid="inc"]').click();
        document.querySelector('[data-testid="inc"]').click();
      })()`);
    expect(await cdp.evalJs("document.querySelector('[data-testid=\"inc\"]').textContent")).toBe("2");

    writeFileSync(
      resolve(dir, "Counter.tsx"),
      readFileSync(resolve(dir, "Counter.tsx"), "utf8").replace("Counter v1", "Counter v2"),
    );
    await cdp.waitFor('document.querySelector(\'[data-testid="label"]\')?.textContent === "Counter v2"');
    expect(await cdp.evalJs("window.__liveAlive")).toBe(true);
    expect(await cdp.evalJs("document.querySelector('[data-testid=\"inc\"]').textContent")).toBe("2");
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 25_000);

test("every genuine reload reason emits reloadReason over WebSocket and logs in terminal", async () => {
  // Part A: verify liveReload reports the exact reloadReason for every fallback condition.
  const VOID = new Set(["meta", "link", "br", "hr", "img", "input"]);
  class MNode {
    parent: MEl | null = null;
    nodeType = 3;
    constructor(public text = "") {}
    get textContent() {
      return this.text;
    }
    set textContent(v: string) {
      this.text = v;
    }
    cloneNode() {
      return new MNode(this.text);
    }
    remove() {
      if (!this.parent) return;
      const i = this.parent.childNodes.indexOf(this);
      if (i !== -1) this.parent.childNodes.splice(i, 1);
      this.parent = null;
    }
    get outerHTML() {
      return this.text;
    }
  }
  class MEl extends MNode {
    override nodeType = 1;
    tagName: string;
    attrs = new Map<string, string>();
    childNodes: MNode[] = [];
    ownerDocument = {};
    style = { cssText: "" };
    role = "";
    onload: (() => void) | null = null;
    constructor(tag: string) {
      super("");
      this.tagName = tag.toLowerCase();
    }
    get id() {
      return this.attrs.get("id") ?? "";
    }
    set id(v: string) {
      this.attrs.set("id", v);
    }
    get href() {
      return this.attrs.get("href") ?? "";
    }
    set href(v: string) {
      this.attrs.set("href", v);
    }
    get dataset() {
      const out: Record<string, string> = {};
      for (const [k, v] of this.attrs) {
        if (k.startsWith("data-")) out[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
      }
      return out;
    }
    get attributes() {
      return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    append(...nodes: MNode[]) {
      for (const n of nodes) {
        n.remove();
        n.parent = this;
        this.childNodes.push(n);
      }
    }
    after(n: MNode) {
      if (!this.parent) return;
      n.remove();
      n.parent = this.parent;
      const i = this.parent.childNodes.indexOf(this);
      this.parent.childNodes.splice(i + 1, 0, n);
    }
    replaceChildren(...nodes: MNode[]) {
      for (const c of this.childNodes) c.parent = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    override get textContent(): string {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    override set textContent(v: string) {
      this.replaceChildren(...(v ? [new MNode(v)] : []));
    }
    override cloneNode(deep = false): MEl {
      const copy = new MEl(this.tagName);
      for (const [k, v] of this.attrs) copy.attrs.set(k, v);
      if (deep) for (const c of this.childNodes) copy.append(c instanceof MEl ? c.cloneNode(true) : c.cloneNode());
      return copy;
    }
    matches(sel: string): boolean {
      return sel.split(",").some((part) => {
        const s = part.trim();
        const tag = s.match(/^([a-zA-Z0-9-]+)/)?.[1]?.toLowerCase();
        if (tag && this.tagName !== tag) return false;
        const notMatch = s.match(/:not\(\[([^\]=^$*]+)(\^=|\$=|=)"([^"]*)"\]\)/);
        if (notMatch) {
          const val = this.getAttribute(notMatch[1]) ?? "";
          const op = notMatch[2];
          const hit =
            op === "^=" ? val.startsWith(notMatch[3]) : op === "$=" ? val.endsWith(notMatch[3]) : val === notMatch[3];
          if (hit) return false;
        }
        const stripped = s.replace(/:not\([^)]+\)/g, "");
        for (const m of stripped.matchAll(/\[([^\]=^$*]+)(?:(\^=|\$=|=)"([^"]*)")?\]/g)) {
          const val = this.getAttribute(m[1]);
          if (val === null) return false;
          if (m[2] === "=" && val !== m[3]) return false;
          if (m[2] === "^=" && !val.startsWith(m[3])) return false;
          if (m[2] === "$=" && !val.endsWith(m[3])) return false;
        }
        return true;
      });
    }
    querySelectorAll(sel: string): MEl[] {
      const out: MEl[] = [];
      const walk = (el: MEl) => {
        for (const c of el.childNodes)
          if (c instanceof MEl) {
            if (c.matches(sel)) out.push(c);
            walk(c);
          }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): MEl | null {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    override get outerHTML(): string {
      const a = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join("");
      if (VOID.has(this.tagName)) return `<${this.tagName}${a}>`;
      return `<${this.tagName}${a}>${this.childNodes.map((c) => c.outerHTML).join("")}</${this.tagName}>`;
    }
  }
  function parseMini(html: string) {
    const root = new MEl("root");
    const stack = [root];
    const tok = /<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>|([^<]+)/g;
    const attr = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m: RegExpExecArray | null;
    while ((m = tok.exec(html.replace(/<!doctype[^>]*>/i, "")))) {
      const top = stack[stack.length - 1];
      if (m[1]) {
        const close = m[1].toLowerCase();
        for (let i = stack.length - 1; i > 0; i--)
          if (stack[i].tagName === close) {
            stack.length = i;
            break;
          }
      } else if (m[2]) {
        const el = new MEl(m[2]);
        attr.lastIndex = 0;
        let a: RegExpExecArray | null;
        while ((a = attr.exec(m[3]))) el.setAttribute(a[1], a[2] ?? a[3] ?? a[4] ?? "");
        top.append(el);
        if (!m[4] && !VOID.has(el.tagName)) stack.push(el);
      } else if (m[5]) {
        top.append(new MNode(m[5]));
      }
    }
    return root.querySelector("html") ?? root;
  }

  async function expectReloadReason(
    initialHtml: string,
    nextHtml: string,
    expectedReason: string,
    opts?: { pubDelta?: boolean; status?: number; hmrReason?: string },
  ) {
    const docEl = parseMini(initialHtml);
    const reasons: string[] = [];
    let onMessage: ((e: { data: string }) => void) | undefined;
    const doc = {
      documentElement: docEl,
      get body() {
        return docEl.querySelector("body")!;
      },
      get title() {
        return docEl.querySelector("title")?.textContent ?? "";
      },
      set title(v: string) {
        const t = docEl.querySelector("title");
        if (t) t.textContent = v;
      },
      getElementById(id: string) {
        return docEl.querySelector(`[id="${id}"]`);
      },
      createElement(tag: string) {
        return new MEl(tag);
      },
      querySelector(sel: string) {
        return docEl.querySelector(sel);
      },
      importNode(n: MNode, deep: boolean) {
        return n instanceof MEl ? n.cloneNode(deep) : n.cloneNode();
      },
    };
    class FakeWs {
      readyState = 1;
      set onmessage(fn: (e: { data: string }) => void) {
        onMessage = fn;
      }
      onclose: (() => void) | null = null;
      send(raw: string) {
        const p = JSON.parse(raw) as { reloadReason?: string };
        if (p.reloadReason) reasons.push(p.reloadReason);
      }
    }
    const fakeFetch = async () =>
      new Response(nextHtml, { status: opts?.status ?? 200, headers: { "X-Bloodjet-Page": "1" } });
    const prevBj = (globalThis as { $bloodjet?: unknown }).$bloodjet;
    if (opts?.hmrReason) {
      (globalThis as { $bloodjet?: unknown }).$bloodjet = { update: async () => opts.hmrReason };
    }
    try {
      const fn = new Function(
        "document",
        "location",
        "performance",
        "DOMParser",
        "WebSocket",
        "fetch",
        `(${liveReload})(() => location.reload());`,
      );
      fn(
        doc,
        { href: "http://127.0.0.1:4381/", reload() {} },
        { getEntriesByType: () => [{ serverTiming: [{ name: "bloodjet", description: "b1" }] }] },
        class {
          parseFromString(h: string) {
            return { documentElement: parseMini(h) };
          }
        },
        FakeWs,
        fakeFetch,
      );
      onMessage?.({ data: JSON.stringify({ id: "b1", pub: 0 }) });
      await Bun.sleep(10);
      onMessage?.({
        data: JSON.stringify({
          id: "b2",
          pub: opts?.pubDelta ? 1 : 0,
          ...(opts?.hmrReason ? { hmr: [["/_bloodjet/a.js", "/_bloodjet/b.js"]] } : {}),
        }),
      });
      await Bun.sleep(15);
      expect(reasons).toContain(expectedReason);
    } finally {
      (globalThis as { $bloodjet?: unknown }).$bloodjet = prevBj;
    }
  }

  const base =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>T</title>' +
    '<link rel="stylesheet" href="/_bloodjet/a.css">' +
    '<script type="module" src="/_bloodjet/dev.js"></script></head><body><p>A</p></body></html>';

  await expectReloadReason(base, base.replace('lang="en"', 'lang="fr"'), "html attributes changed");
  await expectReloadReason(
    base,
    base.replace("<title>T</title>", '<meta name="x" content="1"><title>T</title>'),
    "head elements changed",
  );
  await expectReloadReason(base, base.replace("<p>A</p>", "<p>A</p><script>1</script>"), "inline body script changed");
  await expectReloadReason(
    base,
    base.replace("<p>A</p>", '<div data-island="0"></div><p>A</p>'),
    "island count changed",
  );
  await expectReloadReason(
    base.replace("<p>A</p>", `<div data-island="0" data-props='{"a":1}'></div>`),
    base.replace("<p>A</p>", `<div data-island="0" data-props='{"a":2}'></div>`),
    "island props or order changed",
  );
  await expectReloadReason(
    base,
    base.replace("</head>", '<link rel="stylesheet" href="/_bloodjet/b.css"></head>'),
    "stylesheet count changed",
  );
  await expectReloadReason(
    base.replace("</head>", '<link rel="stylesheet" href="/public.css"></head>'),
    base.replace("</head>", '<link rel="stylesheet" href="/public.css"></head>'),
    "public stylesheet changed",
    { pubDelta: true },
  );
  await expectReloadReason(
    '<!doctype html><html data-bloodjet-error="e1"><head><title>E</title></head><body><pre>Err</pre></body></html>',
    base,
    "recovered from error",
  );
  await expectReloadReason(
    base.replace("</head>", '<script type="module" src="/_bloodjet/a.js"></script></head>'),
    base.replace("</head>", '<script type="module" src="/_bloodjet/b.js"></script></head>'),
    "enhance module has no cleanup function",
    { hmrReason: "enhance module has no cleanup function" },
  );

  // Part B: verify dev-server.ts prints "  reloaded (<reason>)" to terminal when WebSocket sends reloadReason.
  const dir = makeTmp("reload-log");
  writeFileSync(
    resolve(dir, "site.tsx"),
    'export default { pages: [{ path: "/", meta: { title: "Hi" }, body: "ok" }] };',
  );
  const logged: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  const server = await dev(dir, 0, { logBuilds: true });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/_bloodjet/dev.js`, {
      headers: { Origin: `http://127.0.0.1:${server.port}` },
    } as unknown as string[]);
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ reloadReason: "enhance module has no cleanup function" }));
    await Bun.sleep(40);
    ws.close();
    expect(logged.some((line) => line.includes("reloaded (enhance module has no cleanup function)"))).toBe(true);
  } finally {
    console.log = origLog;
    await server.stop(true);
  }
});

test("200 mixed edits match fresh build, live open page & flat memory", async () => {
  const dir = makeTmp("mixed200");
  mkdirSync(resolve(dir, "public"), { recursive: true });
  writeFileSync(resolve(dir, "tokens.css"), ":root { --c: rgb(1, 2, 3); }\n");
  writeFileSync(resolve(dir, "style.css"), '@import "./tokens.css";\nbody { color: var(--c); }\n');
  writeFileSync(resolve(dir, "shared.ts"), 'export const LABEL = "shared-0";\n');
  writeFileSync(
    resolve(dir, "IslandOne.tsx"),
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      'import { LABEL } from "./shared";',
      'function IslandOne() { const [n] = useState(0); return <button id="i1">{LABEL}:{n}</button>; }',
      'export const hydrate = "load"; export default IslandOne;',
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "IslandTwo.tsx"),
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      'import { LABEL } from "./shared";',
      'function IslandTwo() { const [n] = useState(1); return <span id="i2">{LABEL}:{n}</span>; }',
      'export const hydrate = "load"; export default IslandTwo;',
    ].join("\n"),
  );
  writeFileSync(resolve(dir, "article.ts"), 'export const ARTICLE = "Article v0";\n');
  const writeSite = (extra?: { pagePath: string; compImport: string; compTag: string }) =>
    writeFileSync(
      resolve(dir, "site.tsx"),
      [
        'import IslandOne from "./IslandOne";',
        'import IslandTwo from "./IslandTwo";',
        'import { ARTICLE } from "./article";',
        'import { LABEL } from "./shared";',
        extra ? extra.compImport : "",
        "export default {",
        '  style: "./style.css",',
        "  pages: [",
        '    { path: "/", meta: { title: "Home" }, ' +
          'body: <main><h1 id="art">{ARTICLE}</h1><p id="lbl">{LABEL}</p><IslandOne /></main> },',
        '    { path: "/two/", meta: { title: "Two" }, body: <main><IslandTwo /></main> },',
        extra
          ? `    { path: ${JSON.stringify(extra.pagePath)}, meta: { title: "Extra" }, ` +
            `body: <main>${extra.compTag}</main> },`
          : "",
        "  ],",
        "};",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  writeSite();

  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  const site = devSite(dir);
  try {
    await site.load();
    if (cdp) {
      await cdp.waitFor('!!document.querySelector("#i1") && !!globalThis.$bloodjet');
      await Bun.sleep(150);
    }
    Bun.gc(true);
    const memStart = process.memoryUsage().heapUsed;
    let extraState: "none" | "added" | "renamed" = "none";

    for (let i = 1; i <= 200; i++) {
      const kind = i % 10;
      if (kind === 1) {
        writeFileSync(
          resolve(dir, "style.css"),
          `@import "./tokens.css";\nbody { color: var(--c); padding: ${i}px; }\n`,
        );
        await site.check();
      } else if (kind === 2) {
        const g = (i * 11) % 250;
        writeFileSync(resolve(dir, "tokens.css"), `:root { --c: rgb(1, ${g}, 3); }\n`);
        await site.check();
      } else if (kind === 3) {
        writeFileSync(
          resolve(dir, "IslandOne.tsx"),
          [
            '"use client";',
            'import { useState } from "preact/hooks";',

            'import { LABEL } from "./shared";',
            `function IslandOne() { const [n] = useState(0); return <button id="i1">v${i}:{LABEL}:{n}</button>; }`,
            'export const hydrate = "load"; export default IslandOne;',
          ].join("\n"),
        );
        await site.check();
      } else if (kind === 4) {
        writeFileSync(resolve(dir, "shared.ts"), `export const LABEL = "shared-${i}";\n`);
        await site.check();
      } else if (kind === 5) {
        writeFileSync(resolve(dir, "article.ts"), `export const ARTICLE = "Article v${i}";\n`);
        await site.check();
      } else if (kind === 6) {
        writeFileSync(resolve(dir, "ExtraComp.tsx"), `export function ExtraComp() { return <p>extra-${i}</p>; }\n`);
        writeFileSync(resolve(dir, "public/note.txt"), `note-${i}`);
        writeSite({
          pagePath: "/extra/",
          compImport: 'import { ExtraComp } from "./ExtraComp";',
          compTag: "<ExtraComp />",
        });
        extraState = "added";
        await site.check();
      } else if (kind === 7 && extraState === "added") {
        renameSync(resolve(dir, "ExtraComp.tsx"), resolve(dir, "RenamedComp.tsx"));
        writeFileSync(
          resolve(dir, "RenamedComp.tsx"),
          `export function RenamedComp() { return <p>renamed-${i}</p>; }\n`,
        );
        writeSite({
          pagePath: "/renamed/",
          compImport: 'import { RenamedComp } from "./RenamedComp";',
          compTag: "<RenamedComp />",
        });
        extraState = "renamed";
        await site.check();
      } else if (kind === 8 && extraState !== "none") {
        const f = extraState === "renamed" ? "RenamedComp.tsx" : "ExtraComp.tsx";
        if (existsSync(resolve(dir, f))) unlinkSync(resolve(dir, f));
        if (existsSync(resolve(dir, "public/note.txt"))) unlinkSync(resolve(dir, "public/note.txt"));
        writeSite();
        extraState = "none";
        await site.check();
      } else if (kind === 9) {
        const target = i % 20 === 9 ? resolve(dir, "IslandOne.tsx") : resolve(dir, "article.ts");
        const prev = readFileSync(target, "utf8");
        writeFileSync(target, "export const BROKEN = {{{;\n");
        let threw = false;
        try {
          await site.check();
        } catch {
          threw = true;
        }
        expect(threw).toBe(true);
        writeFileSync(target, prev);
        await site.check();
      } else {
        writeFileSync(resolve(dir, "article.ts"), `export const ARTICLE = "Checkpoint ${i}";\n`);
        const snap = await site.load();
        if (i % 50 === 0) {
          await assertSnapshotMatchesFreshBuild(dir, snap.files);
          if (cdp) {
            await cdp.waitFor(
              `document.querySelector("#art")?.textContent === "Checkpoint ${i}" && ` +
                `document.querySelector("#i1")?.textContent === "v${i - 7}:shared-${i - 6}:0"`,
            );
            const openArt = await cdp.evalJs<string>('document.querySelector("#art")?.textContent');
            const openLbl = await cdp.evalJs<string>('document.querySelector("#lbl")?.textContent');
            const openIsl = await cdp.evalJs<string>('document.querySelector("#i1")?.textContent');
            const freshHtml = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
            expect(freshHtml).toContain(openArt);
            expect(freshHtml).toContain(openLbl);
            expect(freshHtml).toContain(openIsl);
          }
        }
      }
    }

    // Final byte-for-byte parity AND open-page vs fresh-load parity after all 200 mixed edits!
    const finalSnap = await site.load();
    await assertSnapshotMatchesFreshBuild(dir, finalSnap.files);
    if (cdp) {
      await cdp.waitFor(
        'document.querySelector("#art")?.textContent === "Checkpoint 200" && ' +
          'document.querySelector("#i1")?.textContent === "v193:shared-194:0"',
      );
      const openArt = await cdp.evalJs<string>('document.querySelector("#art")?.textContent');
      const openLbl = await cdp.evalJs<string>('document.querySelector("#lbl")?.textContent');
      const openIsl = await cdp.evalJs<string>('document.querySelector("#i1")?.textContent');
      const openColor = await cdp.evalJs<string>("getComputedStyle(document.body).color");
      const freshHtml = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
      expect(openArt).toBe("Checkpoint 200");
      expect(freshHtml).toContain(openArt);
      expect(freshHtml).toContain(openLbl);
      expect(freshHtml).toContain(openIsl);
      expect(openColor).toBe("rgb(1, 112, 3)");
    }

    Bun.gc(true);
    const memEnd = process.memoryUsage().heapUsed;
    const growthMb = (memEnd - memStart) / (1024 * 1024);
    expect(growthMb, `heap grew by ${growthMb.toFixed(1)} MB over 200 edits`).toBeLessThan(80);
  } finally {
    if (cdp) await cdp.close();
    await server.stop(true);
    site.close();
  }
}, 90_000);

test("Chromium: all island forms update in-place (state kept on match, remount on hook change)", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("all-island-forms");
  const sibling = resolve(dir, "Sibling.tsx");
  const f1 = resolve(dir, "InlineNamed.tsx");
  const f2 = resolve(dir, "InlineArrow.tsx");
  const f3 = resolve(dir, "SeparateFn.tsx");
  const f4 = resolve(dir, "NamedExport.tsx");
  const f5 = resolve(dir, "MemoRoot.tsx");
  const f6 = resolve(dir, "ForwardRefRoot.tsx");
  const f7 = resolve(dir, "CompatRoot.tsx");

  writeFileSync(
    sibling,
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      "function Sibling() {",
      "  const [n, setN] = useState(0);",
      '  return <button id="sib" onClick={() => setN((v) => v + 1)}>sib {n}</button>;',
      "}",
      'export const hydrate = "load"; export default Sibling;',
    ].join("\n"),
  );
  const src1 = [
    '"use client";',
    'import { useState } from "preact/hooks";',

    "export const hydrate = 'load'; export default function InlineNamed() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f1" onClick={() => setN((v) => v + 1)}>f1-v1 {n}</button>;',
    "}",
  ].join("\n");
  const src2 = [
    '"use client";',
    'import { useState } from "preact/hooks";',

    "export default () => {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f2" onClick={() => setN((v) => v + 1)}>f2-v1 {n}</button>;',
    "}",
  ].join("\n");
  const src3 = [
    '"use client";',
    'import { useState } from "preact/hooks";',

    "function SeparateFn() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f3" onClick={() => setN((v) => v + 1)}>f3-v1 {n}</button>;',
    "}",
    'export const hydrate = "load"; export default SeparateFn;',
  ].join("\n");
  const src4 = [
    '"use client";',
    'import { useState } from "preact/hooks";',

    "export const hydrate = 'load'; export function NamedBtn() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f4" onClick={() => setN((v) => v + 1)}>f4-v1 {n}</button>;',
    "}",
  ].join("\n");
  const src5 = [
    '"use client";',
    'import { memo, useState } from "preact/compat";',

    "const MemoRoot = memo(function MemoRootInner() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f5" onClick={() => setN((v) => v + 1)}>f5-v1 {n}</button>;',
    "});",
    'export const hydrate = "load"; export default MemoRoot;',
  ].join("\n");
  const src6 = [
    '"use client";',
    'import { forwardRef, useState } from "preact/compat";',

    "const FwdRoot = forwardRef<HTMLButtonElement, Record<string, unknown>>(function FwdRootInner(_p, ref) {",
    "  const [n, setN] = useState(0);",
    '  return <button ref={ref} id="f6" onClick={() => setN((v) => v + 1)}>f6-v1 {n}</button>;',
    "});",
    'export const hydrate = "load"; export default FwdRoot;',
  ].join("\n");
  const src7 = [
    '"use client";',
    'import { useState } from "preact/compat";',

    "export const hydrate = 'load'; export default function CompatRoot() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f7" onClick={() => setN((v) => v + 1)}>f7-v1 {n}</button>;',
    "}",
  ].join("\n");

  writeFileSync(f1, src1);
  writeFileSync(f2, src2);
  writeFileSync(f3, src3);
  writeFileSync(f4, src4);
  writeFileSync(f5, src5);
  writeFileSync(f6, src6);
  writeFileSync(f7, src7);
  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import Sibling from "./Sibling";',
      'import InlineNamed from "./InlineNamed";',
      'import InlineArrow from "./InlineArrow";',
      'import SeparateFn from "./SeparateFn";',
      'import { NamedBtn } from "./NamedExport";',
      'import MemoRoot from "./MemoRoot";',
      'import FwdRoot from "./ForwardRefRoot";',
      'import CompatRoot from "./CompatRoot";',
      "export default {",
      "  pages: [{",
      '    path: "/",',
      '    meta: { title: "All Island Forms" },',
      "    body: <main><Sibling /><InlineNamed /><InlineArrow /><SeparateFn />" +
        "<NamedBtn /><MemoRoot /><FwdRoot /><CompatRoot /></main>,",
      "  }],",
      "};",
    ].join("\n"),
  );

  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }

  try {
    await cdp.waitFor('!!document.querySelector("#f7")?.__e');
    await Bun.sleep(200);
    await cdp.evalJs(`(() => {
      window.__formsAlive = true;
      for (const id of ["sib", "f1", "f2", "f3", "f4", "f5", "f6", "f7"]) {
        document.querySelector("#" + id).click();
        document.querySelector("#" + id).click();
      }
    })()`);
    expect(await cdp.evalJs('document.querySelector("#sib")?.textContent')).toBe("sib 2");

    const cases: [string, string, string][] = [
      ["f1", f1, src1],
      ["f2", f2, src2],
      ["f3", f3, src3],
      ["f4", f4, src4],
      ["f5", f5, src5],
      ["f6", f6, src6],
      ["f7", f7, src7],
    ];
    for (const [id, file, src] of cases) {
      // 1. Text edit: must update in place AND keep state (n === 2) AND zero reload!
      writeFileSync(file, src.replace(`${id}-v1`, `${id}-v2`));
      await cdp.waitFor(`document.querySelector("#${id}")?.textContent?.includes("${id}-v2")`);
      expect(await cdp.evalJs("window.__formsAlive")).toBe(true);
      expect(await cdp.evalJs(`document.querySelector("#${id}")?.textContent`)).toBe(`${id}-v2 2`);
      expect(await cdp.evalJs('document.querySelector("#sib")?.textContent')).toBe("sib 2");

      // 2. Hook added: must remount ONLY this island (n resets to 0, extra hook shows) while sibling keeps state!
      const withHook = src
        .replace("const [n, setN] = useState(0);", 'const [tag] = useState("H"); const [n, setN] = useState(0);')
        .replace(`${id}-v1 {n}`, `${id}-hook {tag} {n}`);
      writeFileSync(file, withHook);
      await cdp.waitFor(`document.querySelector("#${id}")?.textContent?.includes("${id}-hook")`);
      expect(await cdp.evalJs("window.__formsAlive")).toBe(true);
      expect(await cdp.evalJs(`document.querySelector("#${id}")?.textContent`)).toBe(`${id}-hook H 0`);
      expect(await cdp.evalJs('document.querySelector("#sib")?.textContent')).toBe("sib 2");
    }
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 45_000);

test("Chromium: shared lib updates both sides, error recovery keeps state, rapid edits & zero leak", async () => {
  if (hasNoChromium()) return;
  const { options } = await import("preact");
  const vnodeBefore = options.vnode;
  const dir = makeTmp("shared-and-recover");
  writeFileSync(resolve(dir, "base.css"), "p { color: rgb(9, 9, 9); }\n");
  writeFileSync(resolve(dir, "style.css"), '@import "./base.css";\nh1 { color: rgb(1, 1, 1); }\n');
  writeFileSync(resolve(dir, "lib.ts"), 'export const word = "libA";\n');
  const childSrc =
    'import { useState } from "preact/hooks";\n' +
    'import { word } from "./lib";\n' +
    "export function Child() { const [n, s] = useState(0); " +
    'return <button id="c" onClick={() => s(n + 1)}>child1 {word} {n}</button>; }\n';
  const isleSrc =
    '"use client";\n' +
    'import { useState } from "preact/hooks";\n' +
    'import { Child } from "./child";\n' +
    "export const hydrate = 'load'; export default function Isle() { const [n, s] = useState(0); " +
    'return <div><button id="b" onClick={() => s((v) => v + 1)}>isle1 {n}</button><Child /></div>; }\n';
  writeFileSync(resolve(dir, "child.tsx"), childSrc);
  writeFileSync(resolve(dir, "isle.tsx"), isleSrc);
  writeFileSync(
    resolve(dir, "text.tsx"),
    'import { word } from "./lib";\nexport const Text = () => <p id="t">text1 {word}</p>;\n',
  );
  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import Isle from "./isle";',
      'import { Text } from "./text";',
      "export default {",
      '  style: "./style.css",',
      '  pages: [{ path: "/", meta: { title: "Shared" }, body: <main><h1>H</h1><Text /><Isle /></main> }],',
      "};",
    ].join("\n"),
  );

  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }

  try {
    await cdp.waitFor('!!document.querySelector("#c")?.__e');
    await Bun.sleep(150);
    await cdp.evalJs(
      "(() => { window.__alive = true; " +
        'document.querySelector("#b").click(); document.querySelector("#b").click(); ' +
        'document.querySelector("#c").click(); })()',
    );
    expect(await cdp.evalJs('["#t", "#b", "#c"].map((s) => document.querySelector(s)?.textContent)')).toEqual([
      "text1 libA",
      "isle1 2",
      "child1 libA 1",
    ]);

    // 1. Shared lib edit must update BOTH static #t AND island child #c, with 0 reloads & state kept!
    writeFileSync(resolve(dir, "lib.ts"), 'export const word = "libB";\n');
    await cdp.waitFor(
      'document.querySelector("#t")?.textContent?.includes("libB") && ' +
        'document.querySelector("#c")?.textContent?.includes("libB")',
    );
    expect(await cdp.evalJs("window.__alive")).toBe(true);
    expect(await cdp.evalJs('["#t", "#b", "#c"].map((s) => document.querySelector(s)?.textContent)')).toEqual([
      "text1 libB",
      "isle1 2",
      "child1 libB 1",
    ]);

    // 2. Syntax error overlay + recovery must NOT reload and must keep state!
    writeFileSync(resolve(dir, "child.tsx"), childSrc.replace("return <", "return <<"));
    await cdp.waitFor('!!document.getElementById("bloodjet-error")');
    writeFileSync(resolve(dir, "child.tsx"), childSrc.replace("child1", "child4"));
    await cdp.waitFor(
      '!document.getElementById("bloodjet-error") && document.querySelector("#c")?.textContent?.includes("child4")',
    );
    expect(await cdp.evalJs("window.__alive")).toBe(true);
    expect(
      await cdp.evalJs('[document.querySelector("#b")?.textContent, document.querySelector("#c")?.textContent]'),
    ).toEqual(["isle1 2", "child4 libB 1"]);

    // 3. 10 rapid same-length saves must land cleanly on rapid9 with state kept!
    for (let i = 0; i < 10; i++) {
      writeFileSync(resolve(dir, "isle.tsx"), isleSrc.replace("isle1", `rapid${i}`));
    }
    await cdp.waitFor('document.querySelector("#b")?.textContent?.includes("rapid9")');
    expect(await cdp.evalJs("window.__alive")).toBe(true);
    expect(await cdp.evalJs('document.querySelector("#b")?.textContent')).toBe("rapid9 2");

    // 4. Open page must match a fresh HTTP load!
    const freshHtml = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
    expect(freshHtml).toContain("text1 libB");
    expect(freshHtml).toContain("rapid9");
    expect(freshHtml).toContain("child4");

    // 5. Verify zero preact.options.vnode leak into the outer process!
    expect(options.vnode).toBe(vnodeBefore);
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 30_000);

test("Chromium: an open page keeps running through broken saves, in client and server files", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("broken-saves");
  const counter = (name: string, label: string, tag = "button") =>
    '"use client";\nimport { useState } from "preact/hooks";\n' +
    `export default function ${name}() { const [n, set] = useState(0); ` +
    `return <${tag} id="${name}" onClick={() => set(n + 1)}>${label} {n}</button>; }\n`;
  const files = { left: resolve(dir, "Left.tsx"), right: resolve(dir, "Right.tsx"), text: resolve(dir, "text.tsx") };
  const text = (label: string) => `export const Text = () => <p id="Text">${label}</p>;\n`;
  writeFileSync(files.left, counter("Left", "left1"));
  writeFileSync(files.right, counter("Right", "right1"));
  writeFileSync(files.text, text("text1"));
  // The page changes its own <html>, so taking the new HTML would mean a reload.
  writeFileSync(
    resolve(dir, "site.tsx"),
    `import Left from "./Left";
import Right from "./Right";
import { Text } from "./text";
const body = <main><script dangerouslySetInnerHTML={{ __html: "document.documentElement.dataset.ready = '1'" }} />
  <Text /><Left /><Right /></main>;
export default { pages: [{ path: "/", og: false, meta: { title: "Broken saves" }, body }] };`,
  );

  const server = await dev(dir, 0);
  const url = `http://127.0.0.1:${server.port}/`;
  const cdp = (await openCdp(url))!;
  const hasError = '!!document.getElementById("bloodjet-error")';
  const shows = (id: string, label: string) => `document.getElementById("${id}")?.textContent === "${label}"`;
  try {
    await cdp.waitFor('!!document.querySelector("#Right")?.__e');
    await Bun.sleep(150);
    await cdp.evalJs('window.__alive = true; document.querySelector("#Left").click()');
    await cdp.waitFor(shows("Left", "left1 1"));

    // One good and one broken save. Neither shows until both build, and then neither is missing.
    writeFileSync(files.left, counter("Left", "left2"));
    writeFileSync(files.right, counter("Right", "right2", "<"));
    await cdp.waitFor(hasError);
    const whileBroken = await fetch(url);
    expect(whileBroken.status).toBe(500);
    expect(await whileBroken.text()).toContain("Right.tsx");
    writeFileSync(files.right, counter("Right", "right3"));
    await cdp.waitFor(`!(${hasError}) && ${shows("Left", "left2 1")} && ${shows("Right", "right3 0")}`);
    expect(await cdp.evalJs("window.__alive")).toBe(true);

    writeFileSync(files.text, text("text2").replace("</p>", "</q>"));
    await cdp.waitFor(hasError);
    expect(await cdp.evalJs("window.__alive")).toBe(true);
    writeFileSync(files.text, text("text3"));
    await cdp.waitFor(`!(${hasError})`);
    const fixed = await (await fetch(url)).text();
    for (const label of ["text3", "left2", "right3"]) expect(fixed).toContain(label);
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 30_000);

test("Chromium: open page matches fresh load across mixed CSS/static/island/shared/error edits", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("open-page-parity");
  writeFileSync(resolve(dir, "style.css"), "h1 { color: rgb(10, 20, 30); }\n");
  writeFileSync(resolve(dir, "shared.ts"), 'export const VER = "v0";\n');
  writeFileSync(
    resolve(dir, "Widget.tsx"),
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      'import { VER } from "./shared";',
      "export const hydrate = 'load'; export default function Widget() { const [n, s] = useState(0); " +
        'return <button id="w" onClick={() => s(n + 1)}>w:{VER}:{n}</button>; }',
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import Widget from "./Widget";',
      'import { VER } from "./shared";',
      "export default {",
      '  style: "./style.css",',
      '  pages: [{ path: "/", meta: { title: "Parity" }, body: <main><h1 id="h">head:{VER}</h1><Widget /></main> }],',
      "};",
    ].join("\n"),
  );

  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }

  try {
    await cdp.waitFor('!!document.querySelector("#w")?.__e');
    await Bun.sleep(150);
    await cdp.evalJs('document.querySelector("#w").click()');

    for (let i = 1; i <= 25; i++) {
      const k = i % 5;
      if (k === 1) {
        const g = (i * 7) % 250;
        writeFileSync(resolve(dir, "style.css"), `h1 { color: rgb(10, ${g}, 30); }\n`);
        await cdp.waitFor(`getComputedStyle(document.querySelector("#h")).color === "rgb(10, ${g}, 30)"`);
      } else if (k === 2) {
        writeFileSync(resolve(dir, "shared.ts"), `export const VER = "v${i}";\n`);
        await cdp.waitFor(
          `document.querySelector("#h")?.textContent === "head:v${i}" && ` +
            `document.querySelector("#w")?.textContent?.includes(":v${i}:")`,
        );
      } else if (k === 3) {
        writeFileSync(
          resolve(dir, "Widget.tsx"),
          [
            '"use client";',
            'import { useState } from "preact/hooks";',

            'import { VER } from "./shared";',
            "export const hydrate = 'load'; export default function Widget() { const [n, s] = useState(0); " +
              `return <button id="w" onClick={() => s(n + 1)}>w${i}:{VER}:{n}</button>; }`,
          ].join("\n"),
        );
        await cdp.waitFor(`document.querySelector("#w")?.textContent?.startsWith("w${i}:")`);
      } else if (k === 4) {
        // Syntax error & recovery
        const cur = readFileSync(resolve(dir, "shared.ts"), "utf8");
        writeFileSync(resolve(dir, "shared.ts"), "export const VER = {{{;\n");
        await cdp.waitFor('!!document.getElementById("bloodjet-error")');
        writeFileSync(resolve(dir, "shared.ts"), cur);
        // The error page reloads on recovery: wait for the real page, not just for the overlay to be gone.
        await cdp.waitFor('!document.getElementById("bloodjet-error") && !!document.querySelector("#w")?.__e');
      } else {
        // Compare live open-page text & style against a brand-new HTTP fetch!
        const liveHead = await cdp.evalJs<string>('document.querySelector("#h")?.textContent');
        const liveBtn = await cdp.evalJs<string>('document.querySelector("#w")?.textContent');
        const freshHtml = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
        expect(freshHtml).toContain(liveHead);
        expect(freshHtml).toContain(liveBtn.split(":").slice(0, 2).join(":"));
      }
    }
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 45_000);

test("Chromium: static edit morph preserves focus, selection, open details/dialog & static inputs", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("morph-state");
  writeFileSync(
    resolve(dir, "FormIsle.tsx"),
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      "export const hydrate = 'load'; export default function FormIsle() {",
      '  const [v, s] = useState("");',
      '  return <label>f <input id="in" value={v} ' +
        "onInput={(e) => s((e.currentTarget as HTMLInputElement).value)} /></label>;",
      "}",
    ].join("\n"),
  );
  const makeSite = (stat: string, wrap = "div") =>
    [
      'import FormIsle from "./FormIsle";',
      "export default {",
      "  pages: [{",
      '    path: "/",',
      '    meta: { title: "Morph" },',
      "    body: (",
      "      <main>",
      `        <p id="stat">${stat}</p>`,
      `        <${wrap} id="wrap">`,
      '          <details id="det"><summary>s</summary>x</details>',
      '          <dialog id="dlg">hi</dialog>',
      '          <input id="s-in" defaultValue="init" />',
      '          <input id="s-cb" type="checkbox" />',
      '          <select id="s-sel"><option value="a">A</option><option value="b">B</option></select>',
      '          <textarea id="s-ta" defaultValue="raw" />',
      `        </${wrap}>`,
      "        <FormIsle />",
      "      </main>",
      "    ),",
      "  }],",
      "};",
    ].join("\n");
  writeFileSync(resolve(dir, "site.tsx"), makeSite("stat"));

  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }

  try {
    await cdp.waitFor('!!document.querySelector("#in")?.__e');
    await Bun.sleep(150);
    await cdp.evalJs(`(() => {
      window.__alive = true;
      window.__detNode = document.querySelector("#det");
      window.__inNode = document.querySelector("#in");
      document.querySelector("#det summary").click();
      document.querySelector("#dlg").show();
      const setVal = (sel, v) => {
        const el = document.querySelector(sel);
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal("#in", "typed");
      setVal("#s-in", "static-typed");
      setVal("#s-ta", "notes-typed");
      document.querySelector("#s-cb").checked = true;
      document.querySelector("#s-sel").value = "b";
      const inp = document.querySelector("#in");
      inp.focus();
      inp.setSelectionRange(1, 4);
    })()`);

    const readSnap = () =>
      cdp.evalJs<{
        alive: boolean;
        stat: string;
        focus: string;
        sel: [number, number];
        inVal: string;
        detOpen: boolean;
        dlgOpen: boolean;
        sIn: string;
        sCb: boolean;
        sSel: string;
        sTa: string;
        sameDet: boolean;
        sameIn: boolean;
      }>(`({
        alive: !!window.__alive,
        stat: document.querySelector("#stat")?.textContent ?? "",
        focus: document.activeElement?.id ?? "",
        sel: [document.activeElement?.selectionStart ?? -1, document.activeElement?.selectionEnd ?? -1],
        inVal: document.querySelector("#in")?.value ?? "",
        detOpen: !!document.querySelector("#det")?.open,
        dlgOpen: !!document.querySelector("#dlg")?.open,
        sIn: document.querySelector("#s-in")?.value ?? "",
        sCb: !!document.querySelector("#s-cb")?.checked,
        sSel: document.querySelector("#s-sel")?.value ?? "",
        sTa: document.querySelector("#s-ta")?.value ?? "",
        sameDet: document.querySelector("#det") === window.__detNode,
        sameIn: document.querySelector("#in") === window.__inNode,
      })`);

    // 1. Static text edit: untouched nodes stay exact same DOM identity, focus+selection+open+form values all survive!
    writeFileSync(resolve(dir, "site.tsx"), makeSite("stat2"));
    await cdp.waitFor('document.querySelector("#stat")?.textContent === "stat2"');
    expect(await readSnap()).toEqual({
      alive: true,
      stat: "stat2",
      focus: "in",
      sel: [1, 4],
      inVal: "typed",
      detOpen: true,
      dlgOpen: true,
      sIn: "static-typed",
      sCb: true,
      sSel: "b",
      sTa: "notes-typed",
      sameDet: true,
      sameIn: true,
    });

    // 2. Tag replacement (div -> section on #wrap): state is restored on replaced static nodes & island stays focused!
    writeFileSync(resolve(dir, "site.tsx"), makeSite("stat3", "section"));
    await cdp.waitFor(
      'document.querySelector("section#wrap") && ' + 'document.querySelector("#stat")?.textContent === "stat3"',
    );
    const afterWrap = await readSnap();
    expect(afterWrap.alive).toBe(true);
    expect(afterWrap.stat).toBe("stat3");
    expect(afterWrap.focus).toBe("in");
    expect(afterWrap.sel).toEqual([1, 4]);
    expect(afterWrap.inVal).toBe("typed");
    expect(afterWrap.detOpen).toBe(true);
    expect(afterWrap.dlgOpen).toBe(true);
    expect(afterWrap.sIn).toBe("static-typed");
    expect(afterWrap.sCb).toBe(true);
    expect(afterWrap.sSel).toBe("b");
    expect(afterWrap.sTa).toBe("notes-typed");
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 30_000);

test("Chromium: Site.navigation keeps 0 reloads & state on edits after soft nav", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("nav-hmr");
  writeFileSync(resolve(dir, "style.css"), "h1 { color: rgb(10, 20, 30); }\n");
  writeFileSync(resolve(dir, "shared.ts"), 'export const TAG = "tagA";\n');
  writeFileSync(
    resolve(dir, "ShellIsle.tsx"),
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      "export const hydrate = 'load'; export default function ShellIsle() {",
      "  const [n, s] = useState(0);",
      '  return <button id="sh" onClick={() => s((v) => v + 1)}>sh1 {n}</button>;',
      "}",
    ].join("\n"),
  );
  const pageBIsleSrc = [
    '"use client";',
    'import { useState } from "preact/hooks";',

    'import { TAG } from "./shared";',
    "export const hydrate = 'load'; export default function PageBIsle() {",
    "  const [n, s] = useState(0);",
    '  return <button id="pb" onClick={() => s((v) => v + 1)}>pb1 {TAG} {n}</button>;',
    "}",
  ].join("\n");
  writeFileSync(resolve(dir, "PageBIsle.tsx"), pageBIsleSrc);
  const makeSite = (statB: string) =>
    [
      'import ShellIsle from "./ShellIsle";',
      'import PageBIsle from "./PageBIsle";',
      'import { TAG } from "./shared";',
      "export default {",
      '  origin: "https://a.example",',
      '  style: "./style.css",',
      "  navigation: true,",
      "  layout: ({ children }: { children: any }) => (",
      '    <div><header><ShellIsle /><a id="go-b" href="/b/">Go B</a></header>{children}</div>',
      "  ),",
      "  pages: [",
      '    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },',
      "    {",
      '      path: "/b/",',
      '      meta: { title: "Page B" },',
      "      body: (",
      "        <main>",
      '          <h1 id="bh">Page B</h1>',
      `          <p id="bstat">${statB} {TAG}</p>`,
      '          <details id="bdet"><summary>s</summary>x</details>',
      "          <PageBIsle />",
      "        </main>",
      "      ),",
      "    },",
      "  ],",
      "};",
    ].join("\n");
  writeFileSync(resolve(dir, "site.tsx"), makeSite("statB1"));

  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }

  try {
    await cdp.waitFor('!!document.querySelector("#sh")?.__e');
    await Bun.sleep(200);
    await cdp.evalJs('(() => { window.__navAlive = true; document.querySelector("#sh").click(); })()');
    expect(await cdp.evalJs('document.querySelector("#sh")?.textContent')).toBe("sh1 1");

    // Client-side soft navigation from / -> /b/
    await cdp.evalJs('document.querySelector("#go-b").click()');
    await cdp.waitFor('location.pathname === "/b/" && !!document.querySelector("#pb")?.__e');
    await Bun.sleep(200);
    expect(await cdp.evalJs("window.__navAlive")).toBe(true);

    // Mutate state on /b/ (PageBIsle + open <details>)
    await cdp.evalJs(
      '(() => { document.querySelector("#pb").click(); document.querySelector("#pb").click(); ' +
        'document.querySelector("#bdet summary").click(); })()',
    );
    expect(await cdp.evalJs('document.querySelector("#pb")?.textContent')).toBe("pb1 tagA 2");

    // 1. CSS edit after soft nav: 0 reloads, state kept!
    writeFileSync(resolve(dir, "style.css"), "h1 { color: rgb(0, 129, 0); }\n");
    await cdp.waitFor('getComputedStyle(document.querySelector("#bh")).color === "rgb(0, 129, 0)"');
    expect(await cdp.evalJs("window.__navAlive")).toBe(true);
    expect(await cdp.evalJs('document.querySelector("#pb")?.textContent')).toBe("pb1 tagA 2");
    expect(await cdp.evalJs('!!document.querySelector("#bdet")?.open')).toBe(true);

    // 2. Island edit on /b/ after soft nav: 0 reloads, state kept!
    writeFileSync(resolve(dir, "PageBIsle.tsx"), pageBIsleSrc.replace("pb1", "pb2"));
    await cdp.waitFor('document.querySelector("#pb")?.textContent?.includes("pb2")');
    expect(await cdp.evalJs("window.__navAlive")).toBe(true);
    expect(await cdp.evalJs('document.querySelector("#pb")?.textContent')).toBe("pb2 tagA 2");

    // 3. Static text edit on /b/ after soft nav: 0 reloads, open <details> + island state kept!
    writeFileSync(resolve(dir, "site.tsx"), makeSite("statB2"));
    await cdp.waitFor('document.querySelector("#bstat")?.textContent?.includes("statB2")');
    expect(await cdp.evalJs("window.__navAlive")).toBe(true);
    expect(await cdp.evalJs('document.querySelector("#pb")?.textContent')).toBe("pb2 tagA 2");
    expect(await cdp.evalJs('!!document.querySelector("#bdet")?.open')).toBe(true);

    // 4. Shared lib edit on /b/ after soft nav: BOTH static #bstat and island #pb update, 0 reloads, state kept!
    writeFileSync(resolve(dir, "shared.ts"), 'export const TAG = "tagB";\n');
    await cdp.waitFor(
      'document.querySelector("#bstat")?.textContent?.includes("tagB") && ' +
        'document.querySelector("#pb")?.textContent?.includes("tagB")',
    );
    expect(await cdp.evalJs("window.__navAlive")).toBe(true);
    expect(await cdp.evalJs('document.querySelector("#pb")?.textContent')).toBe("pb2 tagB 2");
    expect(await cdp.evalJs('!!document.querySelector("#bdet")?.open')).toBe(true);
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 35_000);

test("the second 500 dev edits in a row take no more memory, and the output stays fresh", async () => {
  const dir = makeTmp("mem500");
  writeFileSync(resolve(dir, "style.css"), "body { color: rgb(1, 2, 3); }\n");
  const writeCounter = (label: string) =>
    writeFileSync(
      resolve(dir, "Counter.tsx"),
      [
        '"use client";',
        'import { useState } from "preact/hooks";',
        "export const hydrate = 'load'; export default function Counter() {",
        "  const [n, s] = useState(0);",
        `  return <button onClick={() => s((v) => v + 1)}>${label} {n}</button>;`,
        "}",
      ].join("\n"),
    );
  writeCounter("c0");
  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import Counter from "./Counter";',
      "export default {",
      '  style: "./style.css",',
      '  pages: [{ path: "/", meta: { title: "M" }, body: <main><Counter /></main> }],',
      "};",
    ].join("\n"),
  );

  const site = devSite(dir);
  const editUntil = async (first: number, last: number) => {
    for (let i = first; i <= last; i++) {
      if (i % 5 === 0) writeFileSync(resolve(dir, "style.css"), `body { color: rgb(1, ${i % 250}, 3); }\n`);
      else writeCounter(`r${i}`);
      await site.check();
    }
    Bun.gc(true);
    return process.memoryUsage();
  };
  try {
    await site.load();
    // Memory still grows during the first edits, and by how much depends on the tests before this one.
    const before = await editUntil(1, 500);
    const after = await editUntil(501, 1000);
    const snap = await site.load();
    expect(await snap.files.get("/index.html")!.text()).toContain("r999");
    const grown = (key: "heapUsed" | "rss") => (after[key] - before[key]) / (1024 * 1024);
    expect(grown("heapUsed"), "MB of heap that edits 501 to 1000 added").toBeLessThan(20);
    expect(grown("rss"), "MB of memory that edits 501 to 1000 added").toBeLessThan(40);
  } finally {
    site.close();
  }
}, 60_000);

test("dev createContext rewrite emits plain JS for .mjs files and linked workspace packages", async () => {
  const dir = makeTmp("mjs-ctx");
  const pkgDir = makeTmp("mjs-pkg");
  writeFileSync(
    resolve(pkgDir, "index.mjs"),
    ['import { createContext } from "preact";', 'export const PkgCtx = createContext("pkg-ctx");'].join("\n"),
  );
  writeFileSync(
    resolve(dir, "ctx.mjs"),
    ['import { createContext } from "preact";', 'export const LocalCtx = createContext("mjs-ctx");'].join("\n"),
  );
  symlinkSync(pkgDir, resolve(dir, "linked-pkg"), process.platform === "win32" ? "junction" : "dir");
  const makeIsle = (tag: string) =>
    [
      '"use client";',
      'import { createContext } from "preact";',

      'import { useContext, useState } from "preact/hooks";',

      'import { LocalCtx } from "./ctx.mjs";',
      'import { PkgCtx } from "./linked-pkg/index.mjs";',
      'const TsCtx = createContext<string>("ts-ctx");',
      "export const hydrate = 'load'; export default function CtxIsle() {",
      "  const [n, setN] = useState(0);",
      "  const a = useContext(LocalCtx), b = useContext(PkgCtx), c = useContext(TsCtx);",
      `  return <button id="ctx-btn" type="button" onClick={() => setN(n + 1)}>${tag}:{a}:{b}:{c}:{n}</button>;`,
      "}",
    ].join("\n");
  writeFileSync(resolve(dir, "CtxIsle.tsx"), makeIsle("v1"));
  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import CtxIsle from "./CtxIsle";',
      'export default { pages: [{ path: "/", meta: { title: "Ctx" }, body: <main><CtxIsle /></main> }] };',
    ].join("\n"),
  );

  const server = await dev(dir, 0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("v1:mjs-ctx:pkg-ctx:ts-ctx:0");

    if (!hasNoChromium()) {
      const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
      if (cdp) {
        try {
          await cdp.waitFor('!!document.getElementById("ctx-btn")?.__e');
          await cdp.evalJs('window.__alive = "ctx-stay"; document.getElementById("ctx-btn").click();');
          expect(await cdp.evalJs('document.getElementById("ctx-btn").textContent')).toBe(
            "v1:mjs-ctx:pkg-ctx:ts-ctx:1",
          );
          writeFileSync(resolve(dir, "CtxIsle.tsx"), makeIsle("v2"));
          await cdp.waitFor('document.getElementById("ctx-btn")?.textContent?.startsWith("v2:")');
          expect(await cdp.evalJs('[window.__alive, document.getElementById("ctx-btn").textContent]')).toEqual([
            "ctx-stay",
            "v2:mjs-ctx:pkg-ctx:ts-ctx:1",
          ]);
        } finally {
          await cdp.close();
        }
      }
    }
  } finally {
    await server.stop(true);
  }
});

test("Chromium: enhance() page text edits apply without reload and keep form, scroll & enhanced state", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("enhance-morph");
  writeFileSync(
    resolve(dir, "copy.client.ts"),
    [
      "export default function (el: HTMLElement) {",
      "  el.dataset.mounted = '1';",
      "  const btn = el.querySelector('button')!;",
      "  let clicks = 0;",
      "  btn.addEventListener('click', () => {",
      "    clicks++;",
      "    btn.textContent = 'Copied ' + clicks;",
      "    el.dataset.copied = String(clicks);",
      "  });",
      "}",
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "copy.tsx"),
    [
      'import { enhance } from "bloodjet";',
      "function CopyBox({ label }: { label: string }) {",
      '  return <div class="copy-box"><button id="copy-btn" type="button">{label}</button></div>;',
      "}",
      'export default enhance(import.meta, CopyBox, "./copy.client.ts");',
    ].join("\n"),
  );
  writeFileSync(resolve(dir, "article.tsx"), 'export const Article = () => <p id="art">Article v1</p>;\n');
  writeFileSync(
    resolve(dir, "counter.tsx"),
    [
      '"use client";',
      'import { useState } from "preact/hooks";',

      "export const hydrate = 'load'; export default function Counter() {",
      "  const [n, setN] = useState(0);",
      '  return <button id="isle-btn" type="button" onClick={() => setN(n + 1)}>isle:{n}</button>;',
      "}",
    ].join("\n"),
  );
  const makeSite = (label: string) =>
    [
      'import CopyBox from "./copy";',
      'import Counter from "./counter";',
      'import { Article } from "./article";',
      "export default {",
      "  pages: [",
      "    {",
      '      path: "/",',
      '      meta: { title: "EnhOnly" },',
      `      body: <main style="min-height: 2400px"><Article /><input id="note" /><CopyBox label="${label}" /></main>,`,
      "    },",
      "    {",
      '      path: "/mixed/",',
      '      meta: { title: "EnhMixed" },',
      `      body: <main style="min-height: 2400px"><Article /><input id="note" /><CopyBox label="${label}" /><Counter /></main>,`,
      "    },",
      "  ],",
      "};",
    ].join("\n");
  writeFileSync(resolve(dir, "site.tsx"), makeSite("Copy"));

  const server = await dev(dir, 0);
  try {
    // 1. Enhance-only page: text edit keeps alive, form input, scroll, and enhanced state; props & code edits reload.
    const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
    if (!cdp) return;
    try {
      await cdp.waitFor('document.querySelector(".copy-box")?.dataset.mounted === "1"');
      await cdp.evalJs(
        'window.__alive = "enh-stay"; document.getElementById("note").value = "draft"; window.scrollTo(0, 300); document.getElementById("copy-btn").click();',
      );
      writeFileSync(resolve(dir, "article.tsx"), 'export const Article = () => <p id="art">Article v2</p>;\n');
      await cdp.waitFor('document.getElementById("art")?.textContent === "Article v2"');
      await cdp.evalJs('document.getElementById("copy-btn").click();');
      expect(
        await cdp.evalJs(
          '({ alive: window.__alive, note: document.getElementById("note").value, y: window.scrollY, btn: document.getElementById("copy-btn").textContent, copied: document.querySelector(".copy-box").dataset.copied })',
        ),
      ).toEqual({ alive: "enh-stay", note: "draft", y: 300, btn: "Copied 2", copied: "2" });

      // Enhancer props changed -> reloads cleanly.
      writeFileSync(resolve(dir, "site.tsx"), makeSite("Copy v2"));
      await cdp.waitFor('document.getElementById("copy-btn")?.textContent === "Copy v2"');
      expect(await cdp.evalJs('window.__alive ?? "reloaded"')).toBe("reloaded");

      // Enhancer client code changed -> reloads cleanly.
      await cdp.evalJs('window.__alive = "before-code";');
      writeFileSync(
        resolve(dir, "copy.client.ts"),
        "export default function (el: HTMLElement) { el.dataset.mounted = '2'; }\n",
      );
      await cdp.waitFor('document.querySelector(".copy-box")?.dataset.mounted === "2"');
      expect(await cdp.evalJs('window.__alive ?? "reloaded"')).toBe("reloaded");
    } finally {
      await cdp.close();
    }

    // 2. Mixed enhance() + Preact island page (refresh.client.ts): text edit keeps BOTH island and enhanced state.
    const cdp2 = await openCdp(`http://127.0.0.1:${server.port}/mixed/`);
    if (!cdp2) return;
    try {
      await cdp2.waitFor(
        'document.querySelector(".copy-box")?.dataset.mounted === "2" && !!document.getElementById("isle-btn")?.__e',
      );
      await cdp2.evalJs(
        'window.__alive = "mix-stay"; document.getElementById("note").value = "keep"; document.getElementById("isle-btn").click();',
      );
      writeFileSync(resolve(dir, "article.tsx"), 'export const Article = () => <p id="art">Article v3</p>;\n');
      await cdp2.waitFor('document.getElementById("art")?.textContent === "Article v3"');
      expect(
        await cdp2.evalJs(
          '({ alive: window.__alive, note: document.getElementById("note").value, isle: document.getElementById("isle-btn").textContent, mounted: document.querySelector(".copy-box").dataset.mounted })',
        ),
      ).toEqual({ alive: "mix-stay", note: "keep", isle: "isle:1", mounted: "2" });
    } finally {
      await cdp2.close();
    }
  } finally {
    await server.stop(true);
  }
});

test("CSS fast path runs while lazy background build is pending and flushes all pages on next load", async () => {
  const dir = makeTmp("css-lazy");
  writeFileSync(resolve(dir, "style.css"), `:root { --accent: #1a56db; } a { color: var(--accent); }\n`);
  writeFileSync(
    resolve(dir, "site.tsx"),
    `export default {
      style: "./style.css",
      pages: [
        { path: "/", og: false, meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        ...Array.from({ length: 30 }, (_, i) => ({
          path: \`/p-\${i}/\`,
          og: false,
          meta: { title: \`Page \${i}\` },
          body: <main><h1>Page {i}</h1></main>,
        })),
      ],
    };`,
  );
  const s = devSite(dir);
  try {
    const snap0 = await s.load(new Set(["/"]));
    expect(snap0.complete).toBeDefined();

    writeFileSync(resolve(dir, "style.css"), `:root { --accent: #e11d48; } a { color: var(--accent); }\n`);
    s.touch("style.css");
    const snap1 = await s.check(new Set(["/"]));
    expect(snap1.css?.length).toBe(1);
    expect(snap1.css![0]![2]).toContain("#e11d48");

    writeFileSync(resolve(dir, "style.css"), `:root { --accent: #059669; } a { color: var(--accent); }\n`);
    s.touch("style.css");
    const snap2 = await s.check(new Set(["/"]));
    expect(snap2.css?.length).toBe(1);
    expect(snap2.css![0]![2]).toContain("#059669");

    const snap3 = await s.load(new Set(["/p-10/"]));
    if (snap3.complete) await snap3.complete();
    const p10Html = await snap3.files.get("/p-10/index.html")!.text();
    expect(p10Html).toContain("#059669");
  } finally {
    s.close();
  }
});

test("island fast path runs while lazy background build is pending and subsequent load of unbuilt page reflects edit", async () => {
  const dir = makeTmp("island-lazy");
  const makeCounter = (label: string) =>
    `"use client";
import { useState } from "preact/hooks";
export default function Counter() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>${label}:{n}</button>;
}
`;
  const makeSite = (v: string) =>
    `import Counter from "./Counter";
export default {
  pages: [
    { path: "/", og: false, meta: { title: "Home ${v}" }, body: <main><h1>Home ${v}</h1><Counter /></main> },
    ...Array.from({ length: 30 }, (_, i) => ({
      path: \`/p-\${i}/\`,
      og: false,
      meta: { title: \`Page \${i} ${v}\` },
      body: <main><h1>Page {i} ${v}</h1><Counter /></main>,
    })),
  ],
};`;
  writeFileSync(resolve(dir, "Counter.tsx"), makeCounter("ctr-v1"));
  writeFileSync(resolve(dir, "site.tsx"), makeSite("v1"));
  const s = devSite(dir);
  try {
    // Finish initial build once so cache.pageInputs is populated.
    const init = await s.load(new Set(["/"]));
    if (init.complete) await init.complete();

    // Edit site.tsx to trigger a fresh incomplete lazy build (current.complete pending for 30 pages).
    writeFileSync(resolve(dir, "site.tsx"), makeSite("v2"));
    s.touch("site.tsx");
    const lazySnap = await s.check(new Set(["/"]));
    expect(lazySnap.complete).toBeDefined();

    // Edit Counter.tsx while lazySnap.complete is still pending: must take island fast path!
    writeFileSync(resolve(dir, "Counter.tsx"), makeCounter("ctr-v2"));
    s.touch("Counter.tsx");
    const fastSnap = await s.check(new Set(["/"]));
    expect(fastSnap.hmr?.length).toBe(1);
    expect(fastSnap.complete).toBeUndefined();

    // Load an unbuilt page (/p-15/) next: must flush SSR cleanly and reflect both site v2 and Counter v2!
    const nextSnap = await s.load(new Set(["/p-15/"]));
    if (nextSnap.complete) await nextSnap.complete();
    const p15Html = await nextSnap.files.get("/p-15/index.html")!.text();
    expect(p15Html).toContain("Page 15 v2");
    expect(p15Html).toContain("ctr-v2");
  } finally {
    s.close();
  }
});

test("Chromium: an edit replaces only the files it reaches, and everything else keeps running", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("one-file-edit");
  const write = (name: string, text: string) => writeFileSync(resolve(dir, name), text);
  mkdirSync(resolve(dir, "node_modules/tally"), { recursive: true });
  write("node_modules/tally/package.json", JSON.stringify({ name: "tally", main: "index.js", type: "module" }));
  write(
    "node_modules/tally/index.js",
    "globalThis.tallyStarts = (globalThis.tallyStarts ?? 0) + 1;\nexport let total = 0;\nexport const count = () => { total++; };",
  );
  const card = (label: string, extra = "") => `import { useState } from "react";
import { count, total } from "tally";
import * as words from "./words";
import { shout } from "./format";
${extra}
export type CardProps = { id: string };
const loadNote = () => import("./note");
function Card({ id }: CardProps) {
  const [n, setN] = useState(0);
  const [note, setNote] = useState("");
  return <section id={id}>
    <button class="add" onClick={() => { count(); setN(n + 1); }}>{n}</button><i>{total}</i>
    <button class="note" onClick={() => loadNote().then((m) => setNote(m.text))}>{note || "none"}</button>
    <p>{shout("${label}")} {words.greeting}</p>
  </section>;
}
export default Card;
`;
  const dialog = (label: string) => `export function Dialog() { return <b class="dialog">${label}</b>; }`;
  const format = (mark: string) => `export const shout = (text: string) => text + "${mark}";`;
  write("card.tsx", card("one"));
  write("dialog.tsx", dialog("closed"));
  write("words.ts", 'export const greeting = "hello";');
  write("note.ts", 'export const text = "loaded";');
  write("format.ts", format("!"));
  write(
    "app.tsx",
    `"use client";
import { useState } from "react";
import Card from "./card";
import { Dialog } from "./dialog";
globalThis.appStarts = (globalThis.appStarts ?? 0) + 1;
export default function App() {
  const [open, setOpen] = useState(false);
  return <main><Card id="card" /><button class="open" onClick={() => setOpen(true)}>open</button>{open && <Dialog />}</main>;
}`,
  );
  write(
    "site.tsx",
    `import App from "./app";
export default {
  visitor: null, pages: [{ path: "/", meta: { title: "One" }, body: <App />, render: () => ({ body: <App key={crypto.randomUUID()} /> }) }],
};`,
  );
  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }
  const text = (selector: string) => `document.querySelector(${JSON.stringify(selector)})?.textContent`;
  const click = (selector: string) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const starts = () => cdp.evalJs("[globalThis.tallyStarts, globalThis.appStarts].join()");
  try {
    await cdp.waitFor("globalThis.appStarts === 1 && !!globalThis.$bloodjet");
    await Bun.sleep(300);
    await click(".add");
    await cdp.waitFor(`${text(".add")} === "1"`);
    await cdp.evalJs("window.__alive = true");

    write("card.tsx", card("two"));
    await cdp.waitFor(`${text("#card p")} === "two! hello"`);
    expect(await starts()).toBe("1,1");

    // The edited file still sees a package's own value change.
    await click(".add");
    await cdp.waitFor(`${text(".add")} === "2" && ${text("#card i")} === "2"`);

    // Undoing the edit gives the browser a script it has already run.
    write("card.tsx", card("one"));
    await cdp.waitFor(`${text("#card p")} === "one! hello"`);
    write("card.tsx", card("two"));
    await cdp.waitFor(`${text("#card p")} === "two! hello"`);

    // A helper is not a component, so the components using it run again. The app above them doesn't.
    write("format.ts", format("?"));
    await cdp.waitFor(`${text("#card p")} === "two? hello"`);
    write("card.tsx", card("three"));
    await cdp.waitFor(`${text("#card p")} === "three? hello"`);
    expect(await starts()).toBe("1,1");

    // A component edited before it is first shown must not appear in its old form.
    write("dialog.tsx", dialog("edited"));
    await Bun.sleep(1500);
    await click(".open");
    await cdp.waitFor(`${text(".dialog")} === "edited"`);

    // Later rebuilds must not take away the parts an open page loads on demand.
    await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
    write("dialog.tsx", dialog("again"));
    await cdp.waitFor(`${text(".dialog")} === "again"`);
    await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
    await click(".note");
    await cdp.waitFor(`${text(".note")} === "loaded"`);

    // A tab that missed an edit must not apply the next one on top of the old code.
    await cdp.evalJs(`{
      const parse = JSON.parse;
      JSON.parse = (text) => {
        const value = parse(text);
        if (!value?.hmr) return value;
        JSON.parse = parse;
        throw new Error("lost");
      };
    }`);
    write("words.ts", 'export const greeting = "missed";');
    await Bun.sleep(500);
    expect(await cdp.evalJs(text("#card p"))).toBe("three? hello");
    write("dialog.tsx", dialog("later"));
    await cdp.waitFor(`${text("#card p")} === "three? missed"`);

    // An import the page doesn't have yet needs the whole bundle, and still keeps the page.
    write("extra.ts", 'export const extra = "new";');
    write("card.tsx", card("four", 'import { extra } from "./extra";').replace("{words.greeting}", "{extra}"));
    await cdp.waitFor(`${text("#card p")} === "four? new"`);
    expect(await cdp.evalJs(text(".add"))).toBe("2");
    expect(await cdp.evalJs("window.__alive")).toBe(true);

    const fresh = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
    expect(fresh.replaceAll("<!-- -->", "")).toContain("four? new");
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 40_000);

// Like the real compiler, build() keeps every class it was ever given.
function installFakeTailwind(dir: string) {
  mkdirSync(resolve(dir, "node_modules/tailwindcss"), { recursive: true });
  writeFileSync(
    resolve(dir, "node_modules/tailwindcss/package.json"),
    JSON.stringify({ name: "tailwindcss", main: "index.js" }),
  );
  writeFileSync(resolve(dir, "node_modules/tailwindcss/index.css"), "/* tw-base */\n");
  writeFileSync(
    resolve(dir, "node_modules/tailwindcss/index.js"),
    `export async function compile(css) {
      const clean = css.replace(/@import\\s+["']tailwindcss["'];?/g, "");
      const classes = new Set();
      return {
        root: null,
        sources: [],
        build(candidates) {
          for (const c of candidates) if (/^(?:bg-|text-|tracking-)[a-z0-9-]+$/.test(c)) classes.add(c);
          return clean + [...classes].sort().map((c) => "." + c + "{--tw:" + c + "}").join("");
        },
      };
    }`,
  );
}

test("saving a client component changes the open page once, with its new Tailwind classes, and never loses a save", async () => {
  const dir = makeTmp("island-save");
  installFakeTailwind(dir);
  const card = resolve(dir, "Card.tsx");
  const makeCard = (label: string, cls = "text-xl") =>
    `"use client";\nexport default function Card() { return <p class="${cls}">${label}</p>; }\n`;
  writeFileSync(card, makeCard("one"));
  writeFileSync(resolve(dir, "style.css"), '@import "tailwindcss";\n');
  writeFileSync(
    resolve(dir, "site.tsx"),
    `import Card from "./Card";
export default {
  style: "./style.css",
  pages: [{ path: "/", og: false, meta: { title: "Cards" }, body: <main><Card /></main> }],
};`,
  );
  const s = devSite(dir);
  const save = (text: string) => {
    writeFileSync(card, text);
    s.touch("Card.tsx");
  };
  const script = async (snap: Awaited<ReturnType<typeof s.check>>) => {
    expect(snap.hmr).toHaveLength(1);
    const scripts = [...snap.files].filter(([url]) => url.endsWith(".js")).map(([, blob]) => blob.text());
    return (await Promise.all(scripts)).join("\n");
  };
  try {
    await s.load();

    save(makeCard("two", "text-xl bg-rose-500"));
    const edited = await s.check();
    expect(await script(edited)).toContain("two");
    expect(edited.css).toHaveLength(1);
    expect(edited.css![0]![2]).toContain(".bg-rose-500");
    expect(edited.css![0]![2]).toContain(".text-xl");

    // Rendering the server's copy is not a new build for the page that already shows the edit.
    const loading = s.load();
    save(makeCard("three"));
    const rendered = await loading;
    expect(rendered.id).toBe(edited.id);
    expect(await rendered.files.get("/index.html")!.text()).toContain(".bg-rose-500");

    const during = await s.check();
    expect(during.id).not.toBe(edited.id);
    expect(await script(during)).toContain("three");

    const checking = (save(makeCard("four")), s.check());
    save(makeCard("five"));
    await checking;
    await s.check();
    const html = await (await s.load()).files.get("/index.html")!.text();
    expect(html).toContain("five");

    // A request that finds the edit first must not turn it into a new build that reloads the open page.
    save(makeCard("six"));
    const requested = await s.load();
    expect(await requested.files.get("/index.html")!.text()).toContain("six");
    const announced = await s.check();
    expect(announced.id).toBe(requested.id);
    expect(await script(announced)).toContain("six");

    save(makeCard("seven", "text-xl tracking-wide"));
    const styledAgain = await s.check();
    expect(await script(styledAgain)).toContain("seven");
    expect(styledAgain.css).toHaveLength(1);
    expect(styledAgain.css![0]![2]).toContain(".tracking-wide");
  } finally {
    s.close();
  }
});

test("Chromium: a page with a large stylesheet keeps it when a CSS file or a component's classes change", async () => {
  if (hasNoChromium()) return;
  const dir = makeTmp("large-css");
  installFakeTailwind(dir);
  const write = (name: string, text: string) => writeFileSync(resolve(dir, name), text);
  const filler = Array.from({ length: 3000 }, (_, i) => `.filler-${i} { margin: ${i}px }`).join("\n");
  const css = (color: string) => `@import "tailwindcss";\nmain { color: ${color} }\n${filler}`;
  const card = (label: string, cls: string) =>
    `"use client";\nexport default function Card() { return <p class="${cls}">${label}</p>; }\n`;
  write("style.css", css("rgb(1, 2, 3)"));
  write("card.tsx", card("one", "text-xl"));
  write(
    "site.tsx",
    `import Card from "./card";
export default {
  style: "./style.css",
  pages: [{ path: "/", og: false, meta: { title: "Large" }, body: <main><Card /></main> }],
};`,
  );
  const server = await dev(dir, 0);
  const cdp = await openCdp(`http://127.0.0.1:${server.port}/`);
  if (!cdp) {
    await server.stop(true);
    return;
  }
  const color = 'getComputedStyle(document.querySelector("main")).color';
  const label = 'document.querySelector("p")?.textContent';
  try {
    await cdp.waitFor(`${color} === "rgb(1, 2, 3)" && !!globalThis.$bloodjet`);
    await Bun.sleep(300);

    write("card.tsx", card("two", "text-xl tracking-wide"));
    await cdp.waitFor(`${label} === "two"`);
    // The new class is styled by the time the edit shows.
    expect(await cdp.evalJs('getComputedStyle(document.querySelector("p")).getPropertyValue("--tw")')).toBe(
      "tracking-wide",
    );
    expect(await cdp.evalJs(color)).toBe("rgb(1, 2, 3)");

    write("style.css", css("rgb(4, 5, 6)"));
    await cdp.waitFor(`${color} === "rgb(4, 5, 6)"`);
  } finally {
    await cdp.close();
    await server.stop(true);
  }
}, 40_000);

test("Tailwind CSS fast path retains new utility class added in .tsx right before .css edit, and subsequent .tsx edits still re-scan", async () => {
  const dir = makeTmp("tw-fast-order");
  installFakeTailwind(dir);
  const makeSite = (cls: string) =>
    `export default {
      style: "./style.css",
      pages: [
        { path: "/", og: false, meta: { title: "TW" }, body: <main><h1 class="${cls}">Hi</h1></main> },
        ...Array.from({ length: 10 }, (_, i) => ({
          path: \`/p-\${i}/\`,
          og: false,
          meta: { title: \`P\${i}\` },
          body: <main><p>Page {i}</p></main>,
        })),
      ],
    };`;
  writeFileSync(resolve(dir, "style.css"), '@import "tailwindcss";\n.custom { color: #111; }\n');
  writeFileSync(resolve(dir, "site.tsx"), makeSite("text-xl"));
  const s = devSite(dir);
  try {
    const snap0 = await s.load(new Set(["/"]));
    if (snap0.complete) await snap0.complete();
    expect(await snap0.files.get("/index.html")!.text()).toContain(".text-xl");

    // 1. Add a new utility class in site.tsx (full/lazy rebuild, leaving snap1.complete pending).
    writeFileSync(resolve(dir, "site.tsx"), makeSite("text-xl bg-rose-500"));
    s.touch("site.tsx");
    const snap1 = await s.check(new Set(["/"]));
    expect(await snap1.files.get("/index.html")!.text()).toContain(".bg-rose-500");

    // 2. Edit style.css straight after: takes CSS fast path AND keeps .bg-rose-500!
    writeFileSync(resolve(dir, "style.css"), '@import "tailwindcss";\n.custom { color: #222; }\n');
    s.touch("style.css");
    const snap2 = await s.check(new Set(["/"]));
    expect(snap2.css?.length).toBe(1);
    const fastCssText = snap2.css![0]![2]!;
    expect(fastCssText).toContain(".bg-rose-500");
    expect(fastCssText).toContain("#222");

    // 3. Add another new utility class in site.tsx after the CSS fast path: staleTailwind must still fire!
    writeFileSync(resolve(dir, "site.tsx"), makeSite("text-xl bg-rose-500 tracking-widest"));
    s.touch("site.tsx");
    const snap3 = await s.check(new Set(["/"]));
    const html3 = await snap3.files.get("/index.html")!.text();
    expect(html3).toContain(".tracking-widest");
    expect(html3).toContain(".bg-rose-500");
    expect(html3).toContain("#222");
  } finally {
    s.close();
  }
});
