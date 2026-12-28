import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { publish } from "../src/build/build";
import { blurPlaceholder, encodeImage, probeImage } from "../src/images/optimize";
import { createImageRoute, signImageUrl, verifyImageSignature } from "../src/images/route";
import { start } from "../src/server/serve";
import { fetchPublicUrl, isPrivateIp, matchesRemotePattern, validateRemoteUrl } from "../src/core/ssrf";

const SECRET = "super-secret-image-signing-key-32bytes!";
const OTHER_SECRET = "completely-different-signing-key-32bytes!";
const dirs: string[] = [];

async function tmpDir(prefix = "bj-img-"): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function makePhoto(w = 640, h = 480, r = 210, g = 60, b = 90): Promise<Uint8Array<ArrayBuffer>> {
  const buf = await sharp({ create: { width: w, height: h, channels: 4, background: { r, g, b, alpha: 1 } } })
    .png()
    .toBuffer();
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
  out.set(buf);
  return out;
}

describe("Shared SSRF guard (src/shared/ssrf.ts)", () => {
  test("blocks private, loopback, metadata, CGNAT, obfuscated IPv4, IPv6, tunneling, and malformed IPs", () => {
    const blocked = [
      "",
      "not-an-ip",
      "127.0.0.1:80",
      "127.0.0.1",
      "127.255.255.254",
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "192.168.1.100",
      "169.254.169.254",
      "169.254.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "192.0.2.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "0x7f000001",
      "2130706433",
      "0177.0.0.1",
      "127.1",
      "::1",
      "[::1]",
      "::",
      "fe80::1",
      "fe80::1%en0",
      "fc00::1",
      "fd12:3456:789a::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "[::ffff:127.0.0.1]",
      "::ffff:169.254.169.254",
      "[::ffff:a9fe:a9fe]",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:0:127.0.0.1",
      "2002:7f00:0001::1",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::1",
      "2001:0000::1",
      "2001:db8::1",
      "100::1",
    ];
    for (const ip of blocked) expect(isPrivateIp(ip)).toBe(true);

    const allowed = [
      "93.184.216.34",
      "1.1.1.1",
      "8.8.8.8",
      "172.15.255.255",
      "172.32.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "2606:2800:220:1:248:1893:25c8:1946",
      "::ffff:93.184.216.34",
    ];
    for (const ip of allowed) expect(isPrivateIp(ip)).toBe(false);
  });

  test("enforces HTTPS by default, exact/wildcard hosts, ports, pathname traversal, and search", () => {
    const pats = [
      { hostname: "cdn.example.com", pathname: "/images/**", search: "" },
      { hostname: "*.assets.example.org" },
      { hostname: "**.multi.example.net" },
      { protocol: "http" as const, hostname: "legacy.example.net", port: "8080" },
    ];
    expect(matchesRemotePattern(new URL("https://cdn.example.com/images/a/b.png"), pats)).toBe(true);
    expect(matchesRemotePattern(new URL("https://cdn.example.com/images/a.png?x=1"), pats)).toBe(false);
    expect(matchesRemotePattern(new URL("http://cdn.example.com/images/a.png"), pats)).toBe(false);
    expect(matchesRemotePattern(new URL("https://cdn.example.com/images/%2e%2e/secret.png"), pats)).toBe(false);
    expect(matchesRemotePattern(new URL("https://cdn.example.com:8443/images/a.png"), pats)).toBe(false);
    expect(matchesRemotePattern(new URL("https://user:pass@cdn.example.com/images/a.png"), pats)).toBe(false);
    expect(matchesRemotePattern(new URL("https://img.assets.example.org/p.jpg"), pats)).toBe(true);
    expect(matchesRemotePattern(new URL("https://assets.example.org/p.jpg"), pats)).toBe(false);
    expect(matchesRemotePattern(new URL("https://a.b.multi.example.net/p.jpg"), pats)).toBe(true);
    expect(matchesRemotePattern(new URL("http://legacy.example.net:8080/x.png"), pats)).toBe(true);
    expect(matchesRemotePattern(new URL("http://legacy.example.net/x.png"), pats)).toBe(false);
  });

  test("returns all validated addresses and stays within shared deadline when first address fails", async () => {
    const records = await validateRemoteUrl(new URL("https://cdn.example.com/a.png"), {
      remotePatterns: [{ hostname: "cdn.example.com" }],
      lookup: async () => [
        { address: "2606:4700::1", family: 6 },
        { address: "1.1.1.1", family: 4 },
      ],
    });
    expect(records).toHaveLength(2);

    const t0 = performance.now();
    await expect(
      fetchPublicUrl(new URL("http://cdn.example.com:65432/a.png"), {
        remotePatterns: [{ protocol: "http", hostname: "cdn.example.com", port: "65432" }],
        timeoutMs: 600,
        lookup: async () => [
          { address: "2606:4700::1", family: 6 },
          { address: "1.1.1.1", family: 4 },
        ],
      }),
    ).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});

describe("HMAC signing", () => {
  test("signs and verifies URLs in constant time and rejects any tampering", () => {
    const signed = signImageUrl({ src: "https://cdn.example.com/hero.png", w: 640, q: 75, fmt: "webp" }, SECRET);
    expect(signed).toStartWith("/_bloodjet/image?");
    expect(verifyImageSignature(signed, SECRET)).toBe(true);
    expect(verifyImageSignature(signed.replace("w=640", "w=641"), SECRET)).toBe(false);
    expect(verifyImageSignature(signed.replace("hero.png", "evil.png"), SECRET)).toBe(false);
    expect(verifyImageSignature(signed, OTHER_SECRET)).toBe(false);
  });
});

describe("Bun.Image encoding, EXIF/P3, animation, and placeholders", () => {
  test("encodes WebP, auto-orients EXIF 6, detects animated GIF/WebP, strips EXIF/GPS, and builds tiny WebP LQIP", async () => {
    const photo = await makePhoto(640, 480);
    const webp = await encodeImage(photo, { width: 320, format: "webp", quality: 75 });
    expect(webp).not.toBeNull();
    expect(probeImage(webp!)).toEqual({ format: "webp", width: 320, height: 240, animated: false });

    const lqip = await blurPlaceholder(photo);
    expect(lqip).toStartWith("data:image/webp;base64,");
    expect(lqip!.length).toBeLessThan(300);

    const rotated = new Uint8Array(
      await sharp({ create: { width: 80, height: 40, channels: 3, background: "blue" } })
        .withMetadata({ orientation: 6 })
        .jpeg()
        .toBuffer(),
    );
    expect(probeImage(rotated)).toEqual({ format: "jpeg", width: 40, height: 80, animated: false });

    const frames = Buffer.concat([Buffer.alloc(16 * 12 * 3, 255), Buffer.alloc(16 * 12 * 3, 0)]);
    const animGif = new Uint8Array(
      await sharp(frames, { raw: { width: 16, height: 24, channels: 3, pageHeight: 12 } })
        .gif()
        .toBuffer(),
    );
    expect(probeImage(animGif)).toEqual({ format: "gif", width: 16, height: 12, animated: true });

    const animWebp = new Uint8Array(
      await sharp(frames, { raw: { width: 16, height: 24, channels: 3, pageHeight: 12 } })
        .webp()
        .toBuffer(),
    );
    expect(probeImage(animWebp)).toEqual({ format: "webp", width: 16, height: 12, animated: true });

    const withExif = new Uint8Array(
      await sharp({ create: { width: 80, height: 60, channels: 3, background: { r: 200, g: 50, b: 50 } } })
        .withExif({ IFD0: { Make: "SecretCam", Software: "GPS-37.7749N-122.4194W" } })
        .jpeg({ quality: 90 })
        .toBuffer(),
    );
    const cleaned = await encodeImage(withExif, { width: 64, format: "webp", quality: 75 });
    expect(Buffer.from(cleaned!).includes("SecretCam")).toBe(false);
    expect((await sharp(cleaned!).metadata()).exif).toBeUndefined();
  });
});

describe("createImageRoute() hardening, gallery queue, disconnect drop, overload fallback, and resilient cache", () => {
  test("blocks private IPs, redirects, and DNS rebinding (pinned IP never resolves twice)", async () => {
    let localServerHit = false;
    using trapServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        localServerHit = true;
        return new Response("SECRET", { status: 200 });
      },
    });

    let upstreamHit = false;
    const mockFetch = async (input: string | URL | Request) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.endsWith("/redir-meta"))
        return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/" } });
      if (u.endsWith("/redir-loopback")) {
        return new Response(null, { status: 301, headers: { Location: `http://127.0.0.1:${trapServer.port}/secret` } });
      }
      if (u.endsWith("/redir-evil"))
        return new Response(null, { status: 307, headers: { Location: "https://evil.example.org/p.png" } });
      if (u.endsWith("/redir-chain"))
        return new Response(null, { status: 302, headers: { Location: "https://cdn.example.com/redir-chain" } });
      upstreamHit = true;
      return new Response("nope", { status: 200 });
    };

    const handler = createImageRoute({
      remotePatterns: [
        { protocol: "https", hostname: "*" },
        { protocol: "http", hostname: "*", port: "*" },
      ],
      widths: [320],
      fetch: mockFetch,
    });

    const targets = [
      `http://127.0.0.1:${trapServer.port}/secret.png`,
      "https://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/internal.png",
      "https://[::1]/local.png",
      "https://[::ffff:169.254.169.254]/meta.png",
      "http://0x7f000001/hex.png",
      "http://localhost/local.png",
      "http://db.internal/x.png",
      "https://cdn.example.com/redir-meta",
      "https://cdn.example.com/redir-loopback",
      "https://cdn.example.com/redir-chain",
    ];
    for (const t of targets) {
      const res = await handler(new Request(`https://app.example/_bloodjet/image?src=${encodeURIComponent(t)}&w=320`));
      expect(res.status).toBe(403);
    }
    expect(upstreamHit).toBe(false);
    expect(localServerHit).toBe(false);

    const strict = createImageRoute({
      remotePatterns: [{ hostname: "cdn.example.com" }],
      widths: [320],
      fetch: mockFetch,
    });
    expect(
      (
        await strict(
          new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fredir-evil&w=320"),
        )
      ).status,
    ).toBe(403);

    let lookupCalls = 0;
    const rebindHandler = createImageRoute({
      remotePatterns: [{ protocol: "http", hostname: "rebind.example.com", port: String(trapServer.port) }],
      widths: [320],
      timeoutMs: 350,
      lookup: async () => {
        lookupCalls++;
        return lookupCalls === 1 ? [{ address: "1.1.1.1", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];
      },
    });
    const res = await rebindHandler(
      new Request(
        `https://app.example/_bloodjet/image?src=${encodeURIComponent(`http://rebind.example.com:${trapServer.port}/s`)}&w=320`,
      ),
    );
    expect(lookupCalls).toBe(1);
    expect(localServerHit).toBe(false);
    expect([502, 504]).toContain(res.status);
  });

  test("rejects bombs, oversized streams, corrupt files, SVG scripts, and disallowed widths/qualities", async () => {
    const validPng = await makePhoto(200, 200);
    const bomb = new Uint8Array(validPng);
    new DataView(bomb.buffer).setUint32(16, 30000);
    new DataView(bomb.buffer).setUint32(20, 30000);
    const smallPng = await makePhoto(50, 50);
    const corruptPng = new Uint8Array(smallPng.subarray(0, 40));

    const handler = createImageRoute({
      remotePatterns: [{ hostname: "cdn.example.com" }],
      widths: [320],
      qualities: [75],
      maxInputBytes: 16 * 1024,
      maxPixels: 10_000,
      fetch: async (input) => {
        const u = String(input);
        if (u.endsWith("/bomb.png"))
          return new Response(bomb, { status: 200, headers: { "Content-Type": "image/png" } });
        if (u.endsWith("/corrupt.png"))
          return new Response(corruptPng, { status: 200, headers: { "Content-Type": "image/png" } });
        if (u.endsWith("/garbage.png"))
          return new Response(new Uint8Array(16), { status: 200, headers: { "Content-Type": "image/png" } });
        if (u.endsWith("/svg.png"))
          return new Response("<svg><script>alert(1)</script></svg>", {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        if (u.endsWith("/empty.png")) return new Response(new Uint8Array(0), { status: 200 });
        if (u.endsWith("/huge.png")) {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new Uint8Array(10_000));
                c.enqueue(new Uint8Array(10_000));
                c.close();
              },
            }),
            { status: 200 },
          );
        }
        return new Response("nf", { status: 404 });
      },
    });
    const get = (path: string, qs = "w=320") =>
      handler(
        new Request(
          `https://app.example/_bloodjet/image?src=${encodeURIComponent(`https://cdn.example.com${path}`)}&${qs}`,
        ),
      );

    expect((await get("/bomb.png")).status).toBe(413);
    expect((await get("/huge.png")).status).toBe(413);
    expect((await get("/corrupt.png")).status).toBe(422);
    expect((await get("/garbage.png")).status).toBe(415);
    expect((await get("/svg.png")).status).toBe(415);
    expect((await get("/empty.png")).status).toBe(415);
    expect((await get("/bomb.png", "w=333")).status).toBe(400);
    expect((await get("/bomb.png", "w=320&q=73")).status).toBe(400);
  });

  test("serves 200 and warns once when cacheDir is unwritable; cleans leftover .tmp files and avoids startup double-count", async () => {
    const dir = await tmpDir("bj-cache-resilience-");
    const blockingFile = join(dir, "afile");
    await Bun.write(blockingFile, "not-a-directory");
    const photo = await makePhoto(320, 240);

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      const brokenCache = createImageRoute({
        remotePatterns: [{ hostname: "cdn.example.com" }],
        widths: [320],
        cacheDir: join(blockingFile, "nested"),
        fetch: async () => new Response(photo, { status: 200 }),
      });
      const r1 = await brokenCache(
        new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fa.png&w=320"),
      );
      const r2 = await brokenCache(
        new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fb.png&w=320"),
      );
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(warnings.length).toBe(1);
    } finally {
      console.warn = origWarn;
    }

    const cacheDir = join(dir, "disk");
    await Bun.write(join(cacheDir, "old.tmp"), new Uint8Array(500_000));
    await Bun.write(join(cacheDir, "stale.p999999.abc.tmp"), new Uint8Array(500_000));
    const photos = await Promise.all(
      Array.from({ length: 12 }, (_, i) => makePhoto(600, 400, (i * 31) % 256, 80, 120)),
    );
    const bounded = createImageRoute({
      remotePatterns: [{ hostname: "cdn.example.com" }],
      widths: [320],
      cacheDir,
      maxMemoryCacheBytes: 512,
      maxDiskCacheBytes: 2500,
      fetch: async (input) => {
        const idx = Number(/\/p(\d+)\.png/.exec(String(input))?.[1] ?? 0);
        return new Response(photos[idx], { status: 200 });
      },
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        bounded(
          new Request(
            `https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fp${i}.png&w=320&fmt=webp`,
          ),
        ),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const remaining = await readdir(cacheDir);
    expect(remaining.includes("old.tmp")).toBe(false);
    expect(remaining.includes("stale.p999999.abc.tmp")).toBe(false);
    let totalBytes = 0;
    for (const f of remaining) totalBytes += (await stat(join(cacheDir, f))).size;
    expect(totalBytes).toBeLessThanOrEqual(2500);
  });

  test("serves 60-photo gallery with all 200s, drops disconnected waiters, falls back safely (302 for img, 503 for doc/svg), and honors TTL & AVIF <=1200px", async () => {
    const bigPhoto = await makePhoto(1600, 900, 40, 140, 90);
    let fetches = 0;

    // 1. Default gallery settings serve 60 cold photos with 100% 200s
    const galleryRoute = createImageRoute({
      remotePatterns: [{ hostname: "cdn.example.com" }],
      widths: [640, 1600],
      minimumCacheTTL: 1,
      fetch: async () => {
        fetches++;
        await Bun.sleep(10);
        return new Response(bigPhoto, { status: 200 });
      },
    });
    const gallery = await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        galleryRoute(
          new Request(`https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fg${i}.png&w=640`),
        ),
      ),
    );
    expect(gallery.every((r) => r.status === 200)).toBe(true);
    expect(gallery[0]!.headers.get("cache-control")).not.toContain("immutable");

    // ETag + 304 + TTL expiry
    const etag = gallery[0]!.headers.get("etag")!;
    expect(
      (
        await galleryRoute(
          new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fg0.png&w=640", {
            headers: { "If-None-Match": etag },
          }),
        )
      ).status,
    ).toBe(304);
    const before = fetches;
    await Bun.sleep(1100);
    const expired = await galleryRoute(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fg0.png&w=640"),
    );
    expect(expired.headers.get("x-bloodjet-image-cache")).toBe("MISS");
    expect(fetches).toBe(before + 1);

    // 2. Client disconnect drops queued waiter before upstream fetch
    let dropFetches = 0;
    const dropRoute = createImageRoute({
      remotePatterns: [{ hostname: "cdn.example.com" }],
      widths: [640],
      maxConcurrency: 1,
      fetch: async () => {
        dropFetches++;
        await Bun.sleep(80);
        return new Response(bigPhoto, { status: 200 });
      },
    });
    const activeReq = dropRoute(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Factive.png&w=640"),
    );
    const ac = new AbortController();
    const droppedReq = dropRoute(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fdrop.png&w=640", {
        signal: ac.signal,
      }),
    );
    await Bun.sleep(10);
    ac.abort();
    expect((await activeReq).status).toBe(200);
    expect((await droppedReq).status).toBe(499);
    expect(dropFetches).toBe(1);

    // 3. Overload fallback: 302 to validated origin for <img>, 503 + Retry-After for Sec-Fetch-Dest: document and .svg
    const tight = createImageRoute({
      remotePatterns: [{ hostname: "cdn.example.com" }],
      widths: [640],
      maxConcurrency: 1,
      maxQueue: 1,
      fetch: async () => {
        await Bun.sleep(60);
        return new Response(bigPhoto, { status: 200 });
      },
    });
    const p1 = tight(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo1.png&w=640"),
    );
    const p2 = tight(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo2.png&w=640"),
    );
    const pImg = tight(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo3.png&w=640"),
    );
    const pDoc = tight(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo4.png&w=640", {
        headers: { "Sec-Fetch-Dest": "document" },
      }),
    );
    const pSvg = tight(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo5.svg&w=640"),
    );
    const [r1, r2, rImg, rDoc, rSvg] = await Promise.all([p1, p2, pImg, pDoc, pSvg]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(rImg.status).toBe(302);
    expect(rImg.headers.get("location")).toBe("https://cdn.example.com/o3.png");
    expect(rImg.headers.get("x-bloodjet-image-fallback")).toBe("overload");
    expect(rDoc.status).toBe(503);
    expect(rDoc.headers.get("retry-after")).toBe("2");
    expect(rSvg.status).toBe(503);

    // 4. Opt-in AVIF capped at w<=1200
    const avifHandler = createImageRoute({
      remotePatterns: [{ hostname: "cdn.example.com" }],
      widths: [640, 1600],
      formats: ["avif", "webp"],
      fetch: async () => new Response(bigPhoto, { status: 200 }),
    });
    expect(
      (
        await avifHandler(
          new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fa.png&w=640", {
            headers: { Accept: "image/avif,image/webp,*/*" },
          }),
        )
      ).headers.get("content-type"),
    ).toBe("image/avif");
    expect(
      (
        await avifHandler(
          new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fa.png&w=1600", {
            headers: { Accept: "image/avif,image/webp,*/*" },
          }),
        )
      ).headers.get("content-type"),
    ).toBe("image/webp");
  });
});

