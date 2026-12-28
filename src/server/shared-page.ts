import { visitorResponse } from "./status";
import { EMPTY_PARAMS } from "../core/page-context";
import { attachPrivateHeaderWarning, attachUnlistedQueryWarning } from "../core/unlisted-query";
import {
  buildCdnHeaders,
  type CacheEntry,
  type CacheStore,
  cacheFetch,
  filterQueryString,
  formatCacheStatus,
  getCacheStore,
  isCacheTraceOn,
  isPrivateHeaders,
  memoL1,
  normalizePath,
  patchHeaders,
  runPageScope,
} from "../batteries/cache";
import type { ObservabilityRuntime } from "../batteries/observability";
import { asset, type AssetResponder, choose, privatePage, setHeaders, uncached } from "../http/delivery";
import type { View } from "../index";
import { getRequestScope } from "../core/request-scope";
import type { PersonalRenderer } from "../render/document";
import { stampTags } from "../render/head";
import {
  type AgentDetector,
  htmlLinkHeader,
  markdownLinkHeader,
  toMarkdownPath,
  wantsMarkdown,
} from "../routing/negotiate";
import type { ResolvedConfig } from "../routing/rules";
import { buildCanonicalUrl } from "../seo/head";
import {
  type ClientResolver,
  explicitMdRequests,
  type Handler,
  notFoundRes,
  type Params,
  pathnameOf,
  type RequestContext,
  stripAgentOnly,
  stripBasePath,
  withScope,
} from "./request-context";

type SharedPair = {
  html: Handler | AssetResponder;
  rawHtml?: string;
  fwLen?: number;
  rawHeaders?: Record<string, string>;
  personal?: (request: Request, params: Params, current?: RequestContext) => Response | Promise<Response>;
  plainBytes: Uint8Array<ArrayBuffer>;
  markdown?: AssetResponder;
  mdBytes?: Uint8Array<ArrayBuffer>;
  markdownExplicit?: AssetResponder;
};

type StoredPage = {
  html: string;
  fwLen?: number;
  headers: Record<string, string>;
  md?: string;
  mdHeaders?: Record<string, string>;
  mdExpHeaders?: Record<string, string>;
};

type Encoding = "plain" | "br" | "gzip";
/** Ready replies for the current second, whose `Age` header they carry. */
type SecondBake = { sec: number } & Partial<Record<Encoding | `md-${Encoding}`, Response>>;
type FastPageSlot = {
  store: CacheStore;
  storeVersion: number;
  entry: CacheEntry;
  pair: SharedPair;
  monoAt: number;
  ttlMs: number;
  bake: SecondBake;
};

export type SharedPageOptions = {
  dev: boolean;
  preview: boolean;
  mdEnabled: boolean;
  detector: AgentDetector | null;
  varyHeader: string;
  llmsPath?: string;
  origin?: string;
  swr?: number;
  tags?: readonly string[];
  cacheQuery?: readonly string[];
  routePattern?: string;
  obs?: ObservabilityRuntime;
  toMarkdown: (rawHtml: string, pagePath: string, params: Params, view: View) => Promise<string | null>;
  toControlFlow?: (cause: unknown) => Response | undefined;
  clientResolver?: ClientResolver;
};

const NS = "X-Content-Type-Options";
const NOINDEX = "noindex, nofollow";
const MD_TYPE = "text/markdown; charset=utf-8";
const NO_COOKIE_ERR = "A page with revalidate cannot set cookies";
const robotsHdr = (preview: boolean): Record<string, string> => (preview ? { "X-Robots-Tag": NOINDEX } : {});
const mdLinkHdr = (ok: boolean, vary: string, twin: string, base: string, llms?: string): Record<string, string> =>
  ok ? { Vary: vary, Link: htmlLinkHeader(twin, base, llms) } : {};
const EMPTY = new Uint8Array(0) as Uint8Array<ArrayBuffer>;
const bypassPair = (html: Handler, bypass: string) => ({ value: { html, plainBytes: EMPTY }, bypass });

const PRECOND_HEADERS = ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "range"];
const hasPrecondition = (h: Headers) => PRECOND_HEADERS.some((k) => h.has(k));

