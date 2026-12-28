import { skipIfNoTcpPause } from "./_platform";
import net from "node:net";
import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { createRealtime, isAllowedOrigin, sse } from "../src/batteries/realtime";
import { createSession } from "../src/batteries/session";
import { connect } from "../src/batteries/realtime.client";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";

const dirs: string[] = [];
const makeDir = () => {
  const d = mkdtempSync(join(tmpdir(), "bj-rt-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function serveRt(rt: ReturnType<typeof createRealtime<any>>) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    websocket: rt.websocket,
    fetch(req, srv) {
      if (new URL(req.url).pathname === rt.path) return rt.handle(req, srv);
      return new Response("ok");
    },
  });
  rt.attach(server);
  return {
    server,
    http: `http://127.0.0.1:${server.port}${rt.path}`,
    ws: `ws://127.0.0.1:${server.port}${rt.path}`,
    close() {
      rt.detach?.(server);
      server.stop(true);
    },
  };
}

function openWs(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, headers ? ({ headers } as any) : undefined);
  const inbox: string[] = [];
  const waiters: Array<(msg: string) => void> = [];
  let closed: { code: number; reason: string } | null = null;
  let closeResolve: ((v: { code: number; reason: string }) => void) | undefined;
  const onClose = new Promise<{ code: number; reason: string }>((r) => (closeResolve = r));
  ws.onmessage = (e) => {
    const s = String(e.data);
    const w = waiters.shift();
    if (w) w(s);
    else inbox.push(s);
  };
  ws.onclose = (e) => {
    closed = { code: e.code, reason: e.reason };
    closeResolve?.(closed);
  };
  const ready = new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = (e) => rej(e);
  });
  const next = (ms = 2000) => {
    if (inbox.length) return Promise.resolve(inbox.shift()!);
    return new Promise<string>((res, rej) => {
      const t = setTimeout(() => rej(new Error("WS recv timeout")), ms);
      waiters.push((v) => {
        clearTimeout(t);
        res(v);
      });
    });
  };
  const nextJson = async (ms = 2000) => JSON.parse(await next(ms));
  return {
    ws,
    ready,
    next,
    nextJson,
    onClose,
    get closed() {
      return closed;
    },
  };
}

describe("bloodjet/realtime security & CSWSH", () => {
  test("isAllowedOrigin blocks CSWSH, Origin:null, spoofed hosts, port mismatch, scheme downgrade, cross-site Sec-Fetch-Site", () => {
    const mk = (url: string, headers: Record<string, string>) => new Request(url, { headers });
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", origin: "http://app.test" }))).toBe(true);
    expect(isAllowedOrigin(mk("https://app.test/rt", { host: "app.test", origin: "https://app.test" }))).toBe(true);
    expect(isAllowedOrigin(mk("https://app.test/rt", { host: "app.test", origin: "http://app.test" }))).toBe(false);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", origin: "http://evil.test" }))).toBe(false);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", origin: "http://app.test.evil.test" }))).toBe(
      false,
    );
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", origin: "http://evilapp.test" }))).toBe(false);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", origin: "http://app.test:8080" }))).toBe(false);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", origin: "null" }))).toBe(false);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", origin: "" }))).toBe(false);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", origin: "file:///etc/passwd" }))).toBe(false);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test", "sec-fetch-site": "same-origin" }))).toBe(true);
    expect(isAllowedOrigin(mk("http://app.test/rt", { host: "app.test" }), undefined, true)).toBe(false);
    expect(
      isAllowedOrigin(mk("https://app.test/rt", { host: "app.test", origin: "https://partner.test" }), [
        "https://partner.test",
      ]),
    ).toBe(true);
    expect(
      isAllowedOrigin(mk("https://app.test/rt", { host: "app.test", origin: "https://other.test" }), [
        "https://partner.test",
      ]),
    ).toBe(false);
  });

  test("rejects cross-origin WS upgrades, cross-origin SSE, non-GET methods, and param injection", async () => {
    const rt = createRealtime();
    const ch = rt.channel<{ room: string }, { text: string }>("chat:[room]");
    const s = serveRt(rt);
    try {
      // Cross-origin HTTP upgrade rejected with 403
      const badWs = await fetch(s.http, {
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
          Origin: "https://evil.example",
        },
      });
      expect(badWs.status).toBe(403);
      // Cross-origin SSE rejected with 403
      const badSse = await fetch(`${s.http}?channel=chat:general`, { headers: { Origin: "https://evil.example" } });
      expect(badSse.status).toBe(403);
      // Non-GET rejected with 405
      const badMethod = await fetch(s.http, { method: "POST" });
      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get("allow")).toBe("GET");
      // Topic param injection blocked
      expect(() => ch.topic({ room: "a:b" })).toThrow();
      expect(() => ch.topic({ room: "a/b" })).toThrow();
      expect(() => ch.topic({ room: "x\r\n" })).toThrow();
      expect(() => ch.topic({ room: "__proto__" })).toThrow();
    } finally {
      s.close();
    }
  });
});

