import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import {
  clientLoaderFor,
  clientProxyForModule,
  hasUseClientDirective,
  isBloodjetInternalPath,
  publishImports,
  resolveClientModule,
} from "./client-boundary";
import { RAW_MODULE } from "./constants";
import {
  ENUM_ATTRS,
  escapeHtml,
  HTML_LOWER,
  INVALID_NAME,
  RUNTIME_SPECIFIER,
  siteHtml,
  SVG_CAMEL,
  VOID_TAGS,
  XML_NS,
  type TplOp,
} from "./jsx-runtime";
import { isScriptUrl } from "./script-url";
import {
  parsePropsObject,
  parseStaticLiteral,
  parseStringLiteral,
  scanNonPunct,
  skipName,
  SourceReader,
  splitTopLevel,
  type Code,
  type Gap,
  type JsxElement,
} from "./jsx-scan";

export {
  attr,
  attrEnum,
  attrStyle,
  describeInvalidObject,
  ENUM_ATTRS,
  escapeHtml,
  Fragment,
  getTplNode,
  h,
  HTML_LOWER,
  htmlTemplate,
  INVALID_NAME,
  styleObjToCss,
  SVG_CAMEL,
  tpl,
  TplVNode,
  VNODE_SYMBOL,
  VOID_TAGS,
  XML_NS,
  type Template,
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
      deadCodeElimination: false,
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
      if (INVALID_NAME.test(raw) || ((raw[0] === "o" || raw[0] === "O") && (raw[1] === "n" || raw[1] === "N")))
        return null;
      if (XML_NS.test(raw)) return raw.replace(XML_NS, "$1:$2").toLowerCase();
      return raw[4] !== "-" && !ENUM_ATTRS.has(raw) && HTML_LOWER.test(raw) ? raw.toLowerCase() : raw;
  }
}

/** The renderer chooses the method of a form that has none written, and has to know whether it holds a password field. */
function needsRenderer(tag: string, entries: { key: string; valSrc: string }[]): boolean {
  if (tag !== "form" && tag !== "input") return false;
  const entry = entries.findLast(({ key }) => key.toLowerCase() === (tag === "form" ? "method" : "type"));
  const literal = entry && parseStaticLiteral(entry.valSrc);
  if (tag === "form") return !literal?.ok || !literal.value;
  return !!literal && (!literal.ok || `${literal.value}`.toLowerCase() === "password");
}

const RUNTIME_NAMES = {
  child: "childText as __bj_x",
  attribute: "attrText as __bj_a",
  style: "attrStyle as __bj_y",
  rawHtml: "rawHtml as __bj_i",
};

class Compiler {
  private readonly gaps: readonly Gap[];
  /** For each element the arguments of its `h` call, in which a name stands for each gap. */
  private readonly calls = new Map<JsxElement, string[]>();
  templates: string[] = [];
  templateMap = new Map<string, string>();
  /** What the code of the templates imports. */
  imports = new Set<string>();
  used = false;
  hasComponent = false;
  hasRawHtml = false;

  constructor(
    readonly source: string,
    transpiler: Bun.Transpiler,
    { elements, gaps }: SourceReader,
  ) {
    this.gaps = gaps;
    // Each element is lowered without those inside it, so no code is lowered or read once per level of nesting.
    const lowered = joinLines(
      transpiler.transformSync(`${LOWERED_START}${elements.map(this.withNames, this).join(", ")}]`),
    );
    const list = lowered.slice(LOWERED_START.length - 1, lowered.lastIndexOf(";"));
    splitTopLevel(list, 0, list.length).forEach((call, i) => {
      this.calls.set(elements[i]!, splitTopLevel(call, call.indexOf("("), call.length));
    });
  }

  private withNames({ start, end, gaps }: JsxElement): string {
    let out = "";
    let last = start;
    for (const gap of gaps) {
      const name = GAP_NAME + gap.id;
      out += this.source.slice(last, gap.start) + ("gaps" in gap.value ? `{${name}}` : name);
      last = gap.end;
    }
    return out + this.source.slice(last, end);
  }

  /** The element that fills a gap, if nothing but that stands in it. */
  private elementAt(name: string): JsxElement | null {
    const gap = name.startsWith(GAP_NAME) ? this.gaps[Number(name.slice(GAP_NAME.length))] : undefined;
    if (!gap) return null;
    if ("gaps" in gap.value) return gap.value;
    const [only] = gap.value.elements;
    return only?.start === gap.start && only.end === gap.end ? only : null;
  }

