# Observability

Log wide request events, trace errors with `X-Request-Id`, expose `/healthz` and `/readyz`, and collect Core Web Vitals.

```tsx
import type { Site } from "bloodjet";

export default {
  meta: { title: "My App" },
  observability: true, // or evlog options: { drain, enrich, keep, include, exclude, routes, plugins }
  pages: [{ path: "/", render: () => <h1>Amman</h1> }],
} satisfies Site;
```

Enrich the per-request wide event in pages, actions, `api/`, `<Defer>`, or `after()`:

```ts
import type { Context } from "bloodjet";
import { after, getRequestId, useLogger } from "bloodjet/observability";

export async function POST(_req: Request, ctx: Context) {
  ctx.log.set({ order: { id: "ord_1" } });
  after(async () => { useLogger().set({ receiptSent: true }); });
  return Response.json({ requestId: getRequestId() });
}
```

## Reference

| Feature | Behavior |
| --- | --- |
| Without `evlog` | `observability: true`, `health`, `onError`, `shutdown`, `client`, `silent`, `X-Request-Id`, and redacted server console errors work with 0 extra packages. |
| With `bun add evlog` | Enables `evlog.config.ts` (auto-loaded), wide-event `drain`/`enrich`/`keep`/`include`/`exclude`/`routes`/`plugins`/`sampling`/`redact`, and structured `createError({ message, status, why, fix, link })` JSON responses. |
| `instrumentation.ts` | Export `register()`, `onError(error, ctx)`, and `shutdown()` (or in `src/instrumentation.ts`). Catches pages, actions, `api/`, middleware, `<Defer>`, `after()`, and process errors. |
| Health & shutdown | `GET`/`HEAD` `/healthz` (`200`) and `/readyz` (`200`, or `503` on failed `health.check` or during `SIGTERM`/`SIGINT` drain up to `SHUTDOWN_TIMEOUT_MS`, default `15000` ms). Disable with `health: false`. |
| Redaction & client | Validates incoming `X-Request-Id` and auto-redacts URL passwords, Bearer tokens, PEM keys, API keys, and SSNs. Set `observability.client: "/api/telemetry"` for browser errors + Core Web Vitals (`LCP`, `CLS`, `INP`, `FCP`, `TTFB`). |
