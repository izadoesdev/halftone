import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { asset, httpCache, prepare } from "../src/http/delivery";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const data = JSON.stringify({ countries: Array(240).fill("Palestine") });
const request = (accept: string, match?: string) =>
  new Request("http://localhost/", {
    headers: { "Accept-Encoding": accept, ...(match && { "If-None-Match": match }) },
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bj-deliv-"));
});
afterEach(async () => {
  await rmSafe(root);
});

test("negotiates the prepared snapshot, including weighted and excluded encodings", async () => {
  const file = Bun.file(root + "/dist/world.geojson");
  await Bun.write(file, data);
  await prepare(root, new Map([["/world.geojson", file]]));
  const get = await asset(httpCache(root), file, { "Content-Type": file.type, "Cache-Control": "no-cache" });
  const missing = await asset(httpCache(root), file, { "Content-Type": file.type }, 404);
  await rmSafe(root);
  for (const [accept, expected] of [
    ["GZip, BR", "br"],
    ["br;q=0.3, gzip;q=0.8", "gzip"],
    ["gzip;q=0.8, br;q=0.9", "br"],
    ["br;q=0, *;q=1", "gzip"],
    ["br;q=0.3, *;q=0.6", "gzip"],
    ["br;q=0.3, gzip;q=0, *;q=0.6", null],
    ["br;q=0.3, gzip;q=0, *;q=0.6, identity;q=0", "br"],
    ["*;q=0, br; q=0.9", "br"],
    ["identity;q=1, *;q=0.3", null],
    ["br;q=0, gzip;q=0", null],
  ] as const) {
    const res = get(request(accept));
    expect(res.headers.get("content-encoding")).toBe(expected);
    const format = expected === "br" ? ("brotli" as CompressionFormat) : "gzip";
    const body = expected ? res.body?.pipeThrough(new DecompressionStream(format)) : res.body;
    expect(await new Response(body).text()).toBe(data);
  }
  expect(get(request("identity;q=0, br;q=0")).status).toBe(406);
  expect(get(request("*;q=0")).status).toBe(406);
  const tags = ["br", "gzip", "identity"].map((format) => get(request(format)).headers.get("etag")!);
  expect(new Set(tags).size).toBe(3);
  for (const tag of tags) expect(tag).toMatch(/^"[^"]+"$/);
  expect(get(request("gzip", tags[0])).status).toBe(200);
  const valid = get(request("br", `"old", W/${tags[0]}`));
  expect(valid.status).toBe(304);
  expect(valid.body).toBeNull();
  expect(valid.headers.get("etag")).toBe(tags[0]);
  expect(valid.headers.get("cache-control")).toBe("no-cache");
  expect(valid.headers.get("vary")).toBe("Accept-Encoding");
  expect(missing(request("br", "*")).status).toBe(404);
});

test("recovers from damaged compression files at startup and repairs them on the next build", async () => {
  const file = Bun.file(root + "/dist/page.html");
  await Bun.write(file, data);
  const files = new Map([["/page.html", file]]);
  await prepare(root, files);
  const stored = [...new Bun.Glob(".bloodjet-cache/http/*").scanSync({ cwd: root })];
  expect(stored).toHaveLength(2);
  for (const path of stored) await Bun.write(root + "/" + path, "corrupt");
  const get = await asset(httpCache(root), file, {});
  for (const [ext, format] of [
    ["br", "brotli"],
    ["gzip", "gzip"],
  ]) {
    const body = get(request(ext)).body?.pipeThrough(new DecompressionStream(format as CompressionFormat));
    expect(await new Response(body).text()).toBe(data);
  }
  await prepare(root, files);
  for (const path of stored) {
    const format = path.endsWith(".br") ? ("brotli" as CompressionFormat) : "gzip";
    const body = Bun.file(root + "/" + path)
      .stream()
      .pipeThrough(new DecompressionStream(format));
    expect(await new Response(body).text()).toBe(data);
  }
});

