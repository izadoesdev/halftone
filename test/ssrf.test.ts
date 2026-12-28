import { skipIfNoSymlinks } from "./_platform";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Resolver } from "node:dns/promises";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchPublicUrl, isPrivateIp, matchesRemotePattern, safeLocalPath, SsrfError } from "../src/core/ssrf";
import { loadSafeImage } from "../src/images/safe-image";

/** Minimal real RFC 1035 UDP DNS server that answers A records dynamically per query. */
async function startLocalDns(answerForQuery: (queryNum: number, name: string) => string) {
  let queries = 0;
  const sock = await Bun.udpSocket({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, buf, port, addr) {
        queries++;
        // Parse QNAME (RFC 1035 labels starting at offset 12)
        let off = 12;
        const labels: string[] = [];
        while (off < buf.length && buf[off] !== 0) {
          const len = buf[off++]!;
          labels.push(buf.subarray(off, off + len).toString("ascii"));
          off += len;
        }
        const qEnd = off + 5; // null label + QTYPE(2) + QCLASS(2)
        const name = labels.join(".");
        const ip = answerForQuery(queries, name);
        const octets = ip.split(".").map(Number);

        // Build DNS response: standard response, 1 question, 1 A answer with TTL=0
        const resp = Buffer.alloc(qEnd + 16);
        buf.copy(resp, 0, 0, qEnd);
        resp[2] = 0x81; // QR=1, RD=1
        resp[3] = 0x80; // RA=1, RCODE=0
        resp.writeUInt16BE(1, 4); // QDCOUNT
        resp.writeUInt16BE(1, 6); // ANCOUNT
        resp.writeUInt16BE(0, 8); // NSCOUNT
        resp.writeUInt16BE(0, 10); // ARCOUNT
        // Answer RR: pointer to offset 12, TYPE=A(1), CLASS=IN(1), TTL=0, RDLENGTH=4, RDATA=ip
        resp.writeUInt16BE(0xc00c, qEnd);
        resp.writeUInt16BE(1, qEnd + 2);
        resp.writeUInt16BE(1, qEnd + 4);
        resp.writeUInt32BE(0, qEnd + 6);
        resp.writeUInt16BE(4, qEnd + 10);
        resp[qEnd + 12] = octets[0]!;
        resp[qEnd + 13] = octets[1]!;
        resp[qEnd + 14] = octets[2]!;
        resp[qEnd + 15] = octets[3]!;
        socket.send(resp, port, addr);
      },
    },
  });
  return {
    port: sock.port,
    get queries() {
      return queries;
    },
    reset() {
      queries = 0;
    },
    close() {
      sock.close();
    },
  };
}

