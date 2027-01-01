import { valueOrWarning } from "../core/value-warning";
import { hash } from "../core/cache";
import { errorOutputs, type CachedPage, type Files } from "../core/constants";
import { asList } from "../core/http-utils";
import { writeWarn } from "../core/terminal";
import type { Site } from "../index";
import { joinSections } from "../render/foreign-html";
import { resolvePageMeta } from "../render/head";
import { admitPathname } from "../routing/admit";
import { toMarkdownPath } from "../routing/negotiate";
import { normalizeNfc } from "../routing/route-match";
import { publicPageTest, type ResolvedConfig } from "../routing/rules";
import type { FeedItem } from "../seo/feeds";
import type { LlmsPageEntry } from "../seo/llms";
import type { HtmlSection } from "../seo/markdown";
import { isNoindex, resolveMetadata, serializeManifest } from "../seo/head";
import { expandRoutePattern, generateRobotsTxt, generateSitemaps, type SitemapEntry } from "../seo/sitemaps";
import { isExactLivePage } from "../site/load";
import type { DiskBuildCache } from "./disk-cache";
import { FEED_PATHS, refuseUnderAssetPrefix, type ValidatedPage } from "./public-files";
import { trimEndSlashes } from "../core/slashes";

export type CachedMarkdown = { sig: string; md: string; llms?: LlmsPageEntry };
export type MarkdownCacheSlice = {
  pages: Map<string, CachedPage>;
  markdown: Map<string, CachedMarkdown>;
  llmsSig?: string;
  llmsTxt?: Blob;
  llmsFullTxt?: Blob;
};

const withNewline = (s: string) => (s.endsWith("\n") ? s : s + "\n");
export const textBlob = (s: string, type?: string) => (type ? new Blob([s], { type }) : new Blob([s]));

