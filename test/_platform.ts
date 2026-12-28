import { existsSync, symlinkSync } from "node:fs";
import { rm, symlink } from "node:fs/promises";

export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";
export const IS_LINUX = process.platform === "linux";
export const IS_CI = Bun.env.CI === "true" || Bun.env.CI === "1";
export const IS_LINUX_CI = IS_LINUX && IS_CI;

export const REDIS_BIN = Bun.which("redis-server") ?? undefined;
export const CHROMIUM_BIN =
  Bun.which("chromium") ??
  Bun.which("chromium-browser") ??
  Bun.which("google-chrome") ??
  (IS_LINUX
    ? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => existsSync(p))
    : undefined);

const printed = new Set<string>();
function recordSkip(key: string, reason: string): true {
  if (!printed.has(key)) {
    printed.add(key);
    console.log(`[skip:${process.platform}] ${reason}`);
  }
  return true;
}

/**
 * Skip tests requiring `redis-server` on platforms without it (e.g. Windows).
 * Fails loudly on Linux CI (and macOS CI, where Homebrew installs Redis) if missing.
 */
export function skipIfNoRedis(label = "Redis tests"): boolean {
  if (REDIS_BIN) return false;
  if (IS_LINUX_CI || (IS_MAC && IS_CI)) {
    throw new Error(`CI on ${process.platform} requires redis-server in PATH for ${label}`);
  }
  return recordSkip(`redis:${label}`, `${label}: redis-server is not available on ${process.platform}`);
}

/** Skip tests requiring POSIX SIGTERM/SIGINT graceful signaling (not supported on Windows). */
export function skipIfNoUnixSignals(label = "POSIX signal tests"): boolean {
  if (!IS_WIN) return false;
  return recordSkip(`signals:${label}`, `${label}: POSIX SIGTERM/SIGINT signaling is unavailable on Windows`);
}

/**
 * Skip tests requiring headless Chromium when unavailable.
 * Fails loudly on Linux CI if Chromium is missing.
 */
export function skipIfNoChromium(label = "Chromium E2E tests"): boolean {
  if (CHROMIUM_BIN) return false;
  if (IS_LINUX_CI) {
    throw new Error(`Linux CI requires Chromium/Chrome in PATH for ${label}`);
  }
  return recordSkip(`chromium:${label}`, `${label}: Chromium is not installed on ${process.platform}`);
}

/**
 * Skip Postgres/MySQL dialect tests when the service URL env var is not set.
 * Fails loudly on Linux CI if TEST_POSTGRES_URL or TEST_MYSQL_URL is missing.
 */
export function skipIfNoDbService(kind: "postgres" | "mysql", envUrl: string | undefined): boolean {
  if (envUrl) return false;
  if (IS_LINUX_CI) {
    throw new Error(`Linux CI requires TEST_${kind.toUpperCase()}_URL to be set`);
  }
  return recordSkip(
    `db:${kind}`,
    `${kind} dialect tests: TEST_${kind.toUpperCase()}_URL is not configured on ${process.platform}`,
  );
}

/** Skip tests requiring POSIX symlinks (Windows runners without Developer Mode disallow unprivileged symlinks). */
export function skipIfNoSymlinks(label = "symlink tests"): boolean {
  if (!IS_WIN) return false;
  return recordSkip(`symlink:${label}`, `${label}: unprivileged symlinks require Developer Mode on Windows`);
}

/** Skip raw-TCP loopback sock.pause() backpressure tests on Windows (Winsock IOCP auto-tunes loopback receive windows). */
export function skipIfNoTcpPause(label = "raw-TCP pause backpressure test"): boolean {
  if (!IS_WIN) return false;
  return recordSkip(
    `tcp-pause:${label}`,
    `${label}: Windows Winsock loopback ignores Node net.Socket.pause() for kernel window stalling`,
  );
}

/** Create a directory symlink (uses NTFS junction on Windows so no Developer Mode is required). */
export const linkDir = (target: string, dest: string) => symlink(target, dest, IS_WIN ? "junction" : "dir");
export const linkDirSync = (target: string, dest: string) => symlinkSync(target, dest, IS_WIN ? "junction" : "dir");

/** Remove a temp directory with brief retry on Windows EBUSY (e.g. SQLite WAL close lag). */
export async function rmSafe(dir: string): Promise<void> {
  for (let i = 0; i < 6; i++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (!IS_WIN || (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") || i === 5) {
        if (IS_WIN && (code === "EBUSY" || code === "EPERM")) return;
        throw err;
      }
      await Bun.sleep(40 * (i + 1));
    }
  }
}
