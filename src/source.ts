import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { version } from "../package.json";

/**
 * Single source of truth for Bloodjet's package install source.
 * Resolves to the exact GitHub commit when run from GitHub or a git checkout,
 * and falls back to ^version once published to npm.
 */
export const repo = "izadoesdev/halftone";
export const ref = "bloodjet-rebrand";
export const installSpec = `github:${repo}#${ref}`;

export function resolveInstallSpec(pkgRoot = resolve(import.meta.dir, ".."), pkgVersion = version): string {
  // 1. Installed via Bun from GitHub (bunx github:... or bun add github:...):
  //    Bun writes "bloodjet@github:<owner>/<repo>#<sha>" in the enclosing bun.lock.
  try {
    const lock = readFileSync(resolve(pkgRoot, "../../bun.lock"), "utf8");
    const match = /"bloodjet@(github:[^"#\s]+#[0-9a-f]{7,40})"/i.exec(lock);
    if (match) return match[1];
  } catch {}
  // 2. Fallback to Bun's .bun-tag inside the cached GitHub package directory.
  try {
    const tag = readFileSync(resolve(pkgRoot, ".bun-tag"), "utf8").trim();
    const match = /-([0-9a-f]{7,40})$/i.exec(tag);
    if (match) return `github:${repo}#${match[1]}`;
  } catch {}
  // 3. Running from a local git checkout (e.g. bun src/cli.ts init).
  try {
    const git = Bun.spawnSync(["git", "-C", pkgRoot, "rev-parse", "--show-prefix", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    // An empty prefix means pkgRoot is the checkout itself, not a dependency inside another repository.
    const [prefix, sha = ""] = git.exitCode === 0 ? git.stdout.toString().split("\n") : ["outside"];
    if (prefix === "" && /^[0-9a-f]{40}$/i.test(sha)) return `github:${repo}#${sha}`;
  } catch {}
  // 4. Published npm release (no GitHub metadata and no .git directory).
  return `^${pkgVersion}`;
}
