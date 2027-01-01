import {
  arrivingBodies,
  bodyMemory,
  COST_OF_A_BYTE,
  COST_WHILE_ARRIVING,
  costOfForm,
  type HeldBody,
  largestBody,
  openBodies,
  SMALL_COST,
} from "./body-memory";

export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** Where `actions()` keeps its names, for dev and `check` to compare the forms of a page with. */
export const ACTION_NAMES = Symbol.for("bloodjet.actionNames");
/** The names given to `actions()`. An action of another kind may take any name. */
export const actionNamesOf = (action: unknown) =>
  (action as { [ACTION_NAMES]?: readonly string[] } | undefined)?.[ACTION_NAMES];
/** Marks what `formAction()` made. A function of the site's own gets the request as it came. */
export const RUNS_ONCE = Symbol.for("bloodjet.runsOnce");
export const runsOnce = (action: unknown) => Boolean((action as { [RUNS_ONCE]?: true } | undefined)?.[RUNS_ONCE]);

function checkSafeJsonValue(value: unknown, depth: number, maxDepth: number): void {
  if (depth > maxDepth) throw new RangeError(`JSON nesting exceeds ${maxDepth}`);
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) checkSafeJsonValue(value[i], depth + 1, maxDepth);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(record)) {
    if (FORBIDDEN_KEYS.has(key)) throw new RangeError(`Forbidden key: ${key}`);
    checkSafeJsonValue(record[key], depth + 1, maxDepth);
  }
}

export function parseSafeJson(text: string, maxDepth = 32): unknown {
  const parsed: unknown = JSON.parse(text);
  checkSafeJsonValue(parsed, 0, maxDepth);
  return parsed;
}

/** What a request may hold when the site sets no `limits.body`. */
export const DEFAULT_BODY_LIMIT = 10 * 1024 * 1024;

/**
 * A body that was larger than allowed, and the setting that allows more. The site counts for code that reads a request
 * itself. A form action gives its answer to the page. Any other reader answers in its own way.
 */
export type BodyLimitOwner = { maxBytes: number; setting: string; by: "site" | "form" | "reader" };
/** 413 for one that is too large by itself, and 503 when the server has no room for it now. */
export type BodyRefusal = BodyLimitOwner & { status: 413 | 503 };

export class BodyRefusedError extends Error {
  constructor(readonly status: 413 | 503) {
    super(status === 413 ? "Payload Too Large" : "Service Unavailable");
  }
}

/**
 * An upload may take as long as it needs while this much arrives in every `IDLE_SECONDS`, which is 1 KB/s. Bun alone asks
 * for 16 KB/s, more than many phones send. It is counted anew each time, or who sends most of a body at once could hold it
 * in memory for hours with a byte a minute.
 */
const BYTES_TO_STAY_OPEN = 60 * 1024;

/** While others wait, that much has to arrive in this time. */
const SLOW_SECONDS = 5;
/** And then all of what stays in memory has to be there in this time. */
const SECONDS_FOR_ALL = 30;

const SMALL_PIECE = 4 * 1024;
/**
 * After so many small pieces other requests get their turn. Bun joins what arrives meanwhile, so the next piece is a large
 * one. Without it a body sent byte by byte keeps everybody waiting for seconds.
 */
const PIECES_IN_A_ROW = 16;

const errorsOfVisitors = new WeakSet<object>();
/** Whether the site let an error pass that only says that a form or JSON is broken. That is a 400, not an error of the site. */
export const isErrorOfVisitor = (error: unknown): boolean => errorsOfVisitors.has(error as object);

function blameVisitor(error: object): never {
  errorsOfVisitors.add(error);
  throw error;
}

/**
 * What site code gets. Bun gives a body in pieces to code that reads it that way, and keeps none of them. The methods here
 * put all of it in memory, so only with them it counts for `bodyMemory`. `new Request(req)` takes the stream, so what is
 * read of that one can't be told from what a site passes on, and doesn't count.
 */
