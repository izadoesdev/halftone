import { Fragment, h, type ComponentChildren } from "preact";
import { errorOutputs } from "../core/constants";
import { asList } from "../core/http-utils";
import { decodeEntities } from "../core/entities";
import { fileAt } from "../core/site-files";
import { probeImageFile } from "../images/optimize";
import type { Layout, View } from "../index";
import { isPreviewDeployment, pickDefaultSocialImage, type ResolvedMetadata, type SocialImage } from "../seo/head";
import type { RenderContext } from "./document";
import { bodyOpenTag, prefetchLinks, renderPageSeo, resolvePageMeta, staticPageMeta } from "./head";
import type { ForeignHtml } from "./foreign-html";
import { renderServer } from "./ssr";

async function pickPageSocialImage(
  ctx: RenderContext,
  resolvedMeta: ResolvedMetadata,
  isErrorPage: boolean,
  bodyHtml: string,
  foreign: ForeignHtml,
): Promise<SocialImage | undefined> {
  if (isErrorPage || resolvedMeta.openGraph === false || resolvedMeta.openGraph.images !== undefined) return undefined;
  if (!ctx.build || (ctx.page.render && ctx.page.path !== "/")) return ctx.manifest.socialImage;
  const basePath = ctx.config.basePath;
  const pick = (html: string) =>
    pickDefaultSocialImage(html, async (clean, ext, raw) => {
      const file = fileAt(raw);
      if (file) return probeImageFile(file, ext);
      const pub = ctx.build!.publicFile?.(
        basePath && clean.startsWith(basePath + "/") ? clean.slice(basePath.length) : clean,
      );
      const dims = pub && (await probeImageFile(pub, ext));
      if (dims && dims.format !== "svg") {
        return { url: basePath && !clean.startsWith(basePath + "/") ? basePath + clean : clean, ...dims };
      }
    });
  let picked: Awaited<ReturnType<typeof pick>>;
  for (const section of foreign.sections(bodyHtml)) {
    const image = await pick(section.foreign || section.own);
    // Any picture that the site publishes may stand for the page, but its words come from the site.
    picked = image && section.foreign ? { url: image.url } : image;
    if (picked) break;
  }
  if (picked && ctx.page.path === "/" && (!ctx.build.publicOutputs || ctx.build.publicOutputs.has(ctx.output))) {
    ctx.manifest.socialImage = picked;
  }
  return picked ?? (ctx.page.path === "/" ? undefined : ctx.manifest.socialImage);
}

export async function buildHeadAndMeta(
  ctx: RenderContext,
  layouts: Layout[],
  bodyHtml: string,
  foreign: ForeignHtml,
): Promise<{ headBase: string; bodyTag: string }> {
  const prep = ctx.live?.prepared;
  const view: View = ctx.live
    ? ctx.live.view
    : { ...ctx.page, meta: staticPageMeta(ctx.page.meta), body: ctx.page.body ?? null };
  const path = ctx.live?.path ?? ctx.page.path;
  const renderHead = (cached: string | null | undefined, node: ComponentChildren) =>
    cached ?? (node == null ? "" : renderServer(h(Fragment, null, node), undefined, false, foreign));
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
  const socialImage = await pickPageSocialImage(ctx, resolvedMeta, isErrorPage, bodyHtml, foreign);
  const imagesOf = ({ openGraph }: ResolvedMetadata) => (openGraph === false ? undefined : openGraph.images);
  if (ctx.build) {
    const ownImages = imagesOf(resolvedMeta);
    if (ctx.build.og && (!ctx.build.publicOutputs || ctx.build.publicOutputs.has(ctx.output)))
      await ctx.build.og.attach(ctx.page, resolvedMeta, isErrorPage || preview, ctx.output, !!socialImage);
    const images = imagesOf(resolvedMeta);
    if (!ctx.page.render) ctx.route.socialImage = images === ownImages ? socialImage : asList(images)[0];
  } else if (ctx.live && !ctx.page.render) {
    const { socialImage: built } = ctx.route;
    if (built && resolvedMeta.openGraph !== false)
      resolvedMeta.openGraph = { ...resolvedMeta.openGraph, images: built };
  } else if (ctx.live && ctx.page.og !== false && (ctx.page.og || ctx.site.og)) {
    await (await import("./og")).attachLiveOg(ctx.site, ctx.page, resolvedMeta, ctx.config, isErrorPage || preview, {
      hasImage: !!socialImage,
      path,
      params: ctx.live.params ?? ctx.live.visitor?.context.params,
      dev: ctx.live.dev,
      viewMeta: ctx.live.view.meta,
      visitor: ctx.live.visitor?.request ?? ctx.live.request,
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
        ctx.route.darkScript,
        ctx.route.fontHead,
        ctx.route.fontCss,
        ctx.route.inlineCss,
        ctx.site.prefetch,
        ctx.site.prefetch !== false
          ? (ctx.build.prefetchRules ??
            prefetchLinks(
              ctx.site,
              ctx.config,
              ctx.build.endpointPaths,
              ctx.build.discoveredPaths,
              ctx.build.publicPagePaths,
            ))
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
