import type { ContentFileTable } from "../content/content-files";
import type { Mode, PersonalPart } from "./internal";
import { toNative } from "./slashes";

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

export type RegisteredCollection = {
  dir: string;
  listFiles(): string[];
  /** The addresses of the images and other files that its entries use. */
  listUsedFiles(): Promise<{ images: string[]; files: string[] }>;
  /** What a server needs to show each entry: the entries themselves, drafts too, and the files that they name. */
  listServerFiles(): Promise<{ entries: string[]; table: ContentFileTable }>;
};

export interface ProjectState {
  readonly registeredClients: Map<string, RegisteredClient>;
  readonly islandRegistry: Map<string, DiscoveredIsland[]>;
  /** Every "use client" file, with the island files whose components it passes on to its importers. */
  readonly clientModules: Map<string, Set<string>>;
  /** Modules Bloodjet imported itself for server-rendered content, such as the components an MDX file uses. */
  readonly serverImports: Set<string>;
  /** Each content collection, by its folder and patterns. */
  readonly collections: Map<string, RegisteredCollection>;
  /** Each `personal()` by its name. A page that is kept names its parts, so any process can make them. */
  readonly personalParts: Map<string, PersonalPart>;
  /** Addresses where a bucket or a web server gives out what visitors sent. */
  readonly fileAddresses: Set<string>;
  siteOrigin: string | undefined;
  /** The names of the stores that the site keeps in `.data/`. */
  readonly diskStores: Set<string>;
  readonly ordinals: Map<string, number>;
  readonly loggedIssues: Set<string>;
  /** What was said about values from data that don't work, by what it is about, see value-warning.ts. */
  readonly valueWarnings: Map<string, string>;
  /** What was said about rows of data that have no page. */
  readonly lostRows: Set<string>;
  cacheTrace: boolean;
  readonly cssGraphId: symbol;
  usesCompat: boolean;
}

export interface ProjectRuntime {
  stateForGraph: (graph: object) => ProjectState;
  currentState: () => ProjectState | undefined;
  importUserModule: <T>(specifier: string) => Promise<T>;
  resolveShared: (absPath: string, bareSpec?: string) => { path: string; namespace?: string };
  probeExports: (resolvedPath: string) => Promise<string[]>;
}

const builtinClients = new Map<string, RegisteredClient>();

export function registerBuiltinClient(key: string, client: RegisteredClient): void {
  builtinClients.set(key, client);
}

export function createProjectState(): ProjectState {
  return {
    registeredClients: new Map(),
    islandRegistry: new Map(),
    clientModules: new Map(),
    serverImports: new Set(),
    collections: new Map(),
    personalParts: new Map(),
    fileAddresses: new Set(),
    siteOrigin: undefined,
    diskStores: new Set(),
    ordinals: new Map(),
    loggedIssues: new Set(),
    valueWarnings: new Map(),
    lostRows: new Set(),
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

export function projectState(): ProjectState {
  return getProjectRuntime()?.currentState() ?? hostState;
}

/** The folder of each content collection, its entries, and the files that they name. */
export async function listServerContent() {
  const collections = [...projectState().collections.values()];
  const lists = await Promise.all(collections.map((one) => one.listServerFiles()));
  const table: ContentFileTable = Object.assign({}, ...lists.map((list) => list.table));
  return {
    dirs: collections.map(({ dir }) => dir),
    entries: [...new Set(lists.flatMap((list) => list.entries))],
    table,
  };
}

export function listRegisteredClients(state = projectState()): RegisteredClient[] {
  if (!builtinClients.size) return [...state.registeredClients.values()];
  return [...builtinClients.values(), ...state.registeredClients.values()];
}

/** With the path as Bun writes it, or a file that other code of the site imports too would run twice on Windows. */
export function importUserModule<T = Record<string, unknown>>(file: string): Promise<T> {
  const runtime = getProjectRuntime();
  const path = toNative(file);
  return runtime ? runtime.importUserModule<T>(path) : (import(path) as Promise<T>);
}

export function resolveSharedFramework(absPath: string, bareSpec?: string): { path: string; namespace?: string } {
  const runtime = getProjectRuntime();
  return runtime ? runtime.resolveShared(absPath, bareSpec) : { path: absPath };
}

export function probeModuleExports(resolvedPath: string): Promise<string[]> {
  const runtime = getProjectRuntime();
  return runtime
    ? runtime.probeExports(resolvedPath)
    : (import(resolvedPath) as Promise<Record<string, unknown>>).then(Object.keys);
}
