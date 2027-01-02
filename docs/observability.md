# Observability

Log wide request events, trace errors with `X-Request-Id`, expose `/healthz` and `/readyz`, and collect Core Web Vitals.

```tsx
import type { Site } from "bloodjet";

export default {
  visitor: null, // or who is signed in, see Sign-In
  meta: { title: "My App" },
  observability: true, // or evlog options: { drain, enrich, keep, include, exclude, routes, plugins }
  pages: [{ path: "/", render: () => <h1>Amman</h1> }],
} satisfies Site;
```

Enrich the per-request wide event in pages, actions, `api/`, `<Defer>`, or `after()`, which is the same function as in `bloodjet/server`:

```ts
import type { Context } from "bloodjet";
import { after, getRequestId, useLogger } from "bloodjet/observability";

export async function POST(_req: Request, ctx: Context) {
  ctx.log.set({ order: { id: "ord_1" } });
  after(async () => { useLogger().set({ receiptSent: true }); });
  return Response.json({ requestId: getRequestId() });
}
```

In a `cached()` loader and a page with `revalidate`, `useLogger()` still writes to the event of whoever waits for the result. It gives nothing back there, because the result goes to every visitor: `getContext()` is empty and `emit()` does nothing. With `evlog`, `fork(label, fn)` there runs `fn` with an event of its own, with the method `FORK`, the label as `operation`, and nothing about the visitor.

## Reference

| Feature | Behavior |
| --- | --- |
| Without `evlog` | `observability: true`, `health`, `onError`, `shutdown`, `client`, `silent`, and `X-Request-Id` work with 0 extra packages. The events themselves are only kept by `dev`, for its list of requests, and without what `after()` adds. |
| With `bun add evlog` | Enables `evlog.config.ts` (auto-loaded), wide-event `drain`/`enrich`/`keep`/`include`/`exclude`/`routes`/`plugins`/`sampling`/`redact`, and an event of its own for what `after()` adds, with the id of its request (`_parentRequestId`), or with the method `AFTER` and no id for what `cached()` or a page with `revalidate` gave to it, and structured `createError({ message, status, why, fix, link })` JSON responses. |
| `instrumentation.ts` | Export `register()`, `onError(error, info)`, and `shutdown()` (or in `src/instrumentation.ts`). Catches pages, actions, `api/`, middleware, `<Defer>`, `personal()` parts, `after()`, refreshes in the background, and process errors. A refresh that failed comes once, with the source `revalidate`, the route of the page and nothing about a visitor. When visitors wait for a value or page that fails, each of them has an error of their own request. A deploy target that runs a server brings it along, with `evlog.config.ts` and `evlog`. |
| Health & shutdown | `GET`/`HEAD` `/healthz` (`200`) and `/readyz` (`200`, or `503` on failed `health.check` or during `SIGTERM`/`SIGINT` drain up to `SHUTDOWN_TIMEOUT_MS`, default `10000` ms). They answer before `Site.middleware`, so a check needs no sign-in, and say only the state. All who ask `/readyz` at the same time wait for one run of `health.check`. Disable with `health: false`. |
| Not in the log | What Bun can't read as HTTP, such as `GET http:/x`, `GET *` or a method that doesn't exist. Bun answers it with a bare `400`, `501` or `505` before any code of Bloodjet or your site runs, so it gets no event and no `X-Request-Id`, and closes the connection. [Blood refuses more by itself](./deploy.md#how-bloods-answers-differ). A proxy in front can log these. |
| Errors | Bloodjet writes an error to your server's own output and sends it nowhere else. The output gets its name, message, `code`, stack and causes, those of each error inside an `AggregateError` too, and no other property. The event and the browser don't get the message: the event has the `name` and `code`, the browser the id in `X-Request-Id`. Only what you write for the visitor with evlog's `createError()` in an API route is sent to them. A message can hold a password, such as the one in the address of a database, so whoever reads the output of your server can read that too. `onError(error, info)` gets the error itself, and in `info` only `source`, `requestId`, `method` and `route`. What you send from there to another service is up to you. |
| What an event holds | The id, time, method, route such as `/order/[id]/`, status, duration, and what the page says about itself: `render`, `cache`, `aborted`. Never the address a visitor asked for, their query, headers, cookies or IP address. In `dev` it has the address, without the query. Only a `keep` or `enrich` that you set for `evlog`, and a `drain` that you write yourself, also gets the address and the headers, without cookies and `Authorization`, to choose by: the drains that come with evlog send the event alone. What you add with `log.set()` or `log.error()` goes out as you wrote it, so don't log a secret. To hide parts of it, set `redact` of evlog, which is off by default. |
| Errors nobody catches | An error of your own code that nobody catches, such as in a timer or in a promise without `await`, doesn't stop a server that has started, with or without `observability`: it is printed the same way, at most 10 in a minute, and goes to `onError` with the source `process`. The request that caused it may never get an answer, so still catch it. While the site starts or builds, such an error ends the process. To end the process in production too, call `process.exit(1)` in your own `process.on("uncaughtException")` and `process.on("unhandledRejection")`. |
| Client | Set `observability.client: "/api/telemetry"` for browser errors + Core Web Vitals (`LCP`, `CLS`, `INP`, `FCP`, `TTFB`). An incoming `X-Request-Id` is kept when it has only letters, digits, dots, dashes and underscores. |
