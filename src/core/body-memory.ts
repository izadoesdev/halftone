import { totalmem } from "node:os";
import { IDLE_SECONDS } from "./constants";
import { formatBytes } from "./http-utils";
import { writeWarn } from "./terminal";

/** Enough for one form of 10 MB at a time, on a server however small. */
const LEAST_MEMORY = 48 * 1024 * 1024;
/** What costs no more than this may take the last eighth too, so a crowd with large files never keeps a small form out. */
export const SMALL_COST = 1024 * 1024;
/**
 * For all places of one request together. Then the visitor gets a 503. After `IDLE_SECONDS` Bun would cut the request off
 * without an answer, and also one that only waits for this one.
 */
const LONGEST_WAIT_SECONDS = 0.8 * IDLE_SECONDS;

export interface HeldBody {
  /** Whether the visitor keeps others waiting. Not while it is the visitor who waits, nor once all of the body is there. */
  isTooSlow(): boolean;
  /** Ends the request with a 503. */
  giveUp(): void;
  /** For how many milliseconds it has waited so far. What the visitor needs to send it doesn't count. */
  waited?: number;
}

interface Waiting {
  body: HeldBody;
  bytes: number;
  letIn(hasRoom: boolean): void;
}

/**
 * What the bodies of all requests may cost together. A limit for each body doesn't keep a small server alive, because 200
 * visitors at once may each send one that is allowed.
 *
 * A body gets a place for all that it will cost, or it waits in line. What a request leaves behind is free only once the
 * garbage collector ran: Bun starts it by the memory of the whole machine, not by what a container may use.
 */
class BodyMemory {
  private readonly places = new Map<HeldBody, number>();
  private readonly line = new Set<Waiting>();
  /** What places cost now. */
  heldBytes = 0;
  /** What requests that are over have left behind. */
  private garbage = 0;
  private watch: Timer | undefined = undefined;
  private refused = 0;
  private loggedAt = Number.NEGATIVE_INFINITY;
  largestLimit = 0;

  constructor(readonly maxBytes: number) {}

  /** The most that a single body may cost. */
  get largestPlace(): number {
    return Math.floor((this.maxBytes * 7) / 8);
  }

  /** Undefined when there is room at once, which is so nearly always. False when the wait was too long. */
  takePlace(body: HeldBody, bytes: number): Promise<boolean> | undefined {
    if (!this.isBlocked(bytes) && this.makeRoom(bytes)) {
      this.hold(body, bytes);
      return undefined;
    }
    this.watch ??= setInterval(() => this.moveOn(), 1000);
    const { waited = 0 } = body;
    const startedAt = performance.now();
    return new Promise((resolve) => {
      const waiting: Waiting = {
        body,
        bytes,
        letIn: (hasRoom) => {
          clearTimeout(timer);
          body.waited = waited + performance.now() - startedAt;
          this.line.delete(waiting);
          if (hasRoom) this.hold(body, bytes);
          else this.logRefused();
          resolve(hasRoom);
        },
      };
      // It gets a place for the first half in its last moment, and has no time left for the second.
      const left = Math.max(0, LONGEST_WAIT_SECONDS * 1000 - waited);
      const timer = setTimeout(waiting.letIn, left, false);
      this.line.add(waiting);
    });
  }

  /** For one that can't wait. */
  hold(body: HeldBody, bytes: number): void {
    this.places.set(body, (this.places.get(body) ?? 0) + bytes);
    this.heldBytes += bytes;
  }

  release(body: HeldBody): void {
    for (const waiting of this.line) if (waiting.body === body) waiting.letIn(false);
    this.shrink(body, 0);
    this.places.delete(body);
  }

  /** Leaves a body no more than this of its place. */
  shrink(body: HeldBody, bytes: number): void {
    const freed = (this.places.get(body) ?? 0) - bytes;
    if (freed <= 0) return;
    this.places.set(body, bytes);
    this.heldBytes -= freed;
    // Bun collects small things in time by itself, and doing it here would slow down every form.
    if (freed > SMALL_COST) this.garbage += freed;
    // Not before the code that has just used it is really over.
    if (this.line.size) setImmediate(() => this.letNextIn());
  }

  /** Who is large waits behind others who are large, or a crowd of smaller ones would keep the largest out for ever. */
  private isBlocked(bytes: number): boolean {
    return bytes > SMALL_COST && this.line.size > 0;
  }

  private makeRoom(bytes: number): boolean {
    const room = (bytes > SMALL_COST ? this.largestPlace : this.maxBytes) - this.heldBytes - bytes;
    if (room < 0) return false;
    if (room < this.garbage) {
      Bun.gc(true);
      this.garbage = 0;
    }
    return true;
  }

  private letNextIn(): void {
    let isBlocked = false;
    for (const waiting of this.line) {
      if (isBlocked && waiting.bytes > SMALL_COST) continue;
      if (this.makeRoom(waiting.bytes)) waiting.letIn(true);
      else isBlocked = true;
    }
  }

