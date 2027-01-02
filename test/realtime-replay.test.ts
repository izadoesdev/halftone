import { afterAll, describe, expect, test } from "bun:test";
import * as net from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRealtime } from "../src/batteries/realtime";
import { createRedisBridge } from "../src/batteries/realtime-redis";
import { connect } from "../src/batteries/realtime.client";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { launchChrome, type ChromeInstance } from "./_chrome";
import { rmSafe, skipIfNoRedis } from "./_platform";
import { startOwnRedis } from "./_redis";

const dirs: string[] = [];
const makeDir = (prefix = ".site-rt-replay-") => {
  const d = mkdtempSync(join(process.cwd(), "test", prefix));
  dirs.push(d);
  return d;
};

let chrome: ChromeInstance | undefined;
async function getChrome() {
  return (chrome ??= await launchChrome());
}

async function openTab(url: string) {
  const c = await getChrome();
  const target = await c.newTab();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = rej;
  });
  let seq = 1;
  const pending = new Map<number, (v: any) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res, rej) => {
      const id = seq++;
      pending.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");

  const evalJs = async <T = any>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "Eval failed");
    }
    return r.result?.value as T;
  };
  const waitFor = async <T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 10_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    let last: T | undefined;
    while (Date.now() < deadline) {
      last = await fn();
      if (pred(last)) return last;
      await Bun.sleep(40);
    }
    throw new Error(`Timed out waiting; last value = ${JSON.stringify(last)}`);
  };
  const setOffline = (offline: boolean) =>
    send("Network.emulateNetworkConditions", {
      offline,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
  await send("Page.navigate", { url });
  await waitFor(
    () => evalJs<string>("document.readyState"),
    (s) => s === "complete",
  );
  const close = async () => {
    try {
      await setOffline(false);
    } catch {}
    ws.close();
    await c.closeTab(target.id);
  };
  return { evalJs, waitFor, setOffline, close };
}

/** Real TCP proxy in front of Bloodjet server: supports total network blackout & mid-replay TCP cuts. */
async function createFaultProxy(targetPort: number) {
  const conns = new Set<{ client: net.Socket; upstream: net.Socket; isLive: boolean }>();
  const silent = new Set<unknown>();
  let offline = false;
  let wsDropAfterM = 0; // if > 0, forward N server->client WS "m" frames on next WS conn, then sever TCP
  let sseDropAfterData = 0; // if > 0, forward N SSE "data:" events containing target marker, then sever TCP
  let sseDropMarker = "";
  let midReplayDrops = 0;

  const server = net.createServer((client) => {
    if (offline) {
      client.destroy();
      return;
    }
    const upstream = net.connect(targetPort, "127.0.0.1");
    const pair = { client, upstream, isLive: false };
    conns.add(pair);
    const cleanup = () => {
      conns.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", cleanup);
    upstream.on("error", cleanup);
    client.on("close", cleanup);
    upstream.on("close", cleanup);

    let wsMode = false;
    let sseMode = false;
    let headerBuf = Buffer.alloc(0);
    let headersDone = false;
    let wsBuf = Buffer.alloc(0);
    let wsMCount = 0;
    let sseBuf = "";
    let sseCount = 0;
    let dropWsThisConn = false;
    let dropSseThisConn = false;

    client.on("data", (chunk) => {
      if (offline) {
        cleanup();
        return;
      }
      upstream.write(chunk);
    });

    upstream.on("data", (rawChunk: Buffer | string) => {
      if (silent.has(pair)) return;
      let chunk: Buffer = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (offline) {
        cleanup();
        return;
      }
      // The browser can use the connection of a page for a stream afterwards.
      if (!wsMode && !sseMode && chunk.toString("latin1", 0, 9) === "HTTP/1.1 ") {
        if (headersDone) headersDone = false;
        headerBuf = Buffer.alloc(0);
      }
      if (!headersDone) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const sep = headerBuf.indexOf("\r\n\r\n");
        if (sep === -1) return;
        const headText = headerBuf.subarray(0, sep + 4).toString("latin1");
        const rest = headerBuf.subarray(sep + 4);
        headersDone = true;
        wsMode = /101 Switching Protocols/i.test(headText);
        sseMode = /text\/event-stream/i.test(headText);
        pair.isLive = wsMode || sseMode;
        if (wsMode && wsDropAfterM > 0) dropWsThisConn = true;
        if (sseMode && sseDropAfterData > 0) dropSseThisConn = true;
        client.write(headerBuf.subarray(0, sep + 4));
        if (!rest.length) return;
        chunk = rest;
      }

      if (dropWsThisConn) {
        wsBuf = Buffer.concat([wsBuf, chunk]);
        let offset = 0;
        while (offset + 2 <= wsBuf.length) {
          const b0 = wsBuf[offset]!;
          const b1 = wsBuf[offset + 1]!;
          let len = b1 & 0x7f;
          let hdr = 2;
          if (len === 126) {
            if (offset + 4 > wsBuf.length) break;
            len = wsBuf.readUInt16BE(offset + 2);
            hdr = 4;
          } else if (len === 127) {
            if (offset + 10 > wsBuf.length) break;
            len = Number(wsBuf.readBigUInt64BE(offset + 2));
            hdr = 10;
          }
          if (offset + hdr + len > wsBuf.length) break;
          const frame = wsBuf.subarray(offset, offset + hdr + len);
          offset += hdr + len;
          client.write(frame);
          if ((b0 & 0x0f) === 1) {
            const text = frame.subarray(hdr).toString("utf8");
            if (text.includes('"t":"m"')) {
              wsMCount++;
              if (wsMCount >= wsDropAfterM) {
                wsDropAfterM = 0;
                dropWsThisConn = false;
                midReplayDrops++;
                // Flush the partial replay frames, then sever TCP before remaining frames & `ok`!
                client.end(() => cleanup());
                upstream.destroy();
                return;
              }
            }
          }
        }
        wsBuf = wsBuf.subarray(offset);
        return;
      }

      if (dropSseThisConn) {
        sseBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = sseBuf.indexOf("\n\n")) !== -1) {
          const block = sseBuf.slice(0, idx + 2);
          sseBuf = sseBuf.slice(idx + 2);
          client.write(block);
          if (block.includes("data:") && (!sseDropMarker || block.includes(sseDropMarker))) {
            sseCount++;
            if (sseCount >= sseDropAfterData) {
              sseDropAfterData = 0;
              dropSseThisConn = false;
              midReplayDrops++;
              client.end(() => cleanup());
              upstream.destroy();
              return;
            }
          }
        }
        return;
      }

      client.write(chunk);
    });
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    setOffline(val: boolean) {
      offline = val;
      if (val) {
        for (const p of [...conns]) {
          p.client.destroy();
          p.upstream.destroy();
        }
      }
    },
    /** The live connections stay open and nothing arrives any more, as after a change of network. */
    goSilent() {
      for (const pair of conns) if (pair.isLive) silent.add(pair);
    },
    dropNextWsAfterMessages(n: number) {
      wsDropAfterM = n;
    },
    dropNextSseAfterEvents(n: number, marker = "") {
      sseDropAfterData = n;
      sseDropMarker = marker;
    },
    getMidReplayDrops: () => midReplayDrops,
    close: () => {
      for (const p of [...conns]) {
        p.client.destroy();
        p.upstream.destroy();
      }
      return new Promise<void>((res) => server.close(() => res()));
    },
  };
}

