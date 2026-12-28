import {
  ENUM_ATTRS,
  escapeHtml,
  HTML_LOWER,
  INVALID_NAME,
  RUNTIME_SPECIFIER,
  SVG_CAMEL,
  VOID_TAGS,
  XML_NS,
  type TplOp,
} from "./jsx-runtime";
import {
  isSpace,
  parsePropsObject,
  parseStaticLiteral,
  parseStringLiteral,
  scanNonPunct,
  skipBalanced,
  splitTopLevel,
} from "./jsx-scan";

export {
  attr,
  attrEnum,
  attrStyle,
  describeInvalidObject,
  ENUM_ATTRS,
  escapeHtml,
  expr,
  Fragment,
  getTplNode,
  h,
  HTML_LOWER,
  INVALID_NAME,
  styleObjToCss,
  SVG_CAMEL,
  tpl,
  TplVNode,
  unwrapSignal,
  VNODE_SYMBOL,
  VOID_TAGS,
  XML_NS,
  type TplMaterializer,
  type TplOp,
} from "./jsx-runtime";
export { scanNonPunct } from "./jsx-scan";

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
    let hasRawHtml = false;
    for (const { key } of entries) {
      if (key === "children") return null;
      if (key === "dangerouslySetInnerHTML") {
        if (hasRawHtml) return null;
        hasRawHtml = true;
        continue;
      }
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
    if (hasRawHtml && (isVoid || childArgs.length > 0)) return null;
    if (isVoid && childArgs.length > 0) {
      for (const child of childArgs) {
        const lit = parseStaticLiteral(child);
        if (!lit.ok || (lit.value != null && typeof lit.value !== "boolean" && lit.value !== "")) return null;
      }
    }

    let keySrc: string | undefined;
    let refSrc: string | undefined;
    let rawHtmlSrc: string | undefined;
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
      if (key === "dangerouslySetInnerHTML") {
        rawHtmlSrc = valSrc;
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

    if (isVoid) {
      const propsCode = matProps.length ? `{ ${matProps.join(", ")} }` : "null";
      appendStatic(buf, "/>");
      return { mat: `__bj_h(${JSON.stringify(tag)}, ${propsCode})`, keySrc, refSrc };
    }

    appendStatic(buf, ">");
    const matChildren: string[] = [];
    if (rawHtmlSrc !== undefined) {
      const rawEntries = parsePropsObject(rawHtmlSrc);
      if (rawEntries && rawEntries.length === 1 && rawEntries[0]!.key === "__html") {
        const htmlExpr = rawEntries[0]!.valSrc;
        const lit = parseStaticLiteral(htmlExpr);
        if (lit.ok && typeof lit.value === "string") {
          appendStatic(buf, lit.value);
          matProps.push(`"dangerouslySetInnerHTML": { __html: ${htmlExpr} }`);
        } else {
          const idx = addSlot(buf, this.transformCode(htmlExpr, false, false), 3);
          matProps.push(`"dangerouslySetInnerHTML": { __html: e[${idx}] }`);
        }
      } else {
        const idx = addSlot(buf, this.transformCode(rawHtmlSrc, false, false), 2);
        matProps.push(`"dangerouslySetInnerHTML": e[${idx}]`);
      }
    } else {
      for (const child of childArgs) matChildren.push(this.emitChild(child, buf));
    }
    appendStatic(buf, "</" + tag + ">");
    const propsCode = matProps.length ? `{ ${matProps.join(", ")} }` : "null";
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

const USE_CLIENT_DIRECTIVE_RE = /^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*))*["']use client["']\s*;?/;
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
        if (
          source.includes("use client") &&
          USE_CLIENT_DIRECTIVE_RE.test(source) &&
          !/\b(?:island|enhance)\s*\(/.test(source)
        ) {
          throw new Error(
            `"${args.path}:1" uses "use client" without island(). Export default island(import.meta, Component) instead.`,
          );
        }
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
