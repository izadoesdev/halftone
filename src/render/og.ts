import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ComponentChildren } from "preact";
import { renderServer } from "./ssr";
import { contentCache, hash } from "../core/cache";
import type { Page, Site } from "../index";
import type { ResolvedConfig } from "../routing/rules";
import type { ResolvedMetadata } from "../seo/seo";
import { randomId, signValue, validateSecrets, verifyValue } from "../core/crypto";
import { loadSafeImage } from "../images/safe-image";
import { safeLocalPath, SsrfError, type SafeFetchOptions } from "../core/ssrf";

export { SsrfError };
export type OgFormat = "png" | "jpeg" | "webp";
type Secrets = string | readonly string[];
type Dict = Record<string, unknown>;
type Params = Record<string, string | string[]>;
type Node = ComponentChildren | string;
type CoreMod = { Renderer: new () => unknown };
type Entry = { bytes: Uint8Array<ArrayBuffer>; type: string };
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
  render: OgRenderer;
  path?: string | ((ctx: OgContext) => string);
  secret?: Secrets;
  alt?: string;
}
export type OgPageConfig = Partial<Omit<OgConfig, "secret">>;
type Reply = ComponentChildren | { element: Node; options?: OgOptions };
export interface OgHandlerOptions extends OgOptions {
  secret: Secrets;
  render: (req: Request, params: Dict) => Reply | Promise<Reply>;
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
const pool = new Map<string, Promise<any>>();
let coreMod: Promise<CoreMod | null> | undefined;

const list = (s: Secrets) => (typeof s === "string" ? [s] : s);
const u8 = (d: Uint8Array | ArrayBuffer) => (d instanceof Uint8Array ? d : new Uint8Array(d));
const toHtml = (el: Node) => (typeof el === "string" ? el : renderServer(el));
const fail = (code: string, msg: string, status = 400) => Object.assign(new Error(msg), { code, status });
const text = (status: number, body: string, hdr?: Record<string, string>) =>
  new Response(body, { status, headers: { "Cache-Control": "no-store", ...hdr } });
const okInt = (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= 2048;

function dims(o: OgOptions) {
  const { width = 1200, height = 630, format = "png", quality = 85 } = o;
  if (!okInt(width) || !okInt(height)) throw fail("INVALID_OPTIONS", "OG size 1..2048.");
  if (!(format in EXT)) throw fail("INVALID_OPTIONS", `Unsupported format "${format}".`);
  if (!Number.isFinite(quality) || quality < 1 || quality > 100) throw fail("INVALID_OPTIONS", "Quality 1..100.");
  return { width, height, format, quality };
}

function getRenderer(opts: OgOptions) {
  const fonts = opts.fonts ?? [];
  const create = async () => {
    const core = await (opts._loadCore?.() ?? (coreMod ??= (import(TAKUMI) as Promise<CoreMod>).catch(() => null)));
    if (!core) throw fail("MISSING_PEER", `Run: bun add ${TAKUMI}@2.23.2`, 500);
    const r = new core.Renderer() as any;
    if (!r.inner?.needs || !r.inner?.render) throw fail("MISSING_PEER", `Need ${TAKUMI} >=2.23.2 <2.25.0`, 500);
    for (const item of fonts) {
      const f = typeof item === "string" ? { path: item } : item;
      const p = !f.path
        ? ""
        : isAbsolute(f.path)
          ? f.path
          : opts.root
            ? safeLocalPath(f.path, opts.root)
            : resolve(f.path);
      const data = f.data ? u8(f.data) : await Bun.file(p).bytes();
      await r.registerFont(f.name || f.weight || f.style ? { ...f, data } : data);
    }
    return r;
  };
  if (opts._loadCore) return create();
  const key = fonts.map((f) => (typeof f === "string" ? f : f.data ? hash(u8(f.data)) : f.path)).join("|") || "default";
  let p = pool.get(key);
  if (!p) {
    if (pool.size >= 8) pool.clear();
    pool.set(key, (p = create().catch((e) => (pool.delete(key), Promise.reject(e)))));
  }
  return p;
}

export async function renderOg(el: Node, opts: OgOptions = {}) {
  const { width, height, format, quality } = dims(opts);
  const html = await toHtml(el);
  const r = await getRenderer(opts);
  const base = { width, height, ...(opts.css && { css: [opts.css] }), ...(opts.lang && { lang: opts.lang }) };
  const needs = await r.inner.needs(html, base);
  if (opts.strictCss !== false && needs.ignoredDeclarations.length) {
    const bad = needs.ignoredDeclarations.map((x: any) => `${x.property}: ${x.value}`).join(", ");
    throw fail("UNSUPPORTED_CSS", `Unsupported CSS: ${bad}`);
  }
  const warnings: string[] = [];
  if (needs.missingCharacters.length && opts.onMissingGlyph !== "ignore") {
    const chars = needs.missingCharacters.slice(0, 12).join(" ");
    const msg = `Missing glyphs (${chars}). Add a font to site.fonts or site.og.fonts.`;
    if (opts.onMissingGlyph === "error") throw fail("MISSING_GLYPH", msg, 422);
    warnings.push(msg);
  }
  const fOpts = { root: opts.root, allowedHosts: opts.allowedHosts, ...opts.fetch };
  const images = await Promise.all(
    (needs.images as string[]).map(async (src) => ({ src, data: await loadSafeImage(src, fOpts) })),
  );
  const raw = await r.inner.render(html, {
    ...base,
    format,
    ...(format !== "png" && { quality }),
    ...(opts.debug && { drawDebugBorder: true }),
    ...(images.length && { images }),
  });
  return { bytes: new Uint8Array(raw), width, height, format, contentType: `image/${format}`, warnings };
}

export async function signOgUrl(path: string, payload: Dict, secret: Secrets, fmt: OgFormat = "png") {
  return `${path.replace(/\/+$/, "")}/${await signValue(JSON.stringify(payload), list(secret), "og-url")}.${EXT[fmt]}`;
}

export async function verifyOgUrl<T = Dict>(input: string | URL, secret: Secrets): Promise<T | null> {
  const u = typeof input === "string" ? URL.parse(input, "http://localhost") : input;
  const m = u && u.pathname.length <= 2112 ? TOK_RE.exec(u.pathname) : null;
  const v = m ? await verifyValue(m[1], list(secret), "og-url") : null;
  try {
    return v ? (JSON.parse(v.value) as T) : null;
  } catch {
    return null;
  }
}

/** Signed-only on-request OG handler (LRU cache, coalescing, bounded queue, slot-held timeout). */
export function createOgHandler(opts: OgHandlerOptions): (req: Request) => Promise<Response> {
  const secrets = validateSecrets(list(opts.secret), "og.secret");
  const maxC = Math.max(1, opts.maxConcurrency ?? 4),
    maxQ = Math.max(0, opts.maxQueue ?? 256),
    ms = opts.timeoutMs ?? 5000;
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<Entry>>();
  const queue: (() => void)[] = [];
  let active = 0;

  const busy = () => fail("BUSY", "OG busy", 503);
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };

  async function runJob(req: Request, params: Dict, k: string) {
    const deadline = Date.now() + ms;
    let timer: Timer | undefined;
    try {
      if (active < maxC) active++;
      else {
        const wait = deadline - Date.now();
        if (wait <= 0) throw busy();
        await new Promise<void>((res, rej) => {
          const wake = () => (clearTimeout(t), res());
          const t = setTimeout(() => {
            const i = queue.indexOf(wake);
            if (i !== -1) queue.splice(i, 1);
            rej(busy());
          }, wait);
          queue.push(wake);
        });
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        release();
        throw busy();
      }
      const run = Promise.resolve()
        .then(() => opts.render(req, params))
        .then((out) => {
          const box = !!out && typeof out === "object" && "element" in out && !("type" in out);
          return renderOg(box ? out.element : out, box ? { ...opts, ...out.options } : opts);
        });
      // Keep the slot until the underlying render finishes so timed-out work never piles up.
      run.catch(() => {}).finally(release);
      const r = await Promise.race([
        run,
        new Promise<never>((_, rej) => (timer = setTimeout(() => rej(fail("TIMEOUT", "Timeout", 504)), left))),
      ]);
      if (r.warnings.length) opts.onWarning?.(r.warnings, params);
      const res: Entry = { bytes: r.bytes, type: r.contentType };
      if (!opts.dev) {
        if (cache.size >= 100) cache.delete(cache.keys().next().value!);
        cache.set(k, res);
      }
      return res;
    } finally {
      clearTimeout(timer);
      inflight.delete(k);
    }
  }

  return async (req) => {
    if (req.method !== "GET" && req.method !== "HEAD") return text(405, "", { Allow: "GET, HEAD" });
    const u = URL.parse(req.url);
    if (!u || u.pathname.length > 2112 || u.search.length > 2048) return text(414, "Too long");
    const params = await verifyOgUrl(u, secrets);
    if (!params) return text(403, "Invalid OG signature");

    const k = u.pathname;
    let item = opts.dev ? undefined : cache.get(k);
    if (item) {
      cache.delete(k);
      cache.set(k, item);
    } else {
      let job = inflight.get(k);
      if (!job) {
        if (active >= maxC && queue.length >= maxQ) return text(503, "OG busy", { "Retry-After": "5" });
        inflight.set(k, (job = runJob(req, params, k)));
      }
      try {
        item = await job;
      } catch (e) {
        const st = (e as { status?: number })?.status;
        return text(
          st || 500,
          st ? (e as Error).message : "OG failed",
          st === 503 ? { "Retry-After": "5" } : undefined,
        );
      }
    }
    return new Response(req.method === "HEAD" ? null : item.bytes, {
      status: 200,
      headers: {
        "Content-Type": item.type,
        "Cache-Control": opts.dev ? "no-cache, no-store" : "public, immutable, no-transform, max-age=31536000",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": String(item.bytes.byteLength),
      },
    });
  };
}

function activeOg(site: Site, page: Page, meta?: ResolvedMetadata, skip = false, view?: Site["meta"]) {
  if (page.og === false || skip) return null;
  if (meta?.openGraph === false || /\b(?:noindex|none)\b/i.test(meta?.robots ?? "")) return null;
  const g = (o?: Site["meta"]) => o?.openGraph && o.openGraph.images !== undefined;
  if (g(view) || (!page.og && g(page.meta))) return null;
  const p = typeof page.og === "function" ? { render: page.og } : page.og;
  const render = p?.render ?? site.og?.render;
  return render ? { ...site.og, ...p, render } : null;
}

function siteSecrets(site: Site, dev: boolean) {
  const raw = site.og?.secret ?? Bun.env.BLOODJET_OG_SECRET;
  if (raw) return validateSecrets(list(raw), "site.og.secret");
  if (dev) return [((globalThis as any)[Symbol.for("bloodjet.ogDevSecret")] ??= randomId(32))];
  throw fail("INVALID_OPTIONS", "Set site.og.secret or BLOODJET_OG_SECRET", 500);
}

async function loadSiteFonts(site: Site, root: string, srcDir = root): Promise<OgFontInput[]> {
  if (!site.fonts?.length) return [];
  const { resolveFont } = await import("../styles/fonts");
  const out: OgFontInput[] = [];
  for (const spec of site.fonts) {
    try {
      const resolved = await resolveFont(spec, { root, srcDir });
      for (const data of resolved.files.values()) out.push({ name: resolved.name, data });
    } catch {}
  }
  return out;
}

const logWarn = (p: string, w: string[]) => console.warn(`[bloodjet/og] ${p}: ${w.join(" ")}`);

function setTag(meta: ResolvedMetadata, url: string, c: OgConfig, path: string, d = dims(c)) {
  if (meta.openGraph === false) return;
  const img = { url, width: d.width, height: d.height, alt: c.alt ?? (meta.title || path), type: `image/${d.format}` };
  meta.openGraph = { ...meta.openGraph, images: [img] };
}

export function createSiteOgBuilder(
  root: string,
  site: Site,
  cfg: ResolvedConfig,
  files: Map<string, Blob>,
  srcDir = root,
) {
  const disk = contentCache(root, "og", "*.{png,jpg,webp}");
  let inheritedFonts: Promise<OgFontInput[]> | undefined;
  const getSiteFonts = () => (inheritedFonts ??= loadSiteFonts(site, root, srcDir));
  async function attach(page: Page, meta: ResolvedMetadata, skip: boolean, out: string) {
    const c = out.includes("[") ? null : activeOg(site, page, meta, skip);
    if (!c) return;
    const d = dims(c),
      ext = EXT[d.format];
    const ctx: OgContext = {
      path: page.path,
      title: meta.title,
      description: meta.description,
      params: {},
      meta,
      origin: site.origin,
    };
    const html = await toHtml(await c.render(ctx));
    const stamps = [...html.matchAll(LOCAL_REF)].map(([, p]) => {
      try {
        const st = statSync(safeLocalPath(p, root));
        return `${p}:${st.size}:${st.mtimeMs}`;
      } catch {
        return p;
      }
    });
    const siteFonts = await getSiteFonts();
    const fonts = [...(c.fonts ?? []), ...siteFonts];
    const fontKey = fonts.map((f) => (typeof f === "string" ? f : f.data ? hash(u8(f.data)) : (f.path ?? "")));
    const key = hash(JSON.stringify([html, d, c.debug, c.css, meta.lang, stamps, fontKey]));
    const hit = await disk.read(key, ext);
    let bytes = hit?.bytes;
    if (!bytes) {
      const res = await renderOg(html, { ...c, ...d, root, lang: meta.lang, fonts });
      if (res.warnings.length) logWarn(page.path, res.warnings);
      else await disk.write(key, ext, res.bytes);
      bytes = res.bytes;
    }
    const custom = typeof c.path === "function" ? c.path(ctx) : c.path;
    if (custom && (!SAFE_PATH.test(custom) || /\.html$/i.test(custom)))
      throw fail("INVALID_OPTIONS", "Invalid OG path");
    const name = `og-${hash(bytes)}.${ext}`;
    files.set(custom ?? cfg.localAssetPrefix + name, new Blob([new Uint8Array(bytes)], { type: `image/${d.format}` }));
    setTag(meta, custom ? cfg.basePath + custom : cfg.publicAssetPrefix + name, c, page.path, d);
  }
  return { prune: disk.prune, attach };
}

export async function attachLiveOg(
  site: Site,
  page: Page,
  meta: ResolvedMetadata,
  cfg: ResolvedConfig,
  skip: boolean,
  live: { path: string; params?: Params; dev: boolean; viewMeta?: Site["meta"] },
) {
  const c = activeOg(site, page, meta, skip, live.viewMeta);
  if (!c) return;
  const payload = {
    route: page.path,
    path: live.path.slice(0, 256),
    title: meta.title.slice(0, 300),
    description: meta.description?.slice(0, 500),
    params: live.params ?? {},
    lang: meta.lang,
  };
  setTag(
    meta,
    await signOgUrl(cfg.basePath + "/_bloodjet/og", payload, siteSecrets(site, live.dev), c.format),
    c,
    live.path,
  );
}

export function createSiteOgRoute(root: string, site: Site, dev: boolean) {
  const warned = new Set<string>();
  let inheritedFonts: Promise<OgFontInput[]> | undefined;
  const getSiteFonts = () => (inheritedFonts ??= loadSiteFonts(site, root));
  const GET = createOgHandler({
    secret: siteSecrets(site, dev),
    root,
    dev,
    onWarning: (w, p) => {
      const r = String(p.route ?? p.path ?? "");
      if (!warned.has(r)) warned.add(r), logWarn(r, w);
    },
    render: async (_req, p) => {
      const page = (site.pages ?? []).find((pg) => pg.path === p.route);
      const c = page ? activeOg(site, page) : null;
      if (!page || !c) throw fail("FORBIDDEN", "Unknown OG route.", 404);
      const meta = {
        title: String(p.title ?? ""),
        description: p.description as string | undefined,
        lang: String(p.lang ?? "en"),
      } as ResolvedMetadata;
      const ctx: OgContext = {
        path: String(p.path ?? page.path),
        title: meta.title,
        description: meta.description,
        params: (p.params as Params) ?? {},
        meta,
        origin: site.origin,
      };
      const fonts = [...(c.fonts ?? []), ...(await getSiteFonts())];
      return { element: await c.render(ctx), options: { ...c, lang: meta.lang, root, fonts } };
    },
  });
  return { path: "/_bloodjet/og/[token]", methods: { GET } };
}
