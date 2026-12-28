import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/build";
import { dev } from "../src/dev-server";
import { start } from "../src/serve";
import { rmSafe } from "./_platform";

const dirs: string[] = [];
const makeDir = (prefix = ".site-rt-live-") => {
  const d = mkdtempSync(join(process.cwd(), "test", prefix));
  dirs.push(d);
  return d;
};

let chromeProc: ReturnType<typeof Bun.spawn> | undefined;
let chromeHttpBase = "";
let chromeProfile = "";

function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    Bun.which("chromium"),
    Bun.which("chromium-browser"),
    Bun.which("google-chrome"),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  for (const bin of candidates) {
    if (bin && existsSync(bin)) return bin;
  }
  throw new Error("Could not find Chrome/Chromium binary for realtime-live-only E2E test");
}

async function getChromeBase(): Promise<string> {
  if (chromeHttpBase && chromeProc && chromeProc.exitCode === null) return chromeHttpBase;
  chromeHttpBase = "";
  const bin = findChrome();
  chromeProfile = mkdtempSync(join(tmpdir(), "bj-chrome-"));
  dirs.push(chromeProfile);
  chromeProc = Bun.spawn(
    [
      bin,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-dev-shm-usage",
      `--user-data-dir=${chromeProfile}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const reader = (chromeProc.stderr as ReadableStream<Uint8Array>).getReader();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Chromium exited before DevTools ready: " + buf);
    buf += new TextDecoder().decode(value);
    const match = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (match) {
      chromeHttpBase = match[1].replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*/, "");
      void (async () => {
        try {
          while (!(await reader.read()).done) {}
        } catch {}
      })();
      return chromeHttpBase;
    }
  }
}

async function openBrowserPage(url: string) {
  const base = await getChromeBase();
  const target: any = await (await fetch(`${base}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = rej;
  });
  let seq = 1;
  const pending = new Map<number, (v: any) => void>();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg.result);
      pending.delete(msg.id);
    }
  };
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res) => {
      const id = seq++;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async <T = any>(expression: string): Promise<T> => {
    const r = await call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return r?.result?.value as T;
  };
  const waitFor = async <T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 6000): Promise<T> => {
    const end = Date.now() + ms;
    let last: T;
    while (true) {
      last = await fn();
      if (pred(last)) return last;
      if (Date.now() >= end) return last;
      await Bun.sleep(40);
    }
  };
  await call("Page.enable");
  await call("Page.navigate", { url });
  return {
    evalJs,
    waitFor,
    async close() {
      ws.close();
      await fetch(`${base}/json/close/${target.id}`).catch(() => {});
    },
  };
}

afterAll(async () => {
  chromeProc?.kill();
  await chromeProc?.exited.catch(() => {});
  for (const d of dirs) await rmSafe(d);
});

const SRC = process.cwd().replaceAll("\\", "/") + "/src";

