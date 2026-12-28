import type { ObservabilityRuntime } from "../batteries/observability";
import { compile } from "../build/build";
import type { Files } from "../core/constants";
import { serverRoutes, type Route } from "../server/live";
import { loadSite } from "../site/load";
import { ensureFrameworkSharing } from "./framework-sharing";

type LoadedSite = Awaited<ReturnType<typeof loadSite>>;

export interface ProjectGraph {
  readonly graph: Bun.ModuleGraph;
  run<T>(fn: () => Promise<T>): Promise<T>;
  compile(options: Parameters<typeof compile>[1]): Promise<Files>;
  loadSite(): Promise<LoadedSite>;
  serverRoutes(files: Files, obs?: ObservabilityRuntime, loaded?: LoadedSite): Promise<Route[]>;
  dispose(): void;
}

/** Create a fresh user-project ModuleGraph that reuses the already-loaded host framework modules. */
export async function createProjectGraph(session: Bun.ModuleGraph, root: string): Promise<ProjectGraph> {
  const runtime = ensureFrameworkSharing();
  const graph = session.run(() => new Bun.ModuleGraph());
  runtime.stateForGraph(graph);
  return {
    graph,
    run: (fn) => graph.run(fn),
    compile: (options) => graph.run(compile, root, options),
    loadSite: () => graph.run(loadSite, root),
    serverRoutes: (files, obs, loaded) => graph.run(serverRoutes, root, files, true, undefined, obs, loaded),
    dispose: () => graph.dispose(),
  };
}
