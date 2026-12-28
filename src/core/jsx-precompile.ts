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

export type TplOp = 0 | 1 | string;
export type TplMaterializer = (exprs?: unknown[]) => VNode;

function materializeTpl(node: TplVNode): VNode {
  const build = node._m;
  const strings = node._s!;
  const rawExprs = node._e;
  // Clear template metadata first so Bloodjet SSR renders the materialized (and possibly mutated) real VNode.
  node._s = null;
  node._e = undefined;
  node._o = undefined;
  node._m = undefined;
  const real = build
    ? build(rawExprs)
    : (h(
        Fragment,
        (rawExprs ? { tpl: strings, exprs: rawExprs } : { tpl: strings }) as Record<string, unknown>,
      ) as VNode);
  Object.defineProperty(node, "type", { value: real.type, enumerable: true, writable: true, configurable: true });
  Object.defineProperty(node, "props", { value: real.props, enumerable: true, writable: true, configurable: true });
  if (node.key === undefined && real.key !== undefined) node.key = real.key;
  if (node.ref === undefined && real.ref !== undefined) node.ref = real.ref;
  return real;
}

export class TplVNode {
  _s: readonly string[] | null;
  _e: unknown[] | undefined;
  _o: readonly TplOp[] | undefined;
  _m: TplMaterializer | undefined;
  key: unknown;
  ref: unknown;
  __k: unknown = null;
  __: unknown = null;
  __b = 0;
  __e: unknown = null;
  __c: unknown = null;
  __v: number;
  __i = -1;
  __u = 0;

  constructor(
    strings: readonly string[],
    exprs: unknown[] | undefined,
    mat: TplMaterializer | undefined,
    ops: readonly TplOp[] | undefined,
    key: unknown,
    ref: unknown,
  ) {
    this._s = strings;
    this._e = exprs;
    this._o = ops;
    this._m =
      mat ??
      ((e) => h(Fragment, (e ? { tpl: strings, exprs: e } : { tpl: strings }) as Record<string, unknown>) as VNode);
    this.key = key;
    this.ref = ref;
    this.__v = --vnodeCounter;
  }

  get type(): unknown {
    return materializeTpl(this).type;
  }
  set type(value: unknown) {
    materializeTpl(this);
    Object.defineProperty(this, "type", { value, enumerable: true, writable: true, configurable: true });
  }
  get props(): unknown {
    return materializeTpl(this).props;
  }
  set props(value: unknown) {
    materializeTpl(this);
    Object.defineProperty(this, "props", { value, enumerable: true, writable: true, configurable: true });
  }
}

const REACT_ELEMENT_SYMBOL = Symbol.for("react.element");
Object.defineProperty(TplVNode.prototype, "constructor", {
  value: VNODE_SYMBOL,
  writable: true,
  configurable: true,
});
Object.defineProperty(TplVNode.prototype, "$$typeof", {
  value: REACT_ELEMENT_SYMBOL,
  writable: true,
  configurable: true,
});

export function getTplNode(value: unknown): TplVNode | null {
  if (!value || typeof value !== "object") return null;
  const v = value as TplVNode & { constructor?: unknown };
  return v.constructor === VNODE_SYMBOL && v._s != null ? v : null;
}

export function tpl(
  strings: readonly string[],
  exprs?: unknown[],
  mat?: TplMaterializer,
  ops?: readonly TplOp[],
  key?: unknown,
  ref?: unknown,
): VNode {
  return new TplVNode(strings, exprs, mat, ops, key, ref) as unknown as VNode;
}

export { Fragment, h };

// --- Shared HTML/SVG attribute & tag tables (also reused by src/render/ssr.ts) ---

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

type TemplateBuf = {
  strings: string[];
  exprs: string[];
  ops: TplOp[];
  hasSpecialOp: boolean;
};

type InlineResult = {
  mat: string;
  keySrc?: string;
  refSrc?: string;
};

function appendStatic(buf: TemplateBuf, text: string) {
  buf.strings[buf.strings.length - 1] += text;
}

