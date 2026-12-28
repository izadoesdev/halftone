import { apply, refreshEl } from "./realtime-dom.client";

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
  handlers: JoinHandlers<any>[];
  lastId?: string;
  rewind?: number;
};

type MountProps = {
  u: string;
  c: string;
  m: string;
  n?: number;
  w?: number;
  l: string;
};

function compareIds(a: string, b: string): number {
  const [aEpoch, aSeq] = a.split("-");
  const [bEpoch, bSeq] = b.split("-");
  return +aEpoch - +bEpoch || +aSeq - +bSeq;
}

function emit(sub: Subscription, key: keyof JoinHandlers, arg1?: any, arg2?: any) {
  for (const handler of sub.handlers) {
    (handler[key] as any)?.(arg1, arg2);
  }
}

const now = () => performance.now();

/** Connect to Bloodjet realtime with replay, rewind, jittered reconnect, status, and sleep probe. */
export function connect(url = "/_bloodjet/rt", opts?: ConnectOptions): RealtimeClient {
  const fixedHeartbeat = opts?.heartbeatMs;
  const maxDelay = opts?.maxDelayMs ?? 30_000;
  const onStatus = opts?.onStatus;
  const subscriptions: Record<string, Subscription> = Object.create(null);
  const queue: string[] = [];
  const globalObj: any = globalThis;

  let heartbeatMs = fixedHeartbeat ?? 25_000;
  let socket: WebSocket | undefined;
  let closed = false;
  let attempts = 0;
  let lastSeen = now();
  let heartbeatTimer: any;
  let pongTimer: any;
  let reconnectTimer: any;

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
  const clearTimers = () => {
    clearTimeout(heartbeatTimer);
    clearTimeout(pongTimer);
    clearTimeout(reconnectTimer);
    heartbeatTimer = 0;
    pongTimer = 0;
    reconnectTimer = 0;
  };
  const armHeartbeat = () => {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = setInterval(probe, heartbeatMs);
  };
  const probe = () => {
    if (closed) return;
    if (!socket || socket.readyState > 1) {
      attempts = 0;
      open();
    } else if (isOpen() && !pongTimer) {
      socket.send("p");
      pongTimer = setTimeout(() => socket?.close(), 3_000);
    }
  };

  function open() {
    if (closed) return;
    clearTimeout(reconnectTimer);
    if (!attempts) onStatus?.("connecting");

    const wsUrl = globalObj.location ? new URL(url, globalObj.location).href.replace(/^http/, "ws") : url;
    const current = (socket = new WebSocket(wsUrl));

    current.onopen = () => {
      attempts = 0;
      lastSeen = now();
      onStatus?.("open");
      for (const channel in subscriptions) {
        sendJoin(channel, subscriptions[channel]);
      }
      while (queue.length && isOpen()) {
        current.send(queue.shift()!);
      }
      armHeartbeat();
    };

    current.onmessage = ({ data }) => {
      lastSeen = now();
      if (data === "q") {
        clearTimeout(pongTimer);
        pongTimer = 0;
        return;
      }

      let message: any;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }

      if (message.t === "hi") {
        if (message.hb > 0 && !fixedHeartbeat) {
          heartbeatMs = message.hb;
          armHeartbeat();
        }
        return;
      }

      const sub = subscriptions[message.c];
      if (!sub) return;

      if (message.t === "m") {
        if (message.id) {
          if (sub.lastId && compareIds(message.id, sub.lastId) <= 0) return;
          sub.lastId = message.id;
        }
        emit(sub, "onMessage", message.d, message.id);
      } else if (message.t === "ok") {
        if (message.r) {
          sub.lastId = message.id;
          emit(sub, "onResync");
        } else if (message.id && (!sub.lastId || compareIds(message.id, sub.lastId) > 0)) {
          sub.lastId = message.id;
        }
      } else if (message.t === "rv") {
        delete subscriptions[message.c];
        emit(sub, "onRevoked");
      } else if (message.t === "e") {
        emit(sub, "onError", message.code);
      }
    };

    current.onclose = ({ code }) => {
      clearTimers();
      if (closed || socket !== current) return;
      if (code >= 4000 && code < 4100) {
        closed = true;
        onStatus?.("closed");
        for (const channel in subscriptions) {
          emit(subscriptions[channel], "onRevoked");
        }
        return;
      }
      onStatus?.("reconnecting");
      const delay = Math.random() * Math.min(maxDelay, 500 << Math.min(attempts++, 6));
      reconnectTimer = setTimeout(open, delay);
    };
  }

  const onVisible = () => {
    if (!document.hidden) probe();
  };
  const onPageHide = () => client.close();
  const bindListeners = (active: boolean) => {
    const method = (active ? "add" : "remove") + "EventListener";
    globalObj.document?.[method]("visibilitychange", onVisible);
    globalObj[method]?.("online", probe);
    globalObj[method]?.("pagehide", onPageHide);
  };

  bindListeners(true);
  open();

  const client: RealtimeClient = {
    join(channel, handlers) {
      let sub = subscriptions[channel];
      if (!sub) {
        sub = subscriptions[channel] = { handlers: [], rewind: handlers.rewind };
        sendJoin(channel, sub);
      }
      sub.handlers.push(handlers);
      return {
        send(data) {
          const frame = JSON.stringify({ t: "m", c: channel, d: data });
          if (isOpen() && now() - lastSeen <= heartbeatMs * 2) {
            socket!.send(frame);
          } else {
            if (queue.length < 64) queue.push(frame);
            if (isOpen()) socket!.close();
          }
        },
        leave() {
          sub.handlers = sub.handlers.filter((item) => item !== handlers);
          if (!sub.handlers.length) {
            delete subscriptions[channel];
            sendJson({ t: "l", c: channel });
          }
        },
      };
    },
    close() {
      closed = true;
      clearTimers();
      onStatus?.("closed");
      bindListeners(false);
      socket?.close();
    },
  };

  return client;
}

const sharedClients: Record<string, RealtimeClient> = {};

/** Auto-mounted by <Live> via Bloodjet enhance(). */
export default function mount(el: HTMLElement, { u, c, m, n, w, l }: MountProps) {
  const client = (sharedClients[u] ??= connect(u));
  const handle = client.join(c, {
    rewind: w,
    onMessage: (data) => apply(el, m, n, data),
    onResync: refreshEl(el, l),
  });
  return () => handle.leave();
}
