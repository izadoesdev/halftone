import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { Fragment, h, type ComponentChildren } from "preact";
import { errorOutputs } from "../core/constants";
import { probeImageFile } from "../images/optimize";
import type { Layout, View } from "../index";
import { isPreviewDeployment, pickDefaultSocialImage, type ResolvedMetadata, type SocialImage } from "../seo/head";
import type { RenderContext } from "./document";
import { bodyOpenTag, prefetchLinks, renderPageSeo, renderVNode, resolvePageMeta } from "./head";

async function pickPageSocialImage(
  ctx: RenderContext,
  resolvedMeta: ResolvedMetadata,
  isErrorPage: boolean,
  bodyHtml: string,
): Promise<SocialImage | undefined> {
  if (isErrorPage || resolvedMeta.openGraph === false || resolvedMeta.openGraph.images !== undefined) return undefined;
  if (!ctx.build || (ctx.page.render && ctx.page.path !== "/")) return ctx.manifest.socialImage;
  const realRoot = realpathSync.native(ctx.root);
  const basePath = ctx.config.basePath;
  const picked = await pickDefaultSocialImage(bodyHtml, async (clean, ext, raw) => {
    if (clean.startsWith("./")) {
      for (const base of [realRoot, resolve(realRoot, "src")]) {
        const candidate = resolve(base, clean);
        if (!existsSync(candidate)) continue;
        const full = realpathSync.native(candidate);
        const dims = full.startsWith(realRoot + sep) ? await probeImageFile(full, ext) : undefined;
        if (dims && dims.format !== "svg") return { url: raw, ...dims };
      }
      return;
    }
    const pub = ctx.build!.publicFile?.(
      basePath && clean.startsWith(basePath + "/") ? clean.slice(basePath.length) : clean,
    );
    const dims = pub && (await probeImageFile(pub, ext));
    if (dims && dims.format !== "svg") {
      return { url: basePath && !clean.startsWith(basePath + "/") ? basePath + clean : clean, ...dims };
    }
  });
  if (picked && ctx.page.path === "/") {
    ctx.manifest.socialImage =
      picked.url[0] === "."
        ? { ...picked, url: (await ctx.build.optimize(picked.url, undefined, "", false)).asset.src }
        : picked;
  }
  return picked ?? (ctx.page.path === "/" ? undefined : ctx.manifest.socialImage);
}

export async function buildHeadAndMeta(
  ctx: RenderContext,
  layouts: Layout[],
  bodyHtml: string,
): Promise<{ headBase: string; bodyTag: string }> {
  const prep = ctx.live?.prepared;
  const view: View = ctx.live ? ctx.live.view : { ...ctx.page, body: ctx.page.body ?? null };
  const path = ctx.live?.path ?? ctx.page.path;
  const renderHead = (cached: string | null | undefined, node: ComponentChildren) =>
    cached ?? (node == null ? "" : renderVNode(h(Fragment, null, node)));
  const [siteHeadHtml, pageHeadHtml] = await Promise.all([
    renderHead(prep?.siteHeadHtml, ctx.site.head),
    renderHead(view.head === undefined ? prep?.pageHeadHtml : undefined, view.head ?? ctx.page.head),
  ]);
  const resolvedMeta = resolvePageMeta(
    ctx.site,
    ctx.page,
    ctx.config,
    layouts,
    ctx.live ? ctx.live.view.meta : undefined,
    prep?.siteManifestPath,
    prep?.feedAlternates,
  );
  const isErrorPage = prep ? prep.errorPage : errorOutputs.has(ctx.output);
  const preview = prep ? prep.preview : isPreviewDeployment(ctx.site);
  const socialImage = await pickPageSocialImage(ctx, resolvedMeta, isErrorPage, bodyHtml);
  if (ctx.build?.og)
    await ctx.build.og.attach(ctx.page, resolvedMeta, isErrorPage || preview, ctx.output, !!socialImage);
  else if (ctx.live && ctx.page.og !== false && (ctx.page.og || ctx.site.og)) {
    await (await import("./og")).attachLiveOg(ctx.site, ctx.page, resolvedMeta, ctx.config, isErrorPage || preview, {
      hasImage: !!socialImage,
      path,
      params: ctx.live.params ?? ctx.live.visitor?.context.params,
      dev: ctx.live.dev,
      viewMeta: ctx.live.view.meta,
    });
  }
  return {
    headBase:
      renderPageSeo(ctx.site, ctx.page, path, resolvedMeta, ctx.config, isErrorPage, preview, socialImage) +
      siteHeadHtml +
      pageHeadHtml,
    bodyTag: bodyOpenTag(ctx.site.bodyAttrs, ctx.page.bodyAttrs, ctx.live ? view.bodyAttrs : undefined),
  };
}

export function computeRenderSignature(ctx: RenderContext, html: string): { contentSig: string; signature: string } {
  if (!ctx.build?.next) return { contentSig: "", signature: "" };
  const contentSig = Bun.hash(html).toString(36);
  const signature = Bun.hash(
    contentSig +
      JSON.stringify([
        ctx.route.urls,
        ctx.route.darkHead,
        ctx.route.fontHead,
        ctx.route.inlineCss,
        ctx.site.prefetch,
        ctx.site.prefetch !== false
          ? (ctx.build.prefetchRules ??
            prefetchLinks(ctx.site, ctx.config, ctx.build.endpointPaths, ctx.build.discoveredPaths))
          : "",
        ctx.site.viewTransitions,
        ctx.site.navigation,
        ctx.build.nav?.navUrl,
        ctx.config.basePath,
        ctx.config.trailingSlash,
      ]),
  ).toString(36);
  return { contentSig, signature };
}
