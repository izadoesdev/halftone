import { statSync } from "node:fs";
import { resolve } from "node:path";
import { rebuildStyle, type StyleEntryMeta, type createBuildCache } from "../build/build";
import { keepEarlierBundles } from "../build/bundle";
import { writePage } from "../build/pages";
import { buildPatch, refreshBundle } from "../build/refresh";
import {
  listPublicFiles,
  manifestPath,
  type CachedPage,
  type CspHashes,
  type Files,
  type Manifest,
} from "../core/constants";
import { escapeInlineCss } from "../core/http-utils";
import type { ScriptSwap, Snapshot } from "./snapshot";

type BuildCache = ReturnType<typeof createBuildCache>;

export type CssSwap = [oldUrl: string, newUrl: string, inlineCss?: string];

/** Leaves out the text of a big stylesheet. An undefined entry would reach the browser as null, and empty the page's CSS. */
async function cssSwap(oldUrl: string, newUrl: string, css: Blob | undefined): Promise<CssSwap> {
  return css && css.size <= 65_536 ? [oldUrl, newUrl, escapeInlineCss(await css.text())] : [oldUrl, newUrl];
}

const normPath = (path: string) => path.replaceAll("\\", "/");
const sha256Token = (content: string) => `'sha256-${new Bun.CryptoHasher("sha256").update(content).digest("base64")}'`;

async function updateManifestHashedAssets(
  files: Files,
  added: readonly string[],
  removed: readonly string[],
): Promise<void> {
  const mf = files.get(manifestPath);
  if (!mf || mf.size === 0) return;
  try {
    const manifest = JSON.parse(await mf.text()) as Manifest;
    const set = new Set(manifest.hashedAssets ?? []);
    for (const k of removed) set.delete(k);
    for (const k of added) if (k !== manifestPath && files.has(k)) set.add(k);
    const hashed = [...set].filter((k) => files.has(k)).sort();
    if (hashed.length) manifest.hashedAssets = hashed;
    else delete manifest.hashedAssets;
    manifest.publicFiles = listPublicFiles(files);
    files.set(manifestPath, new Blob([JSON.stringify(manifest)]));
  } catch {}
}

function evictAsset(
  currentFiles: Files,
  nextFiles: Files,
  key: string,
  keepPrevious: (key: string, blob: Blob) => void,
) {
  const oldBlob = currentFiles.get(key);
  if (!oldBlob) return;
  keepPrevious(key, oldBlob);
  nextFiles.delete(key);
}

function matchAffected<T extends { inputs: Set<string> }>(entries: Iterable<T>, files: string[]): T[] | undefined {
  const affected: T[] = [];
  for (const meta of entries) {
    if (files.some((file) => meta.inputs.has(file))) affected.push(meta);
  }
  if (!affected.length) return undefined;
  if (files.some((file) => !affected.some((meta) => meta.inputs.has(file)))) return undefined;
  return affected;
}

/** Puts the new styles into a page that still has the stand-ins, and tells which style hashes changed. */
function swapStyles(html: string, swaps: readonly CssSwap[]): { html: string; hashes: Map<string, string> } {
  const hashes = new Map<string, string>();
  // Inlined styles stand in the head. What looks like one further down is page content.
  const headEnd = Math.max(0, html.indexOf("</head>"));
  let head = html.slice(0, headEnd);
  let body = html.slice(headEnd);
  for (const [oldUrl, newUrl, inlineCss] of swaps) {
    body = body.replaceAll(oldUrl, newUrl);
    if (inlineCss !== undefined) {
      const marker = `data-bloodjet-css="${oldUrl}">`;
      let start = head.indexOf(marker);
      while (start !== -1) {
        const cssStart = start + marker.length;
        const cssEnd = head.indexOf("</style>", cssStart);
        if (cssEnd === -1) break;
        const oldCss = head.slice(cssStart, cssEnd);
        if (oldCss !== inlineCss) hashes.set(sha256Token(oldCss), sha256Token(inlineCss));
        const swapped = `data-bloodjet-css="${newUrl}">${inlineCss}`;
        head = head.slice(0, start) + swapped + head.slice(cssEnd);
        start = head.indexOf(marker, start + swapped.length);
      }
    }
    head = head.replaceAll(oldUrl, newUrl);
  }
  return { html: head + body, hashes };
}

