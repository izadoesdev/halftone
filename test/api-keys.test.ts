import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ApiKeyRecord,
  createApiKeys,
  extractKey,
  type KeyVerifier,
  mcpKeyAuth,
  protectKeys,
  type SqlLike,
  verifyChecksum,
} from "../src/batteries/api-keys";
import { rateLimit, sqliteAtomicStore } from "../src/batteries/ratelimit";
import { createMcpHandler, defineTool } from "../src/mcp";
import { memoryAtomicStore } from "../src/shared/atomic-store";
import { runWithRequestScope } from "../src/shared/request-scope";

const tmpRoot = mkdtempSync(join(tmpdir(), "bj-api-keys-"));
const PG_URL = process.env.TEST_POSTGRES_URL;
const PEPPER_A = "pepper-alpha-secret-material-at-least-32-bytes-long";
const PEPPER_B = "pepper-beta--secret-material-at-least-32-bytes-long";

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function tmpDb(name: string) {
  return join(tmpRoot, `${name}.sqlite`);
}

function bearerReq(key: string, url = "http://example.test/api/v1/items") {
  return new Request(url, { headers: { Authorization: `Bearer ${key}` } });
}

function base62Crc(body: string) {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let n = Bun.hash.crc32(body) >>> 0;
  let out = "";
  for (let i = 0; i < 6; i++) {
    out = chars[n % 62] + out;
    n = Math.floor(n / 62);
  }
  return out;
}

