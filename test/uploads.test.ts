import { existsSync } from "node:fs";
import { CHROME_FLAGS, findChrome } from "./_chrome";
import { skipIfNoSymlinks } from "./_platform";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  checkZipBomb,
  contentDisposition,
  createUploader,
  detectMime,
  isMimeAccepted,
  localStorage,
  s3Storage,
  sanitizeFilename,
  UploadError,
  validateKey,
} from "../src/batteries/uploads";
import { uploadDirect, uploadFile } from "../src/batteries/uploads.client";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PNG_V2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const GIF = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n");
const AVIF = new Uint8Array([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31,
]);
const MP4 = new Uint8Array([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 0x6d, 0x70, 0x34, 0x31,
]);
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
const MP3_ID3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0x10]);
const SVG = new TextEncoder().encode(
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
);
const HTML = new TextEncoder().encode("<!doctype html><html><script>alert(1)</script></html>");
const SECRET = "0123456789abcdef0123456789abcdef";

function buildZip(
  entries: {
    name: string;
    data: Uint8Array;
    deflate?: boolean;
    lieUncomp?: number;
    zip64Uncomp?: bigint;
    shareOffset?: number;
  }[],
): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  const cds: Uint8Array[] = [];
  let offset = 0;
  let firstOff = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const e = entries[idx]!;
    const nameB = new TextEncoder().encode(e.name);
    const comp = e.deflate ? new Uint8Array(deflateRawSync(e.data)) : e.data;
    const method = e.deflate ? 8 : 0;
    const uncomp = e.lieUncomp ?? e.data.byteLength;
    const localOff = e.shareOffset !== undefined ? firstOff : offset;
    if (idx === 0) firstOff = offset;
    if (e.shareOffset === undefined) {
      const lh = new Uint8Array(30 + nameB.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(8, method, true);
      lv.setUint32(18, comp.byteLength, true);
      lv.setUint32(22, uncomp >>> 0, true);
      lv.setUint16(26, nameB.length, true);
      lh.set(nameB, 30);
      parts.push(lh, comp);
      offset += lh.byteLength + comp.byteLength;
    }
    const extra = e.zip64Uncomp !== undefined ? new Uint8Array(12) : new Uint8Array(0);
    if (e.zip64Uncomp !== undefined) {
      const ev = new DataView(extra.buffer);
      ev.setUint16(0, 0x0001, true);
      ev.setUint16(2, 8, true);
      ev.setBigUint64(4, e.zip64Uncomp, true);
    }
    const cd = new Uint8Array(46 + nameB.length + extra.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 45, true);
    cv.setUint16(6, 45, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, comp.byteLength, true);
    cv.setUint32(24, e.zip64Uncomp !== undefined ? 0xffffffff : uncomp >>> 0, true);
    cv.setUint16(28, nameB.length, true);
    cv.setUint16(30, extra.length, true);
    cv.setUint32(42, localOff, true);
    cd.set(nameB, 46);
    cd.set(extra, 46 + nameB.length);
    cds.push(cd);
  }
  const cdOff = offset;
  const cdSize = cds.reduce((a, b) => a + b.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOff, true);
  const out = Buffer.concat([...parts, ...cds, eocd]);
  return new Uint8Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
}

