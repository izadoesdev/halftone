import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { h, type ComponentChildren, type ComponentType } from "preact";
import { mapPool } from "../core/constants";
import type { Page } from "../index";
import type { FeedItem } from "../seo/feeds";
import { W3C_DATE_RE } from "../seo/sitemaps";
import { inferTextDir, type Metadata } from "../seo/head";
import type { ComponentsMap, MdxHook } from "./mdx";
import {
  assertSafeObject,
  FORBIDDEN_KEYS,
  parseFrontmatter,
  renderMarkdown,
  resolveLocalImage,
  type HighlightFn,
  type MathFn,
  type ReadingTime,
  type RenderedMarkdown,
  type RenderMarkdownOptions,
  type TocEntry,
} from "./parse";
import type { SearchDoc } from "./search";

type Rec = Record<string, unknown>;
type StdResult<O> =
  | { value: O; issues?: undefined }
  | { issues: readonly { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] }[] };

export interface StandardSchemaV1<I = unknown, O = I> {
  readonly "~standard": {
    readonly version: 1;
    readonly validate: (v: unknown) => StdResult<O> | Promise<StdResult<O>>;
    readonly types?: { input: I; output: O };
  };
}

type SchemaInput<T> = StandardSchemaV1<unknown, T> | ((data: Rec) => T | Promise<T>);
type InferSchema<S> =
  S extends StandardSchemaV1<any, infer O> ? O : S extends (v: unknown) => infer R ? Awaited<R> : Rec;

export class ContentValidationError extends Error {
  constructor(
    readonly filePath: string,
    readonly slug: string,
    readonly errors: Record<string, string[]>,
    readonly formErrors: string[] = [],
  ) {
    const msgs = [...formErrors, ...Object.entries(errors).flatMap(([k, ms]) => ms.map((m) => `${k}: ${m}`))];
    super(`Invalid frontmatter in "${filePath}" (${slug}): ${msgs.join("; ") || "Validation failed"}`);
    this.name = "ContentValidationError";
  }
}

export type ExternalEntry = {
  slug: string | number;
  data?: Rec;
  body?: string;
  filePath?: string;
  lastmod?: string | Date;
};

export type ContentEntry<T = Rec> = {
  readonly id: string;
  readonly slug: string;
  readonly url: string;
  readonly filePath: string;
  readonly data: T;
  readonly body: string;
  readonly draft: boolean;
  readonly lastmod?: string;
  readonly html: string;
  readonly toc: TocEntry[];
  readonly readingTime: ReadingTime;
  readonly links: string[];
  readonly images: string[];
  render(components?: ComponentsMap): RenderedMarkdown;
  readonly Content: ComponentType<{ components?: ComponentsMap }>;
};

export type PageBuilder<T> = (ctx: {
  entry: ContentEntry<T>;
  Content: ComponentType<{ components?: ComponentsMap }>;
}) => Omit<Partial<Page>, "path"> & { path?: string; body?: ComponentChildren };

export type CollectionOptions<T = Rec> = {
  dir?: string;
  load?: () => readonly ExternalEntry[] | Promise<readonly ExternalEntry[]>;
  glob?: string;
  exclude?: readonly string[];
  basePath?: string;
  root?: string;
  slug?: (ctx: { file: string; data: Rec }) => string;
  schema?: SchemaInput<T>;
  components?: ComponentsMap;
  mdx?: MdxHook;
  allowHtml?: boolean;
  autolinks?: boolean;
  allowOutsideImages?: boolean;
  highlight?: HighlightFn;
  math?: MathFn;
  drafts?: "dev" | "exclude" | "include";
};

export type ContentCollection<T = Rec> = {
  all(opts?: { includeDrafts?: boolean }): Promise<ContentEntry<T>[]>;
  get(slug: string, opts?: { includeDrafts?: boolean }): Promise<ContentEntry<T> | undefined>;
  filter(pred: (entry: ContentEntry<T>) => boolean, opts?: { includeDrafts?: boolean }): Promise<ContentEntry<T>[]>;
  pages(render?: PageBuilder<T>, opts?: { includeDrafts?: boolean }): Promise<Page[]>;
  feedItems(map?: (entry: ContentEntry<T>) => FeedItem | null | undefined): Promise<FeedItem[]>;
  searchIndex(opts?: { extraFields?: readonly string[] }): Promise<SearchDoc[]>;
};

