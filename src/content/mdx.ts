import { isBuiltin } from "node:module";
import { h, type ComponentType, type VNode } from "preact";
import { FILE_IMPORT_RE, importedAddress } from "../core/client-boundary";
import { FORBIDDEN_KEYS } from "../core/http-body";
import { htmlTemplate, tpl } from "../core/jsx-precompile";
import { unguessable } from "../core/internal";
import { dirname, resolveModule } from "../core/paths";
import { importUserModule, projectState } from "../core/project-state";
import { renderContent } from "../render/document-defer";
import {
  CODE_PATTERNS,
  computeReadingTime,
  ContentSyntaxError,
  formatLocation,
  isForAgents,
  lineCounter,
  renderMarkdownHtml,
  type RenderedMarkdown,
  type RenderMarkdownOptions,
  type SharedParseState,
} from "./parse";

export type ComponentsMap = Record<string, ComponentType<any>>;
export type MdxHook = (
  source: string,
  ctx: { filePath?: string; data: Record<string, unknown>; components?: ComponentsMap },
) =>
  | VNode<any>
  | ComponentType<{ components?: ComponentsMap }>
  | Promise<VNode<any> | ComponentType<{ components?: ComponentsMap }>>;

export type RenderMdxOptions = RenderMarkdownOptions & {
  components?: ComponentsMap;
  mdx?: MdxHook;
  data?: Record<string, unknown>;
  scope?: Record<string, unknown>;
};

export type RenderedMdx = RenderedMarkdown & {
  exports: Record<string, unknown>;
};

const isForbiddenProp = (key: string) => FORBIDDEN_KEYS.has(key) || key === "dangerouslySetInnerHTML";

const CODE_AND_COMMENT_PATTERNS = [...CODE_PATTERNS, "(?<comment>\\{/\\*[^]*?(?:\\*/\\}|(?![^])))"];
/** Each level is read once more with each level around it. */
const MAX_DEPTH = 100;

/** Says what is wrong, where, and what to do instead. */
function fail(problem: string, filePath?: string, line?: number, advice = ""): never {
  const where = formatLocation(filePath, line);
  throw new ContentSyntaxError(`${problem} in ${where}.${advice && ` ${advice}`}`, filePath, line);
}

/** A name like __proto__ would change every object that later spreads or reads the scope. */
function assertSafeBinding(kind: string, name: string, filePath?: string, line?: number): void {
  if (!FORBIDDEN_KEYS.has(name)) return;
  fail(`Forbidden ${kind} "${name}"`, filePath, line);
}

function scanBalanced(source: string, start: number, open: string, close: string): number {
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === open) {
      depth++;
    } else if (ch === close && --depth === 0) {
      return i + 1;
    }
  }
  return -1;
}

const SCOPE_REF_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;

function checkSafePropValue(value: unknown, raw: string, filePath?: string, line?: number): void {
  if (typeof value === "number" && !Number.isFinite(value)) {
    fail(
      `Unsupported JavaScript expression "{${raw}}"`,
      filePath,
      line,
      `Use a JSON literal prop, an imported/exported value, or configure the \`mdx\` hook with @mdx-js/mdx.`,
    );
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) checkSafePropValue(item, raw, filePath, line);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (isForbiddenProp(key)) {
      fail(`Forbidden prop key "${key}"`, filePath, line);
    }
    // A component can spread it on a tag.
    if (isForAgents(key)) delete (value as Record<string, unknown>)[key];
    else checkSafePropValue((value as Record<string, unknown>)[key], raw, filePath, line);
  }
}

function lookupPath(ref: string, scope: Record<string, unknown>): { value: unknown } | null {
  const parts = ref.split(".");
  if (!Object.hasOwn(scope, parts[0]!)) return null;
  let cur: unknown = scope[parts[0]!];
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    if (FORBIDDEN_KEYS.has(seg) || !cur || (typeof cur !== "object" && typeof cur !== "function")) return null;
    cur = Object.hasOwn(cur, seg) ? (cur as Record<string, unknown>)[seg] : undefined;
  }
  return { value: cur };
}

