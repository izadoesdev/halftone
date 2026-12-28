import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { publish } from "../src/build";
import { start } from "../src/serve";
import { CHROMIUM_BIN, linkDirSync, rmSafe, skipIfNoChromium, skipIfNoSymlinks } from "./_platform";

async function makePng(r: number, g: number, b: number) {
  return new Uint8Array(
    await sharp({ create: { width: 8, height: 8, channels: 4, background: { r, g, b, alpha: 1 } } })
      .png()
      .toBuffer(),
  );
}

async function readDist(distDir: string) {
  const entries = [...new Bun.Glob("**/*").scanSync({ cwd: distDir, dot: true, onlyFiles: true })]
    .map((p) => p.replaceAll("\\", "/"))
    .sort();
  const out = new Map<string, Uint8Array>();
  for (const rel of entries) out.set(rel, new Uint8Array(await Bun.file(resolve(distDir, rel)).arrayBuffer()));
  return out;
}

async function writeFixture(dir: string, img: Uint8Array) {
  mkdirSync(dir, { recursive: true });
  await Promise.all([
    Bun.write(resolve(dir, "styles.css"), "body { color: #222; background: #fafafa; }\n"),
    Bun.write(resolve(dir, "pixel.png"), img),
    Bun.write(
      resolve(dir, "counter.tsx"),
      `import { useState } from "preact/hooks";
import { island } from "bloodjet";
export default island(import.meta, function Counter({ start }: { start: number }) {
  const [n, setN] = useState(start);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
});
`,
    ),
    Bun.write(
      resolve(dir, "toggle.tsx"),
      `import { useState } from "preact/hooks";
import { island } from "bloodjet";
export default island(import.meta, function Toggle({ label }: { label: string }) {
  const [on, setOn] = useState(false);
  return <button onClick={() => setOn(!on)}>{label}:{on ? "1" : "0"}</button>;
});
`,
    ),
    Bun.write(
      resolve(dir, "site.tsx"),
      `import { Image, type Site } from "bloodjet";
import Counter from "./counter";
import Toggle from "./toggle";
export default {
  navigation: true,
  style: "styles.css",
  inlineStyles: false,
  pages: [
    {
      path: "/",
      meta: { title: "Home" },
      body: <main><h1>Hi</h1><Counter start={3} /><Toggle label="a" /><Image src="./pixel.png" alt="dot" width={8} height={8} /></main>,
    },
    { path: "/live", meta: { title: "Live" }, render: () => <main><Counter start={7} /></main> },
  ],
} satisfies Site;
`,
    ),
  ]);
}

test.skipIf(skipIfNoSymlinks("symlinked site root"))("a symlinked site root keeps its late islands", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "bj-link-")));
  const dir = join(base, "site");
  const repo = resolve(import.meta.dir, "..");
  try {
    await writeFixture(dir, await makePng(20, 120, 220));
    mkdirSync(join(dir, "node_modules"));
    for (const name of ["preact", "sharp"])
      linkDirSync(realpathSync(join(repo, "node_modules", name)), join(dir, "node_modules", name));
    linkDirSync(repo, join(dir, "node_modules/bloodjet"));
    await Bun.write(join(dir, "tsconfig.json"), '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
    linkDirSync(dir, join(base, "link"));
    await publish(join(base, "link"), { json: true });
    const { islands } = await Bun.file(join(dir, "dist/.bloodjet")).json();
    expect(Object.keys(islands ?? {})).toHaveLength(2);
  } finally {
    await rmSafe(base);
  }
});

