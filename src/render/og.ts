import { onceFor } from "../core/once";
import { writeWarn } from "../core/terminal";
import { logError } from "../core/log-error";
import { SizedCache } from "../core/sized-cache";
import { statSync } from "node:fs";
import { posix } from "node:path";
import type { ComponentChildren } from "preact";
import { contentCache, hash } from "../core/cache";
import { decodeEntities } from "../core/entities";
import { cookieText, sortCookies } from "../core/cookies";
import { randomId, signValue, validateSecrets, verifyValue } from "../core/crypto";
import { isBuiltServer } from "../core/data-folder";
import { findInFolder } from "../core/local-file";
import { asList, markPublicResponse, requireNonNegativeInt, requirePositiveInt } from "../core/http-utils";
import { OutboundError, type FetchLike } from "../core/outbound";
import { getRequestScope, getSharedWork, SharedWork } from "../core/request-scope";
import { createLimiter } from "../images/optimize";
import { loadSafeImage, safeLocalPath, type FindPicture } from "../images/safe";
import { assetPrefix, errorPages, type Manifest } from "../core/constants";
import { isAbsolute, resolve } from "../core/paths";
import { fileAt, isFileAddress } from "../core/site-files";
import { warnAboutPicture } from "../core/value-warning";
import type { Address, Page, Site } from "../index";
import { admitPathname } from "../routing/admit";
import { normalizeNfc } from "../routing/route-match";
import { publicPageTest, type ResolvedConfig } from "../routing/rules";
import { resolveMetadata, type ResolvedMetadata } from "../seo/head";
import { resolvePageMeta, staticPageMeta } from "./head";
import type { FontSpec } from "../styles/fonts";
import { defaultOg } from "./default-og";
import { renderServer } from "./ssr";
import { trimEndSlashes } from "../core/slashes";
import { isOwnPath } from "../core/redirect";

export { OutboundError };
export type OgFormat = "png" | "jpeg" | "webp";
type Secrets = string | readonly string[];
type Dict = Record<string, unknown>;
type Params = Record<string, string | string[]>;
type OgNode = ComponentChildren | string;
type TakumiNeeds = {
  ignoredDeclarations: readonly { property: string; value: string }[];
  missingCharacters: readonly string[];
  images: readonly string[];
  fontFiles: readonly string[];
};
type TakumiInner = {
  needs: (html: string, opts: Dict) => Promise<TakumiNeeds>;
  render: (html: string, opts: Dict) => Promise<Uint8Array>;
};
type TakumiRenderer = {
  registerFont: (font: Uint8Array | (Exclude<OgFontInput, string> & { data: Uint8Array })) => Promise<void>;
  inner?: Partial<TakumiInner>;
};
type ReadyRenderer = TakumiRenderer & { inner: TakumiInner };
type CoreMod = { Renderer: new () => unknown };
type CacheEntry = { bytes: Uint8Array<ArrayBuffer>; type: string; isPartial: boolean };
export type OgFontInput =
  | string
  | {
      name?: string;
      path?: string;
      data?: Uint8Array | ArrayBuffer;
      weight?: number;
      style?: "normal" | "italic" | "oblique";
    };
export interface OgOptions {
  width?: number;
  height?: number;
  format?: OgFormat;
  quality?: number;
  debug?: boolean;
  fonts?: readonly OgFontInput[];
  css?: string;
  root?: string;
  lang?: string;
  remoteOrigins?: readonly string[];
  fetch?: { timeoutMs?: number; maxBytes?: number; maxDim?: number; fetch?: FetchLike };
  strictCss?: boolean;
  onMissingGlyph?: "error" | "warn" | "ignore";
  _loadCore?: () => Promise<CoreMod | null>;
  _skipNeeds?: boolean;
  _pictures?: SitePictures;
}
/** Where a card of the site gets its pictures. It is made without one that it may not show, and `page` is told then. */
type SitePictures = { find: FindPicture; page: string };
export interface OgContext {
  path: string;
  title: string;
  description?: string;
  params: Params;
  meta: ResolvedMetadata;
  origin?: string;
}
export type OgRenderer = (ctx: OgContext) => ComponentChildren | Promise<ComponentChildren>;
export interface OgConfig extends OgOptions {
  render?: OgRenderer;
  path?: string | ((ctx: OgContext) => string);
  secret?: Secrets;
  alt?: string;
}
export type OgPageConfig = Partial<Omit<OgConfig, "secret">>;
type OgReply = ComponentChildren | { element: OgNode; options?: OgOptions };
export interface OgHandlerOptions extends OgOptions {
  secret: Secrets;
  render: (req: Request, params: Dict) => OgReply | Promise<OgReply>;
  maxConcurrency?: number;
  maxQueue?: number;
  timeoutMs?: number;
  dev?: boolean;
  onWarning?: (warnings: string[], params: Dict) => void;
}