function parseLiteralExpression(
  raw: string,
  filePath?: string,
  line?: number,
  scope?: Record<string, unknown>,
): unknown {
  const trimmed = raw.trim();
  if (trimmed === "undefined") return undefined;
  if (scope && SCOPE_REF_RE.test(trimmed)) {
    const found = lookupPath(trimmed, scope);
    if (found) return found.value;
  }
  try {
    const value = Bun.JSON5.parse(trimmed);
    checkSafePropValue(value, trimmed, filePath, line);
    return value;
  } catch (err) {
    if (err instanceof ContentSyntaxError) throw err;
    fail(
      `Unsupported JavaScript expression "{${trimmed}}"`,
      filePath,
      line,
      `Use a JSON literal prop, an imported/exported value, or configure the \`mdx\` hook with @mdx-js/mdx.`,
    );
  }
}

function parseJsxProps(
  raw: string,
  filePath?: string,
  line?: number,
  scope?: Record<string, unknown>,
): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (let i = 0; i < raw.length; ) {
    if (/\s/.test(raw[i]!)) {
      i++;
      continue;
    }
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\{)))?/y;
    attrRe.lastIndex = i;
    const match = attrRe.exec(raw);
    if (!match) {
      fail(`Invalid JSX attribute syntax near "${raw.slice(i, i + 20).trim()}"`, filePath, line);
    }
    const key = match[1];
    if (isForbiddenProp(key) || /^on[a-z]/i.test(key)) {
      fail(
        `Blocked prop "${key}"`,
        filePath,
        line,
        `Event handlers and dangerouslySetInnerHTML are blocked in MDX props; put interactivity in an island.`,
      );
    }
    i = attrRe.lastIndex;
    let value: unknown = match[2] ?? match[3] ?? true;
    if (match[4]) {
      const valueEnd = scanBalanced(raw, i - 1, "{", "}");
      if (valueEnd < 0) {
        fail(`Unclosed "{" expression on prop "${key}"`, filePath, line);
      }
      value = parseLiteralExpression(raw.slice(i, valueEnd - 1), filePath, line, scope);
      i = valueEnd;
    }
    if (!isForAgents(key)) props[key] = value;
  }
  return props;
}

type ParsedImport = {
  specifier: string;
  defaultName?: string;
  namespaceName?: string;
  named: { imported: string; local: string }[];
  line: number;
};

const FENCE_OR_ESM_RE = new RegExp(
  [
    CODE_PATTERNS[0],
    // "(?<!\\s)" lets a row of spaces belong to one part only. Else it is tried with every way to share it out.
    "(?<importLine>^[ \\t]*import\\s+(?<clause>\\S[^\\n]*?)(?<!\\s)\\s+from\\s+[\"'](?<specifier>[^\"']+)[\"'](?:[ \\t]*;|(?=\\s*(?:with|assert)\\s*\\{)\\s*)?(?<importRest>[^\\n]*))",
    "(?<exportStart>^[ \\t]*export\\s+(?:const|let|var)\\s+(?<exportName>[A-Za-z_$][\\w$]*)\\s*=\\s*)",
    "(?<otherExport>^[ \\t]*export\\s+(?:default|function)\\b[^\\n]*)",
  ].join("|"),
  "gm",
);

function parseImportClause(clause: string): Omit<ParsedImport, "specifier" | "line"> | null {
  const c = clause.trim();
  const out: Omit<ParsedImport, "specifier" | "line"> = { named: [] };
  if (c.startsWith("*")) {
    const m = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(c);
    if (!m) return null;
    out.namespaceName = m[1];
    return out;
  }
  let rest = c;
  if (!rest.startsWith("{")) {
    const comma = rest.indexOf(",");
    const defPart = (comma >= 0 ? rest.slice(0, comma) : rest).trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(defPart)) return null;
    out.defaultName = defPart;
    if (comma < 0) return out;
    rest = rest.slice(comma + 1).trim();
  }
  if (rest.startsWith("*")) {
    const m = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(rest);
    if (!m) return null;
    out.namespaceName = m[1];
    return out;
  }
  if (!rest.startsWith("{") || !rest.endsWith("}")) return null;
  const inner = rest.slice(1, -1).trim();
  if (!inner) return out;
  for (const part of inner.split(",")) {
    const clean = part.trim();
    if (!clean) continue;
    const m = /^(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(clean);
    if (!m) return null;
    if (clean.startsWith("type ")) continue;
    out.named.push({ imported: m[1]!, local: m[2] ?? m[1]! });
  }
  return out;
}

