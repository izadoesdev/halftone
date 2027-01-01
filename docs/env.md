# Environment Variables

Validate server and public environment variables at startup with `bloodjet/env`.

```ts
import { defineEnv, e } from "bloodjet/env";

export const env = defineEnv({
  server: { PORT: e.number({ int: true, default: 4381 }), API_SECRET: e.secret({ optional: true }) },
  public: { PUBLIC_CITY: e.string({ default: "Amman" }) },
});
```

| Helper | Behavior |
| --- | --- |
| `e.string` / `e.secret` | Required unless `{ optional: true }` or `{ default }`. What you declare with `e.secret`, or with `{ secret: true }` on another helper, is a secret: a page that passes it to a browser component fails, and so does a build that writes it into a file. That search knows the escapes of HTML, JSON, Markdown and addresses, base64 and hex. It also looks at the bytes of pictures, videos, fonts and archives, but only when you build, not in `bloodjet dev`, and that takes about a second for 200 MB and ten secrets. It doesn't find a secret that is cut into pieces, compressed, as in most archives and PDFs, encrypted or hashed, or one that has odd characters and was escaped before it became base64 or hex. In a picture, video, font or archive, and in text written as UTF-16, it finds only a secret made of plain ASCII characters. Bloodjet doesn't guess from the name or the value of a variable. For a variable with a schema of your own, such as one of Zod, call `taint(env.API_KEY, "API_KEY")`. |
| `e.number` / `e.boolean` | Finite number (`{ int: true }` for integers); `true`/`1`/`yes` or `false`/`0`/`no`. |
| `e.url` / `e.enum(vals)` | Valid URL or fixed string tuple. Standard Schema v1 validators also work. |
| `public` | Only `PUBLIC_`-prefixed keys are allowed under `public`. Browser bundles may import only Bloodjet's explicit client allowlist by real path; all other Bloodjet modules and user `*.server.*` / `server/` files are refused at build time. |

## Keep `defineEnv()` in a file of its own

A secret counts as one once the code that declares it has run. So a build, also the one that `check` makes, and `dev` run each file of the site that imports `bloodjet/env` itself, even when only an API route or an `import()` inside a page uses it. An API route that gets `env` from such a file doesn't run for this. One that calls `defineEnv()` itself does, with everything else at its top.

- A variable that is missing there, such as a password that only the server has, doesn't stop a build for this, and a secret that isn't there can't get into a file.
- If such a file fails for another reason, or takes longer than five seconds, the output names it: its secrets may then be in what is built.
- An `import()` whose address is put together while the site runs isn't found, nor is a `taint()` inside a function. Call `taint()` at the top of the file with `defineEnv()`.

## Keep a file out of the browser

A file named `*.server.ts` or in a `server/` folder can't be imported by anything that runs in the browser: the build stops and names the file. For a file with another name, put this import at its top:

```ts
import "bloodjet/server-only";
```

A file that uses `personal()`, `withMeta()`, `withStyle()` or `enhance()` can't get into the browser either, because they are given code of the server. The same goes for every import that only the server has, such as `cached()` from `bloodjet/server` or `actions()` from `bloodjet/forms`. For everything else at the top of a file, such as a database that you open there, Bloodjet can't tell, so keep it in a file with the line above.

The import has no names of its own. An import of the package `server-only` is refused in the browser in the same way.
