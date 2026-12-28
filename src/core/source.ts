import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { version } from "../../package.json";

export const repo = "izadoesdev/halftone";
export const ref = "parity";
export const installSpec = `github:${repo}#${ref}`;

const SHA40 = /^[0-9a-f]{40}$/i;

function readOptional(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch (err) {
    if (/^(?:ENOENT|EISDIR|ENOTDIR)$/.test((err as NodeJS.ErrnoException)?.code ?? "")) return null;
    throw err;
  }
}

function readGitHead(root: string): string | null {
  let dir = resolve(root, ".git");
  const m = /^gitdir:\s*(.+)$/m.exec(readOptional(dir) ?? "");
  if (m) dir = resolve(root, m[1].trim());
  const head = readOptional(resolve(dir, "HEAD"))?.trim();
  if (!head) return null;
  if (SHA40.test(head)) return head;
  const refName = /^ref:\s*(.+)$/.exec(head)?.[1].trim();
  if (!refName) return null;
  const loose = readOptional(resolve(dir, refName))?.trim();
  if (loose && SHA40.test(loose)) return loose;
  for (const line of (readOptional(resolve(dir, "packed-refs")) ?? "").split(/\r?\n/)) {
    const [sha, name] = line.split(" ");
    if (name === refName && SHA40.test(sha)) return sha;
  }
  return null;
}

export function resolveInstallSpec(pkgRoot = resolve(import.meta.dir, "../.."), pkgVersion = version): string {
  const lock = /"bloodjet@(github:[^"#\s]+#[0-9a-f]{7,40})"/i.exec(
    readOptional(resolve(pkgRoot, "../../bun.lock")) ?? "",
  );
  if (lock) return lock[1];
  const tag = /-([0-9a-f]{7,40})$/i.exec(readOptional(resolve(pkgRoot, ".bun-tag"))?.trim() ?? "");
  if (tag) return `github:${repo}#${tag[1]}`;
  const sha = readGitHead(pkgRoot);
  return sha ? `github:${repo}#${sha}` : `^${pkgVersion}`;
}
