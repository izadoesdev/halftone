import type { VNode } from "preact";
import { FORBIDDEN_KEYS } from "../core/http-body";
import { unguessable } from "../core/internal";
import { htmlTemplate, tpl } from "../core/jsx-precompile";
import { decodeEntities } from "../core/entities";
import { NO_SITE, safeHref } from "../core/redirect";
import { warnAboutPicture, warnAboutValue } from "../core/value-warning";
import type { ContentFile, EntryFiles } from "./content-files";

export type TocEntry = { depth: number; id: string; text: string };
export type ReadingTime = { words: number; minutes: number };
export type HighlightFn = (code: string, lang: string, meta?: string) => string;
export type MathFn = (tex: string, display: boolean) => string;

export type RenderMarkdownOptions = {
  allowTrustedHtml?: boolean;
  autolinks?: boolean;
  highlight?: HighlightFn;
  math?: MathFn;
  filePath?: string;
  lineOffset?: number;
  /** @internal The files beside the Markdown, for text that comes from a file. */
  files?: EntryFiles;
};

export type RenderedMarkdown = {
  readonly html: string;
  toc: TocEntry[];
  readingTime: ReadingTime;
  links: string[];
  images: string[];
  files: string[];
  render(): VNode;
};

export type SharedParseState = {
  slugs: Map<string, number>;
  toc: TocEntry[];
  links: string[];
  images: string[];
  files: string[];
};

/**
 * Each formula, and in MDX each component, has a stand-in in the Markdown, and its HTML takes that place later. That
 * works only between elements. In an attribute, in code and in a formula, the text that the author wrote goes back.
 */
export type StandIns = { pattern: RegExp; sources: readonly string[] };

const restoreSource = (text: string, standIns: StandIns | undefined, write = (source: string) => source): string =>
  standIns ? text.replace(standIns.pattern, (_, index: string) => write(standIns.sources[Number(index)]!)) : text;

class LocatedError extends Error {
  constructor(
    message: string,
    readonly filePath?: string,
    readonly line?: number,
  ) {
    super(message);
  }
}

export class FrontmatterError extends LocatedError {
  override name = "FrontmatterError";
}

export class ContentSyntaxError extends LocatedError {
  override name = "ContentSyntaxError";
}

/** Finds the lines of places that come one after the other, and reads the text once for all of them. */
export function lineCounter(text: string, firstLine: number): (index: number) => number {
  let line = firstLine;
  let counted = 0;
  return (index) => {
    for (; counted < index; counted++) if (text.charCodeAt(counted) === 10) line++;
    return line;
  };
}

export function formatLocation(filePath?: string, line?: number): string {
  return filePath ? `${filePath}${line ? `:${line}` : ""}` : `line ${line ?? 1}`;
}

const ANCHOR_STAND_IN = "\uff06";
const withoutAnchors = (text: string) => text.replaceAll("&", ANCHOR_STAND_IN);

function isSameData(left: unknown, right: unknown): boolean {
  if (typeof left === "string" && typeof right === "string") return withoutAnchors(left) === withoutAnchors(right);
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return Object.is(left, right);
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  return (
    leftEntries.length === rightEntries.length &&
    leftEntries.every(([key, value], i) => {
      const [otherKey, otherValue] = rightEntries[i]!;
      return isSameData(key, otherKey) && isSameData(value, otherValue);
    })
  );
}

/**
 * Aliases let a small file repeat one value into a huge page. Bun's parser resolves them without telling us, so we
 * parse again with every "&" replaced: ordinary text comes out the same, while an anchor turns into text or an error.
 */
function assertNoYamlAnchors(yaml: string, parsed: unknown, filePath?: string): void {
  if (!yaml.includes("&")) return;
  let isPlain = false;
  try {
    isPlain = isSameData(parsed, Bun.YAML.parse(withoutAnchors(yaml)));
  } catch {
    // An alias without its anchor does not parse.
  }
  if (isPlain) return;
  throw new FrontmatterError(
    `YAML anchors and aliases are not allowed in frontmatter${filePath ? ` in ${filePath}` : ""}`,
    filePath,
  );
}

