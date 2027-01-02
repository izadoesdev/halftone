import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { type ChromeInstance, launchChrome } from "./_chrome";
import { rmSafe } from "./_platform";

const dirs: string[] = [];
const makeDir = (prefix = ".site-rt-live-") => {
  const d = mkdtempSync(join(process.cwd(), "test", prefix));
  dirs.push(d);
  return d;
};

let chromeInstance: ChromeInstance | undefined;

async function getChrome(): Promise<ChromeInstance> {
  if (chromeInstance?.isAlive()) return chromeInstance;
  chromeInstance = await launchChrome();
  return chromeInstance;
}

async function openBrowserPage(url: string) {
  const chrome = await getChrome();
  const target = await chrome.newTab();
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
      await chrome.closeTab(target.id);
    },
  };
}

afterAll(async () => {
  await chromeInstance?.close();
  for (const d of dirs) await rmSafe(d);
});

const SRC = process.cwd().replaceAll("\\", "/") + "/src";

function writeLiveOnlySite(dir: string, extraClientPath?: string) {
  // Every test starts this site from a new folder in one process, where each part needs its own name.
  const id = Bun.randomUUIDv7();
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
    `import { room } from "../channels";
export async function POST(req: Request) {
  const { name, text } = await req.json();
  const id = await room.publish({ name }, String(text));
  return Response.json({ id });
}
`,
  );
  const extImport = extraClientPath
    ? `import { enhance } from ${JSON.stringify(SRC + "/index.tsx")};
const ExtBadge = enhance(import.meta, ({ label }: { label: string }) => <span data-ext="">{label}</span>, ${JSON.stringify(extraClientPath)});
const ExtPersonal = personal("ext-${id}", async () => { await Bun.sleep(15); return <ExtBadge label="personal-ext" />; });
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
      render: () => <main><ExtPersonal fallback={<p>wait</p>} /></main>,
    }`
    : "";

  writeFileSync(
    join(dir, "site.tsx"),
    `import { Defer, personal } from ${JSON.stringify(SRC + "/index.tsx")};
import { Live } from ${JSON.stringify(SRC + "/batteries/realtime")};
import { rt, room } from "./channels";
${extImport}
const InOrder = personal("in-order-${id}", async () => (
  <Live id="pin-box" channel={room} params={{ name: "pin" }} mode="text">
    <span>pin-init</span>
  </Live>
));
const OutOfOrder = personal("out-of-order-${id}", async () => {
  await Bun.sleep(20);
  return (
    <Live id="pout-box" channel={room} params={{ name: "pout" }} mode="text">
      <span>pout-init</span>
    </Live>
  );
});
let bootRenders = 0;
export default {
  realtime: rt,
  visitor: null, pages: [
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
          <Live id="ws-box" channel={room} params={{ name: "general" }} mode="text">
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
          <Live id="sse-box" channel={room} params={{ name: "general" }} mode="text" transport="sse">
            <span>sse-boot-{++bootRenders}</span>
          </Live>
        </main>
      ),
    },
    {
      path: "/cond",
      meta: { title: "Conditional" },
      render: ({ request: req }) => {
        const on = new URL(req.url).searchParams.get("live") === "1";
        return (
          <main>
            {on ? (
              <Live id="cond-box" channel={room} params={{ name: "cond" }} mode="text">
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
                <Live id="defer-box" channel={room} params={{ name: "defer" }} mode="text">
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
          <InOrder />
        </main>
      ),
    },
    {
      path: "/personal-out",
      meta: { title: "Personal Out-Of-Order" },
      render: () => (
        <main>
          <OutOfOrder fallback={<p id="pout-fb">loading</p>} />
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
    expect(plainHtml).not.toContain('<script type="module"');

    const proc1 = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { start } from ${JSON.stringify(SRC + "/server/serve.ts")};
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
          `import { start } from ${JSON.stringify(SRC + "/server/serve.ts")};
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
        `import { start } from ${JSON.stringify(SRC + "/server/serve.ts")};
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
          `import { start } from ${JSON.stringify(SRC + "/server/serve.ts")};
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

  test("dev: live-only <Live> works for ws, sse, conditional, <Defer>, and personal() in a real browser", async () => {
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

      // Conditional, <Defer>, and personal() also work in dev mode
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

  test("conditional <Live>, <Defer>, and personal() (in-order & out-of-order) work on live-only pages", async () => {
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
      expect(offHtml).not.toContain('<script type="module"');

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

      // Inside a personal part without a fallback (in-order) -> mounts, receives publish!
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

      // Inside a personal part with a fallback (out-of-order) -> mounts, receives publish!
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

  test("package-external enhance() works on live-only pages, inside <Defer>, and inside a personal part", async () => {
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
      `import { ch } from "../channels";
export async function POST(req: Request) {
  const { r, t } = await req.json();
  return Response.json({ id: await ch.publish({ r }, String(t)) });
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
  visitor: null, pages: [
    { path: "/plain", meta: { title: "Plain" }, body: <main><a id="to-live" href="/">Go Live</a></main> },
    {
      path: "/",
      meta: { title: "Live Nav" },
      render: () => (
        <main>
          <a id="to-plain" href="/plain/">Plain</a>
          <ErrorBoundary fallback={<p id="eb-hit">EB_CAUGHT</p>}>
            <Live id="nav-live" channel={ch} params={{ r: "nav" }} mode="text"><span>nav-init</span></Live>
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
      await page.waitFor(
        () => page.evalJs<boolean>(`document.readyState === "complete" && Boolean(document.querySelector("#to-live"))`),
        Boolean,
      );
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

  test("an event stream that was refused comes back by itself once there is room", async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "channels.ts"),
      `import { createRealtime } from ${JSON.stringify(SRC + "/batteries/realtime")};
export const rt = createRealtime({ maxConnections: 1 });
export const news = rt.channel("news", { public: true, history: 5 });
export const seen = { refused: 0 };
`,
    );
    mkdirSync(join(dir, "api"));
    writeFileSync(
      join(dir, "api/push.ts"),
      `import { news, seen } from "../channels";
export const GET = () => Response.json(seen);
export const POST = async () => Response.json({ id: await news.publish({}, "after the wait") });
`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import { Live } from ${JSON.stringify(SRC + "/batteries/realtime")};
import { rt, news, seen } from "./channels";
export default {
  realtime: rt,
  middleware: async (_req, _ctx, next) => {
    const res = await next();
    if (res.status === 503) seen.refused++;
    return res;
  },
  pages: [{ path: "/", meta: { title: "News" }, body: <main><Live id="news" channel={news} transport="sse">before</Live></main> }],
};
`,
    );
    await publish(dir, { json: true });
    const server = await start(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    const other = new AbortController();
    const stream = `${base}/_bloodjet/rt?channel=news`;
    // Kept until the end: a stream that nothing refers to is closed when memory is freed, and its place with it.
    const held = await fetch(stream, { signal: other.signal });
    expect(held.status).toBe(200);
    const page = await openBrowserPage(`${base}/`);
    try {
      const refused = await page.waitFor(
        async () => (await (await fetch(`${base}/api/push`)).json()).refused as number,
        (count) => count > 0,
      );
      expect(refused).toBe(1);
      expect(held.bodyUsed).toBe(false);
      other.abort();
      const shown = await page.waitFor(
        async () => {
          await fetch(`${base}/api/push`, { method: "POST" });
          return page.evalJs<string>(`document.querySelector('[data-live-id="news"]')?.textContent ?? ""`);
        },
        (text) => text === "after the wait",
        35_000,
      );
      expect(shown).toBe("after the wait");
    } finally {
      other.abort();
      await page.close();
      await server.stop(true);
    }
  }, 60_000);

  test("another tab signs in and out with a token of its own: the live parts of this page follow, without soft navigation", async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "live.ts"),
      `import { createRealtime } from ${JSON.stringify(SRC + "/batteries/realtime")};
export const seen = { asked: 0, isBanned: false };
export const rt = createRealtime({ auth: (_req, cookies) => (seen.asked++, cookies.get("token") && !seen.isBanned ? { id: "ann" } : null) });
export const inbox = rt.channel("inbox", { authorize: ({ auth }) => auth?.id === "ann" });
`,
    );
    mkdirSync(join(dir, "api"));
    writeFileSync(
      join(dir, "api/do.ts"),
      `import { inbox, rt, seen } from "../live";
const actions = {
  in: (ctx) => ctx.cookies.set("token", crypto.randomUUID()),
  out: (ctx) => ctx.cookies.delete("token"),
  revoke: () => rt.revoke({ userId: "ann" }),
  ban: () => ((seen.isBanned = true), rt.revoke({ userId: "ann" })),
  allow: () => void (seen.isBanned = false),
  tell: () => inbox.publish({}, "for ann"),
};
export const GET = () => Response.json({ asked: seen.asked, listening: inbox.subscribers({}) });
export async function POST(req, ctx) {
  await actions[new URL(req.url).searchParams.get("op")](ctx);
  return new Response("");
}`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import { Live } from ${JSON.stringify(SRC + "/batteries/realtime")};
import { rt, inbox } from "./live";
export default {
  visitor: ({ headers }) => (new Bun.CookieMap(headers.get("cookie") ?? "").has("token") ? "ann" : null),
  realtime: rt,
  pages: [
    { path: "/", meta: { title: "Inbox" }, body: <main><Live id="ws" channel={inbox}>-</Live><Live id="sse" channel={inbox} transport="sse">-</Live></main> },
    { path: "/stream/", meta: { title: "Stream" }, body: <main><Live id="alone" channel={inbox} transport="sse">-</Live></main> },
    { path: "/other/", meta: { title: "Other" }, body: <main>Other</main> },
  ],
};
`,
    );
    await publish(dir, { json: true });
    const server = await start(dir, 0);
    const base = `http://127.0.0.1:${server.port}`;
    const [page, other] = [await openBrowserPage(`${base}/`), await openBrowserPage(`${base}/other/`)];
    const act = (op: string) => other.evalJs(`fetch("/api/do?op=${op}", { method: "POST" }).then(() => 1)`);
    const state = async () => (await (await fetch(`${base}/api/do`)).json()) as { asked: number; listening: number };
    const listening = (count: number) =>
      page.waitFor(
        async () => (await state()).listening,
        (now) => now === count,
        15_000,
      );
    try {
      // A refused stream alone tells the page nothing of who it is. It comes back at the sign-in and not at its next try.
      const alone = await openBrowserPage(`${base}/stream/`);
      await page.waitFor(
        async () => (await state()).asked,
        (asked) => asked >= 3,
      );
      await act("in");
      const joined = await page.waitFor(
        async () => (await state()).listening,
        (now) => now === 3,
        5000,
      );
      expect(joined).toBe(3);
      await act("out");
      expect(await listening(0)).toBe(0);
      await alone.close();
      // As a guest neither of them gets in.
      await page.waitFor(
        async () => (await state()).asked,
        (asked) => asked >= 2,
      );
      expect(await listening(0)).toBe(0);
      /** Chrome has no answer while one page replaces the other. */
      const loadedAt = () =>
        page.waitFor(
          () => page.evalJs<number>("performance.timeOrigin"),
          (at) => at > 0,
        );
      const shown = `[...document.querySelectorAll("[data-live-id]")].map((el) => el.textContent).join()`;
      /**
       * The page before it can still get in for a moment, so a count alone doesn't say that both parts of this one are. One
       * that has shown nothing yet may also become ann's as it is, without another load.
       */
      const isInSince = async (before = 0) => {
        const isFresh = `performance.timeOrigin > ${before} ? ${shown} : "the page before"`;
        const text = await page.waitFor(
          () => act("tell").then(() => page.evalJs<string>(isFresh)),
          (now) => now === "for ann,for ann",
          15_000,
        );
        expect(text).toBe("for ann,for ann");
        expect(await listening(2)).toBe(2);
      };
      await act("in");
      await isInSince();
      // Nobody tells the server that this token ended.
      await act("out");
      expect(await listening(0)).toBe(0);

      await act("in");
      await isInSince();
      // No part of a page stays silent: it loads by itself, and comes back where `auth` still says yes.
      let before = await loadedAt();
      await act("revoke");
      await isInSince(before);
      // Once, and not again and again for somebody who may not come back.
      before = await loadedAt();
      await act("ban");
      await page.waitFor(loadedAt, (at) => at > before);
      before = await loadedAt();
      await Bun.sleep(6000);
      expect([await loadedAt(), (await state()).listening]).toEqual([before, 0]);
      await act("allow");
      await act("out");
      await act("in");
      await isInSince();

      // A token that is signed again with each answer doesn't open them each time.
      const { asked } = await state();
      for (let i = 0; i < 20; i++) await act("in");
      expect((await state()).asked - asked).toBeLessThan(10);
    } finally {
      await page.close();
      await other.close();
      await server.stop(true);
    }
  }, 60_000);
});
