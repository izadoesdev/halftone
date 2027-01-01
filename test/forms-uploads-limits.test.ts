import { z } from "zod";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { actions, actionUrl, defineAction, fail, formAction, parseForm } from "../src/batteries/forms";
import { createMcpHandler, defineTool, parseSafeJson } from "../src/batteries/mcp";
import { clientIp, rateLimit } from "../src/batteries/ratelimit";
import { createRealtime } from "../src/batteries/realtime";
import { createSession, hashPassword } from "../src/batteries/session";
import { createUploader, localStorage, type UploadStorage } from "../src/batteries/uploads";
import { startDevelopment } from "../src/core/development";
import { requireNonNegativeInt, requirePositiveInt } from "../src/core/http-utils";
import { compileAllowedOrigins, fetchAllowedOrigin, parseExactOrigin } from "../src/core/outbound";
import { runRequestScope } from "../src/core/request-scope";
import { createImageRoute, signImageUrl } from "../src/images/route";
import { loadSafeImage } from "../src/images/safe";
import type { Context } from "../src/index";
import { Form } from "../src/render/navigation";
import { createOgHandler, signOgUrl } from "../src/render/og";
import { checkOrigin, warnOriginMismatchOnce } from "../src/routing/origin";
import { useDataFolder } from "./_data-folder";

const dataFolder = useDataFolder();

