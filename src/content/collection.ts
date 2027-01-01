import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { h, type ComponentChildren, type ComponentType } from "preact";
import { mapPool } from "../core/constants";
import { validateStandardSchema, type StandardSchemaV1 } from "../core/http-body";
import type { Page, SharedContext, SharedPage } from "../index";
import type { FeedItem } from "../seo/feeds";
import { W3C_DATE_RE } from "../seo/sitemaps";
import { inferTextDir } from "../core/http-utils";
import { fileAt } from "../core/site-files";
import { ROW_PAGE } from "../core/internal";
import { dataFolder } from "../core/data-folder";
import { pathsOverlap, realPathOf } from "../core/project-folders";
import { projectState, type RegisteredCollection } from "../core/project-state";
import { getRequestScope, getSharedWork } from "../core/request-scope";
import { warnAboutLostRow, warnAboutValue } from "../core/value-warning";
import type { Metadata } from "../seo/head";
import { createContentFiles, type ContentFileTable, type EntryFiles } from "./content-files";
import type { ComponentsMap, MdxHook } from "./mdx";
import {
  assertSafeObject,
  findPicture,
  parseFrontmatter,
  readWritten,
  renderMarkdown,
  type HighlightFn,
  type MathFn,
  type ReadingTime,
  type RenderedMarkdown,
  type RenderMarkdownOptions,
  type TocEntry,
} from "./parse";
import type { SearchDoc } from "./search";
import { isValidRoutePath, normalizeNfc } from "../routing/route-match";
import { trimEndSlashes, trimSlashes } from "../core/slashes";

export type { StandardSchemaV1 };

type Rec = Record<string, unknown>;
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

/** What keeps an entry from visitors, from search engines and from the search of the site. */
type Visibility = { readonly draft: boolean; readonly noindex: boolean; readonly searchable: boolean };

export type ContentEntry<T = Rec> = Visibility & {
  readonly id: string;
  readonly slug: string;
  readonly url: string;
  readonly filePath: string;
  readonly data: T;
  readonly body: string;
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
  /**
   * Loads every entry. When it names a parameter, get() calls it with the slug, to load only that entry. A visitor may
   * have chosen that slug.
   */
  load?: (slug?: string) => readonly ExternalEntry[] | Promise<readonly ExternalEntry[]>;
  glob?: string;
  exclude?: readonly string[];
  basePath?: string;
  root?: string;
  slug?: (ctx: { file: string; data: Rec }) => string;
  schema?: SchemaInput<T>;
  components?: ComponentsMap;
  mdx?: MdxHook;
  allowTrustedHtml?: boolean;
  autolinks?: boolean;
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
  lastmod?: string;
  schema?: unknown;
  validated?: unknown;
};

const PUB_KEYS = ["date", "pubDate", "pubDatetime", "publishedAt"];
const MOD_KEYS = ["updated", "updatedAt", "updatedDate", "modDatetime", "lastmod"];
const BUILD_CTX = Symbol.for("bloodjet.build");
const CACHE_KEY = Symbol.for("bloodjet.content.cache");
const MDX_RERENDER = Symbol.for("bloodjet.mdx.withComponents");

const getBuildCtx = () =>
  (globalThis as Record<symbol, { root: string; dev: boolean; contentFiles?: ContentFileTable } | undefined>)[
    BUILD_CTX
  ];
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

/**
 * Whether one of the keys that hide an entry does. A value that is neither true nor false hides it too, since showing
 * what was meant to stay hidden is the worse mistake. A database has 0 and 1 for false and true.
 */
function isHiding(data: Rec, name: keyof Visibility, hidesWhen: boolean, source: string): boolean {
  let hides = false;
  for (const [key, value] of Object.entries(data)) {
    if (key.toLowerCase() !== name || value === undefined) continue;
    const text = typeof value === "object" ? "" : String(value).trim().toLowerCase();
    const isTrue = text === "true" || text === "1";
    const isClear = isTrue || text === "false" || text === "0";
    if (!isClear || isTrue === hidesWhen) hides = true;
    if (isClear) continue;
    warnAboutValue(`${source}: ${key} is ${Bun.inspect(value)}, so it counts as ${hidesWhen}. Write true or false.`);
  }
  return hides;
}

