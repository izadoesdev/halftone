import { buildLine } from "./terminal";
import type { Files } from "./render";
import { prepare } from "./delivery";
import type { Site } from "./index";

export async function reportBuild(
  root: string,
  files: Files,
  pages: Map<string, number>,
  site: Site,
  publicPaths?: Set<string>,
  quality?: number,
  modeReasons?: ReadonlyMap<string, string>,
  upToPages?: ReadonlyMap<string, number>,
  assetPrefix = "/_bloodjet/",
) {
  const sizes = await prepare(root, files, quality);
  const external = new Set<string>();

  const origin = new URL(site.origin ?? "https://local.invalid").origin;
  const basePath = (site.basePath ?? "").replace(/\/$/, "");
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
  const attrRe = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  for (let i = 0; i < pageEntries.length; i++) {
    const [file, baseJs] = pageEntries[i];
    let js = baseJs;
    const path = file.replace(/index\.html$|\.html$/, "");
    const displayPath =
      site.trailingSlash === false && path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
    const html = files.get(file)!;
    const text = texts[i];
    if (htmlTexts) htmlTexts.set(file, text);
    const initial = new Set([file]);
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
        if (lowerTag === "script") {
          target = src;
        } else if (rel !== undefined) {
          const relLower = rel.toLowerCase();
          if (
            relLower === "modulepreload" ||
            (relLower === "preload" && asAttr?.toLowerCase() === "script") ||
            relLower.split(/\s+/).includes("stylesheet")
          ) {
            target = href;
          }
        }
        if (!target) continue;
        const url = URL.parse(target, origin + path);
        if (!url || !/^https?:$/.test(url.protocol)) continue;
        if (url.origin === origin) {
          const p = url.pathname;
          if (
            !initial.has(p) &&
            initial.add(p) &&
            lowerTag === "script" &&
            (!typeAttr || /module|script$/i.test(typeAttr))
          ) {
            const lp = basePath && p.startsWith(basePath + "/") ? p.slice(basePath.length) : p;
            if (!lp.startsWith(assetPrefix)) js += files.get(lp)?.size ?? 0;
          }
        } else if (lowerTag === "script") external.add(url.origin + url.pathname);
      }
    }
    let transfer = 0;
    for (const url of initial) transfer += sizes.get(url) ?? 0;
    if (publicPaths) {
      const tag = modeReasons?.get(file);
      const label = tag ? `${displayPath} [${tag}]` : displayPath;
      const up = upToPages?.get(file);
      console.log(
        buildLine(
          label,
          html.size,
          up === undefined ? js : up + js - baseJs,
          transfer,
          undefined,
          undefined,
          up !== undefined,
        ),
      );
    }
    const cap = (n: number, max: number | undefined, k: string, opt: string) => {
      if (max !== undefined && n > max)
        throw new Error(`${displayPath} needs ${n} ${k} bytes, exceeding ${opt} (${max})`);
    };
    cap(js, site.maxClientBytes, "initial JS", "maxClientBytes");
    cap(transfer, site.maxTransferBytes, "local transfer", "maxTransferBytes");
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
  if (images) console.log("  Image files across all widths and formats", images, bytes, "B");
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