function buildPair(store: CacheStore, key: string, raw: string): SharedPair | Promise<SharedPair> {
  return memoL1<SharedPair>(store, key, raw, async () => {
    const s = JSON.parse(raw) as StoredPage;
    const plainBytes = new TextEncoder().encode(s.html) as Uint8Array<ArrayBuffer>;
    const html = await asset(uncached, new Blob([plainBytes], { type: "text/html;charset=utf-8" }), s.headers, 200);
    let markdown: AssetResponder | undefined;
    let markdownExplicit: AssetResponder | undefined;
    let mdBytes: Uint8Array<ArrayBuffer> | undefined;
    if (s.md !== undefined && s.mdHeaders && s.mdExpHeaders) {
      mdBytes = new TextEncoder().encode(s.md) as Uint8Array<ArrayBuffer>;
      [markdown, markdownExplicit] = await Promise.all([
        asset(uncached, new Blob([s.md], { type: MD_TYPE }), s.mdHeaders, 200),
        asset(uncached, new Blob([s.md], { type: MD_TYPE }), s.mdExpHeaders, 200),
      ]);
    }
    return {
      html,
      rawHtml: s.html,
      fwLen: s.fwLen,
      rawHeaders: s.headers,
      plainBytes,
      markdown,
      mdBytes,
      markdownExplicit,
    };
  });
}

function tryFast(
  slot: FastPageSlot | undefined,
  store: CacheStore,
  req: Request,
  detector: AgentDetector | null,
): Response | null {
  if (!slot || slot.store !== store || slot.storeVersion !== store.version!()) return null;
  const { pair, entry, ttlMs, monoAt } = slot;
  const ageMs = performance.now() - monoAt;
  if (ageMs >= ttlMs || entry.staleAt === 0) return null;
  const accept = req.headers.get("accept");
  const checkMd =
    pair.markdown !== undefined && ((accept !== null && accept.includes("markdown")) || detector !== null);
  const asMd = checkMd && wantsMarkdown(req, detector);
  if (req.method !== "GET" || hasPrecondition(req.headers)) return null;
  const handler = (asMd ? pair.markdown! : pair.html) as AssetResponder;
  const enc = choose<Encoding>(
    req.headers.get("accept-encoding"),
    "plain",
    handler.hasBr ? "br" : undefined,
    handler.hasGzip ? "gzip" : undefined,
  );
  if (!enc) return null;
  const ageSec = (ageMs / 1000) | 0;
  if (slot.bake.sec !== ageSec) slot.bake = { sec: ageSec };
  const variant = asMd ? (`md-${enc}` as const) : enc;
  let baked = slot.bake[variant];
  if (!baked) {
    const base = handler(req);
    if (base.status !== 200) return base;
    const ce = base.headers.get("content-encoding");
    const produced: Encoding = ce === "br" ? "br" : ce === "gzip" ? "gzip" : "plain";
    const producedVariant = asMd ? (`md-${produced}` as const) : produced;
    const hdrs = Object.fromEntries(base.headers);
    hdrs["cache-status"] = formatCacheStatus("hit", "fresh", ttlMs, ageMs);
    hdrs.age = String(ageSec);
    if (produced === "plain") {
      baked = new Response(asMd ? pair.mdBytes : pair.plainBytes, { status: base.status, headers: hdrs });
      slot.bake[producedVariant] = baked;
    } else {
      const target = slot.bake;
      void base
        .clone()
        .bytes()
        .then((bytes) => {
          target[producedVariant] = new Response(bytes, { status: base.status, headers: hdrs });
        });
      return patchHeaders(base, (h) => {
        h.set("Cache-Status", hdrs["cache-status"]);
        h.set("Age", hdrs.age);
      });
    }
  }
  return baked.clone();
}

function attachPersonal(
  pair: SharedPair,
  personal: PersonalRenderer,
  opts: SharedPageOptions,
  config: ResolvedConfig,
  replyHeaders: HeadersInit | undefined,
  mdText: string | null,
  twinPath: string,
) {
  const { preview, varyHeader, llmsPath, clientResolver, obs } = opts;
  pair.personal = (req, params, passed) =>
    withScope(
      req,
      params,
      passed,
      undefined,
      async (cur) => {
        const scope = getRequestScope();
        if (scope && typeof cur.value.locals.nonce === "string") scope.nonceStamped = true;
        const rawRes = await personal(req, cur.value);
        const res = rawRes.html.includes("data-ai-only")
          ? { html: await stripAgentOnly(rawRes.html), parts: rawRes.parts }
          : rawRes;
        const h = new Headers({
          ...robotsHdr(preview),
          ...(mdText !== null ? { Vary: varyHeader, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath) } : {}),
        });
        if (replyHeaders) setHeaders(h, replyHeaders);
        for (const k of ["CDN-Cache-Control", "Cache-Tag", "Vercel-Cache-Tag"]) h.delete(k);
        const out = privatePage(req, res, 200, h);
        return passed ? out : cur.send(out);
      },
      clientResolver,
      undefined,
      undefined,
      obs,
    );
}

