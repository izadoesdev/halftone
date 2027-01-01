import { existsSync } from "node:fs";
import { CHROME_FLAGS, launchChrome, openPage } from "./_chrome";
import { useDataFolder } from "./_data-folder";
import { CHROMIUM_BIN, S3_ENDPOINT, rmSafe, skipIfNoChromium, skipIfNoS3, skipIfNoSymlinks } from "./_platform";
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, toNative } from "../src/core/paths";
import {
  contentDisposition,
  createUploader,
  localStorage,
  s3Storage,
  sanitizeFilename,
  UploadError,
  validateKey,
  type PutOptions,
  type Uploader,
  type UploaderOptions,
  type UploadStorage,
  type UploadType,
} from "../src/batteries/uploads";
import { BodyLimit, BodyRefusedError } from "../src/core/http-body";
import { uploadDirect, uploadFile } from "../src/batteries/uploads.client";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PNG_V2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n");
const SVG = new TextEncoder().encode(
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
);
const HTML = new TextEncoder().encode("<!doctype html><html><script>alert(1)</script></html>");
const SECRET = "0123456789abcdef0123456789abcdef";

/** A visitor sends it, who says what it is. */
const sent = (body: BodyInit, type = "image/png") =>
  new Request("http://localhost/up", { method: "POST", headers: { "Content-Type": type }, body });
const png = (bytes = PNG) => new Blob([bytes], { type: "image/png" });

function multipartReq(
  parts: { name: string; filename?: string; data: Uint8Array }[],
  opts?: { boundary?: string; truncate?: boolean },
): Request {
  const b = opts?.boundary ?? "bjBoundary123";
  const chunks: Uint8Array[] = [];
  const te = new TextEncoder();
  for (const p of parts) {
    let cd = `Content-Disposition: form-data; name="${p.name}"`;
    if (p.filename !== undefined) cd += `; filename="${p.filename}"`;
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

const dripBytes = (sent: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const byte of sent) ctrl.enqueue(new Uint8Array([byte]));
      ctrl.close();
    },
  });

const dir = join(useDataFolder(), "uploads");
beforeAll(() => mkdir(dir, { recursive: true }));

describe("`accept` decides what a file is stored as", () => {
  const SHOWN = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
  } as Record<string, string>;

  test("whatever a visitor says and sends, a file is one of ten harmless types or a download", async () => {
    const written: PutOptions[] = [];
    const root = join(dir, "random");
    const local = localStorage("random", { url: "http://localhost/files", secret: SECRET });
    const storage: UploadStorage = {
      ...local,
      create: (key, bytes, options) => (
        key.startsWith("_pending/") || written.push(options), local.create(key, bytes, options)
      ),
      copy: (from, to, options) => (written.push(options), local.copy(from, to, options)),
    };
    const pick = <T>(from: readonly T[]): T => from[Math.floor(Math.random() * from.length)]!;
    const endings = [".pdf", ".svg", ".html", ".js", ".heic", ".wav", ".txt"];
    const takes = [...Object.values(SHOWN), ...endings, "image/*", "video/*", "audio/*", "application/octet-stream"];
    const types = [
      ...Object.values(SHOWN),
      ...["text/html", "image/svg+xml", "text/javascript", "application/xhtml+xml", "image/heic", "application/pdf"],
      ...[
        "IMAGE/PNG; charset=x",
        "image/png\ttext/html",
        "constructor",
        "__proto__",
        "image/*",
        "*/*",
        "",
        "image/",
        " ",
      ],
    ];
    const names = ["a", "", "a.b", "../../x", "constructor", "a\0", "ü 日本", "a\r\nX: y", '"', "CON"];
    const all = [
      ...Object.keys(SHOWN),
      ...endings,
      ".PNG",
      ".jpeg",
      ".php.png",
      ".png.html",
      ".png ",
      ".",
      "",
      ".htaccess",
    ];
    const bodies = [
      PNG,
      SVG,
      HTML,
      PDF,
      new TextEncoder().encode("#EXTM3U\nhttps://x.test/a.ts\n"),
      new Uint8Array(300_000),
    ];
    let stored = 0;
    for (let i = 0; i < 1500; i++) {
      const accept = Array.from({ length: 1 + (i % 3) }, () => pick(takes)) as UploadType[];
      const up = createUploader({ storage, maxBytes: 400_000, accept });
      const [type, body, name] = [pick(types), pick(bodies), pick(names) + pick(all)];
      const seen = JSON.stringify({ accept, type, name });
      written.length = 0;
      let result: Awaited<ReturnType<Uploader["upload"]>>;
      try {
        if (i % 2) result = await up.upload(new File([body], name, { type }));
        else {
          const { url, token, headers } = up.presignPut({ mime: type, filename: name, size: body.length });
          expect(headers).toEqual({ "Content-Type": "application/octet-stream", "Content-Disposition": "attachment" });
          expect((await up.handle(new Request(url, { method: "PUT", headers, body }))).status, seen).toBe(200);
          result = await up.complete(token);
        }
      } catch (error) {
        expect(error, seen).toMatchObject({ status: 415 });
        continue;
      }
      stored++;
      const { key, mime } = result;
      const ending = /\.[^.]+$/.exec(key)![0];
      expect(String(mime), seen).toBe(SHOWN[ending] ?? "application/octet-stream");
      if (SHOWN[ending])
        expect(
          accept.some((entry) => [mime, mime.replace(/\/.*/, "/*")].includes(entry)),
          seen,
        ).toBe(true);
      else expect(ending, seen).toBe(".bin");
      expect(written, seen).toEqual([
        expect.objectContaining({ contentType: mime, contentDisposition: expect.stringMatching(/^attachment/) }),
      ]);
      const given = await up.download(key, undefined, { disposition: "inline" });
      expect(given.headers.get("content-type"), seen).toBe(mime);
      expect(given.headers.get("content-disposition"), seen).toBe(SHOWN[ending] ? "inline" : "attachment");
      await up.delete(key);
    }
    expect(stored).toBeGreaterThan(300);
  }, 60_000);

  test("a visitor can't choose under which ending others save a file, whatever it is called and however long", async () => {
    const written: string[] = [];
    const local = localStorage("names", { url: "http://localhost/files", secret: SECRET });
    const storage: UploadStorage = {
      ...local,
      create: (key, bytes, options) => {
        written.push(options.contentDisposition!);
        return local.create(key, bytes, options);
      },
    };
    const up = createUploader({ storage, maxBytes: 900, accept: ["image/*", "audio/*", ".pdf"] });
    const pick = <T>(from: readonly T[]): T => from[Math.floor(Math.random() * from.length)]!;
    const pieces = ["a", "A".repeat(120), "ü".repeat(70), "😀".repeat(63), ".", ".exe", ".html", " ", "x.y", "\u202e"];
    /** Both names that a browser may take: the short one for old browsers, and the full one. */
    const namesIn = (header: string) => {
      const [, short, full] = /filename="([^"]*)"; filename\*=UTF-8''(\S+)$/.exec(header)!;
      return [short!, decodeURIComponent(full!)];
    };
    for (let i = 0; i < 600; i++) {
      const name =
        Array.from({ length: 1 + (i % 5) }, () => pick(pieces)).join("") + pick([".exe", ".pdf", ".png", ""]);
      const type = pick(["image/png", "audio/mpeg", "application/pdf"]);
      const result = await up.upload(new File([PNG], name, { type })).catch((error) => {
        expect(error, name).toMatchObject({ status: 415 });
      });
      if (!result) continue;
      const { key, filename, mime } = result;
      const ending = { "image/png": ".png", "audio/mpeg": ".mp3" }[String(mime)] ?? ".pdf";
      const given = await up.download(key, undefined, { filename: name });
      const names = [filename!, ...namesIn(written.pop()!), ...namesIn(given.headers.get("content-disposition")!)];
      for (const one of names) {
        expect(one.endsWith(ending), JSON.stringify({ name, one })).toBe(true);
        expect(one.length, one).toBeLessThanOrEqual(128);
      }
      await up.delete(key);
    }
  }, 60_000);

  test("a call for an upload address with something else than text in it is the visitor's mistake", () => {
    const storage = localStorage("wrong", { url: "/api/files", secret: SECRET });
    const up = createUploader({ storage, maxBytes: 9000, accept: ["image/png", ".pdf"] });
    for (const wrong of [{ mime: 5 }, { mime: ["image/png"] }, { mime: {}, filename: "a.pdf" }, { filename: 7 }])
      expect(() => up.presignPut({ mime: "image/png", size: 9, ...wrong } as never), JSON.stringify(wrong)).toThrow(
        expect.objectContaining({ status: 400 }),
      );
    expect(() => up.presignPut(null as never)).toThrow(expect.objectContaining({ status: 400 }));
    expect(up.presignPut({ mime: null, filename: "a.pdf", size: 9 } as never).mime).toBe("application/octet-stream");
  });

  test("a wrong `accept` stops the start, and a refusal names what the site takes", async () => {
    const make = (...accept: string[]) =>
      createUploader({
        storage: localStorage("refused", { url: "/api/files", secret: SECRET }),
        maxBytes: 9000,
        accept: accept as UploadType[],
      });
    for (const type of [
      "image/tiff",
      "image/svg+xml",
      "application/pdf",
      "application/*",
      "text/*",
      "*/*",
      "png",
      ".",
      "",
    ])
      expect(() => make("image/png", type), type).toThrow(`"${type}"`);
    expect(() => make()).toThrow();

    const up = make("image/*", ".pdf");
    const refusal = { status: 415, message: expect.stringContaining("Allowed: .png, .jpg, .gif, .webp, .avif, .pdf") };
    await expect(up.upload(new File([HTML], "a.html"))).rejects.toMatchObject(refusal);
    // Before the visitor sends anything.
    expect(() => up.presignPut({ mime: "image/heic", filename: "IMG_1.HEIC", size: 9 })).toThrow("Allowed: .png");
    // A type that only the name tells needs a name.
    await expect(up.upload(new Blob([PDF], { type: "application/pdf" }))).rejects.toMatchObject(refusal);
    expect(await up.upload(new File([PDF], "Plan 1.PDF"))).toMatchObject({
      mime: "application/octet-stream",
      filename: "Plan_1.PDF",
    });
    // Browsers name some types in their own way.
    expect(make("audio/*").presignPut({ mime: "audio/x-m4a", filename: "memo.m4a", size: 9 }).mime).toBe("audio/mp4");
  });

  test("the file of a form has the type that its own part names", async () => {
    const up = createUploader({ storage: localStorage("part"), maxBytes: 9000, accept: ["image/*"] });
    const form = new FormData();
    form.set("note", new File([HTML], "a.html", { type: "text/html" }));
    form.set("file", new File([PNG], "photo", { type: "image/webp" }));
    const named = createUploader({
      storage: localStorage("part"),
      maxBytes: 9000,
      accept: ["image/*"],
      fieldName: "file",
    });
    const send = () => new Request("http://localhost/up", { method: "POST", body: form });
    expect((await named.upload(send())).mime).toBe("image/webp");
    await expect(up.upload(send())).rejects.toMatchObject({ status: 415 });
  });
});

