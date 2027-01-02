import { valueOrWarning } from "../core/value-warning";
import { safeHref } from "../core/redirect";
import { escapeXml, XML_ILLEGAL_CTRL_RE } from "./sitemaps";

export type FeedItem = {
  title: string;
  url: string;
  date: string | Date;
  updated?: string | Date;
  description?: string;
  content?: string;
  author?: string;
  id?: string;
  categories?: readonly string[];
};
export type FeedConfig = {
  title: string;
  description: string;
  path?: string;
  language?: string;
  author?: string;
  prefix?: string;
  category?: string;
  items?: readonly FeedItem[] | (() => readonly FeedItem[] | Promise<readonly FeedItem[]>);
};
export type SiteFeedsConfig = {
  rss?: FeedConfig | readonly FeedConfig[];
  atom?: FeedConfig | readonly FeedConfig[];
  json?: FeedConfig | readonly FeedConfig[];
};

const cdata = (v: string) => v.replace(XML_ILLEGAL_CTRL_RE, "").replaceAll("]]>", "]]]]><![CDATA[>");
/** Readers show the description of an RSS item as HTML. In Atom and JSON feeds it is text. */
const textAsHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
const feedUrl = (raw: string, origin: string) => {
  const url = safeHref(raw.trim(), origin);
  if (!url?.startsWith("http")) throw new Error(`Invalid feed URL: "${raw}"`);
  return url;
};
const toDate = (v: string | Date, f: string) => {
  const d = v instanceof Date ? v : new Date(v ?? Number.NaN);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid feed ${f}: "${String(v)}"`);
  return d;
};

/** The items that a feed can show. One without a usable address or date is left out, because both have to be there. */
const usableItems = (items: readonly FeedItem[], origin: string, path: string) =>
  items.flatMap((it) => {
    const where = `${path}, "${it.title}"`;
    const read = () => ({ it, link: feedUrl(it.url, origin), date: toDate(it.date, "date") });
    const item = valueOrWarning(where, read, "The item is left out.");
    if (!item) return [];
    const { updated } = it;
    const changed = updated && valueOrWarning(where, () => toDate(updated, "updated"), "The date is left out.");
    return [{ ...item, updated: changed || undefined }];
  });

export function renderRssFeed(
  feed: Omit<FeedConfig, "items"> & { items: readonly FeedItem[] },
  origin: string,
  path = "/rss.xml",
): string {
  const items = usableItems(feed.items, origin, path).map(({ it, link, date }) => {
    const guid = it.id ?? link;
    return [
      "<item>",
      `<title>${escapeXml(it.title)}</title>`,
      `<link>${escapeXml(link)}</link>`,
      `<guid isPermaLink="${guid === link}">${escapeXml(guid)}</guid>`,
      `<pubDate>${date.toUTCString()}</pubDate>`,
      it.description && `<description>${escapeXml(textAsHtml(it.description))}</description>`,
      it.content && `<content:encoded><![CDATA[${cdata(it.content)}]]></content:encoded>`,
      it.author && `<author>${escapeXml(it.author)}</author>`,
      ...(it.categories ?? []).map((c) => `<category>${escapeXml(c)}</category>`),
      "</item>",
    ]
      .filter(Boolean)
      .join("");
  });
  const ns = [
    'version="2.0"',
    'xmlns:atom="http://www.w3.org/2005/Atom"',
    feed.items.some((i) => i.content) && 'xmlns:content="http://purl.org/rss/1.0/modules/content/"',
  ]
    .filter(Boolean)
    .join(" ");
  return `<?xml version="1.0" encoding="UTF-8"?><rss ${ns}><channel><title>${escapeXml(feed.title)}</title><link>${escapeXml(feedUrl("/", origin))}</link><description>${escapeXml(feed.description)}</description><atom:link href="${escapeXml(feedUrl(path, origin))}" rel="self" type="application/rss+xml"/>${feed.language ? `<language>${escapeXml(feed.language)}</language>` : ""}${items.join("")}</channel></rss>`;
}

export function renderAtomFeed(
  feed: Omit<FeedConfig, "items"> & { items: readonly FeedItem[] },
  origin: string,
  path = "/atom.xml",
): string {
  let latest: Date | undefined;
  const entries = usableItems(feed.items, origin, path).map(({ it, link, date, updated }) => {
    const upd = updated ?? date;
    if (!latest || upd > latest) latest = upd;
    return [
      "<entry>",
      `<title>${escapeXml(it.title)}</title>`,
      `<id>${escapeXml(it.id ?? link)}</id>`,
      `<link href="${escapeXml(link)}"/>`,
      `<published>${date.toISOString()}</published>`,
      `<updated>${upd.toISOString()}</updated>`,
      it.description && `<summary>${escapeXml(it.description)}</summary>`,
      it.content && `<content type="html"><![CDATA[${cdata(it.content)}]]></content>`,
      it.author && `<author><name>${escapeXml(it.author)}</name></author>`,
      ...(it.categories ?? []).map((c) => `<category term="${escapeXml(c)}"/>`),
      "</entry>",
    ]
      .filter(Boolean)
      .join("");
  });
  const siteUrl = feedUrl("/", origin);
  return `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${escapeXml(feed.title)}</title><subtitle>${escapeXml(feed.description)}</subtitle><id>${escapeXml(siteUrl)}</id><link href="${escapeXml(siteUrl)}"/><link href="${escapeXml(feedUrl(path, origin))}" rel="self" type="application/atom+xml"/><updated>${(latest ?? new Date(0)).toISOString()}</updated>${feed.author ? `<author><name>${escapeXml(feed.author)}</name></author>` : ""}${entries.join("")}</feed>`;
}

export function renderJsonFeed(
  feed: Omit<FeedConfig, "items"> & { items: readonly FeedItem[] },
  origin: string,
  path = "/feed.json",
): string {
  return JSON.stringify({
    version: "https://jsonfeed.org/version/1.1",
    title: feed.title,
    home_page_url: feedUrl("/", origin),
    feed_url: feedUrl(path, origin),
    description: feed.description,
    ...(feed.language ? { language: feed.language } : {}),
    ...(feed.author ? { authors: [{ name: feed.author }] } : {}),
    items: usableItems(feed.items, origin, path).map(({ it, link, date, updated }) => ({
      id: it.id ?? link,
      url: link,
      title: it.title,
      date_published: date.toISOString(),
      ...(updated ? { date_modified: updated.toISOString() } : {}),
      ...(it.description ? { summary: it.description } : {}),
      ...(it.content ? { content_html: it.content } : {}),
      ...(it.author ? { authors: [{ name: it.author }] } : {}),
      ...(it.categories?.length ? { tags: [...it.categories] } : {}),
    })),
  });
}
