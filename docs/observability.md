# Observability

Log incoming requests and trace server errors back to the request that caused them. Start with the development log when a page returns an unexpected response.

## Run an example

Replace `site.tsx` in a fresh starter and run `bun run dev`.

```tsx
export default {
  observability: true,
  pages: [{ path: "/", render: () => <h1>Amman</h1> }],
};
```

Visit `/` and check the terminal for the request. The response carries an `X-Request-Id` header. Install `evlog` for structured events.

## Native evlog setup (1 command + 1 line)

```bash
bun add evlog
```

Enable it in `site.tsx` (or add `evlog.config.ts`, which Bloodjet loads automatically in both `dev` and `start`):

```tsx
import type { Site } from "bloodjet";

export default {
  meta: { title: "My App" },
  observability: true, // or pass evlog options directly: { drain, enrich, keep, include, exclude, routes, plugins }
  pages: [{ path: "/", render: () => <h1>Amman</h1> }],
} satisfies Site;
```

## What requires `evlog` vs. what works without it

Observability in Bloodjet is opt-in and zero-cost when unused (0 B client JS, not loaded at startup, no per-request work).

`evlog` is an **optional peer dependency** (`evlog` `^2.41.0`) — production installs of `bloodjet` do not pull it in unless you add it.

- **Works without `evlog`:**
  - `observability: true` (short sanitized dev request logs, `X-Request-Id`, and redacted server console errors)
  - `observability.health` (`/healthz` and `/readyz` probes)
  - `observability.onError` and `instrumentation.ts` (`register`, `onError`, `shutdown`)
  - `observability.shutdown` (graceful drain and shutdown hooks)
  - `observability.client` (browser errors + Core Web Vitals beacon)
  - `observability.silent` (suppress dev request lines)
  - OpenTelemetry (`@opentelemetry/api` spans, W3C `traceparent` propagation, `trackJob`)
- **Requires `bun add evlog`:**
  - `evlog.config.ts` (or `src/evlog.config.ts`)
  - Any `evlog`-specific key in `Site.observability`: `drain`, `enrich`, `keep`, `include`, `exclude`, `routes`, `plugins`, `sampling`, `redact`, `pretty`, `service`, `environment`, `minLevel`, `stringify` (structured wide events, drains, sampling, and `evlog` redaction pipelines)

If your site configures `evlog.config.ts` or any `evlog`-specific `Site.observability` key without `evlog` installed, `bloodjet build` and `bloodjet start` stop immediately with a single-line error naming the missing dependency and install command (`bun add evlog`), and `bloodjet dev` displays the same error in the dev error overlay.

## Wide events: `ctx.log` & `useLogger()`

Every HTTP request emits **one** wide event when the response (or streamed `<Defer>` body) finishes or aborts, including `route` (pattern, e.g. `/posts/[slug]/`), `render` (`static` | `live` | `shared` | `api` | `redirect` | `error`), `cache` (`hit` | `miss` | `stale`), `status`, `durationMs`, `requestId`, `aborted` (on client disconnect), and `traceId`/`spanId`/`traceFlags` when OpenTelemetry is active.

Access the typed request logger via `ctx.log` in pages, actions, `api/` endpoints, and middleware, or `useLogger()` from `bloodjet/observability` anywhere deeper in the call stack — including inside streamed `<Defer>`, `after()` (automatically forked with `_parentRequestId`), `revalidate`, and `trackJob()`.

```ts
import type { Context } from "bloodjet";
import { useLogger, after, trackJob, getRequestId } from "bloodjet/observability";

export async function POST(req: Request, ctx: Context) {
  ctx.log.set({ order: { id: "ord_1" } });
  ctx.log.audit?.({ action: "order.created", actor: "usr_1", outcome: "allowed" });
  after(async () => { useLogger().set({ receiptSent: true }); });
  return Response.json({ requestId: getRequestId() });
}
```

Other Bloodjet batteries (`jobs`, `session`, `ratelimit`, `api-keys`, `cache`) attach fields through the same `useLogger().set({ ... })` hook — no second logger needed.

## Safety defaults & structured errors

- Incoming `X-Request-Id` is validated against `/^[A-Za-z0-9._-]{1,128}$/` (else replaced with `Bun.randomUUIDv7()`), echoed on every response including `500`s.
- With `evlog`, Bloodjet enables all built-in redaction rules (`secrets`, `email`, `creditCard`, `jwt`, `bearer`, `apiKeys`, `privateKey`, `urlPassword`, `ipv4`, `phone`, `iban`) plus SSN, provider API key (`sk-`, `ghp_`, `AKIA`, `xox*`, `AIza`), and ANSI/OSC/bidi log-injection stripping unless overridden via `redact`.
- Without `evlog`, Bloodjet applies the same secret redaction (URL passwords like `postgres://user:pass@host/db`, Bearer tokens, PEM keys, provider API keys, SSNs, and inline `password=`/`token=`/`apiKey=`/`secret=` values) to its server console error output.
- Structured `evlog` errors (`createError({ message, status, why, fix, link })`) return safe JSON `{ message, why, fix, link, status, requestId }` from `api/` endpoints and render `Why`/`Fix`/`Docs` on the dev error screen. Production never exposes internal messages or stack traces for unexpected errors.

## Error hook, OpenTelemetry, health, shutdown & browser vitals

- Create `instrumentation.ts` (or `src/instrumentation.ts`) with `register()`, `onError(error, ctx)`, and `shutdown()`. `onError` catches pages, `Page.error` boundaries, streamed `<Defer>`, actions, `api/`, middleware, revalidation, `after()`/`trackJob()`, and process errors; hook failures are isolated and never stall responses.
- Install `@opentelemetry/api` + `@opentelemetry/sdk-node` and start `NodeSDK` in `instrumentation.ts` `register()` (call `sdk.shutdown()` in `shutdown()`). Bloodjet extracts W3C `traceparent`, emits stable HTTP SemConv spans, propagates context across `<Defer>` (`bloodjet.defer`), `after()`, and `trackJob(name, fn, { traceparent?, links? })`.
- `GET`/`HEAD` `/healthz` (`200 {"status":"ok"}`) and `/readyz` (`200 {"status":"ready"}`, `503 {"status":"unready"}` on failed `health.check`, `503 {"status":"draining"}` during shutdown). Disable with `health: false`.
- On `SIGTERM`/`SIGINT`, `bloodjet start` flips `/readyz` to `503`, drains open requests/streams up to `shutdownTimeoutMs` (default `10000` ms), flushes `after()` + `onError()` + `evlog` drain pipelines (slow/dead drains never block HTTP responses), and calls `shutdown()`.
- Set `observability.client: "/api/telemetry"` for opt-in browser error + Core Web Vitals (`LCP`, `CLS`, `INP`, `FCP`, `TTFB`) beacon reporting (~1.4 KB Brotli; 0 B when unset).
- In `bloodjet dev`, `/_bloodjet/mcp` `get_recent_requests` and `get_errors` expose the same wide events and structured errors to coding agents.
