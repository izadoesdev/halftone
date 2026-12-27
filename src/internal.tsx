/** @jsxImportSource preact */
import { Component, createContext, type ComponentChildren } from "preact";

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

export type IslandRegister = (path: string, mode: Mode, typed?: boolean, ref?: unknown, name?: string, suffix?: string) => [number, [string, number]];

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
