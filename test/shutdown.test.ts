import { afterEach, beforeEach, expect, test } from "bun:test";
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
    await publish(root);

    const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--port", "0"], {
      env: { ...process.env, SHUTDOWN_TIMEOUT_MS: "400" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const base = await waitForUrl(proc);
    expect((await fetch(base + "/api/readyz")).status).toBe(200);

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
    expect((await Bun.file(root + "/order.txt").text()).trim().split("\n")).toEqual(["hook-2", "hook-1", "site-hook"]);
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

test("server.stop() followed by server.stop(true) escalates immediately and runs hooks once; two servers stay isolated", async () => {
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
  expect(ran).toEqual(["s1-b", "s1-a", "s2-a"]);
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
