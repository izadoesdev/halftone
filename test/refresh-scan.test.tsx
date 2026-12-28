import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/dev-server";
import { start } from "../src/server/serve";
import { launchChrome } from "./_chrome";
import { rmSafe, skipIfNoChromium } from "./_platform";

async function openTab(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = rej;
  });
  let seq = 0;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const listeners = new Map<string, ((p: any) => void)[]>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
      }
    } else if (msg.method) {
      for (const fn of listeners.get(msg.method) ?? []) fn(msg.params);
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async <T = unknown>(expr: string): Promise<T> =>
    (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.value as T;
  const waitFor = async (expr: string, ms = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evalJs<boolean>(`Boolean(${expr})`)) return;
      await Bun.sleep(30);
    }
    throw new Error("Timed out waiting for: " + expr);
  };
  const on = (event: string, fn: (p: any) => void) => {
    const list = listeners.get(event) ?? [];
    list.push(fn);
    listeners.set(event, list);
  };
  return { send, evalJs, waitFor, on, close: async () => ws.close() };
}

test("dev fast refresh and production build handle JSX text, comments, quotes, regex after JSX, async and generic default functions", async () => {
  const dir = resolve(import.meta.dir, `.refresh-scan-${Bun.randomUUIDv7()}`);
  try {
    mkdirSync(dir, { recursive: true });

    // 1. Exact repro: <div>ok</div> + /* It's a comment */ + default function using a custom hook
    writeFileSync(
      resolve(dir, "panel.tsx"),
      `import { useState } from "preact/hooks";

function useCounter(initial: number) {
  return useState(initial);
}

function Header() {
  return <div>ok</div>;
}

/* It's a comment */
export default function Panel() {
  const [count, setCount] = useCounter(1);
  return (
    <section id="repro-panel">
      <Header />
      <button id="repro-btn" type="button" onClick={() => setCount(count + 1)}>
        Repro {count}
      </button>
    </section>
  );
}
`,
    );

    // 2. <p>Don't</p> + text with //, /*, backtick, unmatched quotes + real regex after JSX + generic default function + createContext
    writeFileSync(
      resolve(dir, "tricky.tsx"),
      `import { createContext } from "preact";
import { useContext, useState } from "preact/hooks";

function useToggle() {
  return useState(false);
}

function Notes() {
  return (
    <div>
      <p>Don't</p>
      <p>// /* \` " '</p>
    </div>
  );
}

const sample = <span>ok</span>;
const matcher = /foo\\/bar/i;
const TagCtx = createContext("tag-v1");

export default function GenericView<T extends string>({ label }: { label: T }) {
  const [on, setOn] = useToggle();
  const tag = useContext(TagCtx);
  return (
    <div id="tricky-view">
      <Notes />
      {sample}
      <button id="tricky-btn" type="button" onClick={() => setOn(!on)}>
        {label}:{tag}:{matcher.test("FOO/bar") ? "match" : "no"}:{on ? "on" : "off"}
      </button>
    </div>
  );
}
`,
    );

    // 3. Async default function (used by island helper / server-style async default export)
    writeFileSync(
      resolve(dir, "async-fn.tsx"),
      `function Banner() {
  return <p>Don't</p>;
}
/* It's async */
export default async function loadValue<T extends string>(v: T): Promise<string> {
  void Banner;
  return "async:" + v;
}
`,
    );

    // 4. Island combining all three modules
    writeFileSync(
      resolve(dir, "app-island.tsx"),
      `import { useEffect, useState } from "preact/hooks";
import { island } from "bloodjet";
import Panel from "./panel";
import GenericView from "./tricky";
import loadValue from "./async-fn";

export default island(
  import.meta,
  function AppIsland() {
    const [loaded, setLoaded] = useState("pending");
    useEffect(() => {
      void loadValue("ready").then(setLoaded);
    }, []);
    return (
      <div>
        <Panel />
        <GenericView label="gen" />
        <span id="async-out">{loaded}</span>
      </div>
    );
  },
  "load",
);
`,
    );

    // 5. Enhance client in .tsx with JSX text before export default
    writeFileSync(
      resolve(dir, "box.client.tsx"),
      `function Unused() {
  return <p>Don't // /*</p>;
}
/* It's an enhance client */
export default function mount(el: HTMLElement) {
  void Unused;
  el.dataset.enhanced = "yes";
}
`,
    );
    writeFileSync(
      resolve(dir, "box.tsx"),
      `import { enhance } from "bloodjet";
function Box() {
  return <div id="enh-box">Box</div>;
}
export default enhance(import.meta, Box, "./box.client.tsx");
`,
    );

    writeFileSync(
      resolve(dir, "site.tsx"),
      `import type { Site } from "bloodjet";
import AppIsland from "./app-island";
import Box from "./box";

function StaticTricky() {
  const re = /ok\\/yes/;
  return (
    <div id="static-tricky">
      <p>Don't</p>
      <p>// /* \` " '</p>
      <span id="static-re">{String(re.test("ok/yes"))}</span>
    </div>
  );
}

export default {
  pages: [
    {
      path: "/",
      meta: { title: "Refresh Scan Test" },
      body: (
        <main>
          <h1>Refresh Scan Test</h1>
          <StaticTricky />
          <AppIsland />
          <Box />
        </main>
      ),
    },
  ],
} satisfies Site;
`,
    );

    // Production build check first (verifies jsx-precompile + detectEnhanceWantsProps + prod bundling)
    await publish(dir, { json: true });

    if (!skipIfNoChromium("refresh-scan Chromium E2E")) {
      const browser = await launchChrome();
      try {
        // A. Dev server in real browser
        {
          using srv = dev(dir, 0);
          const errors: string[] = [];
          const cdp = await openTab((await browser.newTab()).webSocketDebuggerUrl);
          cdp.on(
            "Runtime.exceptionThrown",
            (p: { exceptionDetails?: { text?: string; exception?: { description?: string } } }) => {
              errors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "exception");
            },
          );
          await cdp.send("Runtime.enable");
          await cdp.send("Page.enable");
          await cdp.send("Page.navigate", { url: srv.url.origin + "/" });
          await cdp.waitFor(`document.getElementById("async-out")?.textContent === "async:ready"`);
          await cdp.waitFor(`document.getElementById("enh-box")?.dataset?.enhanced === "yes"`);
          expect(errors).toEqual([]);
          expect(await cdp.evalJs<string>(`document.getElementById("static-re")?.textContent`)).toBe("true");
          expect(await cdp.evalJs<string>(`document.getElementById("tricky-btn")?.textContent`)).toBe(
            "gen:tag-v1:match:off",
          );

          // Click interactive buttons -> state updates!
          await cdp.evalJs(`document.getElementById("repro-btn").click()`);
          await cdp.waitFor(`document.getElementById("repro-btn")?.textContent?.includes("Repro 2")`);
          await cdp.evalJs(`document.getElementById("tricky-btn").click()`);
          await cdp.waitFor(`document.getElementById("tricky-btn")?.textContent === "gen:tag-v1:match:on"`);

          // Live edit panel.tsx -> Prefresh keeps count === 2 and no reload!
          await cdp.evalJs(`window.__stay = 1`);
          writeFileSync(
            resolve(dir, "panel.tsx"),
            `import { useState } from "preact/hooks";
function useCounter(initial: number) { return useState(initial); }
function Header() { return <div>ok-v2</div>; }
/* It's a comment */
export default function Panel() {
  const [count, setCount] = useCounter(1);
  return (
    <section id="repro-panel">
      <Header />
      <button id="repro-btn" type="button" onClick={() => setCount(count + 1)}>
        Repro {count}
      </button>
    </section>
  );
}
`,
          );
          await cdp.waitFor(`document.getElementById("repro-panel")?.textContent?.includes("ok-v2")`);
          expect(await cdp.evalJs<number>(`window.__stay`)).toBe(1);
          expect(await cdp.evalJs<string>(`document.getElementById("repro-btn")?.textContent`)).toContain("Repro 2");
          expect(errors).toEqual([]);
          await cdp.close();
        }

        // B. Production server in real browser
        {
          using prod = await start(dir, 0);
          const errors: string[] = [];
          const cdp = await openTab((await browser.newTab()).webSocketDebuggerUrl);
          cdp.on(
            "Runtime.exceptionThrown",
            (p: { exceptionDetails?: { text?: string; exception?: { description?: string } } }) => {
              errors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "exception");
            },
          );
          await cdp.send("Runtime.enable");
          await cdp.send("Page.enable");
          await cdp.send("Page.navigate", { url: prod.url.origin + "/" });
          await cdp.waitFor(`document.getElementById("async-out")?.textContent === "async:ready"`);
          await cdp.waitFor(`document.getElementById("enh-box")?.dataset?.enhanced === "yes"`);
          await cdp.evalJs(`document.getElementById("repro-btn").click()`);
          await cdp.waitFor(`document.getElementById("repro-btn")?.textContent?.includes("Repro 2")`);
          await cdp.evalJs(`document.getElementById("tricky-btn").click()`);
          await cdp.waitFor(`document.getElementById("tricky-btn")?.textContent === "gen:tag-v1:match:on"`);
          expect(await cdp.evalJs<string>(`document.getElementById("static-re")?.textContent`)).toBe("true");
          expect(errors).toEqual([]);
          await cdp.close();
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await rmSafe(dir);
  }
}, 25_000);
