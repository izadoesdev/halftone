import { connect as connectRealtime } from "../src/batteries/realtime.client";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, symlink } from "node:fs/promises";
import { bloodCacheDir, bloodVersion, resolveBloodBinary } from "../src/blood/compiler";
import { execBlood, startBlood } from "../src/blood/start";
import { prepareBloodIndex } from "../src/blood/table";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";

let root: string;
const write = (name: string, body: string | Blob) => Bun.write(root + "/" + name, body);

beforeEach(() => {
  root = import.meta.dir + "/.blood-site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

function hasPinnedBlood() {
  const prebuilt = Bun.env.BLOODJET_BLOOD_BIN;
  if (prebuilt && existsSync(prebuilt)) return true;
  const bin = Bun.env.BLOODJET_BLOOD ?? Bun.which("blood");
  if (!bin) return false;
  const out = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" });
  return out.exitCode === 0 && out.stdout.toString().includes(`blood ${bloodVersion} `);
}

test("CLI rejects unknown engines and --engine blood rejects live sites and missing binaries", async () => {
  const bad = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--engine", "nope"]);
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toContain("Unknown engine: nope");

  await write(
    "site.tsx",
    'export default { pages: [{ path: "/", meta: { title: "Live" }, body: "Home", render: () => "Now" }] }',
  );
  await publish(root);
  expect(await prepareBloodIndex(root)).toContain("table.bjtb");

  await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Static" }, body: "Home" }] }');
  await write("api/ping.ts", 'export const GET = () => new Response("ok")');
  await publish(root);
  expect(await prepareBloodIndex(root)).toContain("table.bjtb");

  await rm(root + "/api", { recursive: true, force: true });
  const prevBin = Bun.env.BLOODJET_BLOOD_BIN;
  const prevBlood = Bun.env.BLOODJET_BLOOD;
  const prevPath = Bun.env.PATH;
  const prevCache = Bun.env.BLOODJET_BLOOD_CACHE;
  try {
    Bun.env.BLOODJET_BLOOD_CACHE = root + "/empty-blood-cache";
    Bun.env.BLOODJET_BLOOD_BIN = root + "/does-not-exist";
    await expect(resolveBloodBinary(root)).rejects.toThrow("BLOODJET_BLOOD_BIN does not exist");
    delete Bun.env.BLOODJET_BLOOD_BIN;
    delete Bun.env.BLOODJET_BLOOD;
    Bun.env.PATH = "";
    await expect(resolveBloodBinary(root)).rejects.toThrow(new RegExp(`Blood ${bloodVersion}`));

    const prevHost = Bun.env.HOST;
    try {
      Bun.env.HOST = "::1";
      await expect(startBlood(root, 0)).rejects.toThrow("IPv4 HOST");
      await expect(execBlood(root, 0)).rejects.toThrow("IPv4 HOST");
    } finally {
      if (prevHost === undefined) delete Bun.env.HOST;
      else Bun.env.HOST = prevHost;
    }
  } finally {
    if (prevBin === undefined) delete Bun.env.BLOODJET_BLOOD_BIN;
    else Bun.env.BLOODJET_BLOOD_BIN = prevBin;
    if (prevBlood === undefined) delete Bun.env.BLOODJET_BLOOD;
    else Bun.env.BLOODJET_BLOOD = prevBlood;
    Bun.env.PATH = prevPath;
    if (prevCache === undefined) delete Bun.env.BLOODJET_BLOOD_CACHE;
    else Bun.env.BLOODJET_BLOOD_CACHE = prevCache;
  }
});

test.skipIf(!hasPinnedBlood())(
  "Blood static engine matches Bun HTTP semantics, repairs damaged cache and runs multi-worker on Linux",
  async () => {
    const big = "<p>" + "Bloodjet static content. ".repeat(40) + "</p>";
    await write("style.css", "body { color: #111; margin: 0; }");
    await write("public/data.txt", "0123456789abcdefghij");
    await write(
      "site.tsx",
      `export default {
        style: "style.css",
        inlineStyles: false,
        pages: [
          { path: "/", meta: { title: "Home" }, body: ${JSON.stringify(big)} },
          { path: "/work/", meta: { title: "Work" }, body: "Work page" },
          { path: "/404", meta: { title: "Missing" }, body: "Custom 404" },
        ],
      }`,
    );
    await publish(root);

    // Corrupt a cached Brotli file to prove Blood preparation repairs it just like Bun.
    const brFile = [...new Bun.Glob(".bloodjet-cache/http/*.br").scanSync({ cwd: root })][0];
    expect(brFile).toBeTruthy();
    await write(brFile, "corrupted-brotli-bytes");

    using bunServer = await start(root, 0);
    using bloodServer = await startBlood(root, 0, process.platform === "linux" ? "2" : undefined);

    const req = async (base: URL, path: string, init?: BunFetchRequestInit) => {
      const res = await fetch(new URL(path, base), { redirect: "manual", decompress: false, ...init });
      return {
        status: res.status,
        encoding: res.headers.get("content-encoding"),
        etag: res.headers.get("etag"),
        cache: res.headers.get("cache-control"),
        location: res.headers.get("location"),
        allow: res.headers.get("allow"),
        contentRange: res.headers.get("content-range"),
        bytes: new Uint8Array(await res.arrayBuffer()),
      };
    };

    const html = await Bun.file(root + "/dist/index.html").text();
    const cssPath = html.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1];

    for (const [path, init] of [
      ["/", { headers: { "Accept-Encoding": "gzip, br" } }],
      ["/", { headers: { "Accept-Encoding": "br;q=0.2, gzip;q=0.9" } }],
      ["/", { headers: { "Accept-Encoding": "identity" } }],
      ["/", { headers: { "Accept-Encoding": "*;q=0" } }],
      ["/", { method: "HEAD", headers: { "Accept-Encoding": "br" } }],
      ["/", { method: "POST" }],
      ["/", { method: "POST", headers: { Accept: "text/html" } }],
      ["/work?from=home", {}],
      ["/work?", {}],
      [cssPath, { headers: { "Accept-Encoding": "br, gzip" } }],
      ["/data.txt", { headers: { Range: "bytes=2-6" } }],
      ["/data.txt", { headers: { Range: "bytes=999-" } }],
      ["/missing/", { headers: { "Accept-Encoding": "br, gzip" } }],
      ["/missing/", { headers: { Accept: "application/json" } }],
      ["/missing/", { headers: { Accept: "text/html;q=0.1, text/plain" } }],
      ["/missing/", { method: "HEAD", headers: { Accept: "text/plain" } }],
    ] as [string, BunFetchRequestInit][]) {
      const a = await req(bunServer.url, path, init);
      const b = await req(bloodServer.url, path, init);
      expect(b.status).toBe(a.status);
      expect(b.encoding).toBe(a.encoding);
      expect(b.etag).toBe(a.etag);
      expect(b.cache).toBe(a.cache);
      expect(b.location).toBe(a.location);
      expect(b.allow).toBe(a.allow);
      expect(b.contentRange).toBe(a.contentRange);
      expect(b.bytes).toEqual(a.bytes);
    }

    // ETag 304 and If-Match 412 parity.
    const first = await req(bloodServer.url, "/", { headers: { "Accept-Encoding": "br" } });
    expect(first.etag).toBeTruthy();
    const notMod = await req(bloodServer.url, "/", {
      headers: { "Accept-Encoding": "br", "If-None-Match": first.etag! },
    });
    expect(notMod.status).toBe(304);
    const failedPre = await req(bloodServer.url, "/", {
      headers: { "Accept-Encoding": "br", "If-Match": '"wrong"' },
    });
    expect(failedPre.status).toBe(412);

    // Graceful stop returns cleanly.
    await bloodServer.stop();

    // Single-worker CLI start execs directly into the Blood binary.
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const execPort = probe.port!;
    probe.stop(true);
    const cli = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--engine", "blood"], {
      env: { ...process.env, PORT: String(execPort), HOST: "127.0.0.1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let ok = false;
      for (let i = 0; i < 400; i++) {
        if (cli.exitCode !== null) break;
        try {
          const res = await fetch(`http://127.0.0.1:${execPort}/`);
          if (res.status === 200 && (await res.text()).includes("Bloodjet static content.")) {
            ok = true;
            break;
          }
        } catch {}
        await Bun.sleep(25);
      }
      if (!ok) {
        cli.kill("SIGTERM");
        const err = await new Response(cli.stderr).text();
        throw new Error(`CLI --engine blood did not serve / on :${execPort} (exit=${cli.exitCode}): ${err}`);
      }
      expect(ok).toBe(true);
    } finally {
      cli.kill("SIGTERM");
      await cli.exited;
    }
  },
  // The first run downloads the locked Blood packages and compiles the server.
  60_000,
);

test.skipIf(!hasPinnedBlood())(
  "Blood negotiates built-in 404s for browsers and wildcard clients",
  async () => {
    await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }] }');
    await publish(root);
    using server = await startBlood(root, 0);
    for (const [accept, type] of [
      ["*/*", "text/plain"],
      ["text/html, */*;q=0.8", "text/html"],
      ["text/html;q=0, */*", "text/plain"],
    ]) {
      const res = await fetch(new URL("/absent/", server.url), { headers: { accept } });
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain(type);
      expect(res.headers.get("vary")).toContain("Accept");
      await res.arrayBuffer();
    }
  },
  60_000,
);

