import { loadBuiltCssModules } from "../styles/loaded-css";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { ObservabilityRuntime } from "../batteries/observability";
import { assetPrefix, errorOutputs, type Files, manifestPath, mapPool, mdPagePath } from "../core/constants";
import { redactError } from "../core/internal";
import type { ClientInfo } from "../core/request-scope";
import { asset, fileHeaders, httpCache, type RawAsset, readRawAsset, uncached } from "../http/delivery";
import { notFound, type Site } from "../index";
import { mdHeaders } from "../render/head";
import { isPrefetchRequest } from "../render/navigation";
import { acceptsErrorHtml } from "../routing/negotiate";
import { scanEndpoints } from "../routing/endpoints";
import { htmlLinkHeader, toMarkdownPath, wantsMarkdown } from "../routing/negotiate";
import { decodePathname, hasDotTraversal, outputToPath } from "../routing/route-match";
import { type CompiledRules, loadClientResolver, normalizeHostRequest, type ResolvedConfig } from "../routing/rules";
import { importSiteEntry, resolveSiteRuntime, type SiteRuntime } from "../site/load";
import { match, type PreloadedEndpoint, type Route, serverRoutes } from "./live";
import { bindInternalPeer, internalPeerOf, pathnameOf, setPeer } from "./request-context";
import {
  acceptHostRequest,
  createStaticGuard,
  hasObs,
  isReadMethod,
  mdRedirectPath,
  methodNotAllowed,
  prepareRequest,
  redirect,
  redirectTo,
  slashRedirectPath,
  wirePath,
} from "./request-guard";
import { attachShutdown, isDraining, runWithHookBucket, type ShutdownHook } from "./shutdown";
import { loadStatusResponder, statusResponse } from "./status";

export {
  buildStatusResponder,
  createStaticGuard,
  hasObs,
  isReadMethod,
  isStaticProtected,
  mdRedirectPath,
  methodError,
  missing,
  type PreparedRequest,
  prepareRequest,
  redirectTo,
  slashRedirectPath,
} from "./request-guard";

export async function loadStartConfig(root: string): Promise<
  SiteRuntime & {
    hasSiteEntry: boolean;
    srcDir: string;
    routesDir?: string;
    onShutdown?: ShutdownHook;
  }
> {
  try {
    loadBuiltCssModules(resolve(root, "dist"), root);
    const resolved = await importSiteEntry(root);
    const { site } = resolved;
    return {
      ...resolveSiteRuntime(site, resolved.root),
      hasSiteEntry: true,
      srcDir: resolved.srcDir,
      routesDir: resolved.routesDir,
      onShutdown: site.onShutdown,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Could not find site.tsx")) {
      return { ...resolveSiteRuntime({}, root), hasSiteEntry: false, srcDir: resolve(root) };
    }
    throw error;
  }
}

const healthRes = (method: string, srv?: Bun.Server<unknown>) => {
  const draining = isDraining(srv);
  return new Response(method === "HEAD" ? null : draining ? "shutting down" : "ok", {
    status: draining ? 503 : 200,
    headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "no-store" },
  });
};

type RouteFn = (req: Bun.BunRequest, s?: Bun.Server<unknown>) => Response | Promise<Response>;
type FixedEntry = {
  methods: Record<string, (req: Request, ci?: ClientInfo) => Response | Promise<Response>>;
  allow?: string;
  page?: boolean;
  /** A built file no middleware protects. */
  open?: boolean;
};
type DiskEntry = { name: string; path: string; page: boolean; size: number; mtimeNs: bigint; ino: bigint };
type StaticGuard = ReturnType<typeof createStaticGuard>;
type AssetHandler = (req: Request) => Response | Promise<Response>;
type StaticSlot<T> = { raw?: RawAsset; ready?: T; pending?: Promise<T | null>; bytes: number };
const utf8 = new TextDecoder();
const STATIC_CACHE_BYTES = 24 * 1024 * 1024;
const ENTRY_OVERHEAD = 4096;

function loadOnce<T>(load: () => Promise<T>): () => T | Promise<T> {
  let ready: T | undefined;
  let pending: Promise<T> | undefined;
  let loader: (() => Promise<T>) | undefined = load;
  return () => {
    if (ready !== undefined) return ready;
    return (pending ??= loader!().then(
      (value) => {
        ready = value;
        pending = undefined;
        loader = undefined;
        return value;
      },
      (err) => {
        pending = undefined;
        throw err;
      },
    ));
  };
}

function lazyAsset(load: () => Promise<AssetHandler>): AssetHandler {
  const get = loadOnce(load);
  return (req) => {
    const h = get();
    return h instanceof Promise ? h.then((fn) => fn(req)) : h(req);
  };
}

function hasFileRouteEndpoints(routesDir?: string): boolean {
  if (!routesDir) return false;
  for (const raw of new Bun.Glob("**/route.{ts,tsx,js,jsx}").scanSync({ cwd: routesDir })) {
    if (
      !raw
        .replaceAll("\\", "/")
        .split("/")
        .some((seg) => seg[0] === "." || seg[0] === "_")
    ) {
      return true;
    }
  }
  return false;
}

const tryRealpath = (p: string): string | null => {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
};

