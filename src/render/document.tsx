/** @jsxImportSource preact */
import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { options, type ComponentChildren } from "preact";
(options as { errorBoundaries?: boolean }).errorBoundaries = true;
import { hash } from "../core/cache";
import {
  errorOutputs,
  type Client,
  type Manifest,
  type NavBuild,
  type OptimizedAsset,
  type RenderCache,
  type Route,
} from "../core/constants";
import {
  Deferred,
  formatLateAssets,
  IdScope,
  Islands,
  islandRegistry,
  noAssets,
  pageSources,
  PersonalCtx,
  propsTag,
  redactError,
  reorderPropsBag,
  type DeferError,
  type LatePart,
  type Mode,
  type PersonalLoad,
  type PersonalSlot,
} from "../core/internal";
import { runSharedRender } from "../core/request-scope";
import type { Parts } from "../http/delivery";
import { probeImageFile, type ImageLayout } from "../images/images";
import type { Layout, Page, Site, View } from "../index";
import { filename } from "../routing/route-match";
import { resolveConfig, type MiddlewareMatcher, type ResolvedConfig } from "../routing/rules";
import { isPreviewDeployment, pickDefaultSocialImage, type ResolvedMetadata, type SocialImage } from "../seo/seo";
import {
  bodyOpenTag,
  deferredTail,
  headTags,
  islandKey,
  pageLayouts,
  prefetchLinks,
  renderPageSeo,
  renderVNode,
  resolvePageMeta,
  stampTags,
  swap,
  wrapLayouts,
} from "./head";
import { afterRender, ensureHookGuard } from "./hook-guard";
import type { Live } from "./live-prep";
import type { PersonalRenderer } from "./personal";
export type { PersonalRenderer };

export type DocumentBuild = {
  links: (
    clients: Client[],
    page: Page,
    hasPersonal?: boolean,
    layouts?: Layout[],
    bodyHtml?: string,
  ) => Promise<Partial<Route> & { urls: string[]; dev?: string[] }>;
  optimize: (
    src: string,
    width: number | undefined,
    extra: string,
    picture: boolean,
    layout?: ImageLayout,
    blur?: boolean,
  ) => Promise<OptimizedAsset>;
  before?: RenderCache;
  next?: RenderCache;
  changed?: ReadonlySet<string>;
  publicPaths?: Set<string>;
  publicFile?: (path: string) => Blob | undefined;
  config?: ResolvedConfig;
  scanCache?: Map<string, string[]>;
  og?: { attach: (p: Page, m: ResolvedMetadata, s: boolean, o: string) => Promise<void> };
  nav?: NavBuild;
  mwMatches?: MiddlewareMatcher | null;
  endpointPaths?: readonly string[];
  discoveredPaths?: readonly string[];
  prefetchRules?: string;
  checkDocTags?: (bodyHtml: string, pagePath: string) => void;
};

export type DocumentResult = {
  html?: string;
  parts?: Parts;
  personal?: PersonalRenderer;
  blob?: Blob;
  inlineBytes?: number;
  urls?: string[];
};

type DeferJob = { owner: number; html: Promise<LatePart> };
type HookState = { violation: Error | null };
const hasLocalRefs = (s: string) => s.includes("./") || s.includes("data-remote");

