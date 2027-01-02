# Sign-In & Authentication

Add email/password, Google, and GitHub sign-in with [Better Auth](https://better-auth.com) and 0 B of client JS on sign-in pages. The code on this page is a complete site, `examples/sign-in/` in the repository.

```sh
bun add better-auth   # add `pg` too for PostgreSQL
```

Create `auth.ts` (lazy-init in `getAuth()` so `bloodjet build` never opens the database; memoize `pg.Pool` on `globalThis`, not `bun:sqlite`):

```ts
import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { redirect } from "bloodjet";
import { rateLimit } from "bloodjet/ratelimit";

// Per address, for the login page and every POST to Better Auth together: each of them can try a password.
export const loginLimit = rateLimit({ limit: 20, window: "1m", name: "login", onError: "closed" });

function openDatabase(path: string) {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  // The timeout doesn't count for this switch, which processes that start together all make on a new file.
  for (let tries = 1; ; tries++) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return db;
    } catch (err) {
      if (tries === 8) throw err;
      Bun.sleepSync(25 * tries);
    }
  }
}

/**
 * Before every route of Better Auth, for each field that says where to go next, such as `callbackURL` and `redirectTo`.
 * redirect() throws for a path that doesn't stay on this site, so nobody gets sent elsewhere.
 */
const checkAddresses = createAuthMiddleware(async ({ query, body }) => {
  for (const [name, value] of [query, body].flatMap((fields) => Object.entries(fields ?? {}))) {
    if (!/ur[il]|redirect/i.test(name)) continue;
    for (const address of [value].flat()) {
      if (typeof address !== "string" || !address.startsWith("/")) continue;
      try {
        new Headers({ Location: address }); // throws for a letter that no header can hold
        redirect(address);
      } catch {
        throw new APIError("FORBIDDEN", { message: `${name} has to be an address of this site` });
      }
    }
  }
});

const listOf = (value: string) => value.split(",").map((item) => item.trim());

function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("Set BETTER_AUTH_SECRET (>= 32 characters) before starting the server.");
  }
  const { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = process.env;
  return betterAuth({
    // Or memoized `new Pool({ connectionString: process.env.DATABASE_URL })` from "pg".
    database: openDatabase(process.env.AUTH_DB_PATH ?? "auth.sqlite"),
    basePath: process.env.AUTH_BASE_PATH ?? "/api/auth",
    // Better Auth trusts these addresses and no others. Without a setting that is your own computer, so a server needs one.
    baseURL: process.env.BETTER_AUTH_URL ?? {
      allowedHosts: listOf(process.env.AUTH_ALLOWED_HOSTS ?? "localhost,localhost:*,127.0.0.1:*"),
      protocol: process.env.AUTH_PROTOCOL === "https" ? "https" : "auto",
    },
    advanced: {
      trustedProxyHeaders: process.env.AUTH_TRUST_PROXY === "1",
      useSecureCookies: process.env.AUTH_PROTOCOL === "https" ? true : undefined,
    },
    secret,
    hooks: { before: checkAddresses },
    emailAndPassword: { enabled: true },
    // loginLimit counts by address. This one counts everybody together where no proxy names the address, so one visitor
    // could keep all others out. A GET takes no password, and its tokens are too long to guess.
    rateLimit: { enabled: false },
    socialProviders: {
      ...(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET
        ? { github: { clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_CLIENT_SECRET } }
        : {}),
      ...(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET
        ? { google: { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET } }
        : {}),
    },
  });
}

let instance: ReturnType<typeof createAuth> | undefined;
let ready: Promise<void> | undefined;

/** One process at a time, because those that start together on a new database would all create the same tables. */
async function createTables({ options }: ReturnType<typeof createAuth>) {
  options.database.exec("BEGIN IMMEDIATE");
  try {
    await (await getMigrations(options)).runMigrations();
    options.database.exec("COMMIT");
  } catch (err) {
    options.database.exec("ROLLBACK");
    throw err;
  }
}

export async function getAuth() {
  instance ??= createAuth();
  ready ??= createTables(instance);
  try {
    await ready;
  } catch (err) {
    ready = undefined; // the next request tries again
    throw err;
  }
  return instance;
}
```

Mount `api/auth/[...all].ts` (register OAuth callbacks at `https://<host>/api/auth/callback/{github,google}`):

```ts
import { getAuth, loginLimit } from "../../auth";

export const GET = async (request: Request) => (await getAuth()).handler(request);
export const POST = async (request: Request) => (await loginLimit(request)) ?? (await getAuth()).handler(request);
```

The pages, in `site.tsx`. `redirect()` has to forward the `Set-Cookie` headers of Better Auth:

```tsx
import { redirect, unauthorized, type Context, type Site } from "bloodjet";
import { fail, formAction, type FormResult } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";
import { getAuth, loginLimit } from "./auth";

const redirectWithCookies = (to: string, res: Response) =>
  redirect(
    to,
    303,
    res.headers.getSetCookie().map((cookie): [string, string] => ["Set-Cookie", cookie]),
  );

export default {
  // Better Auth renews a session that is in use. Only an answer that takes its new cookie along may ask for that.
  visitor: async ({ headers }) =>
    (await (await getAuth()).api.getSession({ headers, query: { disableRefresh: true } }))?.user.id ?? null,
  meta: { title: { default: "Acme", template: "%s · Acme" } },
  pages: [
    {
      path: "/",
      body: (
        <main>
          <h1>Acme</h1>
          <a href="/login/">Sign in</a> · <a href="/account/">Account</a>
        </main>
      ),
    },
    {
      path: "/login/",
      meta: { title: "Sign in" },
      render: ({ result }: Context<string, FormResult>) => (
        <main>
          <h1>Sign in</h1>
          {result?.formErrors?.[0] && <p role="alert">{result.formErrors[0]}</p>}
          <Form>
            <label>
              Email <input name="email" type="email" required />
            </label>
            <label>
              Password <input name="password" type="password" required />
            </label>
            <button>Sign in</button>
          </Form>
          <Form>
            <label>
              Name <input name="name" required />
            </label>
            <label>
              Email <input name="email" type="email" required />
            </label>
            <label>
              Password <input name="password" type="password" minlength={8} required />
            </label>
            <button name="intent" value="signup">
              Create account
            </button>
          </Form>
          <Form>
            <button name="provider" value="github">
              Continue with GitHub
            </button>
            <button name="provider" value="google">
              Continue with Google
            </button>
          </Form>
        </main>
      ),
      action: formAction(async (fields, ctx) => {
        const { request } = ctx;
        const blocked = await loginLimit(request, ctx);
        if (blocked) return blocked;
        const auth = await getAuth();
        const field = (name: string) => String(fields[name] ?? "");
        const options = { headers: request.headers, asResponse: true } as const;

        const provider = field("provider");
        if (provider === "github" || provider === "google") {
          const res = await auth.api.signInSocial({ body: { provider, callbackURL: "/account/" }, ...options });
          const { url } = (await res.json()) as { url?: string };
          return res.ok && url ? redirectWithCookies(url, res) : fail("This provider can't be used right now.");
        }

        // Wrong or unreadable input is a 4xx here. Only a real fault throws, such as a broken database: let it reach your log.
        const login = { email: field("email").trim(), password: field("password") };
        const res =
          field("intent") === "signup"
            ? await auth.api.signUpEmail({ body: { ...login, name: field("name").trim() }, ...options })
            : await auth.api.signInEmail({ body: login, ...options });
        return res.ok
          ? redirectWithCookies("/account/", res)
          : fail("Wrong email or password, or the account already exists.");
      }),
    },
    {
      path: "/account/",
      meta: { title: "Account", robots: { index: false } },
      async render({ request }) {
        const { api } = await getAuth();
        const { headers, response: session } = await api.getSession({ headers: request.headers, returnHeaders: true });
        if (!session) return unauthorized;
        const body = (
          <main>
            <h1>Signed in as {session.user.name}</h1>
            <p>{session.user.email}</p>
            <Form>
              <button>Sign out</button>
            </Form>
          </main>
        );
        return { body, headers }; // with the cookie of a renewed session
      },
      action: formAction(async (_fields, { request }) => {
        const res = await (await getAuth()).api.signOut({ headers: request.headers, asResponse: true });
        return redirectWithCookies("/login/", res);
      }),
    },
  ],
} satisfies Site;
```

## Who a visitor is

`visitor` in the site file tells Bloodjet whether two requests come from the same person. **Return the same text for the same person, another text for anybody else, and null when nobody is signed in.**

```js
visitor: sessions, // what your createSession() returned
visitor: async ({ headers }) =>
  (await auth.api.getSession({ headers, query: { disableRefresh: true } }))?.user.id ?? null, // Better Auth
visitor: null, // nobody signs in here
```

It keeps what one person sees or types away from the next one at the same browser, in [moves between pages](./navigation.md#sign-in-and-sign-out), forms and [live connections](./realtime.md#signing-out). It never lets anybody in: check that in middleware, `render`, `action` and `auth` as before.

- `bloodjet check`, the build and the start of a server fail without the line when the site makes pages for each visitor, takes forms and has sessions, or lets only some visitors join a live channel. The error shows the line to add.
- It runs once for a request that isn't answered with a page for everybody, and again when the answer sets cookies or changes the session: about the cookies that the browser may have then, which are up to four ways when two of one name came. Its request has the headers and address of the visitor's, and no body.
- **With a signed token, such as from Clerk or Supabase, return the user id in it**, never the token. A token is renewed every minute or hour, and each new text loads every open page again.
- If pages also depend on the organization or role that is chosen, put it into the text: `` `${user.id} ${user.orgId}` ``.
- `sessions` also tells guests with a session apart. With `null` for guests, two of them one after the other at the same browser are the same nobody.
- When the function throws or gives no answer in two seconds, nobody knows who it is. Pages are shown and the next move is a full load, but a form or live connection of an open page gets a 503 and can be tried again.
- When a script in the browser signs somebody in by itself, such as that of Clerk, the site learns of it with its next request. If they sign out in another tab before that one has its answer, the tab that waits for it can show them until this browser asks for another page made for each visitor.
- With a sign-out that another site starts, the browser may not send the login: with a `POST`, such as from SAML, or with any request when your login cookie is `SameSite=Strict`. Take the user from the message and call `sessions.revokeAll(userId)`, because deleting the cookie alone ends no session and no live connection. Open tabs can then load and send nothing more as that user, but they keep showing what they had until this browser asks for a page made for each visitor from a page of your own. The redirect after the sign-out doesn't count, because browsers still say that it comes from the other site.
- **Two sites with logins of their own need a host each**, such as `shop.example.com` and `help.example.com`. A browser sends its cookies to everything on one host, also to other ports and paths, so there each of the two would tell it that somebody else is here: open pages load again, and a form asks to be sent again. Session names of their own don't change that. On one host both take their login from the same place and have the same `visitor`, or the one where nobody signs in has `visitor: null`.
- A browser doesn't say for which path or domain it got a cookie. If it has the login for another one than your answer writes, such as one that a neighbour host set for the whole domain, open pages can take the visitor for the wrong one until the next request puts that right. Nobody sees another's page by it, because each page is made for what its own request says. A name with `__Host-`, as `createSession()` has it, can't be set from elsewhere.
- `getSessionCookie` of Better Auth doesn't ask the database, but it returns the token of a session, so signing in again counts as somebody else. It also needs your `cookiePrefix`, and returns null without a word if that is wrong.

The browser gets two cookies while somebody is signed in: `__Host-bj_visitor`, which scripts can read, and `__Host-bj_visitor_key`, which they can't. The first one is made from the text with the second as its key, so it doesn't show the id and can't be used to try out ids. It is different for every login. Two browsers have the same one only if they send the same `Authorization` header and no cookies.

A form of a page for everybody runs as whoever sends it, also what a guest typed before they signed in. One of a page made for one visitor runs only for them, and "nobody" counts as one: what a guest typed there is not sent for somebody who signed in since.

## Production Reference

| Requirement | Setup |
| --- | --- |
| Signing secret | Set `BETTER_AUTH_SECRET` to a random string of at least 32 characters (e.g. `openssl rand -base64 32`); startup throws if missing or shorter. |
| Password guessing | `loginLimit` counts the login page and every `POST` to `/api/auth/*` together, also resetting a password and signing up. Its count is kept in one process; with several, or to limit each account too, see [Rate Limiting](./ratelimit.md). |
| PostgreSQL | Give `database` a `Pool` of `pg` that you keep on `globalThis`. In `createTables()`, a client of that pool holds an advisory lock instead of the transaction: call `pg_advisory_lock` with a number of your choice before `getMigrations()`, and `pg_advisory_unlock` with the same client and number at the end, also after an error. |
| Private routes & APIs | Protect a page with a session check in its `render` or with `Site.middleware`; a static page needs the middleware. Never set `revalidate` on signed-in pages. `meta: { robots: { index: false } }` only hides a page from search engines. Return `Cache-Control: private, no-store` from authenticated `api/*.ts` endpoints. |
| Staying signed in | A session lasts 7 days, and Better Auth renews it once a day when you ask for it. The browser learns of that only by the new cookie, so send its `headers` along wherever you ask, as `/account/` does, or everybody is signed out after 7 days. Where no answer can take a cookie along, as in `visitor` and in the `auth` of `createRealtime()`, ask with `query: { disableRefresh: true }`. |
| Live connections | Call `rt.revoke()` at every sign-out, as in [Signing out](./realtime.md#signing-out). Otherwise a WebSocket stays open for up to a minute. If you turn on `cookieCache`, ask with `query: { disableCookieCache: true }` in the `auth` of `createRealtime()`: the cached cookie goes on saying yes after a sign-out. |
| Your address | Set `BETTER_AUTH_URL=https://app.example.com`. Cookies are then `Secure`. Without it only `localhost` and `127.0.0.1` work, and signing in on a server fails with `Host … is not in the allowed hosts list`. A request can say where a visitor goes next, as with `callbackURL` and `redirectTo`: `checkAddresses` in `auth.ts` and Better Auth refuse any that would leave this site. The answer is `403`. Keep `checkAddresses` when you change the options. |
| TLS reverse proxy | Set `origin: "https://app.example.com"` in the site file: without it, the server sees plain `http` and answers forms from older browsers with `403`. Set `trustProxy: 1` there too, or all visitors share one limit for signing in. For several hosts, use `AUTH_PROTOCOL=https` + `AUTH_ALLOWED_HOSTS` + `AUTH_TRUST_PROXY=1` instead of `BETTER_AUTH_URL`, and only if your proxy overwrites `X-Forwarded-Host` and `X-Forwarded-Proto` on every request and nobody can reach the server without it. Otherwise a visitor chooses these values. |
| `Site.basePath` & middleware | Set `AUTH_BASE_PATH=/app/api/auth`. Keep `/api/auth/*` outside auth-redirecting `Site.middleware` using `{ match, handle }`. |
| Previews & plugins | Set `Site.preview: true` and add the preview hosts to `AUTH_ALLOWED_HOSTS`, such as `*.preview.example.com`. `organization()` and `twoFactor()` are built into `better-auth`. |