const confinedRealpath = (target: string, realRoot: string): string | null => {
  const real = tryRealpath(target);
  return real && (real === realRoot || real.startsWith(realRoot + sep)) ? real : null;
};

function walkDistDir(
  dir: string,
  rel: string,
  out: { name: string; size: number; mtimeNs: bigint; ino: bigint }[],
  realRoot: string,
) {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (d.name[0] === "." && !(rel === "" && d.name === ".well-known")) continue;
    const childRel = rel ? `${rel}/${d.name}` : d.name;
    const full = `${dir}/${d.name}`;
    if (d.isSymbolicLink() && !confinedRealpath(full, realRoot)) continue;
    if (d.isDirectory() || (d.isSymbolicLink() && statSync(full, { throwIfNoEntry: false })?.isDirectory())) {
      walkDistDir(full, childRel, out, realRoot);
    } else {
      const st = statSync(full, { bigint: true, throwIfNoEntry: false });
      if (st?.isFile()) out.push({ name: childRel, size: Number(st.size), mtimeNs: st.mtimeNs, ino: st.ino });
    }
  }
}

function scanDistEntries(files: Files | undefined, dir: string | undefined, trailingSlash: boolean) {
  const allDisk = new Set<string>();
  const diskEntries: DiskEntry[] = [];
  const items: { name: string; size: number; mtimeNs: bigint; ino: bigint }[] = [];
  if (files) {
    for (const [k, f] of files) {
      if (k !== manifestPath) items.push({ name: k.slice(1), size: f.size, mtimeNs: 0n, ino: 0n });
    }
  } else {
    const realRoot = tryRealpath(dir!);
    if (realRoot) walkDistDir(dir!, "", items, realRoot);
  }
  for (const item of items) {
    const nfcName = /[^\x00-\x7f]/.test(item.name) ? item.name.normalize("NFC") : item.name;
    const key = "/" + nfcName;
    if (key === manifestPath) continue;
    allDisk.add(key);
    if (errorOutputs.has(key)) continue;
    const page = nfcName === "index.html" || nfcName.endsWith("/index.html");
    diskEntries.push({ ...item, path: page ? outputToPath(key, trailingSlash) : key, page });
  }
  return { allDisk, diskEntries };
}

function registerDynamicRoutes(
  allRoutes: Route[],
  useNativeRoutes: boolean,
  origin: string | undefined,
  guard: StaticGuard,
  clientFor: (req: Request, rawReq: Request, srv?: Bun.Server<unknown>) => ClientInfo,
  getFallback: () => AssetHandler,
  routes: Record<string, Record<string, RouteFn>>,
  allowedMethods: Record<string, string>,
  fixedMap: Map<string, FixedEntry>,
): Route[] {
  const hasComplex = allRoutes.some((r) => r.path.includes("*") || r.path.includes("?"));
  const dynamic: Route[] = [];
  for (const route of allRoutes) {
    const { path, methods, allow } = route;
    if (
      path.includes("*") ||
      path.includes("?") ||
      (path.includes(":") && (hasComplex || !useNativeRoutes || path.endsWith(".md")))
    ) {
      dynamic.push(route);
      continue;
    }
    const wireKey = wirePath(path);
    const wrapped: FixedEntry["methods"] = {};
    for (const [m, handle] of Object.entries(methods)) wrapped[m] = (req, ci) => handle(req, undefined, undefined, ci);
    fixedMap.set(path, { methods: wrapped, allow, page: route.page });
    if (!useNativeRoutes) continue;

    routes[wireKey] = {};
    if (allow !== undefined) allowedMethods[wireKey] = allow;
    const hasParam = path.includes(":");
    for (const [method, handle] of Object.entries(methods)) {
      routes[wireKey][method] = (rawReq, s) => {
        const checked = acceptHostRequest(rawReq, origin, s);
        if (checked instanceof Response) return checked;
        if (!hasParam) return handle(checked, undefined, undefined, undefined, s, rawReq);
        for (const val of Object.values(rawReq.params)) if (hasDotTraversal(val)) return getFallback()(checked);
        if (!checked.url.includes("%")) return handle(checked, rawReq.params, undefined, undefined, s, rawReq);
        const pn = new URL(checked.url).pathname;
        const dec = decodePathname(pn);
        if (!dec) return getFallback()(checked);
        if (!dec.hasSlash) {
          const st = fixedMap.get(dec.normalized);
          if (st) {
            const h = st.methods[checked.method === "HEAD" ? "GET" : checked.method];
            return h ? h(checked, clientFor(checked, rawReq, s)) : methodNotAllowed(checked, st.methods, st.allow);
          }
        }
        const found = match([route], pn);
        return found
          ? handle(checked, found.params, undefined, undefined, s, rawReq)
          : guard.run(pn, checked, () => getFallback()(checked), clientFor(checked, rawReq, s));
      };
    }

    if (path !== "/" && route.page && !path.endsWith("/")) {
      const g = guard.native(path, (r) => redirect(r, true), origin);
      const fn: RouteFn = (r, s) => g(r, s!);
      routes[wireKey + "/"] = methods.POST ? { GET: fn, POST: fn } : { GET: fn };
    } else if (path !== "/" && path.endsWith("/")) {
      const nativeRedir = guard.native(path, redirect, origin);
      const guardedRedir: RouteFn = (req, srv) => nativeRedir(req, srv!);
      const paramRedir =
        (checkDyn: boolean): RouteFn =>
        (rawReq, srv) => {
          const req = acceptHostRequest(rawReq, origin, srv);
          if (req instanceof Response) return req;
          const ci = clientFor(req, rawReq, srv);
          const pn = new URL(req.url).pathname;
          if (pn.includes("%") && !decodePathname(pn)) return getFallback()(req);
          if (checkDyn) {
            const found = dynamic.length ? match(dynamic, pn) : undefined;
            const handle = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
            if (handle) return handle(req, found!.params, undefined, ci);
          }
          return guard.run(path, req, () => redirect(req), ci);
        };
      routes[wireKey.slice(0, -1)] = hasParam
        ? { GET: paramRedir(true), POST: paramRedir(false) }
        : methods.POST
          ? { GET: guardedRedir, POST: guardedRedir }
          : { GET: guardedRedir };
    }
  }
  return dynamic;
}

