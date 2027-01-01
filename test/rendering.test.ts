import { resolve } from "node:path";
import { answered, launchChrome } from "./_chrome";
import { CHROMIUM_BIN, rmSafe, skipIfNoChromium } from "./_platform";
import { readLateParts } from "./security/helpers";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { detectEnhanceWantsProps, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import {
  clientPropsDecoder,
  clientPropsReviverV,
  collectVNodeRefKeys,
  decodeProps,
  encodeProps,
  reviveProps,
} from "../src/core/props";

const CHROMIUM = !skipIfNoChromium("rendering Chromium E2E") ? CHROMIUM_BIN : undefined;

type BrowserHandle = {
  openPage(
    url: string,
    opts?: { width?: number; height?: number },
  ): Promise<{
    evalJs<T = unknown>(expression: string): Promise<T>;
    resize(width: number, height: number): Promise<void>;
    errors: string[];
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
};

async function launchBrowser(): Promise<BrowserHandle> {
  const chrome = await launchChrome({ bin: CHROMIUM! });

  async function openPage(url: string, opts?: { width?: number; height?: number }) {
    const tab = await chrome.newTab();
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
        errors.push(
          msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || "exception",
        );
      }
    };
    const send = (method: string, params?: Record<string, unknown>) =>
      answered(
        new Promise<any>((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        }),
        `${method} ${params?.expression ?? params?.url ?? ""}`.slice(0, 200),
      );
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
        await chrome.closeTab(tab.id);
      },
    };
  }

  return {
    openPage,
    close: () => chrome.close(),
  };
}

let browser: BrowserHandle | undefined;
let browserPromise: Promise<BrowserHandle | undefined> | undefined;
/** Waits until an expression about the page is true. `TEXT(id)` is the text of an element. */
async function until(page: { evalJs<T>(expression: string): Promise<T> }, condition: string) {
  const script = `((TEXT) => Boolean(${condition}))((id) => document.getElementById(id)?.textContent)`;
  for (let attempt = 0; attempt < 250; attempt++) {
    // Preact draws an update after the event that caused it.
    if (await page.evalJs<boolean>(script).catch(() => false)) return;
    await Bun.sleep(40);
  }
  throw new Error(`Never became true: ${condition}`);
}

const getBrowser = () =>
  (browserPromise ??= CHROMIUM ? launchBrowser().then((b) => (browser = b)) : Promise.resolve(undefined));
afterAll(async () => {
  await browser?.close();
});

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = resolve(import.meta.dir, ".render-" + Bun.randomUUIDv7());
});
afterEach(() => rmSafe(root));

