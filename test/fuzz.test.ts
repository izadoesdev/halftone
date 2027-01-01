import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { admitPathname } from "../src/routing/admit";
import { filename } from "../src/routing/route-match";
import { asset, mergeVary, setHeaders } from "../src/http/delivery";
import { match } from "../src/server/live";
import { canonicalMarkdownRedirect, negotiateAccept, toMarkdownPath } from "../src/routing/negotiate";
import {
  applyHeaders,
  compileRules,
  createMiddlewareMatcher,
  evaluateRedirects,
  evaluateRewrites,
  isAllowedDevOrigin,
  type ResolvedConfig,
  stripHopByHop,
} from "../src/routing/rules";
import { hasAddressesToMove } from "../src/core/site-files";
import { hasPictures } from "../src/render/document-assets";
import { createTestApp } from "../src/server/test-helpers";

// Time budget with a minimum number of rounds, so a slow machine takes longer instead of failing, and fuzzing runs cleanly in CI (override with BLOODJET_FUZZ_MS=4000 for deeper runs).
const TOTAL_MS = Math.max(80, Number(Bun.env.BLOODJET_FUZZ_MS ?? 400));
const PER_TARGET_MS = Math.floor(TOTAL_MS / 4);
const SEED = Number(Bun.env.BLOODJET_FUZZ_SEED ?? 0x5eed2026) >>> 0 || 1;
async function withSeed(fn: () => void | Promise<void>) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof Error) e.message += ` (replay: BLOODJET_FUZZ_SEED=${SEED} bun test test/fuzz.test.ts)`;
    throw e;
  }
}

function createRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

const PATH_TOKENS = [
  "/",
  "//",
  ".",
  "..",
  "%2e",
  "%2e%2e",
  "%2f",
  "%2F",
  "%5c",
  "%00",
  "%0a",
  "%0d",
  "%0D%0A",
  "%",
  "%E0%A4%A",
  "%ZZ",
  "\n",
  "\\",
  "index.md",
  ".md",
  "docs",
  "members",
  "%6dembers",
  "a-b",
  "__proto__",
  "constructor",
  "javascript:alert(1)",
  "https://evil.test",
  "user@evil.test",
  "São Paulo",
  "🚀",
  "x".repeat(64),
];

const HEADER_TOKENS = [
  "",
  " ",
  ",",
  ";",
  "*",
  "*/*",
  "text/html",
  "text/markdown",
  "text/x-markdown",
  "text/*",
  "application/xhtml+xml",
  "br",
  "gzip",
  "identity",
  "deflate",
  "q=0",
  "q=0.000",
  "q=0.5",
  "q=1",
  "q=1.5",
  "q=-0.1",
  "q=NaN",
  "q=",
  "q=0.1234",
  'W/"tag"',
  '"tag"',
  "bytes=0-0",
  "bytes=0-",
  "bytes=-0",
  "bytes=-5",
  "bytes=5-2",
  "bytes=0-99999999999999999999",
  "bytes=0-1, 2-3",
  "bytes=bad",
  "keep-alive",
  "connection",
  "x-custom",
  "set-cookie",
  "host",
  "proxy-authorization",
  "Accept-Encoding",
  "Accept",
  "Thu, 01 Jan 1970 00:00:00 GMT",
  "2099",
  "not-a-date",
];

function gen(rand: () => number, tokens: readonly string[], max = 5, sep = "") {
  const n = 1 + Math.floor(rand() * max);
  let out = "";
  for (let i = 0; i < n; i++) out += (i > 0 ? sep : "") + tokens[Math.floor(rand() * tokens.length)];
  return out;
}

