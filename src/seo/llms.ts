/** llmstxt.org v2.1 `llms.txt` and `llms-full.txt` generators (enabled by default). */
import { escapeMdText } from "../core/markdown";
import { toMarkdownPath } from "../routing/negotiate";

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

const escTitle = (s: string) => escapeMdText(s).replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
const escLine = (s: string) => escapeMdText(s.replace(/\s+/g, " ").trim());

function sectionFor(page: LlmsPageEntry, allPaths: readonly string[], custom?: Record<string, string>): string {
  if (page.section) return page.section;
  if (custom) {
    let bestLen = -1,
      bestName: string | undefined;
    for (const [pre, name] of Object.entries(custom)) {
      const n = pre === "/" ? "/" : pre.replace(/\/+$/, "");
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
  if (!segs.length || (segs.length === 1 && !allPaths.some((p) => p !== page.path && p.startsWith(`/${segs[0]}/`))))
    return "Pages";
  return segs[0]
    .replace(/[-_]+/g, " ")
    .replace(/(^|\s)(\p{L})/gu, (_, sp: string, ch: string) => sp + ch.toUpperCase());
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
  const prefix = origin ? origin.replace(/\/+$/, "") + basePath : basePath;
  const orderMap = new Map((config?.order ?? []).map((p, i) => [p.replace(/\/+$/, "") || "/", i]));
  const ordered = [...opts.pages].sort((a, b) => {
    const ka = a.path.replace(/\/+$/, "") || "/",
      kb = b.path.replace(/\/+$/, "") || "/";
    const ia = orderMap.get(ka),
      ib = orderMap.get(kb);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return ka === "/" ? -1 : kb === "/" ? 1 : ka.localeCompare(kb);
  });

  const allPaths = ordered.map((p) => p.path);
  const grouped = new Map<string, LlmsLink[]>();
  const add = (sec: string, link: LlmsLink) => grouped.getOrInsertComputed(sec, () => []).push(link);
  for (const p of ordered)
    add(sectionFor(p, allPaths, config?.sections), {
      title: p.title || p.path,
      url: prefix + toMarkdownPath(p.path),
      description: p.description,
    });
  for (const [sec, links] of Object.entries(config?.links ?? {})) for (const l of links) add(sec, l);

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

  const lines = [`# ${escLine(title || "Site")}`];
  if (description) lines.push("", `> ${escLine(description)}`);
  if (origin) lines.push("", `Base URL: ${origin.replace(/\/+$/, "")}${basePath}/`);
  if (config?.full !== false) lines.push("", `Every page in one file: [llms-full.txt](${prefix}/llms-full.txt)`);
  for (const sec of sections) {
    lines.push("", `## ${escLine(sec)}`, "");
    for (const l of grouped.get(sec)!) {
      lines.push(`- [${escTitle(l.title)}](${l.url})${l.description ? `: ${escLine(l.description)}` : ""}`);
    }
  }
  return lines.join("\n") + "\n";
}

export const generateLlmsFullTxt = (pages: readonly LlmsPageEntry[]): string =>
  pages.length ? pages.map((p) => `Source: ${p.canonicalUrl}\n\n${p.markdown.trim()}`).join("\n\n---\n\n") + "\n" : "";
