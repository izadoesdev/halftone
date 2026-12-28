import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { getRequestScope } from "../shared/request-scope";
import { expireCookie, resolveSecrets, signedCookie, type CookieOptions, type SessionContext } from "./session";

export const DRAFT_COOKIE_NAME = "__bloodjet_draft";

export type DraftModeOptions = {
  secret?: string | readonly string[];
  allowDevFallback?: boolean;
};

export type DraftCookieOptions = Pick<CookieOptions, "sameSite" | "secure" | "partitioned"> & {
  request?: Request;
};

export type DraftModeEnableOptions = DraftModeOptions &
  DraftCookieOptions & {
    maxAge?: number;
  };

const draftScope = new AsyncLocalStorage<{ enabled: boolean }>();
let devSecret: string | undefined;

const devFallback = () => (devSecret ??= randomBytes(32).toString("base64url"));

function cookieOpts(options?: DraftCookieOptions): CookieOptions {
  return {
    httpOnly: true,
    sameSite: options?.sameSite ?? "lax",
    path: "/",
    secure: options?.secure,
    partitioned: options?.partitioned,
  };
}

function draftCookie(options?: DraftModeEnableOptions) {
  const secrets = resolveSecrets(
    options?.secret,
    "BLOODJET_DRAFT_SECRET",
    options?.allowDevFallback ? devFallback : undefined,
  );
  return signedCookie<1>({
    name: DRAFT_COOKIE_NAME,
    secrets,
    maxAge: options?.maxAge ?? 3600,
    cookie: cookieOpts(options),
    maxBytes: 512,
  });
}

function markDraft(ctx: SessionContext, enabled: boolean): void {
  if ("cookies" in ctx) (ctx as { draft?: boolean }).draft = enabled;
  const local = draftScope.getStore();
  if (local) local.enabled = enabled;
  const reqScope = getRequestScope();
  if (reqScope) reqScope.draft = enabled;
}

/** @internal */
export function runWithDraft<T>(enabled: boolean, fn: () => T): T {
  const existing = draftScope.getStore();
  if (existing) {
    existing.enabled = enabled;
    return fn();
  }
  return draftScope.run({ enabled }, fn);
}

/** @internal */
export function validateDraftSecret(secret: string | readonly string[]): void {
  resolveSecrets(secret, "BLOODJET_DRAFT_SECRET");
}

export const draftMode = {
  enable(ctx: SessionContext, options?: DraftModeEnableOptions): void {
    draftCookie(options).set(ctx, 1, { maxAge: options?.maxAge, request: options?.request });
    markDraft(ctx, true);
  },

  disable(ctx: SessionContext, options?: DraftCookieOptions): void {
    expireCookie(ctx, DRAFT_COOKIE_NAME, cookieOpts(options), options?.request);
    markDraft(ctx, false);
  },

  verify(request: Request, options?: DraftModeOptions): boolean {
    return draftCookie(options).get(request) === 1;
  },

  isEnabled(ctx?: { draft?: boolean }): boolean {
    if (typeof ctx?.draft === "boolean") return ctx.draft;
    return (draftScope.getStore()?.enabled ?? getRequestScope()?.draft) === true;
  },
};
