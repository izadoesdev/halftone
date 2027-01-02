import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { freePort, waitUntilReady } from "./security/helpers";
import { publish } from "../src/build/build";
import { isDraining, onShutdown } from "../src/server/public-server";
import { start } from "../src/server/serve";
import { rmSafe, skipIfNoUnixSignals } from "./_platform";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.shutdown-" + Bun.randomUUIDv7();
});
afterEach(() => rmSafe(root));

async function waitForUrl(proc: Bun.Subprocess<"ignore", "pipe", "pipe">): Promise<string> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`Server exited early. stdout=${buf}`);
    buf += dec.decode(value);
    const m = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
    if (m) {
      reader.releaseLock();
      return m[0];
    }
  }
}

async function openExternalStream(url: string) {
  // Real external client (curl -N) so in-process fetch readers cannot mask open-socket hangs
  const curl = Bun.spawn(["curl", "-sN", url], { stdout: "pipe", stderr: "pipe" });
  const reader = curl.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return { curl, firstChunk: new TextDecoder().decode(value) };
}

test.skipIf(skipIfNoUnixSignals("SIGTERM drain"))(
  "SIGTERM with open external curl -N SSE stream drains up to shutdownTimeoutMs, force-closes, runs after() + LIFO hooks, and exits 0",
  async () => {
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
    import { onShutdown } from "bloodjet/server";
    onShutdown(async () => {
      const prev = await Bun.file("${root}/order.txt").text().catch(() => "");
      await Bun.write("${root}/order.txt", prev + "hook-1\\n");
    });
    onShutdown(async () => {
      const prev = await Bun.file("${root}/order.txt").text().catch(() => "");
      await Bun.write("${root}/order.txt", prev + "hook-2\\n");
    });
    export default {
      pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }],
      async onShutdown() {
        const prev = await Bun.file("${root}/order.txt").text().catch(() => "");
        await Bun.write("${root}/order.txt", prev + "site-hook\\n");
      },
    } satisfies Site;`,
    );
    await write(
      "api/stream.ts",
      `export function GET() {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode("data: hello\\n\\n"));
          const t = setInterval(() => { try { c.enqueue(enc.encode(": ping\\n\\n")); } catch { clearInterval(t); } }, 500);
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    }`,
    );
    await write(
      "api/readyz.ts",
      `import { isDraining } from "bloodjet/server";
    export function GET() {
      return new Response(isDraining() ? "draining" : "ok", { status: isDraining() ? 503 : 200 });
    }`,
    );
    await write(
      "api/item.ts",
      `import { onShutdown } from "bloodjet/server";
    const closeDatabase = async () => {
      const prev = await Bun.file("${root}/order.txt").text().catch(() => "");
      await Bun.write("${root}/order.txt", prev + "opened-by-a-request\\n");
    };
    export function GET() {
      onShutdown(closeDatabase);
      return new Response("item");
    }`,
    );
    await write(
      "api/leak.ts",
      `import { onShutdown } from "bloodjet/server";
    export function GET() {
      onShutdown(() => {});
      return new Response("leak");
    }`,
    );
    await publish(root);

    const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--port", "0"], {
      env: { ...process.env, SHUTDOWN_TIMEOUT_MS: "400" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const base = await waitForUrl(proc);
    expect((await fetch(base + "/api/readyz")).status).toBe(200);
    for (let i = 0; i < 150; i++) expect(await (await fetch(base + "/api/item")).text()).toBe("item");
    for (let i = 0; i < 250; i++) await fetch(base + "/api/leak");

    const { curl, firstChunk } = await openExternalStream(base + "/api/stream");
    expect(firstChunk).toContain("data: hello");

    const t0 = performance.now();
    proc.kill("SIGTERM");
    const code = await proc.exited;
    const elapsed = performance.now() - t0;
    await curl.exited;

    expect(code).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(3000);
    expect((await Bun.file(root + "/order.txt").text()).trim().split("\n")).toEqual([
      "opened-by-a-request",
      "hook-2",
      "hook-1",
      "site-hook",
    ]);
    const warnings = (await Bun.readableStreamToText(proc.stderr)).match(/onShutdown\(\) holds/g);
    expect(warnings).toHaveLength(1);
  },
  25_000,
);

test.skipIf(skipIfNoUnixSignals("SIGTERM with after()"))(
  "SIGTERM waits for after() as long as SHUTDOWN_TIMEOUT_MS says, then logs how many functions it cut off",
  async () => {
    await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] };');
    await write(
      "api/work.ts",
      `import { after } from "bloodjet/server";
    export function GET() {
      after(async () => { await Bun.sleep(5500); await Bun.write("${root}/finished.txt", "yes"); });
      after(() => Bun.sleep(60_000));
      after(() => Bun.sleep(60_000));
      after(() => {});
      return new Response("accepted");
    }`,
    );
    await publish(root);
    const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--port", "0"], {
      env: { ...process.env, SHUTDOWN_TIMEOUT_MS: "7000" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const base = await waitForUrl(proc);
    expect(await (await fetch(base + "/api/work")).text()).toBe("accepted");
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
    expect(await Bun.file(root + "/finished.txt").exists()).toBe(true);
    const log = await Bun.readableStreamToText(proc.stderr);
    expect(log).toContain("2 after() function(s) had not finished");
    expect(log).toContain("SHUTDOWN_TIMEOUT_MS");
  },
  25_000,
);

test.skipIf(skipIfNoUnixSignals("SIGTERM with visitors who left"))(
  "SIGTERM waits for an action, a handler and their after() when the visitor has left, and logs what it cut off",
  async () => {
    const work = (name: string) => `
      await Bun.write("${root}/${name}-began", "");
      after(() => Bun.write("${root}/${name}-after", ""));
      await Bun.sleep(1500);
      await Bun.write("${root}/${name}-done", "");`;
    await write(
      "site.tsx",
      `import { after } from "bloodjet/server";
      export default { visitor: null, pages: [
        { path: "/", render: () => <h1>H</h1>, action: async () => { ${work("action")} return { ok: true }; } },
        { path: "/slow/", render: async () => { ${work("page")} return <h1>Slow</h1>; } },
      ] };`,
    );
    await write(
      "api/work.ts",
      `import { after } from "bloodjet/server";\nexport async function PUT() { ${work("handler")} return new Response("ok"); }`,
    );
    await write(
      "api/stuck.ts",
      `export async function GET() { await Bun.write("${root}/stuck-began", ""); await new Promise(() => {}); }`,
    );
    await publish(root);
    const stopWith = async (paths: Record<string, [string, RequestInit]>) => {
      const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--port", "0"], {
        env: { ...process.env, SHUTDOWN_TIMEOUT_MS: "3000" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const base = await waitForUrl(proc);
      const left = new AbortController();
      for (const [name, [path, init]] of Object.entries(paths)) {
        const headers = { Origin: base, "Sec-Fetch-Site": "same-origin" };
        fetch(base + path, { ...init, headers, signal: left.signal }).catch(() => {});
        while (!existsSync(`${root}/${name}-began`)) await Bun.sleep(5);
      }
      left.abort();
      await Bun.sleep(50);
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(0);
      return Bun.readableStreamToText(proc.stderr);
    };
    const log = await stopWith({
      action: ["/", { method: "POST", body: new URLSearchParams({ a: "1" }) }],
      page: ["/slow/", {}],
      handler: ["/api/work", { method: "PUT" }],
    });
    for (const name of ["action", "page", "handler"])
      for (const step of ["done", "after"]) expect(existsSync(`${root}/${name}-${step}`), `${name} ${step}`).toBeTrue();
    expect(log).not.toContain("had not finished");
    expect(await stopWith({ stuck: ["/api/stuck", {}] })).toContain("1 request(s) had not finished 3 s after");
  },
  25_000,
);

test.skipIf(skipIfNoUnixSignals("SIGINT double-signal"))(
  "second Ctrl+C (SIGINT) exits immediately even during drain, and dev Ctrl+C stays instant",
  async () => {
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
    export default {
      pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }],
    } satisfies Site;`,
    );
    await write(
      "api/stream.ts",
      `export function GET() {
      const enc = new TextEncoder();
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("data: open\\n\\n")); } }), {
        headers: { "Content-Type": "text/event-stream" },
      });
    }`,
    );
    await publish(root);

    // 1. Production start: 1st SIGINT starts 10s drain against curl -N; 2nd SIGINT exits at once!
    const prod = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--port", "0"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const base = await waitForUrl(prod);
    const { curl } = await openExternalStream(base + "/api/stream");

    const t0 = performance.now();
    prod.kill("SIGINT");
    await Bun.sleep(100);
    prod.kill("SIGINT");
    const code = await prod.exited;
    const elapsed = performance.now() - t0;
    curl.kill();
    expect(code).toBe(130);
    expect(elapsed).toBeLessThan(1500);

    // 2. Dev server: single SIGINT exits instantly even with open stream
    const devProc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "dev", root, "--port", "0"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const devBase = await waitForUrl(devProc);
    const { curl: devCurl } = await openExternalStream(devBase + "/api/stream");
    const td0 = performance.now();
    devProc.kill("SIGINT");
    await devProc.exited;
    const devElapsed = performance.now() - td0;
    devCurl.kill();
    expect(devElapsed).toBeLessThan(1500);
  },
  25_000,
);

