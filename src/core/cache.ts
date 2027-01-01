import { readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { replaceFile } from "./local-file";

/** A file changed this recently may change again within one clock tick, so its timestamp proves nothing. */
export const RECENT_NS = 2_000_000_000n;

export const hash = (bytes: string | Uint8Array) => Bun.hash(bytes).toString(36);

/** For a file that somebody else can have made: with `hash` they could make one that takes the place of another. */
export const hashContent = (bytes: Uint8Array) => Bun.CryptoHasher.hash("sha256", bytes, "hex");

export function contentCache(root: string, kind: "images" | "http" | "data" | "og", pattern: string) {
  const base = Bun.env.VERCEL === "1" ? ".vercel/cache/bloodjet" : ".bloodjet-cache";
  const directory = `${base}/${kind}/`;
  const unused = new Set<string>();
  const entries = new Map<string, { path: string; digest: string }>();
  const matcher = new Bun.Glob(pattern);
  try {
    for (const name of readdirSync(root + "/" + directory)) {
      if (!matcher.match(name)) continue;
      const path = directory + name;
      unused.add(path);
      const dash = name.indexOf("-");
      const dot = name.indexOf(".", dash + 1);
      if (dash > 0 && dot > dash + 1) {
        entries.set(name.slice(0, dash) + "." + name.slice(dot + 1), { path, digest: name.slice(dash + 1, dot) });
      }
    }
  } catch (error) {
    const code = (error as Bun.SystemError).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  return {
    async read(source: string, ext: string) {
      const entry = entries.get(source + "." + ext);
      if (!entry) return;
      const file = Bun.file(root + "/" + entry.path);
      const bytes = await file.bytes().catch((error: Bun.SystemError) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!bytes || hash(bytes) !== entry.digest) return;
      unused.delete(entry.path);
      return { bytes, digest: entry.digest, file };
    },
    async write(source: string, ext: string, bytes: Uint8Array) {
      const digest = hash(bytes);
      const path = directory + source + "-" + digest + "." + ext;
      const target = root + "/" + path;
      const temp = target + "." + Bun.randomUUIDv7();
      await Bun.write(temp, bytes);
      await replaceFile(temp, target);
      const old = entries.get(source + "." + ext);
      if (old) unused.add(old.path);
      unused.delete(path);
      entries.set(source + "." + ext, { path, digest });
      return { digest, file: Bun.file(target) };
    },
    async prune() {
      if (!unused.size) return;
      await Promise.all([...unused].map((path) => rm(root + "/" + path, { force: true })));
    },
  };
}

type JSONValue = null | boolean | number | string | JSONValue[] | { [key: string]: JSONValue };
const loads = new Map<string, Promise<unknown>>();

export function cacheJSON<T extends JSONValue>(
  root: string,
  name: string,
  load: () => Promise<T>,
  fresh: (value: T) => boolean,
): Promise<T> {
  const key = hash(name);
  const id = root + "/" + key;
  return loads.getOrInsertComputed(id, () => {
    async function read() {
      const cache = contentCache(root, "data", key + "-*.json");
      const stored = await cache.read(key, "json");
      if (stored) {
        const data = JSON.parse(new TextDecoder().decode(stored.bytes));
        if (fresh(data)) return data;
      }
      const data = await load();
      if (fresh(data)) {
        await cache.write(key, "json", new TextEncoder().encode(JSON.stringify(data)));
        await cache.prune();
      }
      return data;
    }
    return read().finally(() => loads.delete(id));
  }) as Promise<T>;
}