describe("End-to-end <Image>: multi-query URLs, quote-safe CDN loader, live SSR, layouts, blur, and SVG CSP", () => {
  test("decodes &amp; in multi-query remote src, escapes preload & loader URLs with quotes, and works on live pages", async () => {
    const root = join(import.meta.dir, ".site-img-" + Bun.randomUUIDv7());
    dirs.push(root);
    const hero = await makePhoto(1600, 900, 30, 120, 200);
    await Bun.write(join(root, "hero.png"), hero);
    await Bun.write(
      join(root, "logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="120" height="40" fill="red"/></svg>',
    );

    await Bun.write(
      join(root, "site.tsx"),
      `
      import { Image } from "bloodjet";
      export default {
        images: {
          remotePatterns: [{ hostname: "img.example.com" }],
          secret: "${SECRET}",
          widths: [320, 640, 1280],
        },
        pages: [
          {
            path: "/",
            meta: { title: "Gallery" },
            body: (
              <main>
                <Image src="./hero.png" alt="Hero" priority layout="full-width" placeholder="blur" />
                <Image src="./logo.svg" alt="Logo" />
                <Image src="https://img.example.com/a.jpg?a=1&b=2&token=xyz" alt="Signed S3" width={640} height={360} priority />
              </main>
            ),
          },
          {
            path: "/live",
            meta: { title: "Live" },
            body: null,
            render: () => <Image src="https://img.example.com/live.jpg?x=1&y=2" alt="Live" width={640} height={360} />,
          },
        ],
      };
    `,
    );

    await publish(root);
    const html = await Bun.file(join(root, "dist/index.html")).text();
    expect(html).not.toContain('<script type="module"');
    expect(html).not.toContain("%26amp%3B");
    expect(html).toContain("a%3D1%26b%3D2%26token%3Dxyz");
    expect(html).toContain("background-image:url(data:image/webp;base64,");
    expect(html).toContain('width="120"');
    expect(html).toContain('height="40"');

    const preloadHref = /<link rel="preload" as="image"[^>]+href="(\/_bloodjet\/image\?[^"]+)"/.exec(html)?.[1];
    expect(preloadHref).toBeDefined();
    expect(preloadHref).not.toContain("%26amp%3B");
    const decodedUrl = preloadHref!.replaceAll("&amp;", "&");
    expect(verifyImageSignature(decodedUrl, SECRET)).toBe(true);
    expect(new URL(decodedUrl, "http://localhost").searchParams.get("src")).toBe(
      "https://img.example.com/a.jpg?a=1&b=2&token=xyz",
    );

    using server = await start(root, 0);
    const liveHtml = await (await fetch(new URL("/live/", server.url))).text();
    expect(liveHtml).toContain("/_bloodjet/image?src=https%3A%2F%2Fimg.example.com%2Flive.jpg%3Fx%3D1%26y%3D2");
    expect(liveHtml).not.toContain("%26amp%3B");

    const svgPath = /src="(\/_bloodjet\/[^"]+\.svg)"/.exec(html)![1]!;
    const svgRes = await fetch(new URL(svgPath, server.url));
    expect(svgRes.headers.get("content-security-policy")).toContain("sandbox");
  });

  test("custom CDN loader safely escapes quotes and ampersands in img and preload, and never mounts /_bloodjet/image", async () => {
    const root = join(import.meta.dir, ".site-cdn-" + Bun.randomUUIDv7());
    dirs.push(root);
    await Bun.write(
      join(root, "site.tsx"),
      `
      import { Image } from "bloodjet";
      export default {
        images: {
          widths: [400, 800],
          loader: ({ src, width }) => \`https://cdn.example/img?url=\${encodeURIComponent(src)}&tag="q"&w=\${width}\`,
        },
        pages: [{
          path: "/",
          meta: { title: "CDN" },
          body: <Image src="https://origin.example/cat.jpg?a=1&b=2" alt="Cat" width={400} height={300} priority />,
        }],
      };
    `,
    );
    await publish(root);
    const html = await Bun.file(join(root, "dist/index.html")).text();
    expect(html).not.toContain("/_bloodjet/image");
    expect(html).not.toContain("%26amp%3B");
    expect(html).toContain("&amp;tag=&quot;q&quot;&amp;w=800");
    expect(html).not.toContain('tag="q"');
    expect(html).toContain('<link rel="preload" as="image" fetchpriority="high" href="https://cdn.example/img?');

    using server = await start(root, 0);
    expect((await fetch(new URL("/_bloodjet/image?src=https://origin.example/cat.jpg&w=400", server.url))).status).toBe(
      404,
    );
  });

  test("sites without Site.images never load src/image-route.ts or src/shared/ssrf.ts", async () => {
    const root = await tmpDir("bj-no-img-route-");
    await Bun.write(
      join(root, "site.tsx"),
      `export default { pages: [{ path: "/", meta: { title: "Plain" }, body: <h1>Hi</h1> }] };`,
    );
    await publish(root);
    const out = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { start } from ${JSON.stringify(join(import.meta.dir, "../src/server/serve.ts"))};
         using s = await start(${JSON.stringify(root)}, 0);
         await fetch(s.url);
         console.log(Object.keys(require.cache).filter(k => k.includes("image-route") || k.includes("ssrf")).length);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(out.exitCode).toBe(0);
    expect(out.stdout.toString().trim()).toBe("0");
  });
});

