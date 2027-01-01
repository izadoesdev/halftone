import { launchChrome, openPage } from "./_chrome";
import {
  BOLD_FONT,
  CHROMIUM_BIN,
  linkDirSync,
  skipIfNoBoldFont,
  skipIfNoChromium,
  skipIfNoSymlinks,
} from "./_platform";
import { Scanner } from "@tailwindcss/oxide";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { readOpenTypeTables } from "../src/styles/font-file";
import { extractFontMetrics, googleFont, localFont, resolveFont } from "../src/styles/fonts";
import { auditSite } from "../src/check/check";
import { start } from "../src/server/serve";
import { darkModeHead, escapeInlineCss, extractCandidates, validateCssSyntax } from "../src/styles";

const REPO = resolve(import.meta.dir, "..");
const HANKEN = resolve(REPO, "example/public/hanken.woff2");
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
/** A package from our devDependencies. */
const installed = (name: string) => {
  const folder = resolve(REPO, "node_modules", name);
  if (!existsSync(folder)) throw new Error(`${name} isn't installed. Run: bun install`);
  return folder;
};
const linkInstalled = (dir: string, ...names: string[]) => {
  for (const name of names) {
    mkdirSync(dirname(join(dir, "node_modules", name)), { recursive: true });
    linkDirSync(installed(name), join(dir, "node_modules", name));
  }
};
const arabicFont = (weight: number) =>
  Bun.file(
    join(installed("@fontsource/ibm-plex-sans-arabic"), `files/ibm-plex-sans-arabic-arabic-${weight}-normal.woff2`),
  ).bytes();

const tempDirs: string[] = [];

function makeSiteDir(prefix = "bj-styles-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  linkDirSync(REPO, join(dir, "node_modules/bloodjet"));
  linkDirSync(resolve(REPO, "node_modules/preact"), join(dir, "node_modules/preact"));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } }),
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(join(dir, "ro-cache"), 0o755);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Lead #1: CSS Modules emit scoped CSS in production (static + live + islands)", () => {
  test("production build & start ships CSS Module rules, fixes Vite #3924 order, and isolates unused CSS", async () => {
    const dir = makeSiteDir();
    writeFileSync(
      join(dir, "site.css"),
      '.cascade{--s:site;color:#000} .xss::after{content:"</style><script>x</script>"}',
    );
    writeFileSync(join(dir, "layout.css"), ".cascade{--s:layout;color:#646464}");
    writeFileSync(join(dir, "btn.module.css"), ".btn{--s:btn;color:red;padding:8px}");
    writeFileSync(
      join(dir, "Button.tsx"),
      [
        'import styles from "./btn.module.css";',
        'export default function Button({ className = "" }: { className?: string }) {',
        "  return <button class={`${styles.btn} ${className}`}>Go</button>;",
        "}",
      ].join("\n"),
    );
    // Card imports its own CSS Module ABOVE Button (reproduces Vite #3924 & Next.js #75525!)
    writeFileSync(join(dir, "card.module.css"), ".override{--s:card;color:green}");
    writeFileSync(
      join(dir, "Card.tsx"),
      [
        'import styles from "./card.module.css";',
        'import Button from "./Button";',
        "export default function Card() { return <Button className={styles.override} />; }",
      ].join("\n"),
    );
    writeFileSync(join(dir, "widget.css"), ".cascade{--s:island;color:orange}");
    writeFileSync(
      join(dir, "Widget.tsx"),
      [
        '"use client";',
        'import { useState } from "preact/hooks";',

        'import "./widget.css";',
        "function Widget() {",
        "  const [count, setCount] = useState(0);",
        '  return <button class="cascade" onClick={() => setCount(count + 1)}>{count}</button>;',
        "}",
        "export default Widget;",
      ].join("\n"),
    );
    writeFileSync(join(dir, "home.css"), ".cascade{--s:page;color:purple}");
    writeFileSync(
      join(dir, "big.css"),
      Array.from(
        { length: 700 },
        (_, i) =>
          `.big-${i.toString(36)}-${((i * 2654435761) >>> 0).toString(36)}{--v:${((i * 2246822519) >>> 0).toString(36)};margin:${i % 97}px ${(i * 7) % 83}px;color:#${((i * 40503) & 0xffffff).toString(16).padStart(6, "0")}}`,
      ).join("\n"),
    );
    mkdirSync(join(dir, "fonts"), { recursive: true });
    writeFileSync(join(dir, "fonts/hanken.woff2"), await Bun.file(HANKEN).bytes());
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import { withStyle, type Site } from "bloodjet";',
        'import { localFont } from "bloodjet/fonts";',
        'import Card from "./Card";',
        'import Widget from "./Widget";',
        'const hanken = localFont({ src: "./fonts/hanken.woff2", family: "Hanken", weight: "100 900", variable: "--font-h" });',
        'const Layout = withStyle(({ children }: any) => <div>{children}</div>, "layout.css");',
        "export default {",
        '  darkMode: { mode: "attribute", attribute: "data-theme" },',
        "  fonts: [hanken],",
        '  style: ["site.css", "big.css"],',
        "  inlineStyles: true,",
        "  layout: Layout,",
        "  visitor: null, pages: [",
        '    { path: "/", meta: { title: "Home" }, style: "home.css", body: <main><Card /><Widget /></main> },',
        '    { path: "/plain/", meta: { title: "Plain" }, body: <main>Plain</main> },',
        '    { path: "/live/", meta: { title: "Live" }, body: <main><Widget /></main>, render: () => <main><Card /><Widget /></main> },',
        '    { path: "/live-null/", meta: { title: "LiveNull" }, body: null, render: () => <main><Card /></main> },',
        "  ],",
        "} satisfies Site;",
      ].join("\n"),
    );

    await publish(dir);
    using server = await start(dir, 0);

    const homeHtml = await (await fetch(new URL("/", server.url))).text();
    const plainHtml = await (await fetch(new URL("/plain/", server.url))).text();
    const liveHtml = await (await fetch(new URL("/live/", server.url))).text();
    const liveNullHtml = await (await fetch(new URL("/live-null/", server.url))).text();

    // Scoped CSS module class in HTML has matching rule shipped in CSS
    const btnClass = homeHtml.match(/class="(btn_[A-Za-z0-9_-]+)/)?.[1];
    expect(btnClass).toBeTruthy();
    expect(homeHtml).toContain(`.${btnClass}`);
    expect(homeHtml).toContain("--s:card");

    // XSS in inlined CSS safely escaped
    expect(homeHtml).not.toContain("</style><script>x</script>");
    expect(homeHtml).toContain("<\\/style><script>x</script>");

    // Exact deterministic order: darkMode -> fonts -> site -> big(link) -> layout -> btn -> card -> island -> page
    const darkPos = homeHtml.indexOf("window.__bloodjetTheme");
    const fontPos = homeHtml.indexOf("<style data-bloodjet-fonts>");
    const sitePos = homeHtml.indexOf("--s:site");
    const bigPos = homeHtml.indexOf('<link rel="stylesheet"');
    const layoutPos = homeHtml.indexOf("--s:layout");
    const btnPos = homeHtml.indexOf("--s:btn");
    const cardPos = homeHtml.indexOf("--s:card");
    const islandPos = homeHtml.indexOf("--s:island");
    const pagePos = homeHtml.indexOf("--s:page");
    expect(darkPos).toBeLessThan(fontPos);
    expect(fontPos).toBeLessThan(sitePos);
    expect(sitePos).toBeLessThan(bigPos);
    expect(bigPos).toBeLessThan(layoutPos);
    expect(layoutPos).toBeLessThan(btnPos);
    expect(btnPos).toBeLessThan(cardPos);
    expect(cardPos).toBeLessThan(islandPos);
    expect(islandPos).toBeLessThan(pagePos);

    // /plain/ omits Card, Button, Widget, and home.css (zero unused CSS across routes)
    expect(plainHtml).not.toContain("--s:btn");
    expect(plainHtml).not.toContain("--s:card");
    expect(plainHtml).not.toContain("--s:island");
    expect(plainHtml).not.toContain("--s:page");

    // Live route with interactive island + CSS modules, and live route with body: null both ship CSS Module rules
    expect(liveHtml).toContain("window.__bloodjetTheme");
    expect(liveHtml).toContain("data-bloodjet-fonts");
    expect(liveHtml).toContain(`.${btnClass}`);
    expect(liveNullHtml).toContain(`.${btnClass}`);

    // External big.css serves HTTP 200 with immutable cache header
    const bigHref = homeHtml.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1]!;
    const bigRes = await fetch(new URL(bigHref, server.url));
    expect(bigRes.status).toBe(200);
    expect(bigRes.headers.get("cache-control")).toContain("immutable");
  });
});