function extractEsm(
  source: string,
  filePath: string | undefined,
  lineOffset: number,
  allowImports: boolean,
  baseScope?: Record<string, unknown>,
): { body: string; imports: ParsedImport[]; exports: Record<string, unknown> } {
  const imports: ParsedImport[] = [];
  const exports: Record<string, unknown> = {};
  const scope: Record<string, unknown> = { ...baseScope };
  let out = "";
  let pos = 0;
  FENCE_OR_ESM_RE.lastIndex = 0;
  const lineOf = lineCounter(source, lineOffset);
  let match: RegExpExecArray | null;
  while ((match = FENCE_OR_ESM_RE.exec(source))) {
    if (match.index < pos) continue;
    out += source.slice(pos, match.index);
    const [full] = match;
    const { fence, importLine, clause, specifier, importRest, exportStart, exportName, otherExport } = match.groups!;
    const line = lineOf(match.index);
    if (fence) {
      out += full;
      pos = FENCE_OR_ESM_RE.lastIndex;
      continue;
    }
    if (importLine) {
      if (!allowImports) {
        fail(
          `An import`,
          filePath,
          line,
          `Only a page.mdx in routes/ can have one, because it runs code on the server. Pass the component in \`components\`.`,
        );
      }
      const parsed = parseImportClause(clause!);
      // Such as `with { type: "file" }`, which says that the file is private.
      if (!parsed || importRest!.trim()) {
        fail(`Unsupported import syntax "${importLine.trim()}"`, filePath, line);
      }
      imports.push({ ...parsed, specifier: specifier!, line });
      pos = FENCE_OR_ESM_RE.lastIndex;
      continue;
    }
    if (exportStart && exportName) {
      assertSafeBinding("export name", exportName, filePath, line);
      const valueStart = match.index + exportStart.length;
      const ch = source[valueStart];
      let endIdx: number;
      if (ch === "{" || ch === "[") {
        endIdx = scanBalanced(source, valueStart, ch, ch === "{" ? "}" : "]");
        if (endIdx < 0) {
          fail(`Unclosed export "${exportName}"`, filePath, line);
        }
      } else {
        const nl = source.indexOf("\n", valueStart);
        endIdx = nl < 0 ? source.length : nl;
      }
      const rawExpr = source.slice(valueStart, endIdx).trim().replace(/;\s*$/, "");
      const value = parseLiteralExpression(rawExpr, filePath, line, scope);
      exports[exportName] = value;
      scope[exportName] = value;
      const tail = endIdx + (source[endIdx] === ";" ? 1 : 0);
      out += source.slice(match.index, tail).replace(/[^\n]+/g, "");
      pos = FENCE_OR_ESM_RE.lastIndex = tail;
      continue;
    }
    if (otherExport) {
      fail(
        `Unsupported ESM export`,
        filePath,
        line,
        `Use \`export const name = <literal>\` or configure the \`mdx\` hook with @mdx-js/mdx.`,
      );
    }
    out += full;
    pos = FENCE_OR_ESM_RE.lastIndex;
  }
  return { body: out + source.slice(pos), imports, exports };
}

function resolveComponent(
  name: string,
  components?: ComponentsMap,
): ComponentType<Record<string, unknown>> | undefined {
  if (!components) return undefined;
  if (Object.hasOwn(components, name)) return components[name];
  const found = lookupPath(name, components)?.value;
  return typeof found === "function" ? (found as ComponentType<Record<string, unknown>>) : undefined;
}