const TAKUMI = "@takumi-rs/core";
const EXT: Record<OgFormat, string> = { png: "png", jpeg: "jpg", webp: "webp" };
const SAFE_PATH = /^\/(?!\/|api\/|\.bloodjet$)(?!.*(?:^|\/)\.\.?(?:\/|$))[^?#\\\0]+$/;
const LOCAL_REF = /(?:src=|url\()(?:"|'|&quot;)?(\/[^/"')\s&][^"')\s&]*)/g;
/**
 * The word in CSS, where each letter can be written as its number, and a line can break between two. A space ends such a
 * number, and `_` is one in the classes of Tailwind.
 */
const inCss = (word: string) =>
  [...word]
    .map(
      (c) => `(?:\\\\?${c}|\\\\0{0,4}${c.charCodeAt(0).toString(16)}(?:\\r\\n|[\\s_])?)(?:\\\\(?:\\r\\n|[\\n\\r\\f]))*`,
    )
    .join("");
const PICTURE_IN_TEXT = new RegExp(`(${inCss("data:")})|${inCss("<svg")}`, "gi");
/** One transparent pixel. */
const NO_PICTURE = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==",
);
const TOK_RE = /\/([\w-]+\.[\w-]+)\.(png|jpg|webp)$/;
/** The site signs these addresses, but a visitor may choose what a title on them says, and so how many there are. */
const MAX_CACHED_BYTES = 32 * 1024 * 1024;
const pool = new Map<string, Promise<ReadyRenderer>>();
let coreMod: Promise<CoreMod> | undefined;

const bytes = (data: Uint8Array | ArrayBuffer) => (data instanceof Uint8Array ? data : new Uint8Array(data));
const toHtml = (node: OgNode) => (typeof node === "string" ? node : renderServer(node));
/**
 * Takumi draws a picture that is written into an attribute or into CSS without asking for its bytes, so nothing could
 * check it. It knows one only in small letters. In capitals it is an address like any other, and is asked for. That holds
 * for a font in `@font-face` too, because whatever is left out here is a place to hide a picture in.
 */
const askForPictures = (text: string) => text.replace(PICTURE_IN_TEXT, (_, data?: string) => (data ? "DATA:" : "<SVG"));

function askForPicturesOf(html: string, load: (src: string) => Promise<Uint8Array>): Promise<string> {
  let css = "";
  return new HTMLRewriter()
    .on("*", {
      async element(el) {
        for (const [name, raw] of [...el.attributes]) {
          const value = decodeEntities(raw);
          // A drawing asks for none of the pictures in it, however they are spelled, so they are loaded here.
          const address = name.endsWith("href") ? URL.parse(value) : null;
          const checked =
            address?.protocol === "data:"
              ? `data:;base64,${(await load(address.href)).toBase64()}`
              : askForPictures(value);
          // Also without a picture, so that Takumi reads what was read here.
          el.setAttribute(name, Bun.escapeHTML(checked));
        }
      },
    })
    .on("style", {
      text(chunk) {
        css += chunk.text;
        if (chunk.lastInTextNode) chunk.replace(askForPictures(css), { html: true });
        else chunk.remove();
        if (chunk.lastInTextNode) css = "";
      },
    })
    .transform(new Response(html))
    .text();
}
/** One of ours. The message of any other error is for the log only. */
class OgError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
const fail = (code: string, message: string, status?: number) => new OgError(code, message, status);
const isForVisitor = (error: unknown): error is OgError => error instanceof OgError && error.status !== 500;
const text = (status: number, body: string, headers?: Record<string, string>) =>
  new Response(body, { status, headers });