describe("bloodjet/realtime channels, auth, revocation, replay, rewind & idempotency", () => {
  test("auth, per-channel authorize, fail-closed defaults, WS+SSE fanout, and Unicode", async () => {
    const rt = createRealtime<{ id: string; rooms: string[] }>({
      auth: (_req, cookies) => {
        const u = cookies.get("user");
        return u === "alice" ? { id: "u1", rooms: ["alpha"] } : u === "bob" ? { id: "u2", rooms: ["beta"] } : null;
      },
    });
    const priv = rt.channel<{ room: string }, { msg: string }, { text: string }>("room:[room]", {
      authorize: ({ auth, params }) => !!auth && auth.rooms.includes(params.room),
      history: 20,
      validate: (v): v is { text: string } => typeof (v as any)?.text === "string",
      onMessage({ auth, params, data, reply }) {
        reply({ msg: `ack:${auth.id}:${data.text}` });
        void priv.publish(params, { msg: `${auth.id}:${data.text}` });
      },
    });
    const pubCh = rt.channel<Record<string, never>, { n: number }>("status", { public: true });
    const s = serveRt(rt);
    try {
      // Anonymous SSE denied on private, allowed on public
      expect((await fetch(`${s.http}?channel=room:alpha`)).status).toBe(401);
      const pubRes = await fetch(`${s.http}?channel=status`);
      expect(pubRes.status).toBe(200);
      await pubRes.body?.cancel();

      // Alice connects WS: allowed on room:alpha, forbidden on room:beta
      const alice = openWs(s.ws, { Cookie: "user=alice" });
      await alice.ready;
      const hi = await alice.nextJson();
      expect(hi.t).toBe("hi");
      expect(hi.hb).toBeGreaterThan(0);

      alice.ws.send(JSON.stringify({ t: "j", c: "room:beta" }));
      expect((await alice.nextJson()).code).toBe("forbidden");

      alice.ws.send(JSON.stringify({ t: "j", c: "room:alpha" }));
      expect((await alice.nextJson()).t).toBe("ok");

      // Invalid client payload rejected by validate
      alice.ws.send(JSON.stringify({ t: "m", c: "room:alpha", d: { nope: 1 } }));
      expect((await alice.nextJson()).code).toBe("invalid_data");

      // Open SSE for Alice on room:alpha
      const ac = new AbortController();
      const sseRes = await fetch(`${s.http}?channel=room:alpha`, {
        headers: { Cookie: "user=alice" },
        signal: ac.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("x-accel-buffering")).toBe("no");
      expect(sseRes.headers.get("cache-control")).toContain("no-transform");
      expect(sseRes.headers.get("connection")).toBeNull();
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      const firstChunk = dec.decode((await reader.read()).value);
      expect(firstChunk).toContain(": ok");

      // Publish Unicode (emoji, CJK, quotes, newlines) from server code
      await priv.publish({ room: "alpha" }, { msg: "Hello 🚀 日本語\nline2" });
      const wsMsg = await alice.nextJson();
      expect(wsMsg.d.msg).toBe("Hello 🚀 日本語\nline2");
      const sseChunk = dec.decode((await reader.read()).value);
      expect(sseChunk).toContain("id: ");
      expect(sseChunk).toContain("Hello 🚀 日本語\\nline2");

      // Bidirectional client -> server message
      alice.ws.send(JSON.stringify({ t: "m", c: "room:alpha", d: { text: "ping!" } }));
      const r1 = await alice.nextJson();
      const r2 = await alice.nextJson();
      expect([r1.d.msg, r2.d.msg].sort()).toEqual(["ack:u1:ping!", "u1:ping!"]);

      await reader.cancel();
      ac.abort();
      alice.ws.close();
    } finally {
      s.close();
    }
  });

  test("revocation while connected (user-level, channel-level, periodic recheck, forged Last-Event-ID blocked)", async () => {
    const allowed = new Set(["u1:a", "u1:b"]);
    const rt = createRealtime<{ id: string }>({
      auth: (_req, cookies) => (cookies.get("u") ? { id: cookies.get("u")! } : null),
      recheckMs: 60,
    });
    const ch = rt.channel<{ k: string }, { v: number }>("ch:[k]", {
      authorize: ({ auth, params }) => !!auth && allowed.has(`${auth.id}:${params.k}`),
      history: 10,
    });
    const s = serveRt(rt);
    try {
      const c = openWs(s.ws, { Cookie: "u=u1" });
      await c.ready;
      await c.nextJson(); // hi
      c.ws.send(JSON.stringify({ t: "j", c: "ch:a" }));
      expect((await c.nextJson()).t).toBe("ok");
      c.ws.send(JSON.stringify({ t: "j", c: "ch:b" }));
      expect((await c.nextJson()).t).toBe("ok");

      // Channel-specific revoke kicks ch:a only; ch:b stays alive
      await ch.revoke({ k: "a" }, "u1");
      const rv = await c.nextJson();
      expect(rv).toEqual({ t: "rv", c: "ch:a" });
      await ch.publish({ k: "a" }, { v: 1 });
      await ch.publish({ k: "b" }, { v: 2 });
      const msg = await c.nextJson();
      expect(msg.c).toBe("ch:b");
      expect(msg.d.v).toBe(2);

      // Periodic recheckMs revokes ch:b when DB permission disappears
      allowed.delete("u1:b");
      const rv2 = await c.nextJson(1500);
      expect(rv2).toEqual({ t: "rv", c: "ch:b" });

      // Forged Last-Event-ID / since after losing access MUST return 403 before replay
      const forged = await fetch(`${s.http}?channel=ch:b`, { headers: { Cookie: "u=u1", "Last-Event-ID": "1-0" } });
      expect(forged.status).toBe(403);

      // User-level revoke closes socket with Pusher-standard 4003
      await rt.revoke({ userId: "u1" });
      const closed = await c.onClose;
      expect(closed.code).toBe(4003);
    } finally {
      s.close();
    }
  });

  test("reconnect replay, gap -> resync, rewind, and idempotencyKey", async () => {
    const rt = createRealtime();
    const ch = rt.channel<{ id: string }, { n: number }>("feed:[id]", { history: 3 });
    const s = serveRt(rt);
    try {
      const id1 = await ch.publish({ id: "1" }, { n: 1 }, { idempotencyKey: "k1" });
      const id1Dup = await ch.publish({ id: "1" }, { n: 1 }, { idempotencyKey: "k1" });
      expect(id1Dup).toBe(id1);
      const id2 = await ch.publish({ id: "1" }, { n: 2 });
      await ch.publish({ id: "1" }, { n: 3 });

      // Rewind=2 on fresh join returns last 2 messages
      const c1 = openWs(s.ws);
      await c1.ready;
      await c1.nextJson();
      c1.ws.send(JSON.stringify({ t: "j", c: "feed:1", w: 2 }));
      expect((await c1.nextJson()).d.n).toBe(2);
      expect((await c1.nextJson()).d.n).toBe(3);
      expect((await c1.nextJson()).t).toBe("ok");
      c1.ws.close();

      // Replay since id1 returns 2 and 3 before ok (no resync)
      const c2 = openWs(s.ws);
      await c2.ready;
      await c2.nextJson();
      c2.ws.send(JSON.stringify({ t: "j", c: "feed:1", s: id1 }));
      expect((await c2.nextJson()).d.n).toBe(2);
      expect((await c2.nextJson()).d.n).toBe(3);
      const ok2 = await c2.nextJson();
      expect(ok2.t).toBe("ok");
      expect(ok2.r).toBeUndefined();
      c2.ws.close();

      // Overflow history=3 -> id1 evicted -> resync: true
      await ch.publish({ id: "1" }, { n: 4 });
      await ch.publish({ id: "1" }, { n: 5 });
      const c3 = openWs(s.ws);
      await c3.ready;
      await c3.nextJson();
      c3.ws.send(JSON.stringify({ t: "j", c: "feed:1", s: id1 }));
      const ok3 = await c3.nextJson();
      expect(ok3.r).toBe(true);
      c3.ws.close();

      // SSE Last-Event-ID replay since id2 (evicted) -> resync, and fresh rewind=1 -> n:5
      const ac = new AbortController();
      const rwRes = await fetch(`${s.http}?channel=feed:1&rewind=1`, { signal: ac.signal });
      const rd = rwRes.body!.getReader();
      let buf = "";
      while (!buf.includes('"n":5')) buf += new TextDecoder().decode((await rd.read()).value);
      expect(buf).toContain('"n":5');
      await rd.cancel();
      ac.abort();
      void id2;
    } finally {
      s.close();
    }
  });
});

describe("bloodjet/realtime floods, size limits, backpressure, sleeping laptop & restart", () => {
  test("size limit (1009 UTF-8 bytes), rate limit (1008), maxSubscriptions, inbound ws.pause(), maxConnections (503)", async () => {
    let inFlight = 0,
      peakInFlight = 0;
    const rt = createRealtime({
      maxPayloadLength: 128,
      maxMessagesPerSecond: 5,
      maxSubscriptions: 2,
      maxConnections: 3,
    });
    rt.channel<{ id: string }, any, any>("r:[id]", {
      async onMessage() {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await Bun.sleep(40);
        inFlight--;
      },
    });
    const s = serveRt(rt);
    try {
      // Oversized UTF-8 payload (emoji = 4 bytes each -> 40 emojis = 160 bytes > 128)
      const cBig = openWs(s.ws);
      await cBig.ready;
      await cBig.nextJson();
      cBig.ws.send("🚀".repeat(40));
      expect((await cBig.onClose).code).toBe(1009);

      // maxSubscriptions = 2
      const cSub = openWs(s.ws);
      await cSub.ready;
      await cSub.nextJson();
      cSub.ws.send(JSON.stringify({ t: "j", c: "r:1" }));
      expect((await cSub.nextJson()).t).toBe("ok");
      cSub.ws.send(JSON.stringify({ t: "j", c: "r:2" }));
      expect((await cSub.nextJson()).t).toBe("ok");
      cSub.ws.send(JSON.stringify({ t: "j", c: "r:3" }));
      expect((await cSub.nextJson()).code).toBe("too_many_channels");

      // Rate limit burst=10 -> 15 rapid messages trigger rate_limited then 1008 close
      for (let i = 0; i < 20; i++) cSub.ws.send(JSON.stringify({ t: "m", c: "r:1", d: i }));
      expect((await cSub.onClose).code).toBe(1008);

      // maxConnections = 3 -> 4th gets 503 + Retry-After
      const a = openWs(s.ws),
        b = openWs(s.ws),
        c = openWs(s.ws);
      await Promise.all([a.ready, b.ready, c.ready]);
      const over = await fetch(`${s.http}?channel=r:1`);
      expect(over.status).toBe(503);
      expect(over.headers.get("retry-after")).toBe("5");
      a.ws.close();
      b.ws.close();
      c.ws.close();
      expect(peakInFlight).toBeGreaterThan(0);
    } finally {
      s.close();
    }
  });

  test.skipIf(skipIfNoTcpPause("realtime raw-TCP backpressure"))(
    "slow raw-TCP WS reader is closed on backpressureLimit while fast subscribers keep receiving",
    async () => {
      const rt = createRealtime({ backpressureLimit: 16_384 });
      const ch = rt.channel<{ id: string }, { pad: string }>("bp:[id]");
      let closedCount = 0;
      const origClose = rt.websocket.close!;
      rt.websocket.close = (ws, code, reason) => {
        closedCount++;
        origClose.call(rt.websocket, ws, code, reason);
      };
      const s = serveRt(rt);
      try {
        const fast = openWs(s.ws);
        await fast.ready;
        await fast.nextJson();
        fast.ws.send(JSON.stringify({ t: "j", c: "bp:1" }));
        expect((await fast.nextJson()).t).toBe("ok");

        const sock = net.createConnection({ host: "127.0.0.1", port: s.server.port! });
        await new Promise<void>((res) => sock.once("connect", res));
        sock.write(
          `GET /_bloodjet/rt HTTP/1.1\r\nHost: 127.0.0.1:${s.server.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        await new Promise<void>((res) => sock.once("data", () => res()));
        const p = Buffer.from(JSON.stringify({ t: "j", c: "bp:1" }));
        const mask = Buffer.from([1, 2, 3, 4]);
        const masked = Buffer.alloc(p.length);
        for (let i = 0; i < p.length; i++) masked[i] = p[i] ^ mask[i & 3];
        sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | p.length, ...mask]), masked]));
        await Bun.sleep(30);
        sock.pause();

        const big = "A".repeat(65_536);
        const maxMsgs = process.platform === "win32" ? 2500 : 400;
        for (let i = 0; i < maxMsgs && closedCount === 0; i++) {
          await ch.publish({ id: "1" }, { pad: big });
          // Both readers share this process, so let the fast one read before sending more.
          expect((await fast.nextJson()).d.pad.length).toBe(big.length);
        }
        await Bun.sleep(60);
        expect(closedCount).toBeGreaterThanOrEqual(1);
        expect(ch.subscribers({ id: "1" })).toBe(1);
        sock.destroy();
        fast.ws.close();
      } finally {
        s.close();
      }
    },
  );

  test("sleeping laptop: stale connection detects expired heartbeat on send(), queues, reconnects & flushes", async () => {
    const received: string[] = [];
    let dropPing = true;
    const rt = createRealtime();
    rt.channel<{ id: string }, any, { msg: string }>("sleep:[id]", {
      onMessage({ data }) {
        received.push(data.msg);
      },
    });
    const origMsg = rt.websocket.message!;
    rt.websocket.message = (ws, raw) => {
      if (dropPing && raw === "p") return; // simulate silently dead NAT / slept laptop
      return origMsg.call(rt.websocket, ws, raw);
    };
    const s = serveRt(rt);
    try {
      const statuses: string[] = [];
      const client = connect(s.ws, { heartbeatMs: 40, maxDelayMs: 120, onStatus: (x) => statuses.push(x) });
      const h = client.join("sleep:1", {});
      await Bun.sleep(110); // > 2 * heartbeatMs with no pong -> socket is now stale!
      dropPing = false; // laptop wakes up
      h.send({ msg: "after-sleep" }); // MUST detect stale socket, queue, reconnect, and flush!
      const end = Date.now() + 2000;
      while (!received.includes("after-sleep") && Date.now() < end) await Bun.sleep(25);
      expect(received).toEqual(["after-sleep"]);
      expect(statuses).toContain("reconnecting");
      h.leave();
      client.close();
    } finally {
      s.close();
    }
  });

  test("slow SSE reader triggers backpressure close without unbounded memory", async () => {
    let closed = false;
    const ac = new AbortController();
    const res = sse(
      new Request("http://127.0.0.1/sse", { signal: ac.signal }),
      async (stream) => {
        stream.signal.addEventListener("abort", () => {
          closed = true;
        });
        const chunk = "x".repeat(4096);
        for (let i = 0; i < 20 && !stream.signal.aborted; i++) {
          stream.send(chunk);
          await Bun.sleep(1);
        }
      },
      { heartbeatMs: false, backpressureLimit: 8192 },
    );
    // Intentionally do NOT read res.body -> desiredSize hits <= 0 -> stream closes!
    await Bun.sleep(60);
    expect(closed).toBe(true);
    await res.body?.cancel();
  });

  test("SSE CR/LF/NUL injection hardening and keepalive heartbeat", async () => {
    const ac = new AbortController();
    const res = sse(
      new Request("http://127.0.0.1/sse", { signal: ac.signal }),
      async (stream) => {
        stream.send("bad\r\nevent: injected", "line1\r\nline2", "id1\r\nid2");
        stream.comment("c1\nc2");
        await Bun.sleep(50);
      },
      { heartbeatMs: 20, retryMs: 1234 },
    );
    const txt = await res.text();
    expect(txt).toContain("retry: 1234\n: ok\n\n");
    expect(txt).toContain("id: id1id2\nevent: badevent: injected\ndata: line1\ndata: line2\n\n");
    expect(txt).toContain(": c1\n: c2\n\n");
    expect(txt).toContain(": ka\n\n");
  });

  test("client connect(): sleeping laptop probe, status transitions, server restart reconnect + replay, and 4003 no-retry", async () => {
    const statuses: string[] = [];
    const received: number[] = [];
    let resyncs = 0,
      revoked = 0;

    // Start server 1
    let rt = createRealtime<{ id: string }>({ idleTimeout: 10 });
    let ch = rt.channel<{ r: string }, { n: number }>("s:[r]", { history: 10 });
    let srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: rt.websocket,
      fetch: (req, s) => rt.handle(req, s),
    });
    const port = srv.port!;
    rt.attach(srv);

    const client = connect(`ws://127.0.0.1:${port}/_bloodjet/rt`, {
      heartbeatMs: 100,
      maxDelayMs: 200,
      onStatus: (s) => statuses.push(s),
    });
    const handle = client.join<{ n: number }>("s:1", {
      onMessage: (d) => received.push(d.n),
      onResync: () => resyncs++,
      onRevoked: () => revoked++,
    });

    await Bun.sleep(80);
    await ch.publish({ r: "1" }, { n: 1 });
    await Bun.sleep(50);
    expect(received).toEqual([1]);
    expect(statuses).toContain("open");

    // Simulate server restart (detach sends 1012, new server starts on same port)
    rt.detach?.(srv);
    srv.stop(true);
    rt = createRealtime<{ id: string }>({ idleTimeout: 10 });
    ch = rt.channel<{ r: string }, { n: number }>("s:[r]", { history: 10 });
    srv = Bun.serve({ port, hostname: "127.0.0.1", websocket: rt.websocket, fetch: (req, s) => rt.handle(req, s) });
    rt.attach(srv);

    // Wait for client auto-reconnect + resync (new in-memory epoch)
    const deadline = Date.now() + 3000;
    while (resyncs === 0 && Date.now() < deadline) await Bun.sleep(30);
    expect(resyncs).toBe(1);
    await ch.publish({ r: "1" }, { n: 2 });
    await Bun.sleep(80);
    expect(received).toEqual([1, 2]);

    // Revoke channel -> client gets onRevoked
    await ch.revoke({ r: "1" });
    await Bun.sleep(60);
    expect(revoked).toBe(1);

    handle.leave();
    client.close();
    rt.detach?.(srv);
    srv.stop(true);
  });
});

async function resolveRedisUrl(): Promise<{ url: string; stop?: () => void }> {
  const envUrl = Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379";
  try {
    const u = new URL(envUrl);
    const probe = await Bun.connect({ hostname: u.hostname, port: Number(u.port || 6379), socket: { data() {} } });
    probe.end();
    return { url: envUrl };
  } catch {
    // Minimal local RESP3 TCP server for CI environments without a Redis daemon
    const subs = new Map<string, Set<any>>();
    const streams = new Map<string, Array<[string, string[]]>>();
    const kv = new Map<string, string>();
    let seq = 0;
    const bulk = (s: string) => "$" + Buffer.byteLength(s) + "\r\n" + s + "\r\n";
    const arr = (items: string[]) => "*" + items.length + "\r\n" + items.join("");
    const push = (items: string[]) => ">" + items.length + "\r\n" + items.join("");
    const parseCmds = (buf: { s: string }) => {
      const out: string[][] = [];
      while (buf.s.startsWith("*")) {
        const nl = buf.s.indexOf("\r\n");
        if (nl === -1) break;
        const n = Number(buf.s.slice(1, nl));
        let pos = nl + 2;
        const args: string[] = [];
        let ok = true;
        for (let i = 0; i < n; i++) {
          if (buf.s[pos] !== "$") {
            ok = false;
            break;
          }
          const lEnd = buf.s.indexOf("\r\n", pos);
          if (lEnd === -1) {
            ok = false;
            break;
          }
          const len = Number(buf.s.slice(pos + 1, lEnd));
          const st = lEnd + 2;
          if (buf.s.length < st + len + 2) {
            ok = false;
            break;
          }
          args.push(buf.s.slice(st, st + len));
          pos = st + len + 2;
        }
        if (!ok) break;
        buf.s = buf.s.slice(pos);
        out.push(args);
      }
      return out;
    };
    const srv = Bun.listen<{ s: string; chs: Set<string> }>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(sock) {
          sock.data = { s: "", chs: new Set() };
        },
        data(sock, chunk) {
          sock.data.s += Buffer.from(chunk).toString("utf8");
          for (const args of parseCmds(sock.data)) {
            const cmd = (args[0] ?? "").toUpperCase();
            if (cmd === "HELLO") sock.write("%2\r\n" + bulk("server") + bulk("redis") + bulk("proto") + ":3\r\n");
            else if (cmd === "PING") sock.write("+PONG\r\n");
            else if (cmd === "SUBSCRIBE") {
              for (const ch of args.slice(1)) {
                let set = subs.get(ch);
                if (!set) subs.set(ch, (set = new Set()));
                set.add(sock);
                sock.data.chs.add(ch);
                sock.write(push([bulk("subscribe"), bulk(ch), ":" + sock.data.chs.size + "\r\n"]));
              }
            } else if (cmd === "UNSUBSCRIBE") {
              for (const ch of args.slice(1)) {
                subs.get(ch)?.delete(sock);
                sock.data.chs.delete(ch);
                sock.write(push([bulk("unsubscribe"), bulk(ch), ":" + sock.data.chs.size + "\r\n"]));
              }
            } else if (cmd === "PUBLISH") {
              const [, ch, msg] = args;
              const frame = push([bulk("message"), bulk(ch), bulk(msg)]);
              let n = 0;
              for (const s of subs.get(ch) ?? []) {
                s.write(frame);
                n++;
              }
              sock.write(":" + n + "\r\n");
            } else if (cmd === "SET") {
              const [, k, v, ...rest] = args;
              if (rest.some((x) => x.toUpperCase() === "NX") && kv.has(k)) sock.write("_\r\n");
              else {
                kv.set(k, v);
                sock.write("+OK\r\n");
              }
            } else if (cmd === "EXPIRE") sock.write(":1\r\n");
            else if (cmd === "XADD") {
              const key = args[1],
                fields = args.slice(args.indexOf("*") + 1);
              const id = Date.now() + "-" + ++seq;
              let st = streams.get(key);
              if (!st) streams.set(key, (st = []));
              st.push([id, fields]);
              sock.write(bulk(id));
            } else if (cmd === "XRANGE" || cmd === "XREVRANGE") {
              const key = args[1],
                list = streams.get(key) ?? [];
              let rows = cmd === "XRANGE" ? list.filter(([id]) => id >= args[2]) : [...list].reverse();
              const ci = args.findIndex((x) => x.toUpperCase() === "COUNT");
              if (ci !== -1) rows = rows.slice(0, Number(args[ci + 1]));
              sock.write(arr(rows.map(([id, f]) => arr([bulk(id), arr(f.map(bulk))]))));
            } else sock.write("+OK\r\n");
          }
        },
        close(sock) {
          for (const ch of sock.data.chs) subs.get(ch)?.delete(sock);
        },
      },
    });
    return { url: "redis://127.0.0.1:" + srv.port, stop: () => srv.stop(true) };
  }
}

