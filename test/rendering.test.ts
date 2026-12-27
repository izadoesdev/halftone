import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build";
import { dev } from "../src/dev-server";
import { start } from "../src/serve";
import { clientPropsDecoder, decodeProps, encodeProps } from "../src/props";

const CHROMIUM = Bun.which("chromium") ?? Bun.which("chromium-browser") ?? Bun.which("google-chrome");

type BrowserHandle = {
  openPage(url: string, opts?: { width?: number; height?: number }): Promise<{
    evalJs<T = unknown>(expression: string): Promise<T>;
    resize(width: number, height: number): Promise<void>;
    errors: string[];
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
};

async function launchBrowser(): Promise<BrowserHandle> {
  const userDataDir = `/tmp/bj-chrome-${Bun.randomUUIDv7()}`;
  const proc = Bun.spawn(
    [
      CHROMIUM!,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--no-first-run",
      "--disable-background-networking",
      `--user-data-dir=${userDataDir}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const reader = proc.stderr.getReader();
  const dec = new TextDecoder();
  let buf = "", wsUrl = "";
  while (!wsUrl) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value);
    const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) wsUrl = m[1];
  }
  reader.releaseLock();
  const port = new URL(wsUrl).port;

  async function openPage(url: string, opts?: { width?: number; height?: number }) {
    const tab = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as {
      id: string;
      webSocketDebuggerUrl: string;
    };
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res();
      ws.onerror = rej;
    });
    let nextId = 1;
    const pending = new Map<number, { res: (v: any) => void; rej: (e: any) => void }>();
    const errors: string[] = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message));
        else p.res(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        errors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || "exception");
      }
    };
    const send = (method: string, params?: Record<string, unknown>) =>
      new Promise<any>((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
    await send("Page.enable");
    await send("Runtime.enable");
    if (opts?.width && opts?.height) {
      await send("Emulation.setDeviceMetricsOverride", {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    }
    await send("Page.navigate", { url });
    return {
      async evalJs<T = unknown>(expression: string): Promise<T> {
        const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value as T;
      },
      async resize(width: number, height: number) {
        await send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        });
      },
      errors,
      async close() {
        ws.close();
        await fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`).catch(() => {});
      },
    };
  }

  return {
    openPage,
    async close() {
      proc.kill();
      await proc.exited;
      await rm(userDataDir, { recursive: true, force: true });
    },
  };
}

