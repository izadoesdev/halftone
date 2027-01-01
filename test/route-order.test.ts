import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { launchChrome } from "./_chrome";
import { linkDirSync, rmSafe } from "./_platform";

function hashDir(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel = "") => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else out[r] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(root);
  return out;
}

test("routes/ production builds are 100% byte-identical across 10 consecutive builds (HTML, sitemap, llms.txt, manifest)", async () => {
  const dir = join(import.meta.dir, `.route-order-prod-${Bun.randomUUIDv7()}`);
  const nm = resolve(import.meta.dir, "../node_modules");
  try {
    mkdirSync(join(dir, "routes/blog/[slug]"), { recursive: true });
    mkdirSync(join(dir, "routes/api/ping"), { recursive: true });
    linkDirSync(nm, join(dir, "node_modules"));
    writeFileSync(join(dir, "package.json"), `{"type":"module"}`);
    writeFileSync(join(dir, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
    writeFileSync(
      join(dir, "site.tsx"),
      `export default { visitor: null, origin: "https://det.test", meta: { title: "Det", description: "Deterministic" }, sitemap: true };\n`,
    );
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `export default function L({ children }: any) { return <main>{children}</main>; }\n`,
    );
    writeFileSync(
      join(dir, "routes/page.tsx"),
      `export const meta = { title: "Home" }; export default () => <h1>Home</h1>;\n`,
    );
    for (let i = 0; i < 24; i++) {
      mkdirSync(join(dir, `routes/docs/p${i}`), { recursive: true });
      writeFileSync(
        join(dir, `routes/docs/p${i}/page.tsx`),
        `export const meta = { title: "Doc ${i}" }; export default () => <h1>Doc ${i}</h1>;\n`,
      );
    }
    writeFileSync(
      join(dir, "routes/blog/[slug]/page.tsx"),
      `export function staticParams() { return [{ slug: "zeta" }, { slug: "alpha" }, { slug: "mid" }]; }
export const meta = ({ slug }: any) => ({ title: "Post " + slug });
export default function Post(ctx: any) { return <h1>Post {ctx.params.slug}</h1>; }\n`,
    );
    writeFileSync(join(dir, "routes/api/ping/route.ts"), `export const GET = () => Response.json({ ok: true });\n`);

    let baseline: Record<string, string> | undefined;
    for (let i = 0; i < 10; i++) {
      rmSync(join(dir, "dist"), { recursive: true, force: true });
      await publish(dir);
      const hashes = hashDir(join(dir, "dist"));
      expect(hashes["sitemap.xml"]).toBeDefined();
      expect(hashes["llms.txt"]).toBeDefined();
      expect(hashes["index.html"]).toBeDefined();
      if (!baseline) baseline = hashes;
      else expect(hashes).toEqual(baseline);
    }
  } finally {
    await rmSafe(dir);
  }
}, 25000);

test("51 routes/ pages keep browser state across 20 edits plus adding and deleting a page (in-place speculationrules update)", async () => {
  const dir = join(import.meta.dir, `.route-order-browser-${Bun.randomUUIDv7()}`);
  const nm = resolve(import.meta.dir, "../node_modules");
  let srv: Awaited<ReturnType<typeof dev>> | undefined;
  let chrome: Awaited<ReturnType<typeof launchChrome>> | undefined;
  let ws: WebSocket | undefined;
  try {
    mkdirSync(join(dir, "routes/about"), { recursive: true });
    mkdirSync(join(dir, "routes/articles"), { recursive: true });
    mkdirSync(join(dir, "islands"), { recursive: true });
    linkDirSync(nm, join(dir, "node_modules"));
    writeFileSync(join(dir, "package.json"), `{"type":"module"}`);
    writeFileSync(join(dir, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
    writeFileSync(join(dir, "style.css"), "body{margin:0;padding:24px}main{min-height:2400px}");
    writeFileSync(
      join(dir, "site.tsx"),
      `export default { origin: "https://ro.test", style: "./style.css", meta: { title: "RO", description: "d" } };\n`,
    );
    writeFileSync(
      join(dir, "islands/Counter.tsx"),
      `"use client";
import { useState } from "preact/hooks";

function Counter() {
  const [n, setN] = useState(0);
  return <button type="button" data-counter="1" onClick={() => setN((v) => v + 1)}>Count:{n}</button>;
}
export const hydrate = "load"; export default Counter;\n`,
    );
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `export default function L({ children }: any) { return <main>{children}</main>; }\n`,
    );
    writeFileSync(
      join(dir, "routes/page.tsx"),
      `export const meta = { title: "Home" }; export default () => <h1>Home</h1>;\n`,
    );
    writeFileSync(
      join(dir, "routes/about/page.tsx"),
      `export const meta = { title: "About" }; export default () => <h1>About</h1>;\n`,
    );
    writeFileSync(
      join(dir, "routes/articles/page.tsx"),
      `export const meta = { title: "Articles" }; export default () => <h1>Articles</h1>;\n`,
    );
    for (let t = 0; t < 8; t++) {
      mkdirSync(join(dir, `routes/tags/t${t}`), { recursive: true });
      writeFileSync(
        join(dir, `routes/tags/t${t}/page.tsx`),
        `export const meta = { title: "T${t}" }; export default () => <h1>T${t}</h1>;\n`,
      );
    }
    const artSrc = (i: number, rev: number) => `import Counter from "../../../islands/Counter";
export const meta = { title: "A${i} rev-${rev}" };
export default function A${i}() {
  return <article><h1 data-h="1">A${i} rev-${rev}</h1><input data-in="1" /><Counter /><div style="height:2000px">s</div></article>;
}\n`;
    for (let i = 0; i < 40; i++) {
      mkdirSync(join(dir, `routes/articles/a${i}`), { recursive: true });
      writeFileSync(join(dir, `routes/articles/a${i}/page.tsx`), artSrc(i, 0));
    }

    srv = await dev(dir, 0, { logBuilds: false });
    const base = `http://127.0.0.1:${srv.port}`;
    chrome = await launchChrome();
    const sock = (ws = new WebSocket(await chrome.firstPageWsUrl()));
    await new Promise<void>((res, rej) => {
      sock.onopen = () => res();
      sock.onerror = (e) => rej(e);
    });
    let cdpSeq = 0;
    const inflight = new Map<number, { res: (v: any) => void; rej: (e: any) => void }>();
    sock.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && inflight.has(msg.id)) {
        const p = inflight.get(msg.id)!;
        inflight.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message));
        else p.res(msg.result);
      }
    };
    const send = (method: string, params: Record<string, any> = {}) =>
      new Promise<any>((res, rej) => {
        const id = ++cdpSeq;
        inflight.set(id, { res, rej });
        sock.send(JSON.stringify({ id, method, params }));
      });
    await send("Page.enable");
    await send("Runtime.enable");
    const evalJs = async <T = any>(expression: string): Promise<T> => {
      const r = (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as any;
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? "eval error");
      return r.result?.value as T;
    };
    const waitJs = async (expression: string, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await evalJs<boolean>(expression)) return;
        await Bun.sleep(15);
      }
      throw new Error(`Timed out waiting for: ${expression}`);
    };

    await send("Page.navigate", { url: `${base}/articles/a0/` });
    await waitJs(`document.readyState === "complete" && !!document.querySelector('[data-counter="1"]')`);
    await waitJs(
      `(() => { const b = document.querySelector('[data-counter="1"]'); if (b && b.textContent === "Count:0") b.click(); return b?.textContent !== "Count:0"; })()`,
    );
    await Bun.sleep(30);
    const wantCount = await evalJs<string>(`document.querySelector('[data-counter="1"]')?.textContent ?? ""`);
    expect(Number(wantCount.split(":")[1])).toBeGreaterThanOrEqual(1);
    await evalJs(`
      window.__ro_marker = "kept";
      document.querySelector('[data-in="1"]').value = "typed-ok";
      window.scrollTo(0, 1200);
    `);
    await waitJs(`Math.abs(window.scrollY - 1200) < 5`);
    await Bun.sleep(200);

    const checkState = async () => {
      const st = await evalJs<{ marker: string; val: string; count: string; y: number }>(`({
        marker: window.__ro_marker ?? "",
        val: document.querySelector('[data-in="1"]')?.value ?? "",
        count: document.querySelector('[data-counter="1"]')?.textContent ?? "",
        y: window.scrollY,
      })`);
      expect(st.marker).toBe("kept");
      expect(st.val).toBe("typed-ok");
      expect(st.count).toBe(wantCount);
      expect(Math.abs(st.y - 1200)).toBeLessThan(5);
    };

    for (let rev = 1; rev <= 20; rev++) {
      writeFileSync(join(dir, "routes/articles/a0/page.tsx"), artSrc(0, rev));
      await waitJs(`document.querySelector('[data-h="1"]')?.textContent === "A0 rev-${rev}"`);
      await checkState();
    }

    // With an endpoint among them the rules name where the pages are, and never the endpoint.
    mkdirSync(join(dir, "routes/added"), { recursive: true });
    writeFileSync(join(dir, "routes/added/route.ts"), `export const GET = () => new Response("ok");\n`);
    await waitJs(
      `(document.querySelector('script[type="speculationrules"]')?.textContent ?? "").includes("/articles{")`,
    );
    await checkState();

    rmSync(join(dir, "routes/added"), { recursive: true, force: true });
    await waitJs(
      `!(document.querySelector('script[type="speculationrules"]')?.textContent ?? "").includes("/articles{")`,
    );
    await checkState();
  } finally {
    try {
      ws?.close();
    } catch {}
    await chrome?.close();
    await srv?.stop(true);
    await rmSafe(dir);
  }
}, 45000);
