import { chmod, copyFile, lstat, mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { hash } from "../core/cache";

const nativeDir = resolve(import.meta.dir, "../../native");
const staticPkgDir = resolve(nativeDir, "static");
const BLOOD_BUILD_FLAGS = ["build", "--release", "--opt", "3"] as const;
const FALLBACK_HINT = "Omit --engine blood to use the default Bun engine.";

export class BloodUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BloodUnavailableError";
  }
}

export const bloodVersion = (
  await Bun.file(`${nativeDir}/blood.version`)
    .text()
    .catch(() => "0.0.25")
).trim();

/** Blood ships compilers for Linux (x64, arm64) and Apple silicon. */
export const bloodSupportsHost =
  (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) ||
  (process.platform === "darwin" && process.arch === "arm64");

let cachedSourceHash: Promise<string> | undefined;

export function bloodSourceHash(): Promise<string> {
  return (cachedSourceHash ??= Promise.all(
    ["package.blood", "package.lock", "src/main.blood"].map((f) => Bun.file(`${staticPkgDir}/${f}`).text()),
  ).then(([pkg, lock, src]) =>
    new Bun.CryptoHasher("sha256")
      .update(`${bloodVersion}:${BLOOD_BUILD_FLAGS.join(" ")}:${pkg}:${lock}:${src}`)
      .digest("hex"),
  ));
}

function findCompiler(root: string): string | undefined {
  const pathEnv = Bun.env.PATH ?? "";
  for (const c of [
    Bun.env.BLOODJET_BLOOD,
    `${root}/.bloodjet-cache/blood/toolchain/blood`,
    Bun.which("blood", { PATH: pathEnv }),
  ]) {
    if (!c) continue;
    const exe = c.includes("/") || c.includes("\\") ? resolve(c) : (Bun.which(c, { PATH: pathEnv }) ?? resolve(c));
    try {
      const check = Bun.spawnSync([exe, "--version"], { stdout: "pipe", stderr: "pipe" });
      if (check.exitCode === 0 && check.stdout.toString().includes(`blood ${bloodVersion} `)) return exe;
    } catch {}
  }
}

export function bloodCacheDir(root: string): string {
  const explicit = Bun.env.BLOODJET_BLOOD_CACHE?.trim();
  if (explicit) return resolve(explicit);
  const xdg = Bun.env.XDG_CACHE_HOME?.trim();
  if (xdg) return resolve(xdg, "bloodjet", "blood");
  const home = homedir();
  if (!home) return resolve(root, ".bloodjet-cache", "blood");
  return process.platform === "darwin"
    ? resolve(home, "Library", "Caches", "bloodjet", "blood")
    : resolve(home, ".cache", "bloodjet", "blood");
}

async function checkSafePath(target: string, wantDir: boolean, kind: string): Promise<boolean> {
  try {
    const st = await lstat(target);
    if (wantDir ? !st.isDirectory() : !st.isFile())
      throw new Error(`Refusing to use Blood ${kind} "${target}": not a ${wantDir ? "directory" : "regular file"}.`);
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid)
      throw new Error(`Refusing to use Blood ${kind} "${target}": not owned by current user.`);
    if ((st.mode & 0o022) !== 0)
      throw new Error(`Refusing to use Blood ${kind} "${target}": writable by group or others.`);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

export async function resolveBloodBinary(
  root: string,
  options?: { onCompile?: () => void; staticLink?: boolean },
): Promise<string> {
  const staticLink = Boolean(
    (options?.staticLink || Bun.env.BLOODJET_BLOOD_STATIC === "1") && process.platform === "linux",
  );
  const override = Bun.env.BLOODJET_BLOOD_BIN;
  if (override) {
    const resolved = resolve(override);
    if (!(await Bun.file(resolved).exists())) throw new Error(`BLOODJET_BLOOD_BIN does not exist: ${override}`);
    return resolved;
  }
  if (!bloodSupportsHost)
    throw new BloodUnavailableError(
      `--engine blood has no pinned Blood ${bloodVersion} target for ${process.platform}/${process.arch}. ${FALLBACK_HINT}`,
    );

  const srcHash = await bloodSourceHash();
  const cacheDir = bloodCacheDir(root);
  const linkTag = staticLink ? "static" : "dyn";
  const cached = `${cacheDir}/bloodjet-static-${hash(`${process.platform}:${process.arch}:${linkTag}:${srcHash}`)}`;
  await checkSafePath(cacheDir, true, "cache dir");
  if (await checkSafePath(cached, false, "cached binary")) return cached;

  const compiler = findCompiler(root);
  if (!compiler)
    throw new BloodUnavailableError(
      `--engine blood needs a prebuilt binary (BLOODJET_BLOOD_BIN) or Blood ${bloodVersion}. Run ${nativeDir}/setup.sh to install pinned Blood ${bloodVersion}, or ${FALLBACK_HINT}`,
    );

  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await checkSafePath(cacheDir, true, "cache dir");
  options?.onCompile?.();

  const tag = `${process.pid}-${Bun.randomUUIDv7()}`;
  const buildDir = `${cacheDir}/build-${tag}`;
  const staged = `${cached}.tmp-${tag}`;
  try {
    await mkdir(`${buildDir}/src`, { recursive: true, mode: 0o700 });
    await Promise.all(
      ["package.blood", "package.lock", "src/main.blood"].map((f) =>
        copyFile(`${staticPkgDir}/${f}`, `${buildDir}/${f}`),
      ),
    );
    const buildEnv: Record<string, string | undefined> = { ...process.env };
    if (staticLink) {
      const ccWrap = `${buildDir}/cc-static.sh`;
      await Bun.write(
        ccWrap,
        '#!/bin/sh\nfor a in "$@"; do case "$a" in -c|-S|-E) exec clang "$@" ;; esac; done\nexec clang -static "$@"\n',
      );
      await chmod(ccWrap, 0o755);
      buildEnv.BLOOD_CC = ccWrap;
    }
    const out = `${buildDir}/bloodjet-static`;
    for (const args of [
      ["pkg", "fetch"],
      [...BLOOD_BUILD_FLAGS, "-o", out],
    ]) {
      const step = Bun.spawnSync([compiler, ...args], { cwd: buildDir, env: buildEnv, stdout: "pipe", stderr: "pipe" });
      if (step.exitCode !== 0) {
        const detail = (step.stderr.toString() || step.stdout.toString()).trim();
        const hasClang = Boolean(Bun.which("clang", { PATH: Bun.env.PATH ?? "" }));
        const missingClang =
          args[0] === "build" &&
          (!hasClang || /\b(?:clang|cc|lld|ld|linker)\b.*not found|no such file.*\b(?:clang|cc|lld)\b/i.test(detail));
        if (missingClang) {
          const hint =
            process.platform === "darwin"
              ? 'Install Xcode Command Line Tools ("xcode-select --install")'
              : 'Install clang and lld (e.g. "sudo apt install clang lld")';
          throw new BloodUnavailableError(
            `--engine blood requires clang to compile the native Blood binary. ${hint}, set BLOODJET_BLOOD_BIN to a prebuilt binary, or ${FALLBACK_HINT}`,
          );
        }
        throw new Error(`Blood ${args[0]} failed:\n${detail}`);
      }
    }
    if (Bun.which("strip")) Bun.spawnSync(["strip", out], { stdout: "ignore", stderr: "ignore" });
    await chmod(out, 0o755);
    await rename(out, staged);
    await rename(staged, cached);
    await checkSafePath(cached, false, "cached binary");
    return cached;
  } finally {
    await rm(staged, { force: true });
    await rm(buildDir, { recursive: true, force: true });
  }
}