class SiteRequest extends Request {
  /** Bun makes a signal only when it is read, and few sites read one. Made for every form, it takes 3% of its time. */
  override get signal(): AbortSignal {
    return bodyLimitOf(this)?.signal ?? super.signal;
  }
  override get body() {
    bodyLimitOf(this)?.startReading();
    return super.body;
  }
  override arrayBuffer() {
    bodyLimitOf(this)?.keepInMemory();
    return super.arrayBuffer();
  }
  override blob() {
    bodyLimitOf(this)?.keepInMemory();
    return super.blob();
  }
  override bytes() {
    bodyLimitOf(this)?.keepInMemory();
    return super.bytes();
  }
  /** What one of the two hasn't read yet is in memory. */
  override clone(): Request {
    const limit = bodyLimitOf(this);
    limit?.keepCopy();
    const copy = new SiteRequest(super.clone(), limit ? undefined : { signal: this.signal });
    if (limit) bodyLimits.set(copy, limit);
    return copy;
  }
  override formData() {
    bodyLimitOf(this)?.keepInMemory();
    return super.formData().then((form) => (bodyLimitOf(this)?.keepOnly(form), form), blameVisitor);
  }
  override json() {
    bodyLimitOf(this)?.keepInMemory(COST_OF_A_BYTE.json);
    return super.json().catch(blameVisitor);
  }
  override text() {
    bodyLimitOf(this)?.keepInMemory();
    return super.text();
  }
}

/**
 * A body that says it is no larger than this, as nearly every form without a file does, is read before the site runs. Bun
 * does that in one step, which takes a third off the time of a form. It holds no more than the headers of a request may,
 * and they are read first too. It has `IDLE_SECONDS` to arrive, like the first 60 KB of a larger one.
 */
const READ_AHEAD_BYTES = 4 * 1024;

const bodyLimits = new WeakMap<Request, BodyLimit>();
/** Only a request that came through the server has one. */
export const bodyLimitOf = (req: Request): BodyLimit | undefined => bodyLimits.get(req);

/**
 * How long the request says its body is, 0 when it doesn't say. Bun refuses a length that is no number, and two that
 * differ. The same one sent twice is allowed, and arrives as "5, 5".
 */
export const statedLength = (headers: Headers): number =>
  Number.parseInt(headers.get("content-length") ?? "0", 10) || 0;

/** Kept as they come, small pieces would cost a hundred times what is in them: an array takes about 150 bytes. */
function collect(statedBytes = 0): Bun.ArrayBufferSink {
  const all = new Bun.ArrayBufferSink();
  all.start({ asUint8Array: true, highWaterMark: statedBytes || undefined });
  return all;
}

const nextTurn = () => new Promise<void>((next) => setImmediate(next));

function costOf(contentType: string): number {
  if (/\bjson\b/i.test(contentType)) return COST_OF_A_BYTE.json;
  return /^\s*application\/x-www-form-urlencoded/i.test(contentType) ? COST_OF_A_BYTE.urlencoded : COST_OF_A_BYTE.other;
}

/** Counts what is read of one body. Nothing is counted, and nothing refused, before somebody reads. */
export class BodyLimit implements HeldBody {
  refusal: BodyRefusal | undefined = undefined;
  waited = 0;
  /** Since when somebody reads it. Undefined while the visitor waits, and once all of it is there. */
  private readSince: number | undefined = undefined;
  private gotOnAt = 0;
  private isKept = false;
  private costOfAByte: number;
  private copies = 1;
  private hasEnded = false;
  /** One that is refused before that leaves the answer to the site, which may never want it. */
  wasRead = false;
  private smallPieces = 0;
  private pieces: ReadableStreamDefaultController<Uint8Array> | undefined = undefined;
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined = undefined;
  private received = 0;
  private receivedAtRenewal = 0;
  private readonly statedBytes: number;
  /** The most that any reader may have. The body is counted once for all of them, also for a copy of the request. */
  private most: number;
  private owner: BodyLimitOwner;

