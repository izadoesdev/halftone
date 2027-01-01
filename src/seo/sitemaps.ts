import { valueOrWarning } from "../core/value-warning";
import { asList, CONTROL_CHARS } from "../core/http-utils";
import { join } from "../core/paths";
import { href as buildRouteHref, normalizeNfc } from "../routing/route-match";
import type { ResolvedConfig } from "../routing/rules";
import { buildCanonicalUrl, resolveMetaUrl } from "./head";

export const AI_SEARCH_BOTS = [
  "OAI-SearchBot",
  "ChatGPT-User",
  "Claude-SearchBot",
  "Claude-User",
  "PerplexityBot",
  "Perplexity-User",
  "Applebot",
  "Amzn-SearchBot",
  "Amzn-User",
] as const;
export const AI_TRAINING_BOTS = [
  "GPTBot",
  "ClaudeBot",
  "Google-Extended",
  "GoogleOther",
  "Applebot-Extended",
  "meta-externalagent",
  "Amazonbot",
  "CCBot",
  "Bytespider",
] as const;

export type SitemapEntry = {
  path: string;
  lastmod?: string | Date;
  images?: readonly string[];
  languages?: Record<string, string>;
  exact?: boolean;
};
type SitemapParamRow = Record<string, string> & { lastmod?: string | Date; images?: readonly string[] };
export type PageSitemapConfig = {
  lastmod?: string | Date;
  images?: readonly string[];
  params?: () => readonly SitemapParamRow[] | Promise<readonly SitemapParamRow[]>;
};
export type SitemapConfig = {
  maxUrls?: number;
  maxBytes?: number;
  exclude?: readonly string[];
  extra?: readonly SitemapEntry[] | (() => readonly SitemapEntry[] | Promise<readonly SitemapEntry[]>);
};
export type RobotsRule = {
  userAgent: string | readonly string[];
  allow?: string | readonly string[];
  disallow?: string | readonly string[];
  crawlDelay?: number;
};
export type RobotsAiConfig = {
  search?: "allow" | "disallow";
  training?: "allow" | "disallow";
  bots?: Record<string, "allow" | "disallow">;
};
export type RobotsConfig = {
  rules?: readonly RobotsRule[];
  ai?: RobotsAiConfig;
  sitemaps?: readonly string[];
  host?: string;
};

export const W3C_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

export const XML_ILLEGAL_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g;

export const escapeXml = (v: string) =>
  v
    .replace(XML_ILLEGAL_CTRL_RE, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

export function normalizeLastmod(value: string | Date): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error("Invalid Date passed to sitemap lastmod");
    return value.toISOString();
  }
  const t = value.trim();
  if (!W3C_DATE_RE.test(t))
    throw new Error(`Invalid sitemap lastmod "${value}". Use YYYY-MM-DD or ISO-8601 with explicit timezone.`);
  return t;
}

export function expandRoutePattern(pattern: string, params: Record<string, string>): string {
  return buildRouteHref(pattern, params);
}

