import type { Media } from "../images/optimize";
import type { Layout } from "../index";
import type { SocialImage } from "../seo/head";
import type { Mode } from "./internal";

export type FormValues = Record<string, string | string[]>;
export type ActionBrand<I, O> = { readonly "~action"?: { input: I; output: O } };

export type Files = Map<string, Blob>;
export const assetPrefix = "/_bloodjet/";
export const manifestPath = "/.bloodjet";
export const devScript = assetPrefix + "dev.js";
export const errorPages = new Set(["/401", "/403", "/404", "/500"]);
export type RequestLogger = {
  set(context: Record<string, unknown>): void;
  error(err: Error | string, context?: Record<string, unknown>): void;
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

export async function mapPool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>) {
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        await fn(items[i], i);
      }
    }),
  );
}

export type Client = {
  path: string;
  mode: Mode;
  typed?: boolean;
  wantsProps?: boolean;
  exportName?: string;
  ref?: unknown;
  name?: string;
};
export type Route = {
  urls: string[];
  clients: string[];
  personal?: boolean;
  darkHead?: string;
  fontHead?: string;
  inlineCss?: Record<string, string>;
};
export type Manifest = {
  routes: Record<string, Route>;
  assets: Record<string, Media>;
  islands?: Record<string, string[]>;
  middleware?: boolean;
  fwLen?: Record<string, number>;
  telemetry?: string;
  buildId?: string;
  navUrl?: string;
  socialImage?: SocialImage;
  unmeasuredFonts?: [string, string][];
  cssModules?: Record<string, Record<string, string>>;
};
export type NavProvider = typeof import("../render/navigation").NavigationProvider;
export type NavBuild = { buildId: string; navUrl: string; layoutIds: Map<Layout, string>; Provider: NavProvider };
export const NAV_BUILD_TOKEN = "__BLOODJET_BUILD__";
export const NAV_URL_TOKEN = "__BLOODJET_NAV_URL__";
export type OptimizedAsset = { asset: Media; files: Files; key?: string; path: string };
export type CachedPage = {
  signature: string;
  contentSig: string;
  blob: Blob;
  inlineBytes: number;
  refs: Map<string, OptimizedAsset>;
  fwTagsLen?: number;
};
export type RenderCache = {
  images: Map<string, { asset: Media; files: Files }>;
  pages: Map<string, CachedPage>;
};

export type Bundle = { urls: string[]; files: Files; inputs: Set<string>; tailwind?: boolean };

export const mdPagePath = (mdPath: string, trailingSlash: boolean) =>
  mdPath === "/index.md" ? "/" : trailingSlash ? mdPath.slice(0, -3) + "/" : mdPath.slice(0, -3);

const PUBLIC_STATIC_EXT =
  /\.(?:css|m?js|map|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf|zip|gz|wasm|json|xml|webmanifest)$/i;
export const isStaticProtected = (p: string, localPrefix: string) =>
  !p.startsWith(localPrefix) &&
  !p.startsWith(assetPrefix) &&
  (p === "/llms.txt" ||
    p === "/llms-full.txt" ||
    p.endsWith(".md") ||
    p.endsWith(".html") ||
    !PUBLIC_STATIC_EXT.test(p));

export function parseErrorLocation(text: string): { file?: string; line?: number; column?: number } {
  const m = text.match(/(?:at\s+.*?\(?|^\s*)((?:[A-Za-z]:)?[^\s():]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?/m);
  return m ? { file: m[1], line: Number(m[2]), column: m[3] ? Number(m[3]) : undefined } : {};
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
