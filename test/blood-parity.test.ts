import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { publish } from "../src/build/build";
import { bloodSupportsHost, bloodVersion } from "../src/blood/compiler";
import { packBloodSite } from "../src/blood/pack";
import { startBlood } from "../src/blood/start";
import { start } from "../src/server/serve";
import { hasPinnedBlood } from "./_platform";
import { waitForProcess, waitUntilReady } from "./security/helpers";

let root: string;
const write = (name: string, body: string | Blob) => Bun.write(`${root}/${name}`, body);
const cliPath = `${import.meta.dir}/../src/cli.ts`;

beforeEach(async () => {
  root = `${import.meta.dir}/.blood-parity-${Bun.randomUUIDv7()}`;
  await mkdir(root, { recursive: true });
});
afterEach(() => rm(root, { force: true, recursive: true }));

function normalizedHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of headers) {
    if (k === "date" || k === "connection" || k === "keep-alive" || k === "transfer-encoding") continue;
    out[k] = v;
  }
  return out;
}

async function fetchSnap(base: URL, path: string, init?: BunFetchRequestInit) {
  const res = await fetch(new URL(path, base), { redirect: "manual", decompress: false, ...init });
  return {
    status: res.status,
    headers: normalizedHeaders(res.headers),
    body: new Uint8Array(await res.arrayBuffer()),
  };
}

/** Raw TCP HTTP/1.1 request (bypasses WHATWG URL normalization of `..`, `//`, `%2e%2e`). */
async function rawSnap(port: number, method: string, rawPath: string, extraHeaders = "") {
  let raw = new Uint8Array(0);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`raw timeout ${rawPath}`)), 4000);
    void Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(s) {
          s.write(
            `${method} ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept: */*\r\nAccept-Encoding: identity\r\n${extraHeaders}Connection: close\r\n\r\n`,
          );
        },
        data(_s, chunk) {
          const next = new Uint8Array(raw.byteLength + chunk.byteLength);
          next.set(raw, 0);
          next.set(chunk, raw.byteLength);
          raw = next;
        },
        close() {
          clearTimeout(timer);
          resolve();
        },
      },
    });
  });
  const text = new TextDecoder().decode(raw);
  const sep = text.indexOf("\r\n\r\n");
  const headLines = text.slice(0, sep).split("\r\n");
  const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(headLines[0] ?? "")?.[1] ?? "0");
  const hdrs = new Headers();
  for (const line of headLines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) hdrs.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return { status, headers: normalizedHeaders(hdrs), body: raw.slice(sep + 4) };
}

