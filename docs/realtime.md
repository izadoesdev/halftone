# Realtime (`bloodjet/realtime`)

Push live data updates over WebSockets or SSE with zero client code via text-only `<Live>`, or render structured data in islands with `bloodjet/realtime/client`.

```ts
// channels.ts
import { createRealtime } from "bloodjet/realtime";

export const rt = createRealtime({
  // auth: sessions.get,       // when set, channels require auth unless `public: true`
  // redis: Bun.env.REDIS_URL, // multi-process fan-out, replay, and revocation via Bun.redis
});
export const ticker = rt.channel<{ sym: string }, string>("ticker:[sym]", { history: 20 });
```

```tsx
// site.tsx
import type { Site } from "bloodjet";
import { Live } from "bloodjet/realtime";
import { rt, ticker } from "./channels";

export default {
  visitor: null, // nobody signs in here, see Sign-In
  realtime: rt,
  pages: [{ path: "/", body: <a href="/prices/">Prices</a> }, {
    path: "/prices/",
    body: <Live channel={ticker} params={{ sym: "BTC" }} mode="text" rewind={1}>$95,000</Live>,
  }],
} satisfies Site;
```

Publish data from any endpoint or page `action`:

```ts
// api/prices.ts
import type { Context } from "bloodjet";
import { ticker } from "../channels";
import { sessions } from "../sessions"; // see Sessions

export async function POST(req: Request, ctx: Context) {
  const session = await sessions.get(ctx);
  if (session?.role !== "admin") return new Response("Forbidden", { status: 403 });
  const { sym, price } = await req.json();
  return Response.json({ id: await ticker.publish({ sym: String(sym) }, String(price)) });
}
```

An endpoint is open to everybody until it checks who calls it, and what it publishes reaches every visitor of the channel.

## Signing out

A connection can stay open for hours, so somebody has to end it when its visitor signs out or loses a role.

**`auth` and `authorize` are asked every 30 seconds. A yes lasts 60 seconds from when they were asked.** So nobody gets a message more than a minute after `auth` would refuse them, also when `auth` hangs, your database is down, or the server stood still. A connection without a new yes in time ends, and the browser connects again by itself. A sign-out doesn't have to wait for that:

**With `createSession()` that happens by itself.** `sessions.clear`, `regenerate` and `revokeAll` end the connections of exactly those sessions: before your answer leaves on this server and all of its workers, and a moment later on the other servers that share `redis`. The browser connects again as whoever it is by then, so public channels go on. After `sessions.set` with other data, such as a lost role, `auth` and `authorize` are asked again at once. Your answer doesn't wait for theirs, so a message that is sent in that moment can still arrive. When it must not, call `sessions.regenerate` with the new data instead: it ends the connection first. Deleting the session cookie by hand is not a sign-out: the session is still valid for whoever has a copy, so call `sessions.clear(ctx)`.

**With any other sign-in you must call `rt.revoke()`**, because Bloodjet can't see that a session of another library or a signed token has ended:

```ts
// api/sign-out.ts
import { getAuth } from "../auth"; // see Sign-In
import { rt } from "../channels";

export async function POST({ headers }: Request) {
  const { api } = await getAuth();
  const found = await api.getSession({ headers, query: { disableRefresh: true } });
  const answer = await api.signOut({ headers, asResponse: true });
  // The session is gone by now. `{ userId: found.user.id }` ends all devices.
  if (found) await rt.revoke({ sessionId: found.session.id }).catch(console.error);
  return answer;
}
```

For that, `auth` has to return the same ids, here `{ id: found.user.id, sessionId: found.session.id }`. Call `rt.revoke({ userId })` as well when you ban somebody or take away a role, whatever stores the session.

**Change your database first, then call `rt.revoke()`.** It ends the connections that are open or being opened, and remembers nobody. The other way round, a page that comes back in between gets a yes that lasts another minute. For the same reason `auth` must not answer from a signed copy in a cookie, because that goes on saying yes after the session has ended. With `cookieCache` of Better Auth, read past it: `auth.api.getSession({ headers, query: { disableCookieCache: true } })`.