let browser: BrowserHandle | undefined;
let browserPromise: Promise<BrowserHandle | undefined> | undefined;
const getBrowser = () => (browserPromise ??= CHROMIUM ? launchBrowser().then((b) => (browser = b)) : Promise.resolve(undefined));
afterAll(async () => {
  await browser?.close();
});

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.render-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("typed props codec round-trips Date, Map, Set, URL, RegExp, BigInt, Uint8Array, undefined, special numbers, and $t collisions", () => {
  const clientDecode = new Function("s", clientPropsDecoder + "return $d(s);") as (s: string) => Record<string, any>;
  const input = {
    text: '</script><script>window.__xss=1</script><!-- -->\u2028\u2029',
    undefProp: undefined,
    arr: [1, undefined, null, new Date("2026-06-15T12:00:00Z")],
    date: new Date("2026-01-01T00:00:00Z"),
    badDate: new Date(NaN),
    map: new Map<unknown, unknown>([["k", new Set([1n, 2n])], [new Date("2026-02-02T00:00:00Z"), undefined]]),
    set: new Set(["a", undefined]),
    url: new URL("https://example.org/a?b=1"),
    re: /foo\d+/gi,
    big: 9007199254740993n,
    bytes: new Uint8Array([0, 1, 255]),
    negZero: -0,
    nan: NaN,
    inf: Infinity,
    ninf: -Infinity,
    nullProto: Object.assign(Object.create(null), { x: 1 }),
    collision: { $t: "D", v: "literal", nested: { $t: "O", v: new Date("2026-03-03T00:00:00Z") } },
  };
  const { data, typed, value } = encodeProps(input, "w.tsx");
  expect(typed).toBe(true);
  for (const out of [value as Record<string, any>, decodeProps(data) as Record<string, any>, clientDecode(data)]) {
    expect(out.text).toBe(input.text);
    expect("undefProp" in out).toBe(false);
    expect(out.arr).toHaveLength(4);
    expect(1 in out.arr).toBe(true);
    expect(out.arr[1]).toBeUndefined();
    expect(out.date).toBeInstanceOf(Date);
    expect(out.date.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(out.badDate).toBeInstanceOf(Date);
    expect(Number.isNaN(out.badDate.getTime())).toBe(true);
    expect(out.map).toBeInstanceOf(Map);
    expect(out.map.size).toBe(2);
    expect(out.map.get("k")).toBeInstanceOf(Set);
    expect(out.map.get("k").has(2n)).toBe(true);
    expect(out.set).toBeInstanceOf(Set);
    expect(out.set.has(undefined)).toBe(true);
    expect(out.url).toBeInstanceOf(URL);
    expect(out.url.href).toBe("https://example.org/a?b=1");
    expect(out.re).toBeInstanceOf(RegExp);
    expect(out.re.source).toBe("foo\\d+");
    expect(out.re.flags).toBe("gi");
    expect(out.big).toBe(9007199254740993n);
    expect(out.bytes).toBeInstanceOf(Uint8Array);
    expect([...out.bytes]).toEqual([0, 1, 255]);
    expect(Object.is(out.negZero, -0)).toBe(true);
    expect(Number.isNaN(out.nan)).toBe(true);
    expect(out.inf).toBe(Infinity);
    expect(out.ninf).toBe(-Infinity);
    expect(out.nullProto.x).toBe(1);
    expect(out.collision.$t).toBe("D");
    expect(out.collision.v).toBe("literal");
    expect(out.collision.nested.$t).toBe("O");
    expect(out.collision.nested.v).toBeInstanceOf(Date);
  }
  const plain = encodeProps({ a: 1, b: "ok", opt: undefined }, "w.tsx");
  expect(plain.typed).toBe(false);
  const circ: Record<string, unknown> = {};
  circ.self = circ;
  expect(() => encodeProps({ circ }, "w.tsx")).toThrow("circular reference");
  expect(() => encodeProps({ fn: () => {} }, "w.tsx")).toThrow("JSON data");
});

test("ErrorBoundary, Page.error, and Page.loading handle sync/async/SSR failures and streaming redirects", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  await write(
    "site.tsx",
    `import { Defer, ErrorBoundary, redirect } from "bloodjet";
    function Boom({ msg }: { msg: string }): any { throw new Error(msg); }
    const RouteErr = ({ error }: { error: Error }) => <section data-err="">Caught route: {error.message}</section>;
    const Loading = () => <p data-loading="">Loading route...</p>;
    export default {
      layout: ({ children }) => <div data-shell="">{children}</div>,
      pages: [
        { path: "/", meta: { title: "Home" }, body: (
          <ErrorBoundary fallback={(err) => <p data-eb="">Subtree: {err.message}</p>}>
            <Boom msg="widget-failed" />
          </ErrorBoundary>
        )},
        { path: "/sync-err/", meta: { title: "SyncErr" }, body: null, error: RouteErr, render() { throw new Error("sync-boom"); } },
        { path: "/async-err/", meta: { title: "AsyncErr" }, body: null, error: RouteErr, async render() { await Bun.sleep(5); throw new Error("async-boom"); } },
        { path: "/ssr-err/", meta: { title: "SsrErr" }, body: null, error: RouteErr, render: () => <Boom msg="ssr-boom" /> },
        { path: "/loading-ok/", meta: { title: "Load" }, body: null, loading: Loading, error: RouteErr, async render(req) {
          const q = new URL(req.url).searchParams.get("mode");
          await Bun.sleep(40);
          if (q === "fail") throw new Error("stream-boom");
          if (q === "redir") return redirect("/dest/");
          return <article>Loaded content</article>;
        }},
        { path: "/dest/", meta: { title: "Dest" }, body: "Arrived" },
      ],
    };`,
  );
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const get = (p: string, init?: RequestInit) => fetch(new URL(p, server.url), { redirect: "manual", ...init });

    const home = await (await get("/")).text();
    expect(home).toContain('<p data-eb>Subtree: widget-failed</p>');

    for (const [path, msg] of [["/sync-err/", "sync-boom"], ["/async-err/", "async-boom"], ["/ssr-err/", "ssr-boom"]] as const) {
      const res = await get(path);
      expect(res.status).toBe(500);
      const html = await res.text();
      expect(html).toContain("<div data-shell>");
      expect(html).toContain(`Caught route: ${msg}`);
    }

    // Streaming Page.loading delivers shell + fallback before resolved content
    const res = await get("/loading-ok/");
    expect(res.status).toBe(200);
    const chunks: string[] = [];
    for await (const c of res.body!.pipeThrough(new TextDecoderStream())) chunks.push(c);
    expect(chunks[0]).toContain("Loading route...");
    expect(chunks.join("")).toContain("<article>Loaded content</article>");

    // Streaming Page.loading catches async failure with Page.error
    const failHtml = await (await get("/loading-ok/?mode=fail")).text();
    expect(failHtml).toContain("Loading route...");
    expect(failHtml).toContain("Caught route: stream-boom");

    // Streaming Page.loading handles redirects cleanly; HEAD awaits real 303
    const redirHtml = await (await get("/loading-ok/?mode=redir")).text();
    expect(redirHtml).toContain('location.replace("/dest/")');
    const headRedir = await get("/loading-ok/?mode=redir", { method: "HEAD" });
    expect(headRedir.status).toBe(303);
    expect(headRedir.headers.get("location")).toBe("/dest/");
  }
  expect(log).toHaveBeenCalled();
});