const okInt = (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= 2048;
type OgFont = Exclude<OgFontInput, string> & { data: Uint8Array };
const fontKey = ({ name, weight, style, data }: OgFont) => JSON.stringify([name, weight, style, hash(data)]);

/** Reads a font that is given as a path, so another font in the same file makes another image. */
async function readFont(item: OgFontInput, root?: string): Promise<OgFont> {
  const font = typeof item === "string" ? { path: item } : item;
  if (font.data) return { ...font, data: bytes(font.data) };
  const path = font.path ?? "";
  const written = isAbsolute(path) || !path ? path : root ? safeLocalPath(path, root) : resolve(path);
  const file = fileAt(path) ?? written;
  return { ...font, data: await Bun.file(file).bytes() };
}

function dims(options: OgOptions) {
  const { width = 1200, height = 630, format = "png", quality = 85 } = options;
  if (!okInt(width) || !okInt(height)) throw fail("INVALID_OPTIONS", "OG size 1..2048.");
  if (!(format in EXT)) throw fail("INVALID_OPTIONS", `Unsupported format "${format}".`);
  if (!Number.isFinite(quality) || quality < 1 || quality > 100) throw fail("INVALID_OPTIONS", "Quality 1..100.");
  return { width, height, format, quality };
}

const missingRenderer = () => fail("MISSING_PEER", `Run: bun add ${TAKUMI}@2.23.2`, 500);

// A failed load is not kept, so installing the package fixes a running dev server.
function loadCore() {
  return (coreMod ??= (import(TAKUMI) as Promise<CoreMod>).catch((error) => {
    coreMod = undefined;
    if (isBuiltServer()) {
      throw fail(
        "MISSING_PEER",
        'This server was built without a renderer for pictures. Use a finished picture, or run the site with "bloodjet start".',
        500,
      );
    }
    if (error?.name === "ResolveMessage" && error.specifier === TAKUMI) throw missingRenderer();
    const reason = String(error?.message ?? error).split("\n")[0];
    throw fail(
      "MISSING_PEER",
      `${TAKUMI} could not load on ${process.platform}-${process.arch}. Run "bun install" on this machine. ${reason}`,
      500,
    );
  }));
}

async function getRenderer(opts: OgOptions): Promise<ReadyRenderer> {
  const fonts = await Promise.all((opts.fonts ?? []).map((font) => readFont(font, opts.root)));
  const create = async (): Promise<ReadyRenderer> => {
    const core = await (opts._loadCore?.() ?? loadCore());
    if (!core) throw missingRenderer();
    const renderer = new core.Renderer() as TakumiRenderer;
    if (!renderer.inner?.needs || !renderer.inner?.render) {
      throw fail("MISSING_PEER", `Need ${TAKUMI} >=2.23.2 <2.25.0`, 500);
    }
    for (const font of fonts) {
      await renderer.registerFont(font.name || font.weight || font.style ? font : font.data);
    }
    return renderer as ReadyRenderer;
  };
  if (opts._loadCore) return create();
  const key = fonts.map(fontKey).join("|") || "default";
  if (pool.size >= 8 && !pool.has(key)) pool.clear();
  return onceFor(pool, key, create);
}

export async function renderOg(node: OgNode, opts: OgOptions = {}) {
  const rawOpts = opts as Record<string, unknown>;
  if (rawOpts.allowedHosts !== undefined) {
    throw new Error(
      "OgOptions.allowedHosts is not supported; use remoteOrigins: string[] with exact http(s)://host[:port] origins.",
    );
  }
  const { width, height, format, quality } = dims(opts);
  let isPartial = false;
  const { _pictures: pictures, root, remoteOrigins } = opts;
  const fetchOptions = { root, find: pictures?.find, remoteOrigins, ...opts.fetch };
  const leaveOut = (src: string, error: unknown) => {
    // What failed at another server may work the next time.
    if (!pictures || !(error instanceof OutboundError) || error.status >= 500) throw error;
    const address = src.length > 200 ? `${src.slice(0, 40)}…` : src;
    warnAboutPicture(`The card of ${pictures.page}`, address, error.status === 404 ? undefined : error.message);
    isPartial = true;
    return NO_PICTURE;
  };
  const load = (src: string) => loadSafeImage(src, fetchOptions).catch((error) => leaveOut(src, error));
  const html = await askForPicturesOf(await toHtml(node), load);
  const renderer = await getRenderer(opts);
  const base = {
    width,
    height,
    ...(opts.css && { css: [askForPictures(opts.css)] }),
    ...(opts.lang && { lang: opts.lang }),
  };
  const warnings: string[] = [];
  let images: { src: string; data: Uint8Array }[] = [];
  if (!opts._skipNeeds) {
    const needs = await renderer.inner.needs(html, base);
    const unsupported = needs.ignoredDeclarations.map((decl) => `${decl.property}: ${decl.value}`);
    if (needs.fontFiles.length)
      unsupported.push("@font-face (add the font to page.fonts, site.fonts or site.og.fonts)");
    if (opts.strictCss !== false && unsupported.length)
      throw fail("UNSUPPORTED_CSS", `Unsupported CSS: ${unsupported.join(", ")}`);
    if (needs.missingCharacters.length && opts.onMissingGlyph !== "ignore") {
      const chars = needs.missingCharacters.slice(0, 12).join(" ");
      const message = `Missing glyphs (${chars}). Add a font to page.fonts, site.fonts or site.og.fonts.`;
      if (opts.onMissingGlyph === "error") throw fail("MISSING_GLYPH", message, 422);
      warnings.push(message);
    }
    if (needs.images.length) {
      images = await Promise.all(needs.images.map(async (src) => ({ src, data: await load(src) })));
    }
  }
  const draw = () =>
    renderer.inner.render(html, {
      ...base,
      format,
      ...(format !== "png" && { quality }),
      ...(opts.debug && { drawDebugBorder: true }),
      ...(images.length && { images }),
    });
  const raw = await draw().catch(async (error) => {
    // The start of a picture can be right when its end is missing. Only drawing it shows that.
    const broken = await Array.fromAsync(images, async (image) => {
      const alone = `<img src="${Bun.escapeHTML(image.src)}">`;
      const drawn = renderer.inner.render(alone, { width: 1, height: 1, format, images: [image] });
      return drawn.then(
        () => false,
        () => true,
      );
    });
    if (!broken.includes(true)) throw error;
    images = images.map((image, i) =>
      broken[i] ? { ...image, data: leaveOut(image.src, new OutboundError(415, "Unreadable image")) } : image,
    );
    return draw();
  });
  return { bytes: new Uint8Array(raw), width, height, format, contentType: `image/${format}`, warnings, isPartial };
}

export async function signOgUrl(path: string, payload: Dict, secret: Secrets, format: OgFormat = "png") {
  if (!(format in EXT)) throw fail("INVALID_OPTIONS", `Unsupported format "${format}".`);
  const ext = EXT[format];
  return `${trimEndSlashes(path)}/${signValue(JSON.stringify(payload), asList(secret), `og-url:${ext}`)}.${ext}`;
}

async function verifyOgToken<T = Dict>(
  input: string | URL,
  secret: Secrets,
): Promise<{ payload: T; cacheKey: string } | null> {
  const url = typeof input === "string" ? URL.parse(input, "http://localhost") : input;
  const match = url && url.pathname.length <= 2112 ? TOK_RE.exec(url.pathname) : null;
  if (!match) return null;
  const token = match[1]!;
  const ext = match[2]!;
  const payload = verifyValue(token, asList(secret), `og-url:${ext}`);
  if (payload === null) return null;
  try {
    return { payload: JSON.parse(payload) as T, cacheKey: `${token}.${ext}` };
  } catch {
    // Corrupted or non-JSON payload inside token: treat as invalid signature.
    return null;
  }
}

export async function verifyOgUrl<T = Dict>(input: string | URL, secret: Secrets): Promise<T | null> {
  const verified = await verifyOgToken<T>(input, secret);
  return verified ? verified.payload : null;
}

export function createOgHandler(opts: OgHandlerOptions): (req: Request) => Promise<Response> {
  const secrets = validateSecrets(asList(opts.secret), "og.secret");
  const maxConcurrency = requirePositiveInt(opts.maxConcurrency ?? 4, "maxConcurrency");
  const maxQueue = requireNonNegativeInt(opts.maxQueue ?? 256, "maxQueue");
  const timeoutMs = requirePositiveInt(opts.timeoutMs ?? 5000, "timeoutMs");
  const cache = new SizedCache<CacheEntry>(MAX_CACHED_BYTES);
  const inflight = new Map<string, Promise<CacheEntry>>();
  const busy = (): never => {
    throw fail("BUSY", "OG busy", 503);
  };
  const runLimited = createLimiter(maxConcurrency, maxQueue, busy);

  async function runJob(req: Request, params: Dict, cacheKey: string): Promise<CacheEntry> {
    const deadline = Date.now() + timeoutMs;
    let timer: Timer | undefined;
    try {
      const rendered = await new Promise<Awaited<ReturnType<typeof renderOg>>>((resolveRender, rejectRender) => {
        runLimited(
          () => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              rejectRender(fail("BUSY", "OG busy", 503));
              return Promise.resolve();
            }
            // Whoever asks first must leave no trace in the picture that all others get.
            const work = new SharedWork();
            work.isCard = true;
            const run = work.run(async () => {
              const reply = await opts.render(req, params);
              const wrapped = !!reply && typeof reply === "object" && "element" in reply && !("type" in reply);
              return renderOg(wrapped ? reply.element : reply, wrapped ? { ...opts, ...reply.options } : opts);
            });
            timer = setTimeout(() => rejectRender(fail("TIMEOUT", "Timeout", 504)), remaining);
            run.then(resolveRender, rejectRender);
            // Keep the slot until the underlying render finishes so timed-out work never piles up.
            return run.catch(() => {}).then(() => work.end());
          },
          { timeoutMs: Math.max(1, deadline - Date.now()) },
        ).catch(rejectRender);
      });
      if (rendered.warnings.length) opts.onWarning?.(rendered.warnings, params);
      const { bytes, contentType: type, isPartial } = rendered;
      const entry: CacheEntry = { bytes, type, isPartial };
      if (!opts.dev) cache.set(cacheKey, entry, entry.bytes.byteLength);
      return entry;
    } catch (error) {
      if (!isForVisitor(error)) logError(error, "[bloodjet/og] A card could not be drawn");
      throw error;
    } finally {
      clearTimeout(timer);
      inflight.delete(cacheKey);
    }
  }

  return async (req) => {
    if (req.method !== "GET" && req.method !== "HEAD") return text(405, "", { Allow: "GET, HEAD" });
    const url = URL.parse(req.url);
    if (!url || url.pathname.length > 2112 || url.search.length > 2048) return text(414, "Too long");
    const verified = await verifyOgToken(url, secrets);
    if (!verified) return text(403, "Invalid OG signature");

    const { payload: params, cacheKey } = verified;
    let entry = opts.dev ? undefined : cache.get(cacheKey);
    if (!entry) {
      let job = inflight.get(cacheKey);
      if (!job) inflight.set(cacheKey, (job = runJob(req, params, cacheKey)));
      try {
        entry = await job;
      } catch (error) {
        if (isForVisitor(error)) {
          return text(error.status, error.message, error.status === 503 ? { "Retry-After": "5" } : undefined);
        }
        return text(500, "OG failed");
      }
    }
    const res = new Response(req.method === "HEAD" ? null : entry.bytes, {
      status: 200,
      headers: {
        "Content-Type": entry.type,
        "Cache-Control": opts.dev
          ? "no-cache, no-store"
          : entry.isPartial
            ? "public, no-transform, max-age=300"
            : "public, immutable, no-transform, max-age=31536000",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": String(entry.bytes.byteLength),
      },
    });
    return opts.dev ? res : markPublicResponse(res);
  };
}

