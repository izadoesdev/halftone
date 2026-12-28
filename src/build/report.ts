import { buildLine } from "../core/terminal";
import type { Files } from "../core/constants";
import { prepare } from "../http/delivery";
import type { Site } from "../index";

const jsScanner = new Bun.Transpiler({ loader: "js" });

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

  // Pre-scan all JS files once so transitive static + dynamic imports (chunks loaded by other chunks) are counted.
  const jsDeps = new Map<string, string[]>();
  const jsFiles = [...files.entries()].filter(([k]) => /\.m?js$/i.test(k));
  await Promise.all(
    jsFiles.map(async ([k, blob]) => {
      const deps: string[] = [];
      try {
        for (const imp of jsScanner.scanImports(await blob.text())) {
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
  const trackPublic = !!(publicPaths && publicPaths.size > 0);
  const htmlTexts = trackPublic ? new Map<string, string>() : undefined;
  const pageEntries = [...pages.entries()];
  const texts = await Promise.all(pageEntries.map(([file]) => files.get(file)!.text()));

  const tagRe = /<!--[^]*?-->|<(script|link)\b([^>]*)>/gi;
  const attrRe = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;

  for (let i = 0; i < pageEntries.length; i++) {
    const [file, inlineJs] = pageEntries[i];
    const path = file.replace(/index\.html$|\.html$/, "");
    const displayPath =
      displayPaths?.get(file) ??
      (site.trailingSlash === false && path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path);
    const html = files.get(file)!;
    const text = texts[i];
    if (htmlTexts) htmlTexts.set(file, text);
    const initial = new Set([file]);
    const scriptSeeds = new Set<string>(prodJsSeeds?.get(file));
    if (/<(?:script|link)\b/i.test(text)) {
      tagRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = tagRe.exec(text))) {
        const tag = m[1];
        if (!tag) continue;
        const lowerTag = tag.toLowerCase();
        const attrs = m[2];
        let src: string | undefined;
        let href: string | undefined;
        let rel: string | undefined;
        let asAttr: string | undefined;
        let typeAttr: string | undefined;
        attrRe.lastIndex = 0;
        let a: RegExpExecArray | null;
        while ((a = attrRe.exec(attrs))) {
          const name = a[1].toLowerCase();
          const val = a[2] ?? a[3] ?? a[4] ?? "";
          if (name === "src") src = val;
          else if (name === "href") href = val;
          else if (name === "rel") rel = val;
          else if (name === "as") asAttr = val;
          else if (name === "type") typeAttr = val.trim();
        }
        let target: string | undefined;
        let isScriptRef = false;
        if (lowerTag === "script") {
          target = src;
          isScriptRef = !typeAttr || /module|script$/i.test(typeAttr);
        } else if (rel !== undefined) {
          const relLower = rel.toLowerCase();
          if (relLower === "modulepreload" || (relLower === "preload" && asAttr?.toLowerCase() === "script")) {
            target = href;
            isScriptRef = true;
          } else if (relLower.split(/\s+/).includes("stylesheet")) {
            target = href;
          }
        }
        if (!target) continue;
        const localKey = toLocal(target, path);
        if (localKey) {
          initial.add(localKey);
          if (isScriptRef && /\.m?js$/i.test(localKey) && (!prodJsSeeds || !localKey.startsWith(assetPrefix)))
            scriptSeeds.add(localKey);
        } else {
          const url = URL.parse(target, origin + path);
          if (url && /^https?:$/.test(url.protocol)) {
            if (url.origin === origin) initial.add(url.pathname);
            else if (lowerTag === "script") external.add(url.origin + url.pathname);
          }
        }
      }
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
      console.log(
        buildLine(label, html.size, upTo === undefined ? js : upTo, transfer, undefined, undefined, upTo !== undefined),
      );
    }
    const cap = (n: number, max: number | undefined, k: string, opt: string) => {
      if (max !== undefined && n > max)
        throw new Error(`${displayPath} needs ${n} ${k} bytes, exceeding ${opt} (${max})`);
    };
    cap(js, site.limits?.js, "initial JS", "limits.js");
    cap(transfer, site.limits?.transfer, "local transfer", "limits.transfer");
  }
  if (!publicPaths) return;
  for (const src of external) console.log("  External script", src);
  let images = 0,
    bytes = 0;
  for (const [name, file] of files) {
    if (Bun.file(name).type.startsWith("image/")) {
      images++;
      bytes += file.size;
    }
    if (!publicPaths.size || !/\.(?:html|css|m?js)$/.test(name)) continue;
    const text = htmlTexts?.get(name) ?? (await file.text());
    for (const [path] of text.matchAll(/\/(?:[\w-]+\/)*[\w.-]+\.\w+/g)) publicPaths.delete(path);
  }
  if (images)
    console.log(
      `  Image files across all widths and formats: ${images} ${images === 1 ? "file" : "files"} (${bytes} B)`,
    );
  for (const path of [...publicPaths].sort())
    console.log("  No static reference to public file", path, files.get(path)!.size, "B");
}

// Only injected on explicit diagnostic requests in dev. Cross-origin sizes can be hidden.
export function waterfall() {
  const rows = performance.getEntriesByType("navigation");
  new PerformanceObserver((batch) => {
    rows.push(...batch.getEntries());
    console.table(
      (rows as PerformanceResourceTiming[])
        .sort((a, b) => a.startTime - b.startTime)
        .map((r) => {
          const url = new URL(r.name);
          return {
            request: /^https?:$/.test(url.protocol) ? url.origin + url.pathname : url.protocol,
            startMs: Math.round(r.startTime),
            endMs: Math.round(r.responseEnd),
            durationMs: Math.round(r.duration),
            bytes: r.transferSize || "cached or hidden",
          };
        }),
    );
  }).observe({ type: "resource", buffered: true });
}