const wrapUrlset = (xml: string[], img: boolean, xhtml: boolean) =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset ${[
    'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
    img && 'xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"',
    xhtml && 'xmlns:xhtml="http://www.w3.org/1999/xhtml"',
  ]
    .filter(Boolean)
    .join(" ")}>${xml.join("")}</urlset>`;

export function generateSitemaps(
  entries: readonly SitemapEntry[],
  origin: string,
  config: ResolvedConfig,
  opts?: Pick<SitemapConfig, "maxUrls" | "maxBytes" | "exclude">,
): Map<string, string> {
  const maxUrls = opts?.maxUrls ?? 50_000,
    maxBytes = opts?.maxBytes ?? 50 * 1024 * 1024;
  if (!Number.isSafeInteger(maxUrls) || maxUrls < 1) throw new Error("sitemap.maxUrls must be a positive integer");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256) throw new Error("sitemap.maxBytes must be >= 256");

  const withSlash = (path: string) => normalizeNfc(path.endsWith("/") ? path : path + "/");
  const excludes = (opts?.exclude ?? []).map(withSlash),
    seenLocs = new Set<string>();
  const rendered: { xml: string; bytes: number; img: boolean; xhtml: boolean; lastmod?: string }[] = [];

  for (const e of entries) {
    const where = `sitemap.xml, ${e.path}`;
    if (excludes.some((prefix) => withSlash(e.path).startsWith(prefix))) continue;
    const read = () =>
      /^https?:\/\//i.test(e.path)
        ? resolveMetaUrl(e.path, origin, "sitemap.path")
        : buildCanonicalUrl(e.path, origin, config, e.exact);
    const loc = valueOrWarning(where, read, "The page is left out.");
    if (!loc || seenLocs.has(loc)) continue;
    seenLocs.add(loc);

    const parts = [`<url><loc>${escapeXml(loc)}</loc>`];
    const { lastmod: date } = e;
    const lastmod = date && valueOrWarning(where, () => normalizeLastmod(date), "The date is left out.");
    if (lastmod) parts.push(`<lastmod>${escapeXml(lastmod)}</lastmod>`);
    let xhtml = false,
      img = false;
    for (const [hl, raw] of Object.entries(e.languages ?? {})) {
      if (CONTROL_CHARS.test(hl)) throw new Error(`Invalid hreflang in sitemap: "${hl}"`);
      const field = `sitemap.languages.${hl}`;
      const href = valueOrWarning(where, () => resolveMetaUrl(raw, origin, field), "The link is left out.");
      if (!href) continue;
      parts.push(`<xhtml:link rel="alternate" hreflang="${escapeXml(hl)}" href="${escapeXml(href)}"/>`);
      xhtml = true;
    }
    const seenImg = new Set<string>();
    for (const raw of e.images ?? []) {
      if (seenImg.size >= 1000) break;
      const field = "sitemap.images";
      const u = valueOrWarning(where, () => resolveMetaUrl(raw, origin, field), "The picture is left out.");
      if (!u || seenImg.has(u)) continue;
      seenImg.add(u);
      parts.push(`<image:image><image:loc>${escapeXml(u)}</image:loc></image:image>`);
      img = true;
    }
    parts.push("</url>");
    const xml = parts.join("");
    rendered.push({ xml, bytes: Buffer.byteLength(xml), img, xhtml, lastmod });
  }

  const overhead = Buffer.byteLength(wrapUrlset([], true, true));
  const emptyShard = () => ({
    items: [] as string[],
    bytes: overhead,
    img: false,
    xhtml: false,
    lastmod: undefined as string | undefined,
  });
  const shards: ReturnType<typeof emptyShard>[] = [];
  let cur = emptyShard();
  for (const item of rendered) {
    if (cur.items.length > 0 && (cur.items.length >= maxUrls || cur.bytes + item.bytes > maxBytes)) {
      shards.push(cur);
      cur = emptyShard();
    }
    cur.items.push(item.xml);
    cur.bytes += item.bytes;
    cur.img ||= item.img;
    cur.xhtml ||= item.xhtml;
    if (item.lastmod && (!cur.lastmod || item.lastmod > cur.lastmod)) cur.lastmod = item.lastmod;
  }
  if (cur.items.length) shards.push(cur);

  const out = new Map<string, string>();
  if (shards.length <= 1) {
    const s = shards[0] ?? emptyShard();
    out.set("/sitemap.xml", wrapUrlset(s.items, s.img, s.xhtml));
    return out;
  }
  const idx = shards.map((s, i) => {
    const p = `/sitemap-${i + 1}.xml`;
    out.set(p, wrapUrlset(s.items, s.img, s.xhtml));
    return `<sitemap><loc>${escapeXml(`${origin}${config.basePath}${p}`)}</loc>${s.lastmod ? `<lastmod>${escapeXml(s.lastmod)}</lastmod>` : ""}</sitemap>`;
  });
  out.set(
    "/sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${idx.join("")}</sitemapindex>`,
  );
  return out;
}

