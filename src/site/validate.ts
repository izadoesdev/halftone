import { importUserModule } from "../core/project-state";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Page, Site } from "../index";

export function nearestName(input: string, candidates: Iterable<string>, maxDist = 2): string | undefined {
  const a = input.toLowerCase();
  let best: string | undefined,
    bestD = maxDist + 1;
  for (const cand of candidates) {
    const b = cand.toLowerCase();
    if (Math.abs(a.length - b.length) >= bestD) continue;
    const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const s = dp[j];
        dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = s;
      }
    }
    if (dp[b.length] < bestD) {
      bestD = dp[b.length];
      best = cand;
    }
  }
  return best;
}

const SITE_KEYS = new Set(
  Object.keys({
    pages: 1,
    meta: 1,
    manifest: 1,
    preview: 1,
    draftSecret: 1,
    origin: 1,
    sitemap: 1,
    robots: 1,
    feeds: 1,
    markdown: 1,
    llms: 1,
    og: 1,
    style: 1,
    fonts: 1,
    inlineStyles: 1,
    darkMode: 1,
    limits: 1,
    assets: 1,
    head: 1,
    bodyAttrs: 1,
    prefetch: 1,
    viewTransitions: 1,
    navigation: 1,
    layout: 1,
    middleware: 1,
    observability: 1,
    basePath: 1,
    assetPrefix: 1,
    distDir: 1,
    trailingSlash: 1,
    allowedOrigins: 1,
    redirects: 1,
    rewrites: 1,
    headers: 1,
    env: 1,
    cache: 1,
    realtime: 1,
    trustProxy: 1,
    images: 1,
    onShutdown: 1,
  } as const satisfies Record<keyof Required<Site>, 1>),
);

const PAGE_KEYS = new Set(
  Object.keys({
    path: 1,
    meta: 1,
    sitemap: 1,
    style: 1,
    fonts: 1,
    head: 1,
    bodyAttrs: 1,
    layout: 1,
    body: 1,
    render: 1,
    action: 1,
    revalidate: 1,
    swr: 1,
    tags: 1,
    cacheQuery: 1,
    loading: 1,
    error: 1,
    markdown: 1,
    llms: 1,
    feed: 1,
    og: 1,
  } as const satisfies Record<keyof Required<Page>, 1>),
);

const PAGE_EXPORTS = new Set([...PAGE_KEYS, "default", "live", "staticParams", "dynamicParams"]);
const LAYOUT_EXPORTS = new Set(["default", "meta"]);
const SKIP_NON_ROUTE = /\.(?:test|spec|stories)\.[^./]+$|\.d\.ts$/i;
const META_KEYS = new Set("title description robots canonical openGraph twitter icons lang dir jsonLd".split(" "));
const SITE_RENAMES: Record<string, string> = {
  baseUrl: "origin",
  siteUrl: "origin",
  url: "origin",
  title: "meta.title",
  description: "meta.description",
  maxClientBytes: "limits.js",
  maxTransferBytes: "limits.transfer",
  maxRequestBodySize: "limits.body",
  allowedDevOrigins: "allowedOrigins",
  shutdownTimeoutMs: "SHUTDOWN_TIMEOUT_MS env var",
};
const HOOK_RENAMES: Record<string, string> = {
  metadata: "meta",
  generateMetadata: "meta",
  generateStaticParams: "staticParams",
  dynamic: "live = true",
  loader: "default(ctx) or render",
  clientLoader: "island()",
  clientAction: "action",
  getServerSideProps: "default(ctx) or render",
  getStaticProps: "default()",
  getStaticPaths: "staticParams",
  prerender: "live = false",
  ssr: "live",
  runtime: "Bun runtime (remove export)",
};
const FILE_RENAMES: Record<string, string> = {
  index: "page",
  "404": "not-found",
  "500": "error",
  "401": "unauthorized",
  "403": "forbidden",
};