test("fuzz: URL parsing, route matching, filename, Markdown paths, and middlewareMatch", () =>
  withSeed(() => {
    const rand = createRng(SEED ^ 1);
    const routes = [
      { path: "/", methods: {} },
      { path: "/docs/intro/", methods: {} },
      { path: "/docs/:section/", methods: {} },
      { path: "/docs/*slug/", methods: {} },
      { path: "/wiki/*slug?/", methods: {} },
      { path: "/api/items/:id", methods: {} },
      { path: "/shows/:city.md", methods: {} },
    ];
    const mwMatch = createMiddlewareMatcher(["/members", "/docs"]);
    const deadline = performance.now() + PER_TARGET_MS;
    let iters = 0;
    let named = 0;

    while (iters < 200 || performance.now() < deadline) {
      iters++;
      const p = "/" + gen(rand, PATH_TOKENS, 5, rand() < 0.5 ? "/" : "");
      const m = match(routes, p);
      if (m) {
        for (const k of Object.keys(m.params)) {
          expect(k).not.toBe("__proto__");
          expect(k).not.toBe("constructor");
        }
      }
      const md = toMarkdownPath(p);
      expect(md.endsWith(".md")).toBe(true);
      const canon = canonicalMarkdownRedirect(p);
      if (canon !== null) expect(canon.endsWith(".md")).toBe(true);

      let decodable = true;
      try {
        decodeURIComponent(p);
      } catch {
        decodable = false;
      }
      // admitPathname rejects malformed percent-encoding at the front door; mwMatch sees canonical paths only.
      const admitted = admitPathname(p);
      if (!decodable) expect(admitted).toBeNull();
      if (admitted !== null) {
        const lower = admitted.toLowerCase();
        const oracle =
          lower === "/members" ||
          lower.startsWith("/members/") ||
          lower.startsWith("/members.") ||
          lower === "/docs" ||
          lower.startsWith("/docs/") ||
          lower.startsWith("/docs.");
        expect(mwMatch(admitted)).toBe(oracle);
        // Markdown forms of matched sections must always match as well
        const mdPath = toMarkdownPath(admitted);
        const mdLower = mdPath.toLowerCase();
        const mdOracle =
          mdLower === "/members" ||
          mdLower.startsWith("/members/") ||
          mdLower.startsWith("/members.") ||
          mdLower === "/docs" ||
          mdLower.startsWith("/docs/") ||
          mdLower.startsWith("/docs.");
        expect(mwMatch(mdPath)).toBe(mdOracle);
      }

      let out = "";
      try {
        out = filename(p);
        named++;
      } catch {
        // Invalid routes are expected to throw
      }
      expect(out.split("/")).not.toContain("..");
      expect(out.includes("//")).toBe(false);
      expect(/[\x00-\x1f\x7f\\]/.test(out)).toBe(false);
    }
    expect(named).toBeGreaterThan(0);
  }));

test("fuzz: HTTP headers (Accept, Accept-Encoding, preconditions, Range, Vary, hop-by-hop, Dev Origin)", () =>
  withSeed(async () => {
    const rand = createRng(SEED ^ 2);
    const bodyBytes = new Uint8Array(300).fill(65);
    const handler = await asset(
      { read: async () => undefined, quality: 1 },
      new Blob([bodyBytes], { type: "text/plain" }),
      { "Cache-Control": "no-cache" },
      200,
    );
    const deadline = performance.now() + PER_TARGET_MS;
    let iters = 0;

    while (iters < 150 || performance.now() < deadline) {
      iters++;
      const accept = gen(rand, HEADER_TOKENS, 5, rand() < 0.5 ? ", " : ";");
      const neg = negotiateAccept(accept);
      expect(neg === "html" || neg === "markdown").toBe(true);

      const ae = gen(rand, HEADER_TOKENS, 4, rand() < 0.5 ? ", " : ";");
      const range = gen(rand, HEADER_TOKENS, 2, "");
      const inm = gen(rand, HEADER_TOKENS, 3, ", ");
      const im = gen(rand, HEADER_TOKENS, 2, ", ");
      const ims = HEADER_TOKENS[Math.floor(rand() * HEADER_TOKENS.length)];

      const res = handler(
        new Request("http://127.0.0.1/", {
          headers: {
            ...(rand() < 0.6 ? { "accept-encoding": ae } : {}),
            ...(rand() < 0.5 ? { range } : {}),
            ...(rand() < 0.3 ? { "if-none-match": inm } : {}),
            ...(rand() < 0.2 ? { "if-match": im } : {}),
            ...(rand() < 0.3 ? { "if-modified-since": ims } : {}),
          },
        }),
      );
      expect([200, 206, 304, 406, 412, 416]).toContain(res.status);
      if (res.status === 206) {
        const cr = res.headers.get("content-range") ?? "";
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
        expect(m).toBeTruthy();
        expect(Number(m![1])).toBeLessThanOrEqual(Number(m![2]));
        expect(Number(m![2])).toBeLessThan(Number(m![3]));
      }

      // mergeVary deduplicates case-insensitively and preserves "*" when existing is "*"
      const v1 = HEADER_TOKENS[Math.floor(rand() * HEADER_TOKENS.length)];
      const v2 = HEADER_TOKENS[Math.floor(rand() * HEADER_TOKENS.length)];
      if (v1 === "*") expect(mergeVary(v1, v2)).toBe("*");
      else mergeVary(v1, v2);

      // stripHopByHop always strips RFC hop-by-hop + dynamic Connection tokens and preserves Set-Cookie
      const src = new Headers([
        ["Connection", "keep-alive, x-dyn"],
        ["Keep-Alive", "timeout=5"],
        ["Proxy-Authorization", "Basic secret"],
        ["X-Dyn", "drop"],
        ["X-Safe", "keep"],
        ["Set-Cookie", "a=1"],
        ["Set-Cookie", "b=2"],
      ]);
      const stripped = stripHopByHop(src, ["host"]);
      expect(stripped.has("keep-alive")).toBe(false);
      expect(stripped.has("proxy-authorization")).toBe(false);
      expect(stripped.has("x-dyn")).toBe(false);
      expect(stripped.get("x-safe")).toBe("keep");
      expect(stripped.getSetCookie()).toEqual(["a=1", "b=2"]);

      const h = new Headers({ Vary: "Accept-Encoding" });
      setHeaders(h, [
        ["Set-Cookie", "c=1"],
        ["Set-Cookie", "d=2"],
        ["Vary", "Accept"],
      ]);
      expect(h.getSetCookie()).toEqual(["c=1", "d=2"]);

      // Dev origin never allows evil suffix bypasses or non-http schemes
      const isAllowed = (origin: string) => isAllowedDevOrigin(origin, "127.0.0.1:4381", ["*.example.com"]);
      expect(isAllowed("https://a.example.com")).toBe(true);
      expect(isAllowed("https://evil.example.com.attacker.test")).toBe(false);
      expect(isAllowed("ftp://a.example.com")).toBe(false);
      expect(isAllowed("javascript:alert(1)")).toBe(false);
    }
  }));