describe("Lead #2: Tailwind v4 zero-config in production & dev, or clear error when missing", () => {
  test("production build fails with one clear line when tailwindcss is missing and keeps prior dist intact", async () => {
    const dir = makeSiteDir();
    writeFileSync(join(dir, "good.css"), "body{color:#111}");
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { style: "good.css", pages: [{ path: "/", meta: { title: "Good" }, body: <h1>Good</h1> }] };',
    );
    await publish(dir);

    // Now switch to Tailwind CSS without tailwindcss installed
    writeFileSync(
      join(dir, "input.css"),
      '@import "tailwindcss";\n@theme { --color-brand: #ff394b; }\nbody { @apply bg-black text-white; }\n',
    );
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { style: "input.css", pages: [{ path: "/", meta: { title: "TW" }, body: <div class="bg-black">Hi</div> }] };',
    );
    let message = "";
    try {
      await publish(dir);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(
      'input.css uses Tailwind CSS directives, but "tailwindcss" is not installed. Run `bun add tailwindcss`.',
    );

    // Prior published dist/ MUST still serve cleanly!
    using server = await start(dir, 0);
    const res = await fetch(new URL("/", server.url));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<h1>Good</h1>");
  });

  test("extractCandidates keeps arbitrary values/variants intact without swallowing JS arrays", () => {
    const code =
      'const arr = ["bg-red-500","text-white"]; export default { pages: [{ body: ' +
      '<div class="p-6 dark:bg-zinc-950 grid-cols-[1fr_minmax(0,2fr)] has-[>img]:p-0 ' +
      "[&>p]:mt-4 bg-[url('/a.png')] hover:bg-blue-600/80\" /> }] };";
    const found = new Set(extractCandidates(code));
    for (const token of [
      "bg-red-500",
      "text-white",
      "p-6",
      "dark:bg-zinc-950",
      "grid-cols-[1fr_minmax(0,2fr)]",
      "has-[>img]:p-0",
      "[&>p]:mt-4",
      "bg-[url('/a.png')]",
      "hover:bg-blue-600/80",
    ]) {
      expect(found.has(token)).toBe(true);
    }
  });

  test.each([
    ['cn("flex p-4")', ["flex", "p-4"]],
    ['cva("inline-flex",{variants:{size:{sm:"h-8 p-1.5"}}})', ["inline-flex", "h-8", "p-1.5"]],
    ["{a:['flex','[&_p]:mt-4']}", ["flex", "[&_p]:mt-4"]],
    ["{ flex: isOpen }", ["flex"]],
    ["mt-4! !-mt-4 md:!flex", ["mt-4!", "!-mt-4", "md:!flex"]],
    ["text-sm/[1.2] bg-red-500/(--o) bg-(image:--x)", ["text-sm/[1.2]", "bg-red-500/(--o)", "bg-(image:--x)"]],
    ["{'color':'var(--color-red-500)'}", ["--color-red-500"]],
  ])("the classes in %s are found", (code, classes) => {
    expect(extractCandidates(code)).toEqual(expect.arrayContaining(classes));
  });

  test("every class that Tailwind's own scanner finds is found here too", async () => {
    // The shapes come from the tests of Tailwind's scanner. To see a new one, raise both packages together.
    const classes =
      `flex underline hover:flex hover:focus:flex items-center px-2.5 -mt-4 mt-4! !mt-4 !-mt-4 md:!flex w-1/2
      from-15% 2xl:grid *:p-4 **:p-4 @container @container/card @md:flex @max-md:flex @[36rem]:flex @max-md/main:p-4
      bg-red-500 bg-red-500/20 bg-red-500/20! bg-red-500/[20%] bg-red-500/(--o) bg-[#0088cc] bg-[#0088cc]/50 bg-(--c)
      bg-(length:--l) bg-[color:var(--c)] bg-[url(/a.png)] text-sm/6 text-sm/[1.2] text-[length:var(--size)] w-(--w)!
      h-[calc(100vh-(var(--spacing)*8)-(var(--spacing)*14))] grid-cols-[1fr_minmax(0,2fr)] w-[calc(100%-(--spacing(4)))]
      [color:red] ![color:red] [color:red]! [color:red]/20 [--gap:1rem] md:hover:[--gap:2rem] [mask-type:luminance]
      [&:hover]:flex [&>p]:mt-4 [&_p]:mt-4 sm:[&>[data-slot=icon]:last-child]:right-2.5 [&>svg]:sm:right-2.5
      [:is(italic):is(underline)]:flex [&:not(:first-child)]:flex [@media(width>=1rem)]:flex [@supports(display:grid)]:grid
      data-[state=open]:flex data-open:flex aria-checked:flex has-[>img]:p-0 not-hover:flex in-[.a]:flex nth-3:flex
      nth-[2n+1]:flex group-hover/item:flex group-[.is-open]:flex peer-checked:[&>svg]:rotate-90 min-[500px]:max-[900px]:flex
      supports-[display:grid]:grid before:block`.split(/\s+/);
    const places = `{}
  {}  
'{}'
fn('{}')
fn1(fn2('{}'))
let c = { '{}': true };
let c = {'{}':true};
let c = {primary:'{}'};
<p class="{}"></p>
<p class="foo {}"></p>
<p class='{} foo'></p>
<p className={"{}"} />
<p class={\`{} \${a}\`} />
['{}']
["{}","foo"]
[ "{}", true]
["foo",["{}"]]
[wrap('{}')]
cva("{}",{variants:{size:{sm:"{}"}}})
a?"{}":"foo"
clsx([a&&'{}'])
el.classList.add("foo","{}")
"class=\\"{}\\""
\`{}\`
- \`{}\`: a list in Markdown`.split("\n");
    const texts = classes.flatMap((name) => places.map((place) => place.replaceAll("{}", name)));
    texts.push(
      "{ underline: true }",
      "clsx('h-4 w-4', { invisible: index !== 0 })",
      "{flex:a,'p-4':b}",
      "fn(var(--color-red-500))",
    );
    for (const file of new Bun.Glob("{example,examples,templates,docs}/**/*.{ts,tsx,md}").scanSync(REPO)) {
      if (file.includes("node_modules")) continue;
      texts.push(readFileSync(join(REPO, file), "utf8"));
    }

    const { compile } = (await import("tailwindcss")) as {
      compile(css: string): Promise<{ build(words: string[]): string }>;
    };
    const theme = ["theme.css", "utilities.css"].map((name) =>
      readFileSync(Bun.resolveSync(`tailwindcss/${name}`, REPO), "utf8"),
    );
    // A word that changes no CSS is a piece of code.
    const addsCss = async (words: string[], to: string[]) => {
      const tailwind = await compile(theme.join("\n"));
      return tailwind.build(to) !== tailwind.build(words);
    };
    const missed: string[] = [];
    for (const content of texts) {
      const ours = extractCandidates(content);
      const theirs = new Scanner({}).scanFiles([{ content, extension: "tsx" }]);
      const others = theirs.filter((word) => !ours.includes(word));
      if (!others.length || !(await addsCss(others, ours))) continue;
      for (const word of others) if (await addsCss([word], ours)) missed.push(`${word} in ${content.slice(0, 200)}`);
    }
    expect(missed).toEqual([]);
  });

  test("a long class is found whole", () => {
    const image = `bg-[url("data:image/svg+xml;base64,${"A".repeat(20_000)}")]`;
    expect(extractCandidates(`cn('flex ${image}')`)).toEqual(["flex", image]);
  });

  test("what Tailwind can't compile is no class", () => {
    const nested = `w-[${"(".repeat(5000)}1px${")".repeat(5000)}]`;
    expect(extractCandidates(`flex ${"md:".repeat(5000)}grid ${"not-".repeat(5000)}hover:grid ${nested}`)).toEqual([
      "flex",
    ]);
  });

  test.each([
    ["nested brackets", (n: number) => "[".repeat(n) + "]".repeat(n)],
    ["nested values", (n: number) => "X-[".repeat(n) + "]".repeat(n)],
    ["nested calls", (n: number) => "X-(".repeat(n) + ")".repeat(n)],
    ["nested properties", (n: number) => "[a:,".repeat(n) + "]c".repeat(n)],
    ["values in a row", (n: number) => "X-[a]".repeat(n)],
    ["values in a row that end in a call", (n: number) => `${"a-[x]".repeat(n)}(`],
    ["brackets that never close", (n: number) => "X-[".repeat(n)],
    ["escaped brackets", (n: number) => "X-[\\".repeat(n)],
    ["brackets in quotes", (n: number) => `['["`.repeat(n)],
  ])("twice as much text with %s takes twice the work", (_, write) => {
    const charactersRead = (text: string) => {
      let count = 0;
      const counted = new Proxy(Object(text), {
        get(_, key) {
          const value = Reflect.get(Object(text), key);
          count++;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const result = value.apply(text, args);
            if (typeof result === "string" && key !== "toString") count += result.length;
            return result;
          };
        },
      });
      extractCandidates(counted);
      return count;
    };
    expect(charactersRead(write(400))).toBeLessThan(charactersRead(write(200)) * 2.2);
  });

  test("the first class in a call and a theme variable used outside of classes reach the page", async () => {
    const dir = makeSiteDir();
    linkInstalled(dir, "tailwindcss");
    writeFileSync(join(dir, "app.css"), '@import "tailwindcss";\n@theme { --color-brand: #ff394b; }\n');
    writeFileSync(join(dir, "plain.css"), ".note { color: var(--color-lime-300); }\n");
    writeFileSync(
      join(dir, "site.tsx"),
      `import "./app.css";
import "./plain.css";
const cn = (...classes) => classes.join(" ");
export default { pages: [{ path: "/", meta: { title: "TW" }, body: <main class={cn("underline p-6")} style={{ color: "var(--color-brand)" }}>Hi</main> }] };`,
    );
    await publish(dir);
    using site = await start(dir, 0);
    const html = await (await fetch(new URL("/", site.url))).text();
    const sheets = html.matchAll(/href="(\/_bloodjet\/[^"]+\.css)"/g);
    let css = html;
    for (const [, href] of sheets) css += await (await fetch(new URL(href!, site.url))).text();
    expect(css).toContain(".underline");
    expect(css).toContain("--color-brand:");
    expect(css).toContain("--color-lime-300:");
    expect(css).not.toContain("--color-red-500:");
  });

  test("content adds no classes, and other data only where an @source names it", async () => {
    const dir = makeSiteDir();
    linkInstalled(dir, "tailwindcss");
    const post = (width: number) =>
      `# Post\n\n[:is(&,input[value^="s"])]:w-[${width}px]\n@source inline("w-[${width}px]");\n@plugin "./evil.ts";\n`;
    mkdirSync(join(dir, "content/posts/a/b"), { recursive: true });
    mkdirSync(join(dir, "content/posts/[old]"));
    mkdirSync(join(dir, "routes/about"), { recursive: true });
    mkdirSync(join(dir, "routes/news"), { recursive: true });
    writeFileSync(join(dir, "content/posts/one.md"), post(101));
    writeFileSync(join(dir, "content/posts/two.mdx"), post(102));
    writeFileSync(join(dir, "content/posts/page.mdx"), post(103));
    writeFileSync(join(dir, "content/posts/a/b/guest.md"), post(108));
    writeFileSync(join(dir, "content/posts/[old]/guests.md"), post(109));
    writeFileSync(join(dir, "content/data.json"), '{ "class": "w-[104px]" }');
    writeFileSync(join(dir, "content/part.html"), '<p class="w-[105px]"></p>');
    writeFileSync(join(dir, "content/icon.svg"), '<svg class="w-[106px]" />');
    writeFileSync(join(dir, "routes/news/page.md"), "# News\n\nw-[107px]");
    writeFileSync(join(dir, "routes/about/page.mdx"), '# About\n\n<p className="w-[201px]">Hi</p>');
    writeFileSync(join(dir, "widget.jsx"), 'export const Widget = () => <p class="w-[202px]" />;');
    mkdirSync(join(dir, ".data/uploads/files"), { recursive: true });
    writeFileSync(join(dir, ".data/uploads/files/from-a-visitor.js"), '"w-[208px]"');
    writeFileSync(
      join(dir, "site.tsx"),
      `import data from "./content/data.json";
      export default {
        style: "style.css",
        assets: { "posts.json": JSON.stringify(data), "made.js": 'el.className = "w-[203px]"' },
        pages: [{ path: "/", meta: { title: "TW" }, body: <main class="w-[204px]">Hi</main> }],
      };`,
    );
    const widths = async (css: string) => {
      writeFileSync(join(dir, "style.css"), css);
      await publish(dir);
      let text = "";
      for (const name of new Bun.Glob("**/*.{css,html}").scanSync(join(dir, "dist"))) {
        text += readFileSync(join(dir, "dist", name), "utf8");
      }
      return [...new Set([...text.matchAll(/[{;]\s*width:\s*([12]0\d)px/g)].map((match) => Number(match[1])))].sort();
    };
    expect(await widths('@import "tailwindcss";')).toEqual([201, 202, 203, 204]);
    expect(await widths('@import "tailwindcss" source("./");')).toEqual([201, 202, 203, 204]);
    mkdirSync(join(dir, "kept"));
    writeFileSync(join(dir, "kept/from-a-visitor.js"), '"w-[209px]"');
    process.env.BLOODJET_DATA_DIR = join(dir, "kept");
    try {
      expect(await widths('@import "tailwindcss";')).toEqual([201, 202, 203, 204]);
    } finally {
      delete process.env.BLOODJET_DATA_DIR;
      rmSync(join(dir, "kept"), { recursive: true });
    }
    const named = await widths('@import "tailwindcss";\n@source "./content/posts";');
    expect(named).toEqual([101, 102, 103, 108, 109, 201, 202, 203, 204]);
    // The same folder as a collection.
    const site = readFileSync(join(dir, "site.tsx"), "utf8");
    writeFileSync(
      join(dir, "site.tsx"),
      `import { defineCollection } from "bloodjet/content"; defineCollection({ dir: "content/posts" });\n${site}`,
    );
    for (const source of ["./content/posts", "./content/posts/one.md", "./content/**/*.md", "./content"]) {
      const inData = source === "./content" ? [104, 105, 106] : [];
      expect(await widths(`@import "tailwindcss";\n@source "${source}";`), source).toEqual([
        ...inData,
        201,
        202,
        203,
        204,
      ]);
    }
    writeFileSync(join(dir, "site.tsx"), site);
    for (const [pattern, others] of [
      ["./content/**/guest.md", [101, 102, 103, 109]],
      ["./content/posts/{a,two.mdx}", [101, 103, 109]],
      ["./content/posts/*/*", [101, 102, 103]],
      ["./content/posts/[old]", [101, 102, 103, 108]],
      ["./content/posts/on", [101, 102, 103, 108, 109]],
    ] as const) {
      const left = await widths(`@import "tailwindcss" source(none);\n@source "./content";\n@source not "${pattern}";`);
      expect(
        left.filter((width) => width < 200 && ![104, 105, 106].includes(width)),
        pattern,
      ).toEqual([...others]);
    }
  });

  test("real Tailwind v4 compiles in production (publish + start) and rebuilds live in dev", async () => {
    const dir = makeSiteDir();
    linkInstalled(dir, "tailwindcss");
    writeFileSync(join(dir, ".gitignore"), "ignored-dir/\n");
    mkdirSync(join(dir, "ignored-dir"));
    writeFileSync(join(dir, "ignored-dir/skip.tsx"), '<div class="bg-lime-300" />');
    mkdirSync(join(dir, "vendor/fonts"), { recursive: true });
    writeFileSync(join(dir, "vendor/fonts/brand.woff2"), await Bun.file(HANKEN).bytes());
    writeFileSync(
      join(dir, "vendor/font.css"),
      "@font-face { font-family: 'Vendor'; src: url('./fonts/brand.woff2') format('woff2'); }\n",
    );
    writeFileSync(
      join(dir, "input.css"),
      [
        '@import "tailwindcss";',
        '@import "./vendor/font.css";',
        "@theme { --color-brand: #ff394b; }",
        '@source inline("underline");',
        "body { @apply bg-brand text-white antialiased; }",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { darkMode: true, style: "input.css", inlineStyles: false, pages: [{ path: "/", meta: { title: "TW" }, body: <main class="p-6 dark:bg-zinc-950 grid-cols-[1fr_minmax(0,2fr)]">Hi</main> }] };',
    );

    // Production build & start
    await publish(dir);
    using prod = await start(dir, 0);
    const html = await (await fetch(new URL("/", prod.url))).text();
    const cssHref = html.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1]!;
    const cssRes = await fetch(new URL(cssHref, prod.url));
    expect(cssRes.status).toBe(200);
    const css = await cssRes.text();
    expect(css).toContain("#ff394b");
    expect(css).toContain(".dark");
    expect(css).toContain(".underline");
    expect(css).toContain("1fr minmax(0,2fr)");
    expect(css).not.toContain("@apply");
    expect(css).not.toContain("bg-lime-300");

    // Live dev rebuild on TSX edit
    using devSrv = dev(dir, 0);
    const devHtml1 = await (await fetch(devSrv.url)).text();
    const devHref1 = devHtml1.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1]!;
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { darkMode: true, style: "input.css", inlineStyles: false, pages: [{ path: "/", meta: { title: "TW" }, body: <main class="p-6 bg-emerald-500 dark:bg-zinc-950">Updated</main> }] };',
    );
    const devHtml2 = await (await fetch(devSrv.url)).text();
    const devHref2 = devHtml2.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1]!;
    expect(devHref2).not.toBe(devHref1);
    expect(await (await fetch(new URL(devHref2, devSrv.url))).text()).toContain("bg-emerald-500");
  });
});

describe("Lead #3: Broken CSS names file, line, and reason in production", () => {
  test("syntax validator & production publish report exact file:line:reason for all broken CSS forms", async () => {
    const dir = makeSiteDir();
    // Publish a good site first so we verify broken builds never corrupt prior dist/
    writeFileSync(join(dir, "ok.css"), "body { color: #111; }");
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { style: "ok.css", pages: [{ path: "/", meta: { title: "OK" }, body: <h1>OK</h1> }] };',
    );
    await publish(dir);

    const cases: [string, string, RegExp][] = [
      ["unclosed.css", "body {\n  color: red;\n  padding: 8px;\n", /unclosed\.css:1:.*Unclosed "\{"/],
      ["extra.css", "body { color: red; }\n}\n", /extra\.css:2:.*Unexpected "\}"/],
      ["comment.css", "body { color: red; }\n/* unclosed\n", /comment\.css:2:.*Unclosed CSS comment/],
      ["string.css", 'body {\n  content: "oops;\n}\n', /string\.css:2:.*(?:Unclosed string|Unexpected token)/],
      ["empty.css", "body {\n  color: ;\n}\n", /empty\.css:2:.*Missing value for property "color"/],
      ["selector.css", "body >>> >>> {\n  color: red;\n}\n", /selector\.css:1:/],
      ["missing.css", '@import "./nope.css";\nbody { color: red; }\n', /missing\.css:1:.*nope\.css/],
    ];

    for (const [fileName, badCss, expected] of cases) {
      writeFileSync(join(dir, fileName), badCss);
      writeFileSync(
        join(dir, "site.tsx"),
        `export default { style: ${JSON.stringify(fileName)}, pages: [{ path: "/", meta: { title: "Bad" }, body: <h1>Bad</h1> }] };`,
      );
      let errMsg = "";
      try {
        await publish(dir);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg).toMatch(expected);
    }

    // Valid empty CSS custom property (`--gap: ;`) is allowed by CSS spec
    expect(() => validateCssSyntax("ok.css", ":root { --empty: ; color: red; }")).not.toThrow();

    // Tailwind unknown @apply reports exact file:line:reason too
    linkInstalled(dir, "tailwindcss");
    writeFileSync(join(dir, "bad-tw.css"), '@import "tailwindcss";\nbody {\n  @apply not-a-real-utility;\n}\n');
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { style: "bad-tw.css", pages: [{ path: "/", meta: { title: "BadTW" }, body: <h1>Bad</h1> }] };',
    );
    let twErr = "";
    try {
      await publish(dir);
    } catch (error) {
      twErr = error instanceof Error ? error.message : String(error);
    }
    expect(twErr).toMatch(/bad-tw\.css:3:.*not-a-real-utility/);

    // Prior published site still serves cleanly after all failed builds
    using server = await start(dir, 0);
    expect(await (await fetch(new URL("/", server.url))).text()).toContain("<h1>OK</h1>");
  });
});