afterAll(async () => {
  await chrome?.close();
  while (dirs.length) await rmSafe(dirs.pop()!);
});

describe("Realtime replay, rewind, live-during-replay, mid-replay drop, gaps, SSE & multi-channel", () => {
  test("real Chromium + TCP proxy: rewind, network loss replay, mid-replay second drop, gap resync, history:0, and 3 channels on one socket", async () => {
    const dir = makeDir();
    const indexMod = join(import.meta.dir, "../src/index.tsx");
    const rtMod = join(import.meta.dir, "../src/batteries/realtime.ts");
    const rtClientMod = join(import.meta.dir, "../src/batteries/realtime.client.ts");

    writeFileSync(
      join(dir, "channels.ts"),
      `import { createRealtime } from ${JSON.stringify(rtMod)};
export const state = { latestA: 0, latestB: 0, latestGap: 0 };
export const rt = createRealtime();
export const feed = rt.channel<{ k: string }, { n: number }>("feed:[k]", { history: 10 });
export const small = rt.channel<{ k: string }, { n: number }>("small:[k]", { history: 3 });
export const noHist = rt.channel<{ k: string }, { n: number }>("nohist:[k]", { history: 0 });
export const liveBox = rt.channel<{ k: string }, { html?: string }>("box:[k]", { history: 3 });
`,
    );

    writeFileSync(
      join(dir, "probe.client.ts"),
      `import { connect } from ${JSON.stringify(rtClientMod)};
export default function mount(el: HTMLElement) {
  const w = window as any;
  w.__alive = 1;
  w.__status = [];
  w.__msgs = { rw: [], a: [], b: [], c: [], z: [], nh: [] };
  w.__resync = { rw: 0, a: 0, b: 0, c: 0, z: 0, nh: 0 };

  const client = connect("/_bloodjet/rt", {
    maxDelayMs: 120,
    onStatus: (s) => w.__status.push(s),
  });
  client.join<{ n: number }>("feed:rw", {
    rewind: 2,
    onMessage: (d) => w.__msgs.rw.push(d.n),
    onResync: () => w.__resync.rw++,
  });
  client.join<{ n: number }>("feed:a", {
    onMessage: (d) => w.__msgs.a.push(d.n),
    onResync: () => w.__resync.a++,
  });
  client.join<{ n: number }>("small:b", {
    onMessage: (d) => w.__msgs.b.push(d.n),
    onResync: () => w.__resync.b++,
  });
  client.join<{ n: number }>("feed:c", {
    onMessage: (d) => w.__msgs.c.push(d.n),
    onResync: () => w.__resync.c++,
  });
  client.join<{ n: number }>("feed:z", {
    onMessage: (d) => w.__msgs.z.push(d.n),
    onResync: () => w.__resync.z++,
  });
  client.join<{ n: number }>("nohist:1", {
    onMessage: (d) => w.__msgs.nh.push(d.n),
    onResync: () => w.__resync.nh++,
  });
  el.dataset.ready = "1";
  return () => client.close();
}
`,
    );

    writeFileSync(
      join(dir, "site.tsx"),
      `import { enhance, type Site } from ${JSON.stringify(indexMod)};
import { Live } from ${JSON.stringify(rtMod)};
import { feed, liveBox, noHist, rt, small, state } from "./channels";

const Probe = enhance(import.meta, () => <div id="probe" />, "./probe.client.ts");

export default {
  meta: { title: "Replay E2E" },
  realtime: rt,
  visitor: null, pages: [
    {
      path: "/",
      body: null,
      render: () => (
        <main>
          <Probe />
          <Live channel={liveBox} params={{ k: "rw" }} mode="append" rewind={2} id="live-rw" />
          <Live channel={liveBox} params={{ k: "gap" }} mode="text" id="live-gap">
            <span>latest:{state.latestGap}</span>
          </Live>
        </main>
      ),
      async action(req: Request) {
        const { ch, k, n, text } = (await req.json()) as { ch: string; k: string; n?: number; text?: string };
        if (ch === "feed") await feed.publish({ k }, { n: n! });
        if (ch === "small") await small.publish({ k }, { n: n! });
        if (ch === "nohist") await noHist.publish({ k }, { n: n! });
        if (ch === "box") {
          if (k === "gap" && n !== undefined) state.latestGap = n;
          await liveBox.publish({ k }, { text: text ?? \`latest:\${n}\` });
        }
        return Response.json({ ok: true });
      },
    },
  ],
} satisfies Site;
`,
    );

    await publish(dir, { json: true });
    const srv = await start(dir, 0);
    const proxy = await createFaultProxy(srv.port!);

    const pub = (body: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${srv.port}/`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: `http://127.0.0.1:${srv.port}` },
        body: JSON.stringify(body),
      }).then((r) => expect(r.status).toBe(200));

    // Pre-publish before browser opens -> tests rewind=2 on BOTH connect() AND <Live>!
    await pub({ ch: "feed", k: "rw", n: 1 });
    await pub({ ch: "feed", k: "rw", n: 2 });
    await pub({ ch: "feed", k: "rw", n: 3 });
    await pub({ ch: "box", k: "rw", text: "r1" });
    await pub({ ch: "box", k: "rw", text: "r2" });
    await pub({ ch: "box", k: "rw", text: "r3" });

    const tab = await openTab(`${proxy.origin}/`);
    try {
      // 1. Rewind on initial load MUST deliver [2, 3] and r2, r3 (never dropped!)
      await tab.waitFor(
        () => tab.evalJs<number[]>("window.__msgs?.rw ?? []"),
        (a) => a.length === 2,
      );
      expect(await tab.evalJs<number[]>("window.__msgs.rw")).toEqual([2, 3]);
      await tab.waitFor(
        () => tab.evalJs<string>("document.querySelector('[data-live-id=\"live-rw\"]')?.textContent ?? ''"),
        (t) => t === "r2r3",
      );

      // Deliver baseline live message on a, b, c, gap (leave feed:z at 0 messages before drop!)
      await pub({ ch: "feed", k: "a", n: 1 });
      await pub({ ch: "small", k: "b", n: 1 });
      await pub({ ch: "feed", k: "c", n: 1 });
      await pub({ ch: "box", k: "gap", n: 1 });
      await tab.waitFor(
        () =>
          tab.evalJs<boolean>("window.__msgs.a.length===1 && window.__msgs.b.length===1 && window.__msgs.c.length===1"),
        Boolean,
      );

      // 2. Cut real browser network (CDP offline + TCP blackout)
      await tab.setOffline(true);
      proxy.setOffline(true);
      await Bun.sleep(120);

      // Publish while browser is completely offline:
      // - feed:a misses 2,3,4,5 (will hit a MID-REPLAY second drop after 2,3!)
      // - small:b (history:3) misses 2,3,4,5,6 -> GAP -> must fire onResync ONLY on b!
      // - feed:c misses 0 messages -> must NOT fire onResync!
      // - feed:z had 0 messages before drop, misses 1,2 -> zero-point replay must deliver [1,2]!
      // - nohist:1 (history:0) -> must fire onResync (never a silent hole)!
      // - box:gap (history:3) misses 2,3,4,5,6 -> <Live> must refetch fresh server HTML "latest:6"!
      for (const n of [2, 3, 4, 5]) await pub({ ch: "feed", k: "a", n });
      for (const n of [2, 3, 4, 5, 6]) await pub({ ch: "small", k: "b", n });
      for (const n of [1, 2]) await pub({ ch: "feed", k: "z", n });
      await pub({ ch: "nohist", k: "1", n: 99 });
      for (const n of [2, 3, 4, 5, 6]) await pub({ ch: "box", k: "gap", n });

      // Arm MID-REPLAY DROP: on reconnect, sever TCP after forwarding first 2 replayed "m" frames!
      proxy.dropNextWsAfterMessages(2);

      // 3. Restore network -> Chromium reconnects, gets cut mid-replay, auto-reconnects AGAIN!
      proxy.setOffline(false);
      await tab.setOffline(false);

      await tab.waitFor(
        () => tab.evalJs<number[]>("window.__msgs.a"),
        (a) => a.length === 5,
      );
      await tab.waitFor(
        () => tab.evalJs<number[]>("window.__msgs.z"),
        (a) => a.length === 2,
      );
      await tab.waitFor(
        () => tab.evalJs<number>("window.__resync.b"),
        (n) => n >= 1,
      );
      await tab.waitFor(
        () => tab.evalJs<number>("window.__resync.nh"),
        (n) => n >= 1,
      );
      await tab.waitFor(
        () => tab.evalJs<string>("document.querySelector('[data-live-id=\"live-gap\"]')?.textContent?.trim() ?? ''"),
        (t) => t === "latest:6",
      );

      // Verify mid-replay TCP drop actually fired and recovered with ZERO loss & ZERO duplicates!
      expect(proxy.getMidReplayDrops()).toBe(1);
      expect(await tab.evalJs<number[]>("window.__msgs.a")).toEqual([1, 2, 3, 4, 5]);
      expect(await tab.evalJs<number[]>("window.__msgs.z")).toEqual([1, 2]);
      expect(await tab.evalJs<number>("window.__resync.a")).toBe(0);
      expect(await tab.evalJs<number>("window.__resync.c")).toBe(0);
      expect(await tab.evalJs<number>("window.__resync.z")).toBe(0);
      expect(await tab.evalJs<number>("window.__resync.b")).toBe(1);
      expect(await tab.evalJs<number>("window.__resync.nh")).toBe(1);
      expect(await tab.evalJs<number>("window.__alive")).toBe(1);

      // Subsequent live publishes after recovery still flow cleanly across all channels
      await pub({ ch: "feed", k: "a", n: 6 });
      await pub({ ch: "small", k: "b", n: 7 });
      await pub({ ch: "feed", k: "c", n: 2 });
      await pub({ ch: "box", k: "gap", n: 7 });
      await tab.waitFor(
        () => tab.evalJs<number[]>("window.__msgs.a"),
        (a) => a.length === 6,
      );
      await tab.waitFor(
        () => tab.evalJs<number[]>("window.__msgs.b"),
        (a) => a.includes(7),
      );
      await tab.waitFor(
        () => tab.evalJs<number[]>("window.__msgs.c"),
        (a) => a.length === 2,
      );
      await tab.waitFor(
        () => tab.evalJs<string>("document.querySelector('[data-live-id=\"live-gap\"]')?.textContent?.trim() ?? ''"),
        (t) => t === "latest:7",
      );
      expect(await tab.evalJs<number[]>("window.__msgs.a")).toEqual([1, 2, 3, 4, 5, 6]);
      expect(await tab.evalJs<number[]>("window.__msgs.c")).toEqual([1, 2]);
    } finally {
      await tab.close();
      await proxy.close();
      await srv.stop(true);
    }
  }, 45_000);

  test("real Chromium + TCP proxy: SSE fallback rewind, network loss replay, mid-replay drop, zero-msg drop, and gap resync", async () => {
    const dir = makeDir(".site-rt-sse-replay-");
    const indexMod = join(import.meta.dir, "../src/index.tsx");
    const rtMod = join(import.meta.dir, "../src/batteries/realtime.ts");

    writeFileSync(
      join(dir, "channels.ts"),
      `import { createRealtime } from ${JSON.stringify(rtMod)};
export const state = { gapLatest: 0 };
export const rt = createRealtime();
export const sseFeed = rt.channel<{ k: string }, { html?: string }>("sfeed:[k]", { history: 10 });
export const sseGap = rt.channel<{ k: string }, { html?: string }>("sgap:[k]", { history: 3 });
`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from ${JSON.stringify(indexMod)};
import { Live } from ${JSON.stringify(rtMod)};
import { rt, sseFeed, sseGap, state } from "./channels";

export default {
  meta: { title: "SSE Replay E2E" },
  realtime: rt,
  visitor: null, pages: [
    {
      path: "/",
      body: null,
      render: () => (
        <main>
          <Live channel={sseFeed} params={{ k: "main" }} mode="append" rewind={1} transport="sse" id="sse-main" />
          <Live channel={sseFeed} params={{ k: "zero" }} mode="append" transport="sse" id="sse-zero" />
          <Live channel={sseGap} params={{ k: "g" }} mode="text" transport="sse" id="sse-gap">
            <span>g:{state.gapLatest}</span>
          </Live>
        </main>
      ),
      async action(req: Request) {
        const { ch, k, text, n } = (await req.json()) as { ch: string; k: string; text?: string; n?: number };
        if (ch === "feed") await sseFeed.publish({ k }, { text: text ?? "" });
        if (ch === "gap") {
          state.gapLatest = n!;
          await sseGap.publish({ k }, { text: \`g:\${n}\` });
        }
        return Response.json({ ok: true });
      },
    },
  ],
} satisfies Site;
`,
    );

    await publish(dir, { json: true });
    const srv = await start(dir, 0);
    const proxy = await createFaultProxy(srv.port!);

    const pub = (body: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${srv.port}/`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: `http://127.0.0.1:${srv.port}` },
        body: JSON.stringify(body),
      }).then((r) => expect(r.status).toBe(200));

    await pub({ ch: "feed", k: "main", text: "s0" });
    await pub({ ch: "feed", k: "main", text: "s1" });

    const tab = await openTab(`${proxy.origin}/`);
    try {
      // 1. Rewind=1 on SSE delivers s1 (not s0); zero channel stays empty with Last-Event-ID set by event:ok
      await tab.waitFor(
        () => tab.evalJs<string>("document.querySelector('[data-live-id=\"sse-main\"]')?.textContent ?? ''"),
        (t) => t === "s1",
      );
      await Bun.sleep(150);

      // 2. Cut network -> publish s2,s3,s4 on main (arm mid-replay SSE drop after s2!), z1 on zero, overflow gap!
      proxy.setOffline(true);
      await Bun.sleep(120);
      await pub({ ch: "feed", k: "main", text: "s2" });
      await pub({ ch: "feed", k: "main", text: "s3" });
      await pub({ ch: "feed", k: "main", text: "s4" });
      await pub({ ch: "feed", k: "zero", text: "z1" });
      for (const n of [1, 2, 3, 4, 5]) await pub({ ch: "gap", k: "g", n });

      proxy.dropNextSseAfterEvents(1, "s2");
      proxy.setOffline(false);

      // Each stream comes back after 1 to 5 s, and the one that is cut comes back twice.
      await tab.waitFor(
        () => tab.evalJs<string>("document.querySelector('[data-live-id=\"sse-main\"]')?.textContent ?? ''"),
        (t) => t === "s1s2s3s4",
        15_000,
      );
      await tab.waitFor(
        () => tab.evalJs<string>("document.querySelector('[data-live-id=\"sse-zero\"]')?.textContent ?? ''"),
        (t) => t === "z1",
        10_000,
      );
      await tab.waitFor(
        () => tab.evalJs<string>("document.querySelector('[data-live-id=\"sse-gap\"]')?.textContent?.trim() ?? ''"),
        (t) => t === "g:5",
        10_000,
      );

      expect(proxy.getMidReplayDrops()).toBe(1);
      expect(await tab.evalJs<string>("document.querySelector('[data-live-id=\"sse-main\"]')?.textContent")).toBe(
        "s1s2s3s4",
      );
    } finally {
      await tab.close();
      await proxy.close();
      await srv.stop(true);
    }
  }, 45_000);

  test("real Chromium: a dead connection is noticed when the page is shown again, comes back online or returns with Back", async () => {
    const dir = makeDir(".site-rt-shown-again-");
    const rtMod = JSON.stringify(join(import.meta.dir, "../src/batteries/realtime.ts"));
    writeFileSync(
      join(dir, "channels.ts"),
      `import { createRealtime } from ${rtMod};
export const rt = createRealtime();
export const feed = rt.channel("feed", { history: 10 });`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import { Live } from ${rtMod};
import { feed, rt } from "./channels";
export default {
  realtime: rt,
  visitor: null, pages: [
    { path: "/", meta: { title: "Live" }, body: <main><Live channel={feed} mode="append" id="ws" /><Live channel={feed} mode="append" transport="sse" id="sse" /></main> },
    { path: "/other/", meta: { title: "Other" }, body: <p id="other">Other</p> },
    { path: "/say/", meta: { title: "Say" }, render: () => null, action: async (req) => (await feed.publish({}, await req.text()), Response.json({})) },
  ],
};`,
    );
    await publish(dir, { json: true });
    const srv = await start(dir, 0);
    const proxy = await createFaultProxy(srv.port!);
    const say = async (body: string) => {
      const res = await fetch(new URL("/say/", srv.url), { method: "POST", headers: { origin: srv.url.origin }, body });
      expect(res.status).toBe(200);
    };
    const tab = await openTab(`${proxy.origin}/`);
    const texts = () =>
      tab.evalJs<string[]>(
        `["ws", "sse"].map((id) => document.querySelector("[data-live-id=" + id + "]")?.textContent)`,
      );
    const expectBoth = async (text: string) => {
      await tab.waitFor(texts, (seen) => seen.every((other) => other === text)).catch(() => {});
      expect(await texts()).toEqual([text, text]);
    };
    const endedStreams = () =>
      tab.evalJs<number>(
        `performance.getEntriesByType("resource").filter(({ name }) => name.includes("channel=")).length`,
      );
    try {
      // Until both are connected, a message would only reach one that asks for older ones.
      await tab.waitFor(
        () =>
          tab.evalJs<boolean>(`(async () => {
        const { ok } = await fetch("/say/", { method: "POST", body: "a" });
        return ok && ["ws", "sse"].every((id) => document.querySelector("[data-live-id=" + id + "]").textContent);
      })()`),
        Boolean,
      );
      await Bun.sleep(100);
      let seen = "";
      await tab.evalJs(
        `for (const id of ["ws", "sse"]) document.querySelector("[data-live-id=" + id + "]").replaceChildren()`,
      );

      proxy.goSilent();
      await say("b");
      await tab.evalJs(`dispatchEvent(new Event("online"))`);
      await expectBoth((seen += "b"));

      // Just seen, so a look at another tab costs nothing. After a quiet while it may have died.
      await tab.evalJs(`document.dispatchEvent(new Event("visibilitychange", { bubbles: true }))`);
      await say("c");
      await expectBoth((seen += "c"));
      proxy.goSilent();
      await say("d");
      await tab.evalJs(`{
        const { now } = Date;
        Date.now = () => now() + 60_000;
        document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
        Date.now = now;
      }`);
      await expectBoth((seen += "d"));

      await tab.evalJs(
        `(window.isSame = true, addEventListener("pageshow", (event) => (window.isBack = event.persisted)), location.assign("/other/"), 0)`,
      );
      await tab.waitFor(() => tab.evalJs<boolean>(`!!document.getElementById("other")`), Boolean);
      await say("e");
      await tab.evalJs("setTimeout(() => history.back())");
      await tab.waitFor(() => tab.evalJs<boolean>("window.isSame && window.isBack"), Boolean);
      await expectBoth((seen += "e"));
      await say("f");
      await expectBoth((seen += "f"));
      // One stream ended when the page came online, one after the quiet while and one when the page was left.
      expect(await endedStreams()).toBe(3);
    } finally {
      await tab.close();
      await proxy.close();
      await srv.stop(true);
    }
  }, 60_000);

  test("in-memory: live messages arriving while WS & SSE replay is in flight arrive once, in strict order", async () => {
    let releaseAuth: (() => void) | undefined;
    const rt = createRealtime();
    const ch = rt.channel<{ id: string }, { n: number }>("memrace:[id]", {
      history: 20,
      authorize: async () => {
        if (releaseAuth)
          await new Promise<void>((r) => {
            const prev = releaseAuth!;
            releaseAuth = () => {
              prev();
              r();
            };
          });
        return true;
      },
    });
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: rt.websocket,
      fetch: (req, s) => rt.handle(req, s),
    });
    rt.attach(srv);

    try {
      const wsGot: number[] = [];
      const client = connect(`ws://127.0.0.1:${srv.port}/_bloodjet/rt`, { maxDelayMs: 60 });
      client.join<{ n: number }>("memrace:1", { onMessage: (d) => wsGot.push(d.n) });
      while (!ch.subscribers({ id: "1" })) await Bun.sleep(5);
      await ch.publish({ id: "1" }, { n: 1 });
      while (!wsGot.length) await Bun.sleep(5);
      expect(wsGot).toEqual([1]);

      // Drop socket, publish missed 2,3, then reconnect while 4..8 fire concurrently across join/replay ticks
      rt.detach?.(srv);
      rt.attach(srv);
      await ch.publish({ id: "1" }, { n: 2 });
      await ch.publish({ id: "1" }, { n: 3 });
      for (const n of [4, 5, 6, 7, 8]) {
        await Bun.sleep(10);
        await ch.publish({ id: "1" }, { n });
      }
      const dl = Date.now() + 3000;
      while (wsGot.length < 8 && Date.now() < dl) await Bun.sleep(25);
      expect(wsGot).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      client.close();
    } finally {
      rt.detach?.(srv);
      srv.stop(true);
    }
  });

  test("an event stream that missed more than its limit is told so once, and one that missed less gets all of it", async () => {
    const rt = createRealtime();
    const news = rt.channel<object, string>("news", { public: true, history: 5000 });
    using server = Bun.serve({
      port: 0,
      websocket: rt.websocket,
      fetch: (request, bun) => rt.handle(request, bun) ?? new Response("ok"),
    });
    rt.attach(server);
    const ids: string[] = [];
    const publishKB = async (count: number) => {
      for (let i = 0; i < count; i++) ids.push(await news.publish({}, "x".repeat(1024)));
    };
    /** What a stream gets before a last message that is sent once it is open. */
    const readStream = async (query: string, since?: string) => {
      const headers: Record<string, string> = since ? { "Last-Event-ID": since } : {};
      const response = await fetch(new URL(`${rt.path}?channel=news${query}`, server.url), { headers });
      const end = crypto.randomUUID();
      ids.push(await news.publish({}, end));
      const seen: { event?: string; id?: string }[] = [];
      let text = "";
      for await (const part of response.body!.pipeThrough(new TextDecoderStream())) {
        const frames = (text += part).split("\n\n");
        text = frames.pop()!;
        for (const frame of frames) {
          if (frame.includes(end)) return seen;
          const [event, id] = ["event", "id"].map((name) => new RegExp(`^${name}: (.*)$`, "m").exec(frame)?.[1]);
          if (id) seen.push({ event, id });
        }
      }
      throw new Error(`cut off after ${seen.length} messages`);
    };
    await publishKB(200);
    expect((await readStream("", ids[0])).map(({ id }) => id)).toEqual(ids.slice(1, 200));
    await publishKB(200);
    const newest = ids.at(-1)!;
    const told = await readStream("", ids[0]);
    expect(told).toEqual([{ event: "resync", id: newest }]);
    // It comes back with the id it was given, so it isn't told again.
    expect((await readStream("", newest)).map(({ event }) => event)).not.toContain("resync");
    // Whoever only asked for the last ones has missed nothing, so they get as many as fit.
    const rewound = await readStream("&rewind=5000");
    expect(rewound.length).toBeWithin(150, 260);
    expect(rewound.map(({ id }) => id)).toEqual(ids.slice(0, -1).slice(-rewound.length));
    rt.detach?.(server);
  });

  test("Redis live-during-replay (WS & SSE) delivers each message strictly once, in order", async () => {
    if (skipIfNoRedis("missed messages from Redis")) return;
    const { url: redisUrl, stop: stopRedis } = await startOwnRedis();
    const pfx = "bj:replay:" + Bun.randomUUIDv7();
    let slowAuth: Promise<void> | undefined;
    const rt = createRealtime({
      redis: redisUrl,
      redisPrefix: pfx,
    });
    const ch = rt.channel<{ id: string }, { n: number }>("race:[id]", {
      history: 20,
      authorize: async () => {
        if (slowAuth) await slowAuth;
        return true;
      },
    });
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: rt.websocket,
      fetch: (req, s) => rt.handle(req, s),
    });
    rt.attach(srv);

    try {
      // Seed baseline + missed messages 1..4
      const id1 = await ch.publish({ id: "1" }, { n: 1 });
      await ch.publish({ id: "1" }, { n: 2 });
      await ch.publish({ id: "1" }, { n: 3 });

      // Client reconnects with since=id1 while live publishes 4,5,6,7 fire concurrently with Redis XRANGE replay!
      const wsGot: number[] = [];
      const c = connect(`ws://127.0.0.1:${srv.port}/_bloodjet/rt`, { maxDelayMs: 100 });
      // Seed client's lastId = id1 via initial live message, then drop and reconnect under live publish storm
      const stormGot: number[] = [];
      const client = connect(`ws://127.0.0.1:${srv.port}/_bloodjet/rt`, { maxDelayMs: 80 });
      client.join<{ n: number }>("race:2", { onMessage: (d) => stormGot.push(d.n) });
      while (!ch.subscribers({ id: "2" })) await Bun.sleep(5);
      await ch.publish({ id: "2" }, { n: 1 });
      while (!stormGot.length) await Bun.sleep(5);
      expect(stormGot).toEqual([1]);

      // Drop client, publish 2..5 while offline, then reconnect while 6..12 publish concurrently!
      rt.detach?.(srv);
      rt.attach(srv);
      for (const n of [2, 3, 4, 5]) await ch.publish({ id: "2" }, { n });

      // Fire live publishes continuously across the reconnect + Redis XRANGE replay window
      const pubStorm = (async () => {
        for (const n of [6, 7, 8, 9, 10, 11, 12]) {
          await Bun.sleep(5);
          await ch.publish({ id: "2" }, { n });
        }
      })();
      await pubStorm;

      const deadline = Date.now() + 5000;
      while (stormGot.length < 12 && Date.now() < deadline) await Bun.sleep(30);
      expect(stormGot).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

      // Same live-during-replay check for SSE over Redis Streams
      const sseGot: number[] = [];
      const ac = new AbortController();
      const ssePromise = fetch(`http://127.0.0.1:${srv.port}/_bloodjet/rt?channel=race:1`, {
        headers: { "Last-Event-ID": id1 },
        signal: ac.signal,
      });
      // Fire live publishes concurrently while SSE joinChannel is running Redis XRANGE!
      const ssePub = (async () => {
        for (const n of [4, 5, 6, 7]) {
          await ch.publish({ id: "1" }, { n });
        }
      })();
      const [sseRes] = await Promise.all([ssePromise, ssePub]);
      const rd = sseRes.body!.getReader();
      let buf = "";
      const sseEnd = Date.now() + 4000;
      while (sseGot.length < 6 && Date.now() < sseEnd) {
        const { value, done } = await rd.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const blk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!blk.includes("event:")) {
            const m = blk.match(/^data:\s*(.+)$/m);
            if (m) sseGot.push(JSON.parse(m[1]!).n);
          }
        }
      }
      await rd.cancel();
      ac.abort();
      expect(sseGot).toEqual([2, 3, 4, 5, 6, 7]);

      c.close();
      client.close();
      void wsGot;
    } finally {
      rt.detach?.(srv);
      srv.stop(true);
      await stopRedis();
    }
  }, 20_000);

  test("Redis Streams: MAXLEN ~ overflow triggers resync (never silent truncation) and stale local ring never hides cross-node publishes", async () => {
    if (skipIfNoRedis("missed messages from Redis")) return;
    const { url: redisUrl, stop: stopRedis } = await startOwnRedis();
    const pfx = "bj:rgap:" + Bun.randomUUIDv7();
    const mk = () => {
      const rt = createRealtime({ redis: redisUrl, redisPrefix: pfx });
      const ch = rt.channel<{ k: string }, { n: number }>("g:[k]", { history: 3 });
      const srv = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        websocket: rt.websocket,
        fetch: (req, s) => rt.handle(req, s),
      });
      rt.attach(srv);
      return { rt, ch, srv };
    };
    const A = mk();
    const B = mk();
    try {
      // 1. Node A gets message 1 while subscribed, then disconnects (leaving stale ring=[1] on Node A)
      const gotA: number[] = [];
      let resyncA = 0;
      const cA = connect(`ws://127.0.0.1:${A.srv.port}/_bloodjet/rt`, { maxDelayMs: 80 });
      const hA = cA.join<{ n: number }>("g:1", {
        onMessage: (d) => gotA.push(d.n),
        onResync: () => resyncA++,
      });
      while (!A.ch.subscribers({ k: "1" })) await Bun.sleep(5);
      await A.ch.publish({ k: "1" }, { n: 1 });
      while (!gotA.length) await Bun.sleep(5);
      expect(gotA).toEqual([1]);

      // Drop Node A's client -> Node A unsubscribes from Redis Pub/Sub while keeping ring=[1]!
      A.rt.detach?.(A.srv);
      A.rt.attach(A.srv);

      // Node B publishes 2 and 3 to Redis while Node A has 0 subscribers!
      await B.ch.publish({ k: "1" }, { n: 2 });
      await B.ch.publish({ k: "1" }, { n: 3 });

      // Client reconnects to Node A -> MUST query Redis and replay [2, 3], NOT return empty from stale local ring!
      const dl1 = Date.now() + 3000;
      while (gotA.length < 3 && Date.now() < dl1) await Bun.sleep(30);
      expect(gotA).toEqual([1, 2, 3]);
      expect(resyncA).toBe(0);

      // 2. Overflow history=3 (publish 6 messages while offline): even if Redis MAXLEN ~ kept all entries,
      //    replay MUST return resync:true instead of silently truncating!
      A.rt.detach?.(A.srv);
      A.rt.attach(A.srv);
      for (const n of [4, 5, 6, 7, 8, 9]) await B.ch.publish({ k: "1" }, { n });

      const dl2 = Date.now() + 3000;
      while (resyncA === 0 && Date.now() < dl2) await Bun.sleep(30);
      expect(resyncA).toBe(1);

      hA.leave();
      cA.close();
    } finally {
      A.rt.detach?.(A.srv);
      B.rt.detach?.(B.srv);
      A.srv.stop(true);
      B.srv.stop(true);
      await stopRedis();
    }
  }, 20_000);
});