A browser also ends its connection by itself when somebody else signs in or out in any of its tabs, because the page is loaded again then. [`Site.visitor`](./sign-in.md#who-a-visitor-is) says who somebody is, and a page of one visitor never gets the messages of another. That is no replacement for the call: any other client keeps its connection until `auth` refuses it. A signed token is valid until it runs out, so there nothing else ends the connection before.

When Redis or a worker doesn't answer, a sign-out with `createSession()` waits for one second at most, succeeds, and the log says so. `rt.revoke()` waits as long and then throws, so you know that other servers may not have heard of it. Either way the connections of this server have ended by then. On the others they end when `auth` or `authorize` refuses them: after up to 30 seconds, or 60 if there is no answer. The call isn't kept for later, so `auth` has to refuse whoever must stay out.

While Redis is away, every server goes on with its own visitors: they stay, join and get what the server sends to them alone, and `auth` is asked as often as before. `publish()` fails after a few seconds, because the other servers can't get the message. A failed one may still arrive, so give it an `idempotencyKey` if you send it again within two minutes: then nobody gets it twice, and a try that succeeds means that it went out. The log says when the connection was lost and when it is back. Then `auth` is asked about each visitor again, spread out over 30 seconds at most. They stay connected, but until their turn they hear nothing, and what they send waits for the answer. After a yes they get what they missed or `onResync`. Whoever joins with `rewind`, or comes back, while Redis can't give the history gets `onResync` too. So does everybody while a server doesn't hear the others and may have missed an `rt.revoke()`, so that nobody reads from the history what was said after they were put out. Until this server is connected again, `onMessage` still takes messages from somebody who was put out on another server meanwhile, so for what must not happen then, ask your database in `onMessage` too. `publish()` runs a script on several keys at once, so Redis must allow `EVAL`, and Redis in cluster mode doesn't work. A connection that was cut without a word is noticed within 15 seconds.

## Reference

| API / Option | Behavior |
| --- | --- |
| `<Live>` modes | Realtime carries data only (no HTML injection). `<Live>` renders a `<div data-live-id>` wrapper and updates text via `textContent` only. Modes: `"text"` (default: sets `textContent` from a string/number/boolean or `{ text }`), `"append"` / `"prepend"` (inserts a text `<div>` child inside the wrapper, deduplicating on `{ id, text }` and honoring `max={N}`), `"remove"` (removes wrapper). For parameterless channels (e.g. `channel("status")`), pass `params={{}}` or omit `params` on `<Live>`, and pass `{}` as the first arg to `publish({}, data)`. Pass `max={50}` to cap feeds, `transport="sse"` for SSE, `rewind={N}` to replay history. To render structured live data as components, subscribe with `connect()` from `bloodjet/realtime/client` inside a `"use client"` island. |
| Auth | Pass `auth: sessions.get` on `createRealtime()` and optional `authorize({ auth, params, request })` per channel. When a topic fits two patterns, the narrower one decides (`dm:[id]` before `[kind]:[id]`); two patterns where neither is narrower throw. Return an `id` (or `userId`) from `auth`, so that a connection can be ended by its user. See [Signing out](#signing-out) for what ends a connection. Same-origin checks use the shared `checkOrigin()` (`origin`, exact `allowedOrigins: string[]` allowlist; WebSocket upgrades enforce `websocket: true`). |
| `rt.revoke({ userId, sessionId, exceptSessionId, channel, reconnect })` | Ends all connections that fit everything you name, on every server and worker, also those that are being let in at that moment. `sessionId` is what `auth` returned under that name. `channel` ends only that channel. With none of `userId`, `sessionId` and `channel` it throws, so an id that is missing doesn't go unnoticed. The page then loads again by itself, once and within 5 seconds, so that it shows what its visitor may still see. With `reconnect: true` it stays, and only the connection comes back at once: `auth` and `authorize` are asked again and it gets what it missed. When only a `channel` ends, `<Live>` loads the page too, and `connect()` calls `onRevoked`. Nobody is kept out for good by it: a page that connects anew is let in if `auth` says yes. With `channel` too, that starts the whole connection of everybody in that channel again, because `auth` is asked once for all channels of a page. Before somebody who was put out of a channel joins one on the same connection, `auth` is asked about them again. `await` it before you answer: nothing that is published after it reaches them on any server, if `auth` or `authorize` already says no to them by then. It throws when other servers may not have heard of it, see [Signing out](#signing-out). |
| `recheckMs` | How often `auth` and `authorize` are asked again about each open connection (default `30_000`, always on). A yes lasts twice as long, counted from the question. One question to `auth` per session, spread over time, and it doesn't extend a rolling session. Whoever is refused, or is somebody else by now, is disconnected. A question that fails or has no answer after 5 s is asked once more before the last yes runs out. After that the whole connection ends, also if only one channel's `authorize` gave no answer, and the browser comes back by itself. |
| Island client | `import { connect } from "bloodjet/realtime/client"` → `const room = connect("/_bloodjet/rt", { onStatus }).join("org:acme", { rewind: 20, onMessage, onResync, onRevoked })` + `room.send(data)`. Multiplexes over one WebSocket with replay and backoff. What you send while there is no connection isn't kept: `onError("not_sent")` says so for each message, and `onStatus` says `"open"` when you can send. Without `onError`, the browser console explains it once in dev. You don't have to wait for the answer to `join()`: the server takes a message once `authorize` has answered and what was missed has gone out, and answers `not_sent` if it lets nobody in. As with any WebSocket, a message that was on its way when the line broke can be lost without a word, so answer the ones that matter. Connect to the host the page came from. Another host has to be named in `allowedOrigins`, and it still ends the connection of a page that was made for one visitor, because it gets other cookies. With `visitor: null` there is no such page. When somebody else signs in or out in another tab, a page is hidden and loaded anew, and until it is gone its handlers can still get messages: about half a second, longer when a slow page is already on its way. A sign-out with `createSession()` ends the connection at once. |
| Lost connections | A client connects again by itself and gets what it missed, also when the page is shown again, comes back online or returns with Back. After a restart clients don't all come at once: a WebSocket waits up to 0.5 s and longer after each failure, an event stream 1 to 5 s. The histories of all channels together hold up to 50 MB in a process, and when they are full, the ones used the longest ago go. A client that missed more than the history holds, or more than `backpressureLimit` (256 KB), gets `onResync` after a random wait of up to 10 ms for each open connection (30 s at most), so that not all of them load the page together. When `authorize` or Redis fails while somebody joins, `onError("join_failed")` says so and the client asks again by itself, after up to 1 s at first and up to 30 s later. `onError("forbidden")` is final, and ends the channel at once if the connection was in it already. The server pings a quiet WebSocket after 48 s with the default `idleTimeout` of 60 s, which keeps it open behind proxies that wait 55 s or longer. Set a lower `idleTimeout` for a stricter proxy. |
| Sign-ins that renew their cookie | An open connection keeps the cookie it began with. If that is a token which runs out, such as one of 60 seconds, `auth` refuses it at the next question. The browser then connects again with its cookie of that moment and gets what it missed. |
| `maxConnections` | How many WebSockets and event streams of all visitors together one server process keeps open. By default as many as fit in half of the memory of the server or container. An event stream counts as 32 KB and a WebSocket as 48 KB, so with 512 MB there is room for 8,192 or 5,461, and with 4 GB for eight times as many. One with large cookies or many channels counts for more, and so does every WebSocket when you raise `maxPayloadLength`, the largest message a visitor may send (16 KB). With `WORKERS`, each worker counts its own and gets its share of that. Set another number on `createRealtime()` and every connection counts as one, or set `0` for no limit. The log says once when it is full. While there is room, nobody is limited. When it is full and somebody holds more than an equal share, their newest connection is closed and the newcomer gets the place, unless that would only turn the two around. Otherwise the newcomer gets a `503` with `Retry-After`. Those who still wait for a slow `auth` may be as many again, and there the address with the most gives way in the same manner. Somebody is the user when `auth` returns an `id` or `userId`, and otherwise the address (`trustProxy` counts here too, and an IPv6 network of /64 is one). So people who share an address and are not signed in share one part when it is full, such as an office. This limits what one visitor can take, not [somebody with thousands of networks](./security.md#who-we-defend-against): let your proxy or firewall limit those. What visitors haven't read yet may take another quarter of the memory. Beyond that, those who are the furthest behind are closed, and get what they missed when they come back. The operating system keeps up to about 1 MB more for somebody who doesn't read, as with every large answer of any server, and that is not counted: use a proxy that buffers, or limit the connections of an address there. Whoever is refused or closed comes back by itself, after a random time of up to 30 s; a WebSocket starts with up to 0.5 s and doubles that after each refusal. |
| Standalone SSE | `import { sse } from "bloodjet/realtime"` → `sse(req, async (s) => { s.send("token", { text: "Hi" }, "1"); }, { heartbeatMs: 15_000, retryMs: 3000 })`. |
