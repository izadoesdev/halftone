import { writeWarn } from "../core/terminal";
import { getProjectRuntime, resolveSharedFramework } from "../core/project-state";
import { readFileSync } from "node:fs";
import { nodeModulePackageRoot } from "../core/client-boundary";

export const REACT_SPECIFIER = new RegExp(
  "^react(?:-dom(?:/(?:client|server(?:\\.(?:browser|edge|node))?|test-utils))?" +
    "|/(?:jsx-(?:dev-)?runtime|compiler-runtime))?$",
);

/** Preact and its signals. A hook only finds its component when both come from the same copy. */
export const PREACT_SPECIFIER = /^(?:preact|@preact\/signals(?:-core)?)(?:\/|$)/;

export const NEXT_SPECIFIER = /^next(?:\/|$)/;

const NEXT_IMPORT_FIXES: readonly [RegExp, string][] = [
  [/^next\/link$/, 'Use <a href="..."> or Link from "bloodjet/navigation".'],
  [/^next\/image$/, 'Use <Image> from "bloodjet".'],
  [/^next\/(?:navigation|router)$/, 'Use redirect() or notFound from "bloodjet" (or "bloodjet/navigation").'],
  [/^next\/headers$/, "Use request.headers and cookies from the page object ({ request, cookies })."],
  [/^next\/font(?:\/|$)/, 'Use googleFont() or localFont() from "bloodjet/fonts".'],
  [/^next(?:\/|$)/, 'Use Bloodjet built-ins instead of "next/*".'],
];

/** Next.js itself ships the `next` command; a package or file the project wrote to stand in for it doesn't. */
function isNextJs(resolvedPath: string): boolean {
  const packageRoot = nodeModulePackageRoot(resolvedPath);
  if (!packageRoot) return false;
  try {
    const { name, bin } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      name?: string;
      bin?: Record<string, string>;
    };
    return name === "next" && !!bin?.next;
  } catch {
    return true;
  }
}

/** Refuse Next.js. An import the project resolves to its own code (tsconfig paths, a local package) goes through. */
export function checkNextPackage(specifier: string, importer: string | undefined, resolveDir: string | undefined) {
  try {
    if (resolveDir && !isNextJs(Bun.resolveSync(specifier, resolveDir))) return;
  } catch {
    // Nothing resolves: the message below says what to use instead.
  }
  const fix =
    NEXT_IMPORT_FIXES.find(([re]) => re.test(specifier))?.[1] ?? 'Use Bloodjet built-ins instead of "next/*".';
  const where = importer ? ` in "${importer}"` : "";
  throw new Error(
    `Unsupported import "${specifier}"${where}. ${fix} Or point it at your own replacement with "paths" in tsconfig.json.`,
  );
}

export const INCOMPATIBLE_SPECIFIER =
  /^(?:@react-three\/fiber|@react-pdf\/renderer|@ariakit\/react|react-pdf|react-aria-components)(?:\/|$)/;

const INCOMPATIBLE_ERRORS: Record<string, string> = {
  "@react-three/fiber":
    'Bloodjet does not support "@react-three/fiber" (requires React\'s custom Fiber reconciler). ' +
    'Use "three" directly in a ref/useEffect or enhance() instead.',
  "@react-pdf/renderer":
    'Bloodjet does not support "@react-pdf/renderer" (requires React\'s custom Fiber reconciler). ' +
    'Use "pdf-lib" instead.',
  "@ariakit/react":
    'Bloodjet does not support "@ariakit/react" (requires React\'s useInsertionEffect timing before refs). ' +
    'Use "@base-ui/react", "@radix-ui/react-*", or "@headlessui/react" instead.',
  "react-pdf":
    'Bloodjet does not support "react-pdf" (its Suspense worker lifecycle loops under Bloodjet\'s renderer). ' +
    'Use "pdfjs-dist" directly on a <canvas> ref instead.',
};

const warnedPartial = new Set<string>();

export function checkIncompatiblePackage(specifier: string) {
  const pkg = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
  const err = INCOMPATIBLE_ERRORS[pkg];
  if (err) throw new Error(err);
  if (pkg === "react-aria-components" && !warnedPartial.has(pkg)) {
    warnedPartial.add(pkg);
    writeWarn(
      'Bloodjet warning: "react-aria-components" Collection primitives (Tabs, Select, ListBox, Table) are not ' +
        'supported. Use "@base-ui/react", "@radix-ui/react-*", or "@headlessui/react" instead.',
    );
  }
}

import { IS_DIST, fwPath, resolveDevBloodjetExport } from "../core/fw-path";
import { isAbsolute, join, resolve, resolveModule, toNative } from "../core/paths";

const SERVER_SHIM = fwPath(import.meta.dir, "../render/compat-server.ts");

export const REACT_COMPAT_MAP: Record<string, string> = {
  react: "preact/compat",
  "react-dom": "preact/compat",
  "react-dom/client": "preact/compat/client",
  "react-dom/server": SERVER_SHIM,
  "react-dom/server.browser": "preact/compat/server.browser",
  "react-dom/server.edge": SERVER_SHIM,
  "react-dom/server.node": SERVER_SHIM,
  "react-dom/test-utils": "preact/test-utils",
  "react/jsx-runtime": "preact/compat/jsx-runtime",
  "react/jsx-dev-runtime": "preact/compat/jsx-dev-runtime",
  "react/compiler-runtime": "preact/compat/compiler-runtime",
};

