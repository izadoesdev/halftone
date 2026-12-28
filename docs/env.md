# Environment Variables

Validate environment variables when your application starts. Use a required setting when the server cannot run without a database URL or a signing secret.

## Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts`.

```ts
import { defineEnv, e } from "bloodjet/env";

const env = defineEnv({
  server: { PORT: e.number({ int: true, default: 4381 }) },
  public: { PUBLIC_CITY: e.string({ default: "Amman" }) },
});
console.log(env.PORT, env.PUBLIC_CITY);
```

With neither variable set, this prints `4381 Amman`. Set `PORT` to a nonnumeric value and rerun the example to see the validation error.

## Server and public values

Use `defineEnv` from `bloodjet/env`. Declare server values under `server`. Only names beginning with `PUBLIC_` belong under `public`. Use `e.secret()` for required secrets and keep those values on the server.