function activeOg(site: Site, page: Page, meta?: ResolvedMetadata, skip = false, viewMeta?: Site["meta"]) {
  if (page.og === false || skip) return null;
  if (meta?.openGraph === false || /\b(?:noindex|none)\b/i.test(meta?.robots ?? "")) return null;
  const hasImages = (metaInput?: Site["meta"]) => metaInput?.openGraph && metaInput.openGraph.images !== undefined;
  if (hasImages(viewMeta) || (!page.og && hasImages(staticPageMeta(page.meta)))) return null;
  const pageOg = typeof page.og === "function" ? { render: page.og } : page.og;
  const render = pageOg?.render ?? site.og?.render;
  if (!render && (meta?.openGraph.images !== undefined || (meta?.twitter && meta.twitter.images !== undefined)))
    return null;
  return { ...site.og, ...pageOg, render };
}

/**
 * @internal The live pages whose card is drawn when somebody asks for it, so the server needs the renderer. What render() returns
 * may still bring a picture. A page that always does so can say `og: false`.
 */
export const cardsOnRequest = (site: Site, config: ResolvedConfig, { socialImage }: Manifest): string[] =>
  (site.pages ?? [])
    .filter((page) => {
      if (!page.render || !(page.og || site.og) || errorPages.has(page.path) || !isForEverybody(site, page.path))
        return false;
      const card = activeOg(site, page, resolvePageMeta(site, page, config));
      return card && (card.render || !socialImage);
    })
    .map(({ path }) => path);