  internTemplate(buf: TemplateBuf, element: string): string {
    const strings = JSON.stringify(buf.strings);
    const ops = buf.hasSpecialOp ? JSON.stringify(buf.ops) : "void 0";
    const values = buf.exprs.length ? "(e) =>" : "() =>";
    const write = this.writeCode(buf);
    const writeValues = buf.ops.includes(2) ? "(e, store) =>" : values;
    const list = buf.exprs.length ? `(e) => [${buf.exprs.map((_, i) => `e.v${i}`).join(", ")}]` : "void 0";
    const code = `{ strings: ${strings}, ops: ${ops}, element: ${values} ${element}, write: ${writeValues} ${write}, list: ${list} }`;
    let name = this.templateMap.get(code);
    if (!name) {
      name = "__bj_t" + this.templates.length;
      this.templates.push(code);
      this.templateMap.set(code, name);
    }
    return name;
  }

  /** The body of a function that writes the element. It gives up on the first value that needs the renderer. */
  writeCode({ strings, ops }: TemplateBuf): string {
    const children: string[] = [];
    const attributes: string[] = [];
    const parts: string[] = [];
    let text = strings[0]!;
    const add = (code: string) => {
      if (text) parts.push(JSON.stringify(text));
      parts.push(code);
      text = "";
    };
    ops.forEach((op, i) => {
      const value = `e.v${i}`;
      if (op === 0) {
        this.imports.add(RUNTIME_NAMES.child);
        children.push(`const v${i} = __bj_x(${value}); if (v${i} === null) return null;`);
        add(`v${i}`);
      } else if (op === 2) {
        this.imports.add(RUNTIME_NAMES.rawHtml);
        add(`__bj_i(${value}, store)`);
      } else if (op === ":style") {
        this.imports.add(RUNTIME_NAMES.style);
        add(`__bj_y(${value})`);
      } else if (op !== 1) {
        const name = op.startsWith("=") ? op.slice(1) : op;
        this.imports.add(RUNTIME_NAMES.attribute);
        attributes.push(`const v${i} = __bj_a(${JSON.stringify(name)}, ${value}); if (v${i} === null) return null;`);
        text += ` ${name}="`;
        add(`v${i}`);
        text = '"';
      }
      text += strings[i + 1]!;
    });
    if (text || !parts.length) parts.push(JSON.stringify(text));
    return `{ ${[...children, ...attributes].join(" ")} return ${parts.join(" + ")}; }`;
  }

  /**
   * `h` copies the props of every element. Props written out where the element is made are a new object each time that
   * nothing else can reach, so the element gets that object itself. Any other props still go through `h`.
   */
  componentCall(args: string[], childSvg: boolean): string | null {
    const [type, propsSrc = "null", ...children] = args;
    const entries = parsePropsObject(propsSrc);
    if (!entries || children.some((child) => child.startsWith("..."))) return null;
    const props: string[] = [];
    let key = "";
    for (const entry of entries) {
      if (entry.key === "__proto__" || (entry.key === "children" && children.length)) return null;
      const value = this.transformCode(entry.valSrc, childSvg, false);
      if (entry.key === "key") key = value;
      else props.push(`${JSON.stringify(entry.key)}: ${value}`);
    }
    if (children.length) {
      const list = children.map((child) => this.transformCode(child, childSvg, false)).join(", ");
      props.push(children.length > 1 ? `"children": [${list}]` : `"children": ${list}`);
    }
    return `__bj_c(${type}, {${props.join(", ")}}${key && ", " + key})`;
  }