  constructor(
    private readonly arrived: Request,
    /** What the site allows. */
    readonly maxBytes: number,
    private readonly onRefuse: (refusal: BodyRefusal) => void,
    /** Gives the connection another `IDLE_SECONDS`. */
    private readonly keepOpen: () => void,
  ) {
    this.statedBytes = statedLength(arrived.headers);
    this.costOfAByte = costOf(arrived.headers.get("content-type") ?? "");
    this.most = maxBytes;
    this.owner = { maxBytes, setting: "limits.body in the site file", by: "site" };
  }

  /** Tells that the visitor has left. */
  get signal(): AbortSignal {
    return this.arrived.signal;
  }

  get isReadAhead(): boolean {
    return this.statedBytes > 0 && this.statedBytes <= Math.min(READ_AHEAD_BYTES, this.maxBytes);
  }

  /** The same request with all of its body, once that has been read. When there is no room for it either, it is refused. */
  keepAll(req: Request, body: Uint8Array<ArrayBuffer>): Request | Promise<Request> {
    this.isKept = true;
    const take = (hasRoom: boolean) => {
      if (!hasRoom) this.giveUp();
      this.keepOpen();
      return this.request(req.url, { method: req.method, headers: req.headers, body });
    };
    const room = this.hasRoom(bodyMemory, body.byteLength * this.cost);
    return room === true ? take(room) : room.then(take);
  }

  /** The same request with a body that ends in an error at the limit. */
  applyTo(req: Request): Request {
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.pieces = controller;
        },
        // For a file or a child process Bun reads the body itself, and calls none of the methods above.
        pull: () => {
          this.startReading();
          // One that says it is too large is refused now. The visitor may never send a byte.
          this.check();
          this.reader ??= req.body!.getReader();
          if (this.readSince === undefined) {
            this.startClock();
            if (!this.isKept && !openBodies.add(this, this.statedBytes)) return this.giveUp();
          }
          // Of this one Bun keeps nothing from here on. Before its first byte it would count for all of it.
          if (this.isKept && this.isSmall) openBodies.remove(this);
          return this.passOnNext(this.reader).catch((error) => {
            // The visitor has left. The site may have answered long ago, and still send back what it was sent.
            openBodies.remove(this);
            throw error;
          });
        },
        cancel: (reason) => {
          this.wasRead = false;
          return this.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    return this.request(req.url, { method: req.method, headers: req.headers, body });
  }