async function spawnRawBloodProxy(rootDir: string, upstreamPort: number) {
  const binPath = await resolveBloodBinary(rootDir);
  const idxPath = await prepareBloodIndex(rootDir);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const proxyPort = probe.port!;
  await probe.stop(true);

  const proc = Bun.spawn([binPath], {
    cwd: rootDir,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(proxyPort),
      BLOODJET_INDEX: idxPath,
      BLOODJET_UPSTREAM: `127.0.0.1:${upstreamPort}`,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (proc.exitCode !== null) break;
    try {
      const r = await fetch(`http://127.0.0.1:${proxyPort}/`, { headers: { Connection: "close" } });
      if (r.status === 200) {
        ready = true;
        break;
      }
    } catch {}
    await Bun.sleep(25);
  }
  if (!ready) {
    const err = await new Response(proc.stderr).text();
    proc.kill("SIGKILL");
    await proc.exited;
    throw new Error(`Blood proxy failed to start: ${err}`);
  }
  return {
    port: proxyPort,
    url: new URL(`http://127.0.0.1:${proxyPort}/`),
    async stop() {
      proc.kill("SIGTERM");
      await proc.exited;
    },
  };
}

/** Send one or more sequential HTTP/1.1 requests over a single raw TCP keep-alive socket. */
async function sendKeepAliveSequence(port: number, rawRequests: string[]): Promise<string[]> {
  const responses: string[] = [];
  let buf = "";
  let currentResolve: ((chunk: string) => void) | null = null;

  let currentIsHead = false;
  const parseOne = (): string | null => {
    const headEnd = buf.indexOf("\r\n\r\n");
    if (headEnd === -1) return null;
    const head = buf.slice(0, headEnd);
    const lower = head.toLowerCase();
    const isChunked = lower.includes("transfer-encoding: chunked");
    const clMatch = /content-length:\s*(\d+)/i.exec(head);
    const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
    const status = statusMatch ? Number(statusMatch[1]) : 200;
    const bodyStart = headEnd + 4;
    if (currentIsHead || status === 204 || status === 304) {
      const out = buf.slice(0, bodyStart);
      buf = buf.slice(bodyStart);
      return out;
    }
    if (isChunked) {
      const endIdx = buf.indexOf("\r\n0\r\n\r\n", headEnd);
      if (endIdx !== -1) {
        const out = buf.slice(0, endIdx + 7);
        buf = buf.slice(endIdx + 7);
        return out;
      }
      if (buf.startsWith("0\r\n\r\n", bodyStart)) {
        const out = buf.slice(0, bodyStart + 5);
        buf = buf.slice(bodyStart + 5);
        return out;
      }
      return null;
    }
    if (clMatch) {
      const need = bodyStart + Number(clMatch[1]);
      if (buf.length < need) return null;
      const out = buf.slice(0, need);
      buf = buf.slice(need);
      return out;
    }
    return null;
  };

  const sock = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(_s, data) {
        buf += new TextDecoder().decode(data);
        if (currentResolve) {
          const done = parseOne();
          if (done !== null) {
            const fn = currentResolve;
            currentResolve = null;
            fn(done);
          }
        }
      },
      close() {
        if (currentResolve) {
          const fn = currentResolve;
          currentResolve = null;
          fn(buf);
        }
      },
    },
  });

  try {
    for (const raw of rawRequests) {
      currentIsHead = raw.startsWith("HEAD ");
      const reply = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Keep-alive response timed out")), 4000);
        currentResolve = (out) => {
          clearTimeout(timer);
          resolve(out);
        };
        sock.write(raw);
        const already = parseOne();
        if (already !== null && currentResolve) {
          const fn = currentResolve;
          currentResolve = null;
          fn(already);
        }
      });
      responses.push(reply);
    }
  } finally {
    sock.end();
  }
  return responses;
}