async function buildStored(
  reply: View,
  rawHtml: string,
  cleanHtml: string,
  fwLen: number | undefined,
  pathname: string,
  params: Params,
  config: ResolvedConfig,
  opts: SharedPageOptions,
  cdn: Record<string, string>,
) {
  const { origin, mdEnabled, toMarkdown, preview, varyHeader, llmsPath } = opts;
  const pagePath = stripBasePath(pathname, config.basePath);
  const twinPath = toMarkdownPath(pagePath);
  const canonical = origin ? buildCanonicalUrl(pagePath, origin, config) : config.basePath + pagePath;
  let mdText: string | null = null;
  if (mdEnabled) {
    try {
      mdText = await toMarkdown(rawHtml, pagePath, params, reply);
    } catch (err) {
      console.error(err);
    }
  }
  const h = new Headers({
    "Content-Type": "text/html;charset=utf-8",
    ...cdn,
    [NS]: "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "SAMEORIGIN",
    ...robotsHdr(preview),
    ...(mdText !== null ? { Vary: varyHeader, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath) } : {}),
  });
  if (reply.headers) setHeaders(h, reply.headers);
  if (h.has("Set-Cookie")) throw new Error(NO_COOKIE_ERR);

  const stored: StoredPage = {
    html: cleanHtml,
    ...(fwLen !== undefined ? { fwLen } : {}),
    headers: Object.fromEntries(h),
  };
  if (mdText !== null) {
    const { estimateTokens } = await import("../seo/markdown");
    const baseMd: Record<string, string> = {
      "Content-Type": MD_TYPE,
      ...cdn,
      [NS]: "nosniff",
      "X-Markdown-Tokens": String(estimateTokens(mdText)),
      Vary: varyHeader,
      Link: markdownLinkHeader(canonical, config.basePath, llmsPath),
      ...robotsHdr(preview),
    };
    stored.md = mdText;
    stored.mdHeaders = baseMd;
    stored.mdExpHeaders = { ...baseMd, "X-Robots-Tag": preview ? NOINDEX : "noindex" };
  }
  return { stored, mdText, twinPath };
}

function recordSlot(map: Map<string, FastPageSlot>, k: string, slot: FastPageSlot) {
  map.delete(k);
  map.set(k, slot);
  if (map.size > 256) map.delete(map.keys().next().value!);
}

