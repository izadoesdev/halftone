import type { Writable } from "node:stream";
import type { VNode } from "preact";
import { renderServer } from "./ssr";

const REACT_TRANSITIONAL = Symbol.for("react.transitional.element");
const PREACT_VNODE = Symbol.for("pv");

function assertCompatibleVNode(vnode: unknown) {
  if (
    vnode &&
    typeof vnode === "object" &&
    (vnode as { $$typeof?: unknown }).$$typeof === REACT_TRANSITIONAL &&
    (vnode as { constructor?: unknown }).constructor !== PREACT_VNODE
  ) {
    throw new Error(
      "Received a native React element in Bloodjet's server renderer. Import or render it inside a Bloodjet " +
        "route/endpoint after Bloodjet starts so React imports use Bloodjet's compatibility layer, or run native " +
        "React rendering in an isolated subprocess.",
    );
  }
}

export function renderToString<P>(vnode: VNode<P>, context?: object): string {
  assertCompatibleVNode(vnode);
  const out = renderServer(vnode, context);
  if (typeof out !== "string") {
    throw new Error("renderToString cannot render async components synchronously; use renderToReadableStream.");
  }
  return out;
}

export const renderToStaticMarkup = renderToString;

export function renderToPipeableStream<P>(
  vnode: VNode<P>,
  options?: { onShellReady?: () => void; onAllReady?: () => void; onError?: (err: unknown) => void },
) {
  assertCompatibleVNode(vnode);
  let aborted = false;
  let htmlPromise: Promise<string>;
  try {
    htmlPromise = Promise.resolve(renderServer(vnode));
  } catch (err) {
    options?.onError?.(err);
    htmlPromise = Promise.reject(err);
  }
  void htmlPromise.then(
    () => {
      if (aborted) return;
      options?.onShellReady?.();
      options?.onAllReady?.();
    },
    (err) => {
      if (!aborted) options?.onError?.(err);
    },
  );
  return {
    abort() {
      aborted = true;
    },
    pipe<T extends Writable>(dest: T): T {
      void htmlPromise.then(
        (html) => {
          if (!aborted) dest.end(html);
        },
        (err) => dest.destroy(err instanceof Error ? err : new Error(String(err))),
      );
      return dest;
    },
  };
}

export async function renderToReadableStream<P>(
  vnode: VNode<P>,
  options?: { onError?: (err: unknown) => void },
): Promise<ReadableStream<Uint8Array> & { allReady: Promise<void> }> {
  assertCompatibleVNode(vnode);
  let html: string;
  try {
    html = await renderServer(vnode);
  } catch (err) {
    options?.onError?.(err);
    throw err;
  }
  const bytes = new TextEncoder().encode(html);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }) as ReadableStream<Uint8Array> & { allReady: Promise<void> };
  stream.allReady = Promise.resolve();
  return stream;
}

export default {
  renderToString,
  renderToStaticMarkup,
  renderToPipeableStream,
  renderToReadableStream,
};
