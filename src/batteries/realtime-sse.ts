import { fromElsewhere, runAsArrived } from "../core/elsewhere";
import { intervalDetached } from "../core/request-scope";
import { hold, letGo, type Message, MESSAGE_OVERHEAD, newestThatFit, noteQueued, type Reader, readers } from "./unread";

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
/**
 * Bun keeps a buffer as large as the most it was given at once for as long as the stream is open. It only finds out that
 * somebody doesn't read when it gets to send, so it gets one piece in each turn of the event loop.
 */
const MAX_PIECE_BYTES = 4 * 1024;
const NOTHING = new Uint8Array();
/** Why the signal of a stream aborted, when somebody didn't read it or left. */
export const GIVEN_UP = "given up";

const idLineOf = ({ id }: LiveMessage) => `id: ${id}\n`;

function formatLines(text: string, prefix: string): string {
  const normalized = text.replace(/\r\n?|\0/g, "\n");
  return (
    normalized
      .split("\n")
      .map((line) => prefix + line + "\n")
      .join("") + "\n"
  );
}

export function sse(req: Request, handler: (stream: SSEStream) => void | Promise<void>, opts?: SSEOptions): Response {
  return openStream(req, handler, opts);
}

/** Of `bloodjet/realtime`, where many streams wait for the same message. */
export type LiveStream = SSEStream & {
  sendMessage(message: LiveMessage): void;
  /** The most that can be sent now without giving up on this reader. */
  newestThatFit<T extends LiveMessage>(messages: T[]): T[];
};
type LiveMessage = Message & { id: string };

/** `holder` is who all of their connections are counted for. */
export function openStream(
  req: Request,
  handler: (stream: LiveStream) => void | Promise<void>,
  opts?: SSEOptions,
  holder: unknown = req,
): Response {
  const heartbeatMs = opts?.heartbeatMs === false ? 0 : (opts?.heartbeatMs ?? 15_000);
  const reqSignal = req.signal;
  const lastEventId = req.headers.get("last-event-id");
  const backpressureLimit = opts?.backpressureLimit ?? 262_144;
  const abortController = new AbortController();

  let heartbeatTimer: Timer | undefined;
  let closed = false;
  /** Each becomes a frame when it goes out. */
  let queue: { head: string; message: Message; prefix: string }[] = [];
  /** All of the text, also what others have too. */
  let queuedBytes = 0;
  let rest: Uint8Array<ArrayBuffer> = NOTHING;
  let wake = () => {};

  /** What is in the queue still goes out. */
  const isElsewhere = Boolean(fromElsewhere.getStore());
  const stop = (reason?: typeof GIVEN_UP) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    reqSignal.removeEventListener("abort", discard);
    runAsArrived(isElsewhere, () => abortController.abort(reason));
    wake();
  };

  /** For who left or doesn't read. */
  const discard = () => {
    for (const { message } of queue) letGo(message);
    queue = [];
    queuedBytes = 0;
    keepRest(NOTHING);
    readers.delete(reader);
    stop(GIVEN_UP);
  };
  const unreadBytes = () => queuedBytes + rest.byteLength;
  const reader: Reader = { holder, isStream: true, unreadBytes, giveUp: discard };

  const keepRest = (bytes: typeof rest) => {
    noteQueued(bytes.byteLength - rest.byteLength);
    rest = bytes;
  };

  const queuedSize = ({ head, message }: Pick<(typeof queue)[number], "head" | "message">) =>
    head.length + message.d.length + MESSAGE_OVERHEAD;

  const enqueue = (message: Message, prefix = "data: ", head = "") => {
    if (closed) return;
    if (unreadBytes() >= backpressureLimit) return discard();
    const entry = { head, message, prefix };
    queue.push(entry);
    queuedBytes += queuedSize(entry);
    hold(message);
    wake();
  };

  const takePiece = () => {
    const next = !rest.byteLength && queue.shift();
    if (next) {
      queuedBytes -= queuedSize(next);
      letGo(next.message);
      keepRest(ENCODER.encode(next.head + formatLines(next.message.d, next.prefix)));
    }
    const piece = rest.subarray(0, MAX_PIECE_BYTES);
    // An empty part of it would keep the whole frame in memory.
    keepRest(rest.byteLength > MAX_PIECE_BYTES ? rest.subarray(MAX_PIECE_BYTES) : NOTHING);
    return piece;
  };

  const body = new ReadableStream<Uint8Array>(
    {
      start() {
        if (reqSignal.aborted) return stop();
        reqSignal.addEventListener("abort", discard, { once: true });
        readers.add(reader);

        const retryPrefix = opts?.retryMs !== undefined ? `retry: ${Math.floor(opts.retryMs)}\n` : "";
        enqueue({ d: "ok" }, ": ", retryPrefix);
        if (heartbeatMs > 0) {
          heartbeatTimer = intervalDetached(() => enqueue({ d: "ka" }, ": "), heartbeatMs);
        }

        const streamApi: LiveStream = {
          sendMessage: (message) => enqueue(message, "data: ", idLineOf(message)),
          newestThatFit: (messages) =>
            newestThatFit(messages, backpressureLimit - unreadBytes(), (message) =>
              queuedSize({ head: idLineOf(message), message }),
            ),
          send(eventOrData: unknown, maybeData?: unknown, id?: string) {
            const eventName = arguments.length === 1 ? "" : String(eventOrData).replace(/[\r\n\0]+/g, "");
            const payload = arguments.length === 1 ? eventOrData : maybeData;
            const serialized = typeof payload === "string" ? payload : (JSON.stringify(payload) ?? "");
            const idLine = id !== undefined ? `id: ${id.replace(/[\r\n\0]+/g, "")}\n` : "";
            const eventLine = eventName ? `event: ${eventName}\n` : "";
            enqueue({ d: serialized }, "data: ", idLine + eventLine);
          },
          comment(text: string) {
            enqueue({ d: text }, ": ");
          },
          close: () => stop(),
          signal: abortController.signal,
          lastEventId,
        };

        void Promise.try(handler, streamApi)
          .catch((error) => opts?.onError?.(error))
          .finally(() => stop());
      },
      async pull(controller) {
        if (unreadBytes()) await new Promise((resolve) => setImmediate(resolve));
        else if (!closed) await new Promise<void>((resolve) => (wake = resolve));
        const piece = takePiece();
        if (piece.byteLength) controller.enqueue(piece);
        if (!closed || unreadBytes()) return;
        readers.delete(reader);
        controller.close();
      },
      cancel() {
        wake = () => {};
        discard();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 1 }),
  );

  const headers = new Headers(opts?.headers);
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  headers.set("Cache-Control", "no-cache, no-store, no-transform");
  headers.set("X-Accel-Buffering", "no");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(body, { status: 200, headers });
}