test("Defer aborts cleanly on client disconnect, survives failing error fallbacks, and stays consistent on HEAD & revalidate", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  const trackerKey = "__bj_defer_test_" + Bun.randomUUIDv7();
  const tracker = { aborted: 0, finished: 0 };
  Reflect.set(globalThis, trackerKey, tracker);
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    await write(
      "site.tsx",
      `import { Defer } from "bloodjet";
      const tracker = globalThis[${JSON.stringify(trackerKey)}];
      function BrokenFallback(): any { throw new Error("fallback-also-failed"); }
      export default {
        pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          { path: "/abort/", meta: { title: "Abort" }, body: null, render: () => (
            <Defer fallback={<p>Waiting</p>}>{(signal) => new Promise((resolve) => {
              const t = setTimeout(() => { tracker.finished++; resolve(<p>Finished</p>); }, 2000);
              signal.addEventListener("abort", () => { clearTimeout(t); tracker.aborted++; resolve(<p>Aborted</p>); }, { once: true });
            })}</Defer>
          )},
          { path: "/bad-err/", meta: { title: "BadErr" }, body: null, render: () => (
            <Defer fallback={<p>Wait</p>} error={<BrokenFallback />}>{async () => { await Bun.sleep(10); throw new Error("primary"); }}</Defer>
          )},
          { path: "/fn-err/", meta: { title: "FnErr" }, body: null, render: () => (
            <Defer fallback={<p>Wait</p>} error={(err) => <p>Handled: {err.message}</p>}>{async () => { throw new Error("oops-fn"); }}</Defer>
          )},
          { path: "/shared-err/", meta: { title: "SharedErr" }, body: null, revalidate: 60, render: () => (
            <Defer fallback={<p>Wait</p>} error={(err) => <p>Shared handled: {err.message}</p>}>{async () => { throw new Error("shared-oops"); }}</Defer>
          )},
        ],
      };`,
    );
    await publish(root);
    using server = await start(root, 0);

    // 1. Client disconnects mid-stream (both identity & gzip) -> AbortSignal fires immediately
    for (const enc of ["identity", "gzip"]) {
      const ac = new AbortController();
      try {
        const res = await fetch(new URL("/abort/", server.url), { signal: ac.signal, headers: { "Accept-Encoding": enc } });
        const reader = res.body!.getReader();
        const first = await reader.read();
        expect(first.value?.byteLength).toBeGreaterThan(0);
        ac.abort();
        await reader.cancel().catch(() => {});
      } catch {}
    }
    await Bun.sleep(150);
    expect(tracker.aborted).toBe(2);
    expect(tracker.finished).toBe(0);
    expect(unhandled).toEqual([]);

    // 2. Failing error fallback inside Defer never resets the TCP stream
    for (const enc of ["identity", "gzip"]) {
      const res = await fetch(new URL("/bad-err/", server.url), { headers: { "Accept-Encoding": enc } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html.endsWith("</body></html>")).toBe(true);
    }

    // 3. Function error prop works on GET, HEAD, and revalidate (shared) pages
    const fnRes = await fetch(new URL("/fn-err/", server.url));
    expect(fnRes.status).toBe(200);
    expect(await fnRes.text()).toContain("Handled: oops-fn");
    expect((await fetch(new URL("/fn-err/", server.url), { method: "HEAD" })).status).toBe(200);

    const sharedRes = await fetch(new URL("/shared-err/", server.url));
    expect(sharedRes.status).toBe(200);
    expect(await sharedRes.text()).toContain("Shared handled: shared-oops");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    Reflect.deleteProperty(globalThis, trackerKey);
  }
  expect(log).toHaveBeenCalled();
});

