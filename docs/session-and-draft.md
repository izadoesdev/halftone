# Sessions, Cookies, Password Login, and Draft Mode

Store revocable sessions, flash messages, Argon2id password logins, and draft preview cookies with zero extra dependencies.

```ts
import { createSession, loginWithPassword } from "bloodjet/session";
import { redirect, type Context } from "bloodjet";

export const sessions = createSession<{ userId: string; email: string }>({
  secrets: [Bun.env.BLOODJET_SESSION_SECRET!], // >= 32 UTF-8 bytes; [new, old] rotates keys
  store: "./data/sessions.sqlite", // required: SQLite path, ":memory:", sqliteSessionStore(), sqlSessionStore(url), or "cookie-only-unrevocable"
  maxAge: 60 * 60 * 24 * 7,
  absoluteMaxAge: 60 * 60 * 24 * 30,
  rolling: true,
});

export async function loginAction(ctx: Context) {
  const res = await loginWithPassword(sessions, ctx, {
    email: rawEmail,
    password: rawPassword,
    findUser: (e) => db.findUserByEmail(e),
    toSession: (u) => ({ userId: u.id, email: u.email }),
    ephemeral: !rememberMe,
  });
  if (!res.ok) return { error: res.error }; // constant-time verify; always "Invalid email or password"
  sessions.flash(ctx, "notice", "Welcome back.");
  return redirect("/account/");
}
```

Enable draft previews in `api/preview.ts` (requires `BLOODJET_DRAFT_SECRET` >= 32 bytes or `Site.draftSecret`):

```ts
import { draftMode } from "bloodjet/draft";
import { redirect, type Context } from "bloodjet";

export function GET(_req: Request, ctx: Context) {
  draftMode.enable(ctx); // pass { sameSite: "none", partitioned: true } for cross-origin CMS iframes
  return redirect("/blog/hello/");
}
```

## Reference

| API | Behavior |
| --- | --- |
| `store` (required) | Pass a SQLite path (`"./data/sessions.sqlite"`, multi-process safe on one host), `":memory:"`, `sqliteSessionStore()`, `sqlSessionStore(DATABASE_URL)` for Postgres, or explicit `"cookie-only-unrevocable"` (stateless 4 KB encrypted cookie; cannot revoke before expiry). |
| `get` / `set` / `regenerate` | `set()` preserves `userId`, `absoluteMaxAge`, and `ephemeral`, rotates the session ID when `userId` changes, and never resurrects a revoked session. Call `regenerate(ctx, data, { ephemeral? })` on login or privilege change. |
| `clear` / `revokeAll` | `clear(ctx)` signs out this browser. `revokeAll(userId, { except?: ctx })` revokes all devices on server stores. |
| `flash` / `consumeFlash` | One-time AES-256-GCM flash cookie for Post/Redirect/Get notices. |
| `signedCookie` / `encryptedCookie` | Standalone typed cookies: `signedCookie<"light" \| "dark">({ name, secrets, maxAge? })`. |
| `hashPassword` / `normalizeEmail` | Argon2id password hashing and email normalization. `loginWithPassword` strips `passwordHash` from `res.user`. |
| Cookies & `bloodjet/draft` | Cookies default to `HttpOnly`, `SameSite=Lax`, `Path=/`, host-only, `Secure` (`cookie: { hostPrefix: true }` for `__Host-`). Verified draft cookies bypass `revalidate` caches, set `ctx.draft = true` / `draftMode.isEnabled()`, and send `private, no-store` + `noindex`. |
