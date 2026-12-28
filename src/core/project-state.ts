import type { Mode } from "./internal";

export type RegisteredClient = {
  path: string;
  mode: Mode;
  client?: string;
  exportName?: string;
  wantsProps?: boolean;
  ref?: unknown;
  name?: string;
  owner?: string;
  suffix?: string;
  builtin?: string;
};

export type DiscoveredIsland = {
  path: string;
  mode: Mode;
  ref?: unknown;
  name?: string;
  suffix?: string;
};

export interface ProjectState {
  readonly registeredClients: Map<string, RegisteredClient>;
  readonly islandRegistry: Map<string, DiscoveredIsland[]>;
  readonly ordinals: Map<string, number>;
  readonly loggedIssues: Set<string>;
  cacheTrace: boolean;
  readonly cssGraphId: symbol;
  usesCompat: boolean;
  fwLen?: Record<string, number>;
}

export interface ProjectRuntime {
  stateForGraph: (graph: object) => ProjectState;
  currentState: () => ProjectState | undefined;
  importUserModule: <T>(specifier: string) => Promise<T>;
  resolveShared: (absPath: string, bareSpec?: string) => { path: string; namespace?: string };
  probeExports: (resolvedPath: string) => Promise<string[]>;
}

const builtinClients = new Map<string, RegisteredClient>();

/** Register a framework-owned built-in client (e.g. realtime <Live>) once for every project state. */
export function registerBuiltinClient(key: string, client: RegisteredClient): void {
  builtinClients.set(key, client);
}

/** Create an isolated mutable state object for one project build/graph. */
export function createProjectState(): ProjectState {
  return {
    registeredClients: new Map(),
    islandRegistry: new Map(),
    ordinals: new Map(),
    loggedIssues: new Set(),
    cacheTrace: false,
    cssGraphId: Symbol("bloodjet.cssGraph"),
    usesCompat: false,
  };
}

const hostState: ProjectState = /* @__PURE__ */ createProjectState();

// Single process-wide record so isolated publish() or duplicate module evaluations share one runtime and WeakMap.
const PROJECT_RUNTIME_KEY = Symbol.for("bloodjet.projectRuntime");

export function getProjectRuntime(): ProjectRuntime | undefined {
  return (globalThis as Record<symbol, ProjectRuntime | undefined>)[PROJECT_RUNTIME_KEY];
}

export function configureProjectRuntime(runtime: ProjectRuntime): void {
  (globalThis as Record<symbol, ProjectRuntime | undefined>)[PROJECT_RUNTIME_KEY] = runtime;
}

/** Return the active project's mutable state (one host instance in production, one per graph in dev). */
export function projectState(): ProjectState {
  return getProjectRuntime()?.currentState() ?? hostState;
}

/** Return all registered clients for the active project, including lazily-loaded framework built-ins. */
export function listRegisteredClients(state = projectState()): RegisteredClient[] {
  if (!builtinClients.size) return [...state.registeredClients.values()];
  return [...builtinClients.values(), ...state.registeredClients.values()];
}

/** Import a user project module into the active project graph (or host runtime in production). */
export function importUserModule<T = Record<string, unknown>>(specifier: string): Promise<T> {
  const runtime = getProjectRuntime();
  return runtime ? runtime.importUserModule<T>(specifier) : (import(specifier) as Promise<T>);
}

/** Hand an already-resolved framework or Preact module path to the shared framework loader when active. */
export function resolveSharedFramework(absPath: string, bareSpec?: string): { path: string; namespace?: string } {
  const runtime = getProjectRuntime();
  return runtime ? runtime.resolveShared(absPath, bareSpec) : { path: absPath };
}

/** Read a module's exported keys in a disposable graph when dev graph sharing is active. */
export function probeModuleExports(resolvedPath: string): Promise<string[]> {
  const runtime = getProjectRuntime();
  return runtime
    ? runtime.probeExports(resolvedPath)
    : (import(resolvedPath) as Promise<Record<string, unknown>>).then(Object.keys);
}
