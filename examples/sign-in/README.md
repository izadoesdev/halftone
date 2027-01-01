# Sign in with Better Auth

Sign up, sign in and an account page, with the session kept in SQLite.

`BETTER_AUTH_SECRET` must be set, with 32 characters or more. Without it `/account/` answers 500 and `bun run check` fails.

```sh
bun install                  # in the root of the repository first, then here
echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)" > .env
bun run dev
```

Open `http://127.0.0.1:4381/login/`. The buttons for GitHub and Google need `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, or `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

[Sign-in guide](../../docs/sign-in.md)
