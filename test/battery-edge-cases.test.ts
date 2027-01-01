import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { rmSafeSync } from "./_platform";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { h, type ComponentChildren } from "preact";
import { renderToString } from "preact-render-to-string";
import { redisCacheStore } from "../src/batteries/cache-redis";
import { fail } from "../src/batteries/forms";
import { createRealtime } from "../src/batteries/realtime";
import { createSession } from "../src/batteries/session";
import { createUploader, s3Storage, localStorage, UploadError } from "../src/batteries/uploads";
import { signHeaders } from "../src/batteries/uploads-storage";
import { checkLinks, defineCollection, renderMarkdown } from "../src/content/index";
import { renderMdx, renderMdxWithHook } from "../src/content/mdx";
import { resolveMetadata } from "../src/seo/head";
import { decodeEntities, htmlToMarkdown } from "../src/seo/markdown";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const SECRET = "test-regression-secret-32-bytes-0123456789";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSafeSync(tempDirs.pop()!);
});

describe("Battery, content, and SEO edge cases", () => {
  test("signs an address as in Amazon's published example", () => {
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    const address =
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400";
    const signed = new URL(signHeaders(address, "GET", {}, "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"));
    expect(signed.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(signed.searchParams.get("X-Amz-Signature")).toBe(
      "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  test("a direct upload to S3 stays private until it is complete, and one that is swapped meanwhile changes nothing but its bytes", async () => {
    const objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string | null; acl: string | null }>();
    let onRequest = () => {};
    await using s3 = Bun.serve({
      port: 0,
      async fetch(req) {
        onRequest();
        const { pathname, searchParams } = new URL(req.url);
        const key = decodeURIComponent(pathname).slice("/bucket/".length);
        const found = objects.get(key);
        const type = req.headers.get("content-type");
        const acl = req.headers.get("x-amz-acl") ?? searchParams.get("X-Amz-Acl");
        const source = objects.get(req.headers.get("x-amz-copy-source")?.slice("/bucket/".length) ?? "");
        if (source) {
          objects.set(key, { bytes: source.bytes, type, acl });
          return new Response("<CopyObjectResult/>");
        }
        if (req.method === "PUT") {
          objects.set(key, { bytes: await req.bytes(), type, acl });
        } else if (req.method === "DELETE") objects.delete(key);
        else if (!found) return new Response(null, { status: 404 });
        return new Response(req.method === "GET" ? found!.bytes : null, {
          headers: found && { ETag: `"${Bun.hash(found.bytes)}"`, "Content-Length": String(found.bytes.length) },
        });
      },
    });
    const bucket = { endpoint: s3.url.origin, bucket: "bucket", accessKeyId: "id", secretAccessKey: "secret" };
    const uploads = createUploader({
      storage: s3Storage({ ...bucket, acl: "public-read" }),
      secret: SECRET,
      maxBytes: 1024,
      accept: ["image/png"],
    });
    const published = () => [...objects.keys()].filter((key) => !key.startsWith("_pending/"));
    const send = (upload: { url: string }, bytes: Uint8Array<ArrayBuffer>) => {
      const key = decodeURIComponent(new URL(upload.url).pathname).slice("/bucket/".length);
      objects.set(key, { bytes, type: null, acl: null });
      return key;
    };

    const good = uploads.presignPut({ mime: "image/png", size: PNG.length });
    expect(good.url).not.toContain("X-Amz-Acl");
    send(good, PNG);
    const stored = await uploads.complete(good.token);
    expect(objects.get(stored.key)).toMatchObject({ bytes: PNG, acl: "public-read", type: "image/png" });
    // A visitor's name for the file is cut at 128, which can be in the middle of a sign.
    const named = await uploads.download(stored.key, undefined, { filename: "a".repeat(127) + "😀.png" });
    expect(named.status).toBe(200);

    const limited = uploads.presignPut({ mime: "image/png", size: PNG.length, acl: "private" });
    send(limited, PNG);
    expect(objects.get((await uploads.complete(limited.token)).key)?.acl).toBe("private");

    // The address takes only a file of this size. It is swapped before each request to the bucket in turn. The last round
    // has none left to swap it before.
    const script = new TextEncoder().encode("alert(1)".padEnd(PNG.length));
    const ownAddresses = new Set<string>();
    for (let round = 1, requests = round; requests >= round; round++) {
      const before = published();
      const swapped = uploads.presignPut({ mime: "image/png", size: PNG.length });
      ownAddresses.add(send(swapped, PNG));
      requests = 0;
      onRequest = () => {
        if (++requests === round) send(swapped, script);
      };
      const answer = await uploads.complete(swapped.token).catch((error) => error);
      if (answer instanceof UploadError) expect(published()).toEqual(before);
      else expect(objects.get(answer.key)).toMatchObject({ type: "image/png", acl: "public-read" });
    }
    expect(ownAddresses.size).toBeGreaterThan(3);
    // Sending again after the end leaves a file only at the visitor's own address. An empty mark says a token was used.
    const isMark = (key: string) => key.startsWith("_pending/used-") && objects.get(key)!.bytes.length === 0;
    for (const key of objects.keys()) {
      expect(published().includes(key) || ownAddresses.has(key) || isMark(key), key).toBe(true);
    }
  });

  test("only a storage that says it knows no conditions is written to without one", async () => {
    const objects = new Map<string, string>();
    const puts: { isConditional: boolean }[] = [];
    let answers: (readonly [number, string])[] = [];
    let isTaken = false;
    await using s3 = Bun.serve({
      port: 0,
      async fetch(req) {
        const key = new URL(req.url).pathname.slice(1);
        const isConditional = req.headers.get("if-none-match") === "*";
        if (req.method === "PUT") {
          puts.push({ isConditional });
          const [status, code] = (isConditional && answers.shift()) || [200, ""];
          // Somebody else writes the same key between the question whether it is there and the write.
          if (isConditional && isTaken) objects.set(key, "theirs");
          if (code) return new Response(`<?xml version="1.0"?>\n<Error><Code>${code}</Code></Error>`, { status });
          if (isConditional && objects.has(key)) return new Response(null, { status: 412 });
          const source = req.headers.get("x-amz-copy-source");
          if (source && !source.startsWith("/files/")) return new Response(null, { status: 404 });
          objects.set(key, source ? objects.get(source.slice("/files/".length))! : await req.text());
          return new Response(source ? "<CopyObjectResult/>" : null);
        }
        const found = objects.get(key);
        if (found === undefined) return new Response(null, { status: 404 });
        return new Response(req.method === "GET" ? found : null, {
          headers: { ETag: '"1"', "Content-Length": String(found.length) },
        });
      },
    });
    using logged = spyOn(console, "error").mockImplementation(() => {});
    // The bucket is the first part of the host, so nothing else names it.
    const endpoint = `http://files.localhost:${s3.port}`;
    const storage = s3Storage({ endpoint, virtualHostedStyle: true, accessKeyId: "id", secretAccessKey: "secret" });
    const contentType = "image/png";
    const ways = {
      create: (key: string) => storage.create(key, new TextEncoder().encode("ours"), { contentType }),
      copy: (key: string) => storage.copy("source", key, { contentType }),
    };
    const unknown = [
      [501, "NotImplemented"],
      [400, "NotImplemented"],
    ] as const;
    const passing = [
      [429, "SlowDown"],
      [408, "RequestTimeout"],
      [503, "SlowDown"],
      [200, "InternalError"],
    ] as const;
    const final = [
      [400, "InvalidRequest"],
      [403, "AccessDenied"],
      [404, "NoSuchBucket"],
    ] as const;
    for (const [way, write] of Object.entries(ways)) {
      const attempt = async (answer: readonly [number, string], times: number, taken: boolean) => {
        objects.clear();
        objects.set("source", "ours");
        puts.length = 0;
        [answers, isTaken] = [Array(times).fill(answer), taken];
        const result = await write("key").then(
          () => "written",
          (error: UploadError) => error.code,
        );
        return [`${way} ${answer}`, result, objects.get("key"), puts.every(({ isConditional }) => isConditional)];
      };
      for (const answer of unknown)
        expect(await attempt(answer, 1, false)).toEqual([`${way} ${answer}`, "written", "ours", false]);
      for (const answer of passing) {
        expect(await attempt(answer, 1, true)).toEqual([`${way} ${answer}`, "KEY_EXISTS", "theirs", true]);
        expect(await attempt(answer, 1, false)).toEqual([`${way} ${answer}`, "written", "ours", true]);
        expect(await attempt(answer, 9, true)).toEqual([`${way} ${answer}`, "STORAGE_ERROR", "theirs", true]);
      }
      for (const answer of final) {
        logged.mockClear();
        expect(await attempt(answer, 1, true)).toEqual([`${way} ${answer}`, "STORAGE_ERROR", "theirs", true]);
        expect(puts).toHaveLength(1);
        expect(logged.mock.calls.join()).toContain(answer.join(" "));
      }
    }
  }, 30_000);

  test("markup in S3 never has a type that a browser would run", async () => {
    const types = new Map<string, string | null>();
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    await using s3 = Bun.serve({
      port: 0,
      async fetch(req) {
        const key = new URL(req.url).pathname.slice("/bucket/".length);
        if (req.method === "PUT") {
          types.set(key, req.headers.get("content-type"));
          files.set(key, await req.bytes());
        } else if (req.method === "DELETE") files.delete(key);
        else if (!files.has(key)) return new Response(null, { status: 404 });
        return new Response(req.method === "GET" ? files.get(key) : null, {
          headers: { ETag: '"1"', "Content-Length": String(files.get(key)?.length ?? 0) },
        });
      },
    });
    const uploads = createUploader({
      storage: s3Storage({ endpoint: s3.url.origin, bucket: "bucket", accessKeyId: "id", secretAccessKey: "secret" }),
      secret: SECRET,
      maxBytes: 1024,
      accept: [".svg", ".html", "image/png"],
    });
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
    for (const [mime, filename, body, storedType] of [
      ["image/svg+xml", "a.svg", svg, "application/octet-stream"],
      ["text/html", "a.html", html, "application/octet-stream"],
      ["image/png", "a.png", PNG, "image/png"],
    ] as const) {
      types.clear();
      const { url, method, headers, token } = uploads.presignPut({ mime, filename, size: body.length });
      expect((await fetch(url, { method, headers, body })).status).toBe(200);
      expect(await uploads.complete(token)).toMatchObject({ ok: true, mime: storedType });
      const isMark = (key: string) => key.startsWith("_pending/used-");
      expect([mime, ...new Set([...types].flatMap(([key, type]) => (isMark(key) ? [] : [type])))]).toEqual([
        mime,
        ...new Set(["application/octet-stream", storedType]),
      ]);
    }
  });

  test("realtime buildTopic and matchTopic agree on >128-char multi-param topics and slash rejection", async () => {
    const rt = createRealtime();
    const longCh = rt.channel("org:[org]:room:[room]", { public: true });
    const longTopic = longCh.topic({ org: "a".repeat(70), room: "b".repeat(70) });
    expect(longTopic.length).toBeGreaterThan(128);

    const manyCh = rt.channel("a:[a]:b:[b]:c:[c]:d:[d]:e:[e]:f:[f]:g:[g]:h:[h]:i:[i]", { public: true });
    expect(() =>
      manyCh.topic({
        a: "x".repeat(120),
        b: "x".repeat(120),
        c: "x".repeat(120),
        d: "x".repeat(120),
        e: "x".repeat(120),
        f: "x".repeat(120),
        g: "x".repeat(120),
        h: "x".repeat(120),
        i: "x".repeat(120),
      }),
    ).toThrow(RangeError);

    const srv = Bun.serve({
      port: 0,
      fetch(req, s) {
        return rt.handle(req, s) as Promise<Response>;
      },
      websocket: rt.websocket,
    });
    rt.attach(srv);
    try {
      const ac = new AbortController();
      const okRes = await fetch(`http://127.0.0.1:${srv.port}/_bloodjet/rt?channel=${encodeURIComponent(longTopic)}`, {
        signal: ac.signal,
      });
      expect(okRes.status).toBe(200);
      await okRes.body?.cancel();
      ac.abort();

      // Dynamic param containing '/' must be rejected by matchTopic just like buildTopic
      const slashRes = await fetch(
        `http://127.0.0.1:${srv.port}/_bloodjet/rt?channel=${encodeURIComponent("org:acme:room:bad/slash")}`,
      );
      expect(slashRes.status).toBe(404);
    } finally {
      rt.detach?.(srv);
      srv.stop(true);
    }
  });

  test("session.get(req, emptyCookies) and session.clear({ cookies, request }) fall back to request cookies", async () => {
    const sess = createSession<{ userId: string }>({ store: ":memory:" });
    const writeJar = new Bun.CookieMap();
    await sess.set(writeJar, { userId: "alice" });
    const rawCookie = writeJar.get(sess.name)!;
    const authedReq = new Request("https://example.com/", { headers: { cookie: `${sess.name}=${rawCookie}` } });

    expect(await sess.get(authedReq, new Bun.CookieMap())).toEqual({ userId: "alice" });

    const clearJar = new Bun.CookieMap();
    await sess.clear({ cookies: clearJar, request: authedReq });
    expect(clearJar.toSetCookieHeaders()[0]).toContain("Max-Age=0");
    expect(await sess.get(authedReq)).toBeNull();
    // Same-request get after clear does not resurrect from request header
    expect(await sess.get({ cookies: clearJar, request: authedReq })).toBeNull();
  });

  test("defineCollection MDX entry.render(extra) and <Content components> work without and with options.mdx", async () => {
    const dir = makeTempDir("bj-edge-");
    writeFileSync(
      join(dir, "post.mdx"),
      'export const label = "FROM_EXPORT";\n\n# Hi\n\n<Badge text={label} />\n<Extra />\n',
    );

    const Badge = ({ text }: { text: string }) => h("span", { class: "badge" }, text);
    const CustomBadge = ({ text }: { text: string }) => h("em", { class: "custom" }, text);
    const Extra = () => h("b", null, "EXTRA_OK");

    const col = defineCollection({ dir, root: dirname(dir), components: { Badge } });
    const mdxEntry = (await col.get("post"))!;
    expect(mdxEntry.html).toContain('<span class="badge">FROM_EXPORT</span>');

    const withExtra = mdxEntry.render({ Extra });
    expect(withExtra.html).toContain('<span class="badge">FROM_EXPORT</span>');
    expect(withExtra.html).toContain("<b>EXTRA_OK</b>");

    const overridden = renderToString(h(mdxEntry.Content, { components: { Badge: CustomBadge, Extra } }));
    expect(overridden).toContain('<em class="custom">FROM_EXPORT</em>');
    expect(overridden).toContain("<b>EXTRA_OK</b>");

    // options.mdx returning VNode
    const colHookVNode = defineCollection({
      dir,
      root: dirname(dir),
      glob: "post.mdx",
      mdx: () => h("div", null, "HOOK_VNODE_OK"),
    });
    const hookVNodeEntry = (await colHookVNode.all())[0]!;
    expect(hookVNodeEntry.render({ Extra }).html).toBe("<div>HOOK_VNODE_OK</div>");

    // options.mdx returning ComponentType (e.g. @mdx-js/mdx compiled component)
    const colHookComp = defineCollection({
      dir,
      root: dirname(dir),
      glob: "post.mdx",
      mdx:
        () =>
        ({ components }) =>
          h("div", null, components?.Extra ? h(components.Extra, {}) : "NO_EXTRA"),
    });
    const hookCompEntry = (await colHookComp.all())[0]!;
    expect(hookCompEntry.html).toBe("<div>NO_EXTRA</div>");
    expect(hookCompEntry.render({ Extra }).html).toBe("<div><b>EXTRA_OK</b></div>");
    expect(renderToString(h(hookCompEntry.Content, { components: { Extra } }))).toBe("<div><b>EXTRA_OK</b></div>");
  });

  test("renderMdxWithHook populates toc, links, and images immediately before .html access", async () => {
    const hookOut = await renderMdxWithHook("# Hello", {
      mdx: () =>
        h(
          "div",
          null,
          h("h1", { id: "hello" }, "Hello"),
          h("a", { href: "/missing" }, "Broken"),
          h("img", { src: "/a.png" }),
        ),
    });
    expect(hookOut.toc).toEqual([{ depth: 1, id: "hello", text: "Hello" }]);
    expect(hookOut.links).toEqual(["/missing"]);
    expect(hookOut.images).toEqual(["/a.png"]);
  });

  test("MDX findClosingTag supports nested self-closing components of the same name", () => {
    const Box = ({ title, children }: { title?: string; children?: ComponentChildren }) =>
      h("div", { "data-box": title ?? "outer" }, children);

    const r1 = renderMdx('<Box><Box title="inner" /></Box>', { components: { Box } });
    expect(r1.html.replace(/\n/g, "")).toBe('<div data-box="outer"><div data-box="inner"></div></div>');

    const r2 = renderMdx('<Box><Box/><Box title="a/b>" /></Box>', { components: { Box } });
    expect(r2.html).toContain('data-box="a/b>"');

    const r3 = renderMdx('<Box><Box><Box title="leaf" /></Box></Box>', { components: { Box } });
    expect(r3.html.replace(/\n/g, "")).toBe(
      '<div data-box="outer"><div data-box="outer"><div data-box="leaf"></div></div></div>',
    );

    expect(() => renderMdx("<Box><Box title='inner' />", { components: { Box } })).toThrow(/Unclosed <Box>/);
  });

  test("collection.get(slug) enforces options.glob and excluded directories", async () => {
    const dir = makeTempDir("bj-edge-");
    writeFileSync(join(dir, "secret.md"), "---\ntitle: Secret\n---\nPrivate doc\n");
    mkdirSync(join(dir, "posts"), { recursive: true });
    writeFileSync(join(dir, "posts", "first.md"), "---\ntitle: First\n---\nHello\n");
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "readme.md"), "---\ntitle: Pkg\n---\nSkip\n");
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "out.md"), "---\ntitle: Dist\n---\nSkip\n");
    mkdirSync(join(dir, ".bloodjet-tmp"), { recursive: true });
    writeFileSync(join(dir, ".bloodjet-tmp", "cache.md"), "---\ntitle: Cache\n---\nSkip\n");

    const postsCol = defineCollection({ dir, root: dirname(dir), glob: "posts/**/*.md" });
    expect((await postsCol.all()).map((e) => e.slug)).toEqual(["posts/first"]);
    expect(await postsCol.get("posts/first")).toBeDefined();
    expect(await postsCol.get("secret")).toBeUndefined();

    const defaultCol = defineCollection({ dir, root: dirname(dir) });
    expect(await defaultCol.get("node_modules/pkg/readme")).toBeUndefined();
    expect(await defaultCol.get("dist/out")).toBeUndefined();
    expect(await defaultCol.get(".bloodjet-tmp/cache")).toBeUndefined();
  });

  test("checkLinks resolves relative links from index pages correctly", async () => {
    const dir = makeTempDir("bj-edge-");
    mkdirSync(join(dir, "posts"), { recursive: true });
    writeFileSync(join(dir, "about.md"), "---\ntitle: About\n---\nAbout page\n");
    writeFileSync(
      join(dir, "posts", "index.md"),
      "---\ntitle: Posts\n---\nSee [First](./first) and [About](../about)\n",
    );
    writeFileSync(join(dir, "posts", "first.md"), "---\ntitle: First\n---\nBack to [Posts](./index.md)\n");

    const col = defineCollection({ dir, root: dirname(dir) });
    expect(await checkLinks([col])).toEqual([]);

    // Broken relative link from an index page is still caught
    writeFileSync(join(dir, "posts", "index.md"), "---\ntitle: Posts\n---\nSee [Missing](./nope)\n");
    const issues = await checkLinks([col]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ slug: "posts", href: "./nope", reason: "broken-link" });
  });

  test("renderMarkdownHtml never leaks BJMATH nonce tokens into heading id or toc", () => {
    const md = renderMarkdown("## Energy $E = mc^2$", {
      math: (t) => `<span class="math">${t}</span>`,
    });
    expect(md.html).not.toContain("bjmath");
    expect(md.html).not.toContain("BJMATH");
    expect(md.html).toContain('id="energy-e-mc2"');
    expect(md.toc).toEqual([{ depth: 2, id: "energy-e-mc2", text: "Energy E = mc^2" }]);

    // Math output stays intact even when allowTrustedHtml: true is enabled
    const mdRich = renderMarkdown("## Formula $x^2$", {
      allowTrustedHtml: true,
      math: (t) => `<math><mi>${t}</mi></math>`,
    });
    expect(mdRich.html).toContain("<math><mi>x^2</mi></math>");
    expect(mdRich.toc).toEqual([{ depth: 2, id: "formula-x2", text: "Formula x^2" }]);
  });

  test("decodeEntities does not leak Object.prototype properties on unknown named entities", () => {
    expect(decodeEntities("&toString; and &constructor; and &valueOf; and &amp; &#65;")).toBe(
      "&toString; and &constructor; and &valueOf; and & A",
    );
    expect(htmlToMarkdown("<p>&toString;</p>")).toBe("&amp;toString;\n");
    expect(fail({ s: "err" }, { values: { s: "ok" } }).values.s).toBe("ok");
  });

  test("resolveMetadata title template preserves $ replacement patterns verbatim", () => {
    const meta = resolveMetadata({
      layers: [{ title: { template: "%s | Shop" } }, { title: "Save $$100 & $& $' $`" }],
    });
    expect(meta.title).toBe("Save $$100 & $& $' $` | Shop");
  });
});