function addSlot(buf: TemplateBuf, code: string, op: TplOp): number {
  const idx = buf.exprs.length;
  buf.exprs.push(code);
  buf.ops.push(op);
  if (op !== 0) buf.hasSpecialOp = true;
  buf.strings.push("");
  return idx;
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
  opsLists: TplOp[][] = [];
  opsMap = new Map<string, string>();
  materializers: string[] = [];
  matMap = new Map<string, string>();
  used = false;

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

  internOps(ops: TplOp[]): string {
    const key = JSON.stringify(ops);
    let name = this.opsMap.get(key);
    if (!name) {
      name = "__bj_o" + this.opsLists.length;
      this.opsLists.push(ops);
      this.opsMap.set(key, name);
    }
    return name;
  }

  internMat(body: string, hasExprs: boolean): string {
    const fnCode = hasExprs ? `(e) => ${body}` : `() => ${body}`;
    let name = this.matMap.get(fnCode);
    if (!name) {
      name = "__bj_m" + this.materializers.length;
      this.materializers.push(fnCode);
      this.matMap.set(fnCode, name);
    }
    return name;
  }

  tryInlineCall(args: string[], buf: TemplateBuf, isRoot: boolean): InlineResult | null {
    if (args.length < 2) return null;
    const [tagRaw, propsRaw] = args;
    const childArgs = args.slice(2);

    if (tagRaw === "__bj_f") {
      if (propsRaw !== "null" && propsRaw !== "undefined" && propsRaw !== "void 0") return null;
      const matChildren: string[] = [];
      for (const child of childArgs) matChildren.push(this.emitChild(child, buf));
      const mat = matChildren.length ? `__bj_h(__bj_f, null, ${matChildren.join(", ")})` : `__bj_h(__bj_f, null)`;
      return { mat };
    }

    const tag = parseStringLiteral(tagRaw);
    if (tag === null || INVALID_NAME.test(tag) || BAIL_TAGS.has(tag) || /^fe[A-Z]/.test(tag)) return null;

    const entries = parsePropsObject(propsRaw);
    if (!entries) return null;

    let hasFor = false;
    let hasClass = false;
    let hasValue = false;
    let hasDefaultValue = false;
    let hasChecked = false;
    let hasDefaultChecked = false;
    for (const { key } of entries) {
      if (key === "dangerouslySetInnerHTML" || key === "children") return null;
      if (
        key === "panose1" ||
        (/[A-Z]/.test(key) && SVG_CAMEL.test(key) && !HTML_LOWER.test(key) && !XML_NS.test(key))
      ) {
        return null;
      }
      if (key === "for") hasFor = true;
      else if (key === "class") hasClass = true;
      else if (key === "value") hasValue = true;
      else if (key === "defaultValue") hasDefaultValue = true;
      else if (key === "checked") hasChecked = true;
      else if (key === "defaultChecked") hasDefaultChecked = true;
    }
    if ((hasValue && hasDefaultValue) || (hasChecked && hasDefaultChecked)) return null;

    const isVoid = VOID_TAGS.has(tag);
    if (isVoid && childArgs.length > 0) {
      for (const child of childArgs) {
        const lit = parseStaticLiteral(child);
        if (!lit.ok || (lit.value != null && typeof lit.value !== "boolean" && lit.value !== "")) return null;
      }
    }

    let keySrc: string | undefined;
    let refSrc: string | undefined;
    const matProps: string[] = [];

    appendStatic(buf, "<" + tag);
    for (const { key, valSrc } of entries) {
      if (isRoot && key === "key") {
        keySrc = this.transformCode(valSrc, false, true);
        continue;
      }
      if (isRoot && key === "ref") {
        refSrc = this.transformCode(valSrc, false, true);
        continue;
      }
      const mapped = mapHtmlAttrName(key, hasFor, hasClass);
      const lit = parseStaticLiteral(valSrc);
      if (mapped === null) {
        // SSR-ignored props (onClick, nested key/ref, __source, etc.) are still preserved for lazy materialization.
        if (lit.ok) {
          matProps.push(`${JSON.stringify(key)}: ${valSrc}`);
        } else {
          const idx = addSlot(buf, this.transformCode(valSrc, false, true), 1);
          matProps.push(`${JSON.stringify(key)}: e[${idx}]`);
        }
        continue;
      }

      const isEnum = key !== "httpEquiv" && (mapped[4] === "-" || ENUM_ATTRS.has(mapped));
      if (lit.ok) {
        matProps.push(`${JSON.stringify(key)}: ${valSrc}`);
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
        const op: TplOp = mapped === "style" ? ":style" : isEnum ? "=" + mapped : mapped;
        const idx = addSlot(buf, this.transformCode(valSrc, false, false), op);
        matProps.push(`${JSON.stringify(key)}: e[${idx}]`);
      }
    }

    const propsCode = matProps.length ? `{ ${matProps.join(", ")} }` : "null";
    if (isVoid) {
      appendStatic(buf, "/>");
      return { mat: `__bj_h(${JSON.stringify(tag)}, ${propsCode})`, keySrc, refSrc };
    }

    appendStatic(buf, ">");
    const matChildren: string[] = [];
    for (const child of childArgs) matChildren.push(this.emitChild(child, buf));
    appendStatic(buf, "</" + tag + ">");
    const mat = matChildren.length
      ? `__bj_h(${JSON.stringify(tag)}, ${propsCode}, ${matChildren.join(", ")})`
      : `__bj_h(${JSON.stringify(tag)}, ${propsCode})`;
    return { mat, keySrc, refSrc };
  }

  emitChild(childSrc: string, buf: TemplateBuf): string {
    const lit = parseStaticLiteral(childSrc);
    if (lit.ok) {
      const val = lit.value;
      if (val != null && typeof val !== "boolean") {
        appendStatic(buf, typeof val === "number" ? "" + val : escapeHtml(val));
      }
      return childSrc;
    }
    if (childSrc.startsWith("__bj_h(") && skipBalanced(childSrc, 6, 40, 41) === childSrc.length) {
      const savedLen = buf.strings.length;
      const savedTail = buf.strings[savedLen - 1];
      const savedExpr = buf.exprs.length;
      const savedHasSpecial = buf.hasSpecialOp;
      const inlined = this.tryInlineCall(splitTopLevel(childSrc, 6, childSrc.length), buf, false);
      if (inlined) return inlined.mat;
      buf.strings.length = savedLen;
      buf.strings[savedLen - 1] = savedTail;
      buf.exprs.length = savedExpr;
      buf.ops.length = savedExpr;
      buf.hasSpecialOp = savedHasSpecial;
    }
    const idx = addSlot(buf, this.transformCode(childSrc, false, true), 0);
    return `e[${idx}]`;
  }

  /**
   * Transform JSX calls to lazy-materializing tpl() VNodes.
   * Direct component props/children stay eager h() calls; every other JSX shape (functions, arrays,
   * objects, spreads, variables, lists) emits a TplVNode that renders via the fast template path in
   * Bloodjet SSR and lazily materializes to the exact real VNode on first `.type`/`.props` read.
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
          const childSvg = inSvg ? tagLit !== "foreignObject" : tagLit === "svg";
          const canInlineHere = allowTopLevel && !inSvg;

          if (canInlineHere) {
            const buf: TemplateBuf = { strings: [""], exprs: [], ops: [], hasSpecialOp: false };
            const inlined = this.tryInlineCall(args, buf, true);
            if (inlined) {
              this.used = true;
              const tplName = this.internTemplate(buf.strings);
              const hasExprs = buf.exprs.length > 0;
              const matName = this.internMat(inlined.mat, hasExprs);
              const callArgs = [tplName, hasExprs ? `[${buf.exprs.join(", ")}]` : "undefined", matName];
              if (buf.hasSpecialOp || inlined.keySrc !== undefined || inlined.refSrc !== undefined) {
                callArgs.push(buf.hasSpecialOp ? this.internOps(buf.ops) : "undefined");
              }
              if (inlined.keySrc !== undefined || inlined.refSrc !== undefined) {
                callArgs.push(inlined.keySrc ?? "undefined");
              }
              if (inlined.refSrc !== undefined) {
                callArgs.push(inlined.refSrc);
              }
              out += src.slice(last, start) + `__bj_t(${callArgs.join(", ")})`;
              last = index = callEnd;
              prevToken = ")";
              continue;
            }
          }

          // Keep direct component props/children eager; intrinsic HTML children and helpers stay precompiled.
          const isComponent = tagLit === null && args[0] !== "__bj_f";
          const mappedArgs = args.map((arg, argIdx) => {
            if (argIdx === 0) return arg;
            if (isComponent) return this.transformCode(arg, childSvg, false);
            if (args[0] === "__bj_f") return this.transformCode(arg, childSvg, allowTopLevel);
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
  let header = `${shebang}import { ${imports.join(", ")} } from ${RUNTIME_SPECIFIER};\n`;
  for (let i = 0; i < compiler.templates.length; i++) {
    header += `const __bj_t${i} = ${JSON.stringify(compiler.templates[i])};\n`;
  }
  for (let i = 0; i < compiler.opsLists.length; i++) {
    header += `const __bj_o${i} = ${JSON.stringify(compiler.opsLists[i])};\n`;
  }
  for (let i = 0; i < compiler.materializers.length; i++) {
    header += `const __bj_m${i} = ${compiler.materializers[i]};\n`;
  }
  return header + body;
}

const PLUGIN_KEY = Symbol.for("bloodjet.jsxPrecompile");

const precompileCache = ((globalThis as Record<symbol, Map<string, { raw: string; out: string | null }>>)[
  Symbol.for("bloodjet.jsxPrecompileCache")
] ??= new Map());
export function precompileJsxCached(file: string, raw: string): string | null {
  const hit = precompileCache.get(file);
  if (hit && hit.raw === raw) return hit.out;
  const out = precompileJsx(raw, file.endsWith(".tsx"));
  if (precompileCache.size >= 2000) precompileCache.clear();
  precompileCache.set(file, { raw, out });
  return out;
}

export function jsxPrecompilePlugin(): Bun.BunPlugin {
  return {
    name: "bloodjet-jsx-precompile",
    setup(build) {
      build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => {
        const isTsx = args.path.endsWith(".tsx");
        const source = await Bun.file(args.path).text();
        if (/[\\/]node_modules[\\/]/.test(args.path)) return { contents: source, loader: isTsx ? "tsx" : "jsx" };
        const compiled = precompileJsxCached(args.path, source);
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
