import { posix } from "node:path";
import { decodeEntities } from "../core/entities";
import { FOR_EVERYBODY, isOtherAddress, PLAIN_FORM } from "../core/form-address";
import { actionNamesOf, runsOnce } from "../core/http-body";
import type { Page } from "../index";
import { openScripts } from "../render/head";
import { createRouteMatcher } from "../routing/route-match";
import { BCP47_RE, type CheckFinding, ERROR_FILES, pagePathOf, safeDecode } from "./shared";
import { trimEndSlashes } from "../core/slashes";

const DEPRECATED_LD = new Set([
  "FAQPage",
  "HowTo",
  "PracticeProblem",
  "CourseInfo",
  "SpecialAnnouncement",
  "VehicleListing",
]);
/** A box right in one of these stands before the table or the picture in the browser. In a cell it stays. */
const REFUSES_BOXES = new Set(["table", "thead", "tbody", "tfoot", "tr", "svg"]);
const TABLE_TAGS = new Set([...REFUSES_BOXES, "td", "th", "caption", "foreignobject"]);
const TAG_RE = /<!--[^]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
const ATTR_RE = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

export type PageRef = { kind: "link" | "asset" | "initial"; raw: string; line: number };
export interface PageForm {
  id?: string;
  action: string | null;
  method: string | null;
  role: string | null;
  hasPassword: boolean;
  /** Whether it is sent to an action without what `<Form>` adds. In an island a script can handle it. */
  isPlain: boolean;
  line: number;
}

export interface PageScan {
  rel: string;
  page: string;
  lang: string | null;
  bytes: number;
  noindex: boolean;
  title: string | null;
  titleLine: number;
  description: string | null;
  descLine: number;
  canonicals: { href: string; line: number }[];
  hreflangs: { code: string; href: string; line: number }[];
  socialImages: { prop: string; url: string; line: number }[];
  imgs: { src: string; srcset: string[]; hasWidth: boolean; hasHeight: boolean; line: number }[];
  hasOg: boolean;
  bcUrls: [string, number][];
  ldRefs: [string, number][];
  ids: Set<string>;
  classes: Set<string>;
  refs: PageRef[];
  forms: PageForm[];
  issues: CheckFinding[];
}

export interface ScanHtmlOptions {
  sourceFile: string;
  maxHtml?: number;
  trailingSlash?: boolean;
  isLive?: boolean;
  ldIds?: Set<string>;
  origin?: string;
}

type HtmlReporter = (kind: string, line: number, detail: string, fix: string) => void;

interface HtmlScanState {
  rel: string;
  page: string;
  bytes: number;
  isError: boolean;
  isLive: boolean;
  origin?: string;
  ldIds: Set<string>;
  hasCharset: boolean;
  hasViewport: boolean;
  lang: string | null;
  langLine: number;
  title: string | null;
  titleLine: number;
  description: string | null;
  descLine: number;
  noindex: boolean;
  h1Count: number;
  lastHeading: number;
  mainDepth: number;
  isInIsland: boolean;
  openForm: PageForm | null;
  passwordFormIds: Set<string>;
  deferDepth: number;
  deferFallbackInMain: number;
  deferMainLine: number;
  mainTextOutsideDefer: number;
  ogUrl: { url: string; line: number } | null;
  hasOg: boolean;
  canonicals: PageScan["canonicals"];
  hreflangs: PageScan["hreflangs"];
  socialImages: PageScan["socialImages"];
  imgs: PageScan["imgs"];
  bcUrls: [string, number][];
  ldRefs: [string, number][];
  ids: Set<string>;
  classes: Set<string>;
  refs: PageRef[];
  forms: PageForm[];
  issues: CheckFinding[];
  err: HtmlReporter;
  warn: HtmlReporter;
}