type CacheRecord = {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  data: Rec;
  body: string;
  bodyLine: number;
  lastmod: string;
  schema?: unknown;
  validated?: unknown;
};

const PUB_KEYS = ["date", "pubDate", "pubDatetime", "publishedAt"];
const MOD_KEYS = ["updated", "updatedAt", "updatedDate", "modDatetime", "lastmod"];
const BUILD_CTX = Symbol.for("bloodjet.build");
const CACHE_KEY = Symbol.for("bloodjet.content.cache");

const getBuildCtx = () => (globalThis as Record<symbol, { root: string; dev: boolean } | undefined>)[BUILD_CTX];
const getCache = () => ((globalThis as Record<symbol, Map<string, CacheRecord>>)[CACHE_KEY] ??= new Map());
function compact<T extends Rec>(obj: T): Partial<T> {
  const out: Rec = {};
  for (const k in obj) {
    const v = obj[k];
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

function strField(data: Rec, ...keys: string[]): string | undefined {
  for (const key of keys) if (typeof data[key] === "string") return data[key] as string;
  return undefined;
}

function toIsoDate(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  if (typeof value !== "string" || !value.trim()) return undefined;
  const s = value.trim();
  if (W3C_DATE_RE.test(s)) return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function pickDate(data: Rec, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const iso = toIsoDate(data[key]);
    if (iso) return iso;
  }
  return undefined;
}

function entryUrl(basePath: string, slug: string): string {
  const cleanSlug = slug.replace(/^\/+|\/+$/g, "");
  const rawPath =
    !cleanSlug || cleanSlug === "index"
      ? basePath || "/"
      : `${basePath}/${cleanSlug.endsWith("/index") ? cleanSlug.slice(0, -6) : cleanSlug}`;
  return rawPath === "/" ? "/" : `${rawPath}/`;
}

function buildFeedMeta<T>(entry: ContentEntry<T>): Omit<FeedItem, "url"> | undefined {
  const data = entry.data as Rec;
  const published = pickDate(data, PUB_KEYS);
  if (data.noindex || !published) return undefined;
  return compact({
    title: strField(data, "title") ?? entry.slug,
    date: published,
    updated: pickDate(data, MOD_KEYS),
    description: strField(data, "description", "summary"),
    author: strField(data, "author"),
    categories: Array.isArray(data.tags) ? data.tags.map(String) : undefined,
  }) as Omit<FeedItem, "url">;
}

const BLOG_SEGMENT_RE = /^(?:blog|posts|articles|journal)$/i;

function isBlogCollection(basePath?: string, dir?: string): boolean {
  for (const raw of [basePath, dir]) {
    if (!raw) continue;
    if (
      raw
        .replaceAll("\\", "/")
        .split("/")
        .some((seg) => BLOG_SEGMENT_RE.test(seg))
    )
      return true;
  }
  return false;
}

function buildCollectionPage<T>(
  entry: ContentEntry<T>,
  imgCtx: { rootDir: string; contentDir?: string; allowOutsideImages?: boolean },
  render?: PageBuilder<T>,
  autoBlogJsonLd = false,
): Page {
  const data = entry.data as Rec;
  const title = strField(data, "title");
  const description = strField(data, "description", "summary");
  const lang = strField(data, "lang");
  const rawDir = strField(data, "dir");
  const dirAttr =
    rawDir === "ltr" || rawDir === "rtl" || rawDir === "auto" ? rawDir : lang ? inferTextDir(lang) : undefined;
  const pub = pickDate(data, PUB_KEYS);
  const mod = pickDate(data, MOD_KEYS);
  const tags = Array.isArray(data.tags) ? data.tags.map(String) : undefined;
  const author = strField(data, "author");
  const rawCover = strField(data, "image", "ogImage");
  const cover = rawCover
    ? resolveLocalImage(rawCover, {
        filePath: entry.filePath,
        fileDir: entry.filePath.startsWith("external:") ? undefined : dirname(entry.filePath),
        ...imgCtx,
        line: 1,
      }).url
    : undefined;
  const hidden = entry.draft || Boolean(data.noindex);
  const feed = buildFeedMeta(entry);
  const og =
    pub || mod || tags || author || cover
      ? compact({
          type: pub ? "article" : "website",
          publishedTime: pub,
          modifiedTime: mod,
          tags,
          authors: author ? [author] : undefined,
          images: cover ? [cover] : undefined,
        })
      : undefined;
  const autoJsonLd =
    autoBlogJsonLd && !hidden && title && pub
      ? compact({
          "@context": "https://schema.org",
          "@type": "BlogPosting",
          headline: title,
          datePublished: pub,
          dateModified: mod,
          description,
          author: author ? { "@type": "Person", name: author } : undefined,
        })
      : undefined;
  const baseMeta = compact({
    title,
    description,
    lang,
    dir: dirAttr,
    canonical: strField(data, "canonical", "canonicalURL"),
    robots: hidden ? { index: false } : undefined,
    openGraph: og,
    jsonLd: autoJsonLd,
  }) as Metadata;
  const mdCopy = entry.filePath.endsWith(".mdx")
    ? undefined
    : title && !/^#\s/m.test(entry.body)
      ? `# ${title}\n\n${entry.body}`
      : entry.body;
  const imgs =
    entry.body.includes("![") || entry.body.includes("<img")
      ? entry.images.filter((u) => !u.startsWith("./") && !u.startsWith("data:"))
      : [];
  const defaults: Page = {
    path: entry.url,
    meta: baseMeta,
    sitemap: hidden ? false : compact({ lastmod: entry.lastmod, images: imgs.length ? imgs : undefined }),
    markdown: hidden ? false : mdCopy,
    llms: hidden ? false : description ? { description } : undefined,
    feed: hidden || !feed ? false : feed,
    body: h("article", dirAttr ? { dir: dirAttr } : null, h(entry.Content, {})),
  };
  const custom = render?.({ entry, Content: entry.Content });
  if (!custom) return defaults;
  const mergedOg =
    custom.meta?.openGraph === false
      ? false
      : og || custom.meta?.openGraph
        ? { ...(og ?? {}), ...(custom.meta?.openGraph ?? {}) }
        : undefined;
  const meta: Metadata = custom.meta ? { ...baseMeta, ...custom.meta, openGraph: mergedOg } : baseMeta;
  return { ...defaults, ...custom, meta };
}

async function validateData<T>(
  schema: SchemaInput<T> | undefined,
  raw: Rec,
  filePath: string,
  slug: string,
): Promise<T> {
  if (!schema) return raw as T;
  if (typeof schema === "function") {
    try {
      return await schema(raw);
    } catch (err) {
      throw new ContentValidationError(filePath, slug, {}, [err instanceof Error ? err.message : String(err)]);
    }
  }
  const res = await schema["~standard"].validate(raw);
  if (!res.issues && "value" in res) return res.value;
  const errors: Record<string, string[]> = {};
  const formErrors: string[] = [];
  for (const issue of res.issues) {
    const key = issue.path?.map((p) => String(typeof p === "object" && p && "key" in p ? p.key : p)).join(".") ?? "";
    if (!key || FORBIDDEN_KEYS.has(key)) formErrors.push(issue.message);
    else (errors[key] ??= []).push(issue.message);
  }
  throw new ContentValidationError(filePath, slug, errors, formErrors);
}

export function defineCollection<T>(
  options: Omit<CollectionOptions<T>, "schema"> & { schema: (data: Rec) => T | Promise<T> },
): ContentCollection<T>;
export function defineCollection<S extends StandardSchemaV1>(
  options: Omit<CollectionOptions<InferSchema<S>>, "schema"> & { schema: S },
): ContentCollection<InferSchema<S>>;
export function defineCollection<T = Rec>(options: CollectionOptions<T>): ContentCollection<T>;
export function defineCollection<T = Rec>(options: CollectionOptions<T>): ContentCollection<T> {
  if (!options.dir && !options.load) throw new Error("defineCollection requires `dir` or `load`.");
  const rootDir = resolve(options.root ?? getBuildCtx()?.root ?? process.cwd());
  const contentDir = options.dir ? resolve(rootDir, options.dir) : undefined;
  const imgCtx = { rootDir, contentDir, allowOutsideImages: options.allowOutsideImages };
  const pattern = options.glob ?? "**/*.{md,mdx}";
  const excludes = (options.exclude ?? []).map((p) => new Bun.Glob(p));
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  const draftsMode = options.drafts ?? "dev";

  const wantDrafts = (opts?: { includeDrafts?: boolean }) =>
    opts?.includeDrafts ?? (draftsMode === "include" || (draftsMode === "dev" && Boolean(getBuildCtx()?.dev)));

  let mdxPromise: Promise<typeof import("./mdx")> | undefined;
  const loadMdx = () => (mdxPromise ??= import("./mdx"));

  async function createEntry(
    slug: string,
    filePath: string,
    data: T,
    body: string,
    bodyLine: number,
    lastmod?: string,
    fileDir?: string,
  ): Promise<ContentEntry<T>> {
    const isMdx = filePath.endsWith(".mdx");
    const mdOpts: RenderMarkdownOptions = {
      allowHtml: options.allowHtml,
      autolinks: options.autolinks,
      highlight: options.highlight,
      math: options.math,
      filePath,
      fileDir,
      ...imgCtx,
      lineOffset: bodyLine,
    };

    let mdxMod: typeof import("./mdx") | undefined;
    let memo: RenderedMarkdown | undefined;
    if (isMdx) {
      mdxMod = await loadMdx();
      if (options.mdx) {
        memo = await mdxMod.renderMdxWithHook(body, {
          ...mdOpts,
          components: options.components,
          mdx: options.mdx,
          data: data as Rec,
        });
      }
    }

    const renderSync = (extra?: ComponentsMap): RenderedMarkdown => {
      if (!extra && memo) return memo;
      const rendered =
        isMdx && mdxMod
          ? mdxMod.renderMdx(body, {
              ...mdOpts,
              components: extra ? { ...options.components, ...extra } : options.components,
            })
          : renderMarkdown(body, mdOpts);
      if (!extra) memo = rendered;
      return rendered;
    };

    return {
      id: slug,
      slug,
      url: entryUrl(basePath, slug),
      filePath,
      data,
      body,
      draft: Boolean((data as Rec)?.draft),
      lastmod,
      render: renderSync,
      Content: (props) => renderSync(props?.components).render(),
      get html() {
        return renderSync().html;
      },
      get toc() {
        return renderSync().toc;
      },
      get readingTime() {
        return renderSync().readingTime;
      },
      get links() {
        return renderSync().links;
      },
      get images() {
        return renderSync().images;
      },
    };
  }

  async function readLocal(rel: string): Promise<ContentEntry<T>> {
    const filePath = join(contentDir!, rel);
    const { ino, size, mtimeNs, ctimeNs } = statSync(filePath, { bigint: true });
    const cache = getCache();
    let hit = cache.get(filePath);
    if (!hit || hit.ino !== ino || hit.size !== size || hit.mtimeNs !== mtimeNs || hit.ctimeNs !== ctimeNs) {
      const parsed = parseFrontmatter(await Bun.file(filePath).text(), filePath);
      hit = {
        ino,
        size,
        mtimeNs,
        ctimeNs,
        data: parsed.data,
        body: parsed.body,
        bodyLine: parsed.bodyLine,
        lastmod: new Date(Number(mtimeNs / 1_000_000n)).toISOString(),
      };
      cache.set(filePath, hit);
    }

    const slug = String(
      options.slug ? options.slug({ file: rel, data: hit.data }) : (hit.data.slug ?? rel.replace(/\.[^.]+$/, "")),
    );
    let data: T;
    if (hit.schema === options.schema && hit.validated !== undefined) {
      data = hit.validated as T;
    } else {
      data = await validateData(options.schema, hit.data, filePath, slug);
      hit.schema = options.schema;
      hit.validated = data;
    }
    const record = data as Rec;
    const lastmod = pickDate(record, MOD_KEYS) ?? pickDate(record, PUB_KEYS) ?? hit.lastmod;
    return createEntry(slug, filePath, data, hit.body, hit.bodyLine, lastmod, dirname(filePath));
  }

  async function loadAll(includeDrafts: boolean): Promise<ContentEntry<T>[]> {
    const entries: ContentEntry<T>[] = [];
    const seen = new Map<string, string>();
    const add = (entry: ContentEntry<T>) => {
      const prev = seen.get(entry.slug);
      if (prev) throw new Error(`Duplicate content slug "${entry.slug}" in "${entry.filePath}" and "${prev}"`);
      seen.set(entry.slug, entry.filePath);
      if (includeDrafts || !entry.draft) entries.push(entry);
    };

    if (contentDir) {
      const rels: string[] = [];
      for (const rel of new Bun.Glob(pattern).scanSync({ cwd: contentDir, onlyFiles: true })) {
        const norm = rel.replaceAll("\\", "/");
        const skip = norm
          .split("/")
          .some((s) => s === "node_modules" || s === ".git" || s === "dist" || s.startsWith(".bloodjet-"));
        if (!skip && !excludes.some((g) => g.match(norm))) rels.push(norm);
      }
      rels.sort();
      const loaded = new Array<ContentEntry<T>>(rels.length);
      await mapPool(rels, 64, async (rel, i) => {
        loaded[i] = await readLocal(rel);
      });
      for (let i = 0; i < loaded.length; i++) add(loaded[i]!);
    } else if (options.load) {
      const rawItems = [...(await options.load())];
      const loaded = new Array<ContentEntry<T>>(rawItems.length);
      await mapPool(rawItems, 64, async (item, i) => {
        const slug = String(item.slug);
        const filePath = item.filePath ?? `external:${slug}`;
        const raw = item.data ?? {};
        assertSafeObject(raw, filePath);
        const data = await validateData(options.schema, raw, filePath, slug);
        const record = data as Rec;
        const lastmod = toIsoDate(item.lastmod) ?? pickDate(record, MOD_KEYS) ?? pickDate(record, PUB_KEYS);
        loaded[i] = await createEntry(slug, filePath, data, item.body ?? "", 1, lastmod);
      });
      for (let i = 0; i < loaded.length; i++) add(loaded[i]!);
    }

    return entries.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  return {
    all: (opts) => loadAll(wantDrafts(opts)),

    async get(slug, opts) {
      const includeDrafts = wantDrafts(opts);
      const target = slug.replace(/^\/+|\/+$/g, "");
      if (contentDir && !target.includes("..") && !options.slug) {
        for (const ext of [".md", ".mdx"]) {
          const rel = target + ext;
          const isFile = statSync(join(contentDir, rel), { throwIfNoEntry: false })?.isFile();
          if (isFile && !excludes.some((g) => g.match(rel))) {
            const entry = await readLocal(rel);
            if (entry.slug === target) return includeDrafts || !entry.draft ? entry : undefined;
          }
        }
      }
      return (await loadAll(includeDrafts)).find((e) => e.slug === target);
    },

    filter: async (pred, opts) => (await loadAll(wantDrafts(opts))).filter(pred),

    async pages(render, opts) {
      const items = await loadAll(wantDrafts(opts));
      const blogLd = isBlogCollection(basePath, options.dir);
      return items.map((entry) => buildCollectionPage(entry, imgCtx, render, blogLd));
    },

    async feedItems(map) {
      const out: FeedItem[] = [];
      for (const entry of await loadAll(false)) {
        if (map) {
          const item = map(entry);
          if (item) out.push(item);
        } else {
          const rec = buildFeedMeta(entry);
          if (rec) out.push({ ...rec, url: entry.url });
        }
      }
      return out.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    },

    async searchIndex(opts) {
      const { buildSearchIndex } = await import("./search");
      return buildSearchIndex(await loadAll(false), opts);
    },
  };
}