export function assertSafeObject(value: unknown, filePath?: string, parents: readonly object[] = []): void {
  if (!value || typeof value !== "object") return;
  if (parents.includes(value)) {
    throw new FrontmatterError(`Cyclic reference not allowed${filePath ? ` in ${filePath}` : ""}`, filePath);
  }
  const path = [...parents, value];
  if (Array.isArray(value)) {
    for (const item of value) assertSafeObject(item, filePath, path);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new FrontmatterError(`Forbidden key "${key}"${filePath ? ` in ${filePath}` : ""}`, filePath);
    }
    assertSafeObject((value as Record<string, unknown>)[key], filePath, path);
  }
}

/** What nobody sees in an editor, such as a zero-width space, and the same with all kinds of spaces and line ends. */
const HIDDEN = String.raw`\p{Cf}\p{Default_Ignorable_Code_Point}`;
const UNSEEN = String.raw`[\s\p{Cc}\u2800${HIDDEN}]`;
const DASHES = `-[${HIDDEN}]*-[${HIDDEN}]*-`;
const OPENS_FILE = new RegExp(`^(${UNSEEN}*)${DASHES}${UNSEEN}*?(?:\\n|$)`, "u");
const OPENS_TEXT = /^(\uFEFF?)---[ \t]*(?:\n|$)/;
const CLOSES = new RegExp(`(?<=^|\\n)(?:${DASHES}|\\.\\.\\.)${UNSEEN}*?(?:\\n|$)`, "u");
const UNSEEN_AT_EDGE = new RegExp(`^${UNSEEN}|${UNSEEN}$`, "u");
const HIDDEN_RE = new RegExp(`[${HIDDEN}]`, "gu");
const HIDES_ENTRY = new Set(["draft", "noindex", "searchable"]);
const FOR_A_RULE = 'To start the text with a horizontal rule, write "***".';