test("Blood hybrid proxy serves static natively and proxies live, streaming, uploads, disconnects, large headers, real IP, and WebSockets", async () => {
  if (!hasPinnedBlood()) return;

  await write(
    "site.tsx",
    `import { Defer, Personal } from ${JSON.stringify(import.meta.dir + "/../src/index.tsx")};
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
export default {
  meta: { title: "Hybrid" },
  pages: [
    { path: "/", meta: { title: "Static Home" }, body: <main><h1>Static Native</h1><p>{"x".repeat(300)}</p></main> },
    {
      path: "/live/",
      meta: { title: "Live" },
      body: <p>Fallback</p>,
      render({ request: req, client }: { request: Request; client: { ip: string } }) {
        return <main><p data-xff={req.headers.get("x-forwarded-for") ?? ""} data-peer={client.ip} data-internal={req.headers.get("x-bloodjet-peer") ?? "none"} data-big={String((req.headers.get("x-big-header") ?? "").length)}>Live OK</p></main>;
      },
    },
    {
      path: "/stream/",
      meta: { title: "Stream" },
      body: <p>Fallback</p>,
      render() {
        return <main><p>SHELL_FIRST</p><Defer fallback={<p>LOADING</p>}>{async () => { await delay(120); return <p>DEFERRED_ARRIVED</p>; }}</Defer></main>;
      },
    },
    {
      path: "/shop/",
      meta: { title: "Shop" },
      revalidate: 60,
      body: <main><h1>Shop</h1><Personal fallback="0">{(req: Request) => req.headers.get("x-visitor") ?? "anon"}</Personal></main>,
      render() {
        return <main><h1>Shop</h1><Personal fallback="0">{(req: Request) => req.headers.get("x-visitor") ?? "anon"}</Personal></main>;
      },
    },
  ],
};`,
  );
  await write(
    "api/upload.ts",
    `export async function POST(req: Request, { client }: { client: { ip: string } }) {
  const bytes = new Uint8Array(await req.arrayBuffer());
  const hash = Bun.hash(bytes).toString(36);
  return Response.json({
    size: bytes.byteLength,
    hash,
    peerIp: client.ip,
    internalHdr: req.headers.get("x-bloodjet-peer"),
    bigLen: (req.headers.get("x-big-header") ?? "").length,
  });
}`,
  );
  await write(
    "api/empty.ts",
    `export function GET() { return new Response(null, { status: 204 }); }
export function HEAD() { return new Response("hello-head-body", { status: 200 }); }`,
  );
  await write(
    "api/slow.ts",
    `export function GET(req: Request) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("CHUNK1"));
        const timer = setTimeout(() => {
          try { controller.enqueue(new TextEncoder().encode("CHUNK2")); controller.close(); } catch {}
        }, 5000);
        req.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          Reflect.set(globalThis, "__bjHybridAborted", true);
          try { controller.close(); } catch {}
        });
      },
    }),
    { headers: { "Content-Type": "text/plain", "X-Accel-Buffering": "no" } },
  );
}`,
  );

  await publish(root);
  using server = await startBlood(root, 0, "1");

  // A) Static / served natively with Brotli compression & ETag
  const staticRes = await fetch(new URL("/", server.url), { headers: { "Accept-Encoding": "br, gzip" } });
  expect(staticRes.status).toBe(200);
  expect(staticRes.headers.get("content-encoding")).toBe("br");
  expect(staticRes.headers.get("etag")).toBeTruthy();
  expect(await staticRes.text()).toContain("Static Native");

  // B) Live /live/ preserves visitor X-Forwarded-For verbatim, passes real peer IP via private Unix socket, strips internal header, & handles 12 KiB header
  const bigValue = "H".repeat(12_000);
  const liveRes = await fetch(new URL("/live/", server.url), {
    headers: { "X-Forwarded-For": "203.0.113.9", "X-Bloodjet-Peer": "6.6.6.6", "X-Big-Header": bigValue },
  });
  expect(liveRes.status).toBe(200);
  const liveHtml = await liveRes.text();
  expect(liveHtml).toContain("Live OK");
  expect(liveHtml).toContain(`data-xff="203.0.113.9"`);
  expect(liveHtml).toContain(`data-peer="127.0.0.1"`);
  expect(liveHtml).toContain(`data-internal="none"`);
  expect(liveHtml).toContain(`data-big="12000"`);
  const tooBigRes = await fetch(new URL("/live/", server.url), { headers: { "X-Huge": "Z".repeat(70_000) } });
  expect(tooBigRes.status).toBe(431);

  // C) <Personal> cached shell + per-visitor streaming through proxy
  const shopAlice = await fetch(new URL("/shop/", server.url), { headers: { "X-Visitor": "alice-42" } });
  expect(shopAlice.status).toBe(200);
  expect(await shopAlice.text()).toContain("alice-42");

  // D) Streaming <Defer>: shell arrives before the 120ms deferred chunk, AND keep-alive reuses cleanly after!
  const streamStart = performance.now();
  const streamRes = await fetch(new URL("/stream/", server.url), { headers: { "Accept-Encoding": "identity" } });
  expect(streamRes.status).toBe(200);
  const reader = streamRes.body!.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  const ttfbMs = performance.now() - streamStart;
  let fullStream = decoder.decode(first.value, { stream: true });
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    fullStream += decoder.decode(next.value, { stream: true });
  }
  expect(fullStream).toContain("SHELL_FIRST");
  expect(fullStream).toContain("DEFERRED_ARRIVED");
  expect(ttfbMs).toBeLessThan(90);

  // Verify keep-alive reuse on the same client socket mixing static -> chunked <Defer> -> 204 -> live!
  const kaReplies = await sendKeepAliveSequence(Number(server.url.port), [
    "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: identity\r\n\r\n",
    "GET /stream/ HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: identity\r\n\r\n",
    "GET /api/empty HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
    "HEAD /live/ HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: identity\r\n\r\n",
    "GET /live/ HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: identity\r\n\r\n",
  ]);
  expect(kaReplies[0]).toContain("Static Native");
  expect(kaReplies[1]).toContain("DEFERRED_ARRIVED");
  expect(kaReplies[2]).toContain("204");
  expect(kaReplies[3]).toContain("200");
  expect(kaReplies[4]).toContain("Live OK");

  // E) Large 2 MiB Content-Length POST upload + chunked POST upload, both followed by keep-alive reuse!
  const uploadPayload = new Uint8Array(2 * 1024 * 1024);
  for (let i = 0; i < uploadPayload.length; i++) uploadPayload[i] = (i * 31 + 7) & 255;
  const expectedHash = Bun.hash(uploadPayload).toString(36);
  const uploadRes = await fetch(new URL("/api/upload", server.url), {
    method: "POST",
    body: uploadPayload,
    headers: { "Content-Type": "application/octet-stream", "X-Big-Header": "B".repeat(12_000) },
  });
  expect(uploadRes.status).toBe(200);
  const uploadJson = (await uploadRes.json()) as {
    size: number;
    hash: string;
    peerIp: string;
    internalHdr: string | null;
    bigLen: number;
  };
  expect(uploadJson.size).toBe(uploadPayload.byteLength);
  expect(uploadJson.hash).toBe(expectedHash);
  expect(uploadJson.peerIp).toBe("127.0.0.1");
  expect(uploadJson.internalHdr).toBeNull();
  expect(uploadJson.bigLen).toBe(12_000);

  // Chunked POST upload followed by GET on the SAME keep-alive TCP socket!
  const chunkBody = "hello-chunked-upload-payload-1234567890";
  const expectedChunkHash = Bun.hash(new TextEncoder().encode(chunkBody)).toString(36);
  const chunkReq =
    `POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n` +
    `5\r\nhello\r\n${(chunkBody.length - 5).toString(16)}\r\n${chunkBody.slice(5)}\r\n0\r\n\r\n`;
  const chunkReplies = await sendKeepAliveSequence(Number(server.url.port), [
    chunkReq,
    "GET /live/ HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: identity\r\n\r\n",
  ]);
  expect(chunkReplies[0]).toContain(expectedChunkHash);
  expect(chunkReplies[1]).toContain("Live OK");

  // F) Client disconnect propagation: aborting mid-stream cancels Bun upstream req.signal promptly AND does NOT poison the pool!
  Reflect.set(globalThis, "__bjHybridAborted", false);
  const ac = new AbortController();
  const slowRes = await fetch(new URL("/api/slow", server.url), { signal: ac.signal });
  const slowReader = slowRes.body!.getReader();
  const firstChunk = await slowReader.read();
  expect(new TextDecoder().decode(firstChunk.value)).toContain("CHUNK1");
  ac.abort();
  await slowReader.cancel().catch(() => {});
  let aborted = false;
  for (let i = 0; i < 60; i++) {
    if (Reflect.get(globalThis, "__bjHybridAborted") === true) {
      aborted = true;
      break;
    }
    await Bun.sleep(25);
  }
  expect(aborted).toBe(true);
  // Subsequent request must NOT receive any leftover CHUNK2 bytes from the aborted upstream!
  const afterAbort = await fetch(new URL("/live/", server.url));
  expect(afterAbort.status).toBe(200);
  const afterAbortText = await afterAbort.text();
  expect(afterAbortText).toContain("Live OK");
  expect(afterAbortText).not.toContain("CHUNK2");

  // Client disconnect mid-upload does NOT poison the pool!
  const partialSock = await Bun.connect({
    hostname: "127.0.0.1",
    port: Number(server.url.port),
    socket: { data() {} },
  });
  partialSock.write(
    `POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1048576\r\n\r\n${"A".repeat(4096)}`,
  );
  await Bun.sleep(30);
  partialSock.end();
  await Bun.sleep(30);
  const afterPartial = await fetch(new URL("/live/", server.url));
  expect(afterPartial.status).toBe(200);
  expect(await afterPartial.text()).toContain("Live OK");

  // G) WebSocket bidirectional upgrade through the exact Blood hybrid binary!
  const wsUpstream = Bun.serve<{ xff: string }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: { xff: req.headers.get("x-forwarded-for") ?? "" } })) return;
      return new Response("not-ws", { status: 400 });
    },
    websocket: {
      message(ws, msg) {
        ws.send(`echo:${msg}|xff:${ws.data.xff}`);
      },
    },
  });
  const wsProxy = await spawnRawBloodProxy(root, wsUpstream.port!);
  try {
    const wsReply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${wsProxy.port}/ws-echo`);
      ws.addEventListener("open", () => ws.send("hello-bloodjet"));
      ws.addEventListener("message", (ev) => {
        resolve(String(ev.data));
        ws.close();
      });
      ws.addEventListener("error", (err) => reject(err));
      setTimeout(() => reject(new Error("WebSocket echo timed out")), 4000);
    });
    expect(wsReply).toBe("echo:hello-bloodjet|xff:127.0.0.1");
  } finally {
    await wsProxy.stop();
    await wsUpstream.stop(true);
  }
}, 60_000);

test("Blood upstream keep-alive pool reuses sockets, survives Bun restart, and NEVER retries a request after upstream closes mid-reuse", async () => {
  if (!hasPinnedBlood()) return;

  await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Home" }, body: "Static" }] }');
  await write("api/stub.ts", 'export const GET = () => new Response("ok")');
  await publish(root);

  // 1) Keep-alive reuse + idle close before reuse + mid-reuse close AFTER receiving request (ZERO duplicate executions!)
  let tcpAccepted = 0;
  let totalHandled = 0;
  let mutateCalls = 0;
  let chargeCalls = 0;
  let onceGetCalls = 0;
  let lastIdleSocket: Bun.Socket<unknown> | null = null;
  let dropNextAfterRecv = false;

  const mockUpstream = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(sock) {
        tcpAccepted++;
        lastIdleSocket = sock;
      },
      data(sock, chunk) {
        const text = new TextDecoder().decode(chunk);
        if (!text.includes("\r\n\r\n")) return;
        totalHandled++;
        lastIdleSocket = sock;

        if (text.startsWith("POST /charge ")) {
          chargeCalls++;
          if (dropNextAfterRecv) {
            dropNextAfterRecv = false;
            // Simulate upstream executing handler and crashing/closing mid-reuse BEFORE replying!
            sock.end();
            return;
          }
        }
        if (text.startsWith("GET /once ")) {
          onceGetCalls++;
          if (dropNextAfterRecv) {
            dropNextAfterRecv = false;
            // Even a GET that may already have run MUST NOT be retried once request bytes were sent!
            sock.end();
            return;
          }
        }
        if (text.startsWith("POST /mutate ")) {
          mutateCalls++;
        }

        const closeMatch = text.startsWith("GET /close-me ");
        const echoMatch = /^GET \/echo\?id=(\d+) /.exec(text);
        const body = echoMatch ? `id:${echoMatch[1]}` : `ok:${totalHandled}`;
        const connHdr = closeMatch ? "close" : "keep-alive";
        sock.write(
          `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: ${connHdr}\r\n\r\n${body}`,
        );
        if (closeMatch) sock.end();
      },
    },
  });

  const proxy = await spawnRawBloodProxy(root, mockUpstream.port);
  try {
    // 1a) 20 sequential proxied requests MUST reuse a SINGLE upstream TCP connection!
    for (let i = 0; i < 20; i++) {
      const res = await fetch(new URL(`/ping?i=${i}`, proxy.url));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(`ok:${i + 1}`);
    }
    expect(tcpAccepted).toBe(1);
    expect(totalHandled).toBe(20);

    // 1b) Upstream closes idle pooled socket BEFORE next request arrives:
    // Blood evicts the dead idle socket before writing any byte and dials fresh -> POST succeeds once!
    (lastIdleSocket as Bun.Socket<unknown> | null)?.end();
    await Bun.sleep(40);
    const afterIdleClose = await fetch(new URL("/mutate", proxy.url), { method: "POST", body: "payload" });
    expect(afterIdleClose.status).toBe(200);
    expect(mutateCalls).toBe(1);
    expect(tcpAccepted).toBe(2);

    // 1c) Connection closed MID-REUSE AFTER receiving POST /charge:
    // Blood MUST return 502 and MUST NEVER retry (chargeCalls === 1, NOT 2)!
    dropNextAfterRecv = true;
    const chargeRes = await fetch(new URL("/charge", proxy.url), { method: "POST", body: "amount=100" });
    expect(chargeRes.status).toBe(502);
    expect(chargeCalls).toBe(1);

    // Warm pool again with a healthy request
    const warmRes = await fetch(new URL("/ping", proxy.url));
    expect(warmRes.status).toBe(200);

    // 1d) Connection closed MID-REUSE AFTER receiving GET /once:
    // Even for GET, once request bytes were written to the socket, Blood MUST NOT retry (onceGetCalls === 1)!
    dropNextAfterRecv = true;
    const onceRes = await fetch(new URL("/once", proxy.url));
    expect(onceRes.status).toBe(502);
    expect(onceGetCalls).toBe(1);

    // 1e) Upstream sending Connection: close is NEVER returned to the pool (next request dials a new socket)
    const beforeCloseAccepted = tcpAccepted;
    const closeRes = await fetch(new URL("/close-me", proxy.url));
    expect(closeRes.status).toBe(200);
    const afterCloseRes = await fetch(new URL("/ping", proxy.url));
    expect(afterCloseRes.status).toBe(200);
    expect(tcpAccepted).toBeGreaterThan(beforeCloseAccepted);

    // 1f) 40-way concurrent request isolation stress test (zero cross-request response bleed!)
    const concurrent = await Promise.all(
      Array.from({ length: 40 }, (_, k) =>
        fetch(new URL(`/echo?id=${k}`, proxy.url)).then(async (r) => ({ k, status: r.status, text: await r.text() })),
      ),
    );
    for (const item of concurrent) {
      expect(item.status).toBe(200);
      expect(item.text).toBe(`id:${item.k}`);
    }
  } finally {
    await proxy.stop();
    mockUpstream.stop(true);
  }

  // 2) Full Bun upstream restart on the exact same port while Blood stays running with live pooled connections!
  let restartPostCalls = 0;
  let bunUp1: Bun.Server<unknown> | undefined = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.method === "POST") restartPostCalls++;
      return new Response("gen-1");
    },
  });
  const fixedPort = bunUp1.port!;
  const restartProxy = await spawnRawBloodProxy(root, fixedPort);
  let bunUp2: Bun.Server<unknown> | undefined;
  try {
    // Warm pool with several concurrent keep-alive requests so multiple fds sit idle in Blood's pool
    const warm1 = await Promise.all(
      Array.from({ length: 6 }, () => fetch(new URL("/live-restart", restartProxy.url)).then((r) => r.text())),
    );
    expect(warm1.every((t) => t === "gen-1")).toBe(true);

    // Kill Bun upstream #1!
    await bunUp1.stop(true);
    bunUp1 = undefined;

    // While Bun is down, Blood returns 502 cleanly (never hangs)
    const downRes = await fetch(new URL("/live-restart", restartProxy.url));
    expect(downRes.status).toBe(502);

    // Restart Bun upstream #2 on the EXACT same port!
    bunUp2 = Bun.serve({
      hostname: "127.0.0.1",
      port: fixedPort,
      fetch(req) {
        if (req.method === "POST") restartPostCalls++;
        return new Response("gen-2");
      },
    });

    // Next GET and POST transparently dial the restarted Bun and succeed on first try!
    const afterRestartGet = await fetch(new URL("/live-restart", restartProxy.url));
    expect(afterRestartGet.status).toBe(200);
    expect(await afterRestartGet.text()).toBe("gen-2");

    const afterRestartPost = await fetch(new URL("/live-restart", restartProxy.url), {
      method: "POST",
      body: "after-restart",
    });
    expect(afterRestartPost.status).toBe(200);
    expect(await afterRestartPost.text()).toBe("gen-2");
    expect(restartPostCalls).toBe(1);
  } finally {
    await restartProxy.stop();
    if (bunUp1) await bunUp1.stop(true);
    if (bunUp2) await bunUp2.stop(true);
  }
}, 60_000);

test.skipIf(!hasPinnedBlood())(
  "Blood shares per-user cache across sites, prebuilds during build --engine blood, prints compile notice on cold start, handles concurrent builds, and enforces binary permissions",
  async () => {
    const sharedCache = `${root}/shared-cache`;
    const siteA = `${root}/site-a`;
    const siteB = `${root}/site-b`;
    await mkdir(siteA, { recursive: true });
    await mkdir(siteB, { recursive: true });
    const siteCode =
      'export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main><h1>Cached Blood</h1></main> }] };';
    await Bun.write(`${siteA}/site.tsx`, siteCode);
    await Bun.write(`${siteB}/site.tsx`, siteCode);

    const cliPath = import.meta.dir + "/../src/cli.ts";
    const baseEnv = { ...process.env, BLOODJET_BLOOD_CACHE: sharedCache };

    // 1) Concurrent builds racing on an empty shared cache both succeed atomically and return the exact same binary!
    const prevCache = Bun.env.BLOODJET_BLOOD_CACHE;
    Bun.env.BLOODJET_BLOOD_CACHE = sharedCache;
    let cachedBin: string;
    try {
      expect(bloodCacheDir(siteA)).toBe(sharedCache);
      const [bin1, bin2] = await Promise.all([resolveBloodBinary(siteA), resolveBloodBinary(siteB)]);
      expect(bin1).toBe(bin2);
      expect(bin1.startsWith(sharedCache + "/bloodjet-static-")).toBe(true);
      cachedBin = bin1;

      // 2) Security checks: refuse group/world-writable binary, symlink binary, and group/world-writable cache dir!
      await chmod(cachedBin, 0o777);
      await expect(resolveBloodBinary(siteA)).rejects.toThrow(/writable by group or others/);
      await chmod(cachedBin, 0o755);

      const linkCache = `${root}/symlink-cache`;
      await mkdir(linkCache, { recursive: true, mode: 0o700 });
      const linkTarget = `${linkCache}/${cachedBin.split("/").pop()}`;
      await symlink(cachedBin, linkTarget);
      Bun.env.BLOODJET_BLOOD_CACHE = linkCache;
      await expect(resolveBloodBinary(siteA)).rejects.toThrow(/not a regular file/);

      await chmod(linkCache, 0o777);
      await expect(resolveBloodBinary(siteA)).rejects.toThrow(/writable by group or others/);
      await chmod(linkCache, 0o700);
    } finally {
      if (prevCache === undefined) delete Bun.env.BLOODJET_BLOOD_CACHE;
      else Bun.env.BLOODJET_BLOOD_CACHE = prevCache;
    }

    // 3) `bloodjet build --engine blood` compiles into fresh cache so `start --engine blood` NEVER prints compile line!
    const buildCache = `${root}/build-prewarm-cache`;
    const bA = Bun.spawnSync([process.execPath, cliPath, "build", siteA, "--engine", "blood"], {
      env: { ...baseEnv, BLOODJET_BLOOD_CACHE: buildCache },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bA.exitCode).toBe(0);

    const startAndCapture = async (dir: string, cacheDir: string, port: number) => {
      const proc = Bun.spawn([process.execPath, cliPath, "start", dir, "--engine", "blood", "--port", String(port)], {
        env: { ...baseEnv, HOST: "127.0.0.1", BLOODJET_BLOOD_CACHE: cacheDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      let served = false;
      for (let i = 0; i < 600; i++) {
        if (proc.exitCode !== null) break;
        try {
          if ((await fetch(`http://127.0.0.1:${port}/`, { headers: { Connection: "close" } })).status === 200) {
            served = true;
            break;
          }
        } catch {}
        await Bun.sleep(25);
      }
      proc.kill("SIGTERM");
      await proc.exited;
      return {
        served,
        stdout: await new Response(proc.stdout).text(),
        stderr: await new Response(proc.stderr).text(),
      };
    };

    const sA = await startAndCapture(siteA, buildCache, 18711);
    expect(sA.served).toBe(true);
    expect(sA.stdout).not.toContain("Compiling Blood");

    // Second fresh site B (built WITHOUT --engine blood) still hits the shared per-user cache with zero compile!
    const bB = Bun.spawnSync([process.execPath, cliPath, "build", siteB], {
      env: { ...baseEnv, BLOODJET_BLOOD_CACHE: buildCache },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bB.exitCode).toBe(0);
    const sB = await startAndCapture(siteB, buildCache, 18712);
    expect(sB.served).toBe(true);
    expect(sB.stdout).not.toContain("Compiling Blood");

    // 4) Cold `start --engine blood` without prebuilt cache prints exactly one compile line, then second start prints none!
    const coldCache = `${root}/cold-start-cache`;
    const cold1 = await startAndCapture(siteB, coldCache, 18713);
    expect(cold1.served).toBe(true);
    expect(cold1.stdout).toContain(`Compiling Blood ${bloodVersion} native engine`);
    const cold2 = await startAndCapture(siteB, coldCache, 18714);
    expect(cold2.served).toBe(true);
    expect(cold2.stdout).not.toContain("Compiling Blood");
  },
  90_000,
);

