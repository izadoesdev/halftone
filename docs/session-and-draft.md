# Sessions, Password Login, and Draft Mode

Store revocable server-backed sessions, flash messages, Argon2id password logins, and draft preview cookies using Bun's built-in primitives.

```ts
// sessions.ts
import { redirect, type Context } from "bloodjet";
import { createSession, loginWithPassword } from "bloodjet/session";
import { findUserByEmail } from "./users"; // your database query: id, email, role, passwordHash

export const sessions = createSession<{ userId: string; email: string; role: string }>({
  store: "main", // required: a name for .data/sessions/main.sqlite, ":memory:", sqliteSessionStore(), sqlSessionStore(url), or custom SessionStore
  maxAge: 60 * 60 * 24 * 7,
  absoluteMaxAge: 60 * 60 * 24 * 30,
  rolling: true, // a store that takes more than two seconds can miss a renewal, and the session then ends earlier
});

export async function loginAction(req: Request, ctx: Context) {
  const form = await req.formData();
  const res = await loginWithPassword(sessions, ctx, {
    email: String(form.get("email") ?? ""),
    password: String(form.get("password") ?? ""),
    findUser: findUserByEmail,
    toSession: (u) => ({ userId: u.id, email: u.email, role: u.role }),
    ephemeral: !form.has("remember"),
  });
  if (!res.ok) return { error: res.error }; // constant-time verify via Bun.password; always "Invalid email or password"
  await sessions.flash(ctx, "notice", "Welcome back.");
  return redirect("/account/");
}
```

Limit how often somebody can try a password, as the [login page in Rate Limiting](./ratelimit.md) does.

Change who is signed in from a form or an API call, never from a plain link: another website can trigger a link, and soft navigation can't tell its new cookie from a renewed session.

Let editors see drafts with a page that asks for the preview key. Set `BLOODJET_DRAFT_SECRET` to a random string of at least 32 bytes (`openssl rand -base64 32`); if you set `Site.draftSecret` instead, also pass it as `{ secret }`:

```tsx
import { redirect, type Context, type Page } from "bloodjet";
import { draftMode } from "bloodjet/draft";
import { fail, formAction, type FormResult } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";

export const previewPage: Page = {
  path: "/preview/",
  meta: { title: "Preview", robots: { index: false } },
  render: ({ result }: Context<string, FormResult>) => (
    <main>
      <Form>
        <label>Preview key <input name="key" type="password" required /></label>
        {result?.errors?.key && <p role="alert">{result.errors.key[0]}</p>}
        <button type="submit">Show drafts</button>
      </Form>
    </main>
  ),
  action: formAction((data, ctx) => {
    if (!draftMode.enable(ctx, String(data.key ?? ""))) return fail({ key: "This key is wrong." });
    return redirect("/blog/");
  }),
};
```

- **Never put the key in an address**, such as `/preview?token=...`. Addresses stay in the browser history, in the logs of servers and proxies, and in links that people share. Let the preview button of your CMS open `/preview/`; the browser can remember the key like a password, and drafts stay on for an hour (`maxAge`).
- If your editors sign in to the site, nobody has to know the key: check the role in the action and pass `Bun.env.BLOODJET_DRAFT_SECRET` to `enable()` yourself.
- For a CMS that shows your site in a frame, pass `{ sameSite: "none", partitioned: true }`.
- `draftMode.disable(ctx)` in an action turns drafts off again, also in such a frame.

## Reference

| API | Behavior |
| --- | --- |
| `store` (required) | Server-backed session store: pass a name (`"main"` is the SQLite file `.data/sessions/main.sqlite`, for all processes of one server: [the data of a site](deploy.md#the-data-of-a-site)), `":memory:"`, `sqliteSessionStore()`, `sqlSessionStore(DATABASE_URL)` for Postgres, or a custom `SessionStore`. Only the `SHA-256` hash of the random 256-bit session ID is stored on the server; cookie-only sessions and AES/HMAC cookie sealing are not supported. |
| `get` / `set` / `regenerate` | `set()` preserves `userId`, `absoluteMaxAge`, and `ephemeral`, rotates the session ID when `userId` changes, and never resurrects a revoked session. Call `regenerate(ctx, data, { ephemeral? })` on login or privilege change. Without a `userId` it keeps the one the session had, so that `revokeAll` finds it. When the same person goes on with a session that was alive in this request, also if only `visitor` read it, and that was ended meanwhile, neither writes a new one, and they are signed out. That is also so after `revokeAll(userId)` in the same request, so pass `except: ctx` to keep theirs. Two sites with logins of their own need [a host each](./sign-in.md#who-a-visitor-is). `createSession({ name })` keeps only their sessions apart. |
| `clear` / `revokeAll` | `clear(ctx)` deletes the server record and expires the cookie. `revokeAll(userId, { except?: ctx })` revokes all devices on server stores, also a session that another request starts from one of them meanwhile. After a password change, save the new hash before you call it, or whoever knows the old one can sign in again. A custom store returns the ids of all sessions it found from `deleteByUser()`, and an empty list only when a look that began after the call saw none. Both end the [live connections](./realtime.md#signing-out) of those sessions. Deleting the cookie by hand ends neither. |
| `flash` / `consumeFlash` | Async one-time Post/Redirect/Get notices. With a session they are stored inside its record. A visitor without one carries them in an own `HttpOnly` cookie for 5 minutes, sealed with the key of the build, so nobody can read, change or invent them, and nobody can fill the store. All of them together must fit into about 2.9 KB there; more throws an error. That visitor can see the same notice again by going back to the old cookie, so use it to say something, not to grant something. |
| `hashPassword` / `normalizeEmail` | Argon2id password hashing via `Bun.password` and email normalization. `loginWithPassword` strips `passwordHash` from `res.user`. It calls `findUser` once more before the browser gets its session, so that an old password gets nobody in while it is being changed: save the new hash first, then call `revokeAll(userId)`. If you compare passwords yourself, do the same after `regenerate()`. |
| Cookies & `bloodjet/draft` | Session and draft cookies always use `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure`, and `__Host-` in production (loopback HTTP dev uses the unprefixed name automatically; there is no `secure: false` option). `draftMode.enable(ctx, token, options?)` compares the token in constant time with the draft secret. When it is right, it sets the cookie and returns `true`; otherwise it changes nothing and returns `false`. Every session/flash/draft access marks the response private (`Cache-Control: private, no-store`). Verified draft cookies bypass `revalidate` caches, set `ctx.draft = true` / `draftMode.isEnabled()`, and send `noindex`. |