  tryInlineCall(args: string[], buf: TemplateBuf, isRoot: boolean): InlineResult | null {
    if (args.length < 2) return null;
    const [tagRaw, propsRaw] = args;
    const childArgs = args.slice(2);
    // Each gap takes one value. Those of a list in `{...list}` would move all after them to other gaps.
    if (childArgs.some((child) => child.startsWith("..."))) return null;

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
    if (needsRenderer(tag, entries)) return null;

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
          matProps.push(`${JSON.stringify(key)}: e.v${idx}`);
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
        } else if (val !== false && !isScriptUrl(mapped, "" + val)) {
          const formatted = val === true || val === "" ? " " + mapped : ` ${mapped}="${escapeHtml("" + val)}"`;
          appendStatic(buf, formatted);
        }
      } else {
        const op: TplOp = mapped === "style" ? ":style" : isEnum ? "=" + mapped : mapped;
        const idx = addSlot(buf, this.transformCode(valSrc, false, false), op);
        matProps.push(`${JSON.stringify(key)}: e.v${idx}`);
      }
    }

    if (isVoid) {
      const propsCode = matProps.length ? `{ ${matProps.join(", ")} }` : "null";
      appendStatic(buf, "/>");
      return { mat: `__bj_h(${JSON.stringify(tag)}, ${propsCode})`, keySrc, refSrc };
    }

    const matChildren: string[] = [];
    if (rawHtmlSrc !== undefined) {
      const rawEntries = parsePropsObject(rawHtmlSrc);
      const isOnlyHtml = rawEntries?.length === 1 && rawEntries[0]!.key === "__html";
      const lit = isOnlyHtml && parseStaticLiteral(rawEntries[0]!.valSrc);
      // Without a tag nothing in it can be edited by mistake, so it need not be kept apart from the page.
      if (lit && lit.ok && typeof lit.value === "string" && !lit.value.includes("<")) {
        appendStatic(buf, ">" + siteHtml(lit.value));
        matProps.push(`"dangerouslySetInnerHTML": ${rawHtmlSrc}`);
      } else {
        this.hasRawHtml = true;
        const idx = addSlot(buf, `__bj_r(${this.transformCode(rawHtmlSrc, false, false)})`, 2);
        matProps.push(`"dangerouslySetInnerHTML": __bj_p(e.v${idx})`);
      }
    } else {
      appendStatic(buf, ">");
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
    const element = this.elementAt(childSrc);
    if (element) {
      const savedLen = buf.strings.length;
      const savedTail = buf.strings[savedLen - 1];
      const savedExpr = buf.exprs.length;
      const savedHasSpecial = buf.hasSpecialOp;
      const inlined = this.tryInlineCall(this.calls.get(element)!, buf, false);
      if (inlined) return inlined.mat;
      buf.strings.length = savedLen;
      buf.strings[savedLen - 1] = savedTail;
      buf.exprs.length = savedExpr;
      buf.ops.length = savedExpr;
      buf.hasSpecialOp = savedHasSpecial;
    }
    const idx = addSlot(buf, this.transformCode(childSrc, false, true), 0);
    return `e.v${idx}`;
  }

  /** Replaces the elements in code of the author. All other code stays as it was written. */
  transformSource({ start, end, elements }: Code, inSvg: boolean, allowTopLevel: boolean): string {
    let out = "";
    let last = start;
    for (const element of elements) {
      out += this.source.slice(last, element.start) + this.transformElement(element, inSvg, allowTopLevel);
      out += markPosition(element.end);
      last = element.end;
    }
    return out + this.source.slice(last, end);
  }

  transformElement(element: JsxElement, inSvg: boolean, allowTopLevel: boolean): string {
    const args = this.calls.get(element)!;
    const tag = parseStringLiteral(args[0]!);
    const childSvg = inSvg ? tag !== "foreignObject" : tag === "svg";
    if (allowTopLevel && !inSvg) {
      const buf: TemplateBuf = { strings: [""], exprs: [], ops: [], hasSpecialOp: false };
      const inlined = this.tryInlineCall(args, buf, true);
      if (inlined) return this.templateCall(buf, inlined);
    }

    // Keep direct component props/children eager; intrinsic HTML children and helpers stay precompiled.
    const isFragment = args[0] === "__bj_f";
    const isComponent = tag === null && !isFragment;
    const call = isComponent ? this.componentCall(args, childSvg) : null;
    if (call) {
      this.hasComponent = true;
      return call;
    }
    const [type, ...rest] = args;
    const values = rest.map((arg, i) => {
      if (isComponent) return this.transformCode(arg, childSvg, false);
      return this.transformCode(arg, childSvg, isFragment ? allowTopLevel : i > 0);
    });
    return `__bj_h(${[type, ...values].join(", ")})`;
  }

  templateCall(buf: TemplateBuf, { mat, keySrc, refSrc }: InlineResult): string {
    this.used = true;
    const args = [this.internTemplate(buf, mat)];
    // Each value has the name of its gap, so no syntax between them can move one to another gap.
    if (buf.exprs.length) args.push(`{ ${buf.exprs.map((code, i) => `v${i}: ${code}`).join(", ")} }`);
    else if (keySrc !== undefined || refSrc !== undefined) args.push("undefined");
    if (keySrc !== undefined || refSrc !== undefined) args.push(keySrc ?? "undefined");
    if (refSrc !== undefined) args.push(refSrc);
    return `__bj_t(${args.join(", ")})`;
  }

  /** Puts the code of the author back where a name stands for it. */
  transformCode(lowered: string, inSvg: boolean, allowTopLevel: boolean): string {
    if (!lowered.includes(GAP_NAME)) return lowered;
    let out = "";
    let prevToken = "";
    for (let index = 0; index < lowered.length; ) {
      const step = scanNonPunct(lowered, index, lowered.length, prevToken);
      const next = step ? step[0] : index + 1;
      prevToken = step ? step[1] : lowered[index]!;
      const isGap = lowered.startsWith(GAP_NAME, index);
      out += isGap ? this.gapCode(prevToken, inSvg, allowTopLevel) : lowered.slice(index, next);
      index = next;
    }
    return out;
  }

  gapCode(name: string, inSvg: boolean, allowTopLevel: boolean): string {
    const { start, end, value } = this.gaps[Number(name.slice(GAP_NAME.length))]!;
    if ("gaps" in value) return markPosition(start) + this.transformElement(value, inSvg, allowTopLevel);
    const code = this.transformSource(value, inSvg, allowTopLevel);
    // In parentheses it stays one value, also with a comma or a `<` that TypeScript could read across two of them.
    return markPosition(start) + (skipName(this.source, start) === end ? code : `(${code})`);
  }
}

