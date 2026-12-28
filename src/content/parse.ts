import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { VNode } from "preact";
import { tpl } from "../core/jsx-precompile";
import { decodeEntities } from "../seo/markdown";

export type TocEntry = { depth: number; id: string; text: string };
export type ReadingTime = { words: number; minutes: number };
export type HighlightFn = (code: string, lang: string, meta?: string) => string;
export type MathFn = (tex: string, display: boolean) => string;

export type RenderMarkdownOptions = {
  allowHtml?: boolean;
  autolinks?: boolean;
  highlight?: HighlightFn;
  math?: MathFn;
  filePath?: string;
  fileDir?: string;
  contentDir?: string;
  rootDir?: string;
  allowOutsideImages?: boolean;
  lineOffset?: number;
};

export type RenderedMarkdown = {
  readonly html: string;
  toc: TocEntry[];
  readingTime: ReadingTime;
  links: string[];
  images: string[];
  render(): VNode;
};

export type SharedParseState = {
  slugs: Map<string, number>;
  toc: TocEntry[];
  links: string[];
  images: string[];
};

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

export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const IMAGE_EXT = /\.(?:png|jpe?g|webp|avif|gif|svg|ico)$/i;
// Extra named entities attackers use to obfuscate javascript:/data: schemes in URL attributes.
const URL_ENTITIES: Record<string, string> = { colon: ":", tab: "\t", newline: "\n" };

export function lineAt(text: string, index: number, offset: number): number {
  let line = offset;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

export function formatLocation(filePath?: string, line?: number): string {
  return filePath ? `${filePath}${line ? `:${line}` : ""}` : `line ${line ?? 1}`;
}

export function assertSafeObject(value: unknown, filePath?: string): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertSafeObject(item, filePath);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new FrontmatterError(`Forbidden key "${key}"${filePath ? ` in ${filePath}` : ""}`, filePath);
    }
    assertSafeObject((value as Record<string, unknown>)[key], filePath);
  }
}

export function parseFrontmatter(
  raw: string,
  filePath?: string,
): { data: Record<string, unknown>; body: string; bodyLine: number } {
  const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const text = stripped.includes("\r") ? stripped.replace(/\r\n?/g, "\n") : stripped;
  const open = /^---[ \t]*(?:\n|$)/.exec(text);
  if (!open) return { data: {}, body: text, bodyLine: 1 };

  const rest = text.slice(open[0].length);
  const close = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(rest);
  if (!close) {
    throw new FrontmatterError(`Unclosed "---"${filePath ? ` in ${filePath}:1` : ""}`, filePath, 1);
  }

  const yaml = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);
  let bodyLine = 3;
  for (let i = 0; i < yaml.length; i++) if (yaml.charCodeAt(i) === 10) bodyLine++;
  if (!yaml.trim()) return { data: {}, body, bodyLine };

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yaml);
  } catch (err) {
    const lines = yaml.split("\n");
    let line = 2;
    let hint = "Quote special characters or check YAML syntax.";
    for (let i = 0; i < lines.length; i++) {
      if (/^\t| +\t/.test(lines[i])) {
        line = i + 2;
        hint = "Replace tabs with spaces.";
        break;
      }
      try {
        Bun.YAML.parse(lines.slice(0, i + 1).join("\n"));
      } catch {
        // Expected parse error while pinpointing the first failing YAML line; outer `err` holds the message.
        line = i + 2;
        break;
      }
    }
    const where = formatLocation(filePath, line);
    const detail = err instanceof Error ? err.message : String(err);
    throw new FrontmatterError(
      `Invalid YAML in ${where}: ${detail}\n  ${line} | ${lines[line - 2] ?? ""}\n  Fix: ${hint}`,
      filePath,
      line,
    );
  }

  if (parsed == null) return { data: {}, body, bodyLine };
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FrontmatterError(`Frontmatter must be a mapping${filePath ? ` in ${filePath}` : ""}`, filePath, 2);
  }
  assertSafeObject(parsed, filePath);
  return { data: parsed as Record<string, unknown>, body, bodyLine };
}

