import { h, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";
import { Islands } from "../internal";
import type { Channel, LiveAction } from "./realtime";

const WS_CLIENT = import.meta.dir + "/realtime.client.ts";
const SSE_CLIENT = import.meta.dir + "/realtime-sse.client.ts";

export type LiveProps<Params> = {
  channel: Channel<Params, any, any>;
  params: Params;
  mode?: LiveAction | "text";
  max?: number;
  rewind?: number;
  transport?: "ws" | "sse";
  id?: string;
  class?: string;
  children?: ComponentChildren;
};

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
    throw new Error("An island must be rendered inside a page, outside other islands");
  }
  const topic = channel.topic(params);
  const [islandId] = register(transport === "sse" ? SSE_CLIENT : WS_CLIENT, "enhance");
  const liveId = id ?? topic;
  const props = { u: channel.path, c: topic, m: mode, n: max, w: rewind, l: liveId };
  return h(
    "div",
    {
      class: className,
      "data-island": islandId,
      "data-live-id": liveId,
      "data-props": JSON.stringify(props),
    },
    children,
  );
}
