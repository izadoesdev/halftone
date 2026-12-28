/** @jsxImportSource preact */
import { realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { options, type ComponentChildren } from "preact";
(options as { errorBoundaries?: boolean }).errorBoundaries = true;
import { hash } from "../core/cache";
import {
  errorOutputs,
  type Client,
  type Files,
  type Manifest,
  type NavBuild,
  type OptimizedAsset,
  type RenderCache,
  type Route,
} from "../core/constants";
import type { Parts } from "../core/delivery";
import {
  Deferred,
  escapeJsonForScript,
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
import { probeImageFile, type ImageLayout, type Media } from "../images/images";
import { forbidden, notFound, unauthorized, type Layout, type Page, type Site, type View } from "../index";
import { filename } from "../routing/route-match";
import { resolveConfig, type MiddlewareMatcher, type ResolvedConfig } from "../routing/rules";
import { isPreviewDeployment, pickDefaultSocialImage, type ResolvedMetadata, type SocialImage } from "../seo/seo";
import {
  bodyOpenTag,
  deferredTail,
  headTags,
  islandKey,
  manifestHref,
  pageLayouts,
  prefetchLinks,
  renderPageSeo,
  renderVNode,
  resolvePageMeta,
  siteFeedAlternates,
  stampTags,
  swap,
  wrapLayouts,
} from "./head";
import { afterRender, ensureHookGuard, setSyncGuard, takeSyncErr } from "./hook-guard";
import type { Live } from "./live-prep";
import type { PersonalRenderer } from "./personal";
export type { PersonalRenderer };
import { renderServer } from "./ssr";

export async function document(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  build?: {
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
  },
  live?: Live,
): Promise<{
  html?: string;
  parts?: Parts;
  personal?: PersonalRenderer;
  blob?: Blob;
  inlineBytes?: number;
  urls?: string[];
}> {
  const prep = live?.prepared;
  const config = prep?.config ?? build?.config ?? resolveConfig(site);
  const output = prep ? prep.output : filename(page.path);
  const route: Route = build ? { urls: [], clients: [] } : (prep?.route ?? manifest.routes[output]);
  const clients: Client[] = [];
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
    targetUrls: string[] = extraUrls,
    seenUrls: Set<string> = emittedUrls,
    entrySet: Set<string> = extraEntries,
  ): number | string {
    const key = islandKey(root, live?.keys, path, mode, suffix);
    const id = route.clients.indexOf(key);
    if (id !== -1) {
      if (typed && clients[id]) clients[id].typed = true;
      return id;
    }
    if (!build) {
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
  ensureHookGuard();
  const hookState = { violation: null as Error | null };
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
    const takeAssets = (n?: string) => {
      const urls = targetUrls.filter((url) => !seenUrls.has(url));
      for (const url of urls) seenUrls.add(url);
      return formatLateAssets(urls, entrySet, n);
    };
    return { register, propsBag, takeAssets };
  }
  const rootScope = createScope("");
  const register = rootScope.register;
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

  const ac = new AbortController();
  if (live?.signal) {
    if (live.signal.aborted) ac.abort();
    else live.signal.addEventListener("abort", () => ac.abort(), { once: true });
  }
  const jobs: { owner: number; html: Promise<LatePart> }[] = [];
  const streams = !!live?.stream;
  function deferTo(owner: number) {
    return Object.assign(
      (
        load: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>,
        error: DeferError | undefined,
        context: object,
      ) => {
        const id = jobs.length;
        const part = async (body: ComponentChildren): Promise<LatePart> => {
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
          afterRender(page, html, hookState.violation, Boolean(build || live?.dev));
          if (streams) {
            if (partWasAsync) html = reorderPropsBag(html, "D" + id, scope.propsBag);
            return { html: html + propsTag("D" + id, scope.propsBag), assets: () => scope.takeAssets(live?.nonce) };
          }
          return { html, assets: noAssets };
        };
        const html = (async () =>
          part(await (live?.runDefer ? live.runDefer(() => load(ac.signal)) : load(ac.signal))))().catch(
          async (cause) => {
            live?.onDeferError?.(cause);
            if (!streams && error === undefined) throw cause;
            console.error(redactError(cause));
            try {
              const err = cause instanceof Error ? cause : new Error(String(cause));
              const fallbackNode = typeof error === "function" ? error(err) : (error ?? null);
              return await part(fallbackNode);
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

  const view: View = live ? live.view : { ...page, body: page.body ?? null };
  const path = live?.path ?? page.path;
  const layouts = prep ? prep.layouts : pageLayouts(site, page);
  const navRender = prep?.nav ?? build?.nav;
  const vl = layouts.length ? live?.visitor?.context.locals.locale : undefined;
  const layoutLocale = layouts.length
    ? typeof vl === "string"
      ? vl
      : (view.meta?.lang ?? prep?.defaultLocale ?? resolvePageMeta(site, page, config, layouts, view.meta).lang)
    : "";
  const renderTree = () =>
    renderVNode(
      <Islands.Provider value={register}>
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
    if (build && clients.length > 1) {
      const idMap = new Map<number, number>();
      const remap = (rawId: string) => {
        const oldId = Number(rawId);
        let newId = idMap.get(oldId);
        if (newId === undefined) {
          newId = idMap.size;
          idMap.set(oldId, newId);
        }
        return newId;
      };
      bodyHtml = bodyHtml.replace(
        /<!--\$i:(\d+):(\d+):([^:>]*):([^>]*)-->|data-e="(\d+)"/g,
        (_full, rawId, idx, scope, bag, enhId) =>
          enhId !== undefined ? `data-e="${remap(enhId)}"` : `<!--$i:${remap(rawId)}:${idx}:${scope}:${bag}-->`,
      );
      if (idMap.size > 0) {
        for (let i = 0; i < clients.length; i++) {
          if (!idMap.has(i)) idMap.set(i, idMap.size);
        }
        const nextClients = new Array<Client>(clients.length);
        const nextKeys = new Array<string>(route.clients.length);
        for (const [oldId, newId] of idMap) {
          nextClients[newId] = clients[oldId];
          nextKeys[newId] = route.clients[oldId];
        }
        clients.splice(0, clients.length, ...nextClients);
        route.clients.splice(0, route.clients.length, ...nextKeys);
      }
    }
    bodyHtml = reorderPropsBag(bodyHtml, "", rootScope.propsBag);
  }
  bodyHtml += propsTag("", rootScope.propsBag);

  const nonce = live?.nonce;
  const na = nonce ? ` nonce="${nonce}"` : "";
  const hasPersonal = personalSlots.length > 0;
  const hasOutOfOrderPersonal = personalSlots.some((s) => s.hasFallback);
  const deferred = streams && (jobs.length > 0 || (hasOutOfOrderPersonal && !!live?.visitor));
  const paramsMeta =
    prep?.nav && live?.params && Object.keys(live.params).length
      ? `<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(live.params))}">`
      : "";
  const stripPersonalMarkers = (s: string) => {
    let out = s;
    for (const slot of personalSlots) if (slot.marker) out = out.replace(`<!--${slot.marker}-->`, "");
    return out;
  };
  const buildPersonal = async (
    shellHtml: string,
    entryUrls: string | Iterable<string> | undefined,
    extraParts?: Parts,
  ) => {
    const { makePersonalRenderer } = await import("./personal");
    const shellUrls = [...emittedUrls];
    return makePersonalRenderer({
      shellHtml,
      personalSlots,
      deferredTailHtml: deferredTail(entryUrls),
      createScope: (scope, seenUrls) => createScope(scope, undefined, [], seenUrls, new Set<string>()),
      shellUrls,
      renderNode: renderVNode,
      localize,
      stampHtml: stampTags,
      extraParts,
    });
  };

  // Live fast path: precomputed static shell with no local ./ references to rewrite.
  if (
    prep &&
    !extraUrls.length &&
    !bodyHtml.includes("./") &&
    !bodyHtml.includes("data-remote") &&
    view.meta === undefined &&
    view.head === undefined &&
    view.bodyAttrs === undefined &&
    prep.defaultPrefix !== null &&
    !paramsMeta
  ) {
    const defaultBodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs);
    if (hasPersonal) {
      const needsTail = hasOutOfOrderPersonal || (streams && jobs.length > 0);
      const defPrefix = nonce
        ? prep.defaultHeadBase! +
          stampTags(needsTail ? prep.deferredTagsHtml : prep.tagsHtml, nonce) +
          "</head>" +
          defaultBodyTag
        : needsTail
          ? prep.defaultDeferredPrefix!
          : prep.defaultPrefix;
      const shell = defPrefix + bodyHtml + "</body></html>";
      const deferStream = streams && jobs.length > 0 ? parts("") : undefined;
      const personal = await buildPersonal(shell, prep.entry, deferStream);
      if (live?.visitor) return personal(live.visitor.request, live.visitor.context);
      return { html: stripPersonalMarkers(prep.defaultPrefix + bodyHtml + "</body></html>"), personal };
    }
    if (deferred) {
      const prefix = nonce
        ? prep.defaultHeadBase! + stampTags(prep.deferredTagsHtml, nonce) + "</head>" + defaultBodyTag
        : prep.defaultDeferredPrefix!;
      return { html: prefix + bodyHtml + deferredTail(prep.entry, nonce), parts: parts("</body></html>") };
    }
    const prefix = nonce
      ? prep.defaultHeadBase! + stampTags(prep.tagsHtml, nonce) + "</head>" + defaultBodyTag
      : prep.defaultPrefix;
    return { html: prefix + bodyHtml + "</body></html>" };
  }
  const renderHead = (cached: string | null | undefined, node: ComponentChildren) =>
    cached != null ? cached : node == null ? "" : renderVNode(<>{node}</>);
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
  const errPage = prep ? prep.errorPage : errorOutputs.has(output);
  const preview = prep ? prep.preview : isPreviewDeployment(site);
  if (build?.og) await build.og.attach(page, resolvedMeta, errPage || preview, output);
  else if (live && page.og !== false && (page.og || site.og)) {
    await (await import("./og")).attachLiveOg(site, page, resolvedMeta, config, errPage || preview, {
      path,
      params: live.params ?? live.visitor?.context.params,
      dev: live.dev,
      viewMeta: live.view.meta,
    });
  }
  let defaultSocialImage: SocialImage | undefined;
  if (!errPage && resolvedMeta.openGraph !== false && resolvedMeta.openGraph.images === undefined) {
    if (!build || (page.render && page.path !== "/")) {
      defaultSocialImage = manifest.socialImage;
    } else {
      const realRoot = realpathSync.native(root);
      const bp = config.basePath;
      const picked = await pickDefaultSocialImage(bodyHtml, async (clean, ext, raw) => {
        if (clean.startsWith("./")) {
          for (const base of [realRoot, resolve(realRoot, "src")]) {
            try {
              const full = realpathSync.native(resolve(base, clean));
              const d = full.startsWith(realRoot + sep) ? await probeImageFile(full, ext) : undefined;
              if (d && d.format !== "svg") return { url: raw, ...d };
            } catch {}
          }
          return;
        }
        const pub = build.publicFile?.(bp && clean.startsWith(bp + "/") ? clean.slice(bp.length) : clean);
        const d = pub && (await probeImageFile(pub, ext));
        if (d && d.format !== "svg") return { url: bp && !clean.startsWith(bp + "/") ? bp + clean : clean, ...d };
      });
      if (picked && page.path === "/") {
        manifest.socialImage =
          picked.url[0] === "."
            ? { ...picked, url: (await build.optimize(picked.url, undefined, "", false)).asset.src }
            : picked;
      }
      defaultSocialImage = picked ?? (page.path === "/" ? undefined : manifest.socialImage);
    }
  }
  const headBase =
    renderPageSeo(site, page, path, resolvedMeta, config, errPage, preview, defaultSocialImage) +
    siteHeadHtml +
    pageHeadHtml;

  const bodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs, live ? view.bodyAttrs : undefined);
  // Live fast path for dynamic routes or custom metadata with no local ./ references.
  if (
    prep &&
    !extraUrls.length &&
    !headBase.includes("./") &&
    !bodyHtml.includes("./") &&
    !bodyHtml.includes("data-remote")
  ) {
    if (hasPersonal) {
      const needsTail = hasOutOfOrderPersonal || (streams && jobs.length > 0);
      const tagsStr = paramsMeta + stampTags(needsTail ? prep.deferredTagsHtml : prep.tagsHtml, nonce);
      const shell = headBase + tagsStr + "</head>" + bodyTag + bodyHtml + "</body></html>";
      const deferStream = streams && jobs.length > 0 ? parts("") : undefined;
      const personal = await buildPersonal(shell, prep.entry, deferStream);
      if (live?.visitor) return personal(live.visitor.request, live.visitor.context);
      return {
        html: stripPersonalMarkers(
          headBase + paramsMeta + prep.tagsHtml + "</head>" + bodyTag + bodyHtml + "</body></html>",
        ),
        personal,
      };
    }
    if (deferred) {
      return {
        html:
          headBase +
          paramsMeta +
          stampTags(prep.deferredTagsHtml, nonce) +
          "</head>" +
          bodyTag +
          bodyHtml +
          deferredTail(prep.entry, nonce),
        parts: parts("</body></html>"),
      };
    }
    return {
      html: headBase + paramsMeta + stampTags(prep.tagsHtml, nonce) + "</head>" + bodyTag + bodyHtml + "</body></html>",
    };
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
  const contentSig = build?.next ? Bun.hash(html).toString(36) : "";
  const signature = build?.next
    ? Bun.hash(
        contentSig +
          JSON.stringify([
            route.urls,
            route.darkHead,
            route.fontHead,
            route.inlineCss,
            site.prefetch,
            site.prefetch !== false
              ? (build?.prefetchRules ?? prefetchLinks(site, config, build?.endpointPaths, build?.discoveredPaths))
              : "",
            site.viewTransitions,
            site.navigation,
            build?.nav?.navUrl,
            config.basePath,
            config.trailingSlash,
          ]),
      ).toString(36)
    : "";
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
  const refs = new Map<string, OptimizedAsset>();
  const allUrls = extraUrls.length ? [...new Set([...route.urls, ...extraUrls])] : route.urls;
  const navCtx = prep?.nav ?? build?.nav;
  const isStaticCacheable =
    !!build && !page.render && !hasPersonal && !errorOutputs.has(output) && !build.mwMatches?.(page.path);
  const navHead = navCtx && {
    buildId: navCtx.buildId,
    navUrl: navCtx.navUrl,
    params: live?.params,
    cacheable: isStaticCacheable,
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
  const finish = (doc: string) => doc.replace("</head>", () => stampTags(tags.join(""), nonce) + "</head>");
  let inlineBytes = 0;
  async function localize(snippet: string, extraTags: string[]) {
    // Skip HTMLRewriter when there are no local ./ references and no inline scripts to measure.
    if (
      !snippet.includes("./") &&
      !snippet.includes("data-remote") &&
      (!build || (!/<script/i.test(snippet) && !/<img\b/i.test(snippet)))
    )
      return snippet;
    const rewriter = new HTMLRewriter().on(
      'img[src^="./"],link[rel="icon"][href^="./"],link[rel="shortcut icon"][href^="./"],link[rel="apple-touch-icon"][href^="./"],meta[property="og:image"][content^="./"],meta[name="twitter:image"][content^="./"],a[download][href^="./"],link[as="image"][data-avif][href^="./"]',
      {
        async element(el) {
          const attr = el.tagName === "img" ? "src" : el.tagName === "meta" ? "content" : "href";
          const src = el.getAttribute(attr)!;
          if (src.startsWith("./public/")) build?.publicPaths?.delete(src.slice(8));
          if (el.hasAttribute("srcset"))
            throw new Error(`Remove srcset from ${src}. Bloodjet generates it from width and sizes.`);
          const hint = el.tagName === "link" && el.getAttribute("as") === "image";
          const width = hint || attr === "src" ? Number(el.getAttribute(hint ? "data-width" : "width")) : undefined;
          const extra = el.getAttribute("data-widths") ?? "";
          const picture = el.hasAttribute("data-avif");
          const layout = (el.getAttribute("data-layout") ?? undefined) as ImageLayout | undefined;
          const blur = el.getAttribute("data-placeholder") === "blur";
          for (const a of ["data-widths", "data-avif", "data-layout", "data-placeholder", "data-quality"]) {
            el.removeAttribute(a);
          }
          const key = hash(`${src}:${width}:${extra}:${picture}:${layout ?? ""}:${blur}`);
          let optimized;
          try {
            optimized = build && (await build.optimize(src, width, extra, picture, layout, blur));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`Page ${page.path}: failed to load local asset "${src}" (${msg})`);
          }
          if (optimized && build?.next) refs.set(key, optimized);
          const asset = optimized?.asset ?? manifest.assets[key];
          if (!asset) throw new Error("Include local images and downloads in the static page body");
          if (page.render && build) manifest.assets[key] = asset;
          if (!hint)
            el.setAttribute(
              attr,
              el.tagName === "meta" && site.origin ? new URL(asset.src, site.origin).href : asset.src,
            );
          if (attr !== "src" && !hint) return;
          const high = el.getAttribute("fetchpriority") === "high";
          if (high && el.getAttribute("loading") === "lazy") el.setAttribute("loading", "eager");
          const auto = el.getAttribute("loading") === "lazy" ? "auto, " : "";
          const fallback =
            layout === "full-width"
              ? "100vw"
              : layout === "constrained"
                ? `(max-width: ${asset.width}px) 100vw, ${asset.width}px`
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
            const prev = el.getAttribute("style") ?? "";
            el.setAttribute(
              "style",
              `background-size:cover;background-position:center;background-image:url(${asset.blur});${prev}`,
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
        },
      },
    );
    if (build?.publicFile && /<img\b/i.test(snippet)) {
      rewriter.on('img[src^="/"]', {
        async element(el) {
          const rawSrc = el.getAttribute("src") ?? "";
          if (
            rawSrc.startsWith("//") ||
            rawSrc.startsWith(config.localAssetPrefix) ||
            rawSrc.startsWith("/_bloodjet/")
          ) {
            return;
          }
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
          const file = build.publicFile!(pathname);
          if (!file) return;
          const dims = await probeImageFile(file, ext);
          if (!dims) return;
          const givenW = hasW ? Number(el.getAttribute("width")) : 0;
          const givenH = hasH ? Number(el.getAttribute("height")) : 0;
          if (!hasW && !hasH) {
            el.setAttribute("width", String(dims.width));
            el.setAttribute("height", String(dims.height));
          } else if (!hasH && Number.isFinite(givenW) && givenW > 0) {
            el.setAttribute("height", String(Math.max(1, Math.round((givenW * dims.height) / dims.width))));
          } else if (!hasW && Number.isFinite(givenH) && givenH > 0) {
            el.setAttribute("width", String(Math.max(1, Math.round((givenH * dims.width) / dims.height))));
          }
          if (!el.hasAttribute("decoding")) {
            el.setAttribute("decoding", el.getAttribute("fetchpriority") === "high" ? "auto" : "async");
          }
        },
      });
    }
    if (snippet.includes("data-remote")) {
      const { rewriteRemoteImage } = await import("../images/image-route");
      rewriter.on("img[data-remote]", {
        element(el) {
          rewriteRemoteImage(el, site.images, config.basePath, extraTags);
        },
      });
    }
    let executable = false;
    if (build)
      rewriter.on("script:not([src])", {
        element(el) {
          const type = el.getAttribute("type")?.trim().toLowerCase();
          executable = !type || type === "module" || /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(type);
        },
        text(chunk) {
          if (executable) inlineBytes += Buffer.byteLength(chunk.text);
        },
      });
    return rewriter.transform(new Response(snippet)).text();
  }

  const result = await localize(html, tags);
  if (hasPersonal && live) {
    const deferStream = streams && jobs.length > 0 ? parts("") : undefined;
    const personal = await buildPersonal(finish(result), entries, deferStream);
    if (live.visitor) return personal(live.visitor.request, live.visitor.context);
    return { html: stripPersonalMarkers(finish(result)), personal };
  }
  if (deferred) {
    const end = result.lastIndexOf("</body>");
    const tailEntries = [...entries]
      .map((u) => `<script${na} type="module" async fetchpriority="low" src="${u}"></script>`)
      .join("");
    const swapTag = na ? swap.replace("<script>", `<script${na}>`) : swap;
    return {
      html: finish(result.slice(0, end)) + (entries.size > 1 ? tailEntries + swapTag : deferredTail(entry, nonce)),
      parts: parts(result.slice(end)),
    };
  }
  function parts(end: string) {
    const aborted = new Promise<null>((resolve) => {
      if (ac.signal.aborted) resolve(null);
      else ac.signal.addEventListener("abort", () => resolve(null), { once: true });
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
      while (waiting.size && !ac.signal.aborted) {
        const next = await Promise.race([aborted, ...waiting.values()]);
        if (!next) return;
        const [id, { html: partHtml, assets }] = next;
        waiting.delete(id);
        if (!partHtml.includes("./") && !partHtml.includes("data-remote")) {
          yield `${assets()}<template data-defer="${id}">${partHtml}</template><script${na}>$defer(${id})</script>`;
        } else {
          const preloads: string[] = [];
          const part = await localize(partHtml, preloads);
          yield `${assets()}${preloads.join("")}<template data-defer="${id}">${part}</template><script${na}>$defer(${id})</script>`;
        }
        add(id);
      }
      if (!ac.signal.aborted && end) yield end;
    }
    return Object.assign(gen(), { cancel: () => ac.abort() });
  }
  const htmlText = hasPersonal ? stripPersonalMarkers(finish(result)) : finish(result);
  if (live) return { html: htmlText };
  const blob = new Blob([htmlText], { type: "text/html;charset=utf-8" });
  build?.next?.pages.set(output, { signature, contentSig, blob, inlineBytes, refs });
  return { blob, urls, inlineBytes };
}