/** The text of a file that somebody wrote. In another encoding its fields would turn into text, and a draft into a page. */
export async function readWritten(filePath: string): Promise<string> {
  const bytes = await Bun.file(filePath).bytes();
  try {
    // UTF-16 of plain English is UTF-8 too, with a zero byte beside each letter.
    if (!bytes.includes(0)) return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {}
  throw new FrontmatterError(`${filePath} isn't UTF-8 text. Save it as UTF-8 in your editor.`, filePath);
}

/**
 * Bun's parser takes the last of two fields with one name, so each is also read by itself. It starts in the column of the
 * first one, where nothing else of a file that the parser takes can start but a list or a comment.
 */
function assertNoRepeats(yaml: string, filePath: string, openLine: number): void {
  const [, indent, first] = /(?<=^|\n)( *)([^\s#])/.exec(yaml)!;
  if (first === "{") return;
  const names = new Set<string>();
  let line = openLine + 1;
  for (const field of yaml.split(new RegExp(`(?<=^|\\n)(?=${indent}(?!-\\s)[^\\s#:])`))) {
    for (const name of Object.keys(Bun.YAML.parse(field) ?? {})) {
      if (names.has(name))
        throw new FrontmatterError(
          `The field ${JSON.stringify(name)} is there twice, the second time in ${filePath}:${line}. Keep one of them.`,
          filePath,
          line,
        );
      names.add(name);
    }
    line += field.split("\n").length - 1;
  }
}

/**
 * In a file the fields start when the first line with something to see is "---", and what can't be read is an error: a
 * draft must not become text. Without `filePath` the text may be a visitor's, so there nothing may come before it.
 */
export function parseFrontmatter(
  raw: string,
  filePath?: string,
): { data: Record<string, unknown>; body: string; bodyLine: number } {
  const text = raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;
  const open = (filePath ? OPENS_FILE : OPENS_TEXT).exec(text);
  if (!open) return { data: {}, body: text.replace(/^\uFEFF/, ""), bodyLine: 1 };
  const openLine = open[1]!.split("\n").length;
  const rest = text.slice(open[0].length);
  const close = CLOSES.exec(rest);
  if (!close) {
    const where = filePath ? ` in ${filePath}:${openLine}` : "";
    throw new FrontmatterError(`Unclosed "---"${where}. ${FOR_A_RULE}`, filePath, openLine);
  }

  const yaml = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);
  const bodyLine = openLine + yaml.split("\n").length + 1;
  if (!yaml.trim()) return { data: {}, body, bodyLine };

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yaml);
  } catch (err) {
    const lines = yaml.split("\n");
    const failsUpTo = (count: number) => {
      try {
        Bun.YAML.parse(lines.slice(0, count).join("\n"));
        return false;
      } catch {
        return true;
      }
    };
    // Halves the lines until the one is left with which it starts to fail, so a long file isn't parsed once for each line.
    let good = 0;
    let bad = lines.length;
    while (bad - good > 1) {
      const middle = (good + bad) >> 1;
      if (failsUpTo(middle)) bad = middle;
      else good = middle;
    }
    const tab = lines.slice(0, bad).findIndex((text) => /^\t| \t/.test(text));
    const line = (tab === -1 ? bad - 1 : tab) + 1 + openLine;
    const hint = tab === -1 ? "Quote special characters or check YAML syntax." : "Replace tabs with spaces.";
    const where = formatLocation(filePath, line);
    const detail = err instanceof Error ? err.message : String(err);
    throw new FrontmatterError(
      `Invalid YAML in ${where}: ${detail}\n  ${line} | ${lines[line - 1 - openLine] ?? ""}\n  Fix: ${hint} ${FOR_A_RULE}`,
      filePath,
      line,
    );
  }

  const isMapping = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  if (parsed == null) return { data: {}, body, bodyLine };
  if (!isMapping) {
    throw new FrontmatterError(
      `Frontmatter must be a mapping${filePath ? ` in ${filePath}:${openLine + 1}` : ""}. ${FOR_A_RULE}`,
      filePath,
      openLine + 1,
    );
  }
  // Some languages need such a character inside a word, but these three names never do.
  const isUnclear = (key: string) =>
    UNSEEN_AT_EDGE.test(key) || (!HIDES_ENTRY.has(key) && HIDES_ENTRY.has(key.replace(HIDDEN_RE, "")));
  const unclear = filePath && Object.keys(parsed as object).find(isUnclear);
  if (unclear) {
    throw new FrontmatterError(
      `The name of the field ${JSON.stringify(unclear)} in ${filePath} has a character that nobody sees. Type it again.`,
      filePath,
    );
  }
  assertNoYamlAnchors(yaml, parsed, filePath);
  if (filePath) assertNoRepeats(yaml, filePath, openLine);
  assertSafeObject(parsed, filePath);
  return { data: parsed as Record<string, unknown>, body, bodyLine };
}

type FoundPicture = {
  url: string;
  file?: ContentFile;
  /** The text has no file of its own, so nothing is beside it. */
  isRefused?: boolean;
};

/** Runs `find`, and says for the author where in the file its error is. */
function findOrFail<T>(find: () => T, filePath: string | undefined, findLine: () => number | undefined): T {
  try {
    return find();
  } catch (error) {
    const line = findLine();
    throw new ContentSyntaxError(`${formatLocation(filePath, line)}: ${(error as Error).message}`, filePath, line);
  }
}

/**
 * What `math` or `highlight` of the site makes of a text. In a file its error stops the build. A visitor can have written any
 * other text, so there it is undefined, and the text is shown as it was written. The warning doesn't repeat the message of
 * the error, which can hold that text.
 */