function createStaticStore(
  maxBytes: number,
  dir: string | undefined,
  files: Files | undefined,
  cache: Parameters<typeof asset>[0],
  localAssetPrefix: string,
  tryPrev: (req: Request, path: string) => Promise<Response | undefined>,
  fallback: AssetHandler,
) {
  const lru = new Map<StaticSlot<unknown>, number>();
  let used = 0;
  let evicting = false;

  const touch = (slot: StaticSlot<unknown>) => {
    lru.delete(slot);
    lru.set(slot, slot.bytes);
  };
  const put = <T>(slot: StaticSlot<T>, bytes: number, raw?: RawAsset, ready?: T): boolean => {
    if (slot.bytes) {
      used -= slot.bytes;
      lru.delete(slot);
      slot.bytes = 0;
    }
    slot.raw = undefined;
    slot.ready = undefined;
    if (bytes > maxBytes) return false;
    while (used + bytes > maxBytes && lru.size > 0) {
      const old = lru.keys().next().value!;
      lru.delete(old);
      used -= old.bytes;
      old.bytes = 0;
      old.raw = undefined;
      old.ready = undefined;
      evicting = true;
    }
    slot.raw = raw;
    slot.ready = ready;
    slot.bytes = bytes;
    used += bytes;
    lru.set(slot, bytes);
    return true;
  };
  const realDist = !files && dir ? tryRealpath(dir) : null;
  const readDisk = async (entry: DiskEntry): Promise<RawAsset | null> => {
    if (files) {
      const b = files.get("/" + entry.name);
      return b ? readRawAsset(b) : null;
    }
    const full = `${dir}/${entry.name}`;
    const realFile = realDist ? confinedRealpath(full, realDist) : null;
    if (!realFile) return null;
    const st = statSync(realFile, { bigint: true, throwIfNoEntry: false });
    const hashed = entry.path.startsWith(localAssetPrefix);
    if (
      !st?.isFile() ||
      Number(st.size) !== entry.size ||
      (!hashed && (st.ino !== entry.ino || st.mtimeNs !== entry.mtimeNs))
    ) {
      return null;
    }
    try {
      const raw = await readRawAsset(Bun.file(realFile));
      return raw.bytes.byteLength === entry.size ? raw : null;
    } catch {
      return null;
    }
  };
  const buildAsset = async (raw: RawAsset, hdrs: Record<string, string>) => {
    let extra = 0;
    const counted: Parameters<typeof asset>[0] = cache
      ? {
          quality: cache.quality,
          async read(source: string, ext: string) {
            const hit = await cache.read(source, ext);
            extra += hit ? hit.bytes.byteLength : raw.bytes.byteLength;
            return hit;
          },
        }
      : undefined;
    const handler = await asset(counted, raw, hdrs, 200);
    return { handler, bytes: raw.bytes.byteLength + extra + ENTRY_OVERHEAD };
  };
  const miss = async (entry: DiskEntry, req: Request) =>
    (entry.path.startsWith(localAssetPrefix) ? await tryPrev(req, entry.path) : undefined) ?? fallback(req);
  const access = <T>(
    entry: DiskEntry,
    slot: StaticSlot<T>,
    build: (raw: RawAsset) => Promise<{ value: T; bytes: number }>,
  ) => {
    return (): T | Promise<T | null> => {
      if (slot.ready !== undefined) {
        if (evicting) touch(slot);
        return slot.ready;
      }
      return (slot.pending ??= (async () => {
        const raw = slot.raw ?? (await readDisk(entry));
        if (!raw) return null;
        const built = await build(raw);
        put(slot, built.bytes, undefined, built.value);
        return built.value;
      })().finally(() => {
        slot.pending = undefined;
      }));
    };
  };
  return { put, buildAsset, miss, access, canPrewarm: (bytes: number) => used + bytes <= maxBytes };
}