const visibilityOf = (data: Rec, source: string): Visibility => ({
  draft: isHiding(data, "draft", true, source),
  noindex: isHiding(data, "noindex", true, source),
  searchable: !isHiding(data, "searchable", false, source),
});

/** The same for data that says null for a key without a value, as a database does. */
const visibilityOfRow = (data: Rec | undefined, source: string): Visibility =>
  visibilityOf(Object.fromEntries(Object.entries(data ?? {}).filter(([, value]) => value !== null)), source);

/** Drawing the card of a page fails on a language that can't be one. */
function withoutBadLang<T>(data: T, source: string): T {
  const { lang } = data as Rec;
  if (lang === undefined || lang === null || lang === "") return data;
  try {
    Intl.getCanonicalLocales((lang as string).replaceAll("_", "-"));
    return data;
  } catch {
    warnAboutValue(`${source}: lang is ${Bun.inspect(lang).slice(0, 60)}, which is no language, so it is left out.`);
    return { ...data, lang: undefined };
  }
}

/** Whether an address can hold the slug. */
const isUsableSlug = (slug: string) =>
  !/[\\\x00-\x1f\x7f]/.test(slug) &&
  slug.isWellFormed() &&
  (!slug || slug.split("/").every((part) => part.trim() && part !== "." && part !== ".."));

/**
 * Whether the slug of a row is written exactly as its address. A row that isn't never counts: changed into one that is, it
 * could be the slug of another row, which the unique index of a database can't know. The page is an index.html.
 */
const isRowSlug = (slug: string) =>
  slug !== "" &&
  isUsableSlug(slug) &&
  slug === slug.normalize("NFC") &&
  slug === slug.toLowerCase() &&
  !slug.endsWith("/index") &&
  !slug.split("/").includes("index.html");

/** Whether a build can write the entry as a page, which is a file with the name of the address. */
function canBeFile({ slug, url, filePath }: Pick<ContentEntry, "slug" | "url" | "filePath">): boolean {
  if (isValidRoutePath(url) && !url.includes("[")) return true;
  warnAboutLostRow(
    `${filePath}: a build can't write a page for the slug ${JSON.stringify(slug)}, because no file of a page can ` +
      "have this name. The page is left out. One that is rendered per request can show the entry.",
  );
  return false;
}

const bySlug = (a: { slug: string }, b: { slug: string }) => a.slug.localeCompare(b.slug);

/** Only text and numbers. An object in a row can have a `toString` that fails. */
export const tagsOf = ({ tags }: Rec): string[] | undefined =>
  Array.isArray(tags)
    ? tags.filter((tag) => typeof tag === "string" || typeof tag === "number").map(String)
    : undefined;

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

/** The name without its extension. An entry in a folder of its own, like hello/index.md, has the name of the folder. */
const fileSlug = (file: string): string => file.replace(/\.[^.]+$/, "").replace(/\/index$/, "");