function renderWith(
  hook: "math" | "highlight",
  render: () => string,
  { filePath, files }: RenderMarkdownOptions = {},
  findLine: () => number | undefined = () => undefined,
): string | undefined {
  const renderText = () => {
    const html = render();
    if (typeof html !== "string") throw new TypeError(`\`${hook}\` has to return a string, and no promise of one`);
    return html;
  };
  if (files) return findOrFail(renderText, filePath, findLine);
  try {
    return renderText();
  } catch (error) {
    const where = filePath ?? "Text for renderMarkdown()";
    const what = error instanceof Error ? error.name : typeof error;
    warnAboutValue(
      `${where}: \`${hook}\` failed with ${what}, so what it got is shown as it was written.`,
      `${hook} in ${where}`,
    );
    return undefined;
  }
}

/** Text reaches the pictures in public/, those that the code imports, and with a file of its own those beside it. */
export function findPicture(
  written: string,
  { filePath, files }: Pick<RenderMarkdownOptions, "filePath" | "files">,
  findLine: () => number | undefined,
): FoundPicture {
  // A browser leaves out blanks and control codes around an address, and tabs and line breaks anywhere in it.
  const src = written.replace(/^[\s\x00-\x1f]+|[\t\n\r]+/g, "").trim();
  if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(src)) return { url: src };
  if (files) {
    const file = findOrFail(() => files.picture(src), filePath, findLine);
    return { url: file.address, file };
  }
  warnAboutPicture(filePath ?? "Text for renderMarkdown()", src);
  return { url: src, isRefused: true };
}

export function computeReadingTime(markdown: string): ReadingTime {
  // A link's text and address stop at the next bracket. Reading on would start over at each of a visitor's thousand "[".
  const plain = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`]*`|!?\[([^[\]]*)\]\([^()]*\)/g, "$1 ");
  const cjkRe = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
  const words =
    (plain.replace(cjkRe, " ").match(/[\p{L}\p{N}]+/gu)?.length ?? 0) +
    Math.ceil((plain.match(cjkRe)?.length ?? 0) / 2);
  return { words, minutes: words ? Math.max(1, Math.ceil(words / 200)) : 0 };
}

/**
 * Code as CommonMark reads it. Code between backticks ends with as many of them as it starts with. The first letter that
 * isn't part of the mark is always looked for at once. Else a long row of them is read again for each one in it.
 */
export const CODE_PATTERNS = [
  "(?<fence>^[ \\t]{0,3}(?<mark>`{3,}(?=[^`\\n]*\\n)|~{3,}(?!~))(?<info>[^\\n]*)\\n[^]*?(?:^[ \\t]{0,3}\\k<mark>[ \\t]*(?:\\n|$)|(?![^])))",
  "(?<codeSpan>(?<!`)(?<ticks>`+)(?!`)[^]*?(?<!`)\\k<ticks>(?!`))",
];

// What starts first counts, as with backticks: a dollar sign in an attribute or a comment starts no formula.
const TAG_OR_COMMENT_PATTERNS = [
  "<!--[^]*?(?:-->|(?![^]))",
  `<[A-Za-z][\\w-]*(?:\\s+[^\\s"'<>/=$\`]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?)*\\s*/?>`,
];
// Nor does a formula end in one, because that would leave the rest of the attribute or comment as HTML of the page.
const START_OF_HTML = "=\\s*[\"']|<!--";

const CODE_OR_MATH_RE = new RegExp(
  [
    ...CODE_PATTERNS,
    ...TAG_OR_COMMENT_PATTERNS,
    `(?<blockMath>\\$\\$(?<blockTex>(?:(?!${START_OF_HTML})[^])+?)\\$\\$)`,
    `(?<![\\\\\\w$])\\$(?![^$\\n]*?(?:${START_OF_HTML}))(?<inlineTex>[^\\s$\`\\n](?:[^$\`\\n]*?[^\\s$\`\\n])?)\\$(?!\\d)`,
  ].join("|"),
  "gm",
);

type Formula = { html: string; isBlock: boolean; tex: string; source: string };

type CodeBlocks = { highlight: HighlightFn; metas: readonly string[]; metaMark: RegExp };

