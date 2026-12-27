/** @jsxImportSource preact */
import { Component, createContext, type ComponentChildren } from "preact";
import type { Context } from "./index";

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
) => [number | string, [string, number]];
export const registeredClients = /* @__PURE__ */ new Map<
  string,
  { path: string; mode: Mode; suffix?: string; exportName?: string; ref?: unknown; name?: string }
>();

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
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  return g ? g.redact(text) : text;
}

/** @internal Tracks islands/enhancements registered at module import time for import-graph discovery. */
export const islandRegistry = /* @__PURE__ */ new Map<
  string,
  { path: string; mode: Mode; ref?: unknown; name?: string; suffix?: string }[]
>();

/** @internal Maps a live Page to its originating route/layout/boundary source files for island discovery. */
export const pageSources = /* @__PURE__ */ new WeakMap<object, readonly string[]>();