test.skipIf(!CHROMIUM)(
  "Chromium hydration: error isolation, typed/large/script-closing props, nested & shared-state islands, only & media modes, and Defer without double hydration",
  async () => {
    await write(
      "store.ts",
      `let count = 0;
      const subs = new Set<() => void>();
      export const getCount = () => count;
      export const bump = () => { count++; subs.forEach((f) => f()); };
      export const subscribe = (f: () => void) => { subs.add(f); return () => subs.delete(f); };`,
    );
    await write(
      "crash.tsx",
      `import { island } from "bloodjet";
      function Crash() {
        if (typeof window !== "undefined") throw new Error("island-0-crash");
        return <p>crash-ssr</p>;
      }
      export default island(import.meta, Crash, "load");`,
    );
    await write(
      "inner.tsx",
      `import { useState } from "preact/hooks";
      import { island } from "bloodjet";
      function Inner({ label }: { label: string }) {
        const [n, setN] = useState(0);
        return <button id="inner-btn" onClick={() => setN((c) => c + 1)}>{label}:{n}</button>;
      }
      export default island(import.meta, Inner, "load");`,
    );
    await write(
      "outer.tsx",
      `import { useState } from "preact/hooks";
      import { island } from "bloodjet";
      import { bump } from "./store";
      import Inner from "./inner";
      function Outer() {
        const [n, setN] = useState(0);
        return <div><button id="outer-btn" onClick={() => { setN((c) => c + 1); bump(); }}>Outer:{n}</button><Inner label="Nested" /></div>;
      }
      export default island(import.meta, Outer, "load");`,
    );
    await write(
      "shared-read.tsx",
      `import { useEffect, useState } from "preact/hooks";
      import { island } from "bloodjet";
      import { getCount, subscribe } from "./store";
      function SharedRead() {
        const [n, setN] = useState(getCount);
        useEffect(() => subscribe(() => setN(getCount())), []);
        return <span id="shared-val">{n}</span>;
      }
      export default island(import.meta, SharedRead, "load");`,
    );
    await write(
      "typed-widget.tsx",
      `import { island } from "bloodjet";
      function TypedWidget({ when, map, undef, list, dangerous, big }: {
        when: Date; map: Map<string, number>; undef?: string; list: (number | undefined)[]; dangerous: string; big: string;
      }) {
        const ok = when instanceof Date && when.getUTCFullYear() === 2026 && map instanceof Map && map.get("k") === 7
          && undef === undefined && list.length === 3 && list[1] === undefined && big.length === 200_000;
        return <div id="typed-out" data-ok={String(ok)}>{dangerous}</div>;
      }
      export default island(import.meta, TypedWidget, "load");`,
    );
    await write(
      "client-only.tsx",
      `import { useState } from "preact/hooks";
      import { island } from "bloodjet";
      function ClientOnly({ prefix }: { prefix: string }) {
        // Touches window during render — would throw if ever executed on the server!
        const w = window.innerWidth;
        const [n, setN] = useState(0);
        return <button id="only-btn" onClick={() => setN((c) => c + 1)}>{prefix}:{w}:{n}</button>;
      }
      export default island(import.meta, ClientOnly, "only", <span id="only-fallback">Client loading...</span>);`,
    );
    await write(
      "media-box.tsx",
      `import { useEffect, useState } from "preact/hooks";
      import { island } from "bloodjet";
      function MediaBox() {
        const [ready, setReady] = useState(false);
        useEffect(() => setReady(true), []);
        return <div id="media-box" data-hydrated={String(ready)}>{ready ? "mobile-ready" : "ssr-only"}</div>;
      }
      export default island(import.meta, MediaBox, "media:(max-width: 600px)");`,
    );
    await write(
      "idle-defer.tsx",
      `import { useEffect } from "preact/hooks";
      import { island } from "bloodjet";
      function IdleDefer({ name }: { name: string }) {
        useEffect(() => { ((window as any).__idleMounts ||= []).push(name); }, []);
        return <span data-idle={name}>{name}</span>;
      }
      export default island(import.meta, IdleDefer, "idle");`,
    );
    await write(
      "eb-island.tsx",
      `import { useState } from "preact/hooks";
      import { ErrorBoundary, island } from "bloodjet";
      function Flaky({ fail }: { fail: boolean }) {
        if (fail) throw new Error("client-boom");
        return <span id="eb-ok">Healthy</span>;
      }
      function EbIsland() {
        const [fail, setFail] = useState(false);
        return (
          <div>
            <button id="eb-trip" onClick={() => setFail(true)}>Trip</button>
            <ErrorBoundary fallback={(err, reset) => <button id="eb-reset" onClick={() => { setFail(false); reset(); }}>Reset:{err.message}</button>}>
              <Flaky fail={fail} />
            </ErrorBoundary>
          </div>
        );
      }
      export default island(import.meta, EbIsland, "load");`,
    );
    await write(
      "live-typed.tsx",
      `import { island } from "bloodjet";
      function LiveTyped({ payload }: { payload: unknown }) {
        const label = payload instanceof Map ? "Map:" + payload.get("live") : "Plain:" + String(payload);
        return <div id="live-typed">{label}</div>;
      }
      export default island(import.meta, LiveTyped, "load");`,
    );
    await write(
      "site.tsx",
      `import { Defer } from "bloodjet";
      import Crash from "./crash";
      import Outer from "./outer";
      import SharedRead from "./shared-read";
      import TypedWidget from "./typed-widget";
      import ClientOnly from "./client-only";
      import MediaBox from "./media-box";
      import IdleDefer from "./idle-defer";
      import EbIsland from "./eb-island";
      import LiveTyped from "./live-typed";
      export default {
        pages: [
          {
            path: "/",
            meta: { title: "Hydration Suite" },
            body: (
              <main>
                <Crash />
                <Outer />
                <SharedRead />
                <TypedWidget
                  when={new Date("2026-07-04T00:00:00Z")}
                  map={new Map([["k", 7]])}
                  undef={undefined}
                  list={[1, undefined, 3]}
                  dangerous={'</script><script>window.__xss=1</script><!-- -->'}
                  big={"a".repeat(200_000)}
                />
                <ClientOnly prefix="W" />
                <MediaBox />
                <EbIsland />
              </main>
            ),
          },
          {
            path: "/stream/",
            meta: { title: "Stream" },
            body: <><IdleDefer name="static" /><LiveTyped payload="plain" /></>,
            render: () => (
              <main>
                <IdleDefer name="shell" />
                <LiveTyped payload={new Map([["live", 99]])} />
                <Defer fallback={<p>Loading</p>}>{async () => {
                  await Bun.sleep(20);
                  return <IdleDefer name="deferred" />;
                }}</Defer>
              </main>
            ),
          },
        ],
      };`,
    );

    await publish(root);
    // Verify client-only island never ran on server and rendered its fallback HTML
    const builtHtml = await Bun.file(root + "/dist/index.html").text();
    expect(builtHtml).toContain("Client loading...");
    expect(builtHtml).not.toContain('id="only-btn"');

    for (const open of [start, dev]) {
      using server = await open(root, 0);

      // Desktop viewport (1280px): media:(max-width: 600px) must NOT hydrate yet
      const b = (await getBrowser())!;
      const page = await b.openPage(server.url.href, { width: 1280, height: 800 });
      await Bun.sleep(450);

      // 1. Error isolation + nested islands + shared state
      await page.evalJs(`document.getElementById("outer-btn").click(); document.getElementById("outer-btn").click();`);
      await page.evalJs(`document.getElementById("inner-btn").click();`);
      await Bun.sleep(80);
      expect(await page.evalJs(`document.getElementById("outer-btn").textContent`)).toBe("Outer:2");
      expect(await page.evalJs(`document.getElementById("inner-btn").textContent`)).toBe("Nested:1");
      expect(await page.evalJs(`document.getElementById("shared-val").textContent`)).toBe("2");

      // 2. Typed props + large 200KB props + script-closing XSS safety
      expect(await page.evalJs(`document.getElementById("typed-out").dataset.ok`)).toBe("true");
      expect(await page.evalJs(`document.getElementById("typed-out").textContent`)).toBe('</script><script>window.__xss=1</script><!-- -->');
      expect(await page.evalJs(`Boolean(window.__xss)`)).toBe(false);

      // 3. Client-only island replaced fallback cleanly and is interactive
      expect(await page.evalJs(`document.getElementById("only-fallback")`)).toBeNull();
      await page.evalJs(`document.getElementById("only-btn").click()`);
      await Bun.sleep(50);
      expect(await page.evalJs(`document.getElementById("only-btn").textContent`)).toBe("W:1280:1");

      // 4. Media-query island stays unhydrated at 1280px, then hydrates when resized to 500px!
      expect(await page.evalJs(`document.getElementById("media-box").dataset.hydrated`)).toBe("false");
      await page.resize(500, 800);
      await Bun.sleep(300);
      expect(await page.evalJs(`document.getElementById("media-box").dataset.hydrated`)).toBe("true");

      // 5. Client ErrorBoundary catches & resets cleanly
      expect(await page.evalJs(`document.getElementById("eb-ok").textContent`)).toBe("Healthy");
      await page.evalJs(`document.getElementById("eb-trip").click()`);
      await Bun.sleep(80);
      expect(await page.evalJs(`document.getElementById("eb-reset").textContent`)).toBe("Reset:client-boom");
      await page.evalJs(`document.getElementById("eb-reset").click()`);
      await Bun.sleep(80);
      expect(await page.evalJs(`document.getElementById("eb-ok").textContent`)).toBe("Healthy");
      await page.close();

      // 6. Streamed page: idle island inside Defer mounts STRICTLY ONCE + lazy typed prop decoder works on live route!
      const sp = await (await getBrowser())!.openPage(new URL("/stream/", server.url).href);
      await Bun.sleep(600);
      const mounts = await sp.evalJs<string[]>(`window.__idleMounts`);
      expect(mounts.sort()).toEqual(["deferred", "shell"]);
      expect(await sp.evalJs(`document.getElementById("live-typed").textContent`)).toBe("Map:99");
      await sp.close();
    }
  },
  30_000,
);

