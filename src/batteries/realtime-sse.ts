export type AllowedOrigins = "*" | readonly string[] | ((origin: string, req: Request) => boolean);

export type SSEStream = {
  send(data: unknown): void;
  send(event: string, data: unknown, id?: string): void;
  comment(text: string): void;
  close(): void;
  readonly signal: AbortSignal;
  readonly lastEventId: string | null;
};

export type SSEOptions = {
  heartbeatMs?: number | false;
  retryMs?: number;
  backpressureLimit?: number;
  headers?: HeadersInit;
  onError?: (err: unknown) => void;
};

const ENCODER = new TextEncoder();

function formatLines(text: string, prefix: string): string {
  const normalized = text.replace(/\r\n?|\0/g, "\n");
  return (
    normalized
      .split("\n")
      .map((line) => prefix + line + "\n")
      .join("") + "\n"
  );
}

/** Validate Origin and Sec-Fetch-Site against CSWSH (RFC 6455 §10.2, OWASP). */
export function isAllowedOrigin(req: Request, allowed?: AllowedOrigins, requireOrigin = false): boolean {
  if (allowed === "*") return true;

  const rawOrigin = req.headers.get("origin");
  if (rawOrigin === null) {
    if (requireOrigin) return false;
    const fetchSite = req.headers.get("sec-fetch-site");
    return !fetchSite || /^(?:same-origin|none)$/i.test(fetchSite);
  }

  const trimmed = rawOrigin.trim();
  const parsedOrigin = trimmed && !/^null$/i.test(trimmed) ? URL.parse(trimmed) : null;
  if (!parsedOrigin || !/^https?:$/.test(parsedOrigin.protocol)) return false;

  if (typeof allowed === "function") return Boolean(allowed(trimmed, req));

  const requestUrl = URL.parse(req.url);
  if (requestUrl && /^(?:https|wss):$/.test(requestUrl.protocol) && parsedOrigin.protocol !== "https:") {
    return false;
  }

  if (Array.isArray(allowed)) {
    return allowed.some((entry) => entry === "*" || URL.parse(entry)?.origin === parsedOrigin.origin);
  }

  const expectedHost = (req.headers.get("host")?.trim() || requestUrl?.host || "").toLowerCase();
  return parsedOrigin.host.toLowerCase() === expectedHost;
}

/** Hardened Server-Sent Events Response with proxy flush, heartbeats, and backpressure guard. */
export function sse(req: Request, handler: (stream: SSEStream) => void | Promise<void>, opts?: SSEOptions): Response {
  const heartbeatMs = opts?.heartbeatMs === false ? 0 : (opts?.heartbeatMs ?? 15_000);
  const reqSignal = req.signal;
  const lastEventId = req.headers.get("last-event-id");
  const abortController = new AbortController();

  let heartbeatTimer: Timer | undefined;
  let closed = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;

  const stop = (closeStream: boolean) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    reqSignal.removeEventListener("abort", onAbort);
    abortController.abort();
    if (closeStream) {
      try {
        controller?.close();
      } catch {
        // Stream controller may already be closed when client aborts.
      }
    }
    controller = undefined;
  };

  const onAbort = () => stop(true);

  const enqueue = (frame: string) => {
    if (closed || !controller) return;
    if (controller.desiredSize !== null && controller.desiredSize <= 0) {
      stop(true);
      return;
    }
    try {
      controller.enqueue(ENCODER.encode(frame));
    } catch {
      stop(true);
    }
  };

  const body = new ReadableStream<Uint8Array>(
    {
      start(ctrl) {
        controller = ctrl;
        if (reqSignal.aborted) {
          stop(true);
          return;
        }
        reqSignal.addEventListener("abort", onAbort, { once: true });

        const retryPrefix = opts?.retryMs !== undefined ? `retry: ${Math.floor(opts.retryMs)}\n` : "";
        enqueue(`${retryPrefix}: ok\n\n`);
        if (heartbeatMs > 0) {
          heartbeatTimer = setInterval(() => enqueue(": ka\n\n"), heartbeatMs);
        }

        const streamApi: SSEStream = {
          send(eventOrData: unknown, maybeData?: unknown, id?: string) {
            const eventName = arguments.length === 1 ? "" : String(eventOrData).replace(/[\r\n\0]+/g, "");
            const payload = arguments.length === 1 ? eventOrData : maybeData;
            const serialized =
              typeof payload === "string" ? payload : payload === undefined ? "" : JSON.stringify(payload);
            const idLine = id !== undefined ? `id: ${id.replace(/[\r\n\0]+/g, "")}\n` : "";
            const eventLine = eventName ? `event: ${eventName}\n` : "";
            enqueue(idLine + eventLine + formatLines(serialized, "data: "));
          },
          comment(text: string) {
            enqueue(formatLines(text, ": "));
          },
          close: () => stop(true),
          signal: abortController.signal,
          lastEventId,
        };

        void Promise.resolve()
          .then(() => handler(streamApi))
          .catch((error) => opts?.onError?.(error))
          .finally(() => stop(true));
      },
      cancel: () => stop(false),
    },
    new ByteLengthQueuingStrategy({ highWaterMark: opts?.backpressureLimit ?? 262_144 }),
  );

  const headers = new Headers(opts?.headers);
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  headers.set("Cache-Control", "no-cache, no-store, no-transform");
  headers.set("X-Accel-Buffering", "no");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(body, { status: 200, headers });
}
