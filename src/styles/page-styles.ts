import { dirname, relative, resolve } from "node:path";
import { pageSources } from "../core/internal";
import type { Layout, Page, Site } from "../index";
import {
  compareRouteFiles,
  discoverServerStyles,
  getRuntimeLoadedCss,
  hasCssClassRule,
  LAYOUT_FILE_RE,
  readModuleClassTokens,
  readTextIfExists,
  type DiscoveredStyles,
  type ScannedFileStyles,
} from "./discover";
import type { FontSpec, ResolvedFont } from "./fonts";
import { resolvePageFonts } from "./page-fonts";
import { normalizeDarkMode, type CssAssetCacheEntry, type DarkModeOption, type TailwindCompiler } from "./process";

export interface StyleCache {
  tokens: Map<string, { sig: string; list: string[] }>;
  compilers: Map<string, { sig: string; deps: string[]; compile: TailwindCompiler }>;
  fonts: Map<string, Promise<ResolvedFont>>;
  assets: Map<string, CssAssetCacheEntry>;
  serverStyles: Map<string, ScannedFileStyles>;
}

export function createStyleCache(): StyleCache {
  return {
    tokens: new Map(),
    compilers: new Map(),
    fonts: new Map(),
    assets: new Map(),
    serverStyles: new Map(),
  };
}

export function asStyleList(input?: string | readonly string[]): string[] {
  if (!input) return [];
  return Array.isArray(input) ? [...input] : [input as string];
}

/** Blocking head snippet applying dark mode before first paint with zero flash. */
export function darkModeHead(option?: DarkModeOption, withToggle = false): string {
  const config = normalizeDarkMode(option);
  if (!config) return "";
  const scheme = config.defaultTheme === "dark" ? "dark light" : "light dark";
  const key = JSON.stringify(config.storageKey);
  const def = JSON.stringify(config.defaultTheme);
  const attr = config.mode === "attribute" ? JSON.stringify(config.attribute) : '""';
  const apply =
    config.mode === "attribute"
      ? `d.setAttribute(${attr},x?"dark":"light")`
      : `d.classList.toggle(${JSON.stringify(config.className)},x)`;
  const sel = "[data-theme-toggle]";
  const tgl = withToggle
    ? `p=()=>{for(var b of d.querySelectorAll("${sel}"))` +
      `b.setAttribute("aria-pressed",x?"true":"false")},t=()=>s(x?"light":"dark"),`
    : "";
  const ev = withToggle
    ? `addEventListener("DOMContentLoaded",p);addEventListener("bloodjet:nav",p);` +
      `d.addEventListener("click",e=>e.target?.closest?.("${sel}")&&t());`
    : "";
  const script =
    `(()=>{var d=document.documentElement,m=matchMedia("(prefers-color-scheme:dark)"),k=${key},u=${def},x=0,` +
    `g=()=>{try{return localStorage.getItem(k)||u}catch{return u}},${tgl}` +
    `a=v=>{x=v==="dark"||(v!=="light"&&m.matches);${apply};` +
    `d.style.colorScheme=x?"dark":"light"${withToggle ? ";p()" : ""}},` +
    `s=v=>{try{v==="system"?localStorage.removeItem(k):localStorage.setItem(k,v)}catch{}a(v)};` +
    `a(g());m.addEventListener("change",()=>{g()==="system"&&a("system")});` +
    `addEventListener("storage",e=>{(!e.key||e.key===k)&&a(g())});${ev}` +
    `window.__bloodjetTheme={attr:${attr},get:g,set:s${withToggle ? ",toggle:t" : ""}}})()`;
  return `<meta name="color-scheme" content="${scheme}"/><script>${script}</script>`;
}

