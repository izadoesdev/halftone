# Sign-In & Authentication

Add Google and GitHub sign-in to a Bloodjet site with Better Auth. Use Better Auth when you want one account system for passwords, social sign-in and sessions.

## Run an example

From the root of the Bloodjet repository, run the example app.

```sh
cd examples/sign-in
bun install
bun run dev
```

Open `/login/` and create a local account with an email and password. For Google or GitHub, register the callback URLs in step 3 and set the corresponding provider credentials.

## 1. Install

```bash
bun add better-auth
```

Bloodjet recommends [Better Auth](https://better-auth.com) for sign-in, OAuth, sessions, and account management. Mount its Web `Request`/`Response` handler under `api/auth/[...all].ts` and use plain HTML `<form method="post">` page actions so sign-in pages ship **0 B of client JavaScript**.

> Do not use `arctic` — it was deprecated in July 2026.

For PostgreSQL, also install `pg`:

```bash
bun add pg
```

> Better Auth 1.7.32 supports Bun's built-in `bun:sqlite` directly for SQLite, and `pg.Pool` for PostgreSQL. Passing `Bun.SQL` directly is not supported by Better Auth's migration runner yet.

## 2. Configure Auth & Database (`auth.ts`)

Lazy-initialize Better Auth inside `getAuth()` so `bloodjet build` never opens your database at build time, and do **not** cache a `bun:sqlite` `Database` on `globalThis` (Bun 1.5.0's `Bun.ModuleGraph` closes native `bun:sqlite` handles automatically on `bloodjet dev` reloads).

```ts
import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";

function openSqlite(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  for (let i = 0; i < 8; i++) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      break;
    } catch (err) {
      if (i === 7) throw err;
      Bun.sleepSync(25 * (i + 1));
    }
  }
  return db;
}

function createAuth() {
  const db = openSqlite(process.env.AUTH_DB_PATH ?? "auth.sqlite");
  const allowedHosts = (process.env.AUTH_ALLOWED_HOSTS ?? "localhost:*,127.0.0.1:*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const trustedOrigins = (process.env.AUTH_TRUSTED_ORIGINS ?? "http://localhost:*,http://127.0.0.1:*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return betterAuth({
    database: db,
    basePath: process.env.AUTH_BASE_PATH ?? "/api/auth",
    baseURL: process.env.BETTER_AUTH_URL ?? {
      allowedHosts,
      fallback: "http://127.0.0.1:3000",
      protocol: process.env.AUTH_PROTOCOL === "https" ? "https" : "auto",
    },
    trustedOrigins,
    advanced: {
      trustedProxyHeaders: process.env.AUTH_TRUST_PROXY === "1",
      useSecureCookies: process.env.AUTH_PROTOCOL === "https" ? true : undefined,
      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
    secret: process.env.BETTER_AUTH_SECRET ?? "dev-only-change-me-at-least-32-chars!!",
    emailAndPassword: { enabled: true },
    socialProviders: {
      github: {
        clientId: process.env.GITHUB_CLIENT_ID ?? "dev-github-id",
        clientSecret: process.env.GITHUB_CLIENT_SECRET ?? "dev-github-secret",
      },
      google: {
        clientId: process.env.GOOGLE_CLIENT_ID ?? "dev-google-id",
        clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "dev-google-secret",
      },
    },
  });
}

let instance: ReturnType<typeof createAuth> | undefined;
let ready: Promise<void> | undefined;

export async function getAuth() {
  if (!instance) instance = createAuth();
  if (!ready) ready = getMigrations(instance.options).then(({ runMigrations }) => runMigrations());
  await ready;
  return instance;
}
```

### PostgreSQL Variant

Replace `openSqlite(...)` with a `pg.Pool` memoized on `globalThis` so `bloodjet dev` reloads reuse one pool:

```ts
import { Pool } from "pg";

const g = globalThis as { __bloodjetPgPool?: Pool };
const pool = (g.__bloodjetPgPool ??= new Pool({ connectionString: process.env.DATABASE_URL }));
// Pass `database: pool` to betterAuth({ ... })
```

## 3. Mount the Auth Route (`api/auth/[...all].ts`)

```ts
import { getAuth } from "../../auth";

export async function GET(request: Request) {
  return (await getAuth()).handler(request);
}

export async function POST(request: Request) {
  return (await getAuth()).handler(request);
}
```

Register your provider callback URLs as:
- GitHub: `https://app.example.com/api/auth/callback/github`
- Google: `https://app.example.com/api/auth/callback/google`

## 4. Protect an API Route (`api/me.ts`)

Always return `Cache-Control: private, no-store` on authenticated API responses:

```ts
import { getAuth } from "../auth";

export async function GET(request: Request) {
  const auth = await getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return Response.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  return Response.json(
    { user: { id: session.user.id, email: session.user.email, name: session.user.name } },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
```

## 5. Sign-In Page, Protected Page & Sign-Out (`site.tsx`)

- Live pages (`render` without `revalidate`) always send `Cache-Control: private, no-store` and never share output between visitors. **Never** add `revalidate` to a signed-in page.
- Add `meta: { robots: { index: false } }` to private pages so they stay out of `sitemap.xml` and search engines.
- Forward Better Auth's `Set-Cookie` headers onto `redirect()` with `redirect(location, 303, ...)`.

```tsx
import { redirect, unauthorized, type Context, type Site } from "bloodjet";
import { getAuth } from "./auth";

function redirectWithCookies(location: string, from: Response) {
  return redirect(location, 303, from.headers.getSetCookie().map((c): [string, string] => ["Set-Cookie", c]));
}

export default {
  meta: { title: { default: "Acme", template: "%s · Acme" } },
  pages: [
    {
      path: "/",
      body: (
        <main>
          <h1>Acme</h1>
          <p><a href="/login/">Sign in</a> · <a href="/account/">Account</a></p>
        </main>
      ),
    },
    {
      path: "/login/",
      meta: { title: "Sign in" },
      body: null,
      render: (_req: Request, { result }: Context<string, { error?: string }>) => (
        <main>
          <h1>Sign in</h1>
          {result?.error && <p role="alert">{result.error}</p>}
          <form method="post">
            <input type="hidden" name="intent" value="signin" />
            <label>Email <input name="email" type="email" required /></label>
            <label>Password <input name="password" type="password" required /></label>
            <button type="submit">Sign in</button>
          </form>
          <form method="post">
            <input type="hidden" name="intent" value="signup" />
            <label>Name <input name="name" required /></label>
            <label>Email <input name="email" type="email" required /></label>
            <label>Password <input name="password" type="password" minlength={8} required /></label>
            <button type="submit">Create account</button>
          </form>
          <form method="post">
            <button type="submit" name="provider" value="github">Continue with GitHub</button>
            <button type="submit" name="provider" value="google">Continue with Google</button>
          </form>
        </main>
      ),
      async action(request: Request) {
        const auth = await getAuth();
        const form = await request.formData();
        const provider = String(form.get("provider") ?? "");
        if (provider === "github" || provider === "google") {
          const res = await auth.api.signInSocial({
            body: { provider, callbackURL: "/account/" },
            headers: request.headers,
            asResponse: true,
          });
          const data = (await res.json()) as { url?: string };
          if (!res.ok || !data.url) return { error: "Could not start OAuth sign-in." };
          return redirectWithCookies(data.url, res);
        }
        const intent = String(form.get("intent") ?? "signin");
        const email = String(form.get("email") ?? "").trim();
        const password = String(form.get("password") ?? "");
        const name = String(form.get("name") ?? "").trim();
        try {
          const res = intent === "signup"
            ? await auth.api.signUpEmail({ body: { email, password, name }, headers: request.headers, asResponse: true })
            : await auth.api.signInEmail({ body: { email, password }, headers: request.headers, asResponse: true });
          if (!res.ok) return { error: "Invalid credentials or account already exists." };
          return redirectWithCookies("/account/", res);
        } catch {
          return { error: "Invalid credentials or account already exists." };
        }
      },
    },
    {
      path: "/account/",
      meta: { title: "Account", robots: { index: false } },
      body: null,
      async render(request: Request) {
        const auth = await getAuth();
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session) return unauthorized;
        return (
          <main>
            <h1>Signed in as {session.user.name}</h1>
            <p>{session.user.email}</p>
            <form method="post"><button type="submit">Sign out</button></form>
          </main>
        );
      },
      async action(request: Request) {
        const auth = await getAuth();
        const res = await auth.api.signOut({ headers: request.headers, asResponse: true });
        return redirectWithCookies("/login/", res);
      },
    },
  ],
} satisfies Site;
```

## 6. Production Checklist

- **Behind a TLS proxy (`https://` outside, `http://` inside):** Set `BETTER_AUTH_URL=https://app.example.com` (or `AUTH_PROTOCOL=https` + `AUTH_TRUST_PROXY=1` + `AUTH_ALLOWED_HOSTS=app.example.com`). Without `protocol: "https"` or an `https://` `baseURL`, Better Auth falls back to non-`Secure` cookies when `fallback` is `http://`.
- **Preview addresses:** Set `Site.preview: true`, `AUTH_TRUST_PROXY=1`, `AUTH_PROTOCOL=https`, `AUTH_ALLOWED_HOSTS=app.example.com,*.preview.example.com`, and `AUTH_TRUSTED_ORIGINS=https://app.example.com,https://*.preview.example.com`.
- **Mounted under `Site.basePath` (e.g. `"/app"`):** Set `AUTH_BASE_PATH=/app/api/auth` and prefix app redirects (`/app/account/`).
- **With `Site.middleware`:** Pass `/api/auth/` through without redirecting, or scope `Site.middleware` with `{ match, handle }` so OAuth callbacks reach `api/auth/[...all].ts`.
- **Optional Better Auth plugins:** `organization()` and `twoFactor()` are built into `better-auth` (0 extra packages, 0 B client JS with HTML forms). `@better-auth/api-key` adds ~0.2 MB (1 pkg). `@better-auth/passkey` adds ~3.2 MB (24 pkgs) on the server; pair it with `bloodjet/passkey/client` via `enhance()` (Section 7) to ship ~1.4 KB brotli on `/login/` instead of ~14.4 KB brotli from `better-auth/client`.

## 7. Passkeys (`@better-auth/passkey` + `bloodjet/passkey/client`)

Let visitors sign in with a passkey on their device. Check browser support before offering a passkey alongside your other sign-in methods.

### Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts`.

```ts
import { supportsAutofill, supportsPasskeys } from "bloodjet/passkey/client";

console.log(supportsPasskeys(), await supportsAutofill());
```

Running this in Bun prints `false false`. In a browser the two checks report support for passkeys and autofill. Registration and verification still need a server.

Use Better Auth's `@better-auth/passkey` plugin on the server so passkeys share your `user` and `session` tables, and use Bloodjet's `bloodjet/passkey/client` (~1.1 KB brotli standalone) with `enhance()` in the browser so `/login/` ships ~1.4 KB brotli instead of ~14.5 KB brotli from `better-auth/client` + `@better-auth/passkey/client`, while public pages keep **0 B** of JS.

```bash
bun add @better-auth/passkey
```

Enable the plugin in `auth.ts`:

```ts
import { betterAuth } from "better-auth";
import { passkey } from "@better-auth/passkey";

export const auth = betterAuth({
  plugins: [
    passkey({
      rpID: process.env.PASSKEY_RP_ID,
      rpName: "Acme",
      origin: process.env.PASSKEY_ORIGIN,
    }),
  ],
});
```

Add `autocomplete="username webauthn"` to your email input on `/login/`, then wire `enhance()` to Better Auth's standard WebAuthn endpoints (`GET /api/auth/passkey/generate-authenticate-options`, `POST /api/auth/passkey/verify-authentication`, `GET /api/auth/passkey/generate-register-options`, `POST /api/auth/passkey/verify-registration`, `GET /api/auth/passkey/list-user-passkeys`, `POST /api/auth/passkey/delete-passkey`):

```ts
// components/passkey-login.client.ts
import {
  authenticatePasskey,
  passkeyErrorMessage,
  signalRemovedPasskey,
  supportsAutofill,
  supportsPasskeys,
} from "bloodjet/passkey/client";

export default function mount(root: HTMLElement) {
  const button = root.querySelector<HTMLButtonElement>("[data-passkey-signin]");
  const alertEl = root.querySelector<HTMLElement>("[data-passkey-error]");
  if (!button || !alertEl || !supportsPasskeys()) return;

  async function run(autofill: boolean) {
    const options = await (await fetch("/api/auth/passkey/generate-authenticate-options")).json();
    const response = await authenticatePasskey(options, { autofill });
    const res = await fetch("/api/auth/passkey/verify-authentication", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response }),
    });
    if (res.ok) return location.assign("/account/");
    if (res.status === 404) await signalRemovedPasskey(options.rpId, response.id);
    throw new Error("Passkey sign-in failed.");
  }

  button.hidden = false;
  button.addEventListener("click", async () => {
    alertEl.hidden = true;
    try {
      await run(false);
    } catch (err) {
      alertEl.textContent = passkeyErrorMessage(err);
      alertEl.hidden = false;
    }
  });

  supportsAutofill().then((ok) => { if (ok) void run(true).catch(() => {}); });
}
```

- Calling modal `authenticatePasskey(options)` automatically aborts any pending conditional autofill request.
- Use `passkeyErrorMessage(err)` to show a clear message when the user cancels (`NotAllowedError` / `AbortError`) or already registered the device (`InvalidStateError`).
- Call `signalRemovedPasskey(rpId, credentialId)` after deleting a passkey or if server verification fails after `registerPasskey()` so password managers hide stale credentials.
- See `examples/sign-in/` for the complete runnable app tested with a real Chromium virtual authenticator.