test("typed props codec round-trips Date, Map, Set, URL, RegExp, BigInt, Uint8Array, undefined, special numbers, and $t collisions", () => {
  const clientDecode = new Function("s", clientPropsDecoder + "return $d(s);") as (s: string) => Record<string, any>;
  const input = {
    text: "</script><script>window.__xss=1</script><!-- -->\u2028\u2029",
    undefProp: undefined,
    arr: [1, undefined, null, new Date("2026-06-15T12:00:00Z")],
    date: new Date("2026-01-01T00:00:00Z"),
    badDate: new Date(NaN),
    map: new Map<unknown, unknown>([
      ["k", new Set([1n, 2n])],
      [new Date("2026-02-02T00:00:00Z"), undefined],
    ]),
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
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, render: () => (
          <ErrorBoundary fallback={(err) => <p data-eb="">Subtree: {err.message}</p>}>
            <Boom msg="widget-failed" />
          </ErrorBoundary>
        )},
        { path: "/sync-err/", meta: { title: "SyncErr" }, body: null, error: RouteErr, render() { throw new Error("sync-boom"); } },
        { path: "/async-err/", meta: { title: "AsyncErr" }, body: null, error: RouteErr, async render() { await Bun.sleep(5); throw new Error("async-boom"); } },
        { path: "/ssr-err/", meta: { title: "SsrErr" }, body: null, error: RouteErr, render: () => <Boom msg="ssr-boom" /> },
        { path: "/loading-ok/", meta: { title: "Load" }, body: null, loading: Loading, error: RouteErr, async render({ request: req }) {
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
    expect(home).toContain("<p data-eb>Subtree: widget-failed</p>");

    for (const [path, msg] of [
      ["/sync-err/", "sync-boom"],
      ["/async-err/", "async-boom"],
      ["/ssr-err/", "ssr-boom"],
    ] as const) {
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
    expect(readLateParts(chunks.join(""))).toContain("<article>Loaded content</article>");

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

test("an error of a page can't control the terminal of the server", async () => {
  await write(
    "site.tsx",
    `import { Defer, personal } from "bloodjet";
    const fail = (where) => { throw new Error(where + " \\x1b]0;owned\\x07\\x1b[2J postgres://root:hunter2@db/x"); };
    const Failing = personal("terminal", () => fail("personal"), { error: <p>Sorry</p> });
    export default {
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <Failing /> },
        { path: "/page/", render: () => fail("page") },
        { path: "/caught/", render: () => fail("caught"), error: () => <p>Sorry</p> },
        { path: "/defer/", render: () => <Defer error={() => fail("fallback")}>{async () => fail("defer")}</Defer> },
      ],
    };`,
  );
  await publish(root);
  const logs: string[] = [];
  using _log = spyOn(console, "error").mockImplementation((...parts) => void logs.push(parts.map(String).join(" ")));
  using server = await start(root, 0);
  for (const path of ["/", "/page/", "/caught/", "/defer/"]) await (await fetch(new URL(path, server.url))).text();
  for (const where of ["personal", "page", "caught", "fallback", "defer"]) {
    expect(logs.filter((line) => line.includes(`${where}  postgres://root:hunter2@db/x`))).toHaveLength(1);
  }
  expect(logs.join("\n")).not.toMatch(/[\x07\x1b]/);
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
        visitor: null, pages: [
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
        const res = await fetch(new URL("/abort/", server.url), {
          signal: ac.signal,
          headers: { "Accept-Encoding": enc },
        });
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
      `"use client";
      function Crash() {
        if (typeof window !== "undefined") throw new Error("island-0-crash");
        return <p>crash-ssr</p>;
      }
      export const hydrate = "load"; export default Crash;`,
    );
    await write(
      "inner.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function Inner({ label }: { label: string }) {
        const [n, setN] = useState(0);
        return <button id="inner-btn" onClick={() => setN((c) => c + 1)}>{label}:{n}</button>;
      }
      export const hydrate = "load"; export default Inner;`,
    );
    await write(
      "outer.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      import { bump } from "./store";
      import Inner from "./inner";
      function Outer() {
        const [n, setN] = useState(0);
        return <div><button id="outer-btn" onClick={() => { setN((c) => c + 1); bump(); }}>Outer:{n}</button><Inner label="Nested" /></div>;
      }
      export const hydrate = "load"; export default Outer;`,
    );
    await write(
      "shared-read.tsx",
      `"use client";
import { useEffect, useState } from "preact/hooks";
      
      import { getCount, subscribe } from "./store";
      function SharedRead() {
        const [n, setN] = useState(getCount);
        useEffect(() => subscribe(() => setN(getCount())), []);
        return <span id="shared-val">{n}</span>;
      }
      export const hydrate = "load"; export default SharedRead;`,
    );
    await write(
      "typed-widget.tsx",
      `"use client";
      function TypedWidget({ when, map, undef, list, dangerous, big }: {
        when: Date; map: Map<string, number>; undef?: string; list: (number | undefined)[]; dangerous: string; big: string;
      }) {
        const ok = when instanceof Date && when.getUTCFullYear() === 2026 && map instanceof Map && map.get("k") === 7
          && undef === undefined && list.length === 3 && list[1] === undefined && big.length === 200_000;
        return <div id="typed-out" data-ok={String(ok)}>{dangerous}</div>;
      }
      export const hydrate = "load"; export default TypedWidget;`,
    );
    await write(
      "client-only.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function ClientOnly({ prefix }: { prefix: string }) {
        // Touches window during render — would throw if ever executed on the server!
        const w = window.innerWidth;
        const [n, setN] = useState(0);
        return <button id="only-btn" onClick={() => setN((c) => c + 1)}>{prefix}:{w}:{n}</button>;
      }
      export const hydrate = "only"; export const Fallback = <span id="only-fallback">Client loading...</span>; export default ClientOnly;`,
    );
    await write(
      "media-box.tsx",
      `"use client";
import { useEffect, useState } from "preact/hooks";
      
      function MediaBox() {
        const [ready, setReady] = useState(false);
        useEffect(() => setReady(true), []);
        return <div id="media-box" data-hydrated={String(ready)}>{ready ? "mobile-ready" : "ssr-only"}</div>;
      }
      export const hydrate = "media:(max-width: 600px)"; export default MediaBox;`,
    );
    await write(
      "idle-defer.tsx",
      `"use client";
import { useEffect } from "preact/hooks";
      
      function IdleDefer({ name }: { name: string }) {
        useEffect(() => { ((window as any).__idleMounts ||= []).push(name); }, []);
        return <span data-idle={name}>{name}</span>;
      }
      export const hydrate = "idle"; export default IdleDefer;`,
    );
    await write(
      "eb-island.tsx",
      `"use client";
import { useState } from "preact/hooks";
       import { ErrorBoundary } from "bloodjet";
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
      export const hydrate = "load"; export default EbIsland;`,
    );
    await write(
      "live-typed.tsx",
      `"use client";
      function LiveTyped({ payload }: { payload: unknown }) {
        const label = payload instanceof Map ? "Map:" + payload.get("live") : "Plain:" + String(payload);
        return <div id="live-typed">{label}</div>;
      }
      export const hydrate = "load"; export default LiveTyped;`,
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
        visitor: null, pages: [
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

      // 1. Error isolation + nested islands + shared state. A click before the island has started does nothing.
      await until(page, `TEXT("outer-btn") === "Outer:1" || (document.getElementById("outer-btn").click(), false)`);
      expect(await page.evalJs(`document.getElementById("outer-btn").textContent`)).toBe("Outer:1");
      await page.evalJs(`document.getElementById("outer-btn").click();`);
      await page.evalJs(`document.getElementById("inner-btn").click();`);
      await until(page, `TEXT("shared-val") === "2" && TEXT("inner-btn") === "Nested:1"`);
      expect(await page.evalJs(`document.getElementById("outer-btn").textContent`)).toBe("Outer:2");
      expect(await page.evalJs(`document.getElementById("inner-btn").textContent`)).toBe("Nested:1");
      expect(await page.evalJs(`document.getElementById("shared-val").textContent`)).toBe("2");

      // 2. Typed props + large 200KB props + script-closing XSS safety
      expect(await page.evalJs(`document.getElementById("typed-out").dataset.ok`)).toBe("true");
      expect(await page.evalJs(`document.getElementById("typed-out").textContent`)).toBe(
        "</script><script>window.__xss=1</script><!-- -->",
      );
      expect(await page.evalJs(`Boolean(window.__xss)`)).toBe(false);

      // 3. Client-only island replaced fallback cleanly and is interactive
      await until(page, `document.getElementById("only-btn")`);
      expect(await page.evalJs(`document.getElementById("only-fallback")`)).toBeNull();
      await page.evalJs(`document.getElementById("only-btn").click()`);
      await until(page, `TEXT("only-btn") === "W:1280:1"`);
      expect(await page.evalJs(`document.getElementById("only-btn").textContent`)).toBe("W:1280:1");

      // 4. Media-query island stays unhydrated at 1280px, then hydrates when resized to 500px!
      expect(await page.evalJs(`document.getElementById("media-box").dataset.hydrated`)).toBe("false");
      await page.resize(500, 800);
      await until(page, `document.getElementById("media-box").dataset.hydrated === "true"`);
      expect(await page.evalJs(`document.getElementById("media-box").dataset.hydrated`)).toBe("true");

      // 5. Client ErrorBoundary catches & resets cleanly
      expect(await page.evalJs(`document.getElementById("eb-ok").textContent`)).toBe("Healthy");
      await until(page, `document.getElementById("eb-reset") || (document.getElementById("eb-trip").click(), false)`);
      expect(await page.evalJs(`document.getElementById("eb-reset").textContent`)).toBe("Reset:client-boom");
      await page.evalJs(`document.getElementById("eb-reset").click()`);
      await until(page, `document.getElementById("eb-ok")`);
      expect(await page.evalJs(`document.getElementById("eb-ok").textContent`)).toBe("Healthy");
      await page.close();

      // 6. Streamed page: idle island inside Defer mounts STRICTLY ONCE + lazy typed prop decoder works on live route!
      const sp = await (await getBrowser())!.openPage(new URL("/stream/", server.url).href);
      await until(sp, `window.__idleMounts?.length >= 2`);
      await Bun.sleep(100);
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
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/live/", meta: { title: "Live" }, body: null, render: ({ request: req }) => <div style={{ color: "red" }}>Live {new URL(req.url).search}</div> },
        { path: "/shared/", meta: { title: "Shared" }, body: null, revalidate: 60, render: ({ searchParams }) => <p>{JSON.stringify(searchParams)}</p> },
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

test("named island exports work in build/start/dev (including multiple per file) and unexported/broken islands give clear errors", async () => {
  await write(
    "isle.tsx",
    `"use client";
import { useState } from "preact/hooks";
    
    function I({ label }: { label: string }) {
      const [n, setN] = useState(0);
      return <button id="named-btn" onClick={() => setN((c) => c + 1)}>{label}:{n}</button>;
    }
    export const Isle = I;`,
  );
  await write(
    "pair.tsx",
    `"use client";
import { useState } from "preact/hooks";
    
    function A({ init }: { init: number }) {
      const [n, setN] = useState(init);
      return <button id="pair-a" onClick={() => setN((c) => c + 1)}>A:{n}</button>;
    }
    function B({ init }: { init: number }) {
      const [n, setN] = useState(init);
      return <button id="pair-b" onClick={() => setN((c) => c + 1)}>B:{n}</button>;
    }
    export const hydrate = "load";
    export const Plus = A;
    export const Idle = B;`,
  );
  await write(
    "site.tsx",
    `import { Isle } from "./isle";
    import { Plus, Idle } from "./pair";
    export default {
      pages: [{ path: "/", meta: { title: "Named" }, body: <main><Isle label="Hi" /><Plus init={2} /><Idle init={9} /></main> }],
    };`,
  );
  await publish(root);
  if (CHROMIUM) {
    for (const open of [start, dev]) {
      using server = await open(root, 0);
      const page = await browser!.openPage(server.url.href);
      await Bun.sleep(500);
      await page.evalJs(
        `document.getElementById("named-btn").click(); document.getElementById("pair-a").click(); document.getElementById("pair-b").click();`,
      );
      await Bun.sleep(100);
      expect(await page.evalJs(`document.getElementById("named-btn").textContent`)).toBe("Hi:1");
      expect(await page.evalJs(`document.getElementById("pair-a").textContent`)).toBe("A:3");
      expect(await page.evalJs(`document.getElementById("pair-b").textContent`)).toBe("B:10");
      await page.close();
    }
  }

  // Invalid hydrate export -> actionable error naming file & allowed modes
  const r2 = import.meta.dir + "/.render-err-" + Bun.randomUUIDv7();
  try {
    await Bun.write(r2 + "/local.tsx", `"use client"; export const hydrate = "eager"; export const Wrap = () => <b/>;`);
    await Bun.write(
      r2 + "/site.tsx",
      `import { Wrap } from "./local"; export default { pages: [{ path: "/", meta: { title: "E" }, body: <Wrap /> }] };`,
    );
    await expect(publish(r2)).rejects.toThrow(/Invalid export const hydrate.*local\.tsx/);

    // Enhance script missing default export -> clear error
    await Bun.write(r2 + "/bad-enh.ts", `export const attach = () => {};`);
    await Bun.write(
      r2 + "/site.tsx",
      `import { enhance } from "bloodjet"; const E = enhance(import.meta, () => <b/>, "./bad-enh.ts"); export default { pages: [{ path: "/", meta: { title: "E" }, body: <E /> }] };`,
    );
    await expect(publish(r2)).rejects.toThrow(/Enhance client "bad-enh\.ts" must have a default export/);

    // Broken import inside island -> formatted with file & reason, not bare "Bundle failed"
    await Bun.write(
      r2 + "/broken.tsx",
      `"use client"; import nope from "./missing-mod"; export const Broken = () => <b>{String(nope)}</b>;`,
    );
    await Bun.write(
      r2 + "/site.tsx",
      `import { Broken } from "./broken"; export default { pages: [{ path: "/", meta: { title: "E" }, body: <Broken /> }] };`,
    );
    await expect(publish(r2)).rejects.toThrow(/missing-mod.*broken\.tsx/);
  } finally {
    await rm(r2, { recursive: true, force: true });
  }
});

test("personal() mixes a cached shared shell with per-visitor streaming: 2-visitor parallel isolation, 0 B JS in-order, out-of-order streaming, 0 leaks to .md/llms, abort & middleware", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  const key = "__bj_personal_test_" + Bun.randomUUIDv7();
  const stats = { shellRenders: 0, personalBuildRuns: 0, shellSawMember: false, aborted: 0 };
  Reflect.set(globalThis, key, stats);
  // What marks the place of a part while a page is made, but with a guessed random part.
  const SPOOFED_MARK = "000000000000:0";
  try {
    await write(
      "badge.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function BadgeView({ count }: { count: number }) {
        const [n, setN] = useState(count);
        return <button id="cart-badge" onClick={() => setN((c) => c + 1)}>Cart:{n}</button>;
      }
      export const Badge = BadgeView;`,
    );
    await write(
      "site.tsx",
      `import { personal } from "bloodjet";
      import { Badge } from "./badge";
      const stats = globalThis[${JSON.stringify(key)}];
      const Bag = personal("shop-bag", (_props, { cookies, locals }) => {
        stats.personalBuildRuns++;
        const c = cookies.get("cart") ?? "guest";
        return locals.member ? \`\${locals.member}:\${c}\` : c;
      });
      const CartBadge = personal("shop-badge", async (_props, { cookies }) => {
        const raw = cookies.get("cart") ?? "0";
        await Bun.sleep(40);
        if (raw === "mutate") { cookies.set("bad", "1"); return "nope"; }
        return <Badge count={Number(raw) || 0} />;
      }, { error: <span>err-caught</span> });
      const Endless = personal("shop-endless", (_props, { signal }) => new Promise((resolve) => {
        const t = setTimeout(() => resolve(<b>late</b>), 2000);
        signal.addEventListener("abort", () => { clearTimeout(t); stats.aborted++; resolve(<b>aborted</b>); }, { once: true });
      }));
      const Layout = ({ children }: any) => (
        <div>
          <header>
            <a href="/cart/">Bag (<Bag />)</a>
          </header>
          {children}
        </div>
      );
      export default {
        origin: "https://shop.example", llms: { full: true },
        layout: Layout,
        middleware: {
          match: ["/shop/", "/about/"],
          handle: async (req, ctx, next) => {
          const u = ctx.cookies.get("user");
          if (u) ctx.locals.member = u;
          return next();
          },
        },
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main><h1>Welcome</h1></main> },
          { path: "/about/", meta: { title: "About" }, body: <main><h1>About Static</h1></main> },
          {
            path: "/shop/",
            meta: { title: "Shop" },
            revalidate: 60,
            body: <main><Badge count={0} /></main>,
            render: async (ctx) => {
              stats.shellRenders++;
              try {
                if (ctx.locals.member) stats.shellSawMember = true;
              } catch {
                // Expected: shared revalidate shell cannot access visitor locals.
              }
              return (
                <main>
                  <h1>Catalog</h1>
                  <div dangerouslySetInnerHTML={{ __html: "<!--${SPOOFED_MARK}-->" }} />
                  <CartBadge fallback={<span id="ooo-slot">0</span>} />
                </main>
              );
            },
          },
          {
            path: "/inorder-only/",
            meta: { title: "NoJS" },
            revalidate: 60,
            body: null,
            render: () => {
              stats.shellRenders++;
              return <main><h1>NoJS Catalog</h1></main>;
            },
          },
          {
            path: "/personal-abort/",
            meta: { title: "Abort" },
            revalidate: 60,
            body: null,
            render: () => (
              <main>
                <Endless fallback={<i>loading</i>} />
              </main>
            ),
          },
        ],
      };`,
    );

    await publish(root);
    // 1. Personal parts MUST NOT run at build time, and static/md/llms files MUST NOT contain personal data or markers
    expect(stats.personalBuildRuns).toBe(0);
    for (const file of ["/index.html", "/about/index.html", "/about.md", "/llms.txt", "/llms-full.txt"]) {
      const content = await Bun.file(root + "/dist" + file).text();
      expect(content).not.toMatch(/<!--\w+:\d+\/?-->/);
    }

    using server = await start(root, 0);
    const get = (p: string, headers?: HeadersInit) => fetch(new URL(p, server.url), { headers });

    // 2. Parallel 2-visitor isolation proof on /shop/ (revalidate: 60 + middleware locals + a part that comes late)
    stats.shellRenders = 0;
    const batch = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const isAlice = i % 2 === 0;
        const cookie = isAlice ? "user=alice; cart=5" : "user=bob; cart=99";
        return get("/shop/", { Cookie: cookie }).then(async (res) => ({
          isAlice,
          cc: res.headers.get("cache-control"),
          etag: res.headers.get("etag"),
          html: await res.text(),
        }));
      }),
    );
    expect(stats.shellRenders).toBe(1);
    expect(stats.shellSawMember).toBe(false);
    for (const item of batch) {
      expect(item.cc).toBe("private, no-store");
      expect(item.etag).toBeNull();
      if (item.isAlice) {
        expect(item.html).toContain("Bag (alice:5)");
        expect(item.html).toContain("Cart:5");
        expect(item.html).not.toMatch(/\bbob\b/);
        expect(item.html).not.toContain("Cart:99");
      } else {
        expect(item.html).toContain("Bag (bob:99)");
        expect(item.html).toContain("Cart:99");
        expect(item.html).not.toMatch(/\balice\b/);
        expect(item.html).not.toContain("Cart:5");
      }
      // A comment in the shell that looks like the mark of a part stays harmless literal HTML, never the place of a part
      expect(item.html).toContain(`<!--${SPOOFED_MARK}-->`);
    }

    // 3. Markdown twin & Accept: text/markdown on /shop/ NEVER leak Alice or Bob
    for (const mdRes of [
      await get("/shop.md", { Cookie: "user=alice; cart=5" }),
      await get("/shop/", { Accept: "text/markdown", Cookie: "user=bob; cart=99" }),
    ]) {
      const md = await mdRes.text();
      expect(md).toContain("Catalog");
      expect(md).not.toContain("alice");
      expect(md).not.toContain("bob");
      expect(md).not.toContain("Cart:5");
      expect(md).not.toContain("Cart:99");
    }

    // 4. A personal part without a fallback on /inorder-only/ ships ZERO <script> tags (0 B browser JS, works with JS disabled!)
    const nojsA = await get("/inorder-only/", { Cookie: "cart=17" });
    const nojsHtml = await nojsA.text();
    expect(nojsA.headers.get("cache-control")).toBe("private, no-store");
    expect(nojsHtml).toContain("Bag (17)");
    expect(nojsHtml).not.toMatch(/<script(?![^>]*(?:ld\+json|speculationrules))/);
    expect(nojsHtml).not.toContain("<template");

    // 5. Static page /about/ (no render()) with the personal part of Site.layout is made for each visitor!
    const aboutAlice = await (await get("/about/", { Cookie: "user=alice; cart=3" })).text();
    const aboutBob = await (await get("/about/", { Cookie: "user=bob; cart=8" })).text();
    expect(aboutAlice).toContain("Bag (alice:3)");
    expect(aboutBob).toContain("Bag (bob:8)");

    // 6. Calling cookies.set() inside a personal part shows its error cleanly instead of crashing
    const mutHtml = await (await get("/shop/", { Cookie: "cart=mutate" })).text();
    expect(mutHtml).toContain("err-caught");
    expect(mutHtml.endsWith("</body></html>")).toBe(true);

    // 7. Client disconnecting mid-stream aborts the signal of a personal part immediately
    const ac = new AbortController();
    try {
      const res = await fetch(new URL("/personal-abort/", server.url), { signal: ac.signal });
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => {});
    } catch {}
    await Bun.sleep(150);
    expect(stats.aborted).toBe(1);

    // 8. Chromium E2E: a late personal part takes the place of its fallback & hydrates the named-export <Badge count={7} /> in it!
    if (CHROMIUM) {
      const page = await browser!.openPage(new URL("/shop/", server.url).href);
      // Set cookie via document.cookie then reload so server sees visitor cookie
      await page.evalJs(`document.cookie = "user=chloe; path=/"; document.cookie = "cart=7; path=/"`);
      await page.close();
      // Pass Cookie directly via fresh page using a tiny navigation with cookie set on origin
      const p2 = await browser!.openPage(new URL("/", server.url).href);
      await p2.evalJs(
        `document.cookie = "user=chloe; path=/"; document.cookie = "cart=7; path=/"; location.href = "/shop/";`,
      );
      await Bun.sleep(500);
      expect(await p2.evalJs(`document.body.textContent`)).toContain("Bag (chloe:7)");
      await p2.evalJs(`document.getElementById("cart-badge").click()`);
      await Bun.sleep(80);
      expect(await p2.evalJs(`document.getElementById("cart-badge").textContent`)).toBe("Cart:8");
      await p2.close();
    }
  } finally {
    Reflect.deleteProperty(globalThis, key);
  }
  expect(log).toHaveBeenCalled();
});