export function resolveRef(
  baseUrl: string,
  raw: string,
): { kind: "external" | "traversal" | "internal"; path?: string; hash?: string | null; samePage?: boolean } {
  const trimmed = decodeEntities(raw).trim();
  if (!trimmed || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(trimmed)) return { kind: "external" };
  if (/%2e%2e/i.test(trimmed)) return { kind: "traversal" };
  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : null;
  let before = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const queryIndex = before.indexOf("?");
  if (queryIndex >= 0) before = before.slice(0, queryIndex);
  if (!before) return { kind: "internal", path: baseUrl || "/", hash, samePage: true };

  const baseDir = baseUrl.endsWith("/") ? baseUrl : posix.dirname(baseUrl || "/");
  const stack = before.startsWith("/") ? [] : baseDir.split("/").filter(Boolean);
  for (const seg of before.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return { kind: "traversal" };
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  const trail = before.endsWith("/") && stack.length > 0 ? "/" : "";
  return { kind: "internal", path: safeDecode("/" + stack.join("/") + trail), hash };
}

function parseAttributes(raw: string) {
  const attrs: Record<string, string> = {};
  const present = new Set<string>();
  ATTR_RE.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = ATTR_RE.exec(raw)); ) {
    const key = match[1].toLowerCase();
    present.add(key);
    attrs[key] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return { attrs, present };
}

function collectLdIds(
  value: unknown,
  line: number,
  ids: Set<string>,
  refs: [string, number][],
  breadcrumbs: [string, number][],
) {
  if (!value || typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  const id = typeof obj["@id"] === "string" ? obj["@id"].trim() : "";
  if (id) obj["@type"] ? ids.add(id) : Object.keys(obj).length === 1 && refs.push([id, line]);
  const type = obj["@type"];
  if (
    Array.isArray(obj.itemListElement) &&
    (type === "BreadcrumbList" || (Array.isArray(type) && type.includes("BreadcrumbList")))
  ) {
    for (const item of obj.itemListElement) {
      const target = (item as { item?: string | { "@id"?: string; url?: string } } | null)?.item;
      const url = typeof target === "string" ? target : (target?.["@id"] ?? target?.url);
      if (typeof url === "string" && url.trim()) breadcrumbs.push([url.trim(), line]);
    }
  }
  for (const child of Object.values(obj)) collectLdIds(child, line, ids, refs, breadcrumbs);
}

function auditJsonLd(inner: string, line: number, state: HtmlScanState) {
  if (inner.includes("</script")) {
    state.err("invalid-jsonld", line, "JSON-LD contains </script", "Use serializeJsonLd() from bloodjet/seo.");
  }
  try {
    const parsed = JSON.parse(inner);
    if (!parsed || typeof parsed !== "object") {
      state.err("invalid-jsonld", line, "JSON-LD must be an object", "Pass a schema.org object to meta.jsonLd.");
      return;
    }
    if (!parsed["@context"]) {
      state.err("invalid-jsonld", line, "JSON-LD missing @context", 'Set "@context": "https://schema.org".');
    }
    collectLdIds(parsed, line, state.ldIds, state.ldRefs, state.bcUrls);
    const nodes = Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
    for (const node of nodes) {
      if (!node?.["@type"]) {
        state.err("invalid-jsonld", line, "JSON-LD node missing @type", "Set @type on every JSON-LD node.");
        continue;
      }
      for (const type of Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]]) {
        if (DEPRECATED_LD.has(String(type))) {
          state.warn("deprecated-jsonld", line, `Deprecated JSON-LD "${type}"`, `Replace "${type}".`);
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.err("invalid-jsonld", line, `Malformed JSON-LD: ${msg}`, "Fix JSON syntax or use bloodjet/seo.");
  }
}

function collectSrcsetRefs(srcset: string, line: number, refs: PageRef[]) {
  for (const part of srcset.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("data:")) continue;
    const url = trimmed.split(/\s+/, 1)[0];
    if (url) refs.push({ kind: "asset", raw: url, line });
  }
}

function handleRawTextTag(
  tag: string,
  attrs: Record<string, string>,
  inner: string,
  line: number,
  state: HtmlScanState,
) {
  if (tag === "title" && state.title === null) {
    state.title = inner.trim();
    state.titleLine = line;
  } else if (tag === "script") {
    if (attrs.src) state.refs.push({ kind: "initial", raw: attrs.src, line });
    if ((attrs.type ?? "").trim().toLowerCase() === "application/ld+json") auditJsonLd(inner, line, state);
  }
}

function handleMetaTag(attrs: Record<string, string>, line: number, state: HtmlScanState) {
  if (attrs.charset?.trim()) state.hasCharset = true;
  const name = attrs.name?.trim().toLowerCase() ?? "";
  const prop = attrs.property?.trim().toLowerCase() ?? "";
  const content = attrs.content?.trim() ?? "";
  if (name === "viewport" && content) state.hasViewport = true;
  if (name === "description") {
    state.description = content;
    state.descLine = line;
  }
  if (name === "robots" && /\b(?:noindex|none)\b/i.test(content)) state.noindex = true;
  if (prop.startsWith("og:")) state.hasOg = true;
  if ((prop === "og:image" || name === "twitter:image") && content) {
    state.socialImages.push({ prop: prop || name, url: content, line });
  } else if (prop === "og:url" && content) {
    state.ogUrl = { url: content, line };
  }
}

function handleLinkTag(attrs: Record<string, string>, line: number, state: HtmlScanState) {
  const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/);
  const href = attrs.href?.trim() ?? "";
  if (rels.includes("canonical") && href) {
    state.canonicals.push({ href, line });
  } else if (rels.includes("alternate") && attrs.hreflang) {
    state.hreflangs.push({ code: attrs.hreflang.trim(), href, line });
  } else if (href && !rels.includes("preconnect") && !rels.includes("dns-prefetch") && !rels.includes("alternate")) {
    state.refs.push({
      kind: rels.includes("stylesheet") || rels.includes("modulepreload") ? "initial" : "asset",
      raw: href,
      line,
    });
  }
}

