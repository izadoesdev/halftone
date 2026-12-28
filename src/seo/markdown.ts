/** Zero-dependency HTML -> Markdown converter with data-ai-* controls, HTML-safe text escaping, tables, code, lists, dl, forms, and islands. */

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
  "math",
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
const ENT: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  hellip: "\u2026",
  middot: "\u00b7",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  bull: "\u2022",
  rarr: "\u2192",
  larr: "\u2190",
  times: "\u00d7",
  divide: "\u00f7",
  minus: "\u2212",
  plusmn: "\u00b1",
};

type TextNode = { kind: "text"; text: string };
type ElemNode = {
  kind: "elem";
  tag: string;
  attrs: Record<string, string>;
  children: DomNode[];
  start: number;
  end: number;
};
type DomNode = TextNode | ElemNode;

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]+));/g, (m, h, d, n) => {
    const cp = h ? parseInt(h, 16) : d ? parseInt(d, 10) : 0;
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : (ENT[n] ?? m);
  });
}

function findRawCloseTag(lowerHtml: string, tag: string, from: number): [number, number] | null {
  const needle = "</" + tag;
  let pos = from;
  while (pos < lowerHtml.length) {
    const idx = lowerHtml.indexOf(needle, pos);
    if (idx === -1) return null;
    let end = idx + needle.length;
    while (end < lowerHtml.length && /\s/.test(lowerHtml[end])) end++;
    if (lowerHtml[end] === ">") return [idx, end + 1];
    pos = idx + needle.length;
  }
  return null;
}

function parseHtml(html: string): ElemNode {
  const root: ElemNode = {
    kind: "elem",
    tag: "#root",
    attrs: Object.create(null),
    children: [],
    start: 0,
    end: html.length,
  };
  const stack: ElemNode[] = [root];
  const len = html.length;
  let lowerHtml: string | null = null;
  let i = 0;

  const pushText = (raw: string) => {
    if (!raw) return;
    const parent = stack[stack.length - 1];
    const decoded = decodeEntities(raw);
    const prev = parent.children.at(-1);
    if (prev?.kind === "text") prev.text += decoded;
    else parent.children.push({ kind: "text", text: decoded });
  };

  const closeTag = (tag: string, pos: number) => {
    for (let k = stack.length - 1; k >= 1; k--) {
      if (stack[k].tag === tag) {
        while (stack.length > k) {
          stack.at(-1)!.end = pos;
          stack.pop();
        }
        return;
      }
    }
  };

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }
    if (html[lt + 1] === "/") {
      const gt = html.indexOf(">", lt + 2);
      const pos = gt === -1 ? len : gt + 1;
      const name = html
        .slice(lt + 2, gt === -1 ? len : gt)
        .trim()
        .toLowerCase();
      if (name) closeTag(name, pos);
      i = pos;
      continue;
    }

    let j = lt + 1;
    while (j < len && /[a-zA-Z0-9:-]/.test(html[j])) j++;
    if (j === lt + 1) {
      pushText("<");
      i = lt + 1;
      continue;
    }

    const tag = html.slice(lt + 1, j).toLowerCase();
    const attrs: Record<string, string> = Object.create(null);
    let selfClose = false;

    while (j < len) {
      while (j < len && /\s/.test(html[j])) j++;
      if (j >= len) break;
      if (html[j] === ">") {
        j++;
        break;
      }
      if (html[j] === "/") {
        if (html[j + 1] === ">") {
          selfClose = true;
          j += 2;
          break;
        }
        // Stray slash inside an open tag (e.g. "<div /a>"): skip it so j always advances.
        j++;
        continue;
      }

      const attrStart = j;
      while (j < len && !/[\s=/>]/.test(html[j])) j++;
      const attrName = html.slice(attrStart, j).toLowerCase();
      while (j < len && /\s/.test(html[j])) j++;

      let attrVal = "";
      if (html[j] === "=") {
        j++;
        while (j < len && /\s/.test(html[j])) j++;
        if (html[j] === '"' || html[j] === "'") {
          const quote = html[j++];
          const valEnd = html.indexOf(quote, j);
          attrVal = html.slice(j, valEnd === -1 ? len : valEnd);
          j = valEnd === -1 ? len : valEnd + 1;
        } else {
          const valStart = j;
          while (j < len && !/[\s>]/.test(html[j])) j++;
          attrVal = html.slice(valStart, j);
        }
      }

      if (attrName && !(attrName in attrs)) {
        attrs[attrName] = decodeEntities(attrVal);
      }
      if (j === attrStart) j++;
    }

    const top = stack.at(-1)!.tag;
    if (top === "p" && BLOCK.has(tag)) closeTag("p", lt);
    else if ((tag === "li" && top === "li") || (tag === "option" && top === "option")) closeTag(tag, lt);
    else if ((tag === "dt" || tag === "dd") && (top === "dt" || top === "dd")) closeTag(top, lt);
    else if (tag === "tr" && (top === "td" || top === "th" || top === "tr")) closeTag("tr", lt);
    else if ((tag === "td" || tag === "th") && (top === "td" || top === "th")) closeTag(top, lt);

    const node: ElemNode = { kind: "elem", tag, attrs, children: [], start: lt, end: j };
    stack.at(-1)!.children.push(node);

    if (RAW.has(tag) && !selfClose) {
      lowerHtml ??= html.toLowerCase();
      const closed = findRawCloseTag(lowerHtml, tag, j);
      if (closed) {
        const [closeStart, closeEnd] = closed;
        const inner = html.slice(j, closeStart);
        if (inner) {
          node.children.push({
            kind: "text",
            text: tag === "title" || tag === "textarea" ? decodeEntities(inner) : inner,
          });
        }
        node.end = i = closeEnd;
      } else {
        node.end = i = len;
      }
      continue;
    }

    if (!VOID.has(tag) && !selfClose && stack.length < MAX_DEPTH) stack.push(node);
    i = j;
  }

  while (stack.length > 1) stack.pop()!.end = len;
  return root;
}