test("rendering guards: class props, Defer inside island, request abort & stream cancel, swap null-safety, loading redirect/markdown, and double-hydrate", async () => {
  // 1. encodeProps rejects arbitrary class instances (kills props-proto-check)
  class CustomBox {
    x = 1;
  }
  expect(() => encodeProps({ box: new CustomBox() }, "box.tsx")).toThrow("JSON data");

  // 2. $defer swap script is null-safe when target template/div is absent (kills render-swap-null-guard)
  const { swap } = await import("../src/render/head");
  const swapCode = swap.replace(/^<script>|<\/script>$/g, "");
  class FakeDocument {
    get currentScript() {
      return { previousElementSibling: null, remove() {} };
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }
  const runSwap = new Function("Document", "document", "window", `${swapCode}; $defer(999);`);
  expect(() => runSwap(FakeDocument, new FakeDocument(), {})).not.toThrow();

  // 3. Defer inside an island throws (kills idx-defer-inside-island)
  await write(
    "bad-island.tsx",
    `"use client"; import { Defer } from "bloodjet";
    export default () => <Defer>{async () => "x"}</Defer>;`,
  );
  await write(
    "site.tsx",
    `import Bad from "./bad-island"; export default { pages: [{ path: "/", meta: { title: "H" }, body: <Bad /> }] };`,
  );
  await expect(publish(root)).rejects.toThrow("Use Defer inside a page and outside islands");

  // 4. Request abort, stream cancel, loading open-redirect block, loading Markdown await, and $mount double-hydrate guard
  const signals: AbortSignal[] = [];
  Reflect.set(globalThis, root + ":sig", signals);
  try {
    await write(
      "btn.tsx",
      `"use client";
      export default ({ n }: { n: number }) => <button>{n}</button>;`,
    );
    await write(
      "site.tsx",
      `import { Defer, redirect, type Site } from "bloodjet";
      import Btn from "./btn";
      const sigs = globalThis[import.meta.dir + ":sig"] as AbortSignal[];
      export default {
        visitor: null, pages: [
          { path: "/", meta: { title: "H" }, body: <main><Btn n={0} /></main>, render: () => <main><Btn n={1} /></main> },
          {
            path: "/abort/",
            meta: { title: "Abort" },
            body: null,
            render: () => (
              <main>
                <Defer fallback="wait">
                  {(signal) => {
                    sigs.push(signal);
                    return new Promise<string>((resolve) => {
                      signal.addEventListener("abort", () => resolve("aborted"), { once: true });
                      setTimeout(() => resolve("done"), 5000);
                    });
                  }}
                </Defer>
              </main>
            ),
          },
          {
            path: "/load-redir/",
            meta: { title: "LR" },
            loading: <p>LOADING_SHELL</p>,
            body: null,
            async render({ request: req }) {
              await Bun.sleep(5);
              const q = new URL(req.url).searchParams.get("to");
              if (q === "js") return new Response(null, { status: 303, headers: { Location: "javascript:alert(1)" } });
              if (q === "proto") return new Response(null, { status: 303, headers: { Location: "//evil.test/x" } });
              if (q === "priv") return { meta: { robots: { index: false } }, body: <main><h1>SECRET</h1></main> };
              return <main><h1>LOADED_CONTENT</h1></main>;
            },
          },
        ],
      } satisfies Site;`,
    );
    const { createTestApp } = await import("../src/server/test-helpers");
    using app = await createTestApp(root);

    // 4a. Aborting req.signal forwards to Defer AbortSignal (kills render-defer-abort-link)
    const ac = new AbortController();
    const res1 = await app.get("/abort/", { signal: ac.signal });
    const r1 = res1.body!.getReader();
    await r1.read();
    expect(signals[0]?.aborted).toBe(false);
    ac.abort();
    await Bun.sleep(5);
    expect(signals[0]?.aborted).toBe(true);
    await r1.cancel().catch(() => {});

    // 4b. Cancelling response stream invokes parts.cancel() -> aborts Defer AbortSignal (kills delivery-stream-cancel)
    const res2 = await app.get("/abort/");
    const r2 = res2.body!.getReader();
    await r2.read();
    expect(signals[1]?.aborted).toBe(false);
    await r2.cancel();
    await Bun.sleep(5);
    expect(signals[1]?.aborted).toBe(true);

    const acMd = new AbortController();
    const mdP = app.get("/abort/", { signal: acMd.signal, headers: { Accept: "text/markdown" } });
    await Bun.sleep(10);
    expect(signals[2]?.aborted).toBe(false);
    acMd.abort();
    await mdP;
    expect(signals[2]?.aborted).toBe(true);

    // 4c. page.loading rejects javascript: and //evil.test redirects (kills live-loading-open-redir)
    for (const q of ["js", "proto"]) {
      const html = await (await app.get(`/load-redir/?to=${q}`)).text();
      expect(html).not.toContain("location.replace");
      expect(html).not.toContain('http-equiv="refresh"');
    }

    // 4d. page.loading on Markdown requests awaits full content instead of streaming loading shell (kills live-loading-md-stream)
    const mdNeg = await (await app.get("/load-redir/", { headers: { Accept: "text/markdown" } })).text();
    expect(mdNeg).toContain("# LOADED_CONTENT");
    expect(mdNeg).not.toContain("LOADING_SHELL");
    const mdExp = await (await app.get("/load-redir.md")).text();
    expect(mdExp).toContain("# LOADED_CONTENT");
    expect(mdExp).not.toContain("LOADING_SHELL");
    expect((await app.get("/load-redir.md?to=priv")).status).toBe(404);

    // 4e. Built live island bootstrap includes WeakSet $h double-hydration guard (kills build-island-double-hydrate)
    const homeHtml = await (await app.get("/")).text();
    const jsPath = homeHtml.match(/src="(\/_bloodjet\/[^"]+\.js)"/)![1];
    const bundleCode = await (await app.get(jsPath)).text();
    expect(bundleCode).toContain("new WeakSet");
    expect(bundleCode).toMatch(/\.has\([^)]+\)\)return;/);
  } finally {
    Reflect.deleteProperty(globalThis, root + ":sig");
  }
});

test.skipIf(!CHROMIUM)(
  "page.loading streaming redirects escape </script> breakouts safely and reject non-HTTP(S) targets in real Chromium",
  async () => {
    await write(
      "site.tsx",
      `import { redirect } from "bloodjet";
      const Loading = () => <p>Loading...</p>;
      export default {
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          { path: "/dest/", meta: { title: "Dest" }, body: <main id="dest">ARRIVED</main> },
          {
            path: "/redir/",
            meta: { title: "Redir" },
            body: null,
            loading: Loading,
            async render({ request: req }) {
              await Bun.sleep(10);
              const kind = new URL(req.url).searchParams.get("k");
              if (kind === "xss") return new Response(null, { status: 303, headers: { Location: '/dest/?q=</script><script>window.__xss=1</script><!-- -->' } });
              if (kind === "js") return new Response(null, { status: 303, headers: { Location: "javascript:window.__xss=1" } });
              if (kind === "data") return new Response(null, { status: 303, headers: { Location: "data:text/html,<script>window.__xss=1</script>" } });
              if (kind === "proto") return new Response(null, { status: 303, headers: { Location: "//evil.example/pwn" } });
              if (kind === "bslash") return new Response(null, { status: 303, headers: { Location: "/" + String.fromCharCode(92) + "evil.example/pwn" } });
              return <p>ok</p>;
            },
          },
        ],
      };`,
    );
    await publish(root);
    using server = await start(root, 0);

    // 1. </script> in redirect target must be percent-encoded and execute cleanly without XSS
    const xssRes = await fetch(new URL("/redir/?k=xss", server.url));
    const xssHtml = await xssRes.text();
    expect(xssHtml).not.toContain("</script><script>window.__xss=1");
    expect(xssHtml).toContain("%3C/script%3E");

    // 2. Hostile schemes and protocol-relative targets must emit NO location.replace or meta refresh
    for (const k of ["js", "data", "proto", "bslash"]) {
      const html = await (await fetch(new URL("/redir/?k=" + k, server.url))).text();
      expect(html).not.toContain("location.replace");
      expect(html).not.toContain('http-equiv="refresh"');
    }

    // 3. Real Chromium verification: no XSS executed, safe target navigates to /dest/, hostile target stays put
    const b = (await getBrowser())!;
    const p1 = await b.openPage(new URL("/redir/?k=xss", server.url).href);
    await Bun.sleep(400);
    expect(await p1.evalJs(`Boolean(window.__xss)`)).toBe(false);
    expect(await p1.evalJs(`location.pathname`)).toBe("/dest/");
    expect(await p1.evalJs(`document.getElementById("dest")?.textContent`)).toBe("ARRIVED");
    await p1.close();

    const p2 = await b.openPage(new URL("/redir/?k=js", server.url).href);
    await Bun.sleep(300);
    expect(await p2.evalJs(`Boolean(window.__xss)`)).toBe(false);
    expect(await p2.evalJs(`location.pathname`)).toBe("/redir/");
    await p2.close();
  },
  30_000,
);

