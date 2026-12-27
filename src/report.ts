import type { Files } from "./build";
import { prepare } from "./delivery";
import type { Site } from "./index";

export async function reportBuild(
  root: string,
  files: Files,
  pages: Map<string, number>,
  site: Site,
  publicPaths?: Set<string>,
) {
  const sizes = await prepare(root, files);
  const external = new Set<string>();

  const origin = new URL(site.origin ?? "https://local.invalid").origin;
  const htmlTexts = publicPaths ? new Map<string, string>() : undefined;
  for (const [file, js] of pages) {
    const path = file.replace(/index\.html$|\.html$/, "");
    const html = files.get(file)!;
    const text = await html.text();
    htmlTexts?.set(file, text);
    const initial = new Set([file]);
    if (/<(?:script|link)\b/i.test(text)) {
      await new HTMLRewriter()
        .on('script[src],link[rel~="stylesheet"],link[rel="modulepreload"],link[rel="preload"][as="script"]', {
          element(el) {
            const src = el.getAttribute("src") ?? el.getAttribute("href");
            const url = src && URL.parse(src, origin + path);
            if (!url || !/^https?:$/.test(url.protocol)) return;
            if (url.origin === origin) initial.add(url.pathname);
            else if (el.tagName === "script") external.add(url.origin + url.pathname);
          },
        })
        .transform(new Response(text))
        .arrayBuffer();
    }
    let transfer = 0;
    for (const url of initial) transfer += sizes.get(url) ?? 0;
    if (publicPaths)
      console.log(`  ${path}   HTML ${html.size} B   initial JS ${js} B   local transfer ${transfer} B`);
    if (site.maxTransferBytes !== undefined && transfer > site.maxTransferBytes)
      throw new Error(
        `${path} needs ${transfer} local transfer bytes, exceeding maxTransferBytes (${site.maxTransferBytes})`,
      );
  }
  if (!publicPaths) return;
  for (const src of external) console.log("  External script", src);
  let images = 0,
    bytes = 0;
  for (const name of ["/favicon.ico", "/robots.txt", "/sitemap.xml"]) publicPaths.delete(name);
  for (const [name, file] of files) {
    if (Bun.file(name).type.startsWith("image/")) {
      images++;
      bytes += file.size;
    }
    if (!/\.(?:html|css|m?js)$/.test(name)) continue;
    const text = htmlTexts?.get(name) ?? (await file.text());
    for (const [path] of text.matchAll(/\/(?:[\w-]+\/)*[\w.-]+\.\w+/g))
      publicPaths.delete(path);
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
