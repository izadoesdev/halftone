/** @jsxImportSource preact */
import { Component, createContext, type ComponentChildren } from "preact";

export type Mode = "load" | "visible" | "idle" | "enhance";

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

/** @internal One registry per document, including concurrent server renders. */
export const Islands = /* @__PURE__ */ createContext<
  ((path: string, mode: Mode) => [number, [string, number]]) | null
>(null);

type Start = {
  (load: () => ComponentChildren | Promise<ComponentChildren>, error: ComponentChildren, context: object): number;
  streams: boolean;
};

/** @internal Collects slow parts of the document being rendered. */
export const Deferred = /* @__PURE__ */ createContext<Start | null>(null);