test("failed preparation drains shared work and preserves the last cache until a successful retry", async () => {
  await prepare(root, new Map([["/old.html", new Blob([data])]]));
  const path = root + "/removed.css";
  await Bun.write(path, data);
  const missing = Bun.file(path);
  expect(missing.size).toBe(data.length);
  await Bun.file(path).delete();
  const page = new Blob(["new", data]);
  const files = new Map<string, Blob>([
    ["/removed.css", missing],
    ["/a.html", page],
    ["/b.html", page],
  ]);
  const cached = () => [...new Bun.Glob(".bloodjet-cache/http/*").scanSync({ cwd: root })];
  await expect(prepare(root, files)).rejects.toMatchObject({ code: "ENOENT" });
  expect(cached()).toHaveLength(4);
  files.delete("/removed.css");
  const sizes = await prepare(root, files);
  expect(cached()).toHaveLength(2);
  const size = Bun.file(root + "/" + cached().find((name) => name.endsWith(".br"))).size;
  expect(sizes.get("/a.html")).toBe(size);
  expect(sizes.get("/b.html")).toBe(size);
});

test("skips tiny and binary assets and ignores stale sidecars after deployment", async () => {
  for (const [name, body] of [
    ["tiny.css", "p{}"],
    ["binary.png", data],
    ["page.html", data],
  ]) {
    const path = root + "/dist/" + name;
    await Bun.write(path, body);
    const file = Bun.file(path);
    await prepare(root, new Map([["/" + name, file]]));
    const get = await asset(httpCache(root), file, { "Content-Type": file.type });
    const res = get(request("br, gzip"));
    expect(res.headers.get("content-encoding")).toBe(name === "page.html" ? "br" : null);
    const etag = res.headers.get("etag")!;
    expect(get(request("br, gzip", etag)).status).toBe(304);
    await Bun.write(path, body + " changed");
    const cold = await asset(httpCache(root), Bun.file(path), { "Content-Type": file.type });
    expect(cold(request("br, gzip", etag)).status).toBe(200);
    const refreshed = cold(request("gzip", etag));
    const decoded = refreshed.headers.has("content-encoding")
      ? refreshed.body?.pipeThrough(new DecompressionStream("gzip"))
      : refreshed.body;
    expect(await new Response(decoded).text()).toBe(body + " changed");
    expect(cold(request("gzip, identity;q=0")).status).toBe(name === "page.html" ? 200 : 406);
  }
});

test("applies tag and date preconditions in order, even for writes in the same second", async () => {
  const stamp = Date.UTC(2025, 0, 2);
  const current = new Date(stamp).toUTCString();
  const earlier = new Date(stamp - 1000).toUTCString();
  const snapshot = async (file: Blob) => {
    const handler = await asset(undefined, file, {});
    return (headers: HeadersInit = {}) => handler(new Request("http://localhost/", { headers }));
  };
  const old = await snapshot(new File(["first"], "page", { lastModified: stamp }));
  const get = await snapshot(new File(["changed"], "page", { lastModified: stamp + 900 }));
  const tag = get().headers.get("etag")!;
  const previous = old().headers.get("etag")!;
  expect(get().headers.get("last-modified")).toBe(current);
  expect(get({ "If-Modified-Since": current }).status).toBe(304);
  expect(get({ "If-Modified-Since": earlier }).status).toBe(200);
  expect(get({ "If-Modified-Since": "2099" }).status).toBe(200);
  expect(await get({ "If-None-Match": previous, "If-Modified-Since": current }).text()).toBe("changed");
  expect(get({ "If-Unmodified-Since": earlier }).status).toBe(412);
  expect(get({ "If-Match": tag, "If-Unmodified-Since": earlier }).status).toBe(200);
  expect(get({ "If-Match": "W/" + tag, "If-None-Match": "*" }).status).toBe(412);
  const generated = await snapshot(new Blob(["generated"]));
  expect(generated().headers.has("last-modified")).toBe(false);
  expect(generated({ "If-Modified-Since": current }).status).toBe(200);
});

