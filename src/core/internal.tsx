/** @jsxImportSource preact */
import { Component, createContext, Fragment, h, type ComponentChildren, type VNode } from "preact";
import { useContext } from "preact/hooks";
import type { Context, Metadata, Page } from "../index";
import type { ClientDep } from "./constants";

export const staticPageMeta = (meta: Page["meta"]): Metadata | undefined =>
  typeof meta === "function" ? undefined : meta;

export type Mode = "load" | "visible" | "idle" | "only" | `media:${string}` | "enhance";
export type DeferError = ComponentChildren | ((error: Error) => ComponentChildren);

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

/** On raw HTML where the code of the site or our own wrote it. No JSON and no other data of a request has a symbol as a key. */
export const RAW_HTML = Symbol.for("bloodjet.rawHtml");

/** An element that is HTML already. `h` takes any props, also those a site got as JSON, so the strings carry the mark. */
export function readyHtml(strings: readonly string[], values?: unknown[], key?: string): VNode {
  const tpl: string[] & { [RAW_HTML]?: true } = [...strings];
  tpl[RAW_HTML] = true;
  return h(Fragment, { key, tpl, exprs: values } as Record<string, unknown>);
}

export const isReadyHtml = (tpl: unknown): tpl is readonly string[] => Array.isArray(tpl) && RAW_HTML in tpl;

/** A comment that the browser script acts on. */
export const commentMark = (text: string, key?: string): VNode =>
  readyHtml([`<!--${text.replaceAll(">", "&gt;")}-->`], undefined, key);

/** Comes right before the marker of an island with parts that may arrive later, and lists their keys. */
export const LATE_PARTS_MARK = "$l:";

export type IslandExtra = {
  exportName?: string;
  deps?: ClientDep[];
  /** Outlet depth and author key, used to recognise the island across soft navigations. */
  place?: string;
  key?: unknown;
  /** The layouts whose content is in the props of the island. */
  outlets?: number[];
};

export type IslandRegister = (
  path: string,
  mode: Mode,
  typed?: boolean,
  ref?: unknown,
  name?: string,
  suffix?: string,
  propsJson?: string,
  asyncScope?: string,
  extra?: IslandExtra,
) => [number | string, [string, number], number, string];
export const ISLAND_OUTSIDE_PAGE_ERROR = "An island must be rendered inside a page";

export const Islands = /* @__PURE__ */ createContext<IslandRegister | "nested" | null>(null);

/**
 * Scope of an island on a site with soft navigation: `<place>_<component>_<key>-<count>`. The part between the first `_`
 * and the last `-` says which component it is, so the browser can recognise a layout island on the next page. The place
 * keeps ids of a layout that stays from colliding with ids of the page that replaces its content.
 */
export function navigableScope(counts: Map<string, number>, place: string, component: string, key?: unknown): string {
  const identity = `${place}_${component}_${key == null ? "" : Bun.hash(String(key)).toString(36)}`;
  const count = counts.get(identity) ?? 0;
  counts.set(identity, count + 1);
  return `${identity}-${count}`;
}

/**
 * Where a part of the page goes that arrives later, and what shows until then. `lateSlotStart` is its HTML.
 *
 * The part can be the visitor's own, so an answer that sends one names the place with `unguessable()`, anew each time:
 * HTML of a writer in the same page can't have a place of that name. The box itself has the name, since a tag that a
 * writer left open can put another element next to anything we write.
 */
export function LateSlot({ id, children }: { id: string; children?: ComponentChildren }) {
  return (
    <div data-bj-late={id} style="display:contents">
      {children}
    </div>
  );
}

export const lateSlotStart = (id: string) => `<div data-bj-late="${id}" style="display:contents">`;

// The browser acts on the marks below, so page content must not be able to write one. Each is a comment or a script,
// which every HTML sanitizer drops, while many keep an id or a data attribute on any other element. Browser code looks
// for the script, never for the attribute alone. The type keeps the script from running, also under a strict CSP.

let heldOutlets: number[] | undefined;
/** Runs `encode`, which turns the props of an island into text, and says of which layouts the content is in them. */
export function outletsHeldBy<T>(encode: () => T): [T, number[]] {
  const outer = heldOutlets;
  const held: number[] = (heldOutlets = []);
  try {
    return [encode(), held];
  } finally {
    heldOutlets = outer;
  }
}

/** Content a layout wraps. Its islands get a place of their own, so they never shift the numbering of layout islands. */
export function OutletContent({ depth, children }: { depth: number; children?: ComponentChildren }) {
  // `depth` is how many layouts are around the content, and the first of them has the number 0.
  heldOutlets?.push(depth - 1);
  const register = useContext(Islands);
  if (typeof register !== "function") return children;
  const placed = Object.assign(((...args) => register(...args)) as IslandRegister, register, { __bjPlace: `${depth}` });
  return <Islands.Provider value={placed}>{children}</Islands.Provider>;
}

type Start = {
  (
    load: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>,
    error: DeferError | undefined,
    context: object,
  ): string;
  streams: boolean;
};