async function registerStaticFiles(
  diskEntries: DiskEntry[],
  allDisk: Set<string>,
  fixedMap: Map<string, FixedEntry>,
  routes: Record<string, Record<string, RouteFn>>,
  useNativeRoutes: boolean,
  dir: string | undefined,
  files: Files | undefined,
  blob: (p: string) => Blob | undefined,
  cache: Parameters<typeof asset>[0],
  config: ResolvedConfig,
  preview: boolean,
  origin: string | undefined,
  detector: SiteRuntime["detector"],
  guard: StaticGuard,
  tryPrev: (req: Request, path: string) => Promise<Response | undefined>,
  fallback: AssetHandler,
  maxStaticBytes: number,
  slimStatic?: (
    path: string,
    file: Blob,
    headers: Record<string, string>,
    full: (req: Request) => Response,
  ) => AssetHandler,
) {
  const store = createStaticStore(maxStaticBytes, dir, files, cache, config.localAssetPrefix, tryPrev, fallback);
  const setGet = (path: string, handler: AssetHandler) => {
    fixedMap.set(path, { methods: { GET: guard.wrap(path, handler) }, open: !guard.hit(path) });
    if (useNativeRoutes) {
      const nativeHandler = guard.native(path, handler, origin);
      routes[wirePath(path)] = { GET: (req, srv) => nativeHandler(req, srv!) };
    }
  };
  const pending = diskEntries.filter(
    ({ path, page }) => !fixedMap.has(path) && !(page && path !== "/" && fixedMap.get(path.slice(0, -1))?.page),
  );
  const llmsPath = allDisk.has("/llms.txt") ? "/llms.txt" : undefined;
  const varyToken = detector ? "Accept, User-Agent" : "Accept";
  const negMd = new Map<string, AssetHandler>();
  const ogPrefix = config.localAssetPrefix + "og-";
  const prewarm: { entry: DiskEntry; slot: StaticSlot<unknown>; tier: number }[] = [];

  for (const entry of pending) {
    if (!entry.name.endsWith(".md")) continue;
    const { name, path } = entry;
    const slot: StaticSlot<{ exp: AssetHandler; neg: AssetHandler }> = { bytes: 0 };
    prewarm.push({ entry, slot, tier: 1 });
    const getPair = store.access(entry, slot, async (raw) => {
      const baseMd = {
        ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
        ...(await mdHeaders(mdPagePath(path, config.trailingSlash), utf8.decode(raw.bytes), {
          config,
          origin,
          vary: varyToken,
          llmsPath,
          preview,
          explicit: false,
        })),
      };
      const [exp, neg] = await Promise.all([
        store.buildAsset(raw, { ...baseMd, "X-Robots-Tag": preview ? "noindex, nofollow" : "noindex" }),
        store.buildAsset(raw, baseMd),
      ]);
      return { value: { exp: exp.handler, neg: neg.handler }, bytes: exp.bytes + neg.bytes };
    });
    const pick =
      (kind: "exp" | "neg"): AssetHandler =>
      (req) => {
        const p = getPair();
        return p instanceof Promise ? p.then((h) => (h ? h[kind](req) : store.miss(entry, req))) : p[kind](req);
      };
    negMd.set(path, pick("neg"));
    setGet(path, pick("exp"));
  }
  for (const entry of pending) {
    if (entry.name.endsWith(".md")) continue;
    const { name, path, page } = entry;
    const twin = page ? toMarkdownPath(path) : undefined;
    const paired = twin ? negMd.get(twin) : undefined;
    const slot: StaticSlot<AssetHandler> = { bytes: 0 };
    prewarm.push({ entry, slot, tier: path.startsWith(ogPrefix) ? 2 : 0 });
    const useSlim = Boolean(slimStatic && page && name.endsWith(".html"));
    const getPage = store.access(entry, slot, async (raw) => {
      const hdrs = {
        ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
        ...(paired && twin ? { Vary: varyToken, Link: htmlLinkHeader(twin, config.basePath, llmsPath) } : {}),
      };
      const built = await store.buildAsset(raw, hdrs);
      return {
        value: useSlim
          ? slimStatic!(path, new Blob([raw.bytes], { type: raw.type }), hdrs, built.handler)
          : built.handler,
        bytes: built.bytes + (useSlim ? raw.bytes.byteLength : 0),
      };
    });
    const pageH: AssetHandler = (req) => {
      const h = getPage();
      return h instanceof Promise ? h.then((fn) => (fn ? fn(req) : store.miss(entry, req))) : h(req);
    };
    setGet(path, paired ? (req) => (wantsMarkdown(req, detector) ? paired(req) : pageH(req)) : pageH);
    if (useNativeRoutes && page && path !== "/") {
      const nativeRedir = guard.native(path, redirect, origin);
      routes[wirePath(path).slice(0, -1)] = { GET: (req, srv) => nativeRedir(req, srv!) };
    }
  }

  prewarm.sort((a, b) => a.tier - b.tier);
  const toSnapshot: typeof prewarm = [];
  let planned = 0;
  for (const item of prewarm) {
    const est = item.entry.size + ENTRY_OVERHEAD;
    if (planned + est > maxStaticBytes) continue;
    planned += est;
    toSnapshot.push(item);
  }
  await mapPool(toSnapshot, 64, async ({ entry, slot }) => {
    const raw = await readRawAsset(blob("/" + entry.name)!);
    store.put(slot, raw.bytes.byteLength + ENTRY_OVERHEAD, raw);
  });
}