test("async server components work everywhere (static, live, shared, Defer, personal(), ErrorBoundary, parallel siblings, thrown control flow) and fail if used as islands", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  await write(
    "mini-island.tsx",
    `"use client";
import { useState } from "preact/hooks";
    
    function MiniView({ initial }: { initial: number }) {
      const [n, setN] = useState(initial);
      return <button id="async-isl" onClick={() => setN((c) => c + 1)}>N:{n}</button>;
    }
    export const Mini = MiniView;`,
  );
  await write(
    "site.tsx",
    `import { createContext } from "preact";
    import { useContext, useId } from "preact/hooks";
    import { Defer, ErrorBoundary, forbidden, notFound, personal, redirect, unauthorized, type Site } from "bloodjet";
    import { Mini } from "./mini-island";

    const Theme = createContext("light");
    const Slow = async ({ n, ms = 5 }: { n: string; ms?: number }) => {
      const theme = useContext(Theme);
      const id = useId();
      await Bun.sleep(ms);
      return <div data-id={id} data-theme={theme}>GOT-{n}</div>;
    };
    const second = Promise.withResolvers<void>();
    const Meets = async ({ n }: { n: string }) => {
      const id = useId();
      if (n === "SECOND") second.resolve();
      await second.promise;
      return <div data-id={id}>GOT-{n}</div>;
    };
    const Cookie = personal("async-cookie", ({ name }: { name: string }, { cookies }) => cookies.get(name) ?? "none");
    const AsyncWithPersonal = async () => {
      await Bun.sleep(25);
      return <span>FIRST(<Cookie name="a" />)</span>;
    };
    const AsyncWithIsland = async () => {
      await Bun.sleep(5);
      return <Mini initial={4} />;
    };
    const AsyncWithDefer = async () => {
      await Bun.sleep(5);
      return <Defer fallback={<i>dw</i>}>{async () => <b>DEFER-IN-ASYNC</b>}</Defer>;
    };
    const AsyncFail = async () => {
      await Bun.sleep(5);
      throw new Error("async-comp-boom");
    };
    const AsyncControl = async ({ kind }: { kind: string }) => {
      await Bun.sleep(5);
      if (kind === "404") throw notFound;
      if (kind === "401") throw unauthorized;
      if (kind === "403") throw forbidden;
      if (kind === "303") throw redirect("/dest/");
      return <p>ok</p>;
    };
    const RouteErr = ({ error }: { error: Error }) => <p>ROUTE-ERR:{error.message}</p>;

    export default {
      layout: ({ children }) => <Theme.Provider value="dark"><section>{children}</section></Theme.Provider>,
      visitor: null, pages: [
        { path: "/", meta: { title: "Static" }, body: <main>1<Slow n="static" />2 END</main> },
        { path: "/live/", meta: { title: "Live" }, body: <Mini initial={0} />, render: () => <main>1<Slow n="live" /><AsyncWithIsland />2 END</main> },
        { path: "/shared/", meta: { title: "Shared" }, revalidate: 60, body: null, render: () => <main>1<Slow n="shared" />2 END</main> },
        { path: "/defer/", meta: { title: "Defer" }, body: null, render: () => <main><Defer fallback="w">{async () => <Slow n="defer" />}</Defer></main> },
        { path: "/withdefer/", meta: { title: "WD" }, body: null, render: () => <main><Slow n="wd" /><Defer fallback="w">{async () => <b>x</b>}</Defer></main> },
        { path: "/defer-in-async/", meta: { title: "DIA" }, body: null, render: () => <main><AsyncWithDefer /></main> },
        { path: "/parallel/", meta: { title: "Par" }, body: null, render: () => <main><Meets n="FIRST" /><Meets n="SECOND" /></main> },
        {
          path: "/late-personal/",
          meta: { title: "LateP" },
          revalidate: 60,
          body: null,
          render: () => (
            <main>
              <AsyncWithPersonal />
              <span>MIDDLE</span>
              <span>SECOND(<Cookie name="b" />)</span>
              <span>TAIL-INTACT</span>
            </main>
          ),
        },
        {
          path: "/eb/",
          meta: { title: "EB" },
          body: null,
          render: () => <main><ErrorBoundary fallback={(e) => <b>CAUGHT:{e.message}</b>}><AsyncFail /></ErrorBoundary>AFTER</main>,
        },
        {
          path: "/ctrl/[kind]/",
          meta: { title: "Ctrl" },
          body: null,
          error: RouteErr,
          render: ({ params }) => (
            <ErrorBoundary fallback={() => <b>WRONG-EB</b>}>
              <AsyncControl kind={params.kind} />
            </ErrorBoundary>
          ),
        },
        { path: "/dest/", meta: { title: "Dest" }, body: "DEST-OK" },
        { path: "/404", meta: { title: "404" }, body: "CUSTOM-404" },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  const staticHtml = await Bun.file(root + "/dist/index.html").text();
  expect(staticHtml).toContain("GOT-static");
  expect(staticHtml).toContain('data-theme="dark"');

  using server = await start(root, 0);
  const get = (p: string, init?: RequestInit) => fetch(new URL(p, server.url), { redirect: "manual", ...init });

  for (const [path, expected] of [
    ["/live/", "GOT-live"],
    ["/shared/", "GOT-shared"],
    ["/defer/", "GOT-defer"],
    ["/withdefer/", "GOT-wd"],
    ["/defer-in-async/", "DEFER-IN-ASYNC"],
  ] as const) {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(expected);
  }

  // Siblings load at the same time, or the first would wait for the second for ever, and keep their order.
  const parHtml = await (await get("/parallel/")).text();
  expect(parHtml.indexOf("GOT-FIRST")).toBeGreaterThan(-1);
  expect(parHtml.indexOf("GOT-FIRST")).toBeLessThan(parHtml.indexOf("GOT-SECOND"));
  const ids = [...parHtml.matchAll(/data-id="([^"]+)"/g)].map((m) => m[1]);
  expect(new Set(ids).size).toBe(2);

  // An async component that places a personal part LATE, before one placed at once, must NOT drop the rest of the page!
  const lateHtml = await (await get("/late-personal/", { headers: { Cookie: "a=ALICE; b=BOB" } })).text();
  expect(lateHtml).toContain("FIRST(ALICE)");
  expect(lateHtml).toContain("MIDDLE");
  expect(lateHtml).toContain("SECOND(BOB)");
  expect(lateHtml).toContain("TAIL-INTACT");
  expect(lateHtml.indexOf("FIRST(ALICE)")).toBeLessThan(lateHtml.indexOf("SECOND(BOB)"));

  // ErrorBoundary catches async component rejection
  const ebHtml = await (await get("/eb/")).text();
  expect(ebHtml).toContain("CAUGHT:async-comp-boom");
  expect(ebHtml).toContain("AFTER");

  // Thrown control flow inside async component bypasses ErrorBoundary & Page.error
  const r404 = await get("/ctrl/404/", { headers: { Accept: "text/html" } });
  expect(r404.status).toBe(404);
  expect(await r404.text()).toContain("CUSTOM-404");
  expect((await get("/ctrl/401/")).status).toBe(401);
  expect((await get("/ctrl/403/")).status).toBe(403);
  const r303 = await get("/ctrl/303/");
  expect(r303.status).toBe(303);
  expect(r303.headers.get("location")).toBe("/dest/");

  // Other pages stay healthy after errors/control flow
  expect((await get("/")).status).toBe(200);

  // Island rendered inside async component hydrates in real Chromium
  if (CHROMIUM) {
    const page = await (await getBrowser())!.openPage(new URL("/live/", server.url).href);
    await Bun.sleep(400);
    await page.evalJs(`document.getElementById("async-isl").click()`);
    await Bun.sleep(80);
    expect(await page.evalJs(`document.getElementById("async-isl").textContent`)).toBe("N:5");
    await page.close();
  }

  // Async function exported from "use client" fails build with clear error
  const rBad = import.meta.dir + "/.render-async-isl-" + Bun.randomUUIDv7();
  try {
    await Bun.write(rBad + "/bad.tsx", `"use client"; export default async function AsyncBtn() { return <button/>; }`);
    await Bun.write(
      rBad + "/site.tsx",
      `import Bad from "./bad"; export default { pages: [{ path: "/", body: <Bad /> }] };`,
    );
    await expect(publish(rBad)).rejects.toThrow(/Async component "AsyncBtn".*cannot be an island/);
  } finally {
    await rm(rBad, { recursive: true, force: true });
  }
});

test("no silent drops: Promises & iterables work as children while unknown objects, functions, and symbols throw clear errors", async () => {
  const { renderServer } = await import("../src/render/ssr");
  const { h } = await import("preact");

  // Non-async function returning a Promise + Promise children in parallel + Set & generator iterables
  const PromiseComp = () => Promise.resolve(h("em", null, "FROM-PROMISE-COMP"));
  function* gen() {
    yield h("span", null, "G1");
    yield "G2";
  }
  const okHtml = await renderServer(
    h(
      "div",
      null,
      h(PromiseComp, null),
      Promise.resolve("PROM-CHILD"),
      new Set([h("b", null, "S1"), h("b", null, "S2")]),
      gen(),
    ),
  );
  expect(okHtml).toBe("<div><em>FROM-PROMISE-COMP</em>PROM-CHILD<b>S1</b><b>S2</b><span>G1</span>G2</div>");

  // Invalid children throw clear TypeErrors instead of silently returning ""
  expect(() => renderServer(h("div", null, { secret: 1 } as any))).toThrow(
    /Objects are not valid JSX children.*secret/,
  );
  expect(() => renderServer(h("div", null, (() => "hi") as any))).toThrow(/Functions are not valid JSX children/);
  expect(() => renderServer(h("div", null, Symbol("oops") as any))).toThrow(/Symbols are not valid JSX children/);
});

test("a static page with a personal part fails on a static host (VERCEL=1), and a local build says that it needs bloodjet start", async () => {
  await write(
    "site.tsx",
    `import { personal } from "bloodjet";
    const Count = personal("static-host-count", (_props, { cookies }) => cookies.get("c") ?? "0");
    export default {
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Cart: <Count /></main> },
      ],
    };`,
  );

  const prevVercel = Bun.env.VERCEL;
  try {
    Bun.env.VERCEL = "1";
    await expect(publish(root)).rejects.toThrow(
      /Static page\(s\) \(\/\) use personal\(\), which static hosting \(VERCEL=1\) cannot render/,
    );
  } finally {
    if (prevVercel === undefined) delete Bun.env.VERCEL;
    else Bun.env.VERCEL = prevVercel;
  }

  // Local build succeeds and prints a clear note
  const notes: string[] = [];
  using logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => notes.push(args.join(" ")));
  await publish(root);
  expect(notes.some((line) => line.includes("use personal()") && line.includes("bloodjet start"))).toBe(true);
});

test.skipIf(!CHROMIUM)(
  "wrapperless comment-marker islands work inside <p>, <table>/<tbody>, <ul>, and CSS grid with unescaped shared JSON props",
  async () => {
    await write(
      "inline.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function InlineView({ items }: { items: { id: number; name: string }[] }) {
        const [n, setN] = useState(items.length);
        return <button id="p-btn" onClick={() => setN((c) => c + 1)}>P:{n}</button>;
      }
      export const Inline = InlineView;`,
    );
    await write(
      "row.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function RowView() {
        const [n, setN] = useState(1);
        return <tr id="tbl-row"><td><button id="row-btn" onClick={() => setN((c) => c + 1)}>R:{n}</button></td></tr>;
      }
      export const Row = RowView;`,
    );
    await write(
      "item.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function ListItemView() {
        const [n, setN] = useState(1);
        return <li id="ul-item"><button id="li-btn" onClick={() => setN((c) => c + 1)}>L:{n}</button></li>;
      }
      export const ListItem = ListItemView;`,
    );
    await write(
      "card.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function GridCardView() {
        const [n, setN] = useState(1);
        return <article id="grid-card"><button id="card-btn" onClick={() => setN((c) => c + 1)}>G:{n}</button></article>;
      }
      export const GridCard = GridCardView;`,
    );
    await write(
      "site.tsx",
      `import { Inline } from "./inline";
      import { Row } from "./row";
      import { ListItem } from "./item";
      import { GridCard } from "./card";
      const items = Array.from({ length: 100 }, (_, i) => ({ id: i, name: "Product " + i }));
      export default {
        pages: [{
          path: "/",
          meta: { title: "Layouts" },
          body: (
            <main>
              <p id="para">Text <Inline items={items} /> more</p>
              <table><tbody id="tbody"><Row /></tbody></table>
              <ul id="list"><ListItem /></ul>
              <div id="grid" style="display:grid;grid-template-columns:1fr 1fr"><GridCard /><div>Peer</div></div>
            </main>
          ),
        }],
      };`,
    );

    await publish(root);
    const html = await Bun.file(root + "/dist/index.html").text();
    // Shared JSON script block avoids &quot; bloat completely
    expect(html).not.toContain("&quot;Product");
    expect(html).toContain('"Product 0"');
    expect(html).not.toContain("data-island=");

    for (const open of [start, dev]) {
      using server = await open(root, 0);
      const page = await (await getBrowser())!.openPage(server.url.href);
      await Bun.sleep(450);

      // Verify DOM parentage in real browser HTML5 parser (no foster parenting, no broken <p>, direct flex/grid child!)
      const parents = await page.evalJs<Record<string, string | null>>(`({
        p: document.getElementById("p-btn")?.closest("p")?.id ?? null,
        tbody: document.getElementById("tbl-row")?.parentElement?.id ?? null,
        ul: document.getElementById("ul-item")?.parentElement?.id ?? null,
        grid: document.getElementById("grid-card")?.parentElement?.id ?? null,
      })`);
      expect(parents).toEqual({ p: "para", tbody: "tbody", ul: "list", grid: "grid" });

      // All 4 islands hydrate and respond to clicks
      await page.evalJs(
        `document.getElementById("p-btn").click(); document.getElementById("row-btn").click(); document.getElementById("li-btn").click(); document.getElementById("card-btn").click();`,
      );
      await Bun.sleep(80);
      expect(await page.evalJs(`document.getElementById("p-btn").textContent`)).toBe("P:101");
      expect(await page.evalJs(`document.getElementById("row-btn").textContent`)).toBe("R:2");
      expect(await page.evalJs(`document.getElementById("li-btn").textContent`)).toBe("L:2");
      expect(await page.evalJs(`document.getElementById("card-btn").textContent`)).toBe("G:2");
      await page.close();
    }
  },
  30_000,
);

test("useId is deterministic across concurrent async renders and preserves sync-only ids", async () => {
  const { createContext, h } = await import("preact");
  const { useContext, useId, useState } = await import("preact/hooks");
  const { renderToString } = await import("preact-render-to-string");
  const { renderServer } = await import("../src/render/ssr");

  const UserCtx = createContext("NONE");
  const Leaf = ({ n }: { n: string | number }) => {
    const id = useId();
    const [val] = useState(useContext(UserCtx));
    return h("i", { id }, val, "/", n);
  };

  // Sync-only pages keep exact Preact useId values (P0-0, P0-1, P0-2)
  const syncTree = h(
    UserCtx.Provider,
    { value: "sync" } as never,
    h("main", null, h(Leaf, { n: 0 }), h(Leaf, { n: 1 }), h(Leaf, { n: 2 })),
  );
  const syncHtml = renderServer(syncTree);
  expect(syncHtml).toBe(renderToString(syncTree));
  expect(syncHtml).toContain('id="P0-0"');
  expect(syncHtml).toContain('id="P0-1"');
  expect(syncHtml).toContain('id="P0-2"');

  // 3,000 concurrent renders of nested racing async siblings produce 1 distinct output and 0 duplicate ids
  const Slow = async ({ n, d }: { n: number; d: number }): Promise<unknown> => {
    await Bun.sleep(Math.random() * 5);
    return h("b", null, h(Leaf, { n }), d ? h(Slow as never, { n: n + 1, d: d - 1 }) : null, h(Leaf, { n: "x" }));
  };
  const Page = ({ u }: { u: string }) =>
    h(
      UserCtx.Provider,
      { value: u } as never,
      h(
        "main",
        null,
        h(Slow as never, { n: 0, d: 3 }),
        h(Leaf, { n: "s" }),
        h(UserCtx.Provider, { value: u + "-in" } as never, h(Slow as never, { n: 9, d: 1 })),
        h(Leaf, { n: "e" }),
      ),
      h(Leaf, { n: "after" }),
    );

  const outputs = new Set<string>();
  let wrongVisitor = 0;
  let duplicateIds = 0;
  await Promise.all(
    Array.from({ length: 3000 }, async (_, i) => {
      const user = "u" + i;
      const html = String(await renderServer(h(Page, { u: user })));
      const seen = [...html.matchAll(/>([^<]*)\/[^<]*<\/i>/g)].map((m) => m[1]);
      const innerCount = seen.filter((s) => s === user + "-in").length;
      if (seen.some((s) => s !== user && s !== user + "-in") || innerCount !== 4 || seen.length !== 15) {
        wrongVisitor++;
      }
      const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
      if (new Set(ids).size !== ids.length) duplicateIds++;
      outputs.add(html.replaceAll(user, "U"));
    }),
  );
  expect(wrongVisitor).toBe(0);
  expect(duplicateIds).toBe(0);
  expect(outputs.size).toBe(1);

  // Promise children resolving in opposite order produce identical output
  const pOutputs = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const fastFirst = i % 2 === 0;
    const p1 = Bun.sleep(fastFirst ? 0 : 4).then(() => h(Leaf, { n: "p1" }));
    const p2 = Bun.sleep(fastFirst ? 4 : 0).then(() => h(Leaf, { n: "p2" }));
    pOutputs.add(String(await renderServer(h("div", null, p1, p2))));
  }
  expect(pOutputs.size).toBe(1);

  // Full Bloodjet page with racing parallel async siblings rendering islands produces 1 distinct HTML output
  await write(
    "alpha.tsx",
    `"use client";
