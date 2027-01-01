/** @jsxImportSource preact */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { launchChrome } from "./_chrome";
import { rmSafe, skipIfNoChromium } from "./_platform";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");

function mkSite(files: Record<string, string>) {
  const dir = mkdtempSync(join(import.meta.dir, ".sfg-"));
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
  symlinkSync(join(repoRoot, "node_modules/@types"), join(dir, "node_modules/@types"));
  symlinkSync(repoRoot, join(dir, "node_modules/bloodjet"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "sfg-test", private: true, type: "module" }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

describe("Silent-failure guards: browser process.env, enhance() children, use-server error, and unused imports", () => {
  test.skipIf(skipIfNoChromium("sfg-chromium"))(
    "real Chromium: process.env.* in client islands & node_modules never throws ReferenceError, respects Site.env PUBLIC_*, and sets NODE_ENV",
    async () => {
      const dir = mkSite({
        "node_modules/fake-auth-client/package.json": JSON.stringify({
          name: "fake-auth-client",
          type: "module",
          main: "index.mjs",
        }),
        "node_modules/fake-auth-client/index.mjs": `export function getAuthBase() {
  return process.env.NEXT_PUBLIC_AUTH_URL || process.env["BETTER_AUTH_URL"] || "default-auth";
}
`,
        "env-box.tsx": `"use client";
import { useEffect, useState } from "preact/hooks";
import { getAuthBase } from "fake-auth-client";
export const hydrate = "load";
export default function EnvBox() {
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);
  const info = [
    ready ? process.env.NODE_ENV : "ssr",
    process.env.PUBLIC_APP ?? "missing-pub",
    process.env.NEXT_PUBLIC_UNSET ?? "undef",
    getAuthBase(),
  ].join("|");
  return <div id="env-out" data-ready={ready ? "1" : "0"}>{info}</div>;
}
`,
        "site.tsx": `import type { Site } from "bloodjet";
import { defineEnv, e } from "bloodjet/env";
import EnvBox from "./env-box";
const env = defineEnv({
  public: { PUBLIC_APP: e.string() },
  server: { API_SECRET: e.secret() },
  source: { PUBLIC_APP: "BloodjetApp", API_SECRET: "TOP_SECRET_999" },
});
export default {
  env,
  origin: "https://example.com",
  meta: { title: "EnvSafe", description: "EnvSafe" },
  pages: [{ path: "/", meta: { title: "EnvSafe", description: "EnvSafe" }, body: <main><h1>EnvSafe</h1><EnvBox /></main> }],
} satisfies Site;
`,
      });
      try {
        await publish(dir);
        using prod = await start(dir, 0);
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
              const msg = JSON.parse(String(ev.data)) as {
                id?: number;
                result?: Record<string, unknown>;
                error?: unknown;
              };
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
          const evalJs = async (expression: string) =>
            (
              (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result as {
                value?: unknown;
              }
            )?.value;

          // Prod: NODE_ENV === "production", PUBLIC_APP === "BloodjetApp", unknown process.env.* === undefined (no ReferenceError!)
          await cdp("Page.navigate", { url: prod.url.href });
          const d1 = Date.now() + 8000;
          while (Date.now() < d1) {
            if (await evalJs("document.querySelector('#env-out')?.dataset.ready === '1'")) break;
            await Bun.sleep(25);
          }
          expect(await evalJs("document.querySelector('#env-out')?.textContent")).toBe(
            "production|BloodjetApp|undef|default-auth",
          );

          // Dev: NODE_ENV === "development", still no ReferenceError!
          using devSrv = dev(dir, 0);
          await cdp("Page.navigate", { url: devSrv.url.href });
          const d2 = Date.now() + 8000;
          while (Date.now() < d2) {
            if (
              await evalJs(
                `location.port === "${devSrv.url.port}" && document.querySelector('#env-out')?.dataset.ready === '1'`,
              )
            )
              break;
            await Bun.sleep(25);
          }
          expect(await evalJs("document.querySelector('#env-out')?.textContent")).toMatch(
            /^(?:development|test)\|BloodjetApp\|undef\|default-auth$/,
          );
        } finally {
          ws.close();
          await chrome.close();
        }
      } finally {
        await rmSafe(dir);
      }
    },
    45_000,
  );

  test("enhance() accepts JSX children without throwing JSON serialization errors and still passes plain props", async () => {
    const dir = mkSite({
      "tabs.client.ts": `export default function initTabs(el: HTMLElement, props: { initial: number }) {
  el.setAttribute("data-init", String(props.initial));
}
`,
      "tabs.tsx": `import { enhance } from "bloodjet";
import type { ComponentChildren } from "preact";
function Tabs({ initial, children }: { initial: number; children?: ComponentChildren }) {
  return <div class="tabs" data-ssr={initial}>{children}</div>;
}
export default enhance(import.meta, Tabs, "./tabs.client.ts");
`,
      "site.tsx": `import type { Site } from "bloodjet";
import Tabs from "./tabs";
export default {
  origin: "https://example.com",
  meta: { title: "Tabs", description: "Tabs" },
  pages: [{
    path: "/",
    meta: { title: "Tabs", description: "Tabs" },
    body: <main><h1>Tabs</h1><Tabs initial={2}><p>Tab One</p><p>Tab Two</p></Tabs></main>,
  }],
} satisfies Site;
`,
    });
    try {
      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();
      expect(html).toContain("<p>Tab One</p><p>Tab Two</p>");
      expect(html).toContain('data-props="{&quot;initial&quot;:2}"');
      expect(html).not.toContain("Tab One\x22");
    } finally {
      await rmSafe(dir);
    }
  });

  test('"use server" fails loudly naming the file and Bloodjet replacements (comments/strings ignored)', async () => {
    const badTs = mkSite({
      "actions.ts": `"use server";
export async function saveItem() { return "ok"; }
`,
      "site.tsx": `import type { Site } from "bloodjet";
import { saveItem } from "./actions";
void saveItem;
export default { pages: [{ path: "/", meta: { title: "S" }, body: <main><h1>S</h1></main> }] } satisfies Site;
`,
    });
    try {
      await expect(compile(badTs)).rejects.toThrow(/actions\.ts:1.*use server.*page\.actions.*api\//);
    } finally {
      await rmSafe(badTs);
    }

    const badTsx = mkSite({
      "form-act.tsx": `"use server";
export function Save() { return <p>x</p>; }
`,
      "site.tsx": `import type { Site } from "bloodjet";
import { Save } from "./form-act";
export default { pages: [{ path: "/", meta: { title: "S" }, body: <main><Save /></main> }] } satisfies Site;
`,
    });
    try {
      await expect(compile(badTsx)).rejects.toThrow(/form-act.tsx:1.*use server.*page.actions/);
    } finally {
      await rmSafe(badTsx);
    }

    // Comment or string mentioning "use server" must NOT fail!
    const ok = mkSite({
      "note.tsx": `// "use server" is not a directive here
export const msg = '"use server"';
export function Note() { return <p>{msg}</p>; }
`,
      "site.tsx": `import type { Site } from "bloodjet";
import { Note } from "./note";
export default { pages: [{ path: "/", meta: { title: "Ok" }, body: <main><Note /></main> }] } satisfies Site;
`,
    });
    try {
      const files = await compile(ok);
      expect(await files.get("/index.html")!.text()).toContain("use server");
    } finally {
      await rmSafe(ok);
    }
  });

  test("type imports written like value imports are left out, while CSS & JS imported for their side effects stay", async () => {
    const sideKey = "__bjSideEffect_" + Date.now();
    const dir = mkSite({
      "side.ts": `(globalThis as unknown as Record<string, boolean>)[${JSON.stringify(sideKey)}] = true;\n`,
      "badge.css": ".badge-mark { color: rgb(1, 2, 3); }\n",
      "badge.tsx": `import "./side";
import "./badge.css";
import { ReactNode } from "react";
export function Badge({ children }: { children?: ReactNode }) {
  return <span class="badge-mark">{children}</span>;
}
`,
      "site.tsx": `import type { Site } from "bloodjet";
import { Badge } from "./badge";
export default {
  origin: "https://example.com",
  meta: { title: "Trim", description: "Trim" },
  pages: [{ path: "/", meta: { title: "Trim", description: "Trim" }, body: <main><h1>Trim</h1><Badge>hi</Badge></main> }],
} satisfies Site;
`,
    });
    try {
      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();
      expect(html).toContain('<span class="badge-mark">hi</span>');
      expect((globalThis as unknown as Record<string, boolean>)[sideKey]).toBe(true);
      let allCss = html;
      for (const [k, b] of files) if (k.endsWith(".css")) allCss += await b.text();
      expect(allCss).toContain("badge-mark");
    } finally {
      delete (globalThis as unknown as Record<string, unknown>)[sideKey];
      await rmSafe(dir);
    }
  });
});
