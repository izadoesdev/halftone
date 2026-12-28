import { h, type ComponentType, type VNode } from "preact";
import { renderServer } from "../render/ssr";
import { tpl } from "../core/jsx-precompile";
import {
  computeReadingTime,
  ContentSyntaxError,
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
};

const FORBIDDEN_PROPS = new Set(["__proto__", "constructor", "prototype", "dangerouslySetInnerHTML"]);

function lineAt(text: string, index: number, offset: number): number {
  let line = offset;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function whereStr(filePath?: string, line?: number): string {
  return filePath ? `${filePath}${line ? `:${line}` : ""}` : `line ${line ?? 1}`;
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

/** Strict JSON/literal expression parser — never coerces arbitrary JS expressions to strings. */
function parseLiteralExpression(raw: string, filePath?: string, line?: number): unknown {
  let pos = 0;
  const len = raw.length;
  const fail = () => {
    throw new ContentSyntaxError(
      `Unsupported JavaScript expression "{${raw.trim()}}" in ${whereStr(filePath, line)}. ` +
        `Use a JSON literal prop or configure the \`mdx\` hook with @mdx-js/mdx.`,
      filePath,
      line,
    );
  };
  const skipWs = () => {
    while (pos < len && /\s/.test(raw[pos])) pos++;
  };

  function parseString(quote: string): string {
    pos++;
    let out = "";
    while (pos < len) {
      const ch = raw[pos++];
      if (ch === quote) return out;
      if (ch === "\\") {
        if (pos >= len) fail();
        const next = raw[pos++];
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else if (next === "u") {
          const hex = raw.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          out += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        } else {
          out += next;
        }
      } else {
        out += ch;
      }
    }
    return fail();
  }

  function parseValue(): unknown {
    skipWs();
    if (pos >= len) fail();
    const ch = raw[pos];
    if (ch === '"' || ch === "'") return parseString(ch);
    if (ch === "[") {
      pos++;
      const arr: unknown[] = [];
      skipWs();
      if (raw[pos] === "]") {
        pos++;
        return arr;
      }
      while (pos < len) {
        arr.push(parseValue());
        skipWs();
        if (raw[pos] === ",") {
          pos++;
          skipWs();
          if (raw[pos] === "]") {
            pos++;
            return arr;
          }
          continue;
        }
        if (raw[pos] === "]") {
          pos++;
          return arr;
        }
        fail();
      }
      fail();
    }
    if (ch === "{") {
      pos++;
      const obj: Record<string, unknown> = {};
      skipWs();
      if (raw[pos] === "}") {
        pos++;
        return obj;
      }
      while (pos < len) {
        skipWs();
        let key: string;
        if (raw[pos] === '"' || raw[pos] === "'") {
          key = parseString(raw[pos]);
        } else {
          const idMatch = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(raw.slice(pos));
          if (!idMatch) fail();
          key = idMatch![0];
          pos += key.length;
        }
        if (FORBIDDEN_PROPS.has(key)) {
          throw new ContentSyntaxError(`Forbidden prop key "${key}" in ${whereStr(filePath, line)}.`, filePath, line);
        }
        skipWs();
        if (raw[pos] !== ":") fail();
        pos++;
        obj[key] = parseValue();
        skipWs();
        if (raw[pos] === ",") {
          pos++;
          skipWs();
          if (raw[pos] === "}") {
            pos++;
            return obj;
          }
          continue;
        }
        if (raw[pos] === "}") {
          pos++;
          return obj;
        }
        fail();
      }
      fail();
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?=$|[\s,}\]])/.exec(raw.slice(pos));
    if (numMatch) {
      pos += numMatch[0].length;
      return Number(numMatch[0]);
    }
    const kwMatch = /^(?:true|false|null|undefined)(?=$|[\s,}\]])/.exec(raw.slice(pos));
    if (kwMatch) {
      pos += kwMatch[0].length;
      if (kwMatch[0] === "true") return true;
      if (kwMatch[0] === "false") return false;
      return kwMatch[0] === "null" ? null : undefined;
    }
    return fail();
  }

  const value = parseValue();
  skipWs();
  if (pos !== len) fail();
  return value;
}