/** Writes the pages in `files` again with the new styles, and keeps them in `pages` for the next change. */
export async function rewritePageStyles(
  files: Files,
  pages: Map<string, CachedPage>,
  swaps: CssSwap[],
): Promise<Files> {
  if (!swaps.length) return files;
  const next: Files = new Map(files);
  const manifest = JSON.parse((await files.get(manifestPath)?.text()) || "{}") as Manifest;
  let hasNewHashes = false;
  for (const [output, entry] of pages) {
    const { html, hashes } = swapStyles(entry.page.html, swaps);
    if (html === entry.page.html) continue;
    const page = { html, foreign: entry.page.foreign };
    const swapHashes = (csp: CspHashes | undefined): CspHashes | undefined =>
      csp?.style && hashes.size ? { ...csp, style: csp.style.map((hash) => hashes.get(hash) ?? hash) } : csp;
    pages.set(output, { ...entry, page, cspHashes: swapHashes(entry.cspHashes) });
    if (files.has(output)) next.set(output, writePage(page, manifest).file);
    const sent = manifest.cspHashes?.[output];
    if (sent?.style && hashes.size) {
      manifest.cspHashes![output] = swapHashes(sent)!;
      hasNewHashes = true;
    }
  }
  if (hasNewHashes) next.set(manifestPath, new Blob([JSON.stringify(manifest)]));
  return next;
}

type Update = {
  nextFiles: Files;
  swaps: CssSwap[];
  added: string[];
  removed: string[];
  /** Run once every part has built. After a failed edit the server still matches what the open pages run. */
  accept: (() => void)[];
};

const startUpdate = (current: Snapshot): Update => ({
  nextFiles: new Map(current.files),
  swaps: [],
  added: [],
  removed: [],
  accept: [],
});

async function finishUpdate({ nextFiles, added, removed, accept }: Update): Promise<void> {
  for (const run of accept) run();
  if (added.length || removed.length) await updateManifestHashedAssets(nextFiles, added, removed);
}

/** Rebuilds a stylesheet and swaps it in. False when the pages need new HTML for it. */
async function swapStyle(
  root: string,
  current: Snapshot,
  cache: BuildCache,
  meta: StyleEntryMeta,
  out: Update,
  keepPrevious: (key: string, blob: Blob) => void,
): Promise<boolean> {
  const built = await rebuildStyle(meta, root);
  const newUrl = built.urls[0];
  const newLocal = newUrl.slice(current.config.basePath.length);
  const cssBlob = built.files.get(newLocal) ?? built.files.values().next().value;
  const oldUrl = meta.url;
  const oldLocal = oldUrl.slice(current.config.basePath.length);
  const wasExternal = current.files.has(oldLocal);
  if (!wasExternal && cssBlob && Bun.gzipSync(await cssBlob.bytes()).length > 8_192) return false;
  if (oldUrl !== newUrl) {
    evictAsset(current.files, out.nextFiles, oldLocal, keepPrevious);
    evictAsset(current.files, out.nextFiles, `${oldLocal}.map`, keepPrevious);
    out.removed.push(oldLocal, `${oldLocal}.map`);
    out.swaps.push(await cssSwap(oldUrl, newUrl, cssBlob));
  }
  for (const [url, blob] of built.files) {
    if (!wasExternal && (url === newLocal || url === `${newLocal}.map`)) {
      // It stands in the page itself, but an open page under Site.csp can only take the new one from a file.
      keepPrevious(url, blob);
      continue;
    }
    out.nextFiles.set(url, blob);
    out.added.push(url);
  }
  out.accept.push(() => {
    cache.bundles.set(meta.entry, built);
    meta.url = newUrl;
    meta.inputs = built.inputs;
  });
  return true;
}

/** Adds the Tailwind classes an edit introduced to the stylesheets that use them. */
async function swapTailwindStyles(
  root: string,
  current: Snapshot,
  cache: BuildCache,
  files: readonly string[],
  out: Update,
  keepPrevious: (key: string, blob: Blob) => void,
): Promise<boolean> {
  const styles = [...cache.styleEntries.values()].filter((meta) => meta.options.usedTailwind?.value);
  if (!styles.length || !cache.styles) return true;
  const { addTailwindClasses } = await import("../styles");
  let added = false;
  for (const file of files) if (await addTailwindClasses(cache.styles, file)) added = true;
  if (!added) return true;
  for (const meta of styles) {
    const tailwind = meta.options.usedTailwind!;
    tailwind.scanned = true;
    try {
      if (!(await swapStyle(root, current, cache, meta, out, keepPrevious))) return false;
    } finally {
      tailwind.scanned = false;
    }
  }
  return true;
}

export async function tryCssFastPath(
  root: string,
  current: Snapshot,
  cache: BuildCache,
  changed: Set<string>,
  keepPrevious: (key: string, blob: Blob) => void,
  isClosed: () => boolean,
): Promise<{ snapshot: Snapshot; swaps: CssSwap[]; hadIncomplete: boolean } | undefined> {
  if (!cache.styleEntries.size) return undefined;
  const hadIncomplete = Boolean(current.complete);
  const files = [...changed].filter((p) => p !== root).map(normPath);
  if (!files.length || files.some((f) => !f.endsWith(".css"))) return undefined;

  const affected = matchAffected(cache.styleEntries.values(), files);
  if (!affected) return undefined;

  const out = startUpdate(current);
  for (const meta of affected) {
    if (!(await swapStyle(root, current, cache, meta, out, keepPrevious)) || isClosed()) return undefined;
  }
  await finishUpdate(out);
  const { nextFiles, swaps } = out;
  return {
    snapshot: {
      ...current,
      id: Bun.randomUUIDv7(),
      from: current.id,
      files: nextFiles,
      css: swaps.length ? swaps : undefined,
      hmr: undefined,
      htmlStale: true,
      ...(hadIncomplete ? { complete: undefined, ensure: undefined } : {}),
    },
    swaps,
    hadIncomplete,
  };
}

