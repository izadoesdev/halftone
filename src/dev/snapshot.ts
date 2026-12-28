import { resolve } from "node:path";
import type { ObservabilityRuntime } from "../batteries/observability";
import type { LazyBuild } from "../build/build";
import { manifestPath, type Files } from "../core/constants";
import type { ClientInfo } from "../core/request-scope";
import type { Middleware, RealtimeServer, Site } from "../index";
import { wantsMarkdown, type AgentDetector } from "../routing/negotiate";
import { decodePathname, filename, type RouteManifest } from "../routing/route-match";
import type { CompiledRules, MiddlewareMatcher, ResolvedConfig } from "../routing/rules";
import { match, type Route } from "../server/live";
import type { loadSite } from "../site/load";

export type BuildPhase = "current" | "building" | "stale" | "closed";

export type Snapshot = {
  id: string;
  pub: number;
  files: Files;
  routes: Route[];
  graph: Bun.ModuleGraph;
  rendering: number;
  config: ResolvedConfig;
  rules: CompiledRules;
  preview: boolean;
  origin?: string;
  detector: AgentDetector | null;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
  routeManifest?: RouteManifest;
  realtime?: RealtimeServer;
  resolveClient: (req: Request, peerIp?: string) => ClientInfo;
  images?: Site["images"];
  imageHandler?: (req: Request) => Promise<Response>;
  observability?: Site["observability"];
  navigation: boolean;
  entry?: string;
  site?: Site;
  modeReasons?: Map<string, string>;
  pageMeta?: Map<string, { clients: { name?: string; path: string; mode: string }[]; personal: boolean }>;
  css?: [string, string, string?][];
  hmr?: [string, string][];
  hasLlms?: boolean;
  liveOutputs?: ReadonlySet<string>;
  ensure?: (path: string, req?: Request) => Promise<boolean>;
  complete?: () => Promise<boolean>;
};

export type LoadedSite = Awaited<ReturnType<typeof loadSite>>;

/** Seam owned by dev/project-graph.ts (snapshot.ts is its sole caller). */
export interface ProjectGraph {
  readonly graph: Bun.ModuleGraph;
  run<T>(fn: () => Promise<T>): Promise<T>;
  compile(options: Parameters<typeof import("../build/build").compile>[1]): Promise<Files>;
  loadSite(): Promise<LoadedSite>;
  serverRoutes(files: Files, obs?: ObservabilityRuntime, loaded?: LoadedSite): Promise<Route[]>;
  dispose(): void;
}

export async function createProjectGraph(session: Bun.ModuleGraph, root: string): Promise<ProjectGraph> {
  const graph = session.run(() => new Bun.ModuleGraph());
  try {
    const [{ compile }, { loadSite: loadSiteFn }, { serverRoutes }] = await Promise.all([
      graph.import<typeof import("../build/build")>(resolve(import.meta.dir, "../build/build.tsx")),
      graph.import<typeof import("../site/load")>(resolve(import.meta.dir, "../site/load.ts")),
      graph.import<typeof import("../server/live")>(resolve(import.meta.dir, "../server/live.ts")),
    ]);
    return {
      graph,
      run: (fn) => graph.run(fn),
      compile: (options) => graph.run(compile, root, options),
      loadSite: () => graph.run(loadSiteFn, root),
      serverRoutes: (files, obs, loaded) => graph.run(serverRoutes, root, files, true, undefined, obs, loaded),
      dispose: () => graph.dispose(),
    };
  } catch (error) {
    graph.dispose();
    throw error;
  }
}

type GraphRun<T> = { ok: true; value: T } | { ok: false };

const DERIVED_RE = /\.(?:md|xml)$|^\/(?:llms(?:-full)?\.txt|feed\.json|robots\.txt|manifest\.webmanifest)$/;