function extractOgImages(html: string): string[] {
  if (!html.includes("og:image")) return [];
  const imgs: string[] = [];
  new HTMLRewriter()
    .on('meta[property="og:image"]', {
      element(el) {
        const content = el.getAttribute("content");
        if (content && /^https?:\/\//i.test(content)) imgs.push(content);
      },
    })
    .transform(html);
  return imgs;
}

export function createMarkdownProcessor(
  site: Site,
  config: ResolvedConfig,
  files: Files,
  forAgents: Map<string, () => HtmlSection[]>,
  preview: boolean,
  mwProtects: boolean,
  publicOutputs: ReadonlySet<string>,
  before: MarkdownCacheSlice | undefined,
  next: MarkdownCacheSlice | undefined,
  ogImagesOut?: Map<string, string[]>,
  diskCache?: DiskBuildCache,
) {
  const done = new Map<string, { llms?: LlmsPageEntry; dirty: boolean }>();
  let mdMod: Promise<typeof import("../seo/markdown")> | undefined;
  const frontmatter = typeof site.markdown === "object" && !!site.markdown.frontmatter;

  return async function processPageMarkdown({ page, output }: ValidatedPage) {
    if (site.markdown === false || errorOutputs.has(output) || output.includes("[")) return undefined;
    const prev = done.get(output);
    if (prev) return prev;
    const htmlBlob = files.get(output);
    if (!htmlBlob) return undefined;
    const isPublic = publicOutputs.has(output);
    const sig = next?.pages.get(output)?.contentSig;
    const cached = before && sig ? before.markdown.get(output) : undefined;
    if (cached && cached.sig === sig && page.markdown !== false && !page.render) {
      const twin = toMarkdownPath(page.path);
      if (!files.has(twin)) files.set(twin, textBlob(cached.md, "text/markdown; charset=utf-8"));
      const llms = isPublic ? cached.llms : undefined;
      next?.markdown.set(output, llms === cached.llms ? cached : { sig: cached.sig, md: cached.md, llms });
      const res = { llms, dirty: false };
      done.set(output, res);
      return res;
    }
    const html = forAgents.get(output)?.();
    if (!html) throw new Error(`The Markdown of ${output} was asked for before its page was written`);
    forAgents.delete(output);
    const ownHtml = html.map(({ own }) => own).join("");
    const resolved = resolvePageMeta(site, page, config);
    let llms: LlmsPageEntry | undefined;
    let ogExtracted = false;
    if (page.markdown !== false && !isNoindex(resolved, false, false) && !page.render) {
      const canonical = (site.origin ? trimEndSlashes(site.origin) : "") + config.basePath + page.path;
      let md: string;
      if (typeof page.markdown === "string") {
        md = withNewline(page.markdown);
      } else if (typeof page.markdown === "function") {
        md = withNewline(await page.markdown({ path: page.path, html: joinSections(html), params: {} }));
      } else {
        const mdKey = diskCache
          ? hash(
              JSON.stringify([
                html,
                site.origin ?? "",
                config.basePath + page.path,
                resolved.title ?? "",
                resolved.description ?? "",
                canonical,
                frontmatter,
              ]),
            )
          : "";
        const diskHit = mdKey ? diskCache!.readMarkdown(mdKey) : undefined;
        if (diskHit) {
          md = diskHit.md;
          if (ogImagesOut) ogImagesOut.set(output, diskHit.ogImages);
          ogExtracted = true;
        } else {
          const { htmlToMarkdown } = await (mdMod ??= import("../seo/markdown"));
          md = htmlToMarkdown(html, {
            origin: site.origin,
            pagePath: config.basePath + page.path,
            title: resolved.title,
            description: resolved.description,
            canonicalUrl: canonical,
            frontmatter,
          });
          const ogImgs = extractOgImages(ownHtml);
          if (ogImagesOut) ogImagesOut.set(output, ogImgs);
          ogExtracted = true;
          if (mdKey) diskCache!.writeMarkdown(mdKey, md, ogImgs);
        }
      }
      const twin = toMarkdownPath(page.path);
      if (!files.has(twin)) files.set(twin, textBlob(md, "text/markdown; charset=utf-8"));
      if (site.llms !== false && page.llms !== false && !preview && isPublic) {
        const pLlms = typeof page.llms === "object" ? page.llms : undefined;
        llms = {
          path: page.path,
          title: resolved.title || page.path,
          description: mwProtects ? undefined : (pLlms?.description ?? resolved.description),
          section: pLlms?.section,
          markdown: md,
          canonicalUrl: canonical,
        };
      }
      if (next && sig) next.markdown.set(output, { sig, md, llms });
    }
    if (!ogExtracted && ogImagesOut) ogImagesOut.set(output, extractOgImages(ownHtml));
    const res = { llms, dirty: true };
    done.set(output, res);
    return res;
  };
}

async function emitLlms(
  site: Site,
  config: ResolvedConfig,
  files: Files,
  pages: LlmsPageEntry[],
  dirty: boolean,
  mwProtects: boolean,
  before: MarkdownCacheSlice | undefined,
  next: MarkdownCacheSlice | undefined,
): Promise<void> {
  const cfg = typeof site.llms === "object" ? site.llms : undefined;
  const includeFull = mwProtects ? cfg?.full === true : cfg?.full !== false;
  const llmsSig = JSON.stringify([
    mwProtects,
    includeFull,
    site.origin ?? "",
    config.basePath,
    cfg ?? null,
    site.meta?.title ?? "",
    site.meta?.description ?? "",
    pages.map((p) => [p.path, p.title, p.description ?? "", p.section ?? "", p.canonicalUrl ?? ""]),
  ]);
  if (!dirty && before?.llmsTxt && before.llmsSig === llmsSig) {
    if (!files.has("/llms.txt")) files.set("/llms.txt", before.llmsTxt);
    if (includeFull && before.llmsFullTxt && !files.has("/llms-full.txt")) {
      files.set("/llms-full.txt", before.llmsFullTxt);
    }
    if (next) {
      next.llmsSig = llmsSig;
      next.llmsTxt = before.llmsTxt;
      next.llmsFullTxt = before.llmsFullTxt;
    }
    return;
  }
  if (next) next.llmsSig = llmsSig;
  const { generateLlmsFullTxt, generateLlmsTxt } = await import("../seo/llms");
  const siteMeta = resolveMetadata({ layers: [site.meta] });
  if (!files.has("/llms.txt")) {
    const blob = textBlob(
      generateLlmsTxt({
        title: cfg?.title ?? (siteMeta.title || "Site"),
        description: mwProtects ? cfg?.description : (cfg?.description ?? siteMeta.description),
        origin: site.origin,
        basePath: config.basePath,
        pages,
        config: { ...cfg, full: includeFull },
      }),
      "text/plain; charset=utf-8",
    );
    files.set("/llms.txt", blob);
    if (next) next.llmsTxt = blob;
  }
  if (includeFull && !files.has("/llms-full.txt")) {
    const fullTxt = generateLlmsFullTxt(pages);
    const maxFull = cfg?.maxFullBytes ?? 1_048_576;
    const fullBytes = Buffer.byteLength(fullTxt);
    if (maxFull > 0 && fullBytes > maxFull) {
      writeWarn(
        `[bloodjet] /llms-full.txt is ${(fullBytes / 1_048_576).toFixed(2)} MiB (${fullBytes} B > ${maxFull} B). ` +
          `Set llms: { full: false } or exclude large sections with page.llms: false.`,
      );
    }
    const fullBlob = textBlob(fullTxt, "text/plain; charset=utf-8");
    files.set("/llms-full.txt", fullBlob);
    if (next) next.llmsFullTxt = fullBlob;
  }
}

async function emitSitemaps(
  site: Site,
  config: ResolvedConfig,
  publicPages: readonly ValidatedPage[],
  files: Files,
  origin: string,
  ogImagesByOutput?: ReadonlyMap<string, string[]>,
): Promise<void> {
  const entries: SitemapEntry[] = [];
  const isPublic = publicPageTest(site);
  for (const { page, output } of publicPages) {
    if (errorOutputs.has(output) || page.sitemap === false) continue;
    const resolved = resolvePageMeta(site, page, config);
    if (isNoindex(resolved, false, false)) continue;
    const imgs: string[] = [...(page.sitemap?.images ?? [])];
    const preExtracted = ogImagesByOutput?.get(output);
    if (preExtracted !== undefined) {
      for (const u of preExtracted) imgs.push(u);
    } else {
      const built = files.get(output);
      if (built) {
        for (const u of extractOgImages(await built.text())) imgs.push(u);
      }
    }
    const languages = resolved.alternates?.languages;
    if (page.path.includes("[")) {
      if (page.sitemap?.params) {
        for (const row of await page.sitemap.params()) {
          const read = () => expandRoutePattern(page.path, row);
          const path = valueOrWarning(`sitemap.xml, ${page.path}`, read, "The page is left out.");
          // Middleware can guard one address of a page that is public otherwise.
          if (!path || !isPublic(admitPathname(path) ?? path)) continue;
          entries.push({
            path,
            lastmod: row.lastmod ?? page.sitemap.lastmod,
            images: row.images ? [...imgs, ...row.images] : imgs.length ? imgs : undefined,
            languages,
            exact: isExactLivePage(site, page),
          });
        }
      }
      continue;
    }
    entries.push({
      path: page.path,
      lastmod: page.sitemap?.lastmod,
      images: imgs.length ? imgs : undefined,
      languages,
      exact: isExactLivePage(site, page),
    });
  }
  if (site.sitemap && site.sitemap.extra) {
    entries.push(...(typeof site.sitemap.extra === "function" ? await site.sitemap.extra() : site.sitemap.extra));
  }
  for (const [p, xml] of generateSitemaps(entries, origin, config, site.sitemap || undefined)) {
    if (!files.has(p)) files.set(p, textBlob(xml, "application/xml;charset=utf-8"));
  }
}

async function emitFeeds(
  site: Site,
  config: ResolvedConfig,
  publicPages: readonly ValidatedPage[],
  files: Files,
  origin: string,
): Promise<void> {
  if (!site.feeds?.rss && !site.feeds?.atom && !site.feeds?.json) return;
  const { renderRssFeed, renderAtomFeed, renderJsonFeed } = await import("../seo/feeds");
  const autoFeedItems = (prefix?: string, category?: string) => {
    const wantCat = category?.toLowerCase();
    const norm = prefix ? (prefix === "/" ? "/" : trimEndSlashes(normalizeNfc(prefix))) : "";
    const out: FeedItem[] = [];
    for (const { page, output } of publicPages) {
      if (!page.feed || errorOutputs.has(output) || page.path.includes("[")) continue;
      if (norm && norm !== "/" && page.path !== norm && !page.path.startsWith(norm + "/")) continue;
      if (wantCat && !(page.feed.categories ?? []).some((c) => c.toLowerCase() === wantCat)) continue;
      if (isNoindex(resolvePageMeta(site, page, config), false, false)) continue;
      out.push({ ...page.feed, url: config.basePath + page.path });
    }
    return out.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  };
  const seen = new Set<string>();
  for (const [list, defPath, mime, renderFeed] of [
    [asList(site.feeds.rss), FEED_PATHS.rss, "application/rss+xml;charset=utf-8", renderRssFeed],
    [asList(site.feeds.atom), FEED_PATHS.atom, "application/atom+xml;charset=utf-8", renderAtomFeed],
    [asList(site.feeds.json), FEED_PATHS.json, "application/feed+json;charset=utf-8", renderJsonFeed],
  ] as const) {
    for (const feed of list) {
      const fp = normalizeNfc(feed.path ?? defPath);
      if (seen.has(fp)) throw new Error(`Duplicate feed path: "${fp}"`);
      seen.add(fp);
      refuseUnderAssetPrefix("Feed", fp, config.localAssetPrefix);
      if (files.has(fp)) continue;
      const items =
        feed.items === undefined
          ? autoFeedItems(feed.prefix, feed.category)
          : typeof feed.items === "function"
            ? await feed.items()
            : feed.items;
      files.set(fp, textBlob(renderFeed({ ...feed, items }, origin, config.basePath + fp), mime));
    }
  }
}

export async function emitTailFiles(
  site: Site,
  config: ResolvedConfig,
  validatedPages: readonly ValidatedPage[],
  publicPages: readonly ValidatedPage[],
  files: Files,
  preview: boolean,
  mwProtects: boolean,
  before: MarkdownCacheSlice | undefined,
  next: MarkdownCacheSlice | undefined,
  processPageMarkdown: (entry: ValidatedPage) => Promise<{ llms?: LlmsPageEntry; dirty: boolean } | undefined>,
  ogImagesByOutput?: ReadonlyMap<string, string[]>,
): Promise<void> {
  if (site.markdown !== false) {
    const mdCount = validatedPages.filter((v) => !errorOutputs.has(v.output) && !v.output.includes("[")).length;
    let mdDirty = !before || before.markdown.size !== mdCount;
    for (const entry of validatedPages) {
      const res = await processPageMarkdown(entry);
      if (res?.dirty) mdDirty = true;
    }
    // Collect llms.txt and llms-full.txt entries strictly from publicPages.
    const llmsPages: LlmsPageEntry[] = [];
    for (const entry of publicPages) {
      const res = await processPageMarkdown(entry);
      if (res?.llms) llmsPages.push(res.llms);
    }
    if (site.llms !== false && llmsPages.length > 0 && !preview) {
      await emitLlms(site, config, files, llmsPages, mdDirty, mwProtects, before, next);
    }
    llmsPages.length = 0;
  }
  if (site.manifest && !files.has("/manifest.webmanifest")) {
    files.set(
      "/manifest.webmanifest",
      textBlob(serializeManifest(site.manifest, config), "application/manifest+json;charset=utf-8"),
    );
  }
  let originUrl: URL | undefined;
  if (site.origin) {
    originUrl = URL.parse(site.origin) ?? undefined;
    if (!originUrl || !/^https?:$/.test(originUrl.protocol) || originUrl.origin + "/" !== originUrl.href) {
      throw new Error("Expected an HTTP(S) origin");
    }
  }
  if (originUrl) {
    const origin = originUrl.origin;
    let hasSitemap = files.has("/sitemap.xml");
    if (!hasSitemap && site.sitemap !== false) {
      await emitSitemaps(site, config, publicPages, files, origin, ogImagesByOutput);
      hasSitemap = true;
    }
    if (!files.has("/robots.txt")) {
      files.set(
        "/robots.txt",
        textBlob(generateRobotsTxt({ origin, config, robots: site.robots, preview, hasSitemap })),
      );
    }
    await emitFeeds(site, config, publicPages, files, origin);
  } else {
    if (site.feeds?.rss || site.feeds?.atom || site.feeds?.json) {
      throw new Error("Site.feeds requires Site.origin (or BLOODJET_ORIGIN / SITE_URL) so feed URLs are absolute.");
    }
    if ((preview || site.robots) && !files.has("/robots.txt")) {
      files.set(
        "/robots.txt",
        textBlob(generateRobotsTxt({ config, robots: site.robots, preview, hasSitemap: false })),
      );
    }
  }
}