function siteSecrets(site: Site, dev: boolean) {
  const raw = site.og?.secret ?? Bun.env.BLOODJET_OG_SECRET;
  if (raw) return validateSecrets(asList(raw), "site.og.secret");
  if (dev) {
    const store = globalThis as Record<symbol, string | undefined>;
    return [(store[Symbol.for("bloodjet.ogDevSecret")] ??= randomId(32))];
  }
  throw fail("INVALID_OPTIONS", "Set site.og.secret or BLOODJET_OG_SECRET", 500);
}

/** The fonts for a page's image: those for images only, then the page's own, then the site's. Each is read once. */
function ogFonts(site: Site, root: string, srcDir = root) {
  const loaded = new Map<FontSpec, Promise<OgFont[]>>();
  const read = new Map<OgFontInput, Promise<OgFont>>();
  const load = async (spec: FontSpec): Promise<OgFont[]> => {
    const { resolveFont } = await import("../styles/fonts");
    try {
      const { name, files } = await resolveFont(spec, { root, srcDir });
      return [...files.values()].map((data) => ({ name, data: bytes(data) }));
    } catch {
      // Without a font that can't be resolved here, Takumi uses its built-in one.
      return [];
    }
  };
  return async (page: Page, forImages: readonly OgFontInput[] = []) => {
    const specs = [...new Set([...(page.fonts ?? []), ...(site.fonts ?? [])])];
    const fonts = await Promise.all(specs.map((spec) => loaded.getOrInsertComputed(spec, () => load(spec))));
    const own = forImages.map((font) => onceFor(read, font, () => readFont(font, root)));
    return [...(await Promise.all(own)), ...fonts.flat()];
  };
}

