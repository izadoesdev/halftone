import type * as preact from "preact";
import { Fragment, type JSX as PreactJSX } from "preact";

export { Fragment };

export declare function jsx(
  type: string,
  props: preact.HTMLAttributes & preact.SVGAttributes & Record<string, unknown> & { children?: preact.ComponentChild },
  key?: string,
): preact.VNode<unknown>;
export declare function jsx<P>(
  type: preact.ComponentType<P>,
  props: preact.Attributes & P & { children?: preact.ComponentChild },
  key?: string,
): preact.VNode<unknown>;

export declare function jsxs(
  type: string,
  props: preact.HTMLAttributes &
    preact.SVGAttributes &
    Record<string, unknown> & { children?: preact.ComponentChild[] },
  key?: string,
): preact.VNode<unknown>;
export declare function jsxs<P>(
  type: preact.ComponentType<P>,
  props: preact.Attributes & P & { children?: preact.ComponentChild[] },
  key?: string,
): preact.VNode<unknown>;

export declare function jsxDEV(
  type: string,
  props: preact.HTMLAttributes &
    preact.SVGAttributes &
    Record<string, unknown> & { children?: preact.ComponentChildren },
  key?: string,
): preact.VNode<unknown>;
export declare function jsxDEV<P>(
  type: preact.ComponentType<P>,
  props: preact.Attributes & P & { children?: preact.ComponentChildren },
  key?: string,
): preact.VNode<unknown>;

export declare function jsxTemplate(template: string[], ...expressions: unknown[]): preact.VNode<unknown>;
export declare function jsxAttr(name: string, value: unknown): string | null;
export declare function jsxEscape<T>(
  value: T,
): string | null | preact.VNode<unknown> | Array<string | null | preact.VNode<unknown>>;

export namespace JSX {
  export type LibraryManagedAttributes<Component, Props> = PreactJSX.LibraryManagedAttributes<Component, Props>;
  export type IntrinsicAttributes = PreactJSX.IntrinsicAttributes;
  export type ElementType<P = never> = [P] extends [never] ? PreactJSX.ElementType : PreactJSX.ElementType<P>;
  export type Element = PreactJSX.Element;
  export type ElementClass = PreactJSX.ElementClass;
  export type ElementAttributesProperty = PreactJSX.ElementAttributesProperty;
  export type ElementChildrenAttribute = PreactJSX.ElementChildrenAttribute;
  export interface IntrinsicElements
    extends Omit<PreactJSX.IntrinsicElements, "a" | "area" | "img" | "input" | "select"> {
    a: preact.LooseAnchorHTMLAttributes<HTMLAnchorElement>;
    area: preact.LooseAreaHTMLAttributes<HTMLAreaElement>;
    img: preact.LooseImgHTMLAttributes<HTMLImageElement>;
    input: Omit<preact.LooseInputHTMLAttributes<HTMLInputElement>, "type"> & {
      type?: preact.Signalish<preact.HTMLInputTypeAttribute | (string & {}) | undefined>;
    };
    select: preact.LooseSelectHTMLAttributes<HTMLSelectElement>;
  }
}