describe("Plain <img> defaults, public/ dimensions, and probeImageFile size lookup", () => {
  test("plain local ./ <img> with explicit width gets responsive srcset/sizes, public/ raster <img> fills missing dims without overwriting user attrs, and probeImageFile works on Blob & paths", async () => {
    const root = join(import.meta.dir, ".site-plain-img-" + Bun.randomUUIDv7());
    dirs.push(root);
    const wide = await makePhoto(1200, 630, 80, 140, 200);
    const rotated = new Uint8Array(
      await sharp({ create: { width: 800, height: 400, channels: 3, background: "green" } })
        .withMetadata({ orientation: 6 })
        .jpeg()
        .toBuffer(),
    );
    await Bun.write(join(root, "cover.png"), wide);
    await Bun.write(join(root, "public/hero.png"), wide);
    await Bun.write(join(root, "public/portrait.jpg"), rotated);
    await Bun.write(join(root, "mark.svg"), '<svg viewBox="0 0 60 20"><rect width="60" height="20"/></svg>');

    // probeImageFile on Blob & file path (for SEO owner reuse)
    expect(await (await import("../src/images/optimize")).probeImageFile(join(root, "public/hero.png"))).toEqual({
      width: 1200,
      height: 630,
      format: "png",
    });
    expect(await (await import("../src/images/optimize")).probeImageFile(join(root, "public/portrait.jpg"))).toEqual({
      width: 400,
      height: 800,
      format: "jpeg",
    });
    // Size stored after 128 KB of embedded metadata
    const app = new Uint8Array(65_535 + 2);
    app.set([0xff, 0xe2, 0xff, 0xff]);
    const heavy = new Blob([rotated.slice(0, 2), app, app, rotated.slice(2)]);
    expect(await (await import("../src/images/optimize")).probeImageFile(heavy, "jpg")).toEqual({
      width: 400,
      height: 800,
      format: "jpeg",
    });
    expect(await (await import("../src/images/optimize")).probeImageFile(new Blob([wide]), "png")).toEqual({
      width: 1200,
      height: 630,
      format: "png",
    });
    expect(await (await import("../src/images/optimize")).probeImageFile(join(root, "mark.svg"))).toEqual({
      width: 60,
      height: 20,
      format: "svg",
    });

    await Bun.write(
      join(root, "site.tsx"),
      `export default {
        pages: [{
          path: "/",
          meta: { title: "Plain Img", description: "Plain img defaults" },
          body: (
            <main>
              <h1>Plain</h1>
              <img src="./cover.png" width="1200" height="630" alt="Local cover" />
              <img src="/hero.png" alt="Public auto" />
              <img src="/portrait.jpg" width="200" alt="Public partial width" />
              <img src="/hero.png" width="300" height="200" alt="Public explicit" />
            </main>
          ),
        }],
      };`,
    );

    await publish(root);
    const html = await Bun.file(join(root, "dist/index.html")).text();
    const tags = [...html.matchAll(/<img [^>]+>/g)].map((m) => m[0]);
    expect(tags).toHaveLength(4);

    // 1. Plain ./ <img> with width="1200" gets responsive srcset (480w, 768w, 1200w) & responsive sizes
    expect(tags[0]).toContain(" 480w");
    expect(tags[0]).toContain(" 768w");
    expect(tags[0]).toContain(" 1200w");
    expect(tags[0]).toContain('sizes="(max-width: 1200px) 100vw, 1200px"');

    // 2. public/hero.png missing width/height -> filled with natural 1200x630
    expect(tags[1]).toContain('width="1200"');
    expect(tags[1]).toContain('height="630"');

    // 3. public/portrait.jpg (EXIF 6 -> 400x800) with width="200" -> fills proportional height="400", keeps width="200"
    expect(tags[2]).toContain('width="200"');
    expect(tags[2]).toContain('height="400"');

    // 4. public/hero.png with explicit width="300" height="200" -> NEVER overwritten!
    expect(tags[3]).toContain('width="300"');
    expect(tags[3]).toContain('height="200"');
  });
});