import { useId } from "preact/hooks";
    
    function AlphaView({ tag }: { tag: string }) {
      const id = useId();
      return <span data-alpha={tag} id={id}>{tag}:{id}</span>;
    }
    export const Alpha = AlphaView;`,
  );
  await write(
    "beta.tsx",
    `"use client";
import { useId } from "preact/hooks";
    
    function BetaView({ tag }: { tag: string }) {
      const id = useId();
      return <span data-beta={tag} id={id}>{tag}:{id}</span>;
    }
    export const Beta = BetaView;`,
  );
  await write(
    "site.tsx",
    `import { Alpha } from "./alpha";
    import { Beta } from "./beta";
    async function SlowA({ flip }: { flip: boolean }) {
      await Bun.sleep(flip ? 6 : 1);
      return <Alpha tag="a" />;
    }
    async function SlowB({ flip }: { flip: boolean }) {
      await Bun.sleep(flip ? 1 : 6);
      return <><Beta tag="b" /><Alpha tag="a2" /></>;
    }
    export default {
      visitor: null, pages: [
        {
          path: "/",
          meta: { title: "Det" },
          body: <main><Alpha tag="seed" /><Beta tag="seed" /></main>,
          render: ({ request: req }) => {
            const flip = new URL(req.url).searchParams.get("flip") === "1";
            return <main><SlowA flip={flip} /><SlowB flip={flip} /></main>;
          },
        },
      ],
    };`,
  );

  await publish(root);
  using server = await start(root, 0);
  const pageHtmls = new Set(
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => fetch(server.url.href + "?flip=" + (i % 2)).then((r) => r.text())),
    ),
  );
  expect(pageHtmls.size).toBe(1);
});

test.skipIf(!CHROMIUM)(
  "island useId keeps its exact server id after hydration inside async components, Defer, and personal parts",
  async () => {
    await write(
      "id-widget.tsx",
      `"use client";
