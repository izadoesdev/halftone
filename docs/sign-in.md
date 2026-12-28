# Sign-In & Authentication

Add email/password, Google, and GitHub sign-in with [Better Auth](https://better-auth.com) and 0 B of client JS on sign-in pages.

```sh
bun add better-auth   # add `pg` too for PostgreSQL
```

Create `auth.ts` (lazy-init in `getAuth()` so `bloodjet build` never opens the database; memoize `pg.Pool` on `globalThis`, not `bun:sqlite`):

```ts
import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";

function createAuth() {
  const db = new Database(process.env.AUTH_DB_PATH ?? "auth.sqlite", { create: true });
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
  return betterAuth({
    database: db, // or memoized `new Pool({ connectionString: process.env.DATABASE_URL })` from "pg"
    basePath: process.env.AUTH_BASE_PATH ?? "/api/auth",
    baseURL: process.env.BETTER_AUTH_URL ?? {
      allowedHosts: (process.env.AUTH_ALLOWED_HOSTS ?? "localhost:*,127.0.0.1:*").split(","),
      fallback: "http://127.0.0.1:4381",
      protocol: process.env.AUTH_PROTOCOL === "https" ? "https" : "auto",
    },
    trustedOrigins: (process.env.AUTH_TRUSTED_ORIGINS ?? "http://localhost:*,http://127.0.0.1:*").split(","),
    advanced: { trustedProxyHeaders: process.env.AUTH_TRUST_PROXY === "1", useSecureCookies: process.env.AUTH_PROTOCOL === "https" ? true : undefined },
    secret: process.env.BETTER_AUTH_SECRET ?? "dev-only-change-me-at-least-32-chars!!",
    emailAndPassword: { enabled: true },
    socialProviders: {
      github: { clientId: process.env.GITHUB_CLIENT_ID ?? "", clientSecret: process.env.GITHUB_CLIENT_SECRET ?? "" },
      google: { clientId: process.env.GOOGLE_CLIENT_ID ?? "", clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "" },
    },
  });
}

let instance: ReturnType<typeof createAuth> | undefined;
let ready: Promise<void> | undefined;
export async function getAuth() {
  instance ??= createAuth();
  ready ??= getMigrations(instance.options).then((m) => m.runMigrations());
  await ready;
  return instance;
}
```

Mount `api/auth/[...all].ts` (register OAuth callbacks at `https://<host>/api/auth/callback/{github,google}`):

```ts
import { getAuth } from "../../auth";
export const GET = async (req: Request) => (await getAuth()).handler(req);
export const POST = async (req: Request) => (await getAuth()).handler(req);
```

Forward Better Auth's `Set-Cookie` headers on `redirect()` in `site.tsx`:

```tsx
import { redirect, unauthorized, type Context, type Site } from "bloodjet";
import { getAuth } from "./auth";

const redirectWithCookies = (to: string, res: Response) =>
  redirect(to, 303, res.headers.getSetCookie().map((c): [string, string] => ["Set-Cookie", c]));

export default {
  pages: [
    {
      path: "/login/",
      meta: { title: "Sign in" },
      render: ({ result }: Context<string, { error?: string }>) => (
        <main>
          {result?.error && <p role="alert">{result.error}</p>}
          <form method="post">
            <input name="email" type="email" required /><input name="password" type="password" required />
            <button type="submit">Sign in</button>
            <button type="submit" name="provider" value="github" formNoValidate>GitHub</button>
          </form>
        </main>
      ),
      async action(req) {
        const auth = await getAuth();
        const form = await req.formData();
        const provider = String(form.get("provider") ?? "");
        if (provider === "github" || provider === "google") {
          const res = await auth.api.signInSocial({ body: { provider, callbackURL: "/account/" }, headers: req.headers, asResponse: true });
          const { url } = (await res.json()) as { url?: string };
          return res.ok && url ? redirectWithCookies(url, res) : { error: "OAuth failed." };
        }
        const res = await auth.api.signInEmail({
          body: { email: String(form.get("email") ?? ""), password: String(form.get("password") ?? "") },
          headers: req.headers,
          asResponse: true,
        });
        return res.ok ? redirectWithCookies("/account/", res) : { error: "Invalid credentials." };
      },
    },
    {
      path: "/account/",
      meta: { title: "Account", robots: { index: false } },
      async render({ request: req }) {
        const session = await (await getAuth()).api.getSession({ headers: req.headers });
        if (!session) return unauthorized;
        return <main><h1>{session.user.email}</h1><form method="post"><button>Sign out</button></form></main>;
      },
      async action(req) {
        const res = await (await getAuth()).api.signOut({ headers: req.headers, asResponse: true });
        return redirectWithCookies("/login/", res);
      },
    },
  ],
} satisfies Site;
```

## Production Reference

| Requirement | Setup |
| --- | --- |
| Private routes & APIs | Never set `revalidate` on signed-in pages. Mark private pages `meta: { robots: { index: false } }`. Return `Cache-Control: private, no-store` from authenticated `api/*.ts` endpoints. |
| TLS reverse proxy | Set `BETTER_AUTH_URL=https://app.example.com` (or `AUTH_PROTOCOL=https` + `AUTH_TRUST_PROXY=1` + `AUTH_ALLOWED_HOSTS`) so cookies stay `Secure`. |
| `Site.basePath` & middleware | Set `AUTH_BASE_PATH=/app/api/auth`. Keep `/api/auth/*` outside auth-redirecting `Site.middleware` using `{ match, handle }`. |
| Previews & plugins | Set `Site.preview: true` and add preview wildcards to `AUTH_ALLOWED_HOSTS` and `AUTH_TRUSTED_ORIGINS`. `organization()` and `twoFactor()` are built into `better-auth`. Full example: `examples/sign-in/`. |
