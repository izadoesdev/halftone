import { Fragment, h, isValidElement, options, type VNode } from "preact";

// --- Runtime helpers used by precompiled server JSX ---
const ESC_RE = /["&<]/;
export function escapeHtml(s: string): string {
  if (!s.length || !ESC_RE.test(s)) return s;
  let out = "";
  let last = 0;
  let i = 0;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let rep: string;
    if (c === 34) rep = "&quot;";
    else if (c === 38) rep = "&amp;";
    else if (c === 60) rep = "&lt;";
    else continue;
    if (i !== last) out += s.slice(last, i);
    out += rep;
    last = i + 1;
  }
  return last !== i ? out + s.slice(last, i) : out;
}

const STYLE_CACHE: Record<string, string> = {};
const UPPER_RE = /[A-Z]/g;
const UNITLESS = new Set([
  "animation-iteration-count",
  "border-image-outset",
  "border-image-slice",
  "border-image-width",
  "box-flex",
  "box-flex-group",
  "box-ordinal-group",
  "column-count",
  "fill-opacity",
  "flex",
  "flex-grow",
  "flex-negative",
  "flex-order",
  "flex-positive",
  "flex-shrink",
  "flood-opacity",
  "font-weight",
  "grid-column",
  "grid-row",
  "line-clamp",
  "line-height",
  "opacity",
  "order",
  "orphans",
  "stop-opacity",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "stroke-opacity",
  "stroke-width",
  "tab-size",
  "widows",
  "z-index",
  "zoom",
]);

function styleObjToCss(obj: Record<string, unknown>): string | undefined {
  let css = "";
  for (const prop in obj) {
    const val = obj[prop];
    if (val != null && val !== "") {
      const name =
        prop[0] === "-" ? prop : STYLE_CACHE[prop] || (STYLE_CACHE[prop] = prop.replace(UPPER_RE, "-$&").toLowerCase());
      const suffix = typeof val === "number" && !name.startsWith("--") && !UNITLESS.has(name) ? "px;" : ";";
      css += name + ":" + val + suffix;
    }
  }
  return css || undefined;
}

function unwrapSignal(v: unknown): unknown {
  if (v !== null && typeof v === "object" && typeof (v as { peek?: unknown }).peek === "function" && "value" in v) {
    return (v as { value: unknown }).value;
  }
  return v;
}

/** Standard HTML attribute helper (matches preact-render-to-string byte-for-byte). */
export function attr(name: string, raw: unknown): string {
  const v = unwrapSignal(raw);
  if (v == null || v === false || typeof v === "function") return "";
  if (v === true || v === "") return " " + name;
  return " " + name + '="' + escapeHtml("" + v) + '"';
}

/** Enumerated attribute helper (data-*, aria-*, draggable, spellcheck: booleans stringify). */
export function attrEnum(name: string, raw: unknown): string {
  const v = unwrapSignal(raw);
  if (v == null || typeof v === "function") return "";
  const s = "" + v;
  if (s === "") return " " + name;
  return " " + name + '="' + escapeHtml(s) + '"';
}

/** Style attribute helper supporting both string and object styles with px units. */
export function attrStyle(raw: unknown): string {
  let v = unwrapSignal(raw);
  if (v == null || v === false || typeof v === "function") return "";
  if (typeof v === "object") {
    v = styleObjToCss(v as Record<string, unknown>);
    if (v === undefined) return "";
  }
  if (v === true || v === "") return " style";
  return ' style="' + escapeHtml("" + v) + '"';
}

/** Child expression helper (non-mutating, zero double-escaping on arrays). */
export function expr(v: unknown): unknown {
  if (v == null || typeof v === "boolean" || typeof v === "function") return null;
  const t = typeof v;
  if (t === "number") return "" + v;
  if (t === "string") return escapeHtml(v as string);
  if (t === "object") {
    if (Array.isArray(v) || isValidElement(v)) return v;
    return null;
  }
  return escapeHtml("" + v);
}

const VNODE_SYMBOL = Symbol.for("pv");
let vnodeCounter = 0;

