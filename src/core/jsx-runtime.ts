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

export function describeInvalidObject(value: object): string {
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
  const found = describeInvalidObject(value as object);
  throw new TypeError(
    `Objects are not valid JSX children (found ${found}). Render a string, number, or JSX element instead.`,
  );
}

export const VNODE_SYMBOL = Symbol.for("pv");
let vnodeCounter = 0;

export type TplOp = 0 | 1 | 2 | 3 | string;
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

export const RUNTIME_SPECIFIER = JSON.stringify(import.meta.path);