function entryUrl(basePath: string, slug: string): string {
  // The other letters stay as they are written, and a browser encodes them. These three would mean something else.
  const cleanSlug = trimSlashes(slug).replace(/[%#?]/g, encodeURIComponent);
  const rawPath =
    !cleanSlug || cleanSlug === "index"
      ? basePath || "/"
      : `${basePath}/${cleanSlug.endsWith("/index") ? cleanSlug.slice(0, -6) : cleanSlug}`;
  return rawPath === "/" ? "/" : normalizeNfc(`${rawPath}/`);
}

function buildFeedMeta<T>(entry: ContentEntry<T>): Omit<FeedItem, "url"> | undefined {
  const data = entry.data as Rec;
  const published = pickDate(data, PUB_KEYS);
  if (entry.noindex || !published) return undefined;
  return compact({
    title: strField(data, "title") ?? entry.slug,
    date: published,
    updated: pickDate(data, MOD_KEYS),
    description: strField(data, "description", "summary"),
    author: strField(data, "author"),
    categories: tagsOf(data),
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

function mergeCollectionMeta(baseMeta: Metadata, og: Metadata["openGraph"], extra: Metadata | undefined): Metadata {
  if (!extra) return baseMeta;
  const mergedOg =
    extra.openGraph === false
      ? false
      : og || extra.openGraph
        ? {
            ...(og && typeof og === "object" ? og : {}),
            ...(extra.openGraph && typeof extra.openGraph === "object" ? extra.openGraph : {}),
          }
        : undefined;
  return { ...baseMeta, ...extra, openGraph: mergedOg };
}

/** What lies in the folder of a collection is content, and its pictures can be published. */
function refuseSharedFolder(dir: string, contentDir: string, rootDir: string): void {
  // A folder can be a link to another one.
  const real = realPathOf(contentDir);
  const isAboveProject = join(realPathOf(rootDir), sep).startsWith(join(real, sep));
  const codeFolders = ["routes", "src", "src/routes", "public", "dist"].map((name) => realPathOf(join(rootDir, name)));
  if (isAboveProject || codeFolders.includes(real)) {
    throw new Error(
      `defineCollection({ dir: "${dir}" }) has files of the site itself in it. Give the collection a folder of its own.`,
    );
  }
  const data = dataFolder(rootDir);
  if (pathsOverlap(contentDir, data)) {
    throw new Error(`defineCollection({ dir: "${dir}" }) reads "${data}", where the site keeps what visitors send.`);
  }
}

function coverOf<T>({ data, filePath }: ContentEntry<T>, files?: EntryFiles) {
  const written = strField(data as Rec, "image", "ogImage");
  return written ? findPicture(written, { filePath, files }, () => 1) : undefined;
}

function buildCollectionPage<T>(
  entry: ContentEntry<T>,
  render?: PageBuilder<T>,
  autoBlogJsonLd = false,
  /** What is beside the entry. A row of a loader has nothing, also when it says so in its own `filePath`. */
  files?: EntryFiles,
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
  const tags = tagsOf(data);
  const author = strField(data, "author");
  const image = coverOf(entry, files);
  const cover = image?.isRefused ? undefined : image?.url;
  const hidden = entry.draft || entry.noindex;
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
  const imgs =
    entry.body.includes("![") || entry.body.includes("<img")
      ? entry.images.filter((u) => !u.startsWith("./") && !u.startsWith("data:"))
      : [];
  const defaults: Page = {
    path: entry.url,
    meta: baseMeta,
    sitemap: hidden ? false : compact({ lastmod: entry.lastmod, images: imgs.length ? imgs : undefined }),
    markdown: hidden ? false : undefined,
    llms: hidden ? false : description ? { description } : undefined,
    feed: hidden || !feed ? false : feed,
    body: h("article", dirAttr ? { dir: dirAttr } : null, h(entry.Content, {})),
  };
  const custom = render?.({ entry, Content: entry.Content });
  if (!custom) return defaults;
  let meta: SharedPage["meta"] = baseMeta;
  if (typeof custom.meta === "function") {
    const fn = custom.meta as (ctx: SharedContext) => Metadata | Promise<Metadata>;
    meta = (ctx: SharedContext) => {
      const res = fn(ctx);
      return res && typeof (res as Promise<Metadata>).then === "function"
        ? (res as Promise<Metadata>).then((m) => mergeCollectionMeta(baseMeta, og, m))
        : mergeCollectionMeta(baseMeta, og, res as Metadata);
    };
  } else if (custom.meta) {
    meta = mergeCollectionMeta(baseMeta, og, custom.meta);
  }
  return { ...defaults, ...custom, meta } as Page;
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
  const res = await validateStandardSchema(schema, raw);
  if ("errors" in res) throw new ContentValidationError(filePath, slug, res.errors, res.formErrors);
  return res.value;
}

export function defineCollection<T>(
  options: Omit<CollectionOptions<T>, "schema"> & { schema: (data: Rec) => T | Promise<T> },
): ContentCollection<T>;
export function defineCollection<S extends StandardSchemaV1>(
  options: Omit<CollectionOptions<InferSchema<S>>, "schema"> & { schema: S },
): ContentCollection<InferSchema<S>>;
export function defineCollection<T = Rec>(options: CollectionOptions<T>): ContentCollection<T>;
export function defineCollection<T = Rec>(options: CollectionOptions<T>): ContentCollection<T> {
  if ("allowHtml" in options && (options as { allowHtml?: unknown }).allowHtml !== undefined) {
    throw new Error(
      "Collection option `allowHtml` is not supported: use `allowTrustedHtml: true` for trusted repo files, or put the rendered HTML through DOMPurify.",
    );
  }
  if (!options.dir && !options.load) throw new Error("defineCollection requires `dir` or `load`.");
  const rootDir = resolve(options.root ?? getBuildCtx()?.root ?? process.cwd());
  const contentDir = options.dir ? resolve(rootDir, options.dir) : undefined;
  if (contentDir) refuseSharedFolder(options.dir!, contentDir, rootDir);
  const contentFiles = contentDir
    ? createContentFiles(contentDir, relative(rootDir, contentDir).replaceAll("\\", "/"), getBuildCtx()?.contentFiles)
    : undefined;
  /** Only for an entry that was read from a file, by the path of that file. */
  const filesOf = (filePath: string) => {
    const folder = relative(contentDir!, dirname(filePath)).replaceAll("\\", "/").normalize("NFC");
    return contentFiles?.filesFor(folder || ".");
  };
  const pattern = (options.glob ?? "**/*.{md,mdx}").replace(/^(?:\.\/)+/, "");
  const glob = new Bun.Glob(pattern);
  const excludes = (options.exclude ?? []).map((p) => new Bun.Glob(p));
  // A search leaves out what is hidden, unless the pattern names it.
  const readsHidden = /(?:^|[/{,])\./.test(pattern);
  const isExcludedDir = (norm: string) =>
    norm
      .split("/")
      .some((s) => /^(?:node_modules|\.git|dist|\.bloodjet-.*)$/.test(s) || (s.startsWith(".") && !readsHidden));
  const isAllowedRel = (rel: string) => {
    const norm = rel.replaceAll("\\", "/");
    return glob.match(norm) && !isExcludedDir(norm) && !excludes.some((g) => g.match(norm));
  };
  const listFiles = (dir: string) =>
    [...glob.scanSync({ cwd: dir, onlyFiles: true })].map((rel) => rel.replaceAll("\\", "/")).filter(isAllowedRel);
  /**
   * What the pages have found in their entries since the files were last listed, so that listing renders only the entries
   * that no page shows. A picture can change later, so nothing stays for the next list.
   */
  const filesOfRendered = new Map<string, Pick<RenderedMarkdown, "images" | "files">>();
  if (contentDir) {
    const collection: RegisteredCollection = {
      dir: contentDir,
      listFiles: () => (existsSync(contentDir) ? listFiles(contentDir).map((rel) => join(contentDir, rel)) : []),
      async listUsedFiles() {
        const entries = existsSync(contentDir) ? await loadAll(wantDrafts()) : [];
        const rendered = entries.map((entry) => filesOfRendered.get(entry.filePath) ?? entry.render());
        filesOfRendered.clear();
        const covers = entries.flatMap((entry) => coverOf(entry, filesOf(entry.filePath))?.url ?? []);
        return {
          images: rendered.flatMap(({ images }) => images.filter(fileAt)),
          files: [...rendered.flatMap(({ files }) => files), ...covers.filter(fileAt)],
        };
      },
      async listServerFiles() {
        const entries = existsSync(contentDir) ? await loadAll(true) : [];
        for (const entry of entries) {
          for (const nameFiles of [() => coverOf(entry, filesOf(entry.filePath)), () => entry.render()]) {
            try {
              nameFiles();
            } catch {
              // The server says what is wrong with an entry when it shows it, as it does in the project.
            }
          }
        }
        return { entries: entries.map((entry) => entry.filePath), table: contentFiles!.used };
      },
    };
    projectState().collections.set([contentDir, pattern, ...(options.exclude ?? [])].join("\n"), collection);
  }
  const basePath = trimEndSlashes(options.basePath ?? "");
  const draftsMode = options.drafts ?? "dev";

  const wantDrafts = (opts?: { includeDrafts?: boolean }) =>
    opts?.includeDrafts ?? (draftsMode === "include" || (draftsMode === "dev" && Boolean(getBuildCtx()?.dev)));

  let mdxPromise: Promise<typeof import("./mdx")> | undefined;
  const loadMdx = () => (mdxPromise ??= import("./mdx"));

  async function createEntry(
    slug: string,
    filePath: string,
    data: T,
    written: Visibility,
    body: string,
    bodyLine: number,
    lastmod?: string,
    files?: EntryFiles,
  ): Promise<ContentEntry<T>> {
    const isMdx = files && filePath.endsWith(".mdx");
    const mdOpts: RenderMarkdownOptions = {
      allowTrustedHtml: options.allowTrustedHtml,
      autolinks: options.autolinks,
      highlight: options.highlight,
      math: options.math,
      filePath,
      files,
      lineOffset: bodyLine,
    };

    let mdxMod: typeof import("./mdx") | undefined;
    let memo: RenderedMarkdown | undefined;
    if (isMdx) {
      mdxMod = await loadMdx();
      if (options.mdx) {
        const unused = (["math", "highlight"] as const).find((name) => options[name]);
        if (unused) {
          throw new Error(
            `${filePath} goes to the compiler in \`mdx\`, which doesn't use \`${unused}\`. Give the compiler a plugin for it, and keep \`${unused}\` for a collection without \`mdx\`.`,
          );
        }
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
      const rerender = (
        memo as (RenderedMarkdown & { [MDX_RERENDER]?: (c?: ComponentsMap) => RenderedMarkdown }) | undefined
      )?.[MDX_RERENDER];
      if (rerender) return rerender(extra);
      const rendered =
        isMdx && mdxMod
          ? mdxMod.renderMdx(body, {
              ...mdOpts,
              components: extra ? { ...options.components, ...extra } : options.components,
            })
          : renderMarkdown(body, mdOpts);
      if (extra) return rendered;
      memo = rendered;
      if (files) filesOfRendered.set(filePath, { images: rendered.images, files: rendered.files });
      return rendered;
    };

    // A schema may leave out a key it doesn't know, and that must not publish a draft.
    const checked = visibilityOfRow(data as Rec, filePath);
    return {
      id: slug,
      slug,
      url: entryUrl(basePath, slug),
      filePath,
      data,
      body,
      draft: written.draft || checked.draft,
      noindex: written.noindex || checked.noindex,
      searchable: written.searchable && checked.searchable,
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
      const parsed = parseFrontmatter(await readWritten(filePath), filePath);
      hit = {
        ino,
        size,
        mtimeNs,
        ctimeNs,
        data: parsed.data,
        body: parsed.body,
        bodyLine: parsed.bodyLine,
        // A compiled binary doesn't know when a file inside it was changed.
        lastmod: mtimeNs ? new Date(Number(mtimeNs / 1_000_000n)).toISOString() : undefined,
      };
      cache.set(filePath, hit);
    }

    const slug = String(options.slug ? options.slug({ file: rel, data: hit.data }) : (hit.data.slug ?? fileSlug(rel)));
    let data: T;
    if (hit.schema === options.schema && hit.validated !== undefined) {
      data = hit.validated as T;
    } else {
      data = await validateData(options.schema, { ...hit.data }, filePath, slug);
      hit.schema = options.schema;
      hit.validated = data;
    }
    const record = data as Rec;
    const lastmod = pickDate(record, MOD_KEYS) ?? pickDate(record, PUB_KEYS) ?? hit.lastmod;
    return createEntry(
      slug,
      filePath,
      data,
      visibilityOf(hit.data, filePath),
      hit.body,
      hit.bodyLine,
      lastmod,
      filesOf(filePath),
    );
  }

  /**
   * Whether listFiles() certainly has this file, without listing the folder. A file that is hidden, linked from elsewhere
   * or written in other letters is not certain. A visitor may have chosen the name, so it must be the real one.
   */
  function isSurelyListed(rel: string): boolean {
    if (!isAllowedRel(rel) || /(?:^|\/)\./.test(rel)) return false;
    try {
      const realPath = realpathSync.native(join(contentDir!, rel));
      return (
        realPath === realpathSync.native(contentDir!) + sep + rel.replaceAll("/", sep) && statSync(realPath).isFile()
      );
    } catch {
      return false; // There is no such file, or no file can have this name.
    }
  }

  type Row = ExternalEntry & { slug: string; filePath: string; visibility: Visibility };

  async function readRow({ slug, filePath, visibility, ...item }: Row): Promise<ContentEntry<T>> {
    const body: unknown = item.body ?? "";
    if (typeof body !== "string") throw new Error(`The body of "${slug}" isn't text`);
    const raw = item.data ?? {};
    assertSafeObject(raw, filePath);
    const data = withoutBadLang(await validateData(options.schema, raw, filePath, slug), filePath);
    const record = data as Rec;
    const lastmod = toIsoDate(item.lastmod) ?? pickDate(record, MOD_KEYS) ?? pickDate(record, PUB_KEYS);
    return createEntry(slug, filePath, data, visibility, body, 1, lastmod);
  }

  /** In the order of the loader. A visitor may have written a row, so one that can't be shown is left out, never an error. */
  async function readRows(items: Iterable<ExternalEntry>, includeDrafts: boolean): Promise<ContentEntry<T>[]> {
    const where = `load() of the collection at ${basePath || "/"}`;
    const listed = Array.from(items, (item): Row => {
      const isText = typeof item?.slug === "string" || typeof item?.slug === "number";
      const slug = isText ? String(item.slug) : "";
      const filePath = typeof item?.filePath === "string" ? item.filePath : `external:${slug}`;
      return { ...item, slug, filePath, visibility: visibilityOfRow(item?.data, filePath) };
    }).filter(({ visibility }) => includeDrafts || !visibility.draft);
    const unusable = listed.filter(({ slug }) => !isRowSlug(slug));
    if (unusable.length) {
      const names = unusable.slice(0, 3).map(({ slug }) => JSON.stringify(slug.slice(0, 60)));
      warnAboutLostRow(
        `${where}: ${unusable.length} rows are left out, because their slugs aren't written like an address: ${names.join(", ")}. ` +
          "Write them with slug.toLowerCase(), without a slash at the ends.",
      );
    }
    const readable = listed.filter(({ slug }) => isRowSlug(slug));
    const refused: string[] = [];
    const read = await mapPool(readable, 64, (row) =>
      readRow(row).catch((error) => void refused.push(error instanceof Error ? error.message : String(error))),
    );
    if (refused.length > 1 && refused.length === readable.length) {
      warnAboutLostRow(
        `All ${refused.length} rows of ${basePath || "/"} were left out: ${refused[0]}. Most likely the \`schema\` is wrong, not the rows.`,
      );
    }
    for (const reason of refused) warnAboutLostRow(`${where}: ${reason}. The row is left out.`);
    const rows = read.flatMap((row) => (row && (includeDrafts || !row.draft) ? row : []));
    return [...Map.groupBy(rows, ({ slug }) => slug)].flatMap(([slug, same]) => {
      // A system for editors can have a draft beside the entry that is out.
      const published = same.filter(({ draft }) => !draft);
      const shown = published.length ? published : same;
      if (shown.length === 1) return shown;
      const problem = `${shown.length} rows have the slug "${slug}", so none of them is shown`;
      warnAboutLostRow(`${where}: ${problem}. Put a unique index on it.`);
      return [];
    });
  }

  /**
   * Reads that one request makes at the same time share a load. Those of two requests don't: the other one may have
   * started before a change that this one has to show, and a loader can read who is asking.
   */
  const loading = new WeakMap<object, Map<string, Promise<Iterable<ExternalEntry>>>>();
  async function loadOnce(slug: string): Promise<Iterable<ExternalEntry>> {
    const owner = getRequestScope() ?? getSharedWork();
    if (!owner) return options.load!(slug);
    const running = loading.getOrInsertComputed(owner, () => new Map());
    return running.getOrInsertComputed(slug, () =>
      Promise.resolve(options.load!(slug)).finally(() => running.delete(slug)),
    );
  }

  async function loadAll(includeDrafts: boolean): Promise<ContentEntry<T>[]> {
    if (!contentDir) return (await readRows(await options.load!(), includeDrafts)).sort(bySlug);
    const entries = await mapPool(listFiles(contentDir).sort(), 64, readLocal);
    const files = new Map<string, string>();
    for (const { slug, url, filePath } of entries) {
      const other = files.get(url);
      if (other)
        throw new Error(
          `Duplicate content slug "${slug}" in "${filePath}" and "${other}": both have the address ${url}`,
        );
      files.set(url, filePath);
    }
    return entries.filter((entry) => includeDrafts || !entry.draft).sort(bySlug);
  }

  return {
    all: (opts) => loadAll(wantDrafts(opts)),

    async get(slug, opts) {
      const includeDrafts = wantDrafts(opts);
      // A visitor asks for a slug in the one form of an address, and a file can have it in another.
      const target = normalizeNfc(trimSlashes(slug));
      if (!contentDir) {
        if (!isRowSlug(target)) return undefined;
        // A loader without a parameter, such as one from cached(), would keep its whole list again for each slug.
        const items = options.load!.length > 0 ? await loadOnce(target) : await options.load!();
        return (await readRows(items, includeDrafts)).find((row) => row.slug === target);
      }
      if (target && isUsableSlug(target) && !options.slug) {
        const files = [".md", ".mdx", "/index.md", "/index.mdx"]
          .map((ending) => target + ending)
          .filter(isSurelyListed);
        // Two files for one name are an error, and reading them all is what reports it.
        const entry = files.length === 1 ? await readLocal(files[0]!) : undefined;
        if (entry?.slug === target) return includeDrafts || !entry.draft ? entry : undefined;
      }
      return (await loadAll(includeDrafts)).find((entry) => normalizeNfc(entry.slug) === target);
    },

    filter: async (pred, opts) => (await loadAll(wantDrafts(opts))).filter(pred),

    async pages(render, opts) {
      const blogLd = isBlogCollection(basePath, options.dir);
      const toPage = (entry: ContentEntry<T>, files?: EntryFiles) => buildCollectionPage(entry, render, blogLd, files);
      const entries = await loadAll(wantDrafts(opts));
      if (contentDir) return entries.map((entry) => toPage(entry, filesOf(entry.filePath)));
      return entries.filter(canBeFile).map((row) => Object.assign(toPage(row), { [ROW_PAGE]: true }));
    },

    async feedItems(map) {
      const out: FeedItem[] = [];
      for (const entry of await loadAll(false)) {
        if (entry.noindex) continue;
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