const logWarn = (routePath: string, warnings: string[]) =>
  logError(warnings.join(" "), `[bloodjet/og] ${routePath}`, writeWarn);

const makeCtx = (path: string, meta: ResolvedMetadata, origin?: string, params: Params = {}): OgContext => ({
  path,
  title: meta.title,
  description: meta.description,
  params,
  meta,
  origin,
});

function setTag(meta: ResolvedMetadata, url: string, config: OgConfig, path: string, size = dims(config)) {
  if (meta.openGraph === false) return;
  const image = {
    url,
    width: size.width,
    height: size.height,
    alt: config.alt ?? (meta.title || path),
    type: `image/${size.format}`,
  };
  meta.openGraph = { ...meta.openGraph, images: [image] };
}

/**
 * A card names a file of public/ as a page does. Undefined for a file behind middleware, because everybody may see the
 * card, and for an address of another host.
 */
function publicPathOf(address: string, site: Site, basePath: string): string | undefined {
  if (!isOwnPath(address)) return undefined;
  let path = posix.normalize(address);
  if (basePath && path.startsWith(`${basePath}/`)) path = path.slice(basePath.length);
  return isForEverybody(site, path) ? path : undefined;
}

export function createSiteOgBuilder(
  root: string,
  site: Site,
  cfg: ResolvedConfig,
  files: Map<string, Blob>,
  srcDir = root,
  // Whether the picture of a page may have this path of its own.
  claimPicture: (page: Page, path: string) => boolean = () => true,
) {
  const disk = contentCache(root, "og", "*.{png,jpg,webp}");
  const loadFonts = ogFonts(site, root, srcDir);
  const stampCache = new Map<string, string>();
  const fontKeyCache = new Map<OgFont, string>();
  const builtByKey = new Map<string, Promise<{ digest: string; file: Blob; warnings?: string[] } | null>>();
  const cachedFontKey = (f: OgFont) => {
    let k = fontKeyCache.get(f);
    if (k === undefined) fontKeyCache.set(f, (k = fontKey(f)));
    return k;
  };
  const pathOf = (address: string): string | undefined => {
    const path = publicPathOf(address, site, cfg.basePath);
    const file = fileAt(address) ?? (path && resolve(root, `public${path}`));
    const inPublic = file && findInFolder(resolve(root, "public"), file);
    // An import or a link may lead to a file that middleware guards at its own address.
    if (typeof inPublic === "object") return isForEverybody(site, `/${inPublic.path}`) ? inPublic.real : undefined;
    return fileAt(address);
  };
  const find: FindPicture = (address) => {
    const path = pathOf(address);
    return path ? Promise.resolve(Bun.file(path)) : undefined;
  };
  let unavailable = false;
  async function attach(page: Page, meta: ResolvedMetadata, skip: boolean, out: string, hasImage = false) {
    const config = out.includes("[") ? null : activeOg(site, page, meta, skip);
    if (!config || (!config.render && (hasImage || page.render || (!site.og && !page.og && !meta.title)))) return;
    const size = dims(config);
    const ext = EXT[size.format];
    const ctx = makeCtx(page.path, meta, site.origin);
    const html = config.render
      ? await toHtml(await config.render(ctx))
      : defaultOg(ctx, site, find, size.width, size.height);
    const stamps =
      html.includes("src=") || html.includes("url(")
        ? [...html.matchAll(LOCAL_REF)].map(([, refPath]) => {
            let hit = stampCache.get(refPath!);
            if (hit === undefined) {
              const info = statSync(pathOf(refPath!) ?? "", { throwIfNoEntry: false });
              hit = info ? `${refPath}:${info.size}:${info.mtimeMs}` : refPath!;
              stampCache.set(refPath!, hit);
            }
            return hit;
          })
        : [];
    const fonts = await loadFonts(page, config.fonts);
    const key = hash(
      JSON.stringify([html, size, config.debug, config.css, meta.lang, stamps, fonts.map(cachedFontKey)]),
    );
    const result = await builtByKey.getOrInsertComputed(key, async () => {
      const hit = await disk.read(key, ext);
      if (hit) return { digest: hit.digest, file: hit.file };
      const automatic = !site.og && !page.og;
      if (automatic && unavailable) return null;
      const skipNeeds =
        !config.render && !config.css && !html.includes("<img") && !/[^\x09\x0a\x0d\x20-\x7e]/.test(html);
      const rendered = await renderOg(html, {
        ...config,
        ...size,
        root,
        lang: meta.lang,
        fonts,
        _pictures: { find, page: page.path },
        _skipNeeds: skipNeeds,
      }).catch((error) => {
        if (!automatic || error.code !== "MISSING_PEER") throw error;
        if (!unavailable) writeWarn(`Built without automatic sharing images. ${error.message}`);
        unavailable = true;
      });
      if (!rendered) return null;
      const inMemory = () => ({
        digest: hash(rendered.bytes),
        file: new Blob([rendered.bytes as Uint8Array<ArrayBuffer>], { type: `image/${size.format}` }),
      });
      if (rendered.warnings.length) {
        if (!config.render) return { digest: "", file: new Blob(), warnings: rendered.warnings };
        return { ...inMemory(), warnings: rendered.warnings };
      }
      // Not kept, so that the next build looks for the picture again.
      if (rendered.isPartial) return inMemory();
      try {
        return await disk.write(key, ext, rendered.bytes);
      } catch (err) {
        const code = (err as Bun.SystemError)?.code;
        if (code === "EACCES" || code === "EROFS" || code === "EPERM") return inMemory();
        throw err;
      }
    });
    if (!result) return;
    if (result.warnings?.length) {
      logWarn(page.path, result.warnings);
      if (!config.render) return;
    }
    const writtenPath = typeof config.path === "function" ? config.path(ctx) : config.path;
    const customPath = writtenPath && normalizeNfc(writtenPath);
    if (customPath && (!SAFE_PATH.test(customPath) || /\.html$/i.test(customPath))) {
      throw fail("INVALID_OPTIONS", "Invalid OG path");
    }
    if (customPath && !claimPicture(page, customPath)) return;
    const name = `og-${result.digest}.${ext}`;
    files.set(customPath ?? cfg.localAssetPrefix + name, result.file);
    setTag(meta, customPath ? cfg.basePath + customPath : cfg.publicAssetPrefix + name, config, page.path, size);
  }
  return { prune: disk.prune, attach };
}

