# Observability

Observability in Bloodjet is opt-in and zero-cost when unused (0 B client JS, not loaded at startup, no per-request work).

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
  pages: [/* ... */],
} satisfies Site;
```

Without `evlog` installed, `observability: true` prints a short sanitized dev request line and errors (never bodies, headers, or query values) while keeping request IDs, `onError`, OpenTelemetry, `/healthz`, `/readyz`, graceful shutdown, and browser telemetry working.

## Wide events: `ctx.log` & `useLogger()`

Every HTTP request emits **one** wide event when the response (or streamed `<Defer>` body) finishes or aborts, including `route` (pattern, e.g. `/posts/[slug]/`), `render` (`static` | `live` | `shared` | `api` | `redirect` | `error`), `cache` (`hit` | `miss` | `stale`), `status`, `durationMs`, `requestId`, `aborted` (on client disconnect), and `traceId`/`spanId`/`traceFlags` when OpenTelemetry is active.

Access the typed request logger via `ctx.log` in pages, actions, `api/` endpoints, and middleware, or `useLogger()` from `bloodjet/observability` anywhere deeper in the call stack — including inside streamed `<Defer>`, `after()` (automatically forked with `_parentRequestId`), `revalidate`, and `trackJob()`.

```ts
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
- Structured `evlog` errors (`createError({ message, status, why, fix, link })`) return safe JSON `{ message, why, fix, link, status, requestId }` from `api/` endpoints and render `Why`/`Fix`/`Docs` on the dev error screen. Production never exposes internal messages or stack traces for unexpected errors.

## Error hook, OpenTelemetry, health, shutdown & browser vitals

- Create `instrumentation.ts` (or `src/instrumentation.ts`) with `register()`, `onError(error, ctx)`, and `shutdown()`. `onError` catches pages, `Page.error` boundaries, streamed `<Defer>`, actions, `api/`, middleware, revalidation, `after()`/`trackJob()`, and process errors; hook failures are isolated and never stall responses.
- Install `@opentelemetry/api` + `@opentelemetry/sdk-node` and start `NodeSDK` in `instrumentation.ts` `register()` (call `sdk.shutdown()` in `shutdown()`). Bloodjet extracts W3C `traceparent`, emits stable HTTP SemConv spans, propagates context across `<Defer>` (`bloodjet.defer`), `after()`, and `trackJob(name, fn, { traceparent?, links? })`.
- `GET`/`HEAD` `/healthz` (`200 {"status":"ok"}`) and `/readyz` (`200 {"status":"ready"}`, `503 {"status":"unready"}` on failed `health.check`, `503 {"status":"draining"}` during shutdown). Disable with `health: false`.
- On `SIGTERM`/`SIGINT`, `bloodjet start` flips `/readyz` to `503`, drains open requests/streams up to `shutdownTimeoutMs` (default `10000` ms), flushes `after()` + `onError()` + `evlog` drain pipelines (slow/dead drains never block HTTP responses), and calls `shutdown()`.
- Set `observability.client: "/api/telemetry"` for opt-in browser error + Core Web Vitals (`LCP`, `CLS`, `INP`, `FCP`, `TTFB`) beacon reporting (~1.4 KB Brotli; 0 B when unset).
- In `bloodjet dev`, `/_bloodjet/mcp` `get_recent_requests` and `get_errors` expose the same wide events and structured errors to coding agents.