function parseJsxProps(raw: string, filePath?: string, line?: number): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (let i = 0; i < raw.length; ) {
    const attrRe = /\s*([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\{)))?/y;
    attrRe.lastIndex = i;
    const match = attrRe.exec(raw);
    if (!match) {
      if (/\S/.test(raw[i])) {
        throw new ContentSyntaxError(
          `Invalid JSX attribute syntax near "${raw.slice(i, i + 20).trim()}" in ${whereStr(filePath, line)}.`,
          filePath,
          line,
        );
      }
      i++;
      continue;
    }
    const key = match[1];
    if (FORBIDDEN_PROPS.has(key) || /^on[a-z]/i.test(key)) {
      throw new ContentSyntaxError(
        `Blocked prop "${key}" in ${whereStr(filePath, line)}. ` +
          `Event handlers and dangerouslySetInnerHTML are blocked in MDX props; put interactivity in an island.`,
        filePath,
        line,
      );
    }
    i = attrRe.lastIndex;
    let value: unknown = match[2] ?? match[3] ?? true;
    if (match[4]) {
      const end = scanBalanced(raw, i - 1, "{", "}");
      if (end < 0) {
        throw new ContentSyntaxError(
          `Unclosed "{" expression on prop "${key}" in ${whereStr(filePath, line)}.`,
          filePath,
          line,
        );
      }
      value = parseLiteralExpression(raw.slice(i, end - 1), filePath, line);
      i = end;
    }
    props[key] = value;
  }
  return props;
}

type ComponentSlot = {
  name: string;
  props: Record<string, unknown>;
  children?: string;
  childLineOffset: number;
  block: boolean;
};

function extractMdxSlots(
  source: string,
  components: ComponentsMap | undefined,
  nonce: string,
  filePath: string | undefined,
  lineOffset: number,
): { text: string; slots: ComponentSlot[] } {
  const slots: ComponentSlot[] = [];
  const hasComps = Boolean(components && Object.keys(components).length);
  const re = new RegExp(
    [
      `(^[ \\t]{0,3}(\`{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?(?:^[ \\t]{0,3}\\2[ \\t]*(?:\\n|$)|$))`,
      `((\`+)(?:(?!\\4)[\\s\\S])*?\\4)`,
      `(^[ \\t]*(?:import\\s+[\\s\\S]*?\\s+from\\s+["'][^"']+["']` +
        `|export\\s+(?:default\\b|const\\b|let\\b|var\\b|function\\b))[^\\n]*)`,
      `(\\{\\/\\*[\\s\\S]*?\\*\\/\\})`,
      `(<([A-Z][a-zA-Z0-9]*)(?=[\\s/>]))`,
    ].join("|"),
    "gm",
  );

  let out = "";
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    if (match.index < pos) continue;
    out += source.slice(pos, match.index);
    const [full, fence, , codeSpan, , esmLine, jsxComment, , compName] = match;
    const line = lineAt(source, match.index, lineOffset);

    if (fence || codeSpan) {
      out += full;
      pos = re.lastIndex;
      continue;
    }
    if (esmLine) {
      throw new ContentSyntaxError(
        `Unsupported ESM import/export in ${whereStr(filePath, line)}. ` +
          `Register components via defineCollection({ components }) or configure the \`mdx\` hook with @mdx-js/mdx.`,
        filePath,
        line,
      );
    }
    if (jsxComment) {
      throw new ContentSyntaxError(
        `Unsupported JSX comment in ${whereStr(filePath, line)}. ` +
          `Use HTML comments or configure the \`mdx\` hook with @mdx-js/mdx.`,
        filePath,
        line,
      );
    }
    if (compName && hasComps && Object.hasOwn(components!, compName)) {
      const tagEnd = scanBalanced(source, match.index, "<", ">");
      if (tagEnd < 0) {
        throw new ContentSyntaxError(
          `Unclosed <${compName}> opening tag in ${whereStr(filePath, line)}.`,
          filePath,
          line,
        );
      }
      const selfClosing = source[tagEnd - 2] === "/";
      let end = tagEnd;
      let children: string | undefined;
      if (!selfClosing) {
        const openRe = new RegExp(`<${compName}(?=[\\s/>])`, "g");
        const closeRe = new RegExp(`</${compName}\\s*>`, "g");
        let depth = 1;
        let cursor = tagEnd;
        let closed = false;
        while (depth > 0 && cursor < source.length) {
          openRe.lastIndex = closeRe.lastIndex = cursor;
          const om = openRe.exec(source);
          const cm = closeRe.exec(source);
          if (!cm) break;
          if (om && om.index < cm.index) {
            depth++;
            cursor = om.index + om[0].length;
          } else if (--depth === 0) {
            children = source.slice(tagEnd, cm.index);
            end = cm.index + cm[0].length;
            closed = true;
          } else {
            cursor = cm.index + cm[0].length;
          }
        }
        if (!closed) {
          throw new ContentSyntaxError(
            `Unclosed <${compName}> component in ${whereStr(filePath, line)}. Add a matching </${compName}> tag.`,
            filePath,
            line,
          );
        }
      }
      const atLineStart = match.index === 0 || source[match.index - 1] === "\n";
      const atLineEnd = end >= source.length || /^[ \t]*\n/.test(source.slice(end));
      const block = atLineStart && atLineEnd;
      const rawProps = source.slice(match.index + 1 + compName.length, selfClosing ? tagEnd - 2 : tagEnd - 1);
      const token = `BJCOMP${nonce}X${slots.length}X`;
      slots.push({
        name: compName,
        props: parseJsxProps(rawProps, filePath, line),
        children,
        childLineOffset: lineAt(source, tagEnd, lineOffset),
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
): MdxTree {
  const norm = markdown.replace(/\r\n?/g, "\n");
  const nonce = Math.random().toString(36).slice(2, 10);
  const extracted = extractMdxSlots(norm, options?.components, nonce, options?.filePath, lineOffset);
  let html = renderMarkdownHtml(extracted.text, { ...options, lineOffset }, state);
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
        slot.children !== undefined ? renderMdxTree(slot.children, options, state, slot.childLineOffset) : undefined,
    };
  });
  return { html, nonce, slots };
}

