import { loadBuiltCssModules } from "../styles/loaded-css";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Site } from "../index";
import {
  clientLoaderFor,
  clientProxyForModule,
  isBloodjetInternalPath,
  resolveClientModule,
} from "../core/client-boundary";
import { manifestPath, readBuiltManifest, type Files } from "../core/constants";
import { fwPath, projectRoot } from "../core/fw-path";
import { NO_STORE } from "../core/http-utils";
import { jsxPrecompilePlugin } from "../core/jsx-precompile";
import { findInFolder } from "../core/local-file";
import { dockerIgnore, localFileDepCopies, siteNameOf } from "../core/data-folder";
import { realPathOf, refuseReadFolder, REPLACED_FOLDERS } from "../core/project-folders";
import { listServerContent, projectState } from "../core/project-state";
import { writeOut, writeWarn } from "../core/terminal";
import { fileHeaders } from "../http/delivery";
import { scanEndpoints } from "../routing/endpoints";
import { createAgentDetector } from "../routing/negotiate";
import { outputToPath } from "../routing/route-match";
import { diskRouteSource, formatRoutePath, relPath, scanRouteTree } from "../routing/route-scan";
import { cardsOnRequest } from "../render/og";
import type { ResolvedConfig } from "../routing/rules";
import { isPreviewDeployment } from "../seo/head";
import { hasObs, resolveSiteEntry, SQLITE_FILE_RE } from "../site/load";
import { reactCompatPlugin } from "../site/compat";

const TARGETS = ["static", "server", "docker", "binary", "vercel"] as const;
export type SiteFieldTargetRule = "static" | ((site: Site, root: string) => string | null);

/** Exhaustive target-support table for every Site field; adding a new Site field without classifying it fails type checking. */
export const SITE_FIELD_TARGET_SUPPORT: Record<keyof Required<Site>, SiteFieldTargetRule> = {
  pages: "static",
  meta: "static",
  manifest: "static",
  preview: "static",
  origin: "static",
  sitemap: "static",
  robots: "static",
  feeds: "static",
  llms: "static",
  style: "static",
  fonts: "static",
  inlineStyles: "static",
  darkMode: "static",
  assets: "static",
  head: "static",
  bodyAttrs: "static",
  prefetch: "static",
  viewTransitions: "static",
  navigation: "static",
  layout: "static",
  basePath: "static",
  assetPrefix: "static",
  trailingSlash: "static",
  env: "static",
  visitor: "static",
  draftSecret: (s) => (s.draftSecret ? "Site.draftSecret" : null),
  markdown: (s) =>
    typeof s.markdown === "object" && createAgentDetector(s.markdown.userAgentDetection)
      ? "Site.markdown.userAgentDetection"
      : null,
  og: (s) => (s.og?.secret ? "Site.og.secret" : null),
  limits: (s) => (s.limits?.body !== undefined ? "Site.limits.body" : null),
  middleware: (s) => (s.middleware ? "Site.middleware" : null),
  csp: (s) => (s.csp ? "Site.csp" : null),
  observability: (s, root) => (s.observability || hasObs(root) ? "Site.observability" : null),
  allowedOrigins: (s) => (s.allowedOrigins?.length ? "Site.allowedOrigins" : null),
  redirects: (s) => (s.redirects?.length ? "Site.redirects" : null),
  rewrites: (s) => (s.rewrites?.length ? "Site.rewrites" : null),
  headers: (s) => (s.headers?.length ? "Site.headers" : null),
  cache: (s) => (s.cache ? "Site.cache" : null),
  // Only an action asks for it, and a static site has none.
  forms: "static",
  realtime: (s) => (s.realtime ? "Site.realtime" : null),
  trustProxy: (s) => (s.trustProxy !== undefined && s.trustProxy !== false ? "Site.trustProxy" : null),
  images: (s) => (s.images && !s.images.loader ? "Site.images" : null),
  onShutdown: (s) => (s.onShutdown ? "Site.onShutdown" : null),
};

function collectSiteRuntimeReasons(site: Site, root: string): string[] {
  const reasons: string[] = [];
  for (const rule of Object.values(SITE_FIELD_TARGET_SUPPORT)) {
    const reason = rule === "static" ? null : rule(site, root);
    if (reason) reasons.push(reason);
  }
  return reasons;
}
export type DeployTarget = (typeof TARGETS)[number];

export interface DeployOptions {
  root: string;
  distDir: string;
  site: Site;
  config: ResolvedConfig;
  target: string;
  outfile?: string;
  cross?: string;
  quiet?: boolean;
  verifyTimeoutMs?: number;
}

export interface DeployResult {
  target: DeployTarget;
  outDir: string;
  files?: string[];
  warnings?: string[];
}

const MUTATING = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const writeJson = (p: string, v: unknown) => Bun.write(p, JSON.stringify(v, null, 2) + "\n");
const copyKeys = (src: string, dst: string, keys: string[]) =>
  Promise.all(keys.map((k) => Bun.write(resolve(dst, k.slice(1)), Bun.file(resolve(src, k.slice(1))))));

