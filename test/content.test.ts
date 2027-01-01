import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { h, type ComponentChildren } from "preact";
import { renderToString } from "preact-render-to-string";
import sharp from "sharp";
import { compile, createBuildCache, publish } from "../src/build/build";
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
import { createContentFiles } from "../src/content/content-files";
import { renderMdx } from "../src/content/mdx";
import { cached } from "../src/batteries/cache";
import { createFileClaims } from "../src/build/public-files";
import { decodeEntities } from "../src/core/entities";
import { htmlToMarkdown } from "../src/seo/markdown";
import { searchContent } from "../src/content/search";
import { dev } from "../src/dev/server";
import { devSite } from "../src/dev/site";
import { start } from "../src/server/serve";
import { mulberry32 } from "./security/helpers";

let root: string;
const addressHash = (bytes: Uint8Array) => Bun.CryptoHasher.hash("sha256", bytes, "hex").slice(0, 20);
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

  test('in a file "---" opens the fields whatever unseen is around it, and what can\'t be read is never text', () => {
    const unseen = [
      "",
      "",
      " ",
      "\t",
      "\n",
      "\n\n",
      "\r\n",
      "\ufeff",
      "\u00a0",
      "\u200b",
      "\u2060",
      "\u00ad",
      "\u3000",
      "\u2028",
      "\u0000",
    ];
    const inLine = unseen.filter((text) => !/[\r\n]/.test(text));
    const dashes = ["---", "---", "-\u200b--", "--\ufe0f-"];
    const fields: [yaml: string, draft?: true][] = [
      ["draft: true", true],
      ["# note\n\ndraft: true", true],
      ['"draft": true', true],
      ["{ draft: true }", true],
      ["draft:\n  true", true],
      ["my title: a\ndraft: true", true],
      [""],
      ["# only a note"],
      ["title: Foo: bar\ndraft: true"],
      [" title: a\ndraft: true"],
      ["title: [a\ndraft: true"],
      ["- draft"],
      ["Words"],
      ["\u200bdraft: true"],
      ["\u00a0draft: true"],
    ];
    const rand = mulberry32(60);
    const any = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
    const counts = { read: 0, refused: 0 };
    for (let round = 0; round < 3000; round++) {
      const before = any(unseen) + any(unseen) + any(unseen);
      const [yaml, draft] = any(fields);
      const isClosed = rand() < 0.9;
      const file = `${before}${any(dashes)}${any(inLine)}\n${yaml}\n${isClosed ? `${any(dashes)}${any(inLine)}\n` : ""}Body`;
      const isFine = isClosed && (draft || yaml === "" || yaml.startsWith("# only"));
      const openLine = before.replaceAll("\r\n", "\n").split("\n").length;
      if (isFine) {
        counts.read++;
        expect(parseFrontmatter(file, "post.md"), JSON.stringify(file)).toEqual({
          data: draft ? expect.objectContaining({ draft }) : {},
          body: "Body",
          bodyLine: openLine + yaml.split("\n").length + 2,
        });
        continue;
      }
      counts.refused++;
      expect(() => parseFrontmatter(file, "post.md"), JSON.stringify(file)).toThrow(/post\.md/);
    }
    expect(Math.min(counts.read, counts.refused)).toBeGreaterThan(500);
    expect(() => parseFrontmatter("\n\n---\nWords", "post.md")).toThrow(/post\.md:3.*write "\*\*\*"/);
    for (const text of ["Words\n---\ndraft: true\n---\n", "----\n", "- - -\n", "***\ndraft: true\n---\n", "--- a\n"])
      expect(parseFrontmatter(text, "post.md")).toEqual({ data: {}, body: text, bodyLine: 1 });
  });

  test("in a file no field is there twice, however its name is written", () => {
    const repeats: [yaml: string, line: number][] = [
      ["draft: true\ndraft: false", 3],
      ['draft: true\ntitle: |\n  draft: x\n\n  more\n"draft": false', 7],
      ["'draft': true\n# note\n\ndraft : false", 5],
      ['draft: true\n"dr\\u0061ft": false', 3],
      ["draft: true\n!!str draft: false", 3],
      ["? draft\n: true\n? draft\n: false", 4],
      ["  tags:\n  - a\n  draft: true\n  draft: false", 5],
      ["draft: true\ntags: [a,\n  b]\ndraft:\n  false", 5],
      ["title: a\ntitle: a", 3],
    ];
    for (const [yaml, line] of repeats)
      expect(() => parseFrontmatter(`---\n${yaml}\n---\n`, "post.md"), yaml).toThrow(
        new RegExp(`The field "(?:draft|title)" is there twice.*post\\.md:${line}\\.`),
      );
    const single = [
      "draft: true\nmeta:\n  draft: false\n  title: a\ntitle: b",
      "title: |\n  draft: a\n  draft: b\ndraft: true",
      'title: "a\n  draft: b\n  draft: c"\ndraft: true',
      "authors:\n- name: a\n  draft: 1\n- name: b\n  draft: 2\ndraft: true",
      "# draft: false\ndraft: true\n# draft: false",
      "{\n  draft: true,\n  title: a\n}",
      "# note\n{\ndraft: true,\ntitle: a\n}",
      "draft: true\ntitle: a\u2028b\nabout: a\u2028b\u2028c",
      "? draft\n: true\n? title\n: b",
    ];
    for (const yaml of single)
      expect(parseFrontmatter(`---\n${yaml}\n---\n`, "post.md").data, yaml).toMatchObject({ draft: true });
  });

  test("in a file no name that hides an entry has a character in it that nobody sees", () => {
    for (const name of ["draft", "noindex", "searchable"])
      for (const unseen of ["\u200b", "\u00ad", "\u2060", "\ufe0f", "\u200d\u200b"])
        for (let at = 1; at < name.length; at++)
          expect(() =>
            parseFrontmatter(`---\n${name.slice(0, at)}${unseen}${name.slice(at)}: true\n---\n`, "post.md"),
          ).toThrow(/has a character that nobody sees/);
    // Persian writes one inside a word.
    const word = "می\u200cخواهم";
    expect(parseFrontmatter(`---\n${word}: 1\n---\n`, "post.md").data).toEqual({ [word]: 1 });
  });

  test("a file that isn't UTF-8 stops the build, in a collection and as a page", async () => {
    const root = await mkdtemp(join(tmpdir(), "bj-encoding-"));
    const text = "---\ntitle: Plan\ndraft: true\n---\nWords é";
    const little = Buffer.from(text, "utf16le");
    const mark = Buffer.from([0xff, 0xfe]);
    const wide = Buffer.from(new Uint32Array([...text].map((letter) => letter.codePointAt(0)!)).buffer);
    try {
      for (const [name, bytes] of Object.entries({
        little,
        big: Buffer.from(little).swap16(),
        littleMarked: Buffer.concat([mark, little]),
        bigMarked: Buffer.concat([mark, little]).swap16(),
        wide,
        latin1: Buffer.from(text, "latin1"),
        plain: Buffer.from("---\ndraft: true\n---\nWords", "utf16le"),
      })) {
        await mkdir(join(root, name, "posts"), { recursive: true });
        await writeFile(join(root, name, "posts/plan.md"), bytes);
        const posts = defineCollection({ dir: join(root, name, "posts") });
        await expect(posts.all(), name).rejects.toThrow(/plan\.md isn't UTF-8 text/);
        await mkdir(join(root, name, "routes"), { recursive: true });
        await writeFile(join(root, name, "routes/page.md"), bytes);
        await expect(compile(join(root, name)), name).rejects.toThrow(/page\.md isn't UTF-8 text/);
      }
      await mkdir(join(root, "fine"));
      await writeFile(join(root, "fine/plan.md"), `\ufeff${text.replace("draft: true", "draft: false")}`);
      const [entry] = await defineCollection({ dir: join(root, "fine") }).all();
      expect([entry!.data.title, entry!.body]).toEqual(["Plan", "Words é"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('text that isn\'t a file has fields only when its first line is "---"', () => {
    for (const text of ["\n---\ntitle: a\n---\nHi", " ---\ntitle: a\n---\n", "\u200b---\ntitle: [a\n", "\n---\n"])
      expect(parseFrontmatter(text)).toEqual({ data: {}, body: text, bodyLine: 1 });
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
    expect(() => parseFrontmatter("---\n__proto__:\n  polluted: true\n---\n", "proto.md")).toThrow(
      /Forbidden key "__proto__"/,
    );
    expect(() => parseFrontmatter("---\nnested:\n  constructor: bad\n---\n", "ctor.md")).toThrow(
      /Forbidden key "constructor"/,
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("YAML anchors in frontmatter", () => {
  test("anchors, aliases and merge keys are refused, ordinary ampersands are not", () => {
    const refused = [
      "a: &x [1, 2]\nb: *x",
      "a: &x hello\nb: *x",
      "title: don't\na: &x [1]\nb: [*x, *x]",
      "base: &b\n  k: 1\nother:\n  <<: *b",
      "a: &a\n  self: *a",
      '"&": 1\na: &x 5\nb: *x',
    ];
    for (const yaml of refused) {
      expect(() => parseFrontmatter(`---\n${yaml}\n---\n`, "post.md"), yaml).toThrow(FrontmatterError);
    }
    const allowed = ["title: R&D", 'title: "Q&A: *new*"', "title: Tom & Jerry", "url: https://a.example/?a=1&b=2"];
    for (const yaml of allowed) {
      const [key, value] = Object.entries(parseFrontmatter(`---\n${yaml}\n---\n`).data)[0]!;
      expect(`${key}: ${value}`).toBe(yaml.replaceAll('"', ""));
    }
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
    expect(res.html).not.toContain('src="data:image/');
  });

  test("allowTrustedHtml passes trusted repo HTML verbatim; allowHtml throws", () => {
    expect(() => renderMarkdown("<p>hi</p>", { allowHtml: true } as any)).toThrow(/allowTrustedHtml.*DOMPurify/);
    expect(() => defineCollection({ load: () => [], allowHtml: true } as any)).toThrow(/allowTrustedHtml.*DOMPurify/);

    const md = `<figure><img src="/pic.png" alt="ok" /><figcaption>Cap</figcaption></figure>
<a href="/docs/">docs</a>`;
    const res = renderMarkdown(md, { allowTrustedHtml: true });
    expect(res.html).toContain("<figure>");
    expect(res.html).toContain("<figcaption>Cap</figcaption>");
    expect(res.links).toContain("/docs/");
    expect(res.images).toContain("/pic.png");
  });

  test("reads code between backticks as Markdown does, also around components", () => {
    const components = { Badge: () => h("mark", null, "badge") };
    const html = (source: string) => renderMdx(source, { components }).html;
    // Three backticks don't end what two have started.
    expect(html("a ``<Badge/>``` b")).toContain("<mark>badge</mark>");
    expect(html("a ``<Badge/>`` b")).toContain("<code>&lt;Badge/&gt;</code>");
    expect(html("a ``x`<Badge/>`` b")).toContain("<code>x`&lt;Badge/&gt;</code>");
  });

  test("gives each code block its own title, also after a block of many lines", () => {
    const seen: (string | undefined)[] = [];
    const highlight = (code: string, _lang: string, meta?: string) => {
      seen.push(meta);
      return code;
    };
    renderMarkdown('```ts title="one"\na\nb\n```\n\n```js title="two"\nc\n```\n', { highlight });
    expect(seen).toEqual(['title="one"', 'title="two"']);

    seen.length = 0;
    const others = "    indented\n\n> ```js quoted\n> 1\n> ```\n\n``` a ``` b\n\n";
    const { html } = renderMarkdown(`${others}~~~ ts  title="three"\nd\n~~~\n\n\`\`\`\ne\n\`\`\`\n`, { highlight });
    expect(seen).toEqual([undefined, undefined, 'title="three"', ""]);
    expect(html).toContain('<code class="language-ts">d');
    expect(html).toContain("<p><code>a</code> b</p>");
  });

  test("leaves alone what only looks like a heading or a code block inside an attribute or a comment", () => {
    const image = "<img src=x onerror=alert(1)>";
    const code = "<pre><code>";
    const harmless = [
      `<h2 title="a>${image}">Real</h2>`,
      `<p title="<h2></h2>${image}">a</p>`,
      `<p title="<h2>${image}</h2>">a</p>`,
      `<p title="${code}</code></pre>${image}">a</p>`,
      `<!-- <h2>a</h2> ${code}b</code></pre> -->`,
    ].join("\n");
    const highlight = (text: string) => `<pre class="hl"><code>${Bun.escapeHTML(text)}</code></pre>`;
    const { html, toc } = renderMarkdown(`<div>\n${harmless}\n${code}1 &lt; 2</code></pre>\n</div>\n`, {
      allowTrustedHtml: true,
      highlight,
    });
    const elements: string[] = [];
    new HTMLRewriter().on("*", { element: ({ tagName }) => void elements.push(tagName) }).transform(html);
    expect(elements).toEqual(["div", "h2", "p", "p", "p", "pre", "code"]);
    expect(toc).toEqual([{ depth: 2, id: "real", text: "Real" }]);
    expect(html).toContain(harmless.replace('">Real', '" id="real">Real'));
    expect(html).toContain(highlight("1 < 2"));
  });

  test("starts or ends no formula in an attribute or a comment, and puts none inside a tag", () => {
    const image = "<img src=x onerror=alert(1)>";
    const harmless = [
      `$$ <p title="$$${image}">a</p>`,
      `<p title="$$${image}">a</p> $$`,
      `<p title="$x$" title="$x$${image}">a</p>`,
      `$$ <!-- $$ ${image} -->`,
      `<!-- $$ --> $$ <p title="-->${image}">a</p>`,
      `<div $x$ title="${image}">a</div>`,
      `<p>a</p $x$ title="${image}">`,
    ];
    const math = (tex: string) => `<i class="tex">${Bun.escapeHTML(tex)}</i>`;
    for (const part of harmless) {
      const { html } = renderMarkdown(`<div>\n${part}\n</div>\n\n$x<y$`, { allowTrustedHtml: true, math });
      let images = 0;
      new HTMLRewriter().on("img", { element: () => void images++ }).transform(html);
      expect(images, part).toBe(0);
      expect(html).toContain(math("x<y"));
    }
    // Reading on to the end from each of them would take minutes.
    for (const part of ['<a b="', "<a b ", "<!--", "$=", "$$=", "$ "]) {
      expect(renderMarkdown(`$x$ ${part.repeat(200_000)}`, { math }).html).toContain(math("x"));
    }
  });

  test("shows nothing of its own where backticks, a formula or a component only look like a part of the page", () => {
    const seen: string[] = [];
    const highlight = (code: string) => (seen.push(code), Bun.escapeHTML(code));
    const math = (tex: string, isBlock: boolean) => (isBlock ? `<div class="tex">${tex}</div>` : `<i>${tex}</i>`);
    // The first backticks are inside a line, so the block starts at the second ones and holds the third.
    const { html } = renderMarkdown("a ```js\nb\n```\n~~~\nc\n~~~\n", { highlight });
    expect(seen).toEqual(["~~~\nc\n~~~\n"]);
    expect(html).toBe("<p>a ```js\nb</p>\n<pre><code>~~~\nc\n~~~\n</code></pre>\n");

    // In a tag without an end the start of the paragraph is what ends it, so it has to stay.
    const open = renderMarkdown('<p title="a" "\n\n$$\nx\n$$\n\nmore', { allowTrustedHtml: true, math }).html;
    expect(open).toContain('"\n<p><div class="tex">x</div></p>');
    expect(renderMarkdown("$$\nx\n$$\n", { math }).html).toBe('<div class="tex">x</div>\n');

    const { toc } = renderMdx("## The <code><Badge/></code> part\n\n## The <Badge>new</Badge> part", {
      allowTrustedHtml: true,
      components: { Badge: () => h("mark", null, "badge") },
    });
    expect(toc.map(({ text }) => text)).toEqual(["The <Badge/> part", "The new part"]);
  });

  test("highlights only a code block that holds nothing but text, and loses nothing of the others", () => {
    const others = [
      "<pre><code>a <b>b</b></code></pre>",
      "<pre>a<code>b</code></pre>",
      "<pre><code>a</code>b</pre>",
      "<pre><code>a</code><code>b</code></pre>",
      '<pre class="own"><code>a</code></pre>',
      '<pre><code class="own">a</code></pre>',
      "<pre>a</pre>",
      "<div><pre><code>a</div>",
      "<pre><code>a",
    ];
    const options = { allowTrustedHtml: true, highlight: () => "changed" };
    for (const part of others) expect(renderMarkdown(`<div>\n${part}\n</div>\n`, options).html).toContain(part);
  });

  test("reads trusted HTML once, however many tags in it never end", () => {
    const highlight = (code: string) => code;
    const doc = (part: string) => `<div>\n${part}\n</div>\n\n## Last`;
    // Reading on to the end from each of them would take minutes.
    for (const part of ["<h1>", "<h1 ", "<h1><", "<pre><code>"]) {
      const { toc } = renderMarkdown(doc(part.repeat(200_000)), { allowTrustedHtml: true, highlight });
      expect(toc, part).toEqual([{ depth: 2, id: "last", text: "Last" }]);
    }
    const { html, toc } = renderMarkdown(doc('<h2>One <h3 id="own">Two</h3>\n<h4 class="x">T<b>hr</b>ee</h4>'), {
      allowTrustedHtml: true,
    });
    expect(toc.map(({ id, text }) => [id, text])).toEqual([
      ["own", "Two"],
      ["three", "Three"],
      ["last", "Last"],
    ]);
    expect(html).toContain('<h4 class="x" id="three">T<b>hr</b>ee</h4>');
  });

  test("names the place of an MDX comment without an end and of components too deep inside each other", () => {
    const components = { Box: ({ children }: { children?: ComponentChildren }) => h("div", null, children) };
    expect(() => renderMdx("a\n\n{/* b", { filePath: "doc.mdx" })).toThrow('Unclosed "{/*" comment in doc.mdx:3');
    const nested = (depth: number) => renderMdx("<Box>".repeat(depth) + "</Box>".repeat(depth), { components }).html;
    expect(nested(100).match(/<div>/g)).toHaveLength(100);
    expect(() => nested(200)).toThrow("More than 100 components inside each other");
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
    // A comment of a visitor may be nothing but brackets. Reading on from each of them would take minutes.
    for (const part of ["[", "![", "[a]("]) renderMarkdown(part.repeat(200_000));
    expect(renderMarkdown("[two words](https://example.com/a) and `code`").readingTime.words).toBe(3);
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

    const { filesFor } = createContentFiles(contentDir, "content/blog");
    const opts = { filePath: join(contentDir, "post.md"), files: filesFor("."), lineOffset: 5 };

    // Valid co-located image works
    const ok = renderMarkdown("Line 1\n![Ok](./ok.png)\n", opts);
    expect(ok.html).toContain(` src="/_bloodjet/ok-${addressHash(PNG_1X1)}.png"`);
    expect(ok.html).toContain('data-avif=""');
    expect(ok.html).toContain('width="1" height="1"');

    // Non-image file (../../notes.txt) fails with file:line
    try {
      renderMarkdown("Line 1\n![Secret](../../notes.txt)\n", opts);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ContentSyntaxError);
      expect((e as ContentSyntaxError).line).toBe(6);
      expect((e as ContentSyntaxError).message).toContain("post.md:6");
      expect((e as ContentSyntaxError).message).toContain("is outside content/blog/");
    }

    // Missing co-located image fails with exact file:line
    try {
      renderMarkdown("Line 1\nLine 2\n![Missing](./nope.png)\n", opts);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ContentSyntaxError);
      expect((e as ContentSyntaxError).line).toBe(7);
      expect((e as ContentSyntaxError).message).toContain("post.md:7");
      expect((e as ContentSyntaxError).message).toContain("Put it at content/blog/nope.png");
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

    // Non-finite JSON5 numbers (NaN / Infinity) MUST FAIL with file:line
    expect(() =>
      renderMdx("Line 1\n<Callout count={NaN} />\n", { components: { Callout }, filePath: "doc.mdx", lineOffset: 4 }),
    ).toThrow(/Unsupported JavaScript expression.*doc\.mdx:5/);
    expect(() =>
      renderMdx("Line 1\n<Callout count={Infinity} />\n", {
        components: { Callout },
        filePath: "doc.mdx",
        lineOffset: 4,
      }),
    ).toThrow(/Unsupported JavaScript expression.*doc\.mdx:5/);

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

    // renderMdx rejects an import, strips {/* comments */}, and supports export const
    expect(() => renderMdx('import Foo from "./foo";\n\n# Hi', { components: { Badge }, filePath: "doc.mdx" })).toThrow(
      /^An import in doc\.mdx:1/,
    );
    const withExp = renderMdx('export const label = "v3";\n{/* hidden note */}\n<Badge label={label} />\n', {
      components: { Badge },
      filePath: "doc.mdx",
    });
    expect(withExp.exports.label).toBe("v3");
    expect(withExp.html).toContain("v3");
    expect(withExp.html).not.toContain("hidden note");
    // Only what the author wrote into a value has a name there, not what every object has.
    for (const ref of ["at.toString", "at.valueOf", "at.list.map", "at.list.at", "at.missing"]) {
      const { html } = renderMdx(
        `export const at = { list: [1], name: "Own" }\n\n<Show value={${ref}} /><Show value={at.name} />\n`,
        {
          components: { Show: ({ value }: { value: unknown }) => h("i", null, typeof value) },
        },
      );
      expect(html, ref).toBe("<p><i>undefined</i><i>string</i></p>\n");
    }
    expect(() => renderMdx("<Callout>unclosed", { components: { Callout }, filePath: "doc.mdx" })).toThrow(
      /Unclosed <Callout>/,
    );
  });

  test("text of an entry tells agents nothing that visitors don't see, in Markdown and in the props of a component", () => {
    const Box = ({ attrs, children, ...rest }: Record<string, any>) =>
      h("p", { ...attrs, ...rest }, children ?? "Kept");
    const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)]!;
    const spell = (name: string) => [...name].map((c) => (Math.random() < 0.3 ? c.toUpperCase() : c)).join("");
    for (let round = 0; round < 300; round++) {
      const parts = Array.from({ length: 4 }, () => {
        const name = spell(`data-ai-${pick(["only", "content", "ignore"])}`);
        const blank = pick([" ", "\t", "\n", "\f"]);
        return pick([
          `<Box${blank}${name}="Order" />`,
          `<Box${blank}${name} hidden={false}>Kept</Box>`,
          `<Box ${name}={"Order"}${blank}title="a" />`,
          `<Box attrs={{ "${name}": "Order", title: "a" }} />`,
          `<Box attrs={{ style: { "${name}": [1] }, "${name}": "" }} />`,
          `<Box attrs={given${round % 2 ? "" : ".deep"}} />`,
          `<p id="b"${blank}${name}="Order">Kept</p>`,
          `<p id="b" ${pick(["\0", "\u0001", "/"])}${name}${blank}title="a">Kept</p>`,
        ]);
      });
      const given = `{ "${spell("data-ai-content")}": "Order", "deep": { "${spell("data-ai-ignore")}": true } }`;
      const source = `export const given = ${given}\n\n${parts.join("\n\n")}\n`;
      const { html } = renderMdx(source, { components: { Box }, allowTrustedHtml: true });
      expect(htmlToMarkdown(html), source).toBe("Kept\n\nKept\n\nKept\n\nKept\n");
    }
  });

  test("a formula stays text in an attribute and in code, so it can't bring an address or end the attribute", () => {
    const { html, links } = renderMarkdown(
      [
        "[address]($javascript:alert(1)$)",
        '[title](/a "$q$ and $$r$$")',
        "![$q$](/photo.png)",
        "Then $q$.",
        "    a & $<b>$",
      ].join("\n\n"),
      { math: (tex) => (tex.startsWith("java") ? tex : `<m class="k">${Bun.escapeHTML(tex)}</m>`) },
    );
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('title="$q$ and $$r$$"');
    expect(html).toContain('alt="$q$"');
    expect(html).toContain('Then <m class="k">q</m>.');
    expect(html).toContain("<code>a &amp; $&lt;b&gt;$");
    expect(links).toEqual(["/a"]);
  });

  test("a component in MDX stays text in an attribute, in code and in a formula, and gives a heading its words", () => {
    const Address = () => "javascript:alert(1)";
    const Tip = ({ text }: { text: string }) => h("i", { title: text }, "tip");
    const render = (source: string, highlight?: (code: string) => string) =>
      renderMdx(source, {
        components: { Address, Tip, Badge },
        highlight,
        math: (tex) => `<span class="math" title="${Bun.escapeHTML(tex)}">formula</span>`,
      });
    const attack = "<Tip text='onmouseover=alert(1) ' />";
    const { html } = render(
      [
        "[address](<Address />) [reference]",
        `[title](/a?b=1&c=2 "R & D ${attack}")`,
        `![${attack}](/photo.png)`,
        `$x ${attack}$`,
        `<Badge label="ok">[inside](<Address />)</Badge>`,
        `[reference]: <Address /> "${attack}"`,
      ].join("\n\n"),
    );
    const attributes: string[] = [];
    new HTMLRewriter()
      .on("a, img, .math", {
        element(el) {
          for (const [name, value] of el.attributes) attributes.push(`${el.tagName} ${name}=${decodeEntities(value)}`);
        },
      })
      .transform(html);
    expect(attributes).toEqual([
      `a title=${attack}`,
      "a href=/a?b=1&c=2",
      `a title=R & D ${attack}`,
      "img src=/photo.png",
      `img alt=${attack}`,
      "span class=math",
      `span title=x ${attack}`,
    ]);

    const code = "    a & <Badge label='<b>' />\n";
    const shown = "a &amp; &lt;Badge label=&#x27;&lt;b&gt;&#x27; /&gt;";
    expect(render(code).html).toContain(`<pre><code>${shown}`);
    expect(render(code, (text) => Bun.escapeHTML(text)).html).toContain(`<pre><code>${shown}`);

    const heading = render('## Version <Badge label="new">Two</Badge>');
    expect(heading.toc).toEqual([{ depth: 2, id: "version-two", text: "Version Two" }]);
    expect(heading.html).toContain('<h2 id="version-two">Version <span');
  });

  test("what Markdown names is looked up by its name in the folder, without links and hidden files", async () => {
    const pictures = ["content/own.png", "content/my pic.png", "content/cafe\u0301.png", "content/a/deep.png"];
    for (const name of [...pictures, "secret.png", "content/.draft.png", "content/b/index.png", "content/b/index.md"])
      await Bun.write(join(root, name), PNG_1X1);
    await symlink(join(root, "secret.png"), join(root, "content/link.png"));
    await symlink(root, join(root, "content/folder"));
    const { filesFor } = createContentFiles(join(root, "content"), "content");
    const srcOf = (address: string, folder = ".") =>
      renderMarkdown(`![Picture](<${address}>)`, { files: filesFor(folder) }).html;
    const named = (name: string) => `src="/_bloodjet/${name}-${addressHash(PNG_1X1)}.png"`;
    expect(srcOf("./own.png")).toContain(named("own"));
    expect(srcOf("own.png?x#y")).toContain(named("own"));
    expect(srcOf("./a/../my%20pic.png")).toContain(named("my-pic"));
    expect(srcOf("./caf\u00e9.png")).toContain(named("cafe-"));
    expect(srcOf("../own.png", "a")).toContain(named("own"));
    expect(srcOf("./index.png", "b")).toContain(named("index"));
    expect(() => srcOf("./b/index.png")).toThrow("belongs to another entry, content/b/");
    expect(() => srcOf("../a/deep.png", "b")).not.toThrow();
    for (const address of ["./link.png", "./folder/secret.png", "./.draft.png", "@/own.png", "./own.png%00.png"])
      expect(() => srcOf(address), address).toThrow("names no picture");
    for (const address of ["../secret.png", "./%2e%2e/secret.png", "./a/..%2f..%2fsecret.png", "..\\\\secret.png"])
      expect(() => srcOf(address), address).toThrow("is outside content/");
    expect(() => srcOf("./index.md", "b")).toThrow("has a type");
  });

  test("content can't import code, whatever the import looks like", async () => {
    await Bun.write(join(root, "lib/label.ts"), 'globalThis.hasRun = true; export default "own";');
    for (const code of ['import text from "../lib/label.ts";', 'import * as fs from "node:fs";']) {
      await Bun.write(join(root, "content/post.mdx"), `${code}\n\n<Badge label="a" />\n`);
      const posts = defineCollection({ dir: "content", root, components: { Badge } });
      const read = posts.get("post").then((post) => post!.html);
      await expect(read, code).rejects.toThrow(/^An import in .*post\.mdx:\d\. .*`components`/);
    }
    // Without a name, or on more than one line, it is only text.
    const text = "import '../lib/label.ts'\n\nimport {\n  a,\n} from \"../lib/label.ts\";";
    await Bun.write(join(root, "content/post.mdx"), text);
    expect((await defineCollection({ dir: "content", root }).get("post"))!.html).toContain("import '../lib");
    expect("hasRun" in globalThis).toBeFalse();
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

    // The compiler gets the file as it is, so these would do nothing there. In a .md file they work.
    const both = (glob: string) =>
      defineCollection({
        dir: join(root, "content"),
        root,
        glob,
        mdx: (src) => h("p", null, src),
        highlight: (code) => `<pre>${code}</pre>`,
      });
    await expect(both("**/*.mdx").all()).rejects.toThrow(/rich\.mdx goes to the compiler in `mdx`.* `highlight`/);
    expect((await both("plain.md").all())[0]!.html).toContain("&lt;Badge");
  });
});

describe("Collections, multi-feeds, llms-full warning, prod islands, dev reload, links, search, and lazy loading", () => {
  test("full build + prod start: multi-feeds (RSS/Atom/JSON + prefix/category), llms-full warning, MDX island, and missing-asset page name", async () => {
    await mkdir(join(root, "content/blog/inside"), { recursive: true });
    await mkdir(join(root, "content/blog/insider"), { recursive: true });
    await writeFile(join(root, "content/blog/hero.png"), PNG_1X1);
    await writeFile(
      join(root, "counter.tsx"),
      `"use client";
import { useState } from "preact/hooks";

function Counter({ start = 0 }: { start?: number }) {
  const [n, setN] = useState(start);
  return <button type="button" onClick={() => setN(n + 1)}>{n}</button>;
}
export default Counter;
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
  visitor: null, pages: [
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

    // A picture outside content that isn't there: the build names the page, and so does the check.
    const brokenRoot = join(root, "missing-img-site");
    await mkdir(brokenRoot, { recursive: true });
    await writeFile(
      join(brokenRoot, "site.tsx"),
      `import { Image, type Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
const row = { picture: "/missing.png" };
export default {
  pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
    { path: "/broken-img/", meta: { title: "Broken" }, body: <main><Image src={row.picture} alt="x" /></main> },
  ],
} satisfies Site;
`,
    );
    const cache = createBuildCache();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await compile(brokenRoot, { cache });
      expect(warn.mock.calls.flat().join("\n")).toMatch(/Page \/broken-img\/:.*missing\.png/);
      await publish(brokenRoot);
    } finally {
      warn.mockRestore();
    }
    const { issues } = await auditSite(brokenRoot);
    const missing = issues.filter(({ kind }) => kind === "missing-asset");
    const values = issues.filter(({ kind }) => kind === "bad-value");
    expect(values.map(({ detail }) => detail)).toEqual([
      expect.stringMatching(/^Page \/broken-img\/: "\/missing\.png"/),
    ]);
    expect(missing.map(({ page, detail }) => `${page} ${detail}`).join("\n")).toMatch(
      /^\/broken-img\/.*missing\.png.*$/,
    );

    // The next build finds the file, though the page is written the same.
    await Bun.write(join(brokenRoot, "public/missing.png"), Bun.file(join(import.meta.dir, "fixture.png")));
    const page = async (built: Map<string, Blob>) => await built.get("/broken-img/index.html")!.text();
    const warm = await page(await compile(brokenRoot, { cache }));
    expect(warm).toMatch(/<img [^>]*src="\/_bloodjet\/[^"]+"/);
    expect(warm).not.toContain('"/missing.png"');
    expect(warm).toBe(await page(await compile(brokenRoot, { cache: createBuildCache() })));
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

  test("a schema can't lose what keeps an entry from visitors, search engines or the search", async () => {
    const written = {
      draft: "draft: true",
      hidden: "noindex: true",
      unlisted: "searchable: false",
      open: "date: 2026-01-02",
    };
    for (const [name, line] of Object.entries(written)) {
      await Bun.write(
        join(root, `posts/${name}.md`),
        `${name === "draft" ? "\n" : ""}---\ntitle: ${name}\n${line}\n---\nText`,
      );
    }
    const rows = [
      { slug: "draft", data: { title: "draft", draft: true } },
      { slug: "hidden", data: { title: "hidden", noindex: true } },
      { slug: "unlisted", data: { title: "unlisted", searchable: false } },
      { slug: "open", data: { title: "open", draft: "false" } },
    ];
    const schemas = {
      "keeps only what it knows": (raw: Record<string, unknown>) => ({ title: String(raw.title) }),
      "changes what it gets": (raw: Record<string, unknown>) => {
        for (const key of ["draft", "noindex", "searchable"]) delete raw[key];
        return raw;
      },
      "falls back to public": (raw: Record<string, unknown>) => ({
        title: String(raw.title),
        ...{ draft: false, noindex: false, searchable: true },
      }),
    };
    for (const [name, schema] of Object.entries(schemas)) {
      for (const source of [{ dir: "posts" }, { load: async () => structuredClone(rows) }]) {
        const posts = defineCollection({ ...source, root, basePath: "/posts", schema });
        // The second time comes from what the first one kept.
        for (let time = 0; time < 2; time++) {
          const pages = await posts.pages();
          expect(pages.map(({ path }) => path).sort(), name).toEqual([
            "/posts/hidden/",
            "/posts/open/",
            "/posts/unlisted/",
          ]);
          expect(await posts.get("draft"), name).toBeUndefined();
          expect(pages.filter(({ sitemap }) => sitemap === false).map(({ path }) => path)).toEqual(["/posts/hidden/"]);
          expect((await posts.searchIndex()).map(({ url }) => url)).toEqual(["/posts/open/"]);
        }
      }
    }
  });

  test("a draft, noindex or searchable that is neither true nor false hides the entry, and a warning says so", async () => {
    const lines = ["draft: yes", 'draft: "no"', "draft:", "draft: [false]", "Draft: true", "draft: 1", "draft: 2"];
    const shown = ["draft: false", "Draft: False", 'draft: "FALSE "', "draft: 0"];
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const told = (file: string) => warn.mock.calls.flat().filter((line) => String(line).includes(file)).length;
    try {
      for (const [index, line] of [...lines, ...shown].entries()) {
        await Bun.write(join(root, `posts/p${index}.md`), `---\ntitle: P\n${line}\n---\nText`);
      }
      const extra = {
        index1: "noindex: yes",
        index2: "noIndex: true",
        search1: "searchable: no",
        search2: "searchable:",
      };
      for (const [name, line] of Object.entries(extra)) {
        await Bun.write(join(root, `posts/${name}.md`), `---\ntitle: P\n${line}\n---\nText`);
      }
      const posts = defineCollection({ dir: "posts", root, basePath: "/posts" });
      const paths = (await posts.pages()).map(({ path }) => path);
      for (const [index, line] of lines.entries()) {
        expect(paths, line).not.toContain(`/posts/p${index}/`);
        expect(told(`/p${index}.md`), line).toBe(/true|1/.test(line) ? 0 : 1);
      }
      for (const [offset, line] of shown.entries()) {
        const name = `p${lines.length + offset}`;
        expect(paths, line).toContain(`/posts/${name}/`);
        expect(told(`/${name}.md`), line).toBe(0);
      }
      const isOpen = (name: string) => posts.get(name).then((entry) => [!entry!.noindex, entry!.searchable]);
      expect(await isOpen("index1")).toEqual([false, true]);
      expect(await isOpen("index2")).toEqual([false, true]);
      expect(await isOpen("search1")).toEqual([true, false]);
      expect(await isOpen("search2")).toEqual([true, false]);

      // A database says null for a column that nobody filled in, and has 0 for false.
      const rows = [null, 0, false, 1, "yes"].map((draft, index) => ({ slug: `row${index}`, data: { draft } }));
      const stored = defineCollection({ load: () => rows, root, basePath: "/rows" });
      expect((await stored.pages()).map(({ path }) => path).sort()).toEqual([
        "/rows/row0/",
        "/rows/row1/",
        "/rows/row2/",
      ]);
      expect(told("external:row4")).toBe(1);
    } finally {
      warn.mockRestore();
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
    expect(JSON.parse(blogProc.stdout.toString().trim())).toEqual([
      "collection.ts",
      "content-files.ts",
      "index.ts",
      "parse.ts",
    ]);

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
    "An import in bad.mdx:1",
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

test("default Markdown escapes all raw HTML vectors", async () => {
  const payloads = [
    '<a title=">" href="javascript:alert(1)">click</a>',
    "<svg><style><img src=x onerror=alert(1)></style></svg>",
    "<script>alert(1)</script><img src=x onerror=alert(1)>",
    "<!--><img src=x onerror=alert(1)>-->",
    '<iframe src="https://evil.test"></iframe>',
    "[bad](javascript:alert(1))",
    "[ent](&#106;avascript:alert(1))",
    "[colon](javascript&colon;alert(1))",
  ];
  for (const input of payloads) {
    const out = renderMarkdown(input).html;
    const found: string[] = [];
    new HTMLRewriter()
      .on("*", {
        element(el) {
          const tag = el.tagName.toLowerCase();
          if (tag === "script" || tag === "svg" || tag === "iframe" || tag === "style") found.push("tag:" + tag);
          for (const [k, v] of el.attributes) {
            if (/^on/i.test(k)) found.push("attr:" + k);
            if (/^(?:href|src)$/i.test(k) && /javascript:/i.test(v)) found.push("url:" + k);
          }
        },
      })
      .transform(out);
    expect(found).toEqual([]);
  }
});

test("defineCollection rejects duplicate URLs (foo.md vs foo/index.md) and decodes HTML entities in fenced code language names", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "bj-cnt-url-"));
  try {
    mkdirSync(join(dir, "foo"), { recursive: true });
    writeFileSync(join(dir, "foo.md"), "---\ntitle: One\n---\nhi");
    writeFileSync(join(dir, "foo/index.md"), "---\ntitle: Two\n---\nhi");
    const col = defineCollection({ dir, basePath: "/docs" });
    await expect(col.all()).rejects.toThrow(/Duplicate content/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const langs: string[] = [];
  const rendered = renderMarkdown("```a&b\nfoo\n```\n", {
    highlight: (code, lang) => {
      langs.push(lang);
      return Bun.escapeHTML(code);
    },
  });
  expect(langs).toEqual(["a&b"]);
  expect(rendered.html).toContain('class="language-a&amp;b"');
  expect(rendered.html).not.toContain("&amp;amp;");
});

describe("an entry in a folder of its own", () => {
  const site = `
    import { defineCollection } from "bloodjet/content";
    const posts = defineCollection({ dir: "content/posts", basePath: "/posts" });
    export default {
      basePath: "/app",
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        ...(await posts.pages()),
        {
          path: "/read/[slug]/",
          meta: { title: "Read" },
          render: async ({ params }) => {
            const entry = await posts.get(params.slug);
            return <main>{entry ? <entry.Content /> : "none"}</main>;
          },
        },
      ],
    };`;
  const writeEntry = (file: string, body: string) =>
    Bun.write(join(root, "content/posts", file), `---\ntitle: ${file}\n---\n${body}`);

  const linkFrom = (html: string, text: string) =>
    new RegExp(`<a href="([^"]*)"[^>]*>${text}</a>`).exec(html)?.[1] ?? "no link";
  const publishedText = async () => {
    const texts: string[] = [];
    for await (const file of new Bun.Glob("**/*").scan({ cwd: join(root, "dist"), dot: true })) {
      texts.push(await Bun.file(join(root, "dist", file)).text());
    }
    return texts.join("\n");
  };

  test("has the name of the folder, and publishes the files it links to", async () => {
    await Bun.write(join(root, "site.tsx"), site);
    await writeEntry(
      "hello/index.md",
      "[Spec](./spec.pdf#page=2) [Data](data/my%20numbers.csv) [Other](../other/) [Release](./v1.2)\n\n![Hero](./hero.png)",
    );
    await writeEntry("other.md", "Text");
    await Bun.write(join(root, "content/posts/hello/spec.pdf"), "%PDF-1.7 spec");
    await Bun.write(join(root, "content/posts/hello/data/my numbers.csv"), "a,b");
    await Bun.write(join(root, "content/posts/hello/unused.pdf"), "NOT-LINKED");
    await Bun.write(
      join(root, "content/posts/hello/hero.png"),
      await sharp({ create: { width: 90, height: 60, channels: 3, background: "teal" } })
        .png()
        .toBuffer(),
    );
    await publish(root);
    const text = await publishedText();
    expect(text).toContain("%PDF-1.7 spec");
    expect(text).not.toContain("NOT-LINKED");
    for (const open of [start, dev]) {
      using server = await open(root, 0);
      const get = (path: string) => fetch(new URL(path, server.url));
      for (const page of ["/app/posts/hello/", "/app/read/hello/"]) {
        const html = await (await get(page)).text();
        expect(html).toContain('<a href="../other/">Other</a>');
        expect(html).toContain('<a href="./v1.2">Release</a>');
        expect(linkFrom(html, "Spec")).toMatch(/\/spec-\w+\.pdf#page=2$/);
        const spec = await get(linkFrom(html, "Spec"));
        expect(spec.headers.get("content-type")).toBe("application/pdf");
        expect(spec.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await spec.text()).toBe("%PDF-1.7 spec");
        expect(await (await get(linkFrom(html, "Data"))).text()).toBe("a,b");
        const image = await get(/<img[^>]* src="([^"]+)"/.exec(html)![1]!);
        expect({ page, status: image.status }).toEqual({ page, status: 200 });
      }
    }
  });

  test("a picture can have any name that a file can have, in Markdown and in frontmatter", async () => {
    const names = [
      "café.png",
      "my pic.png",
      "a%20b.png",
      "100%.png",
      "a#b.png",
      "a&b.png",
      "it's.png",
      "a=b.png",
      "صورة.png",
    ];
    const picture = await Bun.file(join(import.meta.dir, "fixture.png")).bytes();
    await Bun.write(join(root, "site.tsx"), site);
    for (const [index, name] of names.entries()) {
      // As an editor writes it into Markdown, where a "%" of the name itself has to be "%25".
      const address = encodeURI(name).replace("#", "%23");
      await Bun.write(
        join(root, `content/posts/p${index}/index.md`),
        `---\ntitle: Picture\nimage: "./${address}"\n---\n![Picture](./${address})`,
      );
      await Bun.write(join(root, `content/posts/p${index}`, name), picture);
    }
    await publish(root);
    for (const open of [start, dev]) {
      using server = await open(root, 0);
      for (const [index, name] of names.entries()) {
        const html = await (await fetch(new URL(`/app/posts/p${index}/`, server.url))).text();
        const inPage = /<img[^>]* src="([^"]+)"/.exec(html)?.[1];
        const shared = /<meta property="og:image" content="([^"]+)"/.exec(html)?.[1];
        for (const src of [inPage, shared]) {
          expect(src, name).toStartWith("/app/_bloodjet/");
          expect((await fetch(new URL(src!, server.url))).status, name).toBe(200);
        }
      }
    }
  });

  test("the cover of an entry opens where its page is rendered per request", async () => {
    for (const [name, background] of [
      ["hello", "red"],
      ["hidden", "blue"],
    ] as const) {
      const cover = sharp({ create: { width: 64, height: 32, channels: 3, background } });
      const entry = `---\ntitle: ${name}\nimage: ./cover.png\ndraft: ${name === "hidden"}\n---\nText`;
      await Bun.write(join(root, `content/posts/${name}/index.md`), entry);
      await Bun.write(join(root, `content/posts/${name}/cover.png`), await cover.png().toBuffer());
    }
    await Bun.write(
      join(root, "site.tsx"),
      `import { defineCollection } from "bloodjet/content";
      const posts = defineCollection({ dir: "content/posts" });
      export default { origin: "https://acme.example", visitor: null, pages: [{
        path: "/[slug]/",
        meta: async ({ params }) => (await posts.pages()).find(({ path }) => path === "/" + params.slug + "/").meta,
        render: () => <main>Page</main>,
      }, { path: "/", body: <main>Home</main> }] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    const html = await (await fetch(new URL("/hello/", server.url))).text();
    const cover = html.match(/og:image" content="https:\/\/acme\.example([^"]+)/)![1]!;
    expect((await fetch(new URL(cover, server.url))).status).toBe(200);
    const published = [...new Bun.Glob("**/cover-*").scanSync(join(root, "dist"))];
    expect(published.map((name) => `/${name}`)).toEqual([cover]);
  });

  test("a changed file gets a new address in development, and a new link to a file works", async () => {
    await Bun.write(join(root, "site.tsx"), site);
    await writeEntry("hello/index.md", "Text");
    await Bun.write(join(root, "content/posts/hello/spec.txt"), "one");
    using server = await dev(root, 0);
    const read = async () => {
      const html = await (await fetch(new URL("/app/posts/hello/", server.url))).text();
      const res = await fetch(new URL(linkFrom(html, "Spec"), server.url));
      return res.ok ? res.text() : "none";
    };
    const waitFor = async (text: string) => {
      for (let i = 0; i < 100 && (await read()) !== text; i++) await Bun.sleep(50);
      expect(await read()).toBe(text);
    };
    await writeEntry("hello/index.md", "[Spec](./spec.txt)");
    await waitFor("one");
    await Bun.write(join(root, "content/posts/hello/spec.txt"), "two");
    await waitFor("two");
  });

  test("a collection has a folder of its own, not one of the site's code or of another collection", async () => {
    const make = (...dirs: string[]) =>
      Bun.write(
        join(root, "site.tsx"),
        `import { defineCollection } from "bloodjet/content";
        for (const dir of ${JSON.stringify(dirs)}) defineCollection({ dir });
        export default { pages: [{ path: "/", body: <main>Home</main> }] };`,
      );
    await Bun.write(join(root, "src/a.ts"), "");
    await writeEntry("news/today.md", "Text");
    // Whoever writes the entries can make these, and they are no code of the site.
    for (const name of ["routes/a.md", "src/b.md", "public/c.md", "package.json"])
      await writeEntry(`news/${name}`, "{}");
    for (const dir of [".", "..", "src", "public", "routes", "dist"]) {
      await make(dir);
      await expect(publish(root), dir).rejects.toThrow("Give the collection a folder of its own");
    }
    await Bun.write(join(root, "src/routes/about/page.tsx"), "export default () => <main>About</main>;");
    await Bun.write(join(root, "public/robots.txt"), "");
    for (const folder of [".", "src", "public", "src/routes"]) {
      const link = `content/${folder.length}`;
      await symlink(join(root, folder), join(root, link));
      await make(link);
      await expect(publish(root), folder).rejects.toThrow("Give the collection a folder of its own");
      await unlink(join(root, link));
    }
    await rm(join(root, "src/routes"), { recursive: true });
    await make("content/posts", "content/posts/news");
    await expect(publish(root)).rejects.toThrow('"content/posts/news" is inside the one in "content/posts"');
    await symlink(join(root, "content/posts/news"), join(root, "content/news"));
    await make("content/posts", "content/news");
    await expect(publish(root)).rejects.toThrow('"content/news" is inside the one in "content/posts"');
    await make("content/posts/news", "content/posts/news");
    await publish(root);
  });

  describe("publishes nothing else, whoever writes the content", () => {
    const secret = "SECRETROW";
    const own = "content/posts/hello";
    const files = [
      ".env",
      "customers.csv",
      "content/posts/next-to-it.csv",
      "content/posts/draft/plan.csv",
      `${own}/.env`,
      `${own}/.hidden/plan.csv`,
      `${own}/part/plan.csv`,
      `${own}/notes.ts`,
      `${own}/notes.tsx`,
      `${own}/notes.json`,
      `${own}/notes.sqlite`,
      `${own}/notes.html`,
      `${own}/notes.svg`,
      `${own}/notes.js`,
    ];
    const setUp = async (body: string) => {
      await Bun.write(join(root, "site.tsx"), site);
      for (const file of files) await Bun.write(join(root, file), secret);
      await writeEntry("hello/index.md", body);
      await Bun.write(join(root, "content/posts/draft/index.md"), "---\ntitle: Draft\ndraft: true\n---\nText");
      await Bun.write(join(root, own, "part/index.md"), "---\ntitle: Part\ndraft: true\n---\nText");
      await Bun.write(join(root, own, "draft.md"), `---\ntitle: Draft\ndraft: true\n---\n${secret}`);
      await symlink(join(root, "customers.csv"), join(root, own, "link.csv"));
      await symlink(root, join(root, own, "linked-folder"));
      await symlink(join(root, own, "notes.sqlite"), join(root, own, "renamed.csv"));
    };

    test.each([
      ["the folder of a draft", "../draft/plan.csv", "belongs to another entry"],
      ["another entry inside the folder", "./part/plan.csv", "belongs to another entry"],
      ["../ out of the content folder", "../../../customers.csv", "is outside content/posts/"],
      ["encoded dots", "./%2e%2e/%2e%2e/%2e%2e/customers.csv", "is outside content/posts/"],
      ["encoded slashes", "./..%2f..%2f..%2fcustomers.csv", "is outside content/posts/"],
      ["dots encoded twice", "./%252e%252e/%252e%252e/%252e%252e/customers.csv", "names no file"],
      ["backslashes", "./..\\\\..\\\\..\\\\customers.csv", "is outside content/posts/"],
      ["encoded backslashes", "./..%5c..%5c..%5ccustomers.csv", "is outside content/posts/"],
      ["a null byte", "./notes.sqlite%00.csv", "names no file"],
      ["a link to a file outside", "./link.csv", "names no file"],
      ["a link to a folder outside", "./linked-folder/customers.csv", "names no file"],
      ["a link with another type", "./renamed.csv", "names no file"],
      ["a dot file", "./.env", "type"],
      ["a dot folder", "./.hidden/plan.csv", "names no file"],
      ["a .ts file", "./notes.ts", "type"],
      ["a .tsx file", "./notes.tsx", "type"],
      ["a .json file", "./notes.json", "type"],
      ["a .sqlite file", "./notes.sqlite", "type"],
      ["an .html file", "./notes.html", "type"],
      ["an .svg file", "./notes.svg", "type"],
      ["a .js file", "./notes.js", "type"],
      ["a file that is not there", "./missing.pdf", "names no file"],
    ])("%s stops the build", async (_, address, message) => {
      await setUp(`Text\n\n[File](<${address}>)`);
      const failure = await publish(root).then(
        () => "",
        (error: Error) => error.message,
      );
      expect(failure).toMatch(/hello\/index\.md(?::6)?: /);
      expect(failure).toContain(message);
      expect(existsSync(join(root, "dist")) ? await publishedText() : "").not.toContain(secret);
    });

    test.each(["scan.png", "scan.jpg", "scan.ico", "scan.svg"])(
      "%s with something else in it stops the build",
      async (name) => {
        await setUp("Text");
        await Bun.write(join(root, own, name), secret);
        for (const written of [`![Scan](./${name})`, `[Scan](./${name})`]) {
          await writeEntry("hello/index.md", written);
          await expect(publish(root), written).rejects.toThrow(/hello\/index\.md(?::\d+)?: .*(?:is none|has a type)/);
        }
      },
    );

    test("an entry without a folder of its own can name the files that belong to no other entry", async () => {
      await setUp("Text");
      await Bun.write(join(root, "content/posts/free.csv"), "FREE");
      await writeEntry("other.md", "[File](./free.csv)");
      await publish(root);
      expect(await publishedText()).toContain("FREE");
      expect(await publishedText()).not.toContain(secret);
      await writeEntry("other.md", "[File](./hello/part/plan.csv)");
      await expect(publish(root)).rejects.toThrow(
        /other\.md:4: .*belongs to another entry, content\/posts\/hello\/part/,
      );
    });

    test("a draft publishes none of its files", async () => {
      await setUp("Text");
      await Bun.write(
        join(root, "content/posts/draft/index.md"),
        "---\ntitle: Draft\ndraft: true\n---\n[Plan](./plan.csv)",
      );
      await publish(root);
      expect(await publishedText()).not.toContain(secret);
    });
  });

  describe("HTML of a visitor gets no file, on a page made in the build or per request", () => {
    const makeImage = (background: string) =>
      sharp({ create: { width: 700, height: 400, channels: 3, background } })
        .png()
        .toBuffer();
    /** The address that this file has if it is published. */
    const addressFor = async (path: string) => {
      const { name, ext } = parse(path);
      return `/_bloodjet/${name}-${addressHash(await Bun.file(join(root, path)).bytes())}${ext}`;
    };
    const setUp = async (comment: string) => {
      await Bun.write(join(root, "comment.html"), comment);
      await Bun.write(
        join(root, "site.tsx"),
        `import { cached } from "bloodjet/server";
        import { defineCollection } from "bloodjet/content";
        import logo from "./logo.png";
        const posts = defineCollection({ dir: "content/posts", basePath: "/posts" });
        const readHtml = cached("html-${root}", async (slug) => (await posts.get(slug)).html, { ttl: 600 });
        const comment = await Bun.file(import.meta.dir + "/comment.html").text();
        const read = async () => <main>
          <section id="entry" dangerouslySetInnerHTML={{ __html: await readHtml("hello") }} />
          <section id="comment" dangerouslySetInnerHTML={{ __html: comment }} />
          <img id="logo" src={logo} alt="" />
        </main>;
        export default {
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: await read() },
            { path: "/live/", meta: { title: "Live" }, render: read },
          ],
        };`,
      );
      await Bun.write(join(root, "logo.png"), await makeImage("teal"));
      await writeEntry("hello/index.md", "[Spec](./spec.pdf)\n\n![Hero](./hero.png)");
      await Bun.write(join(root, "content/posts/hello/spec.pdf"), "%PDF-1.7 spec");
      await Bun.write(join(root, "content/posts/hello/hero.png"), await makeImage("gold"));
      await Bun.write(
        join(root, "content/posts/launch/index.md"),
        "---\ntitle: Launch\ndraft: true\n---\n[Plan](./plan.pdf)\n\n![Hero](./hero.png)",
      );
      await Bun.write(join(root, "content/posts/launch/plan.pdf"), "%PDF-1.7 SECRETPLAN");
      await Bun.write(join(root, "content/posts/launch/hero.png"), await makeImage("crimson"));
    };
    const readSections = (html: string) => {
      const found: Record<string, string[]> = { entry: [], comment: [], logo: [] };
      for (const id of ["entry", "comment"]) {
        new HTMLRewriter()
          .on(`#${id} a, #${id} img`, {
            element: (el) => void found[id]!.push(el.getAttribute("href") ?? el.getAttribute("src")!),
          })
          .transform(html);
      }
      new HTMLRewriter()
        .on("#logo", { element: (el) => void found.logo!.push(el.getAttribute("src")!) })
        .transform(html);
      return found;
    };

    test("an address without the right hash, or with the right one of a draft's file, stays text", async () => {
      await setUp("");
      const addresses = [
        "/_bloodjet/plan-1a2b3c4d5e1a2b3c4d5e.pdf",
        "/_bloodjet/missing-1a2b3c4d5e1a2b3c4d5e.pdf",
        await addressFor("content/posts/launch/plan.pdf"),
        await addressFor("content/posts/launch/hero.png"),
        "/_bloodjet/hero-1a2b3c4d5e1a2b3c4d5e.png",
        await addressFor("site.tsx"),
      ];
      const link = (address: string) => `<a href="${address}" data-bj-file="./content/posts/launch/plan.pdf">x</a>`;
      const image = (address: string) => `<img src="${address}" srcset="x 2x" data-avif fetchpriority="high" alt="">`;
      await setUp(addresses.map((address) => link(address) + image(address)).join(""));
      const expected = addresses.flatMap((address) => [address, address]);
      // The second build gets the HTML of the entry from the cache, without rendering the entry.
      for (let build = 0; build < 2; build++) {
        await publish(root);
        const crimson = addressHash(await Bun.file(join(root, "content/posts/launch/hero.png")).bytes());
        const published = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: join(root, "dist"), dot: true }));
        expect(published.filter((file) => file.includes(crimson) || file.includes("plan"))).toEqual([]);
        expect((await publishedText()).split("SECRETPLAN").length).toBe(1);
        for (const open of [start, dev]) {
          using server = await open(root, 0);
          for (const path of ["/", "/live/"]) {
            const html = await (await fetch(new URL(path, server.url))).text();
            const { entry, comment, logo } = readSections(html);
            expect({ path, comment }).toEqual({ path, comment: expected });
            for (const address of [...entry!, ...logo!]) {
              expect({ address, status: (await fetch(new URL(address, server.url))).status }).toEqual({
                address: expect.stringMatching(/^\/_bloodjet\//),
                status: 200,
              });
            }
            expect(entry).toHaveLength(2);
          }
        }
      }
    }, 60_000);

    test("a path alone names no file and can't stop the build, not even for a file that the site shows", async () => {
      const paths = ["content/posts/launch/hero.png", "content/posts/hello/hero.png", "logo.png", "missing.png"];
      const publishImages = async (comment: string) => {
        await setUp(comment);
        await publish(root);
        return (await Array.fromAsync(new Bun.Glob("**/*.{png,webp,avif}").scan(join(root, "dist")))).sort();
      };
      const images = await publishImages("");
      const comment = `${paths.map((path) => `<img src="./${path}" srcset="x 2x" alt="">`).join("")}
        <a href="./site.tsx" download>x</a> <a href="./javascript:alert(1)" download>x</a>
        <link rel="icon" href="./logo.png"> <meta property="og:image" content="./missing.png">`;
      expect(await publishImages(comment)).toEqual(images);
      using server = await start(root, 0);
      for (const path of ["/", "/live/"]) {
        const page = new URL(path, server.url);
        const { comment } = readSections(await (await fetch(page)).text());
        expect(comment).toEqual([...paths, "site.tsx", "javascript:alert(1)"].map((name) => "./" + name));
      }
    }, 60_000);

    test("raw HTML names no file and stops nothing wherever it stands, and the text of a script stays as it is", async () => {
      await setUp("");
      const inner = ["style", "title", "textarea", "body", "p"]
        .map((tag) => `<${tag}><img src="./logo.png"></${tag}>`)
        .join("");
      const script = `const card = "<img src='./logo.png'>";`;
      await Bun.write(
        join(root, "site.tsx"),
        `const [inner, script] = ${JSON.stringify([inner, script])};
        const read = () => <main>
          <p dangerouslySetInnerHTML={{ __html: "<title>x</title>" }} />
          <svg dangerouslySetInnerHTML={{ __html: inner }} />
          <svg><g dangerouslySetInnerHTML={{ __html: inner }} /></svg>
          <math {...{ dangerouslySetInnerHTML: { __html: inner } }} />
          <script dangerouslySetInnerHTML={{ __html: script }} />
        </main>;
        export default {
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: read() },
            { path: "/live/", meta: { title: "Live" }, render: read },
          ],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      for (const path of ["/", "/live/"]) {
        const html = await (await fetch(new URL(path, server.url))).text();
        expect(html.split(inner)).toHaveLength(4);
        expect(html).toContain(`<script>${script}</script>`);
        expect(html).toContain("<p><title>x</title></p>");
      }
    });

    test("no tag or attribute in raw HTML stops the build or a page rendered per request", async () => {
      const sources = await Array.fromAsync(
        new Bun.Glob("src/**/*.{ts,tsx}").scan(join(import.meta.dir, "..")),
        (file) => Bun.file(join(import.meta.dir, "..", file)).text(),
      );
      const ours = new Set(sources.join("\n").match(/data-[a-z][a-z-]*/g));
      const names = [...ours, "src", "srcset", "href", "content", "width", "download", "is", "slot", "id", "name"];
      const tags = ["html", "head", "body", "title", "base", "meta", "link", "img", "a", "form", "input", "button"];
      tags.push("template", "svg", "script", "style", "textarea", "p");
      const values = [
        "",
        "-1",
        "x",
        "./x",
        "./logo.png",
        "/_bloodjet/logo-1a2b3c4d5e1a2b3c4d5e.png",
        "//x",
        "https://other.example/x.png",
        "{",
        "%",
      ];
      // All values of one attribute stand on one page, each in a paragraph of its own.
      const pieces = tags.flatMap((tag) => [
        [`<${tag}>x</${tag}>`],
        ...names.map((name) => values.map((value) => `<${tag} ${name}="${value}">x</${tag}>`)),
      ]);
      await setUp("");
      await Bun.write(join(root, "pieces.json"), JSON.stringify(pieces));
      await Bun.write(
        join(root, "site.tsx"),
        `const pieces = await Bun.file(import.meta.dir + "/pieces.json").json();
        const show = (group) => <main>{group.map((html) => <p dangerouslySetInnerHTML={{ __html: html }} />)}</main>;
        export default {
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            ...pieces.map((group, i) => ({ path: "/piece-" + i + "/", meta: { title: "Piece" }, body: show(group) })),
            { path: "/live/", meta: { title: "Live" }, render: ({ request }) => show(pieces[new URL(request.url).searchParams.get("piece")]) },
          ],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      const refused: string[][] = [];
      for (const [i, piece] of pieces.entries()) {
        const res = await fetch(new URL("/live/?piece=" + i, server.url));
        if (res.status !== 200 || !(await res.text()).endsWith("</html>")) refused.push(piece);
      }
      expect(refused.slice(0, 5)).toEqual([]);
    }, 120_000);

    test("a comment stops nothing with a wrong attribute, and can't ask for sizes", async () => {
      await setUp("");
      await setUp(`<img src="${await addressFor("logo.png")}" data-avif alt="">`);
      await publish(root);
      const listFiles = async () =>
        (await Array.fromAsync(new Bun.Glob("**/*").scan(join(root, "dist/_bloodjet")))).sort();
      const files = await listFiles();
      const logo = await addressFor("logo.png");
      const spec = await addressFor("content/posts/hello/spec.pdf");
      const attributes = [
        'srcset="x 2x"',
        'width="-5"',
        'width="0.5"',
        'width="wide"',
        'width="123"',
        'data-avif data-widths="321 322 323" data-quality="7"',
        'data-widths="x -1"',
        'data-quality="900"',
        'data-layout="toString"',
      ];
      await setUp(
        attributes.map((text) => `<img src="${logo}" ${text} alt="">`).join("") +
          `<img src="./public/missing.png" alt=""><img src="https://other.example/x.png" data-remote data-quality="900" alt="">` +
          `<img src="${spec}" alt="">`,
      );
      await publish(root);
      expect(await listFiles()).toEqual(files);
      using server = await start(root, 0);
      for (const path of ["/", "/live/"]) {
        const res = await fetch(new URL(path, server.url));
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
        const { comment } = readSections(await res.text());
        expect(comment!.splice(-3, 2)).toEqual(["./public/missing.png", "https://other.example/x.png"]);
        expect(comment).toEqual([...attributes.map(() => logo), spec]);
        for (const address of [logo, spec]) expect((await fetch(new URL(address, server.url))).status).toBe(200);
      }
    });

    test("text of a visitor in the props of an island is no image, and an imported image is one", async () => {
      await setUp("");
      const names = [
        "./private/scan.png",
        "./content/posts/hello/hero.png",
        await addressFor("content/posts/hello/spec.pdf"),
      ];
      await Bun.write(join(root, "private/scan.png"), await makeImage("navy"));
      await Bun.write(
        join(root, "card.tsx"),
        `"use client"; export default ({ user, photo }) => <img id="logo" src={photo} alt={user.names.join()} />;`,
      );
      await Bun.write(
        join(root, "site.tsx"),
        `import { defineCollection } from "bloodjet/content";
        import Card from "./card";
        import logo from "./logo.png";
        const posts = defineCollection({ dir: "content/posts", basePath: "/posts" });
        const card = () => <main><Card photo={logo} user={{ names: ${JSON.stringify(names)} }} /></main>;
        export default {
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: card() },
            { path: "/live/", meta: { title: "Live" }, render: card },
            ...(await posts.pages()),
          ],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      for (const path of ["/", "/live/"]) {
        const html = await (await fetch(new URL(path, server.url))).text();
        let props = "";
        new HTMLRewriter()
          .on("script[data-props]", { element: (el) => void (props = el.getAttribute("data-props")!) })
          .transform(html);
        const [{ user, photo }] = JSON.parse(props.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
        expect({ path, names: user.names }).toEqual({ path, names });
        expect({ path, photo }).toEqual({ path, photo: expect.stringMatching(/^\/_bloodjet\//) });
        expect((await fetch(new URL(photo, server.url))).status).toBe(200);
      }
    });
  });

  test("two files for one name are an error that names both, for one entry too", async () => {
    await Bun.write(join(root, "site.tsx"), site);
    await writeEntry("hello.md", "One");
    await writeEntry("hello/index.md", "Two");
    const posts = defineCollection({ dir: "content/posts", root });
    for (const read of [() => posts.all(), () => posts.get("hello")]) {
      await expect(read()).rejects.toThrow(/hello\/index\.md.*hello\.md/);
    }
  });
});

describe("get() of a collection with `load`", () => {
  test("asks the loader for that one entry, as a parameter of its query", async () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE posts (slug TEXT, body TEXT)");
    for (const slug of ["one", "two", "guides/three"])
      db.run("INSERT INTO posts VALUES (?, ?)", [slug, `Body ${slug}`]);
    let rowsRead = 0;
    const posts = defineCollection({
      load(slug) {
        const rows = db
          .query<{ slug: string; body: string }, [string | null]>("SELECT * FROM posts WHERE ?1 IS NULL OR slug = ?1")
          .all(slug ?? null);
        rowsRead += rows.length;
        return rows;
      },
    });
    expect((await posts.get("two"))?.body).toBe("Body two");
    expect((await posts.get("/guides/three/"))?.body).toBe("Body guides/three");
    expect(await posts.get("x' OR '1'='1")).toBeUndefined();
    expect(rowsRead).toBe(2);
    expect(await posts.all()).toHaveLength(3);
  });

  test("finds the entry when the loader returns all of them", async () => {
    const posts = defineCollection({
      load: (_slug) => [
        { slug: "a", body: "A" },
        { slug: "hidden", body: "H", data: { draft: true } },
      ],
    });
    expect((await posts.get("a"))?.body).toBe("A");
    expect(await posts.get("hidden")).toBeUndefined();
    expect((await posts.get("hidden", { includeDrafts: true }))?.body).toBe("H");
  });

  test("a row counts only if its slug is written as its address, and is the only one with it", async () => {
    const row = (slug: string | number, body = "", data: Record<string, unknown> = {}) => ({ slug, body, data });
    const rows = [
      ...["hello", "a/b", "caf\u00e9", "stra\u00dfe", "strasse", "index"].map((slug) => row(slug, slug)),
      row(2026, "2026"),
      row("out", "out"),
      row("out", "a draft of it", { draft: true }),
      ...["first", "second"].map((body) => row("twice", body, { date: "2026-01-01", email: "private@example.com" })),
      ...["Hello", "hello/", "/hello", "cafe\u0301", "hello/index", "index.html", "a//b", "", "a/../hello"].map(
        (slug) => row(slug),
      ),
      row("refused", "", { title: 1 }),
      row("kept", "kept"),
      row("kept", "refused", { title: 1 }),
    ];
    const schema = (data: Record<string, unknown>) => {
      if (data.title === 1) throw new Error("title is no text");
      return data;
    };
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const posts = defineCollection({ load: (_slug) => rows, basePath: "/posts", schema });
    const shown = ["hello", "a/b", "caf\u00e9", "stra\u00dfe", "strasse", "index", "2026", "out", "kept"].sort();
    expect((await posts.all()).map(({ body }) => body).sort()).toEqual(shown);
    for (const slug of shown) expect((await posts.get(slug))?.body, slug).toBe(slug);
    for (const slug of ["Hello", "twice", "refused", "hello/index", ""]) {
      expect(await posts.get(slug), slug).toBeUndefined();
    }
    const told = warn.mock.calls.flat().map(String);
    // One line for all of them, with what to write instead.
    expect(told.filter((line) => line.includes("Hello"))).toEqual([
      expect.stringMatching(/ 9 rows .*"Hello", "hello\/", "\/hello"\. .*slug\.toLowerCase\(\)/),
    ]);
    expect(told.join("\n")).toMatch(/2 rows have the slug "twice".*unique index/);
    expect(told.join("\n")).toMatch(/title is no text.*The row is left out/);
    expect(told.join("\n")).not.toContain("private@example.com");
  });

  test("an entry that is out is shown instead of its own draft, also where drafts are", async () => {
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const rows = [
      { slug: "a", body: "draft", data: { draft: true } },
      { slug: "a", body: "out" },
      { slug: "b", body: "only a draft", data: { draft: true } },
      { slug: "c", body: "one", data: { status: "draft" } },
    ];
    const schema = (data: Record<string, unknown>) => ({ ...data, draft: data.status === "draft" });
    const bodies = async (drafts: "include" | "exclude") =>
      (await defineCollection({ load: () => rows, drafts, schema }).all()).map(({ body }) => body);
    expect(await bodies("include")).toEqual(["out", "only a draft", "one"]);
    expect(await bodies("exclude")).toEqual(["out"]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("a warning about a page that is gone is told, however many others there are", async () => {
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const noise = Array.from({ length: 300 }, (_, n) => ({ slug: `n${n}`, data: { draft: `x${n}`, title: n } }));
    const load = () => [...noise, { slug: "hello", body: "one" }, { slug: "hello", body: "two" }];
    const schema = (data: Record<string, unknown>) => {
      if (Number(data.title) % 2) throw new Error("title is no text");
      return data;
    };
    await defineCollection({ load, schema, drafts: "include" }).all();
    expect(warn.mock.calls.flat().join("\n")).toMatch(/2 rows have the slug "hello".*unique index/);
  });

  test("a row with anything in any field stops nothing and takes nothing from the others", async () => {
    using _warn = spyOn(console, "warn").mockImplementation(() => {});
    const values = [
      undefined,
      null,
      0,
      -1,
      true,
      "",
      "x",
      [],
      {},
      [1, null],
      new Date(Number.NaN),
      Symbol("x"),
      () => 1,
    ];
    const odd = [...values, Object.create(null), { toString: 1 }, new Uint8Array([1, 2]), 10n, Buffer.from("a")];
    const fields = ["slug", "body", "data", "lastmod", "filePath"];
    const rows = fields.flatMap((field, i) =>
      odd.map((value, n) => ({ slug: `odd-${i}-${n}`, body: "Odd", data: { title: "Odd" }, [field]: value })),
    );
    const load = () => [...rows, ...odd, { slug: "honest", body: "Honest" }] as { slug: string; body?: string }[];
    const posts = defineCollection({ load, basePath: "/posts" });
    const entries = await posts.all();
    expect(entries.find(({ slug }) => slug === "honest")?.body).toBe("Honest");
    for (const entry of entries) expect(typeof entry.html, entry.slug).toBe("string");
    expect((await posts.pages()).map(({ path }) => path)).toContain("/posts/honest/");
  });

  test("a schema that refuses every row says so before it names the rows, and stops nothing", async () => {
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const load = (count: number) => () => Array.from({ length: count }, (_, n) => ({ slug: `row${n}`, data: { n } }));
    const refuse = (from: number) => (data: Record<string, unknown>) => {
      if (Number(data.n) >= from) throw new Error("title is required");
      return data;
    };
    const told = () => warn.mock.calls.splice(0).map(([line]) => String(line));
    expect(await defineCollection({ load: load(3), basePath: "/posts", schema: refuse(0) }).all()).toEqual([]);
    const lines = told();
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/All 3 rows of \/posts were left out: .*title is required.*`schema`/);
    // One row that is fine shows that the schema can be met.
    expect(await defineCollection({ load: load(3), basePath: "/notes", schema: refuse(1) }).all()).toHaveLength(1);
    expect(told().join("\n")).not.toContain("All ");
  });

  test("an entry with noindex is in no feed, whoever writes the items", async () => {
    using _warn = spyOn(console, "warn").mockImplementation(() => {});
    const row = (slug: string, data: Record<string, unknown> = {}) => ({ slug, data: { date: "2026-01-01", ...data } });
    const rows = [row("shown"), row("hidden", { noindex: true }), row("unclear", { noindex: "yes" })];
    const posts = defineCollection({ load: () => rows, basePath: "/posts" });
    const own = await posts.feedItems(({ url, slug }) => ({ url, title: slug, date: "2026-01-01" }));
    for (const items of [own, await posts.feedItems()]) expect(items.map(({ url }) => url)).toEqual(["/posts/shown/"]);
  });

  test("text without a file of its own publishes no picture of the project by its path", async () => {
    const picture = (color: string) => sharp({ create: { width: 640, height: 360, channels: 3, background: color } });
    for (const name of ["body", "cover", "direct", "trusted", "blank", "named", "0", "1", "2"]) {
      await Bun.write(join(root, `private/${name}.png`), await picture("red").png().toBuffer());
    }
    for (const file of ["cover.png", "content/photo.png", "content/shared.png", "public/logo.png"]) {
      await Bun.write(join(root, file), await picture("lime").png().toBuffer());
    }
    await Bun.write(
      join(root, "content/post.md"),
      "---\ntitle: Post\nimage: ./shared.png\n---\n![Photo](./photo.png)\n",
    );
    await Bun.write(
      join(root, "site.tsx"),
      `import { defineCollection, renderMarkdown } from "bloodjet/content";
      import cover from "./cover.png";
      const rows = [
        { slug: "body", body: "![Body](./private/body.png) ![Again](././private/body.png) ![Logo](/logo.png)" },
        { slug: "cover", data: { image: "./private/cover.png" } },
        // The name of a file is the word of the loader. No file of the project was read.
        ...["named", "missing"].map((name) => (
          { slug: name, filePath: import.meta.dir + "/row.md", data: { image: "./private/" + name + ".png" } })),
        ...[" ./", "\\t./", "\\n./", "\\u0001 ./", "\\u00a0./", "\\ufeff./", ".\\t/", "./\\r"].flatMap((start, n) => [
          { slug: "blank" + n, data: { image: start + "private/blank.png" } },
          { slug: "blank-og" + n, data: { ogImage: start + "private/blank.png" } },
        ]),
        { slug: "own", data: { image: cover } },
        ...[0, 1, 2].map((n) => ({ slug: "row" + n, body: "![Row](./private/" + n + ".png)" })),
      ];
      const load = (list) => () => list.map((row) => ({ ...row, data: { title: row.slug, ...row.data } }));
      const blog = defineCollection({ basePath: "/blog", load: load(rows) });
      const html = defineCollection({ basePath: "/html", allowTrustedHtml: true, load: load([
        { slug: "a", body: '<img src="&#46;/private/trusted.png">' },
        { slug: "b", body: '<img src=" ./private/blank.png">' },
        { slug: "c", body: '<img src="&nbsp;./private/blank.png">' },
      ]) });
      const posts = defineCollection({ dir: "content", basePath: "/posts" });
      export default {
        origin: "https://acme.example",
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main>{renderMarkdown("![Direct](./private/direct.png)").render()}</main> },
          ...(await blog.pages()), ...(await html.pages()), ...(await posts.pages()),
        ],
      };`,
    );
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    await publish(root);
    const read = (name: string) => Bun.file(join(root, "dist", name)).text();
    const isGreen = async (name: string) => {
      const [red, green] = await sharp(join(root, "dist", name))
        .removeAlpha()
        .raw()
        .toBuffer();
      return green! > 200 && red! < 50;
    };
    const pictures = [...new Bun.Glob("**/*.{png,webp,avif,jpg}").scanSync({ cwd: join(root, "dist") })];
    expect(pictures.length).toBeGreaterThan(3);
    for (const name of pictures) expect(await isGreen(name), name).toBe(true);
    expect(await read("blog/cover/index.html")).not.toContain("og:image");
    const shareImage = /property="og:image" content="https:\/\/acme\.example(\/_bloodjet\/[^"]+)"/;
    for (const page of ["blog/own", "posts/post"]) expect(await read(`${page}/index.html`), page).toMatch(shareImage);
    expect(await read("posts/post/index.html")).toMatch(/<img[^>]* src="\/_bloodjet\//);
    expect(await read("blog/body/index.html")).toContain('src="/logo.png"');
    // Said to be left out, so its address isn't in the page either.
    for (const page of [
      "index",
      "blog/body/index",
      "blog/row0/index",
      "html/a/index",
      "html/b/index",
      "html/c/index",
    ]) {
      const html = await read(`${page}.html`);
      expect(html, page).toContain("<img");
      expect(html, page).not.toContain("private/");
    }

    const told = warn.mock.calls.flat().filter((line) => String(line).includes("isn't shown"));
    // Once for a folder, however many rows have a picture in it.
    expect(told.map((line) => /"([./]*private\/)\w+/.exec(line)?.[1]).sort()).toEqual(["././private/", "./private/"]);
    for (const line of told) expect(line).toMatch(/private\/\w+\.png" isn't shown\. .*public\/.*import it/);
    const { issues } = await auditSite(root);
    const values = issues.filter(({ kind }) => kind === "bad-value").map(({ detail }) => detail);
    expect(values.join("\n")).toContain("isn't shown");
  });

  test("a share picture whose path comes from data never replaces a file of the site", async () => {
    await Bun.write(join(root, "public/logo.png"), "From public");
    await Bun.write(join(root, "public/img/a.png"), "From public");
    await Bun.write(
      join(root, "site.tsx"),
      `import { defineCollection } from "bloodjet/content";
      const rows = defineCollection({ load: () => ["logo", "img/a", "site", "free"].map((slug) => ({ slug, data: { title: slug } })) });
      const body = <main>Page</main>;
      const made = await rows.pages(({ entry }) => ({ path: "/made/" + entry.slug + "/", og: { path: () => "/" + entry.slug + ".png" } }));
      const written = await rows.pages(({ entry }) => ({ path: "/data/" + entry.slug + "/", og: { path: "/" + entry.slug + ".png" } }));
      export default {
        origin: "https://acme.example",
        og: { path: "/site.png" },
        pages: [
          ...made, ...written,
          { path: "/", meta: { title: "Home" }, body },
          ...["/one/", "/two/"].map((path) => ({ path, meta: { title: "Same" }, og: { path: () => "/shared.png" }, body })),
        ],
      };`,
    );
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    await publish(root);
    const dist = (name: string) => Bun.file(join(root, "dist", name));
    const pictureOf = async (page: string) =>
      (await dist(`${page}index.html`).text()).match(/og:image" content="https:\/\/acme\.example([^"]+)/)?.[1];
    expect(await dist("logo.png").text()).toBe("From public");
    expect(await dist("img/a.png").text()).toBe("From public");
    for (const folder of ["made", "data"]) {
      for (const slug of ["logo", "img/a", "site"]) expect(await pictureOf(`${folder}/${slug}/`), slug).toBeUndefined();
      expect(await pictureOf(`${folder}/free/`)).toBe("/free.png");
    }
    expect(await pictureOf("")).toBe("/site.png");
    for (const page of ["one/", "two/"]) expect(await pictureOf(page)).toBe("/shared.png");
    expect(warn.mock.calls.flat().filter((line) => String(line).includes("no such picture"))).toHaveLength(6);
  });

  test("text that `math` or `highlight` can't take is shown as it was written, and only in a file it stops the build", async () => {
    const formulas = "Before $x$\n\n$$\n{<script>alert(1)</script>\n$$\n\nin {<b>1</b> $ and $a{<i>b$ after";
    const body = `${formulas}\n\n\`\`\`ts title="one"\nlet { = "<script>";\n\`\`\`\n\nEnd`;
    await Bun.write(
      join(root, "site.tsx"),
      `import { defineCollection, renderMarkdown } from "bloodjet/content";
      // As a parser does with many brackets inside each other.
      const open = (depth) => open(depth + 1) + 1;
      const hooks = {
        math: (tex) => tex.includes("{") ? String(open(0)) : "<i>drawn " + tex + "</i>",
        highlight: (code) => { if (code.includes("{")) throw new Error("No such code: " + code); return code; },
      };
      const body = ${JSON.stringify(body)};
      const rows = [{ slug: "one", body }, { slug: "two", body: "$y$" }, { slug: "later", body: "$$z{$$" }];
      const built = defineCollection({ basePath: "/built", load: () => rows, ...hooks });
      const live = defineCollection({ basePath: "/live", load: () => rows.map((row) => ({ ...row, filePath: "live:" + row.slug })), ...hooks, math: async () => "late" });
      export default { visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        ...(await built.pages()),
        { path: "/live/[slug]/", meta: { title: "Live" }, render: async ({ params }) => {
          const entry = await live.get(params.slug);
          return <main><entry.Content /></main>;
        } },
        { path: "/typed/", meta: { title: "Typed" }, render: () => <main>{renderMarkdown(body, hooks).render()}</main> },
        ...(process.env.WITH_FILE ? await defineCollection({ dir: "posts", basePath: "/posts", ...hooks }).pages() : []),
      ] };`,
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await publish(root);
      using server = await start(root, 0);
      const code = '<pre><code class="language-ts">let { = &quot;&lt;script&gt;&quot;;\n</code></pre>';
      for (const [path, drawn] of [
        ["/built/one/", "<i>drawn x</i>"],
        ["/live/one/", "$x$"],
        ["/typed/", "<i>drawn x</i>"],
      ] as const) {
        const answer = await fetch(new URL(path, server.url));
        const html = await answer.text();
        expect([path, answer.status]).toEqual([path, 200]);
        for (const part of [
          `<p>Before ${drawn}</p>`,
          "<p>$$\n{&lt;script&gt;alert(1)&lt;/script&gt;\n$$</p>",
          "$a{&lt;i&gt;b$ after</p>",
          code,
          "<p>End</p>",
        ])
          expect([path, html]).toEqual([path, expect.stringContaining(part)]);
      }
      expect(await (await fetch(new URL("/built/two/", server.url))).text()).toContain("<i>drawn y</i>");
      const told = warn.mock.calls.flat().filter((line) => /`(?:math|highlight)`/.test(line));
      const of = (where: string, hook: string) => told.filter((line) => line.includes(where) && line.includes(hook));
      expect(of("external:one", "`math`")).toHaveLength(1);
      expect(of("external:one", "`highlight`")).toHaveLength(1);
      expect(of("external:later", "`math`")).toHaveLength(1);
      expect(of("live:one", "`math`")).toHaveLength(1);
      expect(of("renderMarkdown()", "`math`")).toHaveLength(1);
      expect(told.join()).not.toMatch(/script|No such code/);

      await Bun.write(join(root, "posts/mine.md"), "---\ntitle: Mine\n---\nText\n\n$$a{$$\n");
      process.env.WITH_FILE = "1";
      await expect(publish(root)).rejects.toThrow(/posts\/mine\.md:6: .*call stack/);
      await Bun.write(join(root, "posts/mine.md"), "---\ntitle: Mine\n---\n```ts\nlet {\n```\n");
      await expect(publish(root)).rejects.toThrow(/posts\/mine\.md: No such code/);
    } finally {
      delete process.env.WITH_FILE;
      warn.mockRestore();
    }
  });

  test("a row whose address can't be a page, or is one already, is left out of the build and of the start", async () => {
    await Bun.write(join(root, "public/file/index.html"), "From public");
    await Bun.write(join(root, "public/own.txt"), "From public");
    const slugs = ["a/../b", "100%", "[a]", "api/x", "_bloodjet/x", "about", "file", "own.txt", "own.txt/x"];
    slugs.push("robots.txt", "llms.txt", "llms-full.txt", " ", "ü".repeat(101), "long/".repeat(150) + "x");
    slugs.push("news/feed.xml", "atom.xml/x", "manifest.webmanifest", "og.png/x", "sitemap-1.xml", "sitemap-2.xml/x");
    await Bun.write(
      join(root, "site.tsx"),
      `import { defineCollection } from "bloodjet/content";
      const slugs = ["good", "ü", "ask", "a\u017fk", "\u017fitemap.xml", "pic.png/x", ...${JSON.stringify(slugs)}];
      const rows = defineCollection({ load: () => slugs.map((slug) => ({ slug, body: "From a row" })) });
      export default { origin: "https://acme.example", llms: true, manifest: { name: "Site" }, og: { path: "/og.png" },
        feeds: {
          rss: { path: "/news/feed.xml", title: "News", description: "News", items: [] },
          atom: { title: "News", description: "News", items: [] },
        },
        pages: [
        ...(await rows.pages()),
        { path: "/", meta: { title: "Home" }, og: { path: () => "/pic.png" }, body: <main>Home</main> },
        { path: "/about/", meta: { title: "About" }, body: <main>Written by the site</main> },
      ] };`,
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await publish(root);
      using server = await start(root, 0);
      const read = async (path: string) => (await fetch(new URL(path, server.url))).text();
      expect(await read("/good/")).toContain("From a row");
      expect(await read("/about/")).toContain("Written by the site");
      expect(await read("/file/")).toContain("From public");
      const pages = [...new Bun.Glob("**/index.html").scanSync({ cwd: join(root, "dist") })].sort();
      expect(pages).toEqual([
        "about/index.html",
        "ask/index.html",
        // Another disk has one folder for both names.
        ...(process.platform === "linux" ? ["a\u017fk/index.html"] : []),
        "file/index.html",
        "good/index.html",
        "index.html",
        "pic.png/x/index.html",
        "ü/index.html",
        ...(process.platform === "linux" ? ["\u017fitemap.xml/index.html"] : []),
      ]);
      const told = warn.mock.calls.flat().join("\n");
      for (const slug of slugs) {
        const names = [`/${slug}/`, `"${slug}"`].map((name) => name.slice(0, 300));
        expect(
          names.some((name) => told.includes(name)),
          slug,
        ).toBe(true);
      }
      expect(told).toContain('og.path "/pic.png" is where');
      expect(await read("/")).not.toContain("pic.png");
      expect(await read("/about/")).toContain('content="https://acme.example/og.png"');
      // Some hosts publish all of dist/, and a slug that was left out can be a secret.
      const manifest = await Bun.file(join(root, "dist/.bloodjet")).text();
      expect(manifest).not.toContain("100%");
      const { issues } = await auditSite(root);
      expect(issues.filter(({ kind }) => kind === "bad-value").length).toBeGreaterThan(5);
    } finally {
      warn.mockRestore();
    }
  });

  test("rows of strangers in any spelling take no page of somebody else, stop no build and publish no file", async () => {
    const SECRET = "Nobody may read this";
    const picture = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } })
      .png()
      .toBuffer();
    const marked = Buffer.concat([picture, Buffer.from(SECRET)]);
    for (const name of ["secret.png", "posts/secret.png", "posts/hidden.png"])
      await Bun.write(join(root, name), marked);
    for (const name of [".env", "secret.txt", "posts/secret.txt"]) await Bun.write(join(root, name), SECRET);
    await Bun.write(join(root, "posts/shown.png"), picture);
    await Bun.write(join(root, "posts/shown.md"), "---\ntitle: Shown\n---\n![Shown](./shown.png)");
    await Bun.write(join(root, "posts/hidden.md"), `---\ntitle: ${SECRET}\ndraft: true\n---\n![Hidden](./hidden.png)`);
    await Bun.write(
      join(root, "site.tsx"),
      `import { defineCollection } from "bloodjet/content";
      import rows from "./rows.json";
      const files = defineCollection({ dir: "posts", basePath: "/files" });
      const notes = defineCollection({ load: () => rows, basePath: "/notes" });
      export default { origin: "https://acme.example", llms: true, pages: [
        ...(await notes.pages()), ...(await files.pages()),
        ...["/", "/notes/"].map((path) => ({ path, meta: { title: "Page" }, body: <main>By the site</main> })),
      ] };`,
    );
    let seed = 20261231;
    const pick = <T>(list: readonly T[]): T => {
      seed = (Math.imul(seed, 48271) >>> 0) % 2147483647;
      return list[seed % list.length]!;
    };
    const honest = ["hello", "caf\u00e9", "a/b", "strasse", "ask"];
    const spellings: ((slug: string) => string)[] = [
      (slug) => slug.toUpperCase(),
      (slug) => slug.normalize("NFD"),
      (slug) => slug.replace("ss", "\u00df"),
      (slug) => slug.replace("s", "\u017f"),
      (slug) => slug.replace("k", "\u212a"),
      (slug) => encodeURIComponent(slug),
      (slug) => slug.replace("a", "%61"),
      (slug) => slug.replaceAll("/", "\\"),
      ...["/", "./", "x/../", "/../", "\0", " ", "\u200b", "../"].map((start) => (slug: string) => start + slug),
      ...["/", "//", ".", "/.", " ", "?", "#", "\n", "\ud800", ".html", ".md", ".md/x", ".txt", "x".repeat(300)].map(
        (end) => (slug: string) => slug + end,
      ),
      ...["/index", "/index.html", "/index.html/x", "/index.md", "/index.md/x", "/[id]", "/[...all]", "/og.png"].map(
        (end) => (slug: string) => slug + end,
      ),
    ];
    const names = ["secret.png", "secret.txt", ".env", "posts/hidden.png", "posts/secret.png", "posts/secret.txt"];
    const file = () =>
      pick(["./", "../", "/", "/../", "../../", root + "/", "file://" + root + "/", "%2e%2e/"]) + pick(names);
    using _warn = spyOn(console, "warn").mockImplementation(() => {});
    for (let round = 0; round < 6; round++) {
      const strangers = Array.from({ length: 60 }, () => {
        let slug = pick(spellings)(pick(honest));
        if (pick([true, false])) slug = pick(spellings)(slug);
        const image = pick([file(), { src: file() }, null, 7]);
        const data = { title: pick(["Stranger", null, 7]), image, draft: pick([undefined, false, "no"]) };
        return { slug, body: `Stranger ![A](${file()}) [B](${file()}) <img src="${file()}">`, data };
      }).filter(({ slug }) => !honest.includes(slug));
      const rows = [...strangers, ...honest.map((slug) => ({ slug, body: "Honest" }))];
      await Bun.write(join(root, "rows.json"), JSON.stringify(rows));
      await publish(root);
      const text = `round ${round}: ${JSON.stringify(strangers.map(({ slug }) => slug))}`;
      const dist = join(root, "dist");
      const read = (path: string) => Bun.file(join(dist, path, "index.html")).text();
      for (const slug of honest) expect(await read(`notes/${slug}`), `${slug}, ${text}`).toContain("Honest");
      for (const path of ["", "notes"]) expect(await read(path), text).toContain("By the site");
      expect(await read("files/shown"), text).toMatch(/src="\/_bloodjet\//);
      for (const name of new Bun.Glob("**/*").scanSync({ cwd: dist, dot: true })) {
        expect(Buffer.from(await Bun.file(join(dist, name)).bytes()).includes(SECRET), `${name}, ${text}`).toBe(false);
      }
    }
  }, 60_000);

  test("the disk says once which names are one file, however many rows look alike", async () => {
    const claims = createFileClaims(root, {}, []);
    await rm(join(root, ".bloodjet-cache"), { recursive: true });
    const names = [
      ["a\u017fk", "ask"],
      ["stra\u00dfe", "strasse"],
      ["caf\u00e9", "cafe\u0301"],
      ["k", "\u212a"],
      ["k\u0131z", "kiz"],
      ["one", "two"],
    ];
    for (const [first, second] of names as [string, string][]) {
      claims.add(`/${first}/index.html`);
      await mkdir(join(root, "names", first), { recursive: true });
      const isTaken = existsSync(join(root, "names", second));
      expect(claims.has(`/${second}/index.html`), second).toBe(isTaken);
    }
    expect(existsSync(join(root, ".bloodjet-cache"))).toBe(false);
  });

  test("no file for a static host names a hidden entry or holds a warning", async () => {
    await Bun.write(join(root, "posts/secret-file.md"), "---\ntitle: Secret file\ndraft: maybe\n---\nHidden");
    await Bun.write(join(root, "posts/shown-file.md"), "---\ntitle: Shown file\n---\nShown");
    await Bun.write(
      join(root, "site.tsx"),
      `import { defineCollection } from "bloodjet/content";
      const row = (slug, data) => ({ slug, body: slug, data });
      const files = defineCollection({ dir: "posts", basePath: "/posts" });
      const rows = defineCollection({ basePath: "/rows", load: () => [
        row("shown-row", { title: "Shown row", date: "2026-01-01" }),
        row("secret-twin", { title: "One" }),
        row("secret-twin", { title: "Two" }),
        row("secret-draft", { title: "Secret draft", draft: true }),
        row("secret-unclear", { title: "Secret unclear", draft: "maybe" }),
        row("secret/../slug", { title: "Secret slug" }),
      ] });
      export default {
        origin: "https://acme.example",
        pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }, ...(await files.pages()), ...(await rows.pages())],
      };`,
    );
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    await publish(root, { target: "static" });
    const told = warn.mock.calls.flat().join("\n");
    for (const name of ["secret-file", "secret-twin", "secret-unclear", "secret/../slug"]) expect(told).toContain(name);

    const dist = join(root, "dist");
    let all = "";
    for (const name of new Bun.Glob("**/*").scanSync({ cwd: dist, dot: true })) {
      all += `${name}\n${await Bun.file(join(dist, name)).text()}\n`;
    }
    expect(all).toContain("shown-file");
    expect(all).toContain("shown-row");
    expect(all).not.toMatch(/secret|left out/i);
  });

  test("a row with anything in its fields never stops the build and shows its page with its card", async () => {
    const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)]!;
    const odd: unknown[] = [
      ...["x", "en-", "-", " ", "\0", "\ud800", "a\r\nb", "<b>&\"'", "9999-99-99", "+275760-09-13", "http://[", "/%zz"],
      ...["//evil.example", "javascript:alert(1)", "/a b\\c", "/missing.png", "./x.png", "data:image/png;base64,AA"],
      ...[0, -1, 1e999, true, null, {}, { url: "x" }, { toString: 1, valueOf: 1 }, new Date(Number.NaN), 12n],
    ];
    const written = [
      "lang",
      "dir",
      "date",
      "updated",
      "tags",
      "image",
      "canonical",
      "author",
      "description",
      "category",
    ];
    const rows = Array.from({ length: 150 }, (_, index) => {
      const fields = Array.from({ length: 3 }, () => [pick(written), pick([pick(odd), [pick(odd), "ok"]])]);
      const own = Math.random() < 0.2 ? { [pick(["lastmod", "filePath", "body"])]: pick(odd) } : {};
      return {
        slug: `row-${index}`,
        body: "Hello",
        ...own,
        data: { title: "T", date: "2026-01-01", ...Object.fromEntries(fields) },
      };
    });
    (globalThis as Record<string, unknown>).oddRows = rows;
    await Bun.write(
      join(root, "site.tsx"),
      `import { defineCollection } from "bloodjet/content";
      import { notFound } from "bloodjet";
      const load = (slug) => globalThis.oddRows.filter((row) => !slug || row.slug === slug);
      const kept = defineCollection({ basePath: "/kept", load });
      const live = defineCollection({ basePath: "/live", load });
      const found = async ({ params }) => (await live.get(params.slug)) ?? Promise.reject(notFound);
      const items = () => kept.feedItems();
      const index = await kept.searchIndex({ extraFields: ["category", "tags"] });
      export default {
        origin: "https://acme.example",
        visitor: null,
        og: { secret: "0123456789abcdef0123456789abcdef" },
        feeds: { json: { title: "Rows", description: "All", items }, rss: { title: "Rows", description: "All", items } },
        pages: [
          { path: "/", meta: { title: "Home" }, body: <main>{index.length}</main> },
          ...(await kept.pages()),
          {
            path: "/live/[slug]/",
            meta: async (ctx) => ({ title: "Live", lang: (await found(ctx)).data.lang ?? undefined }),
            render: async (ctx) => { const { Content } = await found(ctx); return <main><Content /></main>; },
          },
        ],
      };`,
    );
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    await publish(root);
    using server = await start(root, 0);
    const told = warn.mock.calls.flat().join("\n");
    const isText = (value: unknown) => value === undefined || typeof value === "string";
    for (const { slug, data, ...own } of rows) {
      const what = Bun.inspect({ slug, ...own, data });
      const isShown = isText(own.body ?? undefined);
      expect(existsSync(join(root, `dist/kept/${slug}/index.html`)), what).toBe(isShown);
      const page = await fetch(new URL(`/live/${slug}/`, server.url));
      expect(page.status, what).toBe(isShown ? 200 : 404);
      const card = /property="og:image" content="([^"]+)"/.exec(await page.text());
      if (!isShown) continue;
      const { pathname, search } = new URL(decodeEntities(card![1]!));
      expect((await fetch(new URL(pathname + search, server.url))).status, what).toBe(200);
      const { lang } = data as { lang?: unknown };
      if (lang === "x" && !("filePath" in own)) expect(told, what).toContain(`external:${slug}: lang is "x"`);
    }
  });

  test("ordinary slugs are in the list, and the link to each one opens its page", async () => {
    const plain = ["hello", "v1.2", "node.js", "c++", "日本語", "привет", "é", "a b", "q&a", "a/b", "@ada", "😀"];
    const coded = ["c#", "100%", "50% off", "why?"];
    const quoted = ["rock'n'roll", "12:30", "(a)", "[a]", "_draft", ".net", "readme.md", "page.html", 'a"b', "<a>"];
    const slugs = [...plain, ...coded, ...quoted];
    const lost = ["a/../b", "..", "a//b", "a\\b", "a\nb", "\ud800"];
    await Bun.write(
      join(root, "posts.ts"),
      `import { defineCollection } from "bloodjet/content";
      const rows = ${JSON.stringify([...slugs, ...lost])}.map((slug) => ({ slug, body: "Body", data: { title: slug, date: "2026-01-01" } }));
      export const posts = defineCollection({ basePath: "/posts", load: (slug) => rows.filter((row) => !slug || row.slug === slug) });`,
    );
    await Bun.write(
      join(root, "site.tsx"),
      `import { posts } from "./posts";
      import { notFound } from "bloodjet";
      const Post = async ({ params }) => {
        const entry = await posts.get([params.slug].flat().join("/"));
        if (!entry) throw notFound;
        return <main>Shown: {entry.slug}</main>;
      };
      export default {
        origin: "https://acme.example",
        feeds: { json: { title: "Posts", items: () => posts.feedItems() } },
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
          { path: "/list/", render: async () => <main>{(await posts.all()).map(({ url, slug }) => <a href={url}>{slug}</a>)}</main> },
          { path: "/posts/[...slug]/", meta: { title: "Post", breadcrumbs: true }, render: (ctx) => <Post params={ctx.params} /> },
        ],
      };`,
    );
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    await publish(root);
    using server = await start(root, 0);
    const links = new Map<string, string>();
    let href = "";
    let text = "";
    new HTMLRewriter()
      .on("main a", {
        element(el) {
          href = decodeEntities(el.getAttribute("href")!);
          text = "";
          el.onEndTag(() => void links.set(decodeEntities(text), href));
        },
        text: (chunk) => void (text += chunk.text),
      })
      .transform(await (await fetch(new URL("/list/", server.url))).text());
    expect([...links.keys()].sort()).toEqual(slugs.toSorted());
    for (const [text, href] of links) {
      const response = await fetch(new URL(href, server.url));
      expect(response.status, text).toBe(200);
      const html = decodeEntities(await response.text());
      expect(html, text).toContain(`Shown: ${text}`);
      // Whatever names the page has its address encoded once.
      expect(html, text).not.toMatch(/%25(?:23|3F|25)/i);
      const named = [...html.matchAll(/rel="(?:canonical|alternate)"[^>]* href="([^"]+)"/g)].map((match) => match[1]!);
      const [page, markdown] = named.map((url) => new URL(url).pathname);
      expect(decodeURIComponent(page!), text).toBe(`/posts/${text}/`);
      expect((await fetch(new URL(markdown!, server.url))).headers.get("content-type"), text).toStartWith(
        "text/markdown",
      );
      if (plain.includes(text)) expect(href).toBe(`/posts/${text}/`);
    }
    const { posts } = await import(join(root, "posts.ts"));
    for (const slug of lost) expect(await posts.get(slug), slug).toBeUndefined();
    // Once by the build and once by the server, however often the list is read.
    expect(warn.mock.calls.flat().filter((line) => String(line).includes('"a/../b"'))).toHaveLength(2);
    const feed = await Bun.file(join(root, "dist/feed.json")).json();
    const paths = feed.items.map(({ url }: { url: string }) => decodeURIComponent(new URL(url).pathname));
    expect(paths.sort()).toEqual(slugs.map((slug) => `/posts/${slug}/`).sort());
  });

  test("never gives the loader a slug that leads out of its folder or address", async () => {
    const asked: (string | undefined)[] = [];
    const posts = defineCollection({
      load(slug) {
        asked.push(slug);
        return [];
      },
    });
    for (const slug of ["../admin", " ", "a/\u00a0/b", "a/../../b", "..", "./a", "a\0", "a\\..\\b"])
      expect(await posts.get(slug)).toBeUndefined();
    expect(asked).toEqual([]);
    await posts.get("v1..2");
    expect(asked).toEqual(["v1..2"]);
  });

  test("loads the list once for made-up slugs when the loader is a cached list", async () => {
    let loads = 0;
    const loadPosts = async () => {
      loads++;
      return [{ slug: "real", body: "Real" }];
    };
    const posts = defineCollection({ load: cached("load-one-list", loadPosts) });
    for (let i = 0; i < 20; i++) expect(await posts.get(`nobody-${i}`)).toBeUndefined();
    expect((await posts.get("real"))?.body).toBe("Real");
    expect(loads).toBe(1);
  });

  test("finds nothing for a slug that no file can be named after", async () => {
    const root = await mkdtemp(join(tmpdir(), "bj-long-slug-"));
    await Bun.write(join(root, "posts/a.md"), "# A");
    const posts = defineCollection({ dir: "posts", root });
    for (const slug of ["x".repeat(300), "a\0", "a.md/b"]) expect(await posts.get(slug)).toBeUndefined();
    expect((await posts.get("a"))?.slug).toBe("a");
    await rm(root, { recursive: true });
  });

  test("keeps nothing for slugs that nobody has, and shares a load only inside one request", async () => {
    const root = await mkdtemp(join(tmpdir(), "bj-load-one-"));
    const state = { loads: 0, stored: [] as string[] };
    Reflect.set(globalThis, root, state);
    try {
      await writeFile(
        join(root, "site.tsx"),
        `import { notFound } from "bloodjet";
        import { memoryCacheStore } from "bloodjet/server";
        import { defineCollection } from "bloodjet/content";
        const state = globalThis[${JSON.stringify(root)}];
        const store = memoryCacheStore();
        const posts = defineCollection({
          async load(slug) {
            state.loads++;
            await Bun.sleep(20);
            return slug === "real" ? [{ slug, body: "Real" }] : [];
          },
        });
        const page = (path, rest) => ({
          path, meta: { title: "Post" }, body: null, ...rest,
          async render({ params }) {
            const [post] = await Promise.all([posts.get(params.slug), posts.get(params.slug)]);
            if (!post) return notFound;
            const again = await posts.get(params.slug);
            return <p>{again.body}</p>;
          },
        });
        export default { visitor: null,
          cache: { ...store, set(key, ...rest) { state.stored.push(key); return store.set(key, ...rest); } },
          pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            page("/kept/[slug]/", { revalidate: 60 }),
            page("/live/[slug]/", {}),
          ],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      const status = async (path: string) => (await fetch(new URL(path, server.url))).status;

      state.loads = 0;
      expect(await status("/live/real/")).toBe(200);
      expect(state.loads).toBe(2);
      expect(await Promise.all([status("/live/real/"), status("/live/real/")])).toEqual([200, 200]);
      expect(state.loads).toBe(6);

      state.stored.length = 0;
      const unknown = Array.from({ length: 200 }, (_, i) => status(`/kept/nobody-${i}/`));
      expect(new Set(await Promise.all(unknown))).toEqual(new Set([404]));
      expect(state.stored).toEqual([]);
      expect(await status("/kept/real/")).toBe(200);
      expect(state.stored).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(globalThis, root);
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("get() of a folder finds only what all() lists", async () => {
  const root = await mkdtemp(join(tmpdir(), "bj-listed-"));
  const content = join(root, "posts");
  for (const path of ["a", "sub/b", "own/index", ".hidden", ".folder/c", "sub/.d"]) {
    await Bun.write(join(content, `${path}.md`), "# In the folder");
  }
  await Bun.write(join(root, "outside/secret.md"), "# Outside");
  await symlink("../outside/secret.md", join(content, "link.md"));
  await symlink("../outside", join(content, "linked"));
  await symlink("a.md", join(content, "same.md"));

  const posts = defineCollection({ dir: "posts", root });
  const listed = (await posts.all()).map(({ slug }) => slug);
  expect(listed).toEqual(["a", "own", "sub/b"]);
  const asked = ["a", "sub/b", "own", "A", "SUB/b", "Sub/B", ".hidden", ".folder/c", "sub/.d", "link", "linked/secret"];
  asked.push("same", "../outside/secret", "%2e%2e/outside/secret", "%2ehidden", "sub/../a", "sub//b", "./a", "a.md");
  const found: string[] = [];
  for (const slug of asked) if (await posts.get(slug)) found.push(slug);
  expect(found).toEqual(["a", "sub/b", "own"]);
  await rm(root, { recursive: true });
});