test("server.stop() followed by server.stop(true) escalates immediately and runs hooks once; two servers stay isolated and the last one closes what both use", async () => {
  const rootA = root + "/a";
  const rootB = root + "/b";
  for (const r of [rootA, rootB]) {
    await Bun.write(
      r + "/site.tsx",
      `import type { Site } from "bloodjet";
      export default { pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] } satisfies Site;`,
    );
    await Bun.write(
      r + "/api/stream.ts",
      `export function GET() {
        const enc = new TextEncoder();
        return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("data: open\\n\\n")); } }), {
          headers: { "Content-Type": "text/event-stream" },
        });
      }`,
    );
    await publish(r);
  }

  const s1 = await start(rootA, 0);
  const s2 = await start(rootB, 0);
  const ran: string[] = [];
  onShutdown(() => {
    ran.push("s1-a");
  }, s1);
  onShutdown(() => {
    ran.push("s1-b");
  }, s1);
  onShutdown(() => {
    ran.push("s2-a");
  }, s2);
  onShutdown(() => {
    ran.push("used by both");
  });

  expect(isDraining(s1)).toBe(false);
  expect(isDraining(s2)).toBe(false);

  const { curl } = await openExternalStream(s1.url.origin + "/api/stream");
  const t0 = performance.now();
  // Start graceful stop (10s timeout), then escalate with stop(true) after 80ms
  const pGrace = s1.stop(false);
  expect(isDraining(s1)).toBe(true);
  expect(isDraining(s2)).toBe(false);
  await Bun.sleep(80);
  const pForce = s1.stop(true);
  await Promise.all([pGrace, pForce]);
  const elapsed = performance.now() - t0;
  await curl.exited;

  expect(elapsed).toBeLessThan(1500);
  expect(ran).toEqual(["s1-b", "s1-a"]);
  // Server 2 is still alive and serving, and its hook has NOT run!
  expect(isDraining(s2)).toBe(false);
  expect((await fetch(s2.url.origin + "/")).status).toBe(200);

  await s2.stop(true);
  expect(isDraining(s2)).toBe(true);
  expect(ran).toEqual(["s1-b", "s1-a", "used by both", "s2-a"]);
});