function relImport(fromFile: string, toFile: string): string {
  const realDir = realPathOf(dirname(fromFile));
  const realTarget = realPathOf(toFile);
  const rel = relative(realDir, realTarget).replaceAll("\\", "/");
  if (isAbsolute(rel) || /^[a-zA-Z]:\//.test(rel)) return realTarget.replaceAll("\\", "/");
  return rel.startsWith(".") ? rel : "./" + rel;
}

// Everything but `path` and the bare object keeps Bun's own value inside the bundle.
const ownMeta = Object.fromEntries(
  ["dir", "dirname", "env", "file", "filename", "main", "require", "resolve", "resolveSync", "url"].map((key) => [
    `import.meta.${key}`,
    `import.meta.${key}`,
  ]),
);

function islandIdPlugin(root: string, distDir: string): Bun.BunPlugin {
  const normRoot = realpathSync(root).replaceAll("\\", "/");
  const normDist = realpathSync(distDir).replaceAll("\\", "/");
  const toStable = (abs: string) => {
    const n = realpathSync(abs).replaceAll("\\", "/");
    return n.startsWith(normRoot + "/") ? n.slice(normRoot.length) : n;
  };
  const cssModules = loadBuiltCssModules(distDir);
  const clientFiles = new Set<string>();
  const nmProxies = new Map<string, string>();
  // The server's source map holds these names, so they are places in the site and not on the build machine.
  const files = new Map<string, string>();
  const proxyFor = (file: string, source: string) => {
    const id = toStable(file);
    const proxy = clientProxyForModule(file, source, id, "\0bj-raw:" + id, '"bloodjet:index"');
    if (!proxy) return null;
    files.set(id, file);
    clientFiles.add(id);
    return proxy;
  };
  return {
    name: "bloodjet-stable-island-ids",
    setup(build) {
      if (cssModules)
        build.onLoad({ filter: /\.module\.css$/ }, (args) => {
          const classMap = cssModules[toStable(args.path).slice(1)];
          return classMap ? { contents: `export default ${JSON.stringify(classMap)};`, loader: "js" } : undefined;
        });
      build.onResolve({ filter: /^bloodjet:index$/ }, () => ({ path: fwPath(import.meta.dir, "../index.tsx") }));
      build.onResolve({ filter: /^\0bj-raw:/ }, (args) => ({
        path: args.path.slice("\0bj-raw:".length),
        namespace: "bj-raw",
      }));
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.namespace === "bj-raw") return undefined;
        const hit = resolveClientModule(args.path, args.importer, args.resolveDir, clientFiles);
        if (!hit || !/[\\/]node_modules[\\/]/.test(hit.resolved)) return undefined;
        const id = toStable(hit.resolved);
        const proxy = proxyFor(hit.resolved, readFileSync(hit.resolved, "utf8"));
        if (!proxy) return undefined;
        nmProxies.set(id, proxy);
        return { path: id, namespace: "bj-client-nm" };
      });
      build.onLoad({ filter: /.*/, namespace: "bj-client-nm" }, (args) => {
        const proxy = nmProxies.get(args.path);
        return proxy ? { contents: proxy, loader: "js", resolveDir: dirname(files.get(args.path)!) } : undefined;
      });
      build.onLoad({ filter: /.*/, namespace: "bj-raw" }, async (args) => {
        const file = files.get(args.path)!;
        const text = await Bun.file(file).text();
        return { contents: text, loader: clientLoaderFor(file), resolveDir: dirname(file) };
      });
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        const p = args.path.replaceAll("\\", "/");
        if (isBloodjetInternalPath(args.path) || p.includes("/.bloodjet/") || p.startsWith(normDist + "/")) return;
        const inRoot = p.startsWith(normRoot + "/");
        if (!inRoot || p.includes("/node_modules/")) return;
        const text = await Bun.file(args.path).text();
        const id = toStable(args.path);
        const proxy = proxyFor(args.path, text);
        if (proxy) clientFiles.add(args.path);
        if (proxy !== null) return { contents: proxy, loader: "js" };
        if (!text.includes("import.meta")) return;
        const clients: Record<string, string> = {};
        for (const [, , spec] of text.matchAll(/,\s*(["'])([^"'\n]+)\1\s*,?\s*\)/g)) {
          try {
            clients[spec] = toStable(Bun.resolveSync(spec, dirname(args.path)));
          } catch {
            // The last string argument of some other call, not a file.
          }
        }
        const meta = JSON.stringify({ path: id, dir: dirname(id), clients });
        const code = new Bun.Transpiler({
          loader: clientLoaderFor(p),
          target: "bun",
          define: { ...ownMeta, "import.meta.path": JSON.stringify(id), "import.meta": "__bj_meta" },
          tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__bj_h", jsxFragmentFactory: "__bj_f" } },
        }).transformSync(text);
        const jsx = 'import { h as __bj_h, Fragment as __bj_f } from "preact";\n';
        return { contents: `${jsx}const __bj_meta = ${meta};\n${code}`, loader: "js" };
      });
    },
  };
}

/** With what the content collections read, if the site was loaded elsewhere. */
type PrepareOptions = DeployOptions & { content?: Awaited<ReturnType<typeof listServerContent>> };

/** Beside the bundled server, with each file at its path in the project. Only the server reads it, and serves none of it. */
const CONTENT_DIR = basename(REPLACED_FOLDERS.dockerContent);
const isPrivate = (path: string) => /\.env(?:\.|$)/i.test(path) || SQLITE_FILE_RE.test(path);

/** The paths in the project of what a bundled server gets of the content. A folder outside the project stays there. */
async function pickContent({ root, target, content }: PrepareOptions) {
  const { dirs, entries, table } = content ?? (await listServerContent());
  // The way to a folder can lead out of the project and back in through a link.
  const isInside = (path: string) =>
    !/^(?:\.\.|[a-z]:)/i.test(relPath(root, path)) && findInFolder(root, path) !== "outside";
  const picked = entries.filter(isInside).map((file) => {
    const found = findInFolder(root, file);
    const path = relPath(root, file);
    if (typeof found === "object" && !isPrivate(found.path)) return path;
    throw new Error(
      `${target} target: a content collection reads "${path}", and a hidden file, a database or an .env file doesn't go into a built server. ` +
        `Give the collection \`exclude: ["**/${path.split("/").at(-1)}"]\`, or move its folder to one that isn't hidden.`,
    );
  });
  return { folders: dirs.filter(isInside).map((dir) => relPath(root, dir)), picked, table };
}

async function copyContent(root: string, { folders, picked }: Info["content"], to: string): Promise<string[]> {
  await rm(to, { recursive: true, force: true });
  // Keeps a folder without entries. A hidden file is none.
  const markers = folders.map((dir) => `${dir}/.folder`);
  await Promise.all([".folder", ...markers].map((path) => Bun.write(resolve(to, path), "\n")));
  // An entry without a date has the one of its file.
  const options = { dereference: true, preserveTimestamps: true };
  await Promise.all(picked.map((path) => cp(resolve(root, path), resolve(to, path), options)));
  return [...markers, ...picked];
}

/** Runs before the modules of the site. Tells its collections where their folders are, and its stores whose they are. */
const contentRoot = (dir: string, { table }: Info["content"], siteName: string | undefined) =>
  `globalThis[Symbol.for("bloodjet.build")] = { root: import.meta.dir + "/${dir}", dev: false, contentFiles: ${JSON.stringify(table)} };
  globalThis[Symbol.for("bloodjet.builtSite")] = { folder: import.meta.dir, name: ${JSON.stringify(siteName)} };`;

type RouteFile = { rel: string; abs: string };

const isMarkdownPage = (file: string) => /\.mdx?$/i.test(file);

/** Route files found by the same scan the servers use, so a bundle never misses or adds one. */
function collectRouteFiles(root: string, routesDir: string | undefined, config: ResolvedConfig) {
  const modules: RouteFile[] = [];
  const endpoints: string[] = [];
  const markdownPages = new Map<string, string>();
  if (!routesDir) return { modules, endpoints, markdownPages };
  const { trailingSlash, basePath } = config;
  const scan = scanRouteTree(root, diskRouteSource(root, routesDir), { trailingSlash, basePath });
  for (const node of scan.allNodes) {
    for (const abs of Object.values(node.files)) {
      if (!abs) continue;
      const rel = relPath(root, abs);
      if (isMarkdownPage(rel)) markdownPages.set(formatRoutePath(node.segments, trailingSlash), rel);
      else modules.push({ rel, abs });
    }
    if (node.files.route) endpoints.push(relPath(root, node.files.route));
  }
  modules.sort((a, b) => (a.rel < b.rel ? -1 : 1));
  return { modules, endpoints: endpoints.sort(), markdownPages };
}

