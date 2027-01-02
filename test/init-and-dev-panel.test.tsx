import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { init } from "../src/build/init";
import { dev } from "../src/dev/server";
import { rmSafe } from "./_platform";

let root: string;

beforeEach(() => {
  root = import.meta.dir + "/.init-panel-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

test("bloodjet init .gitignore ignores what is secret or made again, and keeps .env.example", async () => {
  await init(root, { json: true });
  const gitignore = await Bun.file(join(root, ".gitignore")).text();
  const lines = gitignore.split("\n");
  // Bloodjet makes the types in .bloodjet/ again, and the two builds hold the key that signs forms.
  for (const name of [".env", ".env.*", "dist/", ".bloodjet/", ".bloodjet-*/", "dist-binary/", ".vercel/"])
    expect(lines).toContain(name);
  expect(lines).toContain("!.env.example");
});

test("F-14a: GET /_bloodjet/panel with invalid path returns 400 cleanly instead of throwing", async () => {
  await Bun.write(
    join(root, "site.tsx"),
    `import type { Site } from "bloodjet";
    export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }] } satisfies Site;`,
  );
  using srv = dev(root, 0);
  await fetch(srv.url.origin + "/");

  for (const bad of ["//example.com", "https://example.com", "/a/../../etc/passwd", "/bad\\path"]) {
    const res = await fetch(`${srv.url.origin}/_bloodjet/panel?path=${encodeURIComponent(bad)}`);
    expect(res.status).toBe(400);
  }

  // Valid path still returns 200 JSON
  const ok = await fetch(`${srv.url.origin}/_bloodjet/panel?path=/`);
  expect(ok.status).toBe(200);
});
