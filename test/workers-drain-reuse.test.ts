import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { rmSafe } from "./_platform";
import { freePort, waitForProcess } from "./security/helpers";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.workers-ops-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

const waitHealth = (server: Bun.Subprocess, port: number) =>
  waitForProcess(server, async () => (await fetch(`http://127.0.0.1:${port}/_bloodjet/health`)).ok);

test.skipIf(process.platform !== "linux")(
  "WORKERS=2 honors REUSE_PORT=1 rolling restarts and waits out SHUTDOWN_DRAIN_DELAY_MS before force-killing workers",
  async () => {
    const hookFile = join(root, "shutdown-hooks.txt");
    await write(
      "site.tsx",
      `import { appendFileSync } from "node:fs";
      import type { Site } from "bloodjet";
      export default {
        onShutdown: () => { appendFileSync(${JSON.stringify(hookFile)}, "CLEAN:" + process.pid + "\\n"); },
        pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }],
      } satisfies Site;`,
    );
    await publish(root);

    // 1) Rolling restart: two WORKERS=2 supervisors sharing one port with REUSE_PORT=1 both start cleanly
    const port = await freePort();
    const s1 = Bun.spawn([process.execPath, CLI, "start", root, "--port", String(port)], {
      env: {
        ...process.env,
        WORKERS: "2",
        REUSE_PORT: "1",
        SHUTDOWN_DRAIN_DELAY_MS: "6000",
        SHUTDOWN_TIMEOUT_MS: "200",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let s2: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    try {
      await waitHealth(s1, port);
      s2 = Bun.spawn([process.execPath, CLI, "start", root, "--port", String(port)], {
        env: { ...process.env, WORKERS: "2", REUSE_PORT: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      // Wait for s2 to print its start banner (proving all 2 workers bound with REUSE_PORT=1 alongside s1)
      const reader = s2.stdout.getReader();
      let out = "";
      while (!out.includes("start")) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      expect(out).toContain("start");

      // Stop s2 first so only s1 remains
      s2.kill("SIGTERM");
      expect(await s2.exited).toBe(0);
      s2 = undefined;

      // 2) SIGTERM s1 with SHUTDOWN_DRAIN_DELAY_MS=6000 (> old forceTimer 5200ms):
      // workers MUST complete their drain delay and run onShutdown (not get SIGKILLed at 5200ms)
      s1.kill("SIGTERM");
      expect(await s1.exited).toBe(0);
      const hooks = (
        await Bun.file(hookFile)
          .text()
          .catch(() => "")
      )
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(hooks.length).toBeGreaterThanOrEqual(2);
    } finally {
      s1.kill("SIGKILL");
      s2?.kill("SIGKILL");
    }
  },
  { timeout: 25_000 },
);
