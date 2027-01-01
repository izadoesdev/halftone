import { afterEach, describe, expect, test } from "bun:test";
import { rmSafeSync } from "./_platform";
import { mkdtempSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { compileAllowedOrigins, fetchAllowedOrigin, OutboundError, parseExactOrigin } from "../src/core/outbound";
import { loadSafeImage, safeLocalPath } from "../src/images/safe";

const dirs: string[] = [];
const tmpDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSafeSync(dirs.pop()!);
});

describe("Outbound HTTP: exact-origin allowlist, 3xx refusal, timeout, and strict byte cap", () => {
  test("parseExactOrigin & compileAllowedOrigins accept exact http(s) origins and reject wildcards, paths, credentials, and malformed URLs", () => {
    expect(parseExactOrigin("https://cdn.example.com")).toBe("https://cdn.example.com");
    expect(parseExactOrigin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(parseExactOrigin("http://[::1]:3000")).toBe("http://[::1]:3000");

    for (const bad of [
      "",
      "null",
      "https://CDN.EXAMPLE.COM:443",
      "https://cdn.example.com\\evil.com",
      "https://*.example.com",
      "https://cdn.example.com/",
      "https://cdn.example.com/images",
      "https://cdn.example.com?a=1",
      "https://cdn.example.com#frag",
      "https://user:pass@cdn.example.com",
      "ftp://cdn.example.com",
      "file:///etc/passwd",
      "cdn.example.com",
      "https://cdn.example.com https://other.example",
    ]) {
      expect(parseExactOrigin(bad)).toBeNull();
      expect(() => compileAllowedOrigins([bad])).toThrow(/exact http\(s\):\/\/host\[:port\] origin/);
    }
  });

  test("fetchAllowedOrigin enforces exact origin, refuses all 3xx redirects, caps Content-Length + stream bytes, and times out", async () => {
    using srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/ok") return new Response("hello-outbound", { status: 200 });
        if (p === "/redir") return new Response(null, { status: 302, headers: { Location: "/ok" } });
        if (p === "/redir-307") return new Response(null, { status: 307, headers: { Location: "/ok" } });
        if (p === "/declared-big") {
          return new Response("x".repeat(4096), { status: 200, headers: { "Content-Length": "4096" } });
        }
        if (p === "/stream-big") {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new Uint8Array(600));
                c.enqueue(new Uint8Array(600));
                c.close();
              },
            }),
            { status: 200 },
          );
        }
        if (p === "/slow") {
          await Bun.sleep(400);
          return new Response("late");
        }
        return new Response("missing", { status: 404 });
      },
    });

    const allowed = compileAllowedOrigins([srv.url.origin]);

    const ok = await fetchAllowedOrigin(new URL("/ok", srv.url), allowed);
    expect(ok.status).toBe(200);
    expect(new TextDecoder().decode(ok.bytes)).toBe("hello-outbound");

    // Disallowed origin fails closed with 403
    await expect(fetchAllowedOrigin(new URL("https://evil.example/ok"), allowed)).rejects.toMatchObject({
      status: 403,
    });

    // Credentials in URL refused with 400
    await expect(
      fetchAllowedOrigin(new URL(`http://user:pass@127.0.0.1:${srv.port}/ok`), allowed),
    ).rejects.toMatchObject({ status: 400 });

    // Any 3xx redirect refused with 403
    await expect(fetchAllowedOrigin(new URL("/redir", srv.url), allowed)).rejects.toMatchObject({ status: 403 });
    await expect(fetchAllowedOrigin(new URL("/redir-307", srv.url), allowed)).rejects.toMatchObject({ status: 403 });

    // Content-Length cap and streaming byte cap both reject with 413
    await expect(
      fetchAllowedOrigin(new URL("/declared-big", srv.url), allowed, { maxBytes: 1024 }),
    ).rejects.toMatchObject({ status: 413 });
    const pull = () => {
      throw new Error("It was read");
    };
    const body = new ReadableStream({ pull }, { highWaterMark: 0 });
    const declaresTooMuch = async () => new Response(body, { headers: { "Content-Length": "4096" } });
    await expect(
      fetchAllowedOrigin(srv.url, allowed, { maxBytes: 1024, fetch: declaresTooMuch }),
    ).rejects.toMatchObject({ status: 413 });
    await expect(
      fetchAllowedOrigin(new URL("/stream-big", srv.url), allowed, { maxBytes: 1024 }),
    ).rejects.toMatchObject({
      status: 413,
    });

    // Timeout rejects with 504
    await expect(fetchAllowedOrigin(new URL("/slow", srv.url), allowed, { timeoutMs: 80 })).rejects.toMatchObject({
      status: 504,
    });

    // Upstream 404 preserves 404
    await expect(fetchAllowedOrigin(new URL("/nope", srv.url), allowed)).rejects.toMatchObject({ status: 404 });
  });

  test("safeLocalPath and loadSafeImage enforce local confinement, option errors, exact remoteOrigins, and raster bounds", async () => {
    const dir = tmpDir("bj-safe-img-");
    const outside = tmpDir("bj-outside-");
    const png = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const hugeHeader = new Uint8Array(png);
    new DataView(hugeHeader.buffer).setUint32(16, 5000);
    new DataView(hugeHeader.buffer).setUint32(20, 5000);

    writeFileSync(join(dir, "ok.png"), png);
    writeFileSync(join(dir, "bomb.png"), hugeHeader);
    const smallAvif = "000000106674797061766973000000000000001469737065000000000000000100000001";
    writeFileSync(join(dir, "small.avif"), Buffer.from(smallAvif, "hex"));
    writeFileSync(join(dir, "bad.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    writeFileSync(join(outside, "secret.png"), png);
    symlinkSync(join(outside, "secret.png"), join(dir, "escape.png"));
    writeFileSync(join(dir, ".hidden.png"), png);
    symlinkSync(join(dir, ".hidden.png"), join(dir, "shown.png"));

    expect(safeLocalPath("./ok.png", dir)).toContain("ok.png");
    expect(() => safeLocalPath("../outside", dir)).toThrow(OutboundError);
    expect(() => safeLocalPath("/.env", dir)).toThrow(OutboundError);
    expect(() => safeLocalPath("./escape.png", dir)).toThrow("escapes root");
    expect(() => safeLocalPath("./shown.png", dir)).toThrow("Blocked local path");
    expect(() => safeLocalPath("./missing.png", dir)).toThrow(OutboundError);

    expect((await loadSafeImage("./ok.png", { root: dir })).byteLength).toBeGreaterThan(0);
    await expect(loadSafeImage("./bad.svg", { root: dir })).rejects.toMatchObject({ status: 415 });
    await expect(loadSafeImage("./bomb.png", { root: dir })).rejects.toMatchObject({ status: 413 });
    // Its screen is 1x1, and its picture 30000x30000. As two frames the image server would pass it on.
    const gif = "474946383961010001008000000000000000002c0000000030753075000202440100";
    writeFileSync(join(dir, "frame.gif"), Buffer.from(`${gif}${gif.slice(38)}3b`, "hex"));
    await expect(loadSafeImage("./frame.gif", { root: dir })).rejects.toMatchObject({ status: 413 });
    // It says 1x1, and what follows can hold a picture of any size.
    await expect(loadSafeImage("./small.avif", { root: dir })).rejects.toMatchObject({ status: 415 });
    // More than fits in memory, so it can only be refused before it is read. Windows would need the space on the disk.
    if (process.platform !== "win32") {
      writeFileSync(join(dir, "huge.png"), png);
      truncateSync(join(dir, "huge.png"), 2 ** 33);
      await expect(loadSafeImage("./huge.png", { root: dir })).rejects.toMatchObject({ status: 413 });
    }
    await expect(loadSafeImage("https://cdn.example.com/a.png", { root: dir })).rejects.toMatchObject({ status: 403 });

    // Runtime errors for unsupported options
    await expect(
      loadSafeImage("https://cdn.example.com/a.png", { remotePatterns: [{ hostname: "cdn.example.com" }] } as never),
    ).rejects.toThrow(/remoteOrigins/);
    await expect(
      loadSafeImage("https://cdn.example.com/a.png", { allowedHosts: ["cdn.example.com"] } as never),
    ).rejects.toThrow(/remoteOrigins/);
  });
});