describe("api-keys format, checksum, extraction & offline rejection", () => {
  test("creates scanner-friendly keys with valid CRC32 and rejects 800 tampered variants + hostile inputs with 0 DB hits", async () => {
    let queries = 0;
    const rawSql = new Bun.SQL(":memory:");
    const countedDb: SqlLike = {
      unsafe: (q, p) => {
        if (/^SELECT /i.test(q)) queries++;
        return rawSql.unsafe(q, p);
      },
      begin: (fn) => rawSql.begin((tx) => fn(tx as unknown as SqlLike)),
      close: () => rawSql.close(),
    };

    const keys = createApiKeys({ db: countedDb, prefix: ["sk_live", "rk_live"], secret: PEPPER_A });
    const issued = await keys.create({ owner: "org_1", name: "Primary", scopes: ["read"] });
    expect(issued.key).toMatch(/^sk_live_[0-9A-Za-z]{61}$/);
    expect(issued.record.prefix).toBe("sk_live");
    expect(issued.record.start).toBe(`sk_live_${issued.record.id.slice(0, 4)}`);
    expect(verifyChecksum(issued.key, ["sk_live", "rk_live"])).toEqual({
      prefix: "sk_live",
      id: issued.record.id,
    });
    expect(verifyChecksum(issued.key, ["rk_live"])).toBeNull();

    // 800 single-character mutations across every position: 0 accepted, 0 DB hits for checksum mismatches
    queries = 0;
    let accepted = 0;
    for (let i = 0; i < 800; i++) {
      const pos = i % issued.key.length;
      const flipped = issued.key[pos] === "A" ? "B" : "A";
      const mutated = issued.key.slice(0, pos) + flipped + issued.key.slice(pos + 1);
      const res = await keys.verify(mutated);
      if (res.ok) accepted++;
    }
    expect(accepted).toBe(0);
    expect(queries).toBe(0);

    // Wrong, truncated, huge (1 MB), Unicode, null-byte, and query-param keys: 0 DB queries
    const hostile = [
      "",
      "sk_live_short",
      `sk_live_${"a".repeat(1_000_000)}`,
      `sk_live_${"🔑".repeat(40)}`,
      `${issued.key}\r\nX-Injected: 1`,
      `${issued.key}\0`,
      `rk_test_${issued.key.slice(8)}`,
    ];
    for (const bad of hostile) {
      const res = await keys.verify(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("invalid");
        expect(res.response.status).toBe(401);
        expect(res.response.headers.get("WWW-Authenticate")).toBe("Bearer");
        expect(res.response.headers.get("Cache-Control")).toBe("no-store");
        expect(res.response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      }
    }
    expect(queries).toBe(0);

    // Right id + valid CRC32 + wrong secret part -> hits DB once, fails constant-time hash comparison
    const other = await keys.create({ owner: "org_1" });
    const splicedBody = issued.key.slice(0, 20) + other.key.slice(20, -6);
    const spliced = splicedBody + base62Crc(splicedBody);
    expect(verifyChecksum(spliced, ["sk_live"])).toEqual({ prefix: "sk_live", id: issued.record.id });
    const splicedRes = await keys.verify(spliced);
    expect(splicedRes.ok).toBe(false);
    expect(queries).toBe(1);

    // Extraction: Bearer, X-API-Key, Basic fallback to X-API-Key, never query params
    expect(extractKey(new Request(`http://example.test/?api_key=${issued.key}`))).toBeNull();
    expect(extractKey(bearerReq(issued.key))).toBe(issued.key);
    expect(extractKey(new Request("http://example.test/", { headers: { "X-API-Key": issued.key } }))).toBe(issued.key);
    expect(
      extractKey(
        new Request("http://example.test/", {
          headers: { Authorization: "Basic dXNlcjpwYXNz", "X-API-Key": issued.key },
        }),
      ),
    ).toBe(issued.key);
    expect(extractKey(new Request("http://example.test/", { headers: { "X-API-Key": "a".repeat(200) } }))).toBe("");

    await keys.close();
    await rawSql.close();
  });

  test("supports pepper rotation with [newPepper, oldPepper]", async () => {
    const dbPath = tmpDb("pepper");
    const v1 = createApiKeys({ db: dbPath, secret: PEPPER_A });
    const oldKey = await v1.create({ owner: "org_p" });
    await v1.close();

    const v2 = createApiKeys({ db: dbPath, secret: [PEPPER_B, PEPPER_A] });
    const newKey = await v2.create({ owner: "org_p" });
    expect((await v2.verify(oldKey.key)).ok).toBe(true);
    expect((await v2.verify(newKey.key)).ok).toBe(true);
    await v2.close();

    const v3 = createApiKeys({ db: dbPath, secret: PEPPER_B });
    expect((await v3.verify(oldKey.key)).ok).toBe(false);
    expect((await v3.verify(newKey.key)).ok).toBe(true);
    await v3.close();
  });
});

function runBackendSuite(
  label: string,
  makeDb: (tag: string) => Promise<{ db: string; cleanup: () => Promise<void> }>,
) {
  describe(`api-keys backend (${label})`, () => {
    test("lifecycle: scopes, disable, revoke, expiry, no-revive, revokeOwner", async () => {
      const { db, cleanup } = await makeDb("lifecycle");
      let clock = 1_700_000_000_000;
      const keys = createApiKeys<{ tier: string }>({ db, secret: PEPPER_A, now: () => clock });
      try {
        const k1 = await keys.create({
          owner: "org_lc",
          name: "CI",
          scopes: ["read", "read"],
          meta: { tier: "pro" },
        });
        expect(k1.record.scopes).toEqual(["read"]);
        expect(k1.record.meta).toEqual({ tier: "pro" });

        // Missing scope -> 403
        const forbidden = await keys.verify(k1.key, { scopes: "write" });
        expect(forbidden.ok).toBe(false);
        if (!forbidden.ok) {
          expect(forbidden.reason).toBe("forbidden");
          expect(forbidden.response.status).toBe(403);
        }

        // Disable -> 401 ("disabled")
        const disabled = await keys.update(k1.record.id, { enabled: false });
        expect(disabled?.enabled).toBe(false);
        const disRes = await keys.verify(k1.key);
        expect(disRes.ok).toBe(false);
        if (!disRes.ok) {
          expect(disRes.reason).toBe("disabled");
          expect(disRes.response.status).toBe(401);
        }

        // Re-enable -> ok
        await keys.update(k1.record.id, { enabled: true });
        expect((await keys.verify(k1.key)).ok).toBe(true);

        // Revoke -> 401 ("revoked") and cannot be revived via update()
        expect(await keys.revoke(k1.record.id)).toBe(true);
        expect(await keys.revoke(k1.record.id)).toBe(false);
        await keys.update(k1.record.id, { enabled: true });
        const revRes = await keys.verify(k1.key);
        expect(revRes.ok).toBe(false);
        if (!revRes.ok) {
          expect(revRes.reason).toBe("revoked");
          expect(revRes.response.status).toBe(401);
        }

        // Expiry -> 401 ("expired")
        const expKey = await keys.create({ owner: "org_lc", expiresInMs: 1000 });
        expect((await keys.verify(expKey.key)).ok).toBe(true);
        clock += 1000;
        const expRes = await keys.verify(expKey.key);
        expect(expRes.ok).toBe(false);
        if (!expRes.ok) {
          expect(expRes.reason).toBe("expired");
          expect(expRes.response.status).toBe(401);
        }

        // revokeOwner revokes all active keys for that owner only
        const a1 = await keys.create({ owner: "org_bulk" });
        const a2 = await keys.create({ owner: "org_bulk" });
        const b1 = await keys.create({ owner: "org_keep" });
        expect(await keys.revokeOwner("org_bulk")).toBe(2);
        expect((await keys.verify(a1.key)).ok).toBe(false);
        expect((await keys.verify(a2.key)).ok).toBe(false);
        expect((await keys.verify(b1.key)).ok).toBe(true);
      } finally {
        await keys.close();
        await cleanup();
      }
    });

    test("replace(): 10x concurrent replace with overlapMs > 0 and overlapMs = 0 produces exact 1 successor", async () => {
      const { db, cleanup } = await makeDb("replace");
      let clock = 1_700_000_000_000;
      const keys = createApiKeys({ db, secret: PEPPER_A, now: () => clock });
      try {
        // Case 1: overlapMs > 0 with original expiry far in the future (new key keeps original expiry, old clamps)
        const originalExpiry = clock + 30 * 24 * 3600_000;
        const orig = await keys.create({ owner: "org_rep", name: "Old", scopes: ["a"], expiresAt: originalExpiry });
        const results = await Promise.allSettled(
          Array.from({ length: 10 }, () => keys.replace(orig.record.id, { overlapMs: 5000 })),
        );
        const winners = results.filter((r) => r.status === "fulfilled");
        const losers = results.filter((r) => r.status === "rejected");
        expect(winners.length).toBe(1);
        expect(losers.length).toBe(9);
        for (const loser of losers) {
          if (loser.status === "rejected") {
            expect(String(loser.reason)).toContain("already replaced");
          }
        }
        const won = winners[0].status === "fulfilled" ? winners[0].value : null;
        expect(won).not.toBeNull();
        expect(won!.previousExpiresAt).toBe(clock + 5000);
        expect(won!.record.replacedFrom).toBe(orig.record.id);
        expect(won!.record.expiresAt).toBe(originalExpiry); // new key did NOT inherit clamped 5s overlap!
        const oldAfter = await keys.get(orig.record.id);
        expect(oldAfter?.replacedBy).toBe(won!.record.id);

        // Both work during overlap
        expect((await keys.verify(orig.key)).ok).toBe(true);
        expect((await keys.verify(won!.key)).ok).toBe(true);

        // Old stops after overlap; new stays valid
        clock += 5000;
        expect((await keys.verify(orig.key)).ok).toBe(false);
        expect((await keys.verify(won!.key)).ok).toBe(true);

        // Case 2: overlapMs > remaining expiry clamps (never extends old key's lifetime)
        const shortKey = await keys.create({ owner: "org_rep", expiresInMs: 2000 });
        const shortRep = await keys.replace(shortKey.record.id, { overlapMs: 60_000 });
        expect(shortRep.previousExpiresAt).toBe(clock + 2000);

        // Case 3: immediate cutover (overlapMs = 0), 10x concurrent
        const imm = await keys.create({ owner: "org_rep" });
        const immResults = await Promise.allSettled(Array.from({ length: 10 }, () => keys.replace(imm.record.id)));
        expect(immResults.filter((r) => r.status === "fulfilled").length).toBe(1);
        expect((await keys.verify(imm.key)).ok).toBe(false);

        // Case 4: invalid input to replace() fails upfront without marking old key replaced
        const valid = await keys.create({ owner: "org_rep" });
        await expect(keys.replace(valid.record.id, { overlapMs: -1 })).rejects.toThrow(/overlapMs/);
        await expect(keys.replace(valid.record.id, { scopes: [""] })).rejects.toThrow(/scopes\[0\]/);
        expect((await keys.get(valid.record.id))?.replacedBy).toBeNull();
      } finally {
        await keys.close();
        await cleanup();
      }
    });

    test("update(): 20/20 concurrent updates to different fields lose 0 changes", async () => {
      const { db, cleanup } = await makeDb("update");
      const keys = createApiKeys<{ step?: number }>({ db, secret: PEPPER_A });
      try {
        const issued = await keys.create({ owner: "org_upd" });
        let lost = 0;
        for (let i = 0; i < 20; i++) {
          await Promise.all([
            keys.update(issued.record.id, { name: `name-${i}` }),
            keys.update(issued.record.id, { scopes: [`scope-${i}`] }),
            keys.update(issued.record.id, { meta: { step: i } }),
          ]);
          const current = (await keys.get(issued.record.id))!;
          if (current.name !== `name-${i}` || current.scopes[0] !== `scope-${i}` || current.meta?.step !== i) {
            lost++;
          }
        }
        expect(lost).toBe(0);

        // Clearing nullable fields works atomically
        const cleared = await keys.update(issued.record.id, { meta: null, rateLimit: null, expiresAt: null });
        expect(cleared?.meta).toBeNull();
        expect(cleared?.rateLimit).toBeNull();
        expect(cleared?.expiresAt).toBeNull();
      } finally {
        await keys.close();
        await cleanup();
      }
    });

    test("list(): cursor pagination handles 250 same-ms keys with zero duplicates or skips", async () => {
      const { db, cleanup } = await makeDb("list");
      const fixedClock = 1_700_000_000_000;
      const keys = createApiKeys({ db, now: () => fixedClock });
      try {
        const created = await Promise.all(Array.from({ length: 250 }, () => keys.create({ owner: "org_many" })));
        await keys.create({ owner: "org_other" });
        await keys.revoke(created[0].record.id);

        // Single large page (limit 1000) returns all 249 active keys with hasMore=false
        const oneShot = await keys.list({ owner: "org_many", limit: 1000 });
        expect(oneShot.keys.length).toBe(249);
        expect(oneShot.hasMore).toBe(false);
        expect(oneShot.nextCursor).toBeNull();

        // Paginate with limit 70 across multiple pages (all sharing identical createdAt!)
        const seen = new Set<string>();
        let cursor: string | undefined;
        let pages = 0;
        for (;;) {
          const page = await keys.list({ owner: "org_many", limit: 70, cursor });
          pages++;
          for (const rec of page.keys) {
            expect(seen.has(rec.id)).toBe(false);
            seen.add(rec.id);
          }
          if (!page.hasMore) {
            expect(page.nextCursor).toBeNull();
            break;
          }
          expect(page.nextCursor).not.toBeNull();
          cursor = page.nextCursor!;
        }
        expect(pages).toBe(4);
        expect(seen.size).toBe(249);

        // includeRevoked returns all 250
        const withRevoked = await keys.list({ owner: "org_many", includeRevoked: true, limit: 1000 });
        expect(withRevoked.keys.length).toBe(250);
      } finally {
        await keys.close();
        await cleanup();
      }
    }, 25_000);

    test("rateLimit GCRA: cost, peek (cost 0), plan upgrade, owner scope, 403 charges 0, WeakMap dedupe", async () => {
      const { db, cleanup } = await makeDb("ratelimit");
      const keys = createApiKeys({ db, secret: PEPPER_A });
      try {
        const k = await keys.create({
          owner: "org_rl",
          scopes: ["read"],
          rateLimit: { limit: 10, windowMs: 60_000 },
        });

        // cost: 5 against limit 10 -> exact 2 of 10 allowed
        let allowed = 0;
        for (let i = 0; i < 10; i++) {
          const res = await keys.verify(k.key, { cost: 5 });
          if (res.ok) allowed++;
          else {
            expect(res.reason).toBe("rate_limited");
            expect(res.response.status).toBe(429);
            expect(res.response.headers.get("Retry-After")).toBeTruthy();
            expect(res.response.headers.get("RateLimit-Policy")).toContain("q=10");
            expect(res.response.headers.get("RateLimit")).toContain("a=0");
          }
        }
        expect(allowed).toBe(2);

        // Upgrade key's limit from 10 -> 15 takes effect immediately via GCRA
        await keys.update(k.record.id, { rateLimit: { limit: 15, windowMs: 60_000 } });
        const peek = await keys.verify(k.key, { cost: 0 });
        expect(peek.ok).toBe(true);
        const afterUpgrade = await keys.verify(k.key, { cost: 5 });
        expect(afterUpgrade.ok).toBe(true);
        expect((await keys.verify(k.key, { cost: 1 })).ok).toBe(false);

        // 403 forbidden consumes 0 rate limit
        const kScope = await keys.create({
          owner: "org_rl2",
          scopes: ["read"],
          rateLimit: { limit: 1, windowMs: 60_000 },
        });
        for (let i = 0; i < 5; i++) {
          const r = await keys.verify(kScope.key, { scopes: "admin" });
          expect(r.ok).toBe(false);
          if (!r.ok) expect(r.reason).toBe("forbidden");
        }
        expect((await keys.verify(kScope.key, { scopes: "read" })).ok).toBe(true);

        // WeakMap per-Request dedupe: middleware verify + handler verify charges once
        const kDedupe = await keys.create({
          owner: "org_rl3",
          scopes: ["read", "write"],
          rateLimit: { limit: 1, windowMs: 60_000 },
        });
        const req = bearerReq(kDedupe.key);
        expect((await keys.verify(req)).ok).toBe(true);
        expect((await keys.verify(req, { scopes: "write" })).ok).toBe(true); // deduped, not double-charged!
        expect((await keys.verify(bearerReq(kDedupe.key))).ok).toBe(false); // new Request -> 429
      } finally {
        await keys.close();
        await cleanup();
      }
    });

    test("shared RateLimiter from bloodjet/ratelimit and owner-scoped shared budgets", async () => {
      const { db, cleanup } = await makeDb("shared-rl");
      const store = sqliteAtomicStore(":memory:");
      const shared = rateLimit({ limit: 10, window: "1m", name: "api", store });
      const keys = createApiKeys({ db, rateLimit: shared });
      try {
        const k = await keys.create({ owner: "org_s" });
        let okCount = 0;
        for (let i = 0; i < 5; i++) {
          if ((await keys.verify(k.key, { cost: 5 })).ok) okCount++;
        }
        expect(okCount).toBe(2);
      } finally {
        await keys.close();
        store.close?.();
      }

      const ownerKeys = createApiKeys({
        db,
        rateLimit: { limit: 3, windowMs: 60_000, scope: "owner" },
      });
      try {
        const a = await ownerKeys.create({ owner: "shared_owner" });
        const b = await ownerKeys.create({ owner: "shared_owner" });
        expect((await ownerKeys.verify(a.key)).ok).toBe(true);
        expect((await ownerKeys.verify(b.key)).ok).toBe(true);
        expect((await ownerKeys.verify(a.key)).ok).toBe(true);
        expect((await ownerKeys.verify(b.key)).ok).toBe(false);
      } finally {
        await ownerKeys.close();
        await cleanup();
      }
    });

    test("no plaintext key or secret tail reaches DB rows", async () => {
      const { db, cleanup } = await makeDb("redaction-db");
      const keys = createApiKeys({ db, secret: PEPPER_A });
      try {
        const issued = await keys.create({ owner: "org_sec", name: "Prod" });
        const secretSegment = issued.key.slice(15, 50);
        const inspector = db.startsWith("postgres")
          ? new Bun.SQL(db)
          : new Bun.SQL({ adapter: "sqlite", filename: db });
        const rows = await inspector.unsafe("SELECT * FROM bj_api_keys WHERE id = $1", [issued.record.id]);
        await inspector.close();
        const serialized = JSON.stringify(rows);
        expect(serialized.includes(issued.key)).toBe(false);
        expect(serialized.includes(secretSegment)).toBe(false);
      } finally {
        await keys.close();
        await cleanup();
      }
    });
  });
}

runBackendSuite("SQLite WAL", async (tag) => {
  const path = tmpDb(tag);
  return {
    db: path,
    cleanup: async () => {
      for (const ext of ["", "-wal", "-shm"]) rmSync(path + ext, { force: true });
    },
  };
});

if (PG_URL) {
  runBackendSuite("Postgres 17", async () => {
    const pg = new Bun.SQL(PG_URL);
    await pg.unsafe("DROP TABLE IF EXISTS bj_api_keys");
    await pg.close();
    return {
      db: PG_URL,
      cleanup: async () => {
        const cleanupPg = new Bun.SQL(PG_URL);
        await cleanupPg.unsafe("DROP TABLE IF EXISTS bj_api_keys");
        await cleanupPg.close();
      },
    };
  });
}

describe("rate-limit store failure, overflow, DB outage, lastUsedAt, logging & validation", () => {
  test("rate-limit store down: default fails open + logs, onError closed fails 503 + logs, custom handler works", async () => {
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const brokenStore = {
        ...memoryAtomicStore(),
        gcra: () => {
          throw new Error("redis down");
        },
      };

      // Default: fail open + log (no key leaked in log)
      const openKeys = createApiKeys({
        db: ":memory:",
        rateLimit: { limit: 1, windowMs: 60_000, store: brokenStore },
      });
      const k1 = await openKeys.create({ owner: "org_open" });
      for (let i = 0; i < 3; i++) {
        expect((await openKeys.verify(k1.key)).ok).toBe(true);
      }
      expect(errors.some((m) => m.includes("failing open") && m.includes("redis down"))).toBe(true);
      expect(errors.some((m) => m.includes(k1.key) || m.includes(k1.key.slice(15, 45)))).toBe(false);
      await openKeys.close();

      // onError: "closed" -> 503 unavailable + log
      errors.length = 0;
      const closedKeys = createApiKeys({
        db: ":memory:",
        rateLimit: { limit: 1, windowMs: 60_000, store: brokenStore, onError: "closed" },
      });
      const k2 = await closedKeys.create({ owner: "org_closed" });
      const closedRes = await closedKeys.verify(k2.key);
      expect(closedRes.ok).toBe(false);
      if (!closedRes.ok) {
        expect(closedRes.reason).toBe("unavailable");
        expect(closedRes.response.status).toBe(503);
        expect(closedRes.response.headers.get("Retry-After")).toBe("5");
        expect(await closedRes.response.json()).toEqual({ error: "Unavailable" });
      }
      expect(errors.some((m) => m.includes("failing closed") && m.includes("redis down"))).toBe(true);
      await closedKeys.close();

      // Custom onError receives (err, req) and can return false (JSON 503) or custom Response
      errors.length = 0;
      let sawUrl = "";
      const customKeys = createApiKeys({
        db: ":memory:",
        rateLimit: {
          limit: 1,
          windowMs: 60_000,
          store: brokenStore,
          onError: (_err, req) => {
            sawUrl = req?.url ?? "";
            return new Response('{"error":"custom-503"}', { status: 503 });
          },
        },
      });
      const k3 = await customKeys.create({ owner: "org_custom" });
      const customRes = await customKeys.verify(bearerReq(k3.key, "http://example.test/custom"));
      expect(customRes.ok).toBe(false);
      expect(sawUrl).toBe("http://example.test/custom");
      if (!customRes.ok) {
        expect(customRes.reason).toBe("unavailable");
        expect(await customRes.response.text()).toBe('{"error":"custom-503"}');
      }
      await customKeys.close();

      // memoryAtomicStore({ onFull: "fail-closed" }) is NOT swallowed by default!
      errors.length = 0;
      const fullKeys = createApiKeys({
        db: ":memory:",
        rateLimit: {
          limit: 10,
          windowMs: 60_000,
          store: memoryAtomicStore({ maxCounters: 1, onFull: "fail-closed" }),
        },
      });
      const fk1 = await fullKeys.create({ owner: "org_f1" });
      const fk2 = await fullKeys.create({ owner: "org_f2" });
      expect((await fullKeys.verify(fk1.key)).ok).toBe(true);
      const fk2Res = await fullKeys.verify(fk2.key);
      expect(fk2Res.ok).toBe(false);
      if (!fk2Res.ok) {
        expect(fk2Res.reason).toBe("unavailable");
        expect(fk2Res.response.status).toBe(503);
      }
      expect(errors.some((m) => m.includes("failing closed") && m.includes("capacity"))).toBe(true);
      await fullKeys.close();

      // Explicit onError: "open" overrides AtomicStoreFullError
      errors.length = 0;
      const explicitOpen = createApiKeys({
        db: ":memory:",
        rateLimit: {
          limit: 10,
          windowMs: 60_000,
          onError: "open",
          store: memoryAtomicStore({ maxCounters: 1, onFull: "fail-closed" }),
        },
      });
      const eo1 = await explicitOpen.create({ owner: "org_e1" });
      const eo2 = await explicitOpen.create({ owner: "org_e2" });
      expect((await explicitOpen.verify(eo1.key)).ok).toBe(true);
      expect((await explicitOpen.verify(eo2.key)).ok).toBe(true);
      expect(errors.some((m) => m.includes("failing open"))).toBe(true);
      await explicitOpen.close();
    } finally {
      console.error = origError;
    }
  });

  test("DB outage fails closed (503) and recovers automatically when DB comes back", async () => {
    const rawSql = new Bun.SQL(":memory:");
    let down = false;
    const flakyDb: SqlLike = {
      unsafe: (q, p) => {
        if (down) return Promise.reject(new Error("ECONNREFUSED database unreachable"));
        return rawSql.unsafe(q, p);
      },
      begin: (fn) => rawSql.begin((tx) => fn(tx as unknown as SqlLike)),
      close: () => rawSql.close(),
    };

    // Outage even during initial ensureReady() recovers cleanly
    down = true;
    const keys = createApiKeys({ db: flakyDb });
    await expect(keys.create({ owner: "org_db" })).rejects.toThrow();
    down = false;

    const issued = await keys.create({ owner: "org_db" });
    expect((await keys.verify(issued.key)).ok).toBe(true);

    down = true;
    const res = await keys.verify(issued.key);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("unavailable");
      expect(res.response.status).toBe(503);
      expect(res.response.headers.get("Retry-After")).toBe("5");
      const text = await res.response.text();
      expect(text).toBe('{"error":"Unavailable"}');
      expect(text).not.toContain("ECONNREFUSED");
      expect(text).not.toContain(issued.key);
    }

    down = false;
    expect((await keys.verify(issued.key)).ok).toBe(true);
    await keys.close();
    await rawSql.close();
  });

  test("lastUsedAt throttles writes via after() and stays monotonic under backward clock jump", async () => {
    let writes = 0;
    const rawSql = new Bun.SQL(":memory:");
    const countedDb: SqlLike = {
      unsafe: (q, p) => {
        if (/SET last_used_at=/i.test(q)) writes++;
        return rawSql.unsafe(q, p);
      },
      close: () => rawSql.close(),
    };

    let clock = 1_700_000_000_000;
    const keys = createApiKeys({ db: countedDb, lastUsedIntervalMs: 60_000, now: () => clock });
    const issued = await keys.create({ owner: "org_touch" });

    const { drained } = await runWithRequestScope({ request: bearerReq(issued.key), locals: {} }, async () => {
      for (let i = 0; i < 100; i++) {
        expect((await keys.verify(issued.key)).ok).toBe(true);
      }
    });
    await drained;
    expect(writes).toBe(1);
    expect((await keys.get(issued.record.id))?.lastUsedAt).toBe(1_700_000_000_000);

    // Advance past interval -> 2nd write
    clock += 65_000;
    expect((await keys.verify(issued.key)).ok).toBe(true);
    await keys.close();
    expect(writes).toBe(2);

    // Second instance with backward clock never regresses last_used_at
    const staleClockKeys = createApiKeys({
      db: countedDb,
      lastUsedIntervalMs: 1,
      now: () => 1_700_000_000_000 - 10_000,
    });
    expect((await staleClockKeys.verify(issued.key)).ok).toBe(true);
    await staleClockKeys.close();
    expect(
      (
        await rawSql.unsafe<{ last_used_at: number }[]>("SELECT last_used_at FROM bj_api_keys WHERE id=$1", [
          issued.record.id,
        ])
      )[0].last_used_at,
    ).toBe(1_700_000_065_000);
    await rawSql.close();
  });

  test("bad inputs throw descriptive RangeError naming field, given value, and allowed constraint", async () => {
    expect(() => createApiKeys({ db: ":memory:", prefix: [] })).toThrow(/Invalid prefix.*at least one/);
    expect(() => createApiKeys({ db: ":memory:", prefix: "BAD-PREFIX" })).toThrow(/Invalid prefix.*"BAD-PREFIX"/);
    expect(() => createApiKeys({ db: ":memory:", lastUsedIntervalMs: -5 })).toThrow(/Invalid lastUsedIntervalMs.*-5/);
    expect(() => createApiKeys({ db: ":memory:", rateLimit: { limit: 0, windowMs: 1000 } })).toThrow(
      /Invalid rateLimit\.limit.*0.*integer >= 1/,
    );
    expect(() => createApiKeys({ db: ":memory:", rateLimit: { scope: "global" as any } })).toThrow(
      /Invalid rateLimit\.scope.*"global".*"key" or "owner"/,
    );
    expect(() => createApiKeys({ db: ":memory:", rateLimit: { onError: "drop" as any } })).toThrow(
      /Invalid rateLimit\.onError.*"drop".*"open", "closed", or a function/,
    );

    const keys = createApiKeys({ db: ":memory:", prefix: ["sk_live"] });
    await expect(keys.create({ owner: "" })).rejects.toThrow(/Invalid owner.*"".*non-empty string up to 255/);
    await expect(keys.create({ owner: "a", prefix: "nope" })).rejects.toThrow(/Invalid prefix.*"nope".*sk_live/);
    await expect(keys.create({ owner: "a", name: "x".repeat(256) })).rejects.toThrow(/Invalid name.*256/);
    await expect(keys.create({ owner: "a", scopes: [""] })).rejects.toThrow(/Invalid scopes\[0\].*""/);
    await expect(keys.create({ owner: "a", meta: { big: "x".repeat(5000) } })).rejects.toThrow(/Invalid meta.*4096/);
    await expect(keys.create({ owner: "a", rateLimit: { limit: 0, windowMs: 1 } })).rejects.toThrow(
      /Invalid rateLimit\.limit.*0.*integer >= 1/,
    );
    await expect(keys.create({ owner: "a", rateLimit: { limit: 5, windowMs: 0 } })).rejects.toThrow(
      /Invalid rateLimit\.windowMs.*0.*> 0/,
    );
    await expect(keys.create({ owner: "a", expiresInMs: -1 })).rejects.toThrow(/Invalid expiresInMs.*-1.*> 0/);
    await expect(keys.create({ owner: "a", expiresAt: Number.NaN })).rejects.toThrow(/Invalid expiresAt.*NaN/);
    await expect(keys.create({ owner: "a", expiresAt: 1000, expiresInMs: 1000 })).rejects.toThrow(
      /both expiresAt and expiresInMs/,
    );
    await expect(keys.create({ owner: "a", enabled: "yes" as any })).rejects.toThrow(/Invalid enabled.*"yes".*boolean/);

    const valid = await keys.create({ owner: "a" });
    await expect(keys.verify(valid.key, { cost: -1 })).rejects.toThrow(/Invalid cost.*-1.*integer >= 0/);
    await expect(keys.verify(valid.key, { cost: 1.5 })).rejects.toThrow(/Invalid cost.*1\.5.*integer >= 0/);
    await expect(keys.list({ limit: 0 })).rejects.toThrow(/Invalid limit.*0.*between 1 and 1000/);
    await expect(keys.list({ limit: 1001 })).rejects.toThrow(/Invalid limit.*1001.*between 1 and 1000/);
    await expect(keys.list({ cursor: "garbage" })).rejects.toThrow(/Invalid cursor.*"garbage".*list\(\)/);
    await keys.close();
  });
});