export function validateSiteKeys(site: unknown, entry: string, allowOmittedPages = false): void {
  if (!site || typeof site !== "object")
    throw new Error(`${entry} must have a default export (a Site object with a pages array)`);
  for (const k of Object.keys(site as Record<string, unknown>)) {
    if (SITE_KEYS.has(k)) continue;
    const h = SITE_RENAMES[k] ?? nearestName(k, SITE_KEYS, Math.min(3, Math.max(1, k.length - 2)));
    throw new Error(`Unknown Site option "${k}" in ${entry}${h ? `. Use "${h}".` : "."}`);
  }
  const pages = (site as Site).pages;
  if (allowOmittedPages ? pages !== undefined && !Array.isArray(pages) : !Array.isArray(pages)) {
    throw new Error(`Site.pages must be an array in ${entry}`);
  }
  for (const p of pages ?? []) {
    if (!p || typeof p !== "object") continue;
    for (const k of Object.keys(p)) {
      if (PAGE_KEYS.has(k)) continue;
      if (META_KEYS.has(k))
        throw new Error(`Unknown Page option "${k}" on "${p.path}" in ${entry}. Put it in meta: { ${k}: ... }.`);
      const h = nearestName(k, PAGE_KEYS, Math.min(2, Math.max(1, k.length - 2)));
      throw new Error(`Unknown Page option "${k}" on "${p.path}" in ${entry}${h ? `. Use "${h}".` : "."}`);
    }
    if (typeof p.render === "function") validatePageFnSignature(p.render, "Page render", `${entry} (${p.path})`);
    if (typeof p.action === "function") validateActionFnSignature(p.action, `${entry} (${p.path})`);
  }
  const siteLayout = (site as Site).layout;
  if (typeof siteLayout === "function") validatePageFnSignature(siteLayout, "Site layout", entry);
}

