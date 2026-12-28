import { Fragment, h, isValidElement, options, type VNode } from "preact";

const ESCAPE_RE = /["&<]/;

export function escapeHtml(text: string): string {
  if (!text.length || !ESCAPE_RE.test(text)) return text;
  let out = "";
  let last = 0;
  let i = 0;
  for (; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const rep = code === 34 ? "&quot;" : code === 38 ? "&amp;" : code === 60 ? "&lt;" : "";
    if (!rep) continue;
    if (i !== last) out += text.slice(last, i);
    out += rep;
    last = i + 1;
  }
  return last !== i ? out + text.slice(last, i) : out;
}

const STYLE_CACHE = new Map<string, string>();
const UPPER_RE = /[A-Z]/g;
const UNITLESS_STYLES = new Set([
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

export function styleObjToCss(styleObj: Record<string, unknown>): string | undefined {
  let css = "";
  for (const prop in styleObj) {
    const val = styleObj[prop];
    if (val == null || val === "") continue;
    let name = prop[0] === "-" ? prop : STYLE_CACHE.get(prop);
    if (name === undefined) {
      name = prop.replace(UPPER_RE, "-$&").toLowerCase();
      if (STYLE_CACHE.size < 512) STYLE_CACHE.set(prop, name);
    }
    const needsPx = typeof val === "number" && !name.startsWith("--") && !UNITLESS_STYLES.has(name);
    css += name + ":" + val + (needsPx ? "px;" : ";");
  }
  return css || undefined;
}

export function unwrapSignal(value: unknown): unknown {
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { peek?: unknown }).peek === "function" &&
    "value" in value
  ) {
    return (value as { value: unknown }).value;
  }
  return value;
}

export function attr(name: string, raw: unknown): string {
  const value = unwrapSignal(raw);
  if (value == null || value === false || (typeof value === "function" && name !== "class")) return "";
  return value === true || value === "" ? " " + name : " " + name + '="' + escapeHtml("" + value) + '"';
}

export function attrEnum(name: string, raw: unknown): string {
  const value = unwrapSignal(raw);
  if (value == null || typeof value === "function") return "";
  const str = "" + value;
  return str === "" ? " " + name : " " + name + '="' + escapeHtml(str) + '"';
}

export function attrStyle(raw: unknown): string {
  let value = unwrapSignal(raw);
  if (value == null || value === false || typeof value === "function") return "";
  if (typeof value === "object") {
    value = styleObjToCss(value as Record<string, unknown>);
    if (value === undefined) return "";
  }
  return value === true || value === "" ? " style" : ' style="' + escapeHtml("" + value) + '"';
}

function describeObjectForError(value: object): string {
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const keys = Object.keys(value);
    const preview = keys.slice(0, 5).join(", ") + (keys.length > 5 ? ", ..." : "");
    return `object with keys {${preview}}`;
  }
  return Object.prototype.toString.call(value);
}

/** Child expression helper: handles primitives, VNodes, arrays, Promises, iterables, and rejects invalid children. */
export function expr(raw: unknown): unknown {
  if (typeof raw === "string") return escapeHtml(raw);
  if (typeof raw === "number") return "" + raw;
  if (raw == null || typeof raw === "boolean") return null;
  const value = unwrapSignal(raw);
  if (value == null || typeof value === "boolean") return null;
  const kind = typeof value;
  if (kind === "number" || kind === "bigint") return "" + value;
  if (kind === "string") return escapeHtml(value as string);
  if (kind === "function") {
    const fnName = (value as { name?: string }).name || "anonymous";
    throw new TypeError(`Functions are not valid JSX children (got function "${fnName}"). Did you mean <${fnName} />?`);
  }
  if (kind === "symbol") {
    throw new TypeError(`Symbols are not valid JSX children (got ${String(value)}).`);
  }
  if (Array.isArray(value) || isValidElement(value)) return value;
  if (typeof (value as { then?: unknown }).then === "function") return value;
  if (typeof (value as Iterable<unknown>)[Symbol.iterator] === "function") {
    return [...(value as Iterable<unknown>)];
  }
  const found = describeObjectForError(value as object);
  throw new TypeError(
    `Objects are not valid JSX children (found ${found}). Render a string, number, or JSX element instead.`,
  );
}

export const VNODE_SYMBOL = Symbol.for("pv");
let vnodeCounter = 0;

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

// --- Shared HTML/SVG attribute & tag tables (also reused by src/ssr.ts) ---

