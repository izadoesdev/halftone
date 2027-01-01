import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { publish } from "../src/build/build";
import { createFileWatch } from "../src/dev/file-watch";
import { dev } from "../src/dev/server";
import { devSite } from "../src/dev/site";
import { start } from "../src/server/serve";
import { extractCandidates } from "../src/styles/process";
import { launchChrome } from "./_chrome";
import { linkDirSync, skipIfNoChromium, skipIfNoSymlinks } from "./_platform";

const REPO = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Bun.randomUUIDv7()}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function makeProject(prefix: string): string {
  const dir = makeTempDir(prefix);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  linkDirSync(REPO, join(dir, "node_modules/bloodjet"));
  linkDirSync(resolve(REPO, "node_modules/preact"), join(dir, "node_modules/preact"));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } }),
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("dev file-watch hint deduplication and external paths", () => {
  test("ignores duplicate hints on unchanged bytes while catching same-size same-tick overwrites", () => {
    const dir = makeTempDir("bj-fw-dup");
    const file = join(dir, "widget.tsx");
    writeFileSync(file, 'export const LABEL = "alpha";\n');

    const watch = createFileWatch(dir);
    expect(watch.changes().size).toBeGreaterThan(0);

    // First real edit changes content.
    writeFileSync(file, 'export const LABEL = "bravo";\n');
    watch.hint(file);
    const first = watch.changes();
    expect(first.has(file)).toBe(true);

    // Duplicate OS watch event for identical bytes must not trigger a second rebuild.
    watch.hint(file);
    const duplicate = watch.changes();
    expect(duplicate.size).toBe(0);

    // Overwriting with different bytes of the exact same size and mtime must still be detected.
    const st = statSync(file);
    writeFileSync(file, 'export const LABEL = "delta";\n');
    utimesSync(file, st.atime, st.mtime);
    watch.hint(file);
    const sameTick = watch.changes();
    expect(sameTick.has(file)).toBe(true);
  });

  test("hints tracked external files outside root without corrupting their paths", () => {
    const root = makeTempDir("bj-fw-root");
    const external = makeTempDir("bj-fw-ext");
    const tracked = join(external, "Banner.tsx").replaceAll("\\", "/");
    const untracked = join(external, "Other.tsx").replaceAll("\\", "/");
    writeFileSync(tracked, 'export const V = "1";\n');
    writeFileSync(untracked, 'export const U = "1";\n');

    const watch = createFileWatch(root);
    watch.changes();
    watch.watch([tracked]);

    // Untracked external file is ignored.
    watch.hint(untracked);
    expect(watch.hasPending).toBe(false);

    // Tracked external file is hinted with its exact normalized path.
    writeFileSync(tracked, 'export const V = "22";\n');
    watch.hint(tracked);
    expect(watch.hasPending).toBe(true);
    const changed = watch.changes();
    expect(changed.has(tracked)).toBe(true);
    expect([...changed].every((p) => !p.includes(`${root}/`))).toBe(true);
  });
});

