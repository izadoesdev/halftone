import { fail, readPayload, type ActionOptions, type FormFailure } from "./forms";
import type { Context } from "./index";
import {
  memoryAtomicStore,
  redisAtomicStore,
  sqliteAtomicStore,
  type AtomicRedisLike,
  type AtomicStore,
  type ClaimResult,
  type MemoryAtomicStoreOptions,
} from "./shared/atomic-store";
import { getRequestScope, isBakedIdempotencyKey, isSharedRender } from "./shared/request-scope";

export type { AtomicRedisLike, AtomicStore, ClaimResult, MemoryAtomicStoreOptions };
export { memoryAtomicStore, redisAtomicStore, sqliteAtomicStore };

export type IdempotencyStore = Pick<AtomicStore, "claim" | "complete" | "release" | "renew" | "close">;

export const memoryIdempotencyStore = (opts?: MemoryAtomicStoreOptions): IdempotencyStore =>
  memoryAtomicStore({ maxOnce: 10_000, onFull: "evict", ...opts });
export const sqliteIdempotencyStore = sqliteAtomicStore;
export const redisIdempotencyStore = redisAtomicStore;

export interface IdempotentOptions extends ActionOptions {
  store?: IdempotencyStore;
  ttlMs?: number;
  lockTtlMs?: number;
  waitMs?: number;
  onDuplicate?: "replay" | "reject";
  /** Pin scoping to specific session/auth cookie name(s) instead of auto-detecting. */
  sessionCookie?: string | readonly string[];
  scope?: (req: Request, ctx?: Context) => string;
  key?: (req: Request, ctx?: Context) => string | null | undefined;
}

const MAX_KEY_LEN = 255;
const RPC_TAG = Symbol.for("bloodjet.rpc");
const defaultStore = memoryIdempotencyStore();
const localWaiters = new Map<string, Promise<void>>();
const resolvedKeys = new WeakMap<Request, string>();

const SESSION_COOKIE_RE =
  /^(?:__(?:host|secure)-)?(?:__bloodjet_session|__session|bj_session|bloodjet_session|session(?:_?id|_?token)?|sid|sess(?:id)?|connect\.sid|phpsessid|jsessionid|laravel_session|auth_?session|auth_?token|access_?token|id_?token|better-auth\.session(?:_token)?|(?:next-auth|authjs)\.session-token|sb-[a-z0-9_-]+-auth-token|wos-session)$/i;

const IGNORED_COOKIE_RE =
  /^(?:_ga(?:_.*)?|_gid|_gat(?:_.*)?|_gcl_.*|_fbp|_fbc|_hj.*|_clck|_clsk|_uet.*|_pin_unauth|_ttp|ajs_.*|amp_.*|mp_.*|ph_.*|intercom-.*|hubspot.*|__hs.*|__cf_bm|cf_clearance|cookie_?consent.*|consent.*|gdpr.*|cc_cookie|optanon.*|onetrust.*|theme|color_?scheme|locale|lang|tz|timezone|utm_.*|sidebar.*|dismissed.*|ab_.*)$/i;

/** Mint a unique per-render idempotency key. Throws during static build, revalidate, cached(), or public <Personal> shells. */
export function submissionId(): string {
  if (isSharedRender()) {
    throw new Error(
      "submissionId() cannot be rendered into static or shared HTML (build, revalidate, cached(), or outside <Personal>) — every visitor would share the same idempotency key and lose submissions. Move the form to a live page (without revalidate) or wrap it in <Personal>.",
    );
  }
  return Bun.randomUUIDv7();
}

/** Read the validated idempotency key for the current request inside a handler (e.g. to pass to Stripe). */
export const idempotencyKey = (req: Request): string | undefined => resolvedKeys.get(req);

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

