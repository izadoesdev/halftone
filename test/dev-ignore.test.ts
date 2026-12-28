import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inputChanges, isIgnoredDevPath } from "../src/dev";
import { dev } from "../src/dev-server";
import { rmSafe } from "./_platform";

const dirs: string[] = [];
const makeDir = (prefix: string) => {
  const d = mkdtempSync(join(process.cwd(), "test", prefix));
  dirs.push(d);
  return d;
};

let chromeProc: ReturnType<typeof Bun.spawn> | undefined;
let chromeHttpBase = "";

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
  ];
  for (const bin of candidates) {
    if (bin && existsSync(bin)) return bin;
  }
  throw new Error("Could not find Chrome/Chromium binary");
}

async function getChromeBase(): Promise<string> {
  if (chromeHttpBase) return chromeHttpBase;
  const profile = mkdtempSync(join(tmpdir(), "bj-devign-chrome-"));
  dirs.push(profile);
  chromeProc = Bun.spawn(
    [
      findChrome(),
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const reader = (chromeProc.stderr as ReadableStream<Uint8Array>).getReader();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Chromium exited early: " + buf);
    buf += new TextDecoder().decode(value);
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) {
      chromeHttpBase = m[1]!.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*/, "");
      void (async () => {
        try {
          while (!(await reader.read()).done) {}
        } catch {}
      })();
      return chromeHttpBase;
    }
  }
}

