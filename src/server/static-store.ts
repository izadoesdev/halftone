import { lstatSync, statSync } from "node:fs";
import { type CspHashes, errorOutputs, type Files, mapPool, mdPagePath } from "../core/constants";
import { realPath } from "../core/local-file";
import { type ClientInfo, getRequestScope, markPublicResponse } from "../core/request-scope";
import { asset, fileHeaders, type RawAsset, readRawAsset } from "../http/delivery";
import { mdHeaders } from "../render/head";
import { htmlLinkHeader, toMarkdownPath, wantsMarkdown } from "../routing/negotiate";
import { outputToPath } from "../routing/route-match";
import type { ResolvedConfig } from "../routing/rules";
import type { SiteRuntime } from "../site/load";
import { markRenderedPage, OTHER_FORM_CACHING } from "../core/page-mark";
import { dirname, join, resolve, slash } from "../core/paths";
import { finish, stampPrebakedPublic, validatePrebakedPublic } from "./finish";
import type { Route } from "./live";
import type { RequestContext } from "./request-context";
import { admitFile, admitNative, redirect, wirePath } from "./request-guard";

export type RouteFn = (req: Bun.BunRequest, s?: Bun.Server<unknown>) => Response | Promise<Response>;
export type FixedMethod = (
  req: Request,
  cur?: RequestContext,
  ci?: ClientInfo,
  srv?: Bun.Server<unknown>,
  rawReq?: Request,
) => Response | Promise<Response>;
export type FixedEntry = {
  methods: Record<string, FixedMethod>;
  allow?: string;
  page?: boolean;
  runsForms?: boolean;
  /** For the Markdown of a page: the path of that page. */
  markdownOf?: string;
  open?: boolean;
  live?: boolean;
  fastHit?: (req: Request) => Response | null;
};
export type DiskEntry = { name: string; path: string; page: boolean; size: number; mtimeNs: bigint; ino: bigint };
export type AssetHandler = (req: Request) => Response | Promise<Response>;
/** A file of an earlier build, for a page that was open before a deploy. Undefined for an address that can't be one. */
export type PreviousAssets = (req: Request, path: string) => Promise<Response | undefined> | undefined;
/** A file, for the pipeline and for a route that Bun finds by itself. */
type StaticFile = {
  /** With the marks that `finish` reads. */
  serve: AssetHandler;
  /** Through `finish` already. A file nearly always has every header it needs, and then nothing is marked or looked for. */
  serveFinished: AssetHandler;
};
type FindFile = (req: Request) => StaticFile | Promise<StaticFile | null>;
type StaticSlot<T> = { raw?: RawAsset; ready?: T; pending?: Promise<T | null>; bytes: number };

const utf8 = new TextDecoder();
export const STATIC_CACHE_BYTES = 24 * 1024 * 1024;
const ENTRY_OVERHEAD = 4096;

const markStaticAsset = (r: Response): Response =>
  r.status === 200 || r.status === 206 || r.status === 304 ? markPublicResponse(r) : r;

const marked =
  (mark: (res: Response) => Response) =>
  (serve: AssetHandler): AssetHandler =>
  (req) => {
    const res = serve(req);
    return res instanceof Promise ? res.then(mark) : mark(res);
  };
const publicAsset = marked(markStaticAsset);
/** Serves a file the build rendered, not one from public/. */
export const renderedAsset = marked(markRenderedPage);

const finishFor = (req: Request, res: Response): Response => finish(res, { headOnly: req.method === "HEAD" });
const fileOf = (serve: AssetHandler): StaticFile => ({
  serve,
  serveFinished: (req) => {
    const res = serve(req);
    return res instanceof Promise ? res.then((late) => finishFor(req, late)) : finishFor(req, res);
  },
});

export function lazyAsset(load: () => Promise<AssetHandler>): AssetHandler {
  let ready: AssetHandler | undefined;
  let pending: Promise<AssetHandler> | undefined;
  return (req) => {
    if (ready) return ready(req);
    return (pending ??= load().then(
      (fn) => ((ready = fn), (pending = undefined), fn),
      (err) => ((pending = undefined), Promise.reject(err)),
    )).then((fn) => fn(req));
  };
}

/** Reads built files from memory (dev, binary, Vercel) or from dist/. A file that is not there reads as undefined. */
export const distReader =
  (files: Files | undefined, distDir: string | undefined) =>
  async (path: string): Promise<Blob | undefined> => {
    if (files) return files.get(path);
    const file = distDir ? Bun.file(distDir + path) : undefined;
    return (await file?.exists()) ? file : undefined;
  };

