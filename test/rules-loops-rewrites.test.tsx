import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.rules-loops-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

test("trailing-slash redirect self-loop does not infinite-loop, and internal rewrite serves target without 308 target leak", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      basePath: "/app",
      trailingSlash: true,
      redirects: [
        { from: "/old/", to: "/old", status: 301 },
      ],
      rewrites: [
        { from: "/alias/", to: "/internal-target" },
        { from: "/live-alias/", to: "/internal-live" },
      ],
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        { path: "/old/", meta: { title: "Old" }, body: <main>OLD-PAGE</main> },
        { path: "/internal-target/", meta: { title: "Target" }, body: <main>STATIC-TARGET</main> },
        { path: "/internal-live/", render: () => <main>LIVE-TARGET</main> },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  for (const open of [start, dev]) {
    using srv = await open(root, 0);
    const get = (p: string) => fetch(new URL(p, srv.url), { redirect: "manual" });

    // 1) /app/old/ must NOT redirect to /app/old (which would 308 back to /app/old/ forever); it serves 200 directly.
    const rOld = await get("/app/old/");
    expect(rOld.status).toBe(200);
    expect(await rOld.text()).toContain("OLD-PAGE");

    // 2) Internal rewrite to /internal-target (missing trailing slash) serves 200 transparently (no 308 leaking /app/internal-target/)
    const rAlias = await get("/app/alias/");
    expect(rAlias.status).toBe(200);
    expect(rAlias.headers.get("location")).toBeNull();
    expect(await rAlias.text()).toContain("STATIC-TARGET");

    // 3) Same for internal rewrite to a live page
    const rLiveAlias = await get("/app/live-alias/");
    expect(rLiveAlias.status).toBe(200);
    expect(rLiveAlias.headers.get("location")).toBeNull();
    expect(await rLiveAlias.text()).toContain("LIVE-TARGET");
  }
});

test("trailingSlash: false also avoids /old -> /old/ -> /old self-loop and rewrites transparently", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      trailingSlash: false,
      redirects: [{ from: "/old", to: "/old/", status: 301 }],
      rewrites: [{ from: "/alias", to: "/secret-dest/" }],
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        { path: "/old/", meta: { title: "Old" }, body: <main>NOSLASH-OLD</main> },
        { path: "/secret-dest/", meta: { title: "Dest" }, body: <main>NOSLASH-DEST</main> },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  for (const open of [start, dev]) {
    using srv = await open(root, 0);
    const get = (p: string) => fetch(new URL(p, srv.url), { redirect: "manual" });

    const rOld = await get("/old");
    expect(rOld.status).toBe(200);
    expect(await rOld.text()).toContain("NOSLASH-OLD");

    const rAlias = await get("/alias");
    expect(rAlias.status).toBe(200);
    expect(rAlias.headers.get("location")).toBeNull();
    expect(await rAlias.text()).toContain("NOSLASH-DEST");
  }
});