import { useId, useState } from "preact/hooks";
      
      function IdWidgetView({ label }: { label: string }) {
        const inputId = useId();
        const hintId = useId();
        const [clicks, setClicks] = useState(0);
        return (
          <div data-widget={label} data-input-id={inputId} data-hint-id={hintId}>
            <label htmlFor={inputId}>{label}</label>
            <input id={inputId} aria-describedby={hintId} value={inputId} readOnly />
            <span id={hintId}>{label}:{clicks}</span>
            <button type="button" data-btn={label} onClick={() => setClicks((c) => c + 1)}>inc</button>
          </div>
        );
      }
      export const IdWidget = IdWidgetView;`,
    );
    await write(
      "site.tsx",
      `import { useId } from "preact/hooks";
      import { Defer, personal } from "bloodjet";
      import { IdWidget } from "./id-widget";

      function ServerLeaf({ tag }: { tag: string }) {
        const id = useId();
        return <p data-leaf={tag} id={id}>{tag}:{id}</p>;
      }
      async function SlowIsland({ label, delay }: { label: string; delay: number }) {
        await Bun.sleep(delay);
        return <IdWidget label={label} />;
      }
      const InOrder = personal("id-in-order", async () => {
        await Bun.sleep(10);
        return (
          <section>
            <ServerLeaf tag="personal-in-leaf" />
            <IdWidget label="personal-in" />
            <SlowIsland label="personal-async" delay={4} />
          </section>
        );
      });
      const OutOfOrder = personal("id-out-of-order", async () => {
        await Bun.sleep(20);
        return (
          <section>
            <ServerLeaf tag="personal-ooo-leaf" />
            <IdWidget label="personal-ooo" />
          </section>
        );
      });

      export default {
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main>home</main> },
          {
            path: "/async/",
            meta: { title: "Async" },
            body: (
              <main>
                <ServerLeaf tag="top" />
                <IdWidget label="sync" />
                <SlowIsland label="async-a" delay={12} />
                <SlowIsland label="async-b" delay={2} />
              </main>
            ),
          },
          {
            path: "/defer/",
            meta: { title: "Defer" },
            body: <main><IdWidget label="seed" /></main>,
            render: () => (
              <main>
                <ServerLeaf tag="defer-shell" />
                <IdWidget label="defer-shell-island" />
                <Defer fallback={<p>loading-defer</p>}>
                  {async () => {
                    await Bun.sleep(15);
                    return (
                      <section>
                        <ServerLeaf tag="defer-inner" />
                        <IdWidget label="defer-direct" />
                        <SlowIsland label="defer-async" delay={5} />
                      </section>
                    );
                  }}
                </Defer>
              </main>
            ),
          },
          {
            path: "/personal/",
            meta: { title: "Personal" },
            revalidate: 60,
            body: <main><IdWidget label="seed" /></main>,
            render: () => (
              <main>
                <ServerLeaf tag="personal-shell" />
                <IdWidget label="personal-shell-island" />
                <InOrder />
                <OutOfOrder fallback={<p>loading-personal</p>} />
              </main>
            ),
          },
        ],
      };`,
    );

    await publish(root);
    const routes: [string, string[]][] = [
      ["/async/", ["sync", "async-a", "async-b"]],
      ["/defer/", ["defer-shell-island", "defer-direct", "defer-async"]],
      ["/personal/", ["personal-shell-island", "personal-in", "personal-async", "personal-ooo"]],
    ];

    function parseServerWidgets(html: string, labels: string[]) {
      const map: Record<string, { inputId: string; hintId: string }> = {};
      for (const label of labels) {
        const re = new RegExp(`data-widget="${label}"[^>]*data-input-id="([^"]+)"[^>]*data-hint-id="([^"]+)"`);
        const match = html.match(re);
        expect(match, `missing server widget ${label}`).not.toBeNull();
        map[label] = { inputId: match![1], hintId: match![2] };
      }
      return map;
    }

    for (const open of [start, dev]) {
      using server = await open(root, 0);
      for (const [routePath, labels] of routes) {
        const rawHtml = await fetch(new URL(routePath, server.url).href).then((r) => r.text());
        const serverWidgets = parseServerWidgets(rawHtml, labels);
        const rawIds = [...rawHtml.matchAll(/(?<![\w-])id="([^"]+)"/g)].map((m) => m[1]);
        expect(new Set(rawIds).size).toBe(rawIds.length);

        const page = await (await getBrowser())!.openPage(new URL(routePath, server.url).href);
        await Bun.sleep(600);

        const beforeClick = await page.evalJs<
          Record<string, { inputId: string; labelFor: string; hintId: string; linked: boolean; text: string }>
        >(`(() => {
          const out = {};
          for (const el of document.querySelectorAll("[data-widget]")) {
            const label = el.dataset.widget;
            const input = el.querySelector("input");
            const lbl = el.querySelector("label");
            const span = el.querySelector("span");
            out[label] = {
              inputId: input.id,
              labelFor: lbl.htmlFor,
              hintId: span.id,
              linked: lbl.control === input,
              text: span.textContent,
            };
          }
          return out;
        })()`);

        for (const label of labels) {
          expect(beforeClick[label].inputId).toBe(serverWidgets[label].inputId);
          expect(beforeClick[label].labelFor).toBe(serverWidgets[label].inputId);
          expect(beforeClick[label].hintId).toBe(serverWidgets[label].hintId);
          expect(beforeClick[label].linked).toBe(true);
          expect(beforeClick[label].text).toBe(`${label}:0`);
        }

        // Click every island button to verify hydration + re-render keeps the exact same server id
        await page.evalJs(`for (const b of document.querySelectorAll("[data-btn]")) b.click();`);
        await Bun.sleep(100);

        const afterClick = await page.evalJs<{
          widgets: Record<string, { inputId: string; hintId: string; text: string }>;
          allIds: string[];
        }>(`(() => {
          const widgets = {};
          for (const el of document.querySelectorAll("[data-widget]")) {
            const label = el.dataset.widget;
            widgets[label] = {
              inputId: el.querySelector("input").id,
              hintId: el.querySelector("span").id,
              text: el.querySelector("span").textContent,
            };
          }
          const allIds = [...document.querySelectorAll("[id]")].map((e) => e.id);
          return { widgets, allIds };
        })()`);

        for (const label of labels) {
          expect(afterClick.widgets[label].text).toBe(`${label}:1`);
          expect(afterClick.widgets[label].inputId).toBe(serverWidgets[label].inputId);
          expect(afterClick.widgets[label].hintId).toBe(serverWidgets[label].hintId);
        }
        expect(new Set(afterClick.allIds).size).toBe(afterClick.allIds.length);
        expect(page.errors).toEqual([]);
        await page.close();
      }
    }
  },
  45_000,
);

test.skipIf(!CHROMIUM)(
  "single-quoted data-props round-trips hostile strings in Chromium, Defer, personal parts, dev, and check",
  async () => {
    const { escapeSingleAttr } = await import("../src/core/internal");
    const { auditSite } = await import("../src/check/check");

    // Unit check: only &, ' and < are escaped; ", >, U+2028, U+2029 stay unescaped
    expect(escapeSingleAttr(`a & b 'c' "d" <e> \u2028\u2029`)).toBe(`a &amp; b &#39;c&#39; "d" &lt;e> \u2028\u2029`);

    await write(
      "hostile.tsx",
      `"use client";
import { useEffect, useState } from "preact/hooks";
      
      export type HostilePayload = {
        quotes: string;
        closeScript: string;
        closeTemplate: string;
        comment: string;
        entity: string;
        lineSep: string;
        nul: string;
        gt: string;
        typedMap: Map<string, string>;
      };
      function HostileView({ tag, payload }: { tag: string; payload: HostilePayload }) {
        const [clicks, setClicks] = useState(0);
        const [isReady, setReady] = useState(false);
        useEffect(() => setReady(true), []);
        return (
          <div data-hostile={tag} data-ready={String(isReady)}>
            <pre data-json={tag}>{JSON.stringify({ ...payload, typedMap: [...payload.typedMap.entries()] })}</pre>
            <button type="button" data-hbtn={tag} onClick={() => setClicks((c) => c + 1)}>
              {tag}:{clicks}
            </button>
          </div>
        );
      }
      export const Hostile = HostileView;`,
    );
    await write(
      "site.tsx",
      `import { Defer, personal } from "bloodjet";
      import { Hostile, type HostilePayload } from "./hostile";

      const payload: HostilePayload = {
        quotes: "single ' and double \\" and both '\\"" + "\\\\'",
        closeScript: "</script><script>window.__bjXss=1</script>",
        closeTemplate: "</template><img src=x onerror=window.__bjXss=2>",
        comment: "<!-- fake comment --> -->",
        entity: "literal &#39; &amp; &lt; &quot; already in text",
        lineSep: "before\\u2028middle\\u2029after",
        nul: "zero\\u0000byte\\u0000end",
        gt: "a > b >> c > 0",
        typedMap: new Map([["k'<>&>", "</script><!--&#39;\\u2028\\u0000"]]),
      };
      const InOrder = personal("hostile-in-order", () => <Hostile tag="personal-in" payload={payload} />);
      const OutOfOrder = personal("hostile-out-of-order", async () => {
        await Bun.sleep(12);
        return <Hostile tag="personal-ooo" payload={payload} />;
      });

      export default {
        origin: "https://hostile.example",
        visitor: null, pages: [
          {
            path: "/",
            meta: { title: "Hostile Static", description: "Single-quoted data-props check" },
            body: (
              <main>
                <h1>Hostile Static</h1>
                <Hostile tag="static" payload={payload} />
              </main>
            ),
          },
          {
            path: "/defer/",
            meta: { title: "Hostile Defer", description: "Defer hostile props" },
            body: <main><h1>Defer</h1><Hostile tag="seed" payload={payload} /></main>,
            render: () => (
              <main>
                <h1>Defer</h1>
                <Defer fallback={<p>loading</p>}>
                  {async () => {
                    await Bun.sleep(10);
                    return <Hostile tag="defer" payload={payload} />;
                  }}
                </Defer>
              </main>
            ),
          },
          {
            path: "/personal/",
            meta: { title: "Hostile Personal", description: "Personal hostile props" },
            revalidate: 60,
            body: <main><h1>Personal</h1><Hostile tag="seed" payload={payload} /></main>,
            render: () => (
              <main>
                <h1>Personal</h1>
                <InOrder />
                <OutOfOrder fallback={<p>wait</p>} />
              </main>
            ),
          },
        ],
      };`,
    );

    await publish(root);
    const staticHtml = await Bun.file(root + "/dist/index.html").text();
    // Single-quoted data-props with zero &quot; bloat and unescaped >
    const tplMatch = staticHtml.match(/<script type="bj" data-bj-p="" data-props='([^']*)'><\/script>/);
    expect(tplMatch).not.toBeNull();
    const rawAttr = tplMatch![1];
    expect(rawAttr).not.toContain("&quot;");
    expect(rawAttr).toContain(`"tag":"static"`);
    expect(rawAttr).toContain("&lt;/script>");
    expect(rawAttr).toContain("&amp;#39;");
    expect(rawAttr).toContain("a > b >> c > 0");

    // bloodjet check parses single-quoted data-props containing unescaped > cleanly with 0 errors
    const report = await auditSite(root);
    expect(report.errors).toBe(0);

    const expected = {
      quotes: "single ' and double \" and both '\"" + "\\'",
      closeScript: "</script><script>window.__bjXss=1</script>",
      closeTemplate: "</template><img src=x onerror=window.__bjXss=2>",
      comment: "<!-- fake comment --> -->",
      entity: "literal &#39; &amp; &lt; &quot; already in text",
      lineSep: "before\u2028middle\u2029after",
      nul: "zero\u0000byte\u0000end",
      gt: "a > b >> c > 0",
      typedMap: [["k'<>&>", "</script><!--&#39;\u2028\u0000"]],
    };

    const routes: [string, string[]][] = [
      ["/", ["static"]],
      ["/defer/", ["defer"]],
      ["/personal/", ["personal-in", "personal-ooo"]],
    ];

    for (const open of [start, dev]) {
      using server = await open(root, 0);
      for (const [routePath, tags] of routes) {
        const page = await (await getBrowser())!.openPage(new URL(routePath, server.url).href);
        const selectors = tags.map((tag) => `[data-hostile="${tag}"][data-ready="true"]`);
        await until(page, selectors.map((selector) => `document.querySelector('${selector}')`).join(" && "));

        const state = await page.evalJs<{
          xss: unknown;
          parsed: Record<string, unknown>;
          remainingBags: number;
        }>(`(() => {
          const parsed = {};
          for (const el of document.querySelectorAll("[data-json]")) {
            parsed[el.dataset.json] = JSON.parse(el.textContent);
          }
          return {
            xss: window.__bjXss,
            parsed,
            remainingBags: document.querySelectorAll("script[data-bj-p]").length,
          };
        })()`);

        expect(state.xss).toBeUndefined();
        expect(state.remainingBags).toBe(0);
        for (const tag of tags) {
          expect(state.parsed[tag]).toEqual(expected);
          const rec = state.parsed[tag] as typeof expected;
          expect(rec.nul.charCodeAt(4)).toBe(0);
          expect(rec.lineSep.charCodeAt(6)).toBe(0x2028);
          expect(rec.lineSep.charCodeAt(13)).toBe(0x2029);
        }

        // Click button to prove live client hydration & state update with decoded props
        await page.evalJs(`for (const b of document.querySelectorAll("[data-hbtn]")) b.click();`);
        await Bun.sleep(100);
        for (const tag of tags) {
          const txt = await page.evalJs<string>(`document.querySelector(\`[data-hbtn="${tag}"]\`).textContent`);
          expect(txt).toBe(`${tag}:1`);
        }
        expect(page.errors).toEqual([]);
        await page.close();
      }
    }
  },
  45_000,
);

test("detectEnhanceWantsProps never silently drops props on complex signatures or comments", () => {
  // Must pass props (return true) on every tricky or ambiguous case:
  expect(detectEnhanceWantsProps("export default (el = pick(), props) => { el.id = props.id; }")).toBe(true);
  expect(detectEnhanceWantsProps("export default (el: (x: number) => void, props) => { el(props.n); }")).toBe(true);
  expect(
    detectEnhanceWantsProps("// export default (el) => {}\nexport default (el, props) => { el.title = props.t; }"),
  ).toBe(true);
  expect(detectEnhanceWantsProps("export default (el, props = {}) => { el.title = props.t; }")).toBe(true);
  expect(detectEnhanceWantsProps("export default (...args) => { console.log(args); }")).toBe(true);
  expect(detectEnhanceWantsProps("export default async function mount(el, props) { el.title = props.t; }")).toBe(true);
  expect(detectEnhanceWantsProps("const x = (el, props) => {}; export { x as default };")).toBe(true);
  expect(detectEnhanceWantsProps("export default wrap((el) => {});")).toBe(true);
  expect(detectEnhanceWantsProps("export default function (el) { return arguments[1]; }")).toBe(true);
  expect(detectEnhanceWantsProps("export default function (el /* , props */) {}")).toBe(true);
  expect(detectEnhanceWantsProps("export default (el) => {}; export default (el, props) => {};")).toBe(true);

  // Certain single-arg / zero-arg exports safely skip props (return false):
  expect(detectEnhanceWantsProps('export default function mount(root: HTMLElement) { root.dataset.ok = "1"; }')).toBe(
    false,
  );
  expect(detectEnhanceWantsProps("export default async function mount(el: HTMLElement) { el.hidden = false; }")).toBe(
    false,
  );
  expect(detectEnhanceWantsProps("export default (el: HTMLElement) => { el.hidden = false; }")).toBe(false);
  expect(detectEnhanceWantsProps("export default el => { el.hidden = false; }")).toBe(false);
  expect(detectEnhanceWantsProps("// comment only\nexport default function mount(root: HTMLElement) {}")).toBe(false);
});