  /** The next piece for somebody who takes the stream, and otherwise all of it at once. */
  private async passOnNext(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    let all: Bun.ArrayBufferSink | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (this.refusal) return;
      if (done) return this.finish(all?.end() as Uint8Array | undefined);
      this.count(value.byteLength);
      if (value.byteLength < SMALL_PIECE && ++this.smallPieces % PIECES_IN_A_ROW === 0) await nextTurn();
      if (!this.isKept && !all) return this.pieces!.enqueue(value);
      const more = this.isSmall ? value.byteLength : all ? 0 : this.mostToCome;
      if (more && !(await this.hasRoom(arrivingBodies, more * COST_WHILE_ARRIVING))) return this.giveUp();
      if (this.refusal) return;
      all ??= collect(this.statedBytes);
      all.write(value);
    }
  }

  private count(bytes: number): void {
    this.received += bytes;
    this.check();
    if (this.received - this.receivedAtRenewal < BYTES_TO_STAY_OPEN) return;
    this.receivedAtRenewal = this.received;
    this.gotOnAt = performance.now();
    this.keepOpen();
  }

  private startClock(): void {
    this.readSince = this.gotOnAt = performance.now();
  }

  /** A file that is passed on may take its time, as long as it gets on. */
  isTooSlow(): boolean {
    if (this.readSince === undefined) return false;
    const now = performance.now();
    if (now - this.gotOnAt > SLOW_SECONDS * 1000) return true;
    const seconds = (now - this.readSince) / 1000;
    return this.isKept && seconds > SLOW_SECONDS && (this.received / seconds) * SECONDS_FOR_ALL < this.mostToCome;
  }

  /** What the site does with the body has the full time again, however long the body took. */
  private async finish(all: Uint8Array | undefined): Promise<void> {
    if (all && !(await this.hasRoom(bodyMemory, this.received * this.cost))) return this.giveUp();
    if (this.refusal) return;
    arrivingBodies.release(this);
    if (all?.byteLength) this.pieces!.enqueue(all);
    this.readSince = undefined;
    openBodies.remove(this);
    this.keepOpen();
    this.pieces!.close();
  }

  private get cost(): number {
    return this.costOfAByte * this.copies;
  }

  /** One that doesn't say how large it is may become as large as allowed. */
  private get mostToCome(): number {
    return this.statedBytes || Math.min(this.most, largestBody(this.cost));
  }

  /**
   * A small one takes room only for what has arrived, or a crowd that sends slowly would fill the server with what it
   * hasn't sent. A large one needs all of its place first, because many that wait for their second half would block each
   * other.
   */
  private get isSmall(): boolean {
    return this.mostToCome * COST_WHILE_ARRIVING <= SMALL_COST;
  }

  /** Takes a place for so many bytes. When it has to wait for one, false says that there was none in time. */
  private hasRoom(memory: typeof bodyMemory, bytes: number): true | Promise<boolean> {
    // Nobody would give back a place taken after the answer.
    if (this.hasEnded) return true;
    const wait = memory.takePlace(this, bytes);
    if (wait) return this.waitForRoom(wait);
    openBodies.remove(this);
    return true;
  }

  private async waitForRoom(wait: Promise<boolean>): Promise<boolean> {
    this.readSince = undefined;
    this.keepOpen();
    const isIn = await wait;
    this.startClock();
    this.keepOpen();
    openBodies.remove(this);
    return isIn;
  }

  /**
   * Refuses one that says it is too large, when site code has taken it and would read it only while it answers. Such an
   * answer breaks off after a status that says all is well.
   */
  refuseBefore(answer: unknown, req: Request): void {
    if (!this.wasRead || !this.isTooLarge) return;
    const isPassedOn = answer instanceof Response && answer.body === req.body;
    if (isPassedOn || req.body?.locked) this.refuse(this.owner);
  }

  /** The request that the site gets, and the same one for another address. */
  request(url: string, init: RequestInit): Request {
    const req = new SiteRequest(url, init);
    bodyLimits.set(req, this);
    return req;
  }

  /** From here on what arrives stays in memory until the site has answered. Nothing would give back what is read later. */
  keepInMemory(costOfAByte = 0): void {
    this.startReading();
    this.isKept = !this.hasEnded;
    this.costOfAByte = Math.max(this.costOfAByte, costOfAByte);
  }

  /** All of the form has been read, so others get what that took. */
  keepOnly(form: FormData): void {
    if (this.copies === 1 && !this.isSmall) bodyMemory.shrink(this, costOfForm(this.received, form));
  }

  keepCopy(): void {
    this.keepInMemory();
    this.copies++;
  }

  /** From here on Bun holds a part of the body. */
  waitForReader(): void {
    this.wasRead = false;
    if (!openBodies.add(this, this.statedBytes)) this.giveUp();
  }

  /** Reads all of it and keeps nothing. A browser can miss an answer that comes while it still sends a file. */
  async letPass(req: Request, maxBytes: number): Promise<void> {
    this.most = Math.max(this.most, maxBytes);
    try {
      for await (const _ of req.body!);
    } finally {
      this.end();
    }
  }

  startReading(): void {
    this.wasRead = true;
  }

  giveUp(): void {
    this.refusal = { ...this.owner, status: 503 };
    this.stop(503);
  }

  /** The reader gets an error. */
  private stop(status: 413 | 503): void {
    this.pieces?.error(new BodyRefusedError(status));
    this.cancel().catch(() => {});
  }

  /** Bun forgets what it has of the body, and throws away what still comes. The visitor gets the answer after that. */
  private async cancel(reason?: unknown): Promise<void> {
    openBodies.remove(this);
    await (this.reader ?? this.arrived.body)?.cancel(reason);
  }

  /** The site has answered, or will never. */
  end(): void {
    this.hasEnded = true;
    this.isKept = false;
    openBodies.remove(this);
    arrivingBodies.release(this);
    bodyMemory.release(this);
  }

  private get isTooLarge(): boolean {
    return Math.max(this.statedBytes, this.received) > this.most;
  }

  private get limitOfServer(): BodyLimitOwner {
    const maxBytes = largestBody(this.cost);
    return { ...this.owner, maxBytes, setting: "more memory for the server" };
  }

  private get isTooLargeForServer(): boolean {
    return Math.max(this.statedBytes, this.received) > this.limitOfServer.maxBytes;
  }

  check(): void {
    if (this.isTooLarge) this.refuse(this.owner);
    else if (this.isKept && this.isTooLargeForServer) this.refuse(this.limitOfServer);
    else return;
    throw new BodyRefusedError(413);
  }

  /**
   * For a reader with a limit of its own, which may be larger. It stops by itself at a smaller one. `wholeBody` is for a
   * reader that limits only a part of the body, such as a file.
   */
  handOver(own: BodyLimitOwner, wholeBody = own.maxBytes): void {
    this.most = Math.max(this.most, wholeBody);
    this.owner = own;
  }

  /** For one that is too large. */
  refuse(owner: BodyLimitOwner): void {
    if (this.refusal) return;
    this.refusal = { ...owner, status: 413 };
    this.onRefuse(this.refusal);
  }
}