// Minimal valid 1x1 PNG
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("shared/ssrf: real local UDP DNS rebinding proof", () => {
  let secretServer: ReturnType<typeof Bun.serve>;
  let secretHits = 0;

  beforeAll(() => {
    secretServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/secret") {
          secretHits++;
          return new Response("TOP-SECRET-IMDS-TOKEN", { status: 200 });
        }
        if (p === "/redir-private") {
          return new Response(null, {
            status: 302,
            headers: { Location: `http://127.0.0.1:${secretServer.port}/secret` },
          });
        }
        if (p === "/redir-loop") {
          return new Response(null, { status: 302, headers: { Location: "/redir-loop" } });
        }
        if (p === "/huge-stream") {
          return new Response(
            new ReadableStream({
              start(ctrl) {
                for (let i = 0; i < 64; i++) ctrl.enqueue(new Uint8Array(1024));
                ctrl.close();
              },
            }),
          );
        }
        if (p === "/slow") {
          return new Promise((r) => setTimeout(() => r(new Response("late")), 1500));
        }
        return new Response(PNG_1X1, { headers: { "Content-Type": "image/png" } });
      },
    });
  });

  afterAll(() => {
    secretServer.stop(true);
  });

  test("proves naive two-step lookup is vulnerable to DNS rebinding while fetchPublicUrl pins the first IP", async () => {
    // Rebinding DNS server: query #1 returns public non-private IP (93.184.216.34), query #2 returns 127.0.0.1
    const dns = await startLocalDns((n) => (n === 1 ? "93.184.216.34" : "127.0.0.1"));
    try {
      const resolver = new Resolver();
      resolver.setServers([`127.0.0.1:${dns.port}`]);

      // 1. Naive check-then-fetch: query #1 passes isPrivateIp, query #2 hits local 127.0.0.1 secret server
      secretHits = 0;
      const firstIps = await resolver.resolve4("rebind.example");
      expect(firstIps).toEqual(["93.184.216.34"]);
      expect(isPrivateIp(firstIps[0]!)).toBe(false);

      const secondIps = await resolver.resolve4("rebind.example");
      expect(secondIps).toEqual(["127.0.0.1"]);
      const leaked = await fetch(`http://${secondIps[0]}:${secretServer.port}/secret`);
      expect(leaked.status).toBe(200);
      expect(await leaked.text()).toBe("TOP-SECRET-IMDS-TOKEN");
      expect(dns.queries).toBe(2);
      expect(secretHits).toBe(1);

      // 2. fetchPublicUrl against the EXACT SAME rebinding UDP DNS server:
      // Makes ONLY 1 UDP DNS query, pins the TCP socket to 93.184.216.34, never re-queries DNS,
      // and ZERO requests reach 127.0.0.1:secretPort!
      dns.reset();
      secretHits = 0;
      const realUdpLookup = async (hostname: string) =>
        (await resolver.resolve4(hostname)).map((address) => ({ address, family: 4 }));

      let caught: unknown;
      try {
        await fetchPublicUrl(new URL(`http://rebind.example:${secretServer.port}/secret`), {
          remotePatterns: [{ protocol: "http", hostname: "rebind.example", port: "*" }],
          timeoutMs: 400,
          lookup: realUdpLookup,
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(SsrfError);
      expect(dns.queries).toBe(1); // Single DNS resolution — no second lookup for socket connect
      expect(secretHits).toBe(0); // Local secret server was NEVER contacted!
    } finally {
      dns.close();
    }
  });

  test("immediately rejects a real UDP DNS response resolving to 127.0.0.1 with 403", async () => {
    const dns = await startLocalDns(() => "127.0.0.1");
    try {
      const resolver = new Resolver();
      resolver.setServers([`127.0.0.1:${dns.port}`]);
      secretHits = 0;
      let caught: unknown;
      try {
        await fetchPublicUrl(new URL(`http://evil.example:${secretServer.port}/secret`), {
          remotePatterns: [{ protocol: "http", hostname: "evil.example", port: "*" }],
          lookup: async (h) => (await resolver.resolve4(h)).map((address) => ({ address, family: 4 })),
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(SsrfError);
      expect((caught as SsrfError).status).toBe(403);
      expect(dns.queries).toBe(1);
      expect(secretHits).toBe(0);
    } finally {
      dns.close();
    }
  });

  test("blocks redirect to private IP, redirect loops, chunked body overflow, and slow upstream", async () => {
    const allow = [{ protocol: "http" as const, hostname: "public.example", port: "*" }];
    const localFetch = (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      u.hostname = "127.0.0.1";
      return fetch(u.toString(), init);
    };
    const pubLookup = async () => [{ address: "93.184.216.34", family: 4 }];

    // Redirect to 127.0.0.1 -> 403
    secretHits = 0;
    await expect(
      fetchPublicUrl(new URL(`http://public.example:${secretServer.port}/redir-private`), {
        remotePatterns: allow,
        lookup: pubLookup,
        fetch: localFetch,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(secretHits).toBe(0);

    // Redirect loop -> 403
    await expect(
      fetchPublicUrl(new URL(`http://public.example:${secretServer.port}/redir-loop`), {
        remotePatterns: allow,
        maxRedirects: 2,
        lookup: pubLookup,
        fetch: localFetch,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Chunked stream exceeding maxBytes -> 413
    await expect(
      fetchPublicUrl(new URL(`http://public.example:${secretServer.port}/huge-stream`), {
        remotePatterns: allow,
        maxBytes: 4096,
        lookup: pubLookup,
        fetch: localFetch,
      }),
    ).rejects.toMatchObject({ status: 413 });

    // Slow upstream -> timeout
    await expect(
      fetchPublicUrl(new URL(`http://public.example:${secretServer.port}/slow`), {
        remotePatterns: allow,
        timeoutMs: 120,
        lookup: pubLookup,
        fetch: localFetch,
      }),
    ).rejects.toBeInstanceOf(SsrfError);
  });
});

describe("shared/ssrf: IP ranges, remotePatterns, local confinement & raster bombs", () => {
  test("isPrivateIp blocks all private/reserved/NAT64/6to4/IPv4-mapped ranges and allows public IPs", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "240.0.0.1",
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "::1",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "64:ff9b::127.0.0.1",
      "64:ff9b::169.254.169.254",
      "2002:7f00:0001::",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "ff02::1",
      "not-an-ip",
      "",
    ]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
    for (const ip of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"]) {
      expect(isPrivateIp(ip)).toBe(false);
    }
  });

  test("matchesRemotePattern enforces protocol, host wildcards, ports, credentials, and path traversal", () => {
    expect(matchesRemotePattern(new URL("https://cdn.example.com/a/b.png"), [{ hostname: "*.example.com" }])).toBe(
      true,
    );
    expect(matchesRemotePattern(new URL("http://cdn.example.com/a.png"), [{ hostname: "*.example.com" }])).toBe(false);
    expect(matchesRemotePattern(new URL("https://user:pass@cdn.example.com/a.png"), [{ hostname: "*" }])).toBe(false);
    expect(
      matchesRemotePattern(new URL("https://cdn.example.com/img/%2e%2e/secret"), [
        { hostname: "*", pathname: "/img/**" },
      ]),
    ).toBe(false);
  });

  test("safeLocalPath and loadSafeImage block traversal, dotfiles, symlinks, SVG, and >4096px bombs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-ssrf-"));
    const outside = mkdtempSync(join(tmpdir(), "bj-ssrf-out-"));
    try {
      writeFileSync(join(dir, "ok.png"), PNG_1X1);
      writeFileSync(join(dir, "bad.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
      writeFileSync(join(dir, ".env"), "SECRET=1");
      writeFileSync(join(outside, "leak.png"), PNG_1X1);
      const canSymlink = !skipIfNoSymlinks("ssrf file symlink");
      if (canSymlink) symlinkSync(join(outside, "leak.png"), join(dir, "escape.png"));

      // Crafted 5000x5000 PNG IHDR header (decompression bomb)
      const bomb = Buffer.from(PNG_1X1);
      bomb.writeUInt32BE(5000, 16);
      bomb.writeUInt32BE(5000, 20);
      writeFileSync(join(dir, "bomb.png"), bomb);

      expect(safeLocalPath("./ok.png", dir)).toContain("ok.png");
      expect(() => safeLocalPath("../outside", dir)).toThrow(SsrfError);
      expect(() => safeLocalPath("/.env", dir)).toThrow(SsrfError);
      expect(() => safeLocalPath("./escape.png", dir)).toThrow(SsrfError);
      expect(() => safeLocalPath("./missing.png", dir)).toThrow(SsrfError);

      const loaded = await loadSafeImage("./ok.png", { root: dir });
      expect(loaded.byteLength).toBe(PNG_1X1.byteLength);
      await expect(loadSafeImage("./bad.svg", { root: dir })).rejects.toMatchObject({ status: 415 });
      await expect(loadSafeImage("./bomb.png", { root: dir })).rejects.toMatchObject({ status: 413 });
      await expect(loadSafeImage("file:///etc/passwd", { root: dir })).rejects.toMatchObject({ status: 403 });
      await expect(loadSafeImage("https://metadata.goog/computeMetadata/v1/", { root: dir })).rejects.toMatchObject({
        status: 403,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
