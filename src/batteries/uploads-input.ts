import { bodyLimitOf, BodyRefusedError, statedLength } from "../core/http-body";
import { NO_STORE, requirePositiveInt } from "../core/http-utils";

/**
 * The types that a page may show, and how a stored file of each ends. No browser runs any of them, so nobody looks at what
 * is in a file: one that is something else is only a broken picture. HTML, SVG, XML, scripts, text and PDF are never here.
 * Nor is an ending that the own tables of nginx and Apache don't know, such as ".heic" and ".wav": the browser would get
 * another type, or none, and then look into the file itself.
 */
const SHOWN = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
} as const;
type ShownType = keyof typeof SHOWN;
const SHOWN_TYPES = Object.keys(SHOWN) as ShownType[];

/** The type of everything else. A browser only saves it. */
export const DOWNLOAD = "application/octet-stream";
export type StoredType = ShownType | typeof DOWNLOAD;
export type UploadType = StoredType | "image/*" | "video/*" | "audio/*" | `.${string}`;

export const extOf = (type: StoredType): string => (type === DOWNLOAD ? ".bin" : SHOWN[type]);

/** The real last one, so "a.png " and "a.png.exe" don't end in ".png". */
const endingOf = (name = ""): string => /\.[^./\\]*$/.exec(name)?.[0].toLowerCase() ?? "";

const typeOfEnding = (ending: string): ShownType | undefined =>
  ending === ".jpeg" ? "image/jpeg" : SHOWN_TYPES.find((type) => SHOWN[type] === ending);

/** What a stored file is given out as. Its key ends like the type it was stored with, and a web server goes by that too. */
export const typeOfKey = (key: string): StoredType => typeOfEnding(endingOf(key)) ?? DOWNLOAD;
export const endsLike = (key: string, type: StoredType): boolean =>
  type === DOWNLOAD ? endingOf(key) === extOf(type) : typeOfKey(key) === type;

export class UploadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UploadError";
  }
  toResponse() {
    const headers = this.status === 405 ? { ...NO_STORE, Allow: "POST, PUT" } : NO_STORE;
    return Response.json({ ok: false, error: this.code, message: this.message }, { status: this.status, headers });
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new UploadError(status, code, message);
}

/** What `accept` lets in: types that are shown, and endings of files that are only downloads. */
export type Accepted = { types: ReadonlySet<string>; endings: ReadonlySet<string>; isAnyFile: boolean };

export function readAccept(accept: readonly string[]): Accepted {
  if (!Array.isArray(accept) || !accept.length) throw new Error("accept must be a non-empty array");
  const types = new Set<string>();
  const endings = new Set<string>();
  let isAnyFile = false;
  for (const entry of accept) {
    const name = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    const shown = Object.hasOwn(SHOWN, name) ? name : typeOfEnding(name);
    if (name === DOWNLOAD) isAnyFile = true;
    else if (shown) types.add(shown);
    else if (/^(?:image|video|audio)\/\*$/.test(name)) {
      for (const type of SHOWN_TYPES) if (type.startsWith(name.slice(0, -1))) types.add(type);
    } else if (/^\.[a-z0-9]{1,16}$/.test(name)) endings.add(name);
    else
      throw new Error(
        `accept can't have "${entry}". It takes ${SHOWN_TYPES.join(", ")}, "image/*", "video/*" and "audio/*" for files ` +
          `that a page may show, an ending such as ".pdf" for files that are only downloads, and "${DOWNLOAD}" for any file.`,
      );
  }
  return { types, endings, isAnyFile };
}

/** What to store a file as. The visitor's own words only choose among what `accept` lets in. */
export function storedTypeOf(
  { type = "", filename }: { type?: string; filename?: string },
  { types, endings, isAnyFile }: Accepted,
): StoredType {
  const stated = type.split(";", 1)[0]!.trim().toLowerCase();
  const ending = endingOf(filename);
  const shown = [stated, typeOfEnding(ending)].find((candidate) => candidate && types.has(candidate));
  if (shown) return shown as ShownType;
  if (isAnyFile || endings.has(ending)) return DOWNLOAD;
  const allowed = [...[...types].map((name) => SHOWN[name as ShownType]), ...endings].join(", ");
  fail(415, "UNSUPPORTED_MEDIA_TYPE", `This kind of file isn't taken here. Allowed: ${allowed}`);
}

/** What is known of a file once its first bytes are here. `type` is what the visitor says. */
export type UploadedFile = { size: number; filename?: string; type?: string };

const CHUNK_BYTES = 4096;
/** For the other fields of a form, and for the headers of its parts. */
const BYTES_AROUND_FILE = 64 * 1024;

class UploadBody {
  /** 0 when it isn't known before all of it is here. */
  readonly statedBytes: number;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private readonly siteLimit: ReturnType<typeof bodyLimitOf>;
  private readonly owner: { maxBytes: number; setting: string; by: "reader" };
  private received = 0;

  constructor(
    input: Request | Blob,
    maxFileBytes: number,
    private readonly maxBytes: number,
  ) {
    const isBlob = input instanceof Blob;
    this.owner = { maxBytes: maxFileBytes, setting: "maxBytes of createUploader()", by: "reader" };
    this.siteLimit = isBlob ? undefined : bodyLimitOf(input);
    this.siteLimit?.handOver(this.owner, maxBytes);
    this.statedBytes = isBlob ? input.size : statedLength(input.headers);
    if (this.statedBytes > maxBytes) this.refuse();
    this.reader = (isBlob ? input.stream() : input.body)?.getReader();
  }