describe("Lead #4: Self-hosted fonts prune unused weights, self-host offline, & compute OpenType fallback metrics", () => {
  test("extractFontMetrics computes zero-CLS overrides directly from real .woff2 bytes", async () => {
    const bytes = await Bun.file(HANKEN).bytes();
    const res = extractFontMetrics(bytes);
    expect(res).not.toBeNull();
    expect(res!.system).toBe("Arial");
    expect(res!.metrics.sizeAdjust).toMatch(/^\d+\.\d{2}%$/);
    expect(res!.metrics.ascentOverride).toMatch(/^\d+\.\d{2}%$/);
    expect(res!.metrics.descentOverride).toMatch(/^\d+\.\d{2}%$/);
    expect(res!.metrics.lineGapOverride).toBe("0.00%");
    expect(extractFontMetrics(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  test("localFont & googleFont ship only requested weights in production, survive read-only cache, work offline, and avoid #74134/#100220/#99114", async () => {
    const dir = makeSiteDir();
    const cacheDir = join(dir, "cache");
    const woff2 = await Bun.file(HANKEN).bytes();

    // Hostile family / variable rejected synchronously
    expect(() => googleFont("Inter}</style><script>alert(1)</script>")).toThrow(/Invalid font family/);
    expect(() => googleFont("Inter", { variable: "bad" as `--${string}` })).toThrow(/Invalid CSS variable/);

    let calls = 0;
    let seenUrl = "";
    const fakeCss = [
      "/* cyrillic */",
      "@font-face { font-family: 'Roboto Flex'; font-style: normal; font-weight: 400; font-display: swap; src: url(https://fonts.gstatic.com/l/font?kit=cyr400) format('woff2'); unicode-range: U+0400-045F; }",
      "/* latin */",
      "@font-face { font-family: 'Roboto Flex'; font-style: normal; font-weight: 400; font-display: swap; src: url(https://fonts.gstatic.com/l/font?kit=lat400) format('woff2'); unicode-range: U+0000-00FF; }",
      "/* latin */",
      "@font-face { font-family: 'Roboto Flex'; font-style: normal; font-weight: 700; font-display: swap; src: url(https://fonts.gstatic.com/l/font?kit=lat700) format('woff2'); unicode-range: U+0000-00FF; }",
    ].join("\n");

    const flakyFetch = async (input: string | URL | Request) => {
      calls++;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (calls === 1) return new Response("transient", { status: 503 });
      if (url.startsWith("https://fonts.googleapis.com/css2")) {
        seenUrl = url;
        return new Response(fakeCss, { status: 200 });
      }
      return new Response(woff2, { status: 200 });
    };

    const spec = googleFont("Roboto Flex", {
      weights: [400, 700],
      axes: { GRAD: "-50..150", opsz: "8..144" },
      subsets: ["latin"],
      variable: "--font-flex",
      fallback: ["Helvetica Neue", "sans-serif"],
    });
    const first = await resolveFont(spec, { cacheDir, fetch: flakyFetch });
    // Multi-axis sorted lowercase-before-uppercase + only requested weights 400;700
    expect(seenUrl).toContain("Roboto+Flex:opsz,wght,GRAD@8..144,400,-50..150;8..144,700,-50..150");
    expect(first.css).toContain("size-adjust:");
    expect(first.css).not.toContain("fonts.gstatic.com");
    expect(first.css).not.toContain("fonts.googleapis.com");
    expect(first.css).toContain("local('Arial'),local('Liberation Sans'),local('Arimo')");
    // Next.js #100220: preserves BOTH adjusted fallback and manual fallbacks
    expect(first.family).toBe("'Roboto Flex', 'Roboto Flex Fallback', 'Helvetica Neue', sans-serif");
    // Extensionless URL detected as .woff2 via magic bytes (#99114)
    expect([...first.files.keys()].every((key) => key.endsWith(".woff2"))).toBe(true);
    // Smart preload: preloads weight 400 latin (1 link), not every weight
    expect(first.preloadLinks).toHaveLength(1);
    expect(first.preloadLinks[0]!.crossOrigin).toBe("anonymous");

    // Offline cache hit uses zero network calls
    const second = await resolveFont(spec, { cacheDir, offline: true });
    expect(second.css).toBe(first.css);

    // Corrupted cached blob fails offline cleanly with actionable hint
    const blobs = [...new Bun.Glob("*.woff2").scanSync({ cwd: cacheDir })];
    writeFileSync(join(cacheDir, blobs[0]!), new Uint8Array([0, 1, 2, 3]));
    await expect(resolveFont(spec, { cacheDir, offline: true })).rejects.toThrow(/Offline build.*localFont\(\)/);

    // Read-only cache directory must NOT fail the build!
    const roCache = join(dir, "ro-cache");
    mkdirSync(roCache, { mode: 0o555 });
    const roResult = await resolveFont(spec, { cacheDir: roCache, fetch: flakyFetch });
    expect(roResult.files.size).toBeGreaterThan(0);

    // Next.js #74134: adjustFontFallback: false suppresses fallback @font-face
    mkdirSync(join(dir, "fonts"), { recursive: true });
    writeFileSync(join(dir, "fonts/hanken.woff2"), woff2);
    const raw = await resolveFont(
      localFont({ src: "./fonts/hanken.woff2", family: "RawSans", adjustFontFallback: false }),
      { root: dir },
    );
    expect(raw.fallbackFamily).toBeUndefined();
    expect(raw.css).not.toContain("size-adjust:");

    // Project-root confinement: out-of-root localFont paths are rejected
    await expect(resolveFont(localFont({ src: HANKEN, family: "EscapeFont" }), { root: dir })).rejects.toThrow();

    // Production site serves localFont with immutable caching & zero unused weights
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import type { Site } from "bloodjet";',
        'import { localFont } from "bloodjet/fonts";',
        'const bodyFont = localFont({ src: "./fonts/hanken.woff2", family: "Hanken", weight: 400, variable: "--font-body" });',
        'export default { fonts: [bodyFont], pages: [{ path: "/", meta: { title: "Fonts" }, body: <p class={bodyFont.className}>Hi</p> }] } satisfies Site;',
      ].join("\n"),
    );
    await publish(dir);
    using prod = await start(dir, 0);
    const html = await (await fetch(new URL("/", prod.url))).text();
    const fontHref = html.match(/href="(\/_bloodjet\/fonts\/[^"]+\.woff2)"/)![1]!;
    const fontRes = await fetch(new URL(fontHref, prod.url));
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("cache-control")).toContain("immutable");
    expect(html).not.toContain("fonts.googleapis.com");
    expect(html).not.toContain("fonts.gstatic.com");
  });

  test("only known font fields and files from Google's font host get through, without redirects or endless answers", async () => {
    const cacheDir = join(makeSiteDir("bj-font-upstream-"), "font-cache");
    const good = "https://fonts.gstatic.com/s/inter/v21/a.woff2";
    const face = (src: string, extra = "") =>
      `/* latin */ @font-face { font-family: 'Inter'; font-style: normal; font-weight: 400; src: ${src};${extra} }`;
    const from = (css: string | Response, file = new Response("wOF2")) =>
      resolveFont(googleFont("Inter"), {
        cacheDir,
        fetch: async (input) =>
          String(input).startsWith("https://fonts.googleapis.com/")
            ? css instanceof Response
              ? css
              : new Response(css)
            : file.clone(),
      });
    const unknown = /CSS that Bloodjet doesn't know for "Inter"/;
    for (const src of [
      "url(http://tracker.example/a.woff2) format('woff2')",
      "url(//tracker.example/a.woff2) format('woff2')",
      "url(https://tracker.example/a.woff2) format('woff2')",
      "url(https://fonts.gstatic.com.tracker.example/a.woff2) format('woff2')",
      `url(${good}) format('woff2'), url(//tracker.example/b.woff2) format('woff2')`,
      `url(${good}) format('woff2')</style><script>alert(1)</script>`,
    ]) {
      await expect(from(face(src))).rejects.toThrow(unknown);
    }
    const goodSrc = `url(${good}) format('woff2')`;
    await expect(from(face(goodSrc, " background: url(//tracker.example/p.png);"))).rejects.toThrow(unknown);
    await expect(from("<!doctype html><title>Sign in to this network</title>")).rejects.toThrow(unknown);

    const away = new Response(null, { status: 302, headers: { location: "https://tracker.example/" } });
    const huge = { headers: { "content-length": String(1024 ** 3) } };
    await expect(from(away)).rejects.toThrow(/Redirects are not allowed/);
    await expect(from(face(goodSrc), away)).rejects.toThrow(/Redirects are not allowed/);
    await expect(from(new Response("a", huge))).rejects.toThrow(/too large/);
    await expect(from(face(goodSrc), new Response("a", huge))).rejects.toThrow(/too large/);

    // What stands around the font faces isn't ours to use, and real icon fonts have it.
    const icons = `${face(goodSrc, " font-stretch: 75% 125%; unicode-range: U+0000-00FF, U+0131;")} .icons { background: url(//tracker.example/) }`;
    const { css } = await from(icons);
    expect(css).not.toContain("tracker.example");
    expect(css).toContain("font-stretch:75% 125%;unicode-range:U+0000-00FF, U+0131}");

    // A cache from elsewhere passes the same check.
    const [manifest] = [...new Bun.Glob("m-*.json").scanSync({ cwd: cacheDir, absolute: true })];
    const stored = await Bun.file(manifest!).json();
    writeFileSync(manifest!, JSON.stringify({ ...stored, rawCss: face("url(//tracker.example/a.woff2)") }));
    expect((await from(icons)).css).toBe(css);
  });

  test("localFont rejects font paths outside the project root during publish()", async () => {
    const dir = makeSiteDir("bj-font-escape-");
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import type { Site } from "bloodjet";',
        'import { localFont } from "bloodjet/fonts";',
        `const escaped = localFont({ src: ${JSON.stringify(HANKEN)}, family: "Escaped" });`,
        'export default { fonts: [escaped], pages: [{ path: "/", meta: { title: "Escape" }, body: <p>Hi</p> }] } satisfies Site;',
      ].join("\n"),
    );
    await expect(publish(dir)).rejects.toThrow(/outside the project root/);
  });
});

