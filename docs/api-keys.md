# API Keys (`bloodjet/api-keys`)

Issue and verify API keys with specific permissions. Use a separate key when you need to revoke one integration’s access without affecting others.

## Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts`.

```ts
import { createApiKeys } from "bloodjet/api-keys";

const keys = createApiKeys({ db: ":memory:" });
const { key } = await keys.create({
  owner: "studio", scopes: ["shows:read"],
});
const result = await keys.verify(key, { scopes: "shows:read" });
console.log(result.ok);
```

The check prints `true` because the key grants `shows:read`. The in-memory database lasts for this run only.

## Store keys in SQLite or PostgreSQL

On Bun 1.5.0 or newer, create a key store with `Bun.SQL`. Show the key once when you issue it. Verify it in middleware, `api/` endpoints or `bloodjet/mcp`.

```ts
// keys.ts
import { createApiKeys } from "bloodjet/api-keys";
import { sqliteAtomicStore } from "bloodjet/ratelimit";

export const keys = createApiKeys<{ plan: "free" | "pro" }>({
  db: Bun.env.DATABASE_URL ?? "./data/keys.sqlite", // SQLite path, postgres:// URL, Bun.SQL, or openDb() from bloodjet/db
  prefix: ["sk_live", "rk_live"],                   // first is default; only listed prefixes verify
  secret: Bun.env.API_KEY_PEPPER,                   // optional >=32-byte HMAC-SHA256 pepper (or [new, old] for rotation)
  rateLimit: {
    limit: 60,
    windowMs: 60_000,
    store: sqliteAtomicStore("./data/rl.sqlite"),   // or redisAtomicStore(Bun.env.REDIS_URL)
    onError: "open",                                // default "open" (logged); set "closed" for 503 on store outage
  },
});
```

You can also pass a `RateLimiter` created by `rateLimit(...)` from `bloodjet/ratelimit` directly as `rateLimit`.

Issue a key once (only `create` and `replace` return `key`; never log it):

```ts
const { key, record } = await keys.create({
  owner: "org_acme",
  name: "Production CI",
  scopes: ["items:read", "items:write"],
  meta: { plan: "pro" },
  expiresInMs: 90 * 24 * 3600_000, // optional
  rateLimit: { limit: 120, windowMs: 60_000 }, // optional per-key override
});
// Show `key` to the user ONCE; store/display `record.id` and `record.start` ("sk_live_aB3x")
```

## Protecting Routes, `api/` Endpoints & MCP

```tsx
// site.tsx
import type { Site } from "bloodjet";
import { keys } from "./keys";

export default {
  middleware: { match: ["/api/v1/*"], handle: keys.middleware() },
  pages: [{ path: "/", body: <h1>Home</h1> }],
} satisfies Site;
```

```ts
// api/v1/items.ts
import type { Context } from "bloodjet";
import { keys } from "../../keys";

export async function GET(_req: Request, ctx: Context) {
  const key = ctx.locals.apiKey as { owner: string };
  return Response.json({ owner: key.owner });
}

export async function POST(req: Request) {
  // Reuses the middleware auth & rate-limit check on the same Request (no double charge)
  const auth = await keys.verify(req, { scopes: "items:write" });
  if (!auth.ok) return auth.response; // 401, 403, 429, or 503
  return Response.json({ createdBy: auth.key.owner });
}

// Expensive operations can charge higher GCRA cost (or cost: 0 to peek without spending):
// await keys.verify(req, { scopes: "ai:run", cost: 5 });
```

```ts
// api/mcp.ts — let AI agents authenticate to your site with an API key
import { createMcpHandler, defineTool } from "bloodjet/mcp";
import { keys } from "../keys";

export const POST = createMcpHandler({
  name: "acme",
  version: "1.0.0",
  auth: keys.mcpAuth({ scopes: "mcp:use" }),
  tools: [
    defineTool({
      name: "list_items",
      description: "List items for the key owner",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: (_input, { auth }) => ({ owner: (auth as { owner?: string } | undefined)?.owner }),
    }),
  ],
});
```

## Rotating, Updating, Listing & Revoking Keys

```ts
// Zero-downtime rotation: old key stays valid for 24h (clamped to its original expiry).
// Atomic single-successor guarantee: retrying replace() on an already-replaced key throws an error.
const rotated = await keys.replace(record.id, { overlapMs: 24 * 3600_000 });

// Immediate cutover (compromised key): old key stops immediately across all server processes
const urgent = await keys.replace(record.id);

// Atomic partial update: only touches the fields provided, safe under concurrent calls
await keys.update(record.id, { name: "Renamed", scopes: ["items:read"] });

// Cursor-paginated listing (limit 1..1000, default 100)
let cursor: string | undefined;
do {
  const page = await keys.list({ owner: "org_acme", limit: 100, cursor });
  for (const item of page.keys) console.log(item.id, item.start);
  cursor = page.nextCursor ?? undefined;
} while (cursor);

// Revoke one key or every key an owner holds
await keys.revoke(record.id);
await keys.revokeOwner("org_acme");
```