  refuse(): never {
    this.siteLimit?.refuse(this.owner);
    fail(413, "PAYLOAD_TOO_LARGE", `Upload exceeds ${this.owner.maxBytes} bytes`);
  }

  /** Joins small pieces. A body sent byte by byte would otherwise be copied and searched again for each byte. */
  async next(): Promise<Uint8Array | undefined> {
    const pieces: Uint8Array[] = [];
    let length = 0;
    try {
      while (this.reader && length < CHUNK_BYTES) {
        const { done, value } = await this.reader.read();
        if (done) break;
        pieces.push(value);
        length += value.length;
      }
    } catch {
      const refusal = this.siteLimit?.refusal;
      if (refusal?.status === 503) throw new BodyRefusedError(503);
      if (refusal) this.refuse();
      fail(400, "INVALID_REQUEST", "Upload stream aborted");
    }
    this.received += length;
    if (this.received > this.maxBytes) this.refuse();
    return pieces.length > 1 ? Buffer.concat(pieces) : pieces[0];
  }

  /** All of it is the file. */
  async *pieces() {
    for (let piece = await this.next(); piece; piece = await this.next()) yield piece;
    if (this.statedBytes && this.received !== this.statedBytes) fail(400, "INVALID_REQUEST", "Upload truncated");
  }

  close() {
    this.reader?.cancel().catch(() => {});
  }
}

function parameterOf(header: string, name: string): string | undefined {
  const match = new RegExp(`;\\s*${name}=(?:"([^"]*)"|([^;\\s]+))`, "i").exec(header);
  return match?.[1] ?? match?.[2];
}

/**
 * The file in a form, piece by piece. `formData()` of Bun has all files of a form in memory twice before it returns: of 20
 * visitors who send 100 MB each to a server with 1 GB, 18 would get a 503.
 */
async function* fileInForm(body: UploadBody, contentType: string, fieldName: string | undefined, file: UploadedFile) {
  const boundary = parameterOf(contentType, "boundary");
  if (!boundary || boundary.length > 70) fail(400, "INVALID_MULTIPART", "Invalid multipart boundary");
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  // Only the first boundary has no new line before it.
  let rest = Buffer.from("\r\n");
  const readMore = async () => {
    const chunk = await body.next();
    if (!chunk) fail(400, "INVALID_MULTIPART", "The form ends before its last boundary");
    rest = Buffer.concat([rest, chunk]);
  };
  /** Takes what comes before the mark, and the mark. It is in memory until then, so it can't be large. */
  const takeUntil = async (mark: Buffer | string) => {
    let end = rest.indexOf(mark);
    while (end < 0) {
      if (rest.length > BYTES_AROUND_FILE) body.refuse();
      await readMore();
      end = rest.indexOf(mark);
    }
    const taken = rest.subarray(0, end);
    rest = rest.subarray(end + mark.length);
    return taken;
  };
  /** A file that has a boundary in it, with more behind that on the same line, would lose the rest. */
  const hasNextPart = async () => {
    while (rest.length < 2) await readMore();
    const next = rest.toString("latin1", 0, 2);
    if (next !== "\r\n" && next !== "--") fail(400, "INVALID_MULTIPART", "Malformed boundary");
    return next === "\r\n";
  };

  await takeUntil(delimiter);
  while (await hasNextPart()) {
    const headers = (await takeUntil("\r\n\r\n")).toString();
    const disposition = /^content-disposition:.*/im.exec(headers)?.[0] ?? "";
    const name = parameterOf(disposition, "name");
    const filename = parameterOf(disposition, "filename");
    const isWanted = fieldName ? name === fieldName : filename !== undefined || name === "file";
    if (!isWanted) {
      await takeUntil(delimiter);
      continue;
    }
    file.filename ??= filename;
    file.type = /^content-type:(.*)/im.exec(headers)?.[1];
    for (;;) {
      const end = rest.indexOf(delimiter);
      // The last bytes can be the start of a boundary.
      const known = end < 0 ? Math.max(0, rest.length - delimiter.length) : end;
      yield rest.subarray(0, known);
      rest = rest.subarray(known);
      if (end >= 0) break;
      await readMore();
    }
    await takeUntil(delimiter);
    await hasNextPart();
    return;
  }
  fail(400, "MISSING_FILE", "No file part");
}

/** The bytes of a file that is sent as a form or as the body itself. `file` is filled in on the way. */
export async function* fileChunks(
  input: Request | Blob,
  maxBytes: number,
  fieldName: string | undefined,
  file: UploadedFile,
) {
  requirePositiveInt(maxBytes, "maxBytes");
  const isBlob = input instanceof Blob;
  const contentType = isBlob ? input.type : (input.headers.get("content-type") ?? "");
  const isForm = !isBlob && /^\s*multipart\/form-data\b/i.test(contentType);
  const body = new UploadBody(input, maxBytes, isForm ? maxBytes + BYTES_AROUND_FILE : maxBytes);
  if (!isForm) file.type = contentType;
  if (isBlob && "name" in input && typeof input.name === "string") file.filename ??= input.name || undefined;
  try {
    for await (const piece of isForm ? fileInForm(body, contentType, fieldName, file) : body.pieces()) {
      if (!piece.length) continue;
      file.size += piece.length;
      if (file.size > maxBytes) body.refuse();
      yield piece;
    }
    if (!file.size) fail(400, "EMPTY_FILE", "Empty upload");
  } finally {
    body.close();
  }
}