describe("Lead #5: Files in src/: styles and local fonts by path, and pictures by import", () => {
  test("production build finds ./style.css and ./fonts/*.woff2 in src/, and publishes pictures imported from src/ and the root", async () => {
    const dir = makeSiteDir();
    mkdirSync(join(dir, "src/fonts"), { recursive: true });
    writeFileSync(join(dir, "src/style.css"), "body { color: teal; }");
    writeFileSync(join(dir, "src/fonts/hanken.woff2"), await Bun.file(HANKEN).bytes());
    writeFileSync(join(dir, "src/hero.png"), TINY_PNG);
    writeFileSync(join(dir, "root-only.png"), TINY_PNG);
    writeFileSync(
      join(dir, "src/site.tsx"),
      [
        'import { Image, type Site } from "bloodjet";',
        'import { localFont } from "bloodjet/fonts";',
        'import hero from "./hero.png";',
        'import rootOnly from "../root-only.png";',
        'import hanken from "./fonts/hanken.woff2";',
        'const f = localFont({ src: "./fonts/hanken.woff2", family: "Hanken", weight: "100 900" });',
        "export default {",
        '  style: "./style.css",',
        '  fonts: [f, localFont({ src: hanken, family: "Imported" })],',
        "  pages: [{",
        '    path: "/",',
        '    meta: { title: "SrcPaths" },',
        '    body: <main><Image src={hero} alt="From src" /><Image src={rootOnly} alt="From root" /></main>,',
        "  }],",
        "} satisfies Site;",
      ].join("\n"),
    );

    await publish(dir);
    using server = await start(dir, 0);
    const html = await (await fetch(new URL("/", server.url))).text();

    expect(html).toMatch(/<style data-bloodjet-css="\/_bloodjet\/[^"]+\.css">[^<]*teal/);
    expect(html).toMatch(/@font-face\{font-family:["']?Imported/);
    const fontHref = html.match(/href="(\/_bloodjet\/fonts\/[^"]+\.woff2)"/)![1]!;
    expect((await fetch(new URL(fontHref, server.url))).status).toBe(200);
    const imgs = [...html.matchAll(/<img[^>]+src="(\/_bloodjet\/[^"]+)"/g)].map((m) => m[1]!);
    expect(imgs).toHaveLength(2);
    expect([...new Bun.Glob("**/*.png").scanSync({ cwd: join(dir, "dist") })]).not.toBeEmpty();
    for (const imgUrl of imgs) {
      expect((await fetch(new URL(imgUrl, server.url))).status).toBe(200);
    }

    // The author wrote the import, so it can name a link to a file from elsewhere.
    const outside = join(tmpdir(), `bj-escape-${Bun.randomUUIDv7()}.png`);
    writeFileSync(outside, TINY_PNG);
    if (!skipIfNoSymlinks("styles image symlink escape")) {
      try {
        symlinkSync(outside, join(dir, "src/escape.png"));
        writeFileSync(
          join(dir, "src/site.tsx"),
          'import { Image } from "bloodjet"; import escape from "./escape.png"; export default { pages: [{ path: "/", meta: { title: "X" }, body: <Image src={escape} alt="" /> }] };',
        );
        await publish(dir);
        expect(await Bun.file(join(dir, "dist/index.html")).text()).toMatch(/<img src="\/_bloodjet\/bj-escape-/);
      } finally {
        rmSync(outside, { force: true });
      }
    } else {
      rmSync(outside, { force: true });
    }
  });

  test("unused styles/fonts features cost 0 bytes and never load src/fonts.ts or src/styles.ts", () => {
    const dir = makeSiteDir();
    writeFileSync(join(dir, "style.css"), "body { color: #111; }");
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { style: "style.css", pages: [{ path: "/", meta: { title: "Plain" }, body: <h1>Hi</h1> }] };',
    );
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { compile } from ${JSON.stringify(resolve(REPO, "src/build/build.tsx"))};
         await compile(${JSON.stringify(dir)});
         const loaded = Object.keys(require.cache).filter((k) => /src\\/styles\\/(?:fonts|index|discover|process|page-fonts|page-styles)\\.ts$/.test(k));
         console.log(JSON.stringify(loaded));`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual([]);
  });

  test("darkModeHead and escapeInlineCss handle all modes safely", () => {
    expect(darkModeHead(false)).toBe("");
    expect(darkModeHead(true)).toContain('classList.toggle("dark"');
    expect(darkModeHead("attribute")).toContain('setAttribute("data-theme"');
    expect(darkModeHead({ mode: "attribute", attribute: "data-color", defaultTheme: "dark" })).toContain(
      'content="dark light"',
    );
    expect(escapeInlineCss("a{content:'</STYLE>'}")).toBe("a{content:'<\\/STYLE>'}");
  });
});

// Real Chromium E2E test when Chromium is installed (enforced on Linux CI)
const CHROMIUM = !skipIfNoChromium("styles Chromium E2E") ? CHROMIUM_BIN : undefined;
if (CHROMIUM) {
  test("real Chromium E2E: zero Google requests, CSS module order, zero-flash dark mode, and zero-reload dev CSS hot-swap", async () => {
    const dir = makeSiteDir("bj-e2e-");
    writeFileSync(join(dir, "btn.module.css"), ".btn { color: rgb(255, 0, 0); }");
    writeFileSync(
      join(dir, "Button.tsx"),
      'import s from "./btn.module.css"; export default function Button({ className = "" }: any) { return <button class={`${s.btn} ${className}`}>Btn</button>; }',
    );
    writeFileSync(join(dir, "card.module.css"), ".override { color: rgb(0, 128, 0); }");
    writeFileSync(
      join(dir, "Card.tsx"),
      'import s from "./card.module.css"; import Button from "./Button"; export default function Card() { return <Button className={s.override} />; }',
    );
    writeFileSync(
      join(dir, "site.css"),
      "html { background: rgb(255, 255, 255); } html.dark { background: rgb(16, 9, 12); } body { font-family: var(--font-h); }",
    );
    mkdirSync(join(dir, "fonts"), { recursive: true });
    writeFileSync(join(dir, "fonts/hanken.woff2"), await Bun.file(HANKEN).bytes());
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import type { Site } from "bloodjet";',
        'import { localFont } from "bloodjet/fonts";',
        'import Card from "./Card";',
        'const hanken = localFont({ src: "./fonts/hanken.woff2", family: "Hanken", weight: "100 900", variable: "--font-h" });',
        "export default {",
        "  darkMode: true,",
        "  fonts: [hanken],",
        '  style: "site.css",',
        "  pages: [{",
        '    path: "/",',
        '    meta: { title: "E2E" },',
        "    body: <main><script dangerouslySetInnerHTML={{ __html: \"window.__dark0 = document.documentElement.classList.contains('dark'); window.__bg0 = getComputedStyle(document.documentElement).backgroundColor;\" }} /><Card /><p>Hello</p></main>,",
        "  }],",
        "} satisfies Site;",
      ].join("\n"),
    );

    using srv = dev(dir, 0);
    const chrome = await launchChrome({ bin: CHROMIUM });
    let ws: WebSocket | undefined;
    try {
      const wsUrl = await chrome.firstPageWsUrl();
      ws = new WebSocket(wsUrl);
      await new Promise<void>((resolveOpen) => {
        ws!.onopen = () => resolveOpen();
      });
      let seq = 0;
      const pending = new Map<number, { res(v: any): void; rej(e: any): void }>();
      const events = new Map<string, Set<(p: any) => void>>();
      ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.rej(new Error(msg.error.message));
          else entry.res(msg.result);
        } else if (msg.method) {
          for (const cb of events.get(msg.method) ?? []) cb(msg.params);
        }
      };
      const send = (method: string, params?: Record<string, unknown>) =>
        new Promise<any>((res, rej) => {
          const id = ++seq;
          pending.set(id, { res, rej });
          ws!.send(JSON.stringify({ id, method, params }));
        });
      const on = (event: string, cb: (p: any) => void) => {
        let set = events.get(event);
        if (!set) {
          set = new Set();
          events.set(event, set);
        }
        set.add(cb);
        return () => set!.delete(cb);
      };
      const evalJs = async (expression: string) =>
        (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
      const goto = async (url: string) => {
        const done = new Promise<void>((res) => {
          const off = on("Page.loadEventFired", () => {
            off();
            res();
          });
        });
        await send("Page.navigate", { url });
        await done;
      };

      await send("Page.enable");
      await send("Network.enable");
      await send("Runtime.enable");
      const reqs: string[] = [];
      on("Network.requestWillBeSent", (p) => reqs.push(p.request.url));

      await goto(srv.url.href);
      await evalJs("document.fonts.ready");
      expect(reqs.some((url) => url.startsWith(srv.url.origin) && url.endsWith(".woff2"))).toBe(true);
      expect(reqs.filter((url) => url.includes("googleapis.com") || url.includes("gstatic.com"))).toHaveLength(0);
      expect(await evalJs("getComputedStyle(document.querySelector('button')).color")).toBe("rgb(0, 128, 0)");

      // Zero-flash dark mode on reload
      await evalJs('localStorage.setItem("bloodjet-theme", "dark")');
      await goto(srv.url.href);
      expect(await evalJs("window.__dark0")).toBe(true);
      expect(await evalJs("window.__bg0")).toBe("rgb(16, 9, 12)");

      // Instant CSS hot-swap without full reload
      await Bun.sleep(200);
      await evalJs("window.__alive = 99");
      writeFileSync(
        join(dir, "site.css"),
        "html { background: rgb(255, 255, 255); } html.dark { background: rgb(30, 20, 40); } body { font-family: var(--font-h); }",
      );
      let bg = "";
      for (let i = 0; i < 30; i++) {
        await Bun.sleep(100);
        bg = await evalJs("getComputedStyle(document.documentElement).backgroundColor");
        if (bg === "rgb(30, 20, 40)") break;
      }
      expect(bg).toBe("rgb(30, 20, 40)");
      expect(await evalJs("window.__alive")).toBe(99);
    } finally {
      ws?.close();
      await chrome.close();
    }
  }, 25_000);
}

describe("CSS url() external asset emission (no data-URI bloat)", () => {
  test("emits hashed immutable files across global CSS, CSS Modules, island CSS, fonts & node_modules @import; preserves query/fragment/public/remote/data; deduplicates & reports missing file:line", async () => {
    const dir = makeSiteDir("bj-css-urls-");
    const svgA =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="red"/></svg>';
    const sprite = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="check"><circle r="4"/></symbol></svg>';
    writeFileSync(join(dir, "badge.svg"), svgA);
    writeFileSync(join(dir, "badge-copy.svg"), svgA); // identical bytes -> deduplicated!
    writeFileSync(join(dir, "sprite.svg"), sprite);
    mkdirSync(join(dir, "fonts"), { recursive: true });
    writeFileSync(join(dir, "fonts/hanken.woff2"), await Bun.file(HANKEN).bytes());
    mkdirSync(join(dir, "node_modules/icon-pack/assets"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules/icon-pack/assets/star.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>',
    );
    writeFileSync(join(dir, "node_modules/icon-pack/style.css"), ".star{background:url('./assets/star.svg')}");

    writeFileSync(
      join(dir, "site.css"),
      [
        '@import "icon-pack/style.css";',
        "@font-face { font-family: 'Manual'; src: url('./fonts/hanken.woff2?v=1#iefix') format('woff2'); }",
        '.sprite { background: url("./sprite.svg?v=2#check"); }',
        '.pub { background: url("/public-img.png"); }',
        '.remote { background: url("https://example.com/a.png"); }',
        '.data { background: url("data:image/svg+xml,<svg/>"); }',
        '.frag { clip-path: url("#clip"); }',
      ].join("\n"),
    );
    writeFileSync(join(dir, "card.module.css"), '.card { background: url("./badge.svg"); }');
    writeFileSync(
      join(dir, "Card.tsx"),
      'import s from "./card.module.css"; export default function Card() { return <div class={s.card}>C</div>; }',
    );
    writeFileSync(join(dir, "widget.css"), '.widget { background: url("./badge-copy.svg"); }');
    writeFileSync(
      join(dir, "Widget.tsx"),
      '"use client"; import "./widget.css"; function Widget() { return <span class="widget">W</span>; } export default Widget;',
    );
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import type { Site } from "bloodjet";',
        'import Card from "./Card";',
        'import Widget from "./Widget";',
        "export default {",
        '  basePath: "/app",',
        '  style: "site.css",',
        "  inlineStyles: false,",
        '  pages: [{ path: "/", meta: { title: "Assets" }, body: <main><Card /><Widget /></main> }],',
        "} satisfies Site;",
      ].join("\n"),
    );

    await publish(dir);
    using prod = await start(dir, 0);
    const html = await (await fetch(new URL("/app/", prod.url))).text();
    const cssLinks = [...html.matchAll(/href="(\/app\/_bloodjet\/[^"]+\.css)"/g)].map((m) => m[1]!);
    const allCss = (await Promise.all(cssLinks.map((u) => fetch(new URL(u, prod.url)).then((r) => r.text())))).join(
      "\n",
    );

    // Zero new base64 data URIs emitted; existing data URI, /public, remote, #frag preserved verbatim
    expect(allCss).not.toContain("data:image/svg+xml;base64");
    expect(allCss).not.toContain("data:font/woff2;base64");
    expect(allCss).toContain("url(/public-img.png)");
    expect(allCss).toContain("url(https://example.com/a.png)");
    expect(allCss).toContain("url(data:image/svg+xml,<svg/>)");
    expect(allCss).toContain("url(#clip)");

    // Sprite query & fragment preserved with basePath prefix
    const spriteMatch = allCss.match(/url\((\/app\/_bloodjet\/[a-z0-9]+\.svg)\?v=2#check\)/);
    expect(spriteMatch).toBeTruthy();
    const spriteRes = await fetch(new URL(spriteMatch![1]!, prod.url));
    expect(spriteRes.status).toBe(200);
    expect(spriteRes.headers.get("cache-control")).toContain("immutable");
    expect(await spriteRes.text()).toBe(sprite);

    // Font query & fragment preserved and served immutable
    const fontMatch = allCss.match(/url\((\/app\/_bloodjet\/[a-z0-9]+\.woff2)\?v=1#iefix\)/);
    expect(fontMatch).toBeTruthy();
    const fontRes = await fetch(new URL(fontMatch![1]!, prod.url));
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("cache-control")).toContain("immutable");

    // Identical badge.svg (CSS module) and badge-copy.svg (island CSS) deduplicated to ONE hashed SVG
    const cardHref = allCss.match(/\.card_[A-Za-z0-9_-]+\{background:url\(([^)]+)\)/)?.[1];
    const widgetHref = allCss.match(/\.widget\{background:url\(([^)]+)\)/)?.[1];
    expect(cardHref).toBeTruthy();
    expect(cardHref).toBe(widgetHref);
    const badgeRes = await fetch(new URL(cardHref!, prod.url));
    expect(badgeRes.status).toBe(200);
    expect(badgeRes.headers.get("cache-control")).toContain("immutable");

    // CDN assetPrefix respected too
    const cdnDir = makeSiteDir("bj-css-cdn-");
    writeFileSync(join(cdnDir, "sprite.svg"), sprite);
    writeFileSync(join(cdnDir, "site.css"), '.sprite { background: url("./sprite.svg?v=2#check"); }');
    writeFileSync(
      join(cdnDir, "site.tsx"),
      'export default { assetPrefix: "https://cdn.example.com/_bloodjet/", style: "site.css", pages: [{ path: "/", meta: { title: "CDN" }, body: <main>CDN</main> }] };',
    );
    const cdnFiles = await compile(cdnDir);
    const cdnHtml = await cdnFiles.get("/index.html")!.text();
    expect(cdnHtml).toMatch(/data-bloodjet-css="https:\/\/cdn\.example\.com\/_bloodjet\/[^"]+\.css"/);
    expect(cdnHtml).toMatch(/url\(https:\/\/cdn\.example\.com\/_bloodjet\/[a-z0-9]+\.svg\?v=2#check\)/);

    // Missing CSS asset fails with exact file:line:reason
    writeFileSync(
      join(dir, "missing-asset.css"),
      "body {\n  color: red;\n  background: url('./does-not-exist.svg');\n}\n",
    );
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { style: "missing-asset.css", pages: [{ path: "/", meta: { title: "Miss" }, body: <main>M</main> }] };',
    );
    let missErr = "";
    try {
      await publish(dir);
    } catch (error) {
      missErr = error instanceof Error ? error.message : String(error);
    }
    expect(missErr).toMatch(/missing-asset\.css:3:.*Missing CSS asset "\.\/does-not-exist\.svg"/);
  });

  if (CHROMIUM) {
    test("real flag-icons in Chromium: CSS stays ~34 KB with 0 data URIs, only 2 used flags download immutable, and SVG edits hot-swap in dev without reload", async () => {
      const dir = makeSiteDir("bj-flag-icons-");
      linkInstalled(dir, "flag-icons");
      writeFileSync(
        join(dir, "badge.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4" fill="#ff0000"/></svg>',
      );
      writeFileSync(
        join(dir, "style.css"),
        '@import "flag-icons/css/flag-icons.min.css";\n#badge { width: 16px; height: 16px; background-image: url("./badge.svg"); }\n',
      );
      writeFileSync(
        join(dir, "site.tsx"),
        'export default { style: "style.css", inlineStyles: false, pages: [{ path: "/", meta: { title: "Flags" }, body: <main><span class="fi fi-us" /><span class="fi fi-jp" /><div id="badge" /></main> }] };',
      );

      await publish(dir);
      using prod = await start(dir, 0);
      const html = await (await fetch(new URL("/", prod.url))).text();
      const cssHref = html.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1]!;
      const cssText = await (await fetch(new URL(cssHref, prod.url))).text();
      expect(cssText.length).toBeLessThan(45_000);
      expect(cssText).not.toContain("data:image/svg+xml");

      const runCdp = async (
        url: string,
        fn: (cdp: {
          evalJs(e: string): Promise<any>;
          reqs: { url: string; status?: number; cc?: string }[];
        }) => Promise<void>,
      ) => {
        const chrome = await launchChrome({ bin: CHROMIUM });
        let ws: WebSocket | undefined;
        try {
          const wsUrl = await chrome.firstPageWsUrl();
          ws = new WebSocket(wsUrl);
          await new Promise<void>((r) => {
            ws!.onopen = () => r();
          });
          let seq = 0;
          const pend = new Map<number, { res(v: any): void; rej(e: any): void }>();
          const evs = new Map<string, Set<(p: any) => void>>();
          ws.onmessage = (ev) => {
            const m = JSON.parse(String(ev.data));
            if (m.id && pend.has(m.id)) {
              const p = pend.get(m.id)!;
              pend.delete(m.id);
              m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
            } else if (m.method) for (const cb of evs.get(m.method) ?? []) cb(m.params);
          };
          const send = (method: string, params?: Record<string, unknown>) =>
            new Promise<any>((res, rej) => {
              const id = ++seq;
              pend.set(id, { res, rej });
              ws!.send(JSON.stringify({ id, method, params }));
            });
          const on = (ev: string, cb: (p: any) => void) => {
            let s = evs.get(ev);
            if (!s) {
              s = new Set();
              evs.set(ev, s);
            }
            s.add(cb);
            return () => s!.delete(cb);
          };
          await send("Page.enable");
          await send("Network.enable");
          await send("Runtime.enable");
          await send("Network.setCacheDisabled", { cacheDisabled: true });
          const reqs: { url: string; status?: number; cc?: string }[] = [];
          const byId = new Map<string, { url: string; status?: number; cc?: string }>();
          on("Network.requestWillBeSent", (p) => {
            const r = { url: p.request.url };
            byId.set(p.requestId, r);
            reqs.push(r);
          });
          on("Network.responseReceived", (p) => {
            const r = byId.get(p.requestId);
            if (r) {
              r.status = p.response.status;
              r.cc = p.response.headers["cache-control"] ?? p.response.headers["Cache-Control"];
            }
          });
          const done = new Promise<void>((r) => {
            const off = on("Page.loadEventFired", () => {
              off();
              r();
            });
          });
          await send("Page.navigate", { url });
          await done;
          await Bun.sleep(100);
          const evalJs = async (expression: string) =>
            (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
          await fn({ evalJs, reqs });
        } finally {
          ws?.close();
          await chrome.close();
        }
      };

      // Production Chromium check: ONLY 3 SVGs downloaded (us.svg + jp.svg + badge.svg), all immutable!
      await runCdp(prod.url.href, async ({ reqs }) => {
        const svgs = reqs.filter((r) => r.url.endsWith(".svg"));
        expect(svgs).toHaveLength(3);
        // Chrome can report an answer after the page has loaded.
        for (let tries = 0; tries < 100 && svgs.some((svg) => !svg.status); tries++) await Bun.sleep(50);
        for (const svg of svgs) {
          expect(svg.status).toBe(200);
          expect(svg.cc).toContain("immutable");
        }
      });

      // Dev Chromium check: editing badge.svg hot-swaps the CSS url() hash with ZERO full reload!
      using devSrv = dev(dir, 0);
      await runCdp(devSrv.url.href, async ({ evalJs }) => {
        await Bun.sleep(250);
        await evalJs("window.__alive = 777");
        const beforeBg: string = await evalJs('getComputedStyle(document.getElementById("badge")).backgroundImage');
        writeFileSync(
          join(dir, "badge.svg"),
          '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4" fill="#00ff00"/></svg>',
        );
        let afterBg = beforeBg;
        for (let i = 0; i < 30; i++) {
          await Bun.sleep(100);
          afterBg = await evalJs('getComputedStyle(document.getElementById("badge")).backgroundImage');
          if (afterBg !== beforeBg) break;
        }
        expect(afterBg).not.toBe(beforeBg);
        const newUrl = afterBg.match(/url\("?([^")]+)"?\)/)![1]!;
        expect(await (await fetch(newUrl)).text()).toContain("#00ff00");
        expect(await evalJs("window.__alive")).toBe(777);
      });
    });
  }
});

test("first-paint defaults: inline <=8KB gz CSS, fetchpriority=low, CSP & soft-nav in Chromium", async () => {
  const { createHash } = await import("node:crypto");
  const dir = makeSiteDir("bj-fp-");
  writeFileSync(
    join(dir, "small.css"),
    'body { background: rgb(12, 34, 56); color: rgb(240, 244, 248); } .tag::after { content: "<style>"; }\n',
  );
  writeFileSync(join(dir, "page-b.css"), "#b-title { color: rgb(220, 40, 90); }\n");
  writeFileSync(
    join(dir, "huge.css"),
    Array.from(
      { length: 700 },
      (_, i) =>
        `.huge-${i.toString(36)}-${((i * 2654435761) >>> 0).toString(36)}{--v:${((i * 2246822519) >>> 0).toString(36)};margin:${i % 97}px ${(i * 7) % 83}px;color:#${((i * 40503) & 0xffffff).toString(16).padStart(6, "0")}}`,
    ).join("\n"),
  );
  writeFileSync(
    join(dir, "widget.tsx"),
    `"use client";
import { useState } from "preact/hooks";
     
     function Counter() {
       const [n, setN] = useState(0);
       return <button id="fp-btn" onClick={() => setN((c) => c + 1)}>C:{n}</button>;
     }
     export default Counter;`,
  );
  writeFileSync(
    join(dir, "site.tsx"),
    `import type { Site } from "bloodjet";
     import Counter from "./widget";
     export default {
       style: "small.css",
       navigation: true,
       csp: true,
       visitor: null, pages: [
         {
           path: "/",
           meta: { title: "FP" },
           body: <main><h1>Small CSS</h1><a id="to-b" href="/page-b/">B</a><Counter /></main>,
         },
         {
           path: "/page-b/",
           meta: { title: "B" },
           style: "page-b.css",
           body: <main><h1 id="b-title">Page B</h1></main>,
         },
         { path: "/huge/", meta: { title: "Huge" }, style: "huge.css", body: <main><h1>Huge</h1></main> },
         {
           path: "/live/",
           meta: { title: "Live" },
           body: <main><Counter /></main>,
           render: () => <main><h1>Live FP</h1><Counter /></main>,
         },
       ],
     } satisfies Site;`,
  );

  await publish(dir);
  const rawIndex = await Bun.file(join(dir, "dist/index.html")).text();
  const rawHuge = await Bun.file(join(dir, "dist/huge/index.html")).text();
  expect(rawIndex).toMatch(/<style data-bloodjet-css="\/_bloodjet\/[^"]+\.css">/);
  expect(rawIndex).not.toContain("sourceMappingURL");
  expect(rawIndex).not.toContain(`<link rel="stylesheet"`);
  expect(rawIndex).toMatch(/<script type="module" fetchpriority="low" src="\/_bloodjet\/[^"]+\.js"[^>]*><\/script>/);
  expect(rawHuge).toMatch(/<style data-bloodjet-css="\/_bloodjet\/[^"]+\.css">/);
  expect(rawHuge).toMatch(/<link rel="stylesheet" href="\/_bloodjet\/[^"]+\.css">/);

  using server = await start(dir, 0);
  const liveRes = await fetch(new URL("/live/", server.url));
  const liveNonce = liveRes.headers.get("content-security-policy")!.match(/'nonce-([^']+)'/)![1]!;
  const liveHtml = await liveRes.text();
  expect(liveHtml).toContain(`<style nonce="${liveNonce}" data-bloodjet-css="`);
  expect(liveHtml).toContain('content:"<style>"');
  expect(liveHtml).not.toContain('content:"<style nonce="');
  expect(liveHtml).toContain(`<script nonce="${liveNonce}" type="module" fetchpriority="low" src="`);

  const hashDir = makeSiteDir("bj-fp-hash-");
  writeFileSync(join(hashDir, "small.css"), "body { background: rgb(18, 52, 86); }\n");
  writeFileSync(
    join(hashDir, "site.tsx"),
    `import type { Site } from "bloodjet";
     export default {
       style: "small.css",
       pages: [{ path: "/", meta: { title: "HashCSP" }, body: <main><h1>Hash</h1></main> }],
     } satisfies Site;`,
  );
  await publish(hashDir);
  const hashHtml0 = await Bun.file(join(hashDir, "dist/index.html")).text();
  const hashCss0 = hashHtml0.match(/<style data-bloodjet-css="[^"]+">([\s\S]*?)<\/style>/)![1]!;
  const exactSha = createHash("sha256").update(hashCss0).digest("base64");
  writeFileSync(
    join(hashDir, "site.tsx"),
    `import type { Site } from "bloodjet";
     export default {
       style: "small.css",
       headers: [{
         match: "/*",
         set: { "Content-Security-Policy": "default-src 'self'; style-src 'self' 'sha256-${exactSha}'" },
       }],
       pages: [{ path: "/", meta: { title: "HashCSP" }, body: <main><h1>Hash</h1></main> }],
     } satisfies Site;`,
  );
  await publish(hashDir);
  using hashServer = await start(hashDir, 0);

  if (CHROMIUM) {
    const chrome = await launchChrome({ bin: CHROMIUM });
    let ws: WebSocket | undefined;
    try {
      const wsUrl = await chrome.firstPageWsUrl();
      ws = new WebSocket(wsUrl);
      await new Promise<void>((r) => {
        ws!.onopen = () => r();
      });
      let seq = 0;
      const pending = new Map<number, { res(v: any): void; rej(e: any): void }>();
      const violations: string[] = [];
      ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.rej(new Error(msg.error.message));
          else entry.res(msg.result);
        } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
          violations.push(JSON.stringify(msg.params.args));
        }
      };
      const send = (method: string, params?: Record<string, unknown>) =>
        new Promise<any>((res, rej) => {
          const id = ++seq;
          pending.set(id, { res, rej });
          ws!.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async (expression: string) =>
        (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.value;
      const waitFor = async (condition: string) => {
        const end = Date.now() + 6000;
        while ((await evalJs(condition).catch(() => false)) !== true) {
          if (Date.now() > end) throw new Error(`Never became true: ${condition}`);
          await Bun.sleep(40);
        }
      };
      const hasColor = (element: string, name: string, color: string) =>
        waitFor(`getComputedStyle(${element}).${name} === "${color}"`);

      await send("Page.enable");
      await send("Runtime.enable");

      await send("Page.navigate", { url: new URL("/live/", server.url).href });
      await hasColor("document.body", "backgroundColor", "rgb(12, 34, 56)");
      // The comment before an island says how to stop it, once it runs.
      await waitFor('!!document.getElementById("fp-btn").previousSibling._bjUnmount');
      await evalJs('document.getElementById("fp-btn").click()');
      await waitFor('document.getElementById("fp-btn").textContent !== "C:0"');
      expect(await evalJs('document.getElementById("fp-btn").textContent')).toBe("C:1");

      await send("Page.navigate", { url: new URL("/", server.url).href });
      await waitFor('!!document.getElementById("to-b") && !!window.__bloodjetNav');
      await evalJs('window.__navAlive = 1; document.getElementById("to-b").click()');
      await hasColor('document.getElementById("b-title")', "color", "rgb(220, 40, 90)");
      expect(await evalJs("window.__navAlive")).toBe(1);
      expect(await evalJs("location.pathname")).toBe("/page-b/");

      await send("Page.navigate", { url: new URL("/", hashServer.url).href });
      await hasColor("document.body", "backgroundColor", "rgb(18, 52, 86)");
      expect(violations).toEqual([]);
    } finally {
      ws?.close();
      await chrome.close();
    }
  }
}, 30000);

test("Tailwind stylesheets import package CSS through the style condition, style field, subpaths and linked packages", async () => {
  const { resolveCssImport } = await import("../src/styles");
  const root = join(import.meta.dir, ".css-pkg-" + Bun.randomUUIDv7());
  const pkg = async (dir: string, manifest: object, ...files: string[]) => {
    await Bun.write(join(root, dir, "package.json"), JSON.stringify(manifest));
    for (const file of files) await Bun.write(join(root, dir, file), "a{color:red}");
  };
  try {
    await pkg(
      "node_modules/animate",
      { exports: { ".": { style: "./a.css" }, "./p": { style: "./p.css" } } },
      "a.css",
      "p.css",
    );
    await pkg(
      "node_modules/@scope/dot",
      { exports: { ".": { import: { default: "./d.js", style: "./d.css" } } } },
      "d.css",
    );
    await pkg("node_modules/field", { main: "x.js", style: "f.css" }, "f.css", "x.js");
    await pkg("node_modules/plain", { main: "x.js" }, "index.css", "theme.css", "x.js");
    await pkg("node_modules/main", { main: "css/m.css" }, "css/m.css");
    await pkg(
      "node_modules/themes",
      { exports: { "./*": { style: "./src/*.css", import: "./src/*.css" } } },
      "src/red.css",
    );
    await pkg("node_modules/scripts", { main: "x.js" }, "x.js");
    await pkg("packages/linked", { exports: { ".": { style: "./l.css" } } }, "l.css");
    linkDirSync(join(root, "packages/linked"), join(root, "node_modules/linked"));
    const from = join(root, "src/styles");
    const find = async (id: string) =>
      relative(realpathSync(root), realpathSync(await resolveCssImport(id, from))).replaceAll("\\", "/");

    expect(await find("animate")).toBe("node_modules/animate/a.css");
    expect(await find("animate/p")).toBe("node_modules/animate/p.css");
    expect(await find("@scope/dot")).toBe("node_modules/@scope/dot/d.css");
    expect(await find("field")).toBe("node_modules/field/f.css");
    expect(await find("plain")).toBe("node_modules/plain/index.css");
    expect(await find("plain/theme")).toBe("node_modules/plain/theme.css");
    expect(await find("main")).toBe("node_modules/main/css/m.css");
    expect(await find("themes/red")).toBe("node_modules/themes/src/red.css");
    expect(await find("linked")).toBe("packages/linked/l.css");
    await expect(find("scripts")).rejects.toThrow('Could not find CSS for "scripts"');
    await expect(find("missing")).rejects.toThrow('Could not find CSS for "missing"');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("CSS build fixes: CSS fonts, var overrides, theme toggle, JS report & Tailwind candidates", () => {
  test("plain CSS @font-face & multi-subset CSS: metrics, selective preloads (<=2), safe custom vars & check warning", async () => {
    const dir = makeSiteDir("bj-css-fonts-");
    mkdirSync(join(dir, "public"), { recursive: true });
    mkdirSync(join(dir, "fonts"), { recursive: true });
    const hankenBytes = await Bun.file(HANKEN).bytes();
    writeFileSync(join(dir, "public/hero-400.woff2"), hankenBytes);
    writeFileSync(join(dir, "public/hero-400-italic.woff2"), hankenBytes);
    writeFileSync(join(dir, "public/hero-700.woff2"), hankenBytes);
    writeFileSync(join(dir, "public/body-cyr.woff2"), hankenBytes);
    writeFileSync(join(dir, "public/body-viet.woff2"), hankenBytes);
    writeFileSync(join(dir, "public/body-latin.woff2"), hankenBytes);
    writeFileSync(join(dir, "public/third-400.woff2"), hankenBytes);
    writeFileSync(join(dir, "public/unused-400.woff2"), hankenBytes);

    writeFileSync(
      join(dir, "style.css"),
      [
        '@font-face { font-family: "Hero Display"; src: url("/hero-400.woff2") format("woff2"); font-weight: 400; font-style: normal; }',
        '@font-face { font-family: "Hero Display"; src: url("/hero-400-italic.woff2") format("woff2"); font-weight: 400; font-style: italic; }',
        '@font-face { font-family: "Hero Display"; src: url("/hero-700.woff2") format("woff2"); font-weight: 700; font-style: normal; }',
        '@font-face { font-family: "Body Sans"; src: url("/body-viet.woff2") format("woff2"); font-weight: 400; unicode-range: U+0102-0103,U+1EA0-1EF9; }',
        '@font-face { font-family: "Body Sans"; src: url("/body-cyr.woff2") format("woff2"); font-weight: 400; unicode-range: U+0400-045F; }',
        '@font-face { font-family: "Body Sans"; src: url("/body-latin.woff2") format("woff2"); font-weight: 400; unicode-range: U+0000-00FF; }',
        '@font-face { font-family: "Third Font"; src: url("/third-400.woff2") format("woff2"); font-weight: 400; }',
        '@font-face { font-family: "Unused Font"; src: url("/unused-400.woff2") format("woff2"); font-weight: 400; }',
        ':root { --font-hero: "Hero Display", Georgia, serif; --font-body: "Body Sans", sans-serif; --label: "Hero Display"; }',
        "body { font-family: var(--font-body); }",
        "h1 { font-family: var(--font-hero); font-weight: 400; }",
        "h1::after { content: var(--label); }",
        'code { font-family: "Third Font", monospace; }',
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "site.tsx"),
      [
        "export default {",
        '  style: "style.css",',
        "  pages: [",
        '    { path: "/", meta: { title: "EN", lang: "en" }, body: <main><h1>Hello</h1><p>Body</p></main> },',
        '    { path: "/ru/", meta: { title: "RU", lang: "ru" }, body: <main><h1>Привет</h1></main> },',
        "  ],",
        "};",
      ].join("\n"),
    );

    await publish(dir);
    const enHtml = await Bun.file(join(dir, "dist/index.html")).text();
    const ruHtml = await Bun.file(join(dir, "dist/ru/index.html")).text();

    // Fallback metrics injected for referenced fonts; non-font custom property --label is UNTOUCHED!
    expect(enHtml).toContain("Hero Display Fallback");
    expect(enHtml).toContain("Body Sans Fallback");
    expect(enHtml).toContain("size-adjust:");
    expect(enHtml).toMatch(/--label:\s*["']Hero Display["'](?![^;}]*Fallback)/);

    // Preloads: at most 2 files, normal style, weight nearest 400, matching page language subset
    const enPreloads = [...enHtml.matchAll(/<link rel="preload" as="font" href="([^"]+)"/g)].map((m) => m[1]!);
    expect(enPreloads).toHaveLength(2);
    expect(enPreloads).toContain("/hero-400.woff2");
    expect(enPreloads).toContain("/body-latin.woff2");
    expect(enPreloads).not.toContain("/hero-400-italic.woff2");
    expect(enPreloads).not.toContain("/hero-700.woff2");
    expect(enPreloads).not.toContain("/unused-400.woff2");

    // Russian page selects Cyrillic subset for Body Sans
    const ruPreloads = [...ruHtml.matchAll(/<link rel="preload" as="font" href="([^"]+)"/g)].map((m) => m[1]!);
    expect(ruPreloads).toHaveLength(2);
    expect(ruPreloads).toContain("/body-cyr.woff2");

    // bloodjet check reports 0 font-fallback-metrics warnings for valid fonts
    const okAudit = await auditSite(dir);
    expect(okAudit.issues.filter((i) => i.kind === "font-fallback-metrics")).toHaveLength(0);

    // Unparseable font -> build stores manifest.unmeasuredFonts, bloodjet check reuses it (no second parser)
    const badDir = makeSiteDir("bj-css-fonts-bad-");
    mkdirSync(join(badDir, "public"), { recursive: true });
    writeFileSync(join(badDir, "public/unreadable.woff"), new Uint8Array([0x77, 0x4f, 0x46, 0x46, 0, 1, 2, 3]));
    writeFileSync(
      join(badDir, "style.css"),
      '@font-face { font-family: "LegacyFont"; src: url("/unreadable.woff") format("woff"); }\nbody { font-family: "LegacyFont", sans-serif; }\n',
    );
    writeFileSync(
      join(badDir, "site.tsx"),
      'export default { style: "style.css", pages: [{ path: "/", meta: { title: "Bad" }, body: <main><h1>Hi</h1></main> }] };',
    );
    await publish(badDir);
    const badAudit = await auditSite(badDir);
    const warns = badAudit.issues.filter((i) => i.kind === "font-fallback-metrics");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.detail).toBe('Could not compute fallback font metrics for "LegacyFont" from "/unreadable.woff".');
  });

  test("a page preloads only the CSS fonts it shows, also when its HTML is not known at build time", async () => {
    const dir = makeSiteDir("bj-shown-fonts-");
    mkdirSync(join(dir, "public"), { recursive: true });
    for (const name of ["text", "code"])
      writeFileSync(join(dir, `public/${name}.woff2`), await Bun.file(HANKEN).bytes());
    const face = (name: string) =>
      `@font-face { font-family: "${name} face"; src: url("/${name}.woff2") format("woff2"); }`;
    writeFileSync(
      join(dir, "style.css"),
      `${face("text")}\n${face("code")}\nbody { font-family: "text face"; }\ncode, pre { font-family: "code face"; }\n.numbers { font-family: "code face"; }`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `const meta = { title: "t" };
export default { style: "style.css", visitor: null, pages: [
  { path: "/", meta, body: <main><h1>Title</h1></main> },
  { path: "/numbers/", meta, body: <main><p class="big numbers">12</p></main> },
  { path: "/live/", meta, render: () => <main><h1>Title</h1></main> },
] };`,
    );
    await publish(dir);
    using site = await start(dir, 0);
    const preloaded = async (path: string) => {
      const fonts: string[] = [];
      const links = new HTMLRewriter().on('link[rel="preload"][as="font"]', {
        element: (link) => void fonts.push(link.getAttribute("href")!),
      });
      await links.transform(await fetch(new URL(path, site.url))).text();
      return fonts;
    };
    expect(await preloaded("/")).toEqual(["/text.woff2"]);
    expect(await preloaded("/numbers/")).toEqual(["/text.woff2", "/code.woff2"]);
    expect(await preloaded("/live/")).toEqual(["/text.woff2"]);
  });

  test("a font whose name starts another font's name leaves that font alone", async () => {
    const dir = makeSiteDir("bj-css-font-prefix-");
    mkdirSync(join(dir, "public"), { recursive: true });
    const bytes = await Bun.file(HANKEN).bytes();
    for (const f of ["base", "mono", "unused"]) writeFileSync(join(dir, `public/${f}.woff2`), bytes);
    const face = (name: string, file: string) => `@font-face{font-family:"${name}";src:url("/${file}.woff2")}`;
    writeFileSync(
      join(dir, "style.css"),
      face("Base", "base") +
        face("Base Mono", "mono") +
        face("Mono", "unused") +
        'body{font-family:"Base",sans-serif}code{font-family:"Base Mono",monospace}' +
        '.a{font:italic 700 14px/1.2 "Base Mono",monospace}.b{font-family:"Base"!important}',
    );
    writeFileSync(
      join(dir, "site.tsx"),
      'export default { style: "style.css", pages: [{ path: "/", meta: { title: "x" }, body: <h1>Hi</h1> }] };',
    );
    await publish(dir);
    const html = (await Bun.file(join(dir, "dist/index.html")).text()).replaceAll('"', "").replaceAll("'", "");
    expect(html).toContain("body{font-family:Base,Base Fallback,sans-serif}");
    expect(html).toContain("code{font-family:Base Mono,Base Mono Fallback,monospace}");
    expect(html).toContain("14px/1.2 Base Mono,Base Mono Fallback,monospace");
    expect(html).toContain("font-family:Base,Base Fallback!important");
    expect(html).not.toContain("href=/unused.woff2");
  });

  test("Site.style overriding a Site.fonts CSS variable fails build naming both places and the fix", async () => {
    const dir = makeSiteDir("bj-font-var-clash-");
    writeFileSync(join(dir, "tokens.css"), '/* tokens */\n:root {\n  --font-display: "Hanken", serif;\n}\n');
    writeFileSync(join(dir, "style.css"), '@import "./tokens.css";\nbody { font-family: var(--font-display); }\n');
    mkdirSync(join(dir, "fonts"), { recursive: true });
    writeFileSync(join(dir, "fonts/hanken.woff2"), await Bun.file(HANKEN).bytes());
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import { localFont } from "bloodjet/fonts";',
        'const display = localFont({ src: "./fonts/hanken.woff2", family: "Hanken", weight: "100 900", variable: "--font-display" });',
        'export default { fonts: [display], style: "style.css", pages: [{ path: "/", meta: { title: "T" }, body: <h1>Hi</h1> }] };',
      ].join("\n"),
    );
    let err = "";
    try {
      await publish(dir);
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    expect(err).toContain("tokens.css:3");
    expect(err).toContain("--font-display");
    expect(err).toContain('Site.fonts ("Hanken")');

    // Non-root scoped override builds cleanly
    writeFileSync(join(dir, "tokens.css"), ".alt { --font-display: Georgia, serif; }\n");
    await publish(dir);
    expect(existsSync(join(dir, "dist/index.html"))).toBe(true);
  });

  test("extractCandidates rejects invalid arbitrary properties like [aria-labelledby=...] and keeps valid ones", () => {
    const sample = [
      "const sel = '[aria-labelledby=\"dialog:title\"]';",
      'const fn = (s: string) => s; const call = [fn("a:b")];',
      'const v = "md:hover:[aria-labelledby=\"dialog:title\"]";',
      "class=\"[mask-type:luminance] [--gap:1rem] md:hover:[--gap:2rem] [&>p]:mt-4 data-[state=open]:flex bg-[url('/a.png')] [-webkit-line-clamp:2] ![color:red]\"",
    ].join(" ");
    const out = new Set(extractCandidates(sample));
    expect(out.has('[aria-labelledby="dialog:title"]')).toBe(false);
    expect(out.has('[fn("a:b")]')).toBe(false);
    expect(out.has('md:hover:[aria-labelledby="dialog:title"]')).toBe(false);
    expect(out.has("[mask-type:luminance]")).toBe(true);
    expect(out.has("[--gap:1rem]")).toBe(true);
    expect(out.has("md:hover:[--gap:2rem]")).toBe(true);
    expect(out.has("[&>p]:mt-4")).toBe(true);
    expect(out.has("data-[state=open]:flex")).toBe(true);
    expect(out.has("bg-[url('/a.png')]")).toBe(true);
    expect(out.has("[-webkit-line-clamp:2]")).toBe(true);
    expect(out.has("![color:red]")).toBe(true);
  });

  test("real Chromium E2E: <button data-theme-toggle> click, aria-pressed, reload, multi-tab, Site.navigation, live & CSP", async () => {
    if (skipIfNoChromium()) return;
    const dir = makeSiteDir("bj-theme-toggle-");
    writeFileSync(
      join(dir, "style.css"),
      ':root { background: #fff; color: #111; }\n:root[data-theme="dark"] { background: #101018; color: #f5f5f5; }\n',
    );
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import type { Site } from "bloodjet";',
        "export default {",
        '  style: "style.css",',
        '  darkMode: { mode: "attribute", defaultTheme: "light" },',
        "  navigation: true,",
        "  csp: true,",
        "  visitor: null, pages: [",
        '    { path: "/", meta: { title: "Home" }, body: <main><button id="tg" type="button" data-theme-toggle><span>Theme</span></button><a id="to-about" href="/about/">About</a></main> },',
        '    { path: "/about/", meta: { title: "About" }, body: <main><h1>About</h1><button id="tg-about" type="button" data-theme-toggle>Theme</button></main> },',
        '    { path: "/plain/", meta: { title: "Plain" }, body: <main><h1>No Toggle</h1></main> },',
        '    { path: "/live/", meta: { title: "Live" }, render: () => <main><h1>Live</h1><button id="tg-live" type="button" data-theme-toggle>Theme</button></main> },',
        "  ],",
        "} satisfies Site;",
      ].join("\n"),
    );

    await publish(dir);
    const plainHtml = await Bun.file(join(dir, "dist/plain/index.html")).text();
    const homeHtml = await Bun.file(join(dir, "dist/index.html")).text();
    // A page move runs no new script, so a page without the button has the same one as the page with it.
    const themeScript = /<script>[^<]*__bloodjetTheme[^<]*<\/script>/;
    expect(themeScript.exec(plainHtml)![0]).toBe(themeScript.exec(homeHtml)![0]);

    using srv = await start(dir, 0);
    const chrome = await launchChrome({ bin: CHROMIUM_BIN! });
    const openCdp = async (wsUrl: string) => {
      const sock = new WebSocket(wsUrl);
      await new Promise<void>((res, rej) => {
        sock.onopen = () => res();
        sock.onerror = (e) => rej(e);
      });
      let seq = 0;
      const pend = new Map<number, (v: any) => void>();
      sock.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.id && pend.has(m.id)) {
          pend.get(m.id)!(m);
          pend.delete(m.id);
        }
      };
      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((res) => {
          const id = ++seq;
          pend.set(id, res);
          sock.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async (expression: string) =>
        (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
      return { sock, send, evalJs };
    };

    let tabA: Awaited<ReturnType<typeof openCdp>> | undefined;
    let tabB: Awaited<ReturnType<typeof openCdp>> | undefined;
    try {
      tabA = await openCdp(await chrome.firstPageWsUrl());
      await tabA.send("Page.enable");
      await tabA.send("Runtime.enable");
      await tabA.send("Page.addScriptToEvaluateOnNewDocument", {
        source:
          'window.__csp=[];addEventListener("securitypolicyviolation",e=>window.__csp.push(e.violatedDirective));',
      });
      const tab2 = await chrome.newTab();
      tabB = await openCdp(tab2.webSocketDebuggerUrl);
      await tabB.send("Page.enable");
      await tabB.send("Runtime.enable");
      await tabB.send("Page.navigate", { url: srv.url.href });
      await tabA.send("Page.navigate", { url: srv.url.href });
      await Bun.sleep(400);

      expect(await tabA.evalJs('document.documentElement.getAttribute("data-theme")')).toBe("light");
      expect(await tabA.evalJs('document.getElementById("tg").getAttribute("aria-pressed")')).toBe("false");
      expect(await tabA.evalJs("window.__csp")).toEqual([]);

      await tabA.evalJs('document.querySelector("#tg span").click()');
      await Bun.sleep(150);
      expect(await tabA.evalJs('document.documentElement.getAttribute("data-theme")')).toBe("dark");
      expect(await tabA.evalJs('document.getElementById("tg").getAttribute("aria-pressed")')).toBe("true");
      expect(await tabB.evalJs('document.documentElement.getAttribute("data-theme")')).toBe("dark");
      expect(await tabB.evalJs('document.getElementById("tg").getAttribute("aria-pressed")')).toBe("true");

      await tabA.send("Page.reload");
      await Bun.sleep(350);
      expect(await tabA.evalJs('document.documentElement.getAttribute("data-theme")')).toBe("dark");
      expect(await tabA.evalJs('document.getElementById("tg").getAttribute("aria-pressed")')).toBe("true");

      await tabA.evalJs('window.__navAlive=1;document.getElementById("to-about").click()');
      await Bun.sleep(450);
      expect(await tabA.evalJs("window.__navAlive")).toBe(1);
      expect(await tabA.evalJs('document.getElementById("tg-about").getAttribute("aria-pressed")')).toBe("true");
      await tabA.evalJs('document.getElementById("tg-about").click()');
      await Bun.sleep(150);
      expect(await tabA.evalJs('document.documentElement.getAttribute("data-theme")')).toBe("light");
      expect(await tabB.evalJs('document.documentElement.getAttribute("data-theme")')).toBe("light");

      await tabA.send("Page.navigate", { url: new URL("/live/", srv.url).href });
      await Bun.sleep(400);
      expect(await tabA.evalJs('document.getElementById("tg-live").getAttribute("aria-pressed")')).toBe("false");
      await tabA.evalJs('document.getElementById("tg-live").click()');
      await Bun.sleep(150);
      expect(await tabA.evalJs('document.documentElement.getAttribute("data-theme")')).toBe("dark");
      expect(await tabA.evalJs("window.__csp")).toEqual([]);
    } finally {
      tabA?.sock.close();
      tabB?.sock.close();
      await chrome.close();
    }
  }, 30000);

  test("a page move never runs a script that the headers of the next page don't allow, whatever is in it", async () => {
    if (skipIfNoChromium()) return;
    const dir = makeSiteDir("bj-theme-forged-");
    const script = "window.ran = 1; /* __bloodjetTheme */";
    writeFileSync(
      join(dir, "site.tsx"),
      `export default {
        darkMode: true,
        navigation: true,
        csp: true,
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, render: () => <a id="go" href="/note/">Note</a> },
          { path: "/note/", meta: { title: "Note" }, render: () => ({
            head: <script dangerouslySetInnerHTML={{ __html: ${JSON.stringify(script)} }} />,
            body: <h1>Note</h1>,
          }) },
        ],
      };`,
    );
    await publish(dir);
    using srv = await start(dir, 0);
    expect(await (await fetch(new URL("/note/", srv.url))).text()).toContain(script);
    const chrome = await launchChrome({ bin: CHROMIUM_BIN! });
    try {
      using tab = await openPage(chrome);
      await tab.open(srv.url.href);
      await tab.waitFor("window.__bloodjetNav");
      await tab.runSoon("document.getElementById('go').click()");
      await tab.waitFor("document.querySelector('h1')?.textContent === 'Note'");
      expect(await tab.run("window.ran")).not.toBe(1);
    } finally {
      await chrome.close();
    }
  }, 30000);

  test("bloodjet build counts public/ scripts, marks [static]/[live], and prints 'up to X B' for untied live islands", async () => {
    const pubDir = makeSiteDir("bj-pub-js-");
    mkdirSync(join(pubDir, "public"), { recursive: true });
    const pubScript = "console.log('hello');\n".repeat(25);
    const pubBytes = Buffer.byteLength(pubScript);
    writeFileSync(join(pubDir, "public/site.js"), pubScript);
    writeFileSync(
      join(pubDir, "site.tsx"),
      [
        "export default { pages: [",
        '  { path: "/", meta: { title: "Pub" }, head: <script src="/site.js" defer />, body: <main><h1>Hi</h1></main> },',
        '  { path: "/clean/", meta: { title: "Clean" }, body: <main><h1>Clean</h1></main> },',
        "] };",
      ].join("\n"),
    );

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      await publish(pubDir);
    } finally {
      console.log = origLog;
    }
    expect(logs.find((l) => l.trimStart().startsWith("/ [static]"))).toContain(`initial JS ${pubBytes} B`);
    expect(logs.find((l) => l.trimStart().startsWith("/clean/ [static]"))).toContain("initial JS 0 B");

    // Enforces maxClientBytes on public/ scripts
    writeFileSync(
      join(pubDir, "site.tsx"),
      `export default { limits: { js: ${pubBytes - 10} }, pages: [{ path: "/", meta: { title: "Big" }, head: <script src="/site.js" />, body: <main>Hi</main> }] };`,
    );
    let err = "";
    try {
      await publish(pubDir);
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    expect(err).toContain("exceeding limits.js");

    // Live page with untied island prints "initial JS up to X B" where X = known + untied islands
    const liveDir = makeSiteDir("bj-live-js-");
    writeFileSync(
      join(liveDir, "counter.tsx"),
      [
        '"use client";',
        'import { useState } from "preact/hooks";',
        "function Counter() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>{n}</button>; }",
        'export const hydrate = "load"; export default Counter;',
      ].join("\n"),
    );
    writeFileSync(
      join(liveDir, "site.tsx"),
      [
        'import Counter from "./counter";',
        "export default { visitor: null, pages: [",
        '  { path: "/", meta: { title: "Live" }, render: () => <main><h1>Live</h1><Counter /></main> },',
        '  { path: "/about/", meta: { title: "Static" }, body: <main><h1>About</h1></main> },',
        "] };",
      ].join("\n"),
    );
    const liveLogs: string[] = [];
    console.log = (...a: unknown[]) => liveLogs.push(a.join(" "));
    try {
      await publish(liveDir);
    } finally {
      console.log = origLog;
    }
    const rootLine = liveLogs.find((l) => l.trimStart().startsWith("/ [live]")) ?? "";
    const aboutLine = liveLogs.find((l) => l.trimStart().startsWith("/about/ [static]")) ?? "";
    const upToMatch = /initial JS up to (\d+) B/.exec(rootLine);
    expect(Number(upToMatch?.[1] ?? 0)).toBeGreaterThan(5000);
    expect(aboutLine).toContain("initial JS 0 B");

    // Live page with built-in <Live> and no static body also prints "initial JS up to X B" (not 0 B)
    const rtDir = makeSiteDir("bj-report-rt-");
    writeFileSync(
      join(rtDir, "site.tsx"),
      [
        `import { createRealtime, Live } from ${JSON.stringify(resolve(import.meta.dir, "../src/batteries/realtime.ts"))};`,
        "const rt = createRealtime();",
        'const ch = rt.channel("feed");',
        "export default { realtime: rt, visitor: null, pages: [",
        '  { path: "/", meta: { title: "Feed" }, render: () => <main><Live id="f" channel={ch}>boot</Live></main> },',
        '  { path: "/about/", meta: { title: "Static" }, body: <main><h1>About</h1></main> },',
        "] };",
      ].join("\n"),
    );
    const rtLogs: string[] = [];
    console.log = (...a: unknown[]) => rtLogs.push(a.join(" "));
    try {
      await publish(rtDir);
    } finally {
      console.log = origLog;
    }
    const rtRootLine = rtLogs.find((l) => l.trimStart().startsWith("/ [live]")) ?? "";
    const rtAboutLine = rtLogs.find((l) => l.trimStart().startsWith("/about/ [static]")) ?? "";
    const rtUpTo = /initial JS up to (\d+) B/.exec(rtRootLine);
    expect(Number(rtUpTo?.[1] ?? 0)).toBeGreaterThan(500);
    expect(rtAboutLine).toContain("initial JS 0 B");
  });

  test("real Chromium slow-font CLS stays 0 at phone and desktop for plain CSS @font-face", async () => {
    if (skipIfNoChromium()) return;
    const dir = makeSiteDir("bj-cls-e2e-");
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "public/hanken.woff2"), await Bun.file(HANKEN).bytes());
    writeFileSync(
      join(dir, "style.css"),
      [
        '@font-face { font-family: "Hanken"; src: url("/hanken.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }',
        ':root { --font-main: "Hanken", sans-serif; }',
        "body { margin: 0; font-family: var(--font-main); font-size: 18px; line-height: 1.5; max-width: 720px; padding: 20px; }",
        "h1 { font-size: 46px; line-height: 1.08; margin: 0 0 14px; }",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'export default { style: "style.css", pages: [{ path: "/", meta: { title: "CLS" },',
        "  body: <main><h1>Quiet houses shaped by cedar, concrete, and Pacific Northwest rain.</h1>",
        "    <p>Every project begins with site light studies and material mockups in clay and wood.</p></main>,",
        "}] };",
      ].join("\n"),
    );
    await publish(dir);

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p.endsWith(".woff2")) await Bun.sleep(400);
        const f = Bun.file(join(dir, "dist", p === "/" ? "index.html" : p.slice(1)));
        return (await f.exists()) ? new Response(f) : new Response("404", { status: 404 });
      },
    });
    const chrome = await launchChrome({ bin: CHROMIUM_BIN! });
    let ws: WebSocket | undefined;
    try {
      ws = new WebSocket(await chrome.firstPageWsUrl());
      await new Promise<void>((res, rej) => {
        ws!.onopen = () => res();
        ws!.onerror = (e) => rej(e);
      });
      let seq = 0;
      const pend = new Map<number, (v: any) => void>();
      ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.id && pend.has(m.id)) {
          pend.get(m.id)!(m);
          pend.delete(m.id);
        }
      };
      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((res) => {
          const id = ++seq;
          pend.set(id, res);
          ws!.send(JSON.stringify({ id, method, params }));
        });
      await send("Page.enable");
      await send("Runtime.enable");
      await send("Network.enable");
      await send("Network.setCacheDisabled", { cacheDisabled: true });
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source:
          'window.__cls=0;new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.__cls+=e.value}).observe({type:"layout-shift",buffered:true});',
      });
      for (const vp of [
        { width: 375, height: 812, mobile: true },
        { width: 1280, height: 800, mobile: false },
      ]) {
        await send("Emulation.setDeviceMetricsOverride", { ...vp, deviceScaleFactor: 1 });
        await send("Page.navigate", { url: srv.url.href });
        await Bun.sleep(900);
        const res = (
          await send("Runtime.evaluate", {
            expression:
              '(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return{cls:window.__cls||0,loaded:[...document.fonts].filter(f=>f.status==="loaded").map(f=>f.family)}})()',
            returnByValue: true,
            awaitPromise: true,
          })
        ).result?.result?.value as { cls: number; loaded: string[] };
        expect(res.loaded).toContain("Hanken");
        expect(res.loaded).toContain("Hanken Fallback");
        expect(res.cls).toBeLessThan(0.01);
      }
    } finally {
      ws?.close();
      await chrome.close();
      srv.stop(true);
    }
  }, 30000);
});