const tryRealpath = (p: string): string | null => {
  try {
    return realPath(p);
  } catch {
    return null;
  }
};
const confinedRealpath = (target: string, realRoot: string): string | null => {
  const real = tryRealpath(target);
  return real && (real === realRoot || real.startsWith(realRoot + "/")) ? real : null;
};

/** Finds each file the build listed. dist/ itself is never searched, so a file added there later stays private. */
export function openPublicFiles(
  files: Files | undefined,
  distDir: string | undefined,
  trailingSlash: boolean,
  publicFiles: readonly string[],
) {
  const allDisk = new Set<string>();
  const diskEntries: DiskEntry[] = [];
  const realRoot = !files && distDir ? tryRealpath(distDir) : null;
  const confinedFolders = new Map<string, boolean>();
  const isConfined = (path: string) => {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return confinedRealpath(path, realRoot!) !== null;
    const folder = dirname(path);
    let confined = confinedFolders.get(folder);
    if (confined === undefined) {
      confined = confinedRealpath(folder, realRoot!) !== null;
      confinedFolders.set(folder, confined);
    }
    return confined;
  };
  const stat = (key: string) => {
    if (files) {
      const file = files.get(key);
      return file && { size: file.size, mtimeNs: 0n, ino: 0n };
    }
    const path = distDir + key;
    if (!realRoot || !isConfined(path)) return undefined;
    const found = statSync(path, { bigint: true, throwIfNoEntry: false });
    return found?.isFile() ? { size: Number(found.size), mtimeNs: found.mtimeNs, ino: found.ino } : undefined;
  };
  for (const key of publicFiles) {
    const info = stat(key);
    if (!info) continue;
    allDisk.add(key);
    if (errorOutputs.has(key)) continue;
    const page = key.endsWith("/index.html");
    diskEntries.push({ ...info, name: key.slice(1), path: page ? outputToPath(key, trailingSlash) : key, page });
  }
  return { allDisk, diskEntries };
}

/** The page a built Markdown file belongs to. A file from `public/` belongs to none. */
export function findMarkdownPage(file: string, trailingSlash: boolean, built: { has(file: string): boolean }) {
  if (!file.endsWith(".md")) return undefined;
  const pagePath = mdPagePath(file, trailingSlash);
  return built.has(pagePath.replace(/\/?$/, "/index.html")) ? pagePath : undefined;
}

export function indexRoutes(allRoutes: Route[], fixedMap: Map<string, FixedEntry>): Route[] {
  const dynamic: Route[] = [];
  for (const route of allRoutes) {
    const { path, methods, allow } = route;
    if (path.includes("*") || path.includes("?") || path.includes(":")) {
      dynamic.push(route);
      continue;
    }
    const wrapped: Record<string, FixedMethod> = {};
    for (const [m, handle] of Object.entries(methods)) {
      wrapped[m] = (req, cur, ci, srv, rawReq) => handle(req, undefined, cur, ci, srv, rawReq);
    }
    fixedMap.set(path, {
      methods: wrapped,
      allow,
      page: route.page,
      runsForms: route.runsForms,
      markdownOf: route.markdownOf,
      live: true,
      ...(route.fastHit ? { fastHit: route.fastHit } : {}),
    });
  }
  return dynamic;
}