async function checkFontVarOverrides(
  paths: readonly string[],
  fonts: readonly FontSpec[],
  root: string,
  assets: Record<string, string>,
  checked: Set<string>,
): Promise<void> {
  const vars = fonts.filter((f) => f.variable);
  for (const queue = vars.length ? [...paths] : []; queue.length; ) {
    const abs = resolve(queue.pop()!);
    if (checked.has(abs)) continue;
    checked.add(abs);
    const raw = await readTextIfExists(abs, assets);
    if (!raw) continue;
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    for (const [, p] of src.matchAll(/@import\s+(?:url\(\s*)?["'](\.[^"']+)["']/g))
      queue.push(resolve(dirname(abs), p!.replace(/(?:\.css)?$/, ".css")));
    for (const bm of src.matchAll(/([^{};]+)\{([^}]*)\}/g)) {
      // Tailwind's @theme lands in a cascade layer, so Site.fonts still wins.
      if (!/(?:^|,)\s*(?::root|html|:host)\s*(?:,|$)/i.test(bm[1]!)) continue;
      for (const dm of bm[2]!.matchAll(/(--[\w-]+)\s*:/g)) {
        const hit = vars.find((f) => f.variable === dm[1]);
        if (hit) {
          const ln = src.slice(0, bm.index! + bm[0].indexOf(dm[1]!)).split("\n").length;
          throw new Error(
            `${relative(root, abs)}:${ln}: "${dm[1]}" overrides Site.fonts ("${hit.name}"); remove or rename it.`,
          );
        }
      }
    }
  }
}

function selectPageStylePaths(
  page: Page,
  layouts: Layout[],
  bodyHtml: string,
  disc: DiscoveredStyles,
  site: Site,
  siteEntry: string | undefined,
  resolveStyle: (path: string) => string,
) {
  const seenPlain = new Set<string>();
  const pushPlain = (target: string[], list?: readonly string[]) => {
    for (const p of list ?? []) {
      const key = resolve(p).replaceAll("\\", "/");
      if (!seenPlain.has(key) && seenPlain.add(key)) target.push(p);
    }
  };
  const siteNorm = siteEntry?.replaceAll("\\", "/");
  const siteRec = siteNorm ? disc.byEntry.get(siteNorm) : undefined;
  const sitePaths: string[] = [];
  pushPlain(sitePaths, siteRec?.plain);
  pushPlain(sitePaths, asStyleList(site.style).map(resolveStyle));

  const layoutPaths: string[] = [];
  const pagePaths: string[] = [];
  const isLive = Boolean(page.render);
  const srcs = pageSources.get(page);
  let modPaths: string[];

  if (srcs?.length) {
    const ordered: string[] = [];
    const seenOrd = new Set<string>();
    const addMods = (list?: readonly string[]) => {
      for (const m of list ?? []) {
        const n = m.replaceAll("\\", "/");
        if (!seenOrd.has(n) && seenOrd.add(n)) ordered.push(m);
      }
    };
    addMods(siteRec?.modules);
    // Exact cascade order: outer-to-inner layouts -> page -> scoped boundaries.
    const layoutSrcs = srcs.filter((f) => LAYOUT_FILE_RE.test(f));
    const pageSrc = srcs[0]!;
    const restSrcs = [
      ...(LAYOUT_FILE_RE.test(pageSrc) ? [] : [pageSrc]),
      ...srcs.slice(1).filter((f) => !LAYOUT_FILE_RE.test(f)),
    ];
    let hasDyn = Boolean(siteRec?.hasDynamicImport);
    for (const f of layoutSrcs) {
      const rec = disc.byEntry.get(f.replaceAll("\\", "/"));
      if (rec?.hasDynamicImport) hasDyn = true;
      pushPlain(layoutPaths, rec?.plain);
      addMods(rec?.modules);
    }
    pushPlain(
      layoutPaths,
      layouts.flatMap((l) => asStyleList(l.style).map(resolveStyle)),
    );
    for (const f of restSrcs) {
      const rec = disc.byEntry.get(f.replaceAll("\\", "/"));
      if (rec?.hasDynamicImport) hasDyn = true;
      pushPlain(pagePaths, rec?.plain);
      addMods(rec?.modules);
    }
    if (hasDyn) {
      pushPlain(pagePaths, disc.dynamic.plain);
      addMods(disc.dynamic.modules);
    }
    if (isLive) {
      modPaths = ordered;
    } else {
      const directSet = new Set(ordered.map((m) => m.replaceAll("\\", "/")));
      addMods([...disc.modules.keys()]);
      modPaths = ordered.filter((modPath) => {
        const classes = disc.modules.get(modPath) ?? [];
        return classes.length
          ? classes.some((cls) => bodyHtml.includes(cls))
          : directSet.has(modPath.replaceAll("\\", "/"));
      });
    }
  } else {
    pushPlain(
      layoutPaths,
      layouts.flatMap((l) => asStyleList(l.style).map(resolveStyle)),
    );
    const siteMods = siteRec ? [...siteRec.modules] : [...disc.modules.keys()];
    if (siteRec?.hasDynamicImport) {
      for (const m of disc.dynamic.modules) if (!siteMods.includes(m)) siteMods.push(m);
      pushPlain(pagePaths, disc.dynamic.plain);
    }
    modPaths = siteMods.filter((modPath) => {
      if (isLive) return true;
      const classes = disc.modules.get(modPath) ?? [];
      return !classes.length || classes.some((cls) => bodyHtml.includes(cls));
    });
  }

  pushPlain(pagePaths, asStyleList(page.style).map(resolveStyle));
  return { sitePaths, layoutPaths, modPaths, pagePaths };
}

