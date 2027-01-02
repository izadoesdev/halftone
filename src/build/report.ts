import { transpilerForPath } from "../core/client-boundary";
import { buildLine, writeOut, writeStyled } from "../core/terminal";
import type { Files } from "../core/constants";
import { prepare } from "../http/delivery";
import type { Site } from "../index";
import { openScripts } from "../render/head";

/** The scripts and style sheets a browser loads as soon as it has the page's HTML. */
function loadedAtStart(html: string): { address: string; isScriptTag: boolean; isJs: boolean }[] {
  const found: { address: string; isScriptTag: boolean; isJs: boolean }[] = [];
  new HTMLRewriter()
    .on("script[src]", {
      element(tag) {
        const type = tag.getAttribute("type")?.trim();
        found.push({
          address: tag.getAttribute("src")!,
          isScriptTag: true,
          isJs: !type || /module|script$/i.test(type),
        });
      },
    })
    .on("link[rel][href]", {
      element(tag) {
        const rel = tag.getAttribute("rel")!.toLowerCase();
        const isJs =
          rel === "modulepreload" || (rel === "preload" && tag.getAttribute("as")?.toLowerCase() === "script");
        if (!isJs && !rel.split(/\s+/).includes("stylesheet")) return;
        found.push({ address: tag.getAttribute("href")!, isScriptTag: false, isJs });
      },
    })
    .transform(openScripts(html));
  return found.filter(({ address }) => address);
}

