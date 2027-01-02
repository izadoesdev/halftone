/** @jsxImportSource preact */
import { logError } from "../core/log-error";
import type { ComponentChildren } from "preact";
import type { Client, ClientDep } from "../core/constants";
import { isCommentMark } from "../core/jsx-runtime";
import {
  Deferred,
  errorForView,
  escapeJsonForScript,
  formatLateAssets,
  IdScope,
  Islands,
  navigableScope,
  noAssets,
  PersonalCtx,
  propsTag,
  reorderPropsBag,
  type DeferError,
  type IslandExtra,
  type LatePart,
  type Mode,
  unguessable,
} from "../core/internal";
import type { Parts } from "../http/delivery";
import { safeLocation } from "../core/redirect";
import { takesParts } from "../core/page-mark";
import { noteFailedPart, TOO_LATE } from "../core/request-scope";
import { unauthorized } from "../index";
import type { RenderContext } from "./document";
import { type ForeignHtml, latePart } from "./foreign-html";
import { clientRefKey, islandKey, LayoutElements, latePartsIn, propPartsOf } from "./head";
import { isControlFlow, renderServer } from "./ssr";
import { afterRender } from "./hook-guard";

export type DeferJob = { owner: number; place: string; html: Promise<LatePart> };
export type HookState = { violation: Error | null };

type IslandPage = Pick<RenderContext, "root" | "manifest" | "route" | "keys"> & {
  site: Pick<RenderContext["site"], "navigation">;
  build?: Pick<NonNullable<RenderContext["build"]>, "isLatePart">;
};

export function createIslandScopes(ctx: IslandPage, clients: Client[], hookState: HookState) {
  const extraUrls: string[] = [];
  let hasIslands = false;
  let extraEntriesSet: Set<string> | undefined;
  let emittedUrlsSet: Set<string> | undefined;
  let depsByKey: Map<string, ClientDep[]> | undefined;
  const propParts = new Set<string>();
  const getExtraEntries = () => (extraEntriesSet ??= new Set<string>());
  const getEmittedUrls = () => (emittedUrlsSet ??= new Set<string>(ctx.route.urls));
  const isLate = ctx.build?.isLatePart ?? latePartsIn(ctx.root, ctx.manifest);
  const depsFor = (key: string) => {
    depsByKey ??= new Map<string, ClientDep[]>();
    let list = depsByKey.get(key);
    if (!list) {
      list = [];
      depsByKey.set(key, list);
    }
    return list;
  };

  function registerId(
    path: string,
    mode: Mode,
    typed?: boolean,
    ref?: unknown,
    name?: string,
    suffix = "",
    targetUrls = extraUrls,
    seenUrls?: Set<string>,
    entrySet?: Set<string>,
    extra?: IslandExtra,
  ): number | string {
    hasIslands = true;
    for (const part of propPartsOf(mode, extra?.deps)) propParts.add(part);
    const key = islandKey(ctx.root, ctx.keys, path, mode, suffix);
    const id = ctx.route.clients.indexOf(key);
    if (id !== -1) {
      const existing = clients[id];
      if (existing) {
        if (typed) existing.typed = true;
        if (extra?.deps !== undefined) {
          const merged = existing.deps ? [...existing.deps] : [];
          for (const d of extra.deps) {
            if (!merged.some((e) => e.key === d.key)) merged.push(d);
          }
          existing.deps = merged;
        }
        if (extra?.exportName && !existing.exportName) existing.exportName = extra.exportName;
      }
      return id;
    }
    if (!ctx.build) {
      const autoUrls = ctx.manifest.islands?.[key];
      if (autoUrls) {
        const activeSeen = seenUrls ?? getEmittedUrls();
        const activeEntries = entrySet ?? getExtraEntries();
        const entryUrl = autoUrls.find((u) => u.endsWith(".js"));
        if (entryUrl) activeEntries.add(entryUrl);
        for (const url of autoUrls) {
          if (activeSeen.has(url) || targetUrls.includes(url)) continue;
          targetUrls.push(url);
          // A late part's files count as sent only once written, so a failed or slow part can't hold back another's.
          if (targetUrls === extraUrls) activeSeen.add(url);
        }
        return key;
      }
      throw new Error(`Island ${path} was not imported at build time; import it statically so Bloodjet bundles it.`);
    }
    clients.push({
      path,
      mode,
      typed,
      ref,
      name,
      ...(extra?.exportName ? { exportName: extra.exportName } : {}),
      ...(extra?.deps !== undefined ? { deps: extra.deps } : {}),
    });
    return ctx.route.clients.push(key) - 1;
  }

  function createScope(
    scope: string,
    shared?: { bagId: string; propsBag: string[] },
    targetUrls = extraUrls,
    seenUrls?: Set<string>,
    entrySet?: Set<string>,
  ) {
    const counts = new Map<string, number>();
    const propsBag = shared ? shared.propsBag : [];
    const elements = new LayoutElements();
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
      extra?: IslandExtra,
    ): [number | string, [string, number], number, string] => {
      const id = registerId(path, mode, typed, ref, name, suffix, targetUrls, seenUrls, entrySet, extra);
      let maskPrefix = asyncScope;
      if (ctx.site.navigation) {
        const component = islandKey(ctx.root, ctx.keys, path, mode, suffix);
        if (mode === "enhance") elements.add(component, propsJson, extra?.place, asyncScope);
        maskPrefix = navigableScope(counts, asyncScope ?? scope + (extra?.place ?? ""), component, extra?.key);
        elements.hold(extra?.outlets, maskPrefix);
      } else if (!maskPrefix) {
        const prefix = `${scope}I${id}`;
        const count = counts.get(prefix) ?? 0;
        counts.set(prefix, count + 1);
        maskPrefix = `${prefix}-${count}`;
      }
      const propIdx = mode === "enhance" ? -1 : propsBag.push(propsJson) - 1;
      return [id, [maskPrefix, 0], propIdx, bagId];
    };
    const refKeyFor = (p: string, e: string) => clientRefKey(ctx.root, p, e);
    const register = Object.assign(rawRegister, {
      __bjGuard: hookState,
      __bjDeps: depsFor,
      __bjRefKey: refKeyFor,
      __bjLate: isLate,
    });
    const takeAssets = (nonce?: string) => {
      const activeSeen = seenUrls ?? getEmittedUrls();
      const activeEntries = entrySet ?? getExtraEntries();
      const urls = targetUrls.filter((url) => !activeSeen.has(url));
      for (const url of urls) activeSeen.add(url);
      return formatLateAssets(urls, activeEntries, nonce);
    };
    return { register, propsBag, elements, takeAssets };
  }

  let rootScope: ReturnType<typeof createScope> | undefined;
  return {
    /** Whether any island was rendered so far. */
    hasIslands: () => hasIslands,
    propParts,
    registerId,
    createScope,
    /** That of the page itself. A page that is already made only has parts to add. */
    get rootScope() {
      return (rootScope ??= createScope(""));
    },
    extraUrls,
    get extraEntries() {
      return getExtraEntries();
    },
    get emittedUrls() {
      return getEmittedUrls();
    },
  };
}

