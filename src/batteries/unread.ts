import { processMemory } from "../core/body-memory";
import { logError } from "../core/log-error";
import { scheduleDetached } from "../core/request-scope";
import { textBytes } from "../core/sized-cache";

/** Somebody that something was sent to, as an event stream or over a WebSocket. */
export interface Reader {
  /** Who it is, so that nobody can make others go with many connections that are each a little behind. */
  holder: unknown;
  isStream: boolean;
  unreadBytes(): number;
  /** Ends the connection and lets go of what is unread. */
  giveUp(): void;
}

/** The history of a channel and all event streams that wait for this message have the same one, so its text is there once. */
export type Message = { d: string; waiting?: number };
export const MESSAGE_ID = /^\d{1,20}-\d{1,20}$/;

/** A quarter of the memory. A limit for each reader alone isn't enough: thousands of them can stay below it. */
const MAX_UNREAD_BYTES = processMemory() / 4;
/** Before that, also what somebody reads at once is still on its way out. */
const COUNT_AFTER_MS = 100;
/** What a message takes in a queue besides its text. */
export const MESSAGE_OVERHEAD = 128;

export const readers = new Set<Reader>();
/** What event streams have waiting. */
let queuedBytes = 0;
/** What WebSockets had unread at the last count, and all that was sent to them since. Bun has a copy for each of them. */
let sentBytes = 0;
let isCounting = false;

const isTooMuch = (limit: number) => queuedBytes + sentBytes > limit;

function countSoon(): void {
  if (isCounting || !isTooMuch(MAX_UNREAD_BYTES)) return;
  isCounting = true;
  scheduleDetached(countUnread, COUNT_AFTER_MS).unref?.();
}

export function noteSent(bytes: number): void {
  sentBytes += bytes;
  countSoon();
}

export function noteQueued(bytes: number): void {
  queuedBytes += bytes;
  countSoon();
}

export function hold(message: Message): void {
  noteQueued(MESSAGE_OVERHEAD + (message.waiting ? 0 : textBytes(message.d)));
  message.waiting = (message.waiting ?? 0) + 1;
}

/**
 * What somebody missed goes out in one step. More of it than they may leave unread would end the connection, and again each
 * time they come back. One that is larger by itself still goes out.
 */
export function newestThatFit<T>(messages: T[], room: number, sizeOf: (message: T) => number): T[] {
  const isOver = (message: T) => (room -= sizeOf(message)) <= 0;
  return messages.slice(Math.min(messages.findLastIndex(isOver) + 1, messages.length - 1));
}

export function letGo(message: Message): void {
  message.waiting!--;
  noteQueued(-MESSAGE_OVERHEAD - (message.waiting ? 0 : textBytes(message.d)));
}

/**
 * Whoever has the most unread on all connections together loses the one that is the furthest behind, until half of the limit
 * is free. They come back and get what they missed.
 */
function countUnread(): void {
  isCounting = false;
  const behind = [...readers].map((reader) => ({ reader, bytes: reader.unreadBytes() })).filter(({ bytes }) => bytes);
  sentBytes = behind.reduce((sum, { reader, bytes }) => sum + (reader.isStream ? 0 : bytes), 0);
  // Most of what was sent since the last count can have been read meanwhile.
  if (!isTooMuch(MAX_UNREAD_BYTES)) return;
  // What the holder still has when those that are further behind are gone. The largest of all is always the next to go.
  const ranked = [...Map.groupBy(behind, ({ reader }) => reader.holder).values()].flatMap((own) => {
    let left = 0;
    return own.sort((a, b) => a.bytes - b.bytes).map((entry) => ({ ...entry, left: (left += entry.bytes) }));
  });
  for (const { reader, bytes } of ranked.sort((a, b) => b.left - a.left)) {
    if (!isTooMuch(MAX_UNREAD_BYTES / 2)) return;
    if (!reader.isStream) sentBytes -= bytes;
    try {
      reader.giveUp();
    } catch (error) {
      // The others that are behind still have to go.
      logError(error, "[bloodjet/realtime] close failed");
    }
  }
}
