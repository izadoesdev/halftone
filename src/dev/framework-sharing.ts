import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { options as preactOptions } from "preact";
import { IS_DIST, resolveDevBloodjetExport } from "../core/fw-path";
import {
  configureProjectRuntime,
  createProjectState,
  getProjectRuntime,
  type ProjectRuntime,
  type ProjectState,
} from "../core/project-state";

type HostModule = Record<string, unknown>;
const FRAMEWORK_NAMESPACE = "bj-fw";

export function buildPackagePathFilter(packageDir: string, isWindows = process.platform === "win32"): RegExp {
  const normalized = packageDir.replaceAll("\\", "/").replace(/\/?$/, "/");
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("/", "[\\\\/]");
  return new RegExp(`^(?:${escaped}|\\.\\.?[\\\\/])`, isWindows ? "i" : "");
}

function isResolveMiss(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT" || code === "ENOTDIR";
}

export function ensureFrameworkSharing(): ProjectRuntime {
  const existing = getProjectRuntime();
  if (existing) return existing;

  const isWindows = process.platform === "win32";
  const normalizePath = (filePath: string) => {
    const slashed = filePath.replaceAll("\\", "/");
    return isWindows ? slashed.toLowerCase() : slashed;
  };
  const toRealPath = (filePath: string) => {
    try {
      return realpathSync(filePath).replaceAll("\\", "/");
    } catch (error) {
      if (isResolveMiss(error)) return filePath.replaceAll("\\", "/");
      throw error;
    }
  };

  // Derive shared roots from facts: Bloodjet's own src/ folder and preact's package folder.
  const frameworkSrc = normalizePath(toRealPath(resolve(import.meta.dir, ".."))) + "/";
  const frameworkPackage = toRealPath(resolve(import.meta.dir, "../..")) + "/";
  const frameworkPackageNorm = normalizePath(frameworkPackage);
  const preactPackage =
    normalizePath(toRealPath(dirname(Bun.resolveSync("preact/package.json", import.meta.dir)))) + "/";
  const isFrameworkPath = (filePath: string) => {
    const normalized = normalizePath(filePath);
    return normalized.startsWith(frameworkSrc) || normalized.startsWith(preactPackage);
  };

  const graphStates = new WeakMap<object, ProjectState>();
  const stateForGraph = (graph: object) => {
    let state = graphStates.get(graph);
    if (!state) {
      state = createProjectState();
      graphStates.set(graph, state);
    }
    return state;
  };

  const runInHost = AsyncLocalStorage.snapshot();
  const hostModules = new Map<string, HostModule | Promise<HostModule>>();
  const bareSpecifierByAbsPath = new Map<string, string>();
  const resolvedBareCache = new Map<string, string | null>();

  const COMPAT_PATH_RE = /[\\/]preact[\\/]compat(?:[\\/]|$)/;
  let compatOptionsScoped = false;

  const markCompatIfActive = () => {
    const active = getProjectRuntime()?.currentState();
    if (active) active.usesCompat = true;
  };

  const loadHostModule = (absPath: string): HostModule | Promise<HostModule> => {
    const isCompat = COMPAT_PATH_RE.test(absPath);
    if (isCompat) markCompatIfActive();
    const cached = hostModules.get(absPath);
    if (cached) return cached;
    const specifier = bareSpecifierByAbsPath.get(absPath) ?? absPath;
    const opts = preactOptions as unknown as Record<string, unknown>;
    const captureCompatHooks = isCompat && !compatOptionsScoped;
    if (captureCompatHooks) compatOptionsScoped = true;
    const optionsBefore = captureCompatHooks ? new Map<string, unknown>(Object.entries(opts)) : undefined;
    const loading = Promise.resolve()
      .then(() => runInHost(() => import(specifier) as Promise<HostModule>))
      .then(
        (mod) => {
          if (optionsBefore) {
            for (const [key, compatHook] of Object.entries(opts)) {
              const baseHook = optionsBefore.get(key);
              if (typeof compatHook !== "function" || compatHook === baseHook) continue;
              opts[key] = (...args: unknown[]) => {
                const target = getProjectRuntime()?.currentState()?.usesCompat ? compatHook : baseHook;
                return typeof target === "function" ? (target as (...a: unknown[]) => unknown)(...args) : undefined;
              };
            }
          }
          hostModules.set(absPath, mod);
          return mod;
        },
        (error) => {
          if (captureCompatHooks) compatOptionsScoped = false;
          hostModules.delete(absPath);
          throw error;
        },
      );
    hostModules.set(absPath, loading);
    return loading;
  };

  const resolveFrameworkPath = (specifier: string, baseDir: string, bareSpecifier?: string): string | null => {
    try {
      const realPath = toRealPath(Bun.resolveSync(specifier, baseDir));
      if (!isFrameworkPath(realPath)) return null;
      if (bareSpecifier && !bareSpecifierByAbsPath.has(realPath)) {
        bareSpecifierByAbsPath.set(realPath, bareSpecifier);
      }
      return realPath;
    } catch (error) {
      if (isResolveMiss(error)) return null;
      throw error;
    }
  };

  const runtime: ProjectRuntime = {
    stateForGraph,
    currentState: () => (Bun.ModuleGraph.current ? stateForGraph(Bun.ModuleGraph.current) : undefined),
    importUserModule: <T>(specifier: string) =>
      Bun.ModuleGraph.current ? Bun.ModuleGraph.current.import<T>(specifier) : (import(specifier) as Promise<T>),
    resolveShared: (absPath: string, bareSpecifier?: string) => {
      const realPath = toRealPath(absPath);
      if (!isFrameworkPath(realPath)) return { path: absPath };
      if (bareSpecifier && !bareSpecifierByAbsPath.has(realPath)) {
        bareSpecifierByAbsPath.set(realPath, bareSpecifier);
      }
      return { path: realPath, namespace: FRAMEWORK_NAMESPACE };
    },
    probeExports: async (resolvedPath: string) => {
      const probeGraph = new Bun.ModuleGraph();
      try {
        return Object.keys(await probeGraph.import<HostModule>(resolvedPath));
      } finally {
        probeGraph.dispose();
      }
    },
  };
  configureProjectRuntime(runtime);

  // Bun 1.5.0 invokes runtime onResolve with Bun.ModuleGraph.current === undefined and
  // AsyncLocalStorage.getStore() === undefined, so sharing is purely path-based with no global counter.
  const packagePathFilter = buildPackagePathFilter(frameworkPackage, isWindows);
  Bun.plugin({
    name: "bloodjet-framework-share",
    setup(build) {
      build.onResolve({ filter: /^(?:preact(?:\/.*)?|bloodjet(?:\/.*)?)$/ }, ({ path, importer, resolveDir }) => {
        // Bun.resolveSync(spec, dir) sets importer === resolveDir; never rewrite it to a virtual namespace.
        if (!importer || importer === resolveDir || isFrameworkPath(importer)) return undefined;
        let realPath = resolvedBareCache.get(path);
        if (realPath === undefined) {
          if (!IS_DIST && (path === "bloodjet" || path.startsWith("bloodjet/"))) {
            const devTarget = resolveDevBloodjetExport(path);
            if (devTarget) {
              realPath = toRealPath(devTarget);
              if (!bareSpecifierByAbsPath.has(realPath)) bareSpecifierByAbsPath.set(realPath, devTarget);
            } else {
              realPath = null;
            }
          } else {
            realPath = resolveFrameworkPath(path, import.meta.dir, path);
          }
          resolvedBareCache.set(path, realPath);
        }
        return realPath ? { path: realPath, namespace: FRAMEWORK_NAMESPACE } : undefined;
      });

      const resolvePackagePath = ({
        path,
        importer,
        resolveDir,
      }: {
        path: string;
        importer: string;
        resolveDir?: string;
      }) => {
        if (importer && importer === resolveDir) return undefined;
        const fromFile = importer?.startsWith("bj-client-proxy:")
          ? importer.slice("bj-client-proxy:".length)
          : (importer ?? "");
        if (
          (path.startsWith(".") && !normalizePath(fromFile).startsWith(frameworkPackageNorm)) ||
          (fromFile && isFrameworkPath(fromFile))
        ) {
          return undefined;
        }
        const realPath = resolveFrameworkPath(path, fromFile ? dirname(fromFile) : import.meta.dir);
        return realPath ? { path: realPath, namespace: FRAMEWORK_NAMESPACE } : undefined;
      };
      build.onResolve({ filter: packagePathFilter }, resolvePackagePath);
      build.onResolve({ filter: packagePathFilter, namespace: "bj-client-proxy" }, resolvePackagePath);

      build.onLoad({ filter: /.*/, namespace: FRAMEWORK_NAMESPACE }, ({ path }) => {
        const mod = loadHostModule(path);
        return mod instanceof Promise
          ? mod.then((exports) => ({ exports, loader: "object" as const }))
          : { exports: mod, loader: "object" };
      });
    },
  });

  return runtime;
}