function writeLiveOnlySite(dir: string, extraClientPath?: string) {
  mkdirSync(join(dir, "api"), { recursive: true });
  writeFileSync(
    join(dir, "channels.ts"),
    `import { createRealtime } from ${JSON.stringify(SRC + "/batteries/realtime")};
export const rt = createRealtime();
export const room = rt.channel<{ name: string }, any>("room:[name]", { history: 10 });
`,
  );
  writeFileSync(
    join(dir, "api/push.ts"),
    `import { h } from "preact";
import { room } from "../channels";
export async function POST(req: Request) {
  const { name, text } = await req.json();
  const id = await room.publishHtml({ name }, h("strong", null, text));
  return Response.json({ id });
}
`,
  );
  const extImport = extraClientPath
    ? `import { enhance } from ${JSON.stringify(SRC + "/index.tsx")};
const ExtBadge = enhance(import.meta, ({ label }: { label: string }) => <span data-ext="">{label}</span>, ${JSON.stringify(extraClientPath)});
`
    : "";
  const extPages = extraClientPath
    ? `,
    {
      path: "/ext-only",
      meta: { title: "Ext" },
      render: () => <main><ExtBadge label="init-ext" /></main>,
    },
    {
      path: "/ext-defer",
      meta: { title: "Ext Defer" },
      render: () => <main><Defer fallback={<p>wait</p>}>{async () => { await Bun.sleep(15); return <ExtBadge label="defer-ext" />; }}</Defer></main>,
    },
    {
      path: "/ext-personal",
      meta: { title: "Ext Personal" },
      render: () => <main><Personal fallback={<p>wait</p>}>{async () => { await Bun.sleep(15); return <ExtBadge label="personal-ext" />; }}</Personal></main>,
    }`
    : "";

  writeFileSync(
    join(dir, "site.tsx"),
    `import { Defer, Personal } from ${JSON.stringify(SRC + "/index.tsx")};
import { Live } from ${JSON.stringify(SRC + "/batteries/realtime")};
import { rt, room } from "./channels";
${extImport}
let bootRenders = 0;
export default {
  realtime: rt,
  pages: [
    {
      path: "/plain",
      meta: { title: "Plain" },
      body: <main><h1>No JS</h1></main>,
    },
    {
      path: "/",
      meta: { title: "Live WS" },
      render: () => (
        <main>
          <Live id="ws-box" channel={room} params={{ name: "general" }} mode="update">
            <span>boot-{++bootRenders}</span>
          </Live>
        </main>
      ),
    },
    {
      path: "/sse",
      meta: { title: "Live SSE" },
      render: () => (
        <main>
          <Live id="sse-box" channel={room} params={{ name: "general" }} mode="update" transport="sse">
            <span>sse-boot-{++bootRenders}</span>
          </Live>
        </main>
      ),
    },
    {
      path: "/cond",
      meta: { title: "Conditional" },
      render: (req: Request) => {
        const on = new URL(req.url).searchParams.get("live") === "1";
        return (
          <main>
            {on ? (
              <Live id="cond-box" channel={room} params={{ name: "cond" }} mode="update">
                <span>cond-init</span>
              </Live>
            ) : (
              <p id="off">plain-live</p>
            )}
          </main>
        );
      },
    },
    {
      path: "/defer",
      meta: { title: "Defer Live" },
      render: () => (
        <main>
          <Defer fallback={<p id="defer-fb">loading</p>}>
            {async () => {
              await Bun.sleep(20);
              return (
                <Live id="defer-box" channel={room} params={{ name: "defer" }} mode="update">
                  <span>defer-init</span>
                </Live>
              );
            }}
          </Defer>
        </main>
      ),
    },
    {
      path: "/personal-in",
      meta: { title: "Personal In-Order" },
      render: () => (
        <main>
          <Personal>
            {async () => (
              <Live id="pin-box" channel={room} params={{ name: "pin" }} mode="update">
                <span>pin-init</span>
              </Live>
            )}
          </Personal>
        </main>
      ),
    },
    {
      path: "/personal-out",
      meta: { title: "Personal Out-Of-Order" },
      render: () => (
        <main>
          <Personal fallback={<p id="pout-fb">loading</p>}>
            {async () => {
              await Bun.sleep(20);
              return (
                <Live id="pout-box" channel={room} params={{ name: "pout" }} mode="update">
                  <span>pout-init</span>
                </Live>
              );
            }}
          </Personal>
        </main>
      ),
    }${extPages}
  ],
};
`,
  );
}

