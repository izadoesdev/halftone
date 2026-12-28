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
import { compile } from "../src/build";
import { devSite, liveReload } from "../src/dev";
import { dev } from "../src/dev-server";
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

function findChromium(): string | null {
  const bins = [process.env.CHROME_PATH, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  for (const bin of bins) {
    if (bin && existsSync(bin)) return bin;
  }
  return null;
}

async function openCdp(url: string) {
  const bin = findChromium();
  if (!bin) return null;
  const userData = makeTmp("cdp-prof");
  const proc = Bun.spawn(
    [
      bin,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--remote-debugging-port=0",
      `--user-data-dir=${userData}`,
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const reader = proc.stderr.getReader();
  let buf = "";
  let wsUrl = "";
  while (!wsUrl) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    const match = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (match) wsUrl = match[1];
  }
  void (async () => {
    try {
      while (!(await reader.read()).done) {}
    } catch {}
  })();
  const listUrl = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*/, "/json/list");
  let pageTarget: { webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 40 && !pageTarget; i++) {
    const targets = (await (await fetch(listUrl)).json()) as { type?: string; webSocketDebuggerUrl?: string }[];
    pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) as
      | { webSocketDebuggerUrl: string }
      | undefined;
    if (!pageTarget) await Bun.sleep(25);
  }
  const ws = new WebSocket(pageTarget!.webSocketDebuggerUrl);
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
      proc.kill();
      await proc.exited;
    },
  };
}