test.skipIf(skipIfNoUnixSignals("WORKERS SIGTERM drain"))(
  "WORKERS=2 drains boundedly with open external stream, runs hooks in each worker, and exits 0 on SIGTERM",
  async () => {
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
    import { appendFileSync } from "node:fs";
    export default {
      pages: [{ path: "/", meta: { title: "W" }, body: <h1>W</h1> }],
      onShutdown() {
        appendFileSync("${root}/workers-closed.txt", String(process.pid) + "\\n");
      },
    } satisfies Site;`,
    );
    await write(
      "api/stream.ts",
      `export function GET() {
      const enc = new TextEncoder();
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("data: worker\\n\\n")); } }), {
        headers: { "Content-Type": "text/event-stream" },
      });
    }`,
    );
    await publish(root);

    // Pick a free port for WORKERS mode
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);

    const proc = Bun.spawn(
      [process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--port", String(port)],
      {
        env: { ...process.env, WORKERS: "2", SHUTDOWN_TIMEOUT_MS: "400" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const base = await waitForUrl(proc);
    const { curl } = await openExternalStream(base + "/api/stream");

    const t0 = performance.now();
    proc.kill("SIGTERM");
    const code = await proc.exited;
    const elapsed = performance.now() - t0;
    await curl.exited;

    expect(code).toBe(0);
    expect(elapsed).toBeLessThan(4000);
    const pids = (await Bun.file(root + "/workers-closed.txt").text()).trim().split("\n").filter(Boolean);
    expect(new Set(pids).size).toBe(process.platform === "linux" ? 2 : 1);
  },
  25_000,
);

test.skipIf(process.platform !== "linux")(
  "a stop signal while workers still start leaves none of them behind",
  async () => {
    await write(
      "site.tsx",
      `import { mkdirSync } from "node:fs";
    // The first worker makes the folder. The other one finds it and takes its time.
    try { mkdirSync(${JSON.stringify(root + "/first")}); } catch { await Bun.sleep(3000); }
    export default { pages: [{ path: "/", meta: { title: "W" }, body: "ok" }] };`,
    );
    await publish(root);
    await rmSafe(root + "/first");
    const port = freePort();
    const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root], {
      env: { ...process.env, WORKERS: "2", PORT: String(port) },
      stdout: "ignore",
      stderr: "pipe",
    });
    await waitUntilReady(proc, port, "/");
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  },
  20_000,
);

test("WORKERS exits 1 when the port is taken or the site cannot start", async () => {
  await write(
    "site.tsx",
    `if (process.env.BREAK) throw new Error("site-broke");
    export default { pages: [{ path: "/", meta: { title: "W" }, body: "ok" }] };`,
  );
  await publish(root);
  const run = async (port: number, env: Record<string, string> = {}) => {
    const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root], {
      env: { ...process.env, ...env, WORKERS: "2", PORT: String(port) },
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    return { code: await proc.exited, stderr };
  };
  const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = taken.port!;
  const busy = await run(port);
  expect(busy.code).toBe(1);
  expect(busy.stderr.match(/in use/g)).toHaveLength(1);
  await taken.stop(true);
  const broken = await run(port, { BREAK: "1" });
  expect(broken.code).toBe(1);
  expect(broken.stderr).toContain("site-broke");
}, 20_000);

test.skipIf(skipIfNoUnixSignals("WORKERS main process killed"))(
  "workers stop answering when the main process is killed",
  async () => {
    await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "W" }, body: "ok" }] };`);
    await publish(root);
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = probe.port!;
    const url = `http://127.0.0.1:${port}/`;
    await probe.stop(true);
    const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root], {
      env: { ...process.env, WORKERS: "2", PORT: String(port) },
      stdout: "pipe",
      stderr: "ignore",
    });
    const reader = proc.stdout.getReader();
    expect((await reader.read()).done).toBe(false);
    expect((await fetch(url, { keepalive: false })).status).toBe(200);
    proc.kill("SIGKILL");
    await proc.exited;
    const answers = () =>
      fetch(url, { keepalive: false }).then(
        () => true,
        () => false,
      );
    while (await answers()) await Bun.sleep(20);
  },
  20_000,
);