/** All of a body, for a reader with a limit of its own. */
export async function readBoundedBody(
  req: Request,
  maxBytes: number,
  owner: Pick<BodyLimitOwner, "setting" | "by">,
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; status: 400 | 413 | 503 }> {
  const limit = bodyLimitOf(req);
  const own = { maxBytes, ...owner };
  limit?.handOver(own);
  try {
    // Somebody may also call a handler of ours from a server of their own, where nothing else stops a body.
    const read = () => (limit ? req.bytes() : readUpTo(req.body, maxBytes));
    const bytes = statedLength(req.headers) > maxBytes ? undefined : await read();
    if (bytes && bytes.byteLength <= maxBytes) return { ok: true, bytes };
    limit?.refuse(own);
    return { ok: false, status: 413 };
  } catch {
    return { ok: false, status: limit?.refusal?.status ?? 400 };
  }
}

/** All of a stream. Undefined if it is larger than `maxBytes`; the rest is not read then. */
export async function readUpTo(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const all = collect();
  const reader = stream?.getReader();
  let total = 0;
  for (let next = await reader?.read(); next && !next.done; next = await reader!.read()) {
    if ((total += next.value.byteLength) > maxBytes) {
      // Never waited for: with a copy of the request around, it ends only once that is given up too.
      reader!.cancel().catch(() => {});
      return undefined;
    }
    all.write(next.value);
  }
  return all.end() as Uint8Array<ArrayBuffer>;
}

type StandardIssue = {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
};
type StandardResult<O> =
  { readonly value: O; readonly issues?: undefined } | { readonly issues: readonly StandardIssue[] };

export interface StandardSchemaV1<I = unknown, O = I> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor?: string;
    readonly validate: (value: unknown) => StandardResult<O> | Promise<StandardResult<O>>;
    readonly types?: { input: I; output: O };
  };
}

export async function validateStandardSchema<O>(
  schema: StandardSchemaV1<unknown, O>,
  input: unknown,
): Promise<{ ok: true; value: O } | { ok: false; errors: Record<string, string[]>; formErrors: string[] }> {
  const res = await schema["~standard"].validate(input);
  if (!res.issues && "value" in res) return { ok: true, value: res.value };
  const errors: Record<string, string[]> = {};
  const formErrors: string[] = [];
  for (const issue of res.issues) {
    const segs = issue.path?.map((part) => String((part as { key?: PropertyKey })?.key ?? part));
    const key = segs?.length && !segs.some((seg) => FORBIDDEN_KEYS.has(seg)) ? segs.join(".") : "";
    if (!key) formErrors.push(issue.message);
    else {
      if (!Object.hasOwn(errors, key)) {
        Object.defineProperty(errors, key, {
          value: [] as string[],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      errors[key]!.push(issue.message);
    }
  }
  return { ok: false, errors, formErrors };
}
