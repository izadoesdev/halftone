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
