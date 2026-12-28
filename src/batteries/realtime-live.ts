import { Fragment, h, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";
import { ISLAND_OUTSIDE_PAGE_ERROR, Islands } from "../core/internal";
import { registerBuiltinClient } from "../core/project-state";
import type { Channel, LiveAction } from "./realtime";

const WS_CLIENT = import.meta.dir + "/realtime.client.ts";
const SSE_CLIENT = import.meta.dir + "/realtime-sse.client.ts";

if (!process.browser) {
  for (const path of [WS_CLIENT, SSE_CLIENT]) {
    registerBuiltinClient("enhance:" + path, { path, mode: "enhance", builtin: "realtime" });
  }
}

type BaseLiveProps<Params> = {
  channel: Channel<Params, never, unknown>;
  mode?: LiveAction | "text";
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

/** Server-rendered live fragment (<1.5 KB compressed in browser, 0 B client code written by you). */
export function Live<Params>({
  channel,
  params,
  mode = "update",
  max,
  rewind,
  transport = "ws",
  id,
  class: className,
  children,
}: LiveProps<Params>) {
  const register = useContext(Islands);
  if (!register || register === "nested") {
    throw new Error(ISLAND_OUTSIDE_PAGE_ERROR);
  }
  const topic = channel.topic((params ?? {}) as Params);
  const [islandId] = register(transport === "sse" ? SSE_CLIENT : WS_CLIENT, "enhance");
  const liveId = id ?? topic;
  const props = { u: channel.path, c: topic, m: mode, n: max, w: rewind, l: liveId };
  return h(
    Fragment,
    null,
    h("template", { "data-e": islandId, "data-props": JSON.stringify(props) }),
    h("div", { class: className, "data-live-id": liveId }, children),
  );
}