const tempDirs: string[] = [];
const mkTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const mkCtx = (): Context =>
  ({
    request: new Request("https://example.com/"),
    params: {},
    searchParams: {},
    locals: {},
    cookies: new Bun.CookieMap(),
    log: {} as never,
  }) as unknown as Context;

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("Forms URL-only ?_action=, inner action limit enforcement, and removed csrf / fillFailedForms", () => {
  test("actions() dispatches strictly on URL ?_action= without reading body, preserving inner maxBytes, accept, keep, and peer IP", async () => {
    let ranSmall = false;
    let ranJsonOnly = false;
    const seenIps: string[] = [];
    const limiter = rateLimit({ limit: 1, window: "1m" });

    const dispatch = actions(
      {
        small: formAction(
          async (input) => {
            ranSmall = true;
            return new Response(`size=${String(input.data).length}`);
          },
          { maxBytes: 32, origin: "https://example.com" },
        ),
        jsonOnly: formAction(
          async (input) => {
            ranJsonOnly = true;
            return new Response(JSON.stringify(input));
          },
          { accept: "json", origin: "https://example.com" },
        ),
        secretForm: formAction(async () => fail({ name: "bad" }), {
          keep: ["name"],
          origin: "https://example.com",
        }),
        login: formAction(
          async (_input, ctx) => {
            seenIps.push(clientIp(ctx.request));
            const blocked = await limiter(ctx.request);
            if (blocked) return blocked;
            return new Response("ok");
          },
          { origin: "https://example.com" },
        ),
      },
      { origin: "https://example.com" },
    );

    // Body _action is ignored -> 400 Missing "_action"
    const bodyOnly = await dispatch(
      new Request("https://example.com/form", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://example.com" },
        body: "_action=small&data=hi",
      }),
      mkCtx(),
    );
    expect((bodyOnly as { status: number }).status).toBe(400);
    expect(ranSmall).toBe(false);

    // Inner maxBytes: 32 is enforced directly
    const tooBig = await dispatch(
      new Request("https://example.com/form?_action=small", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://example.com" },
        body: `data=${"A".repeat(500)}`,
      }),
      mkCtx(),
    );
    expect((tooBig as { status: number }).status).toBe(413);
    expect(ranSmall).toBe(false);

    // Inner accept: "json" is enforced directly
    const wrongType = await dispatch(
      new Request("https://example.com/form?_action=jsonOnly", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://example.com" },
        body: "x=1",
      }),
      mkCtx(),
    );
    expect((wrongType as { status: number }).status).toBe(415);
    expect(ranJsonOnly).toBe(false);

    // Inner keep allowlist is enforced directly
    const secretRes = (await dispatch(
      new Request("https://example.com/form?_action=secretForm", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://example.com" },
        body: "name=bob&taxId=999-88-7777",
      }),
      mkCtx(),
    )) as { status: number; values: Record<string, unknown> };
    expect(secretRes.status).toBe(422);
    expect(secretRes.values).toEqual({ name: "bob" });
    expect("taxId" in secretRes.values).toBe(false);

    // Peer IP is preserved across actions() because req is never cloned/replayed
    const reqA = new Request("https://example.com/login?_action=login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://example.com" },
      body: "email=a@example.com",
    });
    const reqB = new Request("https://example.com/login?_action=login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://example.com" },
      body: "email=b@example.com",
    });
    const resA = await runRequestScope(
      { request: reqA, originalRequest: reqA, peerIp: "203.0.113.10", locals: {}, visitorSource: null },
      () => dispatch(reqA, mkCtx()),
    );
    const resB = await runRequestScope(
      { request: reqB, originalRequest: reqB, peerIp: "198.51.100.99", locals: {}, visitorSource: null },
      () => dispatch(reqB, mkCtx()),
    );
    expect((resA as Response).status).toBe(200);
    expect((resB as Response).status).toBe(200);
    expect(seenIps).toEqual(["203.0.113.10", "198.51.100.99"]);
  });

  test("actionUrl and <Form action=...> write ?_action=, and unsupported options throw", () => {
    expect(actionUrl("create")).toBe("?_action=create");
    expect(actionUrl("delete", "/items/?page=2#list")).toBe("/items/?page=2&_action=delete#list");
    expect(() => actionUrl("../bad")).toThrow(RangeError);
    expect(() => actionUrl("__proto__")).toThrow(RangeError);

    const visit = { request: new Request("http://localhost/"), locals: {} };
    const named = runRequestScope(visit, () => renderToString(h(Form, { action: "create" })));
    expect(named).toContain('action="?_action=create" method="post"');
    expect(named).toContain('name="_token"');
    expect(renderToString(h(Form, { action: "/posts/" }))).toContain('action="/posts/?_shared" method="post"');
    expect(renderToString(h(Form, { action: "https://pay.example/a" }))).toContain('action="https://pay.example/a"');
    const search = renderToString(h(Form, { method: "get", action: "/posts/" }));
    expect(search).toContain('action="/posts/" method="get"');
    expect(search).not.toContain("_token");
    using _development = { [Symbol.dispose]: startDevelopment() };
    expect(() => renderToString(h(Form, { method: "get", action: "create" }))).toThrow(
      'write the address with a slash: "/create/"',
    );

    expect(() => formAction(() => {}, { csrf: { secret: "x" } } as never)).toThrow(/csrf.*not supported/i);
    expect(() => defineAction(() => ({}), { csrf: { secret: "x" } } as never)).toThrow(/csrf.*not supported/i);
    expect(() => actions({ a: () => {} }, { csrf: { secret: "x" } } as never)).toThrow(/csrf.*not supported/i);
    expect(() => formAction(() => {}, { redactFields: () => true } as never)).toThrow(/redactFields.*removed/i);
    expect(() => defineAction(() => ({}), { redactFields: () => true } as never)).toThrow(/redactFields.*removed/i);
    expect(() => actions({ a: () => {} }, { redactFields: () => true } as never)).toThrow(
      /does not accept "redactFields"/i,
    );
    expect(() => actions({ a: () => {} }, { keep: ["name"] } as never)).toThrow(/does not accept "keep"/i);
    expect(() => actions({ a: () => {} }, { maxBytes: 100 } as never)).toThrow(/does not accept "maxBytes"/i);
    expect(() => actions({ a: () => {} }, { maxFields: 10 } as never)).toThrow(/does not accept "maxFields"/i);
    expect(() => actions({ a: () => {} }, { accept: "json" } as never)).toThrow(/does not accept "accept"/i);
  });
});

