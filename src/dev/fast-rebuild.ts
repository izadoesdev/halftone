import { statSync } from "node:fs";
import { resolve } from "node:path";
import { rebuildStyle, type createBuildCache } from "../build/build";
import { refreshBundle } from "../build/refresh";
import type { Files } from "../core/constants";
import type { Snapshot } from "./snapshot";

type BuildCache = ReturnType<typeof createBuildCache>;

export type CssSwap = [oldUrl: string, newUrl: string, inlineCss?: string];

const stripInlineCss = (css: string) =>
  css
    .replace(/\n?\/\*# sourceMappingURL=[^\n*]+\*\/\s*$/g, "")
    .replace(/<\/(style)/gi, "<\\/$1")
    .trimEnd();

const normPath = (path: string) => path.replaceAll("\\", "/");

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

export async function rewriteHtmlUrls(files: Files, swaps: CssSwap[]): Promise<Files> {
  if (!swaps.length) return files;
  const next: Files = new Map(files);
  const htmlKeys: string[] = [];
  for (const key of files.keys()) if (key.endsWith(".html")) htmlKeys.push(key);
  await Promise.all(
    htmlKeys.map(async (key) => {
      const blob = files.get(key)!;
      const text = await blob.text();
      let updated = text;
      for (const [oldUrl, newUrl, inlineCss] of swaps) {
        if (!updated.includes(oldUrl)) continue;
        if (inlineCss !== undefined) {
          const marker = `data-bloodjet-css="${oldUrl}">`;
          let pos = updated.indexOf(marker);
          while (pos !== -1) {
            const bodyStart = pos + marker.length;
            const bodyEnd = updated.indexOf("</style>", bodyStart);
            if (bodyEnd === -1) break;
            const rep = `data-bloodjet-css="${newUrl}">${inlineCss}`;
            updated = updated.slice(0, pos) + rep + updated.slice(bodyEnd);
            pos = updated.indexOf(marker, pos + rep.length);
          }
        }
        updated = updated.replaceAll(oldUrl, newUrl);
      }
      if (updated !== text) {
        next.set(key, new Blob([updated], { type: blob.type || "text/html;charset=utf-8" }));
      }
    }),
  );
  return next;
}

export async function tryCssFastPath(
  root: string,
  current: Snapshot,
  cache: BuildCache,
  changed: Set<string>,
  keepPrevious: (key: string, blob: Blob) => void,
  isClosed: () => boolean,
): Promise<{ snapshot: Snapshot; swaps: CssSwap[] } | undefined> {
  if (current.complete || !cache.styleEntries.size) return undefined;
  const files = [...changed].filter((p) => p !== root).map(normPath);
  if (!files.length || files.some((f) => !f.endsWith(".css"))) return undefined;

  const affected = matchAffected(cache.styleEntries.values(), files);
  if (!affected) return undefined;

  const swaps: CssSwap[] = [];
  const nextFiles: Files = new Map(current.files);
  for (const meta of affected) {
    const built = await rebuildStyle(meta, root);
    if (isClosed()) return undefined;
    const newUrl = built.urls[0];
    const newLocal = newUrl.slice(current.config.basePath.length);
    const cssBlob = built.files.get(newLocal) ?? built.files.values().next().value;
    const oldUrl = meta.url;
    const oldLocal = oldUrl.slice(current.config.basePath.length);
    const wasExternal = current.files.has(oldLocal);
    if (!wasExternal && cssBlob && Bun.gzipSync(await cssBlob.bytes()).length > 8_192) return undefined;
    const inlineCss = cssBlob && cssBlob.size <= 65_536 ? stripInlineCss(await cssBlob.text()) : undefined;
    if (oldUrl !== newUrl) {
      evictAsset(current.files, nextFiles, oldLocal, keepPrevious);
      evictAsset(current.files, nextFiles, `${oldLocal}.map`, keepPrevious);
      swaps.push([oldUrl, newUrl, inlineCss]);
    }
    for (const [url, blob] of built.files) {
      if (!wasExternal && (url === newLocal || url === `${newLocal}.map`)) continue;
      nextFiles.set(url, blob);
    }
    cache.bundles.set(meta.entry, built);
    meta.url = newUrl;
    meta.inputs = built.inputs;
  }
  return {
    snapshot: {
      ...current,
      id: Bun.randomUUIDv7(),
      files: nextFiles,
      css: swaps.length ? swaps : undefined,
      hmr: undefined,
      htmlStale: true,
    },
    swaps,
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
  if (current.complete || !cache.refresh || !cache.refreshEntries.size) return undefined;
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

  const hmrPairs: [string, string][] = [];
  const cssPairs: CssSwap[] = [];
  const nextFiles: Files = new Map(current.files);
  for (const meta of affected) {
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
      hmrPairs.push([meta.url, newJs]);
    }
    if (meta.css && newCss && newCss !== meta.css) {
      evictAsset(current.files, nextFiles, meta.css, keepPrevious);
      const newCssBlob = built.files.get(newCss);
      const inline = newCssBlob && newCssBlob.size <= 65_536 ? stripInlineCss(await newCssBlob.text()) : undefined;
      cssPairs.push([meta.css, newCss, inline]);
    }
    for (const [url, blob] of built.files) nextFiles.set(url, blob);
    cache.bundles.set(meta.key, built);
    meta.url = newJs;
    meta.css = newCss;
    meta.inputs = built.inputs;
  }

  return {
    snapshot: {
      ...current,
      id: Bun.randomUUIDv7(),
      files: nextFiles,
      hmr: hmrPairs.length ? hmrPairs : undefined,
      css: cssPairs.length ? cssPairs : undefined,
      htmlStale: true,
    },
    dirtyFiles: files,
  };
}
