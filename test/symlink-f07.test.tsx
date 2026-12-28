import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
let outsideDir: string;

beforeEach(() => {
  const id = Bun.randomUUIDv7();
  root = import.meta.dir + "/.symlink-root-" + id;
  outsideDir = import.meta.dir + "/.symlink-outside-" + id;
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE_FILE");
});

afterEach(async () => {
  await rmSafe(root);
  await rmSafe(outsideDir);
});

test("F-07: start() refuses symlinks escaping dist/ or .bloodjet-cache/prev-assets/", async () => {
  await Bun.write(
    join(root, "site.tsx"),
    `import type { Site } from "bloodjet";
    export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }] } satisfies Site;`,
  );
  await publish(root);

  // Plant escaping symlinks in dist/ (file + dir) and .bloodjet-cache/prev-assets/
  symlinkSync(join(outsideDir, "secret.txt"), join(root, "dist", "sym_secret.txt"));
  symlinkSync(outsideDir, join(root, "dist", "sym_dir"));
  const prevDir = join(root, ".bloodjet-cache", "prev-assets");
  mkdirSync(prevDir, { recursive: true });
  symlinkSync(join(outsideDir, "secret.txt"), join(prevDir, "escape.js"));

  using srv = await start(root, 0);
  const base = srv.url.origin;

  for (const path of ["/sym_secret.txt", "/sym_dir/secret.txt", "/_bloodjet/escape.js"]) {
    const res = await fetch(base + path);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("TOP_SECRET_OUTSIDE_FILE");
  }
});