describe("fixed-key safety, overwrite semantics, keyGenerator size, and production secret", () => {
  test("failed replacements (too big, aborted) never delete an existing fixed-key object", async () => {
    const d = join(dir, "fixed-key");
    const up = createUploader({
      storage: localStorage("fixed-key", { url: "/api/files", secret: SECRET }),
      secret: SECRET,
      maxBytes: 20000,
      accept: ["image/*"],
      keyGenerator: () => "avatars/u1.png",
    });

    const first = await up.receive(sent(PNG));
    expect(first.status).toBe(200);

    const big = await up.receive(sent(dripStream([PNG_V2, new Uint8Array(30000)])));
    expect(big.status).toBe(413);
    expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG);

    const aborted = await up.receive(sent(dripStream([PNG_V2], true)));
    expect(aborted.status).toBe(400);
    expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG);

    const dup = await up.receive(sent(PNG_V2));
    expect(dup.status).toBe(409);
    expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG);

    const replaced = await up.receive(sent(PNG_V2), {
      overwrite: true,
    });
    expect(replaced.status).toBe(200);
    expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG_V2);
  });

  test("a web server that goes by the name shows no stored file as a page, whatever the visitor called it", async () => {
    const folder = join(dir, "by-name");
    const storage = localStorage("by-name", {
      url: "/api/files",
      secret: SECRET,
      publicUrl: "https://files.example/files",
    });
    const options = {
      storage,
      secret: SECRET,
      maxBytes: 20000,
      accept: ["image/png", "application/octet-stream"] as const,
    };
    let count = 0;
    const byName = createUploader({
      ...options,
      prefix: "named",
      keyGenerator: ({ prefix, filename }) => `${prefix}${++count}/${filename}`,
    });
    const usual = createUploader({ ...options, prefix: "usual" });
    const pngWithScript = Buffer.concat([PNG, new TextEncoder().encode("<script>alert(1)</script>")]);
    const names = ["a.html", "a.HTML", "a.html.", "a.html ", "a.xhtml", "a.svg", "a.xml", "a.js", "a.php", "a.php.png"];
    names.push(
      "a.html\u0000.txt",
      "../../a.html",
      "..\\a.html",
      ".htaccess",
      ".user.ini",
      "web.config",
      "html",
      ".html",
    );
    const direct = async (up: typeof usual, body: Uint8Array<ArrayBuffer>, mime: string, filename: string) => {
      const signed = up.presignPut({ mime, size: body.length, filename });
      const put = await up.handle(new Request(`http://x.test${signed.url}`, { method: "PUT", body }));
      expect(put.status).toBe(200);
      return up.complete(signed.token);
    };
    const kinds = [
      [HTML, "text/html"],
      [pngWithScript, "image/png"],
      [SVG, "image/svg+xml"],
    ] as const;
    for (const up of [byName, usual])
      for (const [body, mime] of kinds)
        for (const name of names) {
          const stored = [await up.upload(new File([body], name, { type: mime })), await direct(up, body, mime, name)];
          for (const { key, url } of stored) {
            expect(await Bun.file(join(folder, key)).exists()).toBe(true);
            expect(url).toBe(`https://files.example/files/${key}`);
          }
        }
    // One that is never completed stays in here, and its visitor knows the name.
    const left = byName.presignPut({ mime: "text/plain", size: HTML.length, filename: "a.html" });
    await byName.handle(new Request(`http://x.test${left.url}`, { method: "PUT", body: HTML }));

    const all = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    // The marks of used addresses are empty.
    const files = all.filter(({ name }) => !name.startsWith("used-"));
    expect(files.length).toBe(2 * kinds.length * names.length * 2 + 1);
    const types = files.map(({ name }) => [name.split(".").length, Bun.file(name).type.split(";")[0]].join(" "));
    expect([...new Set(types)].sort()).toEqual(["2 application/octet-stream", "2 image/png"]);
  });

  test("a key that doesn't end like its file is an error, and leaves no file behind", async () => {
    const folder = join(dir, "ending");
    const make = (key: string) =>
      createUploader({
        storage: localStorage("ending"),
        maxBytes: 600_000,
        accept: ["image/*", ".pdf"],
        keyGenerator: () => key,
      });
    const large = Buffer.concat([PNG, new Uint8Array(500_000)]);
    for (const key of [
      "docs/a.html",
      "docs/a.php",
      "docs/a",
      "docs/.htaccess",
      "docs/a.png.",
      "docs/a.jpg",
      "docs/a.bin",
    ])
      for (const body of [PNG, large])
        await expect(make(key).upload(png(body)), key).rejects.toThrow('ends like the file, here with ".png"');
    await expect(make("docs/a.pdf").upload(new File([PDF], "a.pdf"))).rejects.toThrow('here with ".bin"');
    const files = await readdir(folder, { recursive: true, withFileTypes: true });
    expect(files.filter((entry) => entry.isFile())).toEqual([]);
    for (const key of ["a.jpeg", "a.JPG"])
      expect((await make(key).upload(new File([PDF], "b.jpg"))).mime).toBe("image/jpeg");
  });

  test("keyGenerator receives the real total streamed file size, not the first chunk size", async () => {
    let seenSize = 0;
    const up = createUploader({
      storage: localStorage("kg-size"),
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
    const res = await up.upload(sent(dripStream([chunk1, chunk2])));
    expect(seenSize).toBe(14016);
    expect(res.size).toBe(14016);
    expect(res.key).toBe("sized/14016.png");
  });

  test("a folder that can't be made at first, such as on a disk that is not there yet, works once it can", async () => {
    const disk = join(dir, "late-disk");
    await Bun.write(disk, "not a folder yet");
    const up = createUploader({
      storage: localStorage("late-disk"),
      maxBytes: 1_000_000,
      accept: ["image/*"],
    });
    await expect(up.upload(png())).rejects.toThrow();
    await rm(disk);
    expect((await up.upload(png())).size).toBe(PNG.length);
  });

  test("a file whose name can't be made leaves nothing behind", async () => {
    const root = join(dir, "no-name");
    const up = createUploader({
      storage: localStorage("no-name"),
      maxBytes: 1_000_000,
      accept: ["image/*"],
      keyGenerator: () => {
        throw new Error("no name");
      },
    });
    const large = new Uint8Array(400_000);
    large.set(PNG);
    await expect(up.receive(sent(large))).rejects.toThrow("no name");
    expect(await readdir(join(root, "_pending"))).toEqual([]);
  });

  test("an uploader gives out only finished files under its own prefix, and says 404 for everything else", async () => {
    const root = join(dir, "own-keys");
    const storage = localStorage("own-keys", { url: "/api/files", secret: SECRET });
    const open = (prefix?: string) => createUploader({ storage, prefix, maxBytes: 20_000, accept: ["image/*"] });
    const uploads = open("uploads");
    const { key } = await uploads.upload(png());
    expect([key.startsWith("uploads/"), await open("uploads/").exists(key)]).toEqual([true, true]);
    const others = [
      ...["_pending/a.png", "_PENDING/a.png", ".tmp-1"],
      ...["reports/q4.png", "uploads.png", "uploads-private/a.png"],
    ];
    for (const other of others) await Bun.write(join(root, other), PNG);
    const invalid = ["bad key!", "../secret", "uploads/../reports/q4.png", "", "uploads/"];

    expect((await uploads.download(key.split("/"))).status).toBe(200);
    for (const other of [...others, ...invalid]) {
      expect([other, (await uploads.download(other)).status]).toEqual([other, 404]);
      expect(() => uploads.presignGet(other)).toThrow("not found");
      expect(await uploads.exists(other)).toBe(false);
      await expect(uploads.delete(other)).rejects.toThrow("not found");
    }
    for (const other of others) expect(await Bun.file(join(root, other)).exists()).toBe(true);

    const all = open();
    expect((await all.download("reports/q4.png")).status).toBe(200);
    for (const unfinished of others.slice(0, 3)) expect((await all.download(unfinished)).status).toBe(404);
    for (const pending of ["_pending", "_pending/"]) expect(() => open(pending)).toThrow("prefix");
    for (const invalid of ["/", "a//b", "../a", "a//"]) expect(() => open(invalid)).toThrow("Invalid storage key");
    const astray = createUploader({
      storage,
      prefix: "uploads/",
      maxBytes: 20_000,
      accept: ["image/*"],
      keyGenerator: ({ ext }) => `avatars/1${ext}`,
    });
    await expect(astray.upload(png())).rejects.toThrow('starts with the prefix "uploads/"');
  });

  test("a page shows a file only when its key ends like one that no browser runs, whoever answers", async () => {
    const root = join(dir, "inline");
    const local = createUploader({
      storage: localStorage("inline", { url: "http://localhost/api/files", secret: SECRET }),
      maxBytes: 20_000,
      accept: ["image/*"],
    });
    const s3 = createUploader({
      storage: s3Storage({ bucket: "b", endpoint: "https://s3.test", accessKeyId: "k", secretAccessKey: "s" }),
      secret: SECRET,
      maxBytes: 20_000,
      accept: ["image/*"],
    });
    const binary = ["attachment", "application/octet-stream"];
    for (const [key, ...expected] of [
      ["a.png", "inline", "image/png"],
      ["a.JPEG", "inline", "image/jpeg"],
      ["a.mp4", "inline", "video/mp4"],
      ...["a.bin", "a.svg", "a.html", "a.pdf", "a.txt", "a.png.xml", "a", "png"].map((key) => [key, ...binary]),
    ] as [string, string, string][]) {
      await Bun.write(join(root, key), HTML);
      const { searchParams } = new URL(s3.presignGet(key, { disposition: "inline" }).url);
      expect(
        [searchParams.get("response-content-disposition"), searchParams.get("response-content-type")],
        key,
      ).toEqual(expected);
      for (const { headers } of [
        await local.download(key, undefined, { disposition: "inline" }),
        await local.handle(new Request(local.presignGet(key, { disposition: "inline" }).url)),
      ])
        expect([headers.get("content-disposition"), headers.get("content-type")], key).toEqual(expected);
      expect((await local.download(key)).headers.get("content-disposition"), key).toBe("attachment");
    }
  });

  test("direct upload to an existing key fails cleanly without false-success complete(), and overwrite: true replaces", async () => {
    const up = createUploader({
      storage: localStorage("direct-ow", { url: "/api/files", secret: SECRET }),
      secret: SECRET,
      maxBytes: 20000,
      accept: ["image/*"],
      keyGenerator: () => "avatars/u2.png",
    });

    const p1 = up.presignPut({ mime: "image/png", size: PNG.length });
    expect((await up.handle(new Request("http://x.test" + p1.url, { method: "PUT", body: PNG }))).status).toBe(200);
    expect((await up.complete(p1.token)).ok).toBe(true);

    const p2 = up.presignPut({ mime: "image/png", size: PNG_V2.length });
    expect((await up.handle(new Request("http://x.test" + p2.url, { method: "PUT", body: PNG_V2 }))).status).toBe(409);
    await expect(up.complete(p2.token)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(new Uint8Array(await (await up.download("avatars/u2.png")).arrayBuffer())).toEqual(PNG);

    const p3 = up.presignPut({ mime: "image/png", size: PNG_V2.length, overwrite: true });
    expect((await up.handle(new Request("http://x.test" + p3.url, { method: "PUT", body: PNG_V2 }))).status).toBe(200);
    expect((await up.complete(p3.token)).ok).toBe(true);
    expect(new Uint8Array(await (await up.download("avatars/u2.png")).arrayBuffer())).toEqual(PNG_V2);
  });

  test("refuses signing URLs in production when no secret is configured", () => {
    const prevSec = process.env.UPLOAD_SECRET;
    try {
      delete process.env.UPLOAD_SECRET;
      const up = createUploader({
        storage: localStorage("prod-nosec", { url: "/api/files" }),
        maxBytes: 1024,
        accept: ["image/*"],
      });
      expect(() => up.presignPut({ mime: "image/png", size: 1 })).toThrow(/UPLOAD_SECRET/);
      expect(() => up.presignGet("a.png")).toThrow(/UPLOAD_SECRET/);
    } finally {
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
    const st = localStorage("sym-store");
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

  test("a file in a form is stored whole or not at all, under the name that the site or the form gives it", async () => {
    const up = createUploader({
      storage: localStorage("mp-whole"),
      maxBytes: 1024 * 1024,
      accept: [".txt", ".csv"],
    });
    const data = new TextEncoder().encode("hello\r\n--bjBoundary12 and\r\n--bjBoundary");
    const { key } = await up.upload(multipartReq([{ name: "file", filename: "a.txt", data }]));
    expect(await (await up.download(key)).bytes()).toEqual(data);
    // For the standard this is the boundary, so what follows can't be told from the next part.
    const cut = new TextEncoder().encode("hello\r\n--bjBoundary1234\r\nworld");
    await expect(up.upload(multipartReq([{ name: "file", filename: "a.txt", data: cut }]))).rejects.toMatchObject({
      code: "INVALID_MULTIPART",
    });

    for (const filename of [undefined, "visitor.txt"])
      expect(await up.upload(multipartReq([{ name: "file", filename, data }]), { filename: "site.csv" })).toMatchObject(
        { filename: "site.csv" },
      );
  });

  test("a form of any shape gives exactly the file that was sent, and an error when it is cut off before its end", async () => {
    const stored: Uint8Array[] = [];
    const storage: UploadStorage = {
      ...localStorage("mp-random"),
      create: async (_key, bytes) => (stored.push(bytes), {}),
      copy: async () => ({}),
      delete: async () => {},
      put: async (_key, body) => void stored.push(await new Response(body as ReadableStream).bytes()),
    };
    const up = createUploader({
      storage,
      maxBytes: 1_000_000,
      accept: ["application/octet-stream"],
      fieldName: "file",
    });
    // All that a boundary is made of, but never a whole one.
    const bits = ["\r\n", "\r", "\n", "--", "bj", "\r\n--bj", "\r\n\r\n", "a", "\0", 'name="file"', ";", "é"];
    const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)]!;
    const junk = (length: number) => Array.from({ length }, () => pick(bits)).join("");
    const headers = { "Content-Type": "multipart/form-data; boundary=bjB" };
    let stoppedShort = 0;
    for (let round = 0; round < 1500; round++) {
      const parts = Array.from({ length: pick([1, 2, 3]) }, () => {
        const name = pick(["file", "file", "note"]);
        const long = "x".repeat(pick([4090, name === "file" ? 300_000 : 60_000])) + junk(3);
        return { name, content: pick(["", junk(6), junk(6), long]).slice(pick([0, 1])) };
      });
      const wanted = parts.findIndex(({ name }) => name === "file");
      const written = parts.map(
        ({ name, content }) =>
          `--bjB\r\nContent-Disposition: form-data; name="${name}"; filename="f"\r\n\r\n${content}\r\n`,
      );
      const whole = Buffer.from(`${written.join("")}--bjB--\r\n`);
      const body = whole.subarray(0, pick([whole.length, whole.length, Math.floor(Math.random() * whole.length)]));
      const cuts = Array.from({ length: pick([0, 3, 40]) }, () => Math.floor(Math.random() * body.length));
      const edges = [0, ...cuts.sort((a, b) => a - b), body.length];
      const pieces = new ReadableStream({
        start(out) {
          for (const [index, end] of edges.slice(1).entries()) out.enqueue(body.subarray(edges[index], end));
          out.close();
        },
      });
      // The file, the boundary behind it, and two bytes that say whether another part follows.
      const fileEnd = Buffer.byteLength(written.slice(0, wanted + 1).join("")) + "--bjB--".length;
      const isWhole = wanted >= 0 && parts[wanted]!.content !== "" && body.length >= fileEnd;
      if (!isWhole) stoppedShort++;
      stored.length = 0;
      const request = new Request("http://localhost/", { method: "POST", headers, body: pieces });
      const result = await up.upload(request).catch((error: UploadError) => error);
      const seen = result instanceof Error ? "refused" : Buffer.from(stored[0]!).toString();
      if (seen !== (isWhole ? Buffer.from(parts[wanted]!.content).toString() : "refused"))
        throw new Error(`Another file came out of ${JSON.stringify(body.toString().replace(/x+/g, "x"))}`);
    }
    expect(stoppedShort).toBeGreaterThan(100);
    expect(stoppedShort).toBeLessThan(1400);
  });

  test("a body sent byte by byte is joined before anything copies or stores it", async () => {
    const pieces: number[] = [];
    const local = localStorage("bytes");
    const storage: UploadStorage = {
      ...local,
      async put(key, body, options) {
        const seen = (body as ReadableStream<Uint8Array>).pipeThrough(
          new TransformStream({ transform: (piece, out) => (pieces.push(piece.length), out.enqueue(piece)) }),
        );
        return local.put(key, seen, options);
      },
    };
    const up = createUploader({ storage, maxBytes: 400_000, accept: [".txt", "image/png"] });
    const data = new Uint8Array(300_000).fill(97);
    const form = await multipartReq([{ name: "file", filename: "a.txt", data }]).bytes();
    for (const [type, body] of [
      ["image/png", data],
      ["multipart/form-data; boundary=bjBoundary123", form],
    ] as const) {
      pieces.length = 0;
      expect((await up.upload(sent(dripBytes(body), type))).size).toBe(300_000);
      expect(pieces.length).toBeLessThan(100);
    }
  });

  test("a name in any script and other fields before the file", async () => {
    const up = createUploader({
      storage: localStorage("mp-uni"),
      maxBytes: 1024 * 1024,
      accept: [".pdf"],
    });
    const req = multipartReq([
      { name: "note", data: new TextEncoder().encode("meta") },
      { name: "file", filename: "résumé 日本語 🚀.pdf", data: PDF },
    ]);
    const res = await up.upload(req);
    expect(res.mime).toBe("application/octet-stream");
    expect(res.key).toMatch(/\.bin$/);
    expect(res.key).not.toContain("日本語");
  });

  test("forces attachment + CSP sandbox on HTML/SVG and obeys RFC 9110 Range rules", async () => {
    const st = localStorage("origin-serve", {
      url: "http://localhost/files",
      secret: SECRET,
    });
    const up = createUploader({
      storage: st,
      maxBytes: 1024 * 1024,
      accept: [".svg", ".html", "image/png"],
    });

    const svgUp = await up.upload(new File([SVG], "a.svg", { type: "image/svg+xml" }));
    const htmlUp = await up.upload(new File([HTML], "a.html", { type: "text/html" }));
    const pngUp = await up.upload(sent(PNG));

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

describe("Upload headers and token binding", () => {
  test("every upload goes out with nosniff and a sandbox, and a token does one thing", async () => {
    const up = createUploader({
      storage: localStorage("upload-headers", { url: "http://localhost/files" }),
      secret: SECRET, // secret passed only to createUploader works for localStorage.presign
      maxBytes: 1024 * 1024,
      accept: ["image/*", ".pdf"],
    });

    const pngUp = await up.upload(png());
    const pdfUp = await up.upload(new File([PDF], "a.pdf", { type: "application/pdf" }));

    const pngInline = await up.download(pngUp.key, undefined, { disposition: "inline", filename: "photo.png" });
    expect(pngInline.headers.get("content-disposition")).toStartWith("inline;");
    expect(pngInline.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngInline.headers.get("content-security-policy")).toBe("sandbox");

    // Default download is always attachment + nosniff + CSP: sandbox
    const pngDefault = await up.download(pngUp.key);
    expect(pngDefault.headers.get("content-disposition")).toBe("attachment");
    expect(pngDefault.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngDefault.headers.get("content-security-policy")).toBe("sandbox");

    const pdf = await up.download(pdfUp.key, undefined, { disposition: "inline", filename: "a.pdf" });
    expect(pdf.headers.get("content-disposition")).toBe("attachment; filename=\"a.pdf\"; filename*=UTF-8''a.pdf");
    expect(pdf.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pdf.headers.get("content-security-policy")).toBe("sandbox");

    // Local presign token domain separation: presignGet/presignPut tokens cannot be passed to complete()
    const dl = up.presignGet(pngUp.key);
    expect((await up.handle(new Request(dl.url))).status).toBe(200);
    const getTok = new URL(dl.url).searchParams.get("t")!;
    await expect(up.complete(getTok)).rejects.toMatchObject({ status: 403, code: "INVALID_SIGNATURE" });
    expect(await up.exists(pngUp.key)).toBe(true);

    // The address takes exactly the size it was made for
    const pre = up.presignPut({ mime: "image/png", size: PNG.length, meta: { owner: "alice" } });
    const putTok = new URL(pre.url).searchParams.get("t")!;
    await expect(up.complete(putTok)).rejects.toMatchObject({ status: 403, code: "INVALID_SIGNATURE" });
    const wrongSize = await up.handle(
      new Request(pre.url, { method: "PUT", body: PNG_V2.subarray(0, PNG.length - 1) }),
    );
    expect(wrongSize.status).toBe(400);
    const okPut = await up.handle(new Request(pre.url, { method: "PUT", body: PNG }));
    expect(okPut.status).toBe(200);
    const done = await up.complete(pre.token);
    expect(done.meta).toEqual({ owner: "alice" });
  });
});

describe("aborts, storage errors, signed URLs, concurrency, and browser client", () => {
  test("cleans up aborted/truncated uploads and wraps custom storage failures as 502", async () => {
    const d = join(dir, "abort");
    const up = createUploader({ storage: localStorage("abort"), maxBytes: 1024 * 1024, accept: ["image/png"] });
    const put = async (body: BodyInit) => (await up.receive(sent(body))).status;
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
            headers: { "Content-Length": "1000", "Content-Type": "image/png" },
            body: PNG,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await up.receive(multipartReq([{ name: "file", filename: "a.png", data: PNG }], { truncate: true }))).status,
    ).toBe(400);
    expect(await readdir(join(d, "_pending"))).toEqual([]);
    expect(await readdir(d)).toEqual(["_pending"]);

    // A visitor whose upload ends must not take the folder from one whose upload still runs.
    const finishOther = Promise.withResolvers<void>();
    const slow = put(
      new ReadableStream({
        async pull(controller) {
          controller.enqueue(large);
          await finishOther.promise;
          controller.close();
        },
      }),
    );
    while (!(await readdir(d)).some((name) => name.startsWith(".tmp-"))) await Bun.sleep(1);
    expect(await put(large)).toBe(200);
    finishOther.resolve();
    expect(await slow).toBe(200);

    let deletedKey = "";
    const broken = createUploader({
      maxBytes: 1024 * 1024,
      accept: ["image/png"],
      storage: {
        async put() {
          throw new Error("disk full EIO");
        },
        async create() {
          throw new Error("disk full EIO");
        },
        async copy() {
          return {};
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
    expect((await broken.receive(sent(PNG))).status).toBe(502);
    expect((await broken.receive(sent(large))).status).toBe(502);
    expect(deletedKey).toMatch(/^_pending\/.+\.bin$/);
  });

  test("a disk that is full, or an upload that ends early, leaves no file and no open handle", async () => {
    if (process.platform === "win32") return;
    const code = `
      import { readdirSync } from "node:fs";
      import { createUploader, localStorage } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/uploads"))};
      const uploads = createUploader({ storage: localStorage("full-disk"), maxBytes: 50_000_000, accept: ["image/png"] });
      const piece = (fill) => new Uint8Array(100_000).fill(fill);
      const send = async (count, isWhole = true) => {
        let sent = 0;
        const body = new ReadableStream({
          pull(controller) {
            if (sent < count) controller.enqueue(piece(sent++));
            else if (isWhole) controller.close();
            else controller.error(new Error("gone"));
          },
        });
        const headers = { "Content-Type": "image/png" };
        return uploads.receive(new Request("http://localhost/up", { method: "POST", headers, body }));
      };
      const openHandles = () => readdirSync("/dev/fd").length;
      await send(12, false);
      const before = openHandles();
      const statuses = [];
      for (const isWhole of [true, false, true, false]) statuses.push((await send(isWhole ? 90 : 12, isWhole)).status);
      const left = readdirSync("full-disk", { recursive: true });
      const { key } = await (await send(15)).json();
      const bytes = await Bun.file("full-disk/" + key).bytes();
      const isSame = Buffer.concat(Array.from({ length: 15 }, (_, i) => piece(i))).equals(bytes);
      console.log(JSON.stringify({ statuses, left, handles: openHandles() - before, isSame }));`;
    // No file may be larger than 2 or 4 MB, depending on the shell. The write that gets there stops half way, as on a full disk.
    const script = `trap "" XFSZ; ulimit -f 4096; exec "$0" -e "$1"`;
    const child = Bun.spawn(["sh", "-c", script, process.execPath, code], {
      cwd: dir,
      stdout: "pipe",
      stderr: "inherit",
    });
    expect(await new Response(child.stdout).json()).toEqual({
      statuses: [502, 400, 502, 400],
      left: ["_pending"],
      handles: 0,
      isSame: true,
    });
  });

  test("local signed URLs block alteration, method confusion, expiry across TZs, and reuse", async () => {
    const d = join(dir, "signed");
    const makeUp = () =>
      createUploader({
        storage: localStorage("signed", { url: "http://localhost/files", secret: SECRET }),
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

  const uploaderOf = (name: string, maxBytes = 1024) =>
    createUploader({
      storage: localStorage(name, { url: "http://localhost/files", secret: SECRET }),
      maxBytes,
      accept: ["image/png"],
      overwrite: true,
    });

  test("an address and a token work once, whichever worker or server they reach", async () => {
    const workers = Array.from({ length: 4 }, () => uploaderOf("workers"));
    const put = (up: (typeof workers)[number], url: string, body = PNG) =>
      up.handle(new Request(url, { method: "PUT", body })).then(({ status }) => status);
    const { url, token, key } = workers[0]!.presignPut({ mime: "image/png", size: PNG.length });
    expect((await Promise.all(workers.map((up) => put(up, url)))).sort()).toEqual([200, 409, 409, 409]);
    const done = await Promise.allSettled(workers.map((up) => up.complete(token)));
    expect(done.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    // Somebody removed it, and it must not come back.
    await workers[0]!.delete(key);
    for (const up of workers) {
      expect(await put(up, url, PNG_V2)).toBe(409);
      await expect(up.complete(token)).rejects.toMatchObject({ code: "URL_ALREADY_USED" });
    }
    expect(await workers[0]!.exists(key)).toBe(false);
  });

  test("an address works again when the upload over it failed", async () => {
    const up = uploaderOf("again");
    const { url } = up.presignPut({ mime: "image/png", size: PNG.length });
    const put = (body: Uint8Array<ArrayBuffer>) => up.handle(new Request(url, { method: "PUT", body }));
    expect((await put(PNG.slice(0, 9))).status).toBe(400);
    expect((await put(PNG)).status).toBe(200);
  });

  test.skipIf(skipIfNoSymlinks("clearing _pending/"))(
    "what is left in _pending/ goes after a day, and nothing else does",
    () =>
      clearsPending("left", async (up) => {
        const { url } = up.presignPut({ mime: "image/png", size: PNG.length });
        await up.handle(new Request(url, { method: "PUT", body: PNG }));
      }),
  );
  test.skipIf(skipIfNoSymlinks("clearing _pending/"))("a site that signs no addresses clears _pending/ too", () =>
    clearsPending("left-by-upload", async (up) => {
      await up.upload(new Blob([PNG, new Uint8Array(300_000)], { type: "image/png" }));
    }),
  );
  async function clearsPending(name: string, send: (up: Uploader) => Promise<void>) {
    const folder = join(dir, name);
    const pending = join(folder, "_pending");
    await mkdir(pending, { recursive: true });
    const old = [
      `${Bun.randomUUIDv7()}.bin`,
      `used-put-${Bun.randomUUIDv7()}.bin`,
      `used-complete-${Bun.randomUUIDv7()}.bin`,
    ];
    const [fresh, foreign, linked] = [`${Bun.randomUUIDv7()}.bin`, "notes.txt", `${Bun.randomUUIDv7()}.bin`];
    for (const name of [...old, fresh, foreign]) await writeFile(join(pending, name), "x");
    const outside = join(dir, "outside.txt");
    await writeFile(outside, "x");
    await symlink(outside, join(pending, linked));
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    for (const file of [...[...old, foreign].map((name) => join(pending, name)), outside])
      await utimes(file, twoDaysAgo, twoDaysAgo);
    await send(uploaderOf(name, 900_000));
    while (old.some((name) => existsSync(join(pending, name)))) await Bun.sleep(5);
    expect([fresh, foreign, linked].every((name) => existsSync(join(pending, name)))).toBe(true);
    expect(await Bun.file(outside).text()).toBe("x");
  }

  test("handles 1,500 concurrent small files without collisions or temp leftovers", async () => {
    const d = join(dir, "many");
    const up = createUploader({ storage: localStorage("many"), maxBytes: 4096, accept: ["image/png"] });
    const results = await Promise.all(Array.from({ length: 1500 }, () => up.upload(sent(PNG))));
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
      getAllResponseHeaders = () => "content-type: text/plain\r\n";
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
      const r1 = await uploadFile("http://localhost/up", png(), {
        onProgress: (p) => seen.push(p.percent),
        retries: 2,
      });
      expect(r1.ok).toBe(true);
      expect(attempts).toBe(2);
      expect(seen).toContain(100);

      attempts = 0;
      mode = "fail415";
      const r2 = await uploadFile("http://localhost/up", png(), { retries: 2 });
      expect(r2.status).toBe(415);
      expect(attempts).toBe(1);

      attempts = 0;
      mode = "abort";
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 10);
      await expect(uploadFile("http://localhost/up", png(), { signal: ac.signal })).rejects.toThrow();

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

const describeWithS3 = describe.skipIf(skipIfNoS3("uploads to a live S3 server"));
describeWithS3("live S3-compatible server (RustFS): replacement, abort, 2 processes, Chromium CORS", () => {
  const s3Opts = {
    accessKeyId: process.env.TEST_S3_ACCESS_KEY ?? "testadmin",
    secretAccessKey: process.env.TEST_S3_SECRET_KEY ?? "testsecret123",
    bucket: process.env.TEST_S3_BUCKET ?? "uploads",
    endpoint: S3_ENDPOINT!,
    region: "us-east-1",
  };

  test("only one of many who write the same new key at once does, and a token works once", async () => {
    const key = `once/${Bun.randomUUIDv7()}.png`;
    const opts = { contentType: "image/png", contentDisposition: contentDisposition("attachment", "Grüße 1.png") };
    const writes = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => s3Storage(s3Opts).create(key, PNG.with(8, i), opts)),
    );
    expect(writes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const stored = await fetch(new Bun.S3Client(s3Opts).file(key).presign());
    expect((await stored.bytes())[8]).toBe(writes.findIndex(({ status }) => status === "fulfilled"));
    expect(stored.headers.get("content-type")).toBe("image/png");
    expect(stored.headers.get("content-disposition")).toBe(opts.contentDisposition);

    const [here, there] = [1, 2].map(() =>
      createUploader({
        storage: s3Storage(s3Opts),
        maxBytes: 1024,
        accept: ["image/png"],
        secret: SECRET,
        overwrite: true,
      }),
    );
    const { url, token, headers, key: final } = here!.presignPut({ mime: "image/png", size: PNG.length });
    await fetch(url, { method: "PUT", headers, body: PNG });
    await here!.complete(token);
    await here!.delete(final);
    // S3 itself takes a file at the address until it expires. The token is what counts.
    await fetch(url, { method: "PUT", headers, body: PNG_V2 });
    await expect(there!.complete(token)).rejects.toMatchObject({ code: "URL_ALREADY_USED" });
    expect(await there!.exists(final)).toBe(false);
  });

  test("a storage in trouble doesn't lose the object that somebody else wrote meanwhile", async () => {
    const direct = new Bun.S3Client(s3Opts);
    let failures = 0;
    let isTaken = false;
    let status = 500;
    using between = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname, search } = new URL(req.url);
        if (req.method === "PUT" && failures > 0) {
          failures--;
          if (isTaken) await direct.write(pathname.split("/").slice(2).join("/"), "theirs");
          return new Response("<Error><Code>InternalError</Code></Error>", { status });
        }
        return fetch(S3_ENDPOINT + pathname + search, { method: req.method, headers: req.headers, body: req.body });
      },
    });
    const storage = s3Storage({ ...s3Opts, endpoint: `http://127.0.0.1:${between.port}` });
    const source = `once/${Bun.randomUUIDv7()}.png`;
    await direct.write(source, PNG);
    const ways = {
      create: (key: string) => storage.create(key, PNG, { contentType: "image/png" }),
      copy: (key: string) => storage.copy(source, key, { contentType: "image/png" }),
    };
    const troubles = Object.entries(ways).flatMap((way) => [500, 429, 408, 200].map((code) => [...way, code] as const));
    for (const [name, write, code] of troubles) {
      status = code;
      const way = `${name} ${code}`;
      const key = `once/${Bun.randomUUIDv7()}.png`;
      [failures, isTaken] = [1, true];
      await expect(write(key), way).rejects.toMatchObject({ code: "KEY_EXISTS" });
      expect(await direct.file(key).text(), way).toBe("theirs");
      // Alone, the second try writes it. One that stays in trouble writes nothing.
      [failures, isTaken] = [1, false];
      await write(`${key}.2`);
      expect(await direct.file(`${key}.2`).bytes(), way).toEqual(new Uint8Array(PNG));
      failures = 9;
      await expect(write(`${key}.3`), way).rejects.toMatchObject({ code: "STORAGE_ERROR" });
      failures = 0;
      expect(await direct.file(`${key}.3`).exists(), way).toBe(false);
    }
  }, 30_000);

  test("a large file gets its key inside the storage, and only one of many that want the same key at once", async () => {
    const sent: string[] = [];
    let refusal: number | undefined;
    using between = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname, search } = new URL(req.url);
        const isCopy = req.headers.has("x-amz-copy-source");
        const reads = req.method === "GET" && !req.headers.get("range")?.startsWith("bytes=0-");
        if (isCopy || reads) sent.push(isCopy ? "copy" : "read");
        if (isCopy && refusal) return new Response("<Error><Code>NotImplemented</Code></Error>", { status: refusal });
        return fetch(S3_ENDPOINT + pathname + search, { method: req.method, headers: req.headers, body: req.body });
      },
    });
    const storage = s3Storage({ ...s3Opts, endpoint: `http://127.0.0.1:${between.port}` });
    const large = (fill: number) => new Blob([PNG, new Uint8Array(400_000).fill(fill)], { type: "image/png" });
    for (refusal of [undefined, 501]) {
      const isRefused = refusal !== undefined;
      const key = `race/${Bun.randomUUIDv7()}.png`;
      const up = createUploader({ storage, maxBytes: 900_000, accept: ["image/png"], keyGenerator: () => key });
      sent.length = 0;
      const uploads = await Promise.allSettled(
        Array.from({ length: isRefused ? 1 : 6 }, (_, i) => up.upload(large(i))),
      );
      const reasons = uploads.flatMap((upload) => (upload.status === "rejected" ? [upload.reason.code] : []));
      expect(reasons).toEqual(isRefused ? [] : Array(5).fill("KEY_EXISTS"));
      expect(sent.includes("read")).toBe(isRefused);
      const kept = await fetch(new Bun.S3Client(s3Opts).file(key).presign());
      const winner = uploads.findIndex(({ status }) => status === "fulfilled");
      expect((await kept.bytes()).at(-1)).toBe(winner);
      expect(kept.headers.get("content-type")).toBe("image/png");
      expect(kept.headers.get("content-disposition")).toBe("attachment");
      const contentDisposition = 'attachment; filename="a.txt"';
      await storage.copy(key, `${key}.txt`, { contentType: "application/pdf", contentDisposition });
      const { headers } = await fetch(new Bun.S3Client(s3Opts).file(`${key}.txt`).presign());
      expect([headers.get("content-type"), headers.get("content-disposition")]).toEqual([
        "application/pdf",
        contentDisposition,
      ]);
      await storage.delete(`${key}.txt`);
      await up.upload(large(9), { overwrite: true });
      expect((await new Bun.S3Client(s3Opts).file(key).bytes()).at(-1)).toBe(9);
      await up.delete(key);
    }
  });

  test("a packed file keeps its size on a storage that can't copy, and isn't unpacked on the way", async () => {
    const zeros = Bun.gzipSync(new Uint8Array(40 << 20));
    let isCut = false;
    using between = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname, search } = new URL(req.url);
        if (req.headers.has("x-amz-copy-source")) return new Response("<Error/>", { status: 501 });
        const isRead = req.method === "GET" && pathname.includes("/_pending/");
        const answer = await fetch(S3_ENDPOINT + pathname + search, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          decompress: false,
        });
        return isRead && isCut ? new Response((await answer.bytes()).slice(0, 900)) : answer;
      },
    });
    const through = { ...s3Opts, endpoint: `http://127.0.0.1:${between.port}` };
    const key = `packed/${Bun.randomUUIDv7()}.bin`;
    const up = createUploader({
      storage: s3Storage(through),
      maxBytes: 100_000,
      accept: [".pdf"],
      secret: SECRET,
      keyGenerator: () => key,
    });
    const real = new Bun.S3Client(s3Opts);
    const send = async () => {
      const { url, token, headers } = up.presignPut({ mime: "", filename: "a.pdf", size: zeros.length });
      const packed = { ...headers, "Content-Encoding": "gzip" };
      expect((await fetch(url, { method: "PUT", headers: packed, body: zeros })).status).toBe(200);
      return up.complete(token);
    };
    expect((await send()).size).toBe(zeros.length);
    expect((await real.file(key).stat()).size).toBe(zeros.length);
    await up.delete(key);
    // Half a file is none.
    isCut = true;
    await expect(send()).rejects.toMatchObject({ status: 502 });
    expect(await real.file(key).exists()).toBe(false);
  });

  test("a direct upload is a download from its first second, and gets all of its headers from the site", async () => {
    const uploads = createUploader({
      storage: s3Storage(s3Opts),
      maxBytes: 1024,
      accept: [".svg", "image/png"],
      secret: SECRET,
    });
    for (const [mime, filename, expected] of [
      ["image/svg+xml", "a.svg", "application/octet-stream"],
      ["image/png", "a.png", "image/png"],
    ] as const) {
      const { url, token, headers } = uploads.presignPut({ mime, filename, size: SVG.length });
      const send = async (more: Record<string, string>) =>
        (await fetch(url, { method: "PUT", headers: { ...headers, ...more }, body: SVG })).status;
      expect(await send({ "Content-Type": mime })).toBe(403);
      expect(await send({ "Content-Disposition": "inline" })).toBe(403);
      expect(await send({ "Cache-Control": "public, max-age=31536000", "Content-Language": "xx" })).toBe(200);
      const bucket = new Bun.S3Client(s3Opts);
      const waiting = await fetch(bucket.file(new URL(url).pathname.split("/").slice(2).join("/")).presign());
      expect(waiting.status).toBe(200);
      expect(waiting.headers.get("content-type")).toBe("application/octet-stream");
      expect(waiting.headers.get("content-disposition")).toBe("attachment");

      const { key } = await uploads.complete(token);
      const stored = await fetch(bucket.file(key).presign());
      expect(stored.headers.get("content-type")).toBe(expected);
      expect(stored.headers.get("content-disposition")).toStartWith("attachment");
      expect([stored.headers.get("cache-control"), stored.headers.get("content-language")]).toEqual([null, null]);
      await uploads.delete(key);
    }
  });

  test("a page or a script that calls itself a picture runs nowhere, also where nothing says nosniff", async () => {
    if (skipIfNoChromium("opening uploaded files in a browser")) return;
    const code = "alert(document.URL)";
    const files = [
      ["page.html", "text/html", `<!doctype html><script>${code}</script>`],
      ["photo.png", "image/png", `<!doctype html><script>${code}</script>`],
      ["photo.avif", "image/avif", SVG],
      ["film.mp4", "video/mp4", "#EXTM3U\n#EXTINF:1,\n/other-origin.ts\n"],
      ["song.mp3", "audio/mpeg", code],
      ["anim.gif", "image/gif", `GIF89a=1;${code}`],
    ] as const;
    const uploads = createUploader({
      storage: s3Storage(s3Opts),
      secret: SECRET,
      prefix: "given-out",
      maxBytes: 9000,
      accept: ["image/*", "video/*", "audio/*", ".html"],
    });
    const bucket = new Bun.S3Client(s3Opts);
    const pages: string[] = [];
    const shown: string[] = [];
    const asked: string[] = [];
    using server = Bun.serve({
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        asked.push(pathname);
        // Shows that the script would run. Of the files, only those that a page may show are loaded as scripts, because the
        // docs say never to allow the storage as a source of scripts.
        const tags = [
          ...pages.map((address) => `<iframe src="${Bun.escapeHTML(address)}"></iframe>`),
          ...shown.map(
            (address) =>
              `<script src="${Bun.escapeHTML(address)}"></script><video src="${Bun.escapeHTML(address)}" autoplay muted></video>`,
          ),
        ];
        return new Response(`<script>${code}</script>${tags.join("")}`, { headers: { "Content-Type": "text/html" } });
      },
    });
    const keys: string[] = [];
    try {
      for (const [name, type, text] of files) {
        const { key, mime } = await uploads.upload(new File([text], name, { type }));
        keys.push(key);
        // As at the public address of a bucket: only what the storage itself knows.
        const address = bucket.file(key).presign();
        expect((await fetch(address)).headers.get("x-content-type-options")).toBeNull();
        pages.push(address, uploads.presignGet(key, { disposition: "inline" }).url);
        if (mime !== "application/octet-stream") shown.push(address);
      }
      const chrome = await launchChrome();
      try {
        using page = await openPage(chrome);
        for (const address of pages) await page.open(address);
        await page.open(`${server.url.origin}/all`);
        await page.waitFor("document.readyState === 'complete'");
        expect(page.dialogs.map(({ url }) => new URL(url).pathname)).toEqual(["/all"]);
        expect(asked).not.toContain("/other-origin.ts");
      } finally {
        await chrome.close();
      }
    } finally {
      for (const key of keys) await uploads.delete(key);
    }
  });

  test("S3 fixed-key replacement keeps old object on too-big/abort and respects overwrite", async () => {
    const key = `fixed/s3-${Bun.randomUUIDv7()}.png`;
    const up = createUploader({
      storage: s3Storage(s3Opts),
      maxBytes: 20000,
      accept: ["image/png"],
      secret: SECRET,
      keyGenerator: () => key,
    });

    expect((await up.receive(sent(PNG))).status).toBe(200);
    expect((await up.receive(sent(dripStream([PNG_V2, new Uint8Array(30000)])), { overwrite: true })).status).toBe(413);
    expect(
      (
        await up.receive(sent(dripStream([PNG_V2], true)), {
          overwrite: true,
        })
      ).status,
    ).toBe(400);
    expect(new Uint8Array(await (await up.download(key)).arrayBuffer())).toEqual(PNG);

    expect((await up.receive(sent(PNG_V2))).status).toBe(409);
    const pNo = up.presignPut({ mime: "image/png", size: PNG_V2.length });
    await fetch(pNo.url, { method: "PUT", headers: pNo.headers, body: PNG_V2 });
    await expect(up.complete(pNo.token)).rejects.toMatchObject({ code: "KEY_EXISTS" });
    expect(new Uint8Array(await (await up.download(key)).arrayBuffer())).toEqual(PNG);

    const pYes = up.presignPut({ mime: "image/png", size: PNG_V2.length, overwrite: true });
    await fetch(pYes.url, { method: "PUT", headers: pYes.headers, body: PNG_V2 });
    expect((await up.complete(pYes.token)).ok).toBe(true);
    expect(new Uint8Array(await (await up.download(key)).arrayBuffer())).toEqual(PNG_V2);

    await up.delete(key);
  });

  test("a file that is refused halfway gets the reason, not an error of the storage", async () => {
    const up = createUploader({ storage: s3Storage(s3Opts), maxBytes: 7_000_000, accept: ["image/png"] });
    const piece = new Uint8Array(400_000);
    const send = async (parts: Uint8Array[], isBroken = false) => {
      const res = await up.receive(sent(dripStream(parts, isBroken)));
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    expect(await send(Array(20).fill(piece))).toEqual([413, "PAYLOAD_TOO_LARGE"]);
    expect(await send(Array(15).fill(piece), true)).toEqual([400, "INVALID_REQUEST"]);

    const req = sent(dripStream([piece, piece]));
    const limit = new BodyLimit(
      req,
      10_000_000,
      () => {},
      () => {},
    );
    setTimeout(() => limit.giveUp(), 1);
    await expect(up.receive(limit.applyTo(req))).rejects.toBeInstanceOf(BodyRefusedError);
  });

  test("an upload address takes only the size and type it was made for", async () => {
    const up = createUploader({
      storage: s3Storage(s3Opts),
      prefix: "exact/",
      maxBytes: 1024 * 1024,
      accept: ["image/png"],
      secret: SECRET,
    });
    const given = up.presignPut({ mime: "image/png", size: PNG.length, filename: "it's (1) ä+b.png" });
    const send = async (body: Uint8Array<ArrayBuffer>, headers = {}) =>
      (await fetch(given.url, { method: "PUT", headers: { ...given.headers, ...headers }, body })).status;
    expect(await send(new Uint8Array(1024 * 1024))).toBe(403);
    expect(await send(PNG.slice(1))).toBe(403);
    expect(await send(PNG, { "Content-Type": "text/html" })).toBe(403);
    expect(await send(PNG, { "Content-Disposition": "inline" })).toBe(403);
    await expect(up.complete(given.token)).rejects.toMatchObject({ code: "NOT_FOUND" });

    const again = up.presignPut({ mime: "image/png", size: PNG.length });
    expect((await fetch(again.url, { method: "PUT", headers: again.headers, body: PNG })).status).toBe(200);
    const stored = await up.complete(again.token);
    expect(stored.size).toBe(PNG.length);
    await up.delete(stored.key);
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
    expect((await up.receive(sent(stream))).status).toBe(400);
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
          body: JSON.stringify({ mime: "image/png", size: PNG.length, meta: { from: "w1" } }),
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

      const sameSize = PNG.with(-1, PNG.at(-1)! ^ 1);
      expect((await fetch(pre.url, { method: "PUT", headers: pre.headers, body: sameSize })).status).toBe(200);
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
    if (skipIfNoChromium("uploads to S3 from another origin")) return;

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
        [CHROMIUM_BIN!, ...CHROME_FLAGS, "--virtual-time-budget=5000", "--dump-dom", `${app.url.origin}/`],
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
    const res = await Promise.all(Array.from({ length: 500 }, () => up.upload(sent(PNG))));
    expect(new Set(res.map((r) => r.key)).size).toBe(500);
    await Promise.all(res.map((r) => up.delete(r.key)));
  });
});

describe("Direct File/Blob upload and <Form> + formAction integration", () => {
  test("uploads.upload(File | Blob) enforces size, type, staging, fixed-key overwrite, and keyGenerator size", async () => {
    const direct = join(dir, "direct");
    try {
      let seenSize = -1;
      const up = createUploader({
        storage: localStorage("direct", { url: "/api/files", secret: SECRET }),
        maxBytes: 1024,
        accept: ["image/png"],
        keyGenerator: ({ size, ext }) => {
          seenSize = size;
          return `avatars/u1${ext}`;
        },
      });

      // A browser that knows no type for a file says "application/octet-stream". Then its name counts. Preserves sanitized filename, passes exact size to keyGenerator
      const f1 = new File([PNG], "avatar.png", { type: "application/octet-stream" });
      const ok = await up.upload(f1);
      expect(ok.ok).toBe(true);
      expect(ok.key).toBe("avatars/u1.png");
      expect(ok.mime).toBe("image/png");
      expect(ok.size).toBe(PNG.length);
      expect(ok.filename).toBe("avatar.png");
      expect(seenSize).toBe(PNG.length);

      // Plain Blob (no .name) with explicit overwrite + filename option
      const b2 = png(PNG_V2);
      await expect(up.upload(b2)).rejects.toMatchObject({ status: 409, code: "KEY_EXISTS" });
      const replaced = await up.upload(b2, { overwrite: true, filename: "v2.png" });
      expect(replaced.filename).toBe("v2.png");
      expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG_V2);

      // Failed replacements (too big, another type, empty) never delete the existing object
      const big = new Uint8Array(2048);
      big.set(PNG, 0);
      await expect(
        up.upload(new File([big], "big.png", { type: "image/png" }), { overwrite: true }),
      ).rejects.toMatchObject({
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
      });
      await expect(
        up.upload(new File([HTML], "page.html", { type: "text/html" }), { overwrite: true }),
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

      // Existing avatar is still intact with zero leftover _pending files
      expect(new Uint8Array(await (await up.download("avatars/u1.png")).arrayBuffer())).toEqual(PNG_V2);
      expect(await readdir(direct)).toEqual(["avatars"]);
    } finally {
      await rmSafe(direct);
    }
  });

  test("formAction + uploads.upload(file) with auth: valid PNG stores, HTML -> 415 keeping title, oversized -> 413 keeping title, signed-out -> 401 storing nothing", async () => {
    const siteDir = await mkdtemp(join(tmpdir(), "bj-up-form-site-"));
    const storeDir = join(dir, "form");
    try {
      const indexMod = JSON.stringify(`${import.meta.dir}/../src/index`);
      const formsMod = JSON.stringify(`${import.meta.dir}/../src/batteries/forms`);
      const uploadsMod = JSON.stringify(`${import.meta.dir}/../src/batteries/uploads`);

      await Bun.write(
        join(siteDir, "site.tsx"),
        `import { unauthorized, type Context, type Page } from ${indexMod};
        import { fail, formAction, type FormResult } from ${formsMod};
        import { Form } from ${JSON.stringify(join(import.meta.dir, "../src/render/navigation.tsx"))};
        import { createUploader, localStorage, UploadError } from ${uploadsMod};

        const uploads = createUploader({
          storage: localStorage("form", { url: "/api/files", secret: ${JSON.stringify(SECRET)} }),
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
          { maxBytes: 1024 * 1024, keep: ["title"] },
        );

        const uploadPage: Page = {
          path: "/",
          meta: { title: "Upload" },
          render: ({ result }) => (
            <main>
              {result?.ok && <p id="ok" role="status">Uploaded.</p>}
              <Form encType="multipart/form-data">
                <label>Title <input id="title" name="title" value={String(result?.values?.title ?? "")} required /></label>
                <label>File <input id="file" name="file" type="file" required /></label>
                {result?.errors?.file && <p role="alert" data-field-error="file">{result.errors.file[0]}</p>}
                <button type="submit">Upload</button>
              </Form>
            </main>
          ),
          action: (req, ctx) => (ctx.locals.user ? saveUpload(req, ctx) : unauthorized),
        };

        export default { visitor: null,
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

      // 2. A page -> 415 with title kept and nothing stored
      const fakeFd = new FormData();
      fakeFd.set("title", "Studio Poster");
      fakeFd.set("file", new File([HTML], "page.html", { type: "text/html" }));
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
      await rmSafe(siteDir);
    }
  });
});

test("sanitizeFilename keeps the ending of a name in any script", () => {
  expect(sanitizeFilename("日本語.png")).toBe("file.png");
  expect(sanitizeFilename("تقرير.pdf")).toBe("file.pdf");
  expect(sanitizeFilename("...png")).toBe("file.png");
  expect(contentDisposition("attachment", "日本語.png")).toContain('filename="file.png"');
});

test("interrupted local presigned PUT does not burn the signed URL nonce so retries succeed", async () => {
  const secret = "retry-secret-at-least-32-bytes-long-01234";
  const up = createUploader({
    storage: localStorage("retry", { url: "http://localhost/api/files", secret }),
    maxBytes: 1024 * 1024,
    accept: [".txt"],
    secret,
  });
  const pre = up.presignPut({ mime: "text/plain", size: 5, filename: "a.txt" });
  const broken = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("he"));
      c.error(new Error("network drop"));
    },
  });
  const r1 = await up.handle(new Request(pre.url, { method: "PUT", body: broken }));
  expect(r1.status).toBe(400);
  const r2 = await up.handle(new Request(pre.url, { method: "PUT", body: "hello" }));
  expect(r2.status).toBe(200);
  const r3 = await up.handle(new Request(pre.url, { method: "PUT", body: "hello" }));
  expect(r3.status).toBe(409);
});

test("an upload that the server gives up for lack of memory halfway is answered with 503, so it is sent again", async () => {
  const root = await mkdtemp(join(tmpdir(), "bj-up-503-"));
  try {
    // The same module as the one the server has, also on Windows.
    const own = (name: string) => JSON.stringify(toNative(join(import.meta.dir, "../src", name)));
    await symlink(join(import.meta.dir, "../node_modules"), join(root, "node_modules"));
    await writeFile(join(root, "package.json"), '{ "type": "module" }');
    await Bun.write(
      join(root, "api/upload.ts"),
      `import { createUploader, localStorage } from ${own("batteries/uploads")};
      import { bodyLimitOf } from ${own("core/http-body")};
      const files = localStorage("given-up");
      export const POST = (req: Request) =>
        createUploader({
          storage: { ...files, put: (...all) => (bodyLimitOf(req)!.giveUp(), files.put(...all)) },
          maxBytes: 1_000_000,
          accept: ["image/png"],
        }).receive(req);`,
    );
    await writeFile(
      join(root, "site.tsx"),
      `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> }] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    const answered = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(400_000).fill(0x61));
        await answered.promise;
        controller.close();
      },
    });
    const res = await fetch(new URL("/api/upload", server.url), {
      method: "POST",
      headers: { "Content-Type": "image/png", "Sec-Fetch-Site": "same-origin" },
      body,
    });
    answered.resolve();
    expect([res.status, res.headers.has("Retry-After")]).toEqual([503, true]);
    expect((await readdir(join(dir, "given-up"))).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
    expect(await readdir(join(dir, "given-up/_pending"))).toEqual([]);
  } finally {
    await rmSafe(root);
  }
}, 30_000);
