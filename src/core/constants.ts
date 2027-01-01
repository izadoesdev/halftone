import type { Media } from "../images/optimize";
import type { Layout } from "../index";
import type { BuiltPage } from "../render/finish-page";
import type { SocialImage } from "../seo/head";
import type { ErrorLook } from "./error-page";
import type { Mode } from "./internal";
import { slash } from "./slashes";

export type FormValues = Record<string, string | string[]>;
export type ActionBrand<I, O> = { readonly "~action"?: { input: I; output: O } };

export type Files = Map<string, Blob>;
export const EMPTY_PARAMS: Record<string, never> = Object.freeze(Object.create(null));
export const assetPrefix = "/_bloodjet/";
export const manifestPath = "/.bloodjet";
/** How long a connection may stay open while nothing arrives and nothing is sent. */
export const IDLE_SECONDS = 60;
export const devScript = assetPrefix + "dev.js";
export const errorPages = new Set(["/401", "/403", "/404", "/500"]);
export type RequestLogger = {
  set(context: Record<string, unknown>): void;
  error(err: Error | string, context?: Record<string, unknown>): void;
  setLevel?(level: "error"): void;
  audit?(info: Record<string, unknown>): void;
  fork?(label: string, fn: () => unknown): Promise<void>;
  getContext(): Record<string, unknown>;
  emit(overrides?: Record<string, unknown>): unknown;
  [key: string]: unknown;
};
const noop = () => {};
export const noLog: RequestLogger = Object.freeze({
  set: noop,
  error: noop,
  audit: noop,
  fork: async (_: string, fn: () => unknown) => {
    await fn();
  },
  getContext: () => ({}),
  emit: () => null,
});
export const errorOutputs = new Set(["/401.html", "/403.html", "/404.html", "/500.html"]);

const isPublicFile = (key: string) =>
  key.startsWith("/") &&
  !key.includes("\\") &&
  key
    .slice(1)
    .split("/")
    .every((segment, i) => segment && (segment[0] !== "." || (i === 0 && segment === ".well-known")));

/** The only list of files visitors may fetch. The build writes it into the manifest; servers never look in dist/ for more. */
export const listPublicFiles = (files: Files): string[] => [...files.keys()].filter(isPublicFile).sort();

export async function readBuiltManifest(file: Blob | undefined): Promise<Manifest & { publicFiles: string[] }> {
  let manifest: Manifest | undefined;
  try {
    manifest = file && (JSON.parse(await file.text()) as Manifest);
  } catch {}
  const publicFiles = manifest?.publicFiles;
  if (!manifest || !publicFiles) throw new Error('dist/ has no readable file list. Run "bloodjet build" again.');
  return { ...manifest, publicFiles };
}

/** The results in the order of `items`. */
export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>) {
  const results = new Array<R>(items.length);
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        results[i] = await fn(items[i], i);
      }
    }),
  );
  return results;
}

export type ClientDep = {
  key: string;
  path: string;
  exportName: string;
  /** The island starts without it, see `latePart` in core/props. */
  late?: boolean;
};
/** May this client component's code arrive after the island it is passed to? */
export type IsLatePart = (islandPath: string, partPath: string, partExport: string) => boolean;

export type Client = {
  path: string;
  mode: Mode;
  typed?: boolean;
  deps?: ClientDep[];
  wantsProps?: boolean;
  exportName?: string;
  ref?: unknown;
  name?: string;
};
export type CspHashes = {
  script?: string[];
  style?: string[];
};
export type Route = {
  urls: string[];
  clients: string[];
  personal?: boolean;
  /** For a page with a `personal()` part: the picture for link previews that the build gave it, because serving it makes its head again. */
  socialImage?: SocialImage;
  darkHead?: string;
  darkScript?: string;
  fontHead?: string;
  fontCss?: string;
  /** Names the font CSS for soft navigation, and is its file where a policy may stop inline styles. */
  fontUrl?: string;
  inlineCss?: Record<string, string>;
};
export type Manifest = {
  routes: Record<string, Route>;
  assets: Record<string, Media>;
  islands?: Record<string, string[]>;
  /** By entry script, then island index: the files a "visible" island loads when it mounts, biggest first. */
  lazy?: Record<string, LazyFiles>;
  /** By client component key: the files that hold it when an island receives it as JSX. */
  partFiles?: Record<string, string[]>;
  /** By island key: the client components its own code already contains, which therefore never arrive later. */
  ownParts?: Record<string, string[]>;
  middleware?: boolean;
  /** Names the pages that middleware may refuse. The build left them out of `llms.txt` and every other list. */
  guarded?: string;
  cspHashes?: Record<string, CspHashes>;
  /** For the error pages the server makes itself, like the one after a form that no page took. */
  errorLook?: ErrorLook;
  hashedAssets?: string[];
  publicFiles?: string[];
  /** The HTML files from public/. The build did not render them, so soft navigation loads them in full. */
  publicHtml?: string[];
  telemetry?: string;
  buildId?: string;
  /** Changes with the files of the build and with those the server makes pages from. Only set when the site has shared pages. */
  version?: string;
  navUrl?: string;
  /** For what every process that serves this build has to sign alike. Only set when something needs it. */
  buildKey?: string;
  socialImage?: SocialImage;
  unmeasuredFonts?: [string, string][];
  cssModules?: Record<string, Record<string, string>>;
};
export type NavProvider = typeof import("../render/navigation").NavigationProvider;
export type NavBuild = { buildId: string; navUrl: string; layoutIds: Map<Layout, string>; Provider: NavProvider };
export const NAV_BUILD_TOKEN = "__BLOODJET_BUILD__";
export const NAV_URL_TOKEN = "__BLOODJET_NAV_URL__";
export type OptimizedAsset = { asset: Media; files: Files; key?: string; path: string; src?: string };
export type CachedPage = {
  signature: string;
  contentSig: string;
  page: BuiltPage;
  inlineBytes: number;
  refs: Map<string, OptimizedAsset>;
  cspHashes?: CspHashes;
  /** An address on it names no file yet, so the next build has to look again. */
  hasUnresolved?: boolean;
};
export type RenderCache = {
  images: Map<string, { asset: Media; files: Files }>;
  pages: Map<string, CachedPage>;
};