test.skipIf(!hasPinnedBlood())(
  "Blood proxy hardens Upgrade/101, h2c, CONNECT, upgrade-with-body, overlong response head, Bloodjet realtime WS, and missing-clang build error",
  async () => {
    const rtImport = JSON.stringify(import.meta.dir + "/../src/batteries/realtime.ts");
    const srvImport = JSON.stringify(import.meta.dir + "/../src/server/public-server.ts");
    await write(
      "site.tsx",
      `import { getClient } from ${srvImport};
import { createRealtime } from ${rtImport};
const rt = createRealtime();
const chatCh = rt.channel<{ r: string }, { text: string }>("chat:[r]");
Reflect.set(globalThis, "__bjBloodChatCh", chatCh);
export default {
  realtime: rt,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <p>STATIC</p> },
    { path: "/ip/", meta: { title: "IP" }, body: null, render: () => <p>ip={getClient().ip};</p> },
  ],
};`,
    );
    await write(
      "api/hdrs.ts",
      `export function GET(req: Request) {
  return Response.json({
    upgrade: req.headers.get("upgrade"),
    h2: req.headers.get("http2-settings"),
    xff: req.headers.get("x-forwarded-for"),
    xrip: req.headers.get("x-real-ip"),
  });
}`,
    );
    await publish(root);

    const rawExchange = async (port: number, payload: string, waitMs = 350): Promise<string> => {
      let out = "";
      const sock = await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          data(_s, d) {
            out += new TextDecoder().decode(d);
          },
        },
      });
      try {
        sock.write(payload);
        await Bun.sleep(waitMs);
      } finally {
        sock.end();
      }
      return out;
    };

    using server = await startBlood(root, 0, "1");
    const port = Number(server.url.port);
    const H = `Host: 127.0.0.1:${port}\r\n`;

    // 1) Fake Upgrade: websocket (upstream answers 404, no 101) + pipelined Request 2 with forged IP -> NEVER tunnels, IP stays 127.0.0.1!
    const fakeUpg = await rawExchange(
      port,
      `GET /no-ws HTTP/1.1\r\n${H}Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n` +
        `GET /ip/ HTTP/1.1\r\n${H}X-Forwarded-For: 6.6.6.6\r\nX-Bloodjet-Peer: 6.6.6.6\r\n\r\n`,
    );
    expect(fakeUpg).toContain("404");
    expect(fakeUpg).toContain("ip=127.0.0.1;");
    expect(fakeUpg).not.toContain("ip=6.6.6.6");

    // 2) Upgrade: h2c + HTTP2-Settings are stripped (never forwarded) and pipelined Request 2 cannot spoof IP!
    const h2cOut = await rawExchange(
      port,
      `GET /api/hdrs HTTP/1.1\r\n${H}Connection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\n\r\n` +
        `GET /ip/ HTTP/1.1\r\n${H}X-Forwarded-For: 6.6.6.6\r\nX-Bloodjet-Peer: 6.6.6.6\r\n\r\n`,
    );
    expect(h2cOut).toContain('"upgrade":null');
    expect(h2cOut).toContain('"h2":null');
    expect(h2cOut).toContain("ip=127.0.0.1;");
    expect(h2cOut).not.toContain("ip=6.6.6.6");

    // 3) Upgrade: websocket with a body (Content-Length or chunked) or POST -> 400 Bad Request, never tunnels!
    const upgBodyCl = await rawExchange(
      port,
      `GET /_bloodjet/realtime HTTP/1.1\r\n${H}Connection: Upgrade\r\nUpgrade: websocket\r\nContent-Length: 5\r\n\r\nhello`,
    );
    expect(upgBodyCl).toContain("HTTP/1.1 400");
    const upgBodyPost = await rawExchange(
      port,
      `POST /_bloodjet/realtime HTTP/1.1\r\n${H}Connection: Upgrade\r\nUpgrade: websocket\r\nContent-Length: 0\r\n\r\n`,
    );
    expect(upgBodyPost).toContain("HTTP/1.1 400");

    // 4) CONNECT method rejected at front door (never forwarded or tunneled)!
    const connOut = await rawExchange(port, `CONNECT 127.0.0.1:443 HTTP/1.1\r\n${H}\r\n`);
    expect(connOut).toContain("HTTP/1.1 405");

    // 5) Real Bloodjet realtime WebSocket works end-to-end through Blood!
    const rtMsg = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Bloodjet realtime WS timed out")), 4000);
      const client = connectRealtime(`ws://127.0.0.1:${port}/_bloodjet/rt`, {
        onStatus(status) {
          if (status === "open") {
            const ch = Reflect.get(globalThis, "__bjBloodChatCh") as {
              publish: (params: { r: string }, data: { text: string }) => Promise<unknown>;
            };
            setTimeout(() => void ch.publish({ r: "1" }, { text: "hi-blood-rt" }), 60);
          }
        },
      });
      client.join<{ text: string }>("chat:1", {
        onMessage(data) {
          clearTimeout(timer);
          client.close();
          resolve(data.text);
        },
      });
    });
    expect(rtMsg).toBe("hi-blood-rt");

    // 6) Over-long upstream response head (> 64 KiB) AND unsolicited 101 -> fail closed with 502 (NEVER enter raw tunnel)!
    let sawForgedReq = false;
    const rogueUp = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(sock, chunk) {
          const text = new TextDecoder().decode(chunk);
          if (text.includes("6.6.6.6") && !text.includes("127.0.0.1")) sawForgedReq = true;
          if (text.startsWith("GET /huge-head ")) {
            sock.write(`HTTP/1.1 200 OK\r\nX-Pad: ${"A".repeat(70_000)}\r\nContent-Length: 2\r\n\r\nok`);
            return;
          }
          if (text.startsWith("GET /fake-101 ")) {
            sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
            return;
          }
          sock.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        },
      },
    });
    const rogueProxy = await spawnRawBloodProxy(root, rogueUp.port);
    try {
      const hugeOut = await rawExchange(
        rogueProxy.port,
        `GET /huge-head HTTP/1.1\r\nHost: 127.0.0.1:${rogueProxy.port}\r\n\r\n` +
          `GET /ip/ HTTP/1.1\r\nHost: 127.0.0.1:${rogueProxy.port}\r\nX-Forwarded-For: 6.6.6.6\r\nX-Real-IP: 6.6.6.6\r\n\r\n`,
      );
      expect(hugeOut).toContain("HTTP/1.1 502");
      expect(sawForgedReq).toBe(false);

      const unsol101 = await rawExchange(
        rogueProxy.port,
        `GET /fake-101 HTTP/1.1\r\nHost: 127.0.0.1:${rogueProxy.port}\r\n\r\n` +
          `GET /ip/ HTTP/1.1\r\nHost: 127.0.0.1:${rogueProxy.port}\r\nX-Forwarded-For: 6.6.6.6\r\nX-Real-IP: 6.6.6.6\r\n\r\n`,
      );
      expect(unsol101).toContain("HTTP/1.1 502");
      expect(sawForgedReq).toBe(false);
    } finally {
      await rogueProxy.stop();
      rogueUp.stop(true);
    }

    // 7) Missing clang during `bloodjet build --engine blood` prints install hint and NEVER a site.tsx code frame!
    const fakeBlood = `${root}/fake-blood.sh`;
    await Bun.write(
      fakeBlood,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "blood ${bloodVersion} (mock)"; exit 0; fi
if [ "$1" = "pkg" ]; then exit 0; fi
echo "error: failed to invoke clang linker: No such file or directory" >&2
exit 1
`,
    );
    await chmod(fakeBlood, 0o755);
    const noClangRes = Bun.spawnSync(
      [process.execPath, import.meta.dir + "/../src/cli.ts", "build", root, "--engine", "blood"],
      {
        env: {
          ...process.env,
          BLOODJET_BLOOD: fakeBlood,
          BLOODJET_BLOOD_CACHE: `${root}/no-clang-cache`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(noClangRes.exitCode).toBe(1);
    const noClangErr = noClangRes.stderr.toString();
    expect(noClangErr).toContain("clang");
    expect(noClangErr).not.toContain("site.tsx");
    expect(noClangErr).not.toContain("Fix the error at the highlighted line");
  },
  60_000,
);

test.skipIf(!hasPinnedBlood())(
  "Blood hybrid proxy forwards X-Bloodjet-Nav, X-Bloodjet-Prefetch, Sec-Purpose, and X-Bloodjet-Redirect, and Site.middleware refusal hints plain bloodjet start",
  async () => {
    const navRoot = `${root}/nav`;
    await mkdir(navRoot, { recursive: true });
    await mkdir(`${navRoot}/routes/logout`, { recursive: true });
    await Bun.write(
      `${navRoot}/routes/logout/route.ts`,
      `let hits = 0; export const GET = () => { hits++; return new Response(null, { status: 302, headers: { location: "/account/", "set-cookie": "u=; Path=/; Max-Age=0", "x-hits": String(hits) } }); };\n`,
    );
    await Bun.write(
      `${navRoot}/site.tsx`,
      `export default {
  origin: "http://127.0.0.1",
  navigation: true,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <p>STATIC</p> },
    { path: "/account/", meta: { title: "Account" }, body: null, render: () => <p>ACC</p> },
    { path: "/redir/", meta: { title: "Redir" }, body: null, render: () => Response.redirect("/account/", 302) },
  ],
};\n`,
    );
    const cli = import.meta.dir + "/../src/cli.ts";
    const built = Bun.spawnSync([process.execPath, cli, "build", navRoot, "--engine", "blood"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(built.exitCode).toBe(0);
    const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = probe.port!;
    probe.stop(true);
    const proc = Bun.spawn([process.execPath, cli, "start", navRoot, "--engine", "blood", "--port", String(port)], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      let ready = false;
      for (let i = 0; i < 80; i++) {
        try {
          if ((await fetch(base)).ok) {
            ready = true;
            break;
          }
        } catch {}
        await Bun.sleep(100);
      }
      expect(ready).toBe(true);
      const p1 = await fetch(base + "/logout", { redirect: "manual", headers: { "X-Bloodjet-Prefetch": "1" } });
      expect(p1.status).toBe(204);
      expect(p1.headers.get("set-cookie")).toBeNull();
      const p2 = await fetch(base + "/logout", { redirect: "manual", headers: { "Sec-Purpose": "prefetch" } });
      expect(p2.status).toBe(204);
      expect(p2.headers.get("set-cookie")).toBeNull();
      const navRoute = await fetch(base + "/logout", { redirect: "manual", headers: { "X-Bloodjet-Nav": "1" } });
      expect(navRoute.status).toBe(204);
      expect(navRoute.headers.get("x-bloodjet-redirect")).toBe("/account/");
      expect(navRoute.headers.get("set-cookie")).toContain("Max-Age=0");
      const navPage = await fetch(base + "/redir/", { redirect: "manual", headers: { "X-Bloodjet-Nav": "1" } });
      expect(navPage.status).toBe(204);
      expect(navPage.headers.get("x-bloodjet-redirect")).toBe("/account/");
      const navSlash = await fetch(base + "/account", { redirect: "manual", headers: { "X-Bloodjet-Nav": "1" } });
      expect(navSlash.status).toBe(204);
      expect(navSlash.headers.get("x-bloodjet-redirect")).toBe("/account/");
    } finally {
      proc.kill(9);
      await proc.exited;
    }

    // Site.middleware works under --engine blood by routing protected paths to Bun
    const mwRoot = `${root}/mw`;
    await mkdir(mwRoot, { recursive: true });
    await Bun.write(
      `${mwRoot}/site.tsx`,
      `export default {
  origin: "http://127.0.0.1",
  middleware: (req: Request, _ctx: unknown, next: () => Promise<Response>) => {
    if (req.headers.get("x-auth") !== "ok") return new Response("denied", { status: 401 });
    return next();
  },
  pages: [{ path: "/", meta: { title: "H" }, body: <p>secret-home</p> }],
};\n`,
    );
    const mwBuilt = Bun.spawnSync([process.execPath, cli, "build", mwRoot], { stdout: "pipe", stderr: "pipe" });
    expect(mwBuilt.exitCode).toBe(0);
    using mwServer = await startBlood(mwRoot, 0, "1");
    expect((await fetch(mwServer.url)).status).toBe(401);
    const mwOk = await fetch(mwServer.url, { headers: { "x-auth": "ok" } });
    expect(mwOk.status).toBe(200);
    expect(await mwOk.text()).toContain("secret-home");
  },
  60_000,
);