function createStaticStore(
  maxBytes: number,
  dir: string | undefined,
  files: Files | undefined,
  cache: Parameters<typeof asset>[0],
  localAssetPrefix: string,
  tryPrev: PreviousAssets,
  fallback: AssetHandler,
  hasRules: boolean,
) {
  const lru = new Map<StaticSlot<unknown>, number>();
  let used = 0;
  let evicting = false;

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
    const realFile = realDist ? confinedRealpath(`${dir}/${entry.name}`, realDist) : null;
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
  const buildAsset = async (raw: RawAsset, hdrs: Record<string, string>, isRendered = false) => {
    const rawHandler = await asset(cache, raw, hdrs, 200, hasRules);
    const verifiedPublic = validatePrebakedPublic(markStaticAsset(rawHandler(new Request("http://localhost/"))));
    const isReady = ({ status }: Response) => verifiedPublic && (status === 200 || status === 304);
    const mark = (res: Response) => {
      if (isRendered) markRenderedPage(res);
      return isReady(res) ? stampPrebakedPublic(res) : markStaticAsset(res);
    };
    const file = {
      serve: (req: Request) => mark(rawHandler(req)),
      serveFinished: (req: Request) => {
        const res = rawHandler(req);
        return isReady(res) && req.method === "GET" ? res : finishFor(req, mark(res));
      },
    };
    return { file, bytes: rawHandler.heldBytes + ENTRY_OVERHEAD };
  };
  /** What `find` gives, or the page for an unknown address when the file is gone. */
  const open = (entry: DiskEntry, find: FindFile): StaticFile => {
    const missing = fileOf(async (req) => (await tryPrev(req, entry.path)) ?? fallback(req));
    const answer =
      (way: keyof StaticFile): AssetHandler =>
      (req) => {
        const file = find(req);
        return file instanceof Promise ? file.then((found) => (found ?? missing)[way](req)) : file[way](req);
      };
    return { serve: answer("serve"), serveFinished: answer("serveFinished") };
  };
  const access = <T>(
    entry: DiskEntry,
    slot: StaticSlot<T>,
    build: (raw: RawAsset) => Promise<{ value: T; bytes: number }>,
  ) => {
    return (): T | Promise<T | null> => {
      if (slot.ready !== undefined) {
        if (evicting) {
          lru.delete(slot);
          lru.set(slot, slot.bytes);
        }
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
  return { put, readDisk, buildAsset, open, access };
}

export async function registerStaticFiles(
  diskEntries: DiskEntry[],
  allDisk: Set<string>,
  fixedMap: Map<string, FixedEntry>,
  routes: Record<string, Record<string, RouteFn>>,
  useNativeRoutes: boolean,
  hasRules: boolean,
  dir: string | undefined,
  files: Files | undefined,
  cache: Parameters<typeof asset>[0],
  config: ResolvedConfig,
  preview: boolean,
  origin: string | undefined,
  buildId: string | false | undefined,
  detector: SiteRuntime["detector"],
  staticCspHashes: Readonly<Record<string, CspHashes>> | undefined,
  tryPrev: PreviousAssets,
  fallback: AssetHandler,
  maxStaticBytes: number,
  publicHtml: ReadonlySet<string>,
  slimStatic?: (
    path: string,
    file: Blob,
    headers: Record<string, string>,
    full: (req: Request) => Response,
  ) => AssetHandler,
) {
  const store = createStaticStore(
    maxStaticBytes,
    dir,
    files,
    cache,
    config.localAssetPrefix,
    tryPrev,
    fallback,
    hasRules,
  );
  const setGet = (path: string, file: StaticFile, about?: Pick<FixedEntry, "page" | "markdownOf">) => {
    fixedMap.set(path, { methods: { GET: (req) => file.serve(req) }, open: !hasRules, ...about });
    if (!useNativeRoutes) return;
    const admitThis = admitFile(wirePath(path), origin, buildId);
    routes[wirePath(path)] = {
      GET: (rawReq) => {
        const a = admitThis(rawReq);
        return a.ok ? file.serveFinished(a.req) : finishFor(rawReq, a.response);
      },
    };
  };
  const pending = diskEntries.filter(
    ({ path, page }) =>
      !fixedMap.has(path) && !(page && path !== "/" && path.endsWith("/") && fixedMap.get(path.slice(0, -1))?.page),
  );
  const llmsPath = allDisk.has("/llms.txt") ? "/llms.txt" : undefined;
  const varyToken = detector ? "Accept, User-Agent" : "Accept";
  const negMd = new Map<string, FindFile>();
  const ogPrefix = config.localAssetPrefix + "og-";
  const prewarm: { entry: DiskEntry; slot: StaticSlot<unknown>; tier: number }[] = [];

  for (const entry of pending) {
    if (!entry.name.endsWith(".md")) continue;
    const { name, path } = entry;
    const slot: StaticSlot<{ exp: StaticFile; neg: StaticFile }> = { bytes: 0 };
    prewarm.push({ entry, slot, tier: 1 });
    const getPair = store.access(entry, slot, async (raw) => {
      const ofText = await mdHeaders(mdPagePath(path, config.trailingSlash), utf8.decode(raw.bytes), {
        config,
        origin,
        vary: varyToken,
        llmsPath,
        preview,
        explicit: false,
      });
      const headersWith = (caching: string) => ({
        ...fileHeaders("/" + name, config.localAssetPrefix, caching, preview),
        ...ofText,
      });
      const robots = preview ? "noindex, nofollow" : "noindex";
      const [exp, neg] = await Promise.all([
        store.buildAsset(raw, { ...headersWith("no-cache"), "X-Robots-Tag": robots }),
        store.buildAsset(raw, headersWith(OTHER_FORM_CACHING)),
      ]);
      return { value: { exp: exp.file, neg: neg.file }, bytes: exp.bytes + neg.bytes };
    });
    const pick =
      (kind: "exp" | "neg"): FindFile =>
      () => {
        const pair = getPair();
        return pair instanceof Promise ? pair.then((read) => read && read[kind]) : pair[kind];
      };
    negMd.set(path, pick("neg"));
    setGet(path, store.open(entry, pick("exp")), { markdownOf: findMarkdownPage(path, config.trailingSlash, allDisk) });
  }
  for (const entry of pending) {
    if (entry.name.endsWith(".md")) continue;
    const { name, path, page } = entry;
    const twin = page ? toMarkdownPath(path) : undefined;
    const paired = twin ? negMd.get(twin) : undefined;
    const slot: StaticSlot<StaticFile> = { bytes: 0 };
    prewarm.push({ entry, slot, tier: path.startsWith(ogPrefix) ? 2 : 0 });
    const isRendered = page && !publicHtml.has("/" + name);
    const useSlim = Boolean(slimStatic && isRendered);
    const pageCspHashes = staticCspHashes?.["/" + name];
    const getPage = store.access(entry, slot, async (raw) => {
      const headersWith = (caching: string) => ({
        ...fileHeaders("/" + name, config.localAssetPrefix, caching, preview, isRendered),
        ...(paired && twin ? { Vary: varyToken, Link: htmlLinkHeader(twin, config.basePath, llmsPath) } : {}),
      });
      const { file, bytes } = await store.buildAsset(raw, headersWith("no-cache"), isRendered);
      if (!useSlim) return { value: file, bytes };
      const html = new Blob([raw.bytes], { type: raw.type });
      const slim = slimStatic!(path, html, headersWith(OTHER_FORM_CACHING), file.serve);
      return { value: fileOf(renderedAsset(publicAsset(slim))), bytes: bytes + raw.bytes.byteLength };
    });
    const file = store.open(entry, (req) => {
      if (paired && wantsMarkdown(req, detector)) return paired(req);
      if (pageCspHashes) {
        const scope = getRequestScope();
        if (scope) scope.staticCspHashes = pageCspHashes;
      }
      return getPage();
    });
    setGet(path, file, { page });
    // With `Site.navigation` an open page follows this redirect itself, and for that it needs the answer of the pipeline.
    if (useNativeRoutes && !slimStatic && page && path !== "/") {
      routes[wirePath(path).slice(0, -1)] = {
        GET: (rawReq) => {
          const a = admitNative(rawReq, origin, buildId);
          return finishFor(rawReq, a.ok ? redirect(a.req) : a.response);
        },
      };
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
    const raw = await store.readDisk(entry);
    if (raw) store.put(slot, raw.bytes.byteLength + ENTRY_OVERHEAD, raw);
  });
}

export function createPrevAssetLookup(
  prevDir: string | undefined,
  localAssetPrefix: string,
  cache: Parameters<typeof asset>[0],
  preview: boolean,
) {
  const prevCache = new Map<string, (req: Request) => Response>();
  const existingKeys = new Set<string>();
  let realPrev = prevDir ? tryRealpath(prevDir) : null;
  if (realPrev) {
    try {
      for (const raw of new Bun.Glob("**/*").scanSync({ cwd: realPrev, onlyFiles: true, dot: true })) {
        const rel = slash(raw);
        if (confinedRealpath(resolve(realPrev, rel), realPrev)) existingKeys.add(`/${rel}`);
      }
    } catch {}
  }
  const find = async (req: Request, path: string) => {
    // A deploy can make the folder while this server runs.
    if (!realPrev && prevDir) realPrev = tryRealpath(prevDir);
    if (!realPrev) return;
    const file = !/[\\\0]|\.\./.test(path) ? join(realPrev, path) : "";
    let h = prevCache.get(path);
    if (!h) {
      const realFile = file ? confinedRealpath(file, realPrev) : null;
      if (!realFile || !statSync(realFile, { throwIfNoEntry: false })?.isFile()) return;
      const rawH = await asset(
        cache,
        Bun.file(realFile),
        fileHeaders(path, localAssetPrefix, "no-cache", preview),
        200,
      );
      h = (r) => markStaticAsset(rawH(r));
      if (prevCache.size < 256) prevCache.set(path, h);
    }
    return h(req);
  };
  // Nearly every address that nobody knows is another one, and its answer waits for nothing.
  const lookup: PreviousAssets = (req, path) => (path.startsWith(localAssetPrefix) ? find(req, path) : undefined);
  return { lookup, existingKeys };
}