test("memory stays bounded over thousands of live, revalidate, and streamed renders", async () => {
  await write(
    "site.tsx",
    `import { Defer } from "bloodjet";
    export default {
      pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/live/", meta: { title: "Live" }, body: null, render: (req) => <div style={{ color: "red" }}>Live {new URL(req.url).search}</div> },
        { path: "/shared/", meta: { title: "Shared" }, body: null, revalidate: 60, render: (req) => <p>{req.url}</p> },
        { path: "/stream/", meta: { title: "Stream" }, body: null, render: () => <Defer fallback="...">{async () => <p>ok</p>}</Defer> },
      ],
    };`,
  );
  await publish(root);
  using server = await start(root, 0);

  // Saturate the 1000-entry revalidate LRU cache first
  for (let i = 0; i < 1100; i++) await (await fetch(new URL("/shared/?u=" + i, server.url))).text();
  for (let i = 0; i < 500; i++) await (await fetch(new URL("/live/?w=" + i, server.url))).text();
  for (let i = 0; i < 100; i++) await (await fetch(new URL("/stream/?w=" + i, server.url))).text();
  Bun.gc(true);
  const heapBefore = process.memoryUsage().heapUsed;

  // Run another large batch past the LRU cap
  for (let i = 1100; i < 2200; i++) await (await fetch(new URL("/shared/?u=" + i, server.url))).text();
  for (let i = 0; i < 1500; i++) await (await fetch(new URL("/live/?i=" + i, server.url))).text();
  for (let i = 0; i < 200; i++) await (await fetch(new URL("/stream/?s=" + i, server.url))).text();
  Bun.gc(true);
  const heapAfter = process.memoryUsage().heapUsed;

  // Heap growth after saturation must stay tightly bounded (< 15 MB)
  expect(heapAfter - heapBefore).toBeLessThan(15 * 1024 * 1024);
});
