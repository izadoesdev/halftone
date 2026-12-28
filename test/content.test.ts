import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { h, type ComponentChildren } from "preact";
import { renderToString } from "preact-render-to-string";
import { compile, publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import {
  checkLinks,
  ContentSyntaxError,
  ContentValidationError,
  defineCollection,
  FrontmatterError,
  parseFrontmatter,
  renderMarkdown,
  type StandardSchemaV1,
} from "../src/content/index";
import { renderMdx } from "../src/content/mdx";
import { searchContent } from "../src/content/search";
import { devSite } from "../src/dev/site";
import { start } from "../src/server/serve";

let root: string;
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

beforeEach(async () => {
  root = join(import.meta.dir, `.content-${Bun.randomUUIDv7()}`);
  await mkdir(root, { recursive: true });
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

function makePostSchema(): StandardSchemaV1<
  unknown,
  {
    title: string;
    date?: string;
    tags: string[];
    draft: boolean;
    lang?: string;
    description?: string;
    slug?: string;
    noindex?: boolean;
    searchable?: boolean;
    image?: string;
  }
> {
  return {
    "~standard": {
      version: 1,
      validate(raw: unknown) {
        if (!raw || typeof raw !== "object") return { issues: [{ message: "Expected object" }] };
        const o = raw as Record<string, unknown>;
        const issues: { message: string; path?: PropertyKey[] }[] = [];
        if (typeof o.title !== "string" || !o.title.trim()) {
          issues.push({ message: "Required string", path: ["title"] });
        }
        if (o.tags !== undefined && (!Array.isArray(o.tags) || !o.tags.every((t) => typeof t === "string"))) {
          issues.push({ message: "Expected string array", path: ["tags"] });
        }
        if (issues.length) return { issues };
        return {
          value: {
            title: o.title as string,
            date: typeof o.date === "string" ? o.date : undefined,
            tags: Array.isArray(o.tags) ? (o.tags as string[]) : [],
            draft: Boolean(o.draft),
            lang: typeof o.lang === "string" ? o.lang : undefined,
            description: typeof o.description === "string" ? o.description : undefined,
            slug: o.slug !== undefined ? String(o.slug) : undefined,
            noindex: Boolean(o.noindex),
            searchable: o.searchable === undefined ? true : Boolean(o.searchable),
            image: typeof o.image === "string" ? o.image : undefined,
          },
        };
      },
    },
  };
}

describe("parseFrontmatter", () => {
  test("parses YAML via Bun.YAML, handles BOM, CRLF, empty, and missing frontmatter", () => {
    const raw =
      '\uFEFF---\r\ntitle: "Hello: \\"Bloodjet\\""\r\ncount: 42\r\ndate: 2026-12-27\r\ntags: [bun, fast]\r\n---\r\n# Body\r\n';
    const parsed = parseFrontmatter(raw);
    expect(parsed.data).toEqual({
      title: 'Hello: "Bloodjet"',
      count: 42,
      date: "2026-12-27",
      tags: ["bun", "fast"],
    });
    expect(parsed.body).toBe("# Body\n");
    expect(parsed.bodyLine).toBe(7);
    expect(parseFrontmatter("# No FM\n")).toEqual({ data: {}, body: "# No FM\n", bodyLine: 1 });
    expect(parseFrontmatter("---\n---\nBody")).toEqual({ data: {}, body: "Body", bodyLine: 3 });
  });

  test("reports actionable FrontmatterError with file path, line number, snippet, and fix", () => {
    expect(() => parseFrontmatter("---\ntitle: Unclosed\nbody", "content/post.md")).toThrow(FrontmatterError);

    try {
      parseFrontmatter("---\ntitle: Good\nmeta:\n\tbad: tab\n---\n", "content/tab.md");
      expect.unreachable();
    } catch (e) {
      const err = e as FrontmatterError;
      expect(err).toBeInstanceOf(FrontmatterError);
      expect(err.line).toBe(4);
      expect(err.message).toContain("content/tab.md:4");
      expect(err.message).toContain("Replace tabs with spaces");
    }

    try {
      parseFrontmatter("---\ntitle: Good\ntags: [a, b\n---\n", "content/broken.md");
      expect.unreachable();
    } catch (e) {
      const err = e as FrontmatterError;
      expect(err.line).toBe(3);
      expect(err.message).toContain("content/broken.md:3");
      expect(err.message).toContain("tags: [a, b");
    }

    expect(() => parseFrontmatter("---\n- a\n- b\n---\n", "arr.md")).toThrow(FrontmatterError);
    expect(() => parseFrontmatter("---\n__proto__:\n  polluted: true\n---\n", "proto.md")).toThrow(FrontmatterError);
    expect(() => parseFrontmatter("---\nnested:\n  constructor: bad\n---\n", "ctor.md")).toThrow(FrontmatterError);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("renderMarkdown security, RTL, hooks, and strict local image validation", () => {
  test("neutralizes all 14+ hostile Markdown XSS payloads (verified via HTMLRewriter)", () => {
    const hostile = `<script>alert(1)</script> <img src=x onerror=alert(1)> <Unknown a="1">hi</Unknown>
[a](javascript:alert(1)) [b](JaVaScRiPt&colon;alert(1)) [c](&#106;avascript:alert(1))
[d]( java\nscript:alert(1)) [e](data:text/html,<script>1</script>) <javascript:alert(1)>
[f](java&Tab;script:alert(1)) [g](\x01javascript:alert(1)) ![i](javascript:alert(1))
[h](https://ok.com "t\\" onclick=\\"alert(1)")
[r]: javascript:alert(1)
[r] <a href="javascript:alert(1)">z</a>
![svg](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+)
![okpng](data:image/png;base64,iVBORw0KGgo=)

\`\`\`js onload=alert(1)
const a = "<b>";
\`\`\`

| a | b |
|---|---|
| 1 | <b>2</b> |
`;
    const res = renderMarkdown(hostile);
    const bad: [string, string, string][] = [];
    new HTMLRewriter()
      .on("*", {
        element(el) {
          for (const [k, v] of el.attributes) {
            const dec = v
              .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
              .replace(/&#(\d+);?/g, (_, d) => String.fromCharCode(Number(d)))
              .replace(/&colon;/gi, ":")
              .replace(/&tab;/gi, "\t")
              .replace(/[\s\x00-\x1f]/g, "");
            if (/^on/i.test(k) || /^(?:javascript|data:text|data:image\/svg|vbscript)/i.test(dec)) {
              bad.push([el.tagName, k, v]);
            }
          }
        },
      })
      .transform(res.html);

    expect(bad).toEqual([]);
    expect(res.html).not.toContain("<script>");
    expect(res.html).toContain("&lt;b&gt;2&lt;/b&gt;");
    expect(res.html).toContain('href="https://ok.com"');
    expect(res.html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  });

  test("allowHtml permits trusted HTML while blocking script tags, on* handlers, and dangerous URLs", () => {
    const md = `<figure><img src="/pic.png" alt="ok" onerror="alert(1)"/><figcaption onclick=alert(2)>Cap</figcaption></figure>
<script>alert(3)</script>
<a href=javascript:alert(4)>bad</a>

[bad md](javascript:alert(5))`;
    const res = renderMarkdown(md, { allowHtml: true });
    expect(res.html).toContain("<figure>");
    expect(res.html).toContain("<figcaption>Cap</figcaption>");
    expect(res.html).not.toContain("onerror");
    expect(res.html).not.toContain("onclick");
    expect(res.html).not.toContain("<script>");
    expect(res.html).not.toContain("javascript:");
  });

  test("handles RTL (Arabic, Hebrew), CJK headings, TOC, reading time, and highlight/math hooks", () => {
    const seenMeta: string[] = [];
    const md = `# مرحبا بالعالم

هذا نص عربي مع كود \`const x = 1\` و \`$not_math$\` وسعر $5 or $10.

## مَرْحَبًا بِالعَالَم

## שלום עולם

## 日本語の見出し

Inline $E = mc^2$ and block:

$$
\\int_0^\\infty e^{-x^2} dx
$$

\`\`\`ts file="demo.ts"
const ok = a < b;
\`\`\`
`;
    const res = renderMarkdown(md, {
      highlight(code, lang, meta) {
        seenMeta.push(meta ?? "");
        return `<pre class="shiki" data-lang="${lang}"><code>${Bun.escapeHTML(code.trim())}</code></pre>`;
      },
      math(tex, display) {
        return display
          ? `<div class="katex-display">${Bun.escapeHTML(tex)}</div>`
          : `<span class="katex">${Bun.escapeHTML(tex)}</span>`;
      },
    });
    expect(res.toc.map((t) => t.id)).toEqual(["مرحبا-بالعالم", "مرحبا-بالعالم-1", "שלום-עולם", "日本語の見出し"]);
    expect(res.readingTime.words).toBeGreaterThan(15);
    expect(seenMeta).toEqual(['file="demo.ts"']);
    expect(res.html).toContain('<span class="katex">E = mc^2</span>');
    expect(res.html).toContain('<div class="katex-display">\\int_0^\\infty e^{-x^2} dx</div>');
    expect(res.html).toContain("$5 or $10");
    expect(res.html).toContain("<code>$not_math$</code>");
  });

  test("strictly validates local images: rejects non-images, content-folder escape, and missing files with file:line", async () => {
    const contentDir = join(root, "content/blog");
    await mkdir(contentDir, { recursive: true });
    await writeFile(join(root, "notes.txt"), "SECRET");
    await writeFile(join(root, "outside.png"), PNG_1X1);
    await writeFile(join(contentDir, "ok.png"), PNG_1X1);

    const opts = {
      filePath: join(contentDir, "post.md"),
      fileDir: contentDir,
      contentDir,
      rootDir: root,
      lineOffset: 5,
    };

    // Valid co-located image works
    const ok = renderMarkdown("Line 1\n![Ok](./ok.png)\n", opts);
    expect(ok.html).toContain('src="./content/blog/ok.png"');
    expect(ok.html).toContain('data-avif=""');

    // Non-image file (../../notes.txt) fails with file:line
    try {
      renderMarkdown("Line 1\n![Secret](../../notes.txt)\n", opts);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ContentSyntaxError);
      expect((e as ContentSyntaxError).line).toBe(6);
      expect((e as ContentSyntaxError).message).toContain("post.md:6");
      expect((e as ContentSyntaxError).message).toContain("unsupported image");
    }

    // Image outside content folder fails by default, allowed only with allowOutsideImages: true
    expect(() => renderMarkdown("![Out](../../outside.png)\n", opts)).toThrow(/escapes content folder/);
    const allowed = renderMarkdown("![Out](../../outside.png)\n", { ...opts, allowOutsideImages: true });
    expect(allowed.html).toContain('src="./outside.png"');

    // Missing co-located image fails with exact file:line
    try {
      renderMarkdown("Line 1\nLine 2\n![Missing](./nope.png)\n", opts);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ContentSyntaxError);
      expect((e as ContentSyntaxError).line).toBe(7);
      expect((e as ContentSyntaxError).message).toContain("post.md:7");
      expect((e as ContentSyntaxError).message).toContain("missing image");
    }
  });
});

describe("MDX strictness, .md vs .mdx rule, and optional @mdx-js/mdx hook", () => {
  const Callout = ({
    type = "note",
    count,
    children,
  }: {
    type?: string;
    count?: number;
    children?: ComponentChildren;
  }) => h("aside", { class: `callout-${type}`, "data-count": count }, children);
  const Badge = ({ label, active }: { label: string; active?: boolean }) =>
    h("span", { class: active ? "badge active" : "badge" }, label);

  test("renderMdx renders allowlisted components with literal props and fails loudly on unsupported syntax", () => {
    const good = `# Guide\n\n<Callout type="warn" count={3}>\nHello **world** <Badge label="v2" active />.\n</Callout>\n\n\`\`\`tsx\n<Callout type={process.env.HOME} />\n\`\`\`\n\n<Unknown>escaped</Unknown>\n`;
    const res = renderMdx(good, { components: { Callout, Badge }, filePath: "doc.mdx", lineOffset: 4 });
    expect(res.html).toContain('class="callout-warn"');
    expect(res.html).toContain('data-count="3"');
    expect(res.html).toContain('<span class="badge active">v2</span>');
    expect(res.html).toContain("&lt;Unknown&gt;");

    // Arbitrary JS expression MUST FAIL with file:line (never coerced to string!)
    try {
      renderMdx("Line 1\n<Badge label={process.env.HOME} />\n", {
        components: { Badge },
        filePath: "doc.mdx",
        lineOffset: 4,
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ContentSyntaxError);
      expect((e as ContentSyntaxError).line).toBe(5);
      expect((e as ContentSyntaxError).message).toContain("doc.mdx:5");
      expect((e as ContentSyntaxError).message).toContain("@mdx-js/mdx");
    }

    // Event handler & dangerouslySetInnerHTML MUST FAIL
    expect(() =>
      renderMdx('<Badge label="x" onClick="alert(1)" />', { components: { Badge }, filePath: "doc.mdx" }),
    ).toThrow(/Blocked prop "onClick"/);
    expect(() =>
      renderMdx('<Badge label="x" dangerouslySetInnerHTML={{__html:"<script>9</script>"}} />', {
        components: { Badge },
        filePath: "doc.mdx",
      }),
    ).toThrow(/Blocked prop "dangerouslySetInnerHTML"/);

    // ESM import / export / JSX comment / unclosed component MUST FAIL with file:line
    expect(() => renderMdx('import Foo from "./foo";\n\n# Hi', { components: { Badge }, filePath: "doc.mdx" })).toThrow(
      /Unsupported ESM import\/export in doc\.mdx:1/,
    );
    expect(() => renderMdx("export const x = 1;\n", { components: { Badge }, filePath: "doc.mdx" })).toThrow(
      /Unsupported ESM import\/export/,
    );
    expect(() => renderMdx("{/* comment */}\n", { components: { Badge }, filePath: "doc.mdx" })).toThrow(
      /Unsupported JSX comment/,
    );
    expect(() => renderMdx("<Callout>unclosed", { components: { Callout }, filePath: "doc.mdx" })).toThrow(
      /Unclosed <Callout>/,
    );
  });

  test("clear .md vs .mdx rule: .md stays pure Markdown (escapes tags & never loads mdx.ts), .mdx renders components or mdx hook", async () => {
    await mkdir(join(root, "content"), { recursive: true });
    await writeFile(join(root, "content/plain.md"), '---\ntitle: Plain\n---\n\nTag: <Badge label="x" />\n');
    await writeFile(join(root, "content/rich.mdx"), '---\ntitle: Rich\n---\n\nTag: <Badge label="v2" active />\n');

    const col = defineCollection({ dir: join(root, "content"), root, components: { Badge } });
    const plain = await col.get("plain");
    const rich = await col.get("rich");
    expect(plain!.html).toContain("&lt;Badge");
    expect(plain!.html).not.toContain('class="badge');
    expect(rich!.html).toContain('<span class="badge active">v2</span>');

    // Optional mdx hook handles custom compilation (e.g. @mdx-js/mdx)
    const hooked = defineCollection({
      dir: join(root, "content"),
      root,
      glob: "**/*.mdx",
      mdx: (src, { data }) => h("section", { "data-hooked": "yes" }, `${String(data.title)}:${src.trim()}`),
    });
    const [hEntry] = await hooked.all();
    expect(hEntry!.html).toContain('data-hooked="yes"');
    expect(hEntry!.html).toContain("Rich:");
  });
});

describe("Collections, multi-feeds, llms-full warning, prod islands, dev reload, links, search, and lazy loading", () => {
  test("full build + prod start: multi-feeds (RSS/Atom/JSON + prefix/category), llms-full warning, MDX island, and missing-asset page name", async () => {
    await mkdir(join(root, "content/blog/inside"), { recursive: true });
    await mkdir(join(root, "content/blog/insider"), { recursive: true });
    await writeFile(join(root, "content/blog/hero.png"), PNG_1X1);
    await writeFile(
      join(root, "counter.tsx"),
      `import { useState } from "preact/hooks";
import { island } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
function Counter({ start = 0 }: { start?: number }) {
  const [n, setN] = useState(start);
  return <button type="button" onClick={() => setN(n + 1)}>{n}</button>;
}
export default island(import.meta, Counter);
`,
    );
    await writeFile(
      join(root, "content/blog/first.md"),
      `---\ntitle: First Post\ndescription: Getting started.\ndate: 2026-12-20\nupdated: 2026-12-25\nauthor: Iza\ntags: [bun, release]\nimage: ./hero.png\n---\n\nWelcome! ![Hero](./hero.png)\n\n## Overview\n\nLong enough body for llms warning check.\n`,
    );
    await writeFile(
      join(root, "content/blog/inside/update.md"),
      `---\ntitle: Inside Update\ndescription: Compiler notes.\ndate: 2026-12-22\ntags: [compiler]\n---\n\n# Inside Update\n\nInternal compiler notes.\n`,
    );
    await writeFile(
      join(root, "content/blog/insider/other.md"),
      `---\ntitle: Insider Other\ndescription: Must not match /blog/inside prefix.\ndate: 2026-12-23\ntags: [other]\n---\n\n# Insider Other\n\nDifferent prefix.\n`,
    );
    await writeFile(
      join(root, "content/blog/draft.md"),
      `---\ntitle: Secret Draft\ndate: 2026-12-27\ndraft: true\n---\n\nDRAFTSECRET\n`,
    );
    await writeFile(
      join(root, "content/blog/interactive.mdx"),
      `---\ntitle: Interactive MDX\ndescription: Has an island.\ndate: 2026-12-24\nsearchable: false\n---\n\n# Interactive MDX\n\n<Counter start={7} />\n`,
    );
    await writeFile(
      join(root, "site.tsx"),
      `import type { Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
import { defineCollection } from ${JSON.stringify(join(import.meta.dir, "../src/content/index.ts"))};
import Counter from "./counter.tsx";

const blog = defineCollection({ dir: "content/blog", basePath: "/blog", components: { Counter } });
const posts = await blog.all();

export default {
  origin: "https://example.com",
  meta: { title: { default: "Blog", template: "%s · Blog" }, description: "Bloodjet blog." },
  llms: { maxFullBytes: 100 },
  feeds: {
    rss: [
      { title: "All RSS", description: "All posts" },
      { title: "Release RSS", description: "Releases", path: "/tags/release/rss.xml", category: "release" },
    ],
    atom: [
      { title: "All Atom", description: "All posts" },
      { title: "Inside Atom", description: "Inside section", path: "/inside/atom.xml", prefix: "/blog/inside" },
    ],
    json: { title: "JSON Feed", description: "JSON 1.1", path: "/feed.json", category: "release" },
  },
  pages: [
    {
      path: "/",
      meta: { title: "Home", description: "Home" },
      body: <main><h1>Blog</h1><ul>{posts.map((p) => <li><a href={p.url}>{String(p.data.title)}</a></li>)}</ul></main>,
    },
    {
      path: "/boom/",
      meta: { title: "Boom", description: "Throws on live" },
      body: <main><h1>Fallback</h1></main>,
      render() {
        throw new Error("boom-test");
      },
    },
    ...(await blog.pages(({ entry, Content }) => ({
      body: (
        <main>
          <article>
            {!entry.body.trimStart().startsWith("# ") && <h1>{String(entry.data.title)}</h1>}
            <Content />
          </article>
        </main>
      ),
    }))),
  ],
} satisfies Site;
`,
    );

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let files: Map<string, Blob>;
    try {
      files = await compile(root);
    } finally {
      console.warn = origWarn;
    }

    // llms-full.txt size warning fired!
    expect(warnings.some((w) => w.includes("/llms-full.txt"))).toBe(true);

    // Multi-feed verification + segment-bounded prefix (/blog/inside must NOT include /blog/insider!)
    const allRss = await files.get("/rss.xml")!.text();
    const relRss = await files.get("/tags/release/rss.xml")!.text();
    const insideAtom = await files.get("/inside/atom.xml")!.text();
    const jsonFeed = JSON.parse(await files.get("/feed.json")!.text());

    expect(allRss).toContain("First Post");
    expect(allRss).not.toContain("Secret Draft");
    expect(relRss).toContain("First Post");
    expect(relRss).not.toContain("Inside Update");
    expect(insideAtom).toContain("Inside Update");
    expect(insideAtom).not.toContain("Insider Other");
    expect(jsonFeed.version).toBe("https://jsonfeed.org/version/1.1");
    expect(jsonFeed.items.map((i: { title: string }) => i.title)).toEqual(["First Post"]);

    // Production publish + start: MDX island serves hydrated HTML and a 500 on /boom/ does not break the next request!
    await publish(root, { fast: true });
    const server = await start(root, 0);
    try {
      const r1 = await fetch(`${server.url}/blog/interactive/`);
      expect(r1.status).toBe(200);
      const html = await r1.text();
      expect(html).toContain("<!--$i:0:");
      expect(html).toContain("data-props=" + "'[{\"start\":7}]'");

      const rBoom = await fetch(`${server.url}/boom/`);
      expect(rBoom.status).toBe(500);

      const rAfter = await fetch(`${server.url}/blog/first/`);
      expect(rAfter.status).toBe(200);
      expect(await rAfter.text()).toContain("First Post");
    } finally {
      await server.stop();
    }

    // bloodjet check has 0 errors
    const audit = await auditSite(root);
    expect(audit.errors).toBe(0);

    // Non-collection missing local <img src="./missing.svg"> names the page path!
    const brokenRoot = join(root, "missing-img-site");
    await mkdir(brokenRoot, { recursive: true });
    await writeFile(
      join(brokenRoot, "site.tsx"),
      `import type { Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
export default {
  pages: [
    { path: "/", body: <h1>Home</h1> },
    { path: "/broken-img/", body: <main dangerouslySetInnerHTML={{ __html: '<img src="./missing.svg" alt="x"/>' }} /> },
  ],
} satisfies Site;
`,
    );
    await expect(compile(brokenRoot)).rejects.toThrow(/Page \/broken-img\/:.*missing\.svg/);
  });

  test("devSite picks up edits, additions, deletions, and shows drafts in dev", async () => {
    await mkdir(join(root, "content/notes"), { recursive: true });
    const notePath = join(root, "content/notes/hello.md");
    await writeFile(notePath, "---\ntitle: V1\n---\n\nInitial.\n");
    await writeFile(join(root, "content/notes/wip.md"), "---\ntitle: WIP\ndraft: true\n---\n\nDraft.\n");
    await writeFile(
      join(root, "site.tsx"),
      `import type { Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
import { defineCollection } from ${JSON.stringify(join(import.meta.dir, "../src/content/index.ts"))};
const notes = defineCollection({ dir: "content/notes", basePath: "/notes" });
export default {
  pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }, ...(await notes.pages())],
} satisfies Site;
`,
    );
    const ds = devSite(root);
    try {
      const s1 = await ds.load();
      expect(await s1.files.get("/notes/hello/index.html")!.text()).toContain("Initial.");
      expect(await s1.files.get("/notes/wip/index.html")!.text()).toContain("noindex");
      await writeFile(notePath, "---\ntitle: V2\n---\n\nUpdated!\n");
      const s2 = await ds.load();
      expect(await s2.files.get("/notes/hello/index.html")!.text()).toContain("Updated!");
      await unlink(join(root, "content/notes/wip.md"));
      const s3 = await ds.load();
      expect(s3.files.has("/notes/wip/index.html")).toBe(false);
    } finally {
      ds.close();
    }
  });

  test("schema validation, numeric slugs, duplicate slugs, external load, checkLinks, and section-anchored searchContent", async () => {
    await mkdir(join(root, "content/docs"), { recursive: true });
    await mkdir(join(root, "content/docs/drafts"), { recursive: true });
    const Card = ({ href, title }: { href: string; title: string }) => h("a", { href }, title);

    await writeFile(
      join(root, "content/docs/intro.mdx"),
      `---\ntitle: Intro\ntags: [guide]\n---\n\n# Intro\n\nSee [API](/docs/20260624#endpoints), [Rel](./20260624.md), [Ar](/ext/ar-doc#الفهرسة), [Bad](/docs/missing), [BadHash](/docs/20260624#nope).\n\n<Card title="Broken" href="/docs/card-404" />\n`,
    );
    await writeFile(
      join(root, "content/docs/api.md"),
      "---\ntitle: API Reference\nslug: 20260624\ntags: [api]\n---\n\n## Endpoints\n\nFast Bun endpoints.\n",
    );
    await writeFile(
      join(root, "content/docs/hidden.md"),
      "---\ntitle: Internal\nsearchable: false\n---\n\nInternal notes.\n",
    );
    await writeFile(join(root, "content/docs/drafts/skip.md"), "---\ntitle: Skip\n---\n\nSkip.\n");

    const docs = defineCollection({
      dir: join(root, "content/docs"),
      root,
      basePath: "/docs",
      exclude: ["drafts/**"],
      components: { Card },
      schema: makePostSchema(),
    });
    const external = defineCollection({
      basePath: "/ext",
      schema: makePostSchema(),
      async load() {
        return [
          { slug: "ar-doc", data: { title: "دليل البحث", tags: ["عربي"] }, body: "## الفهرسة\n\nالبحث السريع." },
          { slug: "ext-draft", data: { title: "Hidden", draft: true }, body: "Secret." },
        ];
      },
    });

    const all = await docs.all();
    expect(all.map((e) => e.slug)).toEqual(["20260624", "hidden", "intro"]);

    const issues = await checkLinks([docs, external], ["/"]);
    expect(issues.map((i) => [i.href, i.reason])).toEqual([
      ["/docs/missing", "broken-link"],
      ["/docs/20260624#nope", "broken-anchor"],
      ["/docs/card-404", "broken-link"],
    ]);

    const idx = [...(await docs.searchIndex()), ...(await external.searchIndex())];
    expect(idx.some((d) => d.title === "Internal" || d.title === "Hidden")).toBe(false);
    expect(searchContent(idx, "endpoints")[0]?.url).toBe("/docs/20260624/#endpoints");
    expect(searchContent(idx, "الفهرسة")[0]?.url).toBe("/ext/ar-doc/#الفهرسة");

    await writeFile(join(root, "content/docs/bad.md"), "---\ntags: oops\n---\n\nBody\n");
    await expect(docs.all()).rejects.toBeInstanceOf(ContentValidationError);
    await unlink(join(root, "content/docs/bad.md"));

    await writeFile(join(root, "content/docs/dup.md"), "---\ntitle: Dup\nslug: intro\n---\n\nDup\n");
    await expect(docs.all()).rejects.toThrow("Duplicate content slug");
  });

  test("lazy loading: unused site loads 0 content files; plain .md blog never loads mdx.ts, search.ts, or links.ts", async () => {
    await mkdir(join(root, "content/blog"), { recursive: true });
    await writeFile(join(root, "content/blog/post.md"), "---\ntitle: Plain\ndate: 2026-12-27\n---\n\nHello.\n");
    await writeFile(
      join(root, "site.tsx"),
      `import type { Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
import { defineCollection } from ${JSON.stringify(join(import.meta.dir, "../src/content/index.ts"))};
const blog = defineCollection({ dir: "content/blog", basePath: "/blog" });
export default {
  pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }, ...(await blog.pages())],
} satisfies Site;
`,
    );
    const blogProc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { compile } from ${JSON.stringify(join(import.meta.dir, "../src/build/build.tsx"))};
await compile(${JSON.stringify(root)});
const loaded = Object.keys(require.cache).map((k) => k.replaceAll("\\\\", "/")).filter((k) => k.includes("/src/content/")).map((k) => k.slice(k.lastIndexOf("/") + 1)).sort();
console.log(JSON.stringify(loaded));`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(blogProc.exitCode).toBe(0);
    expect(JSON.parse(blogProc.stdout.toString().trim())).toEqual(["collection.ts", "index.ts", "parse.ts"]);

    await writeFile(
      join(root, "site.tsx"),
      `import type { Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
export default { pages: [{ path: "/", meta: { title: "Plain" }, body: <h1>Plain</h1> }] } satisfies Site;
`,
    );
    const emptyProc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { compile } from ${JSON.stringify(join(import.meta.dir, "../src/build/build.tsx"))};
await compile(${JSON.stringify(root)});
console.log(Object.keys(require.cache).some((k) => k.includes("/src/content/")));`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(emptyProc.exitCode).toBe(0);
    expect(emptyProc.stdout.toString().trim()).toBe("false");
  });
});

test("defineCollection auto-emits BlogPosting JSON-LD only for blog/journal collections, never events/jobs/releases", async () => {
  await Bun.write(
    join(root, "content/journal/planes.md"),
    "---\ntitle: Hand Planes\ndate: 2026-10-01\nsummary: Setting the iron.\nauthor: Ada\n---\n\nBody text.\n",
  );
  await Bun.write(
    join(root, "content/events/open-house.md"),
    "---\ntitle: Open House\ndate: 2026-11-15\nsummary: Visit the shop.\n---\n\nCome by.\n",
  );
  await Bun.write(
    join(root, "site.tsx"),
    `import type { Site } from "bloodjet";
    import { defineCollection } from "bloodjet/content";
    const journal = defineCollection({ dir: "content/journal", basePath: "/journal/" });
    const events = defineCollection({ dir: "content/events", basePath: "/events/" });
    export default {
      origin: "https://example.com",
      meta: { title: "Shop", description: "Woodshop" },
      pages: [
        { path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Home</h1><a href="/journal/planes/">Planes</a><a href="/events/open-house/">Open House</a></main> },
        ...(await journal.pages()),
        ...(await events.pages()),
      ],
    } satisfies Site;`,
  );
  await publish(root);
  const journalHtml = await Bun.file(join(root, "dist/journal/planes/index.html")).text();
  const eventHtml = await Bun.file(join(root, "dist/events/open-house/index.html")).text();
  expect(journalHtml).toContain('"@type":"BlogPosting"');
  expect(journalHtml).toContain('"headline":"Hand Planes"');
  expect(journalHtml).toContain('"name":"Ada"');
  expect(eventHtml).not.toContain("BlogPosting");
  const report = await auditSite(root);
  expect(report.issues.filter((i) => i.kind === "invalid-jsonld")).toHaveLength(0);
});

test("renderMdx ignores ESM import/export, JSX comments, and component tags inside multi-line fenced code blocks", async () => {
  const { renderMdx } = await import("../src/content/mdx");
  const mdx = [
    "# Guide",
    "",
    "```ts",
    "// multi-line code sample",
    'import { defineConfig } from "example/config";',
    "export default defineConfig({",
    "  jsx: <FakeComponent />,",
    "  /* {/* not a jsx comment */} */",
    "});",
    "```",
    "",
    "Done.",
  ].join("\n");
  const out = await renderMdx(mdx, { filePath: "guide.mdx" });
  expect(out.html).toContain("defineConfig");
  expect(out.html).toContain("Done.");

  expect(() => renderMdx('import Foo from "./foo";\n\nHello', { filePath: "bad.mdx" })).toThrow(
    "Unsupported ESM import/export",
  );
});

test("defineCollection parallel reads preserve sorted order, deterministic duplicate-slug error, and async external load", async () => {
  const postsDir = join(root, "posts");
  await mkdir(postsDir, { recursive: true });
  await Promise.all(
    Array.from({ length: 120 }, (_, i) => {
      const id = String(119 - i).padStart(3, "0");
      return Bun.write(join(postsDir, `p-${id}.md`), `---\ntitle: Post ${id}\n---\nBody ${id}\n`);
    }),
  );
  const col = defineCollection({ dir: "posts", root });
  const entries = await col.all();
  expect(entries).toHaveLength(120);
  expect(entries[0]!.slug).toBe("p-000");
  expect(entries[119]!.slug).toBe("p-119");
  expect(entries.every((e, i) => e.slug === `p-${String(i).padStart(3, "0")}`)).toBe(true);

  await Bun.write(join(postsDir, "z-dup.md"), `---\nslug: dup\ntitle: Z\n---\nZ\n`);
  await Bun.write(join(postsDir, "a-dup.md"), `---\nslug: dup\ntitle: A\n---\nA\n`);
  await expect(col.all()).rejects.toThrow(/Duplicate content slug "dup" in ".*z-dup\.md" and ".*a-dup\.md"/);

  const ext = defineCollection({
    root,
    load: async () => [
      { slug: "c", data: { n: 3 }, body: "C" },
      { slug: "a", data: { n: 1 }, body: "A" },
      { slug: "b", data: { n: 2 }, body: "B" },
    ],
    schema: async (d) => ({ n: Number(d.n) }),
  });
  expect((await ext.all()).map((e) => e.slug)).toEqual(["a", "b", "c"]);
});

test("F-05: strict allowlist sanitizeHtml blocks all mXSS/HTML vectors and warns in dev mode", async () => {
  const { sanitizeHtml } = await import("../src/content/index");
  const payloads = [
    '<a title=">" href="javascript:alert(1)">click</a>',
    '<a href="&#106;avascript:alert(1)">ent</a>',
    '<form action="javascript:alert(1)"><button formaction="javascript:alert(1)">go</button></form>',
    '<math href="javascript:alert(1)"><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=x onerror=alert(1)&gt;"></style></table></mtext></math>',
    '<svg><a><animate attributeName="href" values="javascript:alert(1)" /></a><style><img src=x onerror=alert(1)></style></svg>',
    '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
    '<title><p title="</title><img src=x onerror=alert(1)>"></title>',
    "<!--><img src=x onerror=alert(1)>-->",
    "<!-- --!><img src=x onerror=alert(1)>-->",
    '<xmp><p title="</xmp><img src=x onerror=alert(1)>"></xmp>',
    '<![CDATA[ x="><img src=x onerror=alert(1)>]]>',
    "<select><style></select><img src=x onerror=alert(1)></style>",
    '<noembed><p title="</noembed><img src=x onerror=alert(1)>"></noembed>',
    '<iframe><p title="</iframe><img src=x onerror=alert(1)>"></iframe>',
    "<scr<script></script>ipt>alert(1)</script><img src=x onerror=alert(1)>",
    '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
    "<style>body{background:url(//evil.test)}</style><link rel=stylesheet href=//evil.test/x.css>",
  ];
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => warns.push(a.map(String).join(" "));
  try {
    const badTags = new Set([
      "script",
      "style",
      "svg",
      "math",
      "iframe",
      "object",
      "embed",
      "base",
      "meta",
      "link",
      "noscript",
      "title",
      "xmp",
      "noembed",
      "select",
      "form",
      "button",
      "input",
    ]);
    for (const input of payloads) {
      const out = renderMarkdown(input, { allowHtml: true }).html;
      const found: string[] = [];
      new HTMLRewriter()
        .on("*", {
          element(el) {
            if (badTags.has(el.tagName.toLowerCase())) found.push("tag:" + el.tagName);
            for (const [k, v] of el.attributes) {
              if (/^on/i.test(k)) found.push("attr:" + k);
              if (/^(?:href|src|action|formaction)$/i.test(k) && /javascript:/i.test(v)) found.push("url:" + k);
            }
          },
        })
        .transform(out);
      expect(found).toEqual([]);
    }
    expect(sanitizeHtml('<p class="ok"><strong id="x">Hi</strong> <a href="https://example.com">link</a></p>')).toBe(
      '<p class="ok"><strong id="x">Hi</strong> <a href="https://example.com">link</a></p>',
    );
    expect(
      sanitizeHtml(
        '<div data-user="42" data-bj-reload="" data-bj-outlet="0" data-island="x" data-e="0" data-props="{}" data-live-id="1" data-bloodjet-css="a" data-defer="1" data-no-prefetch="" data-error-summary="" data-field-error="a" data-ai-only="">hi</div>',
      ),
    ).toBe('<div data-user="42">hi</div>');
    expect(warns.some((w) => w.includes("[bloodjet/sanitize] Removed"))).toBe(true);
  } finally {
    console.warn = origWarn;
  }
});