describe("Uploads HKDF per-uploader token keys, active markup stored as octet-stream, and symlink check before mkdir", () => {
  test("HKDF-SHA256 isolates GET, PUT, and complete tokens across uploaders sharing the same UPLOAD_SECRET", async () => {
    const privDir = join(dataFolder, "uploads/private");
    mkdirSync(privDir, { recursive: true });
    writeFileSync(join(privDir, "payroll.pdf"), new TextEncoder().encode("%PDF-1.4\nCONFIDENTIAL\n"));

    const sharedSecret = "shared-app-upload-secret-at-least-32-bytes-long";
    const publicUploader = createUploader({
      storage: localStorage("open", { url: "https://example.com/api/public-uploads" }),
      maxBytes: 1024 * 1024,
      accept: ["image/png"],
      secret: sharedSecret,
    });
    const privatePdfUploader = createUploader({
      storage: localStorage("private", { url: "https://example.com/api/private-uploads" }),
      maxBytes: 1024 * 1024,
      accept: [".pdf"],
      secret: sharedSecret,
    });
    const privatePngUploader = createUploader({
      storage: localStorage("private", { url: "https://example.com/api/private-imgs" }),
      maxBytes: 1024 * 1024,
      accept: ["image/png"],
      secret: sharedSecret,
    });
    const sameDirDiffPrefix = createUploader({
      storage: localStorage("open", { url: "https://example.com/api/public-uploads" }),
      prefix: "avatars/",
      maxBytes: 1024 * 1024,
      accept: ["image/png"],
      secret: sharedSecret,
    });

    // Cross-uploader GET token replay -> 403
    const signedGet = publicUploader.presignGet("payroll.pdf", { expiresIn: 60 });
    const getToken = new URL(signedGet.url).searchParams.get("t")!;
    const stealRes = await privatePdfUploader.handle(
      new Request(`https://example.com/api/private-uploads?t=${getToken}`, { method: "GET" }),
    );
    expect(stealRes.status).toBe(403);

    // Cross-uploader PUT and complete token replay -> 403
    const signedPut = publicUploader.presignPut({ mime: "image/png", size: PNG_1X1.byteLength, expiresIn: 60 });
    const putToken = new URL(signedPut.url).searchParams.get("t")!;
    const crossPutRes = await privatePngUploader.handle(
      new Request(`https://example.com/api/private-imgs?t=${putToken}`, { method: "PUT", body: PNG_1X1 }),
    );
    expect(crossPutRes.status).toBe(403);
    await expect(privatePngUploader.complete(signedPut.token)).rejects.toMatchObject({ status: 403 });

    // Same root + URL, different prefix -> 403
    const crossPrefixRes = await sameDirDiffPrefix.handle(
      new Request(`https://example.com/api/public-uploads?t=${putToken}`, { method: "PUT", body: PNG_1X1 }),
    );
    expect(crossPrefixRes.status).toBe(403);
    await expect(sameDirDiffPrefix.complete(signedPut.token)).rejects.toMatchObject({ status: 403 });

    // Same root + URL + prefix + secret (multi-process replica) -> works
    const publicReplica = createUploader({
      storage: localStorage("open", { url: "https://example.com/api/public-uploads" }),
      maxBytes: 1024 * 1024,
      accept: ["image/png"],
      secret: sharedSecret,
    });
    const okPut = await publicReplica.handle(
      new Request(`https://example.com/api/public-uploads?t=${putToken}`, { method: "PUT", body: PNG_1X1 }),
    );
    expect(okPut.status).toBe(200);
    const done = await publicReplica.complete(signedPut.token);
    expect(done.ok).toBe(true);
  });

  test("SVG and HTML reach a storage only as application/octet-stream", async () => {
    const recorded: { op: string; contentType: string }[] = [];
    const blobs = new Map<string, Uint8Array>();

    const mockStorage: UploadStorage = {
      async create(key, bytes, opts) {
        recorded.push({ op: "create", contentType: opts.contentType });
        blobs.set(key, bytes);
        return {};
      },
      async put(key, body, opts) {
        recorded.push({ op: "put", contentType: opts.contentType });
        const bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
        blobs.set(key, bytes);
        return { key, size: bytes.byteLength };
      },
      async copy(src, dst, opts) {
        recorded.push({ op: "copy", contentType: opts.contentType });
        blobs.set(dst, blobs.get(src)!);
        return {};
      },
      async stat(key) {
        const b = blobs.get(key);
        return b ? { size: b.byteLength } : null;
      },
      async read(key) {
        return new Blob([blobs.get(key)! as Uint8Array<ArrayBuffer>]);
      },
      async delete(key) {
        blobs.delete(key);
      },
    };

    const uploader = createUploader({
      storage: mockStorage,
      maxBytes: 1024 * 1024,
      accept: [".svg", ".html"],
    });

    await uploader.upload(
      new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], "a.svg"),
    );
    const bigSvg = `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${"x".repeat(300_000)} --></svg>`;
    await uploader.upload(new File([bigSvg], "b.svg", { type: "image/svg+xml" }));
    await uploader.upload(
      new File(["<!doctype html><html><body><script>1</script></body></html>"], "a.html", { type: "text/html" }),
    );

    expect(recorded).toEqual([
      { op: "create", contentType: "application/octet-stream" },
      { op: "put", contentType: "application/octet-stream" },
      { op: "copy", contentType: "application/octet-stream" },
      { op: "create", contentType: "application/octet-stream" },
    ]);
  });

  test("localStorage.safePath checks existing symlink ancestors BEFORE calling mkdir", async () => {
    const base = mkTemp("bj-up-symlink-");
    const pubDir = join(dataFolder, "uploads/linked");
    const outsideDir = join(base, "outside");
    mkdirSync(pubDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(pubDir, "escape-link"));

    const storage = localStorage("linked");
    await expect(
      storage.create("escape-link/created-outside-root/file.png", PNG_1X1, { contentType: "image/png" }),
    ).rejects.toThrow(/Symlinks are refused/);
    expect(existsSync(join(outsideDir, "created-outside-root"))).toBe(false);
  });
});