export async function reportBuild(
  root: string,
  files: Files,
  pages: Map<string, number>,
  site: Site,
  publicPaths?: Set<string>,
  quality?: number,
  modeReasons?: ReadonlyMap<string, string>,
  upToSeeds?: ReadonlyMap<string, readonly string[]>,
  assetPrefix = "/_bloodjet/",
  displayPaths?: ReadonlyMap<string, string>,
  publicAssetPrefix = assetPrefix,
  prodJsSeeds?: ReadonlyMap<string, readonly string[]>,
) {
  const sizes = await prepare(root, files, quality);
  const external = new Set<string>();

  const origin = new URL(site.origin ?? "https://local.invalid").origin;
  const basePath = (site.basePath ?? "").replace(/\/$/, "");
  const toLocal = (raw: string, base: string): string | null => {
    if (publicAssetPrefix && raw.startsWith(publicAssetPrefix)) {
      const k = assetPrefix + raw.slice(publicAssetPrefix.length).split(/[?#]/, 1)[0]!;
      return files.has(k) ? k : null;
    }
    const url = URL.parse(raw, origin + base);
    if (!url || !/^https?:$/.test(url.protocol) || url.origin !== origin) return null;
    const p = basePath && url.pathname.startsWith(basePath + "/") ? url.pathname.slice(basePath.length) : url.pathname;
    return files.has(p) ? p : null;
  };

  const jsDeps = new Map<string, string[]>();
  const jsFiles = [...files.entries()].filter(([k]) => /\.m?js$/i.test(k));
  await Promise.all(
    jsFiles.map(async ([k, blob]) => {
      const deps: string[] = [];
      try {
        for (const imp of transpilerForPath(k).scanImports(await blob.text())) {
          if (!imp.path.startsWith(".") && !imp.path.startsWith("/") && !imp.path.startsWith(publicAssetPrefix))
            continue;
          const target = toLocal(imp.path, k);
          if (target && target !== k) deps.push(target);
        }
      } catch {
        // Non-ESM or user public/*.js scripts may not parse as modules; skip transitive import edges.
      }
      if (deps.length) jsDeps.set(k, deps);
    }),
  );

  const sumTransitiveJs = (seeds: Iterable<string>) => {
    const seen = new Set<string>();
    const q: string[] = [];
    let total = 0;
    for (const s of seeds) {
      if (files.has(s) && !seen.has(s)) {
        seen.add(s);
        q.push(s);
      }
    }
    while (q.length) {
      const cur = q.pop()!;
      total += files.get(cur)?.size ?? 0;
      const deps = jsDeps.get(cur);
      if (deps) {
        for (const d of deps) {
          if (!seen.has(d)) {
            seen.add(d);
            q.push(d);
          }
        }
      }
    }
    return total;
  };

  if (publicPaths) {
    for (const name of [
      "/favicon.ico",
      "/robots.txt",
      "/sitemap.xml",
      "/manifest.webmanifest",
      "/rss.xml",
      "/atom.xml",
      "/llms.txt",
      "/llms-full.txt",
    ])
      publicPaths.delete(name);
  }
  const pageEntries = [...pages.entries()];
  const publicRefRe = /\/(?:[\w-]+\/)*[\w.-]+\.\w+/g;

  const PAGE_BATCH = 32;
  for (let start = 0; start < pageEntries.length; start += PAGE_BATCH) {
    const end = Math.min(start + PAGE_BATCH, pageEntries.length);
    const batchTexts = await Promise.all(pageEntries.slice(start, end).map(([file]) => files.get(file)!.text()));
    for (let j = 0; j < batchTexts.length; j++) {
      const [file, inlineJs] = pageEntries[start + j]!;
      const path = file.replace(/index\.html$|\.html$/, "");
      const displayPath =
        displayPaths?.get(file) ??
        (site.trailingSlash === false && path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path);
      const html = files.get(file)!;
      const text = batchTexts[j]!;
      if (publicPaths?.size) {
        for (const [refPath] of text.matchAll(publicRefRe)) publicPaths.delete(refPath);
      }
      const initial = new Set([file]);
      const scriptSeeds = new Set<string>(prodJsSeeds?.get(file));
      for (const { address, isScriptTag, isJs } of loadedAtStart(text)) {
        const localKey = toLocal(address, path);
        if (localKey) {
          initial.add(localKey);
          if (isJs && /\.m?js$/i.test(localKey) && (!prodJsSeeds || !localKey.startsWith(assetPrefix)))
            scriptSeeds.add(localKey);
          continue;
        }
        const url = URL.parse(address, origin + path);
        if (!url || !/^https?:$/.test(url.protocol)) continue;
        if (url.origin === origin) initial.add(url.pathname);
        else if (isScriptTag) external.add(url.origin + url.pathname);
      }
      const js = inlineJs + sumTransitiveJs(scriptSeeds);
      const extraSeeds = upToSeeds?.get(file);
      const upTo =
        extraSeeds && extraSeeds.length ? inlineJs + sumTransitiveJs([...scriptSeeds, ...extraSeeds]) : undefined;
      let transfer = 0;
      for (const url of initial) transfer += sizes.get(url) ?? 0;
      if (publicPaths) {
        const tag = modeReasons?.get(file);
        const label = tag ? `${displayPath} [${tag}]` : displayPath;
        writeStyled(
          buildLine(
            label,
            html.size,
            upTo === undefined ? js : upTo,
            transfer,
            undefined,
            undefined,
            upTo !== undefined,
          ),
        );
      }
      const cap = (n: number, max: number | undefined, k: string, opt: string) => {
        if (max !== undefined && n > max)
          throw new Error(`${displayPath} needs ${n} ${k} bytes, exceeding ${opt} (${max})`);
      };
      cap(js, site.limits?.js, "initial JS", "limits.js");
      cap(transfer, site.limits?.transfer, "local transfer", "limits.transfer");
    }
  }
  if (!publicPaths) return;
  for (const src of external) writeOut(`  External script ${src}`);
  let images = 0,
    bytes = 0;
  for (const [name, file] of files) {
    if (Bun.file(name).type.startsWith("image/")) {
      images++;
      bytes += file.size;
    }
    if (!publicPaths.size || pages.has(name) || !/\.(?:html|css|m?js)$/.test(name)) continue;
    const text = await file.text();
    for (const [path] of text.matchAll(publicRefRe)) publicPaths.delete(path);
  }
  if (images)
    writeOut(`  Image files across all widths and formats: ${images} ${images === 1 ? "file" : "files"} (${bytes} B)`);
  for (const path of [...publicPaths].sort())
    writeOut(`  No static reference to public file ${path} ${files.get(path)!.size} B`);
}