/** Idempotently strip `data-ai-only` elements from HTML served to browsers. */
export function stripAgentOnlyHtml(html: string): string {
  if (!html.includes("data-ai-only")) return html;
  const ranges: [number, number][] = [];
  const visit = (n: ElemNode) => {
    if ("data-ai-only" in n.attrs) {
      ranges.push([n.start, n.end]);
      return;
    }
    for (const c of n.children) if (c.kind === "elem") visit(c);
  };
  visit(parseHtml(html));
  if (!ranges.length) return html;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "",
    cur = 0;
  for (const [s, e] of ranges) {
    if (s >= cur) {
      out += html.slice(cur, s);
      cur = e;
    }
  }
  return out + html.slice(cur);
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
  for (const c of n.children) {
    const p = visibleText(c);
    if (p) out += out && !/\s$/.test(out) && !/^\s/.test(p) ? " " + p : p;
  }
  return out || (n.attrs["aria-label"] ?? "");
};

/** Escape raw HTML tags (`<`, `>`) and backticks in Markdown prose so `<script>` or `Array<T>` render safely. */
export const escapeMdText = (s: string) => s.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escInline = (s: string, inLink = false) => {
  const base = escapeMdText(s).replaceAll("`", "\\`");
  return inLink ? base.replaceAll("[", "\\[").replaceAll("]", "\\]") : base;
};
const escPlainLinkLabel = (s: string) =>
  escapeMdText(s).replaceAll("`", "\\`").replaceAll("[", "\\[").replaceAll("]", "\\]");
const ws = (s: string) => s.replace(/\s+/g, " ");
const isDropped = (e: ElemNode) =>
  "data-ai-ignore" in e.attrs ||
  ("data-ai-only" in e.attrs
    ? OPAQUE.has(e.tag)
    : DROP.has(e.tag) || "hidden" in e.attrs || e.attrs["aria-hidden"] === "true");

function safeUrl(raw: string, origin?: string, pagePath = "/", allowDataImg = false): string | null {
  const t = raw.trim();
  if (!t || t.startsWith("//")) return null;
  if (allowDataImg && /^data:image\/(?:png|jpe?g|gif|webp|avif);/i.test(t)) return t;
  if (t.startsWith("#") || /^(?:mailto|tel):/i.test(t)) return t;
  const enc = (u: string) => u.replaceAll(" ", "%20").replaceAll("(", "%28").replaceAll(")", "%29");
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t)) return /^https?:/i.test(t) ? enc(t) : null;
  if (!origin) return enc(t);
  const base = URL.parse(pagePath, origin);
  const u = base ? URL.parse(t, base.href) : null;
  return u && /^https?:$/.test(u.protocol) ? enc(u.href) : null;
}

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

function formatTable(rows: string[][]): string {
  const cols = rows.length ? Math.max(...rows.map((r) => r.length)) : 0;
  if (!cols) return "";
  const row = (r: string[]) =>
    `| ${Array.from({ length: cols }, (_, c) =>
      (r[c] ?? "")
        .replaceAll("|", "\\|")
        .replace(/\s*\n\s*/g, " ")
        .trim(),
    ).join(" | ")} |`;
  return [row(rows[0]), `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`, ...rows.slice(1).map(row)].join(
    "\n",
  );
}