function createIslandScopes(
  root: string,
  liveKeys: Map<string, string> | undefined,
  route: Route,
  manifest: Manifest,
  clients: Client[],
  isBuild: boolean,
  hookState: HookState,
) {
  const extraUrls: string[] = [];
  const extraEntries = new Set<string>();
  const emittedUrls = new Set<string>(route.urls);

  function registerId(
    path: string,
    mode: Mode,
    typed?: boolean,
    ref?: unknown,
    name?: string,
    suffix = "",
    targetUrls = extraUrls,
    seenUrls = emittedUrls,
    entrySet = extraEntries,
  ): number | string {
    const key = islandKey(root, liveKeys, path, mode, suffix);
    const id = route.clients.indexOf(key);
    if (id !== -1) {
      if (typed && clients[id]) clients[id].typed = true;
      return id;
    }
    if (!isBuild) {
      const autoUrls = manifest.islands?.[key];
      if (autoUrls) {
        const entryUrl = autoUrls.find((u) => u.endsWith(".js"));
        if (entryUrl) entrySet.add(entryUrl);
        for (const url of autoUrls) {
          if (seenUrls.has(url) || targetUrls.includes(url)) continue;
          targetUrls.push(url);
          // A late part's files count as sent only once written, so a failed or slow part can't hold back another's.
          if (targetUrls === extraUrls) seenUrls.add(url);
        }
        return key;
      }
      throw new Error(`Island ${path} was not imported at build time; import it statically so Bloodjet bundles it.`);
    }
    clients.push({ path, mode, typed, ref, name });
    return route.clients.push(key) - 1;
  }

  function createScope(
    scope: string,
    shared?: { bagId: string; propsBag: string[] },
    targetUrls: string[] = extraUrls,
    seenUrls: Set<string> = emittedUrls,
    entrySet: Set<string> = extraEntries,
  ) {
    const counts = new Map<number | string, number>();
    const propsBag = shared ? shared.propsBag : [];
    const bagId = shared ? shared.bagId : scope;
    const rawRegister = (
      path: string,
      mode: Mode,
      typed?: boolean,
      ref?: unknown,
      name?: string,
      suffix = "",
      propsJson = "{}",
      asyncScope?: string,
    ): [number | string, [string, number], number, string] => {
      const id = registerId(path, mode, typed, ref, name, suffix, targetUrls, seenUrls, entrySet);
      const maskPrefix = asyncScope ?? `${scope}I${id}-${counts.get(id) ?? 0}`;
      if (!asyncScope) counts.set(id, (counts.get(id) ?? 0) + 1);
      const propIdx = mode === "enhance" ? -1 : propsBag.push(propsJson) - 1;
      return [id, [maskPrefix, 0], propIdx, bagId];
    };
    const register = Object.assign(rawRegister, { __bjGuard: hookState });
    const takeAssets = (nonce?: string) => {
      const urls = targetUrls.filter((url) => !seenUrls.has(url));
      for (const url of urls) seenUrls.add(url);
      return formatLateAssets(urls, entrySet, nonce);
    };
    return { register, propsBag, takeAssets };
  }

  return { registerId, createScope, rootScope: createScope(""), extraUrls, extraEntries, emittedUrls };
}

function createDeferRunner(
  page: Page,
  live: Live | undefined,
  isBuild: boolean,
  signal: AbortSignal,
  jobs: DeferJob[],
  hookState: HookState,
  scopes: ReturnType<typeof createIslandScopes>,
) {
  const streams = !!live?.stream;
  const { createScope, extraUrls, emittedUrls, extraEntries, rootScope } = scopes;
  function deferTo(owner: number) {
    return Object.assign(
      (
        load: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>,
        error: DeferError | undefined,
        context: object,
      ) => {
        const id = jobs.length;
        const renderPart = async (body: ComponentChildren): Promise<LatePart> => {
          const chunkUrls: string[] = [];
          const scope = streams
            ? createScope("D" + id, undefined, chunkUrls, emittedUrls, extraEntries)
            : createScope("D" + id, { bagId: "", propsBag: rootScope.propsBag }, extraUrls, emittedUrls, extraEntries);
          const rendered = renderVNode(
            <Islands.Provider value={scope.register}>
              <Deferred.Provider value={deferTo(id)}>
                <IdScope prefix={"D" + id}>{body}</IdScope>
              </Deferred.Provider>
            </Islands.Provider>,
            context,
          );
          const partWasAsync = typeof rendered !== "string";
          let html = partWasAsync ? await rendered : rendered;
          afterRender(page, html, hookState.violation, Boolean(isBuild || live?.dev));
          if (streams) {
            if (partWasAsync) html = reorderPropsBag(html, "D" + id, scope.propsBag);
            return { html: html + propsTag("D" + id, scope.propsBag), assets: () => scope.takeAssets(live?.nonce) };
          }
          return { html, assets: noAssets };
        };
        const html = (async () =>
          renderPart(await (live?.runDefer ? live.runDefer(() => load(signal)) : load(signal))))().catch(
          async (cause) => {
            live?.onDeferError?.(cause);
            if (!streams && error === undefined) throw cause;
            console.error(redactError(cause));
            try {
              const err = cause instanceof Error ? cause : new Error(String(cause));
              return await renderPart(typeof error === "function" ? error(err) : (error ?? null));
            } catch (fallbackCause) {
              console.error(fallbackCause);
              return { html: "", assets: noAssets };
            }
          },
        );
        // The page itself can fail first.
        html.catch(() => {});
        jobs.push({ owner, html });
        return id;
      },
      { streams },
    );
  }
  return deferTo;
}