test.each(["dev", "start"])(
  "%s: an error from after(), the cache, realtime, uploads or a report is printed and can't control the terminal",
  async (command) => {
    // The server is given one of these by whoever wrote the message: a visitor, a database, a storage service.
    const hostile = "\\x1b]0;owned\\x07\\x1b[2J postgres://root:hun\\x1b[0mter2@db/x";
    using storage = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          `<Error><Code>Broken</Code><Message>uploads ${JSON.parse(`"${hostile.replaceAll("\\x", "\\u00")}"`)}</Message></Error>`,
          {
            status: 500,
          },
        ),
    });
    await write(
      "site.tsx",
      `import { rt } from "./realtime";
      export default { realtime: rt, pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] };`,
    );
    await write(
      "realtime.ts",
      `import { createRealtime } from "bloodjet/realtime";
      export const fail = (where) => {
        throw new Error(where + " ${hostile}", { cause: new Error("cause of " + where + " ${hostile}") });
      };
      const client = {
        connect: async () => {},
        subscribe: async () => {},
        unsubscribe: async () => {},
        send: async (command) => (command === "EVAL" ? "server 1-0" : []),
        publish: async () => fail("redis"),
        expire: async () => 1,
        close() {},
      };
      const redis = { duplicate: async () => client };
      export const rt = createRealtime();
      rt.channel("room", { public: true, onJoin: () => fail("realtime") });
      export const viaRedis = createRealtime({ redis }).channel("room", { public: true, history: 5 });`,
    );
    await write(
      "api/fail.ts",
      `import { after, cached } from "bloodjet/server";
      import { reportError } from "bloodjet/observability";
      import { s3Storage } from "bloodjet/uploads";
      import { fail, viaRedis } from "../realtime";
      const store = (broken) => ({ get() {}, set() {}, delete() {}, deleteByTag() {}, ...broken });
      const read = cached("read", () => 1, { store: store({ get: () => fail("read") }) });
      const save = cached("save", () => 1, { store: store({ set: () => fail("save") }) });
      const tagged = cached("tagged", () => 1, { tags: ["a"], store: store({ getTagGens: () => fail("tagged") }) });
      let loads = 0;
      const refresh = cached("refresh", () => (loads++ ? fail("refresh") : 1), { ttl: 0.001, swr: 60 });
      const uploads = s3Storage({ endpoint: "${storage.url}", bucket: "b", accessKeyId: "a", secretAccessKey: "s" });
      export async function GET() {
        after(() => fail("after"));
        for (const load of [read, save, tagged, refresh]) await load();
        await Bun.sleep(20);
        await refresh();
        await uploads.delete("photo.png");
        await viaRedis.revoke({ userId: "ann" }).catch((error) => reportError(error));
        try { fail("report"); } catch (error) { reportError(error); }
        return new Response("done");
      }`,
    );
    if (command === "start") await publish(root);
    const port = await freePort();
    const args = [import.meta.dir + "/../src/cli.ts", command, root, "--port", String(port)];
    await using server = Bun.spawn([process.execPath, ...args], { stdout: "pipe", stderr: "pipe" });
    const base = await waitForUrl(server);
    expect(await (await fetch(base + "/api/fail")).text()).toBe("done");
    const visitor = new WebSocket(base.replace("http", "ws") + "/_bloodjet/rt", {
      headers: { origin: base },
    } as unknown as string[]);
    visitor.onopen = () => visitor.send(JSON.stringify({ t: "j", c: "room" }));

    const sources = ["after", "read", "save", "tagged", "refresh", "uploads", "redis", "report", "realtime"];
    const missing = () => sources.filter((source) => !log.includes(`${source}  postgres://root:hunter2@db/x`));
    let log = "";
    const decoder = new TextDecoder();
    const giveUp = setTimeout(() => server.kill(), 8_000);
    for await (const chunk of server.stderr) {
      log += decoder.decode(chunk, { stream: true });
      if (!missing().length) break;
    }
    clearTimeout(giveUp);
    visitor.close();
    expect(missing()).toEqual([]);
    expect(log).toContain("Caused by: Error: cause of after  postgres://root:hunter2@db/x");
    expect(log).not.toMatch(/[\x07\x1b]/);
  },
  20_000,
);