  /**
   * Somebody who stalls, or sends a byte a second, can't keep a place that others need. The largest go first, and a small
   * one only makes room for other small ones, so a slow phone gets its form through next to a crowd with large files.
   */
  private moveOn(): void {
    if (!this.line.size) {
      clearInterval(this.watch);
      this.watch = undefined;
      return;
    }
    const slow = [...this.places].filter(([body]) => body.isTooSlow()).sort(([, a], [, b]) => b - a);
    for (const [body, held] of slow) {
      const isSmall = held <= SMALL_COST;
      let needed = 0;
      for (const { bytes } of this.line) if (!isSmall || bytes <= SMALL_COST) needed += bytes;
      if (!needed || this.heldBytes + needed <= (isSmall ? this.maxBytes : this.largestPlace)) continue;
      this.release(body);
      body.giveUp();
      this.logRefused();
    }
  }

  /** At most once a minute, or an attack would fill the disk with it. */
  private logRefused(): void {
    this.refused++;
    if (performance.now() - this.loggedAt < 60_000) return;
    writeWarn(
      `[bloodjet] Answered 503 to ${this.refused} of those who are sending something: all of it together may take ${formatBytes(this.maxBytes)} of memory, and nothing got free in time.`,
    );
    this.refused = 0;
    this.loggedAt = performance.now();
  }

  /** For what is set in the code of a site, which is there before the server starts. */
  noteLimit(maxBytes: number): void {
    this.largestLimit = Math.max(this.largestLimit, maxBytes);
  }

  warnAboutLimits(siteLimit: number): void {
    const largest = Math.max(this.largestLimit, siteLimit);
    const possible = largestBody(COST_OF_A_BYTE.other);
    if (largest <= possible) return;
    writeWarn(
      `[bloodjet] Up to ${formatBytes(largest)} may be sent at once (limits.body or maxBytes), but this server has the memory for ${formatBytes(possible)} in a form with files, and for less in JSON. Larger ones are refused. Give the server more memory, or take large files with createUploader(), which doesn't keep them in memory.`,
    );
  }
}

/**
 * What a byte of a body may cost, as measured with Bun 1.5: "[]," makes an array of three bytes, and "a&" a field of two.
 * Files and text are there up to four times while they are read, once as what arrived and then in copies.
 */
export const COST_OF_A_BYTE = { json: 30, urlencoded: 80, other: 4 };
/**
 * What stays of a form once it is read, measured in the same way: what was sent, and 270 bytes for each file or field. And
 * the same once more, because a site takes the bytes out of a file to hash or to send them.
 */
export const costOfForm = (bytes: number, form: FormData): number => bytes * 2.5 + [...form.keys()].length * 300;

/** What this process may use of the memory of the server. */
export function processMemory(): number {
  const allowed = process.constrainedMemory();
  const machine = Math.min(totalmem(), allowed > 0 ? allowed : Number.POSITIVE_INFINITY);
  // The main process gives each worker the number of all.
  return Bun.env.BLOODJET_WORKER === "1" ? machine / Number(Bun.env.WORKERS) : machine;
}

/** What Bun and a small site need before anybody sends something. */
const MEMORY_OF_SERVER = 64 * 1024 * 1024;
const eighthOfMemory = Math.floor((processMemory() - MEMORY_OF_SERVER) / 8);

/**
 * A body needs two places, one after the other: here while it arrives, and then one for what it costs to read it, which is
 * many times as much. With a single one for both, a visitor who sends slowly keeps that much from everybody. Who has the
 * second place never waits for the first, so the two can't block each other.
 */
export const arrivingBodies = new BodyMemory(Math.max(eighthOfMemory, LEAST_MEMORY / 2));
export const bodyMemory = new BodyMemory(Math.max(3 * eighthOfMemory, LEAST_MEMORY));
/** What a byte costs until all are there: once in the body, and for a while also in the piece that it came in. */
export const COST_WHILE_ARRIVING = 1.5;

/** A larger one never gets both places. */
export const largestBody = (costOfAByte: number): number =>
  Math.floor(Math.min(arrivingBodies.largestPlace / COST_WHILE_ARRIVING, bodyMemory.largestPlace / costOfAByte));

/**
 * What a large body may take that isn't read as fast as it comes, as measured with Bun 1.5 on Linux: 1.4 MB in Bun, and
 * 1.2 MB in the kernel, which counts for the container too.
 */
const AHEAD_OF_READER = 2_600_000;

/**
 * Bodies that Bun has the beginning of: until the site reads them, for instance while middleware asks a database, while
 * they wait for a place, and while a file goes to a disk or a bucket. Nobody tells how much of each is there.
 */
class OpenBodies {
  readonly maxBytes = Math.max(2 * eighthOfMemory, LEAST_MEMORY);
  private readonly bodies = new Map<HeldBody, number>();
  private heldBytes = 0;

  /** False when there are too many. `statedBytes` is 0 for one that doesn't say how large it is. */
  add(body: HeldBody, statedBytes: number): boolean {
    this.remove(body);
    const bytes = Math.min(statedBytes || AHEAD_OF_READER, AHEAD_OF_READER);
    if (this.heldBytes + bytes > this.maxBytes) {
      // One that has less than the new one needs would make no room for it.
      const [slow] = this.bodies.entries().find(([other, has]) => has >= bytes && other.isTooSlow()) ?? [];
      if (!slow) return false;
      this.remove(slow);
      slow.giveUp();
    }
    this.bodies.set(body, bytes);
    this.heldBytes += bytes;
    return true;
  }

  remove(body: HeldBody): void {
    this.heldBytes -= this.bodies.get(body) ?? 0;
    this.bodies.delete(body);
  }
}

export const openBodies = new OpenBodies();
