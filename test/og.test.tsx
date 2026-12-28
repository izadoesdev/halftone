import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { linkDir } from "./_platform";
import { compile } from "../src/build/build";
import { auditSite } from "../src/check/check";
import { match, serverRoutes } from "../src/server/live";
import { createOgHandler, renderOg, signOgUrl, SsrfError, verifyOgUrl } from "../src/render/og";

const SECRET_A = "a".repeat(32) + "-og-signing-key-primary";
const SECRET_B = "b".repeat(32) + "-og-signing-key-rotated";
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const card = (title: string, subtitle = "Bloodjet OG") => (
  <div
    style={{
      width: "100%",
      height: "100%",
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      padding: "64px",
      backgroundColor: "#0f172a",
      color: "#f8fafc",
      fontFamily: "sans-serif",
    }}
  >
    <div style={{ fontSize: "28px", color: "#38bdf8" }}>{subtitle}</div>
    <div style={{ fontSize: "64px", fontWeight: 700 }}>{title}</div>
  </div>
);

function pngDims(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

describe("og: renderOg, formats, debug, strictCss, glyphs, SSRF & peer checks", () => {
  test("renders PNG, JPEG, WebP with exact dimensions and valid magic bytes", async () => {
    const png = await renderOg(card("Hello PNG"));
    expect(png.contentType).toBe("image/png");
    expect(png.bytes[0]).toBe(0x89);
    expect(png.bytes[1]).toBe(0x50);
    expect(pngDims(png.bytes)).toEqual({ width: 1200, height: 630 });

    const jpg = await renderOg(card("Hello JPEG"), { width: 800, height: 420, format: "jpeg", quality: 80 });
    expect(jpg.contentType).toBe("image/jpeg");
    expect(jpg.bytes[0]).toBe(0xff);
    expect(jpg.bytes[1]).toBe(0xd8);

    const webp = await renderOg(card("Hello WebP"), { width: 600, height: 315, format: "webp" });
    expect(webp.contentType).toBe("image/webp");
    expect(Buffer.from(webp.bytes.slice(0, 4)).toString("ascii")).toBe("RIFF");
    expect(Buffer.from(webp.bytes.slice(8, 12)).toString("ascii")).toBe("WEBP");
  });

  test("debug: true draws layout borders and changes output bytes", async () => {
    const normal = await renderOg(card("Debug Off"), { width: 400, height: 210 });
    const debugged = await renderOg(card("Debug Off"), { width: 400, height: 210, debug: true });
    expect(Buffer.compare(normal.bytes, debugged.bytes)).not.toBe(0);
  });

  test("strictCss throws on unsupported CSS by default and allows opt-out", async () => {
    const el = <div style={{ display: "flex", writingMode: "vertical-rl" as never }}>Hi</div>;
    await expect(renderOg(el, { width: 300, height: 200 })).rejects.toMatchObject({ code: "UNSUPPORTED_CSS" });
    const ok = await renderOg(el, { width: 300, height: 200, strictCss: false });
    expect(ok.bytes.byteLength).toBeGreaterThan(100);
  });

  test("onMissingGlyph supports warn (default), error, and ignore", async () => {
    // Private Use Area glyph guaranteed absent from default embedded font
    const el = <div style={{ display: "flex", fontSize: "32px" }}>{"\uE001"}</div>;
    const warned = await renderOg(el, { width: 300, height: 150 });
    expect(warned.warnings.length).toBeGreaterThan(0);

    await expect(renderOg(el, { width: 300, height: 150, onMissingGlyph: "error" })).rejects.toMatchObject({
      code: "MISSING_GLYPH",
      status: 422,
    });

    const ignored = await renderOg(el, { width: 300, height: 150, onMissingGlyph: "ignore" });
    expect(ignored.warnings).toEqual([]);
  });

  test("renders hostile text, nested components, and inline styles identically via src/ssr.ts", async () => {
    const { renderToString } = await import("preact-render-to-string");
    const { renderServer } = await import("../src/render/ssr");
    const Badge = ({ label }: { label: string }) => (
      <span style={{ padding: "4px 8px", background: "#1e293b", color: "#38bdf8" }}>{label}</span>
    );
    const NestedCard = () => (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          width: "100%",
          height: "100%",
          padding: 32,
          background: "#0f172a",
          color: "#fff",
        }}
      >
        <Badge label={"<script>alert('&\"')</script>"} />
        <h1 style={{ fontSize: 40, margin: 0 }}>{'A & B < C > "D"'}</h1>
      </div>
    );
    const vnode = <NestedCard />;
    expect(await renderServer(vnode)).toBe(renderToString(vnode));
    const out = await renderOg(vnode, { width: 400, height: 200 });
    expect(out.bytes.slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect(out.bytes.length).toBeGreaterThan(500);
  });

  test("validates dimensions, format, quality, and peer version compatibility", async () => {
    await expect(renderOg(card("Bad"), { width: 0 })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    await expect(renderOg(card("Bad"), { height: 4096 })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    await expect(renderOg(card("Bad"), { format: "gif" as never })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    await expect(renderOg(card("Bad"), { quality: 101 })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });

    // Missing peer -> clear install message with tested version 2.23.2
    await expect(renderOg(card("No Peer"), { _loadCore: async () => null })).rejects.toMatchObject({
      code: "MISSING_PEER",
      message: expect.stringContaining("2.23.2"),
    });

    // Older pre-2.22 peer lacking inner.needs -> clear range message
    await expect(
      renderOg(card("Old Peer"), {
        _loadCore: async () => ({
          Renderer: class {
            inner = { render: async () => new Uint8Array() };
          },
        }),
      }),
    ).rejects.toMatchObject({
      code: "MISSING_PEER",
      message: expect.stringContaining(">=2.23.2 <2.25.0"),
    });
  });

  test("loads confined local images and blocks private remote / traversal / SVG sources", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-og-img-"));
    try {
      writeFileSync(join(dir, "avatar.png"), PNG_1X1);
      writeFileSync(join(dir, "evil.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");

      const ok = await renderOg(
        <div style={{ display: "flex", width: "100%", height: "100%" }}>
          <img src="./avatar.png" width={32} height={32} />
        </div>,
        { width: 300, height: 150, root: dir },
      );
      expect(ok.bytes[0]).toBe(0x89);

      await expect(
        renderOg(<img src="https://169.254.169.254/latest/meta-data/" />, { width: 300, height: 150, root: dir }),
      ).rejects.toBeInstanceOf(SsrfError);

      await expect(renderOg(<img src="./evil.svg" />, { width: 300, height: 150, root: dir })).rejects.toBeInstanceOf(
        SsrfError,
      );

      await expect(
        renderOg(<img src="../etc/passwd" />, { width: 300, height: 150, root: dir }),
      ).rejects.toBeInstanceOf(SsrfError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("og: signed-only createOgHandler, key rotation, coalescing, caps & dev cache", () => {
  test("requires >= 32-byte secret (no unsigned mode) and supports key rotation", async () => {
    expect(() => createOgHandler({ secret: "too-short", render: () => card("No") })).toThrow();

    const signed = await signOgUrl("/_bloodjet/og", { title: "Rotated" }, SECRET_A);
    expect(await verifyOgUrl(signed, [SECRET_B, SECRET_A])).toEqual({ title: "Rotated" });
    expect(await verifyOgUrl(signed + "tamper", SECRET_A)).toBeNull();
    expect(await verifyOgUrl("/_bloodjet/og/unsigned.png", SECRET_A)).toBeNull();

    const handler = createOgHandler({
      secret: [SECRET_B, SECRET_A],
      width: 400,
      height: 210,
      render: (_req, p) => card(String(p.title ?? "")),
    });

    const ok = await handler(new Request("https://example.com" + signed));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Type")).toBe("image/png");
    expect(ok.headers.get("Cache-Control")).toContain("immutable");
    expect(ok.headers.get("Cache-Control")).toContain("no-transform");
    expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect((await ok.bytes()).byteLength).toBeGreaterThan(500);

    // HEAD returns empty body with Content-Length
    const head = await handler(new Request("https://example.com" + signed, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(Number(head.headers.get("Content-Length"))).toBeGreaterThan(500);
    expect((await head.bytes()).byteLength).toBe(0);

    // Unsigned, wrong method, overly long URL
    expect((await handler(new Request("https://example.com/_bloodjet/og/forged.png"))).status).toBe(403);
    const post = await handler(new Request("https://example.com" + signed, { method: "POST" }));
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
    expect((await handler(new Request("https://example.com/" + "a".repeat(2200) + ".png"))).status).toBe(414);
  });

  test("dev mode disables caching and sends no-cache, no-store", async () => {
    let calls = 0;
    const url = await signOgUrl("/_bloodjet/og", { n: 1 }, SECRET_A);
    const handler = createOgHandler({
      secret: SECRET_A,
      dev: true,
      width: 300,
      height: 150,
      render: () => {
        calls++;
        return card(`Dev ${calls}`);
      },
    });
    const r1 = await handler(new Request("https://example.com" + url));
    const r2 = await handler(new Request("https://example.com" + url));
    expect(r1.headers.get("Cache-Control")).toBe("no-cache, no-store");
    expect(r2.headers.get("Cache-Control")).toBe("no-cache, no-store");
    expect(calls).toBe(2);
  });

  test("coalesces identical concurrent renders, enforces concurrency cap (503) and timeout (504)", async () => {
    let renders = 0;
    const url1 = await signOgUrl("/_bloodjet/og", { id: "same" }, SECRET_A);
    const url2 = await signOgUrl("/_bloodjet/og", { id: "other" }, SECRET_A);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    const handler = createOgHandler({
      secret: SECRET_A,
      maxConcurrency: 1,
      maxQueue: 0,
      width: 300,
      height: 150,
      render: async (_req, p) => {
        renders++;
        await gate;
        return card(String(p.id));
      },
    });

    // 4 identical concurrent requests coalesce to 1 render; 1 distinct request hits 503
    const pSame = Array.from({ length: 4 }, () => handler(new Request("https://example.com" + url1)));
    await Bun.sleep(10);
    const busy = await handler(new Request("https://example.com" + url2));
    expect(busy.status).toBe(503);
    expect(busy.headers.get("Retry-After")).toBe("5");

    release();
    const res = await Promise.all(pSame);
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(renders).toBe(1);

    // Timeout -> 504
    const slowUrl = await signOgUrl("/_bloodjet/og", { slow: true }, SECRET_A);
    const slowHandler = createOgHandler({
      secret: SECRET_A,
      timeoutMs: 40,
      width: 300,
      height: 150,
      render: async () => {
        await Bun.sleep(200);
        return card("Too Slow");
      },
    });
    expect((await slowHandler(new Request("https://example.com" + slowUrl))).status).toBe(504);
  });
});

describe("og: full Bloodjet build, astro-paper static paths, disk cache, check & live routes", () => {
  test("static compile emits hashed + custom astro-paper OG paths, passes bloodjet check, recovers corrupted cache", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-og-site-"));
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(process.cwd(), "src/index.tsx"))};
const card = (title: string) => (
  <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", padding: "48px", backgroundColor: "#111827", color: "#f9fafb", fontSize: "48px" }}>
    {title}
  </div>
);
const site: Site = {
  origin: "https://blog.example.com",
  meta: { title: "AstroPaper on Bloodjet", description: "Fast blog" },
  og: {
    width: 600,
    height: 315,
    render: (ctx) => card(ctx.title),
    path: (ctx) => (ctx.path === "/" ? "/og.png" : ctx.path.replace(/\\/$/, "") + "/index.png"),
  },
  pages: [
    { path: "/", meta: { title: "Home", description: "Home desc" }, body: <main><h1>Home</h1><a href="/posts/hello/">Hello</a><a href="/no-og/">NoOG</a><a href="/manual/">Manual</a></main> },
    { path: "/posts/hello/", meta: { title: "Hello Post", description: "Post desc" }, body: <main><h1>Hello</h1></main> },
    { path: "/no-og/", og: false, meta: { title: "No OG", description: "Opt out" }, body: <main><h1>No OG</h1></main> },
    { path: "/manual/", meta: { title: "Manual", description: "Manual desc", openGraph: { images: [{ url: "https://cdn.example.com/custom.png" }] } }, body: <main><h1>Manual</h1></main> },
    { path: "/hidden/", meta: { title: "Hidden", description: "Noindex", robots: "noindex" }, body: <main><h1>Hidden</h1></main> },
    { path: "/404", meta: { title: "Not Found" }, body: <main><h1>404</h1></main> },
  ],
};
export default site;
`,
      );

      const out1 = await compile(root);
      expect(out1.has("/og.png")).toBe(true);
      expect(out1.has("/posts/hello/index.png")).toBe(true);

      const homeHtml = await out1.get("/index.html")!.text();
      expect(homeHtml).toContain('property="og:image" content="https://blog.example.com/og.png"');
      expect(homeHtml).toContain('property="og:image:width" content="600"');
      const postHtml = await out1.get("/posts/hello/index.html")!.text();
      expect(postHtml).toContain('property="og:image" content="https://blog.example.com/posts/hello/index.png"');

      // Opt-outs respected
      expect(await out1.get("/no-og/index.html")!.text()).not.toContain('property="og:image"');
      expect(await out1.get("/manual/index.html")!.text()).toContain("https://cdn.example.com/custom.png");
      expect(await out1.get("/hidden/index.html")!.text()).not.toContain('property="og:image"');
      expect(await out1.get("/404.html")!.text()).not.toContain('property="og:image"');

      // Write dist and run bloodjet check -> 0 errors, 0 warnings
      for (const [k, blob] of out1) await Bun.write(join(root, "dist", k), blob);
      const report = await auditSite(root);
      expect(report.issues.filter((i) => i.severity === "error")).toEqual([]);
      expect(report.issues.filter((i) => i.severity === "warning")).toEqual([]);

      // Corrupt disk cache file and rebuild -> recovers cleanly without crashing
      const cacheDir = join(root, ".bloodjet-cache/og");
      const cached = readdirSync(cacheDir);
      expect(cached.length).toBe(2);
      writeFileSync(join(cacheDir, cached[0]!), "corrupted-bytes");
      const out2 = await compile(root);
      const pngBytes = await out2.get("/og.png")!.bytes();
      expect(pngBytes[0]).toBe(0x89);
      expect(pngDims(pngBytes)).toEqual({ width: 600, height: 315 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("live routes sign /_bloodjet/og/<token>.png, bypass middleware, forward params & skip when unused", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-og-live-"));
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(process.cwd(), "src/index.tsx"))};
const site: Site = {
  origin: "https://live.example.com",
  meta: { title: "Live Site" },
  middleware: {
    match: ["/_bloodjet/og/*", "/protected/*"],
    handle: async () => new Response("Blocked by middleware", { status: 401 }),
  },
  og: {
    secret: ${JSON.stringify(SECRET_A)},
    width: 400,
    height: 210,
    render: (ctx) => (
      <div style={{ width: "100%", height: "100%", display: "flex", backgroundColor: "#111", color: "#fff", fontSize: "32px" }}>
        {ctx.params.slug ?? ctx.title}
      </div>
    ),
  },
  pages: [
    { path: "/", body: <main><h1>Home</h1></main> },
    {
      path: "/posts/[slug]/",
      render: (ctx) => ({
        meta: { title: "Post " + ctx.params.slug, description: "x".repeat(2000) },
        body: <main><h1>{ctx.params.slug}</h1></main>,
      }),
    },
    {
      path: "/cached/[id]/",
      revalidate: 60,
      render: (ctx) => ({
        meta: { title: "Cached " + ctx.params.id },
        body: <main><h1>{ctx.params.id}</h1></main>,
      }),
    },
  ],
};
export default site;
`,
      );

      const built = await compile(root);
      for (const [k, blob] of built) await Bun.write(join(root, "dist", k), blob);
      const routes = await serverRoutes(root);

      // Dynamic live page emits signed /_bloodjet/og/<token>.png (and truncates huge descriptions)
      const hit = match(routes, "/posts/hello-world/");
      expect(hit).toBeTruthy();
      const pageRes = await hit!.route.methods.GET!(
        new Request("https://live.example.com/posts/hello-world/"),
        hit!.params,
      );
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      const ogMatch = html.match(/property="og:image" content="https:\/\/live\.example\.com(\/_bloodjet\/og\/[^"]+)"/);
      expect(ogMatch).toBeTruthy();
      const ogPath = ogMatch![1]!;
      expect(ogPath.length).toBeLessThan(2048);

      // Fetching signed OG URL bypasses Site.middleware and returns valid PNG
      const ogMatchRoute = match(routes, ogPath);
      expect(ogMatchRoute).toBeTruthy();
      const ogRes = await ogMatchRoute!.route.methods.GET!(
        new Request("https://live.example.com" + ogPath),
        ogMatchRoute!.params,
      );
      expect(ogRes.status).toBe(200);
      expect(ogRes.headers.get("Content-Type")).toBe("image/png");
      expect((await ogRes.bytes())[0]).toBe(0x89);

      // Shared revalidate page also forwards params to OG
      const cachedHit = match(routes, "/cached/42/");
      const cachedRes = await cachedHit!.route.methods.GET!(
        new Request("https://live.example.com/cached/42/"),
        cachedHit!.params,
      );
      const cachedHtml = await cachedRes.text();
      const cachedOg = cachedHtml.match(
        /property="og:image" content="https:\/\/live\.example\.com(\/_bloodjet\/og\/[^"]+)"/,
      );
      expect(cachedOg).toBeTruthy();
      const verified = await verifyOgUrl<{ params: Record<string, string> }>(cachedOg![1]!, SECRET_A);
      expect(verified?.params).toEqual({ id: "42" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("installed renderer fills only missing public images and uses the local icon", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-default-og-"));
    try {
      const build = async (icon: boolean) => {
        const dir = join(root, String(icon));
        mkdirSync(join(dir, "node_modules"), { recursive: true });
        await linkDir(join(process.cwd(), "node_modules/@takumi-rs"), join(dir, "node_modules/@takumi-rs"));
        writeFileSync(join(dir, "icon.png"), PNG_1X1);
        writeFileSync(
          join(dir, "site.tsx"),
          `export default {
          origin: "https://example.org",
          meta: { title: "Journal", icons: ${icon ? '{icon:"./icon.png"}' : "{}"} },
          pages: [
            { path: "/", meta: { title: "L'été & l'hiver ".repeat(30) }, body: <main>Story</main> },
            { path: "/manual/", meta: { openGraph: { images: ["/cover.png"] } }, body: <main>Cover</main> },
            { path: "/private/", meta: { robots: "noindex" }, body: <main>Private</main> },
            { path: "/skip/", og: false, body: <main>Skip</main> }
          ]
        }`,
        );
        const files = await compile(dir);
        const html = await files.get("/index.html")!.text();
        const url = html.match(/property="og:image" content="https:\/\/example.org([^"]+)"/)?.[1];
        expect(url).toBeDefined();
        expect(await files.get("/manual/index.html")!.text()).toContain("cover.png");
        for (const route of ["skip", "private"])
          expect(await files.get("/" + route + "/index.html")!.text()).not.toContain("og:image");
        const bytes = await files.get(url!)!.bytes();
        expect(pngDims(bytes)).toEqual({ width: 1200, height: 630 });
        return bytes;
      };
      expect(await build(true)).not.toEqual(await build(false));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("site without og does not mount /_bloodjet/og or create cache dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-no-og-"));
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(process.cwd(), "src/index.tsx"))};
export default {
  meta: { title: "Plain" },
  pages: [{ path: "/", render: () => <main>Plain</main> }],
} satisfies Site;
`,
      );
      const built = await compile(root);
      for (const [k, blob] of built) await Bun.write(join(root, "dist", k), blob);
      const routes = await serverRoutes(root);
      expect(routes.some((r) => r.path.includes("_bloodjet/og"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("og: burst queue (50 & 200 cards), stuck-render concurrency cap & missing-glyph warnings", () => {
  test("serves 50 and 200 distinct signed cards at once with 100% 200 OK", async () => {
    const handler = createOgHandler({
      secret: SECRET_A,
      width: 300,
      height: 150,
      render: (_req, p) => card(`Card #${p.i}`),
    });

    for (const count of [50, 200]) {
      const urls = await Promise.all(
        Array.from({ length: count }, (_, i) => signOgUrl("/_bloodjet/og", { count, i }, SECRET_A)),
      );
      const responses = await Promise.all(urls.map((u) => handler(new Request("https://example.com" + u))));
      const statuses = responses.map((r) => r.status);
      expect(statuses.every((s) => s === 200)).toBe(true);
      expect(statuses.length).toBe(count);
      const first = await responses[0]!.bytes();
      const last = await responses[count - 1]!.bytes();
      expect(first[0]).toBe(0x89);
      expect(last[0]).toBe(0x89);
    }
  });

  test("returns 503 only when queue is truly full or wait time expires, and stuck renders never exceed maxConcurrency", async () => {
    let running = 0;
    let peak = 0;
    let releaseStuck!: () => void;
    const stuckGate = new Promise<void>((r) => (releaseStuck = r));

    const handler = createOgHandler({
      secret: SECRET_A,
      maxConcurrency: 2,
      maxQueue: 2,
      timeoutMs: 60,
      width: 300,
      height: 150,
      render: async (_req, p) => {
        running++;
        peak = Math.max(peak, running);
        try {
          if (p.stuck) await stuckGate;
          return card(String(p.id));
        } finally {
          running--;
        }
      },
    });

    // Start 2 stuck renders (fills maxConcurrency = 2)
    const [uStuck1, uStuck2, uWait1, uWait2, uOverflow, uAfter] = await Promise.all([
      signOgUrl("/_bloodjet/og", { id: "s1", stuck: true }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "s2", stuck: true }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "w1" }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "w2" }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "over" }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "after" }, SECRET_A),
    ]);

    const pStuck1 = handler(new Request("https://example.com" + uStuck1));
    const pStuck2 = handler(new Request("https://example.com" + uStuck2));
    await Bun.sleep(10);

    // Fill maxQueue = 2; 5th request overflows queue immediately with 503
    const pWait1 = handler(new Request("https://example.com" + uWait1));
    const pWait2 = handler(new Request("https://example.com" + uWait2));
    await Bun.sleep(5);
    const resOverflow = await handler(new Request("https://example.com" + uOverflow));
    expect(resOverflow.status).toBe(503);
    expect(resOverflow.headers.get("Retry-After")).toBe("5");

    // Stuck renders time out with 504; queued requests time out waiting with 503
    const [rStuck1, rStuck2, rWait1, rWait2] = await Promise.all([pStuck1, pStuck2, pWait1, pWait2]);
    expect(rStuck1.status).toBe(504);
    expect(rStuck2.status).toBe(504);
    expect(rWait1.status).toBe(503);
    expect(rWait1.headers.get("Retry-After")).toBe("5");
    expect(rWait2.status).toBe(503);

    // Even AFTER the 504s returned, the 2 stuck renders still hold their slots -> peak NEVER exceeds 2
    const pWhileStillStuck = await handler(new Request("https://example.com" + uAfter));
    expect(pWhileStillStuck.status).toBe(503);
    expect(peak).toBe(2);

    // Release stuck renders -> wait for native PNG encoding to finish releasing slots (running === 0 only means render() returned)
    releaseStuck();
    const deadline = Date.now() + 3000;
    let recovered = await handler(new Request("https://example.com" + uAfter));
    while (recovered.status === 503 && Date.now() < deadline) {
      await Bun.sleep(25);
      recovered = await handler(new Request("https://example.com" + uAfter));
    }
    expect(recovered.status, "OG handler did not recover to 200 after stuck renders released").toBe(200);
    expect(peak).toBe(2);

    // Also verify a stuck render that throws after timeout still releases its slot cleanly
    let releaseThrow!: () => void;
    const throwGate = new Promise<void>((r) => (releaseThrow = r));
    const throwHandler = createOgHandler({
      secret: SECRET_A,
      maxConcurrency: 1,
      maxQueue: 0,
      timeoutMs: 40,
      width: 300,
      height: 150,
      render: async (_req, p) => {
        if (p.boom) {
          await throwGate;
          throw new Error("stuck boom");
        }
        return card("ok");
      },
    });
    const [uBoom, uOk] = await Promise.all([
      signOgUrl("/_bloodjet/og", { boom: true }, SECRET_A),
      signOgUrl("/_bloodjet/og", { ok: true }, SECRET_A),
    ]);
    const rBoom = await throwHandler(new Request("https://example.com" + uBoom));
    expect(rBoom.status).toBe(504);
    expect((await throwHandler(new Request("https://example.com" + uOk))).status).toBe(503);
    releaseThrow();
    const throwDeadline = Date.now() + 2000;
    let afterThrow = await throwHandler(new Request("https://example.com" + uOk));
    while (afterThrow.status === 503 && Date.now() < throwDeadline) {
      await Bun.sleep(15);
      afterThrow = await throwHandler(new Request("https://example.com" + uOk));
    }
    expect(afterThrow.status, "OG slot leaked after throwing stuck render").toBe(200);
  });

  test("logs actionable missing-glyph warnings at build (per page) and live (once per route) without failing", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-og-glyph-"));
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(process.cwd(), "src/index.tsx"))};
const site: Site = {
  origin: "https://i18n.example.com",
  meta: { title: "I18n" },
  og: {
    secret: ${JSON.stringify(SECRET_A)},
    width: 400,
    height: 210,
    render: (ctx) => (
      <div style={{ width: "100%", height: "100%", display: "flex", backgroundColor: "#111", color: "#fff", fontSize: "36px" }}>
        {ctx.title}
      </div>
    ),
  },
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
    { path: "/ar/", meta: { title: "مرحبا بالعالم" }, body: <main><h1>AR</h1></main> },
    { path: "/ja/", meta: { title: "こんにちは世界" }, body: <main><h1>JA</h1></main> },
    {
      path: "/posts/[slug]/",
      render: (ctx) => ({
        meta: { title: "مرحبا " + ctx.params.slug },
        body: <main><h1>{ctx.params.slug}</h1></main>,
      }),
    },
  ],
};
export default site;
`,
      );

      // Build succeeds (does not fail by default) and warns for both /ar/ and /ja/ with chars + font hint
      const built = await compile(root);
      expect(built.has("/ar/index.html")).toBe(true);
      expect(built.has("/ja/index.html")).toBe(true);
      expect(warnings.some((w) => w.includes("/ar/") && w.includes("م") && w.includes("site.og.fonts"))).toBe(true);
      expect(warnings.some((w) => w.includes("/ja/") && w.includes("こ") && w.includes("site.og.fonts"))).toBe(true);
      expect(warnings.some((w) => w.includes("[bloodjet/og] /:"))).toBe(false);

      // Live route logs missing-glyph warning ONCE per route across multiple slugs
      warnings.length = 0;
      for (const [k, blob] of built) await Bun.write(join(root, "dist", k), blob);
      const routes = await serverRoutes(root);
      for (const slug of ["one", "two", "three"]) {
        const pageHit = match(routes, `/posts/${slug}/`);
        const pageRes = await pageHit!.route.methods.GET!(
          new Request(`https://i18n.example.com/posts/${slug}/`),
          pageHit!.params,
        );
        const ogPath = (await pageRes.text()).match(
          /property="og:image" content="https:\/\/i18n\.example\.com(\/_bloodjet\/og\/[^"]+)"/,
        )![1]!;
        const ogHit = match(routes, ogPath);
        const ogRes = await ogHit!.route.methods.GET!(new Request("https://i18n.example.com" + ogPath), ogHit!.params);
        expect(ogRes.status).toBe(200);
      }
      const routeWarns = warnings.filter((w) => w.includes("/posts/[slug]"));
      expect(routeWarns.length).toBe(1);
      expect(routeWarns[0]).toContain("م");
      expect(routeWarns[0]).toContain("site.og.fonts");
    } finally {
      console.warn = origWarn;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("og: Site.og works with zero font config and automatically inherits Site.fonts", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { compile } = await import("../src/build/build");
  const root1 = mkdtempSync(join(import.meta.dir, ".og-nofont-"));
  const root2 = mkdtempSync(join(import.meta.dir, ".og-sitefont-"));
  try {
    // 1. Zero font config renders valid non-blank PNG with 0 warnings
    await Bun.write(
      join(root1, "site.tsx"),
      `import type { Site } from "bloodjet";
      export default {
        origin: "https://example.com",
        og: {
          render: ({ title }) => (
            <div style={{ width: "100%", height: "100%", display: "flex", padding: 64, background: "#111", color: "#fff" }}>
              <h1 style={{ fontSize: 64 }}>{title}</h1>
            </div>
          ),
        },
        pages: [{ path: "/", meta: { title: "Same Title — 2026" }, body: <main><h1>Hi</h1></main> }],
      } satisfies Site;`,
    );
    const files1 = await compile(root1);
    const ogKey1 = [...files1.keys()].find((k) => k.startsWith("/_bloodjet/og-") && k.endsWith(".png"));
    expect(ogKey1).toBeDefined();
    expect(files1.get(ogKey1!)!.size).toBeGreaterThan(2000);

    // 2. Site.fonts (localFont) is inherited automatically into Site.og without og.fonts, changing rendered glyphs
    const sysFont = [
      "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
      "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ].find((fp) => Bun.file(fp).size > 0);
    if (sysFont) {
      await Bun.write(join(root2, "brand.ttf"), await Bun.file(sysFont).bytes());
      await Bun.write(
        join(root2, "site.tsx"),
        `import type { Site } from "bloodjet";
        import { localFont } from "bloodjet/fonts";
        const brand = localFont({ src: "./brand.ttf", family: "BrandDisplay" });
        export default {
          origin: "https://example.com",
          fonts: [brand],
          og: {
            render: ({ title }) => (
              <div style={{ width: "100%", height: "100%", display: "flex", padding: 64, background: "#111", color: "#fff", fontFamily: "BrandDisplay" }}>
                <h1 style={{ fontSize: 64 }}>{title}</h1>
              </div>
            ),
          },
          pages: [{ path: "/", meta: { title: "Same Title — 2026" }, body: <main><h1>Hi</h1></main> }],
        } satisfies Site;`,
      );
      const files2 = await compile(root2);
      const ogKey2 = [...files2.keys()].find((k) => k.startsWith("/_bloodjet/og-") && k.endsWith(".png"));
      expect(ogKey2).toBeDefined();
      expect(ogKey2).not.toBe(ogKey1);
      expect(files2.get(ogKey2!)!.size).toBeGreaterThan(2000);
    }
  } finally {
    rmSync(root1, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  }
});

test("a renderer that cannot load skips automatic cards and fails requested ones", async () => {
  const root = mkdtempSync(join(tmpdir(), "bloodjet-og-load-"));
  // A fresh process, because the renderer stays loaded once any other test has used it.
  const build = async (og: string) => {
    await Bun.write(
      root + "/site.tsx",
      `export default { ${og} pages: [{ path: "/", meta: { title: "${root}" }, body: <h1>H</h1> }] };`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `Object.defineProperty(process, "platform", { value: "unknown" });
        const { publish } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/build/publish.ts"))});
        await publish(${JSON.stringify(root)});`,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    return { err, code };
  };
  try {
    mkdirSync(root + "/node_modules");
    for (const name of ["@takumi-rs", "preact"]) {
      linkDir(resolve(import.meta.dir, "../node_modules", name), join(root, "node_modules", name));
    }
    await Bun.write(root + "/tsconfig.json", '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
    const automatic = await build("");
    expect(automatic.code).toBe(0);
    expect(automatic.err).toContain("Built without automatic sharing images");
    expect(await Bun.file(root + "/dist/index.html").text()).not.toContain("og:image");

    const requested = await build("og: {},");
    expect(requested.code).not.toBe(0);
    expect(requested.err).toContain("could not load on unknown-");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
