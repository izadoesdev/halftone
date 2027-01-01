import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { publish } from "../src/build/build";
import { blurPlaceholder, encodeImage, probeImage } from "../src/images/optimize";
import { createImageRoute, signImageUrl, verifyImageSignature } from "../src/images/route";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { compileAllowedOrigins } from "../src/core/outbound";
import { addressOf } from "../src/core/site-files";
import { launchChrome, openPage } from "./_chrome";
import { skipIfNoChromium } from "./_platform";

const SECRET = "super-secret-image-signing-key-32bytes!";
const OTHER_SECRET = "completely-different-signing-key-32bytes!";
const CHROMIUM_MISSING = skipIfNoChromium("Images in a page");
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

describe("remoteOrigins validation and rejection of remotePatterns", () => {
  test("rejects remotePatterns and rejects wildcards/paths/credentials in remoteOrigins", () => {
    expect(() => createImageRoute({ remotePatterns: [{ hostname: "cdn.example.com" }] } as never)).toThrow(
      /remoteOrigins/,
    );
    expect(() => createImageRoute({ remoteOrigins: ["https://*.example.com"] })).toThrow(/exact http\(s\)/);
    expect(() => createImageRoute({ remoteOrigins: ["https://cdn.example.com/images"] })).toThrow(/exact http\(s\)/);
    expect(() => createImageRoute({ remoteOrigins: ["https://user:pass@cdn.example.com"] })).toThrow(/exact http\(s\)/);
    expect(compileAllowedOrigins(["https://cdn.example.com", "http://legacy.example.net:8080"])).toEqual(
      new Set(["https://cdn.example.com", "http://legacy.example.net:8080"]),
    );
  });
});