function createPrevAssetLookup(
  prevDir: string | undefined,
  localAssetPrefix: string,
  cache: Parameters<typeof asset>[0],
  preview: boolean,
) {
  const prevCache = new Map<string, (req: Request) => Response>();
  return async (req: Request, path: string) => {
    if (!prevDir || !path.startsWith(localAssetPrefix)) return;
    const rel = path.slice(localAssetPrefix.length);
    const file = rel && !/[\\\0]|\.\./.test(rel) ? resolve(prevDir, rel) : "";
    let h = prevCache.get(path);
    if (!h) {
      const realPrev = tryRealpath(prevDir);
      const realFile = realPrev && file ? confinedRealpath(file, realPrev) : null;
      if (!realFile || !statSync(realFile, { throwIfNoEntry: false })?.isFile()) {
        return;
      }
      h = await asset(cache, Bun.file(realFile), fileHeaders(path, localAssetPrefix, "no-cache", preview), 200);
      if (prevCache.size < 256) prevCache.set(path, h);
    }
    return h(req);
  };
}

function dispatchDynamic(dynamic: Route[], req: Request, pathname: string, ci: ClientInfo) {
  const found = match(dynamic, pathname);
  if (!found) return undefined;
  const handle = found.route.methods[req.method === "HEAD" ? "GET" : req.method];
  return handle ? handle(req, found.params, undefined, ci) : methodNotAllowed(req, found.route.methods);
}

/** Prefetching an unknown URL gets an empty reply, so the browser asks again on click and then sees the real 404. */
const missing = <T>(req: Request, notFound: (req: Request) => T): T | Response =>
  isPrefetchRequest(req)
    ? new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })
    : notFound(req);

function createUnifiedDispatcher(
  config: ResolvedConfig,
  rules: CompiledRules,
  guard: StaticGuard,
  fixedMap: Map<string, FixedEntry>,
  dynamic: Route[],
  fallback: AssetHandler,
  tryPrev: (req: Request, path: string) => Promise<Response | undefined>,
  malformed: (path: string, req: Request, ci: ClientInfo) => Response | Promise<Response>,
  softRedir?: (res: Response, req: Request) => Response,
) {
  const healthUrl = config.basePath + assetPrefix + "health";
  return async function dispatchUnified(req: Request, ci: ClientInfo): Promise<Response> {
    const url = new URL(req.url);
    const reads = isReadMethod(req.method);
    if (url.pathname === healthUrl && reads) return healthRes(req.method);
    const prepared = await prepareRequest(req, url, config, rules, ci.host);
    if (prepared.kind === "miss") return reads ? fallback(req) : methodNotAllowed(req);
    if (prepared.kind === "response") return softRedir ? softRedir(prepared.response, req) : prepared.response;
    const { effectivePath, effectiveReq, effectiveUrl } = prepared;
    const finish = (r: Response) => (softRedir ? softRedir(prepared.finish(r), req) : prepared.finish(r));

    const needsDec = effectivePath.includes("%") || /[^\x00-\x7f]/.test(effectivePath);
    const decUnified = needsDec ? decodePathname(effectivePath) : null;
    if (effectivePath.includes("%") && !decUnified) return finish(await malformed(effectivePath, effectiveReq, ci));

    const normUnified = decUnified && !decUnified.hasSlash ? decUnified.normalized : effectivePath;
    const fixed =
      fixedMap.get(effectivePath) ?? (normUnified !== effectivePath ? fixedMap.get(normUnified) : undefined);
    if (fixed) {
      const handle = fixed.methods[req.method === "HEAD" ? "GET" : req.method];
      return finish(handle ? await handle(effectiveReq, ci) : methodNotAllowed(req, fixed.methods, fixed.allow));
    }
    const dyn = dynamic.length ? dispatchDynamic(dynamic, effectiveReq, effectivePath, ci) : undefined;
    if (dyn) return finish(await dyn);

    const canonMd = mdRedirectPath(effectivePath, (t) => fixedMap.has(t) || !!match(dynamic, t));
    if (canonMd) {
      return finish(
        await guard.run(canonMd, effectiveReq, () => redirectTo(config.basePath + canonMd + effectiveUrl.search), ci),
      );
    }
    const canSlash = (t: string, liveOnly = false) => {
      const post = req.method === "POST";
      const dt = /[%\x80-\uffff]/.test(t) ? decodePathname(t) : null;
      const tf = fixedMap.get(t) ?? (dt && !dt.hasSlash ? fixedMap.get(dt.normalized) : undefined);
      if (tf && (!liveOnly || tf.page) && (reads || (post && tf.methods.POST))) return true;
      const dh = reads || post ? match(dynamic, t) : null;
      return Boolean(dh && (!liveOnly || dh.route.page));
    };
    const slashTarget = slashRedirectPath(
      effectivePath,
      config,
      (t) => canSlash(t),
      (t) => canSlash(t, true),
    );
    if (slashTarget) {
      return finish(
        await guard.run(
          slashTarget,
          effectiveReq,
          () => redirectTo(config.basePath + slashTarget + effectiveUrl.search),
          ci,
        ),
      );
    }
    if (!reads) {
      const alt = slashRedirectPath(
        effectivePath,
        config,
        (t) => fixedMap.has(t),
        (t) => !!fixedMap.get(t)?.page,
      );
      const tf = alt && fixedMap.get(alt);
      return finish(tf ? methodNotAllowed(req, tf.methods, tf.allow) : methodNotAllowed(req));
    }
    const prev = await tryPrev(effectiveReq, effectivePath);
    if (prev) return finish(prev);
    return finish(await guard.run(effectivePath, effectiveReq, () => missing(effectiveReq, fallback), ci));
  };
}

