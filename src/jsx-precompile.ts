import { Fragment, h, isValidElement, options, type VNode } from "preact";

const ESC_RE = /["&<]/;
export function escapeHtml(s: string): string {
  if (!s.length || !ESC_RE.test(s)) return s;
  let out = "",
    last = 0,
    i = 0;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const rep = c === 34 ? "&quot;" : c === 38 ? "&amp;" : c === 60 ? "&lt;" : "";
    if (!rep) continue;
    if (i !== last) out += s.slice(last, i);
    out += rep;
    last = i + 1;
  }
  return last !== i ? out + s.slice(last, i) : out;
}

const STYLE_CACHE = new Map<string, string>();
const UPPER_RE = /[A-Z]/g;
const UNITLESS = new Set(
  "animation-iteration-count border-image-outset border-image-slice border-image-width box-flex box-flex-group box-ordinal-group column-count fill-opacity flex flex-grow flex-negative flex-order flex-positive flex-shrink flood-opacity font-weight grid-column grid-row line-clamp line-height opacity order orphans stop-opacity stroke-dasharray stroke-dashoffset stroke-miterlimit stroke-opacity stroke-width tab-size widows z-index zoom".split(
    " ",
  ),
);

function styleObjToCss(obj: Record<string, unknown>): string | undefined {
  let css = "";
  for (const prop in obj) {
    const val = obj[prop];
    if (val != null && val !== "") {
      let name = prop[0] === "-" ? prop : STYLE_CACHE.get(prop);
      if (name === undefined) {
        name = prop.replace(UPPER_RE, "-$&").toLowerCase();
        if (STYLE_CACHE.size < 512) STYLE_CACHE.set(prop, name);
      }
      css +=
        name + ":" + val + (typeof val === "number" && !name.startsWith("--") && !UNITLESS.has(name) ? "px;" : ";");
    }
  }
  return css || undefined;
}

const unwrapSignal = (v: unknown) =>
  v !== null && typeof v === "object" && typeof (v as { peek?: unknown }).peek === "function" && "value" in v
    ? (v as { value: unknown }).value
    : v;

export function attr(name: string, raw: unknown): string {
  const v = unwrapSignal(raw);
  if (v == null || v === false || (typeof v === "function" && name !== "class")) return "";
  return v === true || v === "" ? " " + name : " " + name + '="' + escapeHtml("" + v) + '"';
}

export function attrEnum(name: string, raw: unknown): string {
  const v = unwrapSignal(raw);
  if (v == null || typeof v === "function") return "";
  const s = "" + v;
  return s === "" ? " " + name : " " + name + '="' + escapeHtml(s) + '"';
}

export function attrStyle(raw: unknown): string {
  let v = unwrapSignal(raw);
  if (v == null || v === false || typeof v === "function") return "";
  if (typeof v === "object" && (v = styleObjToCss(v as Record<string, unknown>)) === undefined) return "";
  return v === true || v === "" ? " style" : ' style="' + escapeHtml("" + v) + '"';
}

export function expr(raw: unknown): unknown {
  const v = unwrapSignal(raw);
  if (v == null || typeof v === "boolean" || typeof v === "function") return null;
  const t = typeof v;
  if (t === "number") return "" + v;
  if (t === "string") return escapeHtml(v as string);
  return t === "object" ? (Array.isArray(v) || isValidElement(v) ? v : null) : escapeHtml("" + v);
}

const VNODE_SYMBOL = Symbol.for("pv");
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