async function hashPayload(
  p: { kind: "json"; value: unknown } | { kind: "form"; entries: [string, unknown][] },
): Promise<string> {
  const h = new Bun.CryptoHasher("sha256");
  if (p.kind === "json") {
    h.update("json\0");
    h.update(canonicalJson(p.value));
    return h.digest("hex");
  }
  h.update("form\0");
  for (const [k, v] of p.entries) {
    h.update(k);
    h.update("\0");
    if (v instanceof File) {
      h.update(`F:${v.name}:${v.type}:${v.size}:`);
      h.update(new Uint8Array(await v.arrayBuffer()));
    } else {
      h.update(`S:${String(v)}`);
    }
    h.update("\x1e");
  }
  return h.digest("hex");
}

function identityCookies(cookieHeader: string, pinned?: string | readonly string[]): string {
  if (!cookieHeader) return "";
  const all = [...new Bun.CookieMap(cookieHeader).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (!all.length) return "";
  if (pinned) {
    const names = new Set(typeof pinned === "string" ? [pinned] : pinned);
    return all
      .filter(([k]) => names.has(k))
      .map(([k, v]) => `${k}=${v}`)
      .join("\0");
  }
  const known = all.filter(([k]) => SESSION_COOKIE_RE.test(k));
  const picked = known.length ? known : all.filter(([k]) => !IGNORED_COOKIE_RE.test(k));
  return picked.map(([k, v]) => `${k}=${v}`).join("\0");
}

function defaultScope(req: Request, ctx?: Context, sessionCookie?: string | readonly string[]): string {
  const idCookie = identityCookies(req.headers.get("cookie") ?? "", sessionCookie);
  const auth = req.headers.get("authorization") ?? "";
  if (idCookie || auth) {
    return new Bun.CryptoHasher("sha256").update(idCookie).update("\0").update(auth).digest("hex");
  }
  const ip = (ctx as { client?: { ip?: string } } | undefined)?.client?.ip ?? getRequestScope()?.client?.ip ?? "";
  const ua = req.headers.get("user-agent") ?? "";
  if (!ip && !ua) return "anon";
  return `anon:${new Bun.CryptoHasher("sha256").update(ip).update("\0").update(ua).digest("hex")}`;
}

async function serializeOutcome(out: unknown): Promise<string> {
  if (out === undefined) return JSON.stringify({ k: "u" });
  if (out instanceof Response) {
    const headers: [string, string][] = [];
    out.headers.forEach((v, k) => {
      if (k.toLowerCase() !== "set-cookie") headers.push([k, v]);
    });
    const bytes = new Uint8Array(await out.clone().arrayBuffer());
    return JSON.stringify({ k: "r", s: out.status, h: headers, b: Buffer.from(bytes).toString("base64") });
  }
  return JSON.stringify({ k: "v", v: out });
}

function deserializeOutcome(raw: string): unknown {
  const d = JSON.parse(raw) as
    | { k: "u" }
    | { k: "r"; s: number; h: [string, string][]; b: string }
    | { k: "v"; v: unknown };
  if (d.k === "u") return undefined;
  if (d.k === "r") {
    const body = Buffer.from(d.b, "base64");
    return new Response(body.byteLength ? body : null, { status: d.s, headers: d.h });
  }
  return d.v;
}

/** Wrap a formAction, actions(), or defineAction handler with Stripe-grade atomic idempotency. */
export function idempotent<F extends (req: Request, ctx?: any) => any>(handler: F, opts?: IdempotentOptions): F {
  const store = opts?.store ?? defaultStore;
  const ttlMs = opts?.ttlMs ?? 86_400_000;
  const lockTtlMs = opts?.lockTtlMs ?? 30_000;
  const waitMs = opts?.waitMs ?? 10_000;
  const renewMs = Math.max(25, Math.floor(lockTtlMs / 3));
  const isRpc = Boolean((handler as any)[RPC_TAG]);

  const replyErr = (status: number, msg: string, values: Record<string, string | string[]>, retryAfter?: number) => {
    const body = fail(msg, { status, values });
    if (!isRpc) return body;
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (retryAfter !== undefined) headers["Retry-After"] = String(retryAfter);
    return Response.json(body, { status, headers });
  };

  const wrapped = async (req: Request, ctx?: Context) => {
    const payload = await readPayload(req, opts);
    if ("ok" in payload) return isRpc ? Response.json(payload, { status: payload.status }) : payload;
    const values = payload.kind === "form" ? payload.values : {};

    const rawKey = (
      opts?.key?.(req, ctx) ??
      req.headers.get("idempotency-key") ??
      (payload.kind === "form" ? payload.meta._idempotency : "") ??
      ""
    ).trim();
    if (!rawKey) return handler(req, ctx);
    if (rawKey.length > MAX_KEY_LEN) return replyErr(400, `Idempotency key exceeds ${MAX_KEY_LEN} characters`, values);
    if (isBakedIdempotencyKey(rawKey)) {
      return replyErr(
        400,
        "Idempotency key was rendered into static HTML and cannot be shared across visitors",
        values,
      );
    }

    resolvedKeys.set(req, rawKey);
    const scope = opts?.scope ? opts.scope(req, ctx) : defaultScope(req, ctx, opts?.sessionCookie);
    const actName =
      (payload.kind === "form" ? payload.meta._action : undefined) ??
      new URL(req.url).searchParams.get("_action") ??
      "";
    const storeKey = `${new URL(req.url).pathname}|${actName}|${scope}|${rawKey}`;
    const hash = await hashPayload(payload);
    const deadline = Date.now() + waitMs;

    for (;;) {
      const claimed = await store.claim(storeKey, hash, lockTtlMs);
      if (claimed.status === "completed") {
        if (claimed.hash !== hash)
          return replyErr(422, "Idempotency key reused with different request parameters", values);
        if (opts?.onDuplicate === "reject") return replyErr(409, "Duplicate submission", values);
        return deserializeOutcome(claimed.value);
      }
      if (claimed.status === "in_progress") {
        if (claimed.hash !== hash)
          return replyErr(422, "Idempotency key reused with different request parameters", values);
        if (opts?.onDuplicate === "reject" || Date.now() >= deadline) {
          const retry = Math.max(1, Math.ceil(claimed.retryAfterMs / 1000));
          return replyErr(409, "Submission already in progress; retry shortly", values, retry);
        }
        const waiter = localWaiters.get(storeKey);
        const sleepMs = Math.min(waiter ? 50 : 25, Math.max(5, deadline - Date.now()));
        if (waiter) await Promise.race([waiter, Bun.sleep(sleepMs)]);
        else await Bun.sleep(sleepMs);
        continue;
      }

      let done!: () => void;
      const waiter = new Promise<void>((r) => {
        done = r;
      });
      localWaiters.set(storeKey, waiter);
      let heartbeat: Timer | undefined;
      try {
        if (store.renew) {
          heartbeat = setInterval(() => {
            Promise.resolve(store.renew!(storeKey, claimed.token, lockTtlMs)).catch(() => {});
          }, renewMs);
          heartbeat.unref?.();
        }
        let out: unknown;
        try {
          out = await handler(req, ctx);
        } finally {
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
        }
        const failed =
          out instanceof Response
            ? out.status >= 400
            : Boolean(out && typeof out === "object" && (out as FormFailure).ok === false);
        if (failed || typeof out === "symbol") {
          await store.release(storeKey, claimed.token);
        } else {
          await store.complete(storeKey, claimed.token, hash, await serializeOutcome(out), ttlMs);
        }
        return out;
      } catch (e) {
        try {
          await store.release(storeKey, claimed.token);
        } catch {}
        throw e;
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        if (localWaiters.get(storeKey) === waiter) localWaiters.delete(storeKey);
        done();
      }
    }
  };
  if (isRpc) (wrapped as any)[RPC_TAG] = true;
  return wrapped as F;
}