test("fuzz: form bodies and CSRF Origin / Sec-Fetch-Site enforcement", () =>
  withSeed(async () => {
    const rand = createRng(SEED ^ 3);
    const root = import.meta.dir + "/.fuzz-form-" + Bun.randomUUIDv7();
    try {
      await Bun.write(
        root + "/site.tsx",
        `export default {
        visitor: null, pages: [{
          path: "/",
          meta: { title: "Form" },
          body: null,
          render: ({ result }) => "ok:" + String(result ?? ""),
          async action(req) {
            try {
              const fd = await req.formData();
              return [...fd.keys()].length;
            } catch {
              return new Response("Bad form", { status: 400 });
            }
          },
        }],
      };`,
      );
      using app = await createTestApp(root);
      const deadline = performance.now() + PER_TARGET_MS;
      const hostileHeaders: HeadersInit[] = [
        { "Sec-Fetch-Site": "cross-site" },
        { "Sec-Fetch-Site": "same-site" },
        { Origin: "https://evil.test" },
        { Origin: "null" },
        { Origin: "javascript:alert(1)" },
      ];
      const fieldValues = ["", "hello", "a&b=c", "<script>", "🚀", "\0null", "x".repeat(512)];
      let iters = 0;

      while (iters < 20 || performance.now() < deadline) {
        iters++;
        const k = "f" + (iters % 5);
        const v = fieldValues[Math.floor(rand() * fieldValues.length)];
        const mode = iters % 4;
        if (mode === 0) {
          // Hostile cross-site request MUST always be rejected with 403
          const hdr = hostileHeaders[Math.floor(rand() * hostileHeaders.length)];
          const blocked = await app.submit("/", { [k]: v }, { headers: hdr });
          expect(blocked.status).toBe(403);
        } else if (mode === 1) {
          // Valid urlencoded form post
          const ok = await app.submit("/", { [k]: v });
          expect(ok.status).toBe(200);
        } else if (mode === 2) {
          // Valid multipart upload with random bytes
          const ok = await app.submit("/", { [k]: new Blob([v], { type: "application/octet-stream" }) });
          expect(ok.status).toBe(200);
        } else {
          // Malformed multipart boundary must never crash the handler
          const bad = await app.fetch("/", {
            method: "POST",
            body: "--broken\r\n" + v,
            headers: { "Content-Type": "multipart/form-data; boundary=xyz", "Sec-Fetch-Site": "same-origin" },
          });
          expect([200, 400]).toContain(bad.status);
        }
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }));

test("fuzz: declarative rules (redirects, rewrites, headers) never emit CRLF, open redirects, or non-http schemes", () =>
  withSeed(() => {
    const rand = createRng(SEED ^ 4);
    const compiled = compileRules({
      redirects: [
        { from: "/go/*rest", to: "/:rest", status: 307 },
        { from: "/legacy/:slug", to: "/posts/:slug/", status: 301 },
        { from: "/ext/:sub", to: "https://trusted.example/:sub", status: 302 },
      ],
      rewrites: [
        { from: "/rw/*rest", to: "/internal/:rest" },
        { from: "/proxy/*rest", to: "https://api.internal/public/:rest" },
        { from: "/p/:id", to: "/users/:id" },
      ],
      headers: [{ match: "/h/:tag", set: { "X-Tag": ":tag" } }],
    });

    const prefixes = ["/go/", "/legacy/", "/ext/", "/rw/", "/proxy/", "/p/", "/h/"];
    const deadline = performance.now() + PER_TARGET_MS;
    let iters = 0;
    let redirects = 0;
    let tagged = 0;

    while (iters < 200 || performance.now() < deadline) {
      iters++;
      const prefix = prefixes[Math.floor(rand() * prefixes.length)];
      const raw = prefix + gen(rand, PATH_TOKENS, 4, rand() < 0.5 ? "/" : "");
      const url = URL.parse("http://app.test" + raw);
      if (!url) continue;
      const path = url.pathname;
      const req = new Request(url.href);

      const redir = evaluateRedirects(compiled, req, () => url, path, "");
      if (redir instanceof Response && redir.status >= 300 && redir.status < 400) {
        const loc = redir.headers.get("location")!;
        redirects++;
        expect(/[\x00-\x1f\x7f]|%0[ad0]/i.test(loc)).toBe(false);
        expect(loc.startsWith("//")).toBe(false);
        expect(loc.startsWith("/\\")).toBe(false);
        expect(/^(?:javascript|data|vbscript|file):/i.test(loc)).toBe(false);
      }

      const rw = evaluateRewrites(compiled, req, () => url, path);
      if (rw && rw.kind === "proxy") {
        expect(/^https?:$/.test(rw.url.protocol)).toBe(true);
        expect(rw.url.origin).toBe("https://api.internal");
      }

      const hRes = applyHeaders(new Response("ok"), compiled, req, () => url, path);
      if (hRes.headers.has("x-tag")) tagged++;
      for (const [, v] of hRes.headers) {
        expect(/[\x00-\x1f\x7f]/.test(v)).toBe(false);
      }
    }
    expect(redirects).toBeGreaterThan(0);
    expect(tagged).toBeGreaterThan(0);
  }));

test("fuzz: a page has pictures exactly when a look for each whole address finds one, wherever the assets are", () =>
  withSeed(() => {
    const rand = createRng(SEED ^ 5);
    const signs = ["data-avif", "data-remote", 'src="/_bloodjet/', 'src="./'];
    const pieces = [
      ...signs,
      ...[
        'src="',
        "src='",
        ' src="',
        "/",
        ".",
        '"',
        "=",
        "<img ",
        '<a href="',
        "</p>",
        "data-",
        "avif",
        "remote",
        "é",
        "_",
      ],
      ...["./", "../", "/_bloodjet/", "_bloodjet/", "bloodjet/", "/docs", "https://cdn.test", "a.png", "x".repeat(40)],
    ];
    const found = { yes: 0, no: 0 };
    for (const publicAssetPrefix of ["/_bloodjet/", "/docs/_bloodjet/", "https://cdn.test/_bloodjet/", "/assets/"]) {
      for (let i = 0; i < 4000; i++) {
        const html = gen(rand, pieces, 9, "");
        const expected = signs.some((sign) => html.includes(sign)) || hasAddressesToMove(html, publicAssetPrefix);
        if (hasPictures(html, { publicAssetPrefix } as ResolvedConfig) !== expected)
          throw new Error(`Assets at ${publicAssetPrefix}, expected ${expected} for ${JSON.stringify(html)}`);
        found[expected ? "yes" : "no"]++;
      }
    }
    expect(Math.min(found.yes, found.no)).toBeGreaterThan(1000);
  }));
