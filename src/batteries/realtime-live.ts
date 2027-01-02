import { Fragment, h, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";
import { fwPath } from "../core/fw-path";
import { ISLAND_OUTSIDE_PAGE_ERROR, Islands } from "../core/internal";
import { registerBuiltinClient } from "../core/project-state";
import type { Channel, LiveMode } from "./realtime";

const WS_CLIENT = fwPath(import.meta.dir, "./realtime.client.ts");
const SSE_CLIENT = fwPath(import.meta.dir, "./realtime-sse.client.ts");

if (!process.browser) {
  for (const path of [WS_CLIENT, SSE_CLIENT]) {
    registerBuiltinClient("enhance:" + path, { path, mode: "enhance", builtin: "realtime" });
  }
}

export type BaseLiveProps<Params> = {
  channel: Channel<Params, never, unknown>;
  mode?: LiveMode;
  max?: number;
  rewind?: number;
  transport?: "ws" | "sse";
  id?: string;
  class?: string;
  children?: ComponentChildren;
};

export type LiveProps<Params> = [keyof Params] extends [never]
  ? BaseLiveProps<Params> & { params?: Params }
  : BaseLiveProps<Params> & { params: Params };

export function Live<Params>({
  channel,
  params,
  mode = "text",
  max,
  rewind,
  transport = "ws",
  id,
  class: className,
  children,
}: LiveProps<Params>) {
  if ((mode as string) === "update" || (mode as string) === "replace") {
    throw new Error(
      `Unsupported Live mode "${mode}": use mode="text"|"append"|"prepend", or render data in a client component with bloodjet/realtime/client.`,
    );
  }
  const register = useContext(Islands);
  if (!register || register === "nested") {
    throw new Error(ISLAND_OUTSIDE_PAGE_ERROR);
  }
  const topic = channel.topic((params ?? {}) as Params);
  const liveId = id ?? topic;
  const props = JSON.stringify({ u: channel.path, c: topic, m: mode, n: max, w: rewind, l: liveId });
  const client = transport === "sse" ? SSE_CLIENT : WS_CLIENT;
  const { __bjPlace: place } = register as { __bjPlace?: string };
  const [islandId] = register(client, "enhance", undefined, undefined, undefined, undefined, props, undefined, {
    place,
  });
  return h(
    Fragment,
    null,
    h("script", { type: "bj", "data-e": islandId, "data-props": props }),
    h("div", { class: className, "data-live-id": liveId }, children),
  );
}