type ComponentSlot = {
  /** The tag and what is in it, as the author wrote it. */
  source: string;
  name: string;
  props: Record<string, unknown>;
  children?: string;
  childLineOffset: number;
  block: boolean;
};

const MDX_RERENDER = Symbol.for("bloodjet.mdx.withComponents");

function findClosingTag(source: string, compName: string, tagEnd: number): { children: string; end: number } | null {
  const esc = compName.replaceAll(".", "\\.");
  const re = new RegExp(
    [...CODE_AND_COMMENT_PATTERNS, `(?<openTok><${esc}(?=[\\s/>]))`, `(?<closeTok></${esc}\\s*>)`].join("|"),
    "gm",
  );
  let depth = 1;
  let cursor = tagEnd;
  while (depth > 0 && cursor < source.length) {
    re.lastIndex = cursor;
    const match = re.exec(source);
    if (!match) return null;
    const { fence, codeSpan, comment, openTok, closeTok } = match.groups!;
    if (fence || codeSpan || comment) {
      cursor = re.lastIndex;
      continue;
    }
    if (openTok) {
      const innerEnd = scanBalanced(source, match.index, "<", ">");
      if (innerEnd < 0) return null;
      if (source[innerEnd - 2] !== "/") depth++;
      cursor = innerEnd;
    } else if (closeTok) {
      if (--depth === 0) {
        return { children: source.slice(tagEnd, match.index), end: match.index + closeTok.length };
      }
      cursor = match.index + closeTok.length;
    }
  }
  return null;
}

function extractMdxSlots(
  source: string,
  components: ComponentsMap | undefined,
  scope: Record<string, unknown> | undefined,
  nonce: string,
  filePath: string | undefined,
  lineOffset: number,
): { text: string; slots: ComponentSlot[] } {
  const slots: ComponentSlot[] = [];
  const re = new RegExp(
    [...CODE_AND_COMMENT_PATTERNS, "<(?<compName>[A-Z][a-zA-Z0-9]*(?:\\.[A-Z][a-zA-Z0-9]*)*)(?=[\\s/>])"].join("|"),
    "gm",
  );

  const lineOf = lineCounter(source, lineOffset);
  let out = "";
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    if (match.index < pos) continue;
    out += source.slice(pos, match.index);
    const [full] = match;
    const { fence, codeSpan, comment, compName } = match.groups!;
    const line = lineOf(match.index);

    if (fence || codeSpan) {
      out += full;
      pos = re.lastIndex;
      continue;
    }
    if (comment) {
      if (!comment.endsWith("*/}")) {
        fail(`Unclosed "{/*" comment`, filePath, line);
      }
      out += comment.replace(/[^\n]+/g, "");
      pos = re.lastIndex;
      continue;
    }
    if (compName && resolveComponent(compName, components)) {
      const tagEnd = scanBalanced(source, match.index, "<", ">");
      if (tagEnd < 0) {
        fail(`Unclosed <${compName}> opening tag`, filePath, line);
      }
      const selfClosing = source[tagEnd - 2] === "/";
      let end = tagEnd;
      let children: string | undefined;
      if (!selfClosing) {
        const closing = findClosingTag(source, compName, tagEnd);
        if (!closing) {
          fail(`Unclosed <${compName}> component`, filePath, line, `Add a matching </${compName}> tag.`);
        }
        ({ children, end } = closing);
      }
      const atLineStart = match.index === 0 || source[match.index - 1] === "\n";
      const atLineEnd = end >= source.length || /^[ \t]*\n/.test(source.slice(end));
      const block = atLineStart && atLineEnd;
      const rawProps = source.slice(match.index + 1 + compName.length, selfClosing ? tagEnd - 2 : tagEnd - 1);
      const token = `BJCOMP${nonce}X${slots.length}X`;
      slots.push({
        source: source.slice(match.index, end),
        name: compName,
        props: parseJsxProps(rawProps, filePath, line, scope),
        children,
        childLineOffset: lineOf(tagEnd),
        block,
      });
      out += block ? `\n\n${token}\n\n` : token;
      pos = re.lastIndex = end;
      continue;
    }
    out += full;
    pos = re.lastIndex;
  }
  return { text: out + source.slice(pos), slots };
}

