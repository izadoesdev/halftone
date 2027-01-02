import type { Manifest, OptimizedAsset } from "../core/constants";
import { markImageLayout } from "../core/image-layout";
import { hasAddressesToMove, isFileAddress, moveAddresses } from "../core/site-files";
import {
  imageKey,
  isWidth,
  probeImageFile,
  takeAskedSizes,
  type LocalImageOptions,
  type Media,
} from "../images/optimize";
import type { ResolvedConfig } from "../routing/rules";
import { decodeEntities } from "../core/entities";
import { isOwnPath } from "../core/redirect";
import { warnAboutValue } from "../core/value-warning";
import type { RenderContext } from "./document";

/**
 * Whether `text` stands in the page right after `before`. The search is for `text` alone, and it is quick only if its first
 * and last letters are rare in a page. `src="` is made of common ones, and a "/" is in every closing tag.
 */
function hasAfter(html: string, before: string, text: string): boolean {
  for (let at = html.indexOf(text); at !== -1; at = html.indexOf(text, at + text.length))
    if (html.startsWith(before, at - before.length)) return true;
  return false;
}

/** Whether a page made for one request has a picture to look up, or an address to move. */
export const hasPictures = (html: string, { publicAssetPrefix }: ResolvedConfig): boolean =>
  html.includes("data-avif") ||
  html.includes("data-remote") ||
  hasAfter(html, 'src="/', "_bloodjet/") ||
  hasAfter(html, 'src="', "./") ||
  hasAddressesToMove(html, publicAssetPrefix);

/**
 * Data of a site can hold any address, so one that doesn't work stays as it is, and the build goes on. The next
 * build looks again, because it may find the picture.
 */
function reportValue(ctx: RenderContext, reason: string): void {
  ctx.hasUnresolved = true;
  warnAboutValue(`Page ${ctx.page.path}: ${reason}`);
}

/** Says the same for a picture that isn't there and one that may not be shown, because a visitor can have written it. */
function warnMissingPicture(ctx: RenderContext, address: string): void {
  const advice = address.startsWith("./")
    ? `A path in the code names no picture. Write import picture from "${address}" and use src={picture}, or move it to public/.`
    : "It isn't a picture that this site has published. A draft's pictures are published once it isn't one.";
  reportValue(ctx, `"${address}" stays as it is. ${advice}`);
}

export function recordManifestAsset(manifest: Manifest, key: string, src: string | undefined, asset: Media): void {
  manifest.assets[key] = asset;
  if (src) {
    const srcKey = "src:" + src;
    const prev = manifest.assets[srcKey];
    if (!prev || (asset.width ?? 0) >= (prev.width ?? 0)) manifest.assets[srcKey] = asset;
  }
}

const PICTURES = 'img[data-avif],img[src^="/_bloodjet/"],img[src^="./"],link[as="image"][data-avif]';

/** The build doesn't know what size a page asks for at request time. The files are the same ones for every size. */
function resizeAsset(asset: Media | undefined, width = 0): Media | undefined {
  if (!width || !asset?.width || !asset.height) return asset;
  return { ...asset, width, height: Math.max(1, Math.round((width * asset.height) / asset.width)) };
}

async function rewritePicture(
  ctx: RenderContext,
  el: HTMLRewriterTypes.Element,
  refs: Map<string, OptimizedAsset>,
  extraTags: string[],
) {
  const { manifest, build } = ctx;
  const hint = el.tagName === "link";
  const attr = hint ? "href" : "src";
  const src = decodeEntities(el.getAttribute(attr) ?? "");
  // Such as an address of the server that makes pictures smaller.
  if (!el.hasAttribute("data-avif") && !src.startsWith("./") && !isFileAddress(src)) return;
  build?.publicPaths?.delete(src);
  if (el.hasAttribute("srcset"))
    return reportValue(ctx, `"${src}" stays as it is. Remove its srcset: Bloodjet makes one from width and sizes.`);
  const askedWidth = Number(el.getAttribute(hint ? "data-width" : "width"));
  // With 0 the picture has the width of its file.
  const width = isWidth(askedWidth) ? askedWidth : 0;
  const { asked, problem } = takeAskedSizes(el, src);
  if (problem) reportValue(ctx, problem);
  const { layout } = asked;
  const options: LocalImageOptions = { ...asked, width, picture: el.hasAttribute("data-avif") };
  el.removeAttribute("data-avif");

  const key = imageKey(src, options);
  let optimized: OptimizedAsset | undefined;
  try {
    optimized = await build?.optimize(src, options);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return reportValue(ctx, `"${src}" stays as it is. ${reason}`);
  }
  if (optimized) {
    optimized.src = src;
    if (build?.next) refs.set(key, optimized);
  }
  const known = optimized?.asset ?? manifest.assets[key] ?? manifest.assets["src:" + src];
  const asset = resizeAsset(known, width);
  if (!known || !asset) return warnMissingPicture(ctx, src);
  if (build) recordManifestAsset(manifest, key, src, known);
  if (!hint) {
    el.setAttribute(attr, asset.src);
    markImageLayout(el, layout);
  }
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
  if (!isOwnPath(rawSrc) || rawSrc.startsWith(config.localAssetPrefix) || rawSrc.startsWith("/_bloodjet/")) return;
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
): Promise<string> {
  const { site, config, build } = ctx;
  if (!hasPictures(snippet, config) && (!build || !/<img\b/i.test(snippet))) return snippet;
  const rewriter = new HTMLRewriter();
  rewriter.on(PICTURES, { element: (el) => rewritePicture(ctx, el, refs, extraTags) });
  if (build?.publicFile && /<img\b/i.test(snippet)) {
    const publicFile = build.publicFile;
    rewriter.on('img[src^="/"]', { element: (el) => fillPublicImageDims(el, publicFile, config) });
  }
  if (snippet.includes("data-remote")) {
    const { rewriteRemoteImage } = await import("../images/route");
    rewriter.on("img[data-remote]", {
      element(el) {
        const problem = rewriteRemoteImage(el, site.images, config.basePath, extraTags);
        if (problem) reportValue(ctx, problem);
      },
    });
  }
  const html = await rewriter.transform(new Response(snippet)).text();
  return moveAddresses(html, config.publicAssetPrefix, site.origin);
}

/** How much inline JavaScript a page has, for the report of the build. */
export function countInlineScript(html: string): number {
  let bytes = 0;
  let isExecutable = false;
  new HTMLRewriter()
    .on("script:not([src])", {
      element(el) {
        const type = el.getAttribute("type")?.trim().toLowerCase();
        isExecutable = !type || type === "module" || /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(type);
      },
      text(chunk) {
        if (isExecutable) bytes += Buffer.byteLength(chunk.text);
      },
    })
    .transform(html);
  return bytes;
}