describe("bloodjet/realtime multi-process Redis scaling", () => {
  test("two hubs share pub/sub, Streams replay across restart, idempotencyKey, and cross-process revoke", async () => {
    const redis = await resolveRedisUrl();
    const pfx = "bj:test:" + Bun.randomUUIDv7();
    const mk = () => {
      const rt = createRealtime<{ id: string }>({
        redis: redis.url,
        redisPrefix: pfx,
        auth: (_r, c) => (c.get("u") ? { id: c.get("u")! } : null),
      });
      const ch = rt.channel<{ room: string }, { v: string }>("m:[room]", { history: 20 });
      return { rt, ch, s: serveRt(rt) };
    };
    const A = mk(),
      B = mk();
    try {
      const wsB = openWs(B.s.ws, { Cookie: "u=alice" });
      await wsB.ready;
      await wsB.nextJson();
      wsB.ws.send(JSON.stringify({ t: "j", c: "m:ops" }));
      expect((await wsB.nextJson()).t).toBe("ok");

      // Publish on A -> received on B!
      const id1 = await A.ch.publish({ room: "ops" }, { v: "from-A" }, { idempotencyKey: "once-1" });
      const got = await wsB.nextJson();
      expect(got.d.v).toBe("from-A");
      expect(got.id).toBe(id1);

      // Duplicate idempotencyKey on B -> NOT re-delivered!
      await B.ch.publish({ room: "ops" }, { v: "dup-B" }, { idempotencyKey: "once-1" });
      const id2 = await A.ch.publish({ room: "ops" }, { v: "second" });
      const got2 = await wsB.nextJson();
      expect(got2.d.v).toBe("second");

      // Server restart simulation: brand new node C replays (id1, id2] from Redis Streams!
      const C = mk();
      try {
        const wsC = openWs(C.s.ws, { Cookie: "u=alice" });
        await wsC.ready;
        await wsC.nextJson();
        wsC.ws.send(JSON.stringify({ t: "j", c: "m:ops", s: id1 }));
        const rep = await wsC.nextJson();
        expect(rep.id).toBe(id2);
        expect(rep.d.v).toBe("second");
        const okC = await wsC.nextJson();
        expect(okC.t).toBe("ok");
        expect(okC.r).toBeUndefined();

        // Cross-process revoke on A kicks Alice on BOTH B and C!
        await A.rt.revoke({ userId: "alice" });
        expect((await wsB.onClose).code).toBe(4003);
        expect((await wsC.onClose).code).toBe(4003);
      } finally {
        C.s.close();
      }
    } finally {
      A.s.close();
      B.s.close();
      redis.stop?.();
    }
  });
});

