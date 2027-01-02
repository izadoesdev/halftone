import { AsyncLocalStorage } from "node:async_hooks";
import { clearCookie, isInsecureDevCookie, readCookie, setCookie } from "../core/cookies";
import { randomId, signValue, timingSafeEqual, verifyValue } from "../core/crypto";
import { asList } from "../core/http-utils";
import { getRequestScope, getSharedWork, refuseInSharedWork } from "../core/request-scope";
import type { CookieOptions, SessionContext } from "./session";

export const DRAFT_COOKIE_NAME = "__Host-bloodjet_draft";
const DEV_DRAFT_COOKIE_NAME = "__bloodjet_draft";
/** Kept for the frames of one other site. A browser can have both, doesn't say which is which, and removes them one by one. */
const FRAMED_DRAFT_COOKIE_NAME = "__Host-bloodjet_draft_framed";

export type DraftModeOptions = {
  secret?: string | readonly string[];
  allowDevFallback?: boolean;
};

export type DraftCookieOptions = Pick<CookieOptions, "sameSite" | "partitioned">;

export type DraftModeEnableOptions = Pick<DraftModeOptions, "secret"> &
  DraftCookieOptions & {
    maxAge?: number;
  };

const draftScope = new AsyncLocalStorage<{ enabled: boolean }>();
let devSecret: string | undefined;

const devFallback = () => (devSecret ??= randomId(32));

function resolveDraftSecrets(input?: string | readonly string[], allowDevFallback = false): string[] {
  const list =
    input !== undefined
      ? asList(input)
      : Bun.env.BLOODJET_DRAFT_SECRET
        ? [Bun.env.BLOODJET_DRAFT_SECRET]
        : allowDevFallback
          ? [devFallback()]
          : [];
  if (!list.length) {
    throw new Error("Missing secret. Set BLOODJET_DRAFT_SECRET (>= 32 bytes) or pass { secret }");
  }
  if (list.some((s) => typeof s !== "string" || !s.trim() || Buffer.byteLength(s) < 32)) {
    throw new Error("Every secret must be a non-empty string of at least 32 UTF-8 bytes");
  }
  return list;
}

const sha256 = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest();

function matchesAnySecret(token: string, secrets: readonly string[]): boolean {
  const tokenHash = sha256(token);
  let matched = false;
  for (const secret of secrets) {
    // Hashes have equal length and the loop never stops early, so timing reveals nothing about the secrets.
    if (timingSafeEqual(tokenHash, sha256(secret))) matched = true;
  }
  return matched;
}

const draftCookieNames = (): string[] => [
  DRAFT_COOKIE_NAME,
  FRAMED_DRAFT_COOKIE_NAME,
  ...(isInsecureDevCookie() ? [DEV_DRAFT_COOKIE_NAME] : []),
];

const jarOf = (ctx: SessionContext) => ("cookies" in ctx ? ctx.cookies : ctx);

function writeDraftCookie(ctx: SessionContext, value: string, maxAge: number, options?: DraftModeEnableOptions): void {
  if ((options as { secure?: unknown } | undefined)?.secure !== undefined) {
    throw new Error(
      'Draft cookie option "secure" was removed: draft cookies are always Secure, except on the dev server over plain HTTP.',
    );
  }
  const { sameSite = "lax", partitioned } = options ?? {};
  const devPlain = sameSite !== "none" && !partitioned && isInsecureDevCookie();
  if (devPlain) removeDraftCookie(ctx);
  const name = partitioned ? FRAMED_DRAFT_COOKIE_NAME : devPlain ? DEV_DRAFT_COOKIE_NAME : DRAFT_COOKIE_NAME;
  setCookie(jarOf(ctx), name, value, { httpOnly: true, sameSite, path: "/", secure: !devPlain, partitioned, maxAge });
}

/** In a frame of another site a browser only takes a line with SameSite=None, and elsewhere it takes that one too. */
function removeDraftCookie(ctx: SessionContext): void {
  for (const name of draftCookieNames()) {
    if (!readCookie(ctx, name)) continue;
    const isPlain = name === DEV_DRAFT_COOKIE_NAME;
    const partitioned = name === FRAMED_DRAFT_COOKIE_NAME;
    clearCookie(jarOf(ctx), name, { httpOnly: true, ...(!isPlain && { sameSite: "none", partitioned }) });
  }
}

function markDraft(ctx: SessionContext, enabled: boolean): void {
  if ("cookies" in ctx) (ctx as { draft?: boolean }).draft = enabled;
  const local = draftScope.getStore();
  if (local) local.enabled = enabled;
  const reqScope = getRequestScope();
  if (reqScope) reqScope.draft = enabled;
}

export function runWithDraft<T>(enabled: boolean, fn: () => T): T {
  const existing = draftScope.getStore();
  if (existing) {
    existing.enabled = enabled;
    return fn();
  }
  return draftScope.run({ enabled }, fn);
}

export function validateDraftSecret(secret: string | readonly string[]): void {
  resolveDraftSecrets(secret);
}

export const draftMode = {
  /** Turns drafts on for this browser when `token` is the draft secret. Returns whether it did. */
  enable(ctx: SessionContext, token: string, options?: DraftModeEnableOptions): boolean {
    if (typeof token !== "string") {
      throw new Error("draftMode.enable(ctx, token, options?) requires a preview token matching the draft secret");
    }
    const secrets = resolveDraftSecrets(options?.secret);
    if (!matchesAnySecret(token, secrets)) return false;
    const maxAge = options?.maxAge ?? 3600;
    if (!Number.isFinite(maxAge) || maxAge <= 0) {
      throw new RangeError("maxAge must be a positive finite number");
    }
    const expires = String(Date.now() + maxAge * 1000);
    writeDraftCookie(ctx, signValue(expires, secrets, DRAFT_COOKIE_NAME), Math.ceil(maxAge), options);
    markDraft(ctx, true);
    return true;
  },

  /** Turns drafts off, also in the frame of a CMS that turned them on with `partitioned`. */
  disable(ctx: SessionContext): void {
    removeDraftCookie(ctx);
    markDraft(ctx, false);
  },

  verify(request: Request, options?: DraftModeOptions): boolean {
    refuseInSharedWork("draft");
    const secrets = resolveDraftSecrets(options?.secret, options?.allowDevFallback);
    return draftCookieNames().some((name) => {
      const value = readCookie(request, name);
      const expires = value && verifyValue(value, secrets, DRAFT_COOKIE_NAME);
      return Boolean(expires) && Number(expires) > Date.now();
    });
  },

  isEnabled(ctx?: { draft?: boolean }): boolean {
    // A draft is never kept for everybody.
    if (getSharedWork()?.page) return false;
    refuseInSharedWork("draft");
    const scope = getRequestScope();
    if (typeof ctx?.draft === "boolean") return ctx.draft;
    return (draftScope.getStore()?.enabled ?? scope?.draft) === true;
  },
};