/** Whether a request brings anything that may say who the visitor is. */
const bringsVisitor = ({ headers }: Request): boolean =>
  headers.has("authorization") || sortCookies(cookieText(headers)).ofVisitor.length > 0;

/**
 * The address of an image holds the title, and whoever gets it can open it for ever. So it only exists for what everybody
 * may see: never on a page that middleware or a rule keeps from some, by any address that led to it, and not in an answer
 * to somebody the page may know. Link previews are made by programs that send no cookies, so they get it. A page that is
 * kept for everybody has it or not, whoever came first and by whichever address: its request has the query it is kept for.
 */
function isForEverybody(site: Site, pagePath: string, request?: Request): boolean {
  const shared = getSharedWork()?.page;
  // After a form it shows what came of it.
  if (shared?.owner) return false;
  const { addresses, isForSome } = (!shared && getRequestScope()) || {};
  if (isForSome || (request && bringsVisitor(request))) return false;
  return publicPageTest(site)(pagePath, request?.url, addresses);
}

export async function attachLiveOg(
  site: Site,
  page: Page,
  meta: ResolvedMetadata,
  cfg: ResolvedConfig,
  skip: boolean,
  live: {
    hasImage?: boolean;
    path: string;
    params?: Params;
    dev: boolean;
    viewMeta?: Site["meta"];
    visitor?: Request;
  },
) {
  // Middleware is asked with the decoded address, so this has to be the same one.
  const pagePath = admitPathname(live.path);
  if (pagePath === null || !isForEverybody(site, pagePath, live.visitor)) return;
  const config = activeOg(site, page, meta, skip, live.viewMeta);
  if (!config || (!config.render && live.hasImage)) return;
  const payload = {
    route: page.path,
    path: pagePath.slice(0, 256),
    title: config.render ? meta.title.slice(0, 300) : Array.from(meta.title).slice(0, 180).join(""),
    description: config.render ? meta.description?.slice(0, 500) : undefined,
    params: live.params ?? {},
    lang: meta.lang,
  };
  setTag(
    meta,
    await signOgUrl(cfg.basePath + "/_bloodjet/og", payload, siteSecrets(site, live.dev), config.format),
    config,
    live.path,
  );
}