export function collectReachable(
  entryFiles: readonly string[],
  root: string,
): { seen: Set<string>; unresolved: boolean } {
  const tp = new Bun.Transpiler({ loader: "tsx" });
  const seen = new Set<string>();
  const q = entryFiles.map((f) => resolve(f));
  const normR = resolve(root);
  let unresolved = false;
  while (q.length) {
    const f = q.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    let src: string;
    try {
      src = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    const dir = dirname(f);
    for (const imp of tp.scanImports(src)) {
      if (imp.path.startsWith("node:") || imp.path.startsWith("bun:")) continue;
      try {
        const res = Bun.resolveSync(imp.path, dir);
        if (res.startsWith(normR) && !res.includes("/node_modules/") && /\.[cm]?[jt]sx?$/.test(res)) q.push(res);
      } catch {
        unresolved = true;
      }
    }
  }
  return { seen, unresolved };
}

function suggestedRoutePath(dir: string, relFile: string): string {
  const prefix = dir.startsWith("src/") ? "src/routes/" : "routes/";
  if (dir === "app" || dir === "src/app") return prefix + relFile;
  const clean = relFile.replace(/\.(?:tsx|jsx|ts|js)$/, "");
  const ext = relFile.slice(clean.length);
  if (clean === "index") return `${prefix}page${ext}`;
  if (clean.endsWith("/index")) return `${prefix}${clean.slice(0, -6)}/page${ext}`;
  return `${prefix}${clean}/page${ext}`;
}

const FOREIGN_ROUTE_DIRS = [
  ["app", "**/page.{tsx,ts,jsx,js}"],
  ["src/app", "**/page.{tsx,ts,jsx,js}"],
  ["pages", "**/*.{tsx,jsx}"],
  ["src/pages", "**/*.{tsx,jsx}"],
] as const;

export function scanForeignRouteFiles(root: string): { dir: string; f: string; abs: string; target: string }[] {
  const found: { dir: string; f: string; abs: string; target: string }[] = [];
  for (const [dir, glob] of FOREIGN_ROUTE_DIRS) {
    const abs = join(root, dir);
    if (!statSync(abs, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const raw of new Bun.Glob(glob).scanSync({ cwd: abs })) {
      const f = raw.replaceAll("\\", "/");
      if (SKIP_NON_ROUTE.test(f)) continue;
      if (!f.split("/").some((s) => s[0] === "_" || s[0] === ".")) {
        found.push({ dir, f, abs: resolve(abs, f), target: suggestedRoutePath(dir, f) });
      }
    }
  }
  return found;
}

export function validateProjectLayout(root: string, site: Site, entryFiles: readonly string[] = []): void {
  if (!site.middleware) {
    for (const rel of ["middleware.ts", "src/middleware.ts"]) {
      if (statSync(join(root, rel), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Found ${rel} without Site.middleware. Set Site.middleware in site.tsx.`);
      }
    }
  }
  const found = scanForeignRouteFiles(root);
  if (!found.length) return;
  const { seen, unresolved } = collectReachable(entryFiles, root);
  if (unresolved) return;
  const hasPages = (site.pages?.length ?? 0) > 0;
  for (const { dir, f, abs } of found) {
    if (seen.has(abs)) continue;
    const target = suggestedRoutePath(dir, f);
    if (!hasPages) {
      throw new Error(
        `Found route file "${dir}/${f}" — Bloodjet reads file routes from routes/. Move it to "${target}".`,
      );
    }
    console.warn(
      `[bloodjet] Unused file "${dir}/${f}" — Bloodjet reads file routes from routes/. Move it to "${target}" if it is meant to be a route.`,
    );
  }
}

const NEXT_OG_FILES = new Set(["opengraph-image", "twitter-image"]);
const NEXT_ICON_FILES = new Set(["icon", "apple-icon"]);

export function validateSpecialRouteName(fullPath: string, lowStem: string, lowExt: string): void {
  const renamed = FILE_RENAMES[lowStem];
  if (renamed) throw new Error(`Unexpected route file "${fullPath}". Rename it to "${renamed}${lowExt}".`);
  if (NEXT_OG_FILES.has(lowStem)) {
    throw new Error(
      `Unexpected route file "${fullPath}". Use Site.og.render or per-page meta.openGraph.images / og instead.`,
    );
  }
  if (NEXT_ICON_FILES.has(lowStem)) {
    throw new Error(
      `Unexpected route file "${fullPath}". Put icons in public/ (e.g. public/favicon.ico) or set Site.meta.icons instead.`,
    );
  }
}

export type CandidateRouteFile = { fullPath: string; stem: string; lowExt: string };

/** Report only unimported route-dir files that also default-export a component (never breaks kebab-case helpers). */
export function validateUnusedRouteFiles(
  candidates: readonly CandidateRouteFile[],
  entryFiles: readonly string[],
  root: string,
): void {
  if (!candidates.length) return;
  const tp = new Bun.Transpiler({ loader: "tsx" });
  const { seen, unresolved } = collectReachable(entryFiles, root);
  if (unresolved) return;
  for (const c of candidates) {
    if (SKIP_NON_ROUTE.test(c.fullPath) || seen.has(resolve(c.fullPath))) continue;
    let src: string;
    try {
      src = readFileSync(c.fullPath, "utf8");
    } catch {
      continue;
    }
    if (tp.scan(src).exports.includes("default")) {
      throw new Error(`Unexpected route file "${c.fullPath}". Move it to "${c.stem}/page${c.lowExt}" (or prefix "_").`);
    }
  }
}

/** Another framework's hook is certainly wrong. A near miss may be the author's own helper, so it only warns. */
function checkExportName(name: string, rel: string, kind: "page" | "layout", known: Set<string>): void {
  const renamed = Object.hasOwn(HOOK_RENAMES, name) ? HOOK_RENAMES[name] : undefined;
  if (renamed) throw new Error(`Unknown ${kind} export "${name}" in "${rel}". Use "${renamed}".`);
  const near = nearestName(name, known, name.length < 5 ? 0 : name.length < 8 ? 1 : 2);
  if (near) console.warn(`[bloodjet] "${rel}" exports "${name}". Did you mean "${near}"?`);
}

export function validatePageExports(mod: Record<string, unknown>, rel: string, httpMethods: readonly string[]): void {
  for (const k of Object.keys(mod)) {
    if (PAGE_EXPORTS.has(k)) continue;
    if (httpMethods.includes(k)) {
      throw new Error(`Page "${rel}" exports HTTP handler "${k}". Use "export const action" or route.ts.`);
    }
    if (/^[A-Z]/.test(k)) continue;
    checkExportName(k, rel, "page", PAGE_EXPORTS);
  }
}

export function validateLayoutExports(mod: Record<string, unknown>, rel: string, httpMethods: readonly string[]): void {
  for (const k of Object.keys(mod)) {
    if (LAYOUT_EXPORTS.has(k)) continue;
    if (PAGE_EXPORTS.has(k)) {
      console.warn(`[bloodjet] Layout "${rel}" exports "${k}", which only works in page.tsx. It is ignored here.`);
      continue;
    }
    if (httpMethods.includes(k)) {
      throw new Error(`Layout "${rel}" exports HTTP handler "${k}". Use route.ts.`);
    }
    if (/^[A-Z]/.test(k)) continue;
    checkExportName(k, rel, "layout", LAYOUT_EXPORTS);
  }
}

export function checkNestedDocTags(bodyHtml: string, pagePath: string): void {
  if (!/<(?:html|head|body|title)[\s>]/i.test(bodyHtml)) return;
  const bad = /<(html|head|body|title)(?=[\s>])/i.exec(
    bodyHtml.replace(/<!--[^]*?-->|<(svg|script|style|template)\b[^]*?<\/\1>/gi, ""),
  );
  if (!bad) return;
  const tag = bad[1].toLowerCase();
  throw new Error(
    tag === "title"
      ? `Page "${pagePath}" rendered <title> inside body. Set titles via meta: { title }.`
      : `Page "${pagePath}" rendered <${tag}> inside layout or body. Bloodjet renders <html>, <head>, and <body>.`,
  );
}

const HTTP_VERB_SET = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const TYPO_VERBS: Record<string, string> = {
  DEL: "DELETE",
  DELET: "DELETE",
  DELTE: "DELETE",
  DELEET: "DELETE",
  PACH: "PATCH",
  PTACH: "PATCH",
  OPTION: "OPTIONS",
  OPTONS: "OPTIONS",
  OPTINS: "OPTIONS",
  POTS: "POST",
  POSTS: "POST",
  GEET: "GET",
  GETS: "GET",
  PUTS: "PUT",
};

/** Reject misspelled, lowercase, or default-only HTTP method exports in api/** and routes/** at build time. */
export function assertEndpointMethodNames(exportedNames: Iterable<string>, file: string, defaultFnOnly = false): void {
  const names = [...exportedNames];
  if (defaultFnOnly && names.length === 1 && names[0] === "default") {
    throw new Error(
      `API route "${file}" exports only default. Export named HTTP methods instead (GET, POST, PUT, PATCH, DELETE, OPTIONS).`,
    );
  }
  for (const name of names) {
    if (HTTP_VERB_SET.has(name) || name === "HEAD") continue;
    const upper = name.toUpperCase();
    if (HTTP_VERB_SET.has(upper) || upper === "HEAD") {
      throw new Error(`Invalid HTTP method export "${name}" in "${file}": use uppercase "${upper}"`);
    }
    if (/^[A-Z]{3,}$/.test(name)) {
      const direct = TYPO_VERBS[name] ?? nearestName(name, HTTP_VERB_SET, 1);
      if (direct) {
        throw new Error(`Misspelled HTTP method export "${name}" in "${file}": did you mean "${direct}"?`);
      }
    } else if (TYPO_VERBS[upper] && name.length >= 4) {
      throw new Error(`Misspelled HTTP method export "${name}" in "${file}": did you mean "${TYPO_VERBS[upper]}"?`);
    }
  }
}

/** Reject unimported api/*.ts files whose sole export is a default function (certainly meant as a handler). */
export async function validateDefaultOnlyApiFiles(
  candidates: readonly { abs: string; name: string }[],
  entryFiles: readonly string[],
  root: string,
): Promise<void> {
  if (!candidates.length) return;
  const { seen, unresolved } = collectReachable(entryFiles, root);
  if (unresolved) return;
  for (const { abs, name } of candidates) {
    if (SKIP_NON_ROUTE.test(name) || /(?:^|\/)_/.test(name) || seen.has(resolve(abs))) continue;
    let mod: Record<string, unknown>;
    try {
      mod = await importUserModule<Record<string, unknown>>(abs);
    } catch {
      continue;
    }
    if (typeof mod.default === "function") {
      throw new Error(
        `API route "${name}" exports only default. Export named HTTP methods instead (GET, POST, PUT, PATCH, DELETE, OPTIONS).`,
      );
    }
  }
}

const PAGE_CTX_ONLY_KEYS = /\b(?:request|req|params|searchParams|cookies|locals|result)\b/;
const ACTION_DESTRUCTURE_RE =
  /^(?:async\s+)?(?:(?:function\s*\*?\s*)?[A-Za-z_$][\w$]*\s*|function\s*\*?\s*)?\(\s*\{([^}]+)\}/;

export function validatePageFnSignature(fn: unknown, label: string, where: string): void {
  if (typeof fn !== "function" || fn.length < 2) return;
  throw new Error(
    `${label} in "${where}" takes ${fn.length} arguments — Bloodjet pages, layouts, and meta take one object ({ params, searchParams, request, cookies, locals, result }).`,
  );
}

export function validateActionFnSignature(fn: unknown, where: string): void {
  if (typeof fn !== "function" || fn.length > 1) return;
  const match = ACTION_DESTRUCTURE_RE.exec(Function.prototype.toString.call(fn).trim());
  if (!match || !PAGE_CTX_ONLY_KEYS.test(match[1]!)) return;
  throw new Error(
    `Page action in "${where}" destructures a page context object ({${match[1]}}). Bloodjet actions take (request, ctx).`,
  );
}
