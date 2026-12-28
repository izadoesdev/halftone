import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Page, Site } from "./index";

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
  loader: "default(req, ctx) or render",
  clientLoader: "island()",
  clientAction: "action",
  getServerSideProps: "default(req, ctx) or render",
  getStaticProps: "default()",
  getStaticPaths: "staticParams",
  prerender: "live = false",
  ssr: "live",
  runtime: "Bun runtime (remove export)",
  config: "page exports",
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
    for (const k of Object.keys(p as unknown as Record<string, unknown>)) {
      if (PAGE_KEYS.has(k)) continue;
      if (META_KEYS.has(k))
        throw new Error(`Unknown Page option "${k}" on "${p.path}" in ${entry}. Put it in meta: { ${k}: ... }.`);
      const h = nearestName(k, PAGE_KEYS, Math.min(2, Math.max(1, k.length - 2)));
      throw new Error(`Unknown Page option "${k}" on "${p.path}" in ${entry}${h ? `. Use "${h}".` : "."}`);
    }
  }
}

export function validateProjectLayout(root: string, site: Site, hasRoutes: boolean): void {
  if (!site.middleware) {
    for (const rel of ["middleware.ts", "src/middleware.ts"]) {
      if (statSync(join(root, rel), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Found ${rel} without Site.middleware. Set Site.middleware in site.tsx.`);
      }
    }
  }
  if (!hasRoutes && !site.pages?.length) {
    for (const [dir, glob] of [
      ["app", "**/page.{tsx,ts,jsx,js}"],
      ["src/app", "**/page.{tsx,ts,jsx,js}"],
      ["pages", "**/*.{tsx,jsx}"],
      ["src/pages", "**/*.{tsx,jsx}"],
    ] as const) {
      const abs = join(root, dir);
      if (!statSync(abs, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const raw of new Bun.Glob(glob).scanSync({ cwd: abs })) {
        const f = raw.replaceAll("\\", "/");
        if (!f.split("/").some((s) => s[0] === "_" || s[0] === ".")) {
          throw new Error(`Found route file "${dir}/${f}" — Bloodjet reads file routes from routes/ (or src/routes/).`);
        }
      }
    }
  }
}

export function validateSpecialRouteName(fullPath: string, lowStem: string, lowExt: string): void {
  const renamed = FILE_RENAMES[lowStem];
  if (renamed) throw new Error(`Unexpected route file "${fullPath}". Rename it to "${renamed}${lowExt}".`);
  if (lowStem === "loading") throw new Error(`Unexpected route file "${fullPath}". Export "loading" from page.tsx.`);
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
  const seen = new Set<string>(),
    q = [...entryFiles],
    normR = resolve(root);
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
      if (!imp.path.startsWith(".")) continue;
      try {
        const res = Bun.resolveSync(imp.path, dir);
        if (res.startsWith(normR) && !res.includes("/node_modules/") && /\.[cm]?[jt]sx?$/.test(res)) q.push(res);
      } catch {}
    }
  }
  for (const c of candidates) {
    if (seen.has(c.fullPath)) continue;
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

export function validatePageExports(mod: Record<string, unknown>, rel: string, httpMethods: readonly string[]): void {
  for (const k of Object.keys(mod)) {
    if (PAGE_EXPORTS.has(k)) continue;
    if (httpMethods.includes(k)) {
      throw new Error(`Page "${rel}" exports HTTP handler "${k}". Use "export const action" or route.ts.`);
    }
    if (/^[A-Z]/.test(k)) continue;
    const h = HOOK_RENAMES[k] ?? nearestName(k, PAGE_EXPORTS, 2);
    if (h) throw new Error(`Unknown page export "${k}" in "${rel}". Use "${h}".`);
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