function handleImgTag(attrs: Record<string, string>, present: Set<string>, line: number, state: HtmlScanState) {
  if (!present.has("alt")) {
    state.err("missing-alt", line, "<img> missing alt", 'Add alt="..." or alt="".');
  }
  const srcVal = attrs.src?.trim() ?? "";
  const srcsetUrls: string[] = [];
  if (srcVal) state.refs.push({ kind: "asset", raw: srcVal, line });
  if (attrs.srcset) {
    collectSrcsetRefs(attrs.srcset, line, state.refs);
    for (const part of attrs.srcset.split(",")) {
      const url = part.trim().split(/\s+/)[0];
      if (url) srcsetUrls.push(url);
    }
  }
  state.imgs.push({
    src: srcVal,
    srcset: srcsetUrls,
    hasWidth: present.has("width") && Number(attrs.width) > 0,
    hasHeight: present.has("height") && Number(attrs.height) > 0,
    line,
  });
}

function handleOpenTag(
  tag: string,
  attrs: Record<string, string>,
  present: Set<string>,
  line: number,
  state: HtmlScanState,
) {
  for (const name of attrs.class?.split(/\s+/) ?? []) if (name) state.classes.add(name);
  if (attrs.id) {
    if (state.ids.has(attrs.id)) {
      state.err("duplicate-id", line, `Duplicate id "#${attrs.id}"`, `Make id="${attrs.id}" unique.`);
    } else {
      state.ids.add(attrs.id);
    }
  }
  if (tag === "html") {
    state.lang = attrs.lang?.trim() ?? null;
    state.langLine = line;
  } else if (tag === "meta") {
    handleMetaTag(attrs, line, state);
  } else if (tag === "link") {
    handleLinkTag(attrs, line, state);
  } else if (tag === "a" && present.has("href")) {
    state.refs.push({ kind: "link", raw: attrs.href, line });
  } else if (tag === "form") {
    state.openForm = {
      id: attrs.id,
      hasPassword: false,
      isPlain:
        attrs.method?.trim().toLowerCase() === "post" && !state.isInIsland && !attrs.action?.includes(FOR_EVERYBODY),
      action: present.has("action") ? attrs.action.trim() : null,
      method: present.has("method") ? attrs.method.trim().toLowerCase() : null,
      role: present.has("role") ? attrs.role.trim().toLowerCase() : null,
      line,
    };
    state.forms.push(state.openForm);
    // With `onSubmit` on the form, the server has written a method. Here a handler can only be on the button or around it.
    if (state.isInIsland && !present.has("method") && attrs.role !== "search" && !isOtherAddress(attrs.action)) {
      state.warn(
        "island-form-without-method",
        line,
        "Pressed before its island runs, this <form> sends its fields in the address of the page",
        'Add method="post" if a script handles the form, or method="get" if the browser should send it.',
      );
    }
    if (present.has("action") && attrs.action.trim()) state.refs.push({ kind: "link", raw: attrs.action, line });
  } else if (tag === "input" && attrs.name === "_token" && state.openForm) {
    state.openForm.isPlain = false;
  } else if (tag === "input" && attrs.type?.toLowerCase() === "password") {
    if (attrs.form) state.passwordFormIds.add(attrs.form);
    else if (state.openForm) state.openForm.hasPassword = true;
  } else if (tag === "img") {
    handleImgTag(attrs, present, line, state);
  } else if (tag === "source" || tag === "video" || tag === "audio" || tag === "iframe") {
    if (attrs.src) state.refs.push({ kind: "asset", raw: attrs.src, line });
    if (attrs.srcset) collectSrcsetRefs(attrs.srcset, line, state.refs);
    if (tag === "video" && attrs.poster) state.refs.push({ kind: "asset", raw: attrs.poster, line });
  } else if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    if (level === 1) state.h1Count++;
    if (!state.noindex && !state.isLive && state.lastHeading > 0 && level > state.lastHeading + 1) {
      state.warn(
        "skipped-heading",
        line,
        `Heading jumped <h${state.lastHeading}> to <h${level}>`,
        `Use <h${state.lastHeading + 1}>.`,
      );
    }
    state.lastHeading = level;
  }
}

