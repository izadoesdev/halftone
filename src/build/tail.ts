import { errorOutputs, type CachedPage, type Files } from "../core/constants";
import type { Site } from "../index";
import { resolvePageMeta } from "../render/head";
import { toMarkdownPath } from "../routing/negotiate";
import { filename } from "../routing/route-match";
import type { ResolvedConfig } from "../routing/rules";
import type { FeedItem } from "../seo/feeds";
import type { LlmsPageEntry } from "../seo/llms";
import { isNoindex, resolveMetadata, serializeManifest } from "../seo/head";
import { expandRoutePattern, generateRobotsTxt, generateSitemaps, type SitemapEntry } from "../seo/sitemaps";
import { isExactLivePage } from "../site/load";
import type { ValidatedPage } from "./public-files";

export type CachedMarkdown = { sig: string; md: string; llms?: LlmsPageEntry };
export type MarkdownCacheSlice = {
  pages: Map<string, CachedPage>;
  markdown: Map<string, CachedMarkdown>;
  llmsTxt?: Blob;
  llmsFullTxt?: Blob;
};

const withNewline = (s: string) => (s.endsWith("\n") ? s : s + "\n");
export const textBlob = (s: string, type?: string) => (type ? new Blob([s], { type }) : new Blob([s]));

export function createMarkdownProcessor(
  site: Site,
  config: ResolvedConfig,
  files: Files,
  preview: boolean,
  mwProtects: boolean,
  mwMatches: ((path: string) => boolean) | null | undefined,
  before: MarkdownCacheSlice | undefined,
  next: MarkdownCacheSlice | undefined,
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
    const sig = next?.pages.get(output)?.contentSig;
    const cached = before && sig ? before.markdown.get(output) : undefined;
    if (cached && cached.sig === sig && page.markdown !== false && !page.render) {
      const twin = toMarkdownPath(page.path);
      if (!files.has(twin)) files.set(twin, textBlob(cached.md, "text/markdown; charset=utf-8"));
      next?.markdown.set(output, cached);
      const res = { llms: cached.llms, dirty: false };
      done.set(output, res);
      return res;
    }
    const { htmlToMarkdown, stripAgentOnlyHtml } = await (mdMod ??= import("../seo/markdown"));
    const rawHtml = await htmlBlob.text();
    const resolved = resolvePageMeta(site, page, config);
    let llms: LlmsPageEntry | undefined;
    if (page.markdown !== false && !isNoindex(resolved, false, false) && !page.render) {
      const canonical = (site.origin ? site.origin.replace(/\/+$/, "") : "") + config.basePath + page.path;
      const md =
        typeof page.markdown === "string"
          ? withNewline(page.markdown)
          : typeof page.markdown === "function"
            ? withNewline(await page.markdown({ path: page.path, html: rawHtml, params: {} }))
            : htmlToMarkdown(rawHtml, {
                origin: site.origin,
                pagePath: config.basePath + page.path,
                title: resolved.title,
                description: resolved.description,
                canonicalUrl: canonical,
                frontmatter,
              });
      const twin = toMarkdownPath(page.path);
      if (!files.has(twin)) files.set(twin, textBlob(md, "text/markdown; charset=utf-8"));
      if (
        site.llms !== false &&
        page.llms !== false &&
        !preview &&
        (!mwProtects || !mwMatches || !mwMatches(page.path))
      ) {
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
    if (rawHtml.includes("data-ai-only")) {
      files.set(output, textBlob(stripAgentOnlyHtml(rawHtml), "text/html;charset=utf-8"));
    }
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
  if (!dirty && before?.llmsTxt) {
    if (!files.has("/llms.txt")) files.set("/llms.txt", before.llmsTxt);
    if (includeFull && before.llmsFullTxt && !files.has("/llms-full.txt")) {
      files.set("/llms-full.txt", before.llmsFullTxt);
    }
    if (next) {
      next.llmsTxt = before.llmsTxt;
      next.llmsFullTxt = before.llmsFullTxt;
    }
    return;
  }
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
      console.warn(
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
  validatedPages: readonly ValidatedPage[],
  files: Files,
  origin: string,
): Promise<void> {
  const entries: SitemapEntry[] = [];
  for (const { page, output } of validatedPages) {
    if (errorOutputs.has(output) || page.sitemap === false) continue;
    const resolved = resolvePageMeta(site, page, config);
    if (isNoindex(resolved, false, false)) continue;
    const imgs: string[] = [...(page.sitemap?.images ?? [])];
    const built = files.get(output);
    if (built) {
      for (const m of (await built.text()).matchAll(/<meta\s+property="og:image"\s+content="([^"]+)"/g)) {
        if (/^https?:\/\//i.test(m[1]!)) imgs.push(m[1]!);
      }
    }
    const languages = resolved.alternates?.languages;
    if (page.path.includes("[")) {
      if (page.sitemap?.params) {
        for (const row of await page.sitemap.params()) {
          entries.push({
            path: expandRoutePattern(page.path, row),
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

async function emitFeeds(site: Site, config: ResolvedConfig, files: Files, origin: string): Promise<void> {
  if (!site.feeds?.rss && !site.feeds?.atom && !site.feeds?.json) return;
  const { renderRssFeed, renderAtomFeed, renderJsonFeed } = await import("../seo/feeds");
  const asList = <T>(v?: T | readonly T[]) => (!v ? [] : Array.isArray(v) ? v : [v]);
  const autoFeedItems = (prefix?: string, category?: string) => {
    const wantCat = category?.toLowerCase();
    const norm = prefix ? (prefix === "/" ? "/" : prefix.replace(/\/+$/, "")) : "";
    const out: FeedItem[] = [];
    for (const page of site.pages ?? []) {
      if (!page.feed || errorOutputs.has(filename(page.path)) || page.path.includes("[")) continue;
      if (norm && norm !== "/" && page.path !== norm && !page.path.startsWith(norm + "/")) continue;
      if (wantCat && !(page.feed.categories ?? []).some((c) => c.toLowerCase() === wantCat)) continue;
      if (isNoindex(resolvePageMeta(site, page, config), false, false)) continue;
      out.push({ ...page.feed, url: config.basePath + page.path });
    }
    return out.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  };
  const seen = new Set<string>();
  for (const [list, defPath, mime, renderFeed] of [
    [asList(site.feeds.rss), "/rss.xml", "application/rss+xml;charset=utf-8", renderRssFeed],
    [asList(site.feeds.atom), "/atom.xml", "application/atom+xml;charset=utf-8", renderAtomFeed],
    [asList(site.feeds.json), "/feed.json", "application/feed+json;charset=utf-8", renderJsonFeed],
  ] as const) {
    for (const feed of list) {
      const fp = feed.path ?? defPath;
      if (seen.has(fp)) throw new Error(`Duplicate feed path: "${fp}"`);
      seen.add(fp);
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
  files: Files,
  preview: boolean,
  mwProtects: boolean,
  before: MarkdownCacheSlice | undefined,
  next: MarkdownCacheSlice | undefined,
  processPageMarkdown: (entry: ValidatedPage) => Promise<{ llms?: LlmsPageEntry; dirty: boolean } | undefined>,
): Promise<void> {
  if (site.markdown !== false) {
    const llmsPages: LlmsPageEntry[] = [];
    const mdCount = validatedPages.filter((v) => !errorOutputs.has(v.output) && !v.output.includes("[")).length;
    let mdDirty = !before || before.markdown.size !== mdCount;
    for (const entry of validatedPages) {
      const res = await processPageMarkdown(entry);
      if (!res) continue;
      if (res.dirty) mdDirty = true;
      if (res.llms) llmsPages.push(res.llms);
    }
    if (site.llms !== false && llmsPages.length > 0 && !preview) {
      await emitLlms(site, config, files, llmsPages, mdDirty, mwProtects, before, next);
    }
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
      await emitSitemaps(site, config, validatedPages, files, origin);
      hasSitemap = true;
    }
    if (!files.has("/robots.txt")) {
      files.set(
        "/robots.txt",
        textBlob(generateRobotsTxt({ origin, config, robots: site.robots, preview, hasSitemap })),
      );
    }
    await emitFeeds(site, config, files, origin);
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
