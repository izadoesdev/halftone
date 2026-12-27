import type { VNode } from "preact";
import { renderToString as rawRenderToString, renderToStringAsync } from "preact-render-to-string";
import { renderToPipeableStream as rawRenderToPipeableStream } from "preact-render-to-string/stream-node";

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

export function renderToString(vnode: VNode<any>, context?: object) {
  assertCompatibleVNode(vnode);
  return rawRenderToString(vnode, context);
}

export const renderToStaticMarkup = renderToString;

export function renderToPipeableStream(vnode: VNode<any>, options?: Parameters<typeof rawRenderToPipeableStream>[1]) {
  assertCompatibleVNode(vnode);
  return rawRenderToPipeableStream(vnode, options ?? {});
}

export async function renderToReadableStream(
  vnode: VNode<any>,
  options?: { onError?: (err: unknown) => void },
): Promise<ReadableStream<Uint8Array> & { allReady: Promise<void> }> {
  assertCompatibleVNode(vnode);
  let html: string;
  try {
    html = await renderToStringAsync(vnode);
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
