import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

const MARK_PNG = join(import.meta.dir, "..", "templates", "mark.png");
let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.live-assets-" + Bun.randomUUIDv7();
  mkdirSync(root, { recursive: true });
  copyFileSync(MARK_PNG, join(root, "mark.png"));
});

afterEach(async () => {
  await rmSafe(root);
});

test("live pages and layouts with an imported mark.png never 500, reuse assets built on any page, and gracefully warn on ./ paths from data", async () => {
  await write(
    "site.tsx",
    `import { Defer, type Site } from "bloodjet";
    import mark from "./mark.png";
    const rows = [{ image: "./not-in-static.png" }, { image: "./missing-defer.png" }];
    export default {
      layout: ({ children }) => (
        <>
          <header><img src={mark} width={28} height={28} alt="Brand" /></header>
          {children}
        </>
      ),
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Static OK</h1><img src={mark} width={28} height={28} alt="Home" /></main> },
        { path: "/login", render: () => <main><h1>Live Login</h1></main> },
        {
          path: "/live-reuse/",
          layout: false,
          render: () => (
            <main>
              <h1>Reuse</h1>
              <img id="exact" src={mark} width={28} height={28} alt="Exact" />
              <img id="diff-width" src={mark} width={48} height={48} alt="Diff" />
            </main>
          ),
        },
        {
          path: "/live-unbuilt/",
          layout: false,
          render: () => (
            <main>
              <h1>Unbuilt</h1>
              <img src={rows[0].image} width={32} height={32} alt="Missing" />
            </main>
          ),
        },
        {
          path: "/live-defer/",
          layout: false,
          render: () => (
            <main>
              <Defer fallback={<span>loading</span>}>
                {async () => (
                  <div>
                    <img src={mark} width={28} height={28} alt="DeferMark" />
                    <img src={rows[1].image} width={20} height={20} alt="DeferMissing" />
                  </div>
                )}
              </Defer>
            </main>
          ),
        },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const open of [start, dev]) {
      using srv = await open(root, 0);
      const base = srv.url.origin;

      // 1) Shared Layout <img src={mark}> on live /login (no static body) -> 200 with real /_bloodjet/ asset
      const rLogin = await fetch(base + "/login");
      expect(rLogin.status).toBe(200);
      const loginHtml = await rLogin.text();
      expect(loginHtml).toContain("Live Login");
      const loginImg = loginHtml.match(/<img[^>]+src="(\/_bloodjet\/[^"]+)"/)?.[1];
      expect(loginImg).toBeTruthy();
      expect((await fetch(base + loginImg!)).status).toBe(200);

      // 2) Live page without layout reusing mark.png built on static / (exact width AND different width) -> 200 with /_bloodjet/ URL
      const rReuse = await fetch(base + "/live-reuse/");
      expect(rReuse.status).toBe(200);
      const reuseHtml = await rReuse.text();
      expect(reuseHtml).toContain("Reuse");
      const reuseImgs = [...reuseHtml.matchAll(/<img[^>]+src="(\/_bloodjet\/[^"]+)"/g)].map((m) => m[1]);
      expect(reuseImgs.length).toBe(2);
      expect((await fetch(base + reuseImgs[0]!)).status).toBe(200);
      expect((await fetch(base + reuseImgs[1]!)).status).toBe(200);

      // 3) Live page with ./not-in-static.png from data -> 200 (NEVER 500!), keeps <img>, warns once
      const rUnbuilt1 = await fetch(base + "/live-unbuilt/");
      expect(rUnbuilt1.status).toBe(200);
      const unbuiltHtml = await rUnbuilt1.text();
      expect(unbuiltHtml).toContain("Unbuilt");
      expect(unbuiltHtml).toContain('src="./not-in-static.png"');
      await fetch(base + "/live-unbuilt/"); // second request must not duplicate warning

      // 4) Live <Defer> with both built mark.png and ./missing-defer.png from data -> 200 cleanly
      const rDefer = await fetch(base + "/live-defer/");
      expect(rDefer.status).toBe(200);
      const deferHtml = await rDefer.text();
      expect(deferHtml).toContain('src="/_bloodjet/');
      expect(deferHtml).toContain('src="./missing-defer.png"');
    }

    const unbuiltWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes("./not-in-static.png"));
    expect(unbuiltWarns.length, "one from each server").toBe(2);
    expect(String(unbuiltWarns[0]![0])).toContain("/live-unbuilt/");
  } finally {
    warnSpy.mockRestore();
  }
});