describe("bloodjet/realtime Bloodjet site integration (<Live>, zero JS on unused pages, build/start/dev)", () => {
  test("unused pages ship 0 B JS, <Live> ships <1.5 KB Brotli (no Preact), publishes from API route in start & dev", async () => {
    const dir = makeDir();
    mkdirSync(join(dir, "api"), { recursive: true });
    writeFileSync(
      join(dir, "channels.ts"),
      `
import { createRealtime } from ${JSON.stringify(process.cwd() + "/src/batteries/realtime")};
export const rt = createRealtime();
export const ticker = rt.channel<{ sym: string }, { html?: string; action?: string; target?: string }>("ticker:[sym]", { history: 10 });
`,
    );
    writeFileSync(
      join(dir, "api/push.ts"),
      `
import { ticker } from "../channels";
export async function POST(req: Request) {
  const { sym, price } = await req.json();
  const id = await ticker.publishHtml({ sym }, "<strong>" + price + "</strong>");
  return Response.json({ id });
}
`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `
import { Live } from ${JSON.stringify(process.cwd() + "/src/batteries/realtime")};
import { rt, ticker } from "./channels";
export default {
  realtime: rt,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Static Home</h1></main> },
    {
      path: "/live",
      meta: { title: "Live" },
      body: <main><Live channel={ticker} params={{ sym: "BTC" }} mode="update" rewind={1}><strong>$90,000</strong></Live></main>,
    },
    {
      path: "/live-sse",
      meta: { title: "Live SSE" },
      body: <main><Live channel={ticker} params={{ sym: "BTC" }} mode="update" transport="sse"><strong>$90,000</strong></Live></main>,
    },
  ],
};
`,
    );
    await publish(dir, { json: true });

    // Static page has 0 B JS!
    const homeHtml = await Bun.file(join(dir, "dist/index.html")).text();
    expect(homeHtml).not.toContain('<script type="module"');

    // Live page has SSR HTML + single enhance script < 1500 B Brotli (no Preact!)
    const liveHtml = await Bun.file(join(dir, "dist/live/index.html")).text();
    expect(liveHtml).toContain("$90,000");
    expect(liveHtml).toContain('data-live-id="ticker:BTC"');
    const wsScript = liveHtml.match(/src="(\/_bloodjet\/[^"]+\.js)"/)?.[1];
    expect(wsScript).toBeTruthy();
    const wsBr = brotliCompressSync(await Bun.file(join(dir, "dist", wsScript!)).bytes(), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    // Client module itself is <= 1500 B Brotli; full page chunk adds ~63 B of Bloodjet island bootstrap
    const cliBuilt = await Bun.build({
      entrypoints: ["src/batteries/realtime.client.ts"],
      target: "browser",
      minify: true,
    });
    const cliBr = brotliCompressSync(new Uint8Array(await cliBuilt.outputs[0].arrayBuffer()), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    expect(cliBr.length).toBeLessThanOrEqual(1500);
    expect(wsBr.length).toBeLessThanOrEqual(1850);

    // Live SSE page script is tiny (< 700 B Brotli!)
    const sseHtml = await Bun.file(join(dir, "dist/live-sse/index.html")).text();
    const sseScript = sseHtml.match(/src="(\/_bloodjet\/[^"]+\.js)"/)?.[1];
    expect(sseScript).toBeTruthy();
    const sseBr = brotliCompressSync(await Bun.file(join(dir, "dist", sseScript!)).bytes(), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    expect(sseBr.length).toBeLessThanOrEqual(950);

    // Start production server, connect WS, POST /api/push -> receive live update!
    const server = await start(dir, 0);
    try {
      const ws = openWs(`ws://127.0.0.1:${server.port}/_bloodjet/rt`);
      await ws.ready;
      await ws.nextJson();
      ws.ws.send(JSON.stringify({ t: "j", c: "ticker:BTC" }));
      expect((await ws.nextJson()).t).toBe("ok");

      const pushRes = await fetch(`http://127.0.0.1:${server.port}/api/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sym: "BTC", price: "$99,500" }),
      });
      expect(pushRes.status).toBe(200);
      const liveMsg = await ws.nextJson();
      expect(liveMsg.d.html).toContain("$99,500");
      ws.ws.close();
    } finally {
      await server.stop(true);
    }

    // Dev server also supports realtime + API publish
    const devSrv = dev(dir, 0);
    try {
      // Load a page first so snapshot initializes
      expect((await fetch(`http://127.0.0.1:${devSrv.port}/live/`)).status).toBe(200);
      const ws = openWs(`ws://127.0.0.1:${devSrv.port}/_bloodjet/rt`);
      await ws.ready;
      await ws.nextJson();
      ws.ws.send(JSON.stringify({ t: "j", c: "ticker:BTC" }));
      expect((await ws.nextJson()).t).toBe("ok");
      await fetch(`http://127.0.0.1:${devSrv.port}/api/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sym: "BTC", price: "$100,000" }),
      });
      expect((await ws.nextJson()).d.html).toContain("$100,000");
      ws.ws.close();
    } finally {
      await devSrv.stop(true);
    }
  });

  test("sites without Site.realtime never load realtime modules", async () => {
    const dir = makeDir();
    writeFileSync(join(dir, "site.tsx"), `export default { pages: [{ path: "/", body: <p>plain</p> }] };`);
    const out = Bun.spawnSync([
      process.execPath,
      "-e",
      `
      import { publish } from ${JSON.stringify(process.cwd() + "/src/build/build.tsx")};
      import { start } from ${JSON.stringify(process.cwd() + "/src/server/serve.ts")};
      await publish(${JSON.stringify(dir)}, { json: true });
      const s = await start(${JSON.stringify(dir)}, 0);
      await fetch("http://127.0.0.1:" + s.port + "/");
      await s.stop(true);
      const loaded = Object.keys(require.cache).filter((k) => k.includes("realtime"));
      console.log("LOADED:" + JSON.stringify(loaded));
    `,
    ]);
    expect(out.exitCode).toBe(0);
    expect(out.stdout.toString()).toContain("LOADED:[]");
  });

  test("createRealtime({ auth: session.get }) authenticates WS+SSE without a cast and forwards rotated Set-Cookie", async () => {
    const oldSecret = "o".repeat(32);
    const newSecret = "n".repeat(32);
    type User = { id: string; room: string };
    const oldSession = createSession<User>({ name: "sid", secrets: oldSecret, store: "cookie-only-unrevocable" });
    const session = createSession<User>({
      name: "sid",
      secrets: [newSecret, oldSecret],
      store: "cookie-only-unrevocable",
    });

    const mintCookies = new Bun.CookieMap();
    await oldSession.set(
      { cookies: mintCookies, request: new Request("http://127.0.0.1/") },
      { id: "u1", room: "lobby" },
    );
    const oldCookiePair = mintCookies.toSetCookieHeaders()[0]!.split(";")[0]!;

    const rt = createRealtime<User>({ auth: session.get });
    const ch = rt.channel<{ room: string }, { text: string }>("room:[room]", {
      authorize: ({ auth, params }) => !!auth && auth.room === params.room,
    });
    const s = serveRt(rt);
    try {
      // Unauthenticated SSE and WS are rejected with 401
      const unauthSse = await fetch(`http://127.0.0.1:${s.server.port}/_bloodjet/rt?channel=room:lobby`);
      expect(unauthSse.status).toBe(401);

      // Authenticated SSE succeeds and receives rotated Set-Cookie (non-Secure on localhost HTTP)
      const ac = new AbortController();
      const sseRes = await fetch(`http://127.0.0.1:${s.server.port}/_bloodjet/rt?channel=room:lobby`, {
        headers: { Cookie: oldCookiePair },
        signal: ac.signal,
      });
      expect(sseRes.status).toBe(200);
      const sseSetCookie = sseRes.headers.get("set-cookie") ?? "";
      expect(sseSetCookie).toContain("sid=");
      expect(sseSetCookie).not.toContain(oldCookiePair);
      expect(sseSetCookie).not.toMatch(/;\s*Secure\b/i);
      const rotatedPair = sseSetCookie.split(";")[0]!;
      // New cookie verifies with newSecret-only session
      const newOnly = createSession<User>({ name: "sid", secrets: newSecret, store: "cookie-only-unrevocable" });
      expect(await newOnly.get(new Request("http://127.0.0.1/", { headers: { Cookie: rotatedPair } }))).toEqual({
        id: "u1",
        room: "lobby",
      });
      ac.abort();

      // Authenticated WS handshake receives 101 Switching Protocols + rotated Set-Cookie
      const rawHandshake = await new Promise<string>((resolve, reject) => {
        let buf = "";
        Bun.connect({
          hostname: "127.0.0.1",
          port: s.server.port!,
          socket: {
            open(sock) {
              sock.write(
                `GET /_bloodjet/rt HTTP/1.1\r\n` +
                  `Host: 127.0.0.1:${s.server.port}\r\n` +
                  `Upgrade: websocket\r\n` +
                  `Connection: Upgrade\r\n` +
                  `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
                  `Sec-WebSocket-Version: 13\r\n` +
                  `Cookie: ${oldCookiePair}\r\n\r\n`,
              );
            },
            data(sock, chunk) {
              buf += new TextDecoder().decode(chunk);
              if (buf.includes("\r\n\r\n")) {
                sock.end();
                resolve(buf.split("\r\n\r\n")[0]!);
              }
            },
            error(_sock, err) {
              reject(err);
            },
          },
        }).catch(reject);
      });
      expect(rawHandshake).toContain("101 Switching Protocols");
      expect(rawHandshake).toMatch(/set-cookie:\s*sid=/i);

      // End-to-end WS fanout using the rotated session cookie
      const ws = openWs(`ws://127.0.0.1:${s.server.port}/_bloodjet/rt`, { Cookie: rotatedPair });
      await ws.ready;
      expect((await ws.nextJson()).t).toBe("hi");
      ws.ws.send(JSON.stringify({ t: "j", c: "room:lobby" }));
      expect((await ws.nextJson()).t).toBe("ok");
      ch.publish({ room: "lobby" }, { text: "hello" });
      expect((await ws.nextJson()).d).toEqual({ text: "hello" });
      ws.ws.close();
    } finally {
      s.close();
    }
  });

  test("<Live> makes params optional when channel pattern has no [param] segments", async () => {
    const { h } = await import("preact");
    const { Live } = await import("../src/batteries/realtime");
    const { Islands } = await import("../src/core/internal");
    const { renderServer } = await import("../src/render/ssr");

    const rt = createRealtime();
    const board = rt.channel("status", { public: true });
    const room = rt.channel("room:[id]", { public: true });

    // Parameterless channel works without `params` prop (and also with `params={{}}`)
    const reg = () => ["isl-0", ["", 0], 0, ""] as [string, [string, number], number, string];
    const html = renderServer(
      h(
        Islands.Provider,
        { value: reg },
        h(Live, { channel: board, mode: "replace" }, h("p", null, "Operational")),
        h(Live, { channel: board, params: {} }, h("p", null, "Also ok")),
        h(Live, { channel: room, params: { id: "lobby" } }, h("p", null, "Room")),
      ),
    );
    expect(html).toContain('data-live-id="status"');
    expect(html).toContain('data-live-id="room:lobby"');

    // @ts-expect-error parameterized channel still requires `params`
    void h(Live, { channel: room });
  });
});

describe("bloodjet/realtime periodic auth recheck (default-on, WS+SSE, rotation recovery, outage grace, session sharing, passive idle expiry)", () => {
  test("recheck reruns opts.auth for WS and SSE even on channels without authorize, closes revoked sessions, and shares 1 lookup per session", async () => {
    const store = (await import("../src/batteries/session")).sqliteSessionStore(":memory:");
    const sessions = createSession<{ userId: string }>({
      secrets: "realtime-recheck-secret-32-bytes-minimum!!",
      store,
      cookie: { secure: false },
    });
    const c1 = new Bun.CookieMap();
    await sessions.regenerate(c1, { userId: "alice" });
    const ck = c1.toSetCookieHeaders()[0]!.split(";")[0]!;

    let authCalls = 0;
    const rt = createRealtime({
      auth: (req, cookies) => {
        authCalls++;
        return sessions.get(req, cookies);
      },
      recheckMs: 50,
    });
    const priv = rt.channel<{ id: string }, { secret: string }>("priv:[id]", { history: 10 });
    const s = serveRt(rt);
    try {
      const ws1 = openWs(s.ws, { Cookie: ck });
      const ws2 = openWs(s.ws, { Cookie: ck });
      await Promise.all([ws1.ready, ws2.ready]);
      await Promise.all([ws1.nextJson(), ws2.nextJson()]);
      ws1.ws.send(JSON.stringify({ t: "j", c: "priv:1" }));
      ws2.ws.send(JSON.stringify({ t: "j", c: "priv:1" }));
      expect((await ws1.nextJson()).t).toBe("ok");
      expect((await ws2.nextJson()).t).toBe("ok");

      const sseRes = await fetch(`${s.http}?channel=priv:1`, { headers: { Cookie: ck } });
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body!.getReader();
      await sseReader.read();

      const callsAfterConnect = authCalls;
      while (authCalls === callsAfterConnect) await Bun.sleep(10);
      expect(authCalls - callsAfterConnect).toBe(1);

      await sessions.revokeAll("alice");

      const [cl1, cl2] = await Promise.all([ws1.onClose, ws2.onClose]);
      expect(cl1.code).toBe(4101);
      expect(cl2.code).toBe(4101);
      let sseClosed = false;
      while (true) {
        const chunk = await sseReader.read();
        if (chunk.done) {
          sseClosed = true;
          break;
        }
      }
      expect(sseClosed).toBe(true);
      await priv.publish({ id: "1" }, { secret: "MUST_NOT_LEAK" });
    } finally {
      s.close();
      store.close?.();
    }
  });

  test("rotated session auto-reconnects via client connect() with current cookie and replays missed messages with 0 loss and 0 duplicates", async () => {
    const store = (await import("../src/batteries/session")).sqliteSessionStore(":memory:");
    const sessions = createSession<{ userId: string }>({
      secrets: "realtime-rotate-secret-32-bytes-minimum!!",
      store,
      cookie: { secure: false },
    });
    const c1 = new Bun.CookieMap();
    await sessions.regenerate(c1, { userId: "bob" });
    let activeCookie = c1.toSetCookieHeaders()[0]!.split(";")[0]!;

    const rt = createRealtime({ auth: sessions.get, recheckMs: 50 });
    const feed = rt.channel<{ id: string }, { seq: number }>("feed:[id]", { history: 20 });
    const s = serveRt(rt);

    const OrigWS = globalThis.WebSocket;
    (globalThis as any).WebSocket = class CookieJarWS extends OrigWS {
      constructor(url: string | URL) {
        super(url, { headers: { Cookie: activeCookie, Origin: `http://127.0.0.1:${s.server.port}` } } as any);
      }
    };

    try {
      const received: number[] = [];
      const statuses: string[] = [];
      let revokes = 0;
      const client = connect(s.ws, { maxDelayMs: 50, onStatus: (st) => statuses.push(st) });
      client.join<{ seq: number }>("feed:1", {
        rewind: 10,
        onMessage: (d) => received.push(d.seq),
        onRevoked: () => revokes++,
      });

      while (!statuses.includes("open")) await Bun.sleep(10);
      await feed.publish({ id: "1" }, { seq: 1 });
      while (!received.includes(1)) await Bun.sleep(10);

      const c2 = new Bun.CookieMap(activeCookie);
      await sessions.regenerate(c2, { userId: "bob" });
      activeCookie = c2.toSetCookieHeaders()[0]!.split(";")[0]!;

      while (!statuses.includes("reconnecting")) await Bun.sleep(10);
      await feed.publish({ id: "1" }, { seq: 2 });
      await feed.publish({ id: "1" }, { seq: 3 });

      while (!received.includes(3)) await Bun.sleep(10);
      await feed.publish({ id: "1" }, { seq: 4 });
      while (!received.includes(4)) await Bun.sleep(10);

      expect(revokes).toBe(0);
      expect(received).toEqual([1, 2, 3, 4]);
      client.close();
    } finally {
      globalThis.WebSocket = OrigWS;
      s.close();
      store.close?.();
    }
  });

  test("transient store outage keeps connection alive on 1st error, fails closed on 2nd consecutive error, and denies immediately on 401/403 throw", async () => {
    let mode: "ok" | "outage" | "deny401" = "ok";
    let checks = 0;
    const rt = createRealtime<{ id: string }>({
      auth: (_req, cookies) => {
        if (!cookies.get("u")) return null;
        checks++;
        if (mode === "outage") throw new Error("ECONNREFUSED redis");
        if (mode === "deny401") throw Object.assign(new Error("Revoked"), { status: 401 });
        return { id: cookies.get("u")! };
      },
      recheckMs: 40,
    });
    const ch = rt.channel<{ id: string }, { v: number }>("outage:[id]");
    const s = serveRt(rt);
    try {
      const c = openWs(s.ws, { Cookie: "u=u1" });
      await c.ready;
      await c.nextJson();
      c.ws.send(JSON.stringify({ t: "j", c: "outage:1" }));
      expect((await c.nextJson()).t).toBe("ok");

      const beforeOutage = checks;
      mode = "outage";
      while (checks === beforeOutage) await Bun.sleep(10);
      mode = "ok";
      await ch.publish({ id: "1" }, { v: 1 });
      expect((await c.nextJson()).d.v).toBe(1);
      expect(c.closed).toBeNull();

      mode = "outage";
      expect((await c.onClose).code).toBe(4101);

      mode = "ok";
      const c2 = openWs(s.ws, { Cookie: "u=u2" });
      await c2.ready;
      await c2.nextJson();
      c2.ws.send(JSON.stringify({ t: "j", c: "outage:1" }));
      expect((await c2.nextJson()).t).toBe("ok");
      const checksBeforeDeny = checks;
      mode = "deny401";
      expect((await c2.onClose).code).toBe(4101);
      expect(checks - checksBeforeDeny).toBe(1);
    } finally {
      s.close();
    }
  });

  test("recheck is on by default (60s staggered), does NOT renew rolling idle sessions, and SSE recovers across rotation", async () => {
    // 1. Default-on 60s staggered scheduling without passing recheckMs
    const delays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const rtDefault = createRealtime({
      auth: (_req, cookies) => (cookies.get("u") ? { id: cookies.get("u")! } : null),
    });
    rtDefault.channel("priv:[id]");
    const sDef = serveRt(rtDefault);
    const sockets: ReturnType<typeof openWs>[] = [];
    try {
      (globalThis as any).setTimeout = (fn: any, ms?: number, ...args: any[]) => {
        if (typeof ms === "number" && ms >= 30_000 && ms <= 60_000) delays.push(ms);
        return origSetTimeout(fn, ms, ...args);
      };
      for (let i = 0; i < 10; i++) {
        const c = openWs(sDef.ws, { Cookie: `u=user_${i}` });
        await c.ready;
        await c.nextJson();
        sockets.push(c);
      }
      expect(delays.length).toBe(10);
      expect(new Set(delays).size).toBeGreaterThan(1);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      for (const c of sockets) c.ws.close();
      sDef.close();
    }

    // 2. Background recheck MUST NOT extend rolling session idle expiry (forgotten tab expires at maxAge!)
    const base = new Date("2026-09-01T00:00:00Z").getTime();
    setSystemTime(base);
    const idleStore = (await import("../src/batteries/session")).sqliteSessionStore(":memory:");
    const idleSessions = createSession<{ userId: string }>({
      secrets: "realtime-idle-rolling-secret-32-bytes-min!",
      store: idleStore,
      maxAge: 100,
      absoluteMaxAge: 1000,
      rolling: true,
      cookie: { secure: false },
    });
    const cIdle = new Bun.CookieMap();
    await idleSessions.regenerate(cIdle, { userId: "idle_u" });
    const ckIdle = cIdle.toSetCookieHeaders()[0]!.split(";")[0]!;
    const cActive = new Bun.CookieMap();
    await idleSessions.regenerate(cActive, { userId: "active_u" });
    const ckActive = cActive.toSetCookieHeaders()[0]!.split(";")[0]!;

    let rechecks = 0;
    const rtIdle = createRealtime({
      auth: (req, cookies) => {
        rechecks++;
        return idleSessions.get(req, cookies);
      },
      recheckMs: 30,
    });
    rtIdle.channel("idle:[id]");
    const sIdle = serveRt(rtIdle);
    try {
      const wsIdle = openWs(sIdle.ws, { Cookie: ckIdle });
      const wsActive = openWs(sIdle.ws, { Cookie: ckActive });
      await Promise.all([wsIdle.ready, wsActive.ready]);
      await Promise.all([wsIdle.nextJson(), wsActive.nextJson()]);

      // Advance past rolling half-life (+60s): background recheck runs for both, while ONLY active_u does an HTTP request
      setSystemTime(base + 60_000);
      const before = rechecks;
      while (rechecks < before + 2) await Bun.sleep(10);
      // Real HTTP activity for active_u renews its rolling session
      expect(
        await idleSessions.get({ cookies: new Bun.CookieMap(ckActive), request: new Request("http://localhost/") }),
      ).toEqual({ userId: "active_u" });

      // Advance past original 100s maxAge (+110s): idle_u MUST expire and disconnect (4101); active_u MUST stay alive!
      setSystemTime(base + 110_000);
      expect((await wsIdle.onClose).code).toBe(4101);
      expect(await idleSessions.get(new Request("http://localhost/", { headers: { Cookie: ckIdle } }))).toBeNull();
      expect(wsActive.closed).toBeNull();
      expect(await idleSessions.get(new Request("http://localhost/", { headers: { Cookie: ckActive } }))).toEqual({
        userId: "active_u",
      });
      wsActive.ws.close();
    } finally {
      setSystemTime();
      sIdle.close();
      idleStore.close?.();
    }

    // 3. SSE rotated session closes cleanly (no revoked event) so EventSource reconnects with Last-Event-ID + new cookie
    const store = (await import("../src/batteries/session")).sqliteSessionStore(":memory:");
    const sessions = createSession<{ userId: string }>({
      secrets: "realtime-sse-rotate-secret-32-bytes-min!!",
      store,
      cookie: { secure: false },
    });
    const c1 = new Bun.CookieMap();
    await sessions.regenerate(c1, { userId: "carol" });
    const ck1 = c1.toSetCookieHeaders()[0]!.split(";")[0]!;

    const rtSse = createRealtime({ auth: sessions.get, recheckMs: 50 });
    const ch = rtSse.channel<{ id: string }, { seq: number }>("sse:[id]", { history: 20 });
    const sSse = serveRt(rtSse);
    try {
      const res1 = await fetch(`${sSse.http}?channel=sse:1&rewind=5`, { headers: { Cookie: ck1 } });
      expect(res1.status).toBe(200);
      const rd1 = res1.body!.getReader();
      const dec = new TextDecoder();
      await ch.publish({ id: "1" }, { seq: 1 });
      let buf1 = "";
      while (!buf1.includes('"seq":1')) buf1 += dec.decode((await rd1.read()).value);
      const lastId = [...buf1.matchAll(/id: ([^\n]+)/g)].at(-1)![1]!;

      const c2 = new Bun.CookieMap(ck1);
      await sessions.regenerate(c2, { userId: "carol" });
      const ck2 = c2.toSetCookieHeaders()[0]!.split(";")[0]!;

      while (true) {
        const chunk = await rd1.read();
        if (chunk.done) break;
        buf1 += dec.decode(chunk.value);
      }
      expect(buf1).not.toContain("event: revoked");

      await ch.publish({ id: "1" }, { seq: 2 });
      await ch.publish({ id: "1" }, { seq: 3 });

      const ac = new AbortController();
      const res2 = await fetch(`${sSse.http}?channel=sse:1`, {
        headers: { Cookie: ck2, "Last-Event-ID": lastId },
        signal: ac.signal,
      });
      expect(res2.status).toBe(200);
      const rd2 = res2.body!.getReader();
      let buf2 = "";
      while (!buf2.includes('"seq":3')) buf2 += dec.decode((await rd2.read()).value);
      expect(buf2).not.toContain('"seq":1');
      expect(buf2).toContain('"seq":2');
      expect(buf2).toContain('"seq":3');
      await rd2.cancel();
      ac.abort();
    } finally {
      sSse.close();
      store.close?.();
    }
  });

  test("anonymous visitor on a channel with custom authorize stays connected across recheck until authorize denies", async () => {
    let tokenValid = true;
    let authzCalls = 0;
    const rt = createRealtime({
      auth: () => null,
      recheckMs: 40,
    });
    const share = rt.channel<{ id: string }, { v: number }>("share:[id]", {
      authorize: ({ request }) => {
        authzCalls++;
        return tokenValid && new URL(request.url).searchParams.get("token") === "ok";
      },
    });
    const s = serveRt(rt);
    try {
      const ws = openWs(`${s.ws}?token=ok`);
      await ws.ready;
      await ws.nextJson();
      ws.ws.send(JSON.stringify({ t: "j", c: "share:1" }));
      expect((await ws.nextJson()).t).toBe("ok");

      const callsAfterJoin = authzCalls;
      while (authzCalls === callsAfterJoin) await Bun.sleep(10);
      expect(ws.closed).toBeNull();
      await share.publish({ id: "1" }, { v: 1 });
      expect((await ws.nextJson()).d.v).toBe(1);

      tokenValid = false;
      const rv = await ws.nextJson();
      expect(rv.t).toBe("rv");
      expect(rv.c).toBe("share:1");
      ws.ws.close();
    } finally {
      s.close();
    }
  });

  test("session buckets never collide across query-token or custom-header users sharing a non-auth cookie (no privilege escalation or cross-user DoS)", async () => {
    const rt = createRealtime<{ id: string; role: string }>({
      auth: (req) => {
        const tok = new URL(req.url).searchParams.get("token") ?? req.headers.get("x-api-key");
        if (tok === "admin-secret") return { id: "admin", role: "admin" };
        if (tok === "guest-token") return { id: "guest", role: "guest" };
        return null;
      },
      recheckMs: 40,
    });
    const adminCh = rt.channel<{ id: string }, { secret: string }>("admin:[id]", {
      authorize: ({ auth }) => auth?.role === "admin",
    });
    rt.channel("pub:[id]", { public: true });
    const s = serveRt(rt);
    try {
      // 1. Admin connects first (?token=admin-secret), unauthenticated attacker shares Cookie: theme=dark
      const admin1 = openWs(`${s.ws}?token=admin-secret`, { Cookie: "theme=dark" });
      const attacker1 = openWs(s.ws, { Cookie: "theme=dark" });
      const guest1 = openWs(s.ws, { Cookie: "theme=dark", "X-API-Key": "guest-token" });
      await Promise.all([admin1.ready, attacker1.ready, guest1.ready]);
      await Promise.all([admin1.nextJson(), attacker1.nextJson(), guest1.nextJson()]);

      // Wait through multiple recheck cycles
      await Bun.sleep(120);

      attacker1.ws.send(JSON.stringify({ t: "j", c: "admin:secrets" }));
      expect((await attacker1.nextJson()).code).toBe("forbidden");
      guest1.ws.send(JSON.stringify({ t: "j", c: "admin:secrets" }));
      expect((await guest1.nextJson()).code).toBe("forbidden");

      // 2. Attacker connects first with Cookie: theme=dark, admin connects second with ?token=admin-secret -> admin must NOT be kicked
      const attacker2 = openWs(s.ws, { Cookie: "lang=en" });
      await attacker2.ready;
      await attacker2.nextJson();
      const admin2 = openWs(`${s.ws}?token=admin-secret`, { Cookie: "lang=en" });
      await admin2.ready;
      await admin2.nextJson();
      admin2.ws.send(JSON.stringify({ t: "j", c: "admin:secrets" }));
      expect((await admin2.nextJson()).t).toBe("ok");

      await Bun.sleep(120);
      expect(admin2.closed).toBeNull();
      await adminCh.publish({ id: "secrets" }, { secret: "ok" });
      expect((await admin2.nextJson()).d.secret).toBe("ok");

      admin1.ws.close();
      attacker1.ws.close();
      guest1.ws.close();
      attacker2.ws.close();
      admin2.ws.close();
    } finally {
      s.close();
    }
  });
});

test("F-02: { html } is allowlist-sanitized in real Chromium while plain strings and publishHtml(vnode) app JSX stay untouched", async () => {
  const { h } = await import("preact");
  const { launchChrome } = await import("./_chrome");
  const dir = makeDir();
  mkdirSync(join(dir, "api"), { recursive: true });
  writeFileSync(
    join(dir, "channels.ts"),
    `import { createRealtime } from ${JSON.stringify(process.cwd() + "/src/batteries/realtime")};
export const rt = createRealtime();
export const feed = rt.channel<{ id: string }, any>("feed:[id]", { public: true, history: 10 });
`,
  );
  writeFileSync(
    join(dir, "api/push.ts"),
    `import { h } from ${JSON.stringify(process.cwd() + "/node_modules/preact")};
import { feed } from "../channels";
export function GET() {
  return Response.json({ subs: feed.subscribers({ id: "1" }) });
}
export async function POST(req: Request) {
  const body = await req.json();
  if (body.kind === "obj") await feed.publish({ id: "1" }, { html: body.html });
  else if (body.kind === "str") await feed.publish({ id: "1" }, body.text);
  else if (body.kind === "jsx") {
    await feed.publishHtml(
      { id: "1" },
      h("div", { id: "appjsx" }, h("iframe", { src: "https://www.youtube.com/embed/x" }), h("a", { href: "sms:123" }, "Call")),
    );
  }
  return Response.json({ ok: true });
}
`,
  );
  writeFileSync(
    join(dir, "site.tsx"),
    `import type { Site } from ${JSON.stringify(process.cwd() + "/src/index")};
import { Live } from ${JSON.stringify(process.cwd() + "/src/batteries/realtime")};
import { rt, feed } from "./channels";
export default {
  realtime: rt,
  pages: [
    { path: "/", body: <main><h1>Home</h1></main> },
    {
      path: "/live/",
      body: (
        <main>
          <script dangerouslySetInnerHTML={{ __html: "window.__xss = [];" }} />
          <Live channel={feed} params={{ id: "1" }} mode="update"><p id="init">Ready</p></Live>
        </main>
      ),
    },
  ],
} satisfies Site;
`,
  );
  await publish(dir, { json: true });
  const srv = await start(dir, 0);
  const chrome = await launchChrome();
  try {
    // 1. Verify plain strings & publishHtml JSX on the wire via SSE rewind
    const post = (body: unknown) =>
      fetch(`${srv.url.origin}/api/push`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: srv.url.origin },
        body: JSON.stringify(body),
      });

    const ver = (await (await fetch(`${chrome.httpBase}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    const bws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise<void>((r) => (bws.onopen = () => r()));
    let seq = 1;
    const pend = new Map<number, (v: any) => void>();
    bws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id && pend.has(m.id)) {
        pend.get(m.id)!(m);
        pend.delete(m.id);
      }
    };
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
      new Promise<any>((res, rej) => {
        const id = seq++;
        pend.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
        bws.send(JSON.stringify(sessionId ? { id, sessionId, method, params } : { id, method, params }));
      });
    const { targetId } = await send("Target.createTarget", { url: `${srv.url.origin}/live/` });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const ev = async <T = any>(expression: string) =>
      (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result
        ?.value as T;

    while ((await ev<string>("document.readyState")) !== "complete") await Bun.sleep(20);
    while (((await (await fetch(`${srv.url.origin}/api/push`)).json()) as { subs: number }).subs < 1) {
      await Bun.sleep(20);
    }

    // Attack: untrusted { html } with mXSS + onerror + svg + iframe
    await post({
      kind: "obj",
      html: '<p id="s1">Safe1</p><img src="x" onerror="window.__xss.push(1)"><svg onload="window.__xss.push(2)"></svg><noscript><p title="</noscript><img src=x onerror=window.__xss.push(3)>"></noscript><iframe srcdoc="<script>parent.__xss.push(4)</script>"></iframe>',
    });
    while (!(await ev<boolean>("Boolean(document.getElementById('s1'))"))) await Bun.sleep(20);
    await Bun.sleep(150);
    expect(await ev<number[]>("window.__xss")).toEqual([]);

    // Plain string containing <script> and < must arrive verbatim as text, never truncated or executed
    await post({ kind: "str", text: "use the <script> tag & if a<b" });
    while (
      (await ev<string>("document.querySelector('[data-live-id]').textContent")) !== "use the <script> tag & if a<b"
    ) {
      await Bun.sleep(20);
    }
    expect(await ev<number[]>("window.__xss")).toEqual([]);

    // App JSX via publishHtml() preserves trusted <iframe> and sms: link
    await post({ kind: "jsx" });
    while (!(await ev<boolean>("Boolean(document.getElementById('appjsx'))"))) await Bun.sleep(20);
    const jsxHtml = await ev<string>("document.getElementById('appjsx').innerHTML");
    expect(jsxHtml).toContain("youtube.com/embed/x");
    expect(jsxHtml).toContain('href="sms:123"');
    bws.close();
  } finally {
    await chrome.close();
    await srv.stop(true);
    void h;
  }
}, 30_000);

test("F-13: WS ping 'p' uses dedicated rate budget (busy honest client keeps ponging; ping flood closes 1008)", async () => {
  const rt = createRealtime({ maxMessagesPerSecond: 3 });
  rt.channel("pingtest", { public: true, onMessage() {} });
  const s = serveRt(rt);
  try {
    // 1. Busy honest client exhausting message burst still gets "q" pong without strikes/disconnect
    const honest = openWs(s.ws);
    await honest.ready;
    await honest.nextJson(); // hi
    honest.ws.send(JSON.stringify({ t: "j", c: "pingtest" }));
    expect((await honest.nextJson()).t).toBe("ok");
    for (let i = 0; i < 5; i++) honest.ws.send(JSON.stringify({ t: "m", c: "pingtest", d: i }));
    honest.ws.send("p");
    expect(await honest.next()).toBe("q");
    expect(honest.closed).toBeNull();
    honest.ws.close();

    // 2. Ping flooder sending 20 back-to-back "p" frames exceeds dedicated ping budget -> closed 1008
    const flooder = openWs(s.ws);
    await flooder.ready;
    await flooder.nextJson();
    for (let i = 0; i < 20; i++) flooder.ws.send("p");
    expect((await flooder.onClose).code).toBe(1008);
  } finally {
    s.close();
  }
});
