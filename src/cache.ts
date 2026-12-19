import { rename, rm } from "node:fs/promises";

export const hash = (bytes: string | Uint8Array) => Bun.hash(bytes).toString(36);

export function contentCache(root: string, kind: "images" | "http", pattern: string) {
  const base = Bun.env.VERCEL === "1" ? ".vercel/cache/halftone" : ".halftone-cache";
  const directory = `${base}/${kind}/`;
  const unused = new Set(new Bun.Glob(directory + pattern).scanSync({ cwd: root }));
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
      unused.delete(path);
      entries.set(source + "." + ext, { path, digest });
    },
    async prune() {
      for (const path of unused) await rm(root + "/" + path, { force: true });
    },
  };
}