test("page with both normal and late island downloads one runtime chunk and starts both", async () => {
  const dir = resolve(import.meta.dir, `.shared-combo-${Bun.randomUUIDv7()}`);
  const userDataDir = resolve(tmpdir(), `bj-shared-chrome-${Bun.randomUUIDv7()}`);
  try {
    mkdirSync(dir, { recursive: true });
    await Promise.all([
      Bun.write(
        resolve(dir, "normal.tsx"),
        `import { useState } from "preact/hooks";
import { island } from "bloodjet";
export default island(import.meta, function Normal({ start }: { start: number }) {
  const [n, setN] = useState(start);
  return <button id="normal-btn" type="button" onClick={() => setN(n + 1)}>normal:{n}</button>;
}, "visible");
`,
      ),
      Bun.write(
        resolve(dir, "late.tsx"),
        `import { useState } from "preact/hooks";
import { island } from "bloodjet";
export default island(import.meta, function Late({ start }: { start: number }) {
  const [n, setN] = useState(start);
  return <button id="late-btn" type="button" onClick={() => setN(n + 1)}>late:{n}</button>;
});
`,
      ),
      Bun.write(
        resolve(dir, "site.tsx"),
        `import { Personal, type Site } from "bloodjet";
import Normal from "./normal";
import Late from "./late";
export default {
  pages: [
    {
      path: "/",
      meta: { title: "Combo" },
      body: <main><Normal start={1} /><Personal fallback={<i>loading</i>}>{() => <Late start={10} />}</Personal></main>,
    },
  ],
} satisfies Site;
`,
      ),
    ]);
    await publish(dir, { json: true });
    const dist = await readDist(resolve(dir, "dist"));
    const runtimes = [...dist.entries()].filter(
      ([k, v]) => k.startsWith("_bloodjet/") && k.endsWith(".js") && v.byteLength > 8_000,
    );
    expect(runtimes).toHaveLength(1);
    const runtimeUrl = "/" + runtimes[0]![0];

    using srv = await start(dir, 0);
    const html = await (await fetch(srv.url)).text();
    const scripts = [...html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const s of scripts) expect(await (await fetch(new URL(s, srv.url))).text()).toContain(runtimeUrl);

    if (!skipIfNoChromium("normal+late single runtime check")) {
      const proc = Bun.spawn(
        [
          CHROMIUM_BIN!,
          "--headless=new",
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          `--user-data-dir=${userDataDir}`,
          "--remote-debugging-port=0",
          "about:blank",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      try {
        const reader = proc.stderr.getReader();
        let buf = "",
          wsUrl = "";
        while (!wsUrl) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += new TextDecoder().decode(value);
          wsUrl = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)?.[1] ?? "";
        }
        reader.releaseLock();
        const tab = (await (
          await fetch(`http://127.0.0.1:${new URL(wsUrl).port}/json/new?about:blank`, { method: "PUT" })
        ).json()) as { webSocketDebuggerUrl: string };
        const ws = new WebSocket(tab.webSocketDebuggerUrl);
        await new Promise<void>((res, rej) => ((ws.onopen = () => res()), (ws.onerror = rej)));
        let nextId = 1;
        const pending = new Map<number, { res: (v: Record<string, unknown>) => void; rej: (e: Error) => void }>();
        const errors: string[] = [];
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
          } else if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails?.text || "err");
        };
        const send = (method: string, params?: Record<string, unknown>) =>
          new Promise<Record<string, unknown>>((res, rej) => {
            const id = nextId++;
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        const evalJs = async <T>(expression: string) =>
          (
            (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result as {
              value: T;
            }
          ).value;
        await send("Page.enable");
        await send("Runtime.enable");
        await send("Page.navigate", { url: srv.url.href });
        for (let i = 0; i < 40; i++) {
          if (
            await evalJs<boolean>(
              `!!document.getElementById("normal-btn")?.__e && !!document.getElementById("late-btn")?.__e`,
            )
          )
            break;
          await Bun.sleep(50);
        }
        await evalJs(`document.getElementById("normal-btn").click(); document.getElementById("late-btn").click();`);
        await Bun.sleep(80);
        expect(await evalJs<string>(`document.getElementById("normal-btn").textContent`)).toBe("normal:2");
        expect(await evalJs<string>(`document.getElementById("late-btn").textContent`)).toBe("late:11");
        const loaded = await evalJs<string[]>(
          `performance.getEntriesByType("resource").map(e => new URL(e.name).pathname).filter(p => p.startsWith("/_bloodjet/") && p.endsWith(".js"))`,
        );
        expect(loaded.filter((p) => (dist.get(p.slice(1))?.byteLength ?? 0) > 8_000)).toEqual([runtimeUrl]);
        expect(errors).toEqual([]);
        ws.close();
      } finally {
        proc.kill();
        await proc.exited;
      }
    }
  } finally {
    await Promise.all([rmSafe(dir), rmSafe(userDataDir)]);
  }
});
