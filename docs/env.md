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
| `e.string` / `e.secret` | Required unless `{ optional: true }` or `{ default }`. `e.secret` is server-only and redacted from logs. |
| `e.number` / `e.boolean` | Finite number (`{ int: true }` for integers); `true`/`1`/`yes` or `false`/`0`/`no`. |
| `e.url` / `e.enum(vals)` | Valid URL or fixed string tuple. Standard Schema v1 validators also work. |
| `public` | Only `PUBLIC_`-prefixed keys are allowed under `public`. |