function remapAsyncIslands(bodyHtml: string, clients: Client[], routeClients: string[]): string {
  const idMap = new Map<number, number>();
  const remap = (rawId: string) => {
    const oldId = Number(rawId);
    let newId = idMap.get(oldId);
    if (newId === undefined) idMap.set(oldId, (newId = idMap.size));
    return newId;
  };
  const updated = bodyHtml.replace(
    /<!--\$i:(\d+):(\d+):([^:>]*):([^>]*)-->|data-e="(\d+)"/g,
    (_full, rawId, idx, scope, bag, enhId) =>
      enhId !== undefined ? `data-e="${remap(enhId)}"` : `<!--$i:${remap(rawId)}:${idx}:${scope}:${bag}-->`,
  );
  if (idMap.size > 0) {
    for (let i = 0; i < clients.length; i++) if (!idMap.has(i)) idMap.set(i, idMap.size);
    const nextClients = new Array<Client>(clients.length);
    const nextKeys = new Array<string>(routeClients.length);
    for (const [oldId, newId] of idMap) {
      nextClients[newId] = clients[oldId];
      nextKeys[newId] = routeClients[oldId];
    }
    clients.splice(0, clients.length, ...nextClients);
    routeClients.splice(0, routeClients.length, ...nextKeys);
  }
  return updated;
}

async function pickPageSocialImage(
  root: string,
  page: Page,
  manifest: Manifest,
  build: DocumentBuild | undefined,
  config: ResolvedConfig,
  resolvedMeta: ResolvedMetadata,
  isErrorPage: boolean,
  bodyHtml: string,
): Promise<SocialImage | undefined> {
  if (isErrorPage || resolvedMeta.openGraph === false || resolvedMeta.openGraph.images !== undefined) return undefined;
  if (!build || (page.render && page.path !== "/")) return manifest.socialImage;
  const realRoot = realpathSync.native(root);
  const basePath = config.basePath;
  const picked = await pickDefaultSocialImage(bodyHtml, async (clean, ext, raw) => {
    if (clean.startsWith("./")) {
      for (const base of [realRoot, resolve(realRoot, "src")]) {
        const candidate = resolve(base, clean);
        if (!existsSync(candidate)) continue;
        const full = realpathSync.native(candidate);
        const dims = full.startsWith(realRoot + sep) ? await probeImageFile(full, ext) : undefined;
        if (dims && dims.format !== "svg") return { url: raw, ...dims };
      }
      return;
    }
    const pub = build.publicFile?.(basePath && clean.startsWith(basePath + "/") ? clean.slice(basePath.length) : clean);
    const dims = pub && (await probeImageFile(pub, ext));
    if (dims && dims.format !== "svg") {
      return { url: basePath && !clean.startsWith(basePath + "/") ? basePath + clean : clean, ...dims };
    }
  });
  if (picked && page.path === "/") {
    manifest.socialImage =
      picked.url[0] === "."
        ? { ...picked, url: (await build.optimize(picked.url, undefined, "", false)).asset.src }
        : picked;
  }
  return picked ?? (page.path === "/" ? undefined : manifest.socialImage);
}

async function buildHeadAndMeta(
  root: string,
  site: Site,
  page: Page,
  output: string,
  layouts: Layout[],
  config: ResolvedConfig,
  manifest: Manifest,
  build: DocumentBuild | undefined,
  live: Live | undefined,
  bodyHtml: string,
): Promise<{ headBase: string; bodyTag: string }> {
  const prep = live?.prepared;
  const view: View = live ? live.view : { ...page, body: page.body ?? null };
  const path = live?.path ?? page.path;
  const renderHead = (cached: string | null | undefined, node: ComponentChildren) =>
    cached ?? (node == null ? "" : renderVNode(<>{node}</>));
  const [siteHeadHtml, pageHeadHtml] = await Promise.all([
    renderHead(prep?.siteHeadHtml, site.head),
    renderHead(view.head === undefined ? prep?.pageHeadHtml : undefined, view.head ?? page.head),
  ]);
  const resolvedMeta = resolvePageMeta(
    site,
    page,
    config,
    layouts,
    live ? live.view.meta : undefined,
    prep?.siteManifestPath,
    prep?.feedAlternates,
  );
  const isErrorPage = prep ? prep.errorPage : errorOutputs.has(output);
  const preview = prep ? prep.preview : isPreviewDeployment(site);
  if (build?.og) await build.og.attach(page, resolvedMeta, isErrorPage || preview, output);
  else if (live && page.og !== false && (page.og || site.og)) {
    await (await import("./og")).attachLiveOg(site, page, resolvedMeta, config, isErrorPage || preview, {
      path,
      params: live.params ?? live.visitor?.context.params,
      dev: live.dev,
      viewMeta: live.view.meta,
    });
  }
  const socialImage = await pickPageSocialImage(
    root,
    page,
    manifest,
    build,
    config,
    resolvedMeta,
    isErrorPage,
    bodyHtml,
  );
  return {
    headBase:
      renderPageSeo(site, page, path, resolvedMeta, config, isErrorPage, preview, socialImage) +
      siteHeadHtml +
      pageHeadHtml,
    bodyTag: bodyOpenTag(site.bodyAttrs, page.bodyAttrs, live ? view.bodyAttrs : undefined),
  };
}

