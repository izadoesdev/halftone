import { Fragment, h, options, type VNode } from "preact";
import { RAW_HTML, readyHtml } from "./internal";
import { isScriptUrl } from "./script-url";
import { unwrapSignal } from "./signal";

const ESCAPE_RE = /["&<]/;

export function escapeHtml(text: string): string {
  const first = text.search(ESCAPE_RE);
  if (first < 0) return text;
  let out = "";
  let last = 0;
  for (let i = first; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const rep = code === 34 ? "&quot;" : code === 38 ? "&amp;" : code === 60 ? "&lt;" : "";
    if (!rep) continue;
    if (i !== last) out += text.slice(last, i);
    out += rep;
    last = i + 1;
  }
  return out + text.slice(last);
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

export function attr(name: string, raw: unknown): string {
  const value = unwrapSignal(raw);
  if (value == null || value === false || (typeof value === "function" && name !== "class")) return "";
  if (value === true || value === "") return " " + name;
  const text = "" + value;
  return isScriptUrl(name, text) ? "" : " " + name + '="' + escapeHtml(text) + '"';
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

export function invalidChildError(value: unknown): TypeError {
  const kind = typeof value;
  if (kind === "function") {
    const fnName = (value as { name?: string }).name || "anonymous";
    return new TypeError(
      `Functions are not valid JSX children (got function "${fnName}"). Did you mean <${fnName} />?`,
    );
  }
  if (kind === "symbol") return new TypeError(`Symbols are not valid JSX children (got ${String(value)}).`);
  const found = describeInvalidObject(value as object);
  return new TypeError(
    `Objects are not valid JSX children (found ${found}). Render a string, number, or JSX element instead.`,
  );
}

export const VNODE_SYMBOL = Symbol.for("pv");
let vnodeCounter = 0;

/** What fills a gap: 0 a child, 1 nothing, 2 raw HTML, or the name of an attribute. */
export type TplOp = 0 | 1 | 2 | string;

/** An element as the compiler found it in the source. Each render only adds the values for the gaps. */
export interface Template {
  /** The HTML around the gaps. */
  strings: readonly string[];
  /** What fills each gap. Without it, all of them are children. */
  ops: readonly TplOp[] | undefined;
  /** Makes the element as `h` would, for code that looks inside. */
  element: ((values: any) => VNode) | undefined;
  /** Writes the element at once, or returns null when a value needs the renderer. */
  write: (values: any, store?: RawHtmlStore) => string | null;
  /** Puts the values in the order of the gaps. The code of a site names each value, so none can move to another gap. */
  list: ((values: any) => unknown[]) | undefined;
}

/** A template around HTML that is ready, with a child in each gap. Its values are a list already. */
export const htmlTemplate = (strings: readonly string[]): Template => ({
  strings,
  ops: undefined,
  element: undefined,
  write: () => (strings.length === 1 ? strings[0]! : null),
  list: undefined,
});

/** For a template: the HTML of a child, or null when it needs the renderer. */
export function childText(value: unknown): string | null {
  if (typeof value === "string") return escapeHtml(value);
  if (value == null || typeof value === "boolean") return "";
  return typeof value === "number" || typeof value === "bigint" ? "" + value : null;
}

/** For a template: what goes between the quotes of an attribute, or null when it needs the renderer. */
export function attrText(name: string, value: unknown): string | null {
  if (typeof value === "string") return value && !isScriptUrl(name, value) ? escapeHtml(value) : null;
  return typeof value === "number" || typeof value === "bigint" ? "" + value : null;
}

const COMMENT_MARKS = ["$i:", "/$i", "$l:", "$s", "/$s", "$m", "/$m", "$h"];
/** Whether this is the text of a comment that Bloodjet wrote for the browser. */
export const isCommentMark = (text: string): boolean => COMMENT_MARKS.some((mark) => text.startsWith(mark));

/** To a browser `<!x>` and `</$x>` are comments too, with the same text as `<!--x-->`. */
const COMMENT_STARTS = ["<!--", "<!", "</"];

/**
 * The `__html` of a `dangerouslySetInnerHTML`. A sanitizer may keep comments, and one could read like a mark of ours, so
 * a space goes before such a text. Nothing else in the HTML changes.
 */
export function siteHtml(html: unknown): string {
  const value = unwrapSignal(html);
  let text = value == null ? "" : String(value);
  for (const start of COMMENT_STARTS) {
    if (!text.includes(`${start}$`) && !text.includes(`${start}/$`)) continue;
    for (const mark of COMMENT_MARKS) text = text.replaceAll(start + mark, `${start} ${mark}`);
  }
  return text;
}

/**
 * Marks a `dangerouslySetInnerHTML` where its author wrote it. No JSON and no other data of a request has a symbol as
 * a key, so none of it can pass for raw HTML, whichever gap it ends up in.
 */
export const markRawHtml = (props: unknown): { [RAW_HTML]: unknown } => ({ [RAW_HTML]: props });

/** The value of a `dangerouslySetInnerHTML` that `markRawHtml` marked. Anything else throws. */
export function rawHtmlProps(value: unknown): unknown {
  if (value === null || typeof value !== "object" || !(RAW_HTML in value)) {
    throw new Error("A value that is not marked as raw HTML can't be written as such");
  }
  return value[RAW_HTML];
}

/** Keeps HTML that the site did not write apart from the page while the page is made, see foreign-html.ts. */
export type RawHtmlStore = { keep(html: string): string };

/** Writes the gap between the attributes of an element and the end of its raw HTML. */
export function rawHtml(value: unknown, store?: RawHtmlStore): string {
  const props = rawHtmlProps(value);
  if (props === null || typeof props !== "object") return ">";
  const html = siteHtml((unwrapSignal(props) as { __html?: unknown } | null)?.__html);
  return ">" + (store ? store.keep(html) : html);
}

function materializeTpl(node: TplVNode): VNode {
  const { element, strings } = node._t!;
  const values = node._e;
  // Clear template metadata first so Bloodjet SSR renders the materialized (and possibly mutated) real VNode.
  node._t = null;
  node._e = undefined;
  const real = element ? element(values) : readyHtml(strings, values as unknown[] | undefined);
  Object.defineProperty(node, "type", { value: real.type, enumerable: true, writable: true, configurable: true });
  Object.defineProperty(node, "props", { value: real.props, enumerable: true, writable: true, configurable: true });
  if (node.key === undefined && real.key !== undefined) node.key = real.key;
  if (node.ref === undefined && real.ref !== undefined) node.ref = real.ref;
  return real;
}

export class TplVNode {
  _t: Template | null;
  _e: unknown;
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

  constructor(template: Template, values: unknown, key: unknown, ref: unknown) {
    this._t = template;
    this._e = values;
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
  return v.constructor === VNODE_SYMBOL && v._t != null ? v : null;
}

export function tpl(template: Template, values?: unknown, key?: unknown, ref?: unknown): VNode {
  return new TplVNode(template, values, key, ref) as unknown as VNode;
}

export { Fragment, h };
/** Like `h`, but the element takes the props object as it is, so nothing else may hold that object. */
export { jsx as component } from "preact/jsx-runtime";

export const INVALID_NAME = /[\s\n\\/='"\0<>]/;
export const XML_NS = /^(xlink|xmlns|xml)([A-Z])/;
export const HTML_LOWER =
  /^(?:accessK|auto[A-Z]|cell|ch|col|cont|cross|dateT|encT|form[A-Z]|frame|hrefL|inputM|maxL|minL|noV|playsI|popoverT|readO|rowS|src[A-Z]|tabI|useM|item[A-Z])/;
export const SVG_CAMEL =
  /^ac|^ali|arabic|basel|cap|clipPath$|clipRule$|color|dominant|enable|fill|flood|font|glyph[^R]|horiz|image|letter|lighting|marker[^WUH]|overline|panose|pointe|paint|rendering|shape|stop|strikethrough|stroke|text[^L]|transform|underline|unicode|units|^v[^i]|^w|^xH/;
export const ENUM_ATTRS = new Set(["draggable", "spellcheck"]);
export const SUBMIT_HANDLER = /^onsubmit(?:capture)?$/i;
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
