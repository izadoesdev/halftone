export {
  ContentSyntaxError,
  FrontmatterError,
  parseFrontmatter,
  renderMarkdown,
  type HighlightFn,
  type MathFn,
  type ReadingTime,
  type RenderedMarkdown,
  type RenderMarkdownOptions,
  type TocEntry,
} from "./parse";

export {
  ContentValidationError,
  defineCollection,
  type CollectionOptions,
  type ContentCollection,
  type ContentEntry,
  type ExternalEntry,
  type PageBuilder,
  type StandardSchemaV1,
} from "./collection";

export type { ComponentsMap, MdxHook, RenderMdxOptions } from "./mdx";
export type { LinkIssue } from "./links";
export type { SearchDoc, SearchHit } from "./search";

/** Lazy-loaded internal link and anchor validator across content collections. */
export async function checkLinks(
  collections: readonly import("./collection").ContentCollection<any>[],
  extraRoutes: readonly string[] = [],
): Promise<import("./links").LinkIssue[]> {
  const mod = await import("./links");
  return mod.checkLinks(collections, extraRoutes);
}

export { sanitizeHtml, sanitizeUrl, type SanitizeHtmlHooks } from "../core/sanitize-html";