/**
 * The HTML of content that is read and not shown as a page, such as for a search or to list its pictures. An island is in
 * it as the server renders it, without what starts it. A `<Defer>` or `personal()` part doesn't run and leaves its place empty.
 */
export function renderContent(node: ComponentChildren): string {
  const { rootScope, hasIslands } = createIslandScopes(
    {
      root: "",
      site: {},
      manifest: { routes: {}, assets: {} },
      route: { urls: [], clients: [] },
      build: { isLatePart: () => false },
    },
    [],
    { violation: null },
  );
  let hasParts = false;
  const html = String(
    renderServer(
      <Islands.Provider value={rootScope.register}>
        <Deferred.Provider value={Object.assign(() => "", { streams: false })}>
          <PersonalCtx.Provider value={() => ((hasParts = true), "$i:")}>{node}</PersonalCtx.Provider>
        </Deferred.Provider>
      </Islands.Provider>,
    ),
  );
  if (!hasIslands() && !hasParts) return html;
  return new HTMLRewriter()
    .onDocument({ comments: (comment) => void (isCommentMark(comment.text) && comment.remove()) })
    .on('script[type="bj"]', { element: (script) => void script.remove() })
    .transform(html);
}

export function redirectTarget(res: Response): string | null {
  if (res.status < 300 || res.status >= 400) return null;
  return safeLocation(res.headers.get("location") ?? "") || null;
}

function streamingRedirect(loc: string, nonce?: string): ComponentChildren {
  return (
    <>
      <script
        nonce={nonce}
        dangerouslySetInnerHTML={{ __html: `location.replace(${escapeJsonForScript(JSON.stringify(loc))})` }}
      />
      <noscript>
        <meta httpEquiv="refresh" content={`0;url=${loc}`} />
      </noscript>
    </>
  );
}