describe("live-only pages with <Live> and package-external enhance()", () => {
  test("build + start: live-only <Live> (ws) connects, receives publish, and reconnects after server restart", async () => {
    const dir = makeDir();
    writeLiveOnlySite(dir);
    await publish(dir, { json: true });

    // Non-realtime static page ships 0 B JS
    const plainHtml = await Bun.file(join(dir, "dist/plain/index.html")).text();
    expect(plainHtml).not.toContain("<script");

    const proc1 = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { start } from ${JSON.stringify(SRC + "/serve.ts")};
         const s = await start(${JSON.stringify(dir)}, 0);
         console.log("PORT:" + s.port);
         await new Promise(() => {});`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const out1 = new TextDecoder().decode((await proc1.stdout.getReader().read()).value);
    const port = Number(out1.match(/PORT:(\d+)/)![1]);
    const base = `http://127.0.0.1:${port}`;

    let proc2: ReturnType<typeof Bun.spawn> | undefined;
    const page = await openBrowserPage(`${base}/`);
    try {
      const initText = await page.waitFor(
        () => page.evalJs<string>(`document.querySelector('[data-live-id="ws-box"]')?.textContent?.trim() ?? ""`),
        (v) => v.startsWith("boot-"),
      );
      expect(initText).toStartWith("boot-");
      await page.evalJs("window.__keep = 77;");

      // Wait until WS connects and receives publish
      await page.waitFor(
        async () => {
          await fetch(`${base}/api/push`, {
            method: "POST",
            body: JSON.stringify({ name: "general", text: "WS_LIVE_1" }),
          });
          return page.evalJs<string>(`document.querySelector('[data-live-id="ws-box"]')?.textContent?.trim() ?? ""`);
        },
        (v) => v === "WS_LIVE_1",
      );
      expect(await page.evalJs<string>(`document.querySelector('[data-live-id="ws-box"]')?.textContent?.trim()`)).toBe(
        "WS_LIVE_1",
      );

      // Restart server on the same port -> browser reconnects without full reload and receives post-restart publish!
      proc1.kill();
      await proc1.exited;
      proc2 = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { start } from ${JSON.stringify(SRC + "/serve.ts")};
           await start(${JSON.stringify(dir)}, ${port});
           console.log("READY");
           await new Promise(() => {});`,
        ],
        { stdout: "pipe", stderr: "inherit" },
      );
      await (proc2.stdout as ReadableStream<Uint8Array>).getReader().read();

      const afterRestart = await page.waitFor(
        async () => {
          await fetch(`${base}/api/push`, {
            method: "POST",
            body: JSON.stringify({ name: "general", text: "WS_AFTER_RESTART" }),
          });
          return page.evalJs<string>(`document.querySelector('[data-live-id="ws-box"]')?.textContent?.trim() ?? ""`);
        },
        (v) => v === "WS_AFTER_RESTART",
        8000,
      );
      expect(afterRestart).toBe("WS_AFTER_RESTART");
      expect(await page.evalJs<number>("window.__keep")).toBe(77);
    } finally {
      await page.close();
      proc1.kill();
      proc2?.kill();
    }
  }, 30_000);

  test("build + start: live-only <Live> (sse) connects, receives publish, and reconnects after server restart", async () => {
    const dir = makeDir();
    writeLiveOnlySite(dir);
    await publish(dir, { json: true });

    const proc1 = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { start } from ${JSON.stringify(SRC + "/serve.ts")};
         const s = await start(${JSON.stringify(dir)}, 0);
         console.log("PORT:" + s.port);
         await new Promise(() => {});`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const out1 = new TextDecoder().decode((await proc1.stdout.getReader().read()).value);
    const port = Number(out1.match(/PORT:(\d+)/)![1]);
    const base = `http://127.0.0.1:${port}`;

    let proc2: ReturnType<typeof Bun.spawn> | undefined;
    const page = await openBrowserPage(`${base}/sse/`);
    try {
      const initText = await page.waitFor(
        () => page.evalJs<string>(`document.querySelector('[data-live-id="sse-box"]')?.textContent?.trim() ?? ""`),
        (v) => v.startsWith("sse-boot-"),
      );
      expect(initText).toStartWith("sse-boot-");
      await page.evalJs("window.__keepSse = 88;");

      await page.waitFor(
        async () => {
          await fetch(`${base}/api/push`, {
            method: "POST",
            body: JSON.stringify({ name: "general", text: "SSE_LIVE_1" }),
          });
          return page.evalJs<string>(`document.querySelector('[data-live-id="sse-box"]')?.textContent?.trim() ?? ""`);
        },
        (v) => v === "SSE_LIVE_1",
      );
      expect(await page.evalJs<string>(`document.querySelector('[data-live-id="sse-box"]')?.textContent?.trim()`)).toBe(
        "SSE_LIVE_1",
      );

      // Restart server -> EventSource reconnects (retry: 3000ms) and receives post-restart publish!
      proc1.kill();
      await proc1.exited;
      proc2 = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { start } from ${JSON.stringify(SRC + "/serve.ts")};
           await start(${JSON.stringify(dir)}, ${port});
           console.log("READY");
           await new Promise(() => {});`,
        ],
        { stdout: "pipe", stderr: "inherit" },
      );
      await (proc2.stdout as ReadableStream<Uint8Array>).getReader().read();

      const afterRestart = await page.waitFor(
        async () => {
          await fetch(`${base}/api/push`, {
            method: "POST",
            body: JSON.stringify({ name: "general", text: "SSE_AFTER_RESTART" }),
          });
          return page.evalJs<string>(`document.querySelector('[data-live-id="sse-box"]')?.textContent?.trim() ?? ""`);
        },
        (v) => v === "SSE_AFTER_RESTART",
        10_000,
      );
      expect(afterRestart).toBe("SSE_AFTER_RESTART");
      expect(await page.evalJs<number>("window.__keepSse")).toBe(88);
    } finally {
      await page.close();
      proc1.kill();
      proc2?.kill();
    }
  }, 30_000);

  test("dev: live-only <Live> works for ws, sse, conditional, <Defer>, and <Personal> in a real browser", async () => {
    const dir = makeDir();
    writeLiveOnlySite(dir);
    const server = dev(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    const wsPage = await openBrowserPage(`${base}/`);
    const ssePage = await openBrowserPage(`${base}/sse/`);
    try {
      await wsPage.waitFor(
        () => wsPage.evalJs<string>(`document.querySelector('[data-live-id="ws-box"]')?.textContent?.trim() ?? ""`),
        (v) => v.startsWith("boot-"),
      );
      await ssePage.waitFor(
        () => ssePage.evalJs<string>(`document.querySelector('[data-live-id="sse-box"]')?.textContent?.trim() ?? ""`),
        (v) => v.startsWith("sse-boot-"),
      );
      await wsPage.waitFor(async () => {
        await fetch(`${base}/api/push`, {
          method: "POST",
          body: JSON.stringify({ name: "general", text: "DEV_OK" }),
        });
        const a = await wsPage.evalJs<string>(
          `document.querySelector('[data-live-id="ws-box"]')?.textContent?.trim() ?? ""`,
        );
        const b = await ssePage.evalJs<string>(
          `document.querySelector('[data-live-id="sse-box"]')?.textContent?.trim() ?? ""`,
        );
        return a === "DEV_OK" && b === "DEV_OK";
      }, Boolean);
      expect(
        await wsPage.evalJs<string>(`document.querySelector('[data-live-id="ws-box"]')?.textContent?.trim()`),
      ).toBe("DEV_OK");
      expect(
        await ssePage.evalJs<string>(`document.querySelector('[data-live-id="sse-box"]')?.textContent?.trim()`),
      ).toBe("DEV_OK");

      // Conditional, <Defer>, and <Personal> also work in dev mode
      for (const [route, boxId, roomName, msg] of [
        ["/cond/?live=1", "cond-box", "cond", "DEV_COND"],
        ["/defer/", "defer-box", "defer", "DEV_DEFER"],
        ["/personal-out/", "pout-box", "pout", "DEV_POUT"],
      ] as const) {
        const p = await openBrowserPage(`${base}${route}`);
        try {
          const got = await p.waitFor(
            async () => {
              await fetch(`${base}/api/push`, {
                method: "POST",
                body: JSON.stringify({ name: roomName, text: msg }),
              });
              return p.evalJs<string>(`document.querySelector('[data-live-id="${boxId}"]')?.textContent?.trim() ?? ""`);
            },
            (v) => v === msg,
          );
          expect(got).toBe(msg);
        } finally {
          await p.close();
        }
      }
    } finally {
      await wsPage.close();
      await ssePage.close();
      await server.stop(true);
    }
  }, 30_000);

  test("conditional <Live>, <Defer>, and <Personal> (in-order & out-of-order) work on live-only pages", async () => {
    const dir = makeDir();
    writeLiveOnlySite(dir);
    await publish(dir, { json: true });
    const server = await start(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    try {
      // Conditional OFF -> 200 with 0 scripts!
      const offRes = await fetch(`${base}/cond/`);
      expect(offRes.status).toBe(200);
      const offHtml = await offRes.text();
      expect(offHtml).toContain("plain-live");
      expect(offHtml).not.toContain("<script");

      // Conditional ON -> mounts and receives publish in browser!
      const condPage = await openBrowserPage(`${base}/cond/?live=1`);
      try {
        await condPage.waitFor(
          async () => {
            await fetch(`${base}/api/push`, {
              method: "POST",
              body: JSON.stringify({ name: "cond", text: "COND_OK" }),
            });
            return condPage.evalJs<string>(
              `document.querySelector('[data-live-id="cond-box"]')?.textContent?.trim() ?? ""`,
            );
          },
          (v) => v === "COND_OK",
        );
        expect(
          await condPage.evalJs<string>(`document.querySelector('[data-live-id="cond-box"]')?.textContent?.trim()`),
        ).toBe("COND_OK");
      } finally {
        await condPage.close();
      }

      // Inside <Defer> -> streams, mounts, receives publish!
      const deferPage = await openBrowserPage(`${base}/defer/`);
      try {
        await deferPage.waitFor(
          async () => {
            await fetch(`${base}/api/push`, {
              method: "POST",
              body: JSON.stringify({ name: "defer", text: "DEFER_OK" }),
            });
            return deferPage.evalJs<string>(
              `document.querySelector('[data-live-id="defer-box"]')?.textContent?.trim() ?? ""`,
            );
          },
          (v) => v === "DEFER_OK",
        );
        expect(
          await deferPage.evalJs<string>(`document.querySelector('[data-live-id="defer-box"]')?.textContent?.trim()`),
        ).toBe("DEFER_OK");
      } finally {
        await deferPage.close();
      }

      // Inside <Personal> (in-order) -> mounts, receives publish!
      const pinPage = await openBrowserPage(`${base}/personal-in/`);
      try {
        await pinPage.waitFor(
          async () => {
            await fetch(`${base}/api/push`, { method: "POST", body: JSON.stringify({ name: "pin", text: "PIN_OK" }) });
            return pinPage.evalJs<string>(
              `document.querySelector('[data-live-id="pin-box"]')?.textContent?.trim() ?? ""`,
            );
          },
          (v) => v === "PIN_OK",
        );
        expect(
          await pinPage.evalJs<string>(`document.querySelector('[data-live-id="pin-box"]')?.textContent?.trim()`),
        ).toBe("PIN_OK");
      } finally {
        await pinPage.close();
      }

      // Inside <Personal fallback={...}> (out-of-order) -> mounts, receives publish!
      const poutPage = await openBrowserPage(`${base}/personal-out/`);
      try {
        await poutPage.waitFor(
          async () => {
            await fetch(`${base}/api/push`, {
              method: "POST",
              body: JSON.stringify({ name: "pout", text: "POUT_OK" }),
            });
            return poutPage.evalJs<string>(
              `document.querySelector('[data-live-id="pout-box"]')?.textContent?.trim() ?? ""`,
            );
          },
          (v) => v === "POUT_OK",
        );
        expect(
          await poutPage.evalJs<string>(`document.querySelector('[data-live-id="pout-box"]')?.textContent?.trim()`),
        ).toBe("POUT_OK");
      } finally {
        await poutPage.close();
      }
    } finally {
      await server.stop(true);
    }
  }, 30_000);

  test("package-external enhance() works on live-only pages, inside <Defer>, and inside <Personal>", async () => {
    const extPkg = mkdtempSync(join(tmpdir(), "bj-ext-pkg-"));
    dirs.push(extPkg);
    const extClient = join(extPkg, "badge.client.ts");
    writeFileSync(
      extClient,
      `export default function mount(el: HTMLElement, props: { label: string }) {
  el.textContent = "ENHANCED:" + props.label;
}
`,
    );
    const dir = makeDir();
    writeLiveOnlySite(dir, extClient);
    await publish(dir, { json: true });
    const server = await start(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    try {
      for (const [route, expected] of [
        ["/ext-only/", "ENHANCED:init-ext"],
        ["/ext-defer/", "ENHANCED:defer-ext"],
        ["/ext-personal/", "ENHANCED:personal-ext"],
      ] as const) {
        const p = await openBrowserPage(`${base}${route}`);
        try {
          const got = await p.waitFor(
            () => p.evalJs<string>(`document.querySelector("[data-ext]")?.textContent?.trim() ?? ""`),
            (v) => v === expected,
          );
          expect(got).toBe(expected);
        } finally {
          await p.close();
        }
      }
    } finally {
      await server.stop(true);
    }
  }, 30_000);

  test("Site.navigation + <ErrorBoundary>: soft-nav into live-only <Live> mounts, receives publish, and unsubscribes on leave", async () => {
    const dir = makeDir();
    mkdirSync(join(dir, "api"), { recursive: true });
    writeFileSync(
      join(dir, "channels.ts"),
      `import { createRealtime } from ${JSON.stringify(SRC + "/batteries/realtime")};
export const rt = createRealtime();
export const ch = rt.channel<{ r: string }, any>("r:[r]", { history: 5 });
`,
    );
    writeFileSync(
      join(dir, "api/push.ts"),
      `import { h } from "preact";
import { ch } from "../channels";
export async function POST(req: Request) {
  const { r, t } = await req.json();
  return Response.json({ id: await ch.publishHtml({ r }, h("b", null, t)) });
}
export function GET() {
  return Response.json({ subs: ch.subscribers({ r: "nav" }) });
}
`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import { ErrorBoundary } from ${JSON.stringify(SRC + "/index.tsx")};
import { Live } from ${JSON.stringify(SRC + "/batteries/realtime")};
import { rt, ch } from "./channels";
export default {
  navigation: true,
  realtime: rt,
  pages: [
    { path: "/plain", meta: { title: "Plain" }, body: <main><a id="to-live" href="/">Go Live</a></main> },
    {
      path: "/",
      meta: { title: "Live Nav" },
      render: () => (
        <main>
          <a id="to-plain" href="/plain/">Plain</a>
          <ErrorBoundary fallback={<p id="eb-hit">EB_CAUGHT</p>}>
            <Live id="nav-live" channel={ch} params={{ r: "nav" }} mode="update"><span>nav-init</span></Live>
          </ErrorBoundary>
        </main>
      ),
    },
  ],
};
`,
    );
    await publish(dir, { json: true });
    const server = await start(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    const page = await openBrowserPage(`${base}/plain/`);
    try {
      await page.waitFor(() => page.evalJs<string>(`document.querySelector("#to-live")?.textContent ?? ""`), Boolean);
      await page.evalJs("window.__softNav = 99;");
      await page.evalJs(`document.querySelector("#to-live").click()`);

      const got = await page.waitFor(
        async () => {
          await fetch(`${base}/api/push`, { method: "POST", body: JSON.stringify({ r: "nav", t: "SOFT_NAV_OK" }) });
          return page.evalJs<string>(`document.querySelector('[data-live-id="nav-live"]')?.textContent?.trim() ?? ""`);
        },
        (v) => v === "SOFT_NAV_OK",
      );
      expect(got).toBe("SOFT_NAV_OK");
      expect(await page.evalJs<number>("window.__softNav")).toBe(99);
      expect(await page.evalJs<boolean>(`Boolean(document.querySelector("#eb-hit"))`)).toBe(false);

      // Soft-navigate back -> returned cleanup unsubscribes cleanly
      await page.evalJs(`document.querySelector("#to-plain").click()`);
      const subsAfter = await page.waitFor(
        async () => (await (await fetch(`${base}/api/push`)).json()).subs as number,
        (n) => n === 0,
      );
      expect(subsAfter).toBe(0);
    } finally {
      await page.close();
      await server.stop(true);
    }
  }, 30_000);
});
