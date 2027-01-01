import { trimEndSlashes } from "../core/slashes";
export type UserAgentDetectionConfig = {
  enabled?: boolean;
  include?: readonly (string | RegExp)[];
  exclude?: readonly (string | RegExp)[];
};

const ALWAYS_HTML =
  /googlebot|google-inspectiontool|bingbot|duckduckbot|baiduspider|yandexbot|slurp|sogou|applebot|adsbot-google|mediapartners-google|gptbot|claudebot|anthropic-ai|ccbot|bytespider|amazonbot|meta-externalagent|facebookbot|googleother|google-extended|applebot-extended/i;
const DEFAULT_AGENTS =
  /chatgpt-user|oai-searchbot|claude-user|claude-searchbot|claude-web|claudecode|claude-code|perplexity-user|perplexitybot|cursor|opencode|github-copilot|copilot|mistralai-user|mistralai-index|exauser|exasearchbot|duckassistbot|youbot|phindbot|tavilybot|firecrawlagent|context7-crawler|googleagent-urlcontext|gemini-deep-research|google-notebooklm|grok-agent|kimi-user|kimi-searchbot|amzn-user|amzn-searchbot|kagi-fetcher/i;

export type AgentDetector = (userAgent: string | null) => boolean;

export function createAgentDetector(config?: boolean | UserAgentDetectionConfig): AgentDetector | null {
  if (!config) return null;
  if (config === true) return (ua) => !!ua && !ALWAYS_HTML.test(ua) && DEFAULT_AGENTS.test(ua);
  if (config.enabled === false) return null;
  const pred = (x: string | RegExp) =>
    typeof x === "string" ? (u: string) => u.toLowerCase().includes(x.toLowerCase()) : (u: string) => x.test(u);
  const inc = (config.include ?? []).map(pred),
    exc = (config.exclude ?? []).map(pred);
  return (ua) =>
    !!ua && !ALWAYS_HTML.test(ua) && !exc.some((f) => f(ua)) && (DEFAULT_AGENTS.test(ua) || inc.some((f) => f(ua)));
}

/** Every request for a page is asked this, and a copy of the header in lower case would take four times as long. */
const NAMES_MARKDOWN = /markdown/i;

export function negotiateAccept(accept: string | null): "markdown" | "html" {
  if (!accept || !NAMES_MARKDOWN.test(accept)) return "html";
  const { mdQ, htmlQ, textQ, anyQ } = acceptQuality(accept);
  if (mdQ === undefined || mdQ <= 0) return "html";
  return mdQ >= (htmlQ ?? textQ ?? anyQ ?? 0) ? "markdown" : "html";
}

// Explicitly authored pages keep their normal HTML response for wildcard clients.
export function acceptsErrorHtml(accept: string | null, authored = false) {
  if (!accept) return authored;
  if (!authored && !/html/i.test(accept)) return false;
  const { htmlQ, mdQ, plainQ, textQ, anyQ } = acceptQuality(accept);
  if (authored && htmlQ === undefined) return plainQ === 0 && (textQ ?? anyQ ?? 1) > 0;
  return !!htmlQ && htmlQ >= Math.max(mdQ ?? 0, plainQ);
}

function acceptQuality(accept: string) {
  let plainQ = 0,
    mdQ: number | undefined,
    htmlQ: number | undefined,
    textQ: number | undefined,
    anyQ: number | undefined;
  for (const raw of accept.split(",")) {
    const parts = raw.trim().split(";");
    const mt = parts[0].trim().toLowerCase();
    if (!mt) continue;
    let q = 1,
      valid = true;
    for (let i = 1; i < parts.length; i++) {
      const eq = parts[i].indexOf("=");
      if (eq === -1 || parts[i].slice(0, eq).trim().toLowerCase() !== "q") continue;
      const rq = parts[i].slice(eq + 1).trim();
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rq)) valid = false;
      else q = Number(rq);
      break;
    }
    if (!valid) continue;
    const merge = (cur: number | undefined) => (cur === 0 || q === 0 ? 0 : cur === undefined ? q : Math.max(cur, q));
    if (mt === "text/markdown" || mt === "text/x-markdown") mdQ = merge(mdQ);
    else if (mt === "text/html" || mt === "application/xhtml+xml") htmlQ = merge(htmlQ);
    else if (mt === "text/plain" || mt === "application/json") plainQ = Math.max(plainQ, q);
    else if (mt === "text/*") textQ = merge(textQ);
    else if (mt === "*/*") anyQ = merge(anyQ);
  }
  return { mdQ, htmlQ, textQ, anyQ, plainQ };
}

export function wantsMarkdown(req: Request, detector: AgentDetector | null = null): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const accept = req.headers.get("accept");
  if (accept && NAMES_MARKDOWN.test(accept)) return negotiateAccept(accept) === "markdown";
  return detector ? detector(req.headers.get("user-agent")) : false;
}

export const toMarkdownPath = (pagePath: string): string => {
  const clean = trimEndSlashes(pagePath);
  return !clean || clean === "/" ? "/index.md" : clean + ".md";
};

export function canonicalMarkdownRedirect(pathname: string): string | null {
  if (!pathname.endsWith(".md")) return null;
  if (pathname === "/.md") return "/index.md";
  if (pathname.endsWith("/.md")) return (trimEndSlashes(pathname.slice(0, -4)) || "/index") + ".md";
  if (pathname !== "/index.md" && pathname.endsWith("/index.md"))
    return (trimEndSlashes(pathname.slice(0, -9)) || "/index") + ".md";
  return null;
}

const wireHeaderUri = (uri: string) =>
  /[^\x21-\x7e]/.test(uri) ? uri.replace(/[^\x21-\x7e]+/g, (s) => encodeURI(s)) : uri;

export const htmlLinkHeader = (twinPath: string, basePath: string, llmsPath?: string) =>
  `<${wireHeaderUri(basePath + twinPath)}>; rel="alternate"; type="text/markdown"` +
  (llmsPath ? `, <${basePath}${llmsPath}>; rel="describedby"; type="text/plain"` : "");

export const markdownLinkHeader = (canonicalUrl: string, basePath: string, llmsPath?: string) =>
  `<${wireHeaderUri(canonicalUrl)}>; rel="canonical"` +
  (llmsPath ? `, <${basePath}${llmsPath}>; rel="describedby"; type="text/plain"` : "");