## Security & Failure Behaviour

API keys use the same GCRA rate limiter as `bloodjet/ratelimit` and share its `AtomicStore` interface. The module has no extra dependencies. When unused, it adds 0 B of client JavaScript and does no work at startup or on requests.

- **Format:** `<prefix>_<12-char id><43-char CSPRNG Base62 secret (256-bit)><6-char Base62 CRC32>`. Double-click selectable, scanner-friendly (`\bsk_live_[0-9A-Za-z]{61}\b`), and invalid/truncated/huge/Unicode keys fail offline in `< 1 µs` with 0 DB queries.
- **Storage & Lookup:** Looks up one row by public `id`, hashes with SHA-256 (or HMAC-SHA256 when `secret` is set), and compares in constant time with `timingSafeEqual` (including a dummy digest on unknown IDs). Plaintext keys are never stored, logged, or returned again.
- **Headers only:** Reads `Authorization: Bearer <key>` or `X-API-Key`. URL query parameters are ignored.
- **Status codes:** `401` (`WWW-Authenticate: Bearer`, generic body for missing/invalid/revoked/disabled/expired), `403` (missing scope; consumes no rate limit), `429` (`Retry-After`, `RateLimit-Policy`, `RateLimit`), `503` (`Retry-After: 5`, fail-closed when the DB is unreachable or when rate-limit `onError` fails closed).
- **Rate-limit store failures (`onError`):** Database outages during key authentication **always fail closed (`503`)**. For rate-limit store errors (e.g. Redis down), `onError` defaults to `"open"` (matching Stripe, Unkey `keys.verifyKey`, and `bloodjet/ratelimit` so a counter blip never locks out valid keys) and **always logs** via `console.error` without leaking key material. Pass `onError: "closed"` (for `503`) or a custom `(err, req) => boolean | Response` handler on cost-sensitive endpoints. If you supply a bounded `memoryAtomicStore({ onFull: "fail-closed" | "reject" })`, overflow (`AtomicStoreFullError`) fails closed (`503`) unless you explicitly pass `onError: "open"`.
- **Revocation & `lastUsedAt`:** No positive key cache -> revoking on one process stops every process on the next request. `lastUsedAt` updates asynchronously via `after()` at most once per `lastUsedIntervalMs` (default 60s), monotonically.

## Spendable Credits (Owner Ledger Recipe)

Spendable balances belong in an owner-keyed ledger table, not on the key row (so rotating keys or holding multiple keys shares one exact balance). After `keys.verify()` succeeds, deduct atomically in one statement (SQLite & Postgres):

```ts
const [row] = await sql`
  UPDATE credit_balances SET credits = credits - ${cost}
  WHERE owner = ${auth.key.owner} AND credits >= ${cost}
  RETURNING credits
`;
if (!row) return Response.json({ error: "Insufficient credits" }, { status: 402 });
```

## Using Unkey Instead

`protectKeys` and `mcpKeyAuth` accept any `KeyVerifier` (one `verify()` method). Swap the built-in store for Unkey with zero dependencies:

```ts
import { extractKey, protectKeys, mcpKeyAuth, type KeyVerifier } from "bloodjet/api-keys";

export const unkey: KeyVerifier = {
  async verify(input, opts) {
    const key = typeof input === "string" ? input : extractKey(input);
    if (!key) {
      return { ok: false, reason: "missing", headers: new Headers(), response: new Response("Unauthorized", { status: 401 }) };
    }
    const permissions = opts?.scopes
      ? typeof opts.scopes === "string"
        ? opts.scopes
        : opts.scopes.join(" AND ")
      : undefined;
    const r = await fetch("https://api.unkey.com/v2/keys.verifyKey", {
      method: "POST",
      headers: { Authorization: `Bearer ${Bun.env.UNKEY_ROOT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ key, ...(permissions ? { permissions } : {}) }),
    });
    if (!r.ok) {
      return { ok: false, reason: "unavailable", headers: new Headers(), response: new Response("Service unavailable", { status: 503 }) };
    }
    const { data } = (await r.json()) as any;
    if (!data.valid) {
      const status = data.code === "INSUFFICIENT_PERMISSIONS" ? 403 : data.code === "RATE_LIMITED" ? 429 : 401;
      const reason = status === 403 ? "forbidden" : status === 429 ? "rate_limited" : "invalid";
      return { ok: false, reason, headers: new Headers(), response: new Response(data.code, { status }) };
    }
    return {
      ok: true,
      headers: new Headers(),
      key: {
        id: data.keyId,
        prefix: "unkey",
        start: "",
        owner: data.identity?.externalId ?? "",
        name: data.name ?? "",
        scopes: data.permissions ?? [],
        meta: data.meta ?? null,
        rateLimit: null,
        enabled: true,
        expiresAt: data.expires ?? null,
        revokedAt: null,
        lastUsedAt: null,
        replacedFrom: null,
        replacedBy: null,
        createdAt: 0,
      },
    };
  },
};
```
