import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ComponentChildren } from "preact";
import { contentCache, hash } from "../core/cache";
import { randomId, signValue, validateSecrets, verifyValue } from "../core/crypto";
import { safeLocalPath, SsrfError, type SafeFetchOptions } from "../core/ssrf";
import { loadSafeImage } from "../images/safe";
import type { Page, Site } from "../index";
import type { ResolvedConfig } from "../routing/rules";
import { resolveMetadata, type ResolvedMetadata } from "../seo/head";
import { defaultOg } from "./default-og";
import { renderServer } from "./ssr";

export { SsrfError };
export type OgFormat = "png" | "jpeg" | "webp";
type Secrets = string | readonly string[];
type Dict = Record<string, unknown>;
type Params = Record<string, string | string[]>;
type OgNode = ComponentChildren | string;
type TakumiNeeds = {
  ignoredDeclarations: readonly { property: string; value: string }[];
  missingCharacters: readonly string[];
  images: readonly string[];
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
type CacheEntry = { bytes: Uint8Array<ArrayBuffer>; type: string };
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
  allowedHosts?: readonly string[];
  fetch?: Partial<SafeFetchOptions> & { allowHttp?: boolean };
  strictCss?: boolean;
  onMissingGlyph?: "error" | "warn" | "ignore";
  _loadCore?: () => Promise<CoreMod | null>;
}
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
const LOCAL_REF = /(?:src=|url\()(?:"|'|&quot;)?(\.\/[^"')\s&]+|\/[^/"')\s&][^"')\s&]*)/g;
const TOK_RE = /\/([\w-]+\.[\w-]+)\.(?:png|jpe?g|webp)$/i;
const pool = new Map<string, Promise<ReadyRenderer>>();
let coreMod: Promise<CoreMod> | undefined;

const list = (secret: Secrets) => (typeof secret === "string" ? [secret] : secret);
const bytes = (data: Uint8Array | ArrayBuffer) => (data instanceof Uint8Array ? data : new Uint8Array(data));
const toHtml = (node: OgNode) => (typeof node === "string" ? node : renderServer(node));
const fail = (code: string, message: string, status = 400) => Object.assign(new Error(message), { code, status });
const text = (status: number, body: string, headers?: Record<string, string>) =>
  new Response(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
const okInt = (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= 2048;
const fontKey = (font: OgFontInput) =>
  typeof font === "string" ? font : font.data ? hash(bytes(font.data)) : (font.path ?? "");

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
    if (error?.name === "ResolveMessage" && error.specifier === TAKUMI) throw missingRenderer();
    const reason = String(error?.message ?? error).split("\n")[0];
    throw fail(
      "MISSING_PEER",
      `${TAKUMI} could not load on ${process.platform}-${process.arch}. Run "bun install" on this machine. ${reason}`,
      500,
    );
  }));
}

function getRenderer(opts: OgOptions): Promise<ReadyRenderer> {
  const fonts = opts.fonts ?? [];
  const create = async (): Promise<ReadyRenderer> => {
    const core = await (opts._loadCore?.() ?? loadCore());
    if (!core) throw missingRenderer();
    const renderer = new core.Renderer() as TakumiRenderer;
    if (!renderer.inner?.needs || !renderer.inner?.render) {
      throw fail("MISSING_PEER", `Need ${TAKUMI} >=2.23.2 <2.25.0`, 500);
    }
    for (const item of fonts) {
      const font = typeof item === "string" ? { path: item } : item;
      const fontPath = !font.path
        ? ""
        : isAbsolute(font.path)
          ? font.path
          : opts.root
            ? safeLocalPath(font.path, opts.root)
            : resolve(font.path);
      const data = font.data ? bytes(font.data) : await Bun.file(fontPath).bytes();
      await renderer.registerFont(font.name || font.weight || font.style ? { ...font, data } : data);
    }
    return renderer as ReadyRenderer;
  };
  if (opts._loadCore) return create();
  const key = fonts.map(fontKey).join("|") || "default";
  let pending = pool.get(key);
  if (!pending) {
    if (pool.size >= 8) pool.clear();
    pool.set(
      key,
      (pending = create().catch((error) => {
        pool.delete(key);
        throw error;
      })),
    );
  }
  return pending;
}

