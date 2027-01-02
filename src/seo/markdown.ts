import { decodeEntities } from "../core/entities";
import {
  CLOSE_BRACKET,
  CODE_START,
  escapeMarkdown,
  finishLine,
  markText,
  OPEN_BRACKET,
  readText,
} from "./markdown-text";
import { safeMarkdownUrl } from "./markdown-url";
export { decodeEntities, escapeMarkdown };

const MAX_DEPTH = 256;
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const RAW = new Set(["script", "style", "textarea", "title", "noscript", "template", "xmp", "iframe", "svg", "math"]);
const OPAQUE = new Set(["script", "style", "noscript", "template", "svg", "iframe", "math", "head"]);
const DROP = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "canvas",
  "nav",
  "head",
  "object",
  "embed",
  "audio",
  "video",
  "dialog",
]);
const BLOCK = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);
type TextNode = { kind: "text"; text: string };
type ElemNode = {
  kind: "elem";
  tag: string;
  attrs: Record<string, string>;
  children: DomNode[];
  isForeign: boolean;
};
type DomNode = TextNode | ElemNode;

const RAW_ENDS = new Map(Array.from(RAW, (tag) => [tag, new RegExp(`</${tag}\\s*>`, "gi")]));

/** Where the end tag of an element that has only text starts and ends. */
function findRawEnd(html: string, tag: string, from: number): [number, number] | null {
  const pattern = RAW_ENDS.get(tag)!;
  pattern.lastIndex = from;
  const found = pattern.exec(html);
  return found && [found.index, pattern.lastIndex];
}

/** Behind the comment at `lt`. A browser also ends one at `--!>`, and takes `<!-->` and `<!--->` for empty ones. */
function commentEnd(html: string, lt: number): number {
  for (let at = lt + 2; at !== -1; at = html.indexOf("--", at + 1)) {
    if (html[at + 2] === ">") return at + 3;
    if (at >= lt + 4 && html.startsWith("!>", at + 2)) return at + 4;
  }
  return html.length;
}

