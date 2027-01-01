import { RedisClient } from "bun";
import { rmSafeSync, skipIfNoRedis, skipIfNoTcpPause } from "./_platform";
import { openCable, startOwnRedis } from "./_redis";
import net from "node:net";
import { afterAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { createRealtime, sse } from "../src/batteries/realtime";
import { createRedisBridge } from "../src/batteries/realtime-redis";
import { createSession, type SessionContext } from "../src/batteries/session";
import mountLive, { connect } from "../src/batteries/realtime.client";
import { checkOrigin } from "../src/routing/origin";
import { runRequestScope } from "../src/core/request-scope";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { useDataFolder } from "./_data-folder";

useDataFolder();

const dirs: string[] = [];
const makeDir = () => {
  const d = mkdtempSync(join(tmpdir(), "bj-rt-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSafeSync(d);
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
  const keys = headers ? Object.keys(headers).map((k) => k.toLowerCase()) : [];
  const hdrs =
    headers && keys.includes("cookie") && !keys.includes("origin")
      ? { Origin: new URL(url).origin.replace(/^ws/, "http"), ...headers }
      : headers;
  const ws = new WebSocket(url, hdrs ? ({ headers: hdrs } as any) : undefined);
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
    /** What arrived and nobody asked for. */
    unread: inbox,
    get closed() {
      return closed;
    },
  };
}

describe("bloodjet/realtime security, origin checks, & data-only enforcement", () => {
  test("enforces exact allowedOrigins", async () => {
    expect(() => createRealtime({ allowedOrigins: "*" } as any)).toThrow(/allowedOrigins/);
    expect(() => createRealtime({ allowedOrigins: ["*"] })).toThrow(/allowedOrigins/);
    expect(() => createRealtime({ allowedOrigins: () => true } as any)).toThrow(/allowedOrigins/);

    const mk = (url: string, headers: Record<string, string>) => new Request(url, { headers });
    expect(
      checkOrigin(mk("http://app.test/rt", { host: "app.test", origin: "http://app.test" }), { websocket: true }),
    ).toBe(true);
    expect(
      checkOrigin(mk("https://app.test/rt", { host: "app.test", origin: "https://app.test" }), { websocket: true }),
    ).toBe(true);
    expect(
      checkOrigin(mk("https://app.test/rt", { host: "app.test", origin: "http://app.test" }), { websocket: true }),
    ).toBe(false);
    expect(
      checkOrigin(mk("http://app.test/rt", { host: "app.test", origin: "http://evil.test" }), { websocket: true }),
    ).toBe(false);
    expect(checkOrigin(mk("http://app.test/rt", { host: "app.test", origin: "null" }), { websocket: true })).toBe(
      false,
    );
    expect(
      checkOrigin(mk("http://app.test/rt", { host: "app.test", "sec-fetch-site": "cross-site" }), { websocket: true }),
    ).toBe(false);
    expect(
      checkOrigin(mk("http://app.test/rt", { host: "app.test", "sec-fetch-site": "same-origin" }), { websocket: true }),
    ).toBe(true);
    expect(
      checkOrigin(mk("https://app.test/rt", { host: "app.test", origin: "https://partner.test" }), {
        allowedOrigins: ["https://partner.test"],
        websocket: true,
      }),
    ).toBe(true);
    expect(
      checkOrigin(mk("https://app.test/rt", { host: "app.test", origin: "https://other.test" }), {
        allowedOrigins: ["https://partner.test"],
        websocket: true,
      }),
    ).toBe(false);
  });

  test("upgrades derived requests cleanly via RequestScope.originalRequest and emits event: revoked on SSE user revoke", async () => {
    const rt = createRealtime<{ id: string }>({
      auth: () => ({ id: "u_bob" }),
    });
    rt.channel("alerts");
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: rt.websocket,
      fetch(rawReq, srv) {
        const derived = new Request(rawReq.url, { method: rawReq.method, headers: rawReq.headers });
        return runRequestScope({ request: derived, originalRequest: rawReq, locals: {} }, () =>
          rt.handle(derived, srv),
        );
      },
    });
    rt.attach(server);
    try {
      const ws = openWs(`ws://127.0.0.1:${server.port}${rt.path}`);
      await ws.ready;
      expect((await ws.nextJson()).t).toBe("hi");

      const sseRes = await fetch(`http://127.0.0.1:${server.port}${rt.path}?channel=alerts`);
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      await reader.read();

      await rt.revoke({ userId: "u_bob" });
      expect((await ws.onClose).code).toBe(4003);
      let rest = "";
      const dec = new TextDecoder();
      while (true) {
        const c = await reader.read();
        if (c.done) break;
        rest += dec.decode(c.value);
      }
      expect(rest).toContain("event: revoked");
    } finally {
      rt.detach?.(server);
      server.stop(true);
    }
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
      // Half a character arrives as another one, so it would name the same room as that one.
      expect(() => ch.topic({ room: "\ud800" })).toThrow();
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
      validate: (v): v is { text: string } => typeof (v as any).text === "string",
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
      // Without any data this `validate` throws.
      alice.ws.send(JSON.stringify({ t: "m", c: "room:alpha" }));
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
      let sseText = "";
      while (!sseText.includes("line2")) sseText += dec.decode((await reader.read()).value, { stream: true });
      expect(sseText).toContain("id: ");
      expect(sseText).toContain("Hello 🚀 日本語\\nline2");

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

  test("an auth guard that returns a Response, false or a bare value refuses the visitor", async () => {
    for (const refusal of [Response.redirect("https://app.example/login", 302), false, "", 0, "guest", ["guest"]]) {
      const rt = createRealtime<any>({ auth: () => refusal as any });
      rt.channel("private");
      const s = serveRt(rt);
      try {
        expect((await fetch(`${s.http}?channel=private`)).status, String(refusal)).toBe(401);
      } finally {
        s.server.stop(true);
      }
    }
  });

  test("revocation while connected (user-level, channel-level, periodic recheck, forged Last-Event-ID blocked)", async () => {
    const allowed = new Set(["u1:a", "u1:b"]);
    const rt = createRealtime<{ id: string }>({
      auth: (_req, cookies) => (cookies.get("u") ? { id: cookies.get("u")! } : null),
      recheckMs: 200,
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
      expect(ok3.r).toBeGreaterThan(0);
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

  test("without maxConnections, as many fit as half of the memory of each worker can hold, and the log says it once", async () => {
    using _memory = spyOn(process, "constrainedMemory").mockReturnValue(6 * 64 * 1024);
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    Object.assign(Bun.env, { BLOODJET_WORKER: "1", WORKERS: "2" });
    const rt = createRealtime();
    rt.channel("news", { public: true });
    const s = serveRt(rt);
    delete Bun.env.BLOODJET_WORKER;
    delete Bun.env.WORKERS;
    try {
      const first = openWs(s.ws);
      await first.ready;
      expect(warn).not.toHaveBeenCalled();
      const second = openWs(s.ws);
      await second.ready;
      for (let i = 0; i < 2; i++) expect((await fetch(`${s.http}?channel=news`)).status).toBe(503);
      expect(warn.mock.calls.flat().filter((line) => String(line).includes("maxConnections"))).toHaveLength(1);
    } finally {
      s.close();
    }
  });

  test.each([
    [undefined, 4],
    [65_536, 2],
  ])("each WebSocket takes room for the largest message it may send (%p)", async (maxPayloadLength, fitting) => {
    using _memory = spyOn(process, "constrainedMemory").mockReturnValue(13 * 32 * 1024);
    using _quiet = spyOn(console, "warn").mockImplementation(() => {});
    const s = serveRt(createRealtime(maxPayloadLength ? { maxPayloadLength } : {}));
    try {
      for (let i = 0; i < fitting; i++) await openWs(s.ws).ready;
      await expect(openWs(s.ws).ready).rejects.toBeDefined();
    } finally {
      s.close();
    }
  });

  /** A server with room for two megabytes of what nobody has read yet, and event streams that nobody reads. */
  const unreadScript = `
      import net from "node:net";
      process.constrainedMemory = () => 8e6;
      const { createRealtime } = await import(${JSON.stringify(join(import.meta.dir, "../src/batteries/realtime.ts"))});
      const { openStream } = await import(${JSON.stringify(join(import.meta.dir, "../src/batteries/realtime-sse.ts"))});
      const rt = createRealtime({ maxConnections: 10, backpressureLimit: 64e6 });
      const news = rt.channel("news");
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: rt.websocket, fetch: (req, srv) => rt.handle(req, srv) });
      rt.attach(server);
      const ended = [];
      const stream = (holder, message) => openStream(new Request("http://127.0.0.1/"), (to) => {
        to.signal.addEventListener("abort", () => ended.push(holder));
        to.sendMessage(message);
        return new Promise(() => {});
      }, { heartbeatMs: false }, holder);
      const text = (bytes) => ({ id: "1-1", d: "x".repeat(bytes) });`;
  const runUnread = async (script: string) => {
    const site = Bun.spawn([process.execPath, "-e", unreadScript + script], { stdout: "pipe", stderr: "inherit" });
    return (await new Response(site.stdout).text()).trim();
  };

  test("when visitors together have too much unread, whoever has the most of it loses connections and the others stay", async () => {
    const said = await runUnread(`
      // What five have in common takes memory once. Of the others, nobody is as far behind as "slow" on one connection.
      const common = text(200_000);
      const kept = ["a", "b", "c", "d", "e"].map((holder) => stream(holder, common));
      kept.push(stream("slow", text(300_000)));
      for (let i = 0; i < 10; i++) kept.push(stream("many", text(200_000)));
      while (ended.length < 8) await Bun.sleep(10);
      const lost = ended.length;

      const reads = new WebSocket("ws://127.0.0.1:" + server.port + rt.path);
      let received = 0;
      reads.onopen = () => reads.send(JSON.stringify({ t: "j", c: "news" }));
      reads.onmessage = ({ data }) => (received += data.length);
      const stops = net.connect(server.port, "127.0.0.1");
      stops.write(["GET " + rt.path + " HTTP/1.1", "Host: 127.0.0.1", "Connection: Upgrade", "Upgrade: websocket",
        "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", ""].join(String.fromCharCode(13, 10)));
      stops.once("data", () => {
        const join = Buffer.from(JSON.stringify({ t: "j", c: "news" }));
        stops.write(Buffer.concat([Buffer.from([0x81, 0x80 | join.length, 0, 0, 0, 0]), join]));
        stops.pause();
      });
      while (news.subscribers({}) < 2) await Bun.sleep(10);
      let sent = 0;
      while (news.subscribers({}) > 1) {
        await news.publish({}, "x".repeat(200_000));
        sent += 200_000;
        await Bun.sleep(5);
      }
      while (received < sent) await Bun.sleep(10);
      console.log(lost, ...new Set(ended), reads.readyState);
      process.exit(0);`);
    expect(said).toBe("8 many 1");
  }, 30_000);

  test("nobody loses a connection while there is room, however much was sent to others who read it", async () => {
    const said = await runUnread(`
      const kept = Array.from({ length: 5 }, (_, i) => stream(i, text(300_000)));
      const reads = new WebSocket("ws://127.0.0.1:" + server.port + rt.path);
      let received = 0;
      reads.onopen = () => reads.send(JSON.stringify({ t: "j", c: "news" }));
      reads.onmessage = ({ data }) => (received += data.length);
      while (!news.subscribers({})) await Bun.sleep(10);
      // Each time it takes a moment until the server counts again.
      for (let sent = 0; sent < 3e6; ) {
        await news.publish({}, "x".repeat(100_000));
        sent += 100_000;
        while (received < sent) await Bun.sleep(1);
        await Bun.sleep(20);
      }
      await Bun.sleep(200);
      console.log(ended.length, reads.readyState);
      process.exit(0);`);
    expect(said).toBe("0 1");
  }, 30_000);

  test("while a slow onMessage has two of the largest messages, the next ones wait", async () => {
    const release = Promise.withResolvers<void>();
    let [started, ended] = [0, 0];
    const rt = createRealtime();
    rt.channel("slow", { public: true, onMessage: async () => (started++, await release.promise, void ended++) });
    const s = serveRt(rt);
    try {
      const { ws, ready, nextJson } = openWs(s.ws);
      await ready;
      await nextJson();
      ws.send(JSON.stringify({ t: "j", c: "slow" }));
      await nextJson();
      const sendLarge = () => ws.send(JSON.stringify({ t: "m", c: "slow", d: "x".repeat(16_000) }));
      for (let i = 0; i < 2; i++) sendLarge();
      while (started < 2) await Bun.sleep(5);
      for (let i = 0; i < 4; i++) sendLarge();
      await Bun.sleep(100);
      expect(started).toBe(2);
      release.resolve();
      while (ended < 6) await Bun.sleep(5);
    } finally {
      s.close();
    }
  });

  test("whoever isn't let in yet can't have more than two of the largest messages held", async () => {
    const [door, asked] = [Promise.withResolvers<boolean>(), Promise.withResolvers<void>()];
    const rt = createRealtime();
    let [arrived, taken] = [0, 0];
    rt.channel("slow", { authorize: () => (asked.resolve(), door.promise), onMessage: () => void taken++ });
    const { message } = rt.websocket;
    rt.websocket.message = (ws, text) => (arrived++, message!(ws, text));
    const s = serveRt(rt);
    try {
      const { ws, ready } = openWs(s.ws);
      await ready;
      ws.send(JSON.stringify({ t: "j", c: "slow" }));
      await asked.promise;
      const sendLarge = () => ws.send(JSON.stringify({ t: "m", c: "slow", d: "x".repeat(16_000) }));
      for (let i = 0; i < 2; i++) sendLarge();
      while (arrived < 3) await Bun.sleep(5);
      for (let i = 0; i < 4; i++) sendLarge();
      await Bun.sleep(100);
      expect([arrived, taken]).toEqual([3, 0]);
      door.resolve(true);
      while (taken < 6) await Bun.sleep(5);
    } finally {
      s.close();
    }
  });

  test.each([0, 5])(
    "a visitor who sends a message without data breaks nobody's connection (history %i)",
    async (history) => {
      const rt = createRealtime();
      const chat = rt.channel("chat", {
        public: true,
        history,
        onMessage: async ({ data }) => void (await chat.publish({}, data)),
      });
      const s = serveRt(rt);
      try {
        const streams = await Promise.all(
          [1, 2].map(() => fetch(`${s.http}?channel=chat`, { headers: { accept: "text/event-stream" } })),
        );
        const { ws, ready, nextJson } = openWs(s.ws);
        await ready;
        await nextJson();
        ws.send(JSON.stringify({ t: "j", c: "chat" }));
        expect((await nextJson()).t).toBe("ok");
        ws.send('{"t":"m","c":"chat"}');
        ws.send('{"t":"m","c":"chat","d":"last"}');
        expect([(await nextJson()).d, (await nextJson()).d]).toEqual([null, "last"]);
        for (const { body } of streams) {
          let text = "";
          for await (const part of body!.pipeThrough(new TextDecoderStream())) {
            text += part;
            if (text.includes("last")) break;
          }
          expect(text.match(/^data: .+/gm)).toEqual(["data: null", 'data: "last"']);
        }
      } finally {
        s.close();
      }
    },
  );

  test.each(["send", "revoke"])(
    "a connection that fails doesn't keep the others from what comes (%s)",
    async (what) => {
      const rt = createRealtime({ backpressureLimit: 1000 });
      const chat = rt.channel("chat", { public: true });
      const server = Bun.serve({
        port: 0,
        websocket: rt.websocket,
        async fetch(req, srv) {
          if (!req.headers.has("x-broken")) return rt.handle(req, srv);
          req.signal.removeEventListener = () => {
            throw new Error("this one is broken");
          };
          // Nobody reads it either, so it gets too much.
          unread.push(await rt.handle(req, srv));
          return new Promise(() => {});
        },
      });
      const unread: unknown[] = [];
      rt.attach(server);
      const open = (headers = {}) =>
        fetch(`${server.url.origin}${rt.path}?channel=chat`, { headers: { accept: "text/event-stream", ...headers } });
      try {
        open({ "x-broken": "1" }).catch(() => {});
        while (chat.subscribers({}) < 1) await Bun.sleep(5);
        const others = await Promise.all([open(), open()]);
        while (chat.subscribers({}) < 3) await Bun.sleep(5);
        const texts = others.map(() => "");
        const isRead = others.map(async ({ body }, i) => {
          for await (const part of body!.pipeThrough(new TextDecoderStream())) texts[i] += part;
        });
        // They end with an error when the server stops.
        const areRead = Promise.allSettled(isRead);
        const seen = async (text: string) => {
          while (!texts.every((own) => own.includes(text))) await Bun.sleep(5);
        };
        if (what === "revoke") {
          await rt.revoke({ channel: "chat" });
          await seen("event: revoked");
          await areRead;
          expect(chat.subscribers({})).toBe(0);
        } else {
          for (const word of ["first", "second", "third"]) {
            await chat.publish({}, word + "x".repeat(1000));
            await seen(word);
          }
          expect(chat.subscribers({})).toBe(2);
        }
      } finally {
        rt.detach?.(server);
        await server.stop(true);
      }
    },
  );

  test("a message with a forbidden key or too many levels never reaches onMessage", async () => {
    const received: unknown[] = [];
    const rt = createRealtime();
    rt.channel("chat", { public: true, onMessage: ({ data, reply }) => void (received.push(data), reply("got it")) });
    const s = serveRt(rt);
    try {
      const { ws, ready, nextJson } = openWs(s.ws);
      await ready;
      await nextJson();
      ws.send(JSON.stringify({ t: "j", c: "chat" }));
      expect((await nextJson()).t).toBe("ok");
      for (const data of ['{"__proto__":{"admin":true}}', `${"[".repeat(400)}1${"]".repeat(400)}`]) {
        ws.send(`{"t":"m","c":"chat","d":${data}}`);
        expect(await nextJson()).toEqual({ t: "e", code: "bad_frame" });
      }
      ws.send(JSON.stringify({ t: "m", c: "chat", d: [[["fine"]]] }));
      expect((await nextJson()).d).toBe("got it");
      expect(received).toEqual([[[["fine"]]]]);
    } finally {
      s.close();
    }
  });

  test("large cookies and many channels take the room of several connections, unless the site sets a number", async () => {
    using _memory = spyOn(process, "constrainedMemory").mockReturnValue(13 * 32 * 1024);
    using _quiet = spyOn(console, "warn").mockImplementation(() => {});
    // Bun closes the connection of an answer that nobody holds any more, and its place would be free.
    const held: Response[] = [];
    const open = async (maxConnections?: number) => {
      const rt = createRealtime(maxConnections ? { maxConnections } : {});
      rt.channel("room:[id]", { public: true });
      const s = serveRt(rt);
      const connect = async (cookieBytes: number) => {
        const res = await fetch(`${s.http}?channel=room:1`, { headers: { Cookie: `a=${"c".repeat(cookieBytes)}` } });
        held.push(res);
        return res.status;
      };
      return { ...s, connect };
    };
    // 13 places: each of these takes five, a WebSocket three and an ordinary event stream two.
    const counted = await open();
    try {
      expect([await counted.connect(15_000), await counted.connect(15_000), await counted.connect(15_000)]).toEqual([
        200, 200, 503,
      ]);
      const ws = openWs(counted.ws);
      await ws.ready;
      await ws.nextJson();
      for (let i = 0; i < 6; i++) ws.ws.send(JSON.stringify({ t: "j", c: `room:${i}` }));
      for (let i = 0; i < 6; i++) expect((await ws.nextJson()).t).toBe("ok");
      // Now it needs a fourth, and there is none.
      for (let i = 6; i < 40; i++) ws.ws.send(JSON.stringify({ t: "j", c: `room:${i}` }));
      expect((await ws.onClose).code).toBe(1013);
      // What it had is free again.
      expect([await counted.connect(10), await counted.connect(10)]).toEqual([200, 503]);
    } finally {
      counted.close();
    }
    const numbered = await open(3);
    try {
      for (let i = 0; i < 3; i++) expect(await numbered.connect(15_000)).toBe(200);
    } finally {
      numbered.close();
    }
  });

  test.each(["WebSocket", "event stream"])("maxConnections holds while auth is slow (%s)", async (kind) => {
    const signedIn = Promise.withResolvers<void>();
    let authCalls = 0;
    const rt = createRealtime({
      maxConnections: 3,
      auth: async (_req, cookies) => {
        authCalls++;
        await signedIn.promise;
        cookies.set("sid", "renewed");
        return { id: "ada" };
      },
    });
    rt.channel("r:[id]");
    const s = serveRt(rt);
    const closing = new AbortController();
    // All are kept: an open stream that nothing refers to is closed when memory is freed, and its place with it.
    const answers: Response[] = [];
    let opened = 0;
    const answered = Promise.withResolvers<void>();
    const refusedAtOnce = Promise.withResolvers<void>();
    const onAnswer = (isOpen: boolean) => {
      if (isOpen) opened++;
      else refusals++;
      if (refusals === 4) refusedAtOnce.resolve();
      if (opened + refusals === 10) answered.resolve();
    };
    let refusals = 0;
    try {
      for (let i = 0; i < 10; i++) {
        if (kind === "WebSocket") {
          const { ws, ready } = openWs(s.ws);
          closing.signal.addEventListener("abort", () => ws.close());
          void ready.then(
            () => onAnswer(true),
            () => onAnswer(false),
          );
        } else {
          void fetch(`${s.http}?channel=r:1`, { signal: closing.signal }).then((res) => {
            answers.push(res);
            onAnswer(res.status === 200);
          });
        }
      }
      // Six wait for auth, twice the limit. The others are refused without asking it.
      await refusedAtOnce.promise;
      expect(authCalls).toBe(6);
      expect(opened).toBe(0);
      signedIn.resolve();
      await answered.promise;
      expect({ opened, refusals, authCalls }).toEqual({ opened: 3, refusals: 7, authCalls: 6 });
      if (kind === "event stream") {
        const refusedWith = answers.filter((res) => res.status !== 200);
        expect(refusedWith.map((res) => res.status)).toEqual(Array(7).fill(503));
        // Without the cookie that auth renewed, a refused visitor would be signed out.
        expect(refusedWith.filter((res) => res.headers.get("set-cookie")?.startsWith("sid=renewed"))).toHaveLength(3);
      }
    } finally {
      closing.abort();
      s.close();
    }
  });

  test("a client that keeps the line open after its event stream ended is let go, one that still reads is not", async () => {
    const script = `
      import { createRealtime } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/realtime.ts"))};
      const rt = createRealtime({ backpressureLimit: 64e6, auth: (req) => ({ id: new URL(req.url).searchParams.get("who") }) });
      const news = rt.channel("news");
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: rt.websocket, fetch: (req, srv) => rt.handle(req, srv) });
      console.log(server.port);
      while (news.subscribers({}) < 2) await Bun.sleep(10);
      for (let i = 0; i < 24; i++) await news.publish({}, "x".repeat(1e6));
      await rt.revoke({ userId: "quiet" });
      await rt.revoke({ userId: "slow" });`;
    const site = Bun.spawn(
      [process.execPath, "--preload", join(import.meta.dir, "security/short-waits.ts"), "-e", script],
      { stdout: "pipe", stderr: "inherit" },
    );
    const port = Number(new TextDecoder().decode((await site.stdout.getReader().read()).value));
    const read = (who: string, onData?: (socket: net.Socket) => void) =>
      new Promise<{ bytes: number; isWhole: boolean }>((resolve, reject) => {
        const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
        let bytes = 0;
        let last = "";
        socket.on("data", (chunk) => {
          bytes += chunk.length;
          last = (last + chunk.toString("latin1")).slice(-5);
          onData?.(socket);
        });
        // Only the server ends it.
        socket.on("end", () => {
          resolve({ bytes, isWhole: last === "0\r\n\r\n" });
          socket.destroy();
        });
        socket.on("error", reject);
        socket.write(`GET /_bloodjet/rt?channel=news&who=${who} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      });
    try {
      const pauseBetween = (socket: net.Socket) => {
        socket.pause();
        setTimeout(() => socket.resume(), 50);
      };
      const [quiet, slow] = await Promise.all([read("quiet"), read("slow", pauseBetween)]);
      expect(quiet.isWhole).toBe(true);
      expect(slow.isWhole).toBe(true);
      expect(slow.bytes).toBeGreaterThan(24e6);
    } finally {
      site.kill();
    }
  }, 60_000);

  // Only Linux says from outside which side of a connection is still open.
  test.skipIf(process.platform !== "linux")(
    "the connection of an event stream that nobody reads ends soon after the server gave it up",
    async () => {
      const rt = createRealtime();
      const news = rt.channel("news", { public: true });
      const s = serveRt(rt);
      const port = s.server.port!;
      const socket = net.connect({ port, host: "127.0.0.1" });
      const isOpen = async () => (await Bun.$`ss -tnH state established sport = :${port}`.text()) !== "";
      try {
        socket.write("GET /_bloodjet/rt?channel=news HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        await new Promise((resolve) => socket.once("data", resolve));
        socket.pause();
        expect(news.subscribers({})).toBe(1);
        while (news.subscribers({})) {
          await news.publish({}, "x".repeat(65_536));
          await Bun.sleep(1);
        }
        expect(await isOpen()).toBe(true);
        // One that ended in the normal way may stay for 60 seconds, longer than this test may take.
        while (await isOpen()) await Bun.sleep(100);
      } finally {
        socket.destroy();
        s.close();
      }
    },
    40_000,
  );

  test("two clients that want more than the limit share it, and then leave each other alone", async () => {
    const rt = createRealtime({
      // An odd number: with 31 and 30, two who took turns would never stop.
      maxConnections: 61,
      auth: (req) => ({ id: new URL(req.url).searchParams.get("who") }),
    });
    let swaps = 0;
    const onClose = rt.websocket.close!;
    rt.websocket.close = (ws, code, reason) => {
      if (code === 1013) swaps++;
      onClose.call(rt.websocket, ws, code, reason);
    };
    let refusals = 0;
    let onRefusal = () => {};
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: rt.websocket,
      async fetch(req, srv) {
        const res = await rt.handle(req, srv);
        if (res?.status === 503) {
          refusals++;
          onRefusal();
        }
        return res;
      },
    });
    rt.attach(server);
    const refusedAgain = (times: number) =>
      new Promise<void>((resolve) => {
        const enough = refusals + times;
        onRefusal = () => refusals >= enough && resolve();
      });
    const clients: { close(): void }[] = [];
    const openOf = { ada: 0, bob: 0 };
    const connectAll = (who: "ada" | "bob") => {
      for (let i = 0; i < 50; i++) {
        let isOpen = false;
        const onStatus = (status: string) => {
          if (isOpen !== (status === "open")) openOf[who] += isOpen ? -1 : 1;
          isOpen = status === "open";
        };
        clients.push(connect(`ws://127.0.0.1:${server.port}${rt.path}?who=${who}`, { maxDelayMs: 50, onStatus }));
      }
    };
    try {
      connectAll("ada");
      while (openOf.ada < 50) await Bun.sleep(5);
      connectAll("bob");
      // Each of the 39 without a place has asked again about twenty times.
      await refusedAgain(800);
      expect({ ...openOf, swaps }).toEqual({ ada: 31, bob: 30, swaps: 19 });
    } finally {
      for (const client of clients) client.close();
      rt.detach?.(server);
      server.stop(true);
    }
  });

  describe("when all places are taken", () => {
    async function openSite(auth = async (_user: string | null) => {}) {
      const rt = createRealtime({
        maxConnections: 4,
        auth: async (req) => {
          const user = req.headers.get("x-user");
          await auth(user);
          return user ? { id: user } : null;
        },
      });
      rt.channel("news", { public: true });
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        websocket: rt.websocket,
        fetch(req, srv) {
          const client = { ip: req.headers.get("x-ip")!, proto: "http" as const, host: "t", origin: "http://t" };
          return runRequestScope({ request: req, locals: {}, client }, () => rt.handle(req, srv));
        },
      });
      rt.attach(server);
      const url = `127.0.0.1:${server.port}${rt.path}`;
      return {
        socket: (ip: string, user?: string) =>
          openWs(`ws://${url}`, { "x-ip": ip, ...(user ? { "x-user": user } : {}) }),
        stream: (ip: string, user?: string) =>
          fetch(`http://${url}?channel=news`, { headers: { "x-ip": ip, ...(user ? { "x-user": user } : {}) } }),
        close() {
          rt.detach?.(server);
          server.stop(true);
        },
      };
    }

    test("a newcomer gets the newest of who has the most, until the shares are equal", async () => {
      const site = await openSite();
      try {
        const [first, second] = [site.socket("192.0.2.1"), site.socket("192.0.2.1")];
        await Promise.all([first.ready, second.ready]);
        const third = site.socket("192.0.2.1");
        await third.ready;
        const fourth = await site.stream("192.0.2.1");
        expect(fourth.status).toBe(200);
        expect((await site.stream("192.0.2.1")).status).toBe(503);

        // One /64 is one visitor, whichever of its addresses is used.
        const newcomer = site.socket("2001:db8:1:1::1");
        await newcomer.ready;
        // The stream was the newest one, and ends.
        await fourth.text();
        expect((await site.stream("2001:db8:1:1::2")).status).toBe(200);
        expect((await third.onClose).code).toBe(1013);
        expect((await site.stream("2001:db8:1:1::3")).status).toBe(503);
        expect((await site.stream("192.0.2.1")).status).toBe(503);
        expect([first.closed, second.closed, newcomer.closed]).toEqual([null, null, null]);
      } finally {
        site.close();
      }
    });

    test("one address with many requests that wait for auth keeps nobody else out", async () => {
      const slow = Promise.withResolvers<void>();
      let waiting = 0;
      const site = await openSite(async (user) => {
        if (user) return;
        waiting++;
        await slow.promise;
      });
      const untilWaiting = async (count: number) => {
        while (waiting < count) await Bun.sleep(5);
      };
      try {
        // Nobody is connected yet, and as many wait as may.
        const flood = Array.from({ length: 8 }, () => site.stream("192.0.2.1"));
        await untilWaiting(8);
        expect((await site.stream("192.0.2.1")).status).toBe(503);
        const visitors = await Promise.all(
          ["ada", "bob", "eve"].map((user, i) => site.stream(`198.51.100.${i}`, user)),
        );
        expect(visitors.map(({ status }) => status)).toEqual([200, 200, 200]);

        // One place is left for that address.
        slow.resolve();
        const statuses = (await Promise.all(flood)).map(({ status }) => status);
        expect(statuses.filter((status) => status === 200)).toHaveLength(1);
      } finally {
        slow.resolve();
        site.close();
      }
    });

    test("a visitor who signed in behind the same address waits no longer than those who wait there", async () => {
      const slow = Promise.withResolvers<void>();
      let waiting = 0;
      const site = await openSite(async () => {
        waiting++;
        await slow.promise;
      });
      try {
        const strangers = Array.from({ length: 8 }, () => site.stream("192.0.2.1"));
        while (waiting < 8) await Bun.sleep(5);
        const refused = await site.stream("192.0.2.1", "ada");
        expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "5"]);
        slow.resolve();
        // The strangers have all places by now, and one of them gives its place away.
        expect((await Promise.all(strangers)).filter(({ status }) => status === 200)).toHaveLength(4);
        const people = await Promise.all(["ada", "bob"].map((user) => site.stream("192.0.2.1", user)));
        expect(people.map(({ status }) => status)).toEqual([200, 200]);
      } finally {
        slow.resolve();
        site.close();
      }
    });

    test("signed-in people behind one address each count for themselves", async () => {
      const site = await openSite();
      try {
        const people = ["ada", "bob", "eve", "kim"].map((user) => site.socket("192.0.2.1", user));
        await Promise.all(people.map(({ ready }) => ready));
        expect((await site.stream("198.51.100.7")).status).toBe(503);
        expect(people.map(({ closed }) => closed)).toEqual([null, null, null, null]);
      } finally {
        site.close();
      }
    });
  });

  test("an event stream that ends before it has joined gives its place back", async () => {
    const rt = createRealtime({ maxConnections: 1, dev: true });
    rt.channel("r:[id]", { public: true });
    const server = { timeout() {} } as unknown as Bun.Server<unknown>;
    const open = (signal?: AbortSignal) =>
      rt.handle(new Request("http://localhost/_bloodjet/rt?channel=r:1", { signal }), server);
    const visitor = new AbortController();
    expect((await open(visitor.signal))?.status).toBe(200);
    visitor.abort();
    await Bun.sleep(0);
    const next = await open();
    expect(next?.status).toBe(200);
    await next?.body?.cancel();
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

  test("sleeping laptop: send() finds out that the connection is dead, says so, and a new one comes", async () => {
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
      const errors: string[] = [];
      const h = client.join("sleep:1", { onError: (code) => errors.push(code) });
      while (!statuses.includes("open")) await Bun.sleep(1);
      await Bun.sleep(110); // > 2 * heartbeatMs with no pong -> socket is now stale!
      dropPing = false; // laptop wakes up
      h.send({ msg: "asleep" });
      expect(errors).toEqual(["not_sent"]);
      while (statuses.filter((status) => status === "open").length < 2) await Bun.sleep(1);
      h.send({ msg: "awake" });
      while (!received.length) await Bun.sleep(1);
      expect(received).toEqual(["awake"]);
      expect(statuses).toContain("reconnecting");
      h.leave();
      client.close();
    } finally {
      s.close();
    }
  });

  test("a new connection says that the old one was lost, and isn't cut by what the old one waited for", async () => {
    let isAsleep = true;
    const received: unknown[] = [];
    const answered: number[] = [];
    const rt = createRealtime();
    rt.channel("sleep:[id]", { public: true, onMessage: ({ data }) => void received.push(data) });
    const { message } = rt.websocket;
    const statuses: string[] = [];
    rt.websocket.message = (ws, raw) => {
      if (raw === "p" && !isAsleep) answered.push(statuses.length);
      if (raw !== "p" || !isAsleep) return message!.call(rt.websocket, ws, raw);
    };
    const s = serveRt(rt);
    const client = connect(s.ws, { heartbeatMs: 40, maxDelayMs: 120, onStatus: (status) => statuses.push(status) });
    try {
      const channel = client.join("sleep:1", {});
      while (!statuses.includes("open")) await Bun.sleep(1);
      await Bun.sleep(110);
      isAsleep = false;
      // The laptop is online again while the connection that send() found dead is still closing.
      channel.send("after sleep");
      dispatchEvent(new Event("online"));
      while (statuses.at(-1) !== "open") await Bun.sleep(1);
      channel.send("awake");
      while (!received.length || !answered.length) await Bun.sleep(5);
      expect(received).toEqual(["awake"]);
      expect(statuses).toEqual(["connecting", "open", "reconnecting", "connecting", "open"]);
    } finally {
      client.close();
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

  test("an event stream hands over small pieces, all of what was sent before it ended, and nothing to who fell behind", async () => {
    const message = "x".repeat(50_000);
    const read = async (backpressureLimit: number) => {
      const res = sse(
        new Request("http://127.0.0.1/sse"),
        (stream) => {
          for (let i = 0; i < 4; i++) stream.send(message);
        },
        { heartbeatMs: false, backpressureLimit },
      );
      return Array.fromAsync(res.body!);
    };
    const pieces = await read(262_144);
    expect(Math.max(...pieces.map((piece) => piece.byteLength))).toBeLessThanOrEqual(4 * 1024);
    expect(Buffer.concat(pieces).toString()).toBe(`: ok\n\n${`data: ${message}\n\n`.repeat(4)}`);
    expect(await read(60_000)).toEqual([]);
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

  test("client connect(): a handler that throws keeps no other from a message or the end of a session", async () => {
    const rt = createRealtime();
    const chat = rt.channel("chat", { public: true });
    const s = serveRt(rt);
    const reported = spyOn(globalThis, "reportError").mockImplementation(() => {});
    const client = connect(s.ws);
    const heard: string[] = [];
    const isOver = Promise.withResolvers<void>();
    const fail = () => {
      throw new Error("can't read this");
    };
    try {
      client.join("chat", { onMessage: fail, onRevoked: fail });
      client.join<string>("chat", {
        onMessage: (text) => void heard.push(text),
        onRevoked: isOver.resolve,
      });
      while (chat.subscribers({}) < 1) await Bun.sleep(5);
      await chat.publish({}, "hello");
      while (!reported.mock.calls.length) await Bun.sleep(5);
      await rt.revoke({ channel: "chat" });
      await isOver.promise;
      expect(heard).toEqual(["hello"]);
      expect(reported).toHaveBeenCalledTimes(2);
    } finally {
      client.close();
      s.close();
      reported.mockRestore();
    }
  });

  /** A channel whose `authorize` the test answers, and a client that notes what it hears. */
  function openRoom() {
    const asked: ((isAllowed: boolean) => void)[] = [];
    const rt = createRealtime<{ id: string }>({ auth: () => ({ id: "ann" }) });
    const room = rt.channel<{ id: string }, string>("room:[id]", {
      authorize: () => new Promise((resolve) => asked.push(resolve)),
    });
    const s = serveRt(rt);
    const heard: string[] = [];
    const client = connect(s.ws, { maxDelayMs: 20 });
    return {
      rt,
      room,
      heard,
      http: s.http,
      join: () =>
        client.join<string>("room:1", {
          onMessage: (text) => void heard.push(text),
          onRevoked: () => void heard.push("revoked"),
          onError: (code) => void heard.push(code),
        }),
      async letIn() {
        while (!asked.length) await Bun.sleep(1);
        asked.shift()!(true);
      },
      isAsked: async () => {
        while (!asked.length) await Bun.sleep(1);
      },
      async hears(count: number) {
        while (heard.length < count) await Bun.sleep(1);
        return heard;
      },
      [Symbol.dispose]() {
        client.close();
        s.close();
      },
    };
  }

  test("client connect(): whoever missed more than may be unread hears that once, and isn't cut off for it", async () => {
    const rt = createRealtime({ backpressureLimit: 20_000 });
    const feed = rt.channel<object, number>("feed", { public: true, history: 100 });
    const s = serveRt(rt);
    const statuses: string[] = [];
    const client = connect(s.ws, { maxDelayMs: 20, onStatus: (status) => void statuses.push(status) });
    let heard: unknown[] = [];
    client.join<number>("feed", {
      onMessage: (text) => void heard.push(+text),
      onResync: () => void heard.push("resync"),
    });
    let n = 0;
    /** Gets everybody out, and back in once these are in the history. */
    const missedWhileAway = async (count: number) => {
      heard = [];
      await rt.revoke({ channel: "feed", reconnect: true });
      const first = n + 1;
      // A number with a long tail, so that each is about 1 KB.
      for (let i = 0; i < count; i++) await feed.publish({}, `${++n}${" ".repeat(1000)}` as never);
      while (feed.subscribers({}) < 1) await Bun.sleep(1);
      await feed.publish({}, ++n);
      while (!heard.includes(n) || (heard.length < 2 && count > 0)) await Bun.sleep(1);
      return { first, last: n };
    };
    try {
      while (feed.subscribers({}) < 1) await Bun.sleep(1);
      await missedWhileAway(0);
      const { first, last } = await missedWhileAway(10);
      expect(heard).toEqual(Array.from({ length: last - first + 1 }, (_, i) => first + i));
      const { last: newest } = await missedWhileAway(40);
      expect(new Set(heard)).toEqual(new Set([newest, "resync"]));
      expect(heard).toHaveLength(2);
      const { last: next } = await missedWhileAway(1);
      expect(heard).toEqual([next - 1, next]);
      expect(statuses.filter((status) => status === "open")).toHaveLength(5);
      // Nobody missed anything who only wants the last ones.
      const { ws, ready, nextJson } = openWs(s.ws);
      await ready;
      await nextJson();
      ws.send(JSON.stringify({ t: "j", c: "feed", w: 100 }));
      const rewound: { t: string; r?: number }[] = [];
      while (rewound.at(-1)?.t !== "ok") rewound.push(await nextJson());
      expect(rewound.length).toBeWithin(15, 22);
      expect(rewound.at(-1)!.r).toBeUndefined();
    } finally {
      client.close();
      s.close();
    }
  });

  test("client connect(): a channel whose authorize() has no answer is asked for again, and a no is final", async () => {
    let answer: () => boolean = () => {
      throw new Error("the database is away");
    };
    const asked: string[] = [];
    const rt = createRealtime();
    const authorize = ({ params }: { params: { id: string } }) => {
      asked.push(params.id);
      if (params.id === "closed") throw new Response(null, { status: 403 });
      return answer();
    };
    const onMessage = () => {
      throw new Error("a bug of the site");
    };
    const room = rt.channel<{ id: string }, string>("room:[id]", { history: 10, authorize, onMessage });
    const s = serveRt(rt);
    const statuses: string[] = [];
    const client = connect(s.ws, { maxDelayMs: 20, onStatus: (status) => void statuses.push(status) });
    const heard: string[] = [];
    const join = (id: string) =>
      client.join<string>(`room:${id}`, {
        onMessage: (text) => void heard.push(text),
        onError: (code) => void heard.push(`${id} ${code}`),
      });
    try {
      const open = join("open");
      join("closed");
      join("left").leave();
      while (heard.filter((what) => what === "open join_failed").length < 3) await Bun.sleep(1);
      expect(heard).toContain("closed forbidden");
      heard.length = 0;
      answer = () => true;
      while (room.subscribers({ id: "open" }) < 1) await Bun.sleep(1);
      await room.publish({ id: "open" }, "hello");
      while (!heard.includes("hello")) await Bun.sleep(1);
      // An error of onMessage is none of the join.
      const joins = asked.length;
      heard.length = 0;
      open.send("oops");
      while (!heard.length) await Bun.sleep(1);
      await Bun.sleep(60);
      expect(heard).toEqual(["open error"]);
      expect(asked).toHaveLength(joins);
      expect(asked.filter((id) => id === "closed")).toHaveLength(1);
      expect(statuses).toEqual(["connecting", "open"]);
    } finally {
      client.close();
      s.close();
    }
  });

  test("whoever joins a channel again after their right to it ended is out of it at once", async () => {
    let isAllowed = true;
    let isThrown = false;
    const got: string[] = [];
    const left: string[] = [];
    const rt = createRealtime({ recheckMs: 60_000 });
    const room = rt.channel<{ id: string }, string>("room:[id]", {
      authorize: () => {
        if (!isAllowed && isThrown) throw new Response(null, { status: 403 });
        return isAllowed;
      },
      onMessage: ({ data }) => void got.push(data as string),
      onLeave: ({ params }) => void left.push(params.id),
    });
    const s = serveRt(rt);
    try {
      for (const id of ["1", "2"]) {
        [isAllowed, isThrown] = [true, id === "2"];
        const ws = openWs(s.ws);
        await ws.ready;
        const say = (frame: object) => ws.ws.send(JSON.stringify({ c: `room:${id}`, ...frame }));
        const hears = async (type: string) => {
          for (;;) {
            const frame = await ws.nextJson();
            if (frame.t === type) return frame;
          }
        };
        await hears("hi");
        say({ t: "j" });
        await hears("ok");
        // One who may stay stays in.
        say({ t: "j" });
        await hears("ok");
        expect(room.subscribers({ id })).toBe(1);
        isAllowed = false;
        say({ t: "j" });
        await hears("rv");
        expect(await hears("e")).toMatchObject({ code: "forbidden" });
        expect([room.subscribers({ id }), left.at(-1)]).toEqual([0, id]);
        await room.publish({ id }, "secret");
        say({ t: "m", d: "still here" });
        expect(await hears("e")).toMatchObject({ code: "not_sent" });
        ws.ws.close();
      }
      expect(got).toEqual([]);
    } finally {
      s.close();
    }
  });

  test("a <Live> that comes after its connection was closed for good gets a new one", async () => {
    const rt = createRealtime<{ id: string }>({ auth: () => ({ id: "ann" }) });
    const news = rt.channel<object, string>("news");
    const s = serveRt(rt);
    const mount = () => {
      const el = { textContent: "" };
      return { el, end: mountLive(el as never, { u: s.ws, c: "news", m: "text", l: "1" }) };
    };
    const says = async (text: string) => {
      while (news.subscribers({}) < 1) await Bun.sleep(1);
      await news.publish({}, text);
    };
    const shows = async (el: { textContent: string }, text: string) => {
      while (el.textContent !== text) await Bun.sleep(1);
    };
    try {
      const first = mount();
      const beside = mount();
      await says("one");
      await Promise.all([shows(first.el, "one"), shows(beside.el, "one")]);
      expect(s.server.pendingWebSockets).toBe(1);
      await rt.revoke({ userId: "ann" });
      while (s.server.pendingWebSockets) await Bun.sleep(1);
      await Bun.sleep(20);
      const next = mount();
      await says("two");
      await shows(next.el, "two");
      for (const { end } of [first, beside, next]) end();
    } finally {
      s.close();
    }
  });

  test("whoever is on the way into a channel as it ends for them hears that, and can join again later", async () => {
    using site = openRoom();
    const { room, heard } = site;
    site.join();
    await site.isAsked();
    await room.revoke({ id: "1" }, "ann");
    expect(await site.hears(1)).toEqual(["revoked"]);
    await site.letIn();
    await Bun.sleep(10);
    expect(room.subscribers({ id: "1" })).toBe(0);

    site.join();
    await site.letIn();
    while (!room.subscribers({ id: "1" })) await Bun.sleep(1);
    await room.publish({ id: "1" }, "hi");
    expect(await site.hears(2)).toEqual(["revoked", "hi"]);
    expect(heard).not.toContain("forbidden");
  });

  test("whoever is in a channel, or on the way into it, is asked again and comes back with `reconnect: true`", async () => {
    using site = openRoom();
    const { rt, room, heard } = site;
    const again = () => rt.revoke({ channel: "room:1", reconnect: true });
    const lines = [0, 1].map(async (i) => {
      const { body } = await fetch(`${site.http}?channel=room:${i}`);
      const texts = { got: "", hasEnded: false };
      void (async () => {
        for await (const part of body!.pipeThrough(new TextDecoderStream())) texts.got += part;
        texts.hasEnded = true;
      })().catch(() => {});
      return texts;
    });
    for (const _ of lines) await site.letIn();
    const [other, streamed] = await Promise.all(lines);
    while (!room.subscribers({ id: "0" }) || !room.subscribers({ id: "1" })) await Bun.sleep(1);

    site.join();
    await site.isAsked();
    await again();
    while (!streamed!.hasEnded) await Bun.sleep(1);
    expect(streamed!.got).not.toContain("revoked");
    // For the join that ended, and for the one of the new connection.
    for (let i = 0; i < 2; i++) await site.letIn();
    while (!room.subscribers({ id: "1" })) await Bun.sleep(1);

    await again();
    await site.letIn();
    while (!room.subscribers({ id: "1" })) await Bun.sleep(1);
    await room.publish({ id: "1" }, "hi");
    expect(await site.hears(1)).toEqual(["hi"]);
    expect([other!.hasEnded, room.subscribers({ id: "0" })]).toEqual([false, 1]);

    const back = fetch(`${site.http}?channel=room:1`);
    await site.letIn();
    const reader = (await back).body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes("event: ")) text += (await reader.read()).value;
    expect(text).toContain("event: ok");
    await reader.cancel();
    expect(heard).toEqual(["hi"]);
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

    while (!ch.subscribers({ r: "1" })) await Bun.sleep(5);
    await ch.publish({ r: "1" }, { n: 1 });
    while (!received.length) await Bun.sleep(5);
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
    while (received.length < 2) await Bun.sleep(5);
    expect(received).toEqual([1, 2]);

    // Revoke channel -> client gets onRevoked
    await ch.revoke({ r: "1" });
    while (!revoked) await Bun.sleep(5);
    expect(revoked).toBe(1);

    handle.leave();
    client.close();
    rt.detach?.(srv);
    srv.stop(true);
  });
});

/** A client for real Redis, whose answers to `publish()` or another command go through `answer` first. */
const redisThatAnswers = (url: string, answer: (sent: Promise<unknown>) => Promise<unknown>, slow = "EVAL") => {
  const source = new RedisClient(url);
  return {
    async duplicate() {
      const client = await source.duplicate();
      const send = client.send.bind(client);
      client.send = (command, args) => (command === slow ? answer(send(command, args)) : send(command, args));
      return client;
    },
  } as RedisClient;
};

describe("one order for the messages of all servers that share Redis", () => {
  const isSkipped = skipIfNoRedis("the order of messages");
  /** With a visitor over a WebSocket and one with an event stream. */
  const makeServer = (redis: string | RedisClient, history: number) => {
    const rt = createRealtime({ redis, redisPrefix: "p", auth: () => ({ id: "ann" }) });
    const news = rt.channel<object, string>("news", { history });
    const server = serveRt(rt);
    const stops: (() => void)[] = [server.close];
    return {
      rt,
      news,
      server,
      async visit() {
        const overSocket: string[] = [];
        const overStream: string[] = [];
        const client = connect(server.http);
        client.join("news", { onMessage: (text: string) => void overSocket.push(text) });
        const controller = new AbortController();
        const { body } = await fetch(`${server.http}?channel=news`, { signal: controller.signal });
        const { promise: isIn, resolve } = Promise.withResolvers<void>();
        void (async () => {
          let text = "";
          for await (const part of body!.pipeThrough(new TextDecoderStream())) {
            const frames = (text += part).split("\n\n");
            text = frames.pop()!;
            for (const frame of frames) {
              if (frame.includes("event: ok")) resolve();
              else if (!frame.startsWith(":") && !frame.startsWith("retry"))
                overStream.push(JSON.parse(frame.split("data: ")[1]!));
            }
          }
        })().catch(() => {});
        stops.push(client.close, () => controller.abort());
        await isIn;
        while (!news.subscribers({}) || news.subscribers({}) % 2) await Bun.sleep(5);
        return { overSocket, overStream };
      },
      stop: () => stops.reverse().forEach((stop) => stop()),
    };
  };
  const hasAll = async (got: string[][], count: number) => {
    for (let i = 0; i < 400 && got.some(({ length }) => length < count); i++) await Bun.sleep(5);
  };

  test.skipIf(isSkipped).each([0, 100])(
    "whoever is connected gets the messages of each, whichever started first (history: %p)",
    async (history) => {
      const redis = await startOwnRedis();
      const old = makeServer(redis.url, history);
      await Bun.sleep(20);
      const young = makeServer(redis.url, history);
      try {
        const got = [await old.visit(), await young.visit()].flatMap(Object.values) as string[][];
        const inTurn = ["old 1", "young 1", "old 2", "young 2", "old 3"];
        for (const text of inTurn) await (text.startsWith("old") ? old : young).news.publish({}, text);
        const atOnce = Array.from({ length: 40 }, (_, i) => (i % 2 ? old : young).news.publish({}, `at once ${i}`));
        await Promise.all(atOnce);
        // Not later than the ones before, although this server started in between.
        const newest = makeServer(redis.url, history);
        await newest.news.publish({}, "newest");
        await old.news.publish({}, "the last one");
        newest.stop();
        await hasAll(got, 47);
        for (const texts of got) expect(texts).toEqual(got[0]!);
        expect(got[0]!.slice(0, 5)).toEqual(inTurn);
        expect(got[0]!.slice(-2)).toEqual(["newest", "the last one"]);
        expect(new Set(got[0]).size).toBe(47);
      } finally {
        old.stop();
        young.stop();
        await redis.stop();
      }
    },
  );

  test.skipIf(isSkipped).each([0, 100])(
    "a message whose confirmation takes long isn't overtaken by the next one of another server (history: %p)",
    async (history) => {
      const redis = await startOwnRedis();
      const isSent = Promise.withResolvers<void>();
      const mayGoOn = Promise.withResolvers<void>();
      const slow = makeServer(
        redisThatAnswers(redis.url, async (answer) => {
          await answer;
          isSent.resolve();
          await mayGoOn.promise;
          return answer;
        }),
        history,
      );
      const fast = makeServer(redis.url, history);
      try {
        const got = [await slow.visit(), await fast.visit()].flatMap(Object.values) as string[][];
        const first = slow.news.publish({}, "first");
        await isSent.promise;
        await fast.news.publish({}, "second");
        await hasAll(got.slice(2), 2);
        await Bun.sleep(50);
        mayGoOn.resolve();
        await first;
        await hasAll(got, 2);
        expect(got).toEqual(Array(4).fill(["first", "second"]));
      } finally {
        slow.stop();
        fast.stop();
        await redis.stop();
      }
    },
  );

  test.skipIf(isSkipped).each([0, 5])(
    "ids go on growing after the clock of Redis was set back (history: %p)",
    async (history) => {
      const redis = await startOwnRedis();
      const admin = new RedisClient(redis.url);
      const { news, visit, stop } = makeServer(redis.url, history);
      try {
        const { overSocket, overStream } = await visit();
        // As if the clock had been two hours ahead until now.
        const ahead = Date.now() + 7_200_000;
        await admin.send("XADD", ["p:order", `${ahead}-0`, "", ""]);
        const ids = [await news.publish({}, "one"), await news.publish({}, "two")];
        expect(ids.map((id) => Number(id.split("-")[0]))).toEqual([ahead, ahead]);
        await hasAll([overSocket, overStream], 2);
        expect([overSocket, overStream]).toEqual([
          ["one", "two"],
          ["one", "two"],
        ]);
      } finally {
        stop();
        admin.close();
        await redis.stop();
      }
    },
  );

  test.skipIf(isSkipped)("a full Redis still passes messages on, and what it can't keep goes to nobody", async () => {
    const redis = await startOwnRedis();
    const admin = new RedisClient(redis.url);
    const servers = [makeServer(redis.url, 0), makeServer(redis.url, 0)];
    const keeping = makeServer(redis.url, 5);
    try {
      const got = [await servers[0]!.visit(), await servers[1]!.visit()].flatMap(Object.values) as string[][];
      await servers[1]!.news.publish({}, "before");
      await admin.send("CONFIG", ["SET", "maxmemory", "1"]);
      for (const i of [0, 1, 2, 3]) await servers[i % 2]!.news.publish({}, `full ${i}`);
      for (const { news } of servers) await news.publish({}, "once", { idempotencyKey: "a" });
      await expect(keeping.news.publish({}, "lost")).rejects.toThrow("didn't confirm");
      await admin.send("CONFIG", ["SET", "maxmemory", "0"]);
      await servers[0]!.news.publish({}, "after");
      await hasAll(got, 7);
      expect(got).toEqual(Array(4).fill(["before", "full 0", "full 1", "full 2", "full 3", "once", "after"]));
    } finally {
      for (const { stop } of [...servers, keeping]) stop();
      admin.close();
      await redis.stop();
    }
  });

  const joinSince = async (url: string, since?: string, rewind?: number) => {
    const live = openWs(url);
    await live.ready;
    await live.nextJson();
    live.ws.send(JSON.stringify({ t: "j", c: "news", s: since, w: rewind }));
    const frames = [await live.nextJson()];
    while (frames.at(-1).t !== "ok") frames.push(await live.nextJson());
    live.ws.close();
    return { ok: frames.pop(), texts: frames.map(({ d }) => d) };
  };

  test.skipIf(isSkipped)(
    "while one deploy keeps a history and another doesn't, nobody misses a message in silence",
    async () => {
      const redis = await startOwnRedis();
      const [without, keeping] = [makeServer(redis.url, 0), makeServer(redis.url, 5)];
      try {
        const { overSocket, overStream } = await keeping.visit();
        const seen = await keeping.news.publish({}, "seen");
        await without.news.publish({}, "not kept");
        const kept = await keeping.news.publish({}, "kept");
        const later = await keeping.news.publish({}, "later");
        await hasAll([overSocket, overStream], 4);
        expect(overSocket).toEqual(["seen", "not kept", "kept", "later"]);
        expect(overStream).toEqual(overSocket);
        expect((await joinSince(keeping.server.ws, seen)).ok.r).toBeGreaterThan(0);
        expect(await joinSince(keeping.server.ws, kept)).toEqual({
          ok: { t: "ok", c: "news", id: later },
          texts: ["later"],
        });
        expect((await joinSince(without.server.ws, kept)).ok.r).toBeGreaterThan(0);
      } finally {
        without.stop();
        keeping.stop();
        await redis.stop();
      }
    },
  );

  test.skipIf(isSkipped)(
    "whoever joined without a message yet gets what was sent after they left, from any server",
    async () => {
      const redis = await startOwnRedis();
      const [one, two] = [makeServer(redis.url, 5), makeServer(redis.url, 5)];
      try {
        const before = await one.news.publish({}, "before");
        const { ok, texts } = await joinSince(two.server.ws);
        expect([ok.id, texts]).toEqual([before, []]);
        await one.news.publish({}, "missed");
        for (const { server } of [one, two]) {
          const back = await joinSince(server.ws, ok.id);
          expect([back.ok.r, back.texts]).toEqual([undefined, ["missed"]]);
        }
      } finally {
        one.stop();
        two.stop();
        await redis.stop();
      }
    },
  );

  test.skipIf(isSkipped).each([
    ["XRANGE", "is told to load again"],
    ["XREVRANGE", "gets the newest ones"],
  ])("whoever joins while more is sent than the history keeps (%s) %s", async (command) => {
    const redis = await startOwnRedis();
    const isRead = Promise.withResolvers<void>();
    const mayGoOn = Promise.withResolvers<void>();
    let isSlow = false;
    const answer = async (rows: Promise<unknown>) => {
      await rows;
      if (isSlow) isRead.resolve();
      if (isSlow) await mayGoOn.promise;
      return rows;
    };
    const { news, server, visit, stop } = makeServer(redisThatAnswers(redis.url, answer, command), 2);
    try {
      const { overSocket } = await visit();
      const seen = await news.publish({}, "seen");
      isSlow = true;
      const joined = command === "XRANGE" ? joinSince(server.ws, seen) : joinSince(server.ws, undefined, 2);
      await isRead.promise;
      for (const text of ["1", "2", "3"]) await news.publish({}, text);
      await hasAll([overSocket], 4);
      mayGoOn.resolve();
      const { ok, texts } = await joined;
      expect([ok.r > 0, texts]).toEqual(command === "XRANGE" ? [true, []] : [false, ["2", "3"]]);
    } finally {
      stop();
      await redis.stop();
    }
  });

  test.skipIf(isSkipped)("whoever is put out right after a message still gets it", async () => {
    const redis = await startOwnRedis();
    const { rt, news, server, stop } = makeServer(redis.url, 0);
    try {
      for (let i = 0; i < 20; i++) {
        const live = openWs(server.ws);
        await live.ready;
        await live.nextJson();
        live.ws.send(JSON.stringify({ t: "j", c: "news" }));
        await live.nextJson();
        await news.publish({}, "goodbye");
        await rt.revoke({ userId: "ann" });
        expect((await live.nextJson()).d).toBe("goodbye");
        expect((await live.onClose).code).toBe(4003);
      }
    } finally {
      stop();
      await redis.stop();
    }
  });
});

test("whoever comes back to another worker that started in the same millisecond hears that something was missed", async () => {
  setSystemTime(new Date());
  const workers = [0, 1].map(() => {
    const rt = createRealtime({ dev: true });
    return { news: rt.channel("news", { history: 5 }), server: serveRt(rt) };
  });
  setSystemTime();
  try {
    const ids = [];
    for (const { news } of workers) for (const text of ["one", "two"]) ids.push(await news.publish({}, text));
    expect(new Set(ids).size).toBe(4);
    const live = openWs(workers[1]!.server.ws);
    await live.ready;
    await live.nextJson();
    live.ws.send(JSON.stringify({ t: "j", c: "news", s: ids[0] }));
    expect((await live.nextJson()).r).toBeGreaterThan(0);
    live.ws.close();
  } finally {
    for (const { server } of workers) server.close();
  }
});

test("two calls at once with the same idempotencyKey say the same id, of the message that went out", async () => {
  const news = createRealtime({ dev: true }).channel("news", { history: 5 });
  const [one, two] = await Promise.all([1, 2].map(() => news.publish({}, "hi", { idempotencyKey: "a" })));
  expect(two).toBe(one!);
});

/** Channels and keys of the same few pieces, so that many of them look alike once they are put together. */
async function expectOneMessageForEachKey(rt: ReturnType<typeof createRealtime>) {
  const piece = () => ["a", "b", ":", "1", "#", "\0"][Math.floor(Math.random() * 6)]!;
  const channels = ["a", "b", "a:b", "a:b:1", "a:1", "1:a", "b:a:b"].map((name) => rt.channel(name));
  const ids = new Map<string, string>();
  for (let round = 0; round < 400; round++) {
    const channel = Math.floor(Math.random() * channels.length);
    const key = Array.from({ length: 1 + Math.floor(Math.random() * 4) }, piece).join("");
    const id = await channels[channel]!.publish({}, "hi", { idempotencyKey: key });
    const of = JSON.stringify([channel, key]);
    expect([of, ids.get(of) ?? id]).toEqual([of, id]);
    ids.set(of, id);
  }
  expect(new Set(ids.values()).size).toBe(ids.size);
}

test("a message is left out only for the same key in the same channel", () =>
  expectOneMessageForEachKey(createRealtime({ dev: true })));

describe("bloodjet/realtime multi-process Redis scaling", () => {
  test.skipIf(skipIfNoRedis("keys of channels"))(
    "a message is left out only for the same key in the same channel, also over Redis",
    async () => {
      const redis = await startOwnRedis();
      try {
        await expectOneMessageForEachKey(createRealtime({ redis: redis.url }));
      } finally {
        await redis.stop();
      }
    },
  );

  test.skipIf(skipIfNoRedis("messages of other programs"))(
    "what an older server or another program sends over Redis breaks nobody's connection",
    async () => {
      const redis = await startOwnRedis();
      const redisPrefix = "bj:test:" + Bun.randomUUIDv7();
      const rt = createRealtime({ redis: redis.url, redisPrefix });
      const chat = rt.channel("chat", { public: true, history: 10 });
      const s = serveRt(rt);
      const other = new RedisClient(redis.url);
      try {
        const streams = await Promise.all([1, 2].map(() => fetch(`${s.http}?channel=chat`)));
        const { ws, ready, nextJson } = openWs(s.ws);
        await ready;
        await nextJson();
        ws.send(JSON.stringify({ t: "j", c: "chat" }));
        expect((await nextJson()).t).toBe("ok");
        const id = `${Date.now()}-1`;
        for (const bad of [
          { id },
          { id, d: 5 },
          { id, d: "undefined" },
          { id, d: "" },
          { d: "1" },
          { id: "x", d: "1" },
        ])
          await other.publish(`${redisPrefix}:m:chat`, JSON.stringify(bad));
        await other.publish(`${redisPrefix}:m:chat`, "null");
        await other.send("XADD", [`${redisPrefix}:h:chat`, "*", "d", "undefined"]);
        await chat.publish({}, "last");
        expect((await nextJson()).d).toBe("last");
        for (const { body } of streams) {
          let text = "";
          for await (const part of body!.pipeThrough(new TextDecoderStream())) {
            text += part;
            if (text.includes("last")) break;
          }
          expect(text.match(/^data: .+/gm)).toEqual(['data: "last"']);
        }
        ws.send(JSON.stringify({ t: "l", c: "chat" }));
        ws.send(JSON.stringify({ t: "j", c: "chat", w: 5 }));
        expect((await nextJson()).d).toBe("last");
        expect((await nextJson()).t).toBe("ok");
      } finally {
        other.close();
        s.close();
        await redis.stop();
      }
    },
  );

  test.skipIf(skipIfNoRedis("two hubs"))(
    "two hubs share pub/sub, Streams replay across restart, idempotencyKey, and cross-process revoke",
    async () => {
      const redis = await startOwnRedis();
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
        await redis.stop();
      }
    },
  );
});

describe("bloodjet/realtime Bloodjet site integration (<Live>, zero JS on unused pages, build/start/dev)", () => {
  test("unused pages ship 0 B JS, <Live> ships a small script (no Preact), publishes from API route in start & dev", async () => {
    const dir = makeDir();
    mkdirSync(join(dir, "api"), { recursive: true });
    writeFileSync(
      join(dir, "channels.ts"),
      `
import { createRealtime } from ${JSON.stringify(import.meta.dir + "/../src/batteries/realtime")};
export const rt = createRealtime();
export const ticker = rt.channel<{ sym: string }, string>("ticker:[sym]", { history: 10 });
`,
    );
    writeFileSync(
      join(dir, "api/push.ts"),
      `
import { ticker } from "../channels";
export async function POST(req: Request) {
  const { sym, price } = await req.json();
  const id = await ticker.publish({ sym }, String(price));
  return Response.json({ id });
}
`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `
import { Live } from ${JSON.stringify(import.meta.dir + "/../src/batteries/realtime")};
import { rt, ticker } from "./channels";
export default {
  realtime: rt,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Static Home</h1></main> },
    {
      path: "/live",
      meta: { title: "Live" },
      body: <main><Live channel={ticker} params={{ sym: "BTC" }} mode="text" rewind={1}>$90,000</Live></main>,
    },
    {
      path: "/live-sse",
      meta: { title: "Live SSE" },
      body: <main><Live channel={ticker} params={{ sym: "BTC" }} mode="text" transport="sse">$90,000</Live></main>,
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
    // The full page chunk adds about 63 B that start the islands.
    const cliBuilt = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/batteries/realtime.client.ts")],
      target: "browser",
      minify: true,
      define: { "process.env.BLOODJET_DEV": '"false"' },
    });
    const cliBr = brotliCompressSync(new Uint8Array(await cliBuilt.outputs[0].arrayBuffer()), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    // With the try/catch that lets no part of the page keep another from a message or a sign-out. 55 B keep the items of a
    // list apart after a gap. 870 B tie the page to one visitor, also on a
    // site without navigation and after Back. 220 B of them keep a click on a slow page when somebody signs out meanwhile.
    // 52 B ask again for a channel when the server had no answer. 60 B connect again when the page became the visitor's
    // while it connected, and keep a page hidden that has to load again where the storage of the tab can't count the loads.
    // 17 B say to every script of a page whose an answer is.
    expect(cliBr.length).toBeLessThanOrEqual(4_250);
    // The same for the script of a page, which has the client in it.
    expect(wsBr.length).toBeLessThanOrEqual(4_250);

    // Live SSE page script is tiny
    const sseHtml = await Bun.file(join(dir, "dist/live-sse/index.html")).text();
    const sseScript = sseHtml.match(/src="(\/_bloodjet\/[^"]+\.js)"/)?.[1];
    expect(sseScript).toBeTruthy();
    const sseBr = brotliCompressSync(await Bun.file(join(dir, "dist", sseScript!)).bytes(), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    // 35 B of it to say since when the page is there, and to come back with that after a lost connection.
    // 60 B connect again when the page became the visitor's meanwhile, and keep it hidden where the loads can't be counted.
    expect(sseBr.length).toBeLessThanOrEqual(3_550);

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
      expect(liveMsg.d).toBe("$99,500");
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
      expect((await ws.nextJson()).d).toBe("$100,000");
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
      import { publish } from ${JSON.stringify(import.meta.dir + "/../src/build/build.tsx")};
      import { start } from ${JSON.stringify(import.meta.dir + "/../src/server/serve.ts")};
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

  test("createRealtime({ auth: session.get }) authenticates WS+SSE without a cast and forwards rolling Set-Cookie", async () => {
    const base = new Date("2026-06-15T00:00:00Z").getTime();
    setSystemTime(base);
    type User = { id: string; room: string };
    const session = createSession<User>({
      name: "sid",
      store: ":memory:",
      maxAge: 100,
      rolling: true,
    });

    const mintCookies = new Bun.CookieMap();
    await session.set({ cookies: mintCookies, request: new Request("http://127.0.0.1/") }, { id: "u1", room: "lobby" });
    const cookiePair = mintCookies.toSetCookieHeaders()[0]!.split(";")[0]!;

    const rt = createRealtime<User>({ auth: session.get });
    const ch = rt.channel<{ room: string }, { text: string }>("room:[room]", {
      authorize: ({ auth, params }) => !!auth && auth.room === params.room,
    });
    const s = serveRt(rt);
    try {
      // Unauthenticated SSE and WS are rejected with 401
      const unauthSse = await fetch(`http://127.0.0.1:${s.server.port}/_bloodjet/rt?channel=room:lobby`);
      expect(unauthSse.status).toBe(401);

      // Advance past half-life so rolling session refreshes Set-Cookie (__Host- + Secure outside dev server)
      setSystemTime(base + 60_000);
      const ac = new AbortController();
      const sseRes = await fetch(`http://127.0.0.1:${s.server.port}/_bloodjet/rt?channel=room:lobby`, {
        headers: { Cookie: cookiePair },
        signal: ac.signal,
      });
      expect(sseRes.status).toBe(200);
      const sseSetCookie = sseRes.headers.get("set-cookie") ?? "";
      expect(sseSetCookie).toContain("__Host-sid=");
      expect(sseSetCookie).toMatch(/;\s*Secure\b/i);
      ac.abort();

      // Advance past new half-life so WS handshake also receives 101 Switching Protocols + refreshed Set-Cookie
      setSystemTime(base + 120_000);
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
                  `Origin: http://127.0.0.1:${s.server.port}\r\n` +
                  `Cookie: ${cookiePair}\r\n\r\n`,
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
      expect(rawHandshake).toMatch(/set-cookie:\s*__Host-sid=/i);

      // End-to-end WS fanout using the session cookie
      const ws = openWs(`ws://127.0.0.1:${s.server.port}/_bloodjet/rt`, { Cookie: cookiePair });
      await ws.ready;
      expect((await ws.nextJson()).t).toBe("hi");
      ws.ws.send(JSON.stringify({ t: "j", c: "room:lobby" }));
      expect((await ws.nextJson()).t).toBe("ok");
      ch.publish({ room: "lobby" }, { text: "hello" });
      expect((await ws.nextJson()).d).toEqual({ text: "hello" });
      ws.ws.close();
    } finally {
      setSystemTime();
      s.close();
    }
  });

  test("a topic that fits two patterns belongs to the narrower one, whichever was written first", async () => {
    const rt = createRealtime();
    rt.channel("[kind]:[id]", { public: true });
    rt.channel("dm:[id]", { authorize: () => false });
    const server = serveRt(rt);
    try {
      const ask = async (topic: string) => {
        const client = openWs(server.ws);
        await client.ready;
        client.ws.send(JSON.stringify({ t: "j", c: topic }));
        let answer = await client.nextJson();
        while (answer.c !== topic) answer = await client.nextJson();
        client.ws.close();
        return answer.t;
      };
      expect(await ask("dm:42")).toBe("e");
      expect(await ask("news:42")).toBe("ok");
    } finally {
      server.close();
    }
    for (const pattern of ["[type]:[name]", "[kind]:42"]) expect(() => rt.channel(pattern)).toThrow(/same topic/);
    expect(() => rt.channel("dm:42")).not.toThrow();
  });

  test("<Live> makes params optional when channel pattern has no [param] segments and rejects removed HTML modes", async () => {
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
        h(Live, { channel: board, mode: "text" }, h("p", null, "Operational")),
        h(Live, { channel: board, params: {} }, h("p", null, "Also ok")),
        h(Live, { channel: room, params: { id: "lobby" } }, h("p", null, "Room")),
      ),
    );
    expect(html).toContain('data-live-id="status"');
    expect(html).toContain('data-live-id="room:lobby"');

    // Unsupported HTML modes throw an error
    expect(() =>
      renderServer(h(Islands.Provider, { value: reg }, h(Live, { channel: board, mode: "update" as any }))),
    ).toThrow(/Unsupported Live mode "update"/);
    expect(() =>
      renderServer(h(Islands.Provider, { value: reg }, h(Live, { channel: board, mode: "replace" as any }))),
    ).toThrow(/Unsupported Live mode "replace"/);

    // @ts-expect-error parameterized channel still requires `params`
    void h(Live, { channel: room });
  });
});

describe("bloodjet/realtime periodic auth recheck (default-on, WS+SSE, rotation recovery, outage grace, session sharing, passive idle expiry)", () => {
  test("recheck reruns opts.auth for WS and SSE even on channels without authorize, closes revoked sessions, and shares 1 lookup per session", async () => {
    const store = (await import("../src/batteries/session")).sqliteSessionStore(":memory:");
    const sessions = createSession<{ userId: string }>({
      store,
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
      recheckMs: 200,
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
      store,
    });
    const c1 = new Bun.CookieMap();
    await sessions.regenerate(c1, { userId: "bob" });
    let activeCookie = c1.toSetCookieHeaders()[0]!.split(";")[0]!;

    const rt = createRealtime({ auth: sessions.get, recheckMs: 200 });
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

  test("transient store outage keeps connections until their last yes runs out, closes them then, and denies immediately on 401/403 throw", async () => {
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
      recheckMs: 200,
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

  test("recheck is on by default (30s staggered), does NOT renew rolling idle sessions, and SSE recovers across rotation", async () => {
    // 1. Default-on 30s staggered scheduling without passing recheckMs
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
        if (typeof ms === "number" && ms >= 15_000 && ms <= 30_000) delays.push(ms);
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
      store: idleStore,
      maxAge: 100,
      absoluteMaxAge: 1000,
      rolling: true,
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
      recheckMs: 200,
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
      store,
    });
    const c1 = new Bun.CookieMap();
    await sessions.regenerate(c1, { userId: "carol" });
    const ck1 = c1.toSetCookieHeaders()[0]!.split(";")[0]!;

    const rtSse = createRealtime({ auth: sessions.get, recheckMs: 200 });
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
      recheckMs: 200,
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
      recheckMs: 200,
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

test("<Live> is text-only in real Chromium: { html } payloads are never injected into the DOM and plain strings render verbatim", async () => {
  const { launchChrome } = await import("./_chrome");
  const dir = makeDir();
  mkdirSync(join(dir, "api"), { recursive: true });
  writeFileSync(
    join(dir, "channels.ts"),
    `import { createRealtime } from ${JSON.stringify(import.meta.dir + "/../src/batteries/realtime")};
export const rt = createRealtime();
export const feed = rt.channel<{ id: string }, any>("feed:[id]", { public: true, history: 10 });
export const news = rt.channel<{}, any>("news", { public: true });
export const items = ["one", "two"];
`,
  );
  writeFileSync(
    join(dir, "api/push.ts"),
    `import { feed, items, news, rt } from "../channels";
export function GET() {
  return Response.json({ subs: feed.subscribers({ id: "1" }), readers: news.subscribers({}) });
}
export async function POST(req: Request) {
  const body = await req.json();
  if (body.kind === "obj") await feed.publish({ id: "1" }, { html: body.html });
  else if (body.kind === "arr") await feed.publish({ id: "1" }, { html: [body.html] });
  else if (body.kind === "str") await feed.publish({ id: "1" }, body.text);
  else if (body.kind === "gap") {
    items.push(body.text);
    await rt.revoke({ channel: "news", reconnect: true });
  } else if (body.kind === "news") await news.publish({}, { id: body.text, text: body.text });
  return Response.json({ ok: true });
}
`,
  );
  writeFileSync(
    join(dir, "site.tsx"),
    `import type { Site } from ${JSON.stringify(import.meta.dir + "/../src/index")};
import { Live } from ${JSON.stringify(import.meta.dir + "/../src/batteries/realtime")};
import { rt, feed, items, news } from "./channels";
export default {
  realtime: rt,
  visitor: null, pages: [
    { path: "/", body: <main><h1>Home</h1></main> },
    {
      path: "/list/",
      meta: { title: "List" },
      render: () => <Live channel={news} mode="append">{items.map((item) => <div data-live-item-id={item}><b>{item}</b></div>)}</Live>,
    },
    {
      path: "/live/",
      body: (
        <main>
          <script dangerouslySetInnerHTML={{ __html: "window.__xss = [];" }} />
          <Live channel={feed} params={{ id: "1" }} mode="text"><p id="init">Ready</p></Live>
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
    const post = async (body: unknown) => {
      const { status } = await fetch(`${srv.url.origin}/api/push`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: srv.url.origin },
        body: JSON.stringify(body),
      });
      expect(status).toBe(200);
    };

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

    // Attack: untrusted { html } string & array must never inject DOM nodes or execute scripts
    await post({
      kind: "obj",
      html: '<p id="s1">Injected</p><img src="x" onerror="window.__xss.push(1)">',
    });
    await post({
      kind: "arr",
      html: '<img src="x" onerror="window.__xss.push(2)">',
    });
    await Bun.sleep(150);
    expect(await ev<boolean>("Boolean(document.getElementById('s1'))")).toBe(false);
    expect(await ev<number[]>("window.__xss")).toEqual([]);

    // Plain string containing <script> and < arrives verbatim as textContent
    await post({ kind: "str", text: "use the <script> tag & if a<b" });
    while (
      (await ev<string>("document.querySelector('[data-live-id]').textContent")) !== "use the <script> tag & if a<b"
    ) {
      await Bun.sleep(20);
    }
    expect(await ev<number[]>("window.__xss")).toEqual([]);

    // After a gap the list comes from the page, and is still one of single items that messages replace or add to.
    const list = () => ev<string>("document.querySelector('[data-live-id]')?.innerHTML");
    const item = (text: string) => `<div data-live-item-id="${text}">${text}</div>`;
    const readers = async () => (await (await fetch(`${srv.url.origin}/api/push`)).json()).readers as number;
    await send("Page.navigate", { url: `${srv.url.origin}/list/` }, sessionId);
    while (!(await readers())) await Bun.sleep(20);
    await post({ kind: "gap", text: "missed" });
    while (!(await list())?.includes("missed")) await Bun.sleep(20);
    expect(await list()).toBe(["one", "two", "missed"].map(item).join(""));
    for (const text of ["two", "three"]) await post({ kind: "news", text });
    while (!(await list()).includes("three")) await Bun.sleep(20);
    expect(await list()).toBe(["one", "two", "missed", "three"].map(item).join(""));
    bws.close();
  } finally {
    await chrome.close();
    await srv.stop(true);
  }
}, 30_000);

test("WS ping 'p' uses dedicated rate budget (busy honest client keeps ponging; ping flood closes 1008)", async () => {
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

test("a full history drops the oldest rooms, and says so to who comes back; thousands of live rooms stay", async () => {
  const rt = createRealtime({ maxSubscriptions: 5000, maxMessagesPerSecond: 100_000 });
  const ch = rt.channel<{ id: string }, { n: number; text?: string }>("ephemeral:[id]", { public: true, history: 5 });
  const s = serveRt(rt);
  try {
    // 1. Join empty room:a -> receive the id before the first message -> disconnect
    const c1 = openWs(s.ws);
    await c1.ready;
    await c1.nextJson(); // hi
    c1.ws.send(JSON.stringify({ t: "j", c: "ephemeral:a" }));
    const okEmpty = await c1.nextJson();
    expect(okEmpty.t).toBe("ok");
    const zeroId: string = okEmpty.id;
    c1.ws.close();
    await c1.onClose;

    // All rooms together keep 50 MB, so 1,000 that are as large as room:a push it out.
    await ch.publish({ id: "a" }, { n: 42, text: "x".repeat(60_000) });
    for (let i = 0; i < 1_000; i++) {
      await ch.publish({ id: `other${i}` }, { n: i, text: "x".repeat(60_000) });
    }

    // Reconnect WS with that id -> MUST receive resync (r: true), never silently drop n=42
    const c2 = openWs(s.ws);
    await c2.ready;
    await c2.nextJson();
    c2.ws.send(JSON.stringify({ t: "j", c: "ephemeral:a", s: zeroId }));
    const okAfterEvict = await c2.nextJson();
    expect(okAfterEvict.t).toBe("ok");
    expect(okAfterEvict.r).toBeGreaterThan(0);
    c2.ws.close();

    // Reconnect SSE with that Last-Event-ID -> MUST emit event: resync
    const ac = new AbortController();
    const sseRes = await fetch(`${s.http}?channel=ephemeral:a`, {
      headers: { "Last-Event-ID": zeroId },
      signal: ac.signal,
    });
    const rd = sseRes.body!.getReader();
    let sseBuf = "";
    while (!sseBuf.includes("event: resync")) sseBuf += new TextDecoder().decode((await rd.read()).value);
    expect(sseBuf).toContain("event: resync");
    await rd.cancel();
    ac.abort();

    // Even if a newer message is published to room:a after eviction, that id still triggers resync (n=42 was lost)
    await ch.publish({ id: "a" }, { n: 99 });
    const c3 = openWs(s.ws);
    await c3.ready;
    await c3.nextJson();
    c3.ws.send(JSON.stringify({ t: "j", c: "ephemeral:a", s: zeroId }));
    const okAfterRepub = await c3.nextJson();
    expect(okAfterRepub.t).toBe("ok");
    expect(okAfterRepub.r).toBeGreaterThan(0);
    c3.ws.close();

    // 2. >4,096 live rooms: keep 4,200 rooms actively subscribed, publish to all of them -> zero live rooms evicted
    const holder = openWs(s.ws);
    await holder.ready;
    await holder.nextJson();
    for (let i = 0; i < 4_200; i++) {
      holder.ws.send(JSON.stringify({ t: "j", c: `ephemeral:live${i}` }));
    }
    for (let i = 0; i < 4_200; i++) {
      const f = await holder.nextJson();
      expect(f.t).toBe("ok");
    }
    for (let i = 0; i < 4_200; i++) {
      await ch.publish({ id: `live${i}` }, { n: i });
    }
    // Verify oldest live room still has its history intact (rewind returns n=0)
    const checker = openWs(s.ws);
    await checker.ready;
    await checker.nextJson();
    checker.ws.send(JSON.stringify({ t: "j", c: "ephemeral:live0", w: 5 }));
    expect((await checker.nextJson()).d).toEqual({ n: 0 });
    expect((await checker.nextJson()).t).toBe("ok");
    checker.ws.close();
    holder.ws.close();
  } finally {
    s.close();
  }
});

test("a page at the path of realtime is refused, because no visitor would get a connection", async () => {
  for (const path of ["/live", "/live/"]) {
    const dir = makeDir();
    writeFileSync(
      join(dir, "site.tsx"),
      `import { createRealtime } from "bloodjet/realtime";
      const page = (path) => ({ path, meta: { title: path }, body: "Page " + path });
      export default { realtime: createRealtime({ path: "${path}" }), pages: [page("/"), page("/live/")] };`,
    );
    await expect(publish(dir)).rejects.toThrow(`Site.realtime has the path ${path}`);
  }
});

test("start() E2E: cookie-authenticated WS and SSE survive 3 periodic rechecks outside locked request scope and cut off after revokeAll()", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-rt-recheck-e2e-"));
  try {
    mkdirSync(join(dir, "api"), { recursive: true });
    const repo = join(import.meta.dir, "..");
    writeFileSync(
      join(dir, "lib.ts"),
      `import { createSession } from ${JSON.stringify(join(repo, "src/batteries/session.ts"))};
import { createRealtime } from ${JSON.stringify(join(repo, "src/batteries/realtime.ts"))};
export const sessions = createSession<{ userId: string }>({ store: "recheck", maxAge: 3600 });
export const rt = createRealtime({
  recheckMs: 120,
  auth: (req, jar) => sessions.get(req, jar),
});
export const ch = rt.channel<{ u: string }, { m: string }>("priv:[u]", {
  history: 5,
  authorize: ({ auth, params }) => (auth as { userId?: string } | null)?.userId === params.u,
});
`,
    );
    writeFileSync(
      join(dir, "api/x.ts"),
      `import { sessions, ch } from "../lib";
export async function POST(req: Request, ctx: any) {
  const b = await req.json() as { op: string; u?: string; m?: string };
  if (b.op === "login") await sessions.regenerate(ctx, { userId: b.u! }, { userId: b.u! });
  if (b.op === "revoke") await sessions.revokeAll(b.u!);
  if (b.op === "pub") await ch.publish({ u: b.u! }, { m: b.m! });
  return Response.json({ ok: true });
}
`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from ${JSON.stringify(join(repo, "src/index.tsx"))};
import { rt, sessions } from "./lib";
export default { visitor: sessions, realtime: rt, pages: [{ path: "/", meta: { title: "h" }, body: <h1>H</h1> }] } satisfies Site;
`,
    );

    await publish(dir, { json: true });
    using server = await start(dir, 0);
    const base = server.url.origin;
    const post = (body: object, cookie = "") =>
      fetch(`${base}/api/x`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });

    const loginRes = await post({ op: "login", u: "alice" });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    expect(cookie).toContain("bloodjet_session=");

    // Connect both WS and SSE with session cookie
    let wsClosed = false;
    let wsMsgs = "";
    const ws = new WebSocket(`${base.replace("http", "ws")}/_bloodjet/rt`, {
      headers: { cookie, origin: base },
    } as unknown as string[]);
    await new Promise<void>((res, rej) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ t: "j", c: "priv:alice" }));
        res();
      };
      ws.onerror = () => rej(new Error("ws failed to open"));
    });
    ws.onmessage = (e) => {
      wsMsgs += String(e.data);
    };
    ws.onclose = () => {
      wsClosed = true;
    };

    const ac = new AbortController();
    const sseRes = await fetch(`${base}/_bloodjet/rt?channel=${encodeURIComponent("priv:alice")}`, {
      headers: { accept: "text/event-stream", cookie, origin: base },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    let sseMsgs = "";
    let sseClosed = false;
    const sseReader = (async () => {
      const dec = new TextDecoder();
      try {
        for await (const chunk of sseRes.body!) sseMsgs += dec.decode(chunk);
      } catch {}
      sseClosed = true;
    })();

    // Wait across at least 3 periodic rechecks (> 450ms with recheckMs: 120)
    await Bun.sleep(500);
    expect(wsClosed).toBe(false);
    expect(sseClosed).toBe(false);

    await post({ op: "pub", u: "alice", m: "ALIVE_AFTER_3_RECHECKS" }, cookie);
    await Bun.sleep(150);
    expect(wsMsgs).toContain("ALIVE_AFTER_3_RECHECKS");
    expect(sseMsgs).toContain("ALIVE_AFTER_3_RECHECKS");

    // Revoke session and verify both WS and SSE are cut off and never receive post-revocation messages
    await post({ op: "revoke", u: "alice" }, cookie);
    await Bun.sleep(350);
    expect(wsClosed).toBe(true);
    expect(sseClosed).toBe(true);

    await post({ op: "pub", u: "alice", m: "AFTER_REVOKE_SECRET" }, cookie);
    await Bun.sleep(100);
    expect(wsMsgs).not.toContain("AFTER_REVOKE_SECRET");
    expect(sseMsgs).not.toContain("AFTER_REVOKE_SECRET");

    ac.abort();
    await sseReader;
  } finally {
    rmSafeSync(dir);
  }
});

describe("a session that ends does so on every server that shares Redis", () => {
  const joined = async (url: string, cookie: string, waitMs?: number) => {
    const live = openWs(url, { Cookie: cookie });
    await live.ready;
    await live.nextJson();
    live.ws.send(JSON.stringify({ t: "j", c: "own" }));
    expect((await live.nextJson(waitMs)).t).toBe("ok");
    return live;
  };
  /** Until Redis is back, nothing can be sent. What is sent before it was their turn can come as "you missed something". */
  const hearAgain = async (
    own: { publish(params: object, data: string): Promise<string> },
    lives: Joined[],
    text: string,
  ) => {
    let isDone = false;
    const sending = (async () => {
      for (; !isDone; await Bun.sleep(50)) await own.publish({}, text).catch(() => {});
    })();
    try {
      for (const live of lives) while ((await live.nextJson(6000)).d !== text);
    } finally {
      isDone = true;
      await sending;
    }
    expect(lives.map(({ closed }) => closed)).toEqual(lives.map(() => null));
  };
  type Joined = Awaited<ReturnType<typeof joined>>;
  const sessions = createSession<{ userId: string }>({ store: ":memory:" });
  /** A request of the browser with this cookie. Returns the cookie it has afterwards. */
  const visit = async (cookie: string, change: (ctx: SessionContext) => Promise<void>) => {
    const cookies = new Bun.CookieMap(cookie);
    await change(cookies);
    return cookies.toSetCookieHeaders()[0]?.split(";")[0] ?? "";
  };
  const signIn = () => visit("", (ctx) => sessions.regenerate(ctx, { userId: "ann" }));
  /** `sessions` tells the live connections of this process, so the other server is another process to it. */
  const makeServer = (
    redis: string | RedisClient,
    redisPrefix: string,
    options: { isElsewhere?: boolean; recheckMs?: number; onAuth?: () => unknown } = {},
  ) => {
    const rt = createRealtime({
      redis,
      redisPrefix,
      recheckMs: options.recheckMs,
      auth: async (req, cookies) => {
        const user = await sessions.get(req, cookies);
        await options.onAuth?.();
        return user;
      },
    });
    const own = rt.channel("own", { history: 5 });
    const known = new Set(endLive());
    const server = serveRt(rt);
    if (options.isElsewhere) for (const listener of endLive()) if (!known.has(listener)) endLive().delete(listener);
    return { rt, own, server };
  };
  const endLive = () =>
    (globalThis as unknown as Record<symbol, Set<unknown>>)[Symbol.for("bloodjet.endLive")] ?? new Set();

  test.skipIf(skipIfNoRedis("a sign-out on two servers"))(
    "at a sign-out, and on all devices but one, without a word about the cookie",
    async () => {
      const redis = await startOwnRedis();
      const redisPrefix = `bj:test:${Bun.randomUUIDv7()}`;
      // Tests before this one may have left sessions of hers, and each one that ends is a message.
      await sessions.revokeAll("ann");
      const [a, b] = [makeServer(redis.url, redisPrefix), makeServer(redis.url, redisPrefix, { isElsewhere: true })];
      const wire: string[] = [];
      const listener = new Bun.RedisClient(redis.url);
      await listener.connect();
      await listener.subscribe(`${redisPrefix}:ctrl`, (message) => void wire.push(message));
      try {
        const [phone, laptop, tablet] = [await signIn(), await signIn(), await signIn()];
        const lives = [];
        for (const cookie of [phone, laptop, tablet]) lives.push(await joined(b.server.ws, cookie));
        const [onPhone, onLaptop, onTablet] = lives as [Joined, Joined, Joined];
        type Joined = Awaited<ReturnType<typeof joined>>;

        await visit(phone, (ctx) => sessions.clear(ctx));
        // The site has answered by now, so the connection on the other server must not get this any more.
        await a.own.publish({}, "after the sign-out");
        expect((await onTablet.nextJson()).d).toBe("after the sign-out");
        expect((await onPhone.onClose).code).toBe(4101);
        expect(onPhone.unread).toEqual([]);

        await visit(laptop, (ctx) => sessions.revokeAll("ann", { except: ctx }));
        expect((await onTablet.onClose).code).toBe(4101);
        expect((await onLaptop.nextJson()).d).toBe("after the sign-out");
        expect(onLaptop.closed).toBeNull();
        // One for the phone, then one for the user and one for the tablet's session. Redis may bring the last a bit later.
        while (wire.length < 3) await Bun.sleep(1);
        expect(wire.length).toBe(3);
        for (const cookie of [phone, laptop, tablet]) expect(wire.join()).not.toContain(cookie.split("=")[1]!);
      } finally {
        listener.close();
        a.server.close();
        b.server.close();
        await redis.stop();
      }
    },
  );

  test.skipIf(skipIfNoRedis("a sign-out without Redis")).each(["says nothing", "is gone"])(
    "while Redis %s, a sign-out still answers and counts here at once, and elsewhere at the next check",
    async (outage) => {
      const redis = await startOwnRedis();
      const { hostname, port } = new URL(redis.url);
      let isAway = false;
      const lines = new Set<Bun.Socket<{ up?: Bun.Socket }>>();
      // Between the servers and Redis.
      using line = Bun.listen<{ up?: Bun.Socket }>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          async open(socket) {
            const early: Uint8Array[] = [];
            socket.data = { up: { write: (bytes: Uint8Array) => early.push(bytes.slice()) } as never };
            lines.add(socket);
            if (isAway && outage === "is gone") return void socket.end();
            const data = (_: unknown, bytes: Uint8Array) => void (isAway || socket.write(bytes));
            const up = await Bun.connect({ hostname, port: Number(port), socket: { data } });
            for (const bytes of early) up.write(bytes);
            socket.data.up = up;
          },
          data: (socket, bytes) => void (isAway || socket.data.up?.write(bytes)),
          close: (socket) => void lines.delete(socket),
        },
      });
      const url = `redis://127.0.0.1:${line.port}`;
      const redisPrefix = `bj:test:${Bun.randomUUIDv7()}`;
      const [a, b] = [
        makeServer(url, redisPrefix),
        makeServer(url, redisPrefix, { isElsewhere: true, recheckMs: 3000 }),
      ];
      const failed = spyOn(console, "error").mockImplementation(() => {});
      try {
        const cookie = await signIn();
        const [here, elsewhere] = [await joined(a.server.ws, cookie), await joined(b.server.ws, cookie)];
        isAway = true;
        if (outage === "is gone") for (const socket of lines) socket.end();
        const signedOut = visit(cookie, (ctx) => sessions.clear(ctx));
        expect((await here.onClose).code).toBe(4101);
        await signedOut;
        expect(failed.mock.calls.join()).toContain("telling other servers of a sign-out failed");
        expect((await elsewhere.onClose).code).toBe(4101);
      } finally {
        failed.mockRestore();
        for (const socket of lines) socket.data.up?.end?.();
        a.server.close();
        b.server.close();
        await redis.stop();
      }
    },
    15_000,
  );

  test.skipIf(skipIfNoRedis("live connections after a restart of Redis"))(
    "Redis restarts twice, and whoever signed out meanwhile is out everywhere, long before the next check",
    async () => {
      const redis = await startOwnRedis();
      const ofTheSite = new RedisClient(redis.url);
      await ofTheSite.connect();
      const redisPrefix = `bj:test:${Bun.randomUUIDv7()}`;
      const a = makeServer(redis.url, redisPrefix);
      const b = makeServer(ofTheSite, redisPrefix, { isElsewhere: true });
      const quiet = [spyOn(console, "error"), spyOn(console, "warn")].map((spy) => spy.mockImplementation(() => {}));
      try {
        for (const round of ["first", "second"]) {
          const [leaving, staying] = [await signIn(), await signIn()];
          const lives = [await joined(b.server.ws, leaving), await joined(b.server.ws, staying)];
          await redis.stop();
          await visit(leaving, (ctx) => sessions.clear(ctx));
          await redis.start();
          await lives[0]!.onClose;

          await expect(joined(b.server.ws, leaving)).rejects.toThrow("401");
          await hearAgain(a.own, [lives[1]!], round);
          lives[1]!.ws.close();
        }
      } finally {
        for (const spy of quiet) spy.mockRestore();
        ofTheSite.close();
        a.server.close();
        b.server.close();
        await redis.stop();
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoRedis("rights taken away while a server is without Redis"))(
    "who was put out while a server had lost Redis hears and sends nothing there any more, and 300 others miss nothing",
    async () => {
      const redis = await startOwnRedis();
      using cable = openCable(redis.url);
      const people = Array.from({ length: 200 }, (_, i) => `p${i}`);
      const [signedOut, demoted] = [new Set(people.slice(0, 25)), new Set(people.slice(25, 50))];
      // Some of those who are put out and some who stay write before it is their turn.
      const writers = new Set([0, 25, 50].flatMap((from) => people.slice(from, from + 10)));
      const said: string[] = [];
      let isOver = false;
      const questions: { at: number; who: string; isAuth: boolean }[] = [];
      const ask = (who: string, isAuth: boolean) => {
        if (isOver) questions.push({ at: performance.now(), who, isAuth });
        return !isOver || !(isAuth ? signedOut : demoted).has(who);
      };
      const makeServer = (url: string) => {
        const rt = createRealtime<{ userId: string }>({
          redis: url,
          redisPrefix: "p",
          auth: (request) => {
            const userId = request.headers.get("cookie")!.split("=")[1]!;
            return ask(userId, true) ? { userId } : undefined;
          },
        });
        const staff = rt.channel<object, number>("staff", {
          history: 1000,
          authorize: ({ auth }) => ask(auth.userId, false),
          onMessage: ({ auth }) => void said.push(auth.userId),
        });
        const plain = rt.channel<object, number>("plain");
        return { rt, staff, plain, server: serveRt(rt) };
      };
      const [near, far] = [makeServer(redis.url), makeServer(cable.url)];
      const warned = spyOn(console, "warn").mockImplementation(() => {});
      const lives: { who: string; heard: number[]; toldOfGap: number; close: () => void; write?: () => void }[] = [];
      const openSocket = async (who: string) => {
        const write = () => socket.send(JSON.stringify({ t: "m", c: "staff", d: "hi" }));
        const live = { who, heard: [] as number[], toldOfGap: 0, close: () => socket.close(), write };
        const headers = { Cookie: `who=${who}`, Origin: new URL(far.server.http).origin };
        const socket = new WebSocket(far.server.ws, { headers } as never);
        const { promise, resolve } = Promise.withResolvers<void>();
        let joins = 0;
        socket.onopen = () => ["staff", "plain"].forEach((c) => socket.send(JSON.stringify({ t: "j", c })));
        socket.onmessage = ({ data }) => {
          const { t, c, d, r } = JSON.parse(String(data));
          // The history can be faster than the message itself. The browser drops the second one, by its id.
          if (t === "m" && c === "staff" && d > (live.heard.at(-1) ?? -1)) live.heard.push(d);
          if (t === "ok" && r && c === "plain") live.toldOfGap++;
          if (t === "ok" && ++joins === 2) resolve();
        };
        await promise;
        lives.push(live);
      };
      const openStream = async (who: string) => {
        const controller = new AbortController();
        const live = { who, heard: [] as number[], toldOfGap: 1, close: () => controller.abort() };
        const { promise, resolve } = Promise.withResolvers<void>();
        const init = { headers: { Cookie: `who=${who}` }, signal: controller.signal };
        const { body } = await fetch(`${far.server.http}?channel=staff`, init);
        void (async () => {
          let text = "";
          for await (const part of body!.pipeThrough(new TextDecoderStream())) {
            const frames = (text += part).split("\n\n");
            text = frames.pop()!;
            for (const frame of frames) {
              if (frame.includes("event: ok")) resolve();
              const data = !frame.includes("event:") && /^data: (.*)$/m.exec(frame)?.[1];
              if (data) live.heard.push(Number(data));
            }
          }
        })().catch(() => {});
        await promise;
        lives.push(live);
      };
      try {
        for (let i = 0; i < people.length; i += 50)
          await Promise.all(people.slice(i, i + 50).flatMap((who) => [openSocket(who), openStream(who)]));
        let sent = 0;
        const send = () => near.staff.publish({}, sent++);
        await send();
        while (lives.some(({ heard }) => !heard.length)) await Bun.sleep(5);

        cable.shut(true);
        await send();
        isOver = true;
        for (const userId of signedOut) await near.rt.revoke({ userId });
        for (const userId of demoted) await near.staff.revoke({}, userId);
        await send();
        cable.shut(false);
        // The first one who hears something shows that the server has Redis again.
        while (!lives.some(({ heard }) => heard.length > 1)) await Bun.sleep(1);
        for (const { who, write } of lives) if (writers.has(who)) write?.();
        // Until the last of them has had their turn, which is within 10 ms for each connection.
        const isDone = () =>
          new Set(questions.filter(({ isAuth }) => isAuth).map(({ who }) => who)).size === people.length;
        for (const end = performance.now() + 15_000; !isDone() && performance.now() < end; await Bun.sleep(20))
          await send();
        await send();

        const isOut = ({ who }: { who: string }) => signedOut.has(who) || demoted.has(who);
        const all = Array.from({ length: sent }, (_, i) => i);
        const staying = lives.filter((live) => !isOut(live));
        // Also what was sent before they were put out: this server heard of neither at the time.
        for (const { who, heard } of lives.filter(isOut)) expect(heard.length, `${who} heard ${heard}`).toBe(1);
        for (let i = 0; i < 1000 && staying.some(({ heard }) => heard.length < sent); i++) await Bun.sleep(5);
        for (const { who, heard } of staying) expect(heard, who).toEqual(all);
        expect(staying.every(({ toldOfGap }) => toldOfGap === 1)).toBe(true);

        expect(said.sort()).toEqual([...writers].filter((who) => !isOut({ who })).sort());

        const countOf = (isAuth: boolean) => questions.filter((question) => question.isAuth === isAuth).length;
        // Once for both tabs of a person. Who is signed out isn't asked about the channel any more.
        expect([countOf(true), countOf(false)]).toEqual([people.length, people.length - signedOut.size]);
        const times = questions.filter(({ isAuth }) => isAuth).map(({ at }) => at);
        const inASecond = times.map((from) => times.filter((at) => at >= from && at < from + 1000).length);
        expect(Math.max(...inASecond)).toBeLessThan(150);
        if (Bun.env.BJ_SHOW)
          console.log({ sent, seconds: (times.at(-1)! - times[0]!) / 1000, most: Math.max(...inASecond) });
      } finally {
        warned.mockRestore();
        for (const { close } of lives) close();
        near.server.close();
        far.server.close();
        await redis.stop();
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoRedis("live connections without Redis"))(
    "while Redis is away for longer, visitors stay and join, publish() says why it fails, and auth isn't asked more often",
    async () => {
      const redis = await startOwnRedis();
      const quiet = [spyOn(console, "error"), spyOn(console, "warn")].map((spy) => spy.mockImplementation(() => {}));
      const closers: (() => void)[] = [];
      /** A site gives the address of Redis, or a client of its own, which doesn't tell when it loses the connection. */
      const serve = async (client: string | RedisClient, isPublishFirst: boolean) => {
        let asked = 0;
        const { own, server } = makeServer(client, `bj:test:${Bun.randomUUIDv7()}`, { onAuth: () => asked++ });
        closers.push(() => server.close());
        const early = await joined(server.ws, await signIn());
        return async () => {
          asked = 0;
          const publish = async () => {
            for (let i = 0; i < 2; i++) await expect(own.publish({}, "lost")).rejects.toThrow("Redis didn't confirm");
          };
          if (isPublishFirst) await publish();
          // What needs Redis waits for it for 4 seconds from the first time that it is missed.
          const late = await joined(server.ws, await signIn(), 6000);
          if (!isPublishFirst) await publish();
          expect([early.closed, late.closed]).toEqual([null, null]);
          expect(asked).toBe(1);
          return async () => {
            const next = await joined(server.ws, await signIn(), 6000);
            await hearAgain(own, [early, late, next], "heard");
          };
        };
      };
      try {
        const goAway = await Promise.all(
          [redis.url, new RedisClient(redis.url)].flatMap((client) => [serve(client, true), serve(client, false)]),
        );
        await redis.stop();
        const comeBack = await Promise.all(goAway.map((test) => test()));
        await redis.start();
        await Promise.all(comeBack.map((test) => test()));
      } finally {
        for (const spy of quiet) spy.mockRestore();
        for (const close of closers) close();
        await redis.stop();
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoRedis("a silent connection to Redis"))(
    "a connection to Redis that was cut without a word is noticed and replaced, and its visitors hear of it",
    async () => {
      const redis = await startOwnRedis();
      using cable = openCable(redis.url);
      const heard: string[] = [];
      const listenersOf = (name: string) => ({
        onRevoke: () => void heard.push(`${name} revoke`),
        onMissed: () => void heard.push(`${name} missed`),
      });
      const prefix = `bj:test:${Bun.randomUUIDv7()}`;
      const near = createRedisBridge(redis.url, prefix, "near", listenersOf("near"));
      const far = createRedisBridge(cable.url, prefix, "far", listenersOf("far"), 100);
      const warned = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const got: string[] = [];
        await far.sub("room", (_, data) => void got.push(data));
        for (const round of [1, 2]) {
          heard.length = 0;
          cable.cut();
          await near.publish("room", '"missed"', 0);
          while (!heard.length) await Bun.sleep(5);
          expect(heard).toEqual(["far missed"]);
          await near.revoke({ userId: "ann" });
          while (heard.length < 2) await Bun.sleep(5);
          expect(heard).toEqual(["far missed", "far revoke"]);
          await far.sub("room", (_, data) => void got.push(data));
          await near.publish("room", String(round), 0);
          while (got.at(-1) !== String(round)) await Bun.sleep(5);
        }
      } finally {
        warned.mockRestore();
        near.close();
        far.close();
        await redis.stop();
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoRedis("a server that hears nothing"))(
    "nobody gets a history from a server that may have missed a revoke, and many who ask at once cost few questions",
    async () => {
      const redis = await startOwnRedis();
      using cable = openCable(redis.url);
      const out: unknown[] = [];
      const listeners = { onRevoke: ({ userId }: { userId?: string }) => void out.push(userId), onMissed() {} };
      const near = createRedisBridge(redis.url, "p", "near", { onRevoke() {}, onMissed() {} });
      const far = createRedisBridge(cable.url, "p", "far", listeners, 1e9);
      const admin = new RedisClient(redis.url);
      const publishes = async () =>
        Number(/cmdstat_publish:calls=(\d+)/.exec(String(await admin.send("INFO", ["commandstats"])))?.[1]);
      try {
        const first = await near.publish("room", '"first"', 5);
        const before = await publishes();
        const many = await Promise.all(Array.from({ length: 200 }, () => far.rewind("room", 5)));
        for (const rows of many) expect(rows).toEqual([{ id: first, d: '"first"' }]);
        expect((await publishes()) - before).toBeLessThan(20);

        // Whoever reads what was said after a revoke has heard the revoke.
        for (let round = 0; round < 100; round++) {
          const isSaid = near.revoke({ userId: `${round}` }).then(() => near.publish("room", `${round}`, 5));
          for (let isOver = false; !isOver; ) {
            isOver = await Promise.race([isSaid.then(() => true), Bun.sleep(0).then(() => false)]);
            const rows = await far.rewind("room", 1);
            if (rows?.[0]?.d === `${round}`) expect(out).toContain(`${round}`);
          }
        }

        cable.cut("listening");
        await near.revoke({ userId: "bob" });
        await near.publish("room", '"not for bob"', 5);
        expect(await Promise.all([far.rewind("room", 5), far.replay("room", first, 200)])).toEqual([null, null]);
        expect(out).not.toContain("bob");
      } finally {
        for (const client of [near, far, admin]) client.close();
        await redis.stop();
      }
    },
  );

  test.skipIf(skipIfNoRedis("messages of another program"))(
    "what another program sends over Redis is nobody's revoke, and keeps no later one away",
    async () => {
      const redis = await startOwnRedis();
      const admin = new RedisClient(redis.url);
      const heard: unknown[] = [];
      const onRevoke = ({ userId }: { userId?: string }) => void heard.push(userId);
      const bridge = createRedisBridge(redis.url, "p", "own", { onRevoke, onMissed() {} });
      try {
        await bridge.replay("room", "0-0", 1);
        for (const text of ["12345", "null", '"text"', "{}", '{"o":5,"userId":"ann"}', "no JSON"])
          void admin.publish("p:ctrl", text);
        await admin.publish("p:ctrl", '{"o":"other","userId":"last"}');
        while (!heard.length) await Bun.sleep(5);
        expect(heard).toEqual(["last"]);
      } finally {
        bridge.close();
        admin.close();
        await redis.stop();
      }
    },
  );

  test.skipIf(skipIfNoRedis("joins while Redis is silent"))(
    "whoever joins while Redis says nothing doesn't wait until the heartbeat notices it",
    async () => {
      const redis = await startOwnRedis();
      using cable = openCable(redis.url);
      const listeners = { onRevoke() {}, onMissed() {} };
      const near = createRedisBridge(redis.url, "p", "near", listeners);
      const noHeartbeat = 1e9;
      const far = [0, 1, 2].map((i) => createRedisBridge(cable.url, "p", `far ${i}`, listeners, noHeartbeat));
      // Many channels at once after an outage: it answers one a second, so the last one takes longer than the limit.
      let lines = 0;
      let busyUntil = 0;
      const busy = {
        duplicate: async () => ({
          ...{ connect: async () => {}, close() {}, publish: async () => 1, send: async () => [] },
          async subscribe(topic: string) {
            if (!topic.includes(":m:")) return void lines++;
            await Bun.sleep(1000 * ++busyUntil);
          },
        }),
      };
      const slow = createRedisBridge(busy as never, "p", "slow", listeners, noHeartbeat);
      const warned = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const got: string[] = [];
        const hear = (_: string, data: string) => void got.push(data);
        await near.publish("kept", '"old"', 5);
        for (const bridge of far) await bridge.sub("left", hear);
        cable.cut();
        const [joins, reads, leaves] = far;
        await Promise.all([
          joins!.sub("room", hear),
          // Not an empty list, or whoever asks takes it for a channel in which nothing was said.
          reads!.rewind("kept", 5).then((kept) => expect(kept).toBeNull()),
          leaves!.unsub("left").then(() => leaves!.sub("left", hear)),
          ...Array.from({ length: 7 }, (_, i) => slow.sub(`${i}`, hear)),
        ]);
        for (const topic of ["room", "left"]) await near.publish(topic, `"${topic}"`, 0);
        while (got.length < 4) await Bun.sleep(5);
        expect(got.sort()).toEqual(['"left"', '"left"', '"left"', '"room"']);
        // The channel for sign-outs and the heartbeat, each once.
        expect(lines).toBe(2);
      } finally {
        warned.mockRestore();
        for (const bridge of [near, slow, ...far]) bridge.close();
        await redis.stop();
      }
    },
    20_000,
  );

  test("detach() leaves no connection to Redis behind, also one that is still being opened", async () => {
    let opened = 0;
    const open = new Set<unknown>();
    using redis = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: (socket) => (opened++, void open.add(socket)),
        close: (socket) => void open.delete(socket),
        data() {},
      },
    });
    for (const count of [0, 1]) {
      opened = 0;
      const rt = createRealtime({ redis: `redis://127.0.0.1:${redis.port}` });
      const server = Bun.serve({ port: 0, websocket: rt.websocket, fetch: (req, srv) => rt.handle(req, srv) });
      rt.attach(server);
      while (opened < count) await Bun.sleep(1);
      rt.detach!(server);
      while (open.size) await Bun.sleep(1);
      const before = opened;
      await Bun.sleep(100);
      expect([opened - before, open.size]).toEqual([0, 0]);
      await server.stop(true);
    }
  });

  test.skipIf(skipIfNoRedis("messages in a gap"))(
    "whoever is connected while a server has lost Redis gets all messages of that time afterwards, in order",
    async () => {
      const redis = await startOwnRedis();
      using cable = openCable(redis.url);
      const quiet = [spyOn(console, "error"), spyOn(console, "warn")].map((spy) => spy.mockImplementation(() => {}));
      const makeNews = (url: string) => {
        const rt = createRealtime({ redis: url, redisPrefix: "p" });
        return { news: rt.channel<object, string>("news", { history: 10 }), server: serveRt(rt) };
      };
      const [near, far] = [makeNews(redis.url), makeNews(cable.url)];
      const heard: string[] = [];
      const client = connect(far.server.ws, { maxDelayMs: 20 });
      client.join<string>("news", {
        onMessage: (text) => void heard.push(text),
        onResync: () => void heard.push("resync"),
      });
      try {
        while (!far.news.subscribers({})) await Bun.sleep(1);
        await near.news.publish({}, "seen");
        while (!heard.length) await Bun.sleep(1);
        cable.shut(true);
        for (const text of ["one", "two"]) await near.news.publish({}, text);
        cable.shut(false);
        while (heard.length < 3) await Bun.sleep(5);
        await near.news.publish({}, "three");
        while (heard.length < 4) await Bun.sleep(5);
        expect(heard).toEqual(["seen", "one", "two", "three"]);
      } finally {
        for (const spy of quiet) spy.mockRestore();
        for (const { close } of [client, near.server, far.server]) close();
        await redis.stop();
      }
    },
    20_000,
  );

  test("a revoke() waits for the other workers of this machine, and then says that Redis is away", async () => {
    using quiet = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const redis = `redis://127.0.0.1:${quiet.port}`;
    quiet.stop(true);
    const script = `
      const { createRealtime } = await import(${JSON.stringify(join(import.meta.dir, "../src/batteries/realtime.ts"))});
      const rt = createRealtime({ redis: ${JSON.stringify(redis)} });
      // This gives Redis its time to come back. After that nothing waits for it.
      await rt.channel("room").publish({}, "hello").catch(() => {});
      await rt.revoke({ userId: "ann" }).catch(({ message }) => process.send({ said: message }));
      process.exit();`;
    const order: string[] = [];
    const worker = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, BLOODJET_WORKER: "1", WORKERS: "2" },
      stdio: ["ignore", "ignore", "ignore"],
      async ipc(message: { id?: number; revoke?: object; said?: string }, child) {
        if (message.said) order.push(message.said);
        if (!message.revoke) return;
        // The other worker is busy.
        await Bun.sleep(300);
        order.push("ann is out");
        child.send({ done: message.id });
      },
    });
    await worker.exited;
    expect(order).toEqual(["ann is out", "Redis can't be reached, so other servers don't hear of it for now"]);
  }, 15_000);

  test.skipIf(skipIfNoRedis("a lost answer to publish()"))(
    "a second try with the same key sends a message that Redis never got, and none that it had sent",
    async () => {
      const redis = await startOwnRedis();
      using cable = openCable(redis.url);
      const listeners = { onRevoke() {}, onMissed() {} };
      const prefix = `bj:test:${Bun.randomUUIDv7()}`;
      const near = createRedisBridge(redis.url, prefix, "near", listeners);
      const far = createRedisBridge(cable.url, prefix, "far", listeners, 100);
      const third = createRedisBridge(redis.url, prefix, "third", listeners);
      const warned = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const got: string[] = [];
        await near.sub("room", (id, data) => void got.push(`${id} ${data}`));
        for (const lost of ["all", "answers"] as const)
          for (const history of [0, 5]) {
            got.length = 0;
            const send = () => far.publish("room", '"hi"', history, `${lost} ${history}`);
            await far.replay("room", "0-0", 1);
            cable.cut(lost);
            await expect(send()).rejects.toThrow();
            await third.publish("room", '"a later one"', 0);
            while (!got.some((text) => text.endsWith('"a later one"'))) await Bun.sleep(5);
            expect(got.length).toBe(lost === "all" ? 1 : 2);
            const id = await send();
            expect(await third.publish("room", '"hi"', history, `${lost} ${history}`)).toBe(id);
            await third.publish("room", '"the last one"', 0);
            while (!got.at(-1)!.endsWith('"the last one"')) await Bun.sleep(5);
            expect(got.filter((text) => text.endsWith('"hi"'))).toEqual([`${id} "hi"`]);
          }
      } finally {
        warned.mockRestore();
        for (const bridge of [near, far, third]) bridge.close();
        await redis.stop();
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoRedis("a failed publish() that went out"))(
    "a message that Redis had sent, although it seemed to fail, still reaches the visitors of its own server once",
    async () => {
      const redis = await startOwnRedis();
      let isLost = true;
      const { own, server } = makeServer(
        redisThatAnswers(redis.url, async (answer) => {
          await answer;
          if (isLost) throw new Error("no answer");
          return answer;
        }),
        "p",
      );
      const other = makeServer(redis.url, "p", { isElsewhere: true });
      try {
        const live = await joined(server.ws, await signIn());
        for (const text of ["hi", "tried again elsewhere"])
          await expect(own.publish({}, text, { idempotencyKey: text })).rejects.toThrow("Redis didn't confirm");
        isLost = false;
        await other.own.publish({}, "tried again elsewhere", { idempotencyKey: "tried again elsewhere" });
        const again = () => own.publish({}, "hi", { idempotencyKey: "hi" });
        const [id] = await Promise.all([again(), again()]);
        expect(await again()).toBe(id!);
        const theirs = await other.own.publish({}, "from elsewhere", { idempotencyKey: "other" });
        expect(await own.publish({}, "from elsewhere", { idempotencyKey: "other" })).toBe(theirs);
        await own.publish({}, "the last one");
        const got = [];
        while (got.at(-1)?.d !== "the last one") got.push(await live.nextJson());
        expect(got.map(({ d }) => d)).toEqual(["hi", "tried again elsewhere", "from elsewhere", "the last one"]);
        expect(got[0].id).toBe(id);
        live.ws.close();
      } finally {
        server.close();
        other.server.close();
        await redis.stop();
      }
    },
  );
});