export type LazyFiles = Record<string, string[]>;
export type Bundle = {
  urls: string[];
  files: Files;
  inputs: Set<string>;
  tailwind?: boolean;
  modules?: import("../build/dev-modules").DevModules;
  lazy?: Record<string, LazyFiles>;
  parts?: Record<string, string[]>;
};

export const mdPagePath = (mdPath: string, trailingSlash: boolean) =>
  mdPath === "/index.md" ? "/" : trailingSlash ? mdPath.slice(0, -3) + "/" : mdPath.slice(0, -3);

export function parseErrorLocation(text: string): { file?: string; line?: number; column?: number } {
  for (const part of text.split(/[\r\n]+|\bat\s/)) {
    const [, file, line, column] =
      /^(?:[^()]*\s\()?((?:[A-Za-z]:)?[^():]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?/.exec(part.trim()) ?? [];
    if (file) return { file: slash(file.trim()), line: Number(line), column: column ? Number(column) : undefined };
  }
  return {};
}

export function formatServerTiming(events: { kind: string; key: string; outcome: string; reason: string }[]): string {
  let hits = 0;
  let stales = 0;
  let misses = 0;
  let bypasses = 0;
  let notes = "";
  for (const event of events) {
    if (event.outcome === "hit" || event.outcome === "coalesced") hits++;
    else if (event.outcome === "stale") stales++;
    else if (event.outcome === "miss") misses++;
    else if (event.outcome === "bypass") bypasses++;
    if (notes.length < 96 && event.kind !== "invalidate") {
      notes += ` ${event.key}:${event.outcome}(${event.reason})`;
    }
  }
  const desc = `${hits}h ${stales}s ${misses}m ${bypasses}b${notes}`.replace(/"/g, "'");
  return `bj-cache;desc="${desc}"`;
}

/** For code of a page that is made once for all visitors and asks for something of one of them. */
export const noVisitorOn = (route: string, what: string): Error =>
  new Error(
    `${route} is the same for everybody (revalidate), so it can't use ${what}. A personal() part can use it, or remove revalidate.`,
  );

/** What an import of a file with islands ends in when it means the file itself, not what stands for it on the server. */
export const RAW_MODULE = "?__bj_raw";
const RAW_MODULE_RE = /(\.[jt]sx)\?__bj_raw(?:&[^\s:"')]*)?/g;

/** Names files as the site's author does, so that an editor can open them from an error. */
export const showOwnFiles = (text: string): string =>
  text.includes(RAW_MODULE) ? text.replace(RAW_MODULE_RE, "$1") : text;

/**
 * On the function of middleware of our own: which pages it may refuse. It stays off copies such as `{ ...ours, handle }` and
 * `Object.assign(theirs, ours)`, because what somebody else wrote may refuse anybody.
 */
export const MIDDLEWARE_GUARDS = Symbol.for("bloodjet.middlewareGuards");
/** On a `match` of our own that knows every form of an address by itself. */
export const KNOWS_ALL_FORMS = Symbol.for("bloodjet.knowsAllForms");
/** For middleware that doesn't decide who sees a page. Its answers are private, and its pages are in all lists. */
export const GUARDS_NOTHING = { guards: undefined, prefixes: [] };

export const setMark = <T extends object>(target: T, mark: symbol, value: unknown): T =>
  Object.defineProperty(target, mark, { value });