const EMPTY_ATTRS: Record<string, string> = Object.freeze(Object.create(null));
const isWsCode = (c: number) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 160;
const isLetterCode = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
/** A tag of the head that says nothing to agents, in the one form that Bloodjet and Preact write. */
const HEAD_TAG = /<(meta|link|script|style)(?:\s+[^\s"'<>=/]+(?:="[^"]*")?)*\s*(\/?)>/y;
const isTagCode = (c: number) => isLetterCode(c) || (c >= 48 && c <= 57) || c === 58 || c === 45;
/** A name and its value, in double quotes, in single ones or in none. A quote that nobody closed goes on to the end. */
const ATTRIBUTE =
  /([^=/>\t-\r \u00a0]*)[\t-\r \u00a0]*(?:=[\t-\r \u00a0]*(?:"([^"]*)"?|'([^']*)'?|([^>\t-\r \u00a0]*)))?/y;

const decode = (text: string) => readText(decodeEntities(text));

/** A piece of a page in its order: HTML of the site, or HTML that it got from somewhere, such as a comment. */
export type HtmlSection = { own: string; foreign: string };
const asSections = (html: string | readonly HtmlSection[]) =>
  typeof html === "string" ? [{ own: html, foreign: "" }] : html;

/** Stands in for foreign HTML, with its number and ";" behind it. Nothing that comes in keeps this character. */
const HOLE = "\ufdef";
const HOLES = /\ufdef(\d+);/g;
/** Attributes that show agents something else than visitors. Only the site itself may. */
const FOR_AGENTS = "data-ai-";

/**
 * Parses each piece of foreign HTML by itself, so that it can't end an element of the site, whatever tags it has.
 * `step` returns whether everything is parsed.
 */
function createHtmlParser(sections: readonly HtmlSection[]) {
  const pieces: string[] = [];
  let own = "";
  for (const section of sections) {
    own += readText(section.own);
    if (section.foreign) own += `${HOLE}${pieces.push(readText(section.foreign)) - 1};`;
  }
  const holes: { parent: ElemNode; node: ElemNode; piece: number }[] = [];
  let tree = createTreeParser(own, false, pieces, holes);
  let hole: (typeof holes)[number] | undefined;
  const parents = new Set<ElemNode>();
  const { root } = tree;
  const step = (maxOps: number): boolean => {
    if (!tree.step(maxOps)) return false;
    if (hole) {
      hole.node.children = tree.root.children;
      parents.add(hole.parent);
    }
    hole = holes.pop();
    if (hole) {
      tree = createTreeParser(pieces[hole.piece]!, true, pieces, holes);
      return false;
    }
    // Once for all pieces of a parent, which can have thousands.
    for (const parent of parents) {
      parent.children = parent.children.flatMap((c) => (c.kind === "elem" && c.tag === "#foreign" ? c.children : [c]));
    }
    return true;
  };
  return { root, step };
}

function createTreeParser(
  html: string,
  isForeign: boolean,
  pieces: readonly string[],
  holes: { parent: ElemNode; node: ElemNode; piece: number }[],
) {
  const createNode = (tag: string, attrs = EMPTY_ATTRS): ElemNode => ({
    kind: "elem",
    tag,
    attrs,
    children: [],
    isForeign,
  });
  const root = createNode("#root");
  const stack: ElemNode[] = [root];
  const len = html.length;
  let i = 0;

  const pushText = (raw: string) => {
    const parent = stack[stack.length - 1]!;
    let from = 0;
    for (let start = raw.indexOf(HOLE); start !== -1; start = raw.indexOf(HOLE, from)) {
      const end = raw.indexOf(";", start);
      pushPlainText(parent, raw.slice(from, start));
      const node = createNode("#foreign");
      parent.children.push(node);
      holes.push({ parent, node, piece: Number(raw.slice(start + 1, end)) });
      from = end + 1;
    }
    pushPlainText(parent, raw.slice(from));
  };

  const pushPlainText = (parent: ElemNode, raw: string) => {
    if (!raw) return;
    const decoded = decode(raw);
    const ch = parent.children;
    const prev = ch.length ? ch[ch.length - 1] : undefined;
    if (prev?.kind === "text") prev.text += decoded;
    else ch.push({ kind: "text", text: decoded });
  };

  const closeTag = (tag: string) => {
    for (let k = stack.length - 1; k >= 1; k--) {
      if (stack[k]!.tag === tag) {
        stack.length = k;
        return;
      }
    }
  };

  /** Not a head inside something else, such as code that shows it. A part of the page can't tell where it is. */
  const isInPageHead = () => {
    if (isForeign) return false;
    const [, first, second] = stack;
    return stack.length === 2
      ? first!.tag === "head"
      : stack.length === 3 && first!.tag === "html" && second!.tag === "head";
  };

  function step(maxOps: number): boolean {
    let ops = 0;
    while (i < len) {
      if (++ops > maxOps) return false;
      const lt = html.indexOf("<", i);
      if (lt === -1) {
        pushText(html.slice(i));
        i = len;
        break;
      }
      if (lt > i) pushText(html.slice(i, lt));

      const nextCh = html.charCodeAt(lt + 1);
      if (nextCh === 33 && html.startsWith("<!--", lt)) {
        i = commentEnd(html, lt);
        continue;
      }
      if (nextCh === 33 || nextCh === 63) {
        const end = html.indexOf(">", lt + 2);
        i = end === -1 ? len : end + 1;
        continue;
      }
      if (nextCh === 47) {
        const gt = html.indexOf(">", lt + 2);
        const pos = gt === -1 ? len : gt + 1;
        const name = html
          .slice(lt + 2, gt === -1 ? len : gt)
          .trim()
          .toLowerCase();
        if (name) closeTag(name);
        i = pos;
        continue;
      }

      if (!isLetterCode(nextCh)) {
        pushText("<");
        i = lt + 1;
        continue;
      }
      if (isInPageHead()) {
        // Of the head only the title counts, and most of a small page is head.
        HEAD_TAG.lastIndex = lt;
        const found = HEAD_TAG.exec(html);
        if (found) {
          const [, name, isClosed] = found;
          i = HEAD_TAG.lastIndex;
          if (RAW.has(name!) && !isClosed) i = findRawEnd(html, name!, i)?.[1] ?? len;
          continue;
        }
      }
      let j = lt + 2;
      while (j < len && isTagCode(html.charCodeAt(j))) j++;

      const tag = html.slice(lt + 1, j).toLowerCase();
      let attrs: Record<string, string> = EMPTY_ATTRS;
      let selfClose = false;

      if (j < len && html.charCodeAt(j) === 62) {
        j++;
      } else {
        while (j < len) {
          while (j < len && isWsCode(html.charCodeAt(j))) j++;
          if (j >= len) break;
          const c = html.charCodeAt(j);
          if (c === 62) {
            j++;
            break;
          }
          if (c === 47) {
            if (html.charCodeAt(j + 1) === 62) {
              selfClose = true;
              j += 2;
              break;
            }
            // Stray slash inside an open tag (e.g. "<div /a>"): skip it so j always advances.
            j++;
            continue;
          }

          ATTRIBUTE.lastIndex = j;
          const [, name, inDouble, inSingle, bare] = ATTRIBUTE.exec(html)!;
          j = ATTRIBUTE.lastIndex;
          const attrName = name!.toLowerCase();
          if (attrName && !(isForeign && attrName.startsWith(FOR_AGENTS))) {
            if (attrs === EMPTY_ATTRS) attrs = Object.create(null);
            if (!(attrName in attrs)) attrs[attrName] = decode(inDouble ?? inSingle ?? bare ?? "");
          }
        }
      }

      const top = stack[stack.length - 1]!.tag;
      if (top === "p" && BLOCK.has(tag)) closeTag("p");
      else if ((tag === "li" && top === "li") || (tag === "option" && top === "option")) closeTag(tag);
      else if ((tag === "dt" || tag === "dd") && (top === "dt" || top === "dd")) closeTag(top);
      else if (tag === "tr" && (top === "td" || top === "th" || top === "tr")) closeTag("tr");
      else if ((tag === "td" || tag === "th") && (top === "td" || top === "th")) closeTag(top);

      const node = createNode(tag, attrs);
      stack[stack.length - 1]!.children.push(node);

      if (RAW.has(tag) && !selfClose) {
        const closed = findRawEnd(html, tag, j);
        if (closed) {
          const [closeStart, closeEnd] = closed;
          const inner = html.slice(j, closeStart).replace(HOLES, (_, piece) => pieces[piece]!);
          if (inner) {
            node.children.push({
              kind: "text",
              text: tag === "title" || tag === "textarea" ? decode(inner) : inner,
            });
          }
          i = closeEnd;
        } else {
          i = len;
        }
        continue;
      }

      if (!VOID.has(tag) && !selfClose && stack.length < MAX_DEPTH) stack.push(node);
      i = j;
    }

    return true;
  }

  return { root, step };
}

function parseHtml(sections: readonly HtmlSection[]): ElemNode {
  const parser = createHtmlParser(sections);
  while (!parser.step(Infinity));
  return parser.root;
}

export type HtmlToMarkdownOptions = {
  origin?: string;
  pagePath?: string;
  title?: string | false;
  frontmatter?: boolean;
  description?: string;
  canonicalUrl?: string;
};

const findFirst = (r: ElemNode, fn: (e: ElemNode) => boolean): ElemNode | undefined => {
  for (const c of r.children) {
    if (c.kind !== "elem") continue;
    if (fn(c)) return c;
    const hit = findFirst(c, fn);
    if (hit) return hit;
  }
};
const collectAll = (
  root: ElemNode,
  match: (e: ElemNode) => boolean,
  stop?: (e: ElemNode) => boolean,
  out: ElemNode[] = [],
): ElemNode[] => {
  for (const child of root.children) {
    if (child.kind !== "elem") continue;
    if (match(child)) out.push(child);
    else if (!stop || !stop(child)) collectAll(child, match, stop, out);
  }
  return out;
};
const rawText = (n: DomNode): string => (n.kind === "text" ? n.text : n.children.map(rawText).join(""));
const visibleText = (n: DomNode): string => {
  if (n.kind === "text") return n.text;
  if (OPAQUE.has(n.tag) || "data-ai-ignore" in n.attrs || n.attrs["aria-hidden"] === "true") {
    return n.tag === "svg" && n.attrs["aria-label"] ? n.attrs["aria-label"] : "";
  }
  let out = "";
  let last = " ";
  for (const c of n.children) {
    const p = visibleText(c);
    if (!p) continue;
    out += /\s/.test(last) || /^\s/.test(p) ? p : " " + p;
    last = p.at(-1)!;
  }
  return out || (n.attrs["aria-label"] ?? "");
};

const WS_COLLAPSE_RE = /[^\S ]|  /;
const ws = (s: string) => (WS_COLLAPSE_RE.test(s) ? s.replace(/\s+/g, " ") : s);
const oneLine = (s: string) => (s.includes("\n") ? s.replace(/(?<!\s)\s*\n\s*/g, " ") : s).trim();
const isHeadingAnchor = (n: DomNode) =>
  n.kind === "elem" && n.tag === "a" && !!n.attrs.href?.startsWith("#") && /^[\s#¶§🔗]*$/u.test(rawText(n));
const LIST = /^(?:ul|ol|menu)$/;
const ITEM_BLOCK = /^(?:ul|ol|menu|pre|blockquote|table|p|h[1-6])$/;
const INLINE_WRAPPER = /^(?:a|button|code|span|strong|b|em|i)$/;
const hasItemBlock = (e: ElemNode): boolean =>
  e.children.some((c) => c.kind === "elem" && !isDropped(c) && (ITEM_BLOCK.test(c.tag) || hasItemBlock(c)));
const isDropped = (e: ElemNode) =>
  "data-ai-ignore" in e.attrs ||
  ("data-ai-only" in e.attrs
    ? OPAQUE.has(e.tag)
    : DROP.has(e.tag) || "hidden" in e.attrs || e.attrs["aria-hidden"] === "true");

function codeSpan(text: string): string {
  let max = 0;
  for (const m of text.matchAll(/`+/g)) if (m[0].length > max) max = m[0].length;
  const f = "`".repeat(max + 1);
  const pad =
    text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && text.trim())
      ? " "
      : "";
  return `${f}${pad}${text}${pad}${f}`;
}

function formatTableRow(r: string[], cols: number): string {
  let line = "| ";
  for (let c = 0; c < cols; c++) {
    if (c > 0) line += " | ";
    let cell = r[c] ?? "";
    if (cell.includes("|")) cell = cell.replaceAll("|", "\\|");
    line += cell;
  }
  return line + " |";
}

function formatTable(rows: string[][]): string {
  let cols = 0;
  for (let i = 0; i < rows.length; i++) if (rows[i]!.length > cols) cols = rows[i]!.length;
  if (!cols) return "";
  const sep = "| " + "--- | ".repeat(cols - 1) + "--- |";
  const out = new Array<string>(rows.length + 1);
  out[0] = formatTableRow(rows[0]!, cols);
  out[1] = sep;
  for (let i = 1; i < rows.length; i++) out[i + 1] = formatTableRow(rows[i]!, cols);
  return out.join("\n");
}

const NO_SPACE_AFTER = new RegExp(`[\\s([{–—${OPEN_BRACKET}-]$`);
const NO_SPACE_BEFORE = new RegExp(`^[\\s.,;:!?)\\]}–—${CLOSE_BRACKET}-]`);

export function htmlToMarkdown(html: string | readonly HtmlSection[], options: HtmlToMarkdownOptions = {}): string {
  return renderDocument(parseHtml(asSections(html)), options);
}

const ASYNC_MD_MIN_CHARS = 32_768;
const ASYNC_MD_SLICE_MS = 1.5;
const yieldMacrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export async function htmlToMarkdownAsync(
  html: string | readonly HtmlSection[],
  options: HtmlToMarkdownOptions = {},
): Promise<string> {
  const sections = asSections(html);
  const length = sections.reduce((sum, { own, foreign }) => sum + own.length + foreign.length, 0);
  if (length < ASYNC_MD_MIN_CHARS) return htmlToMarkdown(sections, options);
  const parser = createHtmlParser(sections);
  let deadline = performance.now() + ASYNC_MD_SLICE_MS;
  while (!parser.step(1024)) {
    if (performance.now() >= deadline) {
      await yieldMacrotask();
      deadline = performance.now() + ASYNC_MD_SLICE_MS;
    }
  }
  if (performance.now() >= deadline) await yieldMacrotask();
  return renderDocumentAsync(parser.root, options);
}

function createDocumentRenderer(doc: ElemNode, options: HtmlToMarkdownOptions = {}) {
  const { origin, pagePath = "/" } = options;
  const findOwn = (tag: string) => findFirst(doc, (e) => e.tag === tag && !e.isForeign);
  const root = findOwn("main") ?? findOwn("article") ?? findOwn("body") ?? doc;
  const docTitle = findOwn("title");
  const docH1 = findOwn("h1");
  const rootHasH1 = !!findFirst(root, (e) => e.tag === "h1" && !isDropped(e));

  // A label of somebody else never names a field of the site.
  const labelKey = (e: ElemNode, id: string) => `${e.isForeign} ${id}`;
  const labelsById = new Map<string, string>();
  for (const l of collectAll(root, (e) => e.tag === "label" && !!e.attrs.for)) {
    const t = ws(visibleText(l)).trim();
    if (t) labelsById.set(labelKey(l, l.attrs.for), t);
  }

  // Only the last character of the line counts. Searching all of it for each piece takes seconds for a long paragraph.
  const joinInline = (out: string, piece: string) =>
    !piece
      ? out
      : out && !NO_SPACE_AFTER.test(out.slice(-1)) && !NO_SPACE_BEFORE.test(piece)
        ? out + " " + piece
        : out + piece;

  let isInCell = false;
  // In a table, "|" in code needs a backslash. With one of its own before that, the cell would end there.
  const renderCode = (code: string, inLink: boolean) =>
    isInCell && code.includes("\\|") ? markText(code, inLink) : CODE_START + codeSpan(code);

  /** Text in the result is still marked: every line of it has to go through `finishLine`. */
  function renderInline(nodes: DomNode[], inLink = false): string {
    let out = "";
    for (const n of nodes) {
      if (n.kind === "text") {
        out += markText(n.text, inLink);
        continue;
      }
      if ("data-ai-content" in n.attrs) {
        out = joinInline(out, markText(n.attrs["data-ai-content"], inLink));
        continue;
      }
      if (isDropped(n)) continue;
      let piece = "";
      switch (n.tag) {
        case "svg":
          piece = markText(n.attrs["aria-label"] ?? "", inLink);
          break;
        case "br":
          out += "\n";
          continue;
        case "code":
        case "pre":
        case "kbd":
        case "samp": {
          const t = ws(rawText(n)).trim();
          if (t) piece = renderCode(t, inLink);
          break;
        }
        case "strong":
        case "b": {
          const t = renderInline(n.children, inLink).trim();
          if (t) piece = `**${t}**`;
          break;
        }
        case "em":
        case "i": {
          const t = renderInline(n.children, inLink).trim();
          if (t) piece = `_${t}_`;
          break;
        }
        case "del":
        case "s":
        case "strike": {
          const t = renderInline(n.children, inLink).trim();
          if (t) piece = `~~${t}~~`;
          break;
        }
        case "img": {
          const alt = ws(n.attrs.alt ?? "").trim();
          if (alt) {
            const src = safeMarkdownUrl(n.attrs.src ?? "", origin, pagePath, true);
            piece = src ? `![${markText(alt, true)}](${src})` : markText(alt, inLink);
          }
          break;
        }
        case "picture": {
          const img = findFirst(n, (e) => e.tag === "img");
          if (img) piece = renderInline([img], inLink).trim();
          break;
        }
        case "a": {
          const text = renderInline(n.children, true).trim() || markText(n.attrs["aria-label"] ?? "", true).trim();
          if (text) {
            const href = safeMarkdownUrl(n.attrs.href ?? "", origin, pagePath);
            piece = href ? `[${text}](${href})` : text;
          }
          break;
        }
        case "button":
          if ("data-ai-only" in n.attrs) piece = renderInline(n.children, inLink).trim();
          break;
        case "math": {
          const formula = /<annotation encoding="application\/x-tex">([^<]+)/.exec(rawText(n))?.[1];
          if (formula) piece = renderCode(ws(decode(formula)).trim(), inLink);
          break;
        }
        case "input":
          // The state of an item in a list of tasks.
          if (n.attrs.type === "checkbox" && "disabled" in n.attrs) piece = "checked" in n.attrs ? "[x] " : "[ ] ";
          break;
        case "select":
        case "textarea":
          break;
        default:
          piece = renderInline(n.children, inLink);
      }
      if (piece) out = joinInline(out, piece);
    }
    return out;
  }

  const renderText = (nodes: DomNode[]) => finishLine(renderInline(nodes).trim());
  const renderCell = (nodes: DomNode[]) => {
    isInCell = true;
    const cell = finishLine(oneLine(renderInline(nodes)), "inline");
    isInCell = false;
    return cell;
  };

  function renderForm(form: ElemNode): string {
    const method = /^(?:post|dialog)$/i.test(form.attrs.method ?? "") ? form.attrs.method!.toUpperCase() : "GET";
    const action = form.attrs.action ? safeMarkdownUrl(form.attrs.action, origin, pagePath) : null;
    const fields: string[] = [];
    let submitLabel: string | undefined;
    const walk = (el: ElemNode, encLabel?: string) => {
      if ("data-ai-ignore" in el.attrs) return;
      if (el.tag === "label") {
        const lbl = ws(
          el.children
            .map((c) =>
              c.kind === "text" ? c.text : /^(input|select|textarea|button)$/.test(c.tag) ? "" : visibleText(c),
            )
            .join(" "),
        ).trim();
        for (const c of el.children) if (c.kind === "elem") walk(c, lbl || encLabel);
        return;
      }
      if (el.tag === "input" || el.tag === "textarea" || el.tag === "select") {
        const type = el.tag === "input" ? (el.attrs.type ?? "text").toLowerCase() : el.tag;
        if (type === "hidden") return;
        if (type === "submit") {
          submitLabel = ws(el.attrs.value ?? "").trim() || "Submit";
          return;
        }
        const name = el.attrs.name ?? el.attrs.id ?? "";
        const label = ws(
          encLabel ||
            (el.attrs.id && labelsById.get(labelKey(el, el.attrs.id))) ||
            el.attrs["aria-label"] ||
            el.attrs.placeholder ||
            name ||
            type,
        ).trim();
        const meta = [name && codeSpan(ws(name)), markText(type), "required" in el.attrs && "required"]
          .filter(Boolean)
          .join(", ");
        const opts =
          el.tag === "select"
            ? collectAll(el, (c) => c.tag === "option")
                .map((o) => markText(rawText(o)).trim())
                .filter(Boolean)
            : [];
        const field = `**${markText(label)}**${meta ? ` (${meta})` : ""}${opts.length ? `: ${opts.join(", ")}` : ""}`;
        fields.push(`- ${finishLine(field, "inline")}`);
        return;
      }
      if (el.tag === "button" && (el.attrs.type ?? "submit").toLowerCase() === "submit") {
        const txt = ws(visibleText(el)).trim();
        if (txt) submitLabel = txt;
        return;
      }
      for (const c of el.children) if (c.kind === "elem") walk(c, encLabel);
    };
    walk(form);
    if (!fields.length) return "";
    if (submitLabel) fields.push(`- Submit: ${finishLine(`**${markText(submitLabel)}**`, "inline")}`);
    return `Form (${method}${action ? ` ${codeSpan(action)}` : ""}):\n${fields.join("\n")}`;
  }

  function renderList(el: ElemNode): string {
    const items: string[] = [];
    let num = parseInt(el.attrs.start ?? "1", 10) || 1;
    for (const item of el.children) {
      if (item.kind !== "elem" || item.tag !== "li" || isDropped(item)) continue;
      const marker = el.tag === "ol" ? `${num++}. ` : "- ";
      const text = renderItem(item);
      if (text) items.push(marker + text.replace(/\n(?=[^\n])/g, "\n" + " ".repeat(marker.length)));
    }
    return items.join("\n");
  }

  function renderItem(li: ElemNode): string {
    let out = "";
    let buf: DomNode[] = [];
    let endsWithHeading = false;
    const push = (text: string, tight: boolean) => {
      if (!text) return;
      out += (out && (tight || endsWithHeading ? "\n" : "\n\n")) + text;
      endsWithHeading = /^#{1,6} /.test(text.slice(text.lastIndexOf("\n") + 1));
    };
    const flush = () => {
      push(renderText(buf), false);
      buf = [];
    };
    const walk = (nodes: DomNode[]) => {
      for (const n of nodes) {
        if (n.kind === "elem" && isDropped(n)) continue;
        if (n.kind === "elem" && ITEM_BLOCK.test(n.tag)) {
          flush();
          const block = renderBlock(n);
          // Right after text, a list with numbers has to start at 1 to be a list.
          push(block, LIST.test(n.tag) && !/^(?!1\.)\d/.test(block));
        } else if (n.kind === "elem" && !INLINE_WRAPPER.test(n.tag) && hasItemBlock(n)) {
          flush();
          walk(n.children);
          flush();
        } else buf.push(n);
      }
    };
    walk(li.children);
    flush();
    return out;
  }

  function renderDl(dl: ElemNode): string {
    const groups: { t: string[]; d: string[] }[] = [];
    let cur: { t: string[]; d: string[] } | null = null;
    const walk = (nodes: DomNode[]) => {
      for (const n of nodes) {
        if (n.kind !== "elem" || isDropped(n)) continue;
        if (n.tag === "div") {
          walk(n.children);
          continue;
        }
        if (n.tag === "dt") {
          const t = oneLine(renderInline(n.children));
          if (t) {
            if (!cur || cur.d.length) groups.push((cur = { t: [t], d: [] }));
            else cur.t.push(t);
          }
        } else if (n.tag === "dd") {
          const d = oneLine(renderInline(n.children));
          if (d) {
            if (!cur) groups.push((cur = { t: [], d: [d] }));
            else cur.d.push(d);
          }
        }
      }
    };
    walk(dl.children);
    return groups
      .map((g) => {
        const terms = g.t.length ? `**${g.t.join(", ")}**` : "";
        return `- ${finishLine([terms, g.d.join("; ")].filter(Boolean).join(": "))}`;
      })
      .join("\n");
  }

  function renderTable(table: ElemNode): string {
    const rows: string[][] = [];
    const walk = (n: ElemNode) => {
      for (const c of n.children) {
        if (c.kind !== "elem" || isDropped(c) || c.tag === "table") continue;
        if (c.tag === "tr") {
          const cells: string[] = [];
          for (const x of c.children) {
            if (x.kind === "elem" && (x.tag === "th" || x.tag === "td") && !isDropped(x)) {
              cells.push(renderCell(x.children));
            }
          }
          if (cells.length) rows.push(cells);
        } else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") walk(c);
      }
    };
    walk(table);
    return formatTable(rows);
  }

  const wrapsBlock = (e: ElemNode): boolean =>
    e.tag !== "a" && e.children.some((c) => c.kind === "elem" && !isDropped(c) && (BLOCK.has(c.tag) || wrapsBlock(c)));
  const isCardLink = (a: ElemNode) => a.children.some((c) => c.kind === "elem" && BLOCK.has(c.tag));

  function renderBlock(el: ElemNode): string {
    if ("data-ai-content" in el.attrs) return escapeMarkdown(el.attrs["data-ai-content"]);
    if (isDropped(el)) return "";
    if (el.tag !== "table" && (el.attrs.role === "table" || el.attrs.role === "grid")) {
      const isAriaTable = (c: ElemNode) => c.attrs.role === "table" || c.attrs.role === "grid";
      const rows = collectAll(el, (c) => c.attrs.role === "row", isAriaTable)
        .map((r) =>
          collectAll(r, (c) => /^(cell|gridcell|columnheader|rowheader)$/.test(c.attrs.role ?? ""), isAriaTable).map(
            (c) => renderCell(c.children),
          ),
        )
        .filter((r) => r.length);
      return formatTable(rows);
    }
    switch (el.tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        // A heading that links to itself repeats its own name; keep the text only.
        const nodes = el.children
          .filter((n) => !isHeadingAnchor(n))
          .flatMap((n) => (n.kind === "elem" && n.tag === "a" && n.attrs.href?.startsWith("#") ? n.children : [n]));
        const t =
          finishLine(oneLine(renderInline(nodes)), "heading") ||
          escapeMarkdown(el.attrs["aria-label"] ?? "", "heading");
        return t ? `${"#".repeat(Number(el.tag[1]))} ${t}` : "";
      }
      case "p":
        return renderText(el.children);
      case "hr":
        // "---" is the border between two pages in llms-full.txt.
        return "***";
      case "pre": {
        const codeEl = el.children.find((c): c is ElemNode => c.kind === "elem" && c.tag === "code") ?? el;
        const named = codeEl.attrs["data-language"] ?? el.attrs["data-language"];
        const lang =
          (named === undefined
            ? /\b(?:language|lang)-([\w+#.-]+)/.exec(codeEl.attrs.class ?? el.attrs.class ?? "")
            : /^([\w+#.-]+)$/.exec(named))?.[1] ?? "";
        let code = rawText(codeEl);
        if (!code.includes("\n")) {
          const lines = collectAll(
            codeEl,
            (c) => "data-line" in c.attrs || (c.attrs.class ?? "").split(/\s+/).includes("line") || c.tag === "div",
          );
          if (lines.length > 1) code = lines.map(rawText).join("\n");
        }
        code = code.replace(/^\n/, "").replace(/\n$/, "");
        let max = 2;
        for (const m of code.matchAll(/`+/g)) if (m[0].length > max) max = m[0].length;
        const f = "`".repeat(max + 1);
        return `${f}${lang}\n${code}\n${f}`;
      }
      case "blockquote": {
        const inner = renderBlocks(el.children);
        return inner
          ? inner
              .split("\n")
              .map((l) => (l ? `> ${l}` : ">"))
              .join("\n")
          : "";
      }
      case "aside": {
        const lbl = el.attrs["aria-label"]?.trim(),
          inner = renderBlocks(el.children);
        if (!lbl) return inner;
        const label = finishLine(`**${markText(lbl)}**`);
        const body = inner.startsWith(label) ? inner : `${label}\n\n${inner}`;
        return body
          .split("\n")
          .map((l) => (l ? `> ${l}` : ">"))
          .join("\n");
      }
      case "ul":
      case "ol":
      case "menu":
        return renderList(el);
      case "dl":
        return renderDl(el);
      case "table":
        return renderTable(el);
      case "form":
        return renderForm(el);
      case "details": {
        const at = el.children.findIndex((c) => c.kind === "elem" && c.tag === "summary");
        if (at === -1) return renderBlocks(el.children);
        const before = renderBlocks(el.children.slice(0, at));
        const after = renderBlocks(el.children.slice(at + 1));
        if (!before && !after) return "";
        return [before, renderBlock(el.children[at] as ElemNode), after].filter(Boolean).join("\n\n");
      }
      case "summary": {
        if (wrapsBlock(el)) return renderBlocks(el.children);
        const t = renderInline(el.children).trim();
        return t ? finishLine(`**${t}**`) : "";
      }
      case "figcaption": {
        const t = renderInline(el.children).trim();
        return t ? finishLine(t.includes("_") ? `*${t}*` : `_${t}_`) : "";
      }
      case "a": {
        if (!isCardLink(el)) return renderText([el]);
        const href = safeMarkdownUrl(el.attrs.href ?? "", origin, pagePath);
        const h = findFirst(el, (c) => /^h[1-6]$/.test(c.tag));
        if (h) {
          const ht = oneLine(renderInline(h.children, true));
          const rest = el.children
            .filter((c) => c !== h)
            .map((c) => (c.kind === "text" ? escapeMarkdown(c.text) : renderBlock(c)))
            .filter(Boolean);
          const head = `${"#".repeat(Number(h.tag[1]))} ${finishLine(href ? `[${ht}](${href})` : ht, "heading")}`;
          return rest.length ? `${head}\n\n${rest.join("\n\n")}` : head;
        }
        const t = oneLine(renderInline(el.children, true));
        return t ? finishLine(href ? `[${t}](${href})` : t) : "";
      }
      case "button":
        return "data-ai-only" in el.attrs ? renderText(el.children) : "";
      default:
        return renderBlocks(el.children);
    }
  }

  function renderBlocks(nodes: DomNode[]): string {
    const out: string[] = [];
    let buf: DomNode[] = [];
    const flush = () => {
      if (buf.length) {
        const t = renderText(buf);
        buf = [];
        if (t) out.push(t);
      }
    };
    for (const n of nodes) {
      if (n.kind === "text") {
        if (n.text.trim() || buf.length) buf.push(n);
        continue;
      }
      if ("data-ai-content" in n.attrs) {
        flush();
        const c = escapeMarkdown(n.attrs["data-ai-content"]);
        if (c) out.push(c);
        continue;
      }
      if (isDropped(n)) continue;
      if (
        BLOCK.has(n.tag) ||
        n.attrs.role === "table" ||
        n.attrs.role === "grid" ||
        (n.tag === "a" && isCardLink(n)) ||
        wrapsBlock(n)
      ) {
        flush();
        const b = renderBlock(n);
        if (b) out.push(b);
      } else buf.push(n);
    }
    flush();
    return out.join("\n\n");
  }

  function finishMd(rawMd: string): string {
    let md = rawMd.replace(/\n{3,}/g, "\n\n").trim();
    if (!rootHasH1 && options.title !== false) {
      const fb =
        (typeof options.title === "string" && options.title.trim()) ||
        (docH1 ? ws(visibleText(docH1)).trim() : "") ||
        (docTitle ? ws(rawText(docTitle)).trim() : "");
      if (fb) md = `# ${escapeMarkdown(fb, "heading")}${md && `\n\n${md}`}`;
    }
    if (options.frontmatter) {
      const fm = ["---"];
      const t =
        (typeof options.title === "string" && options.title.trim()) || (docTitle ? ws(rawText(docTitle)).trim() : "");
      if (t) fm.push(`title: ${JSON.stringify(t)}`);
      if (options.description) fm.push(`description: ${JSON.stringify(options.description)}`);
      if (options.canonicalUrl) fm.push(`url: ${JSON.stringify(options.canonicalUrl)}`);
      fm.push("---");
      md = fm.join("\n") + "\n\n" + md;
    }
    return md ? md + "\n" : "";
  }

  async function renderAsync(): Promise<string> {
    let deadline = performance.now() + ASYNC_MD_SLICE_MS;
    const maybeYield = async () => {
      if (performance.now() >= deadline) {
        await yieldMacrotask();
        deadline = performance.now() + ASYNC_MD_SLICE_MS;
      }
    };
    const renderTableAsync = async (table: ElemNode): Promise<string> => {
      const trs: ElemNode[] = [];
      const collect = (n: ElemNode) => {
        for (const c of n.children) {
          if (c.kind !== "elem" || isDropped(c) || c.tag === "table") continue;
          if (c.tag === "tr") trs.push(c);
          else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") collect(c);
        }
      };
      collect(table);
      const rows: string[][] = [];
      let cols = 0;
      for (let i = 0; i < trs.length; i++) {
        const cells: string[] = [];
        for (const x of trs[i]!.children) {
          if (x.kind === "elem" && (x.tag === "th" || x.tag === "td") && !isDropped(x)) {
            cells.push(renderCell(x.children));
          }
        }
        if (cells.length) {
          rows.push(cells);
          if (cells.length > cols) cols = cells.length;
        }
        if ((i & 255) === 255) await maybeYield();
      }
      if (!cols) return "";
      const out = new Array<string>(rows.length + 1);
      out[0] = formatTableRow(rows[0]!, cols);
      out[1] = "| " + "--- | ".repeat(cols - 1) + "--- |";
      for (let i = 1; i < rows.length; i++) {
        out[i + 1] = formatTableRow(rows[i]!, cols);
        if ((i & 511) === 511) await maybeYield();
      }
      return out.join("\n");
    };
    const renderListAsync = async (el: ElemNode): Promise<string> => {
      const items: string[] = [];
      let num = parseInt(el.attrs.start ?? "1", 10) || 1;
      for (let i = 0; i < el.children.length; i++) {
        const item = el.children[i]!;
        if (item.kind !== "elem" || item.tag !== "li" || isDropped(item)) continue;
        const marker = el.tag === "ol" ? `${num++}. ` : "- ";
        const text = renderItem(item);
        if (text) items.push(marker + text.replace(/\n(?=[^\n])/g, "\n" + " ".repeat(marker.length)));
        if ((i & 127) === 127) await maybeYield();
      }
      return items.join("\n");
    };
    const renderBlocksAsync = async (nodes: DomNode[]): Promise<string> => {
      const out: string[] = [];
      let buf: DomNode[] = [];
      const flush = () => {
        if (buf.length) {
          const t = renderText(buf);
          buf = [];
          if (t) out.push(t);
        }
      };
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i]!;
        if (n.kind === "text") {
          if (n.text.trim() || buf.length) buf.push(n);
          continue;
        }
        if ("data-ai-content" in n.attrs) {
          flush();
          const c = escapeMarkdown(n.attrs["data-ai-content"]);
          if (c) out.push(c);
          continue;
        }
        if (isDropped(n)) continue;
        if (
          BLOCK.has(n.tag) ||
          n.attrs.role === "table" ||
          n.attrs.role === "grid" ||
          (n.tag === "a" && isCardLink(n)) ||
          wrapsBlock(n)
        ) {
          flush();
          let b: string;
          if (n.tag === "table") b = await renderTableAsync(n);
          else if (n.tag === "ul" || n.tag === "ol" || n.tag === "menu") b = await renderListAsync(n);
          else if (
            (n.tag === "div" || n.tag === "section" || n.tag === "article" || n.tag === "main") &&
            n.attrs.role !== "table" &&
            n.attrs.role !== "grid"
          ) {
            b = await renderBlocksAsync(n.children);
          } else {
            b = renderBlock(n);
          }
          if (b) out.push(b);
          if ((i & 63) === 63) await maybeYield();
        } else buf.push(n);
      }
      flush();
      return out.join("\n\n");
    };
    return finishMd(await renderBlocksAsync(root.children));
  }

  return {
    renderSync: () => finishMd(renderBlocks(root.children)),
    renderAsync,
  };
}

function renderDocument(doc: ElemNode, options: HtmlToMarkdownOptions = {}): string {
  return createDocumentRenderer(doc, options).renderSync();
}

function renderDocumentAsync(doc: ElemNode, options: HtmlToMarkdownOptions = {}): Promise<string> {
  return createDocumentRenderer(doc, options).renderAsync();
}

export const estimateTokens = (md: string): number => Math.ceil(md.length / 4);