/** Convert an HTML document or fragment into clean, HTML-escaped Markdown. */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions = {}): string {
  const doc = parseHtml(html);
  const { origin, pagePath = "/" } = options;
  const root =
    findFirst(doc, (e) => e.tag === "main") ??
    findFirst(doc, (e) => e.tag === "article") ??
    findFirst(doc, (e) => e.tag === "body") ??
    doc;
  const docTitle = findFirst(doc, (e) => e.tag === "title");
  const docH1 = findFirst(doc, (e) => e.tag === "h1");
  const rootHasH1 = !!findFirst(root, (e) => e.tag === "h1" && !isDropped(e));

  const labelsById = new Map<string, string>();
  for (const l of collectAll(root, (e) => e.tag === "label" && !!e.attrs.for)) {
    const t = ws(visibleText(l)).trim();
    if (t) labelsById.set(l.attrs.for, t);
  }

  const joinInline = (out: string, piece: string) =>
    !piece
      ? out
      : out && !/[\s([{–—-]$/.test(out) && !/^[\s.,;:!?)\]}–—-]/.test(piece)
        ? out + " " + piece
        : out + piece;

  function renderInline(nodes: DomNode[], inLink = false): string {
    let out = "";
    for (const n of nodes) {
      if (n.kind === "text") {
        out += escInline(ws(n.text), inLink);
        continue;
      }
      if ("data-ai-content" in n.attrs) {
        out = joinInline(out, n.attrs["data-ai-content"]);
        continue;
      }
      if (isDropped(n)) continue;
      let piece = "";
      switch (n.tag) {
        case "svg":
          piece = n.attrs["aria-label"] ? escInline(n.attrs["aria-label"].trim(), inLink) : "";
          break;
        case "br":
          out += "\n";
          continue;
        case "code":
        case "kbd":
        case "samp": {
          const t = ws(rawText(n)).trim();
          if (t) piece = codeSpan(t);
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
          const alt = (n.attrs.alt ?? "").trim();
          if (alt) {
            const src = safeUrl(n.attrs.src ?? "", origin, pagePath, true);
            piece = src ? `![${escPlainLinkLabel(alt)}](${src})` : escapeMdText(alt);
          }
          break;
        }
        case "picture": {
          const img = findFirst(n, (e) => e.tag === "img");
          if (img) piece = renderInline([img], inLink).trim();
          break;
        }
        case "a": {
          const text = renderInline(n.children, true).trim() || escPlainLinkLabel((n.attrs["aria-label"] ?? "").trim());
          if (text) {
            const href = safeUrl(n.attrs.href ?? "", origin, pagePath);
            piece = href ? `[${text}](${href})` : text;
          }
          break;
        }
        case "button":
          if ("data-ai-only" in n.attrs) piece = renderInline(n.children, inLink).trim();
          break;
        case "input":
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

  function renderForm(form: ElemNode): string {
    const method = (form.attrs.method ?? "GET").toUpperCase();
    const action = form.attrs.action ? safeUrl(form.attrs.action, origin, pagePath) : null;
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
          submitLabel = el.attrs.value || "Submit";
          return;
        }
        const name = el.attrs.name ?? el.attrs.id ?? "";
        const label = escapeMdText(
          encLabel ||
            (el.attrs.id && labelsById.get(el.attrs.id)) ||
            el.attrs["aria-label"] ||
            el.attrs.placeholder ||
            name ||
            type,
        );
        const meta = [name && `\`${name}\``, type, "required" in el.attrs && "required"].filter(Boolean).join(", ");
        const opts =
          el.tag === "select"
            ? collectAll(el, (c) => c.tag === "option")
                .map((o) => escapeMdText(ws(rawText(o)).trim()))
                .filter(Boolean)
            : [];
        fields.push(`- **${label}**${meta ? ` (${meta})` : ""}${opts.length ? `: ${opts.join(", ")}` : ""}`);
        return;
      }
      if (el.tag === "button" && (el.attrs.type ?? "submit").toLowerCase() === "submit") {
        const txt = ws(visibleText(el)).trim();
        if (txt) submitLabel = escapeMdText(txt);
        return;
      }
      for (const c of el.children) if (c.kind === "elem") walk(c, encLabel);
    };
    walk(form);
    if (!fields.length) return "";
    if (submitLabel) fields.push(`- Submit: **${submitLabel}**`);
    return `Form (${method}${action ? ` \`${action}\`` : ""}):\n${fields.join("\n")}`;
  }

  function renderList(el: ElemNode, depth: number): string {
    const ordered = el.tag === "ol",
      indent = "  ".repeat(depth),
      items: string[] = [];
    let num = ordered ? parseInt(el.attrs.start ?? "1", 10) || 1 : 1;
    for (const c of el.children) {
      if (c.kind !== "elem" || c.tag !== "li" || isDropped(c)) continue;
      const marker = ordered ? `${num++}. ` : "- ",
        parts: string[] = [];
      let buf: DomNode[] = [];
      const flush = () => {
        if (buf.length) {
          const t = renderInline(buf).trim();
          buf = [];
          if (t)
            parts.push(
              parts.length
                ? t
                    .split("\n")
                    .map((l) => `${indent}${" ".repeat(marker.length)}${l}`)
                    .join("\n")
                : t,
            );
        }
      };
      const hasNestedBlock = (node: ElemNode): boolean => {
        for (const ch of node.children) {
          if (ch.kind !== "elem" || isDropped(ch)) continue;
          if (/^(ul|ol|menu|pre|blockquote|table)$/.test(ch.tag)) return true;
          if (hasNestedBlock(ch)) return true;
        }
        return false;
      };
      const walkLi = (nodes: DomNode[]) => {
        for (const lc of nodes) {
          if (lc.kind === "elem" && isDropped(lc)) continue;
          if (lc.kind === "elem" && /^(ul|ol|menu)$/.test(lc.tag)) {
            flush();
            const n = renderList(lc, depth + 1);
            if (n) parts.push(n);
          } else if (lc.kind === "elem" && /^(pre|blockquote|table)$/.test(lc.tag)) {
            flush();
            const b = renderBlock(lc, depth + 1);
            if (b)
              parts.push(
                b
                  .split("\n")
                  .map((l) => `${indent}  ${l}`)
                  .join("\n"),
              );
          } else if (lc.kind === "elem" && !/^a|button|code|span|strong|b|em|i$/.test(lc.tag) && hasNestedBlock(lc)) {
            flush();
            walkLi(lc.children);
            flush();
          } else buf.push(lc);
        }
      };
      walkLi(c.children);
      flush();
      if (!parts.length) continue;
      const first = parts[0]
        .split("\n")
        .map((l, idx) => (idx === 0 ? `${indent}${marker}${l}` : `${indent}${" ".repeat(marker.length)}${l}`))
        .join("\n");
      items.push(parts.length > 1 ? `${first}\n${parts.slice(1).join("\n")}` : first);
    }
    return items.join("\n");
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
          const t = renderInline(n.children).trim();
          if (t) {
            if (!cur || cur.d.length) groups.push((cur = { t: [t], d: [] }));
            else cur.t.push(t);
          }
        } else if (n.tag === "dd") {
          const d = renderBlocks(n.children, 0).replace(/\n+/g, " ").trim();
          if (d) {
            if (!cur) groups.push((cur = { t: [], d: [d] }));
            else cur.d.push(d);
          }
        }
      }
    };
    walk(dl.children);
    return groups
      .map((g) =>
        g.t.length && g.d.length
          ? `- **${g.t.join(", ")}**: ${g.d.join("; ")}`
          : `- ${g.t.length ? `**${g.t.join(", ")}**` : g.d.join("; ")}`,
      )
      .join("\n");
  }

  function renderTable(table: ElemNode): string {
    const rows: string[][] = [];
    const walk = (n: ElemNode) => {
      for (const c of n.children) {
        if (c.kind !== "elem" || isDropped(c) || c.tag === "table") continue;
        if (c.tag === "tr") {
          const cells = c.children
            .filter((x): x is ElemNode => x.kind === "elem" && (x.tag === "th" || x.tag === "td") && !isDropped(x))
            .map((x) => renderInline(x.children).trim());
          if (cells.length) rows.push(cells);
        } else if (/^(thead|tbody|tfoot)$/.test(c.tag)) walk(c);
      }
    };
    walk(table);
    return formatTable(rows);
  }

  const isCardLink = (a: ElemNode) => a.children.some((c) => c.kind === "elem" && BLOCK.has(c.tag));

  function renderBlock(el: ElemNode, depth: number): string {
    if ("data-ai-content" in el.attrs) return el.attrs["data-ai-content"];
    if (isDropped(el)) return "";
    if (el.attrs.role === "table" || el.attrs.role === "grid") {
      const isAriaTable = (c: ElemNode) => c.attrs.role === "table" || c.attrs.role === "grid";
      const rows = collectAll(el, (c) => c.attrs.role === "row", isAriaTable)
        .map((r) =>
          collectAll(r, (c) => /^(cell|gridcell|columnheader|rowheader)$/.test(c.attrs.role ?? ""), isAriaTable).map(
            (c) => renderInline(c.children).trim(),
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
        const t = renderInline(el.children).trim() || escapeMdText((el.attrs["aria-label"] ?? "").trim());
        return t ? `${"#".repeat(Number(el.tag[1]))} ${t}` : "";
      }
      case "p":
        return renderInline(el.children).trim();
      case "hr":
        return "---";
      case "pre": {
        const codeEl = el.children.find((c): c is ElemNode => c.kind === "elem" && c.tag === "code") ?? el;
        const lang =
          codeEl.attrs["data-language"] ??
          el.attrs["data-language"] ??
          (codeEl.attrs.class ?? el.attrs.class ?? "").match(/\b(?:language|lang)-([a-zA-Z0-9_+#.-]+)/)?.[1] ??
          "";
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
        const inner = renderBlocks(el.children, depth);
        return inner
          ? inner
              .split("\n")
              .map((l) => (l ? `> ${l}` : ">"))
              .join("\n")
          : "";
      }
      case "aside": {
        const lbl = el.attrs["aria-label"]?.trim(),
          inner = renderBlocks(el.children, depth);
        if (!lbl) return inner;
        const body = inner.startsWith(`**${lbl}**`) ? inner : `**${escapeMdText(lbl)}**\n\n${inner}`;
        return body
          .split("\n")
          .map((l) => (l ? `> ${l}` : ">"))
          .join("\n");
      }
      case "ul":
      case "ol":
      case "menu":
        return renderList(el, depth);
      case "dl":
        return renderDl(el);
      case "table":
        return renderTable(el);
      case "form":
        return renderForm(el);
      case "summary": {
        const t = renderInline(el.children).trim();
        return t ? `**${t}**` : "";
      }
      case "figcaption": {
        const t = renderInline(el.children).trim();
        return t ? (t.includes("_") ? `*${t}*` : `_${t}_`) : "";
      }
      case "a": {
        if (!isCardLink(el)) return renderInline([el]).trim();
        const href = safeUrl(el.attrs.href ?? "", origin, pagePath);
        const h = findFirst(el, (c) => /^h[1-6]$/.test(c.tag));
        if (h) {
          const ht = renderInline(h.children, true).trim();
          const rest = el.children
            .filter((c) => c !== h)
            .map((c) => (c.kind === "text" ? escInline(ws(c.text)).trim() : renderBlock(c, 0)))
            .filter(Boolean);
          const head = `${"#".repeat(Number(h.tag[1]))} ${href ? `[${ht}](${href})` : ht}`;
          return rest.length ? `${head}\n\n${rest.join("\n\n")}` : head;
        }
        const t = renderInline(el.children, true).replace(/\n+/g, " ").trim();
        return t ? (href ? `[${t}](${href})` : t) : "";
      }
      case "button":
        return "data-ai-only" in el.attrs ? renderInline(el.children).trim() : "";
      default:
        return renderBlocks(el.children, depth);
    }
  }

  function renderBlocks(nodes: DomNode[], depth: number): string {
    const out: string[] = [];
    let buf: DomNode[] = [];
    const flush = () => {
      if (buf.length) {
        const t = renderInline(buf).trim();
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
        const c = n.attrs["data-ai-content"].trim();
        if (c) out.push(c);
        continue;
      }
      if (isDropped(n)) continue;
      if (BLOCK.has(n.tag) || n.attrs.role === "table" || n.attrs.role === "grid" || (n.tag === "a" && isCardLink(n))) {
        flush();
        const b = renderBlock(n, depth);
        if (b) out.push(b);
      } else buf.push(n);
    }
    flush();
    return out.join("\n\n");
  }

  let md = renderBlocks(root.children, 0)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!rootHasH1 && options.title !== false) {
    const fb =
      (typeof options.title === "string" && options.title.trim()) ||
      (docH1 ? ws(visibleText(docH1)).trim() : "") ||
      (docTitle ? ws(rawText(docTitle)).trim() : "");
    if (fb) md = md ? `# ${escapeMdText(fb)}\n\n${md}` : `# ${escapeMdText(fb)}`;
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

export const estimateTokens = (md: string): number => (md.trim() ? md.trim().split(/\s+/).length : 0);