function checkPasswordForms({ forms, passwordFormIds, err }: HtmlScanState) {
  for (const { id, method, hasPassword, line } of forms) {
    if (!hasPassword && !passwordFormIds.has(id ?? "")) continue;
    if (method === "post" || method === "dialog") continue;
    err(
      "password-in-address",
      line,
      "This <form> sends its password field in the address of the page",
      'Set method="post" on the form.',
    );
  }
}

function checkPageMeta(state: HtmlScanState) {
  const { err, warn } = state;
  if (!state.lang) err("missing-lang", state.langLine, "Missing <html lang>", "Set meta.lang.");
  else if (!BCP47_RE.test(state.lang))
    err("invalid-lang", state.langLine, `Invalid lang "${state.lang}"`, 'Use BCP-47 like "en".');
  if (!state.hasCharset) err("missing-meta", 1, "Missing <meta charset>", 'Include <meta charset="utf-8"/>.');
  if (!state.hasViewport)
    err("missing-meta", 1, 'Missing <meta name="viewport">', "Keep default viewport or set meta.viewport.");

  const skipSeo = state.isError || state.isLive || state.noindex;
  if (!state.isLive && !state.title)
    err("missing-title", state.titleLine, "Missing <title>", `Set meta.title on ${state.page}.`);
  if (!skipSeo && !state.description)
    warn(
      "missing-description",
      state.descLine,
      'Missing <meta name="description">',
      `Set meta.description on ${state.page}.`,
    );
  if (!skipSeo && state.h1Count === 0) warn("missing-h1", 1, "No <h1> heading", `Add one <h1> on ${state.page}.`);
  if (!skipSeo && state.h1Count > 1)
    warn("multiple-h1", 1, `${state.h1Count} <h1> headings`, "Keep one <h1> per page.");
  if (state.origin && !state.canonicals.length && !state.noindex)
    warn("missing-canonical", 1, "Missing canonical link", "Keep Site.origin set.");

  for (const img of state.imgs) {
    if (!img.hasWidth || !img.hasHeight) {
      warn(
        "missing-image-dimensions",
        img.line,
        `<img> missing width/height (${img.src || "inline"})`,
        "Add width and height attributes or use a local ./ or public/ raster image.",
      );
    }
  }
  if (state.canonicals.length > 1) {
    err(
      "bad-canonical",
      state.canonicals[1].line,
      `${state.canonicals.length} canonical tags`,
      "Emit one canonical via meta.canonical.",
    );
  }
  if (!state.isError && state.deferFallbackInMain > 0 && state.mainTextOutsideDefer === 0) {
    warn(
      "defer-main-content",
      state.deferMainLine,
      "Main content sits only inside <Defer> or a personal() part with a fallback; visitors without JavaScript stay on the fallback",
      "Render primary content directly (or use a personal() part without fallback, which needs no JavaScript) and keep <Defer> for secondary sections.",
    );
  }
  if (!skipSeo && state.ogUrl && state.canonicals[0]) {
    const og = decodeEntities(state.ogUrl.url);
    const canon = decodeEntities(state.canonicals[0].href);
    if (og !== canon) {
      warn(
        "social-mismatch",
        state.ogUrl.line,
        `og:url "${og}" differs from canonical "${canon}"`,
        "Remove meta.openGraph.url to inherit canonical, or set both to the same URL.",
      );
    }
  }
}