export const Deferred = /* @__PURE__ */ createContext<Start | null>(null);

export const PERSONAL_OUTSIDE_PAGE_ERROR =
  "A personal part goes straight into a page. It can't be in an island, a fallback, a <Defer> that arrives later or another personal part.";

/** A `personal()` of the site, by its name in `projectState()`. */
export type PersonalPart = {
  load: (props: never, context: Context & { signal: AbortSignal }) => ComponentChildren | Promise<ComponentChildren>;
  error?: DeferError;
};

/** Notes that the part `name` goes here, and gives the text of the comment that marks its place. */
type PersonalStart = (name: string, props: object) => string;

export const PersonalCtx = /* @__PURE__ */ createContext<PersonalStart | null>(null);

export type SecretGuard = {
  find(s: string): string | undefined;
  values(): readonly string[];
};
export const secretGuard = (): SecretGuard | undefined =>
  (globalThis as Record<symbol, SecretGuard | undefined>)[Symbol.for("bloodjet.secrets")];

/** More than an error of a site holds. What goes on for longer may never end. */
const MOST_PARTS = 20_000;

/** Whether a secret is anywhere in a value, so that no text a page makes of it shows one. If part of it can't be read, it may be. */
function mayHoldSecret(value: unknown, guard: SecretGuard): boolean {
  // Grows while it is read.
  const all = new Set([value]);
  try {
    for (const one of all) {
      if (guard.find(asText(one)) !== undefined) return true;
      for (const part of partsOf(one)) if (all.add(part).size > MOST_PARTS) return true;
    }
    return false;
  } catch {
    return true;
  }
}

const isBuiltIn = (code: () => unknown) => Function.prototype.toString.call(code).includes("[native code]");

/** The names of what a value has itself and from its classes, such as a getter. Not of methods, nor of what every value has. */
function* namesOf(object: object): Generator<string | symbol> {
  yield* Reflect.ownKeys(object);
  for (let from = object; (from = Object.getPrototypeOf(from)) && from !== Object.prototype; ) {
    for (const [name, { get, value }] of Object.entries(Object.getOwnPropertyDescriptors(from)))
      if (get ? !isBuiltIn(get) : typeof value !== "function") yield name;
  }
}

/** What is in a value, and what JSON.stringify() and Bun.inspect() make of it where that is something else. */
function* partsOf(value: unknown): Generator<unknown> {
  if (Object(value) !== value || ArrayBuffer.isView(value)) return;
  const object = value as { toJSON?: unknown; message?: unknown };
  for (const key of namesOf(object)) yield* [key, Reflect.get(object, key)];
  if (typeof object.toJSON === "function") yield object.toJSON();
  if (object instanceof Map || object instanceof Set || object instanceof Headers) yield* object;
  const isError = object instanceof Error;
  // The message of a DOMException is no property of its own.
  if (isError) yield object.message;
  const isData = isError || Array.isArray(object) || [Object.prototype, null].includes(Object.getPrototypeOf(object));
  if (!isData || Bun.inspect.custom in object) yield Bun.inspect(object);
}

/** Not every value can become text, such as an object without a prototype. */
function asText(value: unknown): string {
  try {
    return ArrayBuffer.isView(value) ? new TextDecoder().decode(value) : String(value);
  } catch {
    return "";
  }
}

/** What a page may show of an error. Its text, or that of a cause, can hold a secret that the site declared. */
export function withoutSecret(error: unknown): unknown {
  const guard = secretGuard();
  return guard && mayHoldSecret(error, guard) ? new Error("Internal Server Error") : error;
}

/** The same as an `Error`, for everything on a page that takes one. */
export function errorForView(thrown: unknown): Error {
  const error = withoutSecret(thrown);
  return error instanceof Error ? error : new Error(asText(error));
}

/** Marks a page that was made from a row of data. The page of a route or of Site.pages keeps its address before it. */
export const ROW_PAGE = Symbol.for("bloodjet.rowPage");

export const pageSources = /* @__PURE__ */ new WeakMap<object, readonly string[]>();

const SCRIPT_ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

export function escapeJsonForScript(json: string): string {
  return json.replace(/[<>&\u2028\u2029]/g, (ch) => SCRIPT_ESCAPES[ch]);
}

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

/** `leadsTo` is the address of a redirect, or "" to load this page again in full. */
export type LatePart = { html: string; assets: () => string; leadsTo?: string };
export const noAssets = () => "";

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

/** What ends each part of an answer, see `PARTS_HEADER`. */
export const partEnd = (mark: string) => `<!--${mark}-->`;

/** Names something that arrives later, so that nobody can write that name into the page beforehand. */
export const unguessable = () => Bun.randomUUIDv7().slice(-12);

export function propsTag(bagId: string, propsBag: string[]): string {
  if (propsBag.length === 0) return "";
  const safeJson = escapeSingleAttr("[" + propsBag.join(",") + "]");
  return `<script type="bj" data-bj-p="${bagId}" data-props='${safeJson}'></script>`;
}