export function shared(
  seconds: number,
  render: (request: Request, params: Params) => Promise<Response | View>,
  page: (
    view: View,
    request: Request,
    params?: Params,
  ) => Promise<{ html: string; fwTagsLen?: number; personal?: PersonalRenderer }>,
  config: ResolvedConfig,
  opts: SharedPageOptions,
): Handler {
  const { dev, detector, swr: optSwr, tags, cacheQuery, obs, routePattern, toControlFlow, origin } = opts;
  const staticTags = tags ? [...new Set(tags.filter(Boolean))] : [];
  const baseTags = staticTags.map((t) => `u:${t}`);
  const safeOrigin = (origin ?? "http://localhost").replace(/\/+$/, "");
  const fastSlots = new Map<string, FastPageSlot>();
  const urlFast = new Map<string, FastPageSlot>();

  return (req, params = EMPTY_PARAMS, current) => {
    const store = getCacheStore();
    const explicitMd = explicitMdRequests.has(req);
    const url = req.url;
    const reqScope = getRequestScope();
    const canFast = !isCacheTraceOn() && !store.shared && !!store.version && !explicitMd && !reqScope?.nonce;
    if (canFast) {
      const hit = tryFast(urlFast.get(url), store, req, detector);
      if (hit) return hit;
    }

    const qIdx = url.indexOf("?");
    const pathname = pathnameOf(url);
    const { canonicalSearch, unlisted } =
      qIdx === -1 ? { canonicalSearch: "", unlisted: [] } : filterQueryString(url.slice(qIdx), cacheQuery);
    const normPath = normalizePath(pathname);
    const key = `p:${normPath}\0${canonicalSearch}`;
    const anonUrl = safeOrigin + pathname + canonicalSearch;
    if (canFast) {
      const hit = tryFast(fastSlots.get(key), store, req, detector);
      if (hit) return hit;
    }

    const pathTag = `p:${normPath}`;
    const baseSwr = optSwr ?? Math.max(seconds, 86400);
    return cacheFetch<SharedPair | Response | Promise<Response>>(
      store,
      "page",
      key,
      pathname,
      seconds * 1000,
      baseSwr * 1000,
      [pathTag, ...baseTags],
      async (hasStale) => {
        const anonReq = new Request(anonUrl);
        if (dev) {
          attachPrivateHeaderWarning(anonReq, pathname);
          if (unlisted.length > 0) attachUnlistedQueryWarning(anonReq, anonUrl, pathname, unlisted);
        }
        return runPageScope({ request: anonReq, params, sharedPath: routePattern ?? pathname }, async (collector) => {
          const reply = await render(anonReq, params);
          const status = reply instanceof Response ? reply.status : (reply.status ?? 200);
          if (hasStale && status >= 500) throw new Error(`Shared page refresh returned HTTP ${status}`);
          if (reply instanceof Response) return bypassPair((r) => visitorResponse(reply, r), `status-${status}`);
          if (status !== 200) {
            const stripped = await stripAgentOnly((await page(reply, anonReq, params)).html);
            return bypassPair(
              (r) => privatePage(r, { html: stripped }, reply.status, reply.headers),
              `status-${status}`,
            );
          }

          const rh = reply.headers ? new Headers(reply.headers) : undefined;
          if (rh?.has("Set-Cookie")) throw new Error(NO_COOKIE_ERR);
          let doc: { html: string; fwTagsLen?: number; personal?: PersonalRenderer };
          try {
            doc = await page(reply, anonReq, params);
          } catch (cause) {
            const ctrl = toControlFlow?.(cause);
            if (ctrl) return bypassPair((r) => visitorResponse(ctrl, r), "control-flow");
            throw cause;
          }
          const cleanHtml = await stripAgentOnly(doc.html);
          if (rh && isPrivateHeaders(rh)) {
            return bypassPair((r) => privatePage(r, { html: cleanHtml }, 200, reply.headers), "private-header");
          }

          const ttl = collector.minTtl !== undefined ? Math.min(seconds, collector.minTtl) : seconds;
          const swr = optSwr ?? Math.max(ttl, 86400);
          const userTags = [...new Set([...staticTags, ...collector.tags])];
          const cdn = buildCdnHeaders(ttl, swr, userTags, cacheQuery);
          const { stored, mdText, twinPath } = await buildStored(
            reply,
            doc.html,
            cleanHtml,
            doc.fwTagsLen,
            pathname,
            params,
            config,
            opts,
            cdn,
          );
          const raw = JSON.stringify(stored);
          const pair = await buildPair(store, key, raw);
          if (doc.personal) attachPersonal(pair, doc.personal, opts, config, reply.headers, mdText, twinPath);
          return {
            raw,
            value: pair,
            tags: [pathTag, ...userTags.map((t) => `u:${t}`)],
            ttlMs: ttl * 1000,
            swrMs: swr * 1000,
            gens: collector.gens,
          };
        });
      },
      (raw) => buildPair(store, key, raw),
      (resolved, outcome, reason, ttlMs, ageMs, entry) => {
        if (obs) {
          obs.setMeta({
            route: routePattern,
            render: "shared",
            cache: outcome === "hit" || outcome === "stale" ? outcome : "miss",
          });
        }
        const pair = resolved as SharedPair;
        if (
          !pair.personal &&
          !store.shared &&
          store.version &&
          entry?.monoAt !== undefined &&
          (outcome === "hit" || outcome === "miss")
        ) {
          const slot: FastPageSlot = {
            store,
            storeVersion: store.version(),
            entry,
            pair,
            monoAt: entry.monoAt,
            ttlMs,
            bake: { sec: -1 },
          };
          recordSlot(fastSlots, key, slot);
          if (unlisted.length === 0) recordSlot(urlFast, url, slot);
        }
        const statusHdr = formatCacheStatus(outcome, reason, ttlMs, ageMs);
        const ageSec = outcome === "bypass" ? undefined : Math.floor(ageMs / 1000);
        const wantMd = !explicitMd && !!(pair.markdown && wantsMarkdown(req, detector));
        if (!explicitMd && !wantMd && pair.personal) return pair.personal(req, params, current);
        let res: Response | Promise<Response>;
        if (explicitMd) {
          res = pair.markdownExplicit ? pair.markdownExplicit(req) : notFoundRes();
        } else if (wantMd) {
          res = pair.markdown!(req);
        } else if (reqScope?.nonce && pair.rawHtml !== undefined) {
          reqScope.nonceStamped = true;
          const headEnd = pair.rawHtml.indexOf("</head>");
          const fwLen = pair.fwLen ?? 0;
          const stampedHtml =
            headEnd >= fwLen && fwLen > 0
              ? pair.rawHtml.slice(0, headEnd - fwLen) +
                stampTags(pair.rawHtml.slice(headEnd - fwLen, headEnd), reqScope.nonce) +
                pair.rawHtml.slice(headEnd)
              : pair.rawHtml;
          res = privatePage(req, { html: stampedHtml }, 200, pair.rawHeaders);
        } else {
          res = pair.html(req);
        }
        const attach = (r: Response) =>
          patchHeaders(r, (h) => {
            h.set("Cache-Status", statusHdr);
            if (ageSec !== undefined) h.set("Age", String(Math.max(0, ageSec)));
          });
        return res instanceof Promise ? res.then(attach) : attach(res);
      },
    ) as Response | Promise<Response>;
  };
}