describe("MCP parseSafeJson, OG canonical extension/cache key, strict parseExactOrigin, and realtime recheckMs", () => {
  test("parseSafeJson blocks __proto__/constructor/prototype at any depth + depth > 32", async () => {
    expect(() => parseSafeJson('{"a":{"b":[{"__proto__":{"x":1}}]}}')).toThrow(/Forbidden key/);
    expect(() => parseSafeJson('{"a":{"constructor":{"prototype":{"p":1}}}}')).toThrow(/Forbidden key/);
    expect(() => parseSafeJson("[".repeat(40) + "]".repeat(40))).toThrow(/nesting/i);

    let ran = false;
    const handler = createMcpHandler({
      name: "test",
      version: "1.0.0",
      auth: "public",
      tools: [
        defineTool({
          name: "update",
          description: "update",
          inputSchema: z.object({ name: z.string() }),
          handler: () => {
            ran = true;
            return "ok";
          },
        }),
      ],
    });

    const attackRes = await handler(
      new Request("https://example.com/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"update","arguments":{"name":"ok","meta":{"nested":{"__proto__":{"isAdmin":true}}}}}}',
      }),
    );
    expect(attackRes.status).toBe(400);
    expect((await attackRes.json()).error.code).toBe(-32602);
    expect(ran).toBe(false);

    // Valid call passes Standard Schema validation
    const okRes = await handler(
      new Request("https://example.com/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "update", arguments: { name: "alice" } },
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(ran).toBe(true);
  });

  test("OG rejects uppercase and mismatched extensions and keys LRU cache strictly on verified canonical token", async () => {
    const ogSecret = "0123456789abcdef0123456789abcdef";
    let renderCount = 0;
    const fakeCore = async () => ({
      Renderer: class {
        async registerFont() {}
        inner = {
          needs: async () => ({ ignoredDeclarations: [], missingCharacters: [], images: [] }),
          render: async () => {
            renderCount++;
            return new Uint8Array(PNG_1X1);
          },
        };
      },
    });
    const handler = createOgHandler({
      secret: ogSecret,
      _loadCore: fakeCore as never,
      _skipNeeds: true,
      render: () => "<div>Hello</div>",
    });

    const signedPng = await signOgUrl("/_bloodjet/og", { title: "hello" }, ogSecret, "png");
    const baseNoExt = signedPng.replace(/\.png$/, "");

    // Exact lowercase .png succeeds and caches; alternate mount prefix hits same canonical token cache key
    expect((await handler(new Request(`https://example.com${signedPng}`))).status).toBe(200);
    expect((await handler(new Request(`https://example.com/other-prefix/${signedPng.split("/").pop()}`))).status).toBe(
      200,
    );
    expect(renderCount).toBe(1);

    // Case variants and alternate extensions are all rejected with 403 without triggering renders
    for (const badExt of [".PNG", ".PnG", ".jpg", ".JPG", ".jpeg", ".JPEG", ".webp", ".WEBP"]) {
      const res = await handler(new Request(`https://example.com${baseNoExt}${badExt}`));
      expect(res.status, badExt).toBe(403);
    }
    expect(renderCount).toBe(1);
  });

  test("parseExactOrigin strictly requires URL.parse(x)?.origin === x and rejects backslashes and wildcards", () => {
    expect(parseExactOrigin("https://cdn.example.com")).toBe("https://cdn.example.com");
    expect(parseExactOrigin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    for (const bad of [
      "https://cdn.example.com\\evil.com",
      "https://CDN.EXAMPLE.COM:443",
      "https://*.example.com",
      "https://cdn.example.com/",
      " https://cdn.example.com",
      "null",
    ]) {
      expect(parseExactOrigin(bad), bad).toBeNull();
      expect(() => compileAllowedOrigins([bad])).toThrow();
    }
    const bsReq = new Request("https://victim.example/api/x", {
      method: "POST",
      headers: { Origin: "https://victim.example\\evil.example" },
    });
    expect(checkOrigin(bsReq, { origin: "https://victim.example" })).toBe(false);
  });

  test("realtime rejects recheckMs: false / 0 / NaN and passes real req to channel authorize()", async () => {
    expect(() => createRealtime({ recheckMs: false as never })).toThrow(RangeError);
    expect(() => createRealtime({ recheckMs: 0 })).toThrow(RangeError);
    expect(() => createRealtime({ recheckMs: Number.NaN })).toThrow(RangeError);
    expect(() => createRealtime({ recheckMs: -5 })).toThrow(RangeError);

    const rt = createRealtime();
    let sawUrl = "";
    let sawCookie = "";
    rt.channel("secret:[id]", {
      authorize: ({ request }) => {
        sawUrl = request.url;
        sawCookie = request.headers.get("cookie") ?? "";
        return false;
      },
    });
    let capturedData: unknown;
    const mockWsServer = {
      upgrade: (_req: Request, opts?: { data?: unknown }) => {
        capturedData = opts?.data;
        return true;
      },
      publish: () => 0,
      subscriberCount: () => 0,
      timeout: () => {},
    } as unknown as Bun.Server<unknown>;

    await rt.handle(
      new Request("https://example.com/_bloodjet/rt", {
        headers: {
          Upgrade: "websocket",
          Origin: "https://example.com",
          Cookie: "auth=real-cookie",
        },
      }),
      mockWsServer,
      { origin: "https://example.com" },
    );
    const fakeWs = {
      data: capturedData,
      readyState: 1,
      send: () => {},
      subscribe: () => {},
      unsubscribe: () => {},
      close: () => {},
    } as unknown as Bun.ServerWebSocket<unknown>;
    rt.websocket.open!(fakeWs);
    rt.websocket.message!(fakeWs, JSON.stringify({ t: "j", c: "secret:42" }));
    await Bun.sleep(20);
    rt.websocket.close!(fakeWs, 1000, "");
    expect(sawUrl).toBe("https://example.com/_bloodjet/rt");
    expect(sawCookie).toBe("auth=real-cookie");
  });
});

describe("Shared numeric validation, image in-flight abort isolation, signed image sizes, and bounded warning cache", () => {
  test("shared validators and all battery/image/outbound options reject NaN, Infinity, negative, and non-integer limits", async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1.5, "10" as never]) {
      expect(() => requirePositiveInt(bad, "x")).toThrow(RangeError);
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5, "0" as never]) {
      expect(() => requireNonNegativeInt(bad, "x")).toThrow(RangeError);
    }
    expect(requireNonNegativeInt(0, "x")).toBe(0);
    expect(requirePositiveInt(1, "x")).toBe(1);

    // Forms
    expect(() => formAction(() => {}, { maxBytes: Number.NaN })).toThrow(RangeError);
    expect(() => formAction(() => {}, { maxFields: Number.NaN })).toThrow(RangeError);
    await expect(
      parseForm(new Request("https://example.com/", { method: "POST" }), (x) => x, { maxBytes: Number.NaN }),
    ).rejects.toThrow(RangeError);

    // Uploads
    expect(() => createUploader({ maxBytes: Number.NaN, accept: ["image/png"] })).toThrow(RangeError);

    // Session
    expect(() => createSession({ store: ":memory:", maxAge: Number.NaN })).toThrow(RangeError);
    expect(() => createSession({ store: ":memory:", absoluteMaxAge: Number.NaN })).toThrow(RangeError);
    expect(() => createSession({ store: ":memory:", rolling: Number.NaN })).toThrow(RangeError);
    await expect(hashPassword("valid-password", { minLength: Number.NaN })).rejects.toThrow(RangeError);

    // Ratelimit
    expect(() => rateLimit({ limit: Number.NaN, window: "1m" })).toThrow(RangeError);
    expect(() => rateLimit({ limit: 10, burst: Number.NaN, window: "1m" })).toThrow(RangeError);

    // Realtime
    expect(() => createRealtime({ maxPayloadLength: Number.NaN })).toThrow(RangeError);
    expect(() => createRealtime({ maxSubscriptions: Number.NaN })).toThrow(RangeError);
    expect(() => createRealtime({ maxConnections: Number.NaN })).toThrow(RangeError);
    expect(() => createRealtime().channel("a", { history: Number.NaN })).toThrow(RangeError);

    // MCP
    expect(() => createMcpHandler({ name: "m", version: "1", auth: "public", maxBodyBytes: Number.NaN })).toThrow(
      RangeError,
    );

    // OG
    expect(() =>
      createOgHandler({ secret: "0123456789abcdef0123456789abcdef", render: () => "hi", maxConcurrency: Number.NaN }),
    ).toThrow(RangeError);
    expect(() =>
      createOgHandler({ secret: "0123456789abcdef0123456789abcdef", render: () => "hi", timeoutMs: Number.NaN }),
    ).toThrow(RangeError);

    // Images & outbound
    expect(() => createImageRoute({ remoteOrigins: ["https://cdn.example"], maxPixels: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() => createImageRoute({ remoteOrigins: ["https://cdn.example"], maxInputBytes: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() => createImageRoute({ remoteOrigins: ["https://cdn.example"], timeoutMs: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() => createImageRoute({ remoteOrigins: ["https://cdn.example"], widths: [Number.NaN] })).toThrow(
      RangeError,
    );
    await expect(
      loadSafeImage("https://cdn.example/a.png", { remoteOrigins: ["https://cdn.example"], maxBytes: Number.NaN }),
    ).rejects.toThrow(RangeError);
    await expect(
      fetchAllowedOrigin(new URL("https://cdn.example/a.png"), new Set(["https://cdn.example"]), {
        maxBytes: Number.NaN,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      fetchAllowedOrigin(new URL("https://cdn.example/a.png"), new Set(["https://cdn.example"]), {
        timeoutMs: Number.NaN,
      }),
    ).rejects.toThrow(RangeError);
  });

  test("images/route: aborting first requester on a shared inflight cacheKey does NOT abort second requester", async () => {
    let fetches = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFetch = r;
    });

    const route = createImageRoute({
      remoteOrigins: ["https://cdn.example"],
      widths: [320],
      fetch: async () => {
        fetches++;
        await gate;
        return new Response(PNG_1X1, { status: 200, headers: { "Content-Type": "image/png" } });
      },
    });

    const url = "https://app.example/_bloodjet/image?src=https%3A%2F%2Fcdn.example%2Fshared.png&w=320&fmt=png";
    const acA = new AbortController();
    const pA = route(new Request(url, { signal: acA.signal }));
    const pB = route(new Request(url));

    await Bun.sleep(15);
    acA.abort();
    const resA = await pA;
    expect(resA.status).toBe(499);

    releaseFetch();
    const resB = await pB;
    expect(resB.status).toBe(200);
    expect(fetches).toBe(1);
  });

  test("images/route: signed URLs with secret and omitted widths/qualities allow arbitrary valid w and q up to hard max", async () => {
    const secret = "image-signing-secret-at-least-32-chars!!";
    const route = createImageRoute({
      remoteOrigins: ["https://cdn.example"],
      secret,
      fetch: async () => new Response(PNG_1X1, { status: 200, headers: { "Content-Type": "image/png" } }),
    });

    const signedPath = signImageUrl({ src: "https://cdn.example/pic.png", w: 555, q: 63, fmt: "png" }, secret);
    const res = await route(new Request(`https://app.example${signedPath}`));
    expect(res.status).toBe(200);

    // Invalid signature still fails closed with 403
    const badRes = await route(
      new Request(`https://app.example${signedPath.replace(/sig=[^&]+/, "sig=" + "a".repeat(43))}`),
    );
    expect(badRes.status).toBe(403);
  });

  test("routing/origin: warnOriginMismatchOnce caps warnedOriginHints to prevent unbounded memory/log growth", () => {
    const res = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { warnOriginMismatchOnce } from ${JSON.stringify(join(import.meta.dir, "../src/routing/origin.ts"))};
         let calls = 0; console.warn = () => { calls++; };
         for (let i = 0; i < 200; i++) warnOriginMismatchOnce("bounded-hint-" + i);
         console.log(calls);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(res.exitCode, res.stderr.toString()).toBe(0);
    expect(Number(res.stdout.toString().trim())).toBeLessThanOrEqual(64);
  });

  test("start() E2E: rateLimit inside actions() counts per real visitor IP with action in query, body, or neither", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-actions-rl-e2e-"));
    const repo = join(import.meta.dir, "..");
    try {
      const { publish } = await import("../src/build/build");
      const { start } = await import("../src/server/serve");
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(repo, "src/index.tsx"))};
import { actions } from ${JSON.stringify(join(repo, "src/batteries/forms.ts"))};
import { clientIp, rateLimit } from ${JSON.stringify(join(repo, "src/batteries/ratelimit.ts"))};
const limiter = rateLimit({ limit: 1, window: "60s" });
export default {
  trustProxy: 1,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
    {
      path: "/act/",
      meta: { title: "Act" },
      render: ({ result }) => <main>{JSON.stringify(result ?? null)}</main>,
      action: actions({
        save: async (req) => {
          const ip = clientIp(req);
          const check = await limiter.check(req);
          if (!check.allowed) return new Response("LIMITED:" + ip, { status: 429 });
          return new Response("SAVED:" + ip, { status: 200 });
        },
        other: async () => new Response("OTHER", { status: 200 }),
      }),
    },
  ],
} satisfies Site;`,
      );
      await publish(dir, { json: true });
      using srv = await start(dir, 0);
      const base = srv.url.origin;
      const post = (path: string, xff: string, body = "") =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Sec-Fetch-Site": "same-origin",
            "X-Forwarded-For": xff,
          },
          body,
        });

      // Action in body only -> 400 (body _action not honored)
      const inBody = await post("/act/", "198.51.100.1", "_action=save");
      expect(inBody.status).toBe(400);

      // Action in neither -> 400
      const inNeither = await post("/act/", "198.51.100.1", "x=1");
      expect(inNeither.status).toBe(400);

      // Action in query -> counted per real visitor IP
      const alice1 = await post("/act/?_action=save", "198.51.100.10", "x=1");
      expect(alice1.status).toBe(200);
      expect(await alice1.text()).toBe("SAVED:198.51.100.10");

      const alice2 = await post("/act/?_action=save", "198.51.100.10", "x=1");
      expect(alice2.status).toBe(429);
      expect(await alice2.text()).toBe("LIMITED:198.51.100.10");

      // Different visitor IP gets its own independent bucket
      const bob1 = await post("/act/?_action=save", "198.51.100.20", "x=1");
      expect(bob1.status).toBe(200);
      expect(await bob1.text()).toBe("SAVED:198.51.100.20");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
