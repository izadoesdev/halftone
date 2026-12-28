import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSafe } from "./_platform";

export const CHROME_FLAGS = [
  "--headless=new",
  "--no-sandbox",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-dev-shm-usage",
  "--password-store=basic",
  "--use-mock-keychain",
] as const;

export function findChrome(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    Bun.which("chromium"),
    Bun.which("chromium-browser"),
    Bun.which("google-chrome"),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  return candidates.find((bin): bin is string => Boolean(bin && existsSync(bin)));
}

export interface ChromeInstance {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly port: string;
  readonly httpBase: string;
  readonly wsUrl: string;
  isAlive(): boolean;
  newTab(): Promise<{ id: string; webSocketDebuggerUrl: string }>;
  firstPageWsUrl(): Promise<string>;
  close(): Promise<void>;
}

async function startOnce(bin: string, startupTimeoutMs: number): Promise<ChromeInstance> {
  const userDataDir = mkdtempSync(join(tmpdir(), "bj-chrome-"));
  const env = { ...process.env };
  if (process.platform === "linux") delete env.DBUS_SESSION_BUS_ADDRESS;
  const proc = Bun.spawn(
    [bin, ...CHROME_FLAGS, `--user-data-dir=${userDataDir}`, "--remote-debugging-port=0", "about:blank"],
    { stdout: "ignore", stderr: "pipe", env },
  );
  const cleanup = async () => {
    try {
      proc.kill();
    } catch {}
    await proc.exited.catch(() => {});
    await rmSafe(userDataDir);
  };

  const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let stderrBuf = "";
  let wsUrl = "";
  const deadline = Date.now() + startupTimeoutMs;
  const activePortFile = join(userDataDir, "DevToolsActivePort");

  // Drain stderr continuously in the background so Chrome never blocks on a full pipe buffer,
  // and capture DevTools URL from stderr if it arrives before DevToolsActivePort.
  let stderrDone = false;
  void (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!wsUrl) {
          stderrBuf += dec.decode(chunk.value);
          const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (match) wsUrl = match[1]!;
        }
      }
    } catch {
    } finally {
      stderrDone = true;
    }
  })();

  try {
    while (!wsUrl) {
      if (existsSync(activePortFile)) {
        try {
          const lines = readFileSync(activePortFile, "utf8").trim().split(/\r?\n/);
          if (lines[0] && /^\d+$/.test(lines[0]) && lines[1]?.startsWith("/")) {
            wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
            break;
          }
        } catch {}
      }
      if (proc.exitCode !== null && stderrDone) {
        throw new Error(`Chrome exited before DevTools was ready (code ${proc.exitCode}).\nStderr:\n${stderrBuf}`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`Chrome did not emit DevTools URL within ${startupTimeoutMs}ms.\nStderr:\n${stderrBuf}`);
      }
      await Bun.sleep(40);
    }

    const port = new URL(wsUrl).port;
    const httpBase = `http://127.0.0.1:${port}`;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      try {
        const res = await fetch(`${httpBase}/json/version`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {}
      await Bun.sleep(40);
    }
    if (!ready) {
      throw new Error(
        `Chrome DevTools HTTP endpoint ${httpBase}/json/version never became ready.\nStderr:\n${stderrBuf}`,
      );
    }

    return {
      proc,
      port,
      httpBase,
      wsUrl,
      isAlive: () => proc.exitCode === null,
      async newTab() {
        return (await (await fetch(`${httpBase}/json/new?about:blank`, { method: "PUT" })).json()) as {
          id: string;
          webSocketDebuggerUrl: string;
        };
      },
      async firstPageWsUrl() {
        for (let i = 0; i < 60; i++) {
          try {
            const list = (await (await fetch(`${httpBase}/json/list`)).json()) as {
              type?: string;
              webSocketDebuggerUrl?: string;
            }[];
            const url = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
            if (url) return url;
          } catch {}
          await Bun.sleep(50);
        }
        throw new Error(`Chrome did not expose a page target on ${httpBase}/json/list`);
      },
      close: cleanup,
    };
  } catch (err) {
    try {
      reader.cancel().catch(() => {});
    } catch {}
    await cleanup();
    throw err;
  }
}

/**
 * Launch headless Chrome/Chromium with uniform CI-safe flags and a real DevTools readiness check.
 * If Chrome itself fails to come up on the first attempt, prints its stderr and retries launch once
 * (never retries any test body).
 */
export async function launchChrome(opts?: { bin?: string; startupTimeoutMs?: number }): Promise<ChromeInstance> {
  const bin = opts?.bin ?? findChrome();
  if (!bin) throw new Error("Could not find Chrome/Chromium binary");
  const startupTimeoutMs = opts?.startupTimeoutMs ?? 15_000;
  try {
    return await startOnce(bin, startupTimeoutMs);
  } catch (firstErr) {
    console.error(`[test/_chrome] First Chrome launch failed, retrying launch once:\n${(firstErr as Error).message}`);
    return await startOnce(bin, startupTimeoutMs);
  }
}
