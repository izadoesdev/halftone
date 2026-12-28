/** @jsxImportSource preact */
import { Component, createContext, type ComponentChildren } from "preact";
import type { Context } from "../index";

export type Mode = "load" | "visible" | "idle" | "only" | `media:${string}` | "enhance";
export type DeferError = ComponentChildren | ((error: Error) => ComponentChildren);

/** @internal Give a separately rendered subtree its own useId prefix without adding DOM nodes. */
export class IdScope extends Component<{
  prefix?: string;
  mask?: [string, number];
  children: ComponentChildren;
}> {
  __m?: [string, number];
  render() {
    this.__m ??= this.props.mask ?? [this.props.prefix!, 0];
    return this.props.children;
  }
}

export type IslandRegister = (
  path: string,
  mode: Mode,
  typed?: boolean,
  ref?: unknown,
  name?: string,
  suffix?: string,
  propsJson?: string,
  asyncScope?: string,
) => [number | string, [string, number], number, string];
export const registeredClients = /* @__PURE__ */ new Map<
  string,
  {
    path: string;
    mode: Mode;
    suffix?: string;
    exportName?: string;
    wantsProps?: boolean;
    ref?: unknown;
    name?: string;
    owner?: string;
    builtin?: string;
  }
>();

export const ISLAND_OUTSIDE_PAGE_ERROR = "An island must be rendered inside a page";

/** @internal One registry per document, including concurrent server renders. */
export const Islands = /* @__PURE__ */ createContext<IslandRegister | "nested" | null>(null);

type Start = {
  (
    load: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>,
    error: DeferError | undefined,
    context: object,
  ): number;
  streams: boolean;
};

/** @internal Collects slow parts of the document being rendered. */
export const Deferred = /* @__PURE__ */ createContext<Start | null>(null);

export type PersonalLoad = (
  request: Request,
  context: Context,
  signal: AbortSignal,
) => ComponentChildren | Promise<ComponentChildren>;

export type PersonalSlot = {
  id: number;
  load: PersonalLoad;
  error: DeferError | undefined;
  context: object;
  hasFallback: boolean;
  marker: string;
};

type PersonalStart = (
  load: PersonalLoad,
  error: DeferError | undefined,
  context: object,
  hasFallback: boolean,
) => [number, string];

/** @internal Collects per-visitor personal holes that never enter shared caches or static output. */
export const PersonalCtx = /* @__PURE__ */ createContext<PersonalStart | null>(null);

export type SecretGuard = {
  find(s: string): string | undefined;
  redact(s: string): string;
  values(): readonly string[];
};
export const secretGuard = (): SecretGuard | undefined =>
  (globalThis as Record<symbol, SecretGuard | undefined>)[Symbol.for("bloodjet.secrets")];
export function redactError(error: unknown): string {
  const g = secretGuard();
  const t = (error instanceof Error ? (error.stack ?? error.message) : String(error)).replace(
    /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]*:)[^\s/]+@/gi,
    "$1***@",
  );
  return g ? g.redact(t) : t;
}

/** @internal Tracks islands/enhancements registered at module import time for import-graph discovery. */
export const islandRegistry = /* @__PURE__ */ new Map<
  string,
  { path: string; mode: Mode; ref?: unknown; name?: string; suffix?: string }[]
>();

/** @internal Maps a live Page to its originating route/layout/boundary source files for island discovery. */
export const pageSources = /* @__PURE__ */ new WeakMap<object, readonly string[]>();

const SCRIPT_ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

/** Escape serialized JSON so it cannot break out of an HTML <script> tag. */
export function escapeJsonForScript(json: string): string {
  return json.replace(/[<>&\u2028\u2029]/g, (ch) => SCRIPT_ESCAPES[ch]);
}

/** Reorder a props bag and its island marker indices into exact HTML document order after async rendering. */
export function reorderPropsBag(html: string, bagId: string, propsBag: string[]): string {
  if (propsBag.length <= 1) return html;
  const ordered: string[] = [];
  const nextHtml = html.replace(/<!--\$i:(\d+):(\d+):([^:>]*):([^>]*)-->/g, (full, id, idx, scope, bag) => {
    if (bag !== bagId) return full;
    const nextIdx = ordered.push(propsBag[Number(idx)]) - 1;
    return `<!--$i:${id}:${nextIdx}:${scope}:${bag}-->`;
  });
  if (ordered.length !== propsBag.length) return html;
  propsBag.length = 0;
  propsBag.push(...ordered);
  return nextHtml;
}

const SINGLE_ATTR_RE = /[&'<]/;

/** Escape JSON for a single-quoted HTML attribute value (only &, ' and < need escaping). */
export function escapeSingleAttr(text: string): string {
  if (!text.length || !SINGLE_ATTR_RE.test(text)) return text;
  let out = "";
  let last = 0;
  let i = 0;
  for (; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const rep = code === 38 ? "&amp;" : code === 39 ? "&#39;" : code === 60 ? "&lt;" : "";
    if (!rep) continue;
    if (i !== last) out += text.slice(last, i);
    out += rep;
    last = i + 1;
  }
  return last !== i ? out + text.slice(last, i) : out;
}

/** A streamed part; `assets()` runs when it is written, so it returns only what no earlier part already sent. */
export type LatePart = { html: string; assets: () => string };
export const noAssets = () => "";

/** Format late island CSS/JS/preload tags discovered after <head> was emitted (Defer or Personal). */
export function formatLateAssets(urls: readonly string[], entryUrls: ReadonlySet<string>, nonce?: string): string {
  if (urls.length === 0) return "";
  const na = nonce ? ` nonce="${nonce}"` : "";
  let out = "";
  for (const url of urls) {
    if (url.endsWith(".css")) {
      out += `<link rel="stylesheet" href="${url}">`;
    } else if (entryUrls.has(url)) {
      // Without async, the browser would hold it until the slowest part of the page has arrived.
      out += `<script${na} type="module" async fetchpriority="low" src="${url}"></script>`;
    } else {
      out += `<link rel="modulepreload" fetchpriority="low" href="${url}">`;
    }
  }
  return out;
}

/** Serialize one shared JSON props bag as single-quoted data-props='...' for a document or streamed chunk. */
export function propsTag(bagId: string, propsBag: string[]): string {
  if (propsBag.length === 0) return "";
  const safeJson = escapeSingleAttr("[" + propsBag.join(",") + "]");
  return `<template data-bj-p="${bagId}" data-props='${safeJson}'></template>`;
}
