# Sessions, Cookies, Password Login, and Draft Mode

Keep visitors signed in between requests to your site. Use a session when a visitor needs to move from a public page to a private account page.

## Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts`.

```ts
import { createSession } from "bloodjet/session";

const sessions = createSession<{ userId: string }>({
  secrets: [crypto.getRandomValues(new Uint8Array(32)).toHex()],
  store: ":memory:",
});
const cookies = new Bun.CookieMap();
await sessions.regenerate(cookies, { userId: "ada" });
console.log((await sessions.get(cookies))?.userId);
```

This prints `ada`. The temporary secret changes on every run. In a deployed app, share a persistent secret across processes.

## Configure sessions (`bloodjet/session`)

Set `BLOODJET_SESSION_SECRET` (at least 32 UTF-8 bytes) or pass `{ secrets }`. Missing or short secrets throw immediately at startup so production refuses to boot without a valid key.

```ts
import { createSession, sqliteSessionStore } from "bloodjet/session";

export type AppSession = { userId: string; email: string; authAt: number };

// Server-stored sessions (SQLite WAL — instant revocation & sign-out everywhere)
export const session = createSession<AppSession>({
  secrets: [Bun.env.BLOODJET_SESSION_SECRET!],
  store: "./data/sessions.sqlite", // or sqliteSessionStore("./data/sessions.sqlite")
  maxAge: 60 * 60 * 24 * 7,         // 7-day rolling idle timeout
  absoluteMaxAge: 60 * 60 * 24 * 30, // 30-day hard cap since login
  rolling: true,                     // refreshes after half of maxAge elapses
});
```

`store` is required so sessions cannot silently ship without revocation. Pass a SQLite file path (`"./data/sessions.sqlite"`, safe across multiple server processes on one machine), `sqliteSessionStore(...)`, or `sqlSessionStore(Bun.env.DATABASE_URL!)` for multi-host Postgres (both prune expired rows automatically in bounded batches). For stateless AES-256-GCM cookie sessions (4 KB browser limit; sign-out cannot revoke a captured cookie before expiry), pass `store: "cookie-only-unrevocable"` explicitly.

### Reading, writing, fixation defense, and sign-out

Always call `regenerate()` on login or privilege change so a pre-existing session ID cannot be fixed by an attacker.

```ts
// Inside any page render, action, middleware, or API endpoint:
const user = await session.get(ctx);
await session.set(ctx, { ...user!, email: "new@example.com" });
await session.regenerate(ctx, { userId: u.id, email: u.email, authAt: Date.now() });

// "Remember me" off (browser session cookie, still expires server-side):
await session.regenerate(ctx, data, { ephemeral: true });

// Sign out current browser:
await session.clear(ctx);

// Sign out everywhere (requires a SessionStore with deleteByUser):
await session.revokeAll(user!.userId);
// Or sign out all other devices after a password change:
await session.revokeAll(user!.userId, { except: ctx });
```

### Flash messages (Post / Redirect / Get)

Flash messages use a short-lived AES-256-GCM cookie (`${name}_flash`) so they work before login, after logout, and without colliding with concurrent session reads in other tabs.

```ts
// In a POST action before redirecting:
session.flash(ctx, "notice", "Signed out.");
return redirect("/login/");

// In the next GET render:
const flash = session.consumeFlash<{ notice?: string }>(ctx);
```

### Key rotation

Pass `[newSecret, oldSecret]` to `secrets`. New cookies encrypt/sign with `secrets[0]`; existing cookies decrypt/verify against any key in the ring and upgrade automatically on `get(ctx)`.

### Signed & encrypted cookies

```ts
import { signedCookie, encryptedCookie } from "bloodjet/session";

const theme = signedCookie<"light" | "dark">({ name: "theme", secrets: [SECRET] });
const oauthState = encryptedCookie<{ state: string; verifier: string }>({
  name: "oauth_state",
  secrets: [SECRET],
  maxAge: 600,
});
```

### Email & password login (`Bun.password`)

```ts
import { hashPassword, loginWithPassword, normalizeEmail } from "bloodjet/session";

// Signup:
const email = normalizeEmail(rawEmail);
const passwordHash = await hashPassword(rawPassword); // Argon2id (64 MiB, t=2)

// Login (constant-time dummy Argon2id verify on unknown user + auto session.regenerate):
const res = await loginWithPassword(session, ctx, {
  email: rawEmail,
  password: rawPassword,
  findUser: (e) => db.findUserByEmail(e),
  toSession: (u) => ({ userId: u.id, email: u.email, authAt: Date.now() }),
  ephemeral: !rememberMe,
});
if (!res.ok) return { error: res.error }; // Always "Invalid email or password"
// res.user has `passwordHash` stripped at runtime and in TypeScript (safe for Response.json)
```

### Reverse proxies & `__Host-` cookies

Cookies default to `HttpOnly`, `SameSite=Lax`, `Path=/`, host-only (no `Domain`), and `Secure` everywhere except plain `http://localhost` in non-production without `X-Forwarded-Proto: https` or `Forwarded: proto=https`. Set `cookie: { hostPrefix: true }` to enforce `__Host-` invariants.

## Draft previews (`bloodjet/draft`)

Set `BLOODJET_DRAFT_SECRET` (>= 32 bytes) or `Site.draftSecret`. Valid `__bloodjet_draft` cookies bypass `revalidate` caches, set `ctx.draft = true` and `draftMode.isEnabled()`, and send `Cache-Control: private, no-store` and `X-Robots-Tag: noindex, nofollow`.

```ts
import { draftMode } from "bloodjet/draft";
import { redirect, type Context } from "bloodjet";

// api/preview.ts
export function GET(request: Request, ctx: Context) {
  draftMode.enable(ctx); // pass { sameSite: "none", partitioned: true } for cross-origin CMS iframes
  return redirect("/blog/hello/");
}

// In a revalidate page render or nested CMS loader:
const isDraft = ctx.draft || draftMode.isEnabled();
```

## Runtime requirements

On Bun 1.5.0 or newer, sessions, signed and encrypted cookies, timing-safe Argon2id password login and signed draft previews need no extra dependencies. Unused modules stay unloaded and ship 0 B of client JavaScript.