test.skipIf(!CHROMIUM)(
  "enhance() under strict csp() (no unsafe-inline) has zero CSP violations and zero CSS Grid layout shift",
  async () => {
    await write(
      "cell.client.ts",
      `export default function mount(el: HTMLElement, props: { tag: string }) {
        el.dataset.mounted = props.tag;
      }`,
    );
    await write(
      "grid.css",
      `.grid { display: grid; grid-template-columns: 120px 120px; gap: 10px; }
      .cell { height: 40px; }`,
    );
    await write(
      "site.tsx",
      `import { enhance, type Site } from "bloodjet";
      const Cell = enhance(
        import.meta,
        ({ tag }: { tag: string }) => <div id="enh-cell" class="cell">{tag}</div>,
        "./cell.client.ts",
      );
      export default {
        origin: "https://csp-grid.test",
        style: "grid.css",
        csp: { directives: { "style-src-attr": ["'none'"] } },
        pages: [
          {
            path: "/",
            meta: { title: "Grid" },
            body: (
              <div id="grid" class="grid">
                <Cell tag="first" />
                <div id="peer-cell" class="cell">second</div>
              </div>
            ),
          },
        ],
      } satisfies Site;`,
    );

    await publish(root);
    const html = await Bun.file(root + "/dist/index.html").text();
    expect(html).not.toContain("style=");
    expect(html).toContain('<script type="bj" data-e=');

    using server = await start(root, 0);
    const res = await fetch(server.url);
    expect(res.headers.get("content-security-policy")).toContain("style-src");
    expect(res.headers.get("content-security-policy")).not.toContain("unsafe-inline");

    const browser = await launchBrowser();
    try {
      const page = await browser.openPage(server.url.href);
      try {
        for (let i = 0; i < 60; i++) {
          if (await page.evalJs<boolean>(`document.getElementById("enh-cell")?.dataset.mounted === "first"`)) break;
          await Bun.sleep(25);
        }
        const layout = await page.evalJs<{
          mounted: string;
          childCount: number;
          templatesLeft: number;
          aTop: number;
          bTop: number;
          aRight: number;
          bLeft: number;
        }>(`(() => {
          const grid = document.getElementById("grid");
          const a = document.getElementById("enh-cell").getBoundingClientRect();
          const b = document.getElementById("peer-cell").getBoundingClientRect();
          return {
            mounted: document.getElementById("enh-cell").dataset.mounted || "",
            childCount: grid.children.length,
            templatesLeft: document.querySelectorAll("script[data-e]").length,
            aTop: Math.round(a.top),
            bTop: Math.round(b.top),
            aRight: Math.round(a.right),
            bLeft: Math.round(b.left),
          };
        })()`);
        expect(page.errors).toEqual([]);
        expect(layout.mounted).toBe("first");
        expect(layout.templatesLeft).toBe(0);
        expect(layout.childCount).toBe(2);
        expect(layout.aTop).toBe(layout.bTop);
        expect(layout.bLeft).toBeGreaterThanOrEqual(layout.aRight);
      } finally {
        await page.close();
      }
    } finally {
      await browser.close();
    }
  },
);

test("a personal part in a layout preserves all auto-discovered live island entry scripts on dynamic pages", async () => {
  const dir = import.meta.dir + "/.pers-island-" + Bun.randomUUIDv7();
  try {
    await Bun.write(
      dir + "/badge.tsx",
      `"use client";
      function Badge({ n = 0 }: { n?: number }) { return <span data-badge>{n}</span>; }
      export const hydrate = "load"; export default Badge;`,
    );
    await Bun.write(
      dir + "/picker.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function Picker() {
        const [v, setV] = useState("a");
        return <button data-picker onClick={() => setV("b")}>{v}</button>;
      }
      export const hydrate = "load"; export default Picker;`,
    );
    await Bun.write(
      dir + "/site.tsx",
      `import { personal, type Layout, type Site } from "bloodjet";
      import Badge from "./badge";
      import Picker from "./picker";
      const Count = personal("layout-count", () => <Badge n={3} />);
      const Shell: Layout = ({ children }) => (
        <>
          <header><Count fallback={<Badge n={0} />} /></header>
          <main>{children}</main>
        </>
      );
      export default {
        layout: Shell,
        visitor: null, pages: [
          { path: "/", body: <h1>Home</h1> },
          { path: "/item/[id]/", render: () => <Picker /> },
        ],
      } satisfies Site;`,
    );
    await publish(dir);
    using srv = await start(dir, 0);
    const html = await (await fetch(srv.url.origin + "/item/1/")).text();
    const scripts = [...html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    const preloads = [...html.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    const allJs = (
      await Promise.all(
        [...new Set([...scripts, ...preloads])].map((u) => fetch(srv.url.origin + u).then((r) => r.text())),
      )
    ).join("\n");
    expect(allJs).toContain("data-picker");
    expect(allJs).toContain("data-badge");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test.skipIf(!CHROMIUM)(
  "late islands in Defer, personal parts & combined pages work with CSS, enhance, modes, revalidate, CSP & soft-nav",
  async () => {
    await write("late-a.css", ".late-a { color: rgb(11, 22, 33); }\n");
    await write("late-b.css", ".late-b { color: rgb(44, 55, 66); }\n");
    await write(
      "shell-isle.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function ShellIsle({ id }: { id: string }) {
        const [n, setN] = useState(0);
        return <button id={id} onClick={() => setN((c) => c + 1)}>shell:{n}</button>;
      }
      export default ShellIsle;`,
    );
    await write(
      "late-a.tsx",
      `"use client";
import "./late-a.css";
      
import { useState } from "preact/hooks";
      
      function LateA({ id, tag }: { id: string; tag: string }) {
        const [n, setN] = useState(0);
        return <button class="late-a" id={id} onClick={() => setN((c) => c + 1)}>{tag}:{n}</button>;
      }
      export default LateA;`,
    );
    await write(
      "late-b.tsx",
      `"use client";
import "./late-b.css";
      
import { useState } from "preact/hooks";
      
      function LateB({ id, tag }: { id: string; tag: string }) {
        const [n, setN] = useState(0);
        return <button class="late-b" id={id} onClick={() => setN((c) => c + 1)}>{tag}:{n}</button>;
      }
      export default LateB;`,
    );
    await write(
      "vis-isle.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function VisIsle({ id }: { id: string }) {
        const [n, setN] = useState(0);
        return <button id={id} onClick={() => setN((c) => c + 1)}>vis:{n}</button>;
      }
      export const hydrate = "visible"; export default VisIsle;`,
    );
    await write(
      "idle-isle.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function IdleIsle({ id }: { id: string }) {
        const [n, setN] = useState(0);
        return <button id={id} onClick={() => setN((c) => c + 1)}>idle:{n}</button>;
      }
      export const hydrate = "idle"; export default IdleIsle;`,
    );
    await write(
      "enh.client.ts",
      `export default function (el: HTMLElement, props?: { tag?: string }) {
        let n = 0;
        el.addEventListener("click", () => { el.textContent = (props?.tag ?? "enh") + ":" + ++n; });
      }`,
    );
    await write(
      "enh-isle.tsx",
      `import { enhance } from "bloodjet";
      function EnhIsle({ id, tag }: { id: string; tag: string }) {
        return <button id={id} type="button">{tag}:0</button>;
      }
      export default enhance(import.meta, EnhIsle, "./enh.client.ts");`,
    );
    await write(
      "site.tsx",
      `import { Defer, personal, type Layout, type Site } from "bloodjet";
      import ShellIsle from "./shell-isle";
      import LateA from "./late-a";
      import LateB from "./late-b";
      import VisIsle from "./vis-isle";
      import IdleIsle from "./idle-isle";
      import EnhIsle from "./enh-isle";

      const whoIn = (request: Request, other: string) => request.headers.get("x-who") ?? other;
      const InLayout = personal("islands-layout", (_props, { request }) => <LateA id="layout-p" tag={"p-" + whoIn(request, "guest")} />);
      const Failing = personal("islands-failing", () => { throw new Error("slot-boom"); }, { error: <span id="p-err">recovered</span> });
      const InOrder = personal("islands-in-order", (_props, { request }) => <LateB id="p-inorder" tag={"in-" + whoIn(request, "guest")} />);
      const InShared = personal("islands-shared", (_props, { request }) => <LateB id="reval-p" tag={"rv-" + whoIn(request, "anon")} />);

      const LayoutShell: Layout = ({ children }) => (
        <div>
          <header>
            <nav>
              <a id="nav-home" href="/">Home</a>
              <a id="nav-defer" href="/defer-only/">DeferOnly</a>
              <a id="nav-both" href="/both/">Both</a>
              <a id="nav-reval" href="/reval/">Reval</a>
            </nav>
            <InLayout fallback={<i>p-fb</i>} />
          </header>
          <main>{children}</main>
        </div>
      );

      export default {
        origin: "https://late.example",
        layout: LayoutShell,
        navigation: true,
        csp: true,
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
          {
            path: "/plain/",
            meta: { title: "Plain" },
            layout: false,
            render: () => <main><h1>Zero JS</h1></main>,
          },
          {
            path: "/defer-only/",
            meta: { title: "DeferOnly" },
            layout: false,
            body: null,
            render: () => (
              <main>
                <a id="back-home" href="/">Back</a>
                <Defer fallback={<i>slow-fb</i>}>
                  {async () => {
                    await Bun.sleep(60);
                    return <LateA id="d-slow" tag="slow" />;
                  }}
                </Defer>
                <Defer fallback={<i>fast-fb</i>}>
                  {async () => {
                    await Bun.sleep(10);
                    return (
                      <div>
                        <LateB id="d-fast" tag="fast" />
                        <VisIsle id="d-vis" />
                        <IdleIsle id="d-idle" />
                        <EnhIsle id="d-enh" tag="enh" />
                      </div>
                    );
                  }}
                </Defer>
              </main>
            ),
          },
          {
            path: "/both/",
            meta: { title: "Both" },
            body: null,
            render: () => (
              <section>
                <ShellIsle id="sh1" />
                <Failing />
                <InOrder />
                <Defer fallback={<i>d-fb</i>}>
                  {async () => {
                    await Bun.sleep(25);
                    return <LateA id="d-in-both" tag="both-d" />;
                  }}
                </Defer>
              </section>
            ),
          },
          {
            path: "/reval/",
            meta: { title: "Reval" },
            revalidate: 60,
            render: () => (
              <section>
                <h1>Cached Shell</h1>
                <InShared />
              </section>
            ),
          },
        ],
      } satisfies Site;`,
    );

    await publish(root);
    using server = await start(root, 0);

    // 1. Plain page without islands emits zero island props/defer scripts
    const plainRes = await fetch(new URL("/plain/", server.url));
    const plainHtml = await plainRes.text();
    expect(plainHtml).not.toContain("data-bj-p");
    expect(plainHtml).not.toContain("$defer");

    // 2. Revalidate cached shell never leaks visitor A into visitor B, and BOTH get late island script
    const rA = await fetch(new URL("/reval/", server.url), { headers: { "x-who": "alice" } }).then((r) => r.text());
    const rB = await fetch(new URL("/reval/", server.url), { headers: { "x-who": "bob" } }).then((r) => r.text());
    expect(rA).toContain("rv-alice:0");
    expect(rA).not.toContain("rv-bob");
    expect(rB).toContain("rv-bob:0");
    expect(rB).not.toContain("rv-alice");
    expect(rA).toMatch(/<script nonce="[^"]+" type="module"[^>]* src="\/_bloodjet\/[^"]+\.js"><\/script>/);
    expect(rB).toMatch(/<script nonce="[^"]+" type="module"[^>]* src="\/_bloodjet\/[^"]+\.js"><\/script>/);

    // 3. Real Chromium with strict nonce CSP: Defer-only, personal parts with Defer, a failing part, shell island & soft nav
    const page = await (await getBrowser())!.openPage(new URL("/defer-only/", server.url).href);
    await Bun.sleep(700);
    expect(await page.evalJs(`getComputedStyle(document.getElementById("d-slow")).color`)).toBe("rgb(11, 22, 33)");
    expect(await page.evalJs(`getComputedStyle(document.getElementById("d-fast")).color`)).toBe("rgb(44, 55, 66)");
    await page.evalJs(
      `for (const id of ["d-slow","d-fast","d-vis","d-idle","d-enh"]) document.getElementById(id).click();`,
    );
    await Bun.sleep(120);
    expect(await page.evalJs(`document.getElementById("d-slow").textContent`)).toBe("slow:1");
    expect(await page.evalJs(`document.getElementById("d-fast").textContent`)).toBe("fast:1");
    expect(await page.evalJs(`document.getElementById("d-vis").textContent`)).toBe("vis:1");
    expect(await page.evalJs(`document.getElementById("d-idle").textContent`)).toBe("idle:1");
    expect(await page.evalJs(`document.getElementById("d-enh").textContent`)).toBe("enh:1");
    expect(page.errors).toEqual([]);
    await page.close();

    const page2 = await (await getBrowser())!.openPage(new URL("/both/", server.url).href);
    await Bun.sleep(700);
    expect(await page2.evalJs(`document.getElementById("p-err").textContent`)).toBe("recovered");
    await page2.evalJs(
      `for (const id of ["layout-p","sh1","p-inorder","d-in-both"]) document.getElementById(id).click();`,
    );
    await Bun.sleep(120);
    expect(await page2.evalJs(`document.getElementById("layout-p").textContent`)).toBe("p-guest:1");
    expect(await page2.evalJs(`document.getElementById("sh1").textContent`)).toBe("shell:1");
    expect(await page2.evalJs(`document.getElementById("p-inorder").textContent`)).toBe("in-guest:1");
    expect(await page2.evalJs(`document.getElementById("d-in-both").textContent`)).toBe("both-d:1");

    // Soft-nav from /both/ -> /defer-only/ keeps window.__softAlive === 1 (0 full reloads) and hydrates all islands
    await page2.evalJs(`window.__softAlive = 1; document.getElementById("nav-defer").click();`);
    await Bun.sleep(600);
    expect(await page2.evalJs(`window.__softAlive`)).toBe(1);
    expect(await page2.evalJs(`location.pathname`)).toBe("/defer-only/");
    await page2.evalJs(`document.getElementById("d-slow").click(); document.getElementById("d-fast").click();`);
    await Bun.sleep(100);
    expect(await page2.evalJs(`document.getElementById("d-slow").textContent`)).toBe("slow:1");
    expect(await page2.evalJs(`document.getElementById("d-fast").textContent`)).toBe("fast:1");
    expect(page2.errors).toEqual([]);
    await page2.close();
  },
  45_000,
);