test("default inlineStyles budget uses compressed gzip size (<= 8 KiB gz), inlining large compressible Tailwind-like CSS", async () => {
  const dir = makeSiteDir("compressed-inline-budget");
  try {
    // ~38 KB raw but highly compressible (~3-5 KB gzip) -> must inline by default!
    const tailwindLike = Array.from(
      { length: 750 },
      (_, i) =>
        `.tw-util-${i}{display:flex;align-items:center;padding:${i % 16}px ${(i * 3) % 24}px;border-radius:8px;color:#111827}`,
    ).join("\n");
    expect(Buffer.byteLength(tailwindLike)).toBeGreaterThan(30_000);
    expect(Bun.gzipSync(tailwindLike, { level: 6 }).length).toBeLessThan(8_192);
    writeFileSync(join(dir, "app.css"), tailwindLike);
    writeFileSync(
      join(dir, "site.tsx"),
      'import type { Site } from "bloodjet";\nexport default { style: "app.css", pages: [{ path: "/", meta: { title: "TW" }, body: <main>hi</main> }] } satisfies Site;\n',
    );
    await publish(dir);
    const html = await Bun.file(join(dir, "dist/index.html")).text();
    expect(html).toContain("<style data-bloodjet-css=");
    expect(html).not.toContain('<link rel="stylesheet"');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Tailwind v4 syntax & candidate parity: plugins, tw-animate-css, arbitrary =, container queries, @supports & @property", async () => {
  // Unconditional syntax & candidate checks (run in CI even when optional Tailwind packages are absent)
  const modernCss = [
    '@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));',
    '@property --angle { syntax: "<angle>"; inherits: false; initial-value: 45deg; }',
    "@supports (backdrop-filter: blur(8px)) { .glass { backdrop-filter: blur(8px); } }",
    '@supports (selector(:has(*))) { body:has([role="dialog"][data-open]) .hide { display: none; } }',
    "@container (width >= 40rem) { .card { padding: 2rem; } }",
    "@media (width <= 48rem) { .box { padding: 1rem; } }",
    "@starting-style { .fade { opacity: 0; } }",
  ].join("\n");
  expect(() => validateCssSyntax("modern.css", modernCss)).not.toThrow();

  const cands = new Set(
    extractCandidates(
      [
        "const q = '[aria-labelledby=\"dialog:title\"]';",
        "const q2 = '[aria-label=\"Event: click\"]';",
        'const q3 = [fn("a:b")];',
        'const q4 = "md:hover:[aria-labelledby=\"dialog:title\"]";',
        "class=\"@container/card @md/card:flex @min-[500px]:grid-cols-3 [&[data-x=y]]:text-emerald-500 has-[[data-x=y]]:flex data-[state=open]:flex [mask-type:luminance] [--gap:1rem] md:hover:[--gap:2rem] bg-[url('https://example.com/a.png?k=v&m=n')]\"",
      ].join(" "),
    ),
  );
  for (const bad of ['[aria-labelledby="dialog:title"]', '[fn("a:b")]', 'md:hover:[aria-labelledby="dialog:title"]']) {
    expect(cands.has(bad)).toBe(false);
  }
  for (const ok of [
    "@container/card",
    "@md/card:flex",
    "@min-[500px]:grid-cols-3",
    "[&[data-x=y]]:text-emerald-500",
    "has-[[data-x=y]]:flex",
    "data-[state=open]:flex",
    "[mask-type:luminance]",
    "[--gap:1rem]",
    "md:hover:[--gap:2rem]",
    "bg-[url('https://example.com/a.png?k=v&m=n')]",
  ]) {
    expect(cands.has(ok)).toBe(true);
  }

  // The same with Tailwind itself and its plugins.
  const dir = makeSiteDir("bj-tw-realworld-");
  linkInstalled(dir, "tailwindcss", "tw-animate-css", "@tailwindcss/typography", "@tailwindcss/forms");

  writeFileSync(
    join(dir, "app.css"),
    [
      '@import "tailwindcss";',
      '@import "tw-animate-css";',
      '@plugin "@tailwindcss/typography";',
      '@plugin "@tailwindcss/forms";',
      modernCss,
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "site.tsx"),
    [
      "const sel = '[aria-labelledby=\"dialog:title\"]';",
      'const fn = (s: string) => s; const call = [fn("a:b")];',
      "void [sel, call];",
      "export default {",
      '  style: "app.css",',
      "  inlineStyles: false,",
      "  pages: [{",
      '    path: "/",',
      '    meta: { title: "TW Parity" },',
      '    body: <main class="@container/card @md/card:flex prose animate-in fade-in">',
      '      <p class="[&[data-x=y]]:text-emerald-500 has-[[data-x=y]]:flex data-[state=open]:flex [mask-type:luminance] [--gap:1rem]">Hi</p>',
      '      <input class="form-input" />',
      "    </main>,",
      "  }],",
      "};",
    ].join("\n"),
  );

  await publish(dir);
  const html = await Bun.file(join(dir, "dist/index.html")).text();
  const cssHref = html.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1]!;
  const css = await Bun.file(join(dir, "dist", cssHref.slice(1))).text();
  expect(css).toContain(".animate-in");
  expect(css).toContain(".prose");
  expect(css).toContain(".form-input");
  expect(css).toContain("data-x=y");
  expect(css).toContain("data-state=open");
  expect(css).toContain("container-name:card");
  expect(css).toContain("@supports");
  expect(css).toContain("@property --angle");
});