describe("middleware, bloodjet/mcp, bloodjet/db { client } & Unkey seam", () => {
  test("protectKeys middleware attaches locals, preserves RateLimit headers, omits on 3xx, and accepts { client }", async () => {
    const rawSql = new Bun.SQL(":memory:");
    const keys = createApiKeys({
      db: { client: rawSql as unknown as SqlLike },
      rateLimit: { limit: 2, windowMs: 60_000 },
    });
    const issued = await keys.create({ owner: "org_mw", scopes: ["read"] });
    const mw = keys.middleware({ scopes: "read" });

    // 200 gets RateLimit headers + locals.apiKey
    const ctx = { cookies: new Bun.CookieMap(), locals: {} as Record<string, unknown> };
    const res200 = await mw(bearerReq(issued.key), ctx, async () =>
      Response.json({ owner: (ctx.locals.apiKey as ApiKeyRecord).owner }),
    );
    expect(res200 instanceof Response).toBe(true);
    if (res200 instanceof Response) {
      expect(res200.status).toBe(200);
      expect(await res200.json()).toEqual({ owner: "org_mw" });
      expect(res200.headers.get("RateLimit-Policy")).toContain("q=2");
      expect(res200.headers.get("RateLimit")).toContain("a=1");
    }

    // 3xx omits RateLimit headers
    const res302 = await mw(
      bearerReq(issued.key),
      ctx,
      async () => new Response(null, { status: 302, headers: { Location: "/elsewhere" } }),
    );
    if (res302 instanceof Response) {
      expect(res302.status).toBe(302);
      expect(res302.headers.get("RateLimit")).toBeNull();
    }

    // 3rd request hits 429
    const res429 = await mw(bearerReq(issued.key), ctx, async () => new Response("ok"));
    if (res429 instanceof Response) {
      expect(res429.status).toBe(429);
      expect(res429.headers.get("Retry-After")).toBeTruthy();
    }

    await keys.close();
    await rawSql.close();
  });

  test("bloodjet/mcp auth returns JSON-RPC -32001 on 401 and passes 403/429/503 through", async () => {
    const keys = createApiKeys({ db: ":memory:", rateLimit: { limit: 1, windowMs: 60_000 } });
    const mcpHandler = createMcpHandler({
      name: "test-mcp",
      version: "1.0.0",
      auth: keys.mcpAuth({ scopes: "mcp:use" }),
      tools: [
        defineTool({
          name: "whoami",
          description: "Returns owner",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          handler: (_input, { auth }) => ({ owner: (auth as ApiKeyRecord).owner }),
        }),
      ],
    });
    const rpcReq = (key?: string) =>
      new Request("http://example.test/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        }),
      });

    // Missing -> JSON-RPC -32001 (401)
    const r401 = await mcpHandler(rpcReq());
    expect(r401.status).toBe(401);
    expect((await r401.json()).error.code).toBe(-32001);

    // Wrong scope -> 403 pass-through
    const noScope = await keys.create({ owner: "org_mcp", scopes: ["other"] });
    const r403 = await mcpHandler(rpcReq(noScope.key));
    expect(r403.status).toBe(403);

    // Valid -> 200 tool result, then 2nd call -> 429 pass-through
    const okKey = await keys.create({ owner: "org_mcp", scopes: ["mcp:use"] });
    const r200 = await mcpHandler(rpcReq(okKey.key));
    expect(r200.status).toBe(200);
    expect(await r200.text()).toContain("org_mcp");
    const r429 = await mcpHandler(rpcReq(okKey.key));
    expect(r429.status).toBe(429);
    await keys.close();
  });

  test("Unkey KeyVerifier seam swaps into protectKeys and mcpKeyAuth with zero deps", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { key: string; permissions?: string };
        if (body.key === "unkey_good") {
          return Response.json({
            data: { valid: true, keyId: "key_1", identity: { externalId: "cus_unkey" }, permissions: ["read"] },
          });
        }
        return Response.json({ data: { valid: false, code: "NOT_FOUND" } });
      },
    });
    try {
      const unkeyVerifier: KeyVerifier = {
        async verify(input) {
          const key = typeof input === "string" ? input : extractKey(input);
          if (!key) {
            return {
              ok: false,
              reason: "missing",
              headers: new Headers(),
              response: new Response("Unauthorized", { status: 401 }),
            };
          }
          const resp = await fetch(`http://127.0.0.1:${server.port}/v2/keys.verifyKey`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ key }),
          });
          const { data } = (await resp.json()) as any;
          if (!data.valid) {
            return {
              ok: false,
              reason: "invalid",
              headers: new Headers(),
              response: new Response("Unauthorized", { status: 401 }),
            };
          }
          return {
            ok: true,
            headers: new Headers(),
            key: {
              id: data.keyId,
              prefix: "unkey",
              start: "unkey_good",
              owner: data.identity.externalId,
              name: "",
              scopes: data.permissions,
              meta: null,
              rateLimit: null,
              enabled: true,
              expiresAt: null,
              revokedAt: null,
              lastUsedAt: null,
              replacedFrom: null,
              replacedBy: null,
              createdAt: 0,
            },
          };
        },
      };
      const mw = protectKeys(unkeyVerifier);
      const ctx = { cookies: new Bun.CookieMap(), locals: {} as Record<string, unknown> };
      const ok = await mw(bearerReq("unkey_good"), ctx, async () =>
        Response.json({ owner: (ctx.locals.apiKey as ApiKeyRecord).owner }),
      );
      if (ok instanceof Response) {
        expect(ok.status).toBe(200);
        expect(await ok.json()).toEqual({ owner: "cus_unkey" });
      }
      const mcp = createMcpHandler({ name: "u", version: "1.0.0", auth: mcpKeyAuth(unkeyVerifier), tools: [] });
      const bad = await mcp(
        new Request("http://example.test/api/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer unkey_bad" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      expect(bad.status).toBe(401);
    } finally {
      server.stop(true);
    }
  });
});