export async function tryIslandFastPath(
  root: string,
  current: Snapshot,
  cache: BuildCache,
  changed: Set<string>,
  keepPrevious: (key: string, blob: Blob) => void,
  isClosed: () => boolean,
): Promise<{ snapshot: Snapshot; dirtyFiles: string[] } | undefined> {
  if (!cache.refresh || !cache.refreshEntries.size || (current.complete && !cache.pageInputs.size)) return undefined;
  const hadIncomplete = Boolean(current.complete);
  const files = [...changed].filter((p) => p !== root).map(normPath);
  if (!files.length) return undefined;
  const isCode = (p: string) => /\.(?:[cm]?[jt]sx?|css)$/.test(p);
  if (files.some((f) => !isCode(f) || statSync(f, { throwIfNoEntry: false })?.isDirectory())) return undefined;
  const siteTsx = normPath(resolve(root, "site.tsx"));
  const siteTs = normPath(resolve(root, "site.ts"));
  if (files.some((f) => f === siteTsx || f === siteTs)) return undefined;
  if (files.some((f) => f.includes("/routes/") || f.endsWith("/routes"))) return undefined;
  if (files.some((f) => cache.styleEntries.has(f) || cache.pageInputs.has(f))) return undefined;

  const affected = matchAffected(cache.refreshEntries.values(), files);
  if (!affected) return undefined;
  for (const [bundleKey, bundle] of cache.bundles) {
    if (
      !bundleKey.startsWith("islands:") &&
      !cache.refreshEntries.has(bundleKey) &&
      files.some((f) => bundle.inputs.has(f))
    ) {
      return undefined;
    }
  }

  const hmrPairs: ScriptSwap[] = [];
  const out = startUpdate(current);
  const { nextFiles, swaps: cssPairs } = out;
  for (const meta of affected) {
    const scripts = [meta.url, ...meta.earlier.keys()];
    const patch =
      meta.bundle.modules &&
      (await buildPatch(
        root,
        files.filter((file) => meta.inputs.has(file)),
        { modules: meta.bundle.modules, clients: meta.clients, assets: meta.assets },
        cache.refresh,
        meta.publicDefines,
        meta.plugins,
      ));
    if (isClosed()) return undefined;
    if (patch) {
      nextFiles.set(patch.url, patch.file);
      out.added.push(patch.url);
      for (const url of scripts) hmrPairs.push([url, patch.url, patch.ids]);
      out.accept.push(patch.accept, () => {
        // The next page load needs a bundle with this edit in it.
        cache.bundles.delete(meta.key);
      });
      continue;
    }
    const built = await refreshBundle(
      root,
      meta.entry,
      meta.assets,
      meta.clients,
      cache.refresh,
      meta.publicDefines,
      meta.plugins,
    );
    if (isClosed()) return undefined;
    const newJs = built.urls.find((u) => u.endsWith(".js"));
    if (!newJs) return undefined;
    const newCss = built.urls.find((u) => u.endsWith(".css"));
    if (newJs !== meta.url) {
      evictAsset(current.files, nextFiles, meta.url, keepPrevious);
      out.removed.push(meta.url);
    }
    if (meta.css && newCss && newCss !== meta.css) {
      evictAsset(current.files, nextFiles, meta.css, keepPrevious);
      out.removed.push(meta.css);
      cssPairs.push(await cssSwap(meta.css, newCss, built.files.get(newCss)));
    }
    for (const [url, blob] of built.files) {
      nextFiles.set(url, blob);
      out.added.push(url);
    }
    for (const url of scripts) if (url !== newJs) hmrPairs.push([url, newJs]);
    out.accept.push(() => {
      cache.bundles.set(meta.key, built);
      meta.earlier = keepEarlierBundles(meta, built);
      meta.isServed &&= meta.url === newJs;
      meta.bundle = built;
      meta.url = newJs;
      meta.css = newCss;
      meta.inputs = built.inputs;
    });
  }

  if (!(await swapTailwindStyles(root, current, cache, files, out, keepPrevious)) || isClosed()) return undefined;
  await finishUpdate(out);
  return {
    snapshot: {
      ...current,
      id: Bun.randomUUIDv7(),
      from: current.id,
      files: nextFiles,
      hmr: hmrPairs.length ? hmrPairs : undefined,
      css: cssPairs.length ? cssPairs : undefined,
      htmlStale: true,
      ...(hadIncomplete ? { complete: undefined, ensure: undefined } : {}),
    },
    dirtyFiles: files,
  };
}