function createScanState(rel: string, buf: Uint8Array, options: ScanHtmlOptions): HtmlScanState {
  const { sourceFile, maxHtml = 0, trailingSlash = true, isLive = false, ldIds = new Set<string>(), origin } = options;
  const page = pagePathOf(rel, trailingSlash);
  const isError = ERROR_FILES.has(rel);
  const issues: CheckFinding[] = [];
  const err: HtmlReporter = (kind, line, detail, fix) =>
    issues.push({ page, file: rel, sourceFile, kind, severity: "error", line, detail, fix });
  const warn: HtmlReporter = (kind, line, detail, fix) =>
    issues.push({ page, file: rel, sourceFile, kind, severity: "warning", line, detail, fix });

  if (maxHtml > 0 && buf.byteLength > maxHtml) {
    err("html-budget", 1, `${buf.byteLength} B exceeds ${maxHtml} B`, "Trim HTML or raise --max-html-bytes.");
  }

  return {
    rel,
    page,
    bytes: buf.byteLength,
    isError,
    isLive,
    origin,
    ldIds,
    hasCharset: false,
    hasViewport: false,
    lang: null,
    langLine: 1,
    title: null,
    titleLine: 1,
    description: null,
    descLine: 1,
    noindex: isError,
    h1Count: 0,
    lastHeading: 0,
    mainDepth: 0,
    isInIsland: false,
    openForm: null,
    passwordFormIds: new Set(),
    deferDepth: 0,
    deferFallbackInMain: 0,
    deferMainLine: 1,
    mainTextOutsideDefer: 0,
    ogUrl: null,
    hasOg: false,
    canonicals: [],
    hreflangs: [],
    socialImages: [],
    imgs: [],
    bcUrls: [],
    ldRefs: [],
    ids: new Set(),
    classes: new Set(),
    refs: [],
    forms: [],
    issues,
    err,
    warn,
  };
}

export function scanHtml(rel: string, buf: Uint8Array, options: ScanHtmlOptions): PageScan {
  const state = createScanState(rel, buf, options);
  const text = openScripts(new TextDecoder().decode(buf));
  let line = 1;
  let lastIdx = 0;

  let textCursor = 0;
  const deferTagStack: string[] = [];
  const tableTags: string[] = [];
  TAG_RE.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = TAG_RE.exec(text)); ) {
    for (let i = lastIdx; i < match.index; i++) if (text.charCodeAt(i) === 10) line++;
    if (state.mainDepth > 0 && match.index > textCursor) {
      const chunk = text.slice(textCursor, match.index).trim();
      if (chunk) {
        if (state.deferDepth > 0) state.deferFallbackInMain++;
        else state.mainTextOutsideDefer += chunk.length;
      }
    }
    lastIdx = match.index;
    textCursor = TAG_RE.lastIndex;
    if (!match[2]) {
      if (match[0].startsWith("<!--$i:")) state.isInIsland = true;
      else if (match[0] === "<!--/$i-->") state.isInIsland = false;
      continue;
    }

    const tag = match[2].toLowerCase();
    if (match[1] === "/") {
      if (tag === "form") state.openForm = null;
      if (tag === "main" && state.mainDepth > 0) state.mainDepth--;
      if (tableTags.includes(tag)) tableTags.length = tableTags.lastIndexOf(tag);
      if (deferTagStack.length > 0 && deferTagStack[deferTagStack.length - 1] === tag) {
        deferTagStack.pop();
        state.deferDepth = deferTagStack.length;
      }
      continue;
    }

    const startLine = line;
    const isSelfClosing = match[4] === "/";
    const { attrs, present } = parseAttributes(match[3]);
    if (tag === "title" || tag === "script" || tag === "style" || tag === "template") {
      const closeIdx = text.toLowerCase().indexOf(`</${tag}`, TAG_RE.lastIndex);
      const inner = closeIdx >= 0 ? text.slice(TAG_RE.lastIndex, closeIdx) : "";
      if (closeIdx >= 0) {
        const gt = text.indexOf(">", closeIdx);
        TAG_RE.lastIndex = gt >= 0 ? gt + 1 : text.length;
      }
      textCursor = TAG_RE.lastIndex;
      if (tag !== "template") handleRawTextTag(tag, attrs, inner, startLine, state);
      continue;
    }
    if (!isSelfClosing) {
      if (tag === "main") state.mainDepth++;
      if (TABLE_TAGS.has(tag)) tableTags.push(tag);
      const around = present.has("data-bj-late") ? tableTags.at(-1) : undefined;
      if (around && REFUSES_BOXES.has(around)) {
        state.err(
          "misplaced-defer",
          startLine,
          `<Defer> or a personal() part with a fallback stands directly in <${around}>, where browsers allow no box: the fallback stays for ever, and the part shows up in front of it`,
          `Put the whole <${around === "svg" ? "svg" : "table"}> into it, or give the part no fallback.`,
        );
      }
      if (state.mainDepth > 0 && present.has("data-bj-late")) {
        if (state.deferDepth === 0) state.deferMainLine = startLine;
        deferTagStack.push(tag);
        state.deferDepth = deferTagStack.length;
      } else if (deferTagStack.length > 0 && deferTagStack[deferTagStack.length - 1] === tag) {
        deferTagStack.push(tag);
        state.deferDepth = deferTagStack.length;
      }
    }
    handleOpenTag(tag, attrs, present, startLine, state);
  }

  checkPasswordForms(state);
  checkPageMeta(state);
  return {
    rel: state.rel,
    page: state.page,
    lang: state.lang,
    bytes: state.bytes,
    noindex: state.noindex,
    title: state.title,
    titleLine: state.titleLine,
    description: state.description,
    descLine: state.descLine,
    canonicals: state.canonicals,
    hreflangs: state.hreflangs,
    socialImages: state.socialImages,
    imgs: state.imgs,
    hasOg: state.hasOg,
    bcUrls: state.bcUrls,
    ldRefs: state.ldRefs,
    ids: state.ids,
    classes: state.classes,
    refs: state.refs,
    forms: state.forms,
    issues: state.issues,
  };
}

