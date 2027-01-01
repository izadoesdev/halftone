import { dirname, relative, resolve } from "node:path";
import { hash } from "../core/cache";
import { asList } from "../core/http-utils";
import { pageSources, staticPageMeta } from "../core/internal";
import { warnAboutValue } from "../core/value-warning";
import type { Layout, Page, Site } from "../index";
import { mayLimitStyles } from "../routing/rules";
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
import { normalizeDarkMode, type CssAssetCacheEntry, type DarkModeOption, type TailwindCompilerEntry } from "./process";

export interface StyleCache {
  tokens: Map<string, { sig: string; list: string[] }>;
  compilers: Map<string, TailwindCompilerEntry>;
  fonts: Map<string, Promise<ResolvedFont>>;
  assets: Map<string, CssAssetCacheEntry>;
  serverStyles: Map<string, ScannedFileStyles>;
}

/** The words of every scanned file can be megabytes on disk, so they are loaded on first use. */
export function createStyleCache(loadTokens: () => StyleCache["tokens"] = () => new Map()): StyleCache {
  let tokens: StyleCache["tokens"] | undefined;
  return {
    get tokens() {
      return (tokens ??= loadTokens());
    },
    compilers: new Map(),
    fonts: new Map(),
    assets: new Map(),
    serverStyles: new Map(),
  };
}

export const asStyleList = (input?: string | readonly string[]): string[] => asList(input);

function darkModeScript(option?: DarkModeOption, withToggle = false): { meta: string; script: string } | null {
  const config = normalizeDarkMode(option);
  if (!config) return null;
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
    `s=v=>{try{v===u?localStorage.removeItem(k):localStorage.setItem(k,v)}catch{}a(v)};` +
    `a(g());m.addEventListener("change",()=>{g()==="system"&&a("system")});` +
    `addEventListener("storage",e=>{(!e.key||e.key===k)&&a(g())});${ev}` +
    `window.__bloodjetTheme={attr:${attr},get:g,set:s${withToggle ? ",toggle:t" : ""}}})()`;
  return { meta: `<meta name="color-scheme" content="${scheme}"/>`, script };
}

export function darkModeHead(option?: DarkModeOption, withToggle = false): string {
  const parts = darkModeScript(option, withToggle);
  return parts ? `${parts.meta}<script>${parts.script}</script>` : "";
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

export async function createPageStyles(options: {
  root: string;
  srcDir: string;
  siteEntry?: string;
  site: Site;
  assets: Record<string, string>;
  config: { publicAssetPrefix: string; localAssetPrefix: string };
  toLocalKey: (url: string) => string;
  files: Map<string, Blob>;
  hashedAssets?: Set<string>;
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
  let inflight: { pageCount: number; rtSig: string; promise: Promise<DiscoveredStyles> } | undefined;
  const refreshDiscovered = async (): Promise<DiscoveredStyles> => {
    while (true) {
      const rt = getRuntimeLoadedCss(options.root);
      const rtSig = `${rt.modules.size}:${rt.plain.size}`;
      const pageCount = site.pages?.length ?? 0;
      if (inflight) {
        if (inflight.pageCount === pageCount && inflight.rtSig === rtSig) return inflight.promise;
        await inflight.promise;
        continue;
      }
      if (pageCount === lastPageCount && rtSig === runtimeSig) return discovered;
      const roots = collectRoots();
      const sig = roots.join("|");
      if (sig === rootsSig && rtSig === runtimeSig) {
        lastPageCount = pageCount;
        return discovered;
      }
      const promise = discoverServerStyles(roots, assets, options.getCache(), options.root).then((next) => {
        discovered = next;
        rootsSig = sig;
        runtimeSig = rtSig;
        lastPageCount = pageCount;
        return next;
      });
      const current = { pageCount, rtSig, promise };
      inflight = current;
      try {
        return await promise;
      } finally {
        if (inflight === current) inflight = undefined;
      }
    }
  };
  await refreshDiscovered();

  const checkedVars = new Set<string>();
  const darkBase = darkModeScript(site.darkMode, false);
  const darkToggle = darkModeScript(site.darkMode, true);
  const darkHeadBase = darkBase?.meta;
  const darkScriptBase = darkBase?.script;
  const darkHeadToggle = darkToggle?.meta;
  const darkScriptToggle = darkToggle?.script;
  const readCss = async (urls: readonly string[]) => {
    const sheets = urls.filter((u) => u.endsWith(".css"));
    return (await Promise.all(sheets.map((u) => options.files.get(options.toLocalKey(u))?.text() ?? ""))).join("\n");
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
      let fontCss: string | undefined;
      let fontUrl: string | undefined;
      if (pageFonts.length) {
        const cssText = await readCss([...new Set([...siteUrls, ...layoutUrls, ...modUrls, ...pageUrls])]);
        const resolved = await resolvePageFonts(pageFonts, {
          root: options.root,
          srcDir: options.srcDir,
          publicAssetPrefix: options.config.publicAssetPrefix,
          localAssetPrefix: options.config.localAssetPrefix,
          cache: options.getCache().fonts,
          bodyHtml,
          lang: staticPageMeta(page.meta)?.lang ?? site.meta?.lang,
          cssText,
        });
        fontHead = resolved.preloads || undefined;
        fontCss = resolved.fontCss || undefined;
        const fontFiles = resolved.files;
        if (fontCss && site.navigation) {
          const name = `${hash(fontCss)}.css`;
          fontUrl = options.config.publicAssetPrefix + name;
          if (mayLimitStyles(site))
            fontFiles.set(
              options.config.localAssetPrefix + name,
              new Blob([fontCss], { type: "text/css;charset=utf-8" }),
            );
        }
        for (const [key, blob] of fontFiles) {
          options.files.set(key, blob);
          options.hashedAssets?.add(key);
        }
      }

      let darkHead = darkHeadBase;
      let darkScript = darkScriptBase;
      if (darkScriptToggle) {
        const srcs = pageSources.get(page);
        // A page switch runs no new scripts, so with navigation all pages have the same one.
        let on = Boolean(site.navigation) || bodyHtml.includes("data-theme-toggle");
        if (!on && page.render) {
          on = srcs?.length
            ? (await Promise.all(srcs.map((f) => readTextIfExists(f, assets)))).some((t) =>
                t?.includes("data-theme-toggle"),
              )
            : entryText.includes("data-theme-toggle");
        }
        if (on) {
          darkHead = darkHeadToggle;
          darkScript = darkScriptToggle;
        }
      }
      return { order, darkHead, darkScript, fontHead, fontCss, fontUrl };
    },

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

      const pageCss = await readCss(urls);

      for (const modPath of candidates) {
        const classes = discovered.modules.get(modPath) ?? (await readModuleClassTokens(modPath));
        for (const cls of classes) {
          if (!htmlClasses.has(cls) || hasCssClassRule(pageCss, cls)) continue;
          if (hasCssClassRule(await readCss(await options.link(modPath)), cls)) {
            const label = (relative(options.root, modPath) || modPath).replaceAll("\\", "/");
            // The name can come from data of the site, so the build goes on.
            warnAboutValue(
              `Page ${pagePath}: class "${cls}" is one of "${label}", but the page doesn't load its rules.`,
            );
          }
        }
      }
    },
  };
}