describe("HMAC signing", () => {
  test("signs and verifies URLs in constant time and rejects any tampering", () => {
    const signed = signImageUrl({ src: "https://cdn.example.com/hero.png", w: 640, q: 75, fmt: "webp" }, SECRET);
    expect(signed).toStartWith("/_bloodjet/image?");
    expect(verifyImageSignature(signed, SECRET)).toBe(true);
    expect(verifyImageSignature(signed.replace("w=640", "w=641"), SECRET)).toBe(false);
    expect(verifyImageSignature(signed.replace("w=640", "w=0640"), SECRET)).toBe(false);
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
    expect(Buffer.from(withExif).includes("SecretCam")).toBe(true);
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
      remoteOrigins: ["https://cdn.example.com"],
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
      "https://cdn.example.com/redir-evil",
    ];
    for (const t of targets) {
      const res = await handler(new Request(`https://app.example/_bloodjet/image?src=${encodeURIComponent(t)}&w=320`));
      expect(res.status).toBe(403);
    }
    expect(upstreamHit).toBe(false);
    expect(localServerHit).toBe(false);
  });

  test("rejects bombs, oversized streams, corrupt files, SVG scripts, and disallowed widths/qualities", async () => {
    const validPng = await makePhoto(200, 200);
    const bomb = new Uint8Array(validPng);
    new DataView(bomb.buffer).setUint32(16, 30000);
    new DataView(bomb.buffer).setUint32(20, 30000);
    const smallPng = await makePhoto(50, 50);
    const corruptPng = new Uint8Array(smallPng.subarray(0, 40));
    // Larger than it may be, and before its size stands another one, in a box that a decoder skips.
    const avif = await sharp(await makePhoto(200, 200))
      .avif()
      .toBuffer();
    const headEnd = avif.readUInt32BE(0);
    const skipped = Buffer.from("0000001c66726565000000146973706500000000000000010000000100000000", "hex");
    const still = Buffer.concat([avif.subarray(0, headEnd), skipped.subarray(0, 28), avif.subarray(headEnd)]);
    const moving = Buffer.from(still);
    moving.write("avis", 8);

    const handler = createImageRoute({
      remoteOrigins: ["https://cdn.example.com"],
      widths: [320],
      qualities: [75],
      maxInputBytes: 16 * 1024,
      maxPixels: 10_000,
      fetch: async (input) => {
        const u = String(input);
        if (u.endsWith("/bomb.png"))
          return new Response(bomb, { status: 200, headers: { "Content-Type": "image/png" } });
        if (u.endsWith("/still.avif")) return new Response(still);
        if (u.endsWith("/moving.avif")) return new Response(moving);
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
    expect((await get("/still.avif")).status).toBe(415);
    expect((await get("/moving.avif")).status).toBe(415);
    expect((await get("/bomb.png", "w=333")).status).toBe(400);
    expect((await get("/bomb.png", "w=320&q=73")).status).toBe(400);
  });

  test("serves 200 and warns once when its folder can't be written; cleans leftover .tmp files and avoids startup double-count", async () => {
    const dir = await tmpDir("bj-cache-resilience-");
    const blockingFile = join(dir, "afile");
    await Bun.write(blockingFile, "not-a-directory");
    const photo = await makePhoto(320, 240);

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      const brokenCache = createImageRoute(
        {
          remoteOrigins: ["https://cdn.example.com"],
          widths: [320],
          fetch: async () => new Response(photo, { status: 200 }),
        },
        join(blockingFile, "nested"),
      );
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
    const bounded = createImageRoute(
      {
        remoteOrigins: ["https://cdn.example.com"],
        widths: [320],
        maxMemoryCacheBytes: 512,
        maxDiskCacheBytes: 2500,
        fetch: async (input) => {
          const idx = Number(/\/p(\d+)\.png/.exec(String(input))?.[1] ?? 0);
          return new Response(photos[idx], { status: 200 });
        },
      },
      cacheDir,
    );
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

  test("two addresses never share a picture, also when a short hash of them is the same", async () => {
    // Both had the key 3fhbu5u9beama in the 64-bit hash that was used before.
    const red = "https://cdn.example.com/a.png?v=b75f62b1f155d634";
    const blue = "https://cdn.example.com/a.png?v=078f737a82a087a0";
    const [redPhoto, bluePhoto] = [await makePhoto(64, 64, 255, 0, 0), await makePhoto(64, 64, 0, 0, 255)];
    const route = createImageRoute(
      {
        remoteOrigins: ["https://cdn.example.com"],
        widths: [640],
        fetch: async (input) => new Response(String(input) === red ? redPhoto : bluePhoto, { status: 200 }),
      },
      await tmpDir(),
    );
    const colorOf = async (src: string) => {
      const query = new URLSearchParams({ src, w: "640", q: "75", fmt: "webp" });
      const res = await route(new Request(`https://app.example/_bloodjet/image?${query}`));
      const { dominant } = await sharp(await res.bytes()).stats();
      return dominant.r > dominant.b ? "red" : "blue";
    };
    expect([await colorOf(red), await colorOf(blue), await colorOf(red)]).toEqual(["red", "blue", "red"]);
  });

  test("keeps a picture for as long as the other server says, but never for more than a year", async () => {
    const photo = await makePhoto(64, 64);
    const cacheDir = await tmpDir();
    let answer = "";
    let fetches = 0;
    const open = () =>
      createImageRoute(
        {
          remoteOrigins: ["https://cdn.example.com"],
          widths: [320],
          minimumCacheTTL: 60,
          fetch: async () => (fetches++, new Response(photo, { headers: { "Cache-Control": answer } })),
        },
        cacheDir,
      );
    const secondsOf = async (route: ReturnType<typeof open>, name: string) => {
      const src = encodeURIComponent(`https://cdn.example.com/${name}.png`);
      const res = await route(new Request(`https://app.example/_bloodjet/image?src=${src}&w=320&fmt=webp`));
      return /^public, max-age=(\d+),/.exec(res.headers.get("cache-control") ?? "")?.[1];
    };
    const year = "31536000";
    const answers = [
      ["max-age=600", "600"],
      ['Public , Max-Age="600"', "600"],
      ["max-age=600, s-maxage=900", "900"],
      ["max-age=5", "60"],
      ["x-max-age=600", "60"],
      ["max-age=-600", "60"],
      [`max-age=${"9".repeat(22)}`, year],
      [`s-maxage=${"9".repeat(310)}`, year],
    ] as const;
    const route = open();
    for (const [n, [said, seconds]] of answers.entries()) {
      answer = said;
      expect([said, await secondsOf(route, `p${n}`)]).toEqual([said, seconds]);
    }

    // An earlier version wrote pictures to the disk that never run out.
    answer = "max-age=600";
    for (const file of await readdir(cacheDir)) {
      const bytes = Buffer.from(await Bun.file(join(cacheDir, file)).bytes());
      const [type, etag] = bytes.subarray(0, bytes.indexOf(10)).toString().split("\t");
      const head = Buffer.from(`${type}\t${etag}\tInfinity\tInfinity`);
      await Bun.write(join(cacheDir, file), Buffer.concat([head, bytes.subarray(bytes.indexOf(10))]));
    }
    fetches = 0;
    expect(await secondsOf(open(), "p7")).toBe("600");
    expect(await secondsOf(open(), "p7")).toBe("600");
    expect(fetches).toBe(1);
  });

  test("keeps no picture that the other server lets nobody keep", async () => {
    const photo = await makePhoto(64, 64);
    const cacheDir = await tmpDir();
    let answer: Record<string, string> = {};
    let fetches = 0;
    const route = createImageRoute(
      {
        remoteOrigins: ["https://cdn.example.com"],
        widths: [320],
        fetch: async () => (fetches++, new Response(photo, { headers: answer })),
      },
      cacheDir,
    );
    const cases: [answer: Record<string, string>, isKept: boolean][] = [
      [{ "Cache-Control": "no-store" }, false],
      [{ "Cache-Control": "Private, max-age=600" }, false],
      [{ "Cache-Control": "No-Cache" }, false],
      [{ "Cache-Control": "max-age=600, s-maxage=0" }, false],
      [{ "Cache-Control": "max-age=600", "CDN-Cache-Control": "no-store" }, false],
      [{ "Cache-Control": "max-age=600", "CDN-Cache-Control": "private" }, false],
      [{ "Cache-Control": "max-age=600", "Surrogate-Control": 'no-store, content="ESI/1.0"' }, false],
      [{ "Cache-Control": "max-age=600", "Surrogate-Control": "private" }, false],
      [{ "Cache-Control": "max-age=600", "CDN-Cache-Control": "max-age=0" }, false],
      [{ "Cache-Control": "max-age=600", "Surrogate-Control": "max-age=0" }, false],
      [{ "Cache-Control": "max-age=600", "CDN-Cache-Control": "max-age=0, s-maxage=60" }, true],
      [{ "Cache-Control": "max-age=600", Vary: "*" }, false],
      [{ "Cache-Control": "public, max-age=0, must-revalidate", Vary: "Accept" }, true],
      [{ "Surrogate-Control": "max-age=60" }, true],
      [{}, true],
    ];
    for (const [n, [said, isKept]] of cases.entries()) {
      answer = said;
      fetches = 0;
      const url = `https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fkept${n}.png&w=320&fmt=webp`;
      const [first, second] = [await route(new Request(url)), await route(new Request(url))];
      expect([first.status, second.status]).toEqual([200, 200]);
      expect([said, fetches]).toEqual([said, isKept ? 1 : 2]);
      const caching = isKept ? "public, max-age=14400, stale-while-revalidate=604800" : "private, no-store";
      expect([said, second.headers.get("cache-control")]).toEqual([said, caching]);
    }
  });

  test("serves 60-photo gallery with all 200s, drops disconnected waiters, falls back safely (302 for img, 503 for doc/svg), and honors TTL & AVIF <=1200px", async () => {
    const bigPhoto = await makePhoto(1600, 900, 40, 140, 90);
    let fetches = 0;

    // 1. Default gallery settings serve 60 cold photos with 100% 200s
    const galleryRoute = createImageRoute({
      remoteOrigins: ["https://cdn.example.com"],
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
      remoteOrigins: ["https://cdn.example.com"],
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
      remoteOrigins: ["https://cdn.example.com"],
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
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo3.png&w=640", {
        headers: { "Sec-Fetch-Dest": "image" },
      }),
    );
    // Over http a browser doesn't say what it wants an address for, so this can be a link that somebody follows.
    const pUnknown = tight(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo6.png&w=640"),
    );
    const pDoc = tight(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo4.png&w=640", {
        headers: { "Sec-Fetch-Dest": "document" },
      }),
    );
    const pSvg = tight(
      new Request("https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fo5.svg&w=640", {
        headers: { "Sec-Fetch-Dest": "image" },
      }),
    );
    const [r1, r2, rImg, rDoc, rSvg, rUnknown] = await Promise.all([p1, p2, pImg, pDoc, pSvg, pUnknown]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(rImg.status).toBe(302);
    expect(rImg.headers.get("location")).toBe("https://cdn.example.com/o3.png");
    expect(rImg.headers.get("x-bloodjet-image-fallback")).toBe("overload");
    expect(rImg.headers.get("cache-control")).toContain("no-store");
    expect(rDoc.status).toBe(503);
    expect(rDoc.headers.get("retry-after")).toBe("2");
    expect(rSvg.status).toBe(503);
    expect(rUnknown.status).toBe(503);

    // 4. Opt-in AVIF capped at w<=1200
    const avifOptions = {
      remoteOrigins: ["https://cdn.example.com"],
      widths: [640, 1600],
      fetch: async () => new Response(bigPhoto, { status: 200 }),
    };
    const avifHandler = createImageRoute({ ...avifOptions, formats: ["avif", "webp"] });
    const askForAvif = (width: number) =>
      new Request(`https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example.com%2Fa.png&w=${width}&fmt=avif`);
    expect((await avifHandler(askForAvif(640))).headers.get("content-type")).toBe("image/avif");
    expect((await avifHandler(askForAvif(1600))).status).toBe(400);
    expect((await createImageRoute(avifOptions)(askForAvif(640))).status).toBe(400);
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
  test("a remote image is fetched once, whatever comes behind a # in its address", async () => {
    const photo = await makePhoto(8, 8);
    let fetches = 0;
    const handler = createImageRoute({
      remoteOrigins: ["https://cdn.example.com"],
      fetch: async () => {
        fetches++;
        return new Response(photo, { headers: { "Content-Type": "image/png" } });
      },
    });
    for (const fragment of ["", "#", "#1", "#2"]) {
      const src = encodeURIComponent(`https://cdn.example.com/photo.png${fragment}`);
      const res = await handler(new Request(`https://app.example/_bloodjet/image?src=${src}&w=320`));
      expect(res.status, fragment).toBe(200);
    }
    expect(fetches).toBe(1);
  });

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
      import hero from "./hero.png";
      import logo from "./logo.svg";
      export default {
        images: {
          remoteOrigins: ["https://img.example.com"],
          secret: "${SECRET}",
          widths: [320, 640, 1280],
        },
        visitor: null, pages: [
          {
            path: "/",
            meta: { title: "Gallery" },
            body: (
              <main>
                <Image src={hero} alt="Hero" priority layout="full-width" placeholder="blur" />
                <Image src={logo} alt="Logo" />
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
    expect(html).toContain("&amp;tag=%22q%22&amp;w=800");
    expect(html).not.toContain('tag="q"');
    expect(html).toContain('<link rel="preload" as="image" fetchpriority="high" href="https://cdn.example/img?');

    using server = await start(root, 0);
    expect((await fetch(new URL("/_bloodjet/image?src=https://origin.example/cat.jpg&w=400", server.url))).status).toBe(
      404,
    );
  });

  test("every address of a remote image is one that the site's own route answers, whatever the widths and quality", async () => {
    const photo = Buffer.from(await makePhoto(40, 30)).toString("base64");
    const images = {
      fixed: 'width={500} height={300} layout="fixed"',
      huge: 'width={9000} height={300} layout="fixed"',
      asked: "width={500} height={300} widths={[500, 1000]} quality={80}",
      best: "width={500} height={300} quality={100}",
      wrong: "width={500} height={300} widths={[0, NaN, 9000, 700]} quality={101}",
      nothing: "width={500} height={300} widths={[0]} quality={NaN}",
    };
    const pictures = Object.entries(images).map(
      ([name, props]) => `<Image id="${name}" src="https://img.example.com/${name}.png" alt="" ${props} />`,
    );
    const answered: Record<string, unknown>[] = [];
    for (const options of ["", "widths: [1000, 500], qualities: [60, 90],", `secret: "${SECRET}",`]) {
      using warn = spyOn(console, "warn").mockImplementation(() => {});
      const root = join(import.meta.dir, ".site-own-route-" + Bun.randomUUIDv7());
      dirs.push(root);
      await Bun.write(
        join(root, "site.tsx"),
        `import { Image } from "bloodjet";
        const photo = Buffer.from("${photo}", "base64");
        export default {
          images: { remoteOrigins: ["https://img.example.com"], ${options} fetch: async () => new Response(photo) },
          pages: [{ path: "/", meta: { title: "Pictures" }, body: <main>${pictures.join("")}</main> }],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      const found: Record<string, string> = {};
      const addresses: string[] = [];
      new HTMLRewriter()
        .on("img", {
          element(el) {
            const list = el.getAttribute("srcset")!.replaceAll("&amp;", "&").split(",");
            const own = list.map((candidate) => candidate.split(" ")[0]!);
            addresses.push(...own, el.getAttribute("src")!.replaceAll("&amp;", "&"));
            const query = new URL(own[0]!, server.url).searchParams;
            const widths = list.map((candidate) => Number.parseInt(candidate.split(" ")[1]!));
            found[el.getAttribute("id")!] = `${widths.join(" ")} q${query.get("q")}`;
          },
        })
        .transform(await (await fetch(server.url)).text());
      const answers = await Promise.all(
        addresses.map(async (address) => (await fetch(new URL(address, server.url))).status),
      );
      expect(new Set(answers)).toEqual(new Set([200]));
      answered.push(found);
      const told = warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("are left out"));
      expect(told.map((text) => /img\.example\.com\/(\w+)/.exec(text)?.[1])).toEqual(["wrong", "nothing"]);
    }
    expect(answered).toEqual([
      {
        fixed: "640 1080 qnull",
        huge: "3840 qnull",
        asked: "640 1080 q85",
        best: "320 480 640 750 828 q85",
        wrong: "750 qnull",
        nothing: "320 480 640 750 828 qnull",
      },
      {
        fixed: "500 1000 qnull",
        huge: "1000 qnull",
        asked: "500 1000 q90",
        best: "500 1000 q90",
        wrong: "1000 qnull",
        nothing: "500 1000 qnull",
      },
      {
        fixed: "500 1000 qnull",
        huge: "8192 qnull",
        asked: "500 1000 q80",
        best: "320 480 640 750 828 q100",
        wrong: "700 qnull",
        nothing: "320 480 640 750 828 qnull",
      },
    ]);
  });

  test.skipIf(CHROMIUM_MISSING)(
    "one address from data stays one address, whatever is in it",
    async () => {
      const photo = await makePhoto(8, 8);
      const asked = new Set<string>();
      const answer = (req: Request) => {
        asked.add(req.url);
        return new Response(photo, { headers: { "Content-Type": "image/png" } });
      };
      using cdn = Bun.serve({ port: 0, fetch: answer });
      using foreign = Bun.serve({ port: 0, fetch: answer });
      const root = join(import.meta.dir, ".site-one-address-" + Bun.randomUUIDv7());
      dirs.push(root);
      const track = new URL("/track.png", foreign.url).href;
      const addresses = [`a.png 1x, ${track}`, `b.png\t1x,\n${track}`, `c.png,\f${track}`, `,${track}`, "d,e.png,"];
      await Bun.write(
        join(root, "site.tsx"),
        `import { Image } from "bloodjet";
        const pictures = ${JSON.stringify(addresses)}.map((src) => <Image src={src} alt="" width={200} height={100} priority />);
        export default {
          // The one that starts with a comma comes back as it is, and that is no address.
          images: { loader: ({ src, width }) => (src.startsWith(",") ? src : ${JSON.stringify(cdn.url.href)} + width + "/" + src) },
          pages: [{ path: "/", meta: { title: "Pictures" }, body: pictures }],
        };`,
      );
      using warn = spyOn(console, "warn").mockImplementation(() => {});
      await publish(root);
      const leftOut = warn.mock.calls.filter(([text]) => text.includes("Site.images.loader returned no path"));
      expect(leftOut).toHaveLength(3);
      await using server = await start(root, 0);
      const chrome = await launchChrome();
      using page = await openPage(chrome);
      await page.open(server.url.href);
      await page.waitFor("document.images.length === 5 && [...document.images].every((image) => image.complete)");
      const paths = [...asked].map((url) => new URL(url).href.replace(/\/\d+\//, "/")).sort();
      expect(paths.filter((url) => url.startsWith(foreign.url.href))).toEqual([]);
      expect(paths).toEqual([addresses[0]!, "d%2Ce.png%2C"].map((address) => new URL(address, cdn.url).href).sort());
      await chrome.close();
    },
    30_000,
  );

  test("an address from data that was refused leaves the image without one, with a loader too", async () => {
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    for (const images of [
      "{ loader: ({ src, width }) => src + '?w=' + width }",
      "{ remoteOrigins: ['https://cdn.example.com'] }",
    ]) {
      const root = join(import.meta.dir, ".site-refused-" + Bun.randomUUIDv7());
      dirs.push(root);
      await Bun.write(
        join(root, "site.tsx"),
        `import { Image } from "bloodjet";
        const pictures = ["javascript:alert(1)", "", " "].map((src) => <Image src={src} alt="" width={200} height={100} priority />);
        export default {
          images: ${images},
          visitor: null, pages: [
            { path: "/", meta: { title: "Built" }, body: pictures },
            { path: "/live/", meta: { title: "Live" }, body: null, render: () => pictures },
          ],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      for (const path of ["/", "/live/"]) {
        const html = await (await fetch(new URL(path, server.url))).text();
        const tags = html.match(/<img[^>]*>/g) ?? [];
        expect({ images, path, count: tags.length }).toEqual({ images, path, count: 3 });
        for (const tag of tags) expect(tag).not.toMatch(/ src(?:set)?=/);
        expect(html).not.toContain('as="image"');
      }
    }
    expect(warn.mock.calls.flat().join("\n")).toContain("is shown without its picture");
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

describe("What an <Image> looks like", () => {
  const saveNoise = async (path: string, width: number, height: number) => {
    const noise = { type: "gaussian", mean: 128, sigma: 40 } as const;
    await Bun.write(
      path,
      await sharp({ create: { width, height, channels: 3, background: "gray", noise } })
        .png()
        .toBuffer(),
    );
  };

  test.skipIf(CHROMIUM_MISSING)(
    "follows its parent with a layout, on every kind of page, and loses to the site's CSS",
    async () => {
      const root = join(import.meta.dir, ".site-img-layout-" + Bun.randomUUIDv7());
      dirs.push(root);
      const image = (name: string, props: string) => `<Image id="${name}" src={photo} alt="" ${props} />`;
      await Bun.write(
        join(root, "site.tsx"),
        `
      import { Defer, Image, personal } from "bloodjet";
      import photo from "./photo.png";
      const images = <>
        ${image("constrained", 'width={600} layout="constrained"')}
        ${image("small", 'width={60} layout="constrained"')}
        ${image("full", 'width={60} layout="full-width"')}
        ${image("fixed", 'width={600} layout="fixed"')}
        ${image("own", 'width={600} layout="full-width" class="own"')}
        <Image id="remote" src="https://cdn.example/photo.png" alt="" width={600} height={300} layout="constrained" />
      </>;
      const narrow = (children) => <main style="width: 300px">{children}</main>;
      const late = async () => (await Bun.sleep(20), images);
      const Images = personal("layout-images", () => images);
      export default {
        csp: true,
        style: "./site.css",
        images: { loader: () => "/photo.png" },
        visitor: null, pages: [
          { path: "/", meta: { title: "Static" }, body: narrow(images) },
          { path: "/live/", meta: { title: "Live" }, body: null, render: () => narrow(images) },
          { path: "/late/", meta: { title: "Late" }, body: null, render: () => narrow(<Defer fallback="">{late}</Defer>) },
          { path: "/personal/", meta: { title: "Personal" }, body: narrow(<Images />) },
        ],
      };`,
      );
      await Bun.write(join(root, "site.css"), "@layer components { .own { width: 40px; height: 90px } }");
      await Bun.write(join(root, "photo.png"), await makePhoto(600, 300));
      await Bun.write(join(root, "public/photo.png"), Bun.file(join(root, "photo.png")));
      await publish(root);
      await using server = await start(root, 0);
      const chrome = await launchChrome();
      using page = await openPage(chrome);
      for (const path of ["/", "/live/", "/late/", "/personal/"]) {
        await page.open(new URL(path, server.url).href);
        await page.waitFor("document.querySelectorAll('main img').length === 6 && document.readyState === 'complete'");
        const sizes = await page.run<object>(`Object.fromEntries([...document.querySelectorAll("main img")].map((img) =>
        [img.id, img.getBoundingClientRect().width + "x" + img.getBoundingClientRect().height]))`);
        expect<object>({ path, ...sizes }).toEqual({
          path,
          constrained: "300x150",
          small: "60x30",
          full: "300x150",
          fixed: "600x300",
          own: "40x90",
          remote: "300x150",
        });
      }
      await chrome.close();
    },
  );

  test.skipIf(CHROMIUM_MISSING)(
    "loses to the site's layers wherever they are and however the page is reached",
    async () => {
      const root = join(import.meta.dir, ".site-img-layers-" + Bun.randomUUIDv7());
      dirs.push(root);
      const writePages = (homeImage: string) =>
        Bun.write(
          join(root, "site.tsx"),
          `
        import { Defer, Image } from "bloodjet";
        import photo from "./photo.png";
        const image = <Image src={photo} alt="" width={600} layout="full-width" class="from-head from-file" />;
        const page = (path, body) => ({ path, meta: { title: path }, body: <main>{body}<a href="/">Home</a><a href="/photo/">Photo</a><a href="/late/">Late</a></main> });
        const late = async () => (await Bun.sleep(20), image);
        export default {
          navigation: true,
          style: "./site.css",
          head: <style>{"@layer utilities { .from-head { width: 40px } }"}</style>,
          visitor: null, pages: [
            page("/", ${homeImage}),
            page("/photo/", image),
            { path: "/late/", meta: { title: "/late/" }, body: null, render: () => <main><Defer fallback="">{late}</Defer></main> },
          ],
        };`,
        );
      await writePages("null");
      await Bun.write(join(root, "site.css"), "@layer components { .from-file { height: 90px } }");
      await Bun.write(join(root, "photo.png"), await makePhoto(600, 300));
      await publish(root);
      const chrome = await launchChrome();
      const sizeAt = async (page: Awaited<ReturnType<typeof openPage>>, path: string) => {
        await page.waitFor(`document.title === "${path}" && document.querySelector("main img")?.complete`);
        return page.run<string>(
          "(({ width, height }) => width + 'x' + height)(document.querySelector('main img').getBoundingClientRect())",
        );
      };
      const link = (path: string) => `document.querySelector('main a[href="${path}"]')`;
      const click = (path: string) => `${link(path)}.click()`;
      try {
        await using server = await start(root, 0);
        const sizes: Record<string, string> = {};
        for (const path of ["/photo/", "/late/"]) {
          using page = await openPage(chrome);
          await page.open(new URL(path, server.url).href);
          sizes[`load ${path}`] = await sizeAt(page, path);
          await page.open(new URL("/", server.url).href);
          await page.run("window.isSamePage = true");
          await page.waitFor(link(path));
          await page.run(click(path));
          sizes[`move to ${path}`] = await sizeAt(page, path);
          expect(await page.run("window.isSamePage")).toBe(true);
        }
        using page = await openPage(chrome);
        await page.open(new URL("/photo/", server.url).href);
        await page.waitFor(link("/"));
        await page.run(click("/"));
        await page.waitFor(`document.title === '/' && document.querySelector('main a[href="/photo/"]')`);
        await page.run(click("/photo/"));
        sizes["move away and back"] = await sizeAt(page, "/photo/");

        using devServer = await dev(root, 0, { logBuilds: false });
        await page.open(new URL("/", devServer.url).href);
        await writePages("image");
        sizes["edit in development"] = await sizeAt(page, "/");
        expect(sizes).toEqual({
          "load /photo/": "40x90",
          "move to /photo/": "40x90",
          "load /late/": "40x90",
          "move to /late/": "40x90",
          "move away and back": "40x90",
          "edit in development": "40x90",
        });
      } finally {
        await chrome.close();
      }
    },
    30_000,
  );

  test("a remote image from a row of data that isn't allowed loses its address, and no page fails", async () => {
    const root = join(import.meta.dir, ".site-img-rows-" + Bun.randomUUIDv7());
    dirs.push(root);
    await Bun.write(
      join(root, "site.tsx"),
      `import { Image } from "bloodjet";
      const refused = ["/100%.png", "https://evil.example/a.png", "//evil.example/a.png", "https://user:pass@cdn.example/a.png", "javascript:1", ""];
      const body = <main>
        {refused.map((src, index) => <Image src={src} alt={"refused " + index} width={10} height={10} />)}
        <Image src="https://cdn.example/a.png" alt="no size" />
      </main>;
      export default { images: { remoteOrigins: ["https://cdn.example"] }, visitor: null, pages: [
        { path: "/", meta: { title: "Rows" }, body },
        { path: "/live/", meta: { title: "Live" }, render: () => body },
      ] };`,
    );
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    await publish(root);
    using server = await start(root, 0);
    for (const path of ["/", "/live/", "/live/"]) {
      const answer = await fetch(new URL(path, server.url));
      expect(answer.status).toBe(200);
      const images = (await answer.text()).match(/<img[^>]*>/g)!;
      expect(images).toHaveLength(7);
      for (const [index, image] of images.slice(0, 6).entries()) {
        expect(image).toContain(`alt="refused ${index}"`);
        expect(image).not.toMatch(/ src(?:set)?=/);
      }
      expect(images[6]).toContain(encodeURIComponent("https://cdn.example/a.png"));
    }
    const told = warn.mock.calls.flat().filter((line) => String(line).includes("Page /live/: "));
    expect(told.filter((line) => String(line).includes("Allow https://evil.example in"))).toHaveLength(2);
    expect(told.filter((line) => String(line).includes('"%" is written "%25"'))).toHaveLength(1);
    expect(told.filter((line) => String(line).includes("needs a positive width and height"))).toHaveLength(1);
  });

  test("an address from data that looks like a path, but is one of another server, is never asked for", async () => {
    const root = join(import.meta.dir, ".site-img-paths-" + Bun.randomUUIDv7());
    dirs.push(root);
    const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)]!;
    const unseen = () => Array.from({ length: Math.floor(Math.random() * 3) }, () => pick(["\t", "\n", "\r"])).join("");
    const spellings = new Set<string>();
    while (spellings.size < 60) {
      const address = `${unseen()}/${unseen()}${pick(["/", "\\"])}${pick(["", "/", "\\"])}other.example/a.png${pick(["", "?a=1", "#a"])}`;
      if (URL.parse(address, "http://site.example")?.host === "other.example") spellings.add(address);
    }
    await Bun.write(join(root, "frame.tsx"), `"use client";\nexport default ({ children }) => <div>{children}</div>;`);
    await Bun.write(
      join(root, "site.tsx"),
      `import { Image, ImagePreload } from "bloodjet";
      import Frame from "./frame.tsx";
      const addresses = ${JSON.stringify([...spellings])};
      const own = "/pictures/a b.png?v=1";
      const pictures = [...addresses, own].map((src) => <Image src={src} alt="" width={200} height={100} />);
      const body = <main>{pictures}<Frame>{pictures}</Frame></main>;
      const head = [...addresses, own].map((src) => <ImagePreload src={src} width={200} />);
      export default { origin: "https://site.example", images: { remoteOrigins: ["https://cdn.example"] }, visitor: null, pages: [
        { path: "/", meta: { title: "Built" }, head, body },
        { path: "/live/", meta: { title: "Live" }, head, render: () => body },
      ] };`,
    );
    using _warn = spyOn(console, "warn").mockImplementation(() => {});
    await publish(root);
    using server = await start(root, 0);
    for (const path of ["/", "/live/"]) {
      const html = await (await fetch(new URL(path, server.url))).text();
      const asked: string[] = [];
      let pictures = 0;
      await new HTMLRewriter()
        .on("img, link[rel=preload][as=image], meta[property='og:image'], meta[name='twitter:image']", {
          element(el) {
            if (el.tagName === "img") pictures++;
            for (const name of ["src", "href", "content"]) {
              const address = el.getAttribute(name);
              if (address) asked.push(new URL(address.replaceAll("&amp;", "&"), "https://site.example").href);
            }
          },
        })
        .transform(new Response(html))
        .text();
      expect(pictures).toBe(2 * (spellings.size + 1));
      expect(asked.filter((address) => new URL(address).host !== "site.example")).toEqual([]);
      expect(
        asked.filter((address) => address === "https://site.example/pictures/a%20b.png?v=1").length,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  test("the build names an AVIF of another server, and the server says once for each host that it refused one", async () => {
    const avif = Buffer.from("000000106674797061766966000000000000001469737065000000000000000100000001", "hex");
    const root = join(import.meta.dir, ".site-img-avif-" + Bun.randomUUIDv7());
    dirs.push(root);
    const image = (address: string) => `<Image src="${address}" alt="" width={10} height={10} />`;
    await Bun.write(
      join(root, "site.tsx"),
      `import { Image } from "bloodjet";
      const avif = Buffer.from("${avif.toString("base64")}", "base64");
      export default {
        images: {
          remoteOrigins: ["https://a.example", "https://b.example"],
          fetch: async (address) => new Response(String(address).endsWith("text") ? "text" : avif),
        },
        pages: [{ path: "/", meta: { title: "Pictures" }, body: <main>
          ${image("https://a.example/named.AVIF?v=1")}${image("https://b.example/unnamed")}
        </main> }],
      };`,
    );
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const toldAbout = (host: string) => warn.mock.calls.flat().filter((line) => String(line).includes(host));
    await publish(root);
    expect(toldAbout("a.example")).toHaveLength(1);
    expect(toldAbout("b.example")).toHaveLength(0);
    warn.mockClear();
    using server = await start(root, 0);
    const ask = (src: string) => fetch(new URL(`/_bloodjet/image?w=320&src=${encodeURIComponent(src)}`, server.url));
    for (const path of ["text", "one", "two?v=2"]) expect((await ask(`https://b.example/${path}`)).status).toBe(415);
    expect((await ask("https://a.example/named.AVIF?v=1")).status).toBe(415);
    for (const [host, count] of [
      ["https://b.example", 2],
      ["https://a.example", 1],
    ] as const) {
      const told = toldAbout(host);
      expect(told).toHaveLength(count);
      expect(told.at(-1)).toContain("a plain <img>");
    }
  });

  test("a local image keeps the quality it asks for, and one that no picture can have is left out", async () => {
    const root = join(import.meta.dir, ".site-img-quality-" + Bun.randomUUIDv7());
    dirs.push(root);
    await saveNoise(join(root, "photo.png"), 400, 200);
    const buildWith = async (quality?: number) => {
      await Bun.write(
        join(root, "site.tsx"),
        `import { Image } from "bloodjet";
        import photo from "./photo.png";
        const body = <Image src={photo} alt="" width={400} quality={${quality}} />;
        export default { pages: [{ path: "/", meta: { title: "Photo" }, body }] };`,
      );
      await publish(root);
      const html = await Bun.file(join(root, "dist/index.html")).text();
      return Bun.file(join(root, "dist", / src="([^"]+)"/.exec(html)![1]!)).size;
    };
    expect(await buildWith(20)).toBeLessThan((await buildWith(90)) / 2);
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(await buildWith(101)).toBe(await buildWith());
    expect(warn.mock.lastCall?.[0]).toContain("1 to 100");
  });

  test("an image that is see-through anywhere gets no blurred placeholder behind it", async () => {
    const png = (alpha: number) =>
      sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 200, g: 20, b: 20, alpha } } }).png();
    const corner = await png(0).resize(40, 40).toBuffer();
    const cutOut = await png(1)
      .composite([{ input: corner, top: 0, left: 0, blend: "dest-in", tile: false }])
      .toBuffer();
    expect(await blurPlaceholder(await png(1).toBuffer())).toStartWith("data:image/webp;base64,");
    expect(await blurPlaceholder(cutOut)).toBeUndefined();
    expect(await blurPlaceholder(await png(0.5).toBuffer())).toBeUndefined();
  });
});

test("no picture of a writer takes the place of the site's own, also when a short hash of them is the same", async () => {
  const own = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWP4z8CAFWEXHbQSACj/P8FTKqelAAAAAElFTkSuQmCC",
    "base64",
  );
  const forged = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQImWNgYPiPAw0pCQCpcD/B+Cvn4QAAAABJRU5ErkJgggAANzqqGAjkFhYYoIbszbdL+w==",
    "base64",
  );
  expect(Bun.hash(forged)).toBe(Bun.hash(own));
  const root = join(import.meta.dir, ".site-img-forged-" + Bun.randomUUIDv7());
  dirs.push(root);
  await Bun.write(join(root, "logo.png"), own);
  await Bun.write(join(root, "posts/logo.png"), forged);
  await Bun.write(join(root, "posts/a.md"), "![Logo](./logo.png)");
  await Bun.write(
    join(root, "site.tsx"),
    `import { defineCollection } from "bloodjet/content";
    import logo from "./logo.png";
    const posts = defineCollection({ dir: "posts" });
    export default { pages: [...(await posts.pages()), { path: "/", body: <main><img src={logo} alt="" /></main> }] };`,
  );
  await publish(root);
  for (const [page, color] of [
    ["a/", "blue"],
    ["", "red"],
  ]) {
    const html = await Bun.file(join(root, `dist/${page}index.html`)).text();
    const picture = await Bun.file(join(root, "dist", html.match(/<img[^>]+src="([^"]+)"/)![1]!)).bytes();
    const { dominant } = await sharp(picture).stats();
    expect(dominant.r > dominant.b ? "red" : "blue", page).toBe(color!);
  }
});

test("two files with one address stop the build instead of taking turns", async () => {
  const root = await tmpDir();
  for (const name of ["one/a.png", "two/a.png"]) await Bun.write(join(root, name), name);
  const address = addressOf(join(root, "one/a.png"));
  const known = Reflect.get(globalThis, Symbol.for("bloodjet.siteFiles")) as Map<
    string,
    { file: string; hash: string }
  >;
  known.set(address, { file: join(root, "two/a.png"), hash: address });
  expect(() => addressOf(join(root, "one/a.png"))).toThrow("have the same address, but not the same content");
  known.delete(address);
});

test("an image that server code imports is published for pages rendered per request, with its size", async () => {
  const root = join(import.meta.dir, ".site-img-import-" + Bun.randomUUIDv7());
  dirs.push(root);
  await Bun.write(join(root, "images/hero.png"), await makePhoto(1200, 600));
  await Bun.write(join(root, "images/mark.svg"), '<svg viewBox="0 0 60 20"><rect width="60" height="20"/></svg>');
  await Bun.write(join(root, "images/late.png"), await makePhoto(80, 40));
  await Bun.write(join(root, "images/island.png"), await makePhoto(90, 45));
  await Bun.write(
    join(root, "island.tsx"),
    `"use client";
    import photo from "./images/island.png";
    export default () => <img id="island" src={photo} alt="" />;`,
  );
  await Bun.write(
    join(root, "late.tsx"),
    `import late from "./images/late.png"; export default () => <img id="late" src={late} alt="" />;`,
  );
  await Bun.write(
    join(root, "site.tsx"),
    `import { Image } from "bloodjet";
    import hero from "./images/hero.png";
    import mark from "./images/mark.svg";
    import Island from "./island";
    export default {
      layout: ({ children }) => <><header><img id="mark" src={mark} alt="" /></header><main>{children}</main></>,
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: null, render: async () => {
          const { default: Late } = await import("./late");
          return <><img id="plain" src={hero} alt="" /><img id="small" src={hero} width={300} alt="" /><Image id="component" src={hero} width={300} layout="constrained" alt="" /><Late /><Island /></>;
        } },
      ],
    };`,
  );
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const html = await (await fetch(server.url)).text();
    const images: Record<string, Record<string, string>> = {};
    new HTMLRewriter()
      .on("img", { element: (el) => void (images[el.getAttribute("id")!] = Object.fromEntries(el.attributes)) })
      .transform(html);
    const sizes = Object.fromEntries(
      Object.entries(images).map(([id, { width, height }]) => [id, `${width}x${height}`]),
    );
    expect(sizes).toEqual({
      mark: "60x20",
      plain: "1200x600",
      small: "300x150",
      component: "300x150",
      late: "80x40",
      island: "90x45",
    });
    for (const [id, { src }] of Object.entries(images)) {
      const { status } = await fetch(new URL(src!, server.url));
      expect({ id, status }).toEqual({ id, status: 200 });
    }
    expect(images.small!.srcset).toContain("w");
    expect(images.small!.sizes).toBe("(max-width: 300px) 100vw, 300px");
  }
});

test.each([
  { name: "stylesheets first, then important images and fonts", rules: 4000, order: ["stylesheet", "image", "font"] },
  {
    name: "important images and fonts before styles that are in the page",
    rules: 1,
    order: ["image", "font", "style"],
  },
])("the head has $name", async ({ rules, order: expected }) => {
  const root = join(import.meta.dir, ".site-img-order-" + Bun.randomUUIDv7());
  dirs.push(root);
  await Bun.write(join(root, "hero.png"), await makePhoto(120, 60));
  await Bun.write(join(root, "card.woff2"), Bun.file(join(import.meta.dir, "../example/public/hanken.woff2")));
  const manyRules = Array.from({ length: rules }, (_, i) => `.rule-${i} { margin: ${i}px }`).join("\n");
  await Bun.write(
    join(root, "style.css"),
    `@font-face { font-family: Card; src: url("./card.woff2") format("woff2") } body { font-family: Card }\n${manyRules}`,
  );
  await Bun.write(join(root, "Like.css"), "button { color: red }");
  await Bun.write(
    join(root, "Like.tsx"),
    `"use client";
    import "./Like.css";
    export const hydrate = "load";
    export default () => <button type="button">Like</button>;`,
  );
  await Bun.write(
    join(root, "site.tsx"),
    `import { Image } from "bloodjet";
    import Like from "./Like";
    import hero from "./hero.png";
    const page = () => <><h1>Title</h1><Image src={hero} width={120} alt="" priority /></>;
    export default {
      visitor: null,
      pages: [
        { path: "/like/", meta: { title: "Like" }, body: <>{page()}<Like /></> },
        { path: "/", meta: { title: "Home" }, body: page() },
        { path: "/live/", meta: { title: "Live" }, body: null, render: page },
      ],
    };`,
  );
  await publish(root);
  using server = await start(root, 0);
  for (const path of ["/", "/live/", "/like/"]) {
    const html = await (await fetch(new URL(path, server.url))).text();
    const order = new Set<string>();
    new HTMLRewriter()
      .on('link[rel="stylesheet"], link[rel="preload"], style[data-bloodjet-css]', {
        element: (el) => void order.add(el.getAttribute("as") ?? (el.tagName === "style" ? "style" : "stylesheet")),
      })
      .transform(html);
    // One that is in the page stands beside the files.
    if (order.has("stylesheet")) order.delete("style");
    expect({ path, order: [...order] }).toEqual({ path, order: [...expected] });
    expect(html).not.toContain("pending");
  }
});

describe("Plain <img> defaults, public/ dimensions, and probeImageFile size lookup", () => {
  test("plain <img> of an imported picture with explicit width gets responsive srcset/sizes, public/ raster <img> fills missing dims without overwriting user attrs, and probeImageFile works on Blob & paths", async () => {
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
      `import cover from "./cover.png";
      export default {
        pages: [{
          path: "/",
          meta: { title: "Plain Img", description: "Plain img defaults" },
          body: (
            <main>
              <h1>Plain</h1>
              <img src={cover} width="1200" height="630" alt="Local cover" />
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

    // 1. Plain <img> of an imported picture with width="1200" gets responsive srcset (480w, 768w, 1200w) & responsive sizes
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

test("probeImageFile ignores percentage/relative SVG units in favor of viewBox and handles comments before <svg>", async () => {
  const { probeImageFile } = await import("../src/images/optimize");
  const svgPct = '<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 800 400"></svg>';
  expect(await probeImageFile(new Blob([svgPct]), "svg")).toEqual({ width: 800, height: 400, format: "svg" });
  const svgComment = `<?xml version="1.0"?><!-- ${"x".repeat(3000)} --><svg viewBox="0 0 640 480"></svg>`;
  expect(await probeImageFile(new Blob([svgComment]), "svg")).toEqual({ width: 640, height: 480, format: "svg" });
});

test("an image that can't be optimized is in the log, ten times a minute at most and without its address", async () => {
  const printed: string[] = [];
  using _error = spyOn(console, "error").mockImplementation((text) => void printed.push(String(text)));
  using _warn = spyOn(console, "warn").mockImplementation(() => {});
  const failures: Record<string, () => Response> = {
    "away.png": () => {
      throw new Error("Unable to connect");
    },
    "gone.png": () => new Response(null, { status: 404 }),
  };
  const route = createImageRoute({
    remoteOrigins: ["https://cdn.example.com"],
    widths: [640],
    fetch: async (url) => failures[String(url).split(/[/?]/)[3]!]!(),
  });
  const ask = async (name: string) => {
    const src = encodeURIComponent(`https://cdn.example.com/${name}?visitor=ann`);
    return (await route(new Request(`https://app.example/_bloodjet/image?src=${src}&w=640`))).status;
  };
  expect(await ask("gone.png")).toBe(404);
  expect(printed).toEqual([]);
  // Whoever waits for the same image is told by the same line.
  expect(await Promise.all([ask("away.png"), ask("away.png")])).toEqual([502, 502]);
  expect(printed).toHaveLength(1);
  expect(printed[0]).toContain("An image from https://cdn.example.com could not be optimized");
  expect(printed[0]).toContain("Caused by: Error: Unable to connect");
  for (let i = 0; i < 20; i++) await ask("away.png");
  // The other tests of this file can have used up some of the ten.
  expect(printed.length).toBeLessThanOrEqual(10);
  expect(printed.join()).not.toContain("visitor=ann");
});