export async function renderOg(node: OgNode, opts: OgOptions = {}) {
  const { width, height, format, quality } = dims(opts);
  const html = await toHtml(node);
  const renderer = await getRenderer(opts);
  const base = { width, height, ...(opts.css && { css: [opts.css] }), ...(opts.lang && { lang: opts.lang }) };
  const needs = await renderer.inner.needs(html, base);
  if (opts.strictCss !== false && needs.ignoredDeclarations.length) {
    const ignored = needs.ignoredDeclarations.map((decl) => `${decl.property}: ${decl.value}`).join(", ");
    throw fail("UNSUPPORTED_CSS", `Unsupported CSS: ${ignored}`);
  }
  const warnings: string[] = [];
  if (needs.missingCharacters.length && opts.onMissingGlyph !== "ignore") {
    const chars = needs.missingCharacters.slice(0, 12).join(" ");
    const message = `Missing glyphs (${chars}). Add a font to site.fonts or site.og.fonts.`;
    if (opts.onMissingGlyph === "error") throw fail("MISSING_GLYPH", message, 422);
    warnings.push(message);
  }
  const fetchOptions = { root: opts.root, allowedHosts: opts.allowedHosts, ...opts.fetch };
  const images = await Promise.all(
    needs.images.map(async (src) => ({ src, data: await loadSafeImage(src, fetchOptions) })),
  );
  const raw = await renderer.inner.render(html, {
    ...base,
    format,
    ...(format !== "png" && { quality }),
    ...(opts.debug && { drawDebugBorder: true }),
    ...(images.length && { images }),
  });
  return { bytes: new Uint8Array(raw), width, height, format, contentType: `image/${format}`, warnings };
}

export async function signOgUrl(path: string, payload: Dict, secret: Secrets, format: OgFormat = "png") {
  return `${path.replace(/\/+$/, "")}/${await signValue(JSON.stringify(payload), list(secret), "og-url")}.${EXT[format]}`;
}

export async function verifyOgUrl<T = Dict>(input: string | URL, secret: Secrets): Promise<T | null> {
  const url = typeof input === "string" ? URL.parse(input, "http://localhost") : input;
  const match = url && url.pathname.length <= 2112 ? TOK_RE.exec(url.pathname) : null;
  const verified = match ? await verifyValue(match[1]!, list(secret), "og-url") : null;
  try {
    return verified ? (JSON.parse(verified.value) as T) : null;
  } catch {
    // Corrupted or non-JSON payload inside token: treat as invalid signature.
    return null;
  }
}

/** Signed-only on-request OG handler (LRU cache, coalescing, bounded queue, slot-held timeout). */
export function createOgHandler(opts: OgHandlerOptions): (req: Request) => Promise<Response> {
  const secrets = validateSecrets(list(opts.secret), "og.secret");
  const maxConcurrency = Math.max(1, opts.maxConcurrency ?? 4);
  const maxQueue = Math.max(0, opts.maxQueue ?? 256);
  const timeoutMs = opts.timeoutMs ?? 5000;
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<CacheEntry>>();
  const queue: (() => void)[] = [];
  let active = 0;

  const busy = () => fail("BUSY", "OG busy", 503);
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };

  function acquire(deadline: number): Promise<void> | undefined {
    if (active < maxConcurrency) {
      active++;
      return;
    }
    const waitMs = deadline - Date.now();
    if (waitMs <= 0) throw busy();
    return new Promise<void>((resolveWait, rejectWait) => {
      const wake = () => {
        clearTimeout(timer);
        resolveWait();
      };
      const timer = setTimeout(() => {
        const idx = queue.indexOf(wake);
        if (idx !== -1) queue.splice(idx, 1);
        rejectWait(busy());
      }, waitMs);
      queue.push(wake);
    });
  }

  async function runJob(req: Request, params: Dict, cacheKey: string): Promise<CacheEntry> {
    const deadline = Date.now() + timeoutMs;
    let timer: Timer | undefined;
    try {
      await acquire(deadline);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        release();
        throw busy();
      }
      const run = Promise.resolve()
        .then(() => opts.render(req, params))
        .then((reply) => {
          const wrapped = !!reply && typeof reply === "object" && "element" in reply && !("type" in reply);
          return renderOg(wrapped ? reply.element : reply, wrapped ? { ...opts, ...reply.options } : opts);
        });
      // Keep the slot until the underlying render finishes so timed-out work never piles up.
      run.catch(() => {}).finally(release);
      const rendered = await Promise.race([
        run,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(fail("TIMEOUT", "Timeout", 504)), remaining);
        }),
      ]);
      if (rendered.warnings.length) opts.onWarning?.(rendered.warnings, params);
      const entry: CacheEntry = { bytes: rendered.bytes, type: rendered.contentType };
      if (!opts.dev) {
        if (cache.size >= 100) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, entry);
      }
      return entry;
    } finally {
      clearTimeout(timer);
      inflight.delete(cacheKey);
    }
  }

  return async (req) => {
    if (req.method !== "GET" && req.method !== "HEAD") return text(405, "", { Allow: "GET, HEAD" });
    const url = URL.parse(req.url);
    if (!url || url.pathname.length > 2112 || url.search.length > 2048) return text(414, "Too long");
    const params = await verifyOgUrl(url, secrets);
    if (!params) return text(403, "Invalid OG signature");

    const cacheKey = url.pathname;
    let entry = opts.dev ? undefined : cache.get(cacheKey);
    if (entry) {
      cache.delete(cacheKey);
      cache.set(cacheKey, entry);
    } else {
      let job = inflight.get(cacheKey);
      if (!job) {
        if (active >= maxConcurrency && queue.length >= maxQueue) return text(503, "OG busy", { "Retry-After": "5" });
        inflight.set(cacheKey, (job = runJob(req, params, cacheKey)));
      }
      try {
        entry = await job;
      } catch (error) {
        if (error instanceof Error && "status" in error && typeof error.status === "number") {
          return text(error.status, error.message, error.status === 503 ? { "Retry-After": "5" } : undefined);
        }
        return text(500, "OG failed");
      }
    }
    return new Response(req.method === "HEAD" ? null : entry.bytes, {
      status: 200,
      headers: {
        "Content-Type": entry.type,
        "Cache-Control": opts.dev ? "no-cache, no-store" : "public, immutable, no-transform, max-age=31536000",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": String(entry.bytes.byteLength),
      },
    });
  };
}