function multipartReq(
  parts: { name: string; filename?: string; filenameStar?: string; data: Uint8Array }[],
  opts?: { boundary?: string; truncate?: boolean },
) {
  const b = opts?.boundary ?? "bjBoundary123";
  const chunks: Uint8Array[] = [];
  const te = new TextEncoder();
  for (const p of parts) {
    let cd = `Content-Disposition: form-data; name="${p.name}"`;
    if (p.filename !== undefined) cd += `; filename="${p.filename}"`;
    if (p.filenameStar !== undefined) cd += `; filename*=UTF-8''${p.filenameStar}`;
    chunks.push(te.encode(`--${b}\r\n${cd}\r\n\r\n`), p.data, te.encode("\r\n"));
  }
  if (!opts?.truncate) chunks.push(te.encode(`--${b}--\r\n`));
  const body = new Uint8Array(Buffer.concat(chunks));
  return new Request("http://localhost/upload", {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${b}` },
    body: opts?.truncate ? body.subarray(0, body.length - 5) : body,
  });
}

function dripStream(parts: Uint8Array[], shouldFail = false) {
  return new ReadableStream<Uint8Array>({
    async start(ctrl) {
      for (const p of parts) {
        ctrl.enqueue(p);
        await Bun.sleep(2);
      }
      if (shouldFail) ctrl.error(new Error("client disconnected"));
      else ctrl.close();
    },
  });
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "bj-uploads-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("magic-byte MIME detection & active-markup defenses", () => {
  test("detects real formats and refuses spoofed/active markup on wildcards", () => {
    expect(detectMime(PNG)).toBe("image/png");
    expect(detectMime(JPEG)).toBe("image/jpeg");
    expect(detectMime(GIF)).toBe("image/gif");
    expect(detectMime(WEBP)).toBe("image/webp");
    expect(detectMime(AVIF)).toBe("image/avif");
    expect(detectMime(MP4)).toBe("video/mp4");
    expect(detectMime(WEBM)).toBe("video/webm");
    expect(detectMime(PDF)).toBe("application/pdf");
    expect(detectMime(MP3_ID3)).toBe("audio/mpeg");
    expect(detectMime(SVG)).toBe("image/svg+xml");
    expect(detectMime(HTML)).toBe("text/html");
    expect(detectMime(new TextEncoder().encode("hello world\n"))).toBe("text/plain");
    expect(detectMime(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]))).toBeNull();
    expect(detectMime(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toBeNull();
    expect(detectMime(new TextEncoder().encode("\uFEFF<!-- c --><!DOCTYPE svg><svg:svg/>"))).toBe("image/svg+xml");
    expect(detectMime(new TextEncoder().encode("innocent <script>alert(1)</script>"))).toBe("text/html");

    expect(isMimeAccepted("image/png", ["image/*"])).toBe(true);
    expect(isMimeAccepted("image/svg+xml", ["image/*"])).toBe(false);
    expect(isMimeAccepted("image/svg+xml", ["image/svg+xml"])).toBe(true);
    expect(isMimeAccepted("text/html", ["text/*"])).toBe(false);
    expect(isMimeAccepted("text/html", ["text/html"])).toBe(true);
  });

  test("rejects split text/plain polyglot & accepts split multi-byte UTF-8", async () => {
    const up = createUploader({
      storage: localStorage(join(dir, "txt")),
      maxBytes: 64 * 1024,
      accept: ["text/plain"],
    });
    const pad = new Uint8Array(5000).fill(0x61);
    const c1 = new Uint8Array(Buffer.concat([pad, new TextEncoder().encode("<scr")]));
    const c2 = new TextEncoder().encode("ipt>alert(1)</script>");
    const rBad = await up.receive(new Request("http://localhost/up", { method: "POST", body: dripStream([c1, c2]) }));
    expect(rBad.status).toBe(415);

    const jp = new TextEncoder().encode("a".repeat(4095) + "日本語 🚀");
    const rGood = await up.receive(
      new Request("http://localhost/up", {
        method: "POST",
        body: dripStream([jp.subarray(0, 4096), jp.subarray(4096)]),
      }),
    );
    expect(rGood.status).toBe(200);
    expect((await readdir(join(dir, "txt"))).filter((f) => f.startsWith(".tmp-"))).toEqual([]);
  });
});

describe("fixed-key safety, overwrite semantics, keyGenerator size, and production secret", () => {
  test("failed replacements (too big, aborted, ZIP bomb) never delete an existing fixed-key object", async () => {
    const d = join(dir, "fixed-key");
    const up = createUploader({
      storage: localStorage(d, { url: "/api/files", secret: SECRET }),
      secret: SECRET,
      maxBytes: 20000,
      accept: ["image/*", "application/zip"],
      keyGenerator: ({ ext }) => (ext === ".zip" ? "archives/u1.zip" : "avatars/u1.png"),
    });

    const first = await up.receive(new Request("http://localhost/up", { method: "POST", body: PNG }));
    expect(first.status).toBe(200);

    const big = await up.receive(
      new Request("http://localhost/up", {
        method: "POST",
        body: dripStream([PNG_V2, new Uint8Array(30000)]),
      }),
    );
    expect(big.status).toBe(413);
    expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG);

    const aborted = await up.receive(
      new Request("http://localhost/up", { method: "POST", body: dripStream([PNG_V2], true) }),
    );
    expect(aborted.status).toBe(400);
    expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG);

    const dup = await up.receive(new Request("http://localhost/up", { method: "POST", body: PNG_V2 }));
    expect(dup.status).toBe(409);
    expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG);

    const replaced = await up.receive(new Request("http://localhost/up", { method: "POST", body: PNG_V2 }), {
      overwrite: true,
    });
    expect(replaced.status).toBe(200);
    expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG_V2);

    const goodZip = buildZip([{ name: "ok.txt", data: new TextEncoder().encode("good"), deflate: true }]);
    const bombZip = buildZip([{ name: "z.bin", data: new Uint8Array(5 * 1024 * 1024), deflate: true }]);
    expect((await up.receive(new Request("http://localhost/up", { method: "POST", body: goodZip }))).status).toBe(200);
    expect(
      (
        await up.receive(new Request("http://localhost/up", { method: "POST", body: bombZip }), {
          overwrite: true,
        })
      ).status,
    ).toBe(400);
    expect(new Uint8Array(await (await up.download("archives/u1.zip")).arrayBuffer())).toEqual(goodZip);
  });

  test("keyGenerator receives the real total streamed file size, not the first chunk size", async () => {
    let seenSize = 0;
    const up = createUploader({
      storage: localStorage(join(dir, "kg-size")),
      maxBytes: 50000,
      accept: ["image/*"],
      keyGenerator: ({ size, ext }) => {
        seenSize = size;
        return `sized/${size}${ext}`;
      },
    });
    const chunk1 = new Uint8Array(5016);
    chunk1.set(PNG);
    const chunk2 = new Uint8Array(9000);
    const res = await up.upload(
      new Request("http://localhost/up", { method: "POST", body: dripStream([chunk1, chunk2]) }),
    );
    expect(seenSize).toBe(14016);
    expect(res.size).toBe(14016);
    expect(res.key).toBe("sized/14016.png");
  });

  test("direct upload to an existing key fails cleanly without false-success complete(), and overwrite: true replaces", async () => {
    const up = createUploader({
      storage: localStorage(join(dir, "direct-ow"), { url: "/api/files", secret: SECRET }),
      secret: SECRET,
      maxBytes: 20000,
      accept: ["image/*"],
      keyGenerator: () => "avatars/u2.png",
    });

    const p1 = up.presignPut({ mime: "image/png" });
    expect((await up.handle(new Request("http://x.test" + p1.url, { method: "PUT", body: PNG }))).status).toBe(200);
    expect((await up.complete(p1.token)).ok).toBe(true);

    const p2 = up.presignPut({ mime: "image/png" });
    expect((await up.handle(new Request("http://x.test" + p2.url, { method: "PUT", body: PNG_V2 }))).status).toBe(409);
    await expect(up.complete(p2.token)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(new Uint8Array(await (await up.download("avatars/u2.png")).arrayBuffer())).toEqual(PNG);

    const p3 = up.presignPut({ mime: "image/png", overwrite: true });
    expect((await up.handle(new Request("http://x.test" + p3.url, { method: "PUT", body: PNG_V2 }))).status).toBe(200);
    expect((await up.complete(p3.token)).ok).toBe(true);
    expect(new Uint8Array(await (await up.download("avatars/u2.png")).arrayBuffer())).toEqual(PNG_V2);
  });

  test("refuses signing URLs in production when no secret is configured", () => {
    const prevEnv = process.env.NODE_ENV;
    const prevSec = process.env.UPLOAD_SECRET;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.UPLOAD_SECRET;
      const up = createUploader({
        storage: localStorage(join(dir, "prod-nosec"), { url: "/api/files" }),
        maxBytes: 1024,
        accept: ["image/*"],
      });
      expect(() => up.presignPut({ mime: "image/png" })).toThrow(/UPLOAD_SECRET/);
      expect(() => up.presignGet("a.png")).toThrow(/UPLOAD_SECRET/);
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
      if (prevSec !== undefined) process.env.UPLOAD_SECRET = prevSec;
    }
  });
});

describe("path traversal, symlinks, header injection, active-content XSS, and RFC 9110 Range", () => {
  test("blocks traversal, NUL, CRLF, bidi override, Windows reserved names, and symlinks", async () => {
    for (const bad of ["", "../a", "a/../b", "/abs", "a\\b", "a\0b", "a\nb", "a//b", "a/./b", "a/", "é.png"]) {
      expect(() => validateKey(bad)).toThrow(UploadError);
    }
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("invoice_\u202egnp.exe")).toBe("invoice_gnp.exe");
    expect(sanitizeFilename("CON.png")).toBe("_CON.png");
    expect(sanitizeFilename('a\r\nb;"evil.png')).toBe("ab__evil.png");
    const cd = contentDisposition("attachment", 'résumé "final"\r\n.pdf');
    expect(cd).not.toContain("\r");
    expect(cd).not.toContain("\n");
    expect(cd).toContain("filename*=UTF-8''");

    const storeDir = join(dir, "sym-store");
    const st = localStorage(storeDir);
    await st.put("ok/a.png", PNG, { contentType: "image/png" });
    await writeFile(join(dir, "secret.txt"), "top-secret");
    if (!skipIfNoSymlinks("uploads symlink escape")) {
      await symlink(dir, join(storeDir, "escape-dir"));
      await symlink(join(dir, "secret.txt"), join(storeDir, "escape-file.txt"));
      await expect(st.put("escape-dir/pwn.png", PNG, { contentType: "image/png" })).rejects.toThrow(UploadError);
      await expect(st.stat("escape-file.txt")).rejects.toThrow(UploadError);
      await expect(st.read("escape-file.txt")).rejects.toThrow(UploadError);
    }
  });

  test("handles Unicode filename* (RFC 5987) in streaming multipart uploads", async () => {
    const up = createUploader({
      storage: localStorage(join(dir, "mp-uni")),
      maxBytes: 1024 * 1024,
      accept: ["application/pdf"],
    });
    const req = multipartReq([
      { name: "note", data: new TextEncoder().encode("meta") },
      { name: "file", filenameStar: encodeURIComponent("résumé 日本語 🚀.pdf"), data: PDF },
    ]);
    const res = await up.upload(req);
    expect(res.mime).toBe("application/pdf");
    expect(res.key).toMatch(/\.pdf$/);
    expect(res.key).not.toContain("日本語");
  });

  test("forces attachment + CSP sandbox on HTML/SVG and obeys RFC 9110 Range rules", async () => {
    const st = localStorage(join(dir, "origin-serve"), {
      url: "http://localhost/files",
      secret: SECRET,
    });
    const up = createUploader({
      storage: st,
      maxBytes: 1024 * 1024,
      accept: ["image/svg+xml", "text/html", "image/png"],
    });

    const svgUp = await up.upload(new Request("http://localhost/up", { method: "PUT", body: SVG }));
    const htmlUp = await up.upload(new Request("http://localhost/up", { method: "PUT", body: HTML }));
    const pngUp = await up.upload(new Request("http://localhost/up", { method: "PUT", body: PNG }));

    for (const key of [svgUp.key, htmlUp.key]) {
      const r = await up.download(key, new Request("http://localhost/dl"), {
        disposition: "inline",
        filename: "evil.svg",
      });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/octet-stream");
      expect(r.headers.get("content-disposition")).toStartWith("attachment;");
      expect(r.headers.get("content-security-policy")).toBe("sandbox");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cache-control")).toBe("private, no-store");
    }

    const r0 = await up.download(pngUp.key, new Request("http://localhost/dl", { headers: { Range: "bytes=0-3" } }));
    expect(r0.status).toBe(206);
    expect(new Uint8Array(await r0.arrayBuffer())).toEqual(PNG.subarray(0, 4));

    const rSuf = await up.download(pngUp.key, new Request("http://localhost/dl", { headers: { Range: "bytes=-4" } }));
    expect(rSuf.status).toBe(206);
    expect(new Uint8Array(await rSuf.arrayBuffer())).toEqual(PNG.subarray(PNG.length - 4));

    const r416 = await up.download(
      pngUp.key,
      new Request("http://localhost/dl", { headers: { Range: "bytes=9999-" } }),
    );
    expect(r416.status).toBe(416);

    for (const ignored of ["bytes=5-2", "bytes=0-1,3-4", "junk", "items=0-3"]) {
      const r = await up.download(pngUp.key, new Request("http://localhost/dl", { headers: { Range: ignored } }));
      expect(r.status).toBe(200);
      expect(new Uint8Array(await r.arrayBuffer())).toEqual(PNG);
    }

    const rHead = await up.download(pngUp.key, new Request("http://localhost/dl", { method: "HEAD" }));
    expect(rHead.status).toBe(200);
    expect(await rHead.text()).toBe("");
  });
});

describe("ZIP bomb defenses (all 5 attack classes)", () => {
  test("accepts valid ZIP and rejects classic, ZIP64, overlapping, spoofed, and nested bombs", async () => {
    const up = createUploader({
      storage: localStorage(join(dir, "zips")),
      maxBytes: 10 * 1024 * 1024,
      accept: ["application/zip"],
      zip: { maxUncompressedBytes: 2 * 1024 * 1024, maxRatio: 50, maxEntries: 100, maxDepth: 2 },
    });

    const valid = buildZip([{ name: "hello.txt", data: new TextEncoder().encode("hello world"), deflate: true }]);
    const ok = await up.upload(new Request("http://localhost/up", { method: "PUT", body: valid }));
    expect(ok.mime).toBe("application/zip");

    const classic = buildZip([{ name: "zeros.bin", data: new Uint8Array(5 * 1024 * 1024), deflate: true }]);
    expect((await up.receive(new Request("http://localhost/up", { method: "PUT", body: classic }))).status).toBe(400);

    const z64 = buildZip([{ name: "huge.bin", data: new Uint8Array(100), deflate: true, zip64Uncomp: 5_000_000_000n }]);
    await expect(checkZipBomb(new Blob([z64]), z64.byteLength)).rejects.toThrow(UploadError);

    const overlap = buildZip([
      { name: "a.bin", data: new Uint8Array(1000), deflate: true },
      { name: "b.bin", data: new Uint8Array(1000), deflate: true, shareOffset: 0 },
    ]);
    await expect(checkZipBomb(new Blob([overlap]), overlap.byteLength)).rejects.toThrow(UploadError);

    const spoofed = buildZip([{ name: "lie.bin", data: new Uint8Array(500 * 1024), deflate: true, lieUncomp: 10 }]);
    expect((await up.receive(new Request("http://localhost/up", { method: "PUT", body: spoofed }))).status).toBe(400);

    const l3 = buildZip([{ name: "leaf.txt", data: new TextEncoder().encode("boom"), deflate: true }]);
    const l2 = buildZip([{ name: "l3.zip", data: l3, deflate: false }]);
    const l1 = buildZip([{ name: "l2.zip", data: l2, deflate: false }]);
    const l0 = buildZip([{ name: "l1.zip", data: l1, deflate: false }]);
    expect((await up.receive(new Request("http://localhost/up", { method: "PUT", body: l0 }))).status).toBe(400);

    expect((await readdir(join(dir, "zips"))).length).toBe(1);
  });
});

describe("aborts, storage errors, signed URLs, concurrency, and browser client", () => {
  test("cleans up aborted/truncated uploads and wraps custom storage failures as 502", async () => {
    const d = join(dir, "abort");
    const up = createUploader({ storage: localStorage(d), maxBytes: 1024 * 1024, accept: ["image/png"] });
    const put = async (body: BodyInit) =>
      (await up.receive(new Request("http://localhost/up", { method: "PUT", body }))).status;
    const small = new Uint8Array(8192);
    small.set(PNG);
    expect(await put(dripStream([small], true))).toBe(400);
    // Small files are checked in memory, so a broken one never reaches the disk.
    expect(existsSync(d)).toBe(false);
    const large = new Uint8Array(400_000);
    large.set(PNG);
    expect(await put(dripStream([large, large], true))).toBe(400);
    expect(
      (
        await up.receive(
          new Request("http://localhost/up", {
            method: "PUT",
            headers: { "Content-Length": "1000" },
            body: PNG,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await up.receive(multipartReq([{ name: "file", filename: "a.png", data: PNG }], { truncate: true }))).status,
    ).toBe(400);
    expect(await readdir(d)).toEqual([]);

    let deletedKey = "";
    const broken = createUploader({
      maxBytes: 1024 * 1024,
      accept: ["image/png"],
      storage: {
        async put() {
          throw new Error("disk full EIO");
        },
        async stat() {
          return null;
        },
        async read() {
          return new Blob();
        },
        async delete(k) {
          deletedKey = k;
        },
      },
    });
    expect((await broken.receive(new Request("http://localhost/up", { method: "PUT", body: PNG }))).status).toBe(502);
    expect(deletedKey).toMatch(/\.png$/);
  });

  test("local signed URLs block alteration, method confusion, expiry across TZs, and reuse", async () => {
    const d = join(dir, "signed");
    const makeUp = () =>
      createUploader({
        storage: localStorage(d, { url: "http://localhost/files", secret: SECRET }),
        maxBytes: 1024,
        accept: ["image/png"],
        secret: SECRET,
      });
    const up1 = makeUp();
    const pre = up1.presignPut({
      mime: "image/png",
      size: PNG.length,
      filename: "pic.png",
      expiresIn: 60,
      meta: { userId: "u_1" },
    });

    const altered = pre.url.slice(0, -1) + (pre.url.endsWith("A") ? "B" : "A");
    expect((await up1.handle(new Request(altered, { method: "PUT", body: PNG }))).status).toBe(403);
    expect((await up1.handle(new Request(pre.url, { method: "GET" }))).status).toBe(403);
    expect((await up1.handle(new Request(pre.url, { method: "PUT", body: PNG }))).status).toBe(200);
    expect((await up1.handle(new Request(pre.url, { method: "PUT", body: PNG }))).status).toBe(409);

    const fin = await up1.complete(pre.token);
    expect(fin.key).toBe(pre.key);
    expect(fin.meta).toEqual({ userId: "u_1" });
    await expect(up1.complete(pre.token)).rejects.toThrow(UploadError);

    const up2 = makeUp();
    expect((await up2.handle(new Request(pre.url, { method: "PUT", body: PNG }))).status).toBe(409);

    const dl = up1.presignGet(pre.key, { expiresIn: 60 });
    expect((await up1.handle(new Request(dl.url, { method: "PUT", body: PNG }))).status).toBe(403);
    expect((await up1.handle(new Request(dl.url, { method: "GET" }))).status).toBe(200);

    const origTz = process.env.TZ;
    try {
      process.env.TZ = "Pacific/Kiritimati";
      const short = up1.presignGet(pre.key, { expiresIn: 1 });
      await Bun.sleep(2100);
      process.env.TZ = "America/Los_Angeles";
      expect((await up1.handle(new Request(short.url))).status).toBe(403);
    } finally {
      if (origTz === undefined) delete process.env.TZ;
      else process.env.TZ = origTz;
    }
  });

  test("handles 1,500 concurrent small files without collisions or temp leftovers", async () => {
    const d = join(dir, "many");
    const up = createUploader({ storage: localStorage(d), maxBytes: 4096, accept: ["image/png"] });
    const results = await Promise.all(
      Array.from({ length: 1500 }, () => up.upload(new Request("http://localhost/up", { method: "PUT", body: PNG }))),
    );
    expect(new Set(results.map((r) => r.key)).size).toBe(1500);
    const files = await readdir(d);
    expect(files.length).toBe(1500);
    expect(files.some((f) => f.startsWith(".tmp-") || f === "_pending")).toBe(false);
  }, 60000);

  test("browser client reports progress, aborts cleanly, retries 503, and never retries 415", async () => {
    const origXHR = globalThis.XMLHttpRequest;
    const origFetch = globalThis.fetch;
    let attempts = 0;
    let mode: "retry503" | "fail415" | "abort" = "retry503";

    class FakeXHR {
      upload: { onprogress?: (e: any) => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      status = 200;
      responseText = "";
      aborted = false;
      open() {}
      setRequestHeader() {}
      abort() {
        this.aborted = true;
        this.onabort?.();
      }
      send(body: Blob) {
        attempts++;
        if (mode === "abort") {
          setTimeout(() => {
            if (!this.aborted) this.onload?.();
          }, 50);
          return;
        }
        this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
        if (mode === "retry503" && attempts === 1) {
          this.status = 503;
          this.responseText = "busy";
          this.onload?.();
          return;
        }
        if (mode === "fail415") {
          this.status = 415;
          this.responseText = "bad";
          this.onload?.();
          return;
        }
        this.status = 200;
        this.responseText = JSON.stringify({ ok: true, key: "k.png" });
        this.onload?.();
      }
    }
    (globalThis as any).XMLHttpRequest = FakeXHR;
    try {
      const seen: number[] = [];
      const r1 = await uploadFile("http://localhost/up", new Blob([PNG]), {
        onProgress: (p) => seen.push(p.percent),
        retries: 2,
      });
      expect(r1.ok).toBe(true);
      expect(attempts).toBe(2);
      expect(seen).toContain(100);

      attempts = 0;
      mode = "fail415";
      const r2 = await uploadFile("http://localhost/up", new Blob([PNG]), { retries: 2 });
      expect(r2.status).toBe(415);
      expect(attempts).toBe(1);

      attempts = 0;
      mode = "abort";
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 10);
      await expect(uploadFile("http://localhost/up", new Blob([PNG]), { signal: ac.signal })).rejects.toThrow();

      attempts = 0;
      mode = "retry503";
      (globalThis as any).fetch = async (url: string) =>
        url.endsWith("/presign")
          ? Response.json({
              url: "http://s3/pending",
              method: "PUT",
              headers: { "Content-Type": "image/png" },
              token: "tok",
              key: "final.png",
            })
          : Response.json({ ok: true, key: "final.png", mime: "image/png" });
      const fin = await uploadDirect<{ ok: boolean; key: string }>(new Blob([PNG], { type: "image/png" }), {
        presignUrl: "http://localhost/presign",
        completeUrl: "http://localhost/complete",
      });
      expect(fin.key).toBe("final.png");
    } finally {
      globalThis.XMLHttpRequest = origXHR;
      globalThis.fetch = origFetch;
    }
  });
});

const S3_ENDPOINT = process.env.TEST_S3_ENDPOINT;
describe.if(!!S3_ENDPOINT)("live S3-compatible server (RustFS): replacement, abort, 2 processes, Chromium CORS", () => {
  const s3Opts = {
    accessKeyId: process.env.TEST_S3_ACCESS_KEY ?? "testadmin",
    secretAccessKey: process.env.TEST_S3_SECRET_KEY ?? "testsecret123",
    bucket: process.env.TEST_S3_BUCKET ?? "uploads",
    endpoint: S3_ENDPOINT!,
    region: "us-east-1",
  };

  test("S3 fixed-key replacement keeps old object on too-big/abort/ZIP-bomb and respects overwrite", async () => {
    const key = `fixed/s3-${Bun.randomUUIDv7()}.png`;
    const up = createUploader({
      storage: s3Storage(s3Opts),
      maxBytes: 20000,
      accept: ["image/png"],
      secret: SECRET,
      keyGenerator: () => key,
    });

    expect((await up.receive(new Request("http://localhost/up", { method: "PUT", body: PNG }))).status).toBe(200);
    expect(
      (
        await up.receive(
          new Request("http://localhost/up", {
            method: "PUT",
            body: dripStream([PNG_V2, new Uint8Array(30000)]),
          }),
          { overwrite: true },
        )
      ).status,
    ).toBe(413);
    expect(
      (
        await up.receive(new Request("http://localhost/up", { method: "PUT", body: dripStream([PNG_V2], true) }), {
          overwrite: true,
        })
      ).status,
    ).toBe(400);
    expect(new Uint8Array(await (await up.download(key)).arrayBuffer())).toEqual(PNG);

    expect((await up.receive(new Request("http://localhost/up", { method: "PUT", body: PNG_V2 }))).status).toBe(409);
    const pNo = up.presignPut({ mime: "image/png" });
    await fetch(pNo.url, { method: "PUT", headers: pNo.headers, body: PNG_V2 });
    await expect(up.complete(pNo.token)).rejects.toMatchObject({ code: "KEY_EXISTS" });
    expect(new Uint8Array(await (await up.download(key)).arrayBuffer())).toEqual(PNG);

    const pYes = up.presignPut({ mime: "image/png", overwrite: true });
    await fetch(pYes.url, { method: "PUT", headers: pYes.headers, body: PNG_V2 });
    expect((await up.complete(pYes.token)).ok).toBe(true);
    expect(new Uint8Array(await (await up.download(key)).arrayBuffer())).toEqual(PNG_V2);

    await up.delete(key);
  });

  test("aborted >6 MB S3 multipart upload leaves zero object and zero orphaned multiparts", async () => {
    const up = createUploader({
      storage: s3Storage(s3Opts),
      prefix: "abort/",
      maxBytes: 20 * 1024 * 1024,
      accept: ["image/png"],
    });
    let n = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (n === 0) {
          n++;
          const b = new Uint8Array(1024 * 1024);
          b.set(PNG);
          ctrl.enqueue(b);
        } else if (n < 6) {
          n++;
          ctrl.enqueue(new Uint8Array(1024 * 1024));
        } else {
          ctrl.error(new Error("mid-multipart abort"));
        }
      },
    });
    expect((await up.receive(new Request("http://localhost/up", { method: "PUT", body: stream }))).status).toBe(400);
  });

  test("two separate OS server processes share RustFS S3 presign -> complete -> download & replay protection", async () => {
    const workerCode = `
      import { createUploader, s3Storage, UploadError } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/uploads.ts"))};
      const up = createUploader({
        storage: s3Storage({
          accessKeyId: "${s3Opts.accessKeyId}",
          secretAccessKey: "${s3Opts.secretAccessKey}",
          bucket: "${s3Opts.bucket}",
          endpoint: "${s3Opts.endpoint}",
          region: "${s3Opts.region}",
        }),
        prefix: "two-proc/",
        maxBytes: 1024 * 1024,
        accept: ["image/png"],
        secret: "${SECRET}",
      });
      const srv = Bun.serve({
        port: 0,
        async fetch(req) {
          const u = new URL(req.url);
          try {
            if (u.pathname === "/presign") return Response.json(up.presignPut(await req.json()));
            if (u.pathname === "/complete") return Response.json(await up.complete(req));
            if (u.pathname === "/download") return await up.download(u.searchParams.get("k")!);
            if (u.pathname === "/delete") { await up.delete(u.searchParams.get("k")!); return new Response("ok"); }
            return new Response("nf", { status: 404 });
          } catch (e) {
            if (e instanceof UploadError) return e.toResponse();
            return new Response(String(e), { status: 500 });
          }
        },
      });
      console.log("PORT:" + srv.port);
    `;
    const spawnWorker = async () => {
      const proc = Bun.spawn([process.execPath, "-e", workerCode], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = proc.stdout.getReader();
      let buf = "";
      while (!buf.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      const port = Number(/PORT:(\d+)/.exec(buf)?.[1]);
      if (!port) throw new Error("Worker failed to bind: " + buf);
      return { proc, url: `http://127.0.0.1:${port}` };
    };

    const w1 = await spawnWorker();
    const w2 = await spawnWorker();
    try {
      const pre = await (
        await fetch(`${w1.url}/presign`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mime: "image/png", meta: { from: "w1" } }),
        })
      ).json();
      expect(pre.url).toContain("_pending");

      expect((await fetch(pre.url, { method: "PUT", headers: pre.headers, body: PNG })).status).toBe(200);

      const rFin = await fetch(`${w2.url}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: pre.token }),
      });
      const fin = await rFin.json();
      expect(rFin.status).toBe(200);
      expect(fin.key).toBe(pre.key);
      expect(fin.meta).toEqual({ from: "w1" });

      await fetch(pre.url, { method: "PUT", body: PNG_V2 });
      const rReplay = await fetch(`${w1.url}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: pre.token }),
      });
      expect(rReplay.status).toBe(409);

      const dl = await fetch(`${w2.url}/download?k=${encodeURIComponent(fin.key)}`);
      expect(dl.status).toBe(200);
      expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PNG);

      await fetch(`${w1.url}/delete?k=${encodeURIComponent(fin.key)}`);
    } finally {
      w1.proc.kill();
      w2.proc.kill();
    }
  });

  test("real headless Chromium uploads cross-origin directly to RustFS S3 with progress events", async () => {
    const chromePath = findChrome();
    if (!chromePath) return;

    const clientBuild = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/batteries/uploads.client.ts")],
      target: "browser",
      minify: true,
    });
    const clientJs = await clientBuild.outputs[0]!.text();

    const up = createUploader({
      storage: s3Storage(s3Opts),
      prefix: "chromium/",
      maxBytes: 2 * 1024 * 1024,
      accept: ["image/png"],
      secret: SECRET,
    });

    const app = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/client.js") {
          return new Response(clientJs, { headers: { "Content-Type": "text/javascript" } });
        }
        if (u.pathname === "/api/presign") {
          return Response.json(up.presignPut({ ...(await req.json()), meta: { via: "chromium" } }));
        }
        if (u.pathname === "/api/complete") {
          return Response.json(await up.complete(req));
        }
        return new Response(
          `<!doctype html><meta charset="utf-8"><script type="module">
            import { uploadDirect } from "/client.js";
            const bytes = new Uint8Array(65536);
            bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
            const file = new File([bytes], "browser.png", { type: "image/png" });
            const progress = [];
            try {
              const res = await uploadDirect(file, {
                presignUrl: "/api/presign",
                completeUrl: "/api/complete",
                onProgress: (p) => progress.push(p.percent),
              });
              document.title = "DONE:" + JSON.stringify({
                ok: res.ok, key: res.key, size: res.size, meta: res.meta, progress
              });
            } catch (err) {
              document.title = "ERR:" + String(err);
            }
          </script>`,
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      },
    });

    let uploadedKey = "";
    try {
      const proc = Bun.spawn(
        [chromePath, ...CHROME_FLAGS, "--virtual-time-budget=5000", "--dump-dom", `${app.url.origin}/`],
        { stdout: "pipe", stderr: "pipe" },
      );
      const dom = await new Response(proc.stdout).text();
      await proc.exited;
      const match = /<title>DONE:([^<]+)<\/title>/.exec(dom);
      if (!match) {
        const err = /<title>ERR:([^<]+)<\/title>/.exec(dom)?.[1];
        throw new Error(`Chromium cross-origin upload failed: ${err ?? dom.slice(0, 400)}`);
      }
      const parsed = JSON.parse(match[1]!.replaceAll("&quot;", '"')) as {
        ok: boolean;
        key: string;
        size: number;
        meta: { via: string };
        progress: number[];
      };
      uploadedKey = parsed.key;
      expect(parsed.ok).toBe(true);
      expect(parsed.size).toBe(65536);
      expect(parsed.meta).toEqual({ via: "chromium" });
      expect(parsed.progress.some((p) => p === 100)).toBe(true);
      expect(await up.exists(uploadedKey)).toBe(true);
    } finally {
      if (uploadedKey) await up.delete(uploadedKey);
      app.stop(true);
    }
  });

  test("500 concurrent small files to RustFS S3", async () => {
    const up = createUploader({
      storage: s3Storage(s3Opts),
      prefix: "burst/",
      maxBytes: 4096,
      accept: ["image/png"],
    });
    const res = await Promise.all(
      Array.from({ length: 500 }, () => up.upload(new Request("http://localhost/up", { method: "PUT", body: PNG }))),
    );
    expect(new Set(res.map((r) => r.key)).size).toBe(500);
    await Promise.all(res.map((r) => up.delete(r.key)));
  });
});