/** Fast precompiled template VNode compatible with preact-render-to-string's tpl fast path. */
export function tpl(strings: readonly string[], exprs?: unknown[]): VNode {
  const id = --vnodeCounter;
  const vnode = {
    type: Fragment,
    props: exprs ? { tpl: strings, exprs } : { tpl: strings },
    key: id,
    ref: undefined,
    __k: null,
    __: null,
    __b: 0,
    __e: null,
    __c: null,
    constructor: VNODE_SYMBOL,
    __v: id,
    __i: -1,
    __u: 0,
  } as unknown as VNode;
  if (options.vnode) options.vnode(vnode);
  return vnode;
}

export { Fragment, h };

// --- Compile-time JSX -> tpl() transform ---

const INVALID_NAME = /[\s\n\\/='"\0<>]/;
const XML_NS = /^(xlink|xmlns|xml)([A-Z])/;
const HTML_LOWER =
  /^(?:accessK|auto[A-Z]|cell|ch|col|cont|cross|dateT|encT|form[A-Z]|frame|hrefL|inputM|maxL|minL|noV|playsI|popoverT|readO|rowS|src[A-Z]|tabI|useM|item[A-Z])/;
const ENUM_ATTRS = new Set(["draggable", "spellcheck"]);
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "command",
  "embed",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const BAIL_TAGS = new Set(["svg", "foreignObject", "select", "option", "textarea"]);
const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
]);

let transpilerTSX: Bun.Transpiler | undefined;
let transpilerJSX: Bun.Transpiler | undefined;
function getTranspiler(isTsx: boolean) {
  if (isTsx) {
    return (transpilerTSX ??= new Bun.Transpiler({
      loader: "tsx",
      target: "bun",
      tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__bj_h", jsxFragmentFactory: "__bj_f" } },
    }));
  }
  return (transpilerJSX ??= new Bun.Transpiler({
    loader: "jsx",
    target: "bun",
    tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__bj_h", jsxFragmentFactory: "__bj_f" } },
  }));
}

const RUNTIME_SPECIFIER = JSON.stringify(import.meta.path);

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}
function isIdentPart(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}
function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function skipString(src: string, i: number, quote: number): number {
  i++;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c === 92) {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    i++;
  }
  return i;
}

function skipRegex(src: string, i: number): number {
  i++; // skip opening /
  let inClass = false;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c === 92) {
      i += 2;
      continue;
    }
    if (c === 91) inClass = true;
    else if (c === 93) inClass = false;
    else if (c === 47 && !inClass) {
      i++;
      while (i < src.length && isIdentPart(src.charCodeAt(i))) i++;
      return i;
    }
    i++;
  }
  return i;
}

function skipTemplate(src: string, i: number): number {
  i++; // skip `
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c === 92) {
      i += 2;
      continue;
    }
    if (c === 96) return i + 1;
    if (c === 36 && src.charCodeAt(i + 1) === 123) {
      i = skipBalanced(src, i + 1, 123, 125);
      continue;
    }
    i++;
  }
  return i;
}

function canStartRegex(prevTok: string): boolean {
  if (!prevTok) return true;
  const last = prevTok.charCodeAt(prevTok.length - 1);
  if (last === 41 || last === 93) return false; // ) ]
  if (prevTok === "++" || prevTok === "--") return false;
  if (isIdentStart(prevTok.charCodeAt(0))) return REGEX_PREV_KEYWORDS.has(prevTok);
  if (last >= 48 && last <= 57) return false;
  if (last === 34 || last === 39 || last === 96) return false;
  return true;
}