test.skipIf(!hasPinnedBlood())(
  "3-way parity: Bun, --engine blood, and packed executable match status, headers, and body byte-for-byte",
  async () => {
    const big = "<p>" + "Parity static body content. ".repeat(40) + "</p>";
    await write("style.css", "body{margin:0;color:#111}");
    await write("public/data.txt", "0123456789abcdefghij");
    await write("public/mark.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>');
    await write(
      "site.tsx",
      `export default {
        style: "style.css",
        inlineStyles: false,
        trailingSlash: false,
        pages: [
          { path: "/", meta: { title: "Home" }, body: ${JSON.stringify(big)} },
          { path: "/work", meta: { title: "Work" }, body: "<main><h1>Work</h1></main>" },
          { path: "/404", meta: { title: "Missing" }, body: "<main><h1>Custom 404</h1></main>" },
        ],
      }`,
    );
    const outBin = `${root}/packed-site`;
    const cliBuild = Bun.spawnSync(
      [
        process.execPath,
        cliPath,
        "build",
        root,
        "--target",
        "binary",
        "--engine",
        "blood",
        "--outfile",
        outBin,
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(cliBuild.exitCode, cliBuild.stderr.toString()).toBe(0);
    const cliJson = JSON.parse(cliBuild.stdout.toString());
    expect(cliJson.ok).toBe(true);
    expect(cliJson.deploy?.target).toBe("binary");
    expect(cliJson.deploy?.files).toEqual([outBin]);
    expect(Bun.file(outBin).size).toBeLessThan(2.2 * 1024 * 1024);

    // `bloodjet pack` no longer exists (one way in: `build --target binary --engine blood`).
    const oldPack = Bun.spawnSync([process.execPath, cliPath, "pack", root], { stdout: "pipe", stderr: "pipe" });
    expect(oldPack.exitCode).toBe(2);
    expect(oldPack.stderr.toString()).toContain("Unknown command: pack");

    const html = await Bun.file(`${root}/dist/index.html`).text();
    const cssPath = html.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1]!;

    using bunSrv = await start(root, 0);
    using bloodSrv = await startBlood(root, 0, "1");

    // Delete dist/ before launching packed executable to prove zero disk dependency.
    await rm(`${root}/dist`, { recursive: true, force: true });
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const packPort = probe.port!;
    probe.stop(true);
    const packProc = Bun.spawn([outBin, "--host", "127.0.0.1", "--port", String(packPort)], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const packUrl = new URL(`http://127.0.0.1:${packPort}/`);

    try {
      expect((await waitUntilReady(packProc, packPort, "/")).status).toBe(200);

      const cases: [string, BunFetchRequestInit][] = [
        ["/", { headers: { "Accept-Encoding": "br, gzip" } }],
        ["/", { headers: { "Accept-Encoding": "gzip" } }],
        ["/", { headers: { "Accept-Encoding": "identity" } }],
        ["/", { headers: { "Accept-Encoding": "*;q=0" } }],
        ["/", { method: "HEAD", headers: { "Accept-Encoding": "br" } }],
        ["/", { method: "POST", headers: { Accept: "*/*" } }],
        ["/", { method: "POST", headers: { Accept: "text/html" } }],
        ["/_bloodjet/health", {}],
        ["/work", { headers: { "Accept-Encoding": "br, gzip" } }],
        ["/work/?from=nav", {}],
        ["/work/", {}],
        ["/work", { headers: { Accept: "text/markdown", "Accept-Encoding": "identity" } }],
        ["/work/index.md", {}],
        [cssPath, { headers: { "Accept-Encoding": "br, gzip" } }],
        ["/mark.svg", { headers: { "Accept-Encoding": "identity" } }],
        ["/data.txt", { headers: { Range: "bytes=2-6" } }],
        ["/data.txt", { headers: { Range: "bytes=999-" } }],
        ["/absent/", { headers: { Accept: "text/html", "Accept-Encoding": "identity" } }],
        ["/absent/", { headers: { Accept: "*/*", "Accept-Encoding": "identity" } }],
      ];

      for (const [path, init] of cases) {
        const ref = await fetchSnap(bunSrv.url, path, init);
        const bld = await fetchSnap(bloodSrv.url, path, init);
        const pck = await fetchSnap(packUrl, path, init);
        expect(bld, `blood ${init.method ?? "GET"} ${path}`).toEqual(ref);
        expect(pck, `pack ${init.method ?? "GET"} ${path}`).toEqual(ref);
      }

      // Conditional 304 / 412 / If-Range parity across all 3
      const baseHome = await fetchSnap(bunSrv.url, "/", { headers: { "Accept-Encoding": "br" } });
      const etag = baseHome.headers.etag!;
      expect(etag).toBeTruthy();
      for (const cond of [
        { "Accept-Encoding": "br", "If-None-Match": etag },
        { "Accept-Encoding": "br", "If-Match": '"mismatch"' },
      ] as Record<string, string>[]) {
        const ref = await fetchSnap(bunSrv.url, "/", { headers: cond });
        expect(await fetchSnap(bloodSrv.url, "/", { headers: cond })).toEqual(ref);
        expect(await fetchSnap(packUrl, "/", { headers: cond })).toEqual(ref);
      }

      // The same answer from all three: letters that are encoded without need, encoded slashes and doubled slashes.
      for (const rawPath of ["/%77ork", "/work%2f", "//work", "/work//", "/work/...md", "/work/%2e%2emd"]) {
        const ref = await rawSnap(bunSrv.port!, "GET", rawPath);
        const bld = await rawSnap(Number(bloodSrv.url.port), "GET", rawPath);
        const pck = await rawSnap(packPort, "GET", rawPath);
        expect(bld, `blood raw ${rawPath}`).toEqual(ref);
        expect(pck, `pack raw ${rawPath}`).toEqual(ref);
      }
      // Without Bun, nothing resolves dot segments. Browsers do it before they send an address.
      for (const rawPath of ["/%2e%2e/secret", "/a/../work"]) {
        expect((await rawSnap(Number(bloodSrv.url.port), "GET", rawPath)).status, `blood ${rawPath}`).toBe(400);
        expect((await rawSnap(packPort, "GET", rawPath)).status, `pack ${rawPath}`).toBe(400);
      }
    } finally {
      packProc.kill("SIGTERM");
      await packProc.exited;
    }

    // Bit-flip corruption in packed executable must exit 2 loudly.
    const rawBin = new Uint8Array(await readFile(outBin));
    rawBin[rawBin.byteLength - 40] ^= 0xff;
    const corrupt = `${root}/corrupt-site`;
    await writeFile(corrupt, rawBin, { mode: 0o755 });
    const bad = Bun.spawnSync([corrupt, "--info"], { stdout: "pipe", stderr: "pipe" });
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr.toString()).toContain("corrupt");
  },
  90_000,
);

test.skipIf(!hasPinnedBlood())(
  "real-site hybrid parity (middleware, basePath, rules, revalidate, live, API) and pack refusal reasons",
  async () => {
    await write("api/ping.ts", "export const GET = () => Response.json({ pong: true });");
    await write(
      "site.tsx",
      `export default {
        basePath: "/app",
        trailingSlash: false,
        middleware: {
          match: ["/account"],
          handle: (req: Request, _ctx: unknown, next: () => Promise<Response>) => {
            if (req.headers.get("authorization") !== "Bearer ok") {
              return new Response("Unauthorized", { status: 401 });
            }
            return next();
          },
        },
        redirects: [
          { from: "/go", to: "/public", status: 302 },
          { from: "/blog/:slug", to: "/posts/:slug", status: 301 },
          { from: "/vip", to: "/account", status: 307, when: { headers: { "x-vip": "1" } } },
        ],
        rewrites: [{ from: "/pub-alias", to: "/public" }],
        headers: [
          { match: "/*", set: { "X-App": "real" } },
          { match: "/public", set: { "X-Beta": "yes" }, when: { query: { beta: "1" } } },
        ],
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "<main><h1>App Home</h1></main>" },
          { path: "/public", meta: { title: "Public" }, body: "<main><h1>Public Page</h1></main>" },
          { path: "/account", meta: { title: "Account" }, body: "<main><h1>Secret Account</h1></main>" },
          {
            path: "/cached",
            meta: { title: "Cached" },
            revalidate: 60,
            body: "<main>fallback</main>",
            render: () => "<main><h1>Revalidated</h1></main>",
          },
          {
            path: "/live",
            meta: { title: "Live" },
            body: "<main>fallback</main>",
            render: ({ request }: { request: Request }) => <main>live:{new URL(request.url).searchParams.get("v") ?? "0"}</main>,
          },
        ],
      }`,
    );
    await publish(root, { json: true });

    // `bloodjet build --target binary --engine blood` must refuse and print plain-word `needs Bun:` reasons.
    const packFail = Bun.spawnSync(
      [
        process.execPath,
        cliPath,
        "build",
        root,
        "--target",
        "binary",
        "--engine",
        "blood",
        "--outfile",
        `${root}/nope`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(packFail.exitCode).toBe(1);
    const err = packFail.stderr.toString();
    expect(err).toContain("needs Bun:");
    expect(err).toContain("middleware");
    expect(err).toContain("/api/ping needs Bun: endpoint");
    expect(err).toContain("live render()");
    expect(err).toContain("without --engine blood");

    using bunSrv = await start(root, 0);
    using bloodSrv = await startBlood(root, 0, "1");

    // Prime cached page on both before comparing headers/body
    await fetch(new URL("/app/cached", bunSrv.url));
    await fetch(new URL("/app/cached", bloodSrv.url));

    const cases: [string, BunFetchRequestInit][] = [
      ["/app", { headers: { "Accept-Encoding": "br, gzip" } }],
      ["/app/", {}],
      ["/outside", { headers: { Accept: "*/*" } }],
      ["/app/_bloodjet/health", {}],
      ["/app/public", { headers: { "Accept-Encoding": "identity" } }],
      ["/app/public?beta=1", { headers: { "Accept-Encoding": "identity" } }],
      ["/app/go?k=1", {}],
      ["/app/blog/hello", {}],
      ["/app/vip", {}],
      ["/app/vip", { headers: { "x-vip": "1" } }],
      ["/app/pub-alias", { headers: { "Accept-Encoding": "identity" } }],
      ["/app/account", {}],
      ["/app/account", { headers: { Authorization: "Bearer ok", "Accept-Encoding": "identity" } }],
      ["/app/live?v=42", { headers: { "Accept-Encoding": "identity" } }],
      ["/app/api/ping", {}],
    ];

    for (const [path, init] of cases) {
      const ref = await fetchSnap(bunSrv.url, path, init);
      const bld = await fetchSnap(bloodSrv.url, path, init);
      expect(bld, `${init.method ?? "GET"} ${path}`).toEqual(ref);
    }

    // Revalidate page served cleanly via Bun (ignore 1s ttl/age tick differences)
    const cRef = await fetchSnap(bunSrv.url, "/app/cached", { headers: { "Accept-Encoding": "identity" } });
    const cBld = await fetchSnap(bloodSrv.url, "/app/cached", { headers: { "Accept-Encoding": "identity" } });
    expect(cBld.status).toBe(cRef.status);
    expect(cBld.body).toEqual(cRef.body);
    expect(cBld.headers["cache-control"]).toBe(cRef.headers["cache-control"]);

    // Middleware bypass attempts over raw TCP must NEVER leak /account
    for (const attempt of [
      "/app/account",
      "/app/account/",
      "/app/ACCOUNT",
      "/app/%61ccount",
      "/app/account//",
      "/app/a/../account",
      "/app/account.md",
    ]) {
      const ref = await rawSnap(bunSrv.port!, "GET", attempt);
      const bld = await rawSnap(Number(bloodSrv.url.port), "GET", attempt);
      expect(bld.status, `bypass ${attempt}`).toBe(ref.status);
      expect(new TextDecoder().decode(bld.body)).not.toContain("Secret Account");
    }
  },
  90_000,
);

/** Run a fresh child process that starts Blood on `siteDir`, probes `paths`, and prints JSON results. */
function probeInFreshProcess(
  siteDir: string,
  paths: string[],
  extraEnv: Record<string, string> = {},
): Array<{ path: string; status: number; location: string | null; xVer: string | null }> {
  const bloodMod = JSON.stringify(`${import.meta.dir}/../src/blood/start.ts`);
  const script = `
    import { startBlood } from ${bloodMod};
    const srv = await startBlood(${JSON.stringify(siteDir)}, 0, "1");
    try {
      const out = [];
      for (const p of ${JSON.stringify(paths)}) {
        const r = await fetch(new URL(p, srv.url), { redirect: "manual" });
        out.push({ path: p, status: r.status, location: r.headers.get("location"), xVer: r.headers.get("x-ver") });
      }
      console.log(JSON.stringify(out));
    } finally {
      await srv.stop(true);
    }
  `;
  const run = Bun.spawnSync([process.execPath, "-e", script], {
    env: { ...process.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  const lines = run.stdout.toString().trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as Array<{
    path: string;
    status: number;
    location: string | null;
    xVer: string | null;
  }>;
}

test.skipIf(!hasPinnedBlood())(
  "table reuse key invalidates in fresh processes when imported matcher (>5 pages), env redirect, or header value changes",
  async () => {
    await write(
      "rules.ts",
      `export const protectedPaths = Array.from({ length: 7 }, (_, i) => "/p" + i + "/");
export const headerVal = "v1";
`,
    );
    await write(
      "site.tsx",
      `import { protectedPaths, headerVal } from "./rules";
const pages = [
  { path: "/", meta: { title: "Home" }, body: "home" },
  ...Array.from({ length: 12 }, (_, i) => ({ path: "/p" + i + "/", meta: { title: "P" + i }, body: "secret-" + i })),
];
export default {
  middleware: {
    match: protectedPaths,
    handle: () => new Response("denied", { status: 401 }),
  },
  redirects: [{ from: "/go", to: Bun.env.REDIR_TARGET ?? "/p0/", status: 307 }],
  headers: [{ match: "/*", set: { "X-Ver": headerVal } }],
  pages,
};
`,
    );
    await publish(root, { json: true });

    const allPages = Array.from({ length: 12 }, (_, i) => `/p${i}/`);
    const run1 = probeInFreshProcess(root, ["/", "/go", ...allPages], { REDIR_TARGET: "/p0/" });
    expect(run1[0]!.xVer).toBe("v1");
    expect(run1[1]!.status).toBe(307);
    expect(run1[1]!.location).toBe("/p0/");
    for (let i = 0; i < 7; i++) expect(run1[2 + i]!.status, `run1 p${i}`).toBe(401);
    for (let i = 7; i < 12; i++) expect(run1[2 + i]!.status, `run1 p${i}`).toBe(200);

    // Edit ONLY ./rules.ts (never site.tsx, NO rebuild!) to protect all 12 pages, which the lists of the build name.
    const protectAll = (headerVal: string) =>
      write(
        "rules.ts",
        `export const protectedPaths = Array.from({ length: 12 }, (_, i) => "/p" + i + "/");
export const headerVal = "${headerVal}";
`,
      );
    await protectAll("v1");
    expect(() => probeInFreshProcess(root, ["/"])).toThrow('Run "bloodjet build" again');
    await publish(root, { json: true });
    probeInFreshProcess(root, ["/"], { REDIR_TARGET: "/p0/" });

    // Only the header value and the REDIR_TARGET env var change, without a new build.
    await protectAll("v2");
    const run2 = probeInFreshProcess(root, ["/", "/go", ...allPages], { REDIR_TARGET: "/p11/" });
    expect(run2[0]!.xVer).toBe("v2");
    expect(run2[1]!.status).toBe(307);
    expect(run2[1]!.location).toBe("/p11/");
    for (let i = 0; i < 12; i++) expect(run2[2 + i]!.status, `run2 p${i}`).toBe(401);
  },
  90_000,
);

test.skipIf(!hasPinnedBlood())(
  "table never freezes responses with Set-Cookie, private/no-store, or pattern rewrites onto live pages",
  async () => {
    await write(
      "site.tsx",
      `let renders = 0;
export default {
  rewrites: [{ from: "/p/:slug/", to: "/live-target/" }],
  headers: [{ match: "/nostore/", set: { "X-NoStore": "1" }, when: { query: { priv: "1" } } }],
  visitor: null, pages: [
    { path: "/", meta: { title: "H" }, body: "home" },
    { path: "/p/foo/", meta: { title: "StaticFoo" }, body: "static-foo" },
    { path: "/nostore/", meta: { title: "NoStore" }, render: () => <main>nostore-body</main> },
    {
      path: "/live-target/",
      meta: { title: "Live" },
      body: "fallback",
      render() {
        renders++;
        return { body: <main>LIVE_RENDER_{renders}</main>, headers: { "Set-Cookie": "sid=tok" + renders } };
      },
    },
  ],
};
`,
    );
    await publish(root, { json: true });

    using bunSrv = await start(root, 0);
    using bloodSrv = await startBlood(root, 0, "1");

    const b1 = await fetch(new URL("/p/foo/", bunSrv.url));
    const b2 = await fetch(new URL("/p/foo/", bunSrv.url));
    const l1 = await fetch(new URL("/p/foo/", bloodSrv.url));
    const l2 = await fetch(new URL("/p/foo/", bloodSrv.url));
    expect(b1.headers.get("set-cookie")).not.toBe(b2.headers.get("set-cookie"));
    expect(l1.headers.get("set-cookie")).toMatch(/^sid=tok\d+$/);
    expect(l2.headers.get("set-cookie")).toMatch(/^sid=tok\d+$/);
    expect(l1.headers.get("set-cookie")).not.toBe(l2.headers.get("set-cookie"));
    expect(await l1.text()).not.toBe(await l2.text());

    // Static page with Cache-Control: private, no-store still matches Bun cleanly (served via Bun, never frozen).
    const nsRef = await fetchSnap(bunSrv.url, "/nostore/", { headers: { "Accept-Encoding": "identity" } });
    const nsBld = await fetchSnap(bloodSrv.url, "/nostore/", { headers: { "Accept-Encoding": "identity" } });
    expect(nsBld).toEqual(nsRef);
  },
  90_000,
);

function httpGetFrom(
  port: number,
  path: string,
  localAddress: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, localAddress, headers: { "Accept-Encoding": "identity", ...headers } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test.skipIf(!hasPinnedBlood() || process.platform !== "linux")(
  "visitor IP parity over private Unix socket: separate rateLimit buckets, no spoofing, trustProxy:1 matches Bun",
  async () => {
    const rlImport = JSON.stringify(`${import.meta.dir}/../src/batteries/ratelimit.ts`);
    await write(
      "api/limited.ts",
      `import { rateLimit } from ${rlImport};
const limit = rateLimit({ limit: 2, window: "60s" });
export const GET = async (req: Request, { client }: { client: { ip: string } }) => {
  const blocked = await limit(req);
  if (blocked) return blocked;
  return Response.json({ ip: client.ip, leakedInternal: req.headers.get("x-bloodjet-peer") });
};
`,
    );
    await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "H" }, body: "home" }] };');
    await publish(root, { json: true });

    using bloodSrv = await startBlood(root, 0, "1");
    const port = Number(bloodSrv.url.port);

    // 1) Peer 127.0.0.1 hits limit (200, 200, 429), while peer 127.0.0.2 gets its OWN separate bucket!
    const a1 = await httpGetFrom(port, "/api/limited", "127.0.0.1", {
      "X-Forwarded-For": "6.6.6.6",
      "X-Bloodjet-Peer": "6.6.6.6",
    });
    const a2 = await httpGetFrom(port, "/api/limited", "127.0.0.1");
    const a3 = await httpGetFrom(port, "/api/limited", "127.0.0.1");
    expect([a1.status, a2.status, a3.status]).toEqual([200, 200, 429]);
    expect(JSON.parse(a1.body)).toEqual({ ip: "127.0.0.1", leakedInternal: null });

    const b1 = await httpGetFrom(port, "/api/limited", "127.0.0.2", {
      "X-Forwarded-For": "9.9.9.9",
      "X-Bloodjet-Peer": "9.9.9.9",
    });
    const b2 = await httpGetFrom(port, "/api/limited", "127.0.0.2");
    const b3 = await httpGetFrom(port, "/api/limited", "127.0.0.2");
    expect([b1.status, b2.status, b3.status]).toEqual([200, 200, 429]);
    expect(JSON.parse(b1.body)).toEqual({ ip: "127.0.0.2", leakedInternal: null });

    // 2) With trustProxy: 1, Blood matches plain Bun exactly (no extra hop shift!).
    const tpRoot = `${root}/tp1`;
    await mkdir(tpRoot, { recursive: true });
    await Bun.write(
      `${tpRoot}/site.tsx`,
      `export default {
        trustProxy: 1,
        visitor: null, pages: [
          { path: "/", meta: { title: "H" }, body: "home" },
          { path: "/ip/", meta: { title: "IP" }, body: "f", render: ({ client }: { client: { ip: string } }) => <p>ip={client.ip};</p> },
        ],
      };`,
    );
    await publish(tpRoot, { json: true });
    using bunTp = await start(tpRoot, 0);
    using bloodTp = await startBlood(tpRoot, 0, "1");
    const bunRes = await httpGetFrom(bunTp.port!, "/ip/", "127.0.0.2", { "X-Forwarded-For": "203.0.113.50" });
    const bloodRes = await httpGetFrom(Number(bloodTp.url.port), "/ip/", "127.0.0.2", {
      "X-Forwarded-For": "203.0.113.50",
    });
    expect(bunRes.body).toContain("ip=203.0.113.50;");
    expect(bloodRes.body).toContain("ip=203.0.113.50;");
  },
  90_000,
);

test.skipIf(!hasPinnedBlood())(
  "hybrid supervision recovers from Blood SIGKILL and SIGTERM drains health (503) + runs site.onShutdown",
  async () => {
    const marker = `${root}/shutdown-ran.txt`;
    await write(
      "site.tsx",
      `import { writeFileSync } from "node:fs";
export default {
  onShutdown() { writeFileSync(${JSON.stringify(marker)}, "OK"); },
  visitor: null, pages: [
    { path: "/", meta: { title: "H" }, body: "static-home" },
    { path: "/live/", meta: { title: "L" }, body: "f", render: () => "live-ok" },
  ],
};`,
    );
    await publish(root, { json: true });

    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    const cliProc = Bun.spawn([process.execPath, cliPath, "start", root, "--engine", "blood", "--port", String(port)], {
      env: { ...process.env, HOST: "127.0.0.1", SHUTDOWN_DRAIN_DELAY_MS: "350" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      // Wait for CLI to finish booting (prints serverLine after ready=true and signal handlers installed).
      const outReader = cliProc.stdout.getReader();
      const dec = new TextDecoder();
      let bootOut = "";
      while (!bootOut.includes(base)) {
        const chunk = await Promise.race([
          outReader.read(),
          Bun.sleep(4000).then(() => ({ done: true, value: undefined })),
        ]);
        if (chunk.value) bootOut += dec.decode(chunk.value, { stream: true });
        if (chunk.done) break;
      }
      outReader.releaseLock();
      expect(bootOut).toContain(base);
      expect((await fetch(`${base}/_bloodjet/health`)).status).toBe(200);

      // Kill Blood worker with SIGKILL -> supervisor restarts it and port serves 200 again!
      const childPids = Bun.spawnSync(["pgrep", "-P", String(cliProc.pid)], { stdout: "pipe" })
        .stdout.toString()
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      expect(childPids.length).toBeGreaterThan(0);
      Bun.spawnSync(["kill", "-9", childPids[0]!]);

      const isBack = async () => (await (await fetch(`${base}/live/`)).text()).includes("live-ok");
      await waitForProcess(cliProc, isBack);
      expect(cliProc.exitCode).toBeNull();

      // Send SIGTERM -> /_bloodjet/health flips to 503 during drain, then exits 0 and runs site.onShutdown!
      cliProc.kill("SIGTERM");
      let saw503 = false;
      for (let i = 0; i < 40; i++) {
        try {
          const h = await fetch(`${base}/_bloodjet/health`);
          if (h.status === 503) {
            saw503 = true;
            break;
          }
        } catch {
          break;
        }
        await Bun.sleep(15);
      }
      expect(saw503).toBe(true);
      expect(await cliProc.exited).toBe(0);
      expect(await Bun.file(marker).text()).toBe("OK");
    } finally {
      if (cliProc.exitCode === null) {
        cliProc.kill("SIGKILL");
        await cliProc.exited;
      }
    }
  },
  90_000,
);

test("CLI bloodjet start --engine blood falls back cleanly to Bun when no Blood compiler fits", async () => {
  await write(
    "site.tsx",
    'export default { pages: [{ path: "/", meta: { title: "FB" }, body: "<main><h1>Bun Fallback OK</h1></main>" }] };',
  );
  await publish(root, { json: true });

  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  const proc = Bun.spawn([process.execPath, cliPath, "start", root, "--engine", "blood", "--port", String(port)], {
    env: {
      HOME: Bun.env.HOME ?? "/tmp",
      PATH: "",
      HOST: "127.0.0.1",
      BLOODJET_BLOOD_CACHE: `${root}/empty-cache`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    expect(await (await waitUntilReady(proc, port, "/")).text()).toContain("Bun Fallback OK");
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
  }
  expect(await new Response(proc.stderr).text()).toMatch(/falling back to .*Bun/i);
});

test.skipIf(!hasPinnedBlood())(
  "Item 4b: --engine blood exits non-zero immediately with one clear error when port is taken (1 worker, multi-worker, hybrid)",
  async () => {
    const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("taken") });
    const port = taken.port!;
    try {
      for (const mode of ["static", "hybrid"] as const) {
        await rm(root, { recursive: true, force: true });
        await mkdir(root, { recursive: true });
        if (mode === "static") {
          await write(
            "site.tsx",
            'export default { pages: [{ path: "/", meta: { title: "Taken" }, body: "<main><h1>Static</h1></main>" }] };',
          );
        } else {
          await write(
            "site.tsx",
            `export default {
              visitor: null, pages: [
                { path: "/", meta: { title: "Taken" }, body: "<main><h1>Hybrid</h1></main>" },
                { path: "/live/", meta: { title: "Live" }, render: () => "<main><h1>Live</h1></main>" },
              ],
            };`,
          );
        }
        await publish(root, { json: true });

        const workerConfigs = process.platform === "linux" ? [undefined, "2"] : [undefined];
        for (const workers of workerConfigs) {
          const started = performance.now();
          const proc = Bun.spawn(
            [process.execPath, cliPath, "start", root, "--engine", "blood", "--port", String(port)],
            {
              env: {
                ...process.env,
                HOST: "127.0.0.1",
                ...(workers ? { WORKERS: workers } : { WORKERS: "" }),
              },
              stdout: "ignore",
              stderr: "pipe",
            },
          );
          const stderr = await new Response(proc.stderr).text();
          const code = await proc.exited;
          const elapsed = performance.now() - started;
          expect(code).toBe(1);
          expect(stderr.match(/in use/gi)).toHaveLength(1);
          expect(elapsed).toBeLessThan(10_000);
        }
      }
    } finally {
      await taken.stop(true);
    }
  },
  90_000,
);

test.skipIf(!hasPinnedBlood() || process.platform === "win32")(
  "Item 4a: kill -9 on parent stops Blood children and restarted server never shares traffic with old build (1 worker, multi-worker, hybrid)",
  async () => {
    const waitUp = (server: Bun.Subprocess, url: string, want: string) =>
      waitForProcess(server, async () => (await (await fetch(url, { keepalive: false })).text()).includes(want));
    const answers = (url: string) =>
      fetch(url, { keepalive: false }).then(
        () => true,
        () => false,
      );

    const writeSite = async (mode: "static" | "hybrid", ver: string) => {
      if (mode === "static") {
        await write(
          "site.tsx",
          `export default { pages: [{ path: "/", meta: { title: "${ver}" }, body: "<main><h1>BUILD_${ver}</h1></main>" }] };`,
        );
      } else {
        await write(
          "site.tsx",
          `export default {
            visitor: null, pages: [
              { path: "/", meta: { title: "${ver}" }, body: "<main><h1>BUILD_${ver}</h1></main>" },
              { path: "/live/", meta: { title: "Live" }, render: () => "<main><h1>LIVE_${ver}</h1></main>" },
            ],
          };`,
        );
      }
      await publish(root, { json: true });
    };

    const cases: Array<{ mode: "static" | "hybrid"; workers?: string }> =
      process.platform === "linux"
        ? [{ mode: "static" }, { mode: "static", workers: "2" }, { mode: "hybrid" }, { mode: "hybrid", workers: "2" }]
        : [{ mode: "static" }, { mode: "hybrid" }];

    for (const { mode, workers } of cases) {
      await rm(root, { recursive: true, force: true });
      await mkdir(root, { recursive: true });
      const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
      const port = probe.port!;
      await probe.stop(true);
      const base = `http://127.0.0.1:${port}`;
      const checkPath = mode === "hybrid" ? "/live/" : "/";
      const prefix = mode === "hybrid" ? "LIVE_" : "BUILD_";

      await writeSite(mode, "V1");
      const p1 = Bun.spawn([process.execPath, cliPath, "start", root, "--engine", "blood", "--port", String(port)], {
        env: { ...process.env, HOST: "127.0.0.1", ...(workers ? { WORKERS: workers } : { WORKERS: "" }) },
        stdout: "pipe",
        stderr: "pipe",
      });
      await waitUp(p1, `${base}${checkPath}`, `${prefix}V1`);
      await waitUp(p1, `${base}/`, "BUILD_V1");

      // SIGKILL parent process: NO Blood child may outlive it!
      p1.kill("SIGKILL");
      await p1.exited;
      let stillAnswering = true;
      for (let i = 0; i < 100; i++) {
        if (!(await answers(`${base}/`))) {
          stillAnswering = false;
          break;
        }
        await Bun.sleep(20);
      }
      expect(stillAnswering).toBe(false);

      // Rebuild V2 and restart on the exact same port: every response must come from V2 (zero V1 orphan traffic).
      await writeSite(mode, "V2");
      const p2 = Bun.spawn([process.execPath, cliPath, "start", root, "--engine", "blood", "--port", String(port)], {
        env: { ...process.env, HOST: "127.0.0.1", ...(workers ? { WORKERS: workers } : { WORKERS: "" }) },
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        await waitUp(p2, `${base}${checkPath}`, `${prefix}V2`);
        for (let i = 0; i < 20; i++) {
          const rStatic = await fetch(`${base}/`, { keepalive: false });
          expect(rStatic.status).toBe(200);
          expect(await rStatic.text()).toContain("BUILD_V2");
          if (mode === "hybrid") {
            const rLive = await fetch(`${base}/live/`, { keepalive: false });
            expect(rLive.status).toBe(200);
            expect(await rLive.text()).toContain("LIVE_V2");
          }
        }
      } finally {
        p2.kill("SIGTERM");
        await p2.exited;
      }
    }
  },
  120_000,
);

test.skipIf(!bloodSupportsHost)(
  "CLI --engine blood warns with clang install hint and falls back to Bun when clang is missing, but stops on genuine compile errors",
  async () => {
    await write(
      "site.tsx",
      'export default { pages: [{ path: "/", meta: { title: "Clang" }, body: "<main><h1>Clang Fallback OK</h1></main>" }] };',
    );
    await publish(root, { json: true });

    const fakeBinDir = `${root}/fake-bin`;
    await mkdir(fakeBinDir, { recursive: true });
    const fakeBlood = `${fakeBinDir}/blood`;
    await writeFile(
      fakeBlood,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "blood ${bloodVersion} (test)"; exit 0; fi
if [ "$1" = "pkg" ]; then exit 0; fi
echo "error: type Foo not found" >&2
exit 1
`,
    );
    await chmod(fakeBlood, 0o755);

    // 1) Missing clang (empty PATH, shell-builtin fake blood): warns with clang install hint and falls back to Bun.
    const probe1 = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port1 = probe1.port!;
    await probe1.stop(true);
    const noClang = Bun.spawn(
      [process.execPath, cliPath, "start", root, "--engine", "blood", "--port", String(port1)],
      {
        env: {
          HOME: Bun.env.HOME ?? "/tmp",
          PATH: "",
          HOST: "127.0.0.1",
          BLOODJET_BLOOD: fakeBlood,
          BLOODJET_BLOOD_CACHE: `${root}/cache-no-clang`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      expect(await (await waitUntilReady(noClang, port1, "/")).text()).toContain("Clang Fallback OK");
    } finally {
      noClang.kill("SIGTERM");
      await noClang.exited;
    }
    const warn = await new Response(noClang.stderr).text();
    expect(warn).toMatch(/requires clang/i);
    expect(warn).toMatch(/xcode-select|apt install clang/i);
    expect(warn).toMatch(/falling back to .*Bun/i);

    // 2) Genuine compile error (clang IS present on PATH, blood build fails with a real error): must stop non-zero!
    const fakeClang = `${fakeBinDir}/clang`;
    await writeFile(fakeClang, "#!/bin/sh\nexit 0\n");
    await chmod(fakeClang, 0o755);
    const probe2 = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port2 = probe2.port!;
    await probe2.stop(true);
    const realErr = Bun.spawn(
      [process.execPath, cliPath, "start", root, "--engine", "blood", "--port", String(port2)],
      {
        env: {
          HOME: Bun.env.HOME ?? "/tmp",
          PATH: `${fakeBinDir}:/bin:/usr/bin`,
          HOST: "127.0.0.1",
          BLOODJET_BLOOD: fakeBlood,
          BLOODJET_BLOOD_CACHE: `${root}/cache-real-err`,
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const errText = await new Response(realErr.stderr).text();
    expect(await realErr.exited).toBe(1);
    expect(errText).toContain("Blood build failed");
    expect(errText).toContain("type Foo not found");
    expect(errText).not.toMatch(/falling back/i);
  },
);

test.skipIf(!hasPinnedBlood())(
  "build --target docker --engine blood emits FROM scratch Dockerfile + built-in --healthcheck and refuses hybrid sites",
  async () => {
    await write(
      "site.tsx",
      `export default {
        basePath: "/docs",
        pages: [{ path: "/", meta: { title: "Scratch" }, body: "<main><h1>Scratch OK</h1></main>" }],
      };`,
    );
    await write("vendor/local.tgz", "A package");
    await write("package.json", `{ "dependencies": { "local": "file:./vendor/local.tgz" } }`);
    const ok = Bun.spawnSync(
      [process.execPath, cliPath, "build", root, "--target", "docker", "--engine", "blood", "--json"],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(ok.exitCode, ok.stderr.toString()).toBe(0);
    const json = JSON.parse(ok.stdout.toString());
    expect(json.deploy?.target).toBe("docker");
    const df = await Bun.file(`${root}/.bloodjet/docker/Dockerfile`).text();
    expect(df).toContain("FROM scratch AS runner");
    expect(df).toMatch(/COPY vendor\/local\.tgz \.\/vendor\/local\.tgz\nRUN bun install/);
    expect(df).toContain("USER 65532:65532");
    expect(df).toContain("STOPSIGNAL SIGTERM");
    expect(df).toContain('CMD ["/server","--healthcheck","/docs/_bloodjet/health"]');

    if (process.platform === "linux") {
      const bin = `${root}/.bloodjet/docker/server`;
      expect(existsSync(bin)).toBe(true);
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port!;
      await probe.stop(true);
      // Healthcheck against closed port fails non-zero
      const hcDown = Bun.spawnSync([bin, "--healthcheck", "/docs/_bloodjet/health", "--port", String(port)]);
      expect(hcDown.exitCode).toBe(1);
      // Healthcheck against running packed server succeeds 0
      const srv = Bun.spawn([bin, "--host", "127.0.0.1", "--port", String(port)], {
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        const check = [bin, "--healthcheck", "/docs/_bloodjet/health", "--port", String(port)];
        await waitForProcess(srv, async () => Bun.spawnSync(check).exitCode === 0);
      } finally {
        srv.kill("SIGTERM");
        await srv.exited;
      }
    }

    // Hybrid site refuses --target docker --engine blood with plain-word reasons
    await write(
      "site.tsx",
      `export default {
        visitor: null, pages: [
          { path: "/", meta: { title: "H" }, body: "<main>H</main>" },
          { path: "/live/", meta: { title: "L" }, render: () => "<main>L</main>" },
        ],
      };`,
    );
    const bad = Bun.spawnSync([process.execPath, cliPath, "build", root, "--target", "docker", "--engine", "blood"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("needs Bun:");
    expect(bad.stderr.toString()).toContain("bloodjet build --target docker");
  },
  90_000,
);

test.skipIf(!hasPinnedBlood())(
  "a start on Blood makes its table from the site as it is then, and the build makes none",
  async () => {
    await write(
      "site.tsx",
      'export default { pages: [{ path: "/", meta: { title: "Pre" }, body: "<main><h1>Prebuilt Table</h1></main>" }] };',
    );
    const built = Bun.spawnSync([process.execPath, cliPath, "build", root, "--engine", "blood", "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(built.exitCode, built.stderr.toString()).toBe(0);
    const tablePath = `${root}/.bloodjet-cache/blood/table.bjtb`;
    expect(existsSync(tablePath)).toBe(false);
    await write(
      "site.tsx",
      `export default {
        csp: true,
        headers: [{ match: "/*", set: { "X-Fresh-Table": "yes" } }],
        pages: [{ path: "/", meta: { title: "Pre" }, body: "<main><h1>Prebuilt Table</h1></main>" }],
      };`,
    );
    const prevPreview = Bun.env.BLOODJET_PREVIEW;
    Bun.env.BLOODJET_PREVIEW = "1";
    try {
      using srv = await startBlood(root, 0, "1");
      expect(existsSync(tablePath)).toBe(true);
      const res = await fetch(srv.url);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Prebuilt Table");
      expect(res.headers.get("x-fresh-table")).toBe("yes");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    } finally {
      if (prevPreview === undefined) delete Bun.env.BLOODJET_PREVIEW;
      else Bun.env.BLOODJET_PREVIEW = prevPreview;
    }
  },
  60_000,
);

test.skipIf(!hasPinnedBlood())(
  "b37 parity: absolute links in static Markdown twins and saved-page in-memory Markdown (shared-page.ts)",
  async () => {
    // 1. Static site with Site.origin: Markdown twins must carry absolute links identically across Bun, Blood, and packed binary.
    await write(
      "site.tsx",
      `export default {
        origin: "https://example.com",
        pages: [
          { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1><p><a href="/work/">Work</a></p></main> },
          { path: "/work/", meta: { title: "Work" }, body: "<main><h1>Work</h1></main>" },
        ],
      };`,
    );
    const outBin = `${root}/abs-md-bin`;
    const built = Bun.spawnSync(
      [
        process.execPath,
        cliPath,
        "build",
        root,
        "--target",
        "binary",
        "--engine",
        "blood",
        "--outfile",
        outBin,
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(built.exitCode, built.stderr.toString()).toBe(0);

    using bunStatic = await start(root, 0);
    using bloodStatic = await startBlood(root, 0, "1");
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const packPort = probe.port!;
    await probe.stop(true);
    const packProc = Bun.spawn([outBin, "--host", "127.0.0.1", "--port", String(packPort)], {
      stdout: "ignore",
      stderr: "ignore",
    });
    const packUrl = new URL(`http://127.0.0.1:${packPort}/`);
    try {
      await waitUntilReady(packProc, packPort, "/");
      for (const [p, init] of [
        ["/index.md", { headers: { "Accept-Encoding": "identity" } }],
        ["/", { headers: { Accept: "text/markdown", "Accept-Encoding": "identity" } }],
        ["/", { headers: { Accept: "text/markdown", "Accept-Encoding": "br" } }],
      ] as [string, BunFetchRequestInit][]) {
        const ref = await fetchSnap(bunStatic.url, p, init);
        expect(await fetchSnap(bloodStatic.url, p, init)).toEqual(ref);
        expect(await fetchSnap(packUrl, p, init)).toEqual(ref);
        if (init.headers && (init.headers as Record<string, string>)["Accept-Encoding"] === "identity") {
          expect(new TextDecoder().decode(ref.body)).toContain("https://example.com/work/");
        }
      }
    } finally {
      packProc.kill("SIGTERM");
      await packProc.exited;
    }

    // 2. Hybrid site with saved (revalidate) page: in-memory Markdown (plain, br, gzip) + .md twin match Bun byte-for-byte.
    const hybRoot = `${root}/hyb`;
    await mkdir(hybRoot, { recursive: true });
    await Bun.write(
      `${hybRoot}/site.tsx`,
      `export default {
        origin: "https://example.com",
        basePath: "/docs",
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "<main><h1>Docs</h1></main>" },
          {
            path: "/guide/",
            meta: { title: "Guide" },
            revalidate: 60,
            render: () => <main><h1>Saved Guide</h1><p><a href="/docs/">Back</a></p></main>,
          },
        ],
      };`,
    );
    await publish(hybRoot, { json: true });
    using bunHyb = await start(hybRoot, 0);
    using bloodHyb = await startBlood(hybRoot, 0, "1");

    // Warm saved page & SecondBake in-memory Markdown slots across identity, br, gzip (2 passes each!)
    const encodings = ["identity", "br", "gzip"] as const;
    for (let pass = 0; pass < 2; pass++) {
      for (const ae of encodings) {
        const init: BunFetchRequestInit = { headers: { Accept: "text/markdown", "Accept-Encoding": ae } };
        const ref = await fetchSnap(bunHyb.url, "/docs/guide/", init);
        const bld = await fetchSnap(bloodHyb.url, "/docs/guide/", init);
        expect(bld.status, `pass=${pass} ae=${ae}`).toBe(200);
        expect(bld.status).toBe(ref.status);
        expect(bld.headers["content-type"]).toBe(ref.headers["content-type"]);
        expect(bld.headers["content-encoding"]).toBe(ref.headers["content-encoding"]);
        expect(bld.body).toEqual(ref.body);
        if (ae === "identity") {
          expect(new TextDecoder().decode(bld.body)).toContain("https://example.com/docs/");
        }
      }
    }
    const mdRef = await fetchSnap(bunHyb.url, "/docs/guide.md", { headers: { "Accept-Encoding": "identity" } });
    const mdBld = await fetchSnap(bloodHyb.url, "/docs/guide.md", { headers: { "Accept-Encoding": "identity" } });
    expect(mdBld.status).toBe(200);
    expect(mdBld.headers["content-type"]).toBe(mdRef.headers["content-type"]);
    expect(mdBld.body).toEqual(mdRef.body);
    expect(new TextDecoder().decode(mdBld.body)).toContain("https://example.com/docs/");
  },
  90_000,
);

test.skipIf(!hasPinnedBlood())(
  "hybrid rejects bare LF in chunked trailers with 400 and enforces max_conns cap",
  async () => {
    await write(
      "api/echo.ts",
      `let hits = 0;
export const GET = () => Response.json({ hits });
export const POST = async (req: Request) => { hits++; return Response.json({ hits, body: await req.text() }); };`,
    );
    await write(
      "site.tsx",
      'export default { pages: [{ path: "/", meta: { title: "F15" }, body: "<main><h1>F15</h1></main>" }] };',
    );
    await publish(root, { json: true });

    const prevMax = Bun.env.BLOODJET_MAX_CONNS;
    Bun.env.BLOODJET_MAX_CONNS = "4";
    let srv: Awaited<ReturnType<typeof startBlood>> | undefined;
    try {
      srv = await startBlood(root, 0, "1");
      const port = Number(srv.url.port);

      const sendRawChunks = (chunks: Buffer[], delayMs = 0) =>
        new Promise<{ status: number; body: string; closedEmpty: boolean }>((resolve) => {
          const parts: Buffer[] = [];
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            sock.destroy();
            const raw = Buffer.concat(parts);
            const sep = raw.indexOf("\r\n\r\n");
            if (sep < 0) return resolve({ status: -1, body: "", closedEmpty: raw.length === 0 });
            const m = /^HTTP\/1\.[01] (\d{3}) /.exec(raw.subarray(0, sep).toString("latin1"));
            resolve({
              status: m ? Number(m[1]) : -1,
              body: raw.subarray(sep + 4).toString("utf8"),
              closedEmpty: false,
            });
          };
          const sock = net.connect(port, "127.0.0.1");
          const t = setTimeout(finish, 1500);
          sock.on("data", (d) => parts.push(Buffer.from(d)));
          sock.on("close", () => {
            clearTimeout(t);
            finish();
          });
          sock.on("error", () => {
            clearTimeout(t);
            finish();
          });
          sock.on("connect", async () => {
            for (let i = 0; i < chunks.length; i++) {
              if (done) return;
              sock.write(chunks[i]!);
              if (delayMs > 0 && i + 1 < chunks.length) await Bun.sleep(delayMs);
            }
          });
        });

      // 1) Bare LF in chunked trailers must be rejected with 400 and never reach upstream.
      const badTrailers = [
        "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\n",
        "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\nX-Tr: ok\n\r\n",
        "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\nX-Tr: ok\n\r\n",
        "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\nX-Tr: ok\rX\r\n\r\n",
      ];
      for (const req of badTrailers) {
        const res = await sendRawChunks([Buffer.from(req)]);
        expect(res.status).toBe(400);
      }
      // Single-packet malformed trailers are rejected before dialing upstream.
      const hitsCheck = await sendRawChunks([
        Buffer.from("GET /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
      ]);
      expect(hitsCheck.status).toBe(200);
      expect(JSON.parse(hitsCheck.body)).toEqual({ hits: 0 });

      // Streamed 2-packet bare-LF trailer must also reject with 400 and abort upstream.
      const streamedBad = await sendRawChunks(
        [
          Buffer.from(
            "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
          ),
          Buffer.from("0\r\nX-Tr: bad\n\r\n"),
        ],
        15,
      );
      expect(streamedBad.status).toBe(400);

      // Valid CRLF chunked trailer still succeeds with 200.
      const valid = await sendRawChunks([
        Buffer.from(
          "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\nX-Tr: ok\r\n\r\n",
        ),
      ]);
      expect(valid.status).toBe(200);
      expect(JSON.parse(valid.body).body).toBe("hello");

      // 2) max_conns=4 cap: hold 4 open connections; 5th is rejected/closed immediately; freeing 1 allows traffic again.
      const held: net.Socket[] = [];
      try {
        for (let i = 0; i < 4; i++) {
          const s = await new Promise<net.Socket>((res, rej) => {
            const sock = net.connect(port, "127.0.0.1", () => res(sock));
            sock.on("error", rej);
          });
          held.push(s);
        }
        await Bun.sleep(40);
        const fifth = await sendRawChunks([
          Buffer.from("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
        ]);
        expect(fifth.closedEmpty).toBe(true);
        expect(fifth.status).toBe(-1);

        // Close two held connections (accounting for any ready-probe keep-alive) -> fresh request immediately succeeds with 200.
        held.shift()!.destroy();
        held.shift()!.destroy();
        await Bun.sleep(40);
        const recovered = await sendRawChunks([
          Buffer.from("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
        ]);
        expect(recovered.status).toBe(200);
      } finally {
        for (const s of held) s.destroy();
      }
    } finally {
      if (prevMax === undefined) delete Bun.env.BLOODJET_MAX_CONNS;
      else Bun.env.BLOODJET_MAX_CONNS = prevMax;
      if (srv) await srv.stop(true);
    }
  },
  60_000,
);

test.skipIf(!hasPinnedBlood())(
  "Blood starts for a site that answers 503 at its first page",
  async () => {
    await write(
      "site.tsx",
      `export default {
        middleware: () => new Response("Maintenance", { status: 503 }),
        pages: [{ path: "/", body: "home" }],
      };`,
    );
    await publish(root, { json: true });
    using blood = await startBlood(root, 0, "1");
    const answer = await fetch(blood.url);
    expect(answer.status).toBe(503);
    expect(await answer.text()).toBe("Maintenance");
  },
  30_000,
);

test.skipIf(!hasPinnedBlood())(
  "Blood alone reads encoded, unusual and forbidden addresses as Bun does",
  async () => {
    await write(
      "site.tsx",
      `export default {
        basePath: "/app",
        pages: [
          { path: "/", meta: { title: "Home" }, body: "home" },
          { path: "/about/", meta: { title: "About" }, body: "about" },
          { path: "/404", meta: { title: "Missing" }, body: "own missing page" },
        ],
      };`,
    );
    await publish(root, { json: true });
    using bun = await start(root, 0);
    using blood = await startBlood(root, 0, "1");
    const asked: [method: string, path: string, status: number][] = [
      ["GET", "/%61pp/about/", 200],
      ["GET", "/%61pp/missing", 404],
      ["POST", "/%61pp/missing", 405],
      ["GET", "/ap%70", 308],
      ["GET", "/apple/", 404],
      ["GET", "/app/.md", 308],
      ["GET", "/app/about/.md", 308],
      ["GET", "/app/%C2%80", 400],
      ["GET", "/app/%C2%9F", 400],
      ["GET", "/app/%C2%A0", 404],
    ];
    for (const [method, path, status] of asked) {
      const expected = await rawSnap(bun.port!, method, path);
      expect(expected.status, `${method} ${path}`).toBe(status);
      expect(await rawSnap(Number(blood.url.port), method, path), `${method} ${path}`).toEqual(expected);
    }
  },
  90_000,
);
const freeTestPort = () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port!;
};

test.skipIf(!hasPinnedBlood())(
  "a site that Blood serves alone reports 503 on the health address while it stops, and then ends by itself",
  async () => {
    await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: "static-home" }] };`);
    await publish(root, { json: true });
    const port = freeTestPort();
    const base = `http://127.0.0.1:${port}`;
    const env = { ...process.env, HOST: "127.0.0.1", SHUTDOWN_DRAIN_DELAY_MS: "1500" };
    const ask = (path: string) => fetch(base + path, { keepalive: false });

    await using bun = Bun.spawn([process.execPath, cliPath, "start", root, "--port", String(port)], { env });
    await waitForProcess(bun, async () => (await ask("/")).ok);
    bun.kill("SIGTERM");
    const expected = await waitForProcess(bun, async () => {
      const answer = await fetchSnap(new URL(base), "/_bloodjet/health", { keepalive: false });
      return answer.status === 503 && answer;
    });
    expect(await bun.exited).toBe(0);

    await using blood = Bun.spawn(
      [process.execPath, cliPath, "start", root, "--engine", "blood", "--port", String(port)],
      { env },
    );
    await waitForProcess(blood, async () => (await ask("/")).ok);
    expect(await (await ask("/_bloodjet/health")).text()).toBe("ok");
    blood.kill("SIGTERM");
    const stopping = await waitForProcess(blood, async () => {
      const answer = await fetchSnap(new URL(base), "/_bloodjet/health", { keepalive: false });
      return answer.status === 503 && answer;
    });
    expect(stopping).toEqual(expected);
    // Until the load balancer has noticed, visitors still arrive.
    expect(await (await ask("/")).text()).toContain("static-home");
    expect(await blood.exited).toBe(0);
  },
  90_000,
);

test.skipIf(!hasPinnedBlood())(
  "a site with something to close when the server stops keeps Bun for it",
  async () => {
    const closing = {
      "Site.onShutdown": `export default { onShutdown() {}, pages: [{ path: "/", body: "home" }] };`,
      "onShutdown()": `import { onShutdown } from ${JSON.stringify(`${import.meta.dir}/../src/server/public-server.ts`)};
        onShutdown(() => {});
        export default { pages: [{ path: "/", body: "home" }] };`,
    };
    for (const [name, site] of Object.entries(closing)) {
      const dir = `${root}/${name.replace(/\W/g, "-")}`;
      await Bun.write(`${dir}/site.tsx`, site);
      await publish(dir, { json: true });
      const packing = packBloodSite(dir, `${dir}/out`, { json: true });
      await expect(packing, name).rejects.toThrow("onShutdown needs Bun");
    }
  },
  90_000,
);
