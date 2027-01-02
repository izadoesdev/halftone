import { NO_SITE, safeHref } from "../core/redirect";

/** Encodes what would end the address in `[text](address)`, or start something in plain text. */
export const encodeMarkdownUrl = (url: string): string =>
  url.replace(/[ \\()<>"'`]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** An address that is safe inside `[text](address)`, or null when it is refused. */
export function safeMarkdownUrl(raw: string, origin?: string, pagePath = "/", allowDataImg = false): string | null {
  const t = raw.trim();
  if (allowDataImg && /^data:image\/(?:png|jpe?g|gif|webp|avif);/i.test(t)) return encodeMarkdownUrl(t);
  const url = safeHref(t, new URL(pagePath, origin ?? NO_SITE).href);
  if (!url || t.startsWith("#")) return url && encodeMarkdownUrl(t);
  return encodeMarkdownUrl(origin || !url.startsWith(`${NO_SITE}/`) ? url : url.slice(NO_SITE.length));
}