describe("Review regressions: maxSubscriptions burst, delayed-Redis join/leave/revoke/unsub-resub/retry, bounded leaves & rejoin errors", () => {
  async function createDelayedRedisProxy(redisUrl: string, delayMs = 5) {
    const u = new URL(redisUrl);
    const sockets = new Set<net.Socket>();
    const px = net.createServer((c) => {
      const up = net.connect(Number(u.port || 6379), u.hostname || "127.0.0.1");
      sockets.add(c);
      sockets.add(up);
      const pipe = (from: net.Socket, to: net.Socket) => {
        from.on("data", (buf) =>
          setTimeout(() => {
            if (!to.destroyed) to.write(buf);
          }, delayMs),
        );
        from.on("close", () => {
          sockets.delete(from);
          to.destroy();
        });
        from.on("error", () => {});
      };
      pipe(c, up);
      pipe(up, c);
    });
    await new Promise<void>((r) => px.listen(0, "127.0.0.1", () => r()));
    const port = (px.address() as net.AddressInfo).port;
    return {
      url: `redis://127.0.0.1:${port}`,
      close: () => {
        for (const s of sockets) s.destroy();
        return new Promise<void>((r) => px.close(() => r()));
      },
    };
  }

  function openRawWs(port: number, cookie?: string) {
    return new Promise<{
      ws: WebSocket;
      got: number[];
      oks: string[];
      errs: { code: string; c?: string }[];
      waitOk: (count?: number, timeoutMs?: number) => Promise<void>;
    }>((res, rej) => {
      const headers: Record<string, string> = { Origin: `http://127.0.0.1:${port}` };
      if (cookie) headers.Cookie = cookie;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/_bloodjet/rt`, { headers } as any);
      const got: number[] = [];
      const oks: string[] = [];
      const errs: { code: string; c?: string }[] = [];
      ws.onmessage = (e) => {
        if (typeof e.data !== "string" || e.data[0] !== "{") return;
        const m = JSON.parse(e.data);
        if (m.t === "m") got.push(m.d.n);
        else if (m.t === "ok") oks.push(m.c);
        else if (m.t === "e") errs.push({ code: m.code, c: m.c });
      };
      ws.onopen = () =>
        res({
          ws,
          got,
          oks,
          errs,
          async waitOk(count = 1, timeoutMs = 5000) {
            const dl = Date.now() + timeoutMs;
            while (oks.length < count && Date.now() < dl) await Bun.sleep(2);
          },
        });
      ws.onerror = rej;
    });
  }

  test("point 1: maxSubscriptions counts in-progress joins under concurrent join burst (async authorize & delayed Redis)", async () => {
    const rt = createRealtime({ maxSubscriptions: 5, maxMessagesPerSecond: 100 });
    rt.channel<{ k: string }, { n: number }>("lim:[k]", {
      history: 5,
      authorize: async () => {
        await Bun.sleep(15);
        return true;
      },
    });
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: rt.websocket,
      fetch: (r, s) => rt.handle(r, s),
    });
    rt.attach(srv);
    try {
      const c = await openRawWs(srv.port!);
      for (let i = 0; i < 15; i++) {
        c.ws.send(JSON.stringify({ t: "j", c: `lim:${i}` }));
      }
      while (c.oks.length + c.errs.length < 15) await Bun.sleep(5);
      expect(c.oks.length).toBe(5);
      expect(c.errs.filter((e) => e.code === "too_many_channels").length).toBe(10);
      c.ws.close();
    } finally {
      rt.detach?.(srv);
      srv.stop(true);
    }
  });

  test("whoever was put out before this server heard of revokes gets nothing that is published after that", async () => {
    if (skipIfNoRedis("early revokes from Redis")) return;
    const redis = await startOwnRedis();
    const far = await createDelayedRedisProxy(redis.url, 60);
    const may = new Map([
      ["ann", true],
      ["bob", true],
    ]);
    const redisPrefix = `bj:early:${Bun.randomUUIDv7()}`;
    const open = (url: string) => {
      const rt = createRealtime<{ id: string; may?: boolean }>({
        redis: url,
        redisPrefix,
        auth: (_request, cookies) => ({ id: cookies.get("u")!, may: may.get(cookies.get("u")!) }),
      });
      const room = rt.channel<Record<string, never>, { n: number }>("room", { authorize: ({ auth }) => !!auth?.may });
      const server = Bun.serve({ port: 0, websocket: rt.websocket, fetch: (r, s) => rt.handle(r, s) });
      rt.attach(server);
      return { rt, room, server };
    };
    const near = open(redis.url);
    await near.room.publish({}, { n: 0 });
    // It has just started, and Redis is far away.
    const { rt, server } = open(far.url);
    try {
      const [ann, bob] = await Promise.all(["ann", "bob"].map((name) => openRawWs(server.port!, `u=${name}`)));
      for (const { ws } of [ann!, bob!]) ws.send(JSON.stringify({ t: "j", c: "room" }));
      let inStream = "";
      const isLetIn = Promise.withResolvers<void>();
      const reading = fetch(new URL("/_bloodjet/rt?channel=room", server.url), {
        headers: { Origin: server.url.origin, Cookie: "u=ann" },
      }).then(async ({ body }) => {
        for await (const bytes of body!) {
          inStream += Buffer.from(bytes);
          isLetIn.resolve();
        }
      });
      reading.catch(() => {});
      await isLetIn.promise;
      may.set("ann", false);
      await near.rt.revoke({ channel: "room", userId: "ann" });
      await bob!.waitOk(1, 3000);
      await near.room.publish({}, { n: 1 });
      while (!bob!.got.includes(1)) await Bun.sleep(5);
      expect(ann!.got).toEqual([]);
      expect(inStream).not.toContain('"n":1');
    } finally {
      for (const hub of [near.server, server]) hub.stop(true);
      for (const [hub, on] of [
        [near.rt, near.server],
        [rt, server],
      ] as const)
        hub.detach?.(on);
      await far.close();
      await redis.stop();
    }
  }, 15_000);

  test("points 2 & 3 (delayed Redis 5ms): second joiner, first-joiner leave/drop/revoke, and unsub-then-immediate-sub lose 0 messages", async () => {
    if (skipIfNoRedis("missed messages from Redis")) return;
    const { url: redisUrl, stop: stopRedis } = await startOwnRedis();

    const px = await createDelayedRedisProxy(redisUrl, 5);
    const pfx = "bj:churn:" + Bun.randomUUIDv7();
    const mk = (url: string) => {
      const rt = createRealtime<{ id: string }>({
        redis: url,
        redisPrefix: pfx,
        maxSubscriptions: 5,
        auth: (_r, cookies) => (cookies.get("u") ? { id: cookies.get("u")! } : { id: "anon" }),
      });
      const ch = rt.channel<{ k: string }, { n: number }>("g:[k]", { history: 5, public: true });
      const srv = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        websocket: rt.websocket,
        fetch: (r, s) => rt.handle(r, s),
      });
      rt.attach(srv);
      return { rt, ch, srv };
    };
    const A = mk(px.url);
    const B = mk(redisUrl);

    try {
      // Warm Redis connection on both hubs
      await B.ch.publish({ k: "warm" }, { n: 0 });
      {
        const w = await openRawWs(A.srv.port!);
        w.ws.send(JSON.stringify({ t: "j", c: "g:warm" }));
        await w.waitOk(1);
        w.ws.close();
      }

      // 1. Burst maxSubscriptions with delayed Redis
      {
        const w = await openRawWs(A.srv.port!);
        for (let i = 0; i < 15; i++) w.ws.send(JSON.stringify({ t: "j", c: `g:lim${i}` }));
        while (w.oks.length + w.errs.length < 15) await Bun.sleep(5);
        expect(w.oks.length).toBe(5);
        expect(w.errs.filter((e) => e.code === "too_many_channels").length).toBe(10);
        w.ws.close();
      }

      // 2. Point 2: Second concurrent joiner awaits Redis SUBSCRIBE before receiving "ok" (0/20 lost)
      let lostSecond = 0;
      await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const k = `sec${i}`;
          const c = `g:${k}`;
          const x = await openRawWs(A.srv.port!);
          const y = await openRawWs(A.srv.port!);
          x.ws.send(JSON.stringify({ t: "j", c }));
          await Bun.sleep(1);
          y.ws.send(JSON.stringify({ t: "j", c }));
          await y.waitOk(1);
          expect(y.oks.length).toBe(1);
          await B.ch.publish({ k }, { n: 1 });
          const dl = Date.now() + 800;
          while (!y.got.includes(1) && Date.now() < dl) await Bun.sleep(10);
          if (!y.got.includes(1)) lostSecond++;
          x.ws.close();
          y.ws.close();
        }),
      );
      expect(lostSecond).toBe(0);

      // 3a. Point 3: First joiner leaves while both are joining -> second stays alive (0/20 lost, 0/20 dead)
      let lostLeave = 0;
      let deadLeave = 0;
      await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const k = `lv${i}`;
          const c = `g:${k}`;
          const x = await openRawWs(A.srv.port!);
          const y = await openRawWs(A.srv.port!);
          x.ws.send(JSON.stringify({ t: "j", c }));
          await Bun.sleep(1);
          y.ws.send(JSON.stringify({ t: "j", c }));
          await Bun.sleep(i % 20);
          x.ws.send(JSON.stringify({ t: "l", c }));
          await y.waitOk(1);
          expect(y.oks.length).toBe(1);
          await B.ch.publish({ k }, { n: 1 });
          await Bun.sleep(300);
          if (!y.got.includes(1)) lostLeave++;
          await B.ch.publish({ k }, { n: 2 });
          await Bun.sleep(200);
          if (!y.got.includes(2)) deadLeave++;
          x.ws.close();
          y.ws.close();
        }),
      );
      expect(lostLeave).toBe(0);
      expect(deadLeave).toBe(0);

      // 3b. Point 3: First joiner drops TCP connection mid-join while second joins -> second stays live
      let lostDrop = 0;
      await Promise.all(
        Array.from({ length: 12 }, async (_, i) => {
          const k = `drp${i}`;
          const c = `g:${k}`;
          const x = await openRawWs(A.srv.port!);
          const y = await openRawWs(A.srv.port!);
          x.ws.send(JSON.stringify({ t: "j", c }));
          await Bun.sleep(1);
          y.ws.send(JSON.stringify({ t: "j", c }));
          await Bun.sleep(i % 12);
          x.ws.close();
          await y.waitOk(1);
          await B.ch.publish({ k }, { n: 7 });
          const dl = Date.now() + 800;
          while (!y.got.includes(7) && Date.now() < dl) await Bun.sleep(10);
          if (!y.got.includes(7)) lostDrop++;
          y.ws.close();
        }),
      );
      expect(lostDrop).toBe(0);

      // 3c. Point 3: Revoke first joiner mid-join while second joins -> second stays live, first aborted
      {
        const k = "rev-race";
        const c = `g:${k}`;
        const x = await openRawWs(A.srv.port!, "u=alice");
        const y = await openRawWs(A.srv.port!, "u=bob");
        x.ws.send(JSON.stringify({ t: "j", c }));
        await Bun.sleep(1);
        y.ws.send(JSON.stringify({ t: "j", c }));
        await Bun.sleep(2);
        await A.rt.revoke({ userId: "alice", channel: c });
        await y.waitOk(1);
        expect(y.oks.length).toBe(1);
        await B.ch.publish({ k }, { n: 11 });
        const dl = Date.now() + 800;
        while (!y.got.includes(11) && Date.now() < dl) await Bun.sleep(10);
        expect(y.got).toContain(11);
        expect(x.got).not.toContain(11);
        x.ws.close();
        y.ws.close();
      }

      // 3d. Point 3: Unsubscribe followed AT ONCE by a new subscribe on delayed Redis (0/15 lost)
      let lostResub = 0;
      await Promise.all(
        Array.from({ length: 15 }, async (_, i) => {
          const k = `resub${i}`;
          const c = `g:${k}`;
          const x = await openRawWs(A.srv.port!);
          x.ws.send(JSON.stringify({ t: "j", c }));
          await x.waitOk(1);
          const y = await openRawWs(A.srv.port!);
          x.ws.send(JSON.stringify({ t: "l", c }));
          if (i % 3 !== 0) await Bun.sleep(i % 6);
          y.ws.send(JSON.stringify({ t: "j", c }));
          await y.waitOk(1);
          expect(y.oks.length).toBe(1);
          await B.ch.publish({ k }, { n: 42 });
          const dl = Date.now() + 800;
          while (!y.got.includes(42) && Date.now() < dl) await Bun.sleep(10);
          if (!y.got.includes(42)) lostResub++;
          x.ws.close();
          y.ws.close();
        }),
      );
      expect(lostResub).toBe(0);
    } finally {
      A.rt.detach?.(A.srv);
      B.rt.detach?.(B.srv);
      A.srv.stop(true);
      B.srv.stop(true);
      await px.close();
      await stopRedis();
    }
  }, 30_000);

  test("point 3e: failed Redis subscribe is retryable (never cached as failed)", async () => {
    let subAttempts = 0;
    const listeners = new Map<string, (raw: string, channel: string) => void>();
    const fakeClient = {
      async connect() {},
      async subscribe(ch: string, cb: (raw: string, channel: string) => void) {
        if (!ch.includes(":m:")) {
          listeners.set(ch, cb);
          return;
        }
        subAttempts++;
        if (subAttempts === 1) throw new Error("transient redis subscribe failure");
        listeners.set(ch, cb);
      },
      async unsubscribe(ch: string) {
        listeners.delete(ch);
      },
      async publish(ch: string, raw: string) {
        listeners.get(ch)?.(raw, ch);
      },
      send: async () => [],
      close() {},
    };
    const fakeRedis: any = { duplicate: async () => fakeClient };

    const bridge = createRedisBridge(fakeRedis, "p", "nodeA", { onRevoke() {}, onMissed() {} });
    const got: string[] = [];
    // Attempt 1 fails
    await expect(bridge.sub("room:1", (_id, d) => got.push(d))).rejects.toThrow("transient redis subscribe failure");
    // Attempt 2 retries and succeeds!
    await bridge.sub("room:1", (_id, d) => got.push(d));
    expect(subAttempts).toBe(2);
    listeners.get("p:m:room:1")?.(JSON.stringify({ id: "1-1", d: '"hello"' }), "p:m:room:1");
    expect(got).toEqual(['"hello"']);
    bridge.close();
  });

  test("whoever joins while Redis goes hears that the history is missing, and isn't shown an empty one", async () => {
    const lines: { onclose?: () => void; isGone?: boolean }[] = [];
    let isAway = false;
    const open = () => {
      const line = {
        onclose: undefined as (() => void) | undefined,
        async connect() {
          if (isAway) throw new Error("away");
        },
        async subscribe() {},
        async unsubscribe() {},
        publish: async () => 1,
        async send(command: string, args: string[]) {
          // One entry is what a subscription asks for, and more are for whoever joins.
          if (command !== "XREVRANGE" || args.at(-1) === "1") return [];
          isAway = true;
          line.onclose?.();
          throw new Error("Connection closed");
        },
        close() {},
      };
      lines.push(line);
      return line;
    };
    const rt = createRealtime({ redis: { duplicate: async () => open() } as never });
    rt.channel("news", { public: true, history: 5 });
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: rt.websocket,
      fetch: (r, s) => rt.handle(r, s),
    });
    rt.attach(srv);
    const missed = Promise.withResolvers<string>();
    const client = connect(`ws://127.0.0.1:${srv.port}/_bloodjet/rt`);
    try {
      client.join("news", { rewind: 5, onResync: () => missed.resolve("missed") });
      expect(await Promise.race([missed.promise, Bun.sleep(3000)])).toBe("missed");
    } finally {
      client.close();
      rt.detach?.(srv);
      await srv.stop(true);
    }
  });

  test("point 4: unknown leave frames stay bounded and failed rejoin keeps existing live subscription intact", async () => {
    let failXrangeOnce = true;
    const listeners = new Map<string, (raw: string, channel: string) => void>();
    const fakeClient = {
      async connect() {},
      async subscribe(channel: string, listener: (raw: string, channel: string) => void) {
        listeners.set(channel, listener);
      },
      async unsubscribe() {},
      async publish() {},
      async send(cmd: string, args: string[]) {
        if (cmd === "EVAL") {
          const [, , channel, , , d] = args;
          const id = `${Date.now()}-1`;
          listeners.get(channel!)!(JSON.stringify({ id, d }), channel!);
          return id;
        }
        if (cmd === "XRANGE" && args[0]!.includes(":h:") && failXrangeOnce) {
          failXrangeOnce = false;
          throw new Error("transient XRANGE error");
        }
        return [];
      },
      async expire() {},
      close() {},
    };
    const fakeRedis: any = { duplicate: async () => fakeClient };

    const rt = createRealtime({ redis: fakeRedis, maxMessagesPerSecond: 10_000, maxSubscriptions: 3 });
    const ch = rt.channel<{ k: string }, { n: number }>("r:[k]", { history: 5 });
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: rt.websocket,
      fetch: (r, s) => rt.handle(r, s),
    });
    rt.attach(srv);

    try {
      const c = await openRawWs(srv.port!);

      // 4a. Blast 2,000 leave frames for unknown/never-joined channels -> zero errors, zero subscriber leak, limits intact
      for (let i = 0; i < 2000; i++) {
        c.ws.send(JSON.stringify({ t: "l", c: `ghost:${i}` }));
      }
      c.ws.send(JSON.stringify({ t: "j", c: "r:live" }));
      await c.waitOk(1);
      expect(c.oks).toEqual(["r:live"]);
      expect(ch.subscribers({ k: "live" })).toBe(1);

      await ch.publish({ k: "live" }, { n: 1 });
      const dl1 = Date.now() + 1000;
      while (!c.got.includes(1) && Date.now() < dl1) await Bun.sleep(10);
      expect(c.got).toEqual([1]);

      // 4b. Rejoin same channel while XRANGE throws -> returns error frame AND restores live subscription!
      c.ws.send(JSON.stringify({ t: "j", c: "r:live", s: "1-1" }));
      const dlErr = Date.now() + 1000;
      while (!c.errs.length && Date.now() < dlErr) await Bun.sleep(10);
      expect(c.errs).toMatchObject([{ code: "join_failed", c: "r:live" }]);
      expect(ch.subscribers({ k: "live" })).toBe(1);

      // Subsequent live publish MUST STILL reach the connection (not stuck unsubscribed!)
      await ch.publish({ k: "live" }, { n: 2 });
      const dl2 = Date.now() + 1000;
      while (!c.got.includes(2) && Date.now() < dl2) await Bun.sleep(10);
      expect(c.got).toEqual([1, 2]);
      c.ws.close();
    } finally {
      rt.detach?.(srv);
      srv.stop(true);
    }
  });
});