/**
 * On request a card only reaches what the build published, by the address that a page would use. The folders of the
 * project are where the build ran, and in a compiled binary or a function there are none.
 */
export function createSiteOgRoute(
  { root, site, config: cfg }: { root: string; site: Site; config: ResolvedConfig },
  { publicFiles }: Manifest,
  read: (path: string) => Promise<Blob | undefined>,
  dev: boolean,
) {
  const published = new Set(publicFiles);
  const find: FindPicture = (address) => {
    const path = isFileAddress(address)
      ? cfg.localAssetPrefix + address.slice(assetPrefix.length)
      : publicPathOf(address, site, cfg.basePath);
    return path && published.has(path) ? read(path) : undefined;
  };
  const warned = new Set<string>();
  const loadFonts = ogFonts(site, root);
  const GET = createOgHandler({
    secret: siteSecrets(site, dev),
    root,
    dev,
    onWarning: (warnings, params) => {
      const routeKey = String(params.route ?? params.path ?? "");
      if (!warned.has(routeKey) && warned.size < 256) {
        warned.add(routeKey);
        logWarn(routeKey, warnings);
      }
    },
    render: async (_req, params) => {
      const page = (site.pages ?? []).find((entry) => entry.path === params.route);
      const config = page ? activeOg(site, page) : null;
      if (!page || !config || !publicPageTest(site)(String(params.path ?? page.path)))
        throw fail("FORBIDDEN", "Unknown OG route.", 404);
      const meta = {
        ...resolveMetadata({ layers: [site.meta, staticPageMeta(page.meta)] }),
        title: String(params.title ?? ""),
        description: params.description as string | undefined,
        lang: String(params.lang ?? "en"),
      };
      const ctx = makeCtx(String(params.path ?? page.path), meta, site.origin, (params.params as Params) ?? {});
      const fonts = await loadFonts(page, config.fonts);
      const { width, height } = dims(config);
      const element = config.render ? await config.render(ctx) : defaultOg(ctx, site, find, width, height);
      return {
        element,
        options: { ...config, lang: meta.lang, root, fonts, _pictures: { find, page: page.path } },
      };
    },
  });
  return { path: "/_bloodjet/og/[token]", methods: { GET } };
}
