import { readUpTo } from "./http-body";
import { requirePositiveInt } from "./http-utils";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class OutboundError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** What the other server answered, when it answered with an error. */
    readonly upstreamStatus?: number,
    cause?: unknown,
  ) {
    super(message, { cause });
  }
}

export type FetchAllowedOriginOptions = {
  headers?: HeadersInit;
  timeoutMs?: number;
  maxBytes?: number;
  fetch?: FetchLike;
};

export type AllowedOriginResponse = {
  status: number;
  headers: Headers;
  bytes: Uint8Array<ArrayBuffer>;
};

import { parseExactOrigin } from "./http-utils";
export { parseExactOrigin };

export function compileAllowedOrigins(origins: readonly unknown[], label = "remoteOrigins"): Set<string> {
  if (!Array.isArray(origins)) {
    throw new Error(`${label} must be an array of exact http(s)://host[:port] origins.`);
  }
  const allowed = new Set<string>();
  for (const entry of origins) {
    const parsed = typeof entry === "string" ? parseExactOrigin(entry) : null;
    if (!parsed) {
      throw new Error(
        `Invalid ${label} entry "${String(entry)}": use an exact http(s)://host[:port] origin (no wildcards, paths, or credentials).`,
      );
    }
    allowed.add(parsed);
  }
  return allowed;
}

function failure(err: unknown, message: string): OutboundError {
  const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
  return new OutboundError(isTimeout ? 504 : 502, isTimeout ? "Upstream timeout" : message, undefined, err);
}

export async function fetchAllowedOrigin(
  url: URL,
  allowedOrigins: ReadonlySet<string>,
  opts?: FetchAllowedOriginOptions,
): Promise<AllowedOriginResponse> {
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.origin === "null"
  ) {
    throw new OutboundError(400, "Invalid target URL");
  }
  if (!allowedOrigins.has(url.origin)) {
    throw new OutboundError(403, "Origin not allowed");
  }

  const maxBytes = requirePositiveInt(opts?.maxBytes ?? 10 * 1024 * 1024, "maxBytes");
  const timeoutMs = requirePositiveInt(opts?.timeoutMs ?? 10_000, "timeoutMs");
  let res: Response;
  try {
    res = await (opts?.fetch ?? fetch)(url, {
      headers: opts?.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw failure(err, "Upstream fetch failed");
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new OutboundError(403, "Redirects are not allowed");
  }
  if (res.status < 200 || res.status >= 300) {
    await res.body?.cancel().catch(() => {});
    throw new OutboundError(res.status === 404 ? 404 : 502, `Upstream ${res.status}`, res.status);
  }

  const declared = res.headers.get("content-length")?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new OutboundError(413, "Payload too large");
  }

  const bytes = await readUpTo(res.body, maxBytes).catch((err: unknown) => {
    throw failure(err, "Upstream read failed");
  });
  if (!bytes) throw new OutboundError(413, "Payload too large");
  return { status: res.status, headers: res.headers, bytes };
}
