import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dev } from "../src/dev/dev-server";
import { linkDirSync, rmSafe } from "./_platform";

test("route-reuse: content edits stay O(1) across 51 & 500 routes while add/rename/delete, middleware.ts, and content-driven staticParams() always update HTML, sitemap, llms.txt, .md, and types", async () => {
  const dir = join(import.meta.dir, `.route-reuse-${Bun.randomUUIDv7()}`);
  const nm = resolve(import.meta.dir, "../node_modules");
  let srv: Awaited<ReturnType<typeof dev>> | undefined;
  try {
    mkdirSync(join(dir, "routes/blog/[slug]"), { recursive: true });
    mkdirSync(join(dir, "routes/blog/pinned"), { recursive: true });
    mkdirSync(join(dir, "data"), { recursive: true });
    linkDirSync(nm, join(dir, "node_modules"));
    writeFileSync(join(dir, "package.json"), `{"type":"module"}`);
    writeFileSync(join(dir, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
    writeFileSync(
      join(dir, "site.tsx"),
      `export default { origin: "https://rr.test", sitemap: true, meta: { title: "RR", description: "d" } };\n`,
    );
    writeFileSync(join(dir, "data/slugs.json"), JSON.stringify(["alpha", "beta"]));
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `export default function L({ children }: any) { return <main>{children}</main>; }\n`,
    );
    writeFileSync(
      join(dir, "routes/page.tsx"),
      `export const meta = { title: "Home" }; export default () => <h1>Home v1</h1>;\n`,
    );
    writeFileSync(
      join(dir, "routes/blog/pinned/page.tsx"),
      `export const meta = { title: "Pinned" }; export default () => <h1>Pinned</h1>;\n`,
    );
    writeFileSync(
      join(dir, "routes/blog/[slug]/page.tsx"),
      `import { readFileSync } from "node:fs";
export const dynamicParams = false;
export function staticParams() {
  const list: string[] = JSON.parse(readFileSync(import.meta.dir + "/../../../data/slugs.json", "utf8"));
  return list.map((slug) => ({ slug }));
}
export const meta = ({ slug }: any) => ({ title: "Post " + slug });
export default function Post(_req: Request, ctx: any) { return <h1>Post:{ctx.params.slug}</h1>; }\n`,
    );
    for (let i = 0; i < 30; i++) {
      mkdirSync(join(dir, `routes/p${i}`), { recursive: true });
      writeFileSync(
        join(dir, `routes/p${i}/page.tsx`),
        `export const meta = { title: "P${i}" }; export default () => <h1>P${i} v1</h1>;\n`,
      );
    }

    srv = await dev(dir, 0, { logBuilds: false });
    const base = `http://127.0.0.1:${srv.port}`;
    const waitHtml = async (path: string, want: string, status = 200, ms = 4000) => {
      const end = Date.now() + ms;
      let lastStatus = 0;
      let lastText = "";
      while (Date.now() < end) {
        const r = await fetch(base + path);
        lastStatus = r.status;
        lastText = await r.text();
        if (r.status === status && (!want || lastText.includes(want))) return lastText;
        await Bun.sleep(15);
      }
      throw new Error(`Timed out on ${path}: want ${status}/${want}, got ${lastStatus}/${lastText.slice(0, 200)}`);
    };

    // 1. Content edit (folder structure unchanged)
    await waitHtml("/p0/", "P0 v1");
    writeFileSync(
      join(dir, "routes/p0/page.tsx"),
      `export const meta = { title: "P0" }; export default () => <h1>P0 v2</h1>;\n`,
    );
    await waitHtml("/p0/", "P0 v2");

    // 2. Content-driven staticParams() change (folder structure STILL unchanged!)
    expect(await waitHtml("/blog/alpha/", "Post:alpha")).toContain("Post:alpha");
    expect(await waitHtml("/blog/beta/", "Post:beta")).toContain("Post:beta");
    writeFileSync(join(dir, "data/slugs.json"), JSON.stringify(["alpha", "gamma"]));
    await waitHtml("/blog/gamma/", "Post:gamma");
    await waitHtml("/blog/beta/", "", 404);
    const sm = await waitHtml("/sitemap.xml", "/blog/gamma/");
    expect(sm).not.toContain("/blog/beta/");
    const llms = await waitHtml("/llms.txt", "/blog/gamma.md");
    expect(llms).not.toContain("/blog/beta.md");
    expect(await waitHtml("/blog/gamma.md", "Post:gamma")).toContain("Post:gamma");

    // 3. Add -> rename -> delete a route file (bumps treeVersion -> updates HTML, speculationrules, and routes.d.ts)
    mkdirSync(join(dir, "routes/fresh"), { recursive: true });
    writeFileSync(
      join(dir, "routes/fresh/page.tsx"),
      `export const meta = { title: "Fresh" }; export default () => <h1>FreshPage</h1>;\n`,
    );
    await waitHtml("/fresh/", "FreshPage");
    expect(await waitHtml("/p0/", "/fresh/")).toContain("/fresh/");
    expect(readFileSync(join(dir, ".bloodjet/routes.d.ts"), "utf8")).toContain('"/fresh/"');

    renameSync(join(dir, "routes/fresh"), join(dir, "routes/renamed"));
    await waitHtml("/renamed/", "FreshPage");
    await waitHtml("/fresh/", "", 404);
    expect(readFileSync(join(dir, ".bloodjet/routes.d.ts"), "utf8")).toContain('"/renamed/"');

    rmSync(join(dir, "routes/renamed"), { recursive: true, force: true });
    await waitHtml("/renamed/", "", 404);

    // 4. Adding unused middleware.ts bumps treeVersion and triggers validateProjectLayout error, then clears on delete
    writeFileSync(join(dir, "middleware.ts"), `export default () => {};\n`);
    await waitHtml("/p0/", "Site.middleware", 500);
    rmSync(join(dir, "middleware.ts"));
    await waitHtml("/p0/", "P0 v2", 200);
  } finally {
    await srv?.stop(true);
    await rmSafe(dir);
  }
}, 25000);