describe("Non-Latin script fallback metrics & visible-first-weight preloads", () => {
  test("bilingual EN/AR Site.fonts preloads only fonts & visible-first weights used on each page and skips unused fonts", async () => {
    const dir = makeSiteDir("bj-bilingual-fonts-");
    const hanken = await Bun.file(HANKEN).bytes();
    mkdirSync(join(dir, "fonts"), { recursive: true });
    writeFileSync(join(dir, "fonts/latin-400.woff2"), hanken);
    writeFileSync(join(dir, "fonts/latin-700.woff2"), hanken);
    writeFileSync(join(dir, "fonts/mono-400.woff2"), hanken);
    writeFileSync(join(dir, "fonts/ar-400.woff2"), await arabicFont(400));
    writeFileSync(join(dir, "fonts/ar-500.woff2"), await arabicFont(500));
    writeFileSync(join(dir, "fonts/ar-700.woff2"), await arabicFont(700));

    writeFileSync(
      join(dir, "style.css"),
      [
        "body { font-family: var(--font-sans); font-weight: 400; }",
        'html[lang="ar"] body { font-family: var(--font-ar); }',
        "h1 { font-weight: 700; }",
        "code { font-family: var(--font-mono); }",
      ].join("\n"),
    );

    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import { localFont } from "bloodjet/fonts";',
        'const sans = localFont({ family: "App Sans", src: [{ path: "./fonts/latin-400.woff2", weight: 400 }, { path: "./fonts/latin-700.woff2", weight: 700 }], variable: "--font-sans" });',
        'const mono = localFont({ family: "App Mono", src: [{ path: "./fonts/mono-400.woff2", weight: 400 }], variable: "--font-mono" });',
        `const ar = localFont({ family: "App Arabic", src: [{ path: "./fonts/ar-400.woff2", weight: 400 }, { path: "./fonts/ar-500.woff2", weight: 500 }, { path: "./fonts/ar-700.woff2", weight: 700 }], variable: "--font-ar" });`,
        "export default {",
        "  fonts: [sans, mono, ar],",
        '  style: "style.css",',
        "  pages: [",
        '    { path: "/", meta: { title: "EN", lang: "en" }, body: <main><h1>English Heading</h1><p>Body copy.</p></main> },',
        '    { path: "/ar/", meta: { title: "AR", lang: "ar", dir: "rtl" }, body: <main><h1>عنوان عربي رئيسي</h1><p>نص تعريفي باللغة العربية.</p></main> },',
        '    { path: "/docs/", meta: { title: "Docs", lang: "en" }, body: <main><h1>Docs</h1><pre><code>const x = 1;</code></pre></main> },',
        "  ],",
        "};",
      ].join("\n"),
    );

    await publish(dir);
    const enHtml = await Bun.file(join(dir, "dist/index.html")).text();
    const arHtml = await Bun.file(join(dir, "dist/ar/index.html")).text();
    const docsHtml = await Bun.file(join(dir, "dist/docs/index.html")).text();

    const preloadsOf = (html: string) =>
      [...html.matchAll(/<link rel="preload" as="font" href="([^"]+)"/g)].map((m) => m[1]!);

    const enPreloads = preloadsOf(enHtml);
    const arPreloads = preloadsOf(arHtml);
    const docsPreloads = preloadsOf(docsHtml);

    // English home: preloads App Sans, skips unused App Mono (no <code>) and skips App Arabic when real Arabic font
    expect(enPreloads.some((u) => u.includes("app-sans-"))).toBe(true);
    expect(enPreloads.some((u) => u.includes("app-mono-"))).toBe(false);
    // Docs page HAS <code> above the fold -> DOES preload App Mono!
    expect(docsPreloads.some((u) => u.includes("app-mono-"))).toBe(true);

    // With real Arabic woff2: EN skips Arabic font; AR preloads Arabic 400 + 700, skips 500 and skips all Latin fonts!
    expect(enPreloads.some((u) => u.includes("app-arabic-"))).toBe(false);
    expect(arPreloads.every((u) => u.includes("app-arabic-"))).toBe(true);
    expect(arPreloads).toHaveLength(2);
    // Arabic fallback uses Geeza Pro / Noto Sans Arabic + DejaVu Sans Alt (never Nimbus Sans!)
    expect(arHtml).toContain("local('Geeza Pro')");
    expect(arHtml).toContain("local('DejaVu Sans')");
    expect(arHtml).toContain("App Arabic Fallback Alt");
  });

  test("extractFontMetrics handles >64KB WOFF2 (Japanese) and script-calibrated fallbacks when script fonts exist", async () => {
    const { extractFontMetrics } = await import("../src/styles/fonts");

    const jpBytes = await Bun.file(
      join(installed("@fontsource/dotgothic16"), "files/dotgothic16-japanese-400-normal.woff2"),
    ).bytes();
    const jp = extractFontMetrics(jpBytes);
    expect(jp).not.toBeNull();
    expect(jp!.script).toBe("japanese");
    expect(jp!.locals).toContain("Hiragino Sans");
    expect(jp!.locals).toContain("Noto Sans CJK JP");

    const arBytes = await arabicFont(400);
    const ar = extractFontMetrics(arBytes);
    expect(ar).not.toBeNull();
    expect(ar!.script).toBe("arabic");
    expect(ar!.locals).toContain("Geeza Pro");
    expect(ar!.alt?.locals).toEqual(["DejaVu Sans"]);
    expect(Number.parseFloat(ar!.alt!.metrics.sizeAdjust)).toBeLessThan(100);
  });

  test("darkModeHead persists 'system' when defaultTheme is 'dark' and clears storage on default", async () => {
    const { darkModeHead } = await import("../src/styles/page-styles");
    const html = darkModeHead({ mode: "class", defaultTheme: "dark", storageKey: "ui-theme" });
    const m = /<script>([\s\S]+)<\/script>/.exec(html);
    expect(m).not.toBeNull();
    const store = new Map<string, string>();
    const classes = new Set<string>();
    const doc = {
      documentElement: {
        classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) },
        style: { colorScheme: "" },
      },
    };
    const win: Record<string, unknown> = {};
    const run = new Function("document", "window", "localStorage", "matchMedia", "addEventListener", m![1]!);
    run(
      doc,
      win,
      {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
      () => ({ matches: false, addEventListener: () => {} }),
      () => {},
    );
    const api = win.__bloodjetTheme as { get: () => string; set: (v: string) => void };
    expect(api.get()).toBe("dark");
    expect(classes.has("dark")).toBe(true);
    api.set("system");
    expect(store.get("ui-theme")).toBe("system");
    expect(api.get()).toBe("system");
    expect(classes.has("dark")).toBe(false);
    api.set("dark");
    expect(store.has("ui-theme")).toBe(false);
    expect(api.get()).toBe("dark");
  });

  test("auto-loads style.css beside site.tsx when Site.style is omitted across build, check, and dev; style: [] opts out", async () => {
    const dir = makeSiteDir();
    writeFileSync(join(dir, "style.css"), "body { background: rgb(12, 34, 56); }\n");
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import type { Site } from "bloodjet";',
        'export default { pages: [{ path: "/", meta: { title: "Auto", description: "Auto" }, body: <main><h1>Auto</h1></main> }] } satisfies Site;',
      ].join("\n"),
    );

    const built = await compile(dir);
    expect(await built.get("/index.html")!.text()).toContain("#0c2238");

    const { compileToTempDist } = await import("../src/check/check");
    const tmp = await compileToTempDist(dir);
    try {
      expect(await tmp.files.get("/index.html")!.text()).toContain("#0c2238");
      const rep = await auditSite(dir, { distDir: tmp.distDir, files: tmp.files });
      expect(rep.errors).toBe(0);
    } finally {
      tmp.cleanup();
    }

    const srv = await dev(dir, 0);
    try {
      const devHtml = await (await fetch(srv.url)).text();
      expect(devHtml).toContain("#0c2238");
    } finally {
      await srv.stop();
    }

    const optOutDir = makeSiteDir();
    writeFileSync(join(optOutDir, "style.css"), "body { background: rgb(99, 88, 77); }\n");
    writeFileSync(
      join(optOutDir, "site.tsx"),
      [
        'import type { Site } from "bloodjet";',
        'export default { style: [], pages: [{ path: "/", meta: { title: "None", description: "None" }, body: <main><h1>None</h1></main> }] } satisfies Site;',
      ].join("\n"),
    );
    const optOutBuilt = await compile(optOutDir);
    expect(await optOutBuilt.get("/index.html")!.text()).not.toContain("#63584d");
  });

  test("refreshDiscovered coalesces concurrent forPage calls when new pages arrive", async () => {
    const { pageSources } = await import("../src/core/internal");
    const { createPageStyles, createStyleCache } = await import("../src/styles/page-styles");
    const dir = makeSiteDir();
    mkdirSync(join(dir, "routes/a"), { recursive: true });
    mkdirSync(join(dir, "routes/b"), { recursive: true });
    writeFileSync(join(dir, "routes/a/a.module.css"), ".alpha { color: red; }\n");
    writeFileSync(join(dir, "routes/b/b.module.css"), ".beta { color: blue; }\n");
    const pageAFile = join(dir, "routes/a/page.tsx");
    const pageBFile = join(dir, "routes/b/page.tsx");
    writeFileSync(pageAFile, 'import s from "./a.module.css"; export default () => <div class={s.alpha} />;\n');
    writeFileSync(pageBFile, 'import s from "./b.module.css"; export default () => <div class={s.beta} />;\n');

    const homePage = { path: "/", body: null };
    const pageA = { path: "/a/", render: () => ({ body: null }) };
    const pageB = { path: "/b/", render: () => ({ body: null }) };
    pageSources.set(pageA as any, [pageAFile]);
    pageSources.set(pageB as any, [pageBFile]);

    const site = { pages: [homePage] } as any;
    const sc = createStyleCache();
    const ps = await createPageStyles({
      root: dir,
      srcDir: dir,
      site,
      assets: {},
      config: { publicAssetPrefix: "/_bloodjet/", localAssetPrefix: "/_bloodjet/" },
      toLocalKey: (u) => u,
      files: new Map(),
      resolveStyle: (p) => join(dir, p),
      link: async (p) => [p],
      getCache: () => sc,
    });

    // Add both routes and invoke forPage concurrently before any prior scan for them ran.
    site.pages.push(pageA, pageB);
    const [resA, resB] = await Promise.all([
      ps.forPage(pageA as any, [], "<div/>"),
      ps.forPage(pageB as any, [], "<div/>"),
    ]);
    expect(resA.order([]).some((u) => u.endsWith("a.module.css"))).toBe(true);
    expect(resB.order([]).some((u) => u.endsWith("b.module.css"))).toBe(true);
  });

  test("computeUpToSeeds scopes file-route live JS via collectReachable while keeping 'up to X' for inline Site.pages", async () => {
    const dir = makeSiteDir();
    mkdirSync(join(dir, "routes/plain"), { recursive: true });
    mkdirSync(join(dir, "routes/interactive"), { recursive: true });
    writeFileSync(
      join(dir, "widget.tsx"),
      [
        '"use client";',
        'import { useState } from "preact/hooks";',
        "export default function Widget() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>{n}</button>; }",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "routes/page.tsx"),
      'export const meta = { title: "Home", description: "Home" };\nexport default function Home() { return <main><h1>Home</h1></main>; }\n',
    );
    writeFileSync(
      join(dir, "routes/plain/page.tsx"),
      'export const live = true;\nexport const meta = { title: "Plain", description: "Plain" };\nexport default function Plain() { return <main><h1>Plain</h1></main>; }\n',
    );
    writeFileSync(
      join(dir, "routes/interactive/page.tsx"),
      'import Widget from "../../widget";\nexport const live = true;\nexport const meta = { title: "Interactive", description: "Interactive" };\nexport default function Interactive() { return <main><h1>Interactive</h1><Widget /></main>; }\n',
    );
    writeFileSync(
      join(dir, "site.tsx"),
      [
        'import type { Site } from "bloodjet";',
        'import Widget from "./widget";',
        "export default {",
        '  meta: { title: "Mixed", description: "Mixed" },',
        "  visitor: null, pages: [",
        '    { path: "/inline-live/", meta: { title: "Inline", description: "Inline" }, render: () => <main><h1>Inline</h1>{false && <Widget />}</main> },',
        "  ],",
        "} satisfies Site;",
      ].join("\n"),
    );

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    try {
      await compile(dir, { report: true });
    } finally {
      console.log = origLog;
    }
    const plainLine = logs.find((l) => l.includes("/plain/")) ?? "";
    const interactiveLine = logs.find((l) => l.includes("/interactive/")) ?? "";
    const inlineLine = logs.find((l) => l.includes("/inline-live/")) ?? "";
    expect(plainLine).toContain("initial JS 0 B");
    expect(interactiveLine).toMatch(/initial JS [1-9]\d* B/);
    expect(inlineLine).toMatch(/initial JS up to [1-9]\d* B/);
  });
});