export function attachLazyLifecycle(
  snap: Snapshot,
  projectGraph: ProjectGraph,
  lazy: LazyBuild,
  obs: ObservabilityRuntime | undefined,
  loaded: LoadedSite | undefined,
  hooks: {
    isClosed: () => boolean;
    isSuperseded: () => boolean;
    isBgCancelled: () => boolean;
    isCurrent: () => boolean;
    onComplete: () => void;
    onError: (err: unknown) => boolean;
  },
): void {
  let bgPromise: Promise<boolean> | undefined;
  let finished = false;
  let snapRoutesVer = 0;

  const phase = (): BuildPhase =>
    hooks.isClosed() ? "closed" : hooks.isSuperseded() ? "stale" : finished ? "current" : "building";
  const isStale = () => {
    const p = phase();
    return p === "closed" || p === "stale";
  };
  const maybeDispose = () => {
    if (!snap.rendering && (!hooks.isCurrent() || (finished && !snap.routes.length))) {
      projectGraph.dispose();
    }
  };
  const runInGraph = async <T>(fn: () => Promise<T>): Promise<GraphRun<T>> => {
    if (isStale()) return { ok: false };
    snap.rendering++;
    try {
      const value = await projectGraph.run(fn);
      return isStale() ? { ok: false } : { ok: true, value };
    } finally {
      snap.rendering--;
      maybeDispose();
    }
  };
  const syncRoutes = async (force = false): Promise<boolean> => {
    const curVer = lazy.routesVersion?.() ?? 0;
    if (!force && curVer === snapRoutesVer) return !isStale();
    snapRoutesVer = curVer;
    const res = await runInGraph(() => projectGraph.serverRoutes(snap.files, obs, loaded));
    if (res.ok) snap.routes = res.value;
    return res.ok;
  };
  const complete = (bgOnly = false): Promise<boolean> => {
    const checkCancel = bgOnly ? () => isStale() || hooks.isBgCancelled() : isStale;
    if (checkCancel()) return Promise.resolve(false);
    if (!bgPromise) {
      bgPromise = runInGraph(() => lazy.finish(checkCancel)).then(
        async (res) => {
          if (res.ok && res.value) {
            const routesRes = await runInGraph(() => projectGraph.serverRoutes(snap.files, obs, loaded));
            if (routesRes.ok) {
              snap.routes = routesRes.value;
              hooks.onComplete();
              finished = true;
              snap.ensure = undefined;
              snap.complete = undefined;
              maybeDispose();
              return true;
            }
          }
          if (!finished) bgPromise = undefined;
          return res.ok ? res.value : false;
        },
        (err) => {
          bgPromise = undefined;
          if (checkCancel() || hooks.onError(err)) return false;
          throw err;
        },
      );
    }
    return bgPromise;
  };
  const finishFg = async (): Promise<boolean> => {
    if (!(await complete(false)) && !finished && !isStale()) await complete(false);
    return !isStale();
  };
  const isDerived = (p: string, req?: Request) => (req && wantsMarkdown(req, snap.detector)) || DERIVED_RE.test(p);

  snap.liveOutputs = lazy.liveOutputs;
  snap.complete = () => complete(true);
  snap.ensure = async (effPath: string, req?: Request): Promise<boolean> => {
    if (phase() === "current") return true;
    if (isStale()) return false;
    if (isDerived(effPath, req)) return finishFg();

    let decoded = effPath;
    try {
      decoded = decodeURIComponent(effPath);
    } catch {
      // Keep raw pathname when percent-encoding is malformed; static guard handles 404.
    }
    let out = "";
    try {
      out = filename(decoded);
    } catch {
      // Unmappable path falls through to route matching / finishFg.
    }

    const awaitPendingPage = async (): Promise<boolean> => {
      const pendingTask = out ? lazy.awaitPage?.(out) : undefined;
      if (pendingTask) await pendingTask;
      return !isStale();
    };
    let matchedByDiscovery = true;
    let forceRouteSync = false;
    if (lazy.ensurePath && lazy.hasPendingRoutes?.()) {
      const discovered = await runInGraph(() => lazy.ensurePath!(effPath));
      if (!discovered.ok) return false;
      matchedByDiscovery = discovered.value.matched;
      forceRouteSync = discovered.value.routesChanged;
    }

    if (!(await awaitPendingPage())) return false;
    if (!(await syncRoutes(forceRouteSync))) return false;

    let builtOnDemand = false;
    if (out && lazy.remaining.has(out)) {
      const prevMan = snap.files.get(manifestPath);
      const built = await runInGraph(() => lazy.ensurePage(out));
      if (!built.ok) return false;
      if (snap.files.get(manifestPath) !== prevMan && !(await syncRoutes(true))) return false;
      builtOnDemand = true;
    }

    const isLive = Boolean(out && lazy.isLiveOutput?.(out));
    if (isLive) {
      if (!(await awaitPendingPage())) return false;
      if (!match(snap.routes, effPath) && !(await syncRoutes(true))) return false;
      if (!match(snap.routes, effPath)) return finishFg();
    }
    if (builtOnDemand) return !isStale();

    const matchedRoute = match(snap.routes, effPath);
    if (matchedRoute?.route.page && lazy.hasAutoIslands?.()) return finishFg();
    if (matchedByDiscovery && (matchedRoute || (!isLive && out && snap.files.has(out)))) return !isStale();
    return finishFg();
  };
}

export function renderSnapshot(
  snapshot: Snapshot,
  path: string,
  req: Request,
  isCurrent: () => boolean,
  client?: ClientInfo,
) {
  const found = match(snapshot.routes, path);
  const dec = path.includes("%") ? decodePathname(path) : null;
  const cleanPath = dec && !dec.hasSlash ? dec.normalized : path;
  const staticMatch =
    snapshot.files.has(cleanPath) ||
    snapshot.files.has(
      snapshot.config.trailingSlash
        ? cleanPath + "index.html"
        : cleanPath === "/"
          ? "/index.html"
          : cleanPath + "/index.html",
    );
  if ((found?.route.path.includes(":") || found?.route.path.includes("*")) && staticMatch) return;
  const handler = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
  if (!handler) return;
  snapshot.rendering++;
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    snapshot.rendering--;
    if (!snapshot.rendering && !isCurrent()) snapshot.graph.dispose();
  };
  return snapshot.graph
    .run(async () => handler(req, found!.params, undefined, client))
    .then(
      (response) => {
        if (!response.headers.has("X-Accel-Buffering") || !response.body) {
          done();
          return response;
        }
        const body = response.body.pipeThrough(new TransformStream({ flush: done, cancel: done } as Transformer));
        return new Response(body, response);
      },
      (error) => {
        done();
        throw error;
      },
    );
}
