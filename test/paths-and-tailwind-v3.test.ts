/** @jsxImportSource preact */
import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compile, publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import { rmSafe } from "./_platform";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");
const fixturePng = join(import.meta.dir, "fixture.png");

function mkSite(files: Record<string, string>) {
  const dir = mkdtempSync(join(import.meta.dir, ".paths-tw3-"));
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
  symlinkSync(join(repoRoot, "node_modules/@types"), join(dir, "node_modules/@types"));
  symlinkSync(repoRoot, join(dir, "node_modules/bloodjet"));
  // Symlink tailwindcss if present in repo or global cache (skip Tailwind test gracefully if absent)
  for (const cand of [join(repoRoot, "node_modules/tailwindcss")]) {
    try {
      symlinkSync(cand, join(dir, "node_modules/tailwindcss"));
    } catch {}
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "ptw-test", private: true, type: "module" }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

describe("@/ tsconfig paths in Markdown/code, public/ assets, Tailwind v3 @tailwind + @config, and paginated duplicate-title hints", () => {
  test("code resolves tsconfig @/ aliases, and Markdown & frontmatter images lie beside their file", async () => {
    const dir = mkSite({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          jsx: "react-jsx",
          jsxImportSource: "preact",
          paths: { "@/*": ["./src/*"] },
        },
      }),
      "public/robots-extra.txt": "ok",
      "src/lib/label.ts": 'export const LABEL = "ALIAS_WORKS";\n',
      "content/blog/hello.md": `---
title: Hello Alias
date: 2026-01-01
image: "./hero.png"
---

Body image: ![Hero](./hero.png)
`,
      "site.tsx": `import type { Site } from "bloodjet";
import { defineCollection } from "bloodjet/content";
import { LABEL } from "@/lib/label";
import heroImg from "@/assets/hero.png";

const posts = defineCollection({ dir: "content/blog", basePath: "/blog" });

export default {
  origin: "https://example.com",
  meta: { title: "Alias", description: "Alias test" },
  pages: [
    {
      path: "/",
      meta: { title: "Home", description: "Home" },
      body: <main><h1>{LABEL}</h1><img id="code-img" src={heroImg} alt="CodeHero" /></main>,
    },
    ...(await posts.pages()),
  ],
} satisfies Site;
`,
    });
    try {
      mkdirSync(join(dir, "src/assets"), { recursive: true });
      for (const folder of ["src/assets", "content/blog"]) copyFileSync(fixturePng, join(dir, folder, "hero.png"));

      const files = await compile(dir);
      const home = await files.get("/index.html")!.text();
      const post = await files.get("/blog/hello/index.html")!.text();
      expect(home).toContain("<h1>ALIAS_WORKS</h1>");
      expect(home).toContain('width="192" height="137"');
      expect(post).toContain('alt="Hero"');
      expect(post).toContain('width="192" height="137"');
      expect(post).not.toContain("./hero.png");
      expect(await files.get("/robots-extra.txt")?.text()).toBe("ok");
    } finally {
      await rmSafe(dir);
    }
  });

  test("Tailwind v3 @tailwind directives and tailwind.config.js auto-load via @config", async () => {
    const dir = mkSite({
      "tailwind.config.js": `export default {
  theme: {
    extend: {
      colors: {
        brand: "#123456",
      },
    },
  },
};
`,
      "style.css": `@tailwind base;
@tailwind components;
@tailwind utilities;
`,
      "site.tsx": `import type { Site } from "bloodjet";
export default {
  origin: "https://example.com",
  style: "style.css",
  meta: { title: "TW3", description: "TW3" },
  pages: [{ path: "/", meta: { title: "TW3", description: "TW3" }, body: <main><h1 class="text-brand font-bold">TW3</h1></main> }],
} satisfies Site;
`,
    });
    try {
      // Install tailwindcss in temp site only if not already symlinked
      const hasTw = await Bun.file(join(dir, "node_modules/tailwindcss/package.json")).exists();
      if (!hasTw) {
        const inst = Bun.spawnSync([process.execPath, "add", "tailwindcss"], {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
        });
        if (inst.exitCode !== 0) throw new Error("Failed to install tailwindcss: " + inst.stderr.toString());
      }
      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();
      let allCss = html;
      for (const [k, b] of files) if (k.endsWith(".css")) allCss += await b.text();
      expect(allCss).toContain("#123456");
      expect(allCss).toContain("text-brand");
    } finally {
      await rmSafe(dir);
    }
  }, 45_000);

  test("Tailwind takes no words from the files that Bloodjet makes in the project", async () => {
    const made = [".bloodjet/docker/server.js", ".bloodjet-cache/old.js"];
    const dir = mkSite({
      ...Object.fromEntries(made.map((file) => [file, 'export const old = "p-[77px]";'])),
      "lib/used.js": 'export const used = "p-[55px]";',
      "style.css": '@import "tailwindcss";\n@source "./**/*.js";\n',
      "site.tsx": `export default { style: "style.css", pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }] };`,
    });
    try {
      let css = "";
      for (const [name, file] of await compile(dir)) if (/\.(?:css|html)$/.test(name)) css += await file.text();
      expect(css).toContain("55px");
      expect(css).not.toContain("77px");
    } finally {
      await rmSafe(dir);
    }
  });

  test("paginated duplicate-title check suggests adding Page N", async () => {
    const dir = mkSite({
      "site.tsx": `import type { Site } from "bloodjet";
export default {
  origin: "https://example.com",
  meta: { title: "Blog", description: "Blog" },
  pages: [
    { path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Home</h1></main> },
    { path: "/blog/", meta: { title: "Blog", description: "Page 1" }, body: <main><h1>Blog</h1></main> },
    { path: "/blog/page/2/", meta: { title: "Blog", description: "Page 2" }, body: <main><h1>Blog 2</h1></main> },
  ],
} satisfies Site;
`,
    });
    try {
      await publish(dir);
      const report = await auditSite(dir);
      const dup = report.issues.find((i) => i.kind === "duplicate-title");
      expect(dup).toBeDefined();
      expect(dup?.fix).toContain("Page 2");
    } finally {
      await rmSafe(dir);
    }
  });
});
