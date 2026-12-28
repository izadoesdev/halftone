import type { ResolvedConfig } from "../routing/rules";
import { buildCanonicalUrl, resolveMetaUrl } from "./seo";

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

const CTRL = /[\x00-\x1f\x7f]/;
const W3C_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const asList = (v?: string | readonly string[]) => (v === undefined ? [] : Array.isArray(v) ? [...v] : [v as string]);

export const escapeXml = (v: string) =>
  v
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
  if (!W3C_DATE.test(t))
    throw new Error(`Invalid sitemap lastmod "${value}". Use YYYY-MM-DD or ISO-8601 with explicit timezone.`);
  return t;
}

export function expandRoutePattern(pattern: string, params: Record<string, string>): string {
  const encSegs = (v: string) => v.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return pattern
    .replace(/\[\[\.\.\.(\w+)\]\]/g, (_, n: string) => encSegs(params[n] ?? ""))
    .replace(/\[\.\.\.(\w+)\]/g, (_, n: string) => {
      if (!params[n]) throw new Error(`Missing catch-all sitemap param "${n}" for ${pattern}`);
      return encSegs(params[n]);
    })
    .replace(/\[(\w+)\]/g, (_, n: string) => {
      if (!params[n]) throw new Error(`Missing sitemap param "${n}" for ${pattern}`);
      return encodeURIComponent(params[n]);
    })
    .replace(/\/{2,}/g, "/");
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

  const excludes = opts?.exclude ?? [],
    seenLocs = new Set<string>();
  const rendered: { xml: string; bytes: number; img: boolean; xhtml: boolean; lastmod?: string }[] = [];

  for (const e of entries) {
    if (excludes.some((p) => e.path === p || e.path.startsWith(p.endsWith("/") ? p : p + "/"))) continue;
    const loc = /^https?:\/\//i.test(e.path)
      ? resolveMetaUrl(e.path, origin, { field: "sitemap.path" })
      : buildCanonicalUrl(e.path, origin, config, e.exact);
    if (seenLocs.has(loc)) continue;
    seenLocs.add(loc);

    const parts = [`<url><loc>${escapeXml(loc)}</loc>`];
    const lastmod = e.lastmod !== undefined ? normalizeLastmod(e.lastmod) : undefined;
    if (lastmod) parts.push(`<lastmod>${escapeXml(lastmod)}</lastmod>`);
    let xhtml = false,
      img = false;
    for (const [hl, raw] of Object.entries(e.languages ?? {})) {
      if (CTRL.test(hl)) throw new Error(`Invalid hreflang in sitemap: "${hl}"`);
      parts.push(
        `<xhtml:link rel="alternate" hreflang="${escapeXml(hl)}" href="${escapeXml(resolveMetaUrl(raw, origin, { field: `sitemap.languages.${hl}` }))}"/>`,
      );
      xhtml = true;
    }
    const seenImg = new Set<string>();
    for (const raw of e.images ?? []) {
      if (seenImg.size >= 1000) break;
      const u = resolveMetaUrl(raw, origin, { field: "sitemap.images" });
      if (seenImg.has(u)) continue;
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
  if (CTRL.test(v)) throw new Error(`Invalid control character in robots.txt ${field}`);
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
  for (const sm of robots?.sitemaps ?? [])
    sms.add(safeLine(resolveMetaUrl(sm, origin, { field: "robots.sitemaps" }), "sitemap"));
  for (const sm of sms) footer.push(`Sitemap: ${sm}`);
  if (footer.length) {
    if (blocks.length === 1 && !robots?.rules && !robots?.ai && !robots?.host)
      return `${blocks[0]}\n${footer.join("\n")}\n`;
    blocks.push(footer.join("\n"));
  }
  return blocks.join("\n\n") + "\n";
}