function createHttpDispatcher(
  config: ResolvedConfig,
  rules: CompiledRules,
  origin: string | undefined,
  guard: StaticGuard,
  globalMw: boolean,
  fixedMap: Map<string, FixedEntry>,
  routes: Record<string, Record<string, RouteFn>>,
  allowedMethods: Record<string, string>,
  dynamic: Route[],
  fallback: AssetHandler,
  tryPrev: (req: Request, path: string) => Promise<Response | undefined>,
  prevDir: string | undefined,
  clientFor: (req: Request, rawReq: Request, srv?: Bun.Server<unknown>) => ClientInfo,
  useNativeRoutes: boolean,
  softRedir?: (res: Response, req: Request) => Response,
  internalPeerHeader?: string,
) {
  const malformed = (path: string, req: Request, ci: ClientInfo) =>
    isReadMethod(req.method)
      ? globalMw
        ? guard.run(path, req, () => fallback(req), ci)
        : fallback(req)
      : methodNotAllowed(req);
  const dispatchUnified = createUnifiedDispatcher(
    config,
    rules,
    guard,
    fixedMap,
    dynamic,
    fallback,
    tryPrev,
    malformed,
    softRedir,
  );
  // Bun's own router already answers these on sites small enough to use it.
  const servesOpenFiles = !useNativeRoutes && !rules.hasAny && !config.basePath;
  return function fetchHttp(rawReq: Request, s?: Bun.Server<unknown>): Response | Promise<Response> {
    if (internalPeerHeader) bindInternalPeer(rawReq, internalPeerHeader);
    if (s) setPeer(rawReq, s);
    const req = s || rawReq.headers.has("host") ? normalizeHostRequest(rawReq, origin) : rawReq;
    if (req instanceof Response) return req;
    if (req !== rawReq) setPeer(req, rawReq);
    if (servesOpenFiles && isReadMethod(req.method)) {
      // An exact match on an open file needs no URL parsing, client lookup or middleware.
      const file = fixedMap.get(pathnameOf(req.url));
      if (file?.open) return file.methods.GET!(req);
    }
    const ci = clientFor(req, rawReq, s);
    if (!useNativeRoutes) return dispatchUnified(req, ci);

    const u = new URL(req.url);
    const pathname = u.pathname;
    const verb = req.method === "HEAD" ? "GET" : req.method;
    if (pathname.includes("%")) {
      const dec = decodePathname(pathname);
      if (!dec) return malformed(pathname, req, ci);
      if (!dec.hasSlash) {
        const hit = fixedMap.get(dec.normalized);
        if (hit) {
          const handle = hit.methods[verb];
          return handle ? handle(req, ci) : methodNotAllowed(req, hit.methods, hit.allow);
        }
        if (
          (isReadMethod(req.method) || req.method === "POST") &&
          !dec.trailing &&
          fixedMap.has(dec.normalized + "/")
        ) {
          return guard.run(dec.normalized + "/", req, () => redirect(req), ci);
        }
      }
    }
    if (Object.hasOwn(routes, pathname)) {
      if (!routes[pathname][verb]) return methodNotAllowed(req, routes[pathname], allowedMethods[pathname]);
      return fallback(req);
    }
    if (dynamic.length) {
      const dyn = dispatchDynamic(dynamic, req, pathname, ci);
      if (dyn) return dyn;
      if (isReadMethod(req.method) || req.method === "POST") {
        const alt = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname + "/";
        const hit = alt && match(dynamic, alt);
        if (hit && (alt.endsWith("/") || hit.route.page))
          return guard.run(alt, req, () => redirectTo(alt + u.search), ci);
      }
    }
    if (isReadMethod(req.method)) {
      const canonMd = mdRedirectPath(pathname, (t) => Object.hasOwn(routes, t) || !!match(dynamic, t));
      if (canonMd) return guard.run(canonMd, req, () => redirectTo(canonMd + u.search), ci);
      if (prevDir && pathname.startsWith(config.localAssetPrefix)) {
        return tryPrev(req, pathname).then((prev) => prev ?? guard.run(pathname, req, () => fallback(req), ci));
      }
      return guard.run(pathname, req, () => missing(req, fallback), ci);
    }
    return methodNotAllowed(req);
  };
}

export interface AppHandlerOptions {
  root?: string;
  site?: Site;
  files?: Files;
  endpoints?: PreloadedEndpoint[];
  nativeRoutes?: boolean;
  onError?: (error: unknown, path: string) => void;
  /** Bind to a private Unix domain socket instead of a TCP host/port (used by hybrid Blood engine). */
  unix?: string;
  /** Internal trusted header carrying the real peer IP from a local reverse proxy on a private socket. */
  internalPeerHeader?: string;
  /** Internal byte budget for static asset raw+compressed store (defaults to 24 MiB). */
  staticCacheBytes?: number;
}