type Rewrite = {
  options: RenderMarkdownOptions | undefined;
  state: SharedParseState;
  norm: string;
  /** Starts each of our marks. Nobody can guess it, so no text has one. */
  mark: string;
  formulas: readonly Formula[];
  code?: CodeBlocks;
  standIns?: StandIns;
};

function headingId(text: string, slugs: Map<string, number>): string {
  const base =
    text
      .toLowerCase()
      .normalize("NFKC")
      .replace(/\p{M}+/gu, "")
      .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
      .replace(/[\s_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "section";
  const n = slugs.get(base) ?? 0;
  slugs.set(base, n + 1);
  return n ? `${base}-${n}` : base;
}

function isAllowedMarkdownUrl(raw: string, kind: "link" | "image"): boolean {
  const address = decodeEntities(raw);
  // An entity that was written twice and a component are only text here. Whoever reads them once more gets an address.
  if (/^[^/?#]*[&<]/.test(address)) return false;
  const url = safeHref(address, NO_SITE);
  return url !== null && (kind === "link" || url.startsWith("http"));
}

/** Checks the addresses of links and pictures, and points those of files to where the site has them. */
function rewriteAddresses(rewriter: HTMLRewriter, { options = {}, state, norm }: Rewrite): void {
  const { allowTrustedHtml, files, filePath, lineOffset = 1 } = options;
  const lineOf = (address: string) => {
    const index = norm.indexOf(address);
    return index >= 0 ? lineCounter(norm, lineOffset)(index) : undefined;
  };
  rewriter.on("a", {
    element(el) {
      const raw = el.getAttribute("href");
      if (raw === null) return;
      const href = decodeEntities(raw);
      const isRelative = !/^(?:[a-z][a-z0-9+.-]*:|[/#?])/i.test(href);
      const file =
        files &&
        isRelative &&
        findOrFail(
          () => files.download(href),
          filePath,
          () => lineOf(href),
        );
      if (file) {
        state.files.push(file.address);
        const fragment = /#.*$/s.exec(href)?.[0] ?? "";
        el.setAttribute("href", Bun.escapeHTML(file.address + fragment));
      } else if (!allowTrustedHtml && !isAllowedMarkdownUrl(raw, "link")) {
        el.removeAttribute("href");
        const where = filePath ?? "Text for renderMarkdown()";
        warnAboutValue(
          `${where}: "${href}" isn't an address for a link, so only its text is shown.`,
          `link in ${where}`,
        );
      } else if (/^(?:\/|\.\.?\/|#)/.test(raw)) state.links.push(raw);
    },
  });
  rewriter.on("img", {
    element(el) {
      const raw = el.getAttribute("src");
      if (raw === null) return;
      const src = decodeEntities(raw);
      const { url, file, isRefused } = findPicture(src, options, () => lineOf(src));
      if (isRefused || (!allowTrustedHtml && !file && !isAllowedMarkdownUrl(raw, "image"))) {
        el.removeAttribute("src");
        return;
      }
      state.images.push(url);
      if (!file) return;
      el.setAttribute("src", Bun.escapeHTML(url));
      // Kept from the start, so that the page doesn't jump while the image loads, also where only this HTML is shown.
      if (file.width && !el.hasAttribute("width") && !el.hasAttribute("height")) {
        el.setAttribute("width", String(file.width));
        el.setAttribute("height", String(file.height));
      }
      if (!el.hasAttribute("loading")) el.setAttribute("loading", "lazy");
      if (!el.hasAttribute("data-avif")) el.setAttribute("data-avif", "");
    },
  });
}

/** Only the site itself may show agents something else than visitors, never a text, whether it writes HTML or a component. */
export const isForAgents = (attribute: string) => /^data-ai-/i.test(attribute);

/**
 * Lists the headings, and gives each an id unless it has its own. The id comes from the text, and that follows only
 * after the tag, so the tag gets a mark until then. Returns the ids in their order.
 */
function rewriteHeadings(rewriter: HTMLRewriter, { state, mark }: Rewrite, readText: (html: string) => string) {
  const ids: string[] = [];
  // As in a browser, a heading ends where the next one starts, so one that nobody closed can't take in what follows.
  let open: { text: string } | undefined;
  rewriter.on("h1, h2, h3, h4, h5, h6", {
    element(el) {
      const { tagName } = el;
      const ownId = el.getAttribute("id");
      const heading = { text: "" };
      open = heading;
      const index = ids.push("") - 1;
      if (ownId === null) el.setAttribute("id", `${mark}H${index}X`);
      el.onEndTag((end) => {
        if (open !== heading) return;
        open = undefined;
        // An element around it can end first, and then this is the end of that element.
        if (end.name !== tagName) return;
        const text = readText(heading.text);
        const id = ownId === null ? headingId(text, state.slugs) : decodeEntities(ownId);
        state.toc.push({ depth: Number(tagName[1]), id, text });
        ids[index] = ` id="${Bun.escapeHTML(id)}"`;
      });
    },
    text(chunk) {
      if (open) open.text += chunk.text;
    },
  });
  return ids;
}

/** Without a pattern: every text has a mark of its own, and making a pattern for each took longer than using it. */
function writeHeadingIds(html: string, mark: string, ids: readonly string[]): string {
  const [start, ...rest] = html.split(` id="${mark}H`);
  return start + rest.map((piece) => ids[Number.parseInt(piece, 10)]! + piece.slice(piece.indexOf('"') + 1)).join("");
}

/** Calls `read` with each whole text. The rewriter gives a long one in pieces. */
function wholeTexts(read: (text: string) => void) {
  let text = "";
  return (chunk: HTMLRewriterTypes.Text) => {
    text += chunk.text;
    if (!chunk.lastInTextNode) return;
    read(text);
    text = "";
  };
}

function highlightCode(
  { highlight, metas, metaMark }: CodeBlocks,
  text: string,
  info: string,
  options: RenderMarkdownOptions | undefined,
): string {
  const [rawLang, index] = info.split(metaMark) as [string, string?];
  const lang = decodeEntities(rawLang);
  const rendered =
    renderWith("highlight", () => highlight(decodeEntities(text), lang, metas[Number(index)]), options) ?? text;
  if (rendered.trimStart().startsWith("<pre")) return rendered;
  const cls = lang ? ` class="language-${Bun.escapeHTML(lang)}"` : "";
  return `<pre><code${cls}>${rendered}</code></pre>`;
}

/**
 * The one pass over the HTML that Bun made of the Markdown. What is known only further on has a mark in the meantime,
 * and the marks are replaced at the end. Only the parser says where a mark stands: the HTML of a formula in a tag or in
 * code would end that.
 */
function rewriteHtml(html: string, rewrite: Rewrite): string {
  const { mark, formulas, code, standIns } = rewrite;
  // Every page has a mark of its own, so none can use the patterns of another. Most pages need only the one for headings.
  const formulaMark = formulas.length ? new RegExp(`${mark}F(\\d+)X`, "g") : undefined;
  const writeFormulas = (text: string, as: "tex" | "source") =>
    formulaMark ? text.replace(formulaMark, (_, index: string) => Bun.escapeHTML(formulas[Number(index)]![as])) : text;
  /** What the author wrote, for where a formula and a component are only text. */
  const restore = (text: string) => restoreSource(writeFormulas(text, "source"), standIns, Bun.escapeHTML);
  const inText = new Set<string>();
  const inCode = new Set<string>();
  const rewriter = new HTMLRewriter();
  const hasStandIns = formulas.length > 0 || standIns !== undefined;
  // Few files have an attribute for agents, so the others skip the work.
  if (hasStandIns || /data-ai-/i.test(html)) {
    rewriter.on("*", {
      element(el) {
        const attributes = [...el.attributes];
        // Of two attributes with one name only the first counts in a browser, and only that one can be changed here.
        const values = new Map(attributes.toReversed());
        const hasTwoOfOne = values.size < attributes.length;
        if (hasTwoOfOne) for (const [name] of attributes) el.removeAttribute(name);
        for (const [name, value] of values) {
          const restored = restore(value);
          if (isForAgents(name)) el.removeAttribute(name);
          else if (hasTwoOfOne || restored !== value) el.setAttribute(name, restored);
        }
      },
    });
  }
  rewriteAddresses(rewriter, rewrite);
  const ids = rewriteHeadings(rewriter, rewrite, (text) => {
    const withFormulas = writeFormulas(text, "tex");
    const written = code ? withFormulas.replace(code.metaMark, "") : withFormulas;
    // Of a component only the words count, but in code its tag is what the author shows.
    const named = standIns
      ? written.replace(standIns.pattern, (found) => (inCode.has(found) ? restore : restoreSource)(found, standIns))
      : written;
    return decodeEntities(named.replace(/<[^<>]+>/g, "")).trim();
  });
  if (code) {
    rewriter.on("pre", {
      element(el) {
        el.before(`${mark}P`);
        el.onEndTag((end) => {
          if (end.name === "pre") end.after(`${mark}P`);
        });
      },
    });
  }
  const hasBlockFormula = formulas.some((formula) => formula.isBlock);
  if (hasBlockFormula) rewriter.on("p", { element: (el) => void el.before(`${mark}B`) });
  const findMarks = (places: Set<string>) =>
    wholeTexts((text) => {
      if (formulaMark) for (const [found] of text.matchAll(formulaMark)) places.add(found);
      if (standIns) for (const [found] of text.matchAll(standIns.pattern)) places.add(found);
    });
  if (hasStandIns) rewriter.on("code", { text: findMarks(inCode) }).onDocument({ text: findMarks(inText) });

  const rewritten = rewriter.transform(html);
  if (!code && !hasStandIns) return writeHeadingIds(rewritten, mark, ids);

  const marks = [` id="${mark}H(?<heading>\\d+)X"`];
  if (code) marks.push(`${mark}P<pre><code(?: class="language-(?<info>[^"]*)")?>(?<text>[^<]*)</code></pre>${mark}P`);
  if (hasBlockFormula) marks.push(`${mark}B<p>(?<block>${mark}F\\d+X)</p>`);
  if (code || formulaMark) marks.push(`${mark}(?:[FM]\\d+X|[BP])`);
  const formulaAt = (found: string) => {
    if (inCode.has(found)) return restore(found);
    return inText.has(found) ? formulas[Number(found.slice(mark.length + 1, -1))]!.html : "";
  };
  const isBlock = (found: string) => formulas[Number(found.slice(mark.length + 1, -1))]!.isBlock;
  const finished = rewritten.replace(new RegExp(marks.join("|"), "g"), (found, ...args) => {
    const { info = "", text, heading, block } = args.at(-1) as Record<string, string | undefined>;
    // A fence that was none, such as three backticks inside HTML, leaves its mark in the text.
    if (text !== undefined)
      return highlightCode(code!, restore(text.replace(code!.metaMark, "")), info, rewrite.options);
    if (heading) return ids[Number(heading)]!;
    if (block) return isBlock(block) && !inCode.has(block) ? formulaAt(block) : `<p>${formulaAt(block)}</p>`;
    return formulaAt(found);
  });
  return inCode.size && standIns
    ? finished.replace(standIns.pattern, (found) => (inCode.has(found) ? restore(found) : found))
    : finished;
}

/** More looks at the text than any page needs. All of them together take about a tenth of a second. */
const MANY_LOOKS = 20_000_000;
const countOf = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/**
 * Bun looks through the text again for each escaped backtick before others, and through every `_`, `*` and `~` for each address
 * that it may link. A visitor could hold up the server with a text of nothing else, so that text is written in another way,
 * or keeps its addresses as text.
 */
function forBun(text: string, autolinks: boolean): { text: string; autolinks: boolean } {
  const escapes = /(?<!\\)((?:\\\\)*)\\`(?=`)/g;
  // Nearly no text has one, and the pattern takes as long as half of the rendering.
  const isSlow = text.includes("\\``") && countOf(text, escapes) * text.length > MANY_LOOKS * 10;
  const mayLink = autolinks && countOf(text, /www\.|:\/\/|@/gi) * countOf(text, /[_*~]/g) <= MANY_LOOKS;
  return { text: isSlow ? text.replace(escapes, "$1&#96;") : text, autolinks: mayLink };
}

export function renderMarkdownHtml(
  markdown: string,
  options: RenderMarkdownOptions | undefined,
  state: SharedParseState,
  standIns?: StandIns,
): string {
  if (options && "allowHtml" in options && (options as { allowHtml?: unknown }).allowHtml !== undefined) {
    throw new Error(
      "Option `allowHtml` is not supported: use `allowTrustedHtml: true` for trusted repo files, or put the rendered HTML through DOMPurify.",
    );
  }
  const { allowTrustedHtml = false, highlight, math } = options ?? {};
  const norm = markdown.replace(/\r\n?/g, "\n");
  const mark = `BJ${unguessable()}`;
  const formulas: Formula[] = [];
  const metas: string[] = [];
  const lineAt = lineCounter(norm, options?.lineOffset ?? 1);

  const source =
    (math && norm.includes("$")) || (highlight && /```|~~~/.test(norm))
      ? norm.replace(CODE_OR_MATH_RE, (full, ...args) => {
          const [at, , groups] = args.slice(-3) as [number, string, Record<string, string | undefined>];
          const { fence, info = "", codeSpan, blockMath, blockTex, inlineTex } = groups;
          if (fence) {
            if (!highlight) return full;
            // Bun keeps only the first word, so that word says which block of the HTML this is.
            const [firstWord] = /^\s*\S*/.exec(info)!;
            const wordEnd = full.indexOf("\n") - info.length + firstWord.length;
            const metaMark = `${mark}M${metas.push(info.slice(firstWord.length).trim()) - 1}X`;
            return full.slice(0, wordEnd) + metaMark + full.slice(wordEnd);
          }
          const written = blockTex ?? inlineTex;
          if (codeSpan || !math || written === undefined) return full;
          const end = at + full.length;
          const isBlock = Boolean(
            blockMath &&
              (at === 0 || norm[at - 1] === "\n") &&
              (end >= norm.length || /^[ \t]*\n/.test(norm.slice(end))),
          );
          const tex = restoreSource(written.trim(), standIns);
          const source = restoreSource(full, standIns);
          const html = renderWith(
            "math",
            () => math(tex, isBlock),
            options,
            () => lineAt(at),
          );
          const isDrawn = html !== undefined;
          const formula = { html: isDrawn ? html : Bun.escapeHTML(source), isBlock: isDrawn && isBlock, tex, source };
          const token = `${mark}F${formulas.push(formula) - 1}X`;
          return isBlock ? `\n\n${token}\n\n` : token;
        })
      : norm;

  const { text, autolinks } = forBun(source, options?.autolinks ?? false);
  const html = Bun.markdown.html(text, {
    tables: true,
    strikethrough: true,
    tasklists: true,
    autolinks,
    noHtmlBlocks: !allowTrustedHtml,
    noHtmlSpans: !allowTrustedHtml,
  });
  const code = highlight && { highlight, metas, metaMark: new RegExp(`${mark}M(\\d+)X`, "g") };
  return rewriteHtml(html, { options, state, norm, mark, formulas, code, standIns });
}

export function renderMarkdown(markdown: string, options?: RenderMarkdownOptions): RenderedMarkdown {
  const state: SharedParseState = { slugs: new Map(), toc: [], links: [], images: [], files: [] };
  const html = renderMarkdownHtml(markdown, options, state);
  let readingTime: ReadingTime | undefined;
  return {
    html,
    toc: state.toc,
    // Counted for who shows it. Few pages do.
    get readingTime() {
      return (readingTime ??= computeReadingTime(markdown));
    },
    links: state.links,
    images: state.images,
    files: state.files,
    render: () => tpl(htmlTemplate([html])),
  };
}