const INVALID_NAME = /[\s\n\\/='"\0<>]/;
const XML_NS = /^(xlink|xmlns|xml)([A-Z])/;
const HTML_LOWER =
  /^(?:accessK|auto[A-Z]|cell|ch|col|cont|cross|dateT|encT|form[A-Z]|frame|hrefL|inputM|maxL|minL|noV|playsI|popoverT|readO|rowS|src[A-Z]|tabI|useM|item[A-Z])/;
const SVG_CAMEL =
  /^ac|^ali|arabic|basel|cap|clipPath$|clipRule$|color|dominant|enable|fill|flood|font|glyph[^R]|horiz|image|letter|lighting|marker[^WUH]|overline|panose|pointe|paint|rendering|shape|stop|strikethrough|stroke|text[^L]|transform|underline|unicode|units|^v[^i]|^w|^xH/;
const ENUM_ATTRS = new Set(["draggable", "spellcheck"]);
const VOID_TAGS = new Set(
  "area base br col command embed hr img input keygen link meta param source track wbr".split(" "),
);
const BAIL_TAGS = new Set(
  "svg foreignObject select option textarea g path circle rect line polygon polyline ellipse defs clipPath linearGradient radialGradient stop use symbol mask pattern marker filter text tspan textPath switch desc animate animateTransform animateMotion set mpath view font-face".split(
    " ",
  ),
);
const REGEX_PREV = new Set("return case throw in of typeof void delete new else do yield await".split(" "));

let transpilerTSX: Bun.Transpiler | undefined;
let transpilerJSX: Bun.Transpiler | undefined;
const getTranspiler = (isTsx: boolean) => {
  const mk = (loader: "tsx" | "jsx") =>
    new Bun.Transpiler({
      loader,
      target: "bun",
      tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__bj_h", jsxFragmentFactory: "__bj_f" } },
    });
  return isTsx ? (transpilerTSX ??= mk("tsx")) : (transpilerJSX ??= mk("jsx"));
};

const RUNTIME_SPECIFIER = JSON.stringify(import.meta.path);
const isIdentStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isIdentPart = (c: number) => isIdentStart(c) || (c >= 48 && c <= 57);
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

function skipString(src: string, i: number, q: number): number {
  for (i++; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 92) i++;
    else if (c === q) return i + 1;
  }
  return i;
}

function skipRegex(src: string, i: number): number {
  let cls = false;
  for (i++; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 92) i++;
    else if (c === 91) cls = true;
    else if (c === 93) cls = false;
    else if (c === 47 && !cls) {
      for (i++; i < src.length && isIdentPart(src.charCodeAt(i)); i++);
      return i;
    }
  }
  return i;
}

function skipTemplate(src: string, i: number): number {
  for (i++; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 92) i++;
    else if (c === 96) return i + 1;
    else if (c === 36 && src.charCodeAt(i + 1) === 123) i = skipBalanced(src, i + 1, 123, 125) - 1;
  }
  return i;
}

function canStartRegex(prev: string): boolean {
  if (!prev) return true;
  const last = prev.charCodeAt(prev.length - 1);
  if (last === 41 || last === 93 || prev === "++" || prev === "--") return false;
  if (isIdentStart(prev.charCodeAt(0))) return REGEX_PREV.has(prev);
  return !(last >= 48 && last <= 57) && last !== 34 && last !== 39 && last !== 96;
}

