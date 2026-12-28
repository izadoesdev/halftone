import { afterEach, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { chmod, cp, mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { publish } from "../src/build/build";
import { runDeployTarget } from "../src/build/deploy";
import { loadSite } from "../src/site/load";
import { start } from "../src/server/serve";
import { rmSafe, skipIfNoUnixSignals } from "./_platform";

const temps: string[] = [];
async function makeSite(files: Record<string, string>) {
  const dir = resolve(import.meta.dir, ".deploy-" + Bun.randomUUIDv7());
  temps.push(dir);
  await mkdir(dir, { recursive: true });
  await Promise.all(Object.entries(files).map(([name, content]) => Bun.write(resolve(dir, name), content)));
  return dir;
}

afterEach(async () => {
  while (temps.length) await rmSafe(temps.pop()!);
});

type VercelRoute = {
  src?: string;
  dest?: string;
  headers?: Record<string, string>;
  status?: number;
  methods?: string[];
  continue?: boolean;
  handle?: string;
};

/**
 * Simulates Vercel Build Output API v3 routing by executing `.vercel/output/config.json`
 * routes strictly in order, serving `.vercel/output/static/` on `{ handle: "filesystem" }`
 * and invoking the isolated `functions/index.func/index.js` when routed to `/index`.
 */
async function createVercelSimulator(outputDir: string) {
  const cfg = (await Bun.file(resolve(outputDir, "config.json")).json()) as {
    version: number;
    routes: VercelRoute[];
  };
  const staticDir = resolve(outputDir, "static");
  const funcPath = resolve(outputDir, "functions/index.func/index.js");
  const funcMod = existsSync(funcPath) ? await import(funcPath) : null;

  const subst = (tpl: string, m: RegExpExecArray) =>
    tpl.replace(/\$(\d+|[a-zA-Z_]\w*)/g, (_, key: string) =>
      /^\d+$/.test(key) ? (m[Number(key)] ?? "") : (m.groups?.[key] ?? ""),
    );

  const findStatic = (pathname: string): string | null => {
    const clean = pathname.replace(/^\/+/, "");
    const candidates = pathname.endsWith("/") ? [resolve(staticDir, clean, "index.html")] : [resolve(staticDir, clean)];
    for (const c of candidates) {
      if (!c.startsWith(staticDir)) continue;
      const st = statSync(c, { throwIfNoEntry: false });
      if (st?.isFile()) return c;
    }
    return null;
  };

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    let pathname = url.pathname;
    const pendingHeaders = new Headers();

    for (const route of cfg.routes) {
      if (route.handle === "filesystem") {
        const hit = findStatic(pathname);
        if (hit) {
          if (req.method !== "GET" && req.method !== "HEAD") {
            return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
          }
          const file = Bun.file(hit);
          const headers = new Headers(pendingHeaders);
          if (!headers.has("Content-Type")) headers.set("Content-Type", file.type);
          return new Response(req.method === "HEAD" ? null : file, { status: 200, headers });
        }
        continue;
      }
      if (!route.src) continue;
      if (route.methods && !route.methods.includes(req.method)) continue;
      const m = new RegExp(route.src).exec(pathname);
      if (!m) continue;

      if (route.headers) {
        for (const [k, v] of Object.entries(route.headers)) {
          pendingHeaders.set(k, subst(v, m));
        }
      }
      if (route.continue) continue;

      if (route.status && !route.dest) {
        if (pendingHeaders.has("Location") && url.search && !pendingHeaders.get("Location")!.includes("?")) {
          pendingHeaders.set("Location", pendingHeaders.get("Location")! + url.search);
        }
        return new Response(null, { status: route.status, headers: pendingHeaders });
      }
      if (route.dest === "/index") {
        if (!funcMod) return new Response("Missing function", { status: 500 });
        const fnUrl = new URL(req.url);
        fnUrl.pathname = pathname;
        const fnReq =
          pathname === url.pathname
            ? req
            : new Request(fnUrl.href, {
                method: req.method,
                headers: req.headers,
                body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
              });
        const res: Response = await funcMod.default.fetch(fnReq);
        const headers = new Headers(res.headers);
        pendingHeaders.forEach((v, k) => {
          if (!headers.has(k)) headers.set(k, v);
        });
        return new Response(res.body, { status: res.status, headers });
      }
      if (route.dest) {
        const target = subst(route.dest, m);
        const hit = findStatic(target);
        if (hit) {
          const file = Bun.file(hit);
          const headers = new Headers(pendingHeaders);
          if (!headers.has("Content-Type")) headers.set("Content-Type", file.type);
          return new Response(req.method === "HEAD" ? null : file, {
            status: route.status ?? 200,
            headers,
          });
        }
        pathname = target;
      }
    }
    return new Response("Not found", { status: 404, headers: pendingHeaders });
  };
}

test("static target rejects protected, live, API, and <Personal> routes unless --allow-static-fallback", async () => {
  const dir = await makeSite({
    "api/x.ts": `export const GET = () => Response.json({ ok: true });`,
    "site.tsx": `import { unauthorized, type Site } from "bloodjet";
    export default {
      basePath: "/app",
      middleware: { match: ["/secret/*"], handle: (req, _c, next) => (req.headers.get("x-ok") === "1" ? next() : unauthorized) },
      pages: [
        { path: "/", body: <main><h1>Home</h1></main> },
        { path: "/secret/", body: <main><h1>Secret</h1></main> },
        { path: "/live/", body: <main>fallback</main>, render: () => <main><h1>Live</h1></main> },
        { path: "/401", body: <main><h1>401</h1></main> },
      ],
    } satisfies Site;`,
  });

  await expect(publish(dir, { target: "static", json: true })).rejects.toThrow(/Site\.middleware covers static/);
  await expect(publish(dir, { target: "static", allowStaticFallback: true, json: true })).rejects.toThrow(
    /Site\.middleware covers static/,
  );

  await Bun.write(
    resolve(dir, "site.tsx"),
    `import type { Site } from "bloodjet";
    export default {
      pages: [
        { path: "/", body: <main><h1>Home</h1></main> },
        { path: "/live/", body: <main>fallback</main>, render: () => <main><h1>Live</h1></main> },
      ],
    } satisfies Site;`,
  );
  await expect(publish(dir, { target: "static", json: true })).rejects.toThrow(
    /live pages \(\/live\/\), api\/ routes \(\/api\/x\)/,
  );
  await publish(dir, { target: "static", allowStaticFallback: true, json: true });

  const { site, config } = await loadSite(dir);
  const distDir = resolve(dir, config.distDir);
  await Bun.write(
    resolve(distDir, ".bloodjet"),
    JSON.stringify({ routes: { "/index.html": { urls: [], clients: [], personal: true } }, assets: {} }),
  );
  await expect(
    runDeployTarget({
      root: dir,
      distDir,
      site: { pages: [{ path: "/", body: "x" }] },
      config,
      target: "static",
      quiet: true,
    }),
  ).rejects.toThrow(/<Personal> pages \(\/\)/);

  await expect(runDeployTarget({ root: dir, distDir, site, config, target: "nope", quiet: true })).rejects.toThrow(
    /Unknown deploy target/,
  );
});

test("vercel config.json routing serves live/shared/action/protected via function and static via filesystem", async () => {
  const dir = await makeSite({
    ".env": "DB_PASSWORD=ENVSECRET123\n",
    "api/info.ts": `export const GET = (req: Request) => Response.json({ path: new URL(req.url).pathname });`,
    "isle.tsx": `import { island } from "bloodjet";
    import { useState } from "preact/hooks";
    function I({ n }: { n: number }) { const [a, s] = useState(n); return <button onClick={() => s(a + 1)}>{a}</button>; }
    export default island(import.meta, I);`,
    "site.tsx": `import { Defer, redirect, unauthorized, type Site } from "bloodjet";
    import Isle from "./isle";
    let sharedHits = 0;
    export default {
      basePath: "/app",
      redirects: [{ from: "/old/", to: "/about/", status: 301 }],
      headers: [{ match: "/about/", set: { "X-Site": "ok" } }],
      middleware: { match: ["/secret/", "/secret/*"], handle: (req, _c, next) => (req.headers.get("authorization") === "Bearer ok" ? next() : unauthorized) },
      pages: [
        { path: "/", body: <main><h1>Home</h1><Isle n={1} /></main> },
        { path: "/about/", body: <main><h1>About Static</h1></main> },
        { path: "/secret/", body: <main><h1>TOPSECRET</h1></main> },
        { path: "/live/", body: <Isle n={0} />, render: () => <main><Isle n={7} /></main> },
        { path: "/shared/", revalidate: 60, body: <p>STALEFALLBACK</p>, render: () => <p>SHARED-{++sharedHits}</p> },
        {
          path: "/form/",
          body: <p>FORMFALLBACK</p>,
          render: () => <form method="post"><button>Send</button></form>,
          action: () => redirect("/app/about/"),
        },
        {
          path: "/stream/",
          body: <p>STREAMFALLBACK</p>,
          render: () => (
            <main>
              <Defer fallback={<p>wait</p>}>{async () => { await Bun.sleep(20); return <p>STREAMOK</p>; }}</Defer>
            </main>
          ),
        },
        { path: "/401", body: <main><h1>401</h1></main> },
        { path: "/404", body: <main><h1>CUSTOM404</h1></main> },
      ],
    } satisfies Site;`,
  });
  await publish(dir, { target: "vercel", json: true });

  const out = resolve(dir, ".vercel/output");
  // Static pages ARE in static/, while live/shared/action/stream/protected MUST NOT be in static/!
  expect(existsSync(resolve(out, "static/app/index.html"))).toBe(true);
  expect(existsSync(resolve(out, "static/app/about/index.html"))).toBe(true);
  expect(existsSync(resolve(out, "static/app/about.md"))).toBe(true);
  for (const forbidden of [
    "static/app/live/index.html",
    "static/app/shared/index.html",
    "static/app/form/index.html",
    "static/app/stream/index.html",
    "static/app/secret/index.html",
    "static/app/secret.md",
  ]) {
    expect(existsSync(resolve(out, forbidden))).toBe(false);
  }

  const isolated = resolve(import.meta.dir, ".vercel-iso-" + Bun.randomUUIDv7());
  temps.push(isolated);
  await cp(out, isolated, { recursive: true });
  const sim = await createVercelSimulator(isolated);

  // 1. Live page with island reaches function (renders >7<, NOT build fallback >0<).
  const rLive = await sim(new Request("http://127.0.0.1/app/live/"));
  const liveText = await rLive.text();
  expect(rLive.status).toBe(200);
  expect(liveText).toContain(">7<");
  expect(liveText).not.toContain(">0<");
  expect(liveText).not.toContain("dev.js");
  // Direct fallback path /app/live/index.html must 404.
  expect((await sim(new Request("http://127.0.0.1/app/live/index.html"))).status).toBe(404);

  // 2. Shared (revalidate) page reaches function (NOT static fallback).
  const rShared = await sim(new Request("http://127.0.0.1/app/shared/"));
  expect(rShared.status).toBe(200);
  expect(await rShared.text()).toContain("SHARED-1");

  // 3. Action page POST reaches function and returns 303 redirect.
  const rAction = await sim(
    new Request("http://127.0.0.1/app/form/", {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin" },
    }),
  );
  expect(rAction.status).toBe(303);
  expect(rAction.headers.get("location")).toBe("/app/about/");

  // 4. Streaming Defer reaches function (NOT static fallback).
  const rStream = await sim(new Request("http://127.0.0.1/app/stream/"));
  expect(rStream.status).toBe(200);
  expect(await rStream.text()).toContain("STREAMOK");

  // 5. Protected static page & .md twin never bypass middleware.
  expect((await sim(new Request("http://127.0.0.1/app/secret/"))).status).toBe(401);
  expect((await sim(new Request("http://127.0.0.1/app/secret.md"))).status).toBe(401);
  const rSec = await sim(new Request("http://127.0.0.1/app/secret/", { headers: { authorization: "Bearer ok" } }));
  expect(rSec.status).toBe(200);
  expect(await rSec.text()).toContain("TOPSECRET");

  // 6. Redirects, custom headers, trailing slashes, .md twins, basePath, 404, POST to static path.
  const rRedir = await sim(new Request("http://127.0.0.1/app/old/"));
  expect(rRedir.status).toBe(301);
  expect(rRedir.headers.get("location")).toBe("/app/about/");

  const rAbout = await sim(new Request("http://127.0.0.1/app/about/"));
  expect(rAbout.status).toBe(200);
  expect(rAbout.headers.get("x-site")).toBe("ok");
  expect(await rAbout.text()).toContain("About Static");

  const rSlashStatic = await sim(new Request("http://127.0.0.1/app/about?q=1"));
  expect(rSlashStatic.status).toBe(308);
  expect(rSlashStatic.headers.get("location")).toBe("/app/about/?q=1");

  const rSlashBase = await sim(new Request("http://127.0.0.1/app"));
  expect(rSlashBase.status).toBe(308);
  expect(rSlashBase.headers.get("location")).toBe("/app/");

  const rSlashLive = await sim(new Request("http://127.0.0.1/app/live"));
  expect(rSlashLive.status).toBe(308);
  expect(rSlashLive.headers.get("location")).toBe("/app/live/");

  const rMdStatic = await sim(new Request("http://127.0.0.1/app/about.md"));
  expect(rMdStatic.status).toBe(200);
  expect(rMdStatic.headers.get("content-type")).toContain("text/markdown");
  expect(rMdStatic.headers.get("x-robots-tag")).toContain("noindex");
  expect(await rMdStatic.text()).toContain("About Static");

  const rMdCanon = await sim(new Request("http://127.0.0.1/app/about/index.md"));
  expect(rMdCanon.status).toBe(308);
  expect(rMdCanon.headers.get("location")).toBe("/app/about.md");

  const rMdLive = await sim(new Request("http://127.0.0.1/app/live.md"));
  expect(rMdLive.status).toBe(200);
  expect(rMdLive.headers.get("content-type")).toContain("text/markdown");

  const rPostStatic = await sim(new Request("http://127.0.0.1/app/about/", { method: "POST" }));
  expect(rPostStatic.status).toBe(405);

  const r404In = await sim(new Request("http://127.0.0.1/app/nope/", { headers: { Accept: "text/html" } }));
  expect(r404In.status).toBe(404);
  expect(await r404In.text()).toContain("CUSTOM404");

  const r404Out = await sim(new Request("http://127.0.0.1/outside/"));
  expect(r404Out.status).toBe(404);

  const rApi = await sim(new Request("http://127.0.0.1/app/api/info"));
  expect(await rApi.json()).toEqual({ path: "/app/api/info" });
  expect((await sim(new Request("http://127.0.0.1/app/_bloodjet/health"))).status).toBe(200);
});

test("vercel static-only build handles trailingSlash: false, .md twins, redirects, headers, and 404 via config.json", async () => {
  const dir = await makeSite({
    "site.tsx": `import type { Site } from "bloodjet";
    export default {
      trailingSlash: false,
      redirects: [{ from: "/go", to: "/about", status: 301 }],
      headers: [{ match: "/about", set: { "X-Static": "1" } }],
      pages: [
        { path: "/", body: <main><h1>Root</h1></main> },
        { path: "/about/", body: <main><h1>NoSlash</h1></main> },
        { path: "/404", body: <main><h1>Missing</h1></main> },
      ],
    } satisfies Site;`,
  });
  await publish(dir, { target: "vercel", json: true });
  const out = resolve(dir, ".vercel/output");
  expect(existsSync(resolve(out, "functions"))).toBe(false);

  const sim = await createVercelSimulator(out);
  const rAbout = await sim(new Request("http://127.0.0.1/about"));
  expect(rAbout.status).toBe(200);
  expect(rAbout.headers.get("x-static")).toBe("1");
  expect(await rAbout.text()).toContain("NoSlash");

  const rSlash = await sim(new Request("http://127.0.0.1/about/"));
  expect(rSlash.status).toBe(308);
  expect(rSlash.headers.get("location")).toBe("/about");

  const rPostStatic = await sim(new Request("http://127.0.0.1/about", { method: "POST" }));
  expect(rPostStatic.status).toBe(405);

  const r404 = await sim(new Request("http://127.0.0.1/missing", { headers: { Accept: "text/html" } }));
  expect(r404.status).toBe(404);
  expect(await r404.text()).toContain("Missing");
});

test("docker target emits Dockerfile.dockerignore, slim runner (dist + server.js), and live overrides fallback", async () => {
  const dir = await makeSite({
    ".env": "DB_PASSWORD=ENVSECRET123\n",
    "isle.tsx": `import { island } from "bloodjet";
    import { useState } from "preact/hooks";
    function I({ n }: { n: number }) { const [a, s] = useState(n); return <button onClick={() => s(a + 1)}>{a}</button>; }
    export default island(import.meta, I);`,
    "site.tsx": `import { unauthorized, type Site } from "bloodjet";
    import Isle from "./isle";
    export default {
      basePath: "/app",
      middleware(req, _c, next) { return req.headers.get("x-ok") === "1" ? next() : unauthorized; },
      pages: [
        { path: "/", body: <main><h1>Home</h1><Isle n={1} /></main> },
        { path: "/live/", body: <Isle n={0} />, render: () => <main><Isle n={7} /></main> },
        { path: "/401", body: <main><h1>401</h1></main> },
      ],
    } satisfies Site;`,
  });
  await publish(dir, { target: "docker", json: true });

  const outDir = resolve(dir, ".bloodjet/docker");
  const dockerfile = await Bun.file(resolve(outDir, "Dockerfile")).text();
  const dockerignore = await Bun.file(resolve(outDir, "Dockerfile.dockerignore")).text();
  const serverJs = await Bun.file(resolve(outDir, "server.js")).text();

  expect(dockerfile).toContain("USER bun");
  expect(dockerfile).toContain("HOST=0.0.0.0");
  expect(dockerfile).toContain("STOPSIGNAL SIGTERM");
  expect(dockerfile).toContain("/app/_bloodjet/health");
  expect(dockerfile).toContain("COPY --from=build --chown=bun:bun /app/dist ./dist");
  expect(dockerfile).toContain("COPY --from=build --chown=bun:bun /app/.bloodjet-cache/http ./.bloodjet-cache/http");
  expect(existsSync(resolve(dir, ".bloodjet-cache/http"))).toBe(true);
  expect(dockerfile).toContain("COPY --from=build --chown=bun:bun /app/.bloodjet/docker/server.js ./server.js");
  expect(dockerfile).not.toContain("COPY --from=build --chown=bun:bun /app ./");
  expect(dockerignore).toContain(".env\n");
  expect(dockerignore).toContain(".env.*\n");
  expect(dockerignore).toContain("dist\n");
  expect(serverJs).not.toContain("ENVSECRET123");

  using server = await start(dir, 0);
  expect((await fetch(new URL("/app/", server.url))).status).toBe(401);
  const live = await fetch(new URL("/app/live/", server.url), { headers: { "x-ok": "1" } });
  const liveText = await live.text();
  expect(live.status).toBe(200);
  expect(liveText).toContain(">7<");
  expect(liveText).not.toContain(">0<");
  const health = await fetch(new URL("/app/_bloodjet/health", server.url));
  expect(health.status).toBe(200);
  expect(await health.text()).toBe("ok");
});

test("bundled server runs without its sources, and leaves import.meta inside strings alone", async () => {
  const dir = await makeSite({
    "ui/tap.client.ts": `export default (el: Element) => { el.textContent = "on"; };`,
    "ui/tap.tsx": `import { enhance } from "bloodjet";
    export const sample = "export default island(import.meta, Counter);";
    export default enhance(import.meta, ({ a, b }: { a: string; b: string }) => <button title={a}>{[a, b].join(",")}</button>, "./tap.client.ts");`,
    "site.tsx": `import type { Site } from "bloodjet";
    import Tap, { sample } from "./ui/tap";
    export default { pages: [
      { path: "/", body: <h1>Home</h1> },
      { path: "/live/", render: () => <main><Tap a="x" b="y" /><code>{sample}</code></main> },
    ] } satisfies Site;`,
  });
  await publish(dir, { target: "docker", json: true });

  const image = await makeSite({});
  await cp(resolve(dir, "dist"), resolve(image, "dist"), { recursive: true });
  await cp(resolve(dir, ".bloodjet/docker/server.js"), resolve(image, "server.js"));
  await using server = Bun.spawn([process.execPath, "server.js"], {
    cwd: image,
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", WORKERS: "" },
    stdout: "pipe",
    stderr: "inherit",
  });
  let log = "";
  for await (const chunk of server.stdout.pipeThrough(new TextDecoderStream())) {
    log += chunk;
    if (/http:\S+/.test(log)) break;
  }
  const base = /http:\S+/.exec(log)![0];
  const html = await (await fetch(new URL("/live/", base))).text();
  expect(html).toContain('<button title="x">x,y</button>');
  expect(html).toContain("island(import.meta, Counter)");
  const script = /<script type="module"[^>]* src="([^"]+)"/.exec(html)![1];
  expect(await (await fetch(new URL(script, base))).text()).toContain('textContent="on"');
}, 45_000);

