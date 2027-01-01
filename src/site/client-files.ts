import { realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { refuseServerFiles } from "../core/client-boundary";
import { fwPath } from "../core/fw-path";
import { trimEndSlashes } from "../core/slashes";

/** Bloodjet's own files that may be in a browser bundle. The build refuses every other one. */
const CLIENT_ALLOWLIST = [
  "client/effects.ts",
  "client/forms-client.ts",
  "client/early-input.ts",
  "client/early-replay.ts",
  "client/free-pages.ts",
  "client/islands.ts",
  "client/handle-move.ts",
  "client/late-parts.ts",
  "client/link-intent.ts",
  "client/live-reload.ts",
  "client/navigation.boot.ts",
  "client/navigation.client.ts",
  "client/ask-for-page.ts",
  "client/form-send.ts",
  "client/page-mark.ts",
  "client/page-probe.ts",
  "client/page-probe-dom.ts",
  "client/page-probe-layout.ts",
  "client/compat.ts",
  "client/preact.ts",
  "client/prefetch.ts",
  "client/refresh.client.ts",
  "client/static-host.ts",
  "client/timing.ts",
  "client/visited-pages.ts",
  "client/visitor.ts",
  "batteries/realtime.client.ts",
  "batteries/realtime-sse.client.ts",
  "batteries/realtime-text.client.ts",
  "batteries/uploads.client.ts",
  "batteries/vitals.client.ts",
  "index.tsx",
  "render/navigation.tsx",
  "batteries/i18n.ts",
  "core/constants.ts",
  "core/cookies.ts",
  "core/development.ts",
  "core/form-address.ts",
  "core/http-utils.ts",
  "core/internal.tsx",
  "core/image-layout.ts",
  "core/leave-page.ts",
  "core/own-global.ts",
  "core/own-document.ts",
  "core/page-mark.ts",
  "core/visitor-names.ts",
  "core/document-mark.ts",
  "core/project-state.ts",
  "core/props.ts",
  "core/redirect.ts",
  "core/secrets.ts",
  "core/script-url.ts",
  "core/query.ts",
  "core/slashes.ts",
  "core/start-import.ts",
  "core/signal.ts",
  "routing/admit.ts",
  "routing/route-match.ts",
] as const;

const ALLOWED_SPECIFIERS = new Set([
  "bloodjet",
  "bloodjet/prefetch",
  "bloodjet/forms/client",
  "bloodjet/navigation",
  "bloodjet/navigation/client",
  "bloodjet/realtime/client",
  "bloodjet/uploads/client",
  "bloodjet/observability/client",
  "bloodjet/i18n",
]);

const CONV = /(^|\/)server\/|\.server(\.[^/]+)*$/;
const NODE_MODULES_RE = /(?:^|\/)node_modules\//;
const PKG_SUBPATH_RE = /(?:^|\/)node_modules\/bloodjet\/(?:src|dist)\/(.+)$/;

const stripQuery = (p: string) => p.replaceAll("\\", "/").split(/[?#]/, 1)[0]!;
const isAbsPath = (p: string) => isAbsolute(p) || /^[A-Za-z]:\//.test(p);

function real(p: string): string {
  try {
    return realpathSync(p).replaceAll("\\", "/");
  } catch {
    // A path that doesn't exist yet still needs its real folder: macOS /var/folders is /private/var/folders.
    const parent = dirname(p);
    const resolved = isAbsolute(p) && parent !== p ? join(real(parent), basename(p)) : p;
    return resolved.replaceAll("\\", "/");
  }
}

const PKG_ROOT = resolve(import.meta.dir, "../..");
const BLOODJET_DIRS = [join(PKG_ROOT, "src"), join(PKG_ROOT, "dist")].map(real);

const ALLOWED_REL_PATHS = new Set<string>();
const ALLOWED_REAL_PATHS = new Set<string>();
for (const entry of CLIENT_ALLOWLIST) {
  const jsEntry = entry.replace(/\.tsx?$/, ".js");
  ALLOWED_REL_PATHS.add(entry);
  ALLOWED_REL_PATHS.add(jsEntry);
  ALLOWED_REAL_PATHS.add(real(join(PKG_ROOT, "src", entry)));
  ALLOWED_REAL_PATHS.add(real(join(PKG_ROOT, "dist", jsEntry)));
}

function relToRoot(p: string, root: string): string {
  if (!isAbsPath(p)) return p;
  const rp = real(p);
  const rr = trimEndSlashes(real(root));
  if (/^[A-Za-z]:\//.test(rp) && /^[A-Za-z]:\//.test(rr)) {
    const lowP = rp.toLowerCase();
    const lowR = rr.toLowerCase();
    if (lowP.startsWith(lowR + "/")) return rp.slice(rr.length + 1);
    return rp;
  }
  return relative(rr, rp).replaceAll("\\", "/");
}

function deny(target: string, by?: string): never {
  throw new Error(
    `Server-only "${target}" cannot be imported in a browser bundle${by ? ` (from ${by})` : ""}, because every visitor could read its code. ` +
      "Move what the browser needs to a file of its own.",
  );
}

/** What `bloodjet` exports that takes code of the server at the top of a file. */
const SERVER_NAMES = ["personal", "withMeta", "withStyle", "enhance"];
/** For each file that imports `bloodjet`, an entry of its own. In it these names only have to be recognized. */
const ENTRY_FOR = "bloodjet-for";
const markOf = (name: string) => `bloodjet-server-only-${name}.`;
const ownEntry = () =>
  `export * from ${JSON.stringify(fwPath(import.meta.dir, "../index.tsx"))};` +
  SERVER_NAMES.map((name) => `export function ${name}() { throw new Error("${markOf(name)}"); }`).join("");

const cantCheck = (reason: string) =>
  new Error(`The browser bundle was stopped, because Bloodjet can't check it for code of the server: ${reason}.`);

/** The path of a file of Bloodjet in its package. Undefined for any other file. */
function pathInBloodjet(path: string): string | undefined {
  const file = real(path);
  const dir = BLOODJET_DIRS.find((dir) => file.startsWith(dir + "/"));
  return dir ? file.slice(dir.length + 1) : PKG_SUBPATH_RE.exec(file)?.[1];
}

/** An import of the file behind "bloodjet", by its path or an alias, would get around the entry of its own. */
function refuseOtherWays({ inputs }: Bun.BuildMetafile, indexFiles: ReadonlySet<string>): void {
  for (const [file, { imports }] of Object.entries(inputs)) {
    if (file.startsWith(`${ENTRY_FOR}:`)) continue;
    // For a lazy import the path is that of a chunk.
    const found = imports.find((one: { path: string; entryPoint?: string }) =>
      indexFiles.has(resolve(one.entryPoint ?? one.path)),
    );
    if (!found || pathInBloodjet(resolve(file))) continue;
    throw new Error(
      `"${resolve(file)}" imports "${found.original ?? found.path}" into a browser bundle, which is the file of "bloodjet". Import it as "bloodjet", so that code of the server can be kept out.`,
    );
  }
}

/**
 * Bun leaves out what nothing uses. So where one of the names is still there, the code that was given to it is too.
 * A bundle of `dev` holds every import whole, also one that uses a single name of it, so `onUnsure` can ask for another.
 */
async function refuseServerNames(
  { success, outputs, metafile }: Bun.BuildOutput,
  indexFiles: ReadonlySet<string>,
  onUnsure?: () => void,
): Promise<void> {
  // A build that failed says why itself.
  if (!success) return;
  if (!metafile) throw cantCheck("it has no metafile");
  refuseOtherWays(metafile, indexFiles);
  for (const [path, { inputs }] of Object.entries(metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(inputs)) {
      if (!bytesInOutput || !input.startsWith(`${ENTRY_FOR}:`)) continue;
      const code = await outputs.find((output) => output.path === path)?.text();
      if (!code) throw cantCheck(`it has no text for ${path}`);
      const used = SERVER_NAMES.filter((name) => code.includes(markOf(name)));
      const file = input.slice(ENTRY_FOR.length + 1);
      if (used.length < SERVER_NAMES.length) {
        for (const name of used) deny(`${name}() of bloodjet`, file);
      } else if (onUnsure) {
        onUnsure();
      } else {
        throw new Error(
          `"${file}" takes all of "bloodjet" into a browser bundle, also what only the server may have. Import the names it needs, such as import { Image } from "bloodjet".`,
        );
      }
    }
  }
}

/** Gives the path of a file of Bloodjet in its package. */
function checkResolvedPath(rawPath: string, root: string, by?: string): string | undefined {
  const clean = stripQuery(rawPath);
  const rp = real(clean);

  const own = pathInBloodjet(rp);
  if (own !== undefined) {
    if (!ALLOWED_REAL_PATHS.has(rp) && !ALLOWED_REL_PATHS.has(own)) deny(`bloodjet/${own}`, by);
    return own;
  }

  if (!NODE_MODULES_RE.test(rp) && CONV.test(relToRoot(rp, root))) {
    deny(relToRoot(rp, root), by);
  }
  return undefined;
}

export const CLIENT_CSS_ASSET_EXTS = new Set([
  ".woff2",
  ".woff",
  ".ttf",
  ".otf",
  ".eot",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".svg",
  ".ico",
  ".cur",
]);

function isInsideDir(target: string, dir: string): boolean {
  const base = trimEndSlashes(dir);
  if (/^[A-Za-z]:\//.test(target) && /^[A-Za-z]:\//.test(base)) {
    return target.toLowerCase().startsWith(base.toLowerCase() + "/");
  }
  return target.startsWith(base + "/");
}

function denyCssAsset(reason: string, target: string, by?: string): never {
  throw new Error(`Disallowed CSS asset "${target}": ${reason}${by ? ` (from ${by})` : ""}`);
}

function assertCleanRel(rel: string, label: string, by?: string): void {
  if (!rel || rel.split("/").some((seg) => seg.startsWith("."))) {
    denyCssAsset("hidden files and directories are not allowed", label, by);
  }
  if (CONV.test(rel)) {
    denyCssAsset("server-only files cannot be referenced from client CSS", label, by);
  }
}

export function assertClientCssAsset(
  rawPath: string,
  root: string,
  by?: string,
  virtual = false,
  label?: string,
  kind: "asset" | "css" = "asset",
): void {
  const clean = stripQuery(rawPath);
  const display = label ?? clean;
  const lexicalAbs = resolve(clean).replaceAll("\\", "/");
  const realRoot = trimEndSlashes(real(root));
  const lexicalRoot = trimEndSlashes(resolve(root).replaceAll("\\", "/"));
  const rp = virtual ? lexicalAbs : real(clean);

  for (const dir of BLOODJET_DIRS) {
    if (rp === dir || isInsideDir(rp, dir)) {
      denyCssAsset("cannot read Bloodjet internal files", label ?? `bloodjet/${rp.slice(dir.length + 1)}`, by);
    }
  }
  const pkgMatch = PKG_SUBPATH_RE.exec(rp);
  if (pkgMatch) denyCssAsset("cannot read Bloodjet internal files", label ?? `bloodjet/${pkgMatch[1]!}`, by);

  const allowedExt = (p: string) => {
    const ext = extname(p).toLowerCase();
    return kind === "css" ? ext === ".css" : CLIENT_CSS_ASSET_EXTS.has(ext);
  };
  if (!allowedExt(lexicalAbs) || !allowedExt(rp)) {
    denyCssAsset(
      kind === "css"
        ? "only .css files are allowed in client CSS @import"
        : "only font and image files are allowed in client CSS url()",
      display,
      by,
    );
  }

  const nmBase = isInsideDir(lexicalAbs, `${lexicalRoot}/node_modules`)
    ? `${lexicalRoot}/node_modules`
    : isInsideDir(lexicalAbs, `${realRoot}/node_modules`)
      ? `${realRoot}/node_modules`
      : null;

  if (nmBase) {
    const afterNm = lexicalAbs.slice(nmBase.length + 1);
    const parts = afterNm.split("/");
    const pkgParts = parts[0]?.startsWith("@") ? 2 : 1;
    if (parts.length > pkgParts && parts.slice(0, pkgParts).every((s) => s && !s.startsWith("."))) {
      const pkgName = parts.slice(0, pkgParts).join("/");
      const lexPkgRel = parts.slice(pkgParts).join("/");
      const realPkgRoot = trimEndSlashes(real(`${nmBase}/${pkgName}`));
      if (isInsideDir(rp, realPkgRoot)) {
        const realPkgRel = rp.slice(realPkgRoot.length + 1);
        assertCleanRel(realPkgRel, display, by);
        assertCleanRel(lexPkgRel, display, by);
        return;
      }
      denyCssAsset("path escapes its node_modules package directory", display, by);
    }
  }

  const inRealRoot = isInsideDir(rp, realRoot);
  if (inRealRoot || (virtual && isInsideDir(lexicalAbs, lexicalRoot))) {
    const rel = inRealRoot ? rp.slice(realRoot.length + 1) : lexicalAbs.slice(lexicalRoot.length + 1);
    assertCleanRel(rel, label ?? rel, by);
    return;
  }

  denyCssAsset("path resolves outside the project root", display, by);
}

function resolveCandidate(clean: string, importer: string): string {
  const dir = importer && isAbsPath(importer) ? dirname(importer) : "";
  if (dir) {
    try {
      return Bun.resolveSync(clean, dir);
    } catch {
      // Synthetic path or unresolved specifier: fall back to lexical path join.
    }
    return isAbsPath(clean) ? clean : resolve(dir, clean);
  }
  return clean;
}

export const serverOnlyPlugin = (root = process.cwd(), onUnsure?: () => void): Bun.BunPlugin => ({
  name: "bloodjet-server-only",
  target: "browser",
  setup(b) {
    /** The file behind "bloodjet", under each path that this bundle has for it. */
    const indexFiles = new Set<string>();
    b.onResolve({ filter: /.*/ }, ({ path, importer }) => {
      const clean = stripQuery(path);
      if (clean === "server-only" || clean === "bloodjet/server-only") deny(path, importer);
      if (clean === "bloodjet" || clean.startsWith("bloodjet/")) {
        if (!ALLOWED_SPECIFIERS.has(clean)) deny(path, importer);
        return clean === "bloodjet" && importer ? { path: importer, namespace: ENTRY_FOR } : undefined;
      }
      const normImporter = importer ? stripQuery(importer) : "";
      const fromNodeModules = NODE_MODULES_RE.test(normImporter);
      if (isAbsPath(clean) || (!fromNodeModules && (clean.startsWith("./") || clean.startsWith("../")))) {
        checkResolvedPath(resolveCandidate(clean, normImporter), root, importer);
      }
      return undefined;
    });
    b.onLoad({ filter: /.*/, namespace: ENTRY_FOR }, () => ({ loader: "js", contents: ownEntry() }));
    b.onEnd(async (result) => {
      await refuseServerNames(result, indexFiles, onUnsure);
      if (result.success) await refuseServerFiles(result);
    });
    b.onLoad({ filter: /.*/ }, ({ path, namespace }) => {
      if (namespace && namespace !== "file") return undefined;
      if (/^index\./.test(checkResolvedPath(path, root) ?? "")) indexFiles.add(resolve(path));
      return undefined;
    });
  },
});