function computeRenderSignature(
  html: string,
  route: Route,
  site: Site,
  config: ResolvedConfig,
  build: DocumentBuild | undefined,
): { contentSig: string; signature: string } {
  if (!build?.next) return { contentSig: "", signature: "" };
  const contentSig = Bun.hash(html).toString(36);
  const signature = Bun.hash(
    contentSig +
      JSON.stringify([
        route.urls,
        route.darkHead,
        route.fontHead,
        route.inlineCss,
        site.prefetch,
        site.prefetch !== false
          ? (build.prefetchRules ?? prefetchLinks(site, config, build.endpointPaths, build.discoveredPaths))
          : "",
        site.viewTransitions,
        site.navigation,
        build.nav?.navUrl,
        config.basePath,
        config.trailingSlash,
      ]),
  ).toString(36);
  return { contentSig, signature };
}

async function rewriteLocalAsset(
  el: HTMLRewriterTypes.Element,
  page: Page,
  site: Site,
  manifest: Manifest,
  build: DocumentBuild | undefined,
  refs: Map<string, OptimizedAsset>,
  extraTags: string[],
) {
  const attr = el.tagName === "img" ? "src" : el.tagName === "meta" ? "content" : "href";
  const src = el.getAttribute(attr)!;
  if (src.startsWith("./public/")) build?.publicPaths?.delete(src.slice(8));
  if (el.hasAttribute("srcset")) {
    throw new Error(`Remove srcset from ${src}. Bloodjet generates it from width and sizes.`);
  }
  const hint = el.tagName === "link" && el.getAttribute("as") === "image";
  const width = hint || attr === "src" ? Number(el.getAttribute(hint ? "data-width" : "width")) : undefined;
  const extra = el.getAttribute("data-widths") ?? "";
  const picture = el.hasAttribute("data-avif");
  const layout = (el.getAttribute("data-layout") ?? undefined) as ImageLayout | undefined;
  const blur = el.getAttribute("data-placeholder") === "blur";
  for (const a of ["data-widths", "data-avif", "data-layout", "data-placeholder", "data-quality"])
    el.removeAttribute(a);

  const key = hash(`${src}:${width}:${extra}:${picture}:${layout ?? ""}:${blur}`);
  let optimized: OptimizedAsset | undefined;
  try {
    optimized = build && (await build.optimize(src, width, extra, picture, layout, blur));
  } catch (err) {
    throw new Error(
      `Page ${page.path}: failed to load local asset "${src}" (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (optimized && build?.next) refs.set(key, optimized);
  const asset = optimized?.asset ?? manifest.assets[key];
  if (!asset) throw new Error("Include local images and downloads in the static page body");
  if (page.render && build) manifest.assets[key] = asset;
  if (!hint) {
    el.setAttribute(attr, el.tagName === "meta" && site.origin ? new URL(asset.src, site.origin).href : asset.src);
  }
  if (attr !== "src" && !hint) return;
  const high = el.getAttribute("fetchpriority") === "high";
  if (high && el.getAttribute("loading") === "lazy") el.setAttribute("loading", "eager");
  const auto = el.getAttribute("loading") === "lazy" ? "auto, " : "";
  const fallback =
    layout === "full-width"
      ? "100vw"
      : layout === "fixed"
        ? `${asset.width}px`
        : `(max-width: ${asset.width}px) 100vw, ${asset.width}px`;
  // HTMLRewriter returns attribute values with their entities still encoded.
  const sizes = (el.getAttribute(hint ? "data-sizes" : "sizes") ?? auto + fallback).replaceAll('"', "&quot;");
  const preferred = asset.avif ?? asset;
  if (high || hint) {
    const type = asset.avif ? ' type="image/avif"' : "";
    const responsive = preferred.srcset ? ` imagesrcset="${preferred.srcset}" imagesizes="${sizes}"` : "";
    const preload = `<link rel="preload" as="image" fetchpriority="high"${type} href="${preferred.src}"${responsive}>`;
    if (hint) {
      el.replace(preload, { html: true });
      return;
    }
    if (!extraTags.includes(preload)) extraTags.push(preload);
  }
  if (asset.width && !width) el.setAttribute("width", String(asset.width));
  if (asset.height && !el.hasAttribute("height")) el.setAttribute("height", String(asset.height));
  if (!el.hasAttribute("decoding")) el.setAttribute("decoding", high ? "auto" : "async");
  if (asset.blur) {
    el.setAttribute(
      "style",
      `background-size:cover;background-position:center;background-image:url(${asset.blur});${el.getAttribute("style") ?? ""}`,
    );
  }
  if (asset.srcset) {
    el.setAttribute("srcset", asset.srcset);
    if (!el.hasAttribute("sizes")) el.setAttribute("sizes", sizes);
  }
  if (asset.avif) {
    const attrs = asset.avif.srcset ? ` sizes="${sizes}"` : "";
    el.before(`<picture><source type="image/avif" srcset="${preferred.srcset ?? preferred.src}"${attrs}>`, {
      html: true,
    });
    el.after("</picture>", { html: true });
  }
}

async function fillPublicImageDims(
  el: HTMLRewriterTypes.Element,
  publicFile: (path: string) => Blob | undefined,
  config: ResolvedConfig,
) {
  const rawSrc = el.getAttribute("src") ?? "";
  if (rawSrc.startsWith("//") || rawSrc.startsWith(config.localAssetPrefix) || rawSrc.startsWith("/_bloodjet/")) return;
  const hasW = el.hasAttribute("width");
  const hasH = el.hasAttribute("height");
  if (hasW && hasH) return;
  let pathname = rawSrc.split(/[?#]/, 1)[0] ?? "";
  if (config.basePath && (pathname === config.basePath || pathname.startsWith(config.basePath + "/"))) {
    pathname = pathname.slice(config.basePath.length) || "/";
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return;
  }
  const ext = pathname.slice(pathname.lastIndexOf(".") + 1).toLowerCase();
  if (!/^(?:png|jpe?g|webp|avif|gif)$/.test(ext)) return;
  const file = publicFile(pathname);
  const dims = file && (await probeImageFile(file, ext));
  if (!dims) return;
  const givenW = hasW ? Number(el.getAttribute("width")) : 0;
  const givenH = hasH ? Number(el.getAttribute("height")) : 0;
  if (!hasW && !hasH) {
    el.setAttribute("width", String(dims.width));
    el.setAttribute("height", String(dims.height));
  } else if (!hasH && givenW > 0 && Number.isFinite(givenW)) {
    el.setAttribute("height", String(Math.max(1, Math.round((givenW * dims.height) / dims.width))));
  } else if (!hasW && givenH > 0 && Number.isFinite(givenH)) {
    el.setAttribute("width", String(Math.max(1, Math.round((givenH * dims.width) / dims.height))));
  }
  if (!el.hasAttribute("decoding")) {
    el.setAttribute("decoding", el.getAttribute("fetchpriority") === "high" ? "auto" : "async");
  }
}

async function localizeHtml(
  snippet: string,
  extraTags: string[],
  page: Page,
  site: Site,
  manifest: Manifest,
  config: ResolvedConfig,
  build: DocumentBuild | undefined,
  refs: Map<string, OptimizedAsset>,
  addInlineBytes: (n: number) => void,
): Promise<string> {
  if (!hasLocalRefs(snippet) && (!build || (!/<script/i.test(snippet) && !/<img\b/i.test(snippet)))) {
    return snippet;
  }
  const rewriter = new HTMLRewriter().on(
    'img[src^="./"],link[rel="icon"][href^="./"],link[rel="shortcut icon"][href^="./"],link[rel="apple-touch-icon"][href^="./"],meta[property="og:image"][content^="./"],meta[name="twitter:image"][content^="./"],a[download][href^="./"],link[as="image"][data-avif][href^="./"]',
    { element: (el) => rewriteLocalAsset(el, page, site, manifest, build, refs, extraTags) },
  );
  if (build?.publicFile && /<img\b/i.test(snippet)) {
    const publicFile = build.publicFile;
    rewriter.on('img[src^="/"]', { element: (el) => fillPublicImageDims(el, publicFile, config) });
  }
  if (snippet.includes("data-remote")) {
    const { rewriteRemoteImage } = await import("../images/image-route");
    rewriter.on("img[data-remote]", {
      element: (el) => rewriteRemoteImage(el, site.images, config.basePath, extraTags),
    });
  }
  if (build) {
    let executable = false;
    rewriter.on("script:not([src])", {
      element(el) {
        const type = el.getAttribute("type")?.trim().toLowerCase();
        executable = !type || type === "module" || /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(type);
      },
      text(chunk) {
        if (executable) addInlineBytes(Buffer.byteLength(chunk.text));
      },
    });
  }
  return rewriter.transform(new Response(snippet)).text();
}

function streamDeferParts(
  jobs: readonly DeferJob[],
  abortController: AbortController,
  nonceAttr: string,
  localize: (snippet: string, extraTags: string[]) => Promise<string>,
  end: string,
): Parts {
  const aborted = new Promise<null>((done) => {
    if (abortController.signal.aborted) done(null);
    else abortController.signal.addEventListener("abort", () => done(null), { once: true });
  });
  async function* gen() {
    const waiting = new Map<number, Promise<[number, LatePart]>>();
    // A nested part can only be placed after the one that contains it.
    const add = (owner: number) =>
      jobs.forEach((job, id) => {
        if (job.owner === owner)
          waiting.set(
            id,
            job.html.then((part) => [id, part]),
          );
      });
    add(-1);
    while (waiting.size && !abortController.signal.aborted) {
      const next = await Promise.race([aborted, ...waiting.values()]);
      if (!next) return;
      const [id, { html: partHtml, assets }] = next;
      waiting.delete(id);
      const preloads: string[] = [];
      const part = !hasLocalRefs(partHtml) ? partHtml : await localize(partHtml, preloads);
      yield `${assets()}${preloads.join("")}<template data-defer="${id}">${part}</template><script${nonceAttr}>$defer(${id})</script>`;
      add(id);
    }
    if (!abortController.signal.aborted && end) yield end;
  }
  return Object.assign(gen(), { cancel: () => abortController.abort() });
}

export async function document(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  build?: DocumentBuild,
  live?: Live,
): Promise<DocumentResult> {
  const prep = live?.prepared;
  const config = prep?.config ?? build?.config ?? resolveConfig(site);
  const output = prep ? prep.output : filename(page.path);
  const route: Route = build ? { urls: [], clients: [] } : (prep?.route ?? manifest.routes[output]);
  const clients: Client[] = [];

  ensureHookGuard();
  const hookState: HookState = { violation: null };
  const scopes = createIslandScopes(root, live?.keys, route, manifest, clients, !!build, hookState);
  const { registerId, createScope, rootScope, extraUrls, extraEntries, emittedUrls } = scopes;

  const personalSlots: PersonalSlot[] = [];
  const personalToken = Bun.randomUUIDv7().slice(-12);
  const personalStart = (
    load: PersonalLoad,
    error: DeferError | undefined,
    context: object,
    hasFallback: boolean,
  ): [number, string] => {
    const id = personalSlots.length;
    const marker = hasFallback ? "" : `$p:${id}:${personalToken}`;
    personalSlots.push({ id, load, error, context, hasFallback, marker });
    return [id, marker];
  };

  const abortController = new AbortController();
  if (live?.signal?.aborted) abortController.abort();
  else live?.signal?.addEventListener("abort", () => abortController.abort(), { once: true });

  const jobs: DeferJob[] = [];
  const streams = !!live?.stream;
  const deferTo = createDeferRunner(page, live, !!build, abortController.signal, jobs, hookState, scopes);

  const view: View = live ? live.view : { ...page, body: page.body ?? null };
  const path = live?.path ?? page.path;
  const layouts = prep ? prep.layouts : pageLayouts(site, page);
  const navRender = prep?.nav ?? build?.nav;
  const visitorLocale = layouts.length ? live?.visitor?.context.locals.locale : undefined;
  const layoutLocale = layouts.length
    ? typeof visitorLocale === "string"
      ? visitorLocale
      : (view.meta?.lang ?? prep?.defaultLocale ?? resolvePageMeta(site, page, config, layouts, view.meta).lang)
    : "";
  const renderTree = () =>
    renderVNode(
      <Islands.Provider value={rootScope.register}>
        <Deferred.Provider value={deferTo(-1)}>
          <PersonalCtx.Provider value={personalStart}>
            {wrapLayouts(
              layouts,
              path,
              layoutLocale,
              view.body,
              navRender && { ...navRender, search: live?.search, params: live?.params },
            )}
          </PersonalCtx.Provider>
        </Deferred.Provider>
      </Islands.Provider>,
    );
  const renderedBody = build ? runSharedRender(renderTree) : renderTree();
  const bodyWasAsync = typeof renderedBody !== "string";
  let bodyHtml = bodyWasAsync ? await renderedBody : renderedBody;
  afterRender(page, bodyHtml, hookState.violation, Boolean(build || live?.dev));

  const hadStaticDefer = !streams && jobs.length > 0;
  if (hadStaticDefer) {
    // Finished parts can add more of their own.
    for (const [id, job] of jobs.entries()) {
      const part = await job.html;
      bodyHtml = bodyHtml.replace(
        `<div data-defer="${id}" style="display:contents"></div>`,
        () => `<div style="display:contents">${part.html}</div>`,
      );
    }
  }
  if (bodyWasAsync || hadStaticDefer) {
    if (build && clients.length > 1) bodyHtml = remapAsyncIslands(bodyHtml, clients, route.clients);
    bodyHtml = reorderPropsBag(bodyHtml, "", rootScope.propsBag);
  }
  bodyHtml += propsTag("", rootScope.propsBag);

  const nonce = live?.nonce;
  const nonceAttr = nonce ? ` nonce="${nonce}"` : "";
  const hasPersonal = personalSlots.length > 0;
  const hasOutOfOrderPersonal = personalSlots.some((s) => s.hasFallback);
  const hasStreamDefer = streams && jobs.length > 0;
  const deferred = streams && (jobs.length > 0 || (hasOutOfOrderPersonal && !!live?.visitor));
  const paramsMeta =
    prep?.nav && live?.params && Object.keys(live.params).length
      ? `<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(live.params))}">`
      : "";

  const refs = new Map<string, OptimizedAsset>();
  let inlineBytes = 0;
  const localize = (snippet: string, extraTags: string[]) =>
    localizeHtml(snippet, extraTags, page, site, manifest, config, build, refs, (n) => (inlineBytes += n));
  const makeParts = (end: string) => streamDeferParts(jobs, abortController, nonceAttr, localize, end);
  const stripMarkers = (html: string) => {
    let out = html;
    for (const slot of personalSlots) if (slot.marker) out = out.replace(`<!--${slot.marker}-->`, "");
    return out;
  };
  const buildPersonal = async (
    shellHtml: string,
    entryUrls: string | Iterable<string> | undefined,
    extraParts?: Parts,
  ) => {
    const { makePersonalRenderer } = await import("./personal");
    return makePersonalRenderer({
      shellHtml,
      personalSlots,
      deferredTailHtml: deferredTail(entryUrls),
      createScope: (scope, seenUrls) => createScope(scope, undefined, [], seenUrls, new Set<string>()),
      shellUrls: [...emittedUrls],
      renderNode: renderVNode,
      localize,
      stampHtml: stampTags,
      extraParts,
    });
  };
  const finishPersonal = async (
    shellHtml: string,
    fallbackHtml: string,
    entryUrls: string | Iterable<string> | undefined,
  ) => {
    const personal = await buildPersonal(shellHtml, entryUrls, hasStreamDefer ? makeParts("") : undefined);
    return live?.visitor
      ? personal(live.visitor.request, live.visitor.context)
      : { html: stripMarkers(fallbackHtml), personal };
  };
  const finishLiveShell = async (normalPrefix: string, stampedPrefix: (useDef: boolean) => string) => {
    if (hasPersonal) {
      return finishPersonal(
        stampedPrefix(hasOutOfOrderPersonal || hasStreamDefer) + bodyHtml + "</body></html>",
        normalPrefix + bodyHtml + "</body></html>",
        prep!.entry,
      );
    }
    if (deferred) {
      return {
        html: stampedPrefix(true) + bodyHtml + deferredTail(prep!.entry, nonce),
        parts: makeParts("</body></html>"),
      };
    }
    return { html: stampedPrefix(false) + bodyHtml + "</body></html>" };
  };

  // Live fast path: precomputed static shell with no local ./ references to rewrite.
  if (
    prep &&
    !extraUrls.length &&
    !hasLocalRefs(bodyHtml) &&
    view.meta === undefined &&
    view.head === undefined &&
    view.bodyAttrs === undefined &&
    prep.defaultPrefix !== null &&
    !paramsMeta
  ) {
    const defaultBodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs);
    return finishLiveShell(prep.defaultPrefix, (useDef) =>
      nonce
        ? prep.defaultHeadBase! +
          stampTags(useDef ? prep.deferredTagsHtml : prep.tagsHtml, nonce) +
          "</head>" +
          defaultBodyTag
        : useDef
          ? prep.defaultDeferredPrefix!
          : prep.defaultPrefix!,
    );
  }

  const { headBase, bodyTag } = await buildHeadAndMeta(
    root,
    site,
    page,
    output,
    layouts,
    config,
    manifest,
    build,
    live,
    bodyHtml,
  );

  // Live fast path for dynamic routes or custom metadata with no local ./ references.
  if (prep && !extraUrls.length && !headBase.includes("./") && !hasLocalRefs(bodyHtml)) {
    return finishLiveShell(
      headBase + paramsMeta + prep.tagsHtml + "</head>" + bodyTag,
      (useDef) =>
        headBase + paramsMeta + stampTags(useDef ? prep.deferredTagsHtml : prep.tagsHtml, nonce) + "</head>" + bodyTag,
    );
  }

  if (build && page.render && islandRegistry.size > 0) {
    const sources = pageSources.get(page);
    if (sources && sources.length > 0) {
      const { discoverIslands } = await import("../routing/routes");
      for (const discovered of discoverIslands(sources, root, (build.scanCache ??= new Map()))) {
        registerId(discovered.path, discovered.mode, false, discovered.ref, discovered.name, discovered.suffix);
      }
    }
  }
  let urls = route.urls;
  if (build) {
    if (hasPersonal) route.personal = true;
    const built = await build.links(clients, page, hasPersonal, layouts, bodyHtml);
    urls = built.urls;
    route.urls = built.dev ?? urls;
    if (built.darkHead) route.darkHead = built.darkHead;
    if (built.fontHead) route.fontHead = built.fontHead;
    if (built.inlineCss) route.inlineCss = built.inlineCss;
    if (page.render || hasPersonal) manifest.routes[output] = route;
  }
  build?.checkDocTags?.(bodyHtml, page.path);
  const html = headBase + "</head>" + bodyTag + bodyHtml + "</body></html>";

  // Site modules can read arbitrary inputs. Always run them, then reuse the rewrite only for identical markup.
  const { contentSig, signature } = computeRenderSignature(html, route, site, config, build);
  const previous = build?.before?.pages.get(output);
  if (
    previous?.signature === signature &&
    build?.next &&
    ![...previous.refs.values()].some((ref) => build.changed?.has(ref.path.replaceAll("\\", "/")))
  ) {
    for (const [key, ref] of previous.refs) {
      if (page.render) manifest.assets[key] = ref.asset;
      if (ref.key) build.next.images.set(ref.key, ref);
    }
    build.next.pages.set(output, previous);
    return { blob: previous.blob, inlineBytes: previous.inlineBytes, urls };
  }

  const allUrls = extraUrls.length ? [...new Set([...route.urls, ...extraUrls])] : route.urls;
  const navCtx = prep?.nav ?? build?.nav;
  const navHead = navCtx && {
    buildId: navCtx.buildId,
    navUrl: navCtx.navUrl,
    params: live?.params,
    cacheable: !!build && !page.render && !hasPersonal && !errorOutputs.has(output) && !build.mwMatches?.(page.path),
  };
  const { entry, entries, tags } = headTags(
    site,
    allUrls,
    deferred,
    !!(live?.dev || build?.next),
    config,
    extraEntries,
    route,
    manifest.telemetry,
    navHead,
    build?.endpointPaths,
    build?.discoveredPaths,
    build?.prefetchRules,
  );
  const result = await localize(html, tags);
  const headHtml = stampTags(tags.join(""), nonce) + "</head>";
  const finished = result.replace("</head>", () => headHtml);

  if (hasPersonal && live) return finishPersonal(finished, finished, entries);
  if (deferred) {
    const end = finished.lastIndexOf("</body>");
    const tail =
      entries.size > 1
        ? [...entries]
            .map((u) => `<script${nonceAttr} type="module" async fetchpriority="low" src="${u}"></script>`)
            .join("") + (nonceAttr ? swap.replace("<script>", `<script${nonceAttr}>`) : swap)
        : deferredTail(entry, nonce);
    return { html: finished.slice(0, end) + tail, parts: makeParts(finished.slice(end)) };
  }
  const htmlText = hasPersonal ? stripMarkers(finished) : finished;
  if (live) return { html: htmlText };
  const blob = new Blob([htmlText], { type: "text/html;charset=utf-8" });
  build?.next?.pages.set(output, { signature, contentSig, blob, inlineBytes, refs });
  return { blob, urls, inlineBytes };
}
