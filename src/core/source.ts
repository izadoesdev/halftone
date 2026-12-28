import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { version } from "../../package.json";

export const repo = "izadoesdev/halftone";
export const ref = "parity";
export const installSpec = `github:${repo}#${ref}`;

const SHA40 = /^[0-9a-f]{40}$/i;
function readGitHead(root: string): string | null {
  try {
    let dir = resolve(root, ".git");
    try {
      const m = /^gitdir:\s*(.+)$/.exec(readFileSync(dir, "utf8").trim());
      if (m) dir = resolve(root, m[1].trim());
    } catch {}
    const head = readFileSync(resolve(dir, "HEAD"), "utf8").trim();
    if (SHA40.test(head)) return head;
    const refName = /^ref:\s*(.+)$/.exec(head)?.[1].trim();
    if (!refName) return null;
    try {
      const d = readFileSync(resolve(dir, refName), "utf8").trim();
      if (SHA40.test(d)) return d;
    } catch {}
    for (const line of readFileSync(resolve(dir, "packed-refs"), "utf8").split(/\r?\n/)) {
      const [sha, name] = line.split(" ");
      if (name === refName && SHA40.test(sha)) return sha;
    }
  } catch {}
  return null;
}

export function resolveInstallSpec(pkgRoot = resolve(import.meta.dir, "../.."), pkgVersion = version): string {
  try {
    const m = /"bloodjet@(github:[^"#\s]+#[0-9a-f]{7,40})"/i.exec(
      readFileSync(resolve(pkgRoot, "../../bun.lock"), "utf8"),
    );
    if (m) return m[1];
  } catch {}
  try {
    const m = /-([0-9a-f]{7,40})$/i.exec(readFileSync(resolve(pkgRoot, ".bun-tag"), "utf8").trim());
    if (m) return `github:${repo}#${m[1]}`;
  } catch {}
  const sha = readGitHead(pkgRoot);
  return sha ? `github:${repo}#${sha}` : `^${pkgVersion}`;
}