const normActionPath = (p: string, basePath = "") => {
  const stripped = basePath && (p === basePath || p.startsWith(basePath + "/")) ? p.slice(basePath.length) || "/" : p;
  return stripped.length > 1 ? trimEndSlashes(stripped) : "/";
};

/** A form without a method may be sent by a script when the page has parts that run in the browser or arrive later. */
const mayHaveScript = (html: string) => ["<!--$i:", "data-e=", "data-bj-late="].some((mark) => html.includes(mark));

/** Finds forms that would not reach the action they are for. `html` is the text of a page as dev just sent it. */
export function createFormChecker(pages: readonly Page[], basePath?: string) {
  const matcher = createRouteMatcher(pages.map((page) => ({ path: normActionPath(page.path), value: page })));

  const findProblem = ({ action, method, role, isPlain }: PageForm, from: string, trustsForms: boolean) => {
    const ref = action ? resolveRef(from, action) : { kind: "internal", path: from };
    const page = ref.kind === "internal" && ref.path && matcher.match(normActionPath(ref.path, basePath))?.value;
    if (!page) return;
    const name = method === "post" && URL.parse(action ?? "", "http://page")?.searchParams.get("_action");
    const names = page.action ? actionNamesOf(page.action) : [];
    if (name && names && !names.includes(name)) {
      return {
        kind: "form-unknown-action",
        detail: `<form> runs the action "${name}", which "${page.path}" does not have`,
        fix: names.length
          ? `Its actions: ${names.join(", ")}.`
          : 'Give the page an action, or write an address: "/save/".',
      };
    }
    if (page.action && ((isPlain && runsOnce(page.action)) || (method === null && role !== "search" && !trustsForms))) {
      return { kind: "plain-form", detail: `${PLAIN_FORM.detail}. It is sent to "${ref.path}"`, fix: PLAIN_FORM.fix };
    }
    if (method === "post" && page.action && !runsOnce(page.action)) {
      return {
        kind: "plain-action",
        severity: "warning" as const,
        detail: `A form is sent to a function of "${page.path}" that isn't made with formAction(). Unless it passes the form on to one, that can run twice or for another visitor`,
        fix: 'Write it as action: formAction((fields, ctx) => { … }), with import { formAction } from "bloodjet/forms".',
      };
    }
  };

  return ({ page, rel, forms }: PageScan, sourceFile = rel, html?: string): CheckFinding[] => {
    const trustsForms = html !== undefined && (mayHaveScript(html) || forms.some(({ method }) => method === "post"));
    return forms.flatMap((form) => {
      const problem = findProblem(form, page, trustsForms);
      return problem ? { severity: "error", ...problem, page, file: rel, sourceFile, line: form.line } : [];
    });
  };
}