describe("cross-process SQLite WAL verification during revoke and replace", () => {
  test("two OS processes see immediate revoke and exact 1 winner on concurrent overlap replace", async () => {
    const dbPath = tmpDb("two-proc");
    const keys = createApiKeys({ db: dbPath, secret: PEPPER_A });
    const kRevoke = await keys.create({ owner: "org_2p" });
    const kReplace = await keys.create({ owner: "org_2p" });
    await keys.close();

    // Child process verifies kRevoke in a tight loop until it observes revocation, while parent revokes
    const workerCode = `
      import { createApiKeys } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/api-keys.ts"))};
      const [dbPath, secret, mode, arg1] = process.argv.slice(2);
      const keys = createApiKeys({ db: dbPath, secret });
      if (mode === "watch-revoke") {
        let sawOk = false;
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const r = await keys.verify(arg1);
          if (r.ok) sawOk = true;
          else if (!r.ok && r.reason === "revoked") {
            console.log(JSON.stringify({ sawOk, revoked: true }));
            await keys.close();
            process.exit(0);
          }
        }
        console.log(JSON.stringify({ sawOk, revoked: false }));
        await keys.close();
        process.exit(1);
      } else if (mode === "race-replace") {
        const res = await Promise.allSettled(
          Array.from({ length: 5 }, () => keys.replace(arg1, { overlapMs: 5000 })),
        );
        console.log(JSON.stringify({ won: res.filter((r) => r.status === "fulfilled").length }));
        await keys.close();
      }
    `;
    const workerFile = join(tmpRoot, "worker.ts");
    await Bun.write(workerFile, workerCode);

    const watcher = Bun.spawn([process.execPath, workerFile, dbPath, PEPPER_A, "watch-revoke", kRevoke.key], {
      stdout: "pipe",
      stderr: "pipe",
    });
    await Bun.sleep(100);
    const parent = createApiKeys({ db: dbPath, secret: PEPPER_A });
    expect(await parent.revoke(kRevoke.record.id)).toBe(true);
    const watchOut = await new Response(watcher.stdout).text();
    expect(await watcher.exited).toBe(0);
    expect(JSON.parse(watchOut.trim()).revoked).toBe(true);

    // Two OS processes race 5x replace each (10 total) on the same key with overlapMs: 5000 -> exact 1 winner total!
    const racer = Bun.spawn([process.execPath, workerFile, dbPath, PEPPER_A, "race-replace", kReplace.record.id], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const parentRace = await Promise.allSettled(
      Array.from({ length: 5 }, () => parent.replace(kReplace.record.id, { overlapMs: 5000 })),
    );
    const racerOut = JSON.parse((await new Response(racer.stdout).text()).trim());
    expect(await racer.exited).toBe(0);
    const parentWon = parentRace.filter((r) => r.status === "fulfilled").length;
    expect(parentWon + racerOut.won).toBe(1);
    await parent.close();
  }, 25_000);
});
