import { escapeMarkdown, finishLine, markText } from "./markdown-text";
import { encodeMarkdownUrl, safeMarkdownUrl } from "./markdown-url";
import { toMarkdownPath } from "../routing/negotiate";
import { normalizeNfc } from "../routing/route-match";
import { humanizeSegment } from "./structured-data";
import { trimEndSlashes } from "../core/slashes";

export type LlmsLink = { title: string; url: string; description?: string };
export type LlmsConfig = {
  title?: string;
  description?: string;
  full?: boolean;
  maxFullBytes?: number;
  sections?: Record<string, string>;
  order?: readonly string[];
  links?: Record<string, readonly LlmsLink[]>;
};
export type LlmsPageEntry = {
  path: string;
  title: string;
  description?: string;
  section?: string;
  markdown: string;
  canonicalUrl: string;
};

function sectionFor(
  page: LlmsPageEntry,
  slashPrefixCount: ReadonlyMap<string, number>,
  custom?: Record<string, string>,
): string {
  if (page.section) return page.section;
  if (custom) {
    let bestLen = -1,
      bestName: string | undefined;
    for (const [pre, name] of Object.entries(custom)) {
      const n = pre === "/" ? "/" : trimEndSlashes(normalizeNfc(pre));
      if (
        (n === "/" && page.path === "/") ||
        (n !== "/" && (page.path === n || page.path === n + "/" || page.path.startsWith(n + "/")))
      ) {
        if (n.length > bestLen) {
          bestLen = n.length;
          bestName = name;
        }
      }
    }
    if (bestName) return bestName;
  }
  const segs = page.path.split("/").filter(Boolean);
  if (!segs.length) return "Pages";
  if (segs.length === 1) {
    const selfCount = page.path.startsWith(`/${segs[0]}/`) ? 1 : 0;
    if ((slashPrefixCount.get(segs[0]!) ?? 0) <= selfCount) return "Pages";
  }
  return humanizeSegment(segs[0]!);
}

export function generateLlmsTxt(opts: {
  title: string;
  description?: string;
  origin?: string;
  basePath: string;
  pages: readonly LlmsPageEntry[];
  config?: LlmsConfig;
}): string {
  const { title, description, origin, basePath, config } = opts;
  const prefix = origin ? trimEndSlashes(origin) + basePath : basePath;
  const orderMap = new Map((config?.order ?? []).map((p, i) => [trimEndSlashes(normalizeNfc(p)) || "/", i]));
  const ordered = [...opts.pages].sort((a, b) => {
    const ka = trimEndSlashes(a.path) || "/",
      kb = trimEndSlashes(b.path) || "/";
    const ia = orderMap.get(ka),
      ib = orderMap.get(kb);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return ka === "/" ? -1 : kb === "/" ? 1 : ka.localeCompare(kb);
  });

  const slashPrefixCount = new Map<string, number>();
  for (const p of ordered) {
    const seg0 = p.path.split("/").filter(Boolean)[0];
    if (seg0 && p.path.startsWith(`/${seg0}/`)) slashPrefixCount.set(seg0, (slashPrefixCount.get(seg0) ?? 0) + 1);
  }
  const grouped = new Map<string, LlmsLink[]>();
  const add = (sec: string, link: LlmsLink) => grouped.getOrInsertComputed(sec, () => []).push(link);
  for (const p of ordered)
    add(sectionFor(p, slashPrefixCount, config?.sections), {
      title: p.title || p.path,
      url: encodeMarkdownUrl(prefix + toMarkdownPath(p.path)),
      description: p.description,
    });
  for (const [section, links] of Object.entries(config?.links ?? {})) {
    for (const link of links) {
      const url = safeMarkdownUrl(link.url, origin);
      if (!url) throw new Error(`Invalid llms.txt link: "${link.url}"`);
      add(section, { ...link, url });
    }
  }

  const customOrder = config?.sections ? [...new Set(Object.values(config.sections))] : [];
  const sections = [...grouped.keys()].sort((a, b) => {
    if (a === "Optional") return 1;
    if (b === "Optional") return -1;
    if (a === "Pages") return -1;
    if (b === "Pages") return 1;
    const ca = customOrder.indexOf(a),
      cb = customOrder.indexOf(b);
    return ca !== -1 && cb !== -1 ? ca - cb : ca !== -1 ? -1 : cb !== -1 ? 1 : a.localeCompare(b);
  });

  const lines = [`# ${escapeMarkdown(title || "Site", "heading")}`];
  if (description) lines.push("", `> ${escapeMarkdown(description)}`);
  if (origin) lines.push("", `Base URL: ${trimEndSlashes(origin)}${basePath}/`);
  if (config?.full !== false) lines.push("", `Every page in one file: [llms-full.txt](${prefix}/llms-full.txt)`);
  for (const sec of sections) {
    lines.push("", `## ${escapeMarkdown(sec, "heading")}`, "");
    for (const l of grouped.get(sec)!) {
      const link = `[${markText(l.title, true).trim()}](${l.url})`;
      lines.push(`- ${finishLine(l.description ? `${link}: ${markText(l.description).trim()}` : link, "inline")}`);
    }
  }
  return lines.join("\n") + "\n";
}

export const generateLlmsFullTxt = (pages: readonly LlmsPageEntry[]): string =>
  pages.length
    ? pages.map((p) => `Source: ${encodeMarkdownUrl(p.canonicalUrl)}\n\n${p.markdown.trim()}`).join("\n\n---\n\n") +
      "\n"
    : "";