async function analyze(options: PrepareOptions, manifestFile: Blob | undefined) {
  const { root, site, config } = options;
  const { entry, srcDir, routesDir } = resolveSiteEntry(root);
  const manifest = await readBuiltManifest(manifestFile);
  const endpoints = scanEndpoints(root, srcDir);
  const routeFiles = collectRouteFiles(root, routesDir, config);
  const pages = site.pages ?? [];
  const livePages = pages.filter((p) => typeof p.render === "function").map((p) => p.path);
  const personalPages = Object.entries(manifest.routes)
    .filter(([, route]) => route.personal)
    .map(([output]) => outputToPath(output, config.trailingSlash));
  const siteRuntimeReasons = collectSiteRuntimeReasons(site, root);
  const runtime =
    livePages.length > 0 ||
    personalPages.length > 0 ||
    endpoints.length > 0 ||
    routeFiles.endpoints.length > 0 ||
    siteRuntimeReasons.length > 0;
  return {
    entry,
    publicFiles: manifest.publicFiles,
    publicHtml: new Set(manifest.publicHtml),
    endpoints,
    routeFiles,
    livePages,
    personalPages,
    siteRuntimeReasons,
    cards: cardsOnRequest(site, config, manifest),
    runtime,
    content: await pickContent(options),
    observabilityFiles: site.observability || hasObs(root) ? await findObservability(root) : undefined,
  };
}

const findObservability = async (root: string) =>
  (await import("../batteries/observability")).findObservabilityFiles(root);

/** Markdown pages are read from disk, so a bundled server could only answer 404 for one that renders per request. */
function assertNoLiveMarkdown(target: DeployTarget, info: Info) {
  for (const path of [...info.livePages, ...info.personalPages]) {
    const file = info.routeFiles.markdownPages.get(path);
    if (file) {
      throw new Error(
        `${target} target: "${file}" renders per request, which a bundled server cannot do for Markdown. Use a page.tsx.`,
      );
    }
  }
}

function assertNoCardsOnRequest(target: DeployTarget, { cards }: Info) {
  if (!cards.length) return;
  throw new Error(
    `${target} target can't draw a card when somebody asks for it, and the card of a live page is made that way (${cards.join(", ")}). ` +
      `Give the page og: false and a picture in meta.openGraph.images, or run the site with "bloodjet start". The cards of static pages are drawn in the build and work.`,
  );
}

type Info = Awaited<ReturnType<typeof analyze>>;

function moduleImports(entryPath: string, info: Info) {
  const lines = info.entry ? [`import site from ${JSON.stringify(relImport(entryPath, info.entry))};`] : [];
  const eps = info.endpoints.map((ep, i) => {
    lines.push(`import * as e${i} from ${JSON.stringify(relImport(entryPath, resolve(ep.dir, ep.name)))};`);
    return `{name:${JSON.stringify(ep.name)},module:e${i}}`;
  });
  const routes = info.routeFiles.modules.map(({ rel, abs }, i) => {
    lines.push(`import * as r${i} from ${JSON.stringify(relImport(entryPath, abs))};`);
    return `${JSON.stringify(rel)}:r${i}`;
  });
  const site = info.entry ? "site, " : "";
  const observability = importObservability(entryPath, info, lines);
  return { lines, modules: `${site}endpoints: [${eps.join(",")}], routes: {${routes.join(",")}}${observability}` };
}

/** A bundled server has no folder in which it could look for these files. */
function importObservability(entryPath: string, { observabilityFiles }: Info, lines: string[]): string {
  if (!observabilityFiles) return "";
  const { instrumentation, evlogConfig, evlog } = observabilityFiles;
  const add = (name: string, file: string) =>
    lines.push(`import * as ${name} from ${JSON.stringify(relImport(entryPath, file))};`);
  const fields: string[] = [];
  if (instrumentation) {
    add("instrumentation", instrumentation);
    fields.push("instrumentation");
  }
  if (evlogConfig) {
    add("evlogConfig", evlogConfig);
    fields.push("evlogConfig");
  }
  if (evlog) {
    for (const [part, file] of evlog) add(`evlog_${part}`, file);
    fields.push(`evlog: { ${evlog.map(([part]) => `${part}: evlog_${part}`).join(", ")} }`);
  }
  return `, observability: { ${fields.join(", ")} }`;
}

const withWarnings = (...found: (string | undefined)[]) => {
  const warnings = found.filter((text) => text !== undefined);
  return warnings.length ? { warnings } : {};
};

/** What somebody has to know about the built server, printed unless the caller shows it. */
function note(o: DeployOptions, text: string): string {
  if (!o.quiet) writeWarn(`Note: ${text}`);
  return text;
}

/** Returns a note when code of the site could draw a picture on request, which no built server can. */
async function bundleEntry(
  o: DeployOptions,
  name: string,
  source: string,
  buildOpts: Partial<Bun.BuildConfig>,
): Promise<string | undefined> {
  const entry = resolve(o.root, `.bloodjet/${name}-entry.ts`);
  await Bun.write(entry, source);
  const res = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    // The name of a "use client" export tells a component from a helper, so `Counter` must not become `iO`.
    minify: { whitespace: true, syntax: true, identifiers: true, keepNames: true },
    sourcemap: "inline",
    external: ["sharp"],
    metafile: true,
    jsx: { development: false, importSource: "preact" },
    plugins: [islandIdPlugin(o.root, o.distDir), jsxPrecompilePlugin(), reactCompatPlugin(o.root, "bun")],
    ...buildOpts,
  });
  if (!res.success) throw new Error(`${name} target failed:\n${res.logs.map((l) => l.message).join("\n")}`);
  // Bun writes the stylesheets that the site imports next to the server. The pages link the ones in the dist folder.
  const stylesheets = res.outputs.filter((output) => output.path.endsWith(".css"));
  await Promise.all(stylesheets.map((output) => rm(output.path, { force: true })));
  const drawing = Object.entries(res.metafile!.inputs)
    .filter(([, { imports }]) => imports.some(({ original }) => original === "bloodjet/og"))
    .map(([file]) => relPath(o.root, resolve(file)))
    .sort();
  if (!drawing.length) return undefined;
  return note(
    o,
    `These files import bloodjet/og: ${drawing.join(", ")}. If one of them draws a picture while the site runs, that fails, ` +
      `because the ${name} server has no renderer. Use a finished picture there, or run the site with "bloodjet start".`,
  );
}

const MISSING_LOAD_RE = /\bENOENT\b|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/i;