describe("text before its font has arrived", () => {
  const isMissing = skipIfNoChromium("Bold fallback fonts") || skipIfNoBoldFont("Bold fallback fonts");

  /** Shows a line in each family, regular and bold, and compares its width with the line in the fallback font. */
  async function checkWidths(families: string[], css: string, localFonts: string, files: Record<string, string>) {
    const dir = makeSiteDir();
    mkdirSync(join(dir, "public"));
    for (const [name, path] of Object.entries(files)) await Bun.write(join(dir, "public", name), Bun.file(path));
    await Bun.write(join(dir, "style.css"), `${css} span { font-size: 40px; white-space: nowrap }`);
    await Bun.write(
      join(dir, "site.tsx"),
      `import { localFont } from "bloodjet/fonts";
      const families = ${JSON.stringify(families)}.flatMap((family) => [family, family + " Fallback"]);
      const text = (family, fontWeight) =>
        <p><span style={{ fontFamily: "'" + family + "'", fontWeight }}>How we cut our build times in half</span></p>;
      export default {
        style: "style.css",
        fonts: ${localFonts},
        pages: [{ path: "/", meta: { title: "Fonts" }, body: <main>
          {families.map((family) => <>{text(family, 400)}{text(family, 700)}</>)}
        </main> }],
      };`,
    );
    await publish(dir);
    using server = await start(dir, 0);
    const chrome = await launchChrome();
    try {
      using page = await openPage(chrome);
      await page.open(new URL("/", server.url).href);
      await page.waitFor("document.readyState === 'complete' && document.fonts.status === 'loaded'");
      const widths = await page.run<number[]>(
        `[...document.querySelectorAll("span")].map((span) => span.getBoundingClientRect().width)`,
      );
      expect(widths).toHaveLength(families.length * 4);
      for (let i = 0; i < widths.length; i += 4) {
        const [regular, bold, regularFallback, boldFallback] = widths.slice(i, i + 4);
        expect(bold! / regular!).toBeGreaterThan(1.01);
        expect(Math.abs(regularFallback! / regular! - 1)).toBeLessThan(0.008);
        expect(Math.abs(boldFallback! / bold! - 1)).toBeLessThan(0.008);
      }
    } finally {
      await chrome.close();
    }
  }

  test.skipIf(isMissing)("is as wide as with it, with one file for each weight", () =>
    checkWidths(
      ["Card", "Own"],
      `@font-face { font-family: Card; src: url("/card-Regular.ttf") format("truetype"); font-weight: 400 }
      @font-face { font-family: Card; src: url("/card-Bold.ttf") format("truetype"); font-weight: 700 }
      body { font-family: Card, sans-serif }`,
      `[localFont({ family: "Own", src: [
        { path: "./public/card-Regular.ttf", weight: "400" },
        { path: "./public/card-Bold.ttf", weight: "700" },
      ] })]`,
      { "card-Regular.ttf": BOLD_FONT.replace("Bold.ttf", "Regular.ttf"), "card-Bold.ttf": BOLD_FONT },
    ),
  );

  test.skipIf(isMissing)("is as wide as with it, with all weights in one file", () =>
    checkWidths(
      ["Whole", "Split", "Own"],
      `@font-face { font-family: Whole; src: url("/hanken.woff2") format("woff2"); font-weight: 100 900 }
      @font-face { font-family: Split; src: url("/hanken.woff2") format("woff2"); font-weight: 400 }
      @font-face { font-family: Split; src: url("/hanken.woff2") format("woff2"); font-weight: 700 }
      body { font-family: Whole, sans-serif } main { font-family: Split, sans-serif }`,
      `[localFont({ family: "Own", src: "./public/hanken.woff2", weight: "100 900" })]`,
      { "hanken.woff2": HANKEN },
    ),
  );

  /** The variable font of the example as a plain OpenType file, with some tables replaced, added or left out. */
  async function hankenWith(changes: Record<string, Uint8Array | undefined>): Promise<Uint8Array> {
    const original = readOpenTypeTables(await Bun.file(HANKEN).bytes())!;
    const all = { ...Object.fromEntries([...original].map(([name, { data }]) => [name, data])), ...changes };
    const kept = Object.entries(all).filter((entry): entry is [string, Uint8Array] => entry[1] !== undefined);
    const header = Buffer.alloc(12 + kept.length * 16);
    header.writeUInt32BE(0x00010000, 0);
    header.writeUInt16BE(kept.length, 4);
    let position = header.length;
    for (const [i, [name, data]] of kept.entries()) {
      header.write(name, 12 + i * 16, "latin1");
      header.writeUInt32BE(position, 12 + i * 16 + 8);
      header.writeUInt32BE(data.length, 12 + i * 16 + 12);
      position += data.length;
    }
    return new Uint8Array(Buffer.concat([header, ...kept.map(([, data]) => data)]));
  }

  test("is measured where the font puts a weight when it spreads its weights unevenly", async () => {
    // 650 is half of the way from 400 to 900. This table puts it at a quarter, where 525 is without the table.
    const points = [-1, -1, 0, 0, 0.5, 0.25, 1, 1];
    const avar = Buffer.alloc(10 + points.length * 2);
    avar.writeUInt16BE(1, 0);
    avar.writeUInt16BE(1, 6);
    avar.writeUInt16BE(points.length / 2, 8);
    for (const [i, point] of points.entries()) avar.writeInt16BE(point * 16384, 10 + i * 2);
    const uneven = extractFontMetrics(await hankenWith({ avar }), { weight: 650 })!;
    const even = await hankenWith({});
    expect(uneven.metrics).toEqual(extractFontMetrics(even, { weight: 525 })!.metrics);
    expect(uneven.metrics).not.toEqual(extractFontMetrics(even, { weight: 650 })!.metrics);
  });

  test("is measured at the regular weight, also when the file starts at a thin one", async () => {
    const fvar = Buffer.from(readOpenTypeTables(await Bun.file(HANKEN).bytes())!.get("fvar")!.data);
    fvar.writeInt32BE(100 * 65536, fvar.readUInt16BE(4) + 8);
    const bytes = await hankenWith({ fvar });
    const root = makeSiteDir();
    const path = join(root, "thin.ttf");
    await Bun.write(path, bytes);
    const { css } = await resolveFont(localFont({ family: "Thin", src: path, weight: "100 900" }), { root });
    const adjustAt = (weight: number) => `size-adjust:${extractFontMetrics(bytes, { weight })!.metrics.sizeAdjust}`;
    expect(css).toContain(adjustAt(400));
    expect(css).not.toContain(adjustAt(100));
  });

  test("is measured at the first weight of the file when its tables for the others are damaged", async () => {
    const bold = { weight: 700 };
    const tables = readOpenTypeTables(await Bun.file(HANKEN).bytes())!;
    const firstWeight = extractFontMetrics(await hankenWith({ HVAR: undefined }), bold)!;
    const intact = extractFontMetrics(await hankenWith({}), bold)!;
    expect([firstWeight.isAtWeight, intact.isAtWeight]).toEqual([false, true]);
    expect(intact.metrics.sizeAdjust).not.toBe(firstWeight.metrics.sizeAdjust);

    let unreadable = 0;
    for (const table of ["fvar", "HVAR"]) {
      const { data } = tables.get(table)!;
      for (let offset = 0; offset < Math.min(data.length, 150); offset++) {
        const damaged = data.with(offset, 0xff);
        const result = extractFontMetrics(await hankenWith({ [table]: damaged }), bold)!;
        const size = Number.parseFloat(result.metrics.sizeAdjust) / Number.parseFloat(firstWeight.metrics.sizeAdjust);
        expect(size).toBeGreaterThan(0.5);
        expect(size).toBeLessThan(2);
        if (result.isAtWeight) continue;
        unreadable++;
        expect(result.metrics).toEqual(firstWeight.metrics);
      }
    }
    expect(unreadable).toBeGreaterThan(10);
  });
});
