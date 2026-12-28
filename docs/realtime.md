# Realtime (`bloodjet/realtime`)

Send updates to connected browsers without refreshing the page. Use a channel when several people need to see the same changes, such as the number of seats left at a show.

## Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts`.

```ts
import { createRealtime } from "bloodjet/realtime";

const rt = createRealtime();
const shows = rt.channel<{ city: string }, { seats: number }>(
  "shows:[city]", { history: 20 },
);
const id = await shows.publish({ city: "Amman" }, { seats: 12 });
console.log(Boolean(id));
```

This publishes a seat count to the Amman channel and prints `true` when it gets an event ID. To display updates in a browser, connect the channel to `Live`.

## Update part of a page without writing client code

```ts
// channels.ts
import { createRealtime } from "bloodjet/realtime";

export const rt = createRealtime();
export const ticker = rt.channel<{ sym: string }, { html?: string }>("ticker:[sym]", {
  history: 20, // retain recent events for reconnect replay & rewind
});
```

```tsx
// site.tsx
import { Live } from "bloodjet/realtime";
import { rt, ticker } from "./channels";

export default {
  realtime: rt,
  pages: [
    { path: "/", body: <main><h1>Static (0 B JS)</h1></main> },
    {
      path: "/prices",
      body: (
        <main>
          <Live channel={ticker} params={{ sym: "BTC" }} mode="update" rewind={1}>
            <strong>$95,000</strong>
          </Live>
        </main>
      ),
    },
  ],
};
```

Publish from any server code (`api/*.ts`, page `action`, cron job):

```tsx
// api/price.ts
import { ticker } from "../channels";

export async function POST(req: Request) {
  const { sym, price } = await req.json();
  const id = await ticker.publishHtml({ sym }, <strong>{price}</strong>);
  return Response.json({ id });
}
```

`<Live>` renders initial HTML on the server and ships `<1.5 KB` Brotli (`~590 B` with `transport="sse"`) only on pages that render it. Supported `mode` values: `"update"` (default), `"replace"`, `"append"`, `"prepend"`, `"remove"`, `"text"`. Pass `max={50}` on append/prepend feeds to cap DOM size. DOM mutations are strictly scoped inside the `<Live>` container and `<script>` tags are stripped.

Typed WebSocket and Server-Sent Events (SSE) channels built on Bun's native server and `Bun.redis`. Unused sites pay **0 B** of server load and **0 B** of client JavaScript.

## Auth, per-channel authorization, and revocation

```ts
// Pass `session.get` directly from `bloodjet/session` (rolling/rotated Set-Cookie headers are forwarded automatically):
export const rt = createRealtime<{ id: string; orgs: string[] }>({
  auth: session.get,
  recheckMs: 60_000, // optional periodic re-authorization
});

export const chat = rt.channel<{ org: string }, { from: string; text: string }, { text: string }>("org:[org]", {
  authorize: ({ auth, params }) => !!auth && auth.orgs.includes(params.org),
  history: 100,
  validate: (v): v is { text: string } => typeof (v as any)?.text === "string",
  onMessage({ auth, params, data }) {
    void chat.publish(params, { from: auth.id, text: data.text });
  },
});
```

- When `auth` is configured, channels default to **authenticated-only** unless `public: true` or custom `authorize` allows anonymous access.
- CSWSH protection enforces strict same-origin `Origin` / `Sec-Fetch-Site` checks by default (configurable via `allowedOrigins` and `requireOrigin`).
- **Two-step revocation**: revoke permission in your database/session store first, then call `await rt.revoke({ userId })` or `await chat.revoke({ org }, userId)` to kick active WebSocket (`4003`) and SSE (`event: revoked`) connections immediately across all processes.

## Interactive islands (`bloodjet/realtime/client`)

```ts
import { connect } from "bloodjet/realtime/client";

const client = connect("/_bloodjet/rt", {
  onStatus: (state) => console.log(state), // "connecting" | "open" | "reconnecting" | "closed"
});

const room = client.join<{ from: string; text: string }, { text: string }>("org:acme", {
  rewind: 20,
  onMessage: (msg) => console.log(msg),
  onResync: () => location.reload(), // fired if disconnect exceeded history buffer
  onRevoked: () => console.log("Access removed"),
});

room.send({ text: "hello" });
```

`connect()` multiplexes channels over one WebSocket, tracks event IDs for zero-miss replay, syncs heartbeats with the server's `idleTimeout`, probes half-open sockets after laptop sleep (`visibilitychange`, `online`, and pre-send expiry checks), uses jittered exponential backoff, and stops retrying on close codes `4000-4099`.

## Scaling across processes with Redis

Pass `redis: Bun.env.REDIS_URL` to `createRealtime()`. Bloodjet lazy-loads its `Bun.redis` bridge (Pub/Sub fan-out, Redis Streams `XADD`/`XRANGE` replay across restarts, `idempotencyKey` deduplication, and cross-process revocation) with zero extra dependencies.

## Standalone SSE helper

```ts
import { sse } from "bloodjet/realtime";

export function GET(req: Request) {
  return sse(req, async (stream) => {
    stream.send("token", { text: "Hello" }, "1");
  }, { heartbeatMs: 15_000, retryMs: 3000 });
}
```