test("binary target compiles standalone executable serving live islands, streaming, API, middleware, and WORKERS", async () => {
  const dir = await makeSite({
    ".env": "DB_PASSWORD=ENVSECRET123\n",
    "api/ping.ts": `export const GET = () => Response.json({ pong: true });`,
    "isle.tsx": `import { island } from "bloodjet";
    import { useState } from "preact/hooks";
    function I({ n }: { n: number }) { const [a, s] = useState(n); return <button onClick={() => s(a + 1)}>{a}</button>; }
    export default island(import.meta, I);`,
    "site.tsx": `import { Defer, unauthorized, type Site } from "bloodjet";
    import Isle from "./isle";
    export default {
      basePath: "/app",
      middleware: { match: ["/priv/*"], handle: (req, _c, next) => (req.headers.get("x-key") === "1" ? next() : unauthorized) },
      pages: [
        { path: "/", body: <main><h1>BinHome</h1><Isle n={1} /></main> },
        { path: "/priv/", body: <main><h1>SecretBin</h1></main> },
        { path: "/live/", body: <Isle n={0} />, render: () => <main><Isle n={7} /></main> },
        {
          path: "/stream/",
          body: null,
          render: () => <main><Defer fallback={<p>wait</p>}>{async () => <p>BINSTREAM</p>}</Defer></main>,
        },
        { path: "/401", body: <main><h1>401</h1></main> },
      ],
    } satisfies Site;`,
  });
  await publish(dir, { target: "binary", outfile: "dist-binary/app", json: true });

  const runDir = resolve(import.meta.dir, ".bin-run-" + Bun.randomUUIDv7());
  temps.push(runDir);
  await mkdir(runDir, { recursive: true });
  const exeExt = process.platform === "win32" ? ".exe" : "";
  const binPath = resolve(runDir, "app" + exeExt);
  await Bun.write(binPath, Bun.file(resolve(dir, "dist-binary/app" + exeExt)));
  if (process.platform !== "win32") await chmod(binPath, 0o755);

  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);

  const proc = Bun.spawn([binPath], {
    cwd: runDir,
    env: { ...process.env, PORT: String(port), WORKERS: process.platform === "linux" ? "2" : "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    let ok = false;
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/app/_bloodjet/health`)).status === 200) {
          ok = true;
          break;
        }
      } catch {}
      await Bun.sleep(50);
    }
    expect(ok).toBe(true);
    expect(await (await fetch(`http://127.0.0.1:${port}/app/`)).text()).toContain(">1<");
    const liveHtml = await (await fetch(`http://127.0.0.1:${port}/app/live/`)).text();
    expect(liveHtml).toContain(">7<");
    expect(liveHtml).not.toContain(">0<");
    expect(liveHtml).not.toContain("dev.js");
    expect((await fetch(`http://127.0.0.1:${port}/app/`, { method: "POST" })).status).toBe(405);
    expect(await (await fetch(`http://127.0.0.1:${port}/app/stream/`)).text()).toContain("BINSTREAM");
    expect(await (await fetch(`http://127.0.0.1:${port}/app/api/ping`)).json()).toEqual({ pong: true });
    expect((await fetch(`http://127.0.0.1:${port}/app/priv/`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/app/priv/`, { headers: { "x-key": "1" } })).status).toBe(200);
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
  }
}, 20000);

test("zero-downtime builds retain previous hashed assets, health flips to 503 on drain, and normal builds never load deploy.ts", async () => {
  const dir = await makeSite({
    "style.css": "body{color:red}",
    "site.tsx": `import type { Site } from "bloodjet";
    export default {
      style: "style.css",
      inlineStyles: false,
      pages: [{ path: "/", body: <main><h1>v1</h1></main> }],
    } satisfies Site;`,
  });
  await publish(dir, { json: true });
  const css1 = [...new Bun.Glob("_bloodjet/*.css").scanSync({ cwd: resolve(dir, "dist") })][0]!.replaceAll("\\", "/");

  await Bun.write(resolve(dir, "style.css"), "body{color:green}");
  await publish(dir, { json: true });
  const css2 = [...new Bun.Glob("_bloodjet/*.css").scanSync({ cwd: resolve(dir, "dist") })][0]!.replaceAll("\\", "/");

  await Bun.write(resolve(dir, "style.css"), "body{color:blue}");
  await publish(dir, { json: true });
  const css3 = [...new Bun.Glob("_bloodjet/*.css").scanSync({ cwd: resolve(dir, "dist") })][0]!.replaceAll("\\", "/");

  using server = await start(dir, 0);
  for (const oldCss of [css1, css2]) {
    const r = await fetch(new URL("/" + oldCss, server.url));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("immutable");
  }
  expect((await fetch(new URL("/" + css3, server.url))).status).toBe(200);
  expect((await fetch(new URL("/_bloodjet/%2e%2e/site.tsx", server.url))).status).toBe(404);

  const unload = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { publish } from "./src/build/build.tsx";
       await publish(${JSON.stringify(dir)}, { json: true });
       if (Object.keys(require.cache).some((k) => k.endsWith("/src/build/deploy.ts"))) process.exit(42);`,
    ],
    { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
  );
  expect(unload.exitCode).toBe(0);

  if (!skipIfNoUnixSignals("deploy SIGTERM drain")) {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "start", dir], {
      env: { ...process.env, PORT: String(port), SHUTDOWN_DRAIN_DELAY_MS: "400" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let healthy = false;
      for (let i = 0; i < 40; i++) {
        try {
          if ((await fetch(`http://127.0.0.1:${port}/_bloodjet/health`)).status === 200) {
            healthy = true;
            break;
          }
        } catch {}
        await Bun.sleep(40);
      }
      expect(healthy).toBe(true);
      proc.kill("SIGTERM");
      await Bun.sleep(80);
      const draining = await fetch(`http://127.0.0.1:${port}/_bloodjet/health`);
      expect(draining.status).toBe(503);
      expect(await draining.text()).toBe("shutting down");
      expect(await proc.exited).toBe(0);
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
  }
}, 25_000);

test("CLI bloodjet build --target runs all five targets and rejects unknown targets with exit 1", async () => {
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const dir = await makeSite({
    "isle.tsx": `import { island } from "bloodjet";
    import { useState } from "preact/hooks";
    function I({ n }: { n: number }) { const [a, s] = useState(n); return <button onClick={() => s(a + 1)}>{a}</button>; }
    export default island(import.meta, I);`,
    "site.tsx": `import type { Site } from "bloodjet";
    import Isle from "./isle";
    export default {
      pages: [
        { path: "/", body: <main><h1>CliHome</h1><Isle n={1} /></main> },
        { path: "/about/", body: <main><h1>About</h1></main> },
      ],
    } satisfies Site;`,
  });
  const runCli = (args: string[], cwd = dir) =>
    Bun.spawnSync([process.execPath, cli, ...args], { cwd, stdout: "pipe", stderr: "pipe" });

  // Unknown target fails immediately with exit 1 and lists valid targets.
  for (const bad of [
    ["build", "--target", "nonsense"],
    ["build", ".", "--target=bogus"],
    ["build", "--target="],
  ]) {
    const r = runCli(bad);
    expect(r.exitCode).toBe(1);
    const out = r.stderr.toString() + r.stdout.toString();
    expect(out).toContain("static, server, docker, binary, vercel");
  }

  // 1. static
  expect(runCli(["build", "--target", "static"]).exitCode).toBe(0);
  expect(existsSync(resolve(dir, "dist/index.html"))).toBe(true);

  // 2. server
  expect(runCli(["build", ".", "--target", "server"]).exitCode).toBe(0);
  expect(existsSync(resolve(dir, "dist/about/index.html"))).toBe(true);

  // 3. docker
  expect(runCli(["build", "--target", "docker"]).exitCode).toBe(0);
  expect(existsSync(resolve(dir, ".bloodjet/docker/Dockerfile"))).toBe(true);
  expect(existsSync(resolve(dir, ".bloodjet/docker/Dockerfile.dockerignore"))).toBe(true);
  expect(existsSync(resolve(dir, ".bloodjet/docker/server.js"))).toBe(true);

  // 4. vercel
  expect(runCli(["build", ".", "--target=vercel"]).exitCode).toBe(0);
  expect(existsSync(resolve(dir, ".vercel/output/config.json"))).toBe(true);
  expect(existsSync(resolve(dir, ".vercel/output/static/index.html"))).toBe(true);

  // 5. binary (both default "." and explicit ".")
  expect(runCli(["build", "--target", "binary"]).exitCode).toBe(0);
  const exeExt = process.platform === "win32" ? ".exe" : "";
  expect(existsSync(resolve(dir, "dist-binary/bloodjet-app" + exeExt))).toBe(true);
}, 25000);

test("native <Personal> pages route to function in Vercel config.json, work in binary, and fail --target static", async () => {
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const dir = await makeSite({
    "badge.tsx": `import { island } from "bloodjet";
    import { useState } from "preact/hooks";
    function Badge({ n }: { n: number }) { const [c, s] = useState(n); return <button onClick={() => s(c + 1)}>B:{c}</button>; }
    export default island(import.meta, Badge);`,
    "site.tsx": `import { Personal, type Site } from "bloodjet";
    import Badge from "./badge";
    export default {
      pages: [
        {
          path: "/",
          body: (
            <main>
              <h1>Shop</h1>
              <Personal fallback={<Badge n={0} />}>
                {(req) => <span>Hi:{req.headers.get("x-user") ?? "anon"}<Badge n={3} /></span>}
              </Personal>
            </main>
          ),
        },
      ],
    } satisfies Site;`,
  });

  // 1. CLI --target static must exit 1 naming <Personal> page.
  const st = Bun.spawnSync([process.execPath, cli, "build", "--target", "static"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(st.exitCode).toBe(1);
  expect(st.stderr.toString()).toContain("<Personal> pages (/)");

  // 2. CLI --target vercel excludes static/index.html and personalizes per visitor through config.json!
  expect(Bun.spawnSync([process.execPath, cli, "build", "--target", "vercel"], { cwd: dir }).exitCode).toBe(0);
  const vOut = resolve(dir, ".vercel/output");
  expect(existsSync(resolve(vOut, "static/index.html"))).toBe(false);
  const sim = await createVercelSimulator(vOut);
  const tAlice = await (await sim(new Request("http://127.0.0.1/", { headers: { "x-user": "Alice" } }))).text();
  const tBob = await (await sim(new Request("http://127.0.0.1/", { headers: { "x-user": "Bob" } }))).text();
  expect(tAlice).toContain("Hi:Alice");
  expect(tAlice).toContain("B:3");
  expect(tAlice).not.toContain("Bob");
  expect(tBob).toContain("Hi:Bob");
  expect(tBob).not.toContain("Alice");

  // 3. CLI --target binary serves <Personal> + island cleanly from standalone executable!
  expect(Bun.spawnSync([process.execPath, cli, "build", "--target", "binary"], { cwd: dir }).exitCode).toBe(0);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const proc = Bun.spawn([resolve(dir, "dist-binary/bloodjet-app")], {
    env: { ...process.env, PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/_bloodjet/health`)).status === 200) break;
      } catch {}
      await Bun.sleep(40);
    }
    const tZoe = await (await fetch(`http://127.0.0.1:${port}/`, { headers: { "x-user": "Zoe" } })).text();
    expect(tZoe).toContain("Hi:Zoe");
    expect(tZoe).toContain("B:3");
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
  }
}, 25000);

test("CLI DX: --target docker prints output path, image summary formats file count cleanly, and top-level SQLite warns during build", async () => {
  const dir = await makeSite({
    "site.tsx": [
      'import { Database } from "bun:sqlite";',
      'import type { Site } from "bloodjet";',
      'const db = new Database(import.meta.dir + "/opened-at-build.sqlite");',
      'db.run("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY)");',
      "export default {",
      '  meta: { title: "DX", description: "DX" },',
      '  pages: [{ path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>DX</h1><img src="./pic.svg" alt="p" width={20} height={20} /></main> }],',
      "} satisfies Site;",
    ].join("\n"),
    "pic.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>',
  });
  const logs: string[] = [];
  const warns: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  console.warn = (...a: unknown[]) => warns.push(a.map(String).join(" "));
  try {
    await publish(dir, { target: "docker" });
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  const out = logs.join("\n");
  expect(out).toContain("Deploy target docker -> .bloodjet/docker/Dockerfile");
  expect(out).toMatch(/Image files across all widths and formats: 1 file \(\d+ B\)/);
  expect(warns.some((w) => w.includes("opened-at-build.sqlite") && w.includes("lazily"))).toBe(true);
});