test("a late part that fails or is slow never holds back the island script another part needs", async () => {
  const dir = import.meta.dir + "/.late-shared-" + Bun.randomUUIDv7();
  const wait = "await new Promise((r) => setTimeout(r, 30));";
  const failing = `() => <div><Pick id="a" /><Boom /></div>`;
  const slow = `async () => { ${wait} return <Pick id="b" />; }`;
  try {
    await Bun.write(
      dir + "/pick.tsx",
      `"use client";
      export default function Pick({ id }: { id: string }) { return <button id={id}>{id}</button>; };`,
    );
    await Bun.write(
      dir + "/site.tsx",
      `import { Defer, personal, type Site } from "bloodjet";
      import Pick from "./pick";
      const Boom = () => { throw new Error("late-part-boom"); };
      const Failing = personal("script-failing", ${failing}, { error: <em>sorry</em> });
      const Slow = personal("script-slow", ${slow});
      export default { visitor: null, pages: [
        { path: "/", body: <h1>Home</h1> },
        { path: "/defer/", render: () => <main>
          <Defer fallback={<i>.</i>} error={<em>sorry</em>}>{${failing}}</Defer>
          <Defer fallback={<i>.</i>}>{${slow}}</Defer>
        </main> },
        { path: "/personal/", render: () => <main><Failing fallback={<i>.</i>} /><Slow fallback={<i>.</i>} /></main> },
        { path: "/slow/", render: () => <main>
          <Defer fallback={<i>.</i>}>{() => <div><Pick id="a" /><Later /></div>}</Defer>
          <Defer fallback={<i>.</i>}>{() => <Pick id="b" />}</Defer>
        </main> },
      ] } satisfies Site;
      async function Later() { ${wait} return <i>later</i>; }`,
    );
    await publish(dir);
    using srv = await start(dir, 0);
    for (const path of ["/defer/", "/personal/", "/slow/"]) {
      const html = await (await fetch(srv.url.origin + path)).text();
      const script = html.search(/<script[^>]*type="module"[^>]*src=/);
      expect(script, path).toBeGreaterThan(-1);
      expect(script, path).toBeLessThan(html.indexOf('id="b"'));
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("encodeProps fast path handles Preact 11 VNodes, drops own __proto__, skips JSON.parse on plain JSON, and keeps exact error paths", async () => {
  const { cloneElement, Fragment, h } = await import("preact");
  const { jsx } = await import("preact/jsx-runtime");

  // 1. Plain JSON skips redundant JSON.parse and isolates value from caller mutation.
  const input = {
    constructor: 123,
    zero: 0,
    u: undefined,
    items: [
      { id: 1, text: "alpha" },
      { id: 2, text: "beta" },
    ],
  };
  const parseSpy = spyOn(JSON, "parse");
  try {
    const out = encodeProps(input, "/live/");
    expect(out.typed).toBe(false);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(out.data).toBe('{"constructor":123,"zero":0,"items":[{"id":1,"text":"alpha"},{"id":2,"text":"beta"}]}');
    expect("u" in out.value).toBe(false);
    input.items[0]!.text = "changed";
    expect((out.value.items as { text: string }[])[0]!.text).toBe("alpha");
  } finally {
    parseSpy.mockRestore();
  }

  // 2. Preact 11 VNodes (h, Fragment, jsx, cloneElement) encode as $t:V rather than plain objects.
  const resolveRef = () => null;
  const vnodeProps = {
    b: h("b", { id: "x" }, "bold"),
    frag: h(Fragment, null, h("span", null, "a")),
    j: jsx("em", { children: "it" }),
    c: cloneElement(h("i", null, "c"), { id: "k" }),
  };
  const vOut = encodeProps(vnodeProps, "/v", resolveRef);
  expect(vOut.typed).toBe(true);
  expect(vOut.hasVNodes).toBe(true);
  expect(vOut.data).toContain('"$t":"V"');
  expect((vOut.value.b as { type: string; props: { id: string } }).type).toBe("b");
  expect((vOut.value.b as { props: { id: string } }).props.id).toBe("x");
  expect((vOut.value.j as { type: string }).type).toBe("em");
  expect((vOut.value.c as { props: { id: string } }).props.id).toBe("k");

  // Data that is spread into an element can't pass for one of the codec's own tags.
  const row = JSON.parse('{"$t":"O","v":{"isAdmin":true,"dangerouslySetInnerHTML":{"__html":"<b>x</b>"}}}');
  const Part = () => null;
  const spread = { host: h("div", { ...row, title: "mine" }), part: h(Part, { ...row, isAdmin: false }, h("i", row)) };
  const sOut = encodeProps(spread, "/s", (type) => (type === Part ? ["part"] : null));
  const parts = { part: "PART" };
  const revive = new Function(
    "s",
    "c",
    `const Fragment=0,jsx=(type,props)=>({type,props}),$z=0;${clientPropsReviverV}return $w(JSON.parse(s),c)`,
  );
  const inBrowser = revive(sOut.data, parts) as Record<string, { type: string; props: Record<string, any> }>;
  for (const { host, part } of [decodeProps(sOut.data, parts) as typeof inBrowser, inBrowser]) {
    expect(host.props).toEqual({ ...row, title: "mine" });
    expect(part.type).toBe("PART");
    expect(part.props).toMatchObject({ ...row, isAdmin: false });
    expect(part.props.children.props).toEqual(row);
  }
  expect([...collectVNodeRefKeys(JSON.parse(sOut.data))]).toEqual(["part"]);

  // 3. Own "__proto__" key is dropped (never serialized or applied to prototype, server or browser decoder).
  const hostile = JSON.parse('{"__proto__":{"admin":true},"ok":1}') as Record<string, unknown>;
  const hOut = encodeProps(hostile, "/sec");
  expect(hOut.data).toBe('{"ok":1}');
  expect(Object.getPrototypeOf(hOut.value)).toBe(Object.prototype);
  expect((hOut.value as { admin?: unknown }).admin).toBeUndefined();
  const browserDecode = new Function(`${clientPropsDecoder} return $d;`)() as (s: string) => Record<string, any>;
  const inElement = '{"$t":"V","v":["b",{"__proto__":{"admin":true},"id":"x"}]}';
  const text = `{"__proto__":{"admin":true},"ok":{"$t":"D","v":"2026-01-01"},"in":{"__proto__":{"admin":true}}}`;
  const withElement = text.replace("{", `{"el":${inElement},`);
  const decoded = [browserDecode(text), revive(withElement, {}), reviveProps(JSON.parse(withElement))];
  for (const value of decoded.flatMap((props) => [props, props.in, props.el?.props ?? {}])) {
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(value.admin).toBeUndefined();
  }
  expect(decoded.map(({ ok, el }) => [ok, el?.props.id])).toEqual([
    [new Date("2026-01-01"), undefined],
    [new Date("2026-01-01"), "x"],
    [new Date("2026-01-01"), "x"],
  ]);
  expect(({} as { admin?: unknown }).admin).toBeUndefined();

  // 4. Exact error paths on circular references and invalid nested values.
  const cyc: Record<string, unknown> = { x: 1 };
  cyc.self = cyc;
  expect(() => encodeProps(cyc, "/p")).toThrow('/p: island prop "self" contains a circular reference');
  expect(() => encodeProps({ items: [{ fn: () => {} }] }, "/p")).toThrow(
    '/p: island prop "items[0].fn" must be JSON data',
  );

  // 5. Typed edge cases round-trip.
  const neg = encodeProps({ negZero: -0, arr: [1, undefined, 3], $t: "literal" }, "/p");
  expect(neg.typed).toBe(true);
  expect(Object.is(neg.value.negZero, -0)).toBe(true);
  expect(neg.value.arr).toEqual([1, undefined, 3]);
  expect(neg.value.$t).toBe("literal");
});
