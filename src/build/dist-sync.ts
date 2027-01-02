import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { mapPool, type Files } from "../core/constants";
import { removePath, replaceFile } from "../core/local-file";
import { dirname, join } from "../core/paths";
import { buildCacheDir } from "./disk-cache";

const LOCK_STALE_MS = 60_000;

function walkDistTree(rootDir: string): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  const visit = (dir: string, prefix: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : `/${e.name}`;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        visit(abs, rel);
        dirs.push(abs);
      } else {
        files.push(rel);
      }
    }
  };
  visit(rootDir, "");
  return { files, dirs };
}

/** Serialize concurrent dist/ commits on the same project root across promises and processes. */
export async function withPublishLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = join(buildCacheDir(root), ".publish.lock");
  try {
    mkdirSync(dirname(lockDir), { recursive: true });
  } catch {
    return fn();
  }
  const deadline = Date.now() + LOCK_STALE_MS;
  while (true) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EACCES" || code === "EROFS" || code === "EPERM") return fn();
      if (code !== "EEXIST") throw err;
      const st = statSync(lockDir, { throwIfNoEntry: false });
      if ((st && Date.now() - st.mtimeMs > LOCK_STALE_MS) || Date.now() > deadline) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      await Bun.sleep(10);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {}
  }
}

/** Write a fresh dist/ atomically via temp directory + rename. */
export async function writeFreshDist(dist: string, temp: string, files: Files): Promise<void> {
  await mapPool([...files], 256, async ([name, blob]) => {
    await Bun.write(temp + name, blob);
  });
  await mkdir(dirname(dist), { recursive: true });
  await replaceFile(temp, dist);
}

/**
 * Updates an existing dist/ in place: a file that has the same bytes already is not written again, deleted and edited ones
 * are repaired, and files that are no output any more go.
 */
export async function syncDistFiles(
  dist: string,
  files: Files,
  keepReplaced: (stale: readonly string[]) => Promise<void>,
): Promise<void> {
  const existing = walkDistTree(dist);
  const staleFiles = existing.files.filter((rel) => !files.has(rel));
  await keepReplaced(staleFiles);

  const createdDirs = new Set<string>();
  const ensureDir = async (dir: string) => {
    if (createdDirs.has(dir)) return;
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) await rm(dir, { force: true });
    await mkdir(dir, { recursive: true });
    createdDirs.add(dir);
  };

  await mapPool([...files], 256, async ([name, blob]) => {
    const target = dist + name;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const st = lstatSync(target, { throwIfNoEntry: false });
    let unchanged = false;
    if (st?.isFile() && st.size === bytes.byteLength) {
      try {
        unchanged = readFileSync(target).equals(bytes);
      } catch {
        // Unreadable, so it is written again.
      }
    }
    if (!unchanged) {
      if (st?.isDirectory()) await removePath(target);
      await ensureDir(dirname(target));
      const tmp = `${target}.${Bun.randomUUIDv7()}.bjtmp`;
      try {
        await Bun.write(tmp, bytes);
        await replaceFile(tmp, target);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    }
  });

  if (staleFiles.length) {
    await mapPool(staleFiles, 256, (rel) => removePath(dist + rel));
    for (const dir of existing.dirs) {
      try {
        if (readdirSync(dir).length === 0) await rm(dir, { recursive: true, force: true });
      } catch {}
    }
  }
}
