/** RFC 9110 Accept negotiation and opt-in AI User-Agent detection (never serving Markdown to Googlebot/browsers). */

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

/** RFC 9110 §12.5.1 + §12.4.2 Accept negotiation. Returns "markdown" only on explicit text/markdown with q > 0 and q >= htmlQ. */
export function negotiateAccept(accept: string | null): "markdown" | "html" {
  if (!accept || !accept.toLowerCase().includes("markdown")) return "html";
  let mdQ: number | undefined, htmlQ: number | undefined, textQ: number | undefined, anyQ: number | undefined;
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
    if (mt === "text/markdown" || mt === "text/x-markdown")
      mdQ = mdQ === undefined ? q : q === 0 ? 0 : Math.max(mdQ, q);
    else if (mt === "text/html" || mt === "application/xhtml+xml") htmlQ = htmlQ === undefined ? q : Math.max(htmlQ, q);
    else if (mt === "text/*") textQ = textQ === undefined ? q : Math.max(textQ, q);
    else if (mt === "*/*") anyQ = anyQ === undefined ? q : Math.max(anyQ, q);
  }
  if (mdQ === undefined || mdQ <= 0) return "html";
  return mdQ >= (htmlQ ?? textQ ?? anyQ ?? 0) ? "markdown" : "html";
}

export function wantsMarkdown(req: Request, detector: AgentDetector | null = null): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const accept = req.headers.get("accept");
  if (accept && accept.toLowerCase().includes("markdown")) return negotiateAccept(accept) === "markdown";
  return detector ? detector(req.headers.get("user-agent")) : false;
}

export const toMarkdownPath = (pagePath: string): string => {
  const clean = pagePath.replace(/\/+$/, "");
  return !clean || clean === "/" ? "/index.md" : clean + ".md";
};

export function canonicalMarkdownRedirect(pathname: string): string | null {
  if (!pathname.endsWith(".md")) return null;
  if (pathname === "/.md") return "/index.md";
  if (pathname.endsWith("/.md")) return (pathname.slice(0, -4).replace(/\/+$/, "") || "/index") + ".md";
  if (pathname !== "/index.md" && pathname.endsWith("/index.md"))
    return (pathname.slice(0, -9).replace(/\/+$/, "") || "/index") + ".md";
  return null;
}

export const htmlLinkHeader = (twinPath: string, basePath: string, llmsPath?: string) =>
  `<${encodeURI(basePath + twinPath)}>; rel="alternate"; type="text/markdown"` +
  (llmsPath ? `, <${basePath}${llmsPath}>; rel="describedby"; type="text/plain"` : "");

export const markdownLinkHeader = (canonicalUrl: string, basePath: string, llmsPath?: string) =>
  `<${encodeURI(canonicalUrl)}>; rel="canonical"` +
  (llmsPath ? `, <${basePath}${llmsPath}>; rel="describedby"; type="text/plain"` : "");
