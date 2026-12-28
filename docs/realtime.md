# Realtime (`bloodjet/realtime`)

Push live HTML or JSON updates over WebSockets or SSE with zero client code via `<Live>`, or connect from islands with `bloodjet/realtime/client`.

```ts
// channels.ts
import { createRealtime } from "bloodjet/realtime";

export const rt = createRealtime({
  // auth: sessions.get,       // when set, channels require auth unless `public: true`
  // redis: Bun.env.REDIS_URL, // multi-process fan-out, replay, and revocation via Bun.redis
});
export const ticker = rt.channel<{ sym: string }, { html?: string }>("ticker:[sym]", { history: 20 });
```

```tsx
// site.tsx
import type { Site } from "bloodjet";
import { Live } from "bloodjet/realtime";
import { rt, ticker } from "./channels";

export default {
  realtime: rt,
  pages: [{
    path: "/prices/",
    body: <Live channel={ticker} params={{ sym: "BTC" }} mode="update" rewind={1}><strong>$95,000</strong></Live>,
  }],
} satisfies Site;
```

Publish from any `api/*.ts` or page `action`:

```tsx
import { ticker } from "../channels";

export async function POST(req: Request) {
  const { sym, price } = await req.json();
  return Response.json({ id: await ticker.publishHtml({ sym }, <strong>{price}</strong>) });
}
```

## Reference

| API / Option | Behavior |
| --- | --- |
| `<Live>` modes | `"update"` (default), `"replace"`, `"append"`, `"prepend"`, `"remove"`, `"text"`. Pass `max={50}` to cap feeds, `transport="sse"` for SSE, `rewind={N}` to replay history. Plain strings insert as text (`textContent`, never altered on the wire). `publishHtml(vnode)` renders trusted app JSX without stripping (`dangerouslySetInnerHTML` inside JSX is the app's responsibility). Raw `{ html }` payloads in `publish()`/`reply()` are sanitized on the server with the strict allowlist `sanitizeHtml()` (exported from `bloodjet/server` and `bloodjet/content`), dropping all comments, non-allowlisted tags (`script`, `style`, `svg`, `math`, `iframe`, `form`, `meta`, `noscript`, etc.), non-allowlisted attributes (`on*`, etc.), and non-allowlisted URL schemes. |
| Auth & revocation | Pass `auth: sessions.get` on `createRealtime()` and optional `authorize({ auth, params })` per channel. Periodic recheck is **on by default** (`recheckMs: 60_000`, pass `false` to disable): it reruns `auth` passively without renewing rolling session expiry (one shared lookup per session, staggered across sessions) and `authorize` for WS and SSE. Revoke in DB then call `await rt.revoke({ userId })` for instant kick; without calling `revoke()`, a revoked or expired visitor can receive messages for at most **`recheckMs` (default 60s)**, or **`2 × recheckMs` (120s)** during a transient auth-store outage. Rotated sessions close (`4101`/SSE EOF) and auto-reconnect with the current cookie + replay. Same-origin checks are on by default (`allowedOrigins`, `requireOrigin`). |
| Island client | `import { connect } from "bloodjet/realtime/client"` → `const room = connect("/_bloodjet/rt", { onStatus }).join("org:acme", { rewind: 20, onMessage, onResync, onRevoked })` + `room.send(data)`. Multiplexes over one WebSocket with replay and backoff. |
| Standalone SSE | `import { sse } from "bloodjet/realtime"` → `sse(req, async (s) => { s.send("token", { text: "Hi" }, "1"); }, { heartbeatMs: 15_000, retryMs: 3000 })`. |
