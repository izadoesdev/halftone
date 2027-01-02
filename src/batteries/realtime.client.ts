import {
  fitsLive,
  isFromBefore,
  keepForOneVisitor,
  liveAddress,
  loadAfterRevoke,
  visitorChanged,
} from "../client/visitor";
import { documentMark } from "../core/document-mark";
import { compareIds, type LiveProps, showText } from "./realtime-text.client";

export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "closed";

export type JoinHandlers<Out = unknown> = {
  rewind?: number;
  onMessage?: (data: Out, id?: string) => void;
  onResync?: () => void;
  onRevoked?: () => void;
  onError?: (code: string) => void;
};

export type ChannelHandle<In = unknown> = {
  send(data: In): void;
  leave(): void;
};

export type RealtimeClient = {
  join<Out = unknown, In = unknown>(channel: string, handlers: JoinHandlers<Out>): ChannelHandle<In>;
  close(): void;
};

export type ConnectOptions = {
  heartbeatMs?: number;
  maxDelayMs?: number;
  onStatus?: (status: ConnectionStatus) => void;
};

type Subscription = {
  handlers: JoinHandlers<never>[];
  lastId?: string;
  rewind?: number;
  /** How often in a row the server couldn't say whether this visitor may join. */
  failures?: number;
};

type ServerFrame = {
  t?: string;
  hb?: number;
  /** For whom the server let this connection in, unless everybody may come. */
  v?: string;
  c?: string;
  id?: string;
  d?: unknown;
  r?: number;
  code?: string;
};

function emit(
  sub: Subscription,
  key: "onMessage" | "onResync" | "onRevoked" | "onError",
  arg1?: unknown,
  arg2?: unknown,
) {
  for (const handler of sub.handlers) {
    try {
      (handler[key] as ((a?: unknown, b?: unknown) => void) | undefined)?.(arg1, arg2);
    } catch (error) {
      // What one part of the page can't read must not keep it from the others.
      reportError(error);
    }
  }
}

let hasExplained = false;
/** Only in dev, and once. */
function explainNotSent({ handlers }: Subscription) {
  if (hasExplained || handlers.some((handler) => handler.onError)) return;
  hasExplained = true;
  console.warn(
    '[bloodjet/realtime] A message was not sent, because the connection wasn\'t open, or because the channel doesn\'t let whoever wrote it in. Send your first message when `onStatus` of connect() says "open", and pass `onError` to join() to hear "not_sent" yourself.',
  );
}

function fail(sub: Subscription, code?: string) {
  emit(sub, "onError", code);
  if (process.env.BLOODJET_DEV === "true" && code === "not_sent") explainNotSent(sub);
}