async function openTab(url: string) {
  const base = await getChromeBase();
  const target: any = await (await fetch(`${base}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = rej;
  });
  let seq = 1;
  const pending = new Map<number, (v: any) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res, rej) => {
      const id = seq++;
      pending.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Page.enable");
  await send("Runtime.enable");
  const evalJs = async <T = any>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? "Eval failed");
    return r.result?.value as T;
  };
  const waitFor = async (fn: () => Promise<boolean>, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return;
      await Bun.sleep(40);
    }
    throw new Error("Timed out waiting for tab condition");
  };
  await send("Page.navigate", { url });
  await waitFor(async () => (await evalJs<string>("document.readyState")) === "complete");
  const close = async () => {
    ws.close();
    await fetch(`${base}/json/close/${target.id}`).catch(() => {});
  };
  return { evalJs, waitFor, close };
}

afterAll(async () => {
  if (chromeProc) {
    try {
      chromeProc.kill("SIGKILL");
    } catch {}
  }
  while (dirs.length) await rmSafe(dirs.pop()!);
});

describe("Shared dev file-watch ignore rule", () => {
  test("isIgnoredDevPath ignores DB files, sidecars, and .uploads/ without ever ignoring real source files", () => {
    const ignored = [
      "app.sqlite",
      "app.sqlite3",
      "app.db",
      "app.db3",
      "APP.SQLITE",
      "data/catalog.sqlite-wal",
      "data/catalog.sqlite-shm",
      "data/catalog.sqlite-journal",
      "data/catalog.db-wal",
      "data/catalog.db-shm",
      "data/catalog.db-journal",
      "data/sessions-wal",
      "data/sessions-shm",
      "data/sessions-journal",
      ".uploads",
      ".uploads/photo.png",
      ".uploads/nested/tmp.bin",
      "data/.uploads/file.jpg",
      "dist",
      "dist/index.html",
      ".bloodjet/routes.d.ts",
      ".bloodjet-cache/img.webp",
      "bloodjet-env.d.ts",
      ".vercel/output/config.json",
      ".git/HEAD",
      "node_modules/pkg/index.js",
      ".DS_Store",
      "sub/.DS_Store",
    ];
    for (const p of ignored) {
      expect(isIgnoredDevPath(p)).toBe(true);
    }
    expect(isIgnoredDevPath("out/index.html", "out")).toBe(true);
    expect(isIgnoredDevPath("build/out/a.js", "./build/out/")).toBe(true);

    // Real source files must NEVER be ignored
    const sources = [
      "db.ts",
      "src/db.tsx",
      "lib/sqlite.ts",
      "lib/sqlite3.js",
      "app.sqlite.ts",
      "seed.db.js",
      "schema.db.sql",
      "my-wal.ts",
      "shm-helper.ts",
      "my-journal.md",
      "posts/travel-journal/index.md",
      "routes/db/index.tsx",
      "routes/uploads/page.tsx",
      "api/uploads.ts",
      "public/uploads/logo.png",
      "src/dist/helper.ts",
      "dist.ts",
      "my.db/index.ts",
    ];
    for (const p of sources) {
      expect(isIgnoredDevPath(p)).toBe(false);
    }
    // A directory whose name happens to end in -journal or .db is NOT ignored as a dir
    expect(isIgnoredDevPath("posts/travel-journal", "dist", true)).toBe(false);
    expect(isIgnoredDevPath("my.db", "dist", true)).toBe(false);

    // Imported .db files (and their WAL sidecars) are NOT silently ignored
    const isImp = (rel: string) => rel === "seed.db" || rel === "data/ref.sqlite";
    expect(isIgnoredDevPath("seed.db", "dist", false, isImp)).toBe(false);
    expect(isIgnoredDevPath("seed.db-wal", "dist", false, isImp)).toBe(false);
    expect(isIgnoredDevPath("data/ref.sqlite", "dist", false, isImp)).toBe(false);
    expect(isIgnoredDevPath("runtime.db", "dist", false, isImp)).toBe(true);
  });

  test("inputChanges ignores DB files, sidecars, .uploads/, and tracked directory touch hints", () => {
    const root = makeDir(".site-ign-unit-");
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(join(root, "lib.ts"), "export const a = 1;");
    const poll = inputChanges(root);
    poll(); // initial baseline

    writeFileSync(join(root, "app.sqlite"), "x");
    writeFileSync(join(root, "app.sqlite-wal"), "w");
    writeFileSync(join(root, "app.sqlite-shm"), "s");
    writeFileSync(join(root, "data/sub.db"), "x");
    writeFileSync(join(root, "data/sub.db-journal"), "j");
    mkdirSync(join(root, ".uploads/tmp"), { recursive: true });
    writeFileSync(join(root, ".uploads/tmp/a.png"), "png");
    // Simulate OS fs.watch emitting parent dir & ignored file hints
    poll.touch(join(root, "data"));
    poll.touch(join(root, "app.sqlite-wal"));
    poll.touch(join(root, ".uploads/tmp/a.png"));
    expect([...poll()]).toEqual([]);

    // Real source files in same folders ARE detected
    writeFileSync(join(root, "data/db.ts"), "export const b = 2;");
    const changes = [...poll()].map((p) => p.slice(root.length));
    expect(changes).toContain("/data/db.ts");
  });

  test("real Chromium dev server: SQLite WAL and .uploads/ writes cause 0 rebuilds & 0 tab reloads; db.ts edit DOES rebuild", async () => {
    const root = makeDir(".site-dev-ign-");
    const indexMod = join(import.meta.dir, "../src/index.tsx");
    mkdirSync(join(root, "lib"), { recursive: true });
    mkdirSync(join(root, "data"), { recursive: true });

    writeFileSync(join(root, "lib/db.ts"), `export const LABEL = "label-v1";\n`);
    writeFileSync(
      join(root, "site.tsx"),
      `import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redirect, type Site } from ${JSON.stringify(indexMod)};
import { LABEL } from "./lib/db";

const root = ${JSON.stringify(root)};
function openDb(name: string) {
  const db = new Database(join(root, name), { create: true });
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, note TEXT)");
  return db;
}

export default {
  meta: { title: "Dev Ignore E2E" },
  pages: [
    {
      path: "/",
      body: null,
      render() {
        const db = openDb("app.sqlite");
        const count = (db.query("SELECT COUNT(*) AS c FROM hits").get() as { c: number }).c;
        db.close();
        return (
          <main>
            <h1 id="label">{LABEL}</h1>
            <p id="count">hits:{count}</p>
          </main>
        );
      },
      async action(req: Request) {
        const form = await req.formData();
        const note = String(form.get("note") ?? "x");
        const db1 = openDb("app.sqlite");
        db1.query("INSERT INTO hits (note) VALUES (?)").run(note);
        db1.close();
        const db2 = openDb("data/nested.db");
        db2.query("INSERT INTO hits (note) VALUES (?)").run(note);
        db2.close();
        mkdirSync(join(root, ".uploads/nested"), { recursive: true });
        writeFileSync(join(root, ".uploads/nested/up.png"), note);
        return redirect("/");
      },
    },
  ],
} satisfies Site;
`,
    );

    const server = dev(root, 0);
    const tab = await openTab(`${server.url.origin}/`);
    try {
      expect(await tab.evalJs<string>("document.getElementById('label').textContent")).toBe("label-v1");
      // Wait for dev reload WebSocket to attach & stabilize, record build ID & stamp tab marker
      await Bun.sleep(250);
      const buildBefore = (await fetch(`${server.url.origin}/`)).headers.get("server-timing");
      expect(buildBefore).toBeTruthy();
      await tab.evalJs(`window.__tabMarker = "must-not-reload"`);

      // Trigger 3 real SQLite WAL writes (root + data/nested.db) + .uploads/ writes
      for (let i = 1; i <= 3; i++) {
        const body = new URLSearchParams({ note: `write-${i}` });
        const r = await fetch(`${server.url.origin}/`, {
          method: "POST",
          headers: { origin: server.url.origin, "content-type": "application/x-www-form-urlencoded" },
          body,
          redirect: "manual",
        });
        expect(r.status).toBe(303);
      }
      // Also write explicit -journal sidecar in data/
      writeFileSync(join(root, "data/nested.db-journal"), "journal-bytes");
      writeFileSync(join(root, "app.sqlite-shm"), "shm-bytes");

      // Wait past the 1-second dev poll interval + fs.watch debounce
      await Bun.sleep(1500);

      // Tab MUST NOT have reloaded or been patched by a spurious build!
      expect(await tab.evalJs<string>("window.__tabMarker")).toBe("must-not-reload");
      expect(await tab.evalJs<string>("document.getElementById('label').textContent")).toBe("label-v1");
      // Confirm DB actually persisted all 3 rows AND zero rebuilds occurred (identical build ID!)
      const freshRes = await fetch(`${server.url.origin}/`);
      expect(freshRes.headers.get("server-timing")).toBe(buildBefore);
      expect(await freshRes.text()).toContain("hits:3");

      // Now edit real source file lib/db.ts -> MUST trigger rebuild and update browser tab!
      writeFileSync(join(root, "lib/db.ts"), `export const LABEL = "label-v2";\n`);
      await tab.waitFor(
        async () => (await tab.evalJs<string>("document.getElementById('label')?.textContent")) === "label-v2",
      );
    } finally {
      await tab.close();
      await server.stop(true);
    }
  }, 30_000);

  test("real Chromium dev server: editing a .db file imported by the app (site.tsx or api/) triggers rebuild, not silent staleness", async () => {
    const root = makeDir(".site-dev-impdb-");
    const indexMod = join(import.meta.dir, "../src/index.tsx");
    mkdirSync(join(root, "api"), { recursive: true });

    const seedPath = join(root, "seed.db");
    const apiSeedPath = join(root, "api-seed.db");
    const initDb = (p: string, val: string) => {
      const d = new Database(p, { create: true });
      d.exec(`CREATE TABLE IF NOT EXISTS kv (v TEXT); DELETE FROM kv; INSERT INTO kv VALUES ('${val}');`);
      d.close();
    };
    initDb(seedPath, "seed-v1");
    initDb(apiSeedPath, "api-v1");

    writeFileSync(
      join(root, "site.tsx"),
      `import seed from "./seed.db" with { type: "sqlite" };
import type { Site } from ${JSON.stringify(indexMod)};

const row = seed.query("SELECT v FROM kv").get() as { v: string };
export default {
  meta: { title: "Imported DB" },
  pages: [{ path: "/", body: <main><h1 id="seed">{row.v}</h1></main> }],
} satisfies Site;
`,
    );
    writeFileSync(
      join(root, "api/seed.ts"),
      `import apiSeed from "../api-seed.db" with { type: "sqlite" };
export function GET() {
  const row = apiSeed.query("SELECT v FROM kv").get() as { v: string };
  return Response.json(row);
}
`,
    );

    const server = dev(root, 0);
    const tab = await openTab(`${server.url.origin}/`);
    try {
      expect(await tab.evalJs<string>("document.getElementById('seed').textContent")).toBe("seed-v1");
      expect(await (await fetch(`${server.url.origin}/api/seed`)).json()).toEqual({ v: "api-v1" });
      await Bun.sleep(250);

      // Update imported site.tsx seed.db -> dev MUST detect it and update Chromium!
      initDb(seedPath, "seed-v2");
      await tab.waitFor(
        async () => (await tab.evalJs<string>("document.getElementById('seed')?.textContent")) === "seed-v2",
      );

      // Update imported api/seed.ts api-seed.db -> dev MUST detect it and serve updated JSON!
      initDb(apiSeedPath, "api-v2");
      await tab.waitFor(async () => {
        const res = (await (await fetch(`${server.url.origin}/api/seed`)).json()) as { v: string };
        return res.v === "api-v2";
      });
    } finally {
      await tab.close();
      await server.stop(true);
    }
  }, 30_000);
});
