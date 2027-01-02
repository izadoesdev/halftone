import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { h } from "preact";
import { API } from "typescript/async";
import { SyntaxKind, type Node } from "typescript/ast";
import { negotiateLocale } from "../src/batteries/i18n";
import { createUploader, localStorage } from "../src/batteries/uploads";
import { contentDisposition } from "../src/batteries/uploads-storage";
import { renderMdx } from "../src/content/mdx";
import { parseFrontmatter, renderMarkdown } from "../src/content/parse";
import { buildSearchIndex, searchContent } from "../src/content/search";
import { parseErrorLocation } from "../src/core/constants";
import { sortCookies } from "../src/core/cookies";
import { sanitizeTerminalText } from "../src/core/terminal";
import { renderServer } from "../src/render/ssr";
import { negotiateAccept } from "../src/routing/negotiate";
import { htmlToMarkdown } from "../src/seo/markdown";
import { useDataFolder } from "./_data-folder";
import { scanFiles } from "./_platform";

useDataFolder();

/**
 * JavaScript does one thing at a time. If the time for a text from outside grows with the square of its length, a text of
 * 100 KB holds up every visitor for seconds. Here such a text takes at least three times the limit, any other a tenth of it.
 */
const SRC = path.resolve(import.meta.dir, "../src");

/** These only read files of the author, and what the author's tools write. */
const READS_THE_AUTHORS_FILES = ["build", "check", "cli", "dev", "images", "styles"].map((name) => `${name}/`);

/** Patterns that are slow with some texts, and why they never get one. */
const NEVER_SLOW: Record<string, string> = {
  "^[._-]+|[._-]+$": "a file name, cut to 255 letters",
  "<[^>]+>": "the HTML of a heading, in which each tag has its end",
  "^-+|-+$": "a heading in which each row of dashes was made into one",
  "(?:^|[\\s\"'(])((?:[A-Za-z]:)?[^\\s\"':]+\\.(?:[cm]?[jt]sx?|css))(?::(\\d+))?": "an error of the build",
};

/** The least of three times, so that a busy computer doesn't count. Stops as soon as one is short enough. */
function timeOf(run: () => unknown, limit: number): number {
  let least = Infinity;
  for (let round = 0; round < 3 && least > limit; round++) {
    const start = performance.now();
    run();
    least = Math.min(least, performance.now() - start);
  }
  return least;
}

/**
 * How many times as long twice the text takes: about 2 if the time grows with the length, and 4 if with its square. The
 * two are timed in turns, so a computer that is busy for a while slows both.
 */
function growthOf(run: (length: number) => unknown, length: number): number {
  let [half, whole] = [Infinity, Infinity];
  for (let round = 0; round < 3; round++) {
    half = Math.min(
      half,
      timeOf(() => run(length / 2), 0),
    );
    whole = Math.min(
      whole,
      timeOf(() => run(length), 0),
    );
  }
  return whole / half;
}

async function patternsInSource(): Promise<{ place: string; body: string; flags: string }[]> {
  const api = new API();
  const patterns: { place: string; body: string; flags: string }[] = [];
  const files = scanFiles("**/*.{ts,tsx}", { cwd: SRC }).map((file) => file.replaceAll("\\", "/"));
  await Promise.all(
    files
      .filter((file) => !READS_THE_AUTHORS_FILES.some((folder) => file.startsWith(folder)) && file !== "commands.ts")
      .map(async (file) => {
        const text = readFileSync(path.join(SRC, file), "utf8");
        const { sourceFile } = await api.createSourceFile(file, text, {});
        const visit = (node: Node): void => {
          if (node.kind === SyntaxKind.RegularExpressionLiteral) {
            const literal = (node as Node & { text: string }).text;
            const end = literal.lastIndexOf("/");
            const line = text.slice(0, text.indexOf(literal, node.pos)).split("\n").length;
            patterns.push({ place: `src/${file}:${line}`, body: literal.slice(1, end), flags: literal.slice(end + 1) });
          }
          node.forEachChild(visit);
        };
        visit(sourceFile);
      }),
  );
  await api.close();
  return patterns;
}