const GAP_NAME = "__bj_e";
const LOWERED_START = "export default [";

/** Stands in the compiled code until `keepPositions` knows what comes before it. */
const POSITION_MARK = "\0";
const markPosition = (index: number) => POSITION_MARK + index + POSITION_MARK;

function lineAt(lineStarts: number[], index: number): number {
  let line = 0;
  let end = lineStarts.length;
  while (end - line > 1) {
    const middle = (line + end) >> 1;
    if (lineStarts[middle]! <= index) line = middle;
    else end = middle;
  }
  return line;
}

/** Fills up with empty lines, so all code is on the line it has in the source. Errors name that line. */
function keepPositions(source: string, compiled: string): string {
  const lineStarts = [0];
  for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  let out = "";
  let line = 0;
  compiled.split(POSITION_MARK).forEach((part, i) => {
    if (i % 2 === 0) {
      out += part;
      for (let at = part.indexOf("\n"); at !== -1; at = part.indexOf("\n", at + 1)) line++;
      return;
    }
    const index = Number(part);
    const target = lineAt(lineStarts, index);
    if (target <= line) return;
    out += "\n".repeat(target - line) + " ".repeat(index - lineStarts[target]!);
    line = target;
  });
  return out;
}

/** The transpiler breaks lines between the props of an element. */
function joinLines(code: string): string {
  let out = "";
  let prevToken = "";
  for (let index = 0; index < code.length; ) {
    const step = scanNonPunct(code, index, code.length, prevToken);
    const end = step ? step[0] : index + 1;
    prevToken = step ? step[1] : code[index]!;
    out += code[index] === "\n" ? " " : code.slice(index, end);
    index = end;
  }
  return out;
}

const CUSTOM_JSX_PRAGMA = /@jsxImportSource\s+(?!preact\b)|@jsx\s+/;
const DYNAMIC_VNODE_FILE = /\bcloneElement\b|\bChildren\./;

