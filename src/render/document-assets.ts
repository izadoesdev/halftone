import { hash } from "../core/cache";
import type { OptimizedAsset } from "../core/constants";
import { probeImageFile, type ImageLayout } from "../images/optimize";
import type { ResolvedConfig } from "../routing/rules";
import type { RenderContext } from "./document";

export const hasLocalRefs = (s: string) => s.includes("./") || s.includes("data-remote");

const LOCAL_SELECTOR =
  'img[src^="./"],link[rel="icon"][href^="./"],link[rel="shortcut icon"][href^="./"],link[rel="apple-touch-icon"][href^="./"],meta[property="og:image"][content^="./"],meta[name="twitter:image"][content^="./"],a[download][href^="./"],link[as="image"][data-avif][href^="./"]';

async function rewriteLocalAsset(
  ctx: RenderContext,
  el: HTMLRewriterTypes.Element,
  refs: Map<string, OptimizedAsset>,
  extraTags: string[],
) {
  const { page, site, manifest, build } = ctx;
  const attr = el.tagName === "img" ? "src" : el.tagName === "meta" ? "content" : "href";
  const src = el.getAttribute(attr)!;
  if (src.startsWith("./public/")) build?.publicPaths?.delete(src.slice(8));
  if (el.hasAttribute("srcset")) {
    throw new Error(`Remove srcset from ${src}. Bloodjet generates it from width and sizes.`);
  }
  const hint = el.tagName === "link" && el.getAttribute("as") === "image";
  const width = hint || attr === "src" ? Number(el.getAttribute(hint ? "data-width" : "width")) : undefined;
  const extra = el.getAttribute("data-widths") ?? "";
  const picture = el.hasAttribute("data-avif");
  const layout = (el.getAttribute("data-layout") ?? undefined) as ImageLayout | undefined;
  const blur = el.getAttribute("data-placeholder") === "blur";
  for (const a of ["data-widths", "data-avif", "data-layout", "data-placeholder", "data-quality"])
    el.removeAttribute(a);

  const key = hash(`${src}:${width}:${extra}:${picture}:${layout ?? ""}:${blur}`);
  let optimized: OptimizedAsset | undefined;
  try {
    optimized = build && (await build.optimize(src, width, extra, picture, layout, blur));
  } catch (err) {
    throw new Error(
      `Page ${page.path}: failed to load local asset "${src}" (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (optimized && build?.next) refs.set(key, optimized);
  const asset = optimized?.asset ?? manifest.assets[key];
  if (!asset) throw new Error("Include local images and downloads in the static page body");
  if (page.render && build) manifest.assets[key] = asset;
  if (!hint) {
    el.setAttribute(attr, el.tagName === "meta" && site.origin ? new URL(asset.src, site.origin).href : asset.src);
  }
  if (attr !== "src" && !hint) return;
  const high = el.getAttribute("fetchpriority") === "high";
  if (high && el.getAttribute("loading") === "lazy") el.setAttribute("loading", "eager");
  const auto = el.getAttribute("loading") === "lazy" ? "auto, " : "";
  const fallback =
    layout === "full-width"
      ? "100vw"
      : layout === "fixed"
        ? `${asset.width}px`
        : `(max-width: ${asset.width}px) 100vw, ${asset.width}px`;
  // HTMLRewriter returns attribute values with their entities still encoded.
  const sizes = (el.getAttribute(hint ? "data-sizes" : "sizes") ?? auto + fallback).replaceAll('"', "&quot;");
  const preferred = asset.avif ?? asset;
  if (high || hint) {
    const type = asset.avif ? ' type="image/avif"' : "";
    const responsive = preferred.srcset ? ` imagesrcset="${preferred.srcset}" imagesizes="${sizes}"` : "";
    const preload = `<link rel="preload" as="image" fetchpriority="high"${type} href="${preferred.src}"${responsive}>`;
    if (hint) {
      el.replace(preload, { html: true });
      return;
    }
    if (!extraTags.includes(preload)) extraTags.push(preload);
  }
  if (asset.width && !width) el.setAttribute("width", String(asset.width));
  if (asset.height && !el.hasAttribute("height")) el.setAttribute("height", String(asset.height));
  if (!el.hasAttribute("decoding")) el.setAttribute("decoding", high ? "auto" : "async");
  if (asset.blur) {
    el.setAttribute(
      "style",
      `background-size:cover;background-position:center;background-image:url(${asset.blur});${el.getAttribute("style") ?? ""}`,
    );
  }
  if (asset.srcset) {
    el.setAttribute("srcset", asset.srcset);
    if (!el.hasAttribute("sizes")) el.setAttribute("sizes", sizes);
  }
  if (asset.avif) {
    const attrs = asset.avif.srcset ? ` sizes="${sizes}"` : "";
    el.before(`<picture><source type="image/avif" srcset="${preferred.srcset ?? preferred.src}"${attrs}>`, {
      html: true,
    });
    el.after("</picture>", { html: true });
  }
}

async function fillPublicImageDims(
  el: HTMLRewriterTypes.Element,
  publicFile: (path: string) => Blob | undefined,
  config: ResolvedConfig,
) {
  const rawSrc = el.getAttribute("src") ?? "";
  if (rawSrc.startsWith("//") || rawSrc.startsWith(config.localAssetPrefix) || rawSrc.startsWith("/_bloodjet/")) return;
  const hasW = el.hasAttribute("width");
  const hasH = el.hasAttribute("height");
  if (hasW && hasH) return;
  let pathname = rawSrc.split(/[?#]/, 1)[0] ?? "";
  if (config.basePath && (pathname === config.basePath || pathname.startsWith(config.basePath + "/"))) {
    pathname = pathname.slice(config.basePath.length) || "/";
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return;
  }
  const ext = pathname.slice(pathname.lastIndexOf(".") + 1).toLowerCase();
  if (!/^(?:png|jpe?g|webp|avif|gif)$/.test(ext)) return;
  const file = publicFile(pathname);
  const dims = file && (await probeImageFile(file, ext));
  if (!dims) return;
  const givenW = hasW ? Number(el.getAttribute("width")) : 0;
  const givenH = hasH ? Number(el.getAttribute("height")) : 0;
  if (!hasW && !hasH) {
    el.setAttribute("width", String(dims.width));
    el.setAttribute("height", String(dims.height));
  } else if (!hasH && givenW > 0 && Number.isFinite(givenW)) {
    el.setAttribute("height", String(Math.max(1, Math.round((givenW * dims.height) / dims.width))));
  } else if (!hasW && givenH > 0 && Number.isFinite(givenH)) {
    el.setAttribute("width", String(Math.max(1, Math.round((givenH * dims.width) / dims.height))));
  }
  if (!el.hasAttribute("decoding")) {
    el.setAttribute("decoding", el.getAttribute("fetchpriority") === "high" ? "auto" : "async");
  }
}

export async function localizeHtml(
  ctx: RenderContext,
  snippet: string,
  extraTags: string[],
  refs: Map<string, OptimizedAsset>,
  addInlineBytes: (n: number) => void,
): Promise<string> {
  const { site, config, build } = ctx;
  if (!hasLocalRefs(snippet) && (!build || (!/<script/i.test(snippet) && !/<img\b/i.test(snippet)))) {
    return snippet;
  }
  const rewriter = new HTMLRewriter().on(LOCAL_SELECTOR, {
    element: (el) => rewriteLocalAsset(ctx, el, refs, extraTags),
  });
  if (build?.publicFile && /<img\b/i.test(snippet)) {
    const publicFile = build.publicFile;
    rewriter.on('img[src^="/"]', { element: (el) => fillPublicImageDims(el, publicFile, config) });
  }
  if (snippet.includes("data-remote")) {
    const { rewriteRemoteImage } = await import("../images/route");
    rewriter.on("img[data-remote]", {
      element: (el) => rewriteRemoteImage(el, site.images, config.basePath, extraTags),
    });
  }
  if (build) {
    let executable = false;
    rewriter.on("script:not([src])", {
      element(el) {
        const type = el.getAttribute("type")?.trim().toLowerCase();
        executable = !type || type === "module" || /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(type);
      },
      text(chunk) {
        if (executable) addInlineBytes(Buffer.byteLength(chunk.text));
      },
    });
  }
  return rewriter.transform(new Response(snippet)).text();
}