test("no pattern that reads text from outside takes longer than the text is long", async () => {
  const LIMIT_MS = 4;
  const patterns = await patternsInSource();
  const slow = patterns
    .filter(({ body }) => /[*+]|\{\d+,\}/.test(body) && !Object.hasOwn(NEVER_SLOW, body))
    .flatMap(({ place, body, flags }) => {
      const pattern = new RegExp(body, flags.includes("g") ? flags : `${flags}g`);
      const named = body.replace(/\\[a-zA-Z]/g, "").match(/[A-Za-z]{2,}|[^\\]/g) ?? [];
      const repeated = new Set([...named, ..."a0 \t\n-_./<\"'=:,(", "a ", "a.", "a\n"]);
      const starts = new Set(["", "a", /^[\w<`"'/]+/.exec(body)?.[0] ?? ""]);
      for (const start of starts) {
        for (const part of repeated) {
          // Short first: a pattern that is far worse than the square wouldn't come to an end with a long one.
          for (const length of [25, 400, 6000]) {
            const text = `${start}${part.repeat(length / part.length)}\u0001`;
            const time = timeOf(() => text.replace(pattern, ""), LIMIT_MS);
            if (time > LIMIT_MS) {
              const input = JSON.stringify(`${start}|${part}`);
              return [`${place} /${body}/ takes ${time.toFixed()} ms for ${length} letters of ${input}`];
            }
          }
        }
      }
      return [];
    });
  expect(slow).toEqual([]);
}, 60_000);

test("no function that reads text from outside takes longer than the text is long", () => {
  const LENGTH = 30_000;
  const LIMIT_MS = 60;
  const A = ({ children }: { children?: unknown }) => children as never;
  const parts = [
    ..."a \t\n-_./\\<>&;='\"`*[](){}#|~!:,$",
    ...[
      "a ",
      "- ",
      "a\n",
      "a\n\n",
      "`a",
      "``a`",
      "$$a",
      "{/*",
      "<A>",
      "<A a={",
      "<a ",
      "</a>",
      "<!--",
      "<p>a</p>",
      "<li>",
    ],
    ...[
      "<h2>a</h2>",
      "[a](",
      "[a](b)",
      "# a\n",
      "```\n",
      "a: ",
      "a;q=1,",
      "a=b; ",
      "at a (",
      " from",
      "&amp;",
      "eyJ",
      "sk-",
      "Bearer ",
      "password ",
      "cookie: a;",
      "-----BEGIN PRIVATE KEY-----",
    ],
  ];
  const nestedParts = [
    ["> ", ""],
    ["- ", ""],
    ["*a ", "*"],
    ["**a ", "**"],
    ["~~a ", "~~"],
    ["[", "](b)"],
    ["![", "](b)"],
    ["<b>", "</b>"],
    ["<details><summary>", "</summary></details>"],
    ["<ul><li>a", "</li></ul>"],
  ] as const;
  const documents = [{ url: "/", title: "a", headings: [], text: "a b ".repeat(5000) }];
  const entry = (text: string) => ({
    url: "/",
    data: { title: text },
    html: Bun.escapeHTML(text),
    toc: [],
    searchable: true,
  });
  const readers: Record<string, (text: string) => unknown> = {
    renderMarkdown: (text) => renderMarkdown(text),
    "renderMarkdown with math": (text) => renderMarkdown(text, { math: (tex) => Bun.escapeHTML(tex) }),
    renderMdx: (text) => renderMdx(text, { components: { A } }).html,
    "renderMdx import": (text) => renderMdx(`import a${text}`),
    "renderMdx props": (text) =>
      renderMdx(`<A a="${text.replaceAll('"', "")}" ${" ".repeat(LENGTH)}/>`, { components: { A } }),
    parseFrontmatter: (text) => parseFrontmatter(`---\na: ${text}\n---\n`),
    htmlToMarkdown: (text) => htmlToMarkdown(text),
    "htmlToMarkdown of text": (text) => htmlToMarkdown(`<ul><li>${Bun.escapeHTML(text)}</li></ul>`),
    buildSearchIndex: (text) => buildSearchIndex([entry(text)] as never),
    searchContent: (text) => searchContent(documents as never, text),
    contentDisposition: (text) => contentDisposition("attachment", text),
    sanitizeTerminalText: (text) => sanitizeTerminalText(text),
    parseErrorLocation: (text) => parseErrorLocation(text),
    negotiateAccept: (text) => negotiateAccept(text),
    negotiateLocale: (text) => negotiateLocale(text, ["en", "de-CH"], "en"),
    cookies: (text) => sortCookies(text),
    renderServer: (text) => renderServer(h("a", { title: text }, text)),
  };
  const slow = Object.entries(readers).flatMap(([name, read]) => {
    let hasRead = false;
    const texts = [
      ...parts.flatMap((part) => ["", "a"].map((start) => ({ start, part, end: "\u0001b", close: "" }))),
      ...nestedParts.map(([part, close]) => ({ start: "", part, end: "a", close })),
    ];
    for (const { start, part, end, close } of texts) {
      const readText = (length: number) => {
        const count = length / (part.length + close.length);
        try {
          read(`${start}${part.repeat(count)}${end}${close.repeat(count)}`);
          hasRead = true;
        } catch {
          // Saying no is an answer too, if it comes at once.
        }
      };
      const time = timeOf(() => readText(LENGTH), LIMIT_MS);
      if (time <= LIMIT_MS) continue;
      // On a busy computer a time alone says little.
      const growth = growthOf(readText, LENGTH);
      if (growth > 3) {
        const input = JSON.stringify(`${start}|${part}`);
        return [
          `${name} takes ${time.toFixed()} ms for ${LENGTH} letters of ${input}, ${growth.toFixed(1)} times half of them`,
        ];
      }
    }
    return hasRead ? [] : [`${name} never read a text`];
  });
  expect(slow).toEqual([]);
}, 60_000);

/** The elements that a file of the source names, so that a new one is tried too. */
async function elementsInSource(file: string): Promise<string[]> {
  const api = new API();
  const names = new Set<string>();
  const { sourceFile } = await api.createSourceFile(file, readFileSync(path.join(SRC, file), "utf8"), {});
  const visit = (node: Node): void => {
    const { text } = node as Node & { text?: string };
    if (node.kind === SyntaxKind.StringLiteral && /^[a-z][a-z1-6]*$/.test(text ?? "")) names.add(text!);
    node.forEachChild(visit);
  };
  visit(sourceFile);
  await api.close();
  return [...names];
}

const STEP_LIMIT = 5_000_000;

/**
 * Counts what a function does with text and lists, which is the same on a busy computer. Each call counts as one step,
 * and one that goes through all of a text or a list counts its length. Throws at the limit, because what doubles with
 * each level would never end.
 */
function countSteps(run: () => unknown): number {
  let steps = 0;
  const add = (count: number) => {
    steps += count;
    if (steps > STEP_LIMIT) throw new Error("Too many steps");
  };
  const passes = {
    text: ["replace", "replaceAll", "split", "trim", "matchAll", "toLowerCase", "search"],
    list: ["map", "filter", "flatMap", "some", "every", "find", "findIndex", "forEach", "join", "slice", "reduce"],
  };
  const patched: [object, PropertyKey, unknown][] = [];
  const patch = (owner: object, name: PropertyKey) => {
    const original = Reflect.get(owner, name) as (...args: unknown[]) => unknown;
    patched.push([owner, name, original]);
    Reflect.set(owner, name, function (this: { length: number }, ...args: unknown[]) {
      add(1 + this.length);
      return Reflect.apply(original, this, args);
    });
  };
  for (const name of passes.text) patch(String.prototype, name);
  for (const name of [...passes.list, Symbol.iterator]) patch(Array.prototype, name);
  try {
    run();
  } finally {
    for (const [owner, name, original] of patched) Reflect.set(owner, name, original);
  }
  return steps;
}

test("a page becomes Markdown in steps that grow with its length, whatever is inside or beside what", async () => {
  const names = await elementsInSource("seo/markdown.ts");
  expect(names).toContain("details");
  const elements = [
    ...names.map((name) => [`<${name}>`, `</${name}>`]),
    ...["table", "row", "cell"].map((role) => [`<div role="${role}">`, "</div>"]),
    ...['a href="/a"', 'a href="#a"', 'p aria-label="a"', "p data-ai-only", 'p data-ai-content="a"'].map((tag) => [
      `<${tag}>`,
      `</${tag[0]}>`,
    ]),
  ] as [string, string][];
  const nested = (open: string, close: string, count: number) => `${open.repeat(count)}a${close.repeat(count)}`;
  const slow: string[] = [];
  const compare = (
    name: string,
    limit: number,
    count: number,
    pageOf: (count: number) => Parameters<typeof htmlToMarkdown>[0],
  ) => {
    const [short, long] = [pageOf(count), pageOf(2 * count)];
    try {
      const growth = countSteps(() => htmlToMarkdown(long)) / countSteps(() => htmlToMarkdown(short));
      if (growth > limit) slow.push(`${name}: ${growth.toFixed(1)} times the steps for twice the text`);
    } catch (error) {
      slow.push(`${name}: ${error}`);
    }
  };
  for (const [open, close] of elements) {
    if (slow.length > 5) break;
    // The parser puts elements inside each other up to 256 deep, so longer than that the time has to be in step.
    compare(`${open} in itself`, 2.5, 1000, (count) => nested(open, close, count));
    compare(`${open} beside itself`, 2.5, 1000, (count) => `${open}a${close}`.repeat(count));
    compare(`${open} from elsewhere`, 2.5, 1000, (count) =>
      Array.from({ length: count }, () => ({ own: "", foreign: `${open}a${close}` })),
    );
    for (const [innerOpen, innerClose] of elements) {
      const pair = `${open}${innerOpen}`;
      compare(
        `many ${innerOpen} in ${open}`,
        2.5,
        60,
        (count) => `${open}${`${innerOpen}a${innerClose}`.repeat(count)}${close}`,
      );
      // Up to that depth a line in a list or a quote is indented again on each level, which takes 35 ms for 100 KB. What
      // is converted again on each level doubles each time, and never gets this far.
      compare(`${pair} in itself`, 9, 30, (count) => nested(pair, `${innerClose}${close}`, count));
      compare(`${pair}a in itself`, 9, 30, (count) => nested(`${pair}a`, `${innerClose}${close}`, count));
      compare(`${pair}a${innerClose} in itself`, 9, 30, (count) => nested(`${pair}a${innerClose}`, close, count));
    }
  }
  expect(slow).toEqual([]);
}, 120_000);

test("a comment in Markdown that Bun alone needs seconds for is there at once, and others look as before", () => {
  // Without the care for them, the first takes 7 seconds and each of the others more than one.
  for (const unit of ["\\```\n", "\\``", "``</\\", "_www.", "www.a.b_", "_www.a.b ", "a@b.c~"]) {
    const began = performance.now();
    renderMarkdown(unit.repeat(260_000 / unit.length), { autolinks: true });
    expect(performance.now() - began, unit).toBeLessThan(1000);
  }
  const { html } = renderMarkdown("\\```a``\n".repeat(20_000));
  expect(html).toStartWith("<p>`<code>a</code>");
  const usual = "See \\``` and `a_b` at www.example.com/a_b, or _mail_ me@example.com.\n\n";
  const one = renderMarkdown(usual, { autolinks: true }).html;
  expect(one).toContain('href="http://www.example.com/a_b"');
  expect(renderMarkdown(usual.repeat(500), { autolinks: true }).html).toBe(one.repeat(500));
}, 30_000);

test("a long file name of a visitor is dealt with at once", async () => {
  const LENGTH = 100_000;
  const { upload } = createUploader({
    storage: localStorage("files", { secret: "x".repeat(40) }),
    maxBytes: 1024,
    accept: [".txt"],
  });
  const sent = new File(["hello"], `a${"-".repeat(LENGTH)}b.txt`, { type: "text/plain" });
  const body = new FormData();
  body.append("file", sent);
  const file = (await new Request("http://a/", { method: "POST", body }).formData()).get("file") as File;
  expect(file.name.length).toBeGreaterThan(LENGTH);
  const start = performance.now();
  const saved = await upload(file);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(saved.key.length).toBeLessThan(300);
});