export async function createAppHandler(options: AppHandlerOptions) {
  const hooks = new Set<ShutdownHook>();
  const root = options.root ? resolve(options.root) : undefined;
  const rt = await runWithHookBucket(hooks, async () => {
    if (options.site) {
      return {
        ...resolveSiteRuntime(options.site, root),
        hasSiteEntry: true,
        srcDir: root ?? "",
        routesDir: undefined,
        onShutdown: options.site.onShutdown,
      };
    }
    if (!root) throw new Error("createAppHandler requires root or site");
    return loadStartConfig(root);
  });
  const {
    config,
    rules,
    hasSiteEntry,
    srcDir,
    routesDir,
    preview,
    origin,
    detector,
    middleware,
    mwMatches,
    realtime,
    images,
    observability,
    onShutdown: siteShutdown,
    navigation,
  } = rt;

  const navMod = navigation ? await import("../render/navigation") : undefined;
  const softRedir = navMod?.softNavRedirect;
  const slimStatic = navMod?.createSoftNavStatic(asset, uncached);
  const rtPath = realtime ? config.basePath + realtime.path : "";
  const files = options.files;
  const dir = root ? resolve(root, config.distDir) : undefined;
  const blob = (p: string): Blob | undefined => (files ? files.get(p) : dir ? Bun.file(dir + p) : undefined);
  const has = async (b?: Blob) => (b ? (files ? true : await (b as Bun.BunFile).exists()) : false);
  if (!(await has(blob("/index.html")))) throw new Error("Build the site first");

  const resolveClient = await loadClientResolver(config.trustProxy);
  const obs =
    root && (observability || hasObs(root))
      ? await (await import("../batteries/observability")).initObservability(
          root,
          observability,
          "prod",
          undefined,
          resolveClient,
        )
      : undefined;
  if (obs) {
    hooks.add(() => obs.shutdown(+Bun.env.SHUTDOWN_TIMEOUT_MS! >= 0 ? +Bun.env.SHUTDOWN_TIMEOUT_MS! : undefined));
  }
  const clientFor = (req: Request, rawReq: Request, srv?: Bun.Server<unknown>) => {
    const trustedPeer = internalPeerOf(rawReq) ?? internalPeerOf(req);
    return resolveClient(srv ? setPeer(req, srv) : req, trustedPeer ?? srv?.requestIP(rawReq)?.address);
  };
  const globalMw = Boolean(middleware && mwMatches?.("/"));
  const status = await loadStatusResponder(blob, !!files);
  const mf = blob(manifestPath);
  const hasLiveManifest = (await has(mf)) && (mf?.size ?? 0) > 0;
  let staticFwLen: Record<string, number> | undefined;
  if (middleware && hasLiveManifest && mf) {
    try {
      staticFwLen = (JSON.parse(await mf.text()) as { fwLen?: Record<string, number> }).fwLen;
    } catch {}
  }
  const guard = createStaticGuard(config, status, middleware, mwMatches, resolveClient, obs, softRedir, staticFwLen);

  // Only load route scanner/modules at startup when live pages (non-empty manifest) or endpoints exist.
  const needsServerRoutes =
    Boolean(options.site) ||
    (hasSiteEntry &&
      Boolean(root) &&
      (hasLiveManifest || scanEndpoints(root!, srcDir).length > 0 || hasFileRouteEndpoints(routesDir)));
  const allRoutes = options.site
    ? await serverRoutes(root ?? "/", files, false, { site: options.site, endpoints: options.endpoints }, obs)
    : needsServerRoutes && root
      ? await serverRoutes(root, files, false, undefined, obs)
      : [];

  const { allDisk, diskEntries } = scanDistEntries(files, dir, config.trailingSlash);
  const useNativeRoutes =
    options.nativeRoutes !== false &&
    !options.internalPeerHeader &&
    !rules.hasAny &&
    !config.basePath &&
    config.trailingSlash &&
    allRoutes.length + diskEntries.length <= 256;

  const routes: Record<string, Record<string, RouteFn>> = {};
  const allowedMethods: Record<string, string> = {};
  const fixedMap = new Map<string, FixedEntry>();

  if (images && !images.loader) {
    const { createImageRoute } = await import("../images/route");
    const handler = createImageRoute({ cacheDir: resolve(root ?? ".", ".bloodjet-cache/remote-images"), ...images });
    if (useNativeRoutes) {
      const guardedImg: RouteFn = (req, srv) => {
        const checked = acceptHostRequest(req, origin, srv);
        return checked instanceof Response ? checked : handler(checked);
      };
      routes["/_bloodjet/image"] = { GET: guardedImg, HEAD: guardedImg };
    } else {
      fixedMap.set("/_bloodjet/image", { methods: { GET: handler }, allow: "GET, HEAD" });
    }
  }

  const cache = files || !root ? uncached : httpCache(root);
  const page404 = blob("/404.html");
  const raw404 = (await has(page404)) ? await readRawAsset(page404!) : undefined;
  const serve404 = raw404
    ? lazyAsset(() =>
        asset(cache, raw404, { ...fileHeaders("/404.html", config.localAssetPrefix, "no-store"), Vary: "Accept" }, 404),
      )
    : undefined;
  const fallback = (req: Request) =>
    serve404 && acceptsErrorHtml(req.headers.get("accept"), status.authored404)
      ? serve404(req)
      : status(notFound, req)!;
  const dynamic = registerDynamicRoutes(
    allRoutes,
    useNativeRoutes,
    origin,
    guard,
    clientFor,
    () => fallback,
    routes,
    allowedMethods,
    fixedMap,
  );

  const prevDir =
    root && !files ? resolve(root, Bun.env.PREVIOUS_ASSETS_DIR || ".bloodjet-cache/prev-assets") : undefined;
  const tryPrev = createPrevAssetLookup(prevDir, config.localAssetPrefix, cache, preview);

  // Static assets never call app code unless middleware is installed.
  const userRoutes = middleware ? undefined : Object.values(routes);
  await registerStaticFiles(
    diskEntries,
    allDisk,
    fixedMap,
    routes,
    useNativeRoutes,
    dir,
    files,
    blob,
    cache,
    config,
    preview,
    origin,
    detector,
    guard,
    tryPrev,
    fallback,
    options.staticCacheBytes ?? STATIC_CACHE_BYTES,
    slimStatic,
  );
  if (useNativeRoutes && !routes[assetPrefix + "health"]) {
    routes[assetPrefix + "health"] = { GET: (req) => healthRes(req.method) };
  }

  const page500 = blob("/500.html");
  const html500 = (await has(page500)) ? await page500!.text() : undefined;
  const noRetry = html500?.replace(/<a data-retry href="">[^<]*<\/a>/, "");
  const serverError = (req?: Request) => statusResponse(500, req, req?.method === "GET" ? html500 : noRetry);

  const fetchHttp = createHttpDispatcher(
    config,
    rules,
    origin,
    guard,
    globalMw,
    fixedMap,
    routes,
    allowedMethods,
    dynamic,
    fallback,
    tryPrev,
    prevDir,
    clientFor,
    useNativeRoutes,
    softRedir,
    options.internalPeerHeader,
  );

  const onErr = (_error: unknown, req: Request) => serverError(req);
  if (obs) obs.mount(routes, fixedMap, allRoutes, useNativeRoutes, onErr, guard.hit);
  return {
    fetch: obs ? obs.wrap(fetchHttp, undefined, onErr) : fetchHttp,
    userRoutes: userRoutes ?? Object.values(routes),
    routes,
    useNativeRoutes,
    serverError,
    config,
    realtime,
    rtPath,
    origin,
    hooks,
    siteShutdown,
  };
}