export const INVALID_NAME = /[\s\n\\/='"\0<>]/;
export const XML_NS = /^(xlink|xmlns|xml)([A-Z])/;
export const HTML_LOWER =
  /^(?:accessK|auto[A-Z]|cell|ch|col|cont|cross|dateT|encT|form[A-Z]|frame|hrefL|inputM|maxL|minL|noV|playsI|popoverT|readO|rowS|src[A-Z]|tabI|useM|item[A-Z])/;
export const SVG_CAMEL =
  /^ac|^ali|arabic|basel|cap|clipPath$|clipRule$|color|dominant|enable|fill|flood|font|glyph[^R]|horiz|image|letter|lighting|marker[^WUH]|overline|panose|pointe|paint|rendering|shape|stop|strikethrough|stroke|text[^L]|transform|underline|unicode|units|^v[^i]|^w|^xH/;
export const ENUM_ATTRS = new Set(["draggable", "spellcheck"]);
export const VOID_TAGS = new Set([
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

const BAIL_TAGS = new Set([
  "svg",
  "foreignObject",
  "select",
  "option",
  "textarea",
  "g",
  "path",
  "circle",
  "rect",
  "line",
  "polygon",
  "polyline",
  "ellipse",
  "defs",
  "clipPath",
  "linearGradient",
  "radialGradient",
  "stop",
  "use",
  "symbol",
  "mask",
  "pattern",
  "marker",
  "filter",
  "text",
  "tspan",
  "textPath",
  "switch",
  "desc",
  "animate",
  "animateTransform",
  "animateMotion",
  "set",
  "mpath",
  "view",
  "font-face",
]);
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

function getTranspiler(isTsx: boolean): Bun.Transpiler {
  const create = (loader: "tsx" | "jsx") =>
    new Bun.Transpiler({
      loader,
      target: "bun",
      tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__bj_h", jsxFragmentFactory: "__bj_f" } },
    });
  return isTsx ? (transpilerTSX ??= create("tsx")) : (transpilerJSX ??= create("jsx"));
}

const RUNTIME_SPECIFIER = JSON.stringify(import.meta.path);

const isIdentStart = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
const isIdentPart = (code: number) => isIdentStart(code) || (code >= 48 && code <= 57);
const isSpace = (code: number) => code === 32 || code === 9 || code === 10 || code === 13;

function skipString(src: string, index: number, quote: number): number {
  for (index++; index < src.length; index++) {
    const code = src.charCodeAt(index);
    if (code === 92) index++;
    else if (code === quote) return index + 1;
  }
  return index;
}

function skipRegex(src: string, index: number): number {
  let inClass = false;
  for (index++; index < src.length; index++) {
    const code = src.charCodeAt(index);
    if (code === 92) index++;
    else if (code === 91) inClass = true;
    else if (code === 93) inClass = false;
    else if (code === 47 && !inClass) {
      for (index++; index < src.length && isIdentPart(src.charCodeAt(index)); index++);
      return index;
    }
  }
  return index;
}

function skipTemplate(src: string, index: number): number {
  for (index++; index < src.length; index++) {
    const code = src.charCodeAt(index);
    if (code === 92) index++;
    else if (code === 96) return index + 1;
    else if (code === 36 && src.charCodeAt(index + 1) === 123) {
      index = skipBalanced(src, index + 1, 123, 125) - 1;
    }
  }
  return index;
}

function canStartRegex(prevToken: string): boolean {
  if (!prevToken) return true;
  const last = prevToken.charCodeAt(prevToken.length - 1);
  if (last === 41 || last === 93 || prevToken === "++" || prevToken === "--") return false;
  if (isIdentStart(prevToken.charCodeAt(0))) return REGEX_PREV_KEYWORDS.has(prevToken);
  return !(last >= 48 && last <= 57) && last !== 34 && last !== 39 && last !== 96;
}

/** Advance past one JS trivia, literal, comment, identifier, or number token; returns null for punctuation. */
export function scanNonPunct(src: string, index: number, limit: number, prevToken: string): [number, string] | null {
  const code = src.charCodeAt(index);
  if (isSpace(code)) return [index + 1, prevToken];
  if (code === 34 || code === 39) return [Math.min(limit, skipString(src, index, code)), '"'];
  if (code === 96) return [Math.min(limit, skipTemplate(src, index)), "`"];
  if (code === 47) {
    const next = src.charCodeAt(index + 1);
    if (next === 47) {
      for (index += 2; index < limit && src.charCodeAt(index) !== 10; index++);
      return [index, prevToken];
    }
    if (next === 42) {
      const end = src.indexOf("*/", index + 2);
      return [end === -1 || end + 2 > limit ? limit : end + 2, prevToken];
    }
    if (canStartRegex(prevToken)) return [Math.min(limit, skipRegex(src, index)), ")"];
  }
  if (isIdentStart(code)) {
    const start = index++;
    while (index < limit && isIdentPart(src.charCodeAt(index))) index++;
    return [index, src.slice(start, index)];
  }
  if (code >= 48 && code <= 57) {
    const start = index++;
    while (index < limit && (isIdentPart(src.charCodeAt(index)) || src.charCodeAt(index) === 46)) index++;
    return [index, src.slice(start, index)];
  }
  if ((code === 43 && src.charCodeAt(index + 1) === 43) || (code === 45 && src.charCodeAt(index + 1) === 45)) {
    return [index + 2, src.slice(index, index + 2)];
  }
  if (code === 61 && src.charCodeAt(index + 1) === 62) {
    return [index + 2, "=>"];
  }
  return null;
}

function skipBalanced(src: string, index: number, open: number, close: number): number {
  let depth = 0;
  let prevToken = "";
  while (index < src.length) {
    const step = scanNonPunct(src, index, src.length, prevToken);
    if (step) {
      [index, prevToken] = step;
      continue;
    }
    const code = src.charCodeAt(index);
    if (code === open) depth++;
    else if (code === close && --depth === 0) return index + 1;
    prevToken = src[index++];
  }
  return index;
}

function splitTopLevel(src: string, start: number, end: number): string[] {
  const out: string[] = [];
  const limit = end - 1;
  let index = start + 1;
  let itemStart = index;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let prevToken = "";

  while (index < limit) {
    const step = scanNonPunct(src, index, limit, prevToken);
    if (step) {
      [index, prevToken] = step;
      continue;
    }
    const code = src.charCodeAt(index);
    if (code === 40) parenDepth++;
    else if (code === 41) parenDepth--;
    else if (code === 91) bracketDepth++;
    else if (code === 93) bracketDepth--;
    else if (code === 123) braceDepth++;
    else if (code === 125) braceDepth--;
    else if (code === 44 && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const piece = src.slice(itemStart, index).trim();
      if (piece) out.push(piece);
      itemStart = index + 1;
    }
    prevToken = src[index++];
  }
  const tail = src.slice(itemStart, limit).trim();
  if (tail) out.push(tail);
  return out;
}

function parseStringLiteral(exprSrc: string): string | null {
  if (exprSrc.length < 2) return null;
  const quote = exprSrc.charCodeAt(0);
  if ((quote !== 34 && quote !== 39) || skipString(exprSrc, 0, quote) !== exprSrc.length) return null;
  let raw = exprSrc;
  if (quote === 39) {
    let inner = "";
    for (let i = 1; i < exprSrc.length - 1; i++) {
      const ch = exprSrc[i];
      if (ch === "\\") {
        const next = exprSrc[++i];
        inner += next === "'" ? "'" : next === '"' ? '\\"' : "\\" + next;
      } else {
        inner += ch === '"' ? '\\"' : ch;
      }
    }
    raw = '"' + inner + '"';
  }
  try {
    return JSON.parse(raw);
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
  const str = parseStringLiteral(exprSrc);
  if (str !== null) return { ok: true, value: str };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(exprSrc)) {
    const num = Number(exprSrc);
    if (Number.isFinite(num)) return { ok: true, value: num };
  }
  return { ok: false };
}

function parsePropsObject(propsSrc: string): { key: string; valSrc: string }[] | null {
  if (propsSrc === "null" || propsSrc === "undefined" || propsSrc === "void 0") return [];
  if (!propsSrc.startsWith("{") || !propsSrc.endsWith("}")) return null;
  if (skipBalanced(propsSrc, 0, 123, 125) !== propsSrc.length) return null;

  const byKey = new Map<string, string>();
  for (const item of splitTopLevel(propsSrc, 0, propsSrc.length)) {
    if (item.startsWith("...") || item.startsWith("[")) return null;
    let index = 0;
    let key: string | null = null;
    const code = item.charCodeAt(0);
    if (code === 34 || code === 39) {
      index = skipString(item, 0, code);
      key = parseStringLiteral(item.slice(0, index));
    } else if (isIdentStart(code)) {
      while (index < item.length && isIdentPart(item.charCodeAt(index))) index++;
      key = item.slice(0, index);
    } else {
      return null;
    }
    if (key === null) return null;
    while (index < item.length && isSpace(item.charCodeAt(index))) index++;
    const valSrc = index === item.length ? key : item.charCodeAt(index) === 58 ? item.slice(index + 1).trim() : "";
    if (!valSrc) return null;
    byKey.set(key, valSrc);
  }
  return [...byKey].map(([key, valSrc]) => ({ key, valSrc }));
}

type TemplateBuf = { strings: string[]; exprs: string[] };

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
      return raw[4] !== "-" && !ENUM_ATTRS.has(raw) && HTML_LOWER.test(raw) ? raw.toLowerCase() : raw;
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

  tryInlineCall(args: string[], buf: TemplateBuf): boolean {
    if (args.length < 2) return false;
    const [tagRaw, propsRaw] = args;
    const childArgs = args.slice(2);

    if (tagRaw === "__bj_f") {
      if (propsRaw !== "null" && propsRaw !== "undefined" && propsRaw !== "void 0") return false;
      for (const child of childArgs) this.emitChild(child, buf);
      return true;
    }

    const tag = parseStringLiteral(tagRaw);
    if (tag === null || INVALID_NAME.test(tag) || BAIL_TAGS.has(tag) || /^fe[A-Z]/.test(tag)) return false;

    const entries = parsePropsObject(propsRaw);
    if (!entries) return false;

    let hasFor = false;
    let hasClass = false;
    for (const { key } of entries) {
      if (key === "dangerouslySetInnerHTML" || key === "children") return false;
      if (
        key === "panose1" ||
        (/[A-Z]/.test(key) && SVG_CAMEL.test(key) && !HTML_LOWER.test(key) && !XML_NS.test(key))
      ) {
        return false;
      }
      if (key === "for") hasFor = true;
      else if (key === "class") hasClass = true;
    }

    const isVoid = VOID_TAGS.has(tag);
    if (isVoid && childArgs.length > 0) {
      for (const child of childArgs) {
        const lit = parseStaticLiteral(child);
        if (!lit.ok || (lit.value != null && typeof lit.value !== "boolean" && lit.value !== "")) return false;
      }
    }

    appendStatic(buf, "<" + tag);
    for (const { key, valSrc } of entries) {
      const mapped = mapHtmlAttrName(key, hasFor, hasClass);
      if (mapped === null) continue;
      const isEnum = key !== "httpEquiv" && (mapped[4] === "-" || ENUM_ATTRS.has(mapped));
      const lit = parseStaticLiteral(valSrc);
      if (lit.ok) {
        const val = lit.value;
        if (val == null) continue;
        if (isEnum) {
          const str = "" + val;
          appendStatic(buf, str === "" ? " " + mapped : " " + mapped + '="' + escapeHtml(str) + '"');
        } else if (val !== false) {
          const formatted = val === true || val === "" ? " " + mapped : ` ${mapped}="${escapeHtml("" + val)}"`;
          appendStatic(buf, formatted);
        }
      } else {
        const transformedVal = this.transformCode(valSrc, false, false);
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

    if (isVoid) {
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
      const val = lit.value;
      if (val != null && typeof val !== "boolean") {
        appendStatic(buf, typeof val === "number" ? "" + val : escapeHtml(val));
      }
      return;
    }
    if (childSrc.startsWith("__bj_h(") && skipBalanced(childSrc, 6, 40, 41) === childSrc.length) {
      const savedLen = buf.strings.length;
      const savedTail = buf.strings[savedLen - 1];
      const savedExpr = buf.exprs.length;
      if (this.tryInlineCall(splitTopLevel(childSrc, 6, childSrc.length), buf)) return;
      buf.strings.length = savedLen;
      buf.strings[savedLen - 1] = savedTail;
      buf.exprs.length = savedExpr;
    }
    this.usedExpr = true;
    appendExpr(buf, `__bj_e(${this.transformCode(childSrc, false, true)})`);
  }

  /**
   * Transform JSX calls to tpl(). When `allowTopLevel` is false (component props/children or variable
   * assignments), the outermost element stays a real VNode so libraries can cloneElement/filter/count/inspect
   * it, while inner children of intrinsic HTML tags are still precompiled.
   */
  transformCode(src: string, inSvg: boolean, allowTopLevel: boolean): string {
    if (!src.includes("__bj_h(")) return src;
    let out = "";
    let last = 0;
    let index = 0;
    let prevToken = "";

    while (index < src.length) {
      const start = index;
      const step = scanNonPunct(src, index, src.length, prevToken);
      if (!step) {
        prevToken = src[index++];
        continue;
      }
      const [nextIndex, token] = step;
      if (token === "__bj_h" && prevToken !== "." && prevToken !== "function") {
        let parenPos = nextIndex;
        while (parenPos < src.length && isSpace(src.charCodeAt(parenPos))) parenPos++;
        if (src.charCodeAt(parenPos) === 40) {
          const callEnd = skipBalanced(src, parenPos, 40, 41);
          const args = splitTopLevel(src, parenPos, callEnd);
          const tagLit = args.length > 0 ? parseStringLiteral(args[0]) : null;
          const isComponent = tagLit === null && args[0] !== "__bj_f";
          const childSvg = inSvg ? tagLit !== "foreignObject" : tagLit === "svg";
          // Variable assignments (`const el = <button/>`) may be passed to components that clone/inspect them.
          const canInlineHere = allowTopLevel && prevToken !== "=" && !inSvg;

          if (canInlineHere) {
            const buf: TemplateBuf = { strings: [""], exprs: [] };
            if (this.tryInlineCall(args, buf)) {
              this.used = true;
              const tplName = this.internTemplate(buf.strings);
              const replacement = buf.exprs.length
                ? `__bj_t(${tplName}, [${buf.exprs.join(", ")}])`
                : `__bj_t(${tplName})`;
              out += src.slice(last, start) + replacement;
              last = index = callEnd;
              prevToken = ")";
              continue;
            }
          }

          // Keep component props/children and outer Fragment children real; intrinsic HTML children stay precompiled.
          const mappedArgs = args.map((arg, argIdx) => {
            if (argIdx === 0) return arg;
            const isComponent = tagLit === null && args[0] !== "__bj_f";
            if (isComponent) return this.transformCode(arg, childSvg, false);
            if (args[0] === "__bj_f") return this.transformCode(arg, childSvg, allowTopLevel);
            // Intrinsic HTML element: props stay real, children are safe to precompile.
            return this.transformCode(arg, childSvg, argIdx >= 2);
          });
          out += src.slice(last, start) + `__bj_h(${mappedArgs.join(", ")})`;
          last = index = callEnd;
          prevToken = ")";
          continue;
        }
      }
      index = nextIndex;
      prevToken = token;
    }
    return last === 0 ? src : out + src.slice(last);
  }
}

const CUSTOM_JSX_PRAGMA = /@jsxImportSource\s+(?!preact\b)|@jsx\s+/;
const DYNAMIC_VNODE_FILE = /\bisland\s*\(\s*import\.meta\b|\bcloneElement\b|\bChildren\./;

export function precompileJsx(source: string, isTsx: boolean): string | null {
  if (CUSTOM_JSX_PRAGMA.test(source) || DYNAMIC_VNODE_FILE.test(source)) return null;
  let shebang = "";
  let input = source;
  if (source.startsWith("#!")) {
    const newline = source.indexOf("\n");
    if (newline === -1) return null;
    shebang = source.slice(0, newline + 1);
    input = source.slice(newline + 1);
  }
  let lowered: string;
  try {
    lowered = getTranspiler(isTsx).transformSync(input);
  } catch {
    return null;
  }
  if (!lowered.includes("__bj_h(")) return null;
  const compiler = new Compiler();
  const body = compiler.transformCode(lowered, false, true);
  const imports = ["h as __bj_h", "Fragment as __bj_f"];
  if (compiler.used) imports.push("tpl as __bj_t");
  if (compiler.usedAttr) imports.push("attr as __bj_a");
  if (compiler.usedAttrEnum) imports.push("attrEnum as __bj_ae");
  if (compiler.usedAttrStyle) imports.push("attrStyle as __bj_s");
  if (compiler.usedExpr) imports.push("expr as __bj_e");
  let header = `${shebang}import { ${imports.join(", ")} } from ${RUNTIME_SPECIFIER};\n`;
  for (let i = 0; i < compiler.templates.length; i++) {
    header += `const __bj_t${i} = ${JSON.stringify(compiler.templates[i])};\n`;
  }
  return header + body;
}

const PLUGIN_KEY = Symbol.for("bloodjet.jsxPrecompile");

export function jsxPrecompilePlugin(): Bun.BunPlugin {
  return {
    name: "bloodjet-jsx-precompile",
    setup(build) {
      build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => {
        const isTsx = args.path.endsWith(".tsx");
        const source = await Bun.file(args.path).text();
        if (args.path.includes("/node_modules/")) return { contents: source, loader: isTsx ? "tsx" : "jsx" };
        const compiled = precompileJsx(source, isTsx);
        return compiled === null
          ? { contents: source, loader: isTsx ? "tsx" : "jsx" }
          : { contents: compiled, loader: "js" };
      });
    },
  };
}

export function enableJsxPrecompile() {
  if (process.browser || Reflect.get(globalThis, PLUGIN_KEY)) return;
  Reflect.set(globalThis, PLUGIN_KEY, true);
  Bun.plugin(jsxPrecompilePlugin());
}
