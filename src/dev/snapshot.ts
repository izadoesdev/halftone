import type { ObservabilityRuntime } from "../batteries/observability";
import type { LazyBuild } from "../build/build";
import { manifestPath, type Files } from "../core/constants";
import type { ClientInfo } from "../core/request-scope";
import type { Middleware, RealtimeServer, Site } from "../index";
import { wantsMarkdown, type AgentDetector } from "../routing/negotiate";
import { filename, type RouteManifest } from "../routing/route-match";
import type { CompiledRules, MiddlewareMatcher, ResolvedConfig } from "../routing/rules";
import { match, type Route } from "../server/live";
import type { loadSite } from "../site/load";
import type { ProjectGraph } from "./project-graph";

/** A script the page runs and its replacement. With `ids`, the new script replaces only those files. */
export type ScriptSwap = [oldUrl: string, newUrl: string, ids?: string[]];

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
  csp?: import("../site/load").CompiledCsp;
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
  /** The build that `css` and `hmr` change. */
  from?: string;
  hmr?: ScriptSwap[];
  htmlStale?: true;
  hasLlms?: boolean;
  liveOutputs?: ReadonlySet<string>;
  ensure?: (path: string, req?: Request) => Promise<boolean>;
  complete?: () => Promise<boolean>;
};

export type LoadedSite = Awaited<ReturnType<typeof loadSite>>;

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

    let out = "";
    try {
      out = filename(effPath);
    } catch {
      // Unmappable path falls through to route matching / finishFg.
    }

    const awaitPendingPage = async (): Promise<boolean> => {
      const pendingTask = out ? lazy.awaitPage?.(out) : undefined;
      if (pendingTask) await pendingTask;
      return !isStale();
    };
    let forceRouteSync = false;
    if (lazy.ensurePath && lazy.hasPendingRoutes?.()) {
      const discovered = await runInGraph(() => lazy.ensurePath!(effPath));
      if (!discovered.ok) return false;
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
    // Pages emit hashed assets and sharing images, whose own path can be anywhere on the site.
    const emitted = effPath.startsWith(snap.config.localAssetPrefix) || /\.(?:png|jpe?g|webp)$/i.test(effPath);
    if (emitted && !snap.files.has(effPath)) return finishFg();
    return !isStale();
  };
}