export function createDeferRunner(
  ctx: RenderContext,
  getSignal: () => AbortSignal,
  jobs: DeferJob[],
  hookState: HookState,
  scopes: ReturnType<typeof createIslandScopes>,
  foreign: ForeignHtml,
) {
  const streams = !!ctx.live?.stream;
  const inParts = streams && takesParts(ctx.live?.visitor?.request);
  const bagToken = streams ? unguessable() : "";
  const placeOf = (id: number) => (streams ? `${id}_${bagToken}` : `${id}`);
  function deferTo(owner: number) {
    return Object.assign(
      (
        load: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>,
        error: DeferError | undefined,
        context: object,
      ) => {
        const id = jobs.length;
        const renderPart = async (body: ComponentChildren): Promise<LatePart> => {
          const bagId = streams ? `D${id}_${bagToken}` : "";
          const scope = scopes.createScope(
            "D" + id,
            { bagId, propsBag: streams ? [] : scopes.rootScope.propsBag },
            streams ? [] : scopes.extraUrls,
            scopes.emittedUrls,
            scopes.extraEntries,
          );
          const rendered = renderServer(
            <Islands.Provider value={scope.register}>
              <Deferred.Provider value={deferTo(id)}>
                <IdScope prefix={"D" + id}>
                  {streams ? <PersonalCtx.Provider value={null}>{body}</PersonalCtx.Provider> : body}
                </IdScope>
              </Deferred.Provider>
            </Islands.Provider>,
            context,
            false,
            foreign,
          );
          const partWasAsync = typeof rendered !== "string";
          let html = partWasAsync ? await rendered : rendered;
          ctx.live?.check?.({ html: foreign.restore(html) });
          afterRender(ctx.page, html, hookState.violation, Boolean(ctx.build || ctx.live?.dev));
          if (streams) {
            if (partWasAsync) html = reorderPropsBag(html, bagId, scope.propsBag);
            return { html: html + propsTag(bagId, scope.propsBag), assets: () => scope.takeAssets(ctx.live?.nonce) };
          }
          return { html, assets: noAssets };
        };
        const signal = getSignal();
        const html = (async () =>
          renderPart(await (ctx.live?.runDefer ? ctx.live.runDefer(() => load(signal)) : load(signal))))().catch(
          async (thrown) => {
            const isAnswer = isControlFlow(thrown);
            if (!streams && isAnswer) throw thrown;
            const isResponse = thrown instanceof Response;
            const target = isResponse ? redirectTarget(thrown) : null;
            if (inParts && target !== null) return { html: "", assets: noAssets, leadsTo: target };
            if (target !== null) return renderPart(streamingRedirect(target, ctx.live?.nonce));
            // The layouts on screen may be of a visitor who is signed out by now. Only a full load leaves nothing of them.
            if (inParts && (thrown === unauthorized || (isResponse && thrown.status === 401)))
              return { html: "", assets: noAssets, leadsTo: "" };
            const cause = isAnswer ? new Error(`<Defer> can't answer with a status. ${TOO_LATE}`) : thrown;
            // What is reported is printed there.
            const report = ctx.live?.onDeferError;
            report?.(cause);
            noteFailedPart("<Defer>", cause);
            if (!streams && !ctx.live?.needsAnswer && error === undefined) throw cause;
            if (!ctx.build && !report) logError(cause);
            try {
              return await renderPart(typeof error === "function" ? error(errorForView(cause)) : (error ?? null));
            } catch (fallbackCause) {
              logError(fallbackCause);
              return { html: "", assets: noAssets };
            }
          },
        );
        // The page itself can fail first.
        html.catch(() => {});
        jobs.push({ owner, place: placeOf(id), html });
        return placeOf(id);
      },
      { streams },
    );
  }
  /** Ends each part, if browser code asked for the page. */
  return { deferTo, mark: inParts ? bagToken : undefined };
}

export function remapAsyncIslands(bodyHtml: string, clients: Client[], routeClients: string[]): string {
  const idMap = new Map<number, number>();
  const remap = (rawId: string) => {
    const oldId = Number(rawId);
    let newId = idMap.get(oldId);
    if (newId === undefined) idMap.set(oldId, (newId = idMap.size));
    return newId;
  };
  const updated = bodyHtml.replace(
    /<!--\$i:(\d+):(\d+):([^:>]*):([^>]*)-->|<script type="bj" data-e="(\d+)"/g,
    (_full, rawId, idx, scope, bag, enhId) =>
      enhId !== undefined
        ? `<script type="bj" data-e="${remap(enhId)}"`
        : `<!--$i:${remap(rawId)}:${idx}:${scope}:${bag}-->`,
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

export function streamDeferParts(
  jobs: readonly DeferJob[],
  abortController: AbortController,
  nonceAttr: string,
  hasStrictDynamic: boolean | undefined,
  finishPart: (html: string, extraTags: string[]) => Promise<string>,
  end: () => string,
  mark?: string,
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
      const [id, { html: partHtml, assets, leadsTo }] = next;
      waiting.delete(id);
      const preloads: string[] = [];
      const part = await finishPart(partHtml, preloads);
      const tags = assets() + preloads.join("");
      yield latePart(jobs[id]!.place, part, { leadsTo, tags, nonceAttr, hasStrictDynamic, mark });
      add(id);
    }
    if (!abortController.signal.aborted) yield end();
  }
  return Object.assign(gen(), { cancel: () => abortController.abort(), mark });
}
