import { rename, rm } from "node:fs/promises";

export const hash = (bytes: string | Uint8Array) => Bun.hash(bytes).toString(36);

export function contentCache(root: string, kind: "images" | "http" | "data" | "og", pattern: string) {
  const base = Bun.env.VERCEL === "1" ? ".vercel/cache/bloodjet" : ".bloodjet-cache";
  const directory = `${base}/${kind}/`;
  const unused = new Set(
    [...new Bun.Glob(directory + pattern).scanSync({ cwd: root })].map((p) => p.replaceAll("\\", "/")),
  );
  const entries = new Map<string, { path: string; digest: string }>();
  for (const path of unused) {
    const [source, digest, ext] = path.slice(directory.length).split(/[-.]/);
    if (ext) entries.set(source + "." + ext, { path, digest });
  }
  return {
    async read(source: string, ext: string) {
      const entry = entries.get(source + "." + ext);
      if (!entry) return;
      const bytes = await Bun.file(root + "/" + entry.path)
        .bytes()
        .catch((error: Bun.SystemError) => {
          if (error.code !== "ENOENT") throw error;
        });
      if (!bytes || hash(bytes) !== entry.digest) return;
      unused.delete(entry.path);
      return { bytes, digest: entry.digest };
    },
    async write(source: string, ext: string, bytes: Uint8Array) {
      const digest = hash(bytes);
      const path = directory + source + "-" + digest + "." + ext;
      const target = root + "/" + path;
      const temp = target + "." + Bun.randomUUIDv7();
      await Bun.write(temp, bytes);
      await rename(temp, target);
      const old = entries.get(source + "." + ext);
      if (old) unused.add(old.path);
      unused.delete(path);
      entries.set(source + "." + ext, { path, digest });
    },
    async prune() {
      if (!unused.size) return;
      await Promise.all([...unused].map((path) => rm(root + "/" + path, { force: true })));
    },
  };
}

type JSONValue = null | boolean | number | string | JSONValue[] | { [key: string]: JSONValue };
const loads = new Map<string, Promise<unknown>>();

/** Cache explicitly public build data. Never pass request-specific or private data. */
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