const safeLine = (v: string, field: string) => {
  if (CONTROL_CHARS.test(v)) throw new Error(`Invalid control character in robots.txt ${field}`);
  return v;
};

export function generateRobotsTxt({
  origin,
  config,
  robots,
  preview,
  hasSitemap,
}: {
  origin?: string;
  config: ResolvedConfig;
  robots?: RobotsConfig;
  preview: boolean;
  hasSitemap: boolean;
}): string {
  if (preview) return "User-agent: *\nDisallow: /\n";
  const blocks: string[] = [];
  for (const r of robots?.rules?.length ? robots.rules : [{ userAgent: "*", allow: "/" }]) {
    const lines = [
      ...asList(r.userAgent).map((ua) => `User-agent: ${safeLine(ua, "userAgent")}`),
      ...asList(r.allow).map((a) => `Allow: ${safeLine(a, "allow")}`),
      ...asList(r.disallow).map((d) => `Disallow: ${safeLine(d, "disallow")}`),
    ];
    if (r.crawlDelay !== undefined) {
      if (!Number.isFinite(r.crawlDelay) || r.crawlDelay < 0) throw new Error(`Invalid crawlDelay: ${r.crawlDelay}`);
      lines.push(`Crawl-delay: ${r.crawlDelay}`);
    }
    blocks.push(lines.join("\n"));
  }
  if (robots?.ai) {
    const map = new Map<string, "allow" | "disallow">();
    if (robots.ai.search) for (const b of AI_SEARCH_BOTS) map.set(b, robots.ai.search);
    if (robots.ai.training) for (const b of AI_TRAINING_BOTS) map.set(b, robots.ai.training);
    for (const [b, p] of Object.entries(robots.ai.bots ?? {})) map.set(safeLine(b, "ai.bots"), p);
    for (const [b, p] of map) blocks.push(`User-agent: ${b}\n${p === "allow" ? "Allow: /" : "Disallow: /"}`);
  }
  const footer: string[] = [];
  if (robots?.host) footer.push(`Host: ${safeLine(robots.host, "host")}`);
  const sms = new Set<string>(hasSitemap && origin ? [`${origin}${config.basePath}/sitemap.xml`] : []);
  for (const sm of robots?.sitemaps ?? []) sms.add(safeLine(resolveMetaUrl(sm, origin, "robots.sitemaps"), "sitemap"));
  for (const sm of sms) footer.push(`Sitemap: ${sm}`);
  if (footer.length) {
    if (blocks.length === 1 && !robots?.rules && !robots?.ai && !robots?.host)
      return `${blocks[0]}\n${footer.join("\n")}\n`;
    blocks.push(footer.join("\n"));
  }
  return blocks.join("\n\n") + "\n";
}

type SitemapLoc = { loc?: string | { "#text"?: string } };

/**
 * The addresses in a sitemap or an index of sitemaps. One entry is an object and several are a list. An address is an
 * object too when its element has attributes.
 */
async function readLocs(file: string): Promise<{ locs: string[]; isIndex: boolean }> {
  const xml = Bun.XML.parse(await Bun.file(file).text()) as Record<string, Record<string, SitemapLoc | SitemapLoc[]>>;
  const entries = [xml.urlset?.url ?? xml.sitemapindex?.sitemap ?? []].flat();
  const locs = entries.flatMap(({ loc }) => (typeof loc === "object" ? loc["#text"] : loc) ?? []);
  return { locs, isIndex: "sitemapindex" in xml };
}

export async function readSitemapUrls(distDir: string, hasShard?: (name: string) => boolean): Promise<string[]> {
  const { locs, isIndex } = await readLocs(join(distDir, "sitemap.xml"));
  if (!isIndex) return locs;
  const out: string[] = [];
  for (const shardUrl of locs) {
    const name = (URL.parse(shardUrl)?.pathname ?? shardUrl).split("/").pop();
    if (!name) continue;
    const shard = join(distDir, name);
    if (hasShard ? hasShard(name) : await Bun.file(shard).exists()) out.push(...(await readLocs(shard)).locs);
  }
  return out;
}
