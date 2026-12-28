import { brotliDecompressSync } from "node:zlib";
import type { Middleware } from "../index";
import { projectState } from "../core/project-state";
import { getRequestScope } from "../core/request-scope";
import { stampTags } from "../render/head";

const NONCE_RE = /^[A-Za-z0-9+/=_-]{16,128}$/;
const DIR_RE = /^[a-z0-9-]+$/i;
const BAD_SRC = /[\x00-\x1f\x7f;]/;
const NON_EXEC = new Set(["application/json", "application/ld+json"]);
const MUST_QUOTE = new Set([
  "self",
  "none",
  "unsafe-inline",
  "unsafe-eval",
  "strict-dynamic",
  "nonce",
  "wasm-unsafe-eval",
  "report-sample",
]);

export interface CspOptions {
  directives?: Record<string, readonly string[] | null>;
  reportOnly?: boolean;
}

export const DEFAULT_CSP_DIRECTIVES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "default-src": ["'self'"],
  "script-src": ["'self'", "'nonce'"],
  "script-src-attr": ["'none'"],
  "style-src": ["'self'", "'nonce'"],
  "style-src-attr": ["'unsafe-inline'"],
  "img-src": ["'self'", "data:", "blob:"],
  "font-src": ["'self'"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  "frame-ancestors": ["'none'"],
});

export const isValidNonce = (nonce: string) => typeof nonce === "string" && NONCE_RE.test(nonce);
export const generateNonce = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");

export function applyNonceToHtml(html: string, nonce: string): string {
  if (!isValidNonce(nonce)) throw new Error("Invalid CSP nonce");
  if (!html) return html;
  return new HTMLRewriter()
    .on("script, style", {
      element(el) {
        if (el.hasAttribute("nonce")) return;
        const type = el.tagName === "script" ? el.getAttribute("type")?.split(";")[0]?.trim().toLowerCase() : "";
        if (!type || !NON_EXEC.has(type)) el.setAttribute("nonce", nonce);
      },
    })
    .transform(html);
}

export function csp(options?: CspOptions): Middleware {
  const merged: Record<string, readonly string[]> = { ...DEFAULT_CSP_DIRECTIVES };
  for (const [name, value] of Object.entries(options?.directives ?? {})) {
    if (!DIR_RE.test(name)) throw new Error(`Invalid CSP directive: "${name}"`);
    if (value === null) {
      delete merged[name];
      continue;
    }
    for (const src of value) {
      if (typeof src !== "string" || BAD_SRC.test(src)) throw new Error(`Invalid CSP source in "${name}"`);
      if (MUST_QUOTE.has(src.toLowerCase())) {
        throw new Error(`CSP source "${src}" in "${name}" must be single-quoted ("'${src}'")`);
      }
    }
    merged[name] = value;
  }

  const entries = Object.entries(merged);
  const headerName = options?.reportOnly ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy";
  const ancestors = merged["frame-ancestors"];
  const dropXfo = !options?.reportOnly && !!ancestors && ancestors.some((s) => s !== "'none'" && s !== "'self'");

  return async (_req, ctx, next) => {
    const nonce = generateNonce();
    const scope = getRequestScope();
    ctx.locals.nonce = nonce;
    if (scope) scope.nonce = nonce;

    const res = await next();
    if (!(res instanceof Response)) return res;

    const headers = new Headers(res.headers);
    const token = `'nonce-${nonce}'`;
    const policy = entries
      .map(([name, srcs]) =>
        srcs.length ? `${name} ${srcs.map((s) => (s === "'nonce'" ? token : s)).join(" ")}` : name,
      )
      .join("; ");
    headers.set(headerName, policy);
    if (dropXfo) headers.delete("X-Frame-Options");

    const cc = headers.get("Cache-Control");
    if (!cc || !/\bno-store\b/i.test(cc) || /\b(?:public|s-maxage)\b/i.test(cc)) {
      headers.set("Cache-Control", "private, no-store");
    }
    headers.delete("ETag");
    headers.delete("Last-Modified");

    const isHtml = /^text\/html\b/i.test((headers.get("Content-Type") ?? "").trim());
    const hasBody =
      res.body !== null && res.status !== 204 && res.status !== 304 && (res.status < 300 || res.status >= 400);

    // Never scan arbitrary rendered HTML (which would stamp attacker-injected <script>/<style> tags).
    // Live, Defer, Personal, and revalidate pages stamp framework tags at creation time (scope.nonceStamped = true).
    // Prebuilt static HTML stamps ONLY the exact framework headTags() slice recorded in manifest.fwLen.
    if (isHtml && hasBody && !scope?.nonceStamped) {
      const devFw = projectState().fwLen;
      const p = devFw && scope?.request ? new URL(scope.request.url).pathname : "";
      const fwLen =
        scope?.fwTagsLen ??
        (devFw && p
          ? devFw[
              p === "/"
                ? "/index.html"
                : p.endsWith(".html")
                  ? p
                  : p.endsWith("/")
                    ? p + "index.html"
                    : p + "/index.html"
            ]
          : undefined);
      if (fwLen && fwLen > 0) {
        const enc = headers.get("Content-Encoding")?.trim().toLowerCase();
        let html: string;
        if (enc === "br" || enc === "gzip") {
          const bytes = new Uint8Array(await res.arrayBuffer());
          html = new TextDecoder().decode(enc === "br" ? brotliDecompressSync(bytes) : Bun.gunzipSync(bytes));
          headers.delete("Content-Encoding");
        } else {
          html = await res.text();
        }
        const headEnd = html.indexOf("</head>");
        const stamped =
          headEnd >= fwLen
            ? html.slice(0, headEnd - fwLen) +
              stampTags(html.slice(headEnd - fwLen, headEnd), nonce) +
              html.slice(headEnd)
            : html;
        headers.delete("Content-Length");
        return new Response(stamped, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}