export function scanNonPunct(src: string, i: number, limit: number, prev: string): [number, string] | null {
  const c = src.charCodeAt(i);
  if (isSpace(c)) return [i + 1, prev];
  if (c === 34 || c === 39) return [Math.min(limit, skipString(src, i, c)), '"'];
  if (c === 96) return [Math.min(limit, skipTemplate(src, i)), "`"];
  if (c === 47) {
    const n = src.charCodeAt(i + 1);
    if (n === 47) {
      for (i += 2; i < limit && src.charCodeAt(i) !== 10; i++);
      return [i, prev];
    }
    if (n === 42) {
      const e = src.indexOf("*/", i + 2);
      return [e === -1 || e + 2 > limit ? limit : e + 2, prev];
    }
    if (canStartRegex(prev)) return [Math.min(limit, skipRegex(src, i)), ")"];
  }
  if (isIdentStart(c)) {
    const s = i++;
    while (i < limit && isIdentPart(src.charCodeAt(i))) i++;
    return [i, src.slice(s, i)];
  }
  if (c >= 48 && c <= 57) {
    const s = i++;
    while (i < limit && (isIdentPart(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
    return [i, src.slice(s, i)];
  }
  if ((c === 43 && src.charCodeAt(i + 1) === 43) || (c === 45 && src.charCodeAt(i + 1) === 45))
    return [i + 2, src.slice(i, i + 2)];
  return null;
}

function skipBalanced(src: string, i: number, open: number, close: number): number {
  let depth = 0,
    prev = "";
  while (i < src.length) {
    const step = scanNonPunct(src, i, src.length, prev);
    if (step) {
      [i, prev] = step;
      continue;
    }
    const c = src.charCodeAt(i);
    if (c === open) depth++;
    else if (c === close && --depth === 0) return i + 1;
    prev = src[i++];
  }
  return i;
}

function splitTopLevel(src: string, start: number, end: number): string[] {
  const out: string[] = [];
  const limit = end - 1;
  let i = start + 1,
    itemStart = i,
    p = 0,
    b = 0,
    r = 0,
    prev = "";
  while (i < limit) {
    const step = scanNonPunct(src, i, limit, prev);
    if (step) {
      [i, prev] = step;
      continue;
    }
    const c = src.charCodeAt(i);
    if (c === 40) p++;
    else if (c === 41) p--;
    else if (c === 91) b++;
    else if (c === 93) b--;
    else if (c === 123) r++;
    else if (c === 125) r--;
    else if (c === 44 && !p && !b && !r) {
      const piece = src.slice(itemStart, i).trim();
      if (piece) out.push(piece);
      itemStart = i + 1;
    }
    prev = src[i++];
  }
  const tail = src.slice(itemStart, limit).trim();
  if (tail) out.push(tail);
  return out;
}

function parseStringLiteral(exprSrc: string): string | null {
  if (exprSrc.length < 2) return null;
  const q = exprSrc.charCodeAt(0);
  if ((q !== 34 && q !== 39) || skipString(exprSrc, 0, q) !== exprSrc.length) return null;
  let raw = exprSrc;
  if (q === 39) {
    let inner = "";
    for (let i = 1; i < exprSrc.length - 1; i++) {
      const c = exprSrc[i];
      if (c === "\\") {
        const next = exprSrc[++i];
        inner += next === "'" ? "'" : next === '"' ? '\\"' : "\\" + next;
      } else inner += c === '"' ? '\\"' : c;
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
function parseStaticLiteral(s: string): StaticLit {
  if (s === "null") return { ok: true, value: null };
  if (s === "undefined" || s === "void 0") return { ok: true, value: undefined };
  if (s === "true") return { ok: true, value: true };
  if (s === "false") return { ok: true, value: false };
  const str = parseStringLiteral(s);
  if (str !== null) return { ok: true, value: str };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return { ok: true, value: n };
  }
  return { ok: false };
}

function parsePropsObject(propsSrc: string): { key: string; valSrc: string }[] | null {
  if (propsSrc === "null" || propsSrc === "undefined" || propsSrc === "void 0") return [];
  if (!propsSrc.startsWith("{") || !propsSrc.endsWith("}") || skipBalanced(propsSrc, 0, 123, 125) !== propsSrc.length)
    return null;
  const byKey = new Map<string, string>();
  for (const item of splitTopLevel(propsSrc, 0, propsSrc.length)) {
    if (item.startsWith("...") || item.startsWith("[")) return null;
    let i = 0,
      key: string | null = null;
    const c = item.charCodeAt(0);
    if (c === 34 || c === 39) {
      i = skipString(item, 0, c);
      key = parseStringLiteral(item.slice(0, i));
    } else if (isIdentStart(c)) {
      while (i < item.length && isIdentPart(item.charCodeAt(i))) i++;
      key = item.slice(0, i);
    } else return null;
    if (key === null) return null;
    while (i < item.length && isSpace(item.charCodeAt(i))) i++;
    const valSrc = i === item.length ? key : item.charCodeAt(i) === 58 ? item.slice(i + 1).trim() : "";
    if (!valSrc) return null;
    byKey.set(key, valSrc);
  }
  return [...byKey].map(([key, valSrc]) => ({ key, valSrc }));
}

type TemplateBuf = { strings: string[]; exprs: string[] };
const appendStatic = (buf: TemplateBuf, text: string) => {
  buf.strings[buf.strings.length - 1] += text;
};
const appendExpr = (buf: TemplateBuf, code: string) => {
  buf.exprs.push(code);
  buf.strings.push("");
};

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

    let hasFor = false,
      hasClass = false;
    for (const { key } of entries) {
      if (key === "dangerouslySetInnerHTML" || key === "children") return false;
      if (key === "panose1" || (/[A-Z]/.test(key) && SVG_CAMEL.test(key) && !HTML_LOWER.test(key) && !XML_NS.test(key)))
        return false;
      if (key === "for") hasFor = true;
      else if (key === "class") hasClass = true;
    }
    const isVoid = VOID_TAGS.has(tag);
    if (isVoid && childArgs.length) {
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
        const v = lit.value;
        if (v == null) continue;
        if (isEnum) {
          const s = "" + v;
          appendStatic(buf, s === "" ? " " + mapped : " " + mapped + '="' + escapeHtml(s) + '"');
        } else if (v !== false)
          appendStatic(buf, v === true || v === "" ? " " + mapped : " " + mapped + '="' + escapeHtml("" + v) + '"');
      } else {
        const tv = this.transformCode(valSrc, false);
        if (mapped === "style") {
          this.usedAttrStyle = true;
          appendExpr(buf, `__bj_s(${tv})`);
        } else if (isEnum) {
          this.usedAttrEnum = true;
          appendExpr(buf, `__bj_ae(${JSON.stringify(mapped)},${tv})`);
        } else {
          this.usedAttr = true;
          appendExpr(buf, `__bj_a(${JSON.stringify(mapped)},${tv})`);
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
      const v = lit.value;
      if (v != null && typeof v !== "boolean") appendStatic(buf, typeof v === "number" ? "" + v : escapeHtml(v));
      return;
    }
    if (childSrc.startsWith("__bj_h(") && skipBalanced(childSrc, 6, 40, 41) === childSrc.length) {
      const savedLen = buf.strings.length,
        savedTail = buf.strings[savedLen - 1],
        savedExpr = buf.exprs.length;
      if (this.tryInlineCall(splitTopLevel(childSrc, 6, childSrc.length), buf)) return;
      buf.strings.length = savedLen;
      buf.strings[savedLen - 1] = savedTail;
      buf.exprs.length = savedExpr;
    }
    this.usedExpr = true;
    appendExpr(buf, `__bj_e(${this.transformCode(childSrc, false)})`);
  }

  transformCode(src: string, inSvg: boolean): string {
    if (!src.includes("__bj_h(")) return src;
    let out = "",
      last = 0,
      i = 0,
      prev = "";
    while (i < src.length) {
      const start = i;
      const step = scanNonPunct(src, i, src.length, prev);
      if (!step) {
        prev = src[i++];
        continue;
      }
      const [nextI, tok] = step;
      if (tok === "__bj_h" && prev !== "." && prev !== "function") {
        let j = nextI;
        while (j < src.length && isSpace(src.charCodeAt(j))) j++;
        if (src.charCodeAt(j) === 40) {
          const callEnd = skipBalanced(src, j, 40, 41);
          const args = splitTopLevel(src, j, callEnd);
          const tagLit = args.length ? parseStringLiteral(args[0]) : null;
          const childSvg = inSvg ? tagLit !== "foreignObject" : tagLit === "svg";
          if (!inSvg) {
            const buf: TemplateBuf = { strings: [""], exprs: [] };
            if (this.tryInlineCall(args, buf)) {
              this.used = true;
              const name = this.internTemplate(buf.strings);
              out +=
                src.slice(last, start) +
                (buf.exprs.length ? `__bj_t(${name},[${buf.exprs.join(",")}])` : `__bj_t(${name})`);
              last = i = callEnd;
              prev = ")";
              continue;
            }
          }
          const isComp = tagLit === null && args[0] !== "__bj_f";
          const keepKids = isComp && args.length >= 2 && /\basChild\b/.test(args[1]);
          const mapped = args.map((a, i) =>
            i === 0 || (isComp && i === 1) || (keepKids && i >= 2) ? a : this.transformCode(a, childSvg),
          );
          out += src.slice(last, start) + `__bj_h(${mapped.join(",")})`;
          last = i = callEnd;
          prev = ")";
          continue;
        }
      }
      i = nextI;
      prev = tok;
    }
    return last === 0 ? src : out + src.slice(last);
  }
}

const CUSTOM_JSX_PRAGMA = /@jsxImportSource\s+(?!preact\b)|@jsx\s+/;
const DYNAMIC_VNODE_FILE = /\bisland\s*\(\s*import\.meta\b|\bcloneElement\b|\bChildren\./;

export function precompileJsx(source: string, isTsx: boolean): string | null {
  if (CUSTOM_JSX_PRAGMA.test(source) || DYNAMIC_VNODE_FILE.test(source)) return null;
  let shebang = "",
    input = source;
  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    if (nl === -1) return null;
    shebang = source.slice(0, nl + 1);
    input = source.slice(nl + 1);
  }
  let lowered: string;
  try {
    lowered = getTranspiler(isTsx).transformSync(input);
  } catch {
    return null;
  }
  if (!lowered.includes("__bj_h(")) return null;
  const c = new Compiler();
  const body = c.transformCode(lowered, false);
  const imports = ["h as __bj_h", "Fragment as __bj_f"];
  if (c.used) imports.push("tpl as __bj_t");
  if (c.usedAttr) imports.push("attr as __bj_a");
  if (c.usedAttrEnum) imports.push("attrEnum as __bj_ae");
  if (c.usedAttrStyle) imports.push("attrStyle as __bj_s");
  if (c.usedExpr) imports.push("expr as __bj_e");
  let header = `${shebang}import { ${imports.join(", ")} } from ${RUNTIME_SPECIFIER};\n`;
  for (let i = 0; i < c.templates.length; i++) header += `const __bj_t${i}=${JSON.stringify(c.templates[i])};\n`;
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
        return compiled === null
          ? { contents: source, loader: isTsx ? "tsx" : "jsx" }
          : { contents: compiled, loader: "js" };
      });
    },
  });
}