/** Lazily initialized build-time style coordinator so core stays small and unused features cost zero. */
export async function createPageStyles(options: {
  root: string;
  srcDir: string;
  siteEntry?: string;
  site: Site;
  assets: Record<string, string>;
  config: { publicAssetPrefix: string; localAssetPrefix: string };
  toLocalKey: (url: string) => string;
  files: Map<string, Blob>;
  resolveStyle: (path: string) => string;
  link: (path: string) => Promise<string[]>;
  getCache: () => StyleCache;
}) {
  const { site, assets } = options;
  const entryText = options.siteEntry ? ((await readTextIfExists(options.siteEntry, assets)) ?? "") : "";
  const collectRoots = () => {
    const roots: string[] = [];
    const seen = new Set<string>();
    const add = (p?: string) => {
      if (!p) return;
      const n = p.replaceAll("\\", "/");
      if (!seen.has(n) && seen.add(n)) roots.push(p);
    };
    add(options.siteEntry);
    const routeFiles = (site.pages ?? []).flatMap((p) => [...(pageSources.get(p) ?? [])]).sort(compareRouteFiles);
    for (const f of routeFiles) add(f);
    return roots;
  };

  let rootsSig = "";
  let runtimeSig = "";
  let lastPageCount = -1;
  let discovered: DiscoveredStyles = { byEntry: new Map(), modules: new Map(), dynamic: { plain: [], modules: [] } };
  const refreshDiscovered = async () => {
    const rt = getRuntimeLoadedCss(options.root);
    const rtSig = `${rt.modules.size}:${rt.plain.size}`;
    const pageCount = site.pages?.length ?? 0;
    if (pageCount === lastPageCount && rtSig === runtimeSig) return discovered;
    const prevRtSig = runtimeSig;
    const roots = collectRoots();
    const sig = roots.join("|");
    lastPageCount = pageCount;
    runtimeSig = rtSig;
    if (sig === rootsSig && rtSig === prevRtSig) return discovered;
    rootsSig = sig;
    discovered = await discoverServerStyles(roots, assets, options.getCache(), options.root);
    return discovered;
  };
  await refreshDiscovered();

  const checkedVars = new Set<string>();
  const darkHeadBase = darkModeHead(site.darkMode, false) || undefined;
  const darkHeadToggle = darkModeHead(site.darkMode, true) || undefined;
  const compiledCache = new Map<string, string>();
  const readCompiled = async (modPath: string): Promise<string> => {
    let text = compiledCache.get(modPath);
    if (text !== undefined) return text;
    try {
      const built = await Bun.build({ entrypoints: [modPath], minify: true });
      text = (await Promise.all(built.outputs.filter((o) => o.path.endsWith(".css")).map((o) => o.text()))).join("\n");
    } catch {
      // Broken CSS modules are reported by the main bundler, not the missing-rule check.
      text = "";
    }
    compiledCache.set(modPath, text);
    return text;
  };

  return {
    async forPage(page: Page, layouts: Layout[], bodyHtml: string) {
      const disc = await refreshDiscovered();
      const { sitePaths, layoutPaths, modPaths, pagePaths } = selectPageStylePaths(
        page,
        layouts,
        bodyHtml,
        disc,
        site,
        options.siteEntry,
        options.resolveStyle,
      );
      const pageFonts = [...(site.fonts ?? []), ...(page.fonts ?? [])];
      await checkFontVarOverrides(
        [...sitePaths, ...layoutPaths, ...pagePaths],
        pageFonts,
        options.root,
        assets,
        checkedVars,
      );

      const linkAll = (paths: string[]) => Promise.all(paths.map((p) => options.link(p))).then((a) => a.flat());
      const [siteUrls, layoutUrls, modUrls, pageUrls] = await Promise.all([
        linkAll(sitePaths),
        linkAll(layoutPaths),
        linkAll(modPaths),
        linkAll(pagePaths),
      ]);
      const order = (islandUrls: string[]) => [
        ...new Set([
          ...siteUrls,
          ...layoutUrls,
          ...modUrls,
          ...islandUrls.filter((u) => u.endsWith(".css")),
          ...pageUrls,
          ...islandUrls.filter((u) => !u.endsWith(".css")),
        ]),
      ];

      let fontHead: string | undefined;
      if (pageFonts.length) {
        const cssUrls = [...new Set([...siteUrls, ...layoutUrls, ...modUrls, ...pageUrls])].filter((u) =>
          u.endsWith(".css"),
        );
        const cssText = (
          await Promise.all(cssUrls.map((u) => options.files.get(options.toLocalKey(u))?.text() ?? ""))
        ).join("\n");
        const resolved = await resolvePageFonts(pageFonts, {
          root: options.root,
          srcDir: options.srcDir,
          publicAssetPrefix: options.config.publicAssetPrefix,
          localAssetPrefix: options.config.localAssetPrefix,
          cache: options.getCache().fonts,
          bodyHtml,
          lang: page.meta?.lang ?? site.meta?.lang,
          cssText,
        });
        fontHead = resolved.headHtml || undefined;
        for (const [key, blob] of resolved.files) options.files.set(key, blob);
      }

      let darkHead = darkHeadBase;
      if (darkHeadToggle) {
        const srcs = pageSources.get(page);
        let on = bodyHtml.includes("data-theme-toggle");
        if (!on && page.render) {
          on = srcs?.length
            ? (await Promise.all(srcs.map((f) => readTextIfExists(f, assets)))).some((t) =>
                t?.includes("data-theme-toggle"),
              )
            : entryText.includes("data-theme-toggle");
        }
        if (on) darkHead = darkHeadToggle;
      }
      return { order, darkHead, fontHead };
    },

    /** Fail the build if rendered HTML uses a non-empty class from any loaded CSS module missing from CSS output. */
    async verifyPageCss(pagePath: string, bodyHtml: string, urls: readonly string[]) {
      if (!bodyHtml.includes("class=")) return;
      const runtime = getRuntimeLoadedCss(options.root);
      const candidates = new Set<string>([...discovered.modules.keys(), ...runtime.modules.keys()]);
      if (!candidates.size) return;

      const htmlClasses = new Set<string>();
      for (const m of bodyHtml.matchAll(/\bclass=(?:"([^"]*)"|'([^']*)')/g)) {
        for (const tok of (m[1] ?? m[2] ?? "").split(/\s+/)) if (tok) htmlClasses.add(tok);
      }
      if (!htmlClasses.size) return;

      const pageCss = (
        await Promise.all(
          urls.filter((u) => u.endsWith(".css")).map((u) => options.files.get(options.toLocalKey(u))?.text() ?? ""),
        )
      ).join("\n");

      for (const modPath of candidates) {
        const classes = discovered.modules.get(modPath) ?? (await readModuleClassTokens(modPath));
        for (const cls of classes) {
          if (!htmlClasses.has(cls) || hasCssClassRule(pageCss, cls)) continue;
          if (hasCssClassRule(await readCompiled(modPath), cls)) {
            const label = (relative(options.root, modPath) || modPath).replaceAll("\\", "/");
            throw new Error(
              `Page "${pagePath}" uses CSS module class "${cls}" from "${label}", ` +
                `but its rules are missing from the CSS output.`,
            );
          }
        }
      }
    },
  };
}