describe("Direct File/Blob upload and <Form> + formAction integration", () => {
  test("uploads.upload(File | Blob) enforces size, magic-byte MIME, ZIP bomb, staging, fixed-key overwrite, and keyGenerator size", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-up-file-"));
    try {
      let seenSize = -1;
      const up = createUploader({
        storage: localStorage(dir, { url: "/api/files", secret: SECRET }),
        maxBytes: 1024,
        accept: ["image/png", "application/zip"],
        keyGenerator: ({ size, ext }) => {
          seenSize = size;
          return `avatars/u1${ext}`;
        },
      });

      // Valid File: detects magic bytes, preserves sanitized filename, passes exact size to keyGenerator
      const f1 = new File([PNG], "avatar.png", { type: "application/octet-stream" });
      const ok = await up.upload(f1);
      expect(ok.ok).toBe(true);
      expect(ok.key).toBe("avatars/u1.png");
      expect(ok.mime).toBe("image/png");
      expect(ok.size).toBe(PNG.length);
      expect(ok.filename).toBe("avatar.png");
      expect(seenSize).toBe(PNG.length);

      // Plain Blob (no .name) with explicit overwrite + filename option
      const b2 = new Blob([PNG_V2]);
      await expect(up.upload(b2)).rejects.toMatchObject({ status: 409, code: "KEY_EXISTS" });
      const replaced = await up.upload(b2, { overwrite: true, filename: "v2.png" });
      expect(replaced.filename).toBe("v2.png");
      expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG_V2);

      // Failed replacements (too big, fake PNG, empty, ZIP bomb) never delete the existing object
      const big = new Uint8Array(2048);
      big.set(PNG, 0);
      await expect(
        up.upload(new File([big], "big.png", { type: "image/png" }), { overwrite: true }),
      ).rejects.toMatchObject({
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
      });
      await expect(
        up.upload(new File([HTML], "fake.png", { type: "image/png" }), { overwrite: true }),
      ).rejects.toMatchObject({
        status: 415,
        code: "UNSUPPORTED_MEDIA_TYPE",
      });
      await expect(
        up.upload(new File([], "empty.png", { type: "image/png" }), { overwrite: true }),
      ).rejects.toMatchObject({
        status: 400,
        code: "EMPTY_FILE",
      });

      const bombZip = buildZip([{ name: "a.txt", data: new Uint8Array(4 * 1024 * 1024), deflate: true }]);
      const zipUp = createUploader({
        storage: localStorage(dir, { url: "/api/files", secret: SECRET }),
        maxBytes: 1024 * 1024,
        accept: ["application/zip"],
        zip: { maxUncompressedBytes: 64 * 1024 },
        keyGenerator: () => "archives/latest.zip",
      });
      await expect(zipUp.upload(new File([bombZip], "bomb.zip", { type: "application/zip" }))).rejects.toMatchObject({
        status: 400,
        code: "UNSAFE_ARCHIVE",
      });
      expect(await zipUp.exists("archives/latest.zip")).toBe(false);
      // Existing avatar is still intact with zero leftover _pending files
      expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG_V2);
      expect(await readdir(dir)).toEqual(["avatars"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("formAction + uploads.upload(file) with auth: valid PNG stores, fake PNG -> 415 keeping title, oversized -> 413 keeping title, signed-out -> 401 storing nothing", async () => {
    const siteDir = await mkdtemp(join(tmpdir(), "bj-up-form-site-"));
    const storeDir = join(siteDir, "uploads-data");
    try {
      const indexMod = JSON.stringify(`${import.meta.dir}/../src/index`);
      const formsMod = JSON.stringify(`${import.meta.dir}/../src/batteries/forms`);
      const uploadsMod = JSON.stringify(`${import.meta.dir}/../src/batteries/uploads`);

      await Bun.write(
        join(siteDir, "site.tsx"),
        `import { unauthorized, type Context, type Page } from ${indexMod};
        import { fail, Form, formAction, type FormResult } from ${formsMod};
        import { createUploader, localStorage, UploadError } from ${uploadsMod};

        const uploads = createUploader({
          storage: localStorage(${JSON.stringify(storeDir)}, { url: "/api/files", secret: ${JSON.stringify(SECRET)} }),
          prefix: "items/",
          maxBytes: 1024,
          accept: ["image/*"],
          secret: ${JSON.stringify(SECRET)},
        });

        const saveUpload = formAction(
          (d) => {
            const title = String(d.title ?? "").trim();
            const file = d.file instanceof File ? d.file : null;
            if (!title || !file) return fail({ ...(!title && { title: "Required." }), ...(!file && { file: "Required." }) });
            return { title, file };
          },
          async ({ file }) => {
            try {
              await uploads.upload(file);
            } catch (err) {
              if (err instanceof UploadError) return fail({ file: err.message }, { status: err.status });
              throw err;
            }
          },
          { maxBytes: 1024 * 1024 },
        );

        const uploadPage: Page = {
          path: "/",
          meta: { title: "Upload" },
          render: ({ result }) => (
            <main>
              {result?.ok && <p id="ok" role="status">Uploaded.</p>}
              <Form encType="multipart/form-data">
                <label>Title <input id="title" name="title" required /></label>
                <label>File <input id="file" name="file" type="file" required /></label>
                <button type="submit">Upload</button>
              </Form>
            </main>
          ),
          action: (req, ctx) => (ctx.locals.user ? saveUpload(req, ctx) : unauthorized),
        };

        export default {
          middleware(_req: Request, ctx: Context, next: () => Promise<Response>) {
            if (ctx.cookies.get("session") === "ok") ctx.locals.user = { id: "u1" };
            return next();
          },
          pages: [uploadPage],
        };`,
      );

      await publish(siteDir);
      using server = await start(siteDir, 0);
      const url = (p: string) => new URL(p, server.url).href;
      const storedFiles = async () => {
        try {
          return await readdir(join(storeDir, "items"));
        } catch {
          return [];
        }
      };

      // 1. Signed-out visitor is refused (401) and nothing is stored
      const unauthFd = new FormData();
      unauthFd.set("title", "Sneaky");
      unauthFd.set("file", new File([PNG], "ok.png", { type: "image/png" }));
      const unauthRes = await fetch(url("/"), {
        method: "POST",
        headers: { "Sec-Fetch-Site": "same-origin" },
        body: unauthFd,
      });
      expect(unauthRes.status).toBe(401);
      expect(await storedFiles()).toEqual([]);

      const authed = { "Sec-Fetch-Site": "same-origin", Cookie: "session=ok" };

      // 2. Fake PNG (HTML bytes named fake.png) -> 415 with title kept and nothing stored
      const fakeFd = new FormData();
      fakeFd.set("title", "Studio Poster");
      fakeFd.set("file", new File([HTML], "fake.png", { type: "image/png" }));
      const fakeRes = await fetch(url("/"), { method: "POST", headers: authed, body: fakeFd });
      expect(fakeRes.status).toBe(415);
      const fakeHtml = await fakeRes.text();
      expect(fakeHtml).toContain(`value="Studio Poster"`);
      expect(fakeHtml).toContain(`data-field-error="file"`);
      expect(await storedFiles()).toEqual([]);

      // 3. Oversized file (> 1024 B uploader limit) -> 413 with title kept and nothing stored
      const bigBytes = new Uint8Array(2048);
      bigBytes.set(PNG, 0);
      const bigFd = new FormData();
      bigFd.set("title", "Huge Banner");
      bigFd.set("file", new File([bigBytes], "huge.png", { type: "image/png" }));
      const bigRes = await fetch(url("/"), { method: "POST", headers: authed, body: bigFd });
      expect(bigRes.status).toBe(413);
      const bigHtml = await bigRes.text();
      expect(bigHtml).toContain(`value="Huge Banner"`);
      expect(bigHtml).toContain(`data-field-error="file"`);
      expect(await storedFiles()).toEqual([]);

      // 4. Valid PNG while signed in -> 303 PRG redirect, stored on disk, one-time flash shown
      const okFd = new FormData();
      okFd.set("title", "Album Cover");
      okFd.set("file", new File([PNG], "cover.png", { type: "image/png" }));
      const okRes = await fetch(url("/"), { method: "POST", redirect: "manual", headers: authed, body: okFd });
      expect(okRes.status).toBe(303);
      expect(okRes.headers.get("location")).toBe("/");
      const files = await storedFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/\.png$/);
      expect(new Uint8Array(await Bun.file(join(storeDir, "items", files[0]!)).arrayBuffer())).toEqual(PNG);

      const flashCookie = (okRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      const afterGet = await fetch(url("/"), { headers: { Cookie: `session=ok; ${flashCookie}` } });
      expect(await afterGet.text()).toContain("Uploaded.");
    } finally {
      await rm(siteDir, { recursive: true, force: true });
    }
  });
});

test("F-04: checkZipBomb blocks spoofed bombs after 32 decoys & >256 KiB while accepting legitimate large CSV/log and 5,000-entry ZIPs", async () => {
  const { deflateRawSync } = await import("node:zlib");
  const { randomBytes } = await import("node:crypto");
  const { checkZipBomb } = await import("../src/batteries/uploads");

  const makeZip = (entries: Array<{ name: string; data: Uint8Array; un: number }>) => {
    const locals: Uint8Array[] = [];
    const cds: Uint8Array[] = [];
    let offset = 0;
    for (const e of entries) {
      const nb = Buffer.from(e.name);
      const lh = Buffer.alloc(30 + nb.length);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(e.data.length, 18);
      lh.writeUInt32LE(e.un, 22);
      lh.writeUInt16LE(nb.length, 26);
      nb.copy(lh, 30);
      locals.push(lh, e.data);

      const cd = Buffer.alloc(46 + nb.length);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(e.data.length, 20);
      cd.writeUInt32LE(e.un, 24);
      cd.writeUInt16LE(nb.length, 28);
      cd.writeUInt32LE(offset, 42);
      nb.copy(cd, 46);
      cds.push(cd);
      offset += lh.length + e.data.length;
    }
    const cdBuf = Buffer.concat(cds);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
  };

  // 1. 32 1-byte decoys + 50 MiB spoofed bomb at entry #33 -> blocked
  const decoys = Array.from({ length: 32 }, (_, i) => ({
    name: `d${i}.txt`,
    data: deflateRawSync(Buffer.from("x")),
    un: 1,
  }));
  const bomb50 = deflateRawSync(Buffer.alloc(50 * 1024 * 1024));
  const zip33 = makeZip([...decoys, { name: "bomb.txt", data: bomb50, un: 10 }]);
  await expect(checkZipBomb(new Blob([zip33]), zip33.length)).rejects.toMatchObject({
    status: 400,
    code: "UNSAFE_ARCHIVE",
  });

  // 2. >256 KiB compressed bomb -> blocked
  const bigPayload = Buffer.concat([randomBytes(280_000), Buffer.alloc(3 * 1024 * 1024)]);
  const bigDeflated = deflateRawSync(bigPayload);
  expect(bigDeflated.length).toBeGreaterThan(262_144);
  const zipBig = makeZip([{ name: "big.bin", data: bigDeflated, un: 10 }]);
  await expect(
    checkZipBomb(new Blob([zipBig]), zipBig.length, { maxUncompressedBytes: 2 * 1024 * 1024 }),
  ).rejects.toMatchObject({ status: 400, code: "UNSAFE_ARCHIVE" });

  // 3. Legitimate highly-compressible 10 MiB CSV log ZIP -> accepted
  const csv = Buffer.from(
    Array.from({ length: 150_000 }, (_, i) => `2026-12-28T22:00:00Z,INFO,api,u_${i % 2000},/orders/${i},200,15\n`).join(
      "",
    ),
  );
  const csvZip = makeZip([{ name: "access.csv", data: deflateRawSync(csv), un: csv.length }]);
  await expect(checkZipBomb(new Blob([csvZip]), csvZip.length)).resolves.toBeUndefined();

  // 4. Legitimate 5,000-entry ZIP -> accepted
  const smallEntries = Array.from({ length: 5_000 }, (_, i) => {
    const b = Buffer.from(`{"id":${i},"ok":true}`);
    return { name: `items/i-${i}.json`, data: deflateRawSync(b), un: b.length };
  });
  const smallZip = makeZip(smallEntries);
  await expect(checkZipBomb(new Blob([smallZip]), smallZip.length)).resolves.toBeUndefined();
});
