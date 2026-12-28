import { resolveSharedFramework } from "../core/project-state";
import { resolve } from "node:path";

export const REACT_SPECIFIER = new RegExp(
  "^react(?:-dom(?:/(?:client|server(?:\\.(?:browser|edge|node))?|test-utils))?" +
    "|/(?:jsx-(?:dev-)?runtime|compiler-runtime))?$",
);

export const NEXT_SPECIFIER = /^next(?:\/|$)/;

const NEXT_IMPORT_FIXES: readonly [RegExp, string][] = [
  [/^next\/link$/, 'Use <a href="..."> or Link from "bloodjet/navigation".'],
  [/^next\/image$/, 'Use <Image> from "bloodjet".'],
  [/^next\/(?:navigation|router)$/, 'Use redirect() or notFound from "bloodjet" (or "bloodjet/navigation").'],
  [/^next\/headers$/, "Use request.headers and cookies from the page object ({ request, cookies })."],
  [/^next\/font(?:\/|$)/, 'Use googleFont() or localFont() from "bloodjet/fonts".'],
  [/^next(?:\/|$)/, 'Use Bloodjet built-ins instead of "next/*".'],
];

export function checkNextPackage(specifier: string, importer?: string): never {
  const fix =
    NEXT_IMPORT_FIXES.find(([re]) => re.test(specifier))?.[1] ?? 'Use Bloodjet built-ins instead of "next/*".';
  const where = importer ? ` in "${importer}"` : "";
  throw new Error(`Unsupported import "${specifier}"${where}. ${fix}`);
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
    console.warn(
      'Bloodjet warning: "react-aria-components" Collection primitives (Tabs, Select, ListBox, Table) are not ' +
        'supported. Use "@base-ui/react", "@radix-ui/react-*", or "@headlessui/react" instead.',
    );
  }
}

const SERVER_SHIM = resolve(import.meta.dir, "../render/compat-server.ts");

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
  if (specifier.startsWith("/")) return specifier;
  try {
    return Bun.resolveSync(specifier, primary);
  } catch {
    return Bun.resolveSync(specifier, fallback);
  }
}

/** Alias React specifiers to Preact's compat entrypoints during Bun.build(). */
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
      build.onResolve({ filter: NEXT_SPECIFIER }, ({ path, importer }) => {
        checkNextPackage(path, importer);
      });
      build.onResolve({ filter: INCOMPATIBLE_SPECIFIER }, ({ path }) => {
        checkIncompatiblePackage(path);
        return undefined;
      });
      build.onResolve({ filter: REACT_SPECIFIER }, ({ path }) => {
        const mapped = map[path];
        if (!mapped) return;
        return { path: lookup(mapped) };
      });
    },
  };
}

const RUNTIME_KEY = Symbol.for("bloodjet.reactCompat");
let activeRoot = import.meta.dir;

/** Alias React specifiers to Preact's compat entrypoints at Bun server runtime (SSR, build, dev). */
export function enableReactCompat(root?: string) {
  if (root) activeRoot = resolve(root);
  if (process.browser || Reflect.get(globalThis, RUNTIME_KEY)) return;
  Reflect.set(globalThis, RUNTIME_KEY, true);
  Bun.plugin({
    name: "bloodjet-react-compat",
    setup(build) {
      build.onResolve({ filter: NEXT_SPECIFIER }, ({ path, importer }) => {
        checkNextPackage(path, importer);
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
    },
  });
}