function decodeUrlEntities(input: string): string {
  let out = input;
  for (let pass = 0; pass < 3 && out.includes("&"); pass++) {
    const next = decodeEntities(out).replace(
      /&(?:#x([0-9a-f]+)|#(\d+)|(colon|tab|newline));?/gi,
      (m, hex, dec, name) => {
        const cp = hex ? parseInt(hex, 16) : dec ? parseInt(dec, 10) : 0;
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : (URL_ENTITIES[name?.toLowerCase()] ?? m);
      },
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

function sanitizeUrl(raw: string, isImage: boolean): string | null {
  const decoded = decodeUrlEntities(raw).trim();
  const compact = decoded.replace(/[\x00-\x1f\x7f\s]+/g, "");
  if (!compact || compact.startsWith("\\")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1].toLowerCase();
  if (!scheme) return decoded;
  if (isImage) {
    return /^https?$/.test(scheme) || /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(compact)
      ? decoded
      : null;
  }
  return /^(?:https?|mailto|tel)$/.test(scheme) ? decoded : null;
}

function relInside(dir: string, target: string): string | null {
  const rel = relative(dir, target).replaceAll("\\", "/");
  return rel && !rel.startsWith("..") && !rel.startsWith("/") ? rel : null;
}

export function resolveLocalImage(
  src: string,
  opts: {
    filePath?: string;
    fileDir?: string;
    contentDir?: string;
    rootDir?: string;
    allowOutsideImages?: boolean;
    line?: number;
  },
): { url: string; local: boolean } {
  if (!opts.fileDir || !opts.rootDir || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(src)) {
    return { url: src, local: false };
  }
  const clean = src.split(/[?#]/, 1)[0];
  const where = opts.filePath ? formatLocation(opts.filePath, opts.line) : "Markdown";
  const fail = (msg: string): never => {
    throw new ContentSyntaxError(`${where}: ${msg}`, opts.filePath, opts.line);
  };
  if (!IMAGE_EXT.test(clean)) fail(`unsupported image "${src}".`);
  const abs = resolve(opts.fileDir, clean);
  const boundary = opts.allowOutsideImages ? opts.rootDir : (opts.contentDir ?? opts.rootDir);
  if (!relInside(boundary, abs)) {
    fail(`image "${src}" escapes ${opts.allowOutsideImages ? "site root" : "content folder"}.`);
  }
  const relRoot = relInside(opts.rootDir, abs) ?? fail(`image "${src}" escapes site root.`);
  if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) fail(`missing image "${src}".`);
  return { url: `./${relRoot}`, local: true };
}

export function computeReadingTime(markdown: string): ReadingTime {
  const plain = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`]*`|!?\[([^\]]*)\]\([^)]*\)/g, "$1 ");
  const cjkRe = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
  const words =
    (plain.replace(cjkRe, " ").match(/[\p{L}\p{N}]+/gu)?.length ?? 0) +
    Math.ceil((plain.match(cjkRe)?.length ?? 0) / 2);
  return { words, minutes: words ? Math.max(1, Math.ceil(words / 200)) : 0 };
}

const HOOK_RE = new RegExp(
  [
    `(^[ \\t]{0,3}(\`{3,}|~{3,})([^\\n]*)\\n[\\s\\S]*?(?:^[ \\t]{0,3}\\2[ \\t]*(?:\\n|$)|$))`,
    `((` + "`+" + `)(?:(?!\\5)[\\s\\S])*?\\5)`,
    `(\\$\\$([\\s\\S]+?)\\$\\$)`,
    `((?<![\\\\\\w$])\\$([^\\s$\`\\n](?:[^$\`\\n]*?[^\\s$\`\\n])?)\\$(?!\\d))`,
  ].join("|"),
  "gm",
);

function injectHeadingIds(html: string, state: SharedParseState): string {
  return html.replace(/<h([1-6])(\s[^>]*)?>([\s\S]*?)<\/h\1>/g, (_, depth: string, attrs = "", inner: string) => {
    const text = decodeEntities(inner.replace(/<[^>]+>/g, "")).trim();
    const idMatch = /\bid=(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    let id = idMatch ? (idMatch[1] ?? idMatch[2] ?? "") : "";
    if (!idMatch) {
      const base =
        text
          .toLowerCase()
          .normalize("NFKC")
          .replace(/\p{M}+/gu, "")
          .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
          .replace(/[\s_-]+/g, "-")
          .replace(/^-+|-+$/g, "") || "section";
      const n = state.slugs.get(base) ?? 0;
      state.slugs.set(base, n + 1);
      id = n ? `${base}-${n}` : base;
    }
    state.toc.push({ depth: Number(depth), id, text });
    return `<h${depth}${idMatch ? attrs : `${attrs} id="${Bun.escapeHTML(id)}"`}>${inner}</h${depth}>`;
  });
}

function rewriteLinksAndImages(
  html: string,
  norm: string,
  options: RenderMarkdownOptions | undefined,
  state: SharedParseState,
): string {
  return html.replace(/<(a|img)\s([^>]*?)\s*\/?>/gi, (_, rawTag: string, attrs: string) => {
    const isImg = rawTag.toLowerCase() === "img";
    const attrRe = isImg
      ? /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
      : /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
    let isLocal = false;
    const next = attrs
      .replace(attrRe, (__, dq?: string, sq?: string, bare?: string) => {
        const safe = sanitizeUrl(dq ?? sq ?? bare ?? "", isImg);
        if (!safe) return "";
        if (!isImg) {
          if (/^(?:\/|\.\.?\/|#)/.test(safe)) state.links.push(safe);
          return `href="${Bun.escapeHTML(safe)}"`;
        }
        const idx = norm.indexOf(safe);
        const resolved = resolveLocalImage(safe, {
          ...options,
          line: idx >= 0 ? lineAt(norm, idx, options?.lineOffset ?? 1) : undefined,
        });
        isLocal = resolved.local;
        state.images.push(resolved.url);
        return `src="${Bun.escapeHTML(resolved.url)}"`;
      })
      .trim();
    if (!isImg) return next ? `<a ${next}>` : "<a>";
    if (!next) return "<img/>";
    const loading = isLocal && !/\bloading=/i.test(next) ? ' loading="lazy"' : "";
    const avif = isLocal && !/\bdata-avif\b/i.test(next) ? ' data-avif=""' : "";
    return `<img ${next}${loading}${avif}/>`;
  });
}

export function renderMarkdownHtml(
  markdown: string,
  options: RenderMarkdownOptions | undefined,
  state: SharedParseState,
): string {
  const allowHtml = options?.allowHtml ?? false;
  const highlight = options?.highlight;
  const math = options?.math;
  const norm = markdown.replace(/\r\n?/g, "\n");
  const nonce = Math.random().toString(36).slice(2, 10);
  const maths: { html: string; block: boolean }[] = [];
  const metas: string[] = [];

  const source =
    (math && norm.includes("$")) || (highlight && /```|~~~/.test(norm))
      ? norm.replace(
          HOOK_RE,
          (full, fence, _f, info, codeSpan, _c, blockMath, blockTex, _i, inlineTex, off: number) => {
            if (fence) {
              if (highlight) metas.push((info ?? "").trim().replace(/^\S+\s*/, ""));
              return full;
            }
            if (codeSpan || !math) return full;
            const end = off + full.length;
            const display = Boolean(
              blockMath &&
                (off === 0 || norm[off - 1] === "\n") &&
                (end >= norm.length || /^[ \t]*\n/.test(norm.slice(end))),
            );
            const token = `BJMATH${nonce}X${maths.length}X`;
            maths.push({ html: math((blockTex ?? inlineTex).trim(), display), block: display });
            return display ? `\n\n${token}\n\n` : token;
          },
        )
      : norm;

  let html = Bun.markdown.html(source, {
    tables: true,
    strikethrough: true,
    tasklists: true,
    autolinks: options?.autolinks ?? false,
    noHtmlBlocks: !allowHtml,
    noHtmlSpans: !allowHtml,
    tagFilter: allowHtml,
  });

  if (highlight) {
    let idx = 0;
    html = html.replace(
      /<pre><code(?:\s+class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g,
      (_, lang = "", body: string) => {
        const rendered = highlight(decodeEntities(body), lang, metas[idx++]);
        if (rendered.trimStart().startsWith("<pre")) return rendered;
        const cls = lang ? ` class="language-${Bun.escapeHTML(lang)}"` : "";
        return `<pre><code${cls}>${rendered}</code></pre>`;
      },
    );
  }

  html = injectHeadingIds(html, state);
  if (allowHtml) html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  html = rewriteLinksAndImages(html, norm, options, state);

  if (maths.length) {
    html = html
      .replace(new RegExp(`<p>BJMATH${nonce}X(\\d+)X</p>`, "g"), (m, i: string) =>
        maths[Number(i)]?.block ? maths[Number(i)].html : m,
      )
      .replace(new RegExp(`BJMATH${nonce}X(\\d+)X`, "g"), (_, i: string) => maths[Number(i)]?.html ?? "");
  }

  return html;
}

export function renderMarkdown(markdown: string, options?: RenderMarkdownOptions): RenderedMarkdown {
  const state: SharedParseState = { slugs: new Map(), toc: [], links: [], images: [] };
  const html = renderMarkdownHtml(markdown, options, state);
  return {
    html,
    toc: state.toc,
    readingTime: computeReadingTime(markdown),
    links: state.links,
    images: state.images,
    render: () => tpl([html]),
  };
}