function activeOg(site: Site, page: Page, meta?: ResolvedMetadata, skip = false, viewMeta?: Site["meta"]) {
  if (page.og === false || skip) return null;
  if (meta?.openGraph === false || /\b(?:noindex|none)\b/i.test(meta?.robots ?? "")) return null;
  const hasImages = (metaInput?: Site["meta"]) => metaInput?.openGraph && metaInput.openGraph.images !== undefined;
  if (hasImages(viewMeta) || (!page.og && hasImages(page.meta))) return null;
  const pageOg = typeof page.og === "function" ? { render: page.og } : page.og;
  const render = pageOg?.render ?? site.og?.render;
  if (!render && (meta?.openGraph.images !== undefined || (meta?.twitter && meta.twitter.images !== undefined)))
    return null;
  return { ...site.og, ...pageOg, render };
}

function siteSecrets(site: Site, dev: boolean) {
  const raw = site.og?.secret ?? Bun.env.BLOODJET_OG_SECRET;
  if (raw) return validateSecrets(list(raw), "site.og.secret");
  if (dev) {
    const store = globalThis as Record<symbol, string | undefined>;
    return [(store[Symbol.for("bloodjet.ogDevSecret")] ??= randomId(32))];
  }
  throw fail("INVALID_OPTIONS", "Set site.og.secret or BLOODJET_OG_SECRET", 500);
}

function siteFonts(site: Site, root: string, srcDir = root) {
  let pending: Promise<OgFontInput[]> | undefined;
  const load = async (): Promise<OgFontInput[]> => {
    if (!site.fonts?.length) return [];
    const { resolveFont } = await import("../styles/fonts");
    const loaded: OgFontInput[] = [];
    for (const spec of site.fonts) {
      try {
        const resolved = await resolveFont(spec, { root, srcDir });
        for (const data of resolved.files.values()) loaded.push({ name: resolved.name, data });
      } catch {
        // Skip fonts that cannot be resolved locally; Takumi falls back to its built-in font.
      }
    }
    return loaded;
  };
  return async (extra?: readonly OgFontInput[]) => [...(extra ?? []), ...(await (pending ??= load()))];
}

const logWarn = (routePath: string, warnings: string[]) =>
  console.warn(`[bloodjet/og] ${routePath}: ${warnings.join(" ")}`);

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