async function freshCompileFiles(root: string) {
  const graph = new Bun.ModuleGraph();
  try {
    const { compile: runCompile, createBuildCache: freshCache } = await graph.import<typeof import("../src/build")>(
      resolve(import.meta.dir, "../src/build.tsx"),
    );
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
      .replace(/<script type="module" src="\/_bloodjet\/dev\.js"><\/script>/g, "")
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
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      "function IslandA() { const [n] = useState(1); return <button>A:{n}</button>; }",
      'export default island(import.meta, IslandA, "load");',
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "IslandB.tsx"),
    [
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      "function IslandB() { const [n] = useState(2); return <button>B:{n}</button>; }",
      'export default island(import.meta, IslandB, "load");',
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
        'import { useState } from "preact/hooks";',
        'import { island } from "bloodjet";',
        "function IslandA() { const [n] = useState(1); return <button>A-v2:{n}</button>; }",
        'export default island(import.meta, IslandA, "load");',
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
  if (!findChromium()) return;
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
    writeFileSync(fx.kpi1, readFileSync(fx.kpi1, "utf8").replace("KPI Metric 1", "KPI Metric 1 [E1]"));
    await cdp.waitFor('document.querySelector(\'[data-testid="kpi-title-1"]\')?.textContent?.includes("[E1]")');
    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });

    // 2. Nested React.memo component edit (ChartPanel3)
    writeFileSync(fx.chart3, readFileSync(fx.chart3, "utf8").replace("Chart Series 3", "Chart Series 3 [E2]"));
    await cdp.waitFor('document.querySelector(\'[data-testid="chart-title-3"]\')?.textContent?.includes("[E2]")');
    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });

    // 3. Nested React.forwardRef component edit (DialogBody1)
    writeFileSync(fx.dialog1, readFileSync(fx.dialog1, "utf8").replace('"Dialog 1"', '"Dialog 1 [E3]"'));
    await cdp.waitFor('document.querySelector(\'[data-testid="dlg-title-1"]\')?.textContent?.includes("[E3]")');
    expect(await readState()).toEqual({
      alive: "dash-session",
      filter: "svc",
      kpi1: "12",
      chart3: "Zoom 3x",
      dlg1: "hello",
    });

    // 4. Shared React createContext provider edit (src/context.tsx) — must NOT unmount subtree!
    writeFileSync(fx.context, readFileSync(fx.context, "utf8").replace("Ops Telemetry", "Ops Telemetry [E4]"));
    await cdp.waitFor('document.querySelector(\'[data-testid="provider-title"]\')?.textContent?.includes("[E4]")');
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
      readFileSync(fx.dashboardApp, "utf8").replace("Synthetic 200-Component Dashboard", "Synthetic Dashboard [E5]"),
    );
    await cdp.waitFor('document.querySelector(\'[data-testid="root-banner"]\')?.textContent?.includes("[E5]")');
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
  if (!findChromium()) return;
  const dir = makeTmp("live-uuid");
  writeFileSync(
    resolve(dir, "Counter.tsx"),
    [
      'import { useEffect, useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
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
      'export default island(import.meta, Counter, "load");',
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import Counter from "./Counter";',
      "export default {",
      "  pages: [",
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
    const fakeFetch = async () => ({
      ok: (opts?.status ?? 200) < 400,
      status: opts?.status ?? 200,
      text: async () => nextHtml,
    });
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
        `(${liveReload})();`,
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
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      'import { LABEL } from "./shared";',
      'function IslandOne() { const [n] = useState(0); return <button id="i1">{LABEL}:{n}</button>; }',
      'export default island(import.meta, IslandOne, "load");',
    ].join("\n"),
  );
  writeFileSync(
    resolve(dir, "IslandTwo.tsx"),
    [
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      'import { LABEL } from "./shared";',
      'function IslandTwo() { const [n] = useState(1); return <span id="i2">{LABEL}:{n}</span>; }',
      'export default island(import.meta, IslandTwo, "load");',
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
            'import { useState } from "preact/hooks";',
            'import { island } from "bloodjet";',
            'import { LABEL } from "./shared";',
            `function IslandOne() { const [n] = useState(0); return <button id="i1">v${i}:{LABEL}:{n}</button>; }`,
            'export default island(import.meta, IslandOne, "load");',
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
            await cdp.waitFor(`document.querySelector("#art")?.textContent === "Checkpoint ${i}"`);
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
      await cdp.waitFor('document.querySelector("#art")?.textContent === "Checkpoint 200"');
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
  if (!findChromium()) return;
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
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      "function Sibling() {",
      "  const [n, setN] = useState(0);",
      '  return <button id="sib" onClick={() => setN((v) => v + 1)}>sib {n}</button>;',
      "}",
      'export default island(import.meta, Sibling, "load");',
    ].join("\n"),
  );
  const src1 = [
    'import { useState } from "preact/hooks";',
    'import { island } from "bloodjet";',
    "export default island(import.meta, function InlineNamed() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f1" onClick={() => setN((v) => v + 1)}>f1-v1 {n}</button>;',
    '}, "load");',
  ].join("\n");
  const src2 = [
    'import { useState } from "preact/hooks";',
    'import { island } from "bloodjet";',
    "export default island(import.meta, () => {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f2" onClick={() => setN((v) => v + 1)}>f2-v1 {n}</button>;',
    '}, "load");',
  ].join("\n");
  const src3 = [
    'import { useState } from "preact/hooks";',
    'import { island } from "bloodjet";',
    "function SeparateFn() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f3" onClick={() => setN((v) => v + 1)}>f3-v1 {n}</button>;',
    "}",
    'export default island(import.meta, SeparateFn, "load");',
  ].join("\n");
  const src4 = [
    'import { useState } from "preact/hooks";',
    'import { island } from "bloodjet";',
    "export const NamedBtn = island(import.meta, function NamedBtn() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f4" onClick={() => setN((v) => v + 1)}>f4-v1 {n}</button>;',
    '}, "load");',
  ].join("\n");
  const src5 = [
    'import { memo, useState } from "preact/compat";',
    'import { island } from "bloodjet";',
    "const MemoRoot = memo(function MemoRootInner() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f5" onClick={() => setN((v) => v + 1)}>f5-v1 {n}</button>;',
    "});",
    'export default island(import.meta, MemoRoot, "load");',
  ].join("\n");
  const src6 = [
    'import { forwardRef, useState } from "preact/compat";',
    'import { island } from "bloodjet";',
    "const FwdRoot = forwardRef<HTMLButtonElement, Record<string, unknown>>(function FwdRootInner(_p, ref) {",
    "  const [n, setN] = useState(0);",
    '  return <button ref={ref} id="f6" onClick={() => setN((v) => v + 1)}>f6-v1 {n}</button>;',
    "});",
    'export default island(import.meta, FwdRoot, "load");',
  ].join("\n");
  const src7 = [
    'import { useState } from "preact/compat";',
    'import { island } from "bloodjet";',
    "export default island(import.meta, function CompatRoot() {",
    "  const [n, setN] = useState(0);",
    '  return <button id="f7" onClick={() => setN((v) => v + 1)}>f7-v1 {n}</button>;',
    '}, "load");',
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
  if (!findChromium()) return;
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
    'import { useState } from "preact/hooks";\n' +
    'import { island } from "bloodjet";\n' +
    'import { Child } from "./child";\n' +
    "export default island(import.meta, function Isle() { const [n, s] = useState(0); " +
    'return <div><button id="b" onClick={() => s((v) => v + 1)}>isle1 {n}</button><Child /></div>; }, "load");\n';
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

test("Chromium: open page matches fresh load across mixed CSS/static/island/shared/error edits", async () => {
  if (!findChromium()) return;
  const dir = makeTmp("open-page-parity");
  writeFileSync(resolve(dir, "style.css"), "h1 { color: rgb(10, 20, 30); }\n");
  writeFileSync(resolve(dir, "shared.ts"), 'export const VER = "v0";\n');
  writeFileSync(
    resolve(dir, "Widget.tsx"),
    [
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      'import { VER } from "./shared";',
      "export default island(import.meta, function Widget() { const [n, s] = useState(0); " +
        'return <button id="w" onClick={() => s(n + 1)}>w:{VER}:{n}</button>; }, "load");',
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
            'import { useState } from "preact/hooks";',
            'import { island } from "bloodjet";',
            'import { VER } from "./shared";',
            "export default island(import.meta, function Widget() { const [n, s] = useState(0); " +
              `return <button id="w" onClick={() => s(n + 1)}>w${i}:{VER}:{n}</button>; }, "load");`,
          ].join("\n"),
        );
        await cdp.waitFor(`document.querySelector("#w")?.textContent?.startsWith("w${i}:")`);
      } else if (k === 4) {
        // Syntax error & recovery
        const cur = readFileSync(resolve(dir, "shared.ts"), "utf8");
        writeFileSync(resolve(dir, "shared.ts"), "export const VER = {{{;\n");
        await cdp.waitFor('!!document.getElementById("bloodjet-error")');
        writeFileSync(resolve(dir, "shared.ts"), cur);
        await cdp.waitFor('!document.getElementById("bloodjet-error")');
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
  if (!findChromium()) return;
  const dir = makeTmp("morph-state");
  writeFileSync(
    resolve(dir, "FormIsle.tsx"),
    [
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      "export default island(import.meta, function FormIsle() {",
      '  const [v, s] = useState("");',
      '  return <label>f <input id="in" value={v} ' +
        "onInput={(e) => s((e.currentTarget as HTMLInputElement).value)} /></label>;",
      '}, "load");',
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
  if (!findChromium()) return;
  const dir = makeTmp("nav-hmr");
  writeFileSync(resolve(dir, "style.css"), "h1 { color: rgb(10, 20, 30); }\n");
  writeFileSync(resolve(dir, "shared.ts"), 'export const TAG = "tagA";\n');
  writeFileSync(
    resolve(dir, "ShellIsle.tsx"),
    [
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      "export default island(import.meta, function ShellIsle() {",
      "  const [n, s] = useState(0);",
      '  return <button id="sh" onClick={() => s((v) => v + 1)}>sh1 {n}</button>;',
      '}, "load");',
    ].join("\n"),
  );
  const pageBIsleSrc = [
    'import { useState } from "preact/hooks";',
    'import { island } from "bloodjet";',
    'import { TAG } from "./shared";',
    "export default island(import.meta, function PageBIsle() {",
    "  const [n, s] = useState(0);",
    '  return <button id="pb" onClick={() => s((v) => v + 1)}>pb1 {TAG} {n}</button>;',
    '}, "load");',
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

test("500 consecutive dev edits keep server memory flat and output fresh", async () => {
  const dir = makeTmp("mem500");
  writeFileSync(resolve(dir, "style.css"), "body { color: rgb(1, 2, 3); }\n");
  writeFileSync(
    resolve(dir, "Counter.tsx"),
    [
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      "export default island(import.meta, function Counter() {",
      "  const [n, s] = useState(0);",
      "  return <button onClick={() => s((v) => v + 1)}>c0 {n}</button>;",
      '}, "load");',
    ].join("\n"),
  );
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
  try {
    await site.load();
    // Warm up 20 edits before baseline memory sample
    for (let i = 1; i <= 20; i++) {
      writeFileSync(
        resolve(dir, "Counter.tsx"),
        [
          'import { useState } from "preact/hooks";',
          'import { island } from "bloodjet";',
          "export default island(import.meta, function Counter() {",
          "  const [n, s] = useState(0);",
          `  return <button onClick={() => s((v) => v + 1)}>w${i} {n}</button>;`,
          '}, "load");',
        ].join("\n"),
      );
      await site.check();
    }
    Bun.gc(true);
    const heap0 = process.memoryUsage().heapUsed;
    const rss0 = process.memoryUsage().rss;

    for (let i = 1; i <= 500; i++) {
      if (i % 5 === 0) {
        writeFileSync(resolve(dir, "style.css"), `body { color: rgb(1, ${i % 250}, 3); }\n`);
      } else {
        writeFileSync(
          resolve(dir, "Counter.tsx"),
          [
            'import { useState } from "preact/hooks";',
            'import { island } from "bloodjet";',
            "export default island(import.meta, function Counter() {",
            "  const [n, s] = useState(0);",
            `  return <button onClick={() => s((v) => v + 1)}>r${i} {n}</button>;`,
            '}, "load");',
          ].join("\n"),
        );
      }
      await site.check();
    }
    const snap = await site.load();
    expect(await snap.files.get("/index.html")!.text()).toContain("r499");
    Bun.gc(true);
    const heapDeltaMb = (process.memoryUsage().heapUsed - heap0) / (1024 * 1024);
    const rssDeltaMb = (process.memoryUsage().rss - rss0) / (1024 * 1024);
    expect(heapDeltaMb, `heap grew ${heapDeltaMb.toFixed(1)} MB over 500 edits`).toBeLessThan(40);
    expect(rssDeltaMb, `rss grew ${rssDeltaMb.toFixed(1)} MB over 500 edits`).toBeLessThan(60);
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
      'import { createContext } from "preact";',
      'import { useContext, useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      'import { LocalCtx } from "./ctx.mjs";',
      'import { PkgCtx } from "./linked-pkg/index.mjs";',
      'const TsCtx = createContext<string>("ts-ctx");',
      "export default island(import.meta, function CtxIsle() {",
      "  const [n, setN] = useState(0);",
      "  const a = useContext(LocalCtx), b = useContext(PkgCtx), c = useContext(TsCtx);",
      `  return <button id="ctx-btn" type="button" onClick={() => setN(n + 1)}>${tag}:{a}:{b}:{c}:{n}</button>;`,
      '}, "load");',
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

    if (findChromium()) {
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
  if (!findChromium()) return;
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
      'import { useState } from "preact/hooks";',
      'import { island } from "bloodjet";',
      "export default island(import.meta, function Counter() {",
      "  const [n, setN] = useState(0);",
      '  return <button id="isle-btn" type="button" onClick={() => setN(n + 1)}>isle:{n}</button>;',
      '}, "load");',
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