type MdxTree = {
  html: string;
  nonce: string;
  slots: { name: string; props: Record<string, unknown>; child?: MdxTree }[];
};

function renderMdxTree(
  markdown: string,
  options: RenderMdxOptions | undefined,
  state: SharedParseState,
  lineOffset: number,
  depth = 0,
): MdxTree {
  const filePath = options?.filePath;
  if (depth > MAX_DEPTH) {
    fail(`More than ${MAX_DEPTH} components inside each other`, filePath, lineOffset);
  }
  const nonce = unguessable();
  const extracted = extractMdxSlots(markdown, options?.components, options?.scope, nonce, filePath, lineOffset);
  const standIns = extracted.slots.length
    ? { pattern: new RegExp(`BJCOMP${nonce}X(\\d+)X`, "g"), sources: extracted.slots.map(({ source }) => source) }
    : undefined;
  let html = renderMarkdownHtml(extracted.text, { ...options, lineOffset }, state, standIns);
  if (extracted.slots.length) {
    const unwrapRe = new RegExp(`<p>(BJCOMP${nonce}X(\\d+)X)</p>`, "g");
    html = html.replace(unwrapRe, (full, token: string, idx: string) =>
      extracted.slots[Number(idx)]?.block ? token : full,
    );
  }
  const slots = extracted.slots.map((slot) => {
    if (typeof slot.props.href === "string" && /^(?:\/|\.\.?\/|#)/.test(slot.props.href)) {
      state.links.push(slot.props.href);
    }
    return {
      name: slot.name,
      props: slot.props,
      child:
        slot.children !== undefined
          ? renderMdxTree(slot.children, options, state, slot.childLineOffset, depth + 1)
          : undefined,
    };
  });
  return { html, nonce, slots };
}

function treeToVNode(tree: MdxTree, components?: ComponentsMap): VNode {
  if (!tree.slots.length) return tpl(htmlTemplate([tree.html]));
  const tokenRe = new RegExp(`BJCOMP${tree.nonce}X(\\d+)X`, "g");
  const chunks: string[] = [];
  const exprs: unknown[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(tree.html))) {
    chunks.push(tree.html.slice(last, match.index));
    const slot = tree.slots[Number(match[1])];
    const Comp = resolveComponent(slot.name, components);
    const child = slot.child ? treeToVNode(slot.child, components) : undefined;
    exprs.push(Comp ? (child !== undefined ? h(Comp, slot.props, child) : h(Comp, slot.props)) : (child ?? null));
    last = match.index + match[0].length;
  }
  chunks.push(tree.html.slice(last));
  return tpl(htmlTemplate(chunks), exprs);
}

function buildRenderedMdx(
  body: string,
  exports: Record<string, unknown>,
  options: RenderMdxOptions | undefined,
): RenderedMdx {
  const state: SharedParseState = { slugs: new Map(), toc: [], links: [], images: [], files: [] };
  const tree = renderMdxTree(body, options, state, options?.lineOffset ?? 1);
  const render = () => treeToVNode(tree, options?.components);
  let htmlCache: string | undefined;
  return {
    get html() {
      return (htmlCache ??= tree.slots.length ? renderContent(render()) : tree.html);
    },
    toc: state.toc,
    readingTime: computeReadingTime(body),
    links: state.links,
    images: state.images,
    files: state.files,
    render,
    exports,
  };
}

export function renderMdx(markdown: string, options?: RenderMdxOptions): RenderedMdx {
  const norm = markdown.replace(/\r\n?/g, "\n");
  const { body, exports } = extractEsm(norm, options?.filePath, options?.lineOffset ?? 1, false, options?.scope);
  const mergedScope = { ...options?.scope, ...exports };
  return buildRenderedMdx(body, exports, { ...options, scope: mergedScope });
}

