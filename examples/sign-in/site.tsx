import { redirect, unauthorized, type Context, type Site } from "bloodjet";
import { getAuth } from "./auth";
import PasskeyAccount from "./components/PasskeyAccount";
import PasskeyLogin from "./components/PasskeyLogin";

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
      body: <PasskeyLogin />,
      render: (request: Request, { result }: Context<string, { error?: string }>) => {
        const autofill = new URL(request.url).searchParams.get("autofill") !== "0";
        return (
          <main>
            <h1>Sign in</h1>
            {result?.error && <p role="alert">{result.error}</p>}
            <form method="post">
              <input type="hidden" name="intent" value="signin" />
              <label>Email <input name="email" type="email" autocomplete="username webauthn" required /></label>
              <label>Password <input name="password" type="password" required /></label>
              <button type="submit">Sign in</button>
            </form>
            <PasskeyLogin autofill={autofill} />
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
        );
      },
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
      body: <PasskeyAccount />,
      async render(request: Request) {
        const auth = await getAuth();
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session) return unauthorized;
        return (
          <main>
            <h1>Signed in as {session.user.name}</h1>
            <p>{session.user.email}</p>
            <PasskeyAccount />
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