describe("devSite fast-path HMR asset serving, symlinked imports, and error recovery", () => {
  test("serves fast-path HMR hashed assets without triggering a blocking SSR flush, then flushes SSR on HTML load", async () => {
    const dir = makeProject("bj-hmr-asset");
    writeFileSync(
      join(dir, "Child.tsx"),
      'export function Child() { return <span data-testid="child">Child-V1</span>; }\n',
    );
    writeFileSync(
      join(dir, "App.tsx"),
      '"use client";\nimport { Child } from "./Child";\nexport default function App() { return <section><Child /></section>; }\n',
    );
    writeFileSync(
      join(dir, "site.tsx"),
      'import type { Site } from "bloodjet";\nimport App from "./App";\nexport default { pages: [{ path: "/", meta: { title: "Home" }, body: <App /> }] } satisfies Site;\n',
    );

    const builds: { changed: string[]; initial: boolean }[] = [];
    const site = devSite(dir, (info) => builds.push({ changed: info.changed, initial: info.initial }));
    try {
      const initialSnap = await site.load(new Set(["/"]));
      if (initialSnap.complete) await initialSnap.complete();
      expect(builds.length).toBe(1);
      expect(await initialSnap.files.get("/index.html")!.text()).toContain("Child-V1");

      // Edit transitive child component -> island fast path emits HMR pair and defers SSR.
      writeFileSync(
        join(dir, "Child.tsx"),
        'export function Child() { return <span data-testid="child">Child-V2</span>; }\n',
      );
      site.touch("Child.tsx");
      const hmrSnap = await site.check(new Set(["/"]));
      expect(hmrSnap.hmr?.length).toBe(1);
      expect(builds.length).toBe(2);
      const newJsUrl = hmrSnap.hmr![0]![1];

      // Fetching the new content-hashed JS asset must NOT trigger an SSR rebuild.
      const assetSnap = await site.load(new Set([newJsUrl, "/"]));
      expect(assetSnap.id).toBe(hmrSnap.id);
      expect(assetSnap.files.has(newJsUrl)).toBe(true);
      expect(builds.length).toBe(2);

      // Fetching the HTML document DOES flush ssrDirty so fresh SSR HTML has the edited text.
      const htmlSnap = await site.load(new Set(["/"]));
      expect(builds.length).toBe(3);
      expect(await htmlSnap.files.get("/index.html")!.text()).toContain("Child-V2");

      // Syntax error in transitive dependency fails cleanly and recovers on subsequent fix.
      writeFileSync(join(dir, "Child.tsx"), "export function Child() { return <<<; }\n");
      site.touch("Child.tsx");
      await expect(site.check(new Set(["/"]))).rejects.toThrow();

      writeFileSync(
        join(dir, "Child.tsx"),
        'export function Child() { return <span data-testid="child">Child-V3</span>; }\n',
      );
      site.touch("Child.tsx");
      const recoveredSnap = await site.check(new Set(["/"]));
      const flushedSnap = recoveredSnap.htmlStale ? await site.load(new Set(["/"])) : recoveredSnap;
      expect(await flushedSnap.files.get("/index.html")!.text()).toContain("Child-V3");
    } finally {
      site.close();
    }
  });

  test.skipIf(skipIfNoSymlinks())(
    "registers external watch directories and keeps symlinked monorepo edits on the island fast path",
    async () => {
      const dir = makeProject("bj-hmr-sym");
      const sharedDir = makeTempDir("bj-hmr-shared");
      const bannerPath = join(sharedDir, "Banner.tsx");
      writeFileSync(bannerPath, 'export function Banner() { return <h1 data-testid="b">Shared-V1</h1>; }\n');
      symlinkSync(sharedDir, join(dir, "shared"));

      writeFileSync(
        join(dir, "App.tsx"),
        '"use client";\nimport { Banner } from "./shared/Banner";\nexport default function App() { return <div><Banner /></div>; }\n',
      );
      writeFileSync(
        join(dir, "site.tsx"),
        'import type { Site } from "bloodjet";\nimport App from "./App";\nexport default { pages: [{ path: "/", meta: { title: "Home" }, body: <App /> }] } satisfies Site;\n',
      );

      const site = devSite(dir);
      try {
        const snap0 = await site.load(new Set(["/"]));
        if (snap0.complete) await snap0.complete();

        const realSharedDir = realpathSync(sharedDir).replaceAll("\\", "/");
        expect(site.watchDirs().has(realSharedDir)).toBe(true);

        // Edit the external file and hint both symlink and realpath (matching dual discovery).
        writeFileSync(bannerPath, 'export function Banner() { return <h1 data-testid="b">Shared-V2</h1>; }\n');
        site.touch(join(dir, "shared", "Banner.tsx"));
        site.touch(bannerPath);
        const hmrSnap = await site.check(new Set(["/"]));
        expect(hmrSnap.hmr?.length).toBe(1);

        // Flushing HTML reflects the updated shared component.
        const htmlSnap = await site.load(new Set(["/"]));
        expect(await htmlSnap.files.get("/index.html")!.text()).toContain("Shared-V2");
      } finally {
        site.close();
      }
    },
  );

  test.skipIf(skipIfNoSymlinks())(
    "dev watch loop pushes HMR WebSocket update when an external symlinked dependency changes",
    async () => {
      const dir = makeProject("bj-hmr-ws-ext");
      const sharedDir = makeTempDir("bj-hmr-ws-shared");
      const bannerPath = join(sharedDir, "Banner.tsx");
      writeFileSync(bannerPath, 'export function Banner() { return <h1 data-testid="b">WS-V1</h1>; }\n');
      symlinkSync(sharedDir, join(dir, "shared"));

      writeFileSync(
        join(dir, "App.tsx"),
        '"use client";\nimport { Banner } from "./shared/Banner";\nexport default function App() { return <div><Banner /></div>; }\n',
      );
      writeFileSync(
        join(dir, "site.tsx"),
        'import type { Site } from "bloodjet";\nimport App from "./App";\nexport default { pages: [{ path: "/", meta: { title: "Home" }, body: <App /> }] } satisfies Site;\n',
      );

      using server = dev(dir, 0);
      const initialRes = await fetch(new URL("/", server.url));
      expect(initialRes.status).toBe(200);
      expect(await initialRes.text()).toContain("WS-V1");

      const wsUrl = new URL("/_bloodjet/dev.js", server.url);
      wsUrl.protocol = "ws:";
      const ws = new WebSocket(wsUrl, { headers: { Origin: server.url.origin } } as unknown as string[]);
      const messages: { id?: string; hmr?: [string, string][] }[] = [];
      let resolveHmr!: (msg: { id?: string; hmr?: [string, string][] }) => void;
      const gotHmr = new Promise<{ id?: string; hmr?: [string, string][] }>((r) => {
        resolveHmr = r;
      });
      await new Promise<void>((res, rej) => {
        ws.onopen = () => {
          ws.send(JSON.stringify({ path: "/" }));
          res();
        };
        ws.onerror = () => rej(new Error("WebSocket failed to connect"));
      });
      ws.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as { id?: string; hmr?: [string, string][] };
        messages.push(parsed);
        if (parsed.hmr?.length) resolveHmr(parsed);
      };

      // Wait for initial status message so external directory watchers are synced.
      while (!messages.length) await Bun.sleep(10);

      writeFileSync(bannerPath, 'export function Banner() { return <h1 data-testid="b">WS-V2</h1>; }\n');
      const hmrMsg = await gotHmr;
      expect(hmrMsg.hmr?.length).toBe(1);

      // Fetching the new HMR JS bundle succeeds directly, and a subsequent HTML reload reflects WS-V2.
      const jsRes = await fetch(new URL(hmrMsg.hmr![0]![1], server.url));
      expect(jsRes.status).toBe(200);
      const jsText = await jsRes.text();
      expect(jsText.length).toBeGreaterThan(0);

      const reloadedRes = await fetch(new URL("/", server.url));
      expect(await reloadedRes.text()).toContain("WS-V2");

      // Once nothing more comes from the edit, verify external watched directory never serves or reacts to unimported files.
      let msgCountBefore: number;
      do {
        msgCountBefore = messages.length;
        await Bun.sleep(300);
      } while (messages.length !== msgCountBefore);
      const secretPath = join(sharedDir, "secret.txt");
      writeFileSync(secretPath, "EXTERNAL_SECRET_DO_NOT_SERVE\n");
      await Bun.sleep(150);
      expect(messages.length).toBe(msgCountBefore);
      for (const probePath of ["/shared/secret.txt", "/secret.txt", "/../secret.txt"]) {
        const res = await fetch(new URL(probePath, server.url));
        expect(res.status === 404 || res.status === 400).toBe(true);
        expect(await res.text()).not.toContain("EXTERNAL_SECRET_DO_NOT_SERVE");
      }

      ws.close();
    },
  );

  test.skipIf(skipIfNoSymlinks())("an open page hears about an edit in a folder linked from elsewhere", async () => {
    const dir = makeProject("bj-linked-public");
    const elsewhere = makeTempDir("bj-linked-files");
    writeFileSync(join(elsewhere, "note.txt"), "one");
    symlinkSync(elsewhere, join(dir, "notes"));
    writeFileSync(
      join(dir, "site.tsx"),
      `import { readFileSync } from "node:fs";
const note = readFileSync(${JSON.stringify(join(dir, "notes/note.txt"))}, "utf8");
export default { pages: [{ path: "/", og: false, meta: { title: "Home" }, body: <p>note {note}</p> }] };`,
    );
    using server = dev(dir, 0);
    await fetch(server.url);
    const socketUrl = new URL("/_bloodjet/dev.js", server.url);
    socketUrl.protocol = "ws:";
    const socket = new WebSocket(socketUrl, { headers: { Origin: server.url.origin } } as unknown as string[]);
    const builds: string[] = [];
    const heard = (count: number) =>
      new Promise<void>((done) => {
        socket.onmessage = ({ data }) => {
          builds.push(JSON.parse(String(data)).id);
          if (builds.length >= count) done();
        };
      });
    await heard(1);
    writeFileSync(join(elsewhere, "note.txt"), "two");
    await heard(2);
    expect(builds[1]).not.toBe(builds[0]);
    expect(await (await fetch(server.url)).text()).toContain("note two");
    socket.close();
  });

  test("extractCandidates rejects malformed bare-equals arbitrary variants while keeping valid double-bracket variants", () => {
    const out = extractCandidates(
      'className="[a&=1]:block [&_a=b]:flex [&:has(a=b)]:grid [[data-side=left]_&]:cursor-w-resize [&[data-state=open]>svg]:rotate-180 bg-emerald-600"',
    );
    expect(out).not.toContain("[a&=1]:block");
    expect(out).not.toContain("[&_a=b]:flex");
    expect(out).not.toContain("[&:has(a=b)]:grid");
    expect(out).toContain("[[data-side=left]_&]:cursor-w-resize");
    expect(out).toContain("[&[data-state=open]>svg]:rotate-180");
    expect(out).toContain("bg-emerald-600");
  });

  test.skipIf(skipIfNoChromium("visible-cls"))(
    "above-the-fold visible island immediate mount produces zero layout shift while below-the-fold stays lazy",
    async () => {
      const dir = makeProject("bj-visible-cls");
      writeFileSync(
        join(dir, "Above.tsx"),
        `"use client";
import { useEffect, useState } from "preact/hooks";
export default function Above() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => { setHydrated(true); }, []);
  return <div id="above" data-h={hydrated ? "1" : "0"} style="height:80px;width:240px">Above</div>;
}
`,
      );
      writeFileSync(
        join(dir, "Below.tsx"),
        `"use client";
import { useEffect, useState } from "preact/hooks";
export default function Below() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => { setHydrated(true); }, []);
  return <div id="below" data-h={hydrated ? "1" : "0"} style="height:80px;width:240px">Below</div>;
}
`,
      );
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from "bloodjet";
import Above from "./Above";
import Below from "./Below";
export default {
  pages: [{
    path: "/",
    meta: { title: "CLS" },
    head: <script dangerouslySetInnerHTML={{ __html: 'window.__cls=0;try{new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.__cls+=e.value}).observe({type:"layout-shift",buffered:true})}catch{}' }} />,
    body: <main><Above /><div style="height:4000px" /><Below /></main>,
  }],
} satisfies Site;
`,
      );
      await publish(dir, { json: true });
      using srv = await start(dir, 0);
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
      const evalJs = async <T,>(expression: string): Promise<T> => {
        const r = (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
          result?: { value?: T };
        };
        return r.result?.value as T;
      };
      try {
        await cdp("Page.enable");
        await cdp("Page.navigate", { url: srv.url.href });
        for (let i = 0; i < 60; i++) {
          if ((await evalJs<string>('document.querySelector("#above")?.getAttribute("data-h")')) === "1") break;
          await Bun.sleep(25);
        }
        expect(await evalJs<string>('document.querySelector("#above")?.getAttribute("data-h")')).toBe("1");
        expect(await evalJs<string>('document.querySelector("#below")?.getAttribute("data-h")')).toBe("0");
        expect(await evalJs<number>("window.__cls")).toBe(0);
        await evalJs("window.scrollTo(0, 4050)");
        for (let i = 0; i < 60; i++) {
          if ((await evalJs<string>('document.querySelector("#below")?.getAttribute("data-h")')) === "1") break;
          await Bun.sleep(25);
        }
        expect(await evalJs<string>('document.querySelector("#below")?.getAttribute("data-h")')).toBe("1");
      } finally {
        ws.close();
        await chrome.close();
      }
    },
  );
});