function treeToVNode(tree: MdxTree, components?: ComponentsMap): VNode {
  if (!tree.slots.length) return tpl([tree.html]);
  const tokenRe = new RegExp(`BJCOMP${tree.nonce}X(\\d+)X`, "g");
  const chunks: string[] = [];
  const exprs: unknown[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(tree.html))) {
    chunks.push(tree.html.slice(last, match.index));
    const slot = tree.slots[Number(match[1])];
    const Comp = components && Object.hasOwn(components, slot.name) ? components[slot.name] : undefined;
    const child = slot.child ? treeToVNode(slot.child, components) : undefined;
    exprs.push(Comp ? (child !== undefined ? h(Comp, slot.props, child) : h(Comp, slot.props)) : (child ?? null));
    last = match.index + match[0].length;
  }
  chunks.push(tree.html.slice(last));
  return tpl(chunks, exprs);
}

export function renderMdx(markdown: string, options?: RenderMdxOptions): RenderedMarkdown {
  const state: SharedParseState = { slugs: new Map(), toc: [], links: [], images: [] };
  const tree = renderMdxTree(markdown, options, state, options?.lineOffset ?? 1);
  const render = () => treeToVNode(tree, options?.components);
  let htmlCache: string | undefined;
  return {
    get html() {
      return (htmlCache ??= tree.slots.length ? String(renderServer(render())) : tree.html);
    },
    toc: state.toc,
    readingTime: computeReadingTime(markdown),
    links: state.links,
    images: state.images,
    render,
  };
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
  const render = () => (typeof result === "function" ? h(result, { components: options.components }) : result);
  let htmlCache: string | undefined;
  const toc: { depth: number; id: string; text: string }[] = [];
  const links: string[] = [];
  const images: string[] = [];
  const ensureHtml = () => {
    if (htmlCache !== undefined) return htmlCache;
    htmlCache = String(renderServer(render()));
    for (const m of htmlCache.matchAll(/<h([1-6])[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/gi)) {
      toc.push({ depth: Number(m[1]), id: m[2], text: m[3].replace(/<[^>]+>/g, "").trim() });
    }
    for (const m of htmlCache.matchAll(/<a[^>]*\bhref="([^"]+)"/gi)) {
      if (/^(?:\/|\.\.?\/|#)/.test(m[1])) links.push(m[1]);
    }
    for (const m of htmlCache.matchAll(/<img[^>]*\bsrc="([^"]+)"/gi)) {
      images.push(m[1]);
    }
    return htmlCache;
  };
  return {
    get html() {
      return ensureHtml();
    },
    toc,
    readingTime: computeReadingTime(markdown),
    links,
    images,
    render,
  };
}
