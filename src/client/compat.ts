import { type Component, options, type VNode } from "preact";
import compat, { Suspense as PreactSuspense } from "preact/compat";
import { keepEarlyInput, type Start } from "./early-input";
import { repeatEarlyInput } from "./early-replay";

// What browser code gets when it imports "react" or "preact/compat". Code that uses `Suspense` brings the step below with
// it, and all other code nothing.
// @ts-expect-error The types of this module are one object. TypeScript refuses to pass on its names, and the bundler does it.
export * from "preact/compat";

type Waiting = { then?: unknown } | undefined;
/** `__e` is what Preact calls after an error in a render, and `__z` the comment before the server's HTML of a part. */
type PreactSteps = {
  __e?: (error: Waiting, element: Element, ...rest: unknown[]) => void;
  diffed?: (element: Element) => void;
};
type Element = VNode & { __c?: Component & { __z?: Node } };

let isKeeping = false;

/**
 * A part made with `lazy()` shows the server's HTML until its code is there. What a visitor does in it meanwhile is kept
 * as for an island, and repeated once the part runs.
 */
function keepInputOfParts<T>(value: T): T {
  if (isKeeping) return value;
  isKeeping = true;
  keepEarlyInput();
  const steps = options as PreactSteps;
  const { __e: onError, diffed } = steps;
  const startOf = ({ __c: component }: Element) => {
    const node = component?.__z as Start | undefined;
    // "$s!" starts a fallback. The visitor sees the part only later, so nothing done here is meant for it.
    return node?.nodeType === 8 && node.data === "$s" ? node : undefined;
  };
  let waiting: Element | undefined;
  steps.__e = (error, element, ...rest) => {
    if (error?.then) {
      waiting = element;
      const start = startOf(element);
      if (start) start._bjReplay ??= [];
    }
    onError?.(error, element, ...rest);
  };
  steps.diffed = (element) => {
    diffed?.(element);
    // Preact ends a render that has to wait here too.
    if (element === waiting) return void (waiting = undefined);
    const start = startOf(element);
    // Not in the middle of a render.
    if (start?._bjReplay) queueMicrotask(() => repeatEarlyInput(start));
  };
  return value;
}

export const Suspense = /* @__PURE__ */ keepInputOfParts(PreactSuspense);
export default /* @__PURE__ */ keepInputOfParts(compat);