export function connect(url = "/_bloodjet/rt", opts?: ConnectOptions): RealtimeClient {
  const fixedHeartbeat = opts?.heartbeatMs;
  const maxDelay = opts?.maxDelayMs ?? 30_000;
  const onStatus = opts?.onStatus;
  const subscriptions: Record<string, Subscription> = Object.create(null);
  let isGreeted = false;

  let heartbeatMs = fixedHeartbeat ?? 25_000;
  let socket: WebSocket | undefined;
  let closed = false;
  let attempts = 0;
  let lastSeen = Date.now();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let pongTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const isOpen = () => socket?.readyState === 1;
  const sendJson = (frame: unknown) => {
    if (isOpen()) socket!.send(JSON.stringify(frame));
  };
  const sendJoin = (channel: string, sub: Subscription) => {
    sendJson({
      t: "j",
      c: channel,
      s: sub.lastId,
      w: sub.lastId ? undefined : sub.rewind,
    });
  };
  /** Longer after each failure, so that a server with trouble gets fewer questions, and not all of them at once. */
  const randomWait = (failures: number) => Math.random() * Math.min(maxDelay, 500 << Math.min(failures, 6));
  const clearTimers = () => {
    clearTimeout(heartbeatTimer);
    clearTimeout(pongTimer);
    clearTimeout(reconnectTimer);
    pongTimer = 0;
  };
  const armHeartbeat = () => {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = setInterval(probe, heartbeatMs);
  };
  const probe = () => {
    const { readyState } = socket!;
    if (readyState > 1) {
      attempts = 0;
      // Nobody listens to the end of the old connection any more once there is a new one.
      if (readyState === 2) onStatus?.("reconnecting");
      open();
    } else if (readyState && !pongTimer) {
      socket!.send("p");
      pongTimer = setTimeout(() => socket?.close(), 3_000);
    }
  };

  function open() {
    if (closed) return;
    clearTimers();
    isGreeted = false;
    if (!attempts) onStatus?.("connecting");

    const askedFor = documentMark();
    const { href } = new URL(liveAddress(url), globalThis.location?.href);
    const current = (socket = new WebSocket(href.replace(/^http/, "ws")));

    current.onopen = () => {
      attempts = 0;
      lastSeen = Date.now();
      for (const channel in subscriptions) {
        sendJoin(channel, subscriptions[channel]!);
      }
      armHeartbeat();
    };

    current.onmessage = ({ data }) => {
      lastSeen = Date.now();
      if (data === "q") {
        clearTimeout(pongTimer);
        pongTimer = 0;
        return;
      }

      let message: ServerFrame;
      try {
        message = JSON.parse(data as string) as ServerFrame;
      } catch {
        // Ignore non-JSON frames from intermediaries.
        return;
      }

      if (message.t === "hi") {
        if (message.hb! > 0 && !fixedHeartbeat) {
          heartbeatMs = message.hb!;
          armHeartbeat();
        }
        if (isFromBefore(askedFor, message.v)) {
          current.close();
          return open();
        }
        if (!fitsLive(message.v)) return end();
        isGreeted = true;
        onStatus?.("open");
        return;
      }

      // Too many messages at once: the server doesn't say of which channel.
      if (message.t === "e" && !message.c)
        for (const channel in subscriptions) emit(subscriptions[channel]!, "onError", message.code);
      const sub = subscriptions[message.c!];
      if (!sub) return;

      if (message.t === "m") {
        // It is for whoever was here. The next connection says whether they still are, and brings what was missed.
        if (visitorChanged()) return current.close();
        if (message.id) {
          if (sub.lastId && compareIds(message.id, sub.lastId) <= 0) return;
          sub.lastId = message.id;
        }
        emit(sub, "onMessage", message.d, message.id);
      } else if (message.t === "ok") {
        sub.failures = 0;
        if (message.r) {
          sub.lastId = message.id;
          setTimeout(emit, message.r, sub, "onResync");
        } else if (message.id && (!sub.lastId || compareIds(message.id, sub.lastId) > 0)) {
          sub.lastId = message.id;
        }
      } else if (message.t === "rv") {
        delete subscriptions[message.c!];
        emit(sub, "onRevoked");
      } else if (message.t === "e") {
        // Unless a new connection has asked already.
        if (message.code === "join_failed")
          setTimeout(
            () => socket === current && subscriptions[message.c!] === sub && sendJoin(message.c!, sub),
            randomWait((sub.failures = (sub.failures ?? 0) + 1)),
          );
        fail(sub, message.code);
      }
    };

    current.onclose = ({ code }) => {
      if (socket !== current) return;
      clearTimers();
      if (closed) return;
      if (code >= 4000 && code < 4100) {
        end();
        for (const channel in subscriptions) {
          emit(subscriptions[channel]!, "onRevoked");
        }
        return loadAfterRevoke();
      }
      if (code === 4102) return fitsLive("") || end();
      onStatus?.("reconnecting");
      reconnectTimer = setTimeout(open, randomWait(attempts++));
    };
  }

  const watching = new AbortController();
  const listen = (type: string, fn: () => void) => globalThis.addEventListener?.(type, fn, watching);
  listen("visibilitychange", () => document.hidden || probe());
  listen("online", probe);
  // Back can show this page again as it was left. It is visible then, which opens a new connection.
  listen("pagehide", () => socket?.close());
  // `connect()` also runs outside of a browser.
  if (globalThis.document) keepForOneVisitor();
  open();

  function end() {
    closed = true;
    watching.abort();
    clearTimers();
    onStatus?.("closed");
    socket?.close();
  }

  const client: RealtimeClient = {
    join(channel, handlers) {
      let sub = subscriptions[channel];
      if (!sub) {
        sub = subscriptions[channel] = { handlers: [], rewind: handlers.rewind };
        sendJoin(channel, sub);
      }
      const entry = handlers as JoinHandlers<never>;
      sub.handlers.push(entry);
      return {
        send(data) {
          const frame = JSON.stringify({ t: "m", c: channel, d: data });
          const isLost = Date.now() - lastSeen > heartbeatMs * 2;
          if (isOpen() && isGreeted && !isLost && !visitorChanged()) return socket!.send(frame);
          fail(sub, "not_sent");
          if (isLost) socket?.close();
        },
        leave() {
          sub.handlers = sub.handlers.filter((item) => item !== entry);
          if (!sub.handlers.length) {
            delete subscriptions[channel];
            sendJson({ t: "l", c: channel });
          }
        },
      };
    },
    close: end,
  };

  return client;
}

const sharedClients: Record<string, RealtimeClient> = {};

export default function mount(el: HTMLElement, props: LiveProps) {
  // One that was closed for good never opens again, and the next page that comes in here may be let in.
  const onStatus = (status: ConnectionStatus) => status === "closed" && delete sharedClients[props.u];
  const client = (sharedClients[props.u] ??= connect(props.u, { onStatus }));
  const handle = client.join(props.c, { rewind: props.w, onRevoked: loadAfterRevoke, ...showText(el, props) });
  return () => handle.leave();
}
