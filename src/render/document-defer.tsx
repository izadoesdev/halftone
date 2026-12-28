/** @jsxImportSource preact */
import type { ComponentChildren } from "preact";
import type { Client } from "../core/constants";
import {
  Deferred,
  formatLateAssets,
  IdScope,
  Islands,
  noAssets,
  propsTag,
  redactError,
  reorderPropsBag,
  type DeferError,
  type LatePart,
  type Mode,
} from "../core/internal";
import type { Parts } from "../http/delivery";
import type { RenderContext } from "./document";
import { hasLocalRefs } from "./document-assets";
import { islandKey, renderVNode } from "./head";
import { afterRender } from "./hook-guard";

export type DeferJob = { owner: number; html: Promise<LatePart> };
export type HookState = { violation: Error | null };

export function createIslandScopes(ctx: RenderContext, clients: Client[], hookState: HookState) {
  const extraUrls: string[] = [];
  const extraEntries = new Set<string>();
  const emittedUrls = new Set<string>(ctx.route.urls);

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
    const key = islandKey(ctx.root, ctx.live?.keys, path, mode, suffix);
    const id = ctx.route.clients.indexOf(key);
    if (id !== -1) {
      if (typed && clients[id]) clients[id].typed = true;
      return id;
    }
    if (!ctx.build) {
      const autoUrls = ctx.manifest.islands?.[key];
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
    return ctx.route.clients.push(key) - 1;
  }

  function createScope(
    scope: string,
    shared?: { bagId: string; propsBag: string[] },
    targetUrls = extraUrls,
    seenUrls = emittedUrls,
    entrySet = extraEntries,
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

export function createDeferRunner(
  ctx: RenderContext,
  signal: AbortSignal,
  jobs: DeferJob[],
  hookState: HookState,
  scopes: ReturnType<typeof createIslandScopes>,
) {
  const streams = !!ctx.live?.stream;
  function deferTo(owner: number) {
    return Object.assign(
      (
        load: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>,
        error: DeferError | undefined,
        context: object,
      ) => {
        const id = jobs.length;
        const renderPart = async (body: ComponentChildren): Promise<LatePart> => {
          const scope = streams
            ? scopes.createScope("D" + id, undefined, [], scopes.emittedUrls, scopes.extraEntries)
            : scopes.createScope(
                "D" + id,
                { bagId: "", propsBag: scopes.rootScope.propsBag },
                scopes.extraUrls,
                scopes.emittedUrls,
                scopes.extraEntries,
              );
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
          afterRender(ctx.page, html, hookState.violation, Boolean(ctx.build || ctx.live?.dev));
          if (streams) {
            if (partWasAsync) html = reorderPropsBag(html, "D" + id, scope.propsBag);
            return { html: html + propsTag("D" + id, scope.propsBag), assets: () => scope.takeAssets(ctx.live?.nonce) };
          }
          return { html, assets: noAssets };
        };
        const html = (async () =>
          renderPart(await (ctx.live?.runDefer ? ctx.live.runDefer(() => load(signal)) : load(signal))))().catch(
          async (cause) => {
            ctx.live?.onDeferError?.(cause);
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

export function remapAsyncIslands(bodyHtml: string, clients: Client[], routeClients: string[]): string {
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

export function streamDeferParts(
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