export async function createFetch(root: string, files?: Files): Promise<(req: Request) => Promise<Response>> {
  const app = await createAppHandler({ root, files, nativeRoutes: false });
  return async (req: Request) => {
    try {
      return await app.fetch(req);
    } catch (e) {
      console.error(redactError(e));
      return app.serverError(req);
    }
  };
}

export async function start(
  root: string,
  port: number,
  reusePort = false,
  preloaded?: Omit<AppHandlerOptions, "root">,
): Promise<Bun.Server<unknown>> {
  const app = await createAppHandler(
    preloaded
      ? { ...preloaded, root: root || undefined, ...(preloaded.onError ? { nativeRoutes: false } : {}) }
      : { root },
  );
  const commonServe = {
    ...(app.useNativeRoutes ? { routes: app.routes } : {}),
    ...(app.config.maxRequestBodySize !== undefined ? { maxRequestBodySize: app.config.maxRequestBodySize } : {}),
    development: false,
    error(error: Error) {
      console.error(redactError(error));
      return app.serverError();
    },
  };
  const baseServe = preloaded?.unix
    ? { ...commonServe, unix: preloaded.unix }
    : { ...commonServe, hostname: Bun.env.HOST ?? "127.0.0.1", port, reusePort, idleTimeout: 60 };
  const { realtime, rtPath, origin } = app;
  // Bun's last-resort error hook has no request. Negotiate before losing the Accept header.
  function recover(error: unknown, req: Request) {
    if (preloaded?.onError) preloaded.onError(error, new URL(req.url).pathname);
    else console.error(redactError(error));
    return app.serverError(req);
  }
  function guarded<R extends Request>(fn: (req: R, srv?: Bun.Server<unknown>) => Response | Promise<Response>) {
    return (req: R, srv?: Bun.Server<unknown>) => {
      try {
        const result = fn(req, srv);
        return result instanceof Promise ? result.catch((error) => recover(error, req)) : result;
      } catch (error) {
        return recover(error, req);
      }
    };
  }
  if (app.useNativeRoutes) {
    for (const methods of app.userRoutes) {
      for (const method in methods) methods[method] = guarded(methods[method]);
    }
  }
  const callFetch = guarded(app.fetch);
  const server: Bun.Server<unknown> = realtime
    ? Bun.serve({
        ...baseServe,
        websocket: realtime.websocket,
        fetch(rawReq, srv) {
          const req = acceptHostRequest(rawReq, origin, srv);
          if (req instanceof Response) return req;
          if (pathnameOf(req.url) === rtPath) return realtime.handle(req, srv);
          return callFetch(req, srv);
        },
      })
    : Bun.serve({ ...baseServe, fetch: callFetch });
  if (realtime) realtime.attach(server);
  attachShutdown(server, {
    hooks: app.hooks,
    siteHook: app.siteShutdown,
    beforeStop: realtime ? () => realtime.detach?.(server) : undefined,
  });
  return server;
}