export function createSiteOgBuilder(
  root: string,
  site: Site,
  cfg: ResolvedConfig,
  files: Map<string, Blob>,
  srcDir = root,
) {
  const disk = contentCache(root, "og", "*.{png,jpg,webp}");
  const loadFonts = siteFonts(site, root, srcDir);
  let unavailable = false;
  async function attach(page: Page, meta: ResolvedMetadata, skip: boolean, out: string, hasImage = false) {
    const config = out.includes("[") ? null : activeOg(site, page, meta, skip);
    if (!config || (!config.render && (hasImage || page.render || (!site.og && !page.og && !meta.title)))) return;
    const size = dims(config);
    const ext = EXT[size.format];
    const ctx = makeCtx(page.path, meta, site.origin);
    const html = config.render
      ? await toHtml(await config.render(ctx))
      : defaultOg(ctx, site, root, size.width, size.height);
    const stamps = [...html.matchAll(LOCAL_REF)].map(([, refPath]) => {
      try {
        const info = statSync(safeLocalPath(refPath!, root));
        return `${refPath}:${info.size}:${info.mtimeMs}`;
      } catch {
        // Unresolvable local ref stays in the cache key; renderOg reports the real error if needed.
        return refPath;
      }
    });
    const fonts = await loadFonts(config.fonts);
    const key = hash(JSON.stringify([html, size, config.debug, config.css, meta.lang, stamps, fonts.map(fontKey)]));
    const hit = await disk.read(key, ext);
    let bytes = hit?.bytes;
    if (!bytes) {
      const automatic = !site.og && !page.og;
      if (automatic && unavailable) return;
      const rendered = await renderOg(html, { ...config, ...size, root, lang: meta.lang, fonts }).catch((error) => {
        if (!automatic || error.code !== "MISSING_PEER") throw error;
        if (!unavailable) console.warn(`Built without automatic sharing images. ${error.message}`);
        unavailable = true;
      });
      if (!rendered) return;
      if (rendered.warnings.length) {
        logWarn(page.path, rendered.warnings);
        if (!config.render) return;
      } else await disk.write(key, ext, rendered.bytes);
      bytes = rendered.bytes;
    }
    const customPath = typeof config.path === "function" ? config.path(ctx) : config.path;
    if (customPath && (!SAFE_PATH.test(customPath) || /\.html$/i.test(customPath))) {
      throw fail("INVALID_OPTIONS", "Invalid OG path");
    }
    const name = `og-${hash(bytes)}.${ext}`;
    files.set(
      customPath ?? cfg.localAssetPrefix + name,
      new Blob([new Uint8Array(bytes)], { type: `image/${size.format}` }),
    );
    setTag(meta, customPath ? cfg.basePath + customPath : cfg.publicAssetPrefix + name, config, page.path, size);
  }
  return { prune: disk.prune, attach };
}

export async function attachLiveOg(
  site: Site,
  page: Page,
  meta: ResolvedMetadata,
  cfg: ResolvedConfig,
  skip: boolean,
  live: { hasImage?: boolean; path: string; params?: Params; dev: boolean; viewMeta?: Site["meta"] },
) {
  const config = activeOg(site, page, meta, skip, live.viewMeta);
  if (!config || (!config.render && live.hasImage)) return;
  const payload = {
    route: page.path,
    path: live.path.slice(0, 256),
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

export function createSiteOgRoute(root: string, site: Site, dev: boolean) {
  const warned = new Set<string>();
  const loadFonts = siteFonts(site, root);
  const GET = createOgHandler({
    secret: siteSecrets(site, dev),
    root,
    dev,
    onWarning: (warnings, params) => {
      const routeKey = String(params.route ?? params.path ?? "");
      if (!warned.has(routeKey)) {
        warned.add(routeKey);
        logWarn(routeKey, warnings);
      }
    },
    render: async (_req, params) => {
      const page = (site.pages ?? []).find((entry) => entry.path === params.route);
      const config = page ? activeOg(site, page) : null;
      if (!page || !config) throw fail("FORBIDDEN", "Unknown OG route.", 404);
      const meta = {
        ...resolveMetadata({ layers: [site.meta, page.meta] }),
        title: String(params.title ?? ""),
        description: params.description as string | undefined,
        lang: String(params.lang ?? "en"),
      };
      const ctx = makeCtx(String(params.path ?? page.path), meta, site.origin, (params.params as Params) ?? {});
      const fonts = await loadFonts(config.fonts);
      const { width, height } = dims(config);
      const element = config.render ? await config.render(ctx) : defaultOg(ctx, site, root, width, height);
      return { element, options: { ...config, lang: meta.lang, root, fonts } };
    },
  });
  return { path: "/_bloodjet/og/[token]", methods: { GET } };
}
