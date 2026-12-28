/** Strict allowlist HTML sanitizer (Bun HTMLRewriter) shared by Markdown allowHtml and realtime { html }. */

const URL_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  colon: ":",
  tab: "\t",
  newline: "\n",
};

const ALLOWED_TAGS = new Set([
  "a",
  "abbr",
  "address",
  "article",
  "aside",
  "b",
  "bdi",
  "bdo",
  "blockquote",
  "br",
  "caption",
  "cite",
  "code",
  "col",
  "colgroup",
  "data",
  "dd",
  "del",
  "details",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "li",
  "main",
  "mark",
  "nav",
  "ol",
  "p",
  "picture",
  "pre",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "section",
  "small",
  "source",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "u",
  "ul",
  "var",
  "wbr",
]);

const GLOBAL_ATTRS = new Set(["class", "id", "title", "lang", "dir", "role", "tabindex", "hidden"]);
const TAG_ATTRS: Record<string, ReadonlySet<string>> = {
  a: new Set(["href", "target", "rel", "download", "hreflang"]),
  img: new Set(["src", "alt", "width", "height", "loading", "decoding", "sizes", "srcset"]),
  source: new Set(["src", "srcset", "sizes", "type", "media"]),
  td: new Set(["colspan", "rowspan", "scope", "headers"]),
  th: new Set(["colspan", "rowspan", "scope", "headers"]),
  col: new Set(["span"]),
  colgroup: new Set(["span"]),
  ol: new Set(["start", "reversed", "type"]),
  li: new Set(["value"]),
  details: new Set(["open"]),
  time: new Set(["datetime"]),
  data: new Set(["value"]),
  blockquote: new Set(["cite"]),
  q: new Set(["cite"]),
  del: new Set(["cite", "datetime"]),
  ins: new Set(["cite", "datetime"]),
};

const SAFE_PREFIX_ATTR_RE = /^(?:aria-[a-z0-9-]+|data-[a-z0-9_-]+)$/i;
const FRAMEWORK_DATA_ATTR_RE =
  /^data-(?:bj-|bloodjet|island$|e$|props$|scope$|defer$|personal$|no-prefetch$|cache$|live|error-summary$|field-error$|submitting$|ai-only$|ai-ignore$|avif$|retry$|remote$|widths?$|layout$|placeholder$|quality$)/i;

function decodeUrlEntities(input: string): string {
  let out = input;
  for (let pass = 0; pass < 3 && out.includes("&"); pass++) {
    const next = out.replace(
      /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos|colon|tab|newline));?/gi,
      (m, hex, dec, name) => {
        const cp = hex ? parseInt(hex, 16) : dec ? parseInt(dec, 10) : 0;
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : (URL_ENTITIES[name?.toLowerCase()] ?? m);
      },
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Validate a URL against allowed schemes (http, https, mailto, tel; plus raster data:image/*;base64 on img). */
export function sanitizeUrl(raw: string, allowDataImage = false): string | null {
  const decoded = decodeUrlEntities(raw).trim();
  const compact = decoded.replace(/[\x00-\x1f\x7f\s]+/g, "");
  if (!compact || compact.startsWith("\\")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1].toLowerCase();
  if (!scheme) return decoded;
  if (allowDataImage) {
    return /^https?$/.test(scheme) || /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(compact)
      ? decoded
      : null;
  }
  return /^(?:https?|mailto|tel)$/.test(scheme) ? decoded : null;
}

export type SanitizeHtmlHooks = {
  onLink?: (safeHref: string, el: HTMLRewriterTypes.Element) => void;
  onImage?: (safeSrc: string, el: HTMLRewriterTypes.Element) => void;
};

function sanitizePass(
  html: string,
  hooks: SanitizeHtmlHooks | undefined,
  removed: Set<string>,
  applyHooks: boolean,
): string {
  const rewriter = new HTMLRewriter()
    .onDocument({
      comments(comment) {
        comment.remove();
        removed.add("comment");
      },
    })
    .on("*", {
      element(el) {
        const tag = el.tagName.toLowerCase();
        if (!ALLOWED_TAGS.has(tag)) {
          el.remove();
          removed.add(`tag <${tag}>`);
          return;
        }
        const extra = TAG_ATTRS[tag];
        const drop: string[] = [];
        for (const [rawName, val] of [...el.attributes]) {
          const name = rawName.toLowerCase();
          if (
            FRAMEWORK_DATA_ATTR_RE.test(name) ||
            (!GLOBAL_ATTRS.has(name) && !extra?.has(name) && !SAFE_PREFIX_ATTR_RE.test(name))
          ) {
            drop.push(rawName);
            removed.add(`attribute "${rawName}" on <${tag}>`);
            continue;
          }
          if (name === "href" || name === "cite") {
            const safe = sanitizeUrl(val, false);
            if (!safe) {
              drop.push(rawName);
              removed.add(`unsafe URL in "${rawName}" on <${tag}>`);
            } else {
              el.setAttribute(rawName, safe);
              if (applyHooks && tag === "a" && name === "href") hooks?.onLink?.(safe, el);
            }
          } else if (name === "src") {
            const safe = sanitizeUrl(val, tag === "img");
            if (!safe) {
              drop.push(rawName);
              removed.add(`unsafe URL in "src" on <${tag}>`);
            } else if (applyHooks && tag === "img" && hooks?.onImage) {
              hooks.onImage(safe, el);
            } else {
              el.setAttribute(rawName, safe);
            }
          } else if (name === "srcset") {
            const bad = val.split(",").some((part) => {
              const candidate = part.trim().split(/\s+/, 1)[0] ?? "";
              return candidate !== "" && !sanitizeUrl(candidate, tag === "img");
            });
            if (bad) {
              drop.push(rawName);
              removed.add(`unsafe URL in "srcset" on <${tag}>`);
            }
          }
        }
        for (const name of drop) el.removeAttribute(name);
      },
    });
  return rewriter.transform(html);
}

/**
 * Sanitize untrusted HTML with a strict tag, attribute, and URL-scheme allowlist (fixed-point HTMLRewriter).
 * Drops all comments, non-allowlisted tags (including svg, math, script, style, iframe, form, meta, noscript, etc.),
 * and non-allowlisted attributes. Logs a warning in dev mode naming removed items.
 */
export function sanitizeHtml(html: string, hooks?: SanitizeHtmlHooks): string {
  if (!html || !html.includes("<")) return html;
  const removed = new Set<string>();
  let cur = html;
  for (let pass = 0; pass < 3; pass++) {
    const next = sanitizePass(cur, undefined, removed, false);
    if (next === cur) break;
    cur = next;
  }
  if (hooks && (hooks.onLink || hooks.onImage)) {
    cur = sanitizePass(cur, hooks, removed, true);
  }
  if (removed.size && globalThis.process?.env?.NODE_ENV !== "production") {
    console.warn(`[bloodjet/sanitize] Removed ${[...removed].join(", ")}.`);
  }
  return cur;
}