export function precompileJsx(source: string, isTsx: boolean, runtime = RUNTIME_SPECIFIER): string | null {
  if (
    CUSTOM_JSX_PRAGMA.test(source) ||
    DYNAMIC_VNODE_FILE.test(source) ||
    source.includes(POSITION_MARK) ||
    hasUseClientDirective(source, isTsx ? "tsx" : "jsx")
  )
    return null;
  const shebangEnd = source.startsWith("#!") ? source.indexOf("\n") + 1 : 0;
  let compiler: Compiler;
  let body: string;
  try {
    const reader = new SourceReader(source);
    const file = reader.read(shebangEnd);
    if (!file.elements.length) return null;
    compiler = new Compiler(source, getTranspiler(isTsx), reader);
    body = compiler.transformSource(file, false, true);
  } catch {
    return null;
  }
  const imports = ["h as __bj_h", "Fragment as __bj_f", ...compiler.imports];
  if (compiler.used) imports.push("tpl as __bj_t");
  if (compiler.hasComponent) imports.push("component as __bj_c");
  if (compiler.hasRawHtml) imports.push("markRawHtml as __bj_r", "rawHtmlProps as __bj_p");
  const templates = compiler.templates.map((code, i) => `const __bj_t${i} = ${code};`);
  // All on the first line, so the lines after it keep their numbers.
  const header = `import { ${imports.join(", ")} } from ${runtime}; ${templates.join(" ")} `;
  return (
    source.slice(0, shebangEnd) + header + keepPositions(source, source.slice(0, shebangEnd) + body).slice(shebangEnd)
  );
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

/** A path in the project means nothing to a browser. As with Vite and Next.js, an import gives the address. */
function refuseRelativePictures(source: string, file: string, siteRoots: Iterable<string>): void {
  if (!/src=["']\.\//.test(source)) return;
  const reader = new SourceReader(source);
  try {
    reader.read(source.startsWith("#!") ? source.indexOf("\n") + 1 : 0);
  } catch {
    return; // Bun says what is wrong with the code.
  }
  const [picture] = reader.relativePictures;
  if (!picture) return;
  const { index, path } = picture;
  const line = source.slice(0, index).split("\n").length;
  const folder = dirname(file);
  const found = [folder, ...[...siteRoots].flatMap((root) => [join(root, "src"), root])]
    .map((base) => join(base, path))
    .find((candidate) => existsSync(candidate));
  const written = found ? relative(folder, found).replaceAll("\\", "/") : path;
  const specifier = written.startsWith(".") ? written : `./${written}`;
  const words = basename(path, extname(path)).split(/[^a-z0-9]+/i);
  const name = words.map((word, i) => (i ? word.slice(0, 1).toUpperCase() + word.slice(1) : word)).join("");
  const variable = /^[a-z]/i.test(name) ? name : "picture";
  throw new Error(
    `${file}:${line}: "${path}" names no picture of the page. Import it, or put it in public/:\n\n` +
      `import ${variable} from "${specifier}";\n<img src={${variable}} />\n`,
  );
}

export function jsxPrecompilePlugin(siteRoots: ReadonlySet<string> = new Set()): Bun.BunPlugin {
  const clientProxies = new Map<string, string>();
  const clientFiles = new Set<string>();
  return {
    name: "bloodjet-jsx-precompile",
    setup(build) {
      // A bundle's source map holds the code we return, so there it must not name a folder of the build machine.
      const isBundle = build.config !== undefined;
      if (isBundle) build.onResolve({ filter: /^bloodjet:jsx$/ }, () => ({ path: JSON.parse(RUNTIME_SPECIFIER) }));
      build.onResolve({ filter: /^[^#]/ }, (args) => {
        const hit = resolveClientModule(args.path, args.importer, args.resolveDir, clientFiles);
        if (!hit) return undefined;
        clientProxies.set(hit.resolved, hit.proxy);
        return { path: hit.resolved, namespace: "bj-client-proxy" };
      });
      build.onLoad({ filter: /.*/, namespace: "bj-client-proxy" }, (args) => {
        const proxy = clientProxies.get(args.path);
        return proxy ? { contents: proxy, loader: "js" } : undefined;
      });
      publishImports(build);
      build.onLoad({ filter: /\.[jt]sx(?:\?.*)?$/ }, (args) => {
        const qPos = args.path.indexOf("?");
        const realPath = qPos >= 0 ? args.path.slice(0, qPos) : args.path;
        if (isBloodjetInternalPath(realPath) || /[\\/]node_modules[\\/]/.test(realPath)) return undefined;
        const query = qPos >= 0 ? args.path.slice(qPos + 1) : "";
        const isRaw = `?${query}&`.startsWith(`${RAW_MODULE}&`);
        const loader = clientLoaderFor(realPath);
        let source: string;
        try {
          source = readFileSync(realPath, "utf8");
        } catch {
          return undefined;
        }
        refuseRelativePictures(source, realPath, siteRoots);
        if (!isRaw) {
          const rawSpec = realPath + RAW_MODULE + (query ? "&" + query : "");
          const proxy = clientProxyForModule(realPath, source, realPath, rawSpec);
          if (proxy !== null) {
            clientFiles.add(realPath);
            return { contents: proxy, loader: "js" };
          }
          clientFiles.delete(realPath);
        }
        const buildCtx = (globalThis as Record<symbol, { dev?: boolean } | undefined>)[Symbol.for("bloodjet.build")];
        if (buildCtx?.dev) return undefined;
        const compiled = isBundle
          ? precompileJsx(source, realPath.endsWith(".tsx"), '"bloodjet:jsx"')
          : precompileJsxCached(realPath, source);
        return { contents: compiled ?? source, loader };
      });
    },
  };
}

export function enableJsxPrecompile(siteRoot: string) {
  if (process.browser) return;
  const known = Reflect.get(globalThis, PLUGIN_KEY) as Set<string> | undefined;
  if (known) {
    known.add(siteRoot);
    return;
  }
  const siteRoots = new Set([siteRoot]);
  Reflect.set(globalThis, PLUGIN_KEY, siteRoots);
  Bun.plugin(jsxPrecompilePlugin(siteRoots));
}
