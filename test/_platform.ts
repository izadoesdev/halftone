import { existsSync, rmSync, statSync, symlinkSync } from "node:fs";
import { rm, symlink } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { bloodVersion } from "../src/blood/compiler";
import { join, resolve, slash, toNative } from "../src/core/paths";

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

/** What only a service with an address or a program of its own can test. It must be there on Linux CI. */
function skipWithout(found: unknown, label: string, needs: string): boolean {
  if (found) return false;
  if (IS_LINUX_CI) throw new Error(`Linux CI requires ${needs} for ${label}`);
  return recordSkip(`${needs}:${label}`, `${label}: needs ${needs}`);
}

export const POSTGRES_URL = Bun.env.TEST_POSTGRES_URL;
export const skipIfNoPostgres = (label: string) => skipWithout(POSTGRES_URL, label, "TEST_POSTGRES_URL");

export const S3_ENDPOINT = Bun.env.TEST_S3_ENDPOINT;
export const skipIfNoS3 = (label: string) => skipWithout(S3_ENDPOINT, label, "TEST_S3_ENDPOINT");

/** This computer's address on its network. The server sees a visit to it as one from another computer. */
export const NETWORK_ADDRESS = Object.values(networkInterfaces())
  .flat()
  .find((address) => address?.family === "IPv4" && !address.internal)?.address;
export const skipIfNoNetwork = (label: string) => skipWithout(NETWORK_ADDRESS, label, "an address on a network");

export const NGINX_BIN = ["/usr/sbin/nginx", "/usr/bin/nginx"].find((path) => existsSync(path));
export const PROXY_PARAMS = "/etc/nginx/proxy_params";
export const skipIfNoNginx = (label: string) =>
  skipWithout(NGINX_BIN && existsSync(PROXY_PARAMS), label, `nginx with ${PROXY_PARAMS}`);

/** The bold Liberation Sans of this computer, as the browser finds it. */
export const BOLD_FONT = Bun.which("fc-match")
  ? Bun.spawnSync(["fc-match", "-f", "%{file}", "Liberation Sans:bold"]).stdout.toString()
  : "";
export const skipIfNoBoldFont = (label: string) =>
  skipWithout(BOLD_FONT.endsWith("LiberationSans-Bold.ttf"), label, "the Liberation Sans font");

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

const lastChangeIn = (folder: string) => {
  const cwd = resolve(import.meta.dir, "..", folder);
  return Math.max(
    0,
    ...[...new Bun.Glob("**/*").scanSync({ cwd })].map((name) => statSync(resolve(cwd, name)).mtimeMs),
  );
};

/** For a test of what is in dist/. It never builds that itself, because other tests read it at the same time. */
export function needFreshDist() {
  if (lastChangeIn("src") > lastChangeIn("dist")) {
    throw new Error("dist/ is older than src/, and this test needs what is in it. Run: bun run build:pkg");
  }
}

/** Checks the types of a site in a test. It links this repo as its "bloodjet", whose types are the ones in dist/. */
export function typeCheck(cwd: string, ...args: string[]) {
  needFreshDist();
  return Bun.spawnSync([process.execPath, "check", "--no-pretty", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
}

/** How often Windows is asked again to remove a folder in which a process that just ended had files open. */
const REMOVE_TRIES = IS_WIN ? 6 : 1;
function keepIfInUse(error: unknown, attempt: number) {
  const code = (error as { code?: string }).code ?? "";
  if (!IS_WIN || !/^(?:EBUSY|EPERM|ENOTEMPTY)$/.test(code)) throw error;
  return 40 * (attempt + 1);
}

/** Removes a temp folder. One that Windows still has open after a few tries stays. */
export async function rmSafe(dir: string): Promise<void> {
  for (let attempt = 0; attempt < REMOVE_TRIES; attempt++) {
    try {
      return await rm(dir, { recursive: true, force: true });
    } catch (error) {
      await Bun.sleep(keepIfInUse(error, attempt));
    }
  }
}

/** The same where nothing can wait for a promise. */
export function rmSafeSync(dir: string): void {
  for (let attempt = 0; attempt < REMOVE_TRIES; attempt++) {
    try {
      return rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      Bun.sleepSync(keepIfInUse(error, attempt));
    }
  }
}

/** `Promise.all` for hundreds of connections. Windows refuses some when so many arrive at the same moment. */
export async function allInGroups<T, R>(
  items: readonly T[],
  act: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let from = 0; from < items.length; from += 100) {
    const group = items.slice(from, from + 100);
    results.push(...(await Promise.all(group.map((item, index) => act(item, from + index)))));
  }
  return results;
}

/** The files that fit the pattern, with "/" in their names on every system. */
export const scanFiles = (pattern: string, options: string | Bun.GlobScanOptions): string[] =>
  [...new Bun.Glob(pattern).scanSync(options)].map(slash);

/** A folder in each way that a file can have it in its text. Nothing that is published names the one of the project. */
export const spellingsOf = (folder: string): string[] => {
  const native = toNative(folder);
  return [...new Set([slash(folder), native, native.replaceAll("\\", "\\\\")])];
};

/** For code that a test runs in a process of its own: the modules it has loaded, with "/" in their paths on every system. */
export const LOADED_MODULES = 'Object.keys(require.cache).map((path) => path.replaceAll("\\\\", "/"))';

/** The Bun that a built Vercel function asks for, from npm: what only a newer Bun has must fail in our tests. */
export async function bunOnVercel(output: string): Promise<string> {
  const { runtime } = await Bun.file(join(output, "functions/index.func/.vc-config.json")).json();
  const name = `@oven/bun-${IS_WIN ? "windows" : process.platform}-${process.arch === "arm64" ? "aarch64" : "x64"}`;
  const folder = resolve(import.meta.dir, "../node_modules/.cache/vercel", runtime);
  const bin = join(folder, "node_modules", name, IS_WIN ? "bin/bun.exe" : "bin/bun");
  if (!existsSync(bin)) {
    await Bun.write(join(folder, "package.json"), "{}");
    const version = runtime.slice("bun".length);
    const added = Bun.spawnSync([process.execPath, "add", `${name}@${version}`], { cwd: folder });
    if (!existsSync(bin)) throw new Error(`Could not get Bun ${version} for the Vercel tests: ${added.stderr}`);
  }
  return bin;
}

function findPinnedBlood(): boolean {
  const prebuilt = Bun.env.BLOODJET_BLOOD_BIN;
  if (prebuilt && existsSync(prebuilt)) return true;
  const bin = Bun.env.BLOODJET_BLOOD ?? Bun.which("blood");
  if (!bin) return false;
  const out = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" });
  return out.exitCode === 0 && out.stdout.toString().includes(`blood ${bloodVersion} `);
}

/** Whether the version of Blood that this Bloodjet needs is here. */
export const hasPinnedBlood = () => !skipWithout(findPinnedBlood(), "Blood tests", `Blood ${bloodVersion}`);

/** HTML without the random end that the name of a late part has in each answer, so that two answers can be compared. */
export function withoutRandomNames(html: string): string {
  for (const [, end] of html.matchAll(/data-bj-late="p?\d+_([0-9a-f]{12})"/g)) html = html.replaceAll(end!, "RANDOM");
  return html;
}