const BROWSER_COMPAT_MAP: Record<string, string> = {
  ...REACT_COMPAT_MAP,
  "react-dom/server": "preact/compat/server.browser",
  "react-dom/server.edge": "preact/compat/server.browser",
  "react-dom/server.node": "preact/compat/server.browser",
};

function resolveFrom(specifier: string, primary: string, fallback: string): string {
  if (isAbsolute(specifier)) return specifier;
  try {
    return resolveModule(specifier, primary);
  } catch {
    return resolveModule(specifier, fallback);
  }
}

/** What browser code gets instead of these. Each one imports the real one. */
const OWN_PREACT = new Map([
  ["preact", fwPath(import.meta.dir, "../client/preact.ts")],
  ["preact/compat", fwPath(import.meta.dir, "../client/compat.ts")],
]);

/** A linked package brings its own Preact, which nothing else on the page knows. It gets the site's copy instead. */
function resolveOnePreact(build: Bun.PluginBuilder, lookup: (specifier: string) => string | undefined): void {
  build.onResolve({ filter: PREACT_SPECIFIER }, (wanted) => {
    try {
      const path = lookup(wanted.path);
      return path ? { path: toNative(path) } : undefined;
    } catch {
      return undefined; // Only that package has it, so there is no second copy.
    }
  });
}

/** Browser code gets Preact with Bloodjet's own rules in it, whichever file or package imports it. */
export function resolveBrowserPreact(build: Bun.PluginBuilder, lookup: (specifier: string) => string): void {
  build.onResolve({ filter: /^preact(?:\/compat)?$/ }, ({ path, importer }) => {
    const own = OWN_PREACT.get(path)!;
    return { path: toNative(resolve(importer) === own ? lookup(path) : own) };
  });
  resolveOnePreact(build, lookup);
}

export function reactCompatPlugin(root: string, target: "browser" | "bun" = "browser"): Bun.BunPlugin {
  const map = target === "browser" ? BROWSER_COMPAT_MAP : REACT_COMPAT_MAP;
  const base = resolve(root);
  const cache = new Map<string, string>();
  const lookup = (specifier: string) => {
    let resolved = cache.get(specifier);
    if (!resolved) {
      resolved = resolveFrom(specifier, base, import.meta.dir);
      cache.set(specifier, resolved);
    }
    return resolved;
  };
  return {
    name: "bloodjet-react-compat",
    setup(build) {
      if (target === "browser") resolveBrowserPreact(build, lookup);
      else resolveOnePreact(build, lookup);
      if (!IS_DIST) {
        build.onResolve({ filter: /^bloodjet(?:\/.*)?$/ }, ({ path }) => {
          const devTarget = resolveDevBloodjetExport(path);
          return devTarget ? { path: toNative(devTarget) } : undefined;
        });
      }
      build.onResolve({ filter: NEXT_SPECIFIER }, ({ path, importer, resolveDir }) => {
        checkNextPackage(path, importer, resolveDir);
        return undefined;
      });
      build.onResolve({ filter: INCOMPATIBLE_SPECIFIER }, ({ path }) => {
        checkIncompatiblePackage(path);
        return undefined;
      });
      build.onResolve({ filter: REACT_SPECIFIER }, ({ path }) => {
        const mapped = map[path];
        if (!mapped) return;
        return { path: toNative((target === "browser" && OWN_PREACT.get(mapped)) || lookup(mapped)) };
      });
    },
  };
}

const RUNTIME_KEY = Symbol.for("bloodjet.reactCompat");
let activeRoot = import.meta.dir;

export function enableReactCompat(root?: string) {
  if (root) activeRoot = resolve(root);
  if (process.browser || Reflect.get(globalThis, RUNTIME_KEY)) return;
  Reflect.set(globalThis, RUNTIME_KEY, true);
  Bun.plugin({
    name: "bloodjet-react-compat",
    setup(build) {
      if (!IS_DIST) {
        build.onResolve({ filter: /^bloodjet(?:\/.*)?$/ }, ({ path, importer, resolveDir }) => {
          const devTarget = resolveDevBloodjetExport(path);
          if (!devTarget) return undefined;
          return importer && importer !== resolveDir
            ? resolveSharedFramework(devTarget, devTarget)
            : { path: devTarget };
        });
      }
      build.onResolve({ filter: NEXT_SPECIFIER }, ({ path, importer, resolveDir }) => {
        checkNextPackage(path, importer, resolveDir);
        return undefined;
      });
      build.onResolve({ filter: INCOMPATIBLE_SPECIFIER }, ({ path }) => {
        checkIncompatiblePackage(path);
        return undefined;
      });
      build.onResolve({ filter: REACT_SPECIFIER }, ({ path, importer, resolveDir }) => {
        const mapped = REACT_COMPAT_MAP[path];
        if (!mapped) return;
        const resolved = resolveFrom(mapped, import.meta.dir, activeRoot);
        return importer && importer !== resolveDir ? resolveSharedFramework(resolved, mapped) : { path: resolved };
      });
      resolveOnePreact(build, (specifier) => {
        // A build and the dev server load the site with a shared Preact already.
        return getProjectRuntime() ? undefined : resolveFrom(specifier, import.meta.dir, activeRoot);
      });
    },
  });
}