test("serves resumable downloads from a stable snapshot, with bodyless HEAD and conditional responses", async () => {
  const file = Bun.file(root + "/video.mp4");
  await Bun.write(file, "0123456789");
  const handler = await asset(httpCache(root), file, { "Content-Type": file.type });
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: { "/": { GET: handler } } });
  const get = (headers: HeadersInit = {}, method = "GET") => fetch(server.url, { headers, method });
  const first = await get();
  const tag = first.headers.get("etag")!;
  const date = first.headers.get("last-modified")!;
  expect(first.headers.get("accept-ranges")).toBe("bytes");
  expect(date).toBe(new Date(file.lastModified).toUTCString());
  expect(await first.text()).toBe("0123456789");
  await file.delete();
  for (const [range, contentRange, text] of [
    ["bytes=2-4", "2-4", "234"],
    ["bytes=8-", "8-9", "89"],
    ["bytes=-3", "7-9", "789"],
    ["bytes=6-999999999999999999999", "6-9", "6789"],
  ]) {
    const part = await get({ Range: range, "If-Range": tag });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes ${contentRange}/10`);
    expect(part.headers.get("content-length")).toBe(String(text.length));
    expect(part.headers.get("etag")).toBe(tag);
    expect(await part.text()).toBe(text);
  }
  for (const range of ["bytes=10-", "bytes=-0"]) {
    const unsatisfied = await get({ Range: range });
    expect(unsatisfied.status).toBe(416);
    expect(unsatisfied.headers.get("content-range")).toBe("bytes */10");
    expect(await unsatisfied.text()).toBe("");
  }
  const Range = "bytes=1-2";
  for (const validator of ['"stale"', "W/" + tag, date]) {
    const full = await get({ Range, "If-Range": validator });
    expect(full.status).toBe(200);
    expect(await full.text()).toBe("0123456789");
  }
  expect((await get({ Range, "If-None-Match": tag })).status).toBe(304);
  expect((await get({ Range, "If-Modified-Since": date })).status).toBe(304);
  const head = await get({ Range }, "HEAD");
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe("10");
  expect(await head.text()).toBe("");
});

async function buildSampleSite(dir: string) {
  await Bun.write(
    join(dir, "site.tsx"),
    `import type { Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
export default {
  origin: "https://lazy.example",
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1><p>${"hello world ".repeat(80)}</p></main> },
    { path: "/range/", meta: { title: "Range" }, body: <main><h1>Range</h1><p>${"range body ".repeat(80)}</p></main> },
    { path: "/head/", meta: { title: "Head" }, body: <main><h1>Head</h1><p>${"head body ".repeat(80)}</p></main> },
    { path: "/inm/", meta: { title: "INM" }, body: <main><h1>INM</h1><p>${"inm body ".repeat(80)}</p></main> },
  ],
} satisfies Site;
`,
  );
  await publish(dir, { json: true });
}

test("lazy startup coalesces 50 parallel first requests into one load with identical bodies and ETags", async () => {
  await buildSampleSite(root);
  // Without the cache every load compresses once, so gzip calls count the loads.
  await rmSafe(join(root, ".bloodjet-cache"));
  const origGzip = Bun.gzipSync;
  let gzipCalls = 0;
  (Bun as unknown as { gzipSync: typeof Bun.gzipSync }).gzipSync = ((...args: Parameters<typeof Bun.gzipSync>) => {
    gzipCalls++;
    return origGzip(...args);
  }) as typeof Bun.gzipSync;
  try {
    using srv = await start(root, 0);
    const resps = await Promise.all(
      Array.from({ length: 50 }, () => fetch(new URL("/", srv.url), { headers: { "Accept-Encoding": "br, gzip" } })),
    );
    const bodies = await Promise.all(resps.map((r) => r.text()));
    const etags = new Set(resps.map((r) => r.headers.get("etag")));
    expect(resps.every((r) => r.status === 200)).toBe(true);
    expect(resps.every((r) => r.headers.get("content-encoding") === "br")).toBe(true);
    expect(etags.size).toBe(1);
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain("<h1>Home</h1>");
    expect(gzipCalls).toBe(1);

    // Same coalescing check for .md pair (explicit + Accept: text/markdown in parallel)
    gzipCalls = 0;
    const mdResps = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        i % 2 === 0
          ? fetch(new URL("/range.md", srv.url), { headers: { "Accept-Encoding": "br, gzip" } })
          : fetch(new URL("/range/", srv.url), {
              headers: { Accept: "text/markdown", "Accept-Encoding": "br, gzip" },
            }),
      ),
    );
    const mdBodies = await Promise.all(mdResps.map((r) => r.text()));
    expect(mdResps.every((r) => r.status === 200)).toBe(true);
    expect(new Set(mdBodies).size).toBe(1);
    expect(mdBodies[0]).toContain("# Range");
    // Paired .md builds explicit + negotiated handlers once (2 gzipSync calls total, not 50 or 100)
    expect(gzipCalls).toBe(2);
  } finally {
    (Bun as unknown as { gzipSync: typeof Bun.gzipSync }).gzipSync = origGzip;
  }
});

test("lazy startup serves full static pages and markdown twins even if dist/ is deleted after boot", async () => {
  await buildSampleSite(root);
  using srv = await start(root, 0);
  await rmSafe(join(root, "dist"));

  const html = await fetch(new URL("/", srv.url), { headers: { "Accept-Encoding": "br" } });
  expect(html.status).toBe(200);
  expect(html.headers.get("content-encoding")).toBe("br");
  expect(await html.text()).toContain("<h1>Home</h1>");

  const md = await fetch(new URL("/range.md", srv.url));
  expect(md.status).toBe(200);
  expect(md.headers.get("content-type")).toContain("text/markdown");
  expect(await md.text()).toContain("# Range");
});

test("lazy startup handles Range, HEAD, and If-None-Match as the very first request to a page", async () => {
  await buildSampleSite(root);
  using srv = await start(root, 0);

  // Very first request to /range/ is Range (identity)
  const rRange = await fetch(new URL("/range/", srv.url), {
    headers: { "Accept-Encoding": "identity", Range: "bytes=0-14" },
  });
  expect(rRange.status).toBe(206);
  expect(rRange.headers.get("content-range")).toMatch(/^bytes 0-14\//);
  expect(await rRange.text()).toBe("<!doctype html>");

  // Very first request to /head/ is HEAD
  const rHead = await fetch(new URL("/head/", srv.url), {
    method: "HEAD",
    headers: { "Accept-Encoding": "br, gzip" },
  });
  expect(rHead.status).toBe(200);
  expect(rHead.headers.get("content-encoding")).toBe("br");
  expect(rHead.headers.get("etag")).toMatch(/^"[^"]+"$/);
  expect(await rHead.text()).toBe("");

  // Very first request to /inm/ is If-None-Match: *
  const rInm = await fetch(new URL("/inm/", srv.url), {
    headers: { "Accept-Encoding": "br, gzip", "If-None-Match": "*" },
  });
  expect(rInm.status).toBe(304);
  expect(rInm.headers.get("etag")).toMatch(/^"[^"]+"$/);
  expect(await rInm.text()).toBe("");
});

test("lazy startup compresses on first request when .bloodjet-cache is missing without 406 or ETag churn", async () => {
  await buildSampleSite(root);
  await rmSafe(join(root, ".bloodjet-cache"));
  using srv = await start(root, 0);

  // Even identity;q=0 with br succeeds immediately on the very first request
  const r1 = await fetch(new URL("/", srv.url), {
    headers: { "Accept-Encoding": "br, identity;q=0" },
  });
  expect(r1.status).toBe(200);
  expect(r1.headers.get("content-encoding")).toBe("br");
  expect(r1.headers.get("vary")).toContain("Accept-Encoding");
  const etag1 = r1.headers.get("etag")!;
  expect(etag1).toMatch(/^"[^"]+"$/);
  expect(await r1.text()).toContain("<h1>Home</h1>");

  // Second request has the exact same ETag and hits 304
  const r2 = await fetch(new URL("/", srv.url), {
    headers: { "Accept-Encoding": "br", "If-None-Match": etag1 },
  });
  expect(r2.status).toBe(304);
  expect(r2.headers.get("etag")).toBe(etag1);
});

test("byte-limited static store evicts with compressed copies, serves Range/304 from disk, 404s missing/replaced pages, and preserves old hashed assets", async () => {
  await Bun.write(join(root, "style.css"), `body { color: #111; } /* ${"a".repeat(12_000)} */`);
  await Bun.write(
    join(root, "site.tsx"),
    `import type { Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
export default {
  origin: "https://budget.example",
  style: "./style.css",
  inlineStyles: false,
  pages: [
    { path: "/", og: false, meta: { title: "Home v1" }, body: <main><h1>Home v1</h1><p>${"home ".repeat(400)}</p></main> },
    { path: "/p1/", og: false, meta: { title: "P1 v1" }, body: <main><h1>P1 v1</h1><p>${"page1 ".repeat(400)}</p></main> },
    { path: "/p2/", og: false, meta: { title: "P2 v1" }, body: <main><h1>P2 v1</h1><p>${"page2 ".repeat(400)}</p></main> },
    { path: "/p3/", og: false, meta: { title: "P3 v1" }, body: <main><h1>P3 v1</h1><p>${"page3 ".repeat(400)}</p></main> },
  ],
} satisfies Site;
`,
  );
  await publish(root, { json: true });
  const homeHtml = await Bun.file(join(root, "dist/index.html")).text();
  const oldCssPath = homeHtml.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1]!;

  // Small budget (~24 KiB) forces eviction once compressed variants are built across multiple pages.
  using srv = await start(root, 0, false, { staticCacheBytes: 24_576 });

  // Visit all pages + CSS so earlier entries are evicted from the byte-limited store.
  for (const p of ["/", "/p1/", "/p2/", "/p3/", oldCssPath]) {
    const r = await fetch(new URL(p, srv.url), { headers: { "Accept-Encoding": "br, gzip" } });
    expect(r.status).toBe(200);
    await r.arrayBuffer();
  }

  // Reloading an evicted page from disk supports Range (206) and If-None-Match (304).
  const rRange = await fetch(new URL("/p1/", srv.url), {
    headers: { "Accept-Encoding": "identity", Range: "bytes=0-14" },
  });
  expect(rRange.status).toBe(206);
  expect(await rRange.text()).toBe("<!doctype html>");
  const p1Full = await fetch(new URL("/p1/", srv.url), { headers: { "Accept-Encoding": "br" } });
  const p1Etag = p1Full.headers.get("etag")!;
  await p1Full.arrayBuffer();
  // Push /p1/ back out of the 16 KiB store by reading the other pages + CSS, then check 304 on disk reload.
  for (const p of ["/p2/", "/p3/", oldCssPath]) await (await fetch(new URL(p, srv.url))).arrayBuffer();
  const r304 = await fetch(new URL("/p1/", srv.url), {
    headers: { "Accept-Encoding": "br", "If-None-Match": p1Etag },
  });
  expect(r304.status).toBe(304);

  // Deleting an evicted file from dist/ answers 404, not 500.
  for (const p of ["/p1/", "/p3/", oldCssPath]) await (await fetch(new URL(p, srv.url))).arrayBuffer();
  await rmSafe(join(root, "dist/p2/index.html"));
  const rMissing = await fetch(new URL("/p2/", srv.url));
  expect(rMissing.status).toBe(404);

  // Replacing dist/ with a new build while the server runs:
  // 1) An evicted hashed asset from the old build still serves 200 via prev-assets.
  // 2) An evicted HTML page refuses to serve the new build's file (answers 404, never mixes builds).
  for (const p of ["/p1/", "/p3/", "/"]) await (await fetch(new URL(p, srv.url))).arrayBuffer();
  await Bun.write(join(root, "style.css"), `body { color: #222; } /* ${"b".repeat(12_000)} */`);
  await Bun.write(join(root, "site.tsx"), (await Bun.file(join(root, "site.tsx")).text()).replaceAll("v1", "v2"));
  await publish(root, { json: true });

  const oldCssRes = await fetch(new URL(oldCssPath, srv.url), { headers: { "Accept-Encoding": "br" } });
  expect(oldCssRes.status).toBe(200);
  expect(await oldCssRes.text()).toContain("color:#111");

  // Evict /p1/ then request it — must NOT serve "P1 v2" from the new dist/.
  for (const p of ["/p3/", "/"]) await (await fetch(new URL(p, srv.url))).arrayBuffer();
  const mixedRes = await fetch(new URL("/p1/", srv.url));
  expect(mixedRes.status).toBe(404);
  expect(await mixedRes.text()).not.toContain("P1 v2");
});