/** @internal For a page.mdx in routes/, which is code of the site as a page.tsx is, so it can import. */
export async function renderMdxPage(
  markdown: string,
  options: RenderMdxOptions & { filePath: string },
): Promise<RenderedMdx> {
  const { filePath, lineOffset = 1 } = options;
  const { body, imports, exports } = extractEsm(markdown.replace(/\r\n?/g, "\n"), filePath, lineOffset, true);
  const components: ComponentsMap = {};
  const scope: Record<string, unknown> = { ...exports };
  for (const { specifier, line, defaultName, namespaceName, named } of imports) {
    let file: string;
    try {
      file = resolveModule(specifier, dirname(filePath));
    } catch {
      return fail(`Can't find "${specifier}"`, filePath, line);
    }
    if (!isBuiltin(file)) projectState().serverImports.add(file);
    const mod: Record<string, unknown> = FILE_IMPORT_RE.test(file)
      ? { default: importedAddress(file) }
      : await importUserModule(file);
    const bind = (local: string, val: unknown) => {
      assertSafeBinding("import binding", local, filePath, line);
      scope[local] = val;
      if (typeof val === "function" || (val && typeof val === "object")) {
        components[local] = val as ComponentType<Record<string, unknown>>;
      }
    };
    if (defaultName) bind(defaultName, mod.default);
    if (namespaceName) bind(namespaceName, mod);
    for (const { imported, local } of named) bind(local, mod[imported]);
  }
  return buildRenderedMdx(body, exports, { ...options, components, scope });
}

function buildHookRendered(
  markdown: string,
  result: VNode<any> | ComponentType<{ components?: ComponentsMap }>,
  baseComponents?: ComponentsMap,
  extra?: ComponentsMap,
): RenderedMarkdown {
  const merged = extra ? { ...baseComponents, ...extra } : baseComponents;
  const render = () => (typeof result === "function" ? h(result, { components: merged }) : result);
  let htmlCache: string | undefined;
  const toc: { depth: number; id: string; text: string }[] = [];
  const links: string[] = [];
  const images: string[] = [];
  const ensureHtml = () => {
    if (htmlCache !== undefined) return htmlCache;
    htmlCache = renderContent(render());
    let heading: { depth: number; id: string; text: string } | null = null;
    new HTMLRewriter()
      .on("h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]", {
        element(el) {
          heading = { depth: Number(el.tagName[1]), id: el.getAttribute("id")!, text: "" };
          el.onEndTag(() => {
            if (heading) toc.push({ ...heading, text: heading.text.trim() });
            heading = null;
          });
        },
        text(chunk) {
          if (heading) heading.text += chunk.text;
        },
      })
      .on("a[href]", {
        element(el) {
          const href = el.getAttribute("href");
          if (href && /^(?:\/|\.\.?\/|#)/.test(href)) links.push(href);
        },
      })
      .on("img[src]", {
        element(el) {
          const src = el.getAttribute("src");
          if (src) images.push(src);
        },
      })
      .transform(htmlCache);
    return htmlCache;
  };
  const out: RenderedMarkdown = {
    get html() {
      return ensureHtml();
    },
    get toc() {
      ensureHtml();
      return toc;
    },
    readingTime: computeReadingTime(markdown),
    get links() {
      ensureHtml();
      return links;
    },
    get images() {
      ensureHtml();
      return images;
    },
    files: [],
    render,
  };
  Object.defineProperty(out, MDX_RERENDER, {
    value: (nextExtra?: ComponentsMap): RenderedMarkdown =>
      nextExtra && typeof result === "function" ? buildHookRendered(markdown, result, baseComponents, nextExtra) : out,
  });
  return out;
}

export async function renderMdxWithHook(
  markdown: string,
  options: RenderMdxOptions & { mdx: MdxHook },
): Promise<RenderedMarkdown> {
  const result = await options.mdx(markdown, {
    filePath: options.filePath,
    data: options.data ?? {},
    components: options.components,
  });
  return buildHookRendered(markdown, result, options.components);
}