/** Skip from opening delimiter `open` (at index i) to index after matching `close`. */
function skipBalanced(src: string, i: number, open: number, close: number): number {
  let depth = 0;
  let prevTok = "";
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === 34 || c === 39) {
      i = skipString(src, i, c);
      prevTok = '"';
      continue;
    }
    if (c === 96) {
      i = skipTemplate(src, i);
      prevTok = "`";
      continue;
    }
    if (c === 47) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < src.length && src.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (next === 42) {
        const end = src.indexOf("*/", i + 2);
        i = end === -1 ? src.length : end + 2;
        continue;
      }
      if (canStartRegex(prevTok)) {
        i = skipRegex(src, i);
        prevTok = ")";
        continue;
      }
    }
    if (c === open) {
      depth++;
      prevTok = src[i];
      i++;
      continue;
    }
    if (c === close) {
      depth--;
      prevTok = src[i];
      i++;
      if (depth === 0) return i;
      continue;
    }
    if (isIdentStart(c)) {
      const start = i++;
      while (i < src.length && isIdentPart(src.charCodeAt(i))) i++;
      prevTok = src.slice(start, i);
      continue;
    }
    if (c >= 48 && c <= 57) {
      const start = i++;
      while (i < src.length && (isIdentPart(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
      prevTok = src.slice(start, i);
      continue;
    }
    if ((c === 43 && src.charCodeAt(i + 1) === 43) || (c === 45 && src.charCodeAt(i + 1) === 45)) {
      prevTok = src.slice(i, i + 2);
      i += 2;
      continue;
    }
    prevTok = src[i];
    i++;
  }
  return i;
}

/** Split top-level comma-separated items inside `open..close` (src[start] === open, src[end-1] === close). */
function splitTopLevel(src: string, start: number, end: number): string[] {
  const out: string[] = [];
  let i = start + 1;
  const limit = end - 1;
  let itemStart = i;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let prevTok = "";
  while (i < limit) {
    const c = src.charCodeAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === 34 || c === 39) {
      i = skipString(src, i, c);
      prevTok = '"';
      continue;
    }
    if (c === 96) {
      i = skipTemplate(src, i);
      prevTok = "`";
      continue;
    }
    if (c === 47) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < limit && src.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (next === 42) {
        const stop = src.indexOf("*/", i + 2);
        i = stop === -1 || stop + 2 > limit ? limit : stop + 2;
        continue;
      }
      if (canStartRegex(prevTok)) {
        i = skipRegex(src, i);
        prevTok = ")";
        continue;
      }
    }
    if (c === 40) depthParen++;
    else if (c === 41) depthParen--;
    else if (c === 91) depthBracket++;
    else if (c === 93) depthBracket--;
    else if (c === 123) depthBrace++;
    else if (c === 125) depthBrace--;
    else if (c === 44 && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      const piece = src.slice(itemStart, i).trim();
      if (piece) out.push(piece);
      itemStart = i + 1;
      prevTok = ",";
      i++;
      continue;
    }
    if (isIdentStart(c)) {
      const s = i++;
      while (i < limit && isIdentPart(src.charCodeAt(i))) i++;
      prevTok = src.slice(s, i);
      continue;
    }
    if (c >= 48 && c <= 57) {
      const s = i++;
      while (i < limit && (isIdentPart(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
      prevTok = src.slice(s, i);
      continue;
    }
    prevTok = src[i];
    i++;
  }
  const tail = src.slice(itemStart, limit).trim();
  if (tail) out.push(tail);
  return out;
}

/** Decode a JS string literal (double or single quoted), or return null if not a plain string literal. */
function parseStringLiteral(exprSrc: string): string | null {
  if (exprSrc.length < 2) return null;
  const q = exprSrc.charCodeAt(0);
  if (q !== 34 && q !== 39) return null;
  if (skipString(exprSrc, 0, q) !== exprSrc.length) return null;
  if (q === 34) {
    try {
      return JSON.parse(exprSrc);
    } catch {
      return null;
    }
  }
  // Single-quoted literal -> convert safely to JSON string
  let inner = "";
  for (let i = 1; i < exprSrc.length - 1; i++) {
    const c = exprSrc[i];
    if (c === "\\") {
      const next = exprSrc[++i];
      if (next === "'") inner += "'";
      else if (next === '"') inner += '\\"';
      else inner += "\\" + next;
    } else if (c === '"') {
      inner += '\\"';
    } else {
      inner += c;
    }
  }
  try {
    return JSON.parse('"' + inner + '"');
  } catch {
    return null;
  }
}

type StaticLit = { ok: true; value: string | number | boolean | null | undefined } | { ok: false };

function parseStaticLiteral(exprSrc: string): StaticLit {
  if (exprSrc === "null") return { ok: true, value: null };
  if (exprSrc === "undefined" || exprSrc === "void 0") return { ok: true, value: undefined };
  if (exprSrc === "true") return { ok: true, value: true };
  if (exprSrc === "false") return { ok: true, value: false };
  const s = parseStringLiteral(exprSrc);
  if (s !== null) return { ok: true, value: s };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(exprSrc)) {
    const n = Number(exprSrc);
    if (Number.isFinite(n)) return { ok: true, value: n };
  }
  return { ok: false };
}

/** Parse `{ key: val, ... }` into ordered entries, or return null if spread/computed/method/unsupported. */
function parsePropsObject(propsSrc: string): { key: string; valSrc: string }[] | null {
  if (propsSrc === "null" || propsSrc === "undefined" || propsSrc === "void 0") return [];
  if (!propsSrc.startsWith("{") || !propsSrc.endsWith("}")) return null;
  if (skipBalanced(propsSrc, 0, 123, 125) !== propsSrc.length) return null;
  const items = splitTopLevel(propsSrc, 0, propsSrc.length);
  const entries: { key: string; valSrc: string }[] = [];
  for (const item of items) {
    if (item.startsWith("...") || item.startsWith("[")) return null;
    // Find first top-level ':'
    let i = 0;
    let key: string | null = null;
    const c = item.charCodeAt(0);
    if (c === 34 || c === 39) {
      const end = skipString(item, 0, c);
      key = parseStringLiteral(item.slice(0, end));
      i = end;
    } else if (isIdentStart(c)) {
      while (i < item.length && isIdentPart(item.charCodeAt(i))) i++;
      key = item.slice(0, i);
    } else {
      return null;
    }
    if (key === null) return null;
    while (i < item.length && isSpace(item.charCodeAt(i))) i++;
    if (i === item.length) {
      // Shorthand property `{ foo }`
      entries.push({ key, valSrc: key });
      continue;
    }
    if (item.charCodeAt(i) !== 58) return null; // method or getter/setter
    const valSrc = item.slice(i + 1).trim();
    if (!valSrc) return null;
    entries.push({ key, valSrc });
  }
  return entries;
}

type TemplateBuf = {
  strings: string[];
  exprs: string[];
};

function appendStatic(buf: TemplateBuf, text: string) {
  buf.strings[buf.strings.length - 1] += text;
}
function appendExpr(buf: TemplateBuf, code: string) {
  buf.exprs.push(code);
  buf.strings.push("");
}

function mapHtmlAttrName(raw: string, hasFor: boolean, hasClass: boolean): string | null {
  switch (raw) {
    case "key":
    case "ref":
    case "__self":
    case "__source":
      return null;
    case "htmlFor":
      return hasFor ? null : "for";
    case "className":
      return hasClass ? null : "class";
    case "defaultChecked":
      return "checked";
    case "defaultSelected":
      return "selected";
    case "defaultValue":
      return "value";
    case "acceptCharset":
      return "accept-charset";
    case "httpEquiv":
      return "http-equiv";
    default:
      if (INVALID_NAME.test(raw) || (raw[0] === "o" && raw[1] === "n")) return null;
      if (XML_NS.test(raw)) return raw.replace(XML_NS, "$1:$2").toLowerCase();
      if (raw[4] !== "-" && !ENUM_ATTRS.has(raw) && HTML_LOWER.test(raw)) return raw.toLowerCase();
      return raw;
  }
}

class Compiler {
  templates: string[][] = [];
  templateMap = new Map<string, string>();
  used = false;
  usedAttr = false;
  usedAttrEnum = false;
  usedAttrStyle = false;
  usedExpr = false;

  internTemplate(strings: string[]): string {
    const key = JSON.stringify(strings);
    let name = this.templateMap.get(key);
    if (!name) {
      name = "__bj_t" + this.templates.length;
      this.templates.push(strings);
      this.templateMap.set(key, name);
    }
    return name;
  }

  /** Try to compile a `__bj_h(...)` call directly into `buf`. Returns false if it must stay as `h(...)`. */
  tryInlineCall(args: string[], buf: TemplateBuf): boolean {
    if (args.length < 2) return false;
    const tagRaw = args[0];
    const propsRaw = args[1];
    const childArgs = args.slice(2);

    // Fragment: __bj_h(__bj_f, null, ...children)
    if (tagRaw === "__bj_f") {
      if (propsRaw !== "null" && propsRaw !== "undefined" && propsRaw !== "void 0") return false;
      for (const child of childArgs) this.emitChild(child, buf);
      return true;
    }

    const tag = parseStringLiteral(tagRaw);
    if (tag === null) return false;
    if (INVALID_NAME.test(tag) || BAIL_TAGS.has(tag)) return false;

    const entries = parsePropsObject(propsRaw);
    if (!entries) return false;

    let hasFor = false;
    let hasClass = false;
    for (const { key } of entries) {
      if (key === "dangerouslySetInnerHTML" || key === "children") return false;
      if (key === "for") hasFor = true;
      else if (key === "class") hasClass = true;
    }

    appendStatic(buf, "<" + tag);
    for (const { key, valSrc } of entries) {
      const mapped = mapHtmlAttrName(key, hasFor, hasClass);
      if (mapped === null) continue;
      const isEnum = mapped[4] === "-" || ENUM_ATTRS.has(mapped);
      const lit = parseStaticLiteral(valSrc);
      if (lit.ok) {
        const v = lit.value;
        if (v == null) continue;
        if (isEnum) {
          const s = "" + v;
          appendStatic(buf, s === "" ? " " + mapped : " " + mapped + '="' + escapeHtml(s) + '"');
        } else if (v === false) {
          continue;
        } else if (v === true || v === "") {
          appendStatic(buf, " " + mapped);
        } else {
          appendStatic(buf, " " + mapped + '="' + escapeHtml("" + v) + '"');
        }
      } else {
        const transformedVal = this.transformCode(valSrc, false);
        if (mapped === "style") {
          this.usedAttrStyle = true;
          appendExpr(buf, `__bj_s(${transformedVal})`);
        } else if (isEnum) {
          this.usedAttrEnum = true;
          appendExpr(buf, `__bj_ae(${JSON.stringify(mapped)}, ${transformedVal})`);
        } else {
          this.usedAttr = true;
          appendExpr(buf, `__bj_a(${JSON.stringify(mapped)}, ${transformedVal})`);
        }
      }
    }

    if (childArgs.length === 0 && VOID_TAGS.has(tag)) {
      appendStatic(buf, "/>");
      return true;
    }

    appendStatic(buf, ">");
    for (const child of childArgs) this.emitChild(child, buf);
    appendStatic(buf, "</" + tag + ">");
    return true;
  }

  emitChild(childSrc: string, buf: TemplateBuf) {
    const lit = parseStaticLiteral(childSrc);
    if (lit.ok) {
      const v = lit.value;
      if (v == null || typeof v === "boolean") return;
      appendStatic(buf, typeof v === "number" ? "" + v : escapeHtml(v));
      return;
    }
    // Check if child is a direct __bj_h(...) call that can be inlined into the same template!
    if (childSrc.startsWith("__bj_h(") && skipBalanced(childSrc, 6, 40, 41) === childSrc.length) {
      const subArgs = splitTopLevel(childSrc, 6, childSrc.length);
      const savedLen = buf.strings.length;
      const savedTail = buf.strings[savedLen - 1];
      const savedExprLen = buf.exprs.length;
      if (this.tryInlineCall(subArgs, buf)) return;
      // Restore on bailout
      buf.strings.length = savedLen;
      buf.strings[savedLen - 1] = savedTail;
      buf.exprs.length = savedExprLen;
    }
    const transformed = this.transformCode(childSrc, false);
    this.usedExpr = true;
    appendExpr(buf, `__bj_e(${transformed})`);
  }

  transformCode(src: string, inSvg: boolean): string {
    if (!src.includes("__bj_h(")) return src;
    let out = "";
    let last = 0;
    let i = 0;
    let prevTok = "";
    while (i < src.length) {
      const c = src.charCodeAt(i);
      if (isSpace(c)) {
        i++;
        continue;
      }
      if (c === 34 || c === 39) {
        i = skipString(src, i, c);
        prevTok = '"';
        continue;
      }
      if (c === 96) {
        i = skipTemplate(src, i);
        prevTok = "`";
        continue;
      }
      if (c === 47) {
        const next = src.charCodeAt(i + 1);
        if (next === 47) {
          i += 2;
          while (i < src.length && src.charCodeAt(i) !== 10) i++;
          continue;
        }
        if (next === 42) {
          const end = src.indexOf("*/", i + 2);
          i = end === -1 ? src.length : end + 2;
          continue;
        }
        if (canStartRegex(prevTok)) {
          i = skipRegex(src, i);
          prevTok = ")";
          continue;
        }
      }
      if (isIdentStart(c)) {
        const start = i++;
        while (i < src.length && isIdentPart(src.charCodeAt(i))) i++;
        const ident = src.slice(start, i);
        if (ident === "__bj_h" && prevTok !== "." && prevTok !== "function") {
          let j = i;
          while (j < src.length && isSpace(src.charCodeAt(j))) j++;
          if (src.charCodeAt(j) === 40) {
            const callEnd = skipBalanced(src, j, 40, 41);
            const args = splitTopLevel(src, j, callEnd);
            const tagLit = args.length >= 1 ? parseStringLiteral(args[0]) : null;
            const childSvg = inSvg ? tagLit !== "foreignObject" : tagLit === "svg";
            if (!inSvg) {
              const buf: TemplateBuf = { strings: [""], exprs: [] };
              if (this.tryInlineCall(args, buf)) {
                this.used = true;
                const tplName = this.internTemplate(buf.strings);
                const replacement =
                  buf.exprs.length === 0
                    ? `__bj_t(${tplName})`
                    : `__bj_t(${tplName}, [${buf.exprs.join(", ")}])`;
                out += src.slice(last, start) + replacement;
                last = callEnd;
                i = callEnd;
                prevTok = ")";
                continue;
              }
            }
            // Bailout for this element, but still transform its arguments (with SVG tracking!)
            const mappedArgs = args.map((a, idx) => (idx === 0 ? a : this.transformCode(a, childSvg)));
            out += src.slice(last, start) + `__bj_h(${mappedArgs.join(", ")})`;
            last = callEnd;
            i = callEnd;
            prevTok = ")";
            continue;
          }
        }
        prevTok = ident;
        continue;
      }
      if (c >= 48 && c <= 57) {
        const start = i++;
        while (i < src.length && (isIdentPart(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
        prevTok = src.slice(start, i);
        continue;
      }
      if ((c === 43 && src.charCodeAt(i + 1) === 43) || (c === 45 && src.charCodeAt(i + 1) === 45)) {
        prevTok = src.slice(i, i + 2);
        i += 2;
        continue;
      }
      prevTok = src[i];
      i++;
    }
    return last === 0 ? src : out + src.slice(last);
  }
}

const CUSTOM_JSX_PRAGMA = /@jsxImportSource\s+(?!preact\b)|@jsx\s+/;

export function precompileJsx(source: string, isTsx: boolean): string | null {
  if (CUSTOM_JSX_PRAGMA.test(source)) return null;
  let lowered: string;
  try {
    lowered = getTranspiler(isTsx).transformSync(source);
  } catch {
    return null;
  }
  if (!lowered.includes("__bj_h(")) return null;
  const compiler = new Compiler();
  const body = compiler.transformCode(lowered, false);
  const imports = ["h as __bj_h", "Fragment as __bj_f"];
  if (compiler.used) imports.push("tpl as __bj_t");
  if (compiler.usedAttr) imports.push("attr as __bj_a");
  if (compiler.usedAttrEnum) imports.push("attrEnum as __bj_ae");
  if (compiler.usedAttrStyle) imports.push("attrStyle as __bj_s");
  if (compiler.usedExpr) imports.push("expr as __bj_e");
  let header = `import { ${imports.join(", ")} } from ${RUNTIME_SPECIFIER};\n`;
  for (let i = 0; i < compiler.templates.length; i++) {
    header += `const __bj_t${i} = ${JSON.stringify(compiler.templates[i])};\n`;
  }
  return header + body;
}

const PLUGIN_KEY = Symbol.for("bloodjet.jsxPrecompile");
export function enableJsxPrecompile() {
  if (process.browser || Reflect.get(globalThis, PLUGIN_KEY)) return;
  Reflect.set(globalThis, PLUGIN_KEY, true);
  Bun.plugin({
    name: "bloodjet-jsx-precompile",
    setup(build) {
      build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => {
        const isTsx = args.path.endsWith(".tsx");
        const source = await Bun.file(args.path).text();
        if (args.path.includes("/node_modules/")) return { contents: source, loader: isTsx ? "tsx" : "jsx" };
        const compiled = precompileJsx(source, isTsx);
        if (compiled === null) return { contents: source, loader: isTsx ? "tsx" : "jsx" };
        return { contents: compiled, loader: "js" };
      });
    },
  });
}