/** What a built server didn't find, and what to do about it. */
function explainMissing(stderr: string): string {
  const path = /ENOENT[^'\n]*'([^'\n]+)'/.exec(stderr)?.[1]?.replaceAll("\\", "/");
  if (!path) return "It has no node_modules, only what the code imports by name.";
  const file = path.replace(/^.*\/(?:bloodjet-verify-[^/]+|\$bunfs\/root|~BUN\/root)\/(?:\.bloodjet\/)?/, "");
  return (
    `"${file}" isn't there, only what the code imports and the folder of a collection with a \`dir\` like "content/blog", inside the project. ` +
    `Import the file (import text from "./file.txt" with { type: "text" }), or read it in the component of a static page, which runs in the build.`
  );
}

async function verifyBundledEntry(
  target: DeployTarget,
  o: DeployOptions,
  stage: (dir: string) => Promise<string[]>,
): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), `bloodjet-verify-${target}-`));
  try {
    const cmd = await stage(dir);
    const proc = Bun.spawn(cmd, {
      cwd: dir,
      env: { ...process.env, NODE_ENV: "production", BLOODJET_VERIFY_IMPORT: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timeoutMs = o.verifyTimeoutMs ?? 3000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    const code = await proc.exited;
    clearTimeout(timer);
    if (timedOut) {
      const msg = `${target} startup check timed out after ${timeoutMs} ms; verify the built server starts cleanly outside the project directory.`;
      if (!o.quiet) writeWarn(`[bloodjet] ${msg}`);
      return msg;
    }
    if (code === 0) return undefined;
    const stderr = (await new Response(proc.stderr).text()).trim();
    if (MISSING_LOAD_RE.test(stderr)) {
      throw new Error(
        `${target} startup check failed: the built server can't start without the project. ${explainMissing(stderr)}\n${stderr}`,
      );
    }
    // Bun shows the code around an error before the error itself.
    const lines = stderr.split("\n").filter((line) => line.trim());
    const first = lines.find((line) => /^\w*error: /i.test(line)) ?? lines[0] ?? `exit code ${code}`;
    const msg = `${target} startup check exited with ${code} (${first}); continuing because this may depend on runtime environment.`;
    if (!o.quiet) writeWarn(`[bloodjet] ${msg}`);
    return msg;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function serverEntrySource(entry: string, info: Info, rootExpr: string, extra: string[], filesField: string): string {
  const { lines, modules } = moduleImports(entry, info);
  const serveSpec = JSON.stringify(relImport(entry, fwPath(import.meta.dir, "../server/serve.ts")));
  const workersSpec = JSON.stringify(relImport(entry, fwPath(import.meta.dir, "../server/workers.ts")));
  const utilsSpec = JSON.stringify(relImport(entry, fwPath(import.meta.dir, "../core/http-utils.ts")));
  return [
    `import { start } from ${serveSpec};`,
    `import { serve } from ${workersSpec};`,
    `import { readPort } from ${utilsSpec};`,
    ...lines,
    ...extra,
    `if (Bun.env.BLOODJET_VERIFY_IMPORT !== "1") {`,
    `  const port = readPort();`,
    `  await serve(port, (reuse) =>`,
    `    start(${rootExpr}, port, reuse, { ${filesField}${modules} }));`,
    `}`,
    ``,
  ].join("\n");
}

async function buildDocker(o: DeployOptions, info: Info, fileDepCopies: readonly string[]): Promise<DeployResult> {
  const outDir = resolve(o.root, ".bloodjet/docker");
  const img = "oven/bun:1.5-slim";
  const port = 4381;
  const d = o.config.distDir;
  const entry = resolve(o.root, ".bloodjet/docker-entry.ts");
  const rootExpr = `([import.meta.dir, process.cwd(), resolve(import.meta.dir, "../..")].find((p) => existsSync(resolve(p, ${JSON.stringify(d + "/index.html")}))) ?? import.meta.dir)`;
  const src = serverEntrySource(
    entry,
    info,
    rootExpr,
    ['import { existsSync } from "node:fs";', 'import { resolve } from "node:path";'],
    "",
  );
  const content = resolve(o.root, REPLACED_FOLDERS.dockerContent);
  await copyContent(o.root, info.content, content);
  const drawing = await bundleEntry(o, "docker", src, {
    format: "esm",
    outdir: outDir,
    naming: { entry: "server.[ext]", asset: `${CONTENT_DIR}/[name]-[hash].[ext]` },
    banner: contentRoot(CONTENT_DIR, info.content, siteNameOf(o.root)),
  });
  const hp = JSON.stringify((o.config.basePath || "") + "/_bloodjet/health");
  const hc =
    `fetch("http://127.0.0.1:"+(process.env.PORT||"${port}")+${hp})` +
    `.then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`;
  await mkdir(resolve(o.root, ".bloodjet-cache/http"), { recursive: true });
  const serverJs = resolve(outDir, "server.js");
  const warn = await verifyBundledEntry("docker", o, async (dir) => {
    await Promise.all([
      cp(o.distDir, resolve(dir, d), { recursive: true }),
      cp(content, resolve(dir, CONTENT_DIR), { recursive: true }),
      mkdir(resolve(dir, ".bloodjet-cache/http"), { recursive: true }),
      Bun.write(resolve(dir, "server.js"), Bun.file(serverJs)),
    ]);
    return [process.execPath, "--no-install", resolve(dir, "server.js")];
  });
  const df = resolve(outDir, "Dockerfile");
  const di = resolve(outDir, "Dockerfile.dockerignore");
  await Promise.all([
    Bun.write(
      df,
      [
        `# syntax=docker/dockerfile:1`,
        `FROM ${img} AS build`,
        `WORKDIR /app`,
        `COPY package.json bun.lock* ./`,
        ...fileDepCopies,
        `RUN bun install --frozen-lockfile`,
        `COPY . .`,
        `RUN bun node_modules/.bin/bloodjet build . --target docker`,
        `FROM ${img} AS runner`,
        `WORKDIR /app`,
        // A new volume takes the owner of the folder it covers, and the server runs as "bun".
        `RUN mkdir .data && chown bun:bun /app .data`,
        `ENV NODE_ENV=production HOST=0.0.0.0 PORT=${port}`,
        `COPY --from=build --chown=bun:bun /app/${d} ./${d}`,
        `COPY --from=build --chown=bun:bun /app/.bloodjet-cache/http ./.bloodjet-cache/http`,
        `COPY --from=build --chown=bun:bun /app/.bloodjet/docker/${CONTENT_DIR} ./${CONTENT_DIR}`,
        `COPY --from=build --chown=bun:bun /app/.bloodjet/docker/server.js ./server.js`,
        `USER bun`,
        `EXPOSE ${port}`,
        `STOPSIGNAL SIGTERM`,
        `HEALTHCHECK --timeout=5s CMD ["bun","-e",${JSON.stringify(hc)}]`,
        `CMD ["bun","--no-install","server.js"]`,
        ``,
      ].join("\n"),
    ),
    Bun.write(di, dockerIgnore(o.root, d)),
  ]);
  return { target: "docker", outDir, files: [df, di, serverJs], ...withWarnings(drawing, warn) };
}

async function buildBinary(o: DeployOptions, info: Info): Promise<DeployResult> {
  if (o.outfile) refuseReadFolder("--outfile", o.outfile, o.root);
  const rawOut = resolve(o.root, o.outfile ?? "dist-binary/bloodjet-app");
  const out =
    process.platform === "win32" && !o.cross && !rawOut.toLowerCase().endsWith(".exe") ? rawOut + ".exe" : rawOut;
  const entry = resolve(o.root, ".bloodjet/binary-entry.ts");
  const keys = [...info.publicFiles, manifestPath];
  const imps = keys.map((k, i) => {
    const spec = JSON.stringify(relImport(entry, resolve(o.distDir, k.slice(1))));
    return `import f${i} from ${spec} with {type:"file"};`;
  });
  const content = REPLACED_FOLDERS.binaryContent;
  for (const path of await copyContent(o.root, info.content, resolve(o.root, content))) {
    imps.push(`import ${JSON.stringify(`./${CONTENT_DIR}/${path}`)} with {type:"file"};`);
  }
  const pairs = keys.map((k, i) => `[${JSON.stringify(k)},Bun.file(f${i})]`).join(",");
  const src = serverEntrySource(
    entry,
    info,
    `""`,
    [...imps, `const files = new Map<string, Blob>([${pairs}]);`],
    "files, ",
  );
  await mkdir(dirname(out), { recursive: true });
  // Otherwise a bunfig.toml in the folder where somebody starts the binary could have it run other code first.
  const compile = {
    outfile: out,
    autoloadBunfig: false,
    ...(o.cross && { target: o.cross }),
  } as Bun.BuildConfig["compile"];
  // Each file keeps its path, so that a collection can list its folder inside the binary.
  const naming = { asset: "[dir]/[name].[ext]" };
  const drawing = await bundleEntry(o, "binary", src, {
    compile,
    naming,
    root: o.root,
    banner: contentRoot(content, info.content, siteNameOf(o.root)),
  });
  let warn: string | undefined;
  if (!o.cross && existsSync(out)) {
    warn = await verifyBundledEntry("binary", o, async () => [out]);
  }
  return { target: "binary", outDir: dirname(out), files: [out], ...withWarnings(drawing, warn) };
}

// Vercel rejects a route pattern longer than 4096 characters.
const VERCEL_PATTERN_LIMIT = 4000;

type VercelRoute = { src: string; headers: Record<string, string>; [option: string]: unknown };

const isIndex = (key: string) => key.endsWith("/index.html");
const withoutIndex = (key: string) => (isIndex(key) ? key.slice(0, -"/index.html".length) : key);
/** The folders of the pages, with the ones from public/. */
const pagesOf = (keys: readonly string[]) => keys.filter(isIndex).map(withoutIndex);
const endingOf = (path: string) => /\.[^./]+$/.exec(path)?.[0] ?? "";
const extensionOf = (path: string) => endingOf(path).toLowerCase();

/** A pattern for one of these, and for nothing when there are none. */
const anyOf = (patterns: readonly string[]) => (patterns.length ? `(?:${patterns.join("|")})` : "(?!)");

/** The address as text and as a browser sends it. */
const asWritten = (path: string) => `(?:${[...new Set([path, encodeURI(path)])].map(escRe).join("|")})`;
/**
 * Rules for an address with a letter, digit or sign written as %XX. No browser does that (RFC 3986, 2.3), but Cloudflare
 * Pages finds the file all the same, and a rule for "*.svg" doesn't see that /icon%2Esvg is one. Its rules know one "*"
 * and a ":name" for the rest of a segment. They also meet a few signs that a browser does escape. Netlify compares the
 * decoded address and needs none of this.
 */
const NEEDLESS_ESCAPE_RULES = ["%2E", "%2e", "%4", "%5", "%6", "%7"].map((escape) => `/*${escape}:end`);

/** The headers of the Bun server for one file. */
function serverHeaders(key: string, publicHtml: ReadonlySet<string>, { site, config }: DeployOptions) {
  const preview = isPreviewDeployment(site);
  const isRendered = key.endsWith(".html") && !publicHtml.has(key);
  const headers: Record<string, string> = fileHeaders(key, config.localAssetPrefix, "no-cache", preview, isRendered);
  if (key.endsWith(".md")) headers["X-Robots-Tag"] = preview ? "noindex, nofollow" : "noindex";
  return headers;
}

/** The headers of a page without the mark that only Bloodjet's own pages carry. */
const protectionOf = (o: DeployOptions) => serverHeaders("/index.html", new Set(["/index.html"]), o);

const without = (headers: Record<string, string>, others: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !(name in others)));

/** What a kind of file has besides that, by its ending: the policy of an SVG, and `noindex` on Markdown. */
function headersByEnding(keys: Iterable<string>, o: DeployOptions): Map<string, Record<string, string>> {
  const usual = protectionOf(o);
  const byEnding = new Map<string, Record<string, string>>();
  for (const key of keys) {
    const own = without(serverHeaders(key, new Set([key]), o), usual);
    if (Object.keys(own).length) byEnding.set(extensionOf(key), own);
  }
  return byEnding;
}

/** Cloudflare Pages reads this many rules of a _headers file. */
const MAX_HEADERS_FILE_RULES = 100;
const isHeadersRule = (line: string) => /^\s*(?:\/|https?:\/\/)/.test(line);
type HeadersRule = { path: string; lines: string[] };

function parseHeadersFile(text = ""): HeadersRule[] {
  const rules: HeadersRule[] = [{ path: "", lines: [] }];
  for (const line of text.trimEnd().split("\n")) {
    if (isHeadersRule(line)) rules.push({ path: line.trim(), lines: [] });
    else rules.at(-1)!.lines.push(line);
  }
  return rules;
}
/** The header a "! Name" line removes on Cloudflare. */
const removedBy = (line: string) =>
  line.trim().startsWith("! ") ? line.trim().slice(2).trim().toLowerCase() : undefined;
const removes = (rule: HeadersRule, name: string) => rule.lines.some((line) => removedBy(line) === name.toLowerCase());
const gives = (rule: HeadersRule, name: string) =>
  rule.lines.some((line) => !/^\s*[#!]/.test(line) && line.split(":")[0]!.trim().toLowerCase() === name.toLowerCase());
const headerLines = (headers: [string, string][]) => headers.map(([name, value]) => `  ${name}: ${value}`);
/** What a rule is for, without its host. ":name" stands for any text here, so this can only find too many addresses. */
const headersPattern = (path: string) => {
  const parts = path.replace(/^https?:\/\/[^/]*/, "").split(/\*|:[a-z]\w*/i);
  return new RegExp(`^${parts.map(escRe).join(".*")}$`);
};

/** The same path for Netlify only: Cloudflare skips a rule with two wildcards. */
const onlyOnNetlify = (path: string) => (path.includes("*") ? path.replace("*", "**") : `${path}**`);

/**
 * Makes a value that the author gives under one path the only one there: Cloudflare would join it with ours. Returns where
 * that can't be done. If two rules of the author meet, only the first to run may remove, or it would remove the other's
 * value. And Workers runs the rules by path, so "/" comes before our "/*".
 */
function removeOursWhereGiven(
  theirs: readonly HeadersRule[],
  ours: ReadonlyMap<string, Record<string, string>>,
  addresses: readonly string[],
): string[] {
  const found = new Map<string, Set<string>>();
  const addressesOf = (path: string) =>
    found.getOrInsertComputed(path, () => {
      const pattern = headersPattern(path);
      return new Set(addresses.filter((address) => pattern.test(address)));
    });
  const canMeet = (one: string, other: string) => !addressesOf(one).isDisjointFrom(addressesOf(other));
  const twice: string[] = [];
  for (const name of new Set([...ours.values()].flatMap(Object.keys))) {
    const givers = theirs.filter((rule) => gives(rule, name));
    if (givers.some((rule) => rule.path === "/*")) continue;
    const ourPaths = [...ours].filter(([, headers]) => name in headers).map(([path]) => path);
    for (const [index, rule] of givers.entries()) {
      const met = ourPaths.filter((path) => path !== rule.path && (path === "/*" || canMeet(path, rule.path)));
      if (!met.length) continue;
      const isFirst = givers.every((other, at) => {
        const runsLater = index < at && rule.path < other.path;
        return other.path === rule.path || runsLater || !canMeet(rule.path, other.path);
      });
      if (isFirst && !removes(rule, name)) rule.lines.unshift(`  ! ${name}`);
      if (!isFirst || met.some((path) => rule.path < path)) twice.push(`${name} under ${rule.path}`);
    }
  }
  return twice;
}

/**
 * Adds the headers of the Bun server to the _headers file that Cloudflare and Netlify read. Cloudflare joins two values of
 * one header, and "! Name" removes what an earlier rule set, but not what its own rule sets. Of two rules for one path,
 * Pages uses the last one in the place of the first, and Workers joins them and sorts all by path. Netlify ignores "!",
 * and the last value wins. So our rules come first, or go into the author's rule for the same path. A rule of the author
 * that gives one of our headers a value first removes ours, and under "/*" ours is left out. The cache time is only on
 * hashed files: the hosts let a browser ask again for everything else.
 */
async function addHeadersFile(files: Files, o: DeployOptions): Promise<string[]> {
  const { "Content-Type": _, "Cache-Control": __, ...everywhere } = protectionOf(o);
  const { localAssetPrefix } = o.config;
  const { "Content-Type": ___, ...onHashedFiles } = without(fileHeaders(localAssetPrefix), everywhere);
  const rules = new Map<string, Record<string, string>>([
    ["/*", everywhere],
    [`${localAssetPrefix}*`, onHashedFiles],
  ]);
  const keys = [...files.keys()].sort();
  const pages = pagesOf(keys);
  const byEnding = headersByEnding(keys, o);
  const ofAnyKind = Object.assign({}, ...byEnding.values()) as Record<string, string>;
  if (byEnding.size) for (const rule of NEEDLESS_ESCAPE_RULES) rules.set(rule, ofAnyKind);
  // Cloudflare Workers sends text without its alphabet, and a browser then shows "Ã©" for "é". HTML names it itself.
  for (const key of keys.filter((key) => /\.(?:md|txt)$/i.test(key))) {
    const type = fileHeaders(key)["Content-Type"]!;
    byEnding.set(extensionOf(key), { ...byEnding.get(extensionOf(key)), "Content-Type": type });
  }
  for (const [ending, headers] of byEnding) {
    // A page can have an address like /logo.svg, and must not get what is for images.
    const isShared = pages.some((page) => extensionOf(page) === ending);
    for (const key of keys.filter((key) => extensionOf(key) === ending)) {
      rules.set(isShared ? key : `/*${key.slice(-ending.length)}`, headers);
    }
  }
  const theirs = parseHeadersFile(await files.get("/_headers")?.text());
  const forAll = theirs.filter((rule) => rule.path === "/*");
  const addresses = keys.map((key) => (isIndex(key) ? key.slice(0, -"index.html".length) : key));
  const twice = removeOursWhereGiven(theirs, rules, addresses);
  const ours: HeadersRule[] = [];
  const decidedByAuthor = new Set<string>();
  for (const [path, headers] of rules) {
    const samePath = theirs.filter((rule) => rule.path === path);
    const isRemoved = ([name]: [string, string]) => samePath.some((rule) => removes(rule, name));
    const isGiven = ([name]: [string, string]) => [...forAll, ...samePath].some((rule) => gives(rule, name));
    const all = Object.entries(headers);
    const added = all.filter((header) => !isGiven(header));
    for (const header of all) if (isGiven(header) || isRemoved(header)) decidedByAuthor.add(header[0]);
    const last = samePath.at(-1);
    if (!last) {
      if (added.length) ours.push({ path, lines: headerLines(added) });
      continue;
    }
    const removed = added.filter(isRemoved);
    if (removed.length) {
      const note = `# Netlify ignores "!" under ${path} and gets this rule. Cloudflare skips it.`;
      ours.push({ path: onlyOnNetlify(path), lines: [note, ...headerLines(removed)] });
    }
    const lines = headerLines(added.filter((header) => !isRemoved(header)));
    const before = theirs.slice(0, theirs.indexOf(last)).filter((rule) => rule.path !== path);
    if (before.some((rule) => added.some(([name]) => removes(rule, name)))) {
      // Our headers have to come before the rules that take one of them off a few pages. Netlify needs yours in its place.
      ours.push({ path, lines: [...lines, ...last.lines] });
      last.path = onlyOnNetlify(path);
    } else last.lines.unshift(...lines);
  }
  const all = [...ours, ...theirs];
  const text = all.flatMap(({ path, lines }) => (path ? [path, ...lines] : lines)).join("\n");
  files.set("/_headers", new Blob([`${text.trim()}\n`]));
  const notes: string[] = [];
  if (decidedByAuthor.size) {
    notes.push(
      `public/_headers decides on ${[...decidedByAuthor].join(", ")} itself: check that it does so for every page.`,
    );
  }
  if (twice.length) {
    notes.push(
      `On Cloudflare ${twice.join(" and ")} can arrive with a second value, because another rule for the same address runs first or later. Check what arrives there.`,
    );
  }
  const paths = all.map((rule) => rule.path).filter(Boolean);
  if (paths.length > MAX_HEADERS_FILE_RULES) {
    notes.push(
      `Cloudflare reads ${MAX_HEADERS_FILE_RULES} rules of _headers and this one has ${paths.length}, ${ours.length} of them from the build. It ignores the last ones, from ${paths[MAX_HEADERS_FILE_RULES]} on.`,
    );
  }
  return notes;
}

/**
 * One file has many addresses: with and without the last slash or index.html, and with two slashes. So what protects a page
 * is on every answer that isn't surely another kind of file. Only what a file has of its own, like the mark of a rendered
 * page, depends on its exact address.
 */
function vercelHeaderRoutes(keys: readonly string[], publicHtml: ReadonlySet<string>, o: DeployOptions): VercelRoute[] {
  const { basePath } = o.config;
  const { "Content-Type": _, ...pageHeaders } = protectionOf(o);
  const otherKinds = new Set<string>();
  const pages = pagesOf(keys);
  const patternsByHeaders = new Map<string, string[]>();
  for (const key of keys) {
    const headers = serverHeaders(key, publicHtml, o);
    const id = JSON.stringify(headers);
    const pattern = asWritten(basePath + withoutIndex(key)) + (isIndex(key) ? "(?:/(?:index\\.html)?)?" : "");
    const patterns = patternsByHeaders.get(id);
    if (patterns) patterns.push(pattern);
    else patternsByHeaders.set(id, [pattern]);
    if (!("X-Frame-Options" in headers)) otherKinds.add(extensionOf(key));
  }
  // A page can have an address like /v1.txt, and then that ending says nothing about the kind of file.
  for (const page of pages) otherKinds.delete(extensionOf(page));
  otherKinds.delete("");
  const except = otherKinds.size ? `(?!.*(?:${[...otherKinds].map(escRe).join("|")})$)` : "";
  return [
    { src: "^/.*$", headers: { "X-Content-Type-Options": "nosniff" }, continue: true },
    { src: `^${except}/.*$`, headers: pageHeaders, continue: true },
    // Before what a file has of its own, such as its Content-Type, because this answer shows no file.
    { src: "/(.*)", methods: MUTATING, status: 405, headers: { ...NO_STORE, Allow: "GET, HEAD" } },
    ...[...patternsByHeaders].flatMap(([id, patterns]) =>
      joinPatterns(patterns).map((pattern) => ({
        src: `^(?:${pattern})$`,
        caseSensitive: true,
        headers: JSON.parse(id) as Record<string, string>,
        continue: true,
      })),
    ),
  ];
}

/**
 * The policy of an SVG and the like, once Vercel has found a file. It finds /icon.svg also for /icon%2Esvg and
 * /icon.svg/, but compares a rule with the address as it was sent. So an address that doesn't plainly show what kind of
 * file it is gets what any kind of file here has.
 */
function vercelRoutesByKind(keys: readonly string[], o: DeployOptions): VercelRoute[] {
  const byEnding = headersByEnding(keys, o);
  if (!byEnding.size) return [];
  const endings = [...new Set(keys.map(endingOf).filter(Boolean))];
  // A page can have an address like /logo.svg or /%7Bname%7D, and must not get what is for images.
  const isUnusual = (page: string) => byEnding.has(extensionOf(page)) || /%(?!20|[89A-F])/.test(encodeURI(page));
  const pages = pagesOf(keys);
  const unusual = anyOf(pages.filter(isUnusual).map((page) => asWritten(o.config.basePath + page)));
  const pageEndings = new Set(
    pages
      .filter((page) => !isUnusual(page))
      .map(endingOf)
      .filter(Boolean),
  );
  const isPlain = anyOf([
    "/+",
    // The last part has no dot, and as %XX only what a browser writes so: a space and letters outside ASCII. Vercel also
    // reads %2E as a dot, and %2F and %5C as a slash.
    ".*/(?:[^./%\\\\]|%(?:20|[89a-fA-F][0-9a-fA-F]))+/?",
    `.*${anyOf(endings.map(escRe))}`,
    `.*${anyOf([...pageEndings].map(asWritten))}/?`,
    `${unusual}/?`,
  ]);
  const ofAnyKind = Object.assign({}, ...byEnding.values()) as Record<string, string>;
  return [
    { src: `^(?!${isPlain}$).*$`, caseSensitive: true, headers: ofAnyKind, continue: true },
    ...[...byEnding].map(([ending, headers]) => {
      const written = endings.filter((end) => end.toLowerCase() === ending).map(escRe);
      return { src: `^(?!${unusual}$).*${anyOf(written)}$`, caseSensitive: true, headers, continue: true };
    }),
  ];
}

function joinPatterns(patterns: readonly string[]): string[] {
  const joined: string[] = [];
  for (const pattern of patterns) {
    const last = joined.at(-1);
    if (last !== undefined && last.length + pattern.length < VERCEL_PATTERN_LIMIT) {
      joined[joined.length - 1] = `${last}|${pattern}`;
    } else joined.push(pattern);
  }
  return joined;
}

async function buildVercel(o: DeployOptions, info: Info): Promise<DeployResult> {
  const outDir = resolve(o.root, REPLACED_FOLDERS.vercel);
  const bp = o.config.basePath;
  await rm(outDir, { recursive: true, force: true });

  if (info.runtime) {
    const fDir = resolve(outDir, "functions/index.func");
    const entry = resolve(o.root, ".bloodjet/vercel-entry.ts");
    const distKeys = [...info.publicFiles, manifestPath];
    await copyKeys(o.distDir, resolve(fDir, "_dist"), distKeys);
    const { lines, modules } = moduleImports(entry, info);
    const serveSpec = JSON.stringify(relImport(entry, fwPath(import.meta.dir, "../server/serve.ts")));
    const src = [
      `import { resolve } from "node:path";`,
      `import { createFunction } from ${serveSpec};`,
      ...lines,
      `const d = resolve(import.meta.dir, "_dist");`,
      `const keys: string[] = ${JSON.stringify(distKeys)};`,
      `const files = new Map<string, Blob>(keys.map((k) => [k, Bun.file(resolve(d, k.slice(1)))]));`,
      `export default { fetch: createFunction({ ${modules}, files, root: import.meta.dir }) };`,
      ``,
    ].join("\n");
    await copyContent(o.root, info.content, resolve(fDir, CONTENT_DIR));
    const drawing = await bundleEntry(o, "vercel", src, {
      format: "esm",
      outdir: fDir,
      naming: { entry: "index.[ext]" },
      banner: contentRoot(CONTENT_DIR, info.content, siteNameOf(o.root)),
    });
    const vc = {
      // "bun1.x" is an older one, 1.3.14, which can't run the server.
      runtime: "bun1.4.x",
      handler: "index.js",
      launcherType: "Nodejs",
      supportsResponseStreaming: true,
    };
    await Promise.all([
      writeJson(resolve(fDir, ".vc-config.json"), vc),
      Bun.write(resolve(fDir, "package.json"), '{"type":"module"}\n'),
      // Vercel starts Bun, so no flag can be given. Bun downloads nothing for a file that has this folder beside it.
      Bun.write(
        resolve(fDir, "node_modules/README"),
        "With this folder here, Bun doesn't download missing packages.\n",
      ),
    ]);
    const warn = await verifyBundledEntry("vercel", o, async (dir) => {
      await cp(fDir, dir, { recursive: true });
      return [process.execPath, "-e", 'await import("./index.js");'];
    });
    await writeJson(resolve(outDir, "config.json"), {
      version: 3,
      routes: [{ src: "/(.*)", dest: "/index" }],
    });
    const stores = [...projectState().diskStores].join(", ");
    const noDisk = `The site has stores on the disk (${stores}), and a Vercel function has none to write to. Use Postgres, Redis or S3 there.`;
    return { target: "vercel", outDir, ...withWarnings(drawing, warn, stores ? note(o, noDisk) : undefined) };
  }

  const statusPages = new Set(["/401.html", "/403.html", "/500.html"]);
  const pub = info.publicFiles.filter((k) => !statusPages.has(k));
  const has404 = pub.includes("/404.html");
  await copyKeys(o.distDir, bp ? resolve(outDir, "static", bp.slice(1)) : resolve(outDir, "static"), pub);
  const routes: Record<string, unknown>[] = vercelHeaderRoutes(pub, info.publicHtml, o);
  const notFound = {
    status: 404,
    headers: { ...(has404 && serverHeaders("/404.html", info.publicHtml, o)), ...NO_STORE },
    ...(has404 && { dest: `${bp}/404.html` }),
  };
  if (has404) routes.push({ src: `^${escRe(bp + "/404.html")}$`, ...notFound });
  if (!o.config.trailingSlash) {
    for (const key of pub.filter(isIndex)) {
      const address = bp + withoutIndex(key);
      if (address) routes.push({ src: `^${asWritten(address)}$`, caseSensitive: true, dest: encodeURI(bp + key) });
    }
  }
  routes.push({ handle: "filesystem" });
  // The site's own page is only for the addresses of the site.
  if (bp) routes.push({ src: `^(?!${escRe(bp)}(?:/|$)).*$`, status: 404, headers: NO_STORE });
  routes.push({ src: bp ? `^${escRe(bp)}(?:/.*)?$` : "/(.*)", ...notFound });
  routes.push({ handle: "hit" }, ...vercelRoutesByKind(pub, o));
  await writeJson(resolve(outDir, "config.json"), { version: 3, routes });
  return { target: "vercel", outDir };
}

function assertOnlyFiles(info: Info): void {
  const reasons: string[] = [...info.siteRuntimeReasons];
  if (info.personalPages.length) reasons.push(`personal() pages (${info.personalPages.join(", ")})`);
  if (info.livePages.length) reasons.push(`live pages (${info.livePages.join(", ")})`);
  if (info.endpoints.length) {
    reasons.push(`api/ routes (${info.endpoints.map((e) => "/" + e.name.slice(0, -3)).join(", ")})`);
  }
  if (info.routeFiles.endpoints.length) reasons.push(`route endpoints (${info.routeFiles.endpoints.join(", ")})`);
  if (!reasons.length) return;
  throw new Error(
    `static target cannot enforce ${reasons.join(", ")}. ` +
      `Use "bloodjet start" or --target server/docker/binary/vercel.`,
  );
}

/**
 * @internal Throws if the target can't run this site, or returns the step that makes the target from dist/. It reads the
 * built files and not dist/, so a build can ask before it replaces the old dist/. A static host gets one file more.
 */
export async function __prepareDeploy(options: PrepareOptions, files: Files): Promise<() => Promise<DeployResult>> {
  const target = options.target as DeployTarget;
  if (!TARGETS.includes(target)) {
    throw new Error(`Unknown deploy target "${target}". Expected: ${TARGETS.join(", ")}.`);
  }
  const root = projectRoot(options.root);
  const info = await analyze({ ...options, root }, files.get(manifestPath));
  if (target === "vercel" && options.site.realtime) {
    throw new Error(
      "vercel target can't serve Site.realtime: a page would never get a connection. Use a host that runs the server, with --target server, docker or binary.",
    );
  }
  if (target === "static") assertOnlyFiles(info);
  else if (target !== "server") {
    assertNoLiveMarkdown(target, info);
    assertNoCardsOnRequest(target, info);
  }
  const headerNotes = target === "static" ? await addHeadersFile(files, options) : [];
  const fileDepCopies = target === "docker" ? await localFileDepCopies(root) : [];
  return async () => {
    const o = { ...options, root, distDir: projectRoot(options.distDir) };
    if (target === "docker") return buildDocker(o, info, fileDepCopies);
    if (target === "binary") return buildBinary(o, info);
    if (target === "vercel") return buildVercel(o, info);
    if (target === "server") return { target, outDir: o.distDir };
    const warnings = [...headerNotes];
    if (o.site.navigation) {
      warnings.push(
        "Site.navigation on static hosts: client navigation follows normal redirects and full-page loads for unknown paths.",
      );
    }
    if (!o.quiet) for (const note of warnings) writeOut(`Note: ${note}`);
    return { target, outDir: o.distDir, ...(warnings.length ? { warnings } : {}) };
  };
}

export async function runDeployTarget(options: DeployOptions): Promise<DeployResult> {
  const inDist = (name: string) => Bun.file(resolve(options.distDir, name));
  const files: Files = new Map([[manifestPath, inDist(manifestPath.slice(1))]]);
  if (options.target === "static") {
    const names = new Bun.Glob("**/*").scanSync({ cwd: options.distDir, dot: true });
    for (const name of names) files.set(`/${name.replaceAll("\\", "/")}`, inDist(name));
    // The one in dist/ may be from an earlier deploy, and only the author's own is to be completed.
    files.delete("/_headers");
    const own = Bun.file(resolve(options.root, "public/_headers"));
    if (await own.exists()) files.set("/_headers", own);
  }
  const deploy = await __prepareDeploy(options, files);
  const headers = files.get("/_headers");
  if (headers) await Bun.write(inDist("_headers"), headers);
  return deploy();
}
