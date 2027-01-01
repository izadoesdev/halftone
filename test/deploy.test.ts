import { afterEach, expect, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, statSync, readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { publish } from "../src/build/build";
import { runDeployTarget } from "../src/build/deploy";
import { auditSite } from "../src/check/check";
import { dev } from "../src/dev/server";
import { mapPool } from "../src/core/constants";
import { loadSite } from "../src/site/load";
import { createFunction, start } from "../src/server/serve";
import { rmSafe, skipIfNoUnixSignals } from "./_platform";
import { createVercelSimulator, rawHttpRequest } from "./security/helpers";

const temps: string[] = [];
async function makeSite(files: Record<string, string>) {
  const dir = resolve(import.meta.dir, ".deploy-" + Bun.randomUUIDv7());
  temps.push(dir);
  await mkdir(dir, { recursive: true });
  await Promise.all(Object.entries(files).map(([name, content]) => Bun.write(resolve(dir, name), content)));
  return dir;
}

/** Runs what a deploy target built, away from the site's sources. */
async function runDeployed(target: "static" | "server" | "docker" | "binary" | "vercel", dir: string) {
  const dist = resolve(dir, "dist");
  if (target === "static") {
    const get = async (path: string) => new Response(Bun.file(dist + path.replace(/\/$/, "/index.html")));
    return { get, async [Symbol.asyncDispose]() {} };
  }
  if (target === "server") {
    const server = await start(dir, 0);
    return { get: (path: string) => fetch(new URL(path, server.url)), [Symbol.asyncDispose]: () => server.stop(true) };
  }
  const image = await makeSite({});
  if (target === "vercel") {
    await cp(resolve(dir, ".vercel/output"), image, { recursive: true });
    const answer = await createVercelSimulator(image);
    const get = async (path: string) => answer(new Request(new URL(path, "http://127.0.0.1")));
    return { get, async [Symbol.asyncDispose]() {} };
  }
  const exe = process.platform === "win32" ? "app.exe" : "app";
  if (target === "binary") await cp(resolve(dir, "dist-binary", exe), resolve(image, exe));
  else {
    await cp(dist, resolve(image, "dist"), { recursive: true });
    for (const name of ["server.js", "_content"]) {
      await cp(resolve(dir, ".bloodjet/docker", name), resolve(image, name), { recursive: true });
    }
  }
  const server = Bun.spawn(target === "binary" ? [resolve(image, exe)] : [process.execPath, "server.js"], {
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
  return {
    image,
    get: (path: string) => fetch(new URL(path, base)),
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  };
}

afterEach(async () => {
  // A built server is alone in its process. Here it would lend its folder to the sites of the tests after it.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.builtSite")];
  while (temps.length) await rmSafe(temps.pop()!);
});

test.each(["docker", "binary"] as const)(
  "a store of a %s server is beside it, and marked with the name of the site",
  async (target) => {
    const dir = await makeSite({
      "package.json": `{ "name": "visits-of-shop" }`,
      "site.tsx": `import { sqliteAtomicStore } from "bloodjet/ratelimit";
    const store = sqliteAtomicStore("visits");
    const visit = async () => (await store.gcra([{ key: "all", limit: 9, windowMs: 60_000 }]))[0].remaining;
    export default { visitor: null, pages: [{ path: "/", body: <h1>Home</h1> }, { path: "/live/", render: async () => <main>left {await visit()}</main> }] };`,
    });
    await publish(dir, { target, json: true, ...(target === "binary" && { outfile: "dist-binary/app" }) });
    await using server = await runDeployed(target, dir);
    expect(await (await server.get("/live/")).text()).toContain("<main>left 8</main>");
    expect(await (await server.get("/live/")).text()).toContain("<main>left 7</main>");
    const data = resolve(server.image!, ".data");
    expect(readFileSync(resolve(data, "site"), "utf8")).toBe("visits-of-shop\n");
    expect(existsSync(resolve(data, "limits/visits.sqlite"))).toBe(true);
  },
);

test("static target rejects middleware, rules, live, API, and personal() routes", async () => {
  const dir = await makeSite({
    "api/x.ts": `export const GET = () => Response.json({ ok: true });`,
    "site.tsx": `import { unauthorized, type Site } from "bloodjet";
    export default {
      basePath: "/app",
      middleware: { match: ["/secret"], handle: (req, _c, next) => (req.headers.get("x-ok") === "1" ? next() : unauthorized) },
      visitor: null, pages: [
        { path: "/", body: <main><h1>Home</h1></main> },
        { path: "/secret/", body: <main><h1>Secret</h1></main> },
        { path: "/live/", body: <main>fallback</main>, render: () => <main><h1>Live</h1></main> },
        { path: "/401", body: <main><h1>401</h1></main> },
      ],
    } satisfies Site;`,
  });

  await expect(publish(dir, { target: "static", json: true })).rejects.toThrow(/Site\.middleware/);

  await Bun.write(
    resolve(dir, "site.tsx"),
    `import type { Site } from "bloodjet";
    export default {
      visitor: null, pages: [
        { path: "/", body: <main><h1>Home</h1></main> },
        { path: "/live/", body: <main>fallback</main>, render: () => <main><h1>Live</h1></main> },
      ],
    } satisfies Site;`,
  );
  await expect(publish(dir, { target: "static", json: true })).rejects.toThrow(
    /live pages \(\/live\/\), api\/ routes \(\/api\/x\)/,
  );

  // Rules (redirects, rewrites, headers) are also build errors on --target static
  await Bun.write(
    resolve(dir, "site.tsx"),
    `import type { Site } from "bloodjet";
    export default {
      redirects: [{ from: "/old", to: "/", status: 301 }],
      pages: [{ path: "/", body: <main><h1>Home</h1></main> }],
    } satisfies Site;`,
  );
  await expect(publish(dir, { target: "static", json: true })).rejects.toThrow(/Site\.redirects/);

  const { site, config } = await loadSite(dir);
  const distDir = resolve(dir, config.distDir);
  await Bun.write(
    resolve(distDir, ".bloodjet"),
    JSON.stringify({
      routes: { "/index.html": { urls: [], clients: [], personal: true } },
      assets: {},
      publicFiles: ["/index.html"],
    }),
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
  ).rejects.toThrow(/personal\(\) pages \(\/\)/);

  await expect(runDeployTarget({ root: dir, distDir, site, config, target: "nope", quiet: true })).rejects.toThrow(
    /Unknown deploy target/,
  );
});

const SECRET_PAGE = `{ path: "/admin/", body: <main>FOR-ADMINS</main> }`;
/** Cards on all kinds of pages. Of these, only the one of /live/ has to be drawn on request. */
const siteWithCards = (livePage = "") => `export default {
  origin: "https://example.com",
  og: { render: () => <div>Card</div>, width: 100, height: 60 },
  middleware: { match: "/staff", handle: (_request, _context, next) => next() },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <main>New</main> },
    ${livePage}
    { path: "/own/", og: false, meta: { openGraph: { images: ["/own.png"] } }, render: () => <main>Own</main> },
    { path: "/staff/", render: () => <main>Staff</main> },
    { path: "/hidden/", meta: { robots: "noindex" }, render: () => <main>Hidden</main> },
    ${SECRET_PAGE},
  ],
};`;
const CARD_ON_REQUEST = `{ path: "/live/", render: () => <main>Live</main> },`;

const REFUSED: [target: string, reason: RegExp, files: Record<string, string>][] = [
  [
    "static",
    /Site\.middleware/,
    {
      "site.tsx": `import { unauthorized } from "bloodjet";
      export default {
        middleware: { match: ["/admin"], handle: () => unauthorized },
        pages: [{ path: "/", body: <main>New</main> }, ${SECRET_PAGE}],
      };`,
    },
  ],
  [
    "vercel",
    /page\.md" renders per request/,
    {
      "site.tsx": `export default { visitor: null, pages: [{ path: "/", body: <main>New</main> }, ${SECRET_PAGE}] };`,
      "routes/news/[id]/page.md": "---\ntitle: News\n---\n# News",
    },
  ],
  ...["docker", "binary", "vercel"].map((target): (typeof REFUSED)[number] => [
    target,
    /can't draw a card .+\(\/live\/\)/,
    { "site.tsx": siteWithCards(CARD_ON_REQUEST) },
  ]),
  [
    "vercel",
    /can't serve Site\.realtime/,
    {
      "site.tsx": `import { createRealtime } from "bloodjet/realtime";
      const realtime = createRealtime();
      realtime.channel("news", { public: true });
      export default { visitor: null, realtime, pages: [{ path: "/", body: <main>New</main> }, ${SECRET_PAGE}] };`,
    },
  ],
  [
    "docker",
    /points outside the project root/,
    {
      "site.tsx": `export default { visitor: null, pages: [{ path: "/", body: <main>New</main> }, ${SECRET_PAGE}] };`,
      "package.json": `{ "dependencies": { "outside": "file:../../outside" } }`,
    },
  ],
];

test.each(REFUSED)("a site that --target %s can't run leaves dist/ as it was", async (target, reason, files) => {
  const readDist = async (dir: string) => {
    const names = [...new Bun.Glob("**/*").scanSync({ cwd: resolve(dir, "dist"), dot: true })].sort();
    return Promise.all(names.map(async (name) => [name, await Bun.file(resolve(dir, "dist", name)).text()]));
  };
  const dir = await makeSite({ "site.tsx": `export default { pages: [{ path: "/", body: <main>Old</main> }] };` });
  await publish(dir, { json: true });
  const old = await readDist(dir);
  expect(old.length).toBeGreaterThan(1);
  await Promise.all(Object.entries(files).map(([name, content]) => Bun.write(resolve(dir, name), content)));
  await expect(publish(dir, { target, json: true })).rejects.toThrow(reason);
  expect(await readDist(dir)).toEqual(old);

  const first = await makeSite(files);
  await expect(publish(first, { target, json: true })).rejects.toThrow(reason);
  expect(existsSync(resolve(first, "dist"))).toBe(false);
});

test("a card that is drawn in the build is no reason to refuse a target, and check says which one is", async () => {
  const dir = await makeSite({ "site.tsx": siteWithCards() });
  await publish(dir, { target: "vercel", json: true });
  expect(await Bun.file(resolve(dir, "dist/index.html")).text()).toContain('property="og:image"');
  expect((await auditSite(dir)).hints).toBeUndefined();

  const live = await makeSite({ "site.tsx": siteWithCards(CARD_ON_REQUEST) });
  await publish(live, { json: true });
  expect((await auditSite(live)).hints).toEqual([expect.stringMatching(/\(\/live\/\).+--target docker/)]);
});

const PROTECTION = [
  "X-Content-Type-Options",
  "X-Frame-Options",
  "Referrer-Policy",
  "Cache-Control",
  "Content-Security-Policy",
  "X-Robots-Tag",
  "X-Bloodjet-Page",
];

/** The path with each letter of its end written as %XX, with small and with capital hex digits, and with all of them. */
function escapedEndings(path: string): string[] {
  const signs = path.match(/%..|./g)!;
  const escapes = signs.map((sign) => (/^[\w.~-]$/.test(sign) ? `%${sign.charCodeAt(0).toString(16)}` : sign));
  const from = Math.max(1, signs.length - 6);
  const one = signs
    .keys()
    .drop(from)
    .map((at) => signs.with(at, escapes[at]!).join(""));
  const some = [...one, [...signs.slice(0, from), ...escapes.slice(from)].join("")].filter(
    (address) => address !== path,
  );
  return some.flatMap((address) => [address, address.replace(/%../g, (escape) => escape.toUpperCase())]);
}

/** What Vercel's file system answers for one file. */
function addressesOf(file: string): string[] {
  const folder = file.endsWith("/index.html") ? file.slice(0, -"index.html".length) : undefined;
  const plain = [file, ...(folder ? [folder, folder.slice(0, -1) || "/"] : [])].map(encodeURI);
  return plain.flatMap((path) => [
    path,
    `/${path}`,
    path.replace(/[a-z]/, (letter) => `%${letter.charCodeAt(0).toString(16)}`),
    path.replace(/[a-z](?=\/?$)/i, (letter) => `%${letter.charCodeAt(0).toString(16)}`),
    path.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()),
    ...escapedEndings(path),
    `${path}/`,
    `${path}%2F`,
    `${path}%2f`,
    `${path}/%5C`,
    `${path}%5c`,
  ]);
}

test.each([
  ["", true],
  ["", false],
  ["/app", true],
  ["/app", false],
])(
  "Vercel protects every address of every file like the Bun server (basePath %p, trailingSlash %p)",
  async (basePath, trailingSlash) => {
    const page = (path: string) =>
      `{ path: "${trailingSlash || path === "/" ? path : path.slice(0, -1)}", meta: { title: "Page" }, body: <main>{"${path}"}</main> }`;
    const dir = await makeSite({
      "public/upload/index.html": "<p>From somebody else</p>",
      "public/plain.html": "<p>From somebody else</p>",
      "public/icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>`,
      "public/LOUD.SVG": `<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>`,
      "public/paper.pdf": "%PDF-1.4",
      "public/notes.txt": "Notes",
      "public/table.csv": "Shares its ending with a page",
      "site.tsx": `export default {
      basePath: "${basePath}",
      trailingSlash: ${trailingSlash},
      preview: false,
      pages: [${["/", "/about/", "/a/b/", "/عن/", "/v1.csv/", "/logo.svg/", "/c d/", "/v1.2/{x}y/"].map(page)}, { path: "/404", body: <main>None</main> }],
    };`,
    });
    await publish(dir, { target: "vercel", json: true });
    const output = resolve(dir, ".vercel/output");
    const vercel = await createVercelSimulator(output);
    await using server = await start(dir, 0);
    const files = [...new Bun.Glob("**/*").scanSync({ cwd: resolve(output, "static"), dot: true })];
    expect(files.length).toBeGreaterThan(10);
    let compared = 0;
    for (const file of files) {
      const isFromPublic = /(?:upload\/index|plain)\.html$/.test(file);
      for (const address of new Set(addressesOf(`/${file}`))) {
        const url = server.url.origin + address;
        const isPlainlyWritten = !/\/\/|%[2-7]|%[a-f]|\.html\/$/.test(address.replace(/%7B|%7D/g, ""));
        const answer = await vercel(new Request(url));
        const own = await fetch(url, { redirect: "manual" });
        expect(answer.ok || file.endsWith("404.html"), address).toBe(true);
        expect(answer.headers.get("X-Content-Type-Options"), address).toBe("nosniff");
        if (file.endsWith(".html")) {
          expect(answer.headers.get("X-Frame-Options"), address).toBe("SAMEORIGIN");
          expect(answer.headers.get("Referrer-Policy"), address).toBe("strict-origin-when-cross-origin");
        }
        if (file.endsWith(".html")) {
          if (isPlainlyWritten) expect(answer.headers.has("Content-Security-Policy"), address).toBe(false);
        } else if (/\.svg$/i.test(file))
          expect(answer.headers.get("Content-Security-Policy"), address).toContain("sandbox");
        if (isFromPublic) expect(answer.headers.has("X-Bloodjet-Page"), address).toBe(false);
        if (own.status !== 200 || !isPlainlyWritten) continue;
        compared++;
        // A page shares the ending of these files, so they get what protects a page as well.
        const mayHaveMore = /(?:csv|svg)$/i.test(file);
        for (const name of PROTECTION) {
          const expected = own.headers.get(name);
          if (expected || !mayHaveMore) expect(answer.headers.get(name), `${address} ${name}`).toBe(expected);
        }
      }
    }
    expect(compared).toBeGreaterThan(10);
    if (basePath) {
      const outside = await vercel(new Request(`${server.url.origin}/outside/`));
      expect(outside.status).toBe(404);
      expect(outside.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await outside.text()).not.toContain("None");
    }
    const requests = [
      { path: "/missing/", headers: { Accept: "text/html" } },
      { path: "/missing.pdf", headers: { Accept: "text/html" } },
      { path: "/missing.svg", headers: { Accept: "text/html" } },
      { path: "/about/", method: "POST" },
    ];
    for (const { path, ...init } of requests) {
      const url = server.url.origin + basePath + path;
      const own = await fetch(url, init);
      const answer = await vercel(new Request(url, init));
      expect(answer.status, path).toBe(own.status);
      for (const name of ["Cache-Control", "Allow", ...(init.method ? [] : PROTECTION)]) {
        expect(answer.headers.get(name), `${path} ${name}`).toBe(own.headers.get(name));
      }
    }
  },
);

/**
 * What Cloudflare does with a _headers file (constructHeaders and the asset servers in cloudflare/workers-sdk). It reads
 * 100 rules, and "! Name" removes what an earlier rule set. Pages uses the last rule for a path in the place of the first.
 * Workers joins them and sorts all by path. A rule has one "*" at most and ":name" for the rest of a segment, and is
 * compared with the address as it was sent.
 */
function headersFor(file: string, path: string, host: "Pages" | "Workers" = "Pages"): Headers {
  const rules = new Map<string, { set: [string, string][]; unset: string[] }>();
  let rule = { set: [] as [string, string][], unset: [] as string[] };
  let count = 0;
  for (const line of file.split("\n").map((text) => text.trim())) {
    if (line.startsWith("/")) {
      if (++count > 100) break;
      const before = host === "Workers" ? rules.get(line) : undefined;
      rule = before ?? { set: [], unset: [] };
      rules.set(line, rule);
    } else if (line.startsWith("! ")) rule.unset.push(line.slice(2).trim());
    else if (line && !line.startsWith("#"))
      rule.set.push([line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]);
  }
  const headers = new Headers();
  const ordered = [...rules];
  if (host === "Workers") ordered.sort(([left], [right]) => (left < right ? -1 : 1));
  for (const [pattern, { set, unset }] of ordered) {
    const parts = pattern
      .split("*")
      .map((part) => part.replace(/[.?+()[\]|^$\\]/g, "\\$&").replace(/:[a-z]\w*/gi, "[^/]+"));
    if (parts.length > 2 || !new RegExp(`^${parts.join(".*")}$`).test(path)) continue;
    for (const name of unset) headers.delete(name);
    for (const [name, value] of set) headers.append(name, value);
  }
  return headers;
}

/** What Netlify does (headers-parser and headersForPath in its CLI): all rules count, the last value wins, "!" is unknown.
 * Its servers compare the decoded address: docs.netlify.com sends /%5Fastro/x.css the headers of its rule for /_astro/. */
function netlifyHeadersFor(file: string, path: string): Headers {
  const headers = new Headers();
  let matches = false;
  for (const line of file.split("\n").map((text) => text.trim())) {
    if (line.startsWith("/")) {
      matches = new RegExp(`^${line.replaceAll("*", ".*").replace(/\/$/, "")}/?$`, "iu").test(decodeURI(path));
    } else if (matches && line.includes(":")) {
      headers.set(line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim());
    }
  }
  return headers;
}

test("a static host that reads _headers protects files like the Bun server, and the author's own rules win", async () => {
  const files = {
    "public/plain.html": "<p>From somebody else</p>",
    "public/icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>`,
    "site.tsx": `export default {
      preview: false, navigation: true,
      pages: [{ path: "/", body: <main>Home</main> }, { path: "/about/", body: <main>About</main> }, { path: "/404", body: "None" }],
    };`,
  };
  const dir = await makeSite(files);
  await publish(dir, { target: "static", json: true });
  const rules = await Bun.file(resolve(dir, "dist/_headers")).text();
  await using server = await start(dir, 0);
  const addresses = ["/", "/about/", "/plain.html", "/icon.svg", "/about.md", "/llms.txt"];
  const escaped = ["/icon.svg", "/about.md"].flatMap(escapedEndings);
  const script = [...new Bun.Glob("_bloodjet/*.js").scanSync({ cwd: resolve(dir, "dist") })][0]!;
  for (const address of [...addresses, ...escaped, `/${script}`]) {
    const own = await fetch(server.url.origin + address);
    expect(own.status, address).toBe(200);
    for (const name of PROTECTION) {
      const expected = own.headers.get(name);
      // The host's own cache time for a page is the same as no-cache. The mark is only for a server.
      if (!expected || name === "X-Bloodjet-Page" || expected === "no-cache") continue;
      // Two rules can set the same policy, which the host then joins.
      const values = new Set(headersFor(rules, address).get(name)?.split(", "));
      expect([...values].join(", "), `${address} ${name}`).toBe(expected);
      expect(netlifyHeadersFor(rules, address).get(name), `${address} ${name} on Netlify`).toBe(expected);
    }
  }
  for (const address of ["/about.md", "/llms.txt"]) {
    for (const headers of [headersFor(rules, address), netlifyHeadersFor(rules, address)]) {
      expect(headers.get("Content-Type"), address).toMatch(/^text\/(?:markdown|plain); ?charset=utf-8$/);
    }
  }
  expect(headersFor(rules, "/about/").has("Content-Type")).toBe(false);
  expect(headersFor(rules, "/missing/").get("X-Frame-Options")).toBe("SAMEORIGIN");
  expect(headersFor(rules, "/about/").has("Cache-Control")).toBe(false);

  const buildWith = async (theirs: string) => {
    await Bun.write(resolve(dir, "public/_headers"), theirs);
    const cli = resolve(import.meta.dir, "../src/cli.ts");
    const build = Bun.spawnSync([process.execPath, cli, "build", "--target", "static"], { cwd: dir });
    const file = await Bun.file(resolve(dir, "dist/_headers")).text();
    return {
      said: build.stdout.toString(),
      on: (path: string) => headersFor(file, path),
      onWorkers: (path: string) => headersFor(file, path, "Workers"),
      onNetlify: (path: string) => netlifyHeadersFor(file, path),
    };
  };

  // The same from code, for a dist/ that a build for a server made, and once more for its own result.
  const { site, config } = await loadSite(dir);
  await publish(dir, { json: true });
  for (let run = 0; run < 2; run++) {
    await runDeployTarget({ root: dir, distDir: resolve(dir, "dist"), site, config, target: "static", quiet: true });
    expect(await Bun.file(resolve(dir, "dist/_headers")).text()).toBe(rules);
  }

  const ownValue = await buildWith("/*\n  x-frame-options: DENY\n  X-Own: https://own.example/a");
  for (const page of [ownValue.on("/about/"), ownValue.onNetlify("/about/")]) {
    expect(page.get("X-Frame-Options")).toBe("DENY");
    expect(page.get("X-Own")).toBe("https://own.example/a");
    expect(page.get("X-Content-Type-Options")).toBe("nosniff");
  }
  expect(ownValue.said).toContain("X-Frame-Options");

  const oneEmbed = "/about/\n  ! X-Frame-Options";
  const ownForAll = "/*\n  X-Own: 1";
  for (const theirs of [oneEmbed, `${oneEmbed}\n${ownForAll}`, `${ownForAll}\n${oneEmbed}`]) {
    const built = await buildWith(theirs);
    for (const on of [built.on, built.onWorkers]) {
      expect(on("/about/").has("X-Frame-Options"), theirs).toBe(false);
      expect(on("/about/").get("X-Content-Type-Options"), theirs).toBe("nosniff");
      expect(on("/").get("X-Frame-Options"), theirs).toBe("SAMEORIGIN");
    }
    expect(built.onNetlify("/about/").get("X-Frame-Options"), theirs).toBe("SAMEORIGIN");
  }
  const oneValue = "/about/\n  X-Frame-Options: DENY";
  for (const theirs of [oneValue, `${oneValue}\n${ownForAll}`, `${ownForAll}\n${oneValue}`]) {
    const built = await buildWith(theirs);
    for (const on of [built.on, built.onWorkers, built.onNetlify]) {
      expect(on("/about/").get("X-Frame-Options"), theirs).toBe("DENY");
      expect(on("/about/").get("X-Content-Type-Options"), theirs).toBe("nosniff");
      expect(on("/about/").get("X-Own"), theirs).toBe(theirs === oneValue ? null : "1");
      expect(on("/").get("X-Frame-Options"), theirs).toBe("SAMEORIGIN");
    }
    expect(built.said, theirs).not.toContain("X-Frame-Options");
  }
  // Workers runs the rule for "/" before the one for every page, so both values arrive and a browser refuses the frame.
  const onlyHome = await buildWith("/\n  X-Frame-Options: ALLOWALL");
  for (const on of [onlyHome.on, onlyHome.onNetlify]) expect(on("/").get("X-Frame-Options")).toBe("ALLOWALL");
  expect(onlyHome.onWorkers("/").get("X-Frame-Options")).toBe("ALLOWALL, SAMEORIGIN");
  expect(onlyHome.on("/about/").get("X-Frame-Options")).toBe("SAMEORIGIN");
  expect(onlyHome.said).toContain("X-Frame-Options under / ");
  // Where two rules of the author meet, Cloudflare joins their values as it does without a build.
  const meeting = "/about*\n  X-Frame-Options: ALLOWALL\n/about/*\n  X-Frame-Options: DENY";
  const twoValues = await buildWith(meeting);
  for (const on of [twoValues.on, twoValues.onWorkers]) {
    expect(on("/about/").get("X-Frame-Options")).toBe("ALLOWALL, DENY");
    expect(on("/about.md").get("X-Frame-Options")).toBe("ALLOWALL");
  }
  expect(twoValues.said).toContain("X-Frame-Options under /about/* ");
  const ownPolicy = await buildWith("/icon.svg\n  Content-Security-Policy: default-src 'none'\n/*.svg\n  X-Own: 1");
  for (const on of [ownPolicy.on, ownPolicy.onWorkers, ownPolicy.onNetlify]) {
    expect(on("/icon.svg").get("Content-Security-Policy")).toBe("default-src 'none'");
    expect(on("/other.svg").get("Content-Security-Policy")).toContain("sandbox");
    expect(on("/other.svg").get("X-Own")).toBe("1");
  }

  const oneIcon = await buildWith("/icon.svg\n  ! Content-Security-Policy\n/*.svg\n  X-Own: 1");
  for (const on of [oneIcon.on, oneIcon.onWorkers]) {
    expect(on("/icon.svg").has("Content-Security-Policy")).toBe(false);
    expect(on("/other.svg").get("Content-Security-Policy")).toContain("sandbox");
  }

  const allEmbed = await buildWith("/about/\n  X-Own: 1\n/*\n  ! X-Frame-Options");
  for (const on of [allEmbed.on, allEmbed.onWorkers]) {
    expect(on("/").has("X-Frame-Options")).toBe(false);
    expect(on("/").get("X-Content-Type-Options")).toBe("nosniff");
  }
  expect(allEmbed.onNetlify("/").get("X-Frame-Options")).toBe("SAMEORIGIN");
  expect(allEmbed.on("/about/").get("X-Own")).toBe("1");
  expect(allEmbed.said).toContain("X-Frame-Options");

  const tooMany = await buildWith(Array.from({ length: 99 }, (_, i) => `/old-${i}/\n  X-Old: ${i}`).join("\n"));
  expect(tooMany.on("/old-80/").get("X-Old")).toBe("80");
  expect(tooMany.on("/").get("X-Frame-Options")).toBe("SAMEORIGIN");
  const firstIgnored = tooMany.said.match(/from (\/old-\d+\/) on/)![1]!;
  expect(tooMany.on(firstIgnored).has("X-Old")).toBe(false);
  expect(tooMany.on(firstIgnored.replace(/\d+/, (n) => `${Number(n) - 1}`)).has("X-Old")).toBe(true);

  // A build for a server has no use for the file.
  await rm(resolve(dir, "public/_headers"));
  await publish(dir, { json: true });
  expect(existsSync(resolve(dir, "dist/_headers"))).toBe(false);
});

test("vercel config.json routing serves live/shared/action/protected via function and static via filesystem", async () => {
  const dir = await makeSite({
    ".env": "DB_PASSWORD=ENVSECRET123\n",
    "api/info.ts": `export const GET = (req: Request) => Response.json({ path: new URL(req.url).pathname });`,
    "isle.tsx": `"use client";
    import { useState } from "preact/hooks";
    function I({ n }: { n: number }) { const [a, s] = useState(n); return <button onClick={() => s(a + 1)}>{a}</button>; }
    export default I;`,
    "site.tsx": `import { Defer, redirect, unauthorized, type Site } from "bloodjet";
    import Isle from "./isle";
    let sharedHits = 0;
    export default {
      basePath: "/app",
      redirects: [{ from: "/old/", to: "/about/", status: 301 }],
      headers: [{ match: "/about/", set: { "X-Site": "ok" } }],
      middleware: { match: ["/secret"], handle: (req, _c, next) => (req.headers.get("authorization") === "Bearer ok" ? next() : unauthorized) },
      visitor: null, pages: [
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
  // Any site with middleware, rules, or live/endpoint routes sends EVERY request to the single function (zero static files, zero translated rules).
  expect(existsSync(resolve(out, "static"))).toBe(false);
  const cfg = await Bun.file(resolve(out, "config.json")).json();
  expect(cfg).toEqual({ version: 3, routes: [{ src: "/(.*)", dest: "/index" }] });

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

/** Builds with the command, as its output is what people and agents read. */
async function buildWarnings(dir: string, ...options: string[]): Promise<string[] | undefined> {
  const cli = join(import.meta.dir, "../src/cli.ts");
  const build = Bun.spawn([process.execPath, cli, "build", dir, "--json", "--target", ...options], { stdout: "pipe" });
  return (await new Response(build.stdout).json()).deploy.warnings;
}

test("a build names the files that could draw a picture on request, and the built server says that it can't", async () => {
  const dir = await makeSite({
    "api/card.ts": `import { renderOg } from "bloodjet/og"; import { Card } from "../card";
    export const GET = () => renderOg(Card()).then(() => new Response("drawn"), (error) => new Response(error.message));`,
    "card.tsx": `import type { OgRenderer } from "bloodjet/og";
    const draw: OgRenderer = () => <div>Hi</div>; export const Card = () => draw({} as any);`,
    "site.tsx": `export default { pages: [{ path: "/", body: <h1>Hi</h1> }] };`,
  });
  for (const [target, ...options] of [["docker"], ["vercel"], ["binary", "--outfile", join(dir, "dist-binary/app")]])
    expect(await buildWarnings(dir, target!, ...options), target).toEqual([
      expect.stringContaining("These files import bloodjet/og: api/card.ts. If one of them draws a picture while"),
    ]);
  await using server = await runDeployed("binary", dir);
  expect(await (await server.get("/api/card")).text()).toContain('or run the site with "bloodjet start"');
}, 60_000);

test("a build for Vercel names each store on the disk, which its functions can't write to", async () => {
  const warningsOf = async (store: string) => {
    const dir = await makeSite({
      "package.json": '{ "name": "shop" }',
      "site.tsx": `import { createSession } from "bloodjet/session";
      const sessions = createSession({ store: ${store} });
      export default { visitor: sessions, pages: [{ path: "/", render: () => <h1>Hi</h1> }] };`,
    });
    return buildWarnings(dir, "vercel");
  };
  expect(await warningsOf('"main"')).toEqual([expect.stringContaining("(.data/sessions/main)")]);
  expect(await warningsOf('":memory:"')).toBeUndefined();
});

test("vercel pure static site ships static files; any redirect/header rule routes everything to /index function", async () => {
  // 1. Pure static site (zero rules, zero runtime routes) -> static files only, no function
  const pureDir = await makeSite({
    "site.tsx": `import type { Site } from "bloodjet";
    export default {
      trailingSlash: false,
      pages: [
        { path: "/", body: <main><h1>Root</h1></main> },
        { path: "/about/", body: <main><h1>NoSlash</h1></main> },
        { path: "/404", body: <main><h1>Missing</h1></main> },
      ],
    } satisfies Site;`,
    "public/dot.png": "dot",
  });
  await publish(pureDir, { target: "vercel", json: true });
  const pureOut = resolve(pureDir, ".vercel/output");
  expect(existsSync(resolve(pureOut, "functions"))).toBe(false);

  const pureCfg = (await Bun.file(resolve(pureOut, "config.json")).json()) as {
    version: number;
    routes: Array<{ status?: number; headers?: Record<string, string> }>;
  };
  const redirectRoutes = pureCfg.routes.filter(
    (r) =>
      (r.status !== undefined && r.status >= 300 && r.status < 400) ||
      Object.keys(r.headers ?? {}).some((h) => h.toLowerCase() === "location"),
  );
  expect(redirectRoutes).toEqual([]);

  const pureSim = await createVercelSimulator(pureOut);
  const rAboutPure = await pureSim(new Request("http://127.0.0.1/about"));
  expect(rAboutPure.status).toBe(200);
  expect(await rAboutPure.text()).toContain("NoSlash");
  expect(rAboutPure.headers.get("x-content-type-options")).toBe("nosniff");
  expect(rAboutPure.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  expect(rAboutPure.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  for (const path of ["/about", "/dot.png"]) {
    const refused = await pureSim(new Request(`http://127.0.0.1${path}`, { method: "POST" }));
    expect(refused.status, path).toBe(405);
    expect(refused.headers.get("content-type"), path).toBeNull();
    expect(refused.headers.get("cache-control"), path).toBe("private, no-store");
    expect(refused.headers.get("x-frame-options"), path).toBe(path === "/about" ? "SAMEORIGIN" : null);
  }
  const r404 = await pureSim(new Request("http://127.0.0.1/missing", { headers: { Accept: "text/html" } }));
  expect(r404.status).toBe(404);
  expect(await r404.text()).toContain("Missing");

  // 2. Site with redirects/headers -> single /index function, zero translated regexes
  const ruleDir = await makeSite({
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
  await publish(ruleDir, { target: "vercel", json: true });
  const ruleOut = resolve(ruleDir, ".vercel/output");
  expect(existsSync(resolve(ruleOut, "functions/index.func/index.js"))).toBe(true);
  expect(existsSync(resolve(ruleOut, "static"))).toBe(false);
  expect(await Bun.file(resolve(ruleOut, "config.json")).json()).toEqual({
    version: 3,
    routes: [{ src: "/(.*)", dest: "/index" }],
  });

  const ruleSim = await createVercelSimulator(ruleOut);
  const rGo = await ruleSim(new Request("http://127.0.0.1/go"));
  expect(rGo.status).toBe(301);
  expect(rGo.headers.get("location")).toBe("/about");
  const rAbout = await ruleSim(new Request("http://127.0.0.1/about"));
  expect(rAbout.status).toBe(200);
  expect(rAbout.headers.get("x-static")).toBe("1");
  expect(await rAbout.text()).toContain("NoSlash");
});

test("Vercel hears of all work that goes on after an answer", async () => {
  const dir = await makeSite({
    "site.tsx": `import { Defer } from "bloodjet"; import { after, cached } from "bloodjet/server";
    const { done, isOpen } = globalThis.__background;
    const work = async (name) => { await isOpen(); await Bun.sleep(1); done.push(name); };
    const Late = () => { after(() => work("late part")); return <b>Late</b>; };
    const refreshed = (name, again) => {
      let loads = 0;
      const load = async () => { if (loads++) await again(); return loads; };
      return cached(name, load, { ttl: 0.001, swr: 60 });
    };
    const values = {
      slow: refreshed("slow", () => work("refresh")),
      after: refreshed("after", async () => after(() => work("after of a refresh"))),
      broken: refreshed("broken", async () => { throw new Error("broken"); }),
    };
    const page = (path, render) => ({ path, meta: { title: "Page" }, render });
    export default {
      visitor: null,
      observability: { onError: () => work("error report") },
      pages: [
        page("/", () => { after(() => work("page")); return <p>Home</p>; }),
        page("/late/", () => <Defer fallback="Wait">{() => <Late />}</Defer>),
        page("/broken/", () => { throw new Error("broken"); }),
        ...Object.entries(values).map(([name, load]) => page("/" + name + "-value/", async () => <p>{await load()}</p>)),
      ],
    };`,
  });
  let open = Promise.withResolvers<void>();
  const done: string[] = [];
  const context = new AsyncLocalStorage<{ waitUntil(work: Promise<unknown>): void }>();
  const host = globalThis as Record<PropertyKey, unknown>;
  const key = Symbol.for("@vercel/request-context");
  host.__background = { done, isOpen: () => open.promise };
  host[key] = { get: () => context.getStore() };
  await publish(dir, { target: "vercel", json: true });
  const logged = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const vercel = await createVercelSimulator(resolve(dir, ".vercel/output"));
    const visit = async (path: string) => {
      open = Promise.withResolvers();
      done.length = 0;
      const goesOn: Promise<unknown>[] = [];
      const waitUntil = (work: Promise<unknown>) => void goesOn.push(work);
      const answer = await context.run({ waitUntil }, () => vercel(new Request(`http://127.0.0.1${path}`)));
      await answer.text();
      expect(done).toEqual([]);
      open.resolve();
      // As Vercel does: what is still going on can name more.
      for (const work of goesOn) await work;
      return [...done];
    };
    expect(await visit("/")).toEqual(["page"]);
    expect(await visit("/late/")).toEqual(["late part"]);
    expect(await visit("/broken/")).toEqual(["error report"]);
    for (const [path, name] of [
      ["/slow-value/", "refresh"],
      ["/after-value/", "after of a refresh"],
      ["/broken-value/", "error report"],
    ] as const) {
      expect(await visit(path)).toEqual([]);
      await Bun.sleep(5);
      expect(await visit(path)).toEqual([name]);
    }
  } finally {
    delete host.__background;
    delete host[key];
    logged.mockRestore();
  }
});

test("a Vercel function whose first start fails answers with an error page and starts again for the next visit", async () => {
  const dir = await makeSite({
    "site.tsx": `export default { visitor: null, csp: true };`,
    "routes/page.tsx": `export const meta = { title: "Home" }; export default () => <main>Home</main>;`,
    "routes/broken/page.tsx": `export const live = true; export default () => { throw new Error("broken"); };`,
    "routes/[slug]/page.tsx": `export const meta = { title: "Post" };
    export const staticParams = () => {
      if (process.env.BJ_TEST_CMS_AWAY) throw new Error("the CMS at cms.internal is away");
      return [{ slug: "one" }];
    };
    export default ({ params }) => <main>Post {params.slug}</main>;`,
    "api/info.ts": `export const GET = () => Response.json({ ok: true });`,
  });
  await publish(dir, { target: "vercel", json: true });
  const vercel = await createVercelSimulator(resolve(dir, ".vercel/output"));
  const logged = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    process.env.BJ_TEST_CMS_AWAY = "1";
    const visit = (path = "/api/info") =>
      vercel(new Request(`http://127.0.0.1${path}`, { headers: { Accept: "text/html" } }));
    const whileAway = await Promise.all([visit(), visit()]);
    delete process.env.BJ_TEST_CMS_AWAY;
    const answer = await visit();
    const broken = await visit("/broken/");
    expect(broken.headers.get("Content-Security-Policy")).toContain("style-src");
    const body = await broken.text();
    for (const failed of whileAway) {
      expect(failed.status).toBe(500);
      expect(failed.headers.toJSON()).toEqual(broken.headers.toJSON());
      expect(await failed.text()).toBe(body);
    }
    const nowhere = createFunction({ root: resolve(dir, "gone") });
    const lost = await nowhere(new Request("http://127.0.0.1/", { headers: { Accept: "text/html" } }));
    expect([lost.status, lost.headers.get("Cache-Control")]).toEqual([500, "private, no-store"]);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true });
  } finally {
    delete process.env.BJ_TEST_CMS_AWAY;
    logged.mockRestore();
  }
});

test("docker target emits Dockerfile.dockerignore, slim runner (dist + server.js), and live overrides fallback", async () => {
  const dir = await makeSite({
    ".env": "DB_PASSWORD=ENVSECRET123\n",
    "isle.tsx": `"use client";
    import { useState } from "preact/hooks";
    function I({ n }: { n: number }) { const [a, s] = useState(n); return <button onClick={() => s(a + 1)}>{a}</button>; }
    export default I;`,
    "site.tsx": `import { unauthorized, type Site } from "bloodjet";
    import Isle from "./isle";
    export default {
      basePath: "/app",
      middleware(req, _c, next) { return req.headers.get("x-ok") === "1" ? next() : unauthorized; },
      visitor: null, pages: [
        { path: "/", body: <main><h1>Home</h1><Isle n={1} /></main> },
        { path: "/live/", body: <Isle n={0} />, render: () => <main title={process.env.DB_PASSWORD}><Isle n={7} /></main> },
        { path: "/401", body: <main><h1>401</h1></main> },
      ],
    } satisfies Site;`,
  });
  // Its own process, because Bun reads .env from the folder it starts in.
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const build = Bun.spawnSync([process.execPath, cli, "build", ".", "--target", "docker"], { cwd: dir });
  expect(build.exitCode, build.stderr.toString()).toBe(0);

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
  expect(serverJs).toContain("DB_PASSWORD");

  using server = await start(dir, 0);
  expect((await fetch(new URL("/app/", server.url))).status).toBe(401);
  const live = await fetch(new URL("/app/live/", server.url), { headers: { "x-ok": "1" } });
  const liveText = await live.text();
  expect(live.status).toBe(200);
  expect(liveText).toContain(">7<");
  expect(liveText).not.toContain(">0<");
  // /_bloodjet/health is outside the site — answers 200 straight after admit(), before middleware.
  const health = await fetch(new URL("/app/_bloodjet/health", server.url));
  expect(health.status).toBe(200);
  expect(await health.text()).toBe("ok");
});

test("no server downloads a package that nobody installed, or outlives its process", async () => {
  // Not under test/: Bun downloads nothing for a file with a node_modules folder above it.
  const dir = await mkdtemp(join(tmpdir(), "bloodjet-missing-"));
  temps.push(dir);
  const site = resolve(dir, "site");
  const image = resolve(dir, "image");
  await Bun.write(resolve(site, "site.tsx"), `export default { pages: [{ path: "/", body: "Home" }] };`);
  await Bun.write(
    resolve(site, "api/missing.ts"),
    `const name = ["bj", "missing", "package"].join("-");
    export const GET = () => import(name).catch((error) => new Response(process.pid + " " + error.message));`,
  );
  for (const target of ["docker", "vercel", "binary"]) await publish(site, { target, json: true });
  await cp(resolve(site, "dist"), resolve(image, "dist"), { recursive: true });
  await cp(resolve(site, ".bloodjet/docker/server.js"), resolve(image, "server.js"));
  await Bun.write(
    resolve(dir, "vercel.js"),
    `import app from "./site/.vercel/output/functions/index.func/index.js";
    console.log(String(Bun.serve({ hostname: "127.0.0.1", port: Number(Bun.env.PORT), fetch: app.fetch }).url));`,
  );

  const requests: string[] = [];
  await using registry = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push(new URL(req.url).pathname);
      return new Response(null, { status: 404 });
    },
  });
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const dockerfile = await Bun.file(resolve(site, ".bloodjet/docker/Dockerfile")).text();
  const [, ...dockerArgs] = JSON.parse(/^CMD (.+)$/m.exec(dockerfile)![1]) as string[];
  const exe = process.platform === "win32" ? "bloodjet-app.exe" : "bloodjet-app";
  const servers = {
    start: { command: [process.execPath, "--smol", cli, "start", "site"], cwd: dir },
    dev: { command: [process.execPath, cli, "dev", "site"], cwd: dir },
    docker: { command: [process.execPath, ...dockerArgs], cwd: image },
    vercel: { command: [process.execPath, "vercel.js"], cwd: dir },
    binary: { command: [resolve(site, "dist-binary", exe)], cwd: image },
  };
  const env = {
    ...process.env,
    PORT: "0",
    HOST: "127.0.0.1",
    WORKERS: "",
    BUN_CONFIG_REGISTRY: String(registry.url),
    BUN_INSTALL_CACHE_DIR: resolve(dir, "cache"),
  };
  await Promise.all(
    Object.entries(servers).map(async ([name, { command, cwd }]) => {
      const server = Bun.spawn(command, { cwd, env, stdout: "pipe", stderr: "inherit" });
      let log = "";
      for await (const chunk of server.stdout.pipeThrough(new TextDecoderStream())) {
        log += chunk;
        if (/http:\S+/.test(log)) break;
      }
      const url = new URL("/api/missing", /http:\S+/.exec(log)![0]);
      const answer = await (await fetch(url)).text();
      expect(`${name}: ${answer}`).toContain("Cannot find package");
      if (process.platform !== "win32") expect(`${name}: ${answer}`).toStartWith(`${name}: ${server.pid} `);
      server.kill("SIGKILL");
      await server.exited;
      while (await fetch(url).catch(() => null)) await Bun.sleep(10);
    }),
  );
  expect(requests).toEqual([]);
}, 60_000);

test("bundled server runs without its sources, and leaves import.meta inside strings alone", async () => {
  const dir = await makeSite({
    "ui/tap.client.ts": `export default (el: Element) => { el.textContent = "on"; };`,
    "ui/tap.tsx": `import { enhance } from "bloodjet";
    export const sample = "export default island(import.meta, Counter);";
    export default enhance(import.meta, ({ a, b }: { a: string; b: string }) => <button title={a}>{[a, b].join(",")}</button>, "./tap.client.ts");`,
    "site.tsx": `import type { Site } from "bloodjet";
    import Tap, { sample } from "./ui/tap";
    export default { visitor: null, pages: [
      { path: "/", body: <h1>Home</h1> },
      { path: "/live/", render: () => <main><Tap a="x" b="y" /><code>{sample}</code></main> },
    ] } satisfies Site;`,
  });
  await publish(dir, { target: "docker", json: true });
  await using site = await runDeployed("docker", dir);
  const html = await (await site.get("/live/")).text();
  expect(html).toContain('<button title="x">x,y</button>');
  expect(html).toContain("island(import.meta, Counter)");
  const script = /<script type="module"[^>]* src="([^"]+)"/.exec(html)![1];
  expect(await (await site.get(script)).text()).toContain('textContent="on"');
}, 45_000);

test.each(["static", "server", "docker", "binary", "vercel"] as const)(
  "--target %s: styles, an island, an image and a page rendered per request work where the site is deployed",
  async (target) => {
    const dir = await makeSite({
      "site.css": "main { color: rgb(1, 2, 3); }",
      "box.module.css": ".box { padding: 13px; }",
      "counter.tsx": `"use client";
      import { useState } from "preact/hooks";
      export default function Counter() { const [n, set] = useState(0); return <button onClick={() => set(n + 1)}>{n}</button>; }`,
      "site.tsx": `import type { Site } from "bloodjet";
      import "./site.css";
      import box from "./box.module.css";
      import Counter from "./counter";
      import mark from "./mark.png";
      const content = <main class={box.box}><Counter /><img src={mark} width="32" height="32" alt="" /></main>;
      export default { visitor: null, pages: [
        { path: "/", body: content },
        ${target === "static" ? "" : `{ path: "/live/", render: () => content },`}
      ] } satisfies Site;`,
    });
    await cp(resolve(import.meta.dir, "../templates/mark.png"), resolve(dir, "mark.png"));
    await publish(dir, { target, outfile: "dist-binary/app", json: true });
    await using site = await runDeployed(target, dir);
    for (const path of target === "static" ? ["/"] : ["/", "/live/"]) {
      const html = await (await site.get(path)).text();
      expect(html).toContain("main{color:#010203}");
      expect(html).toContain(`.${/<main class="([^"]+)"/.exec(html)![1]}{padding:13px}`);
      const script = await site.get(/<script type="module"[^>]* src="([^"]+)"/.exec(html)![1]!);
      expect(script.headers.get("content-type")).toStartWith("text/javascript");
      expect(await script.text()).not.toBeEmpty();
      const image = await site.get(/<img [^>]*src="([^"]+)"/.exec(html)![1]!);
      expect(image.headers.get("content-type")).toStartWith("image/");
    }
  },
  45_000,
);

test.each(["static", "server", "docker", "binary", "vercel"] as const)(
  '--target %s: an import publishes a picture, video, sound or font, and one with { type: "file" } publishes nothing',
  async (target) => {
    const secret = "ONLY-FOR-THE-SERVER";
    const dir = await makeSite({
      "intro.mp4": "video",
      "hello.mp3": "sound",
      "brand.woff2": "font",
      "island.mp4": "island",
      "private/scan.png": secret,
      "player.tsx": `"use client";
      import video from "./island.mp4";
      export default () => <video data-island src={video} />;`,
      "private/scan-2.png": secret,
      "private/contract.pdf": secret,
      "scan.ts": `import scan from './private/scan.png'
        with { /* a path */ type: 'file' };
      import contract from "./private/contract.pdf" with { type: "file" };
      const options = <T,>(value: T) => value;
      export const readScan = async () => {
        const late = await import("./private/scan-2.png", { with: { type: "file" } });
        const files = [options(scan), late.default, contract];
        return (await Promise.all(files.map((path) => Bun.file(path).text()))).join("");
      };`,
      "site.tsx": `import intro from "./intro.mp4";
      import hello from "./hello.mp3";
      import brand from "./brand.woff2";
      import Player from "./player";
      import { readScan } from "./scan";
      const Files = async () => <main data-length={(await readScan()).length}>
        <video src={intro} /><audio src={hello} /><Player />
        <style dangerouslySetInnerHTML={{ __html: \`@font-face { font-family: B; src: url(\${brand}) }\` }} />
      </main>;
      export default { visitor: null, pages: [
        { path: "/", body: <Files /> },
        ${target === "static" ? "" : `{ path: "/live/", render: () => <Files /> },`}
      ] };`,
    });
    await publish(dir, { target, outfile: "dist-binary/app", json: true });
    await using site = await runDeployed(target, dir);
    for (const path of target === "static" ? ["/"] : ["/", "/live/"]) {
      const html = await (await site.get(path)).text();
      expect(html).toContain(`data-length="${secret.length * 3}"`);
      expect(html).not.toContain("scan");
      const addresses = html.match(/\/_bloodjet\/[\w-]+\.(?:mp4|mp3|woff2)/g)!;
      const bodies = await Promise.all(addresses.map(async (address) => (await site.get(address)).text()));
      expect(bodies.sort()).toEqual(["font", "island", "sound", "video"]);
    }
    for (const file of new Bun.Glob("**/*").scanSync({ cwd: resolve(dir, "dist"), absolute: true }))
      expect(readFileSync(file, "utf8"), file).not.toContain(secret);
  },
  45_000,
);

test("a browser bundle publishes no file of the site that an import may not publish, however it is written", async () => {
  const secret = "ONLY-FOR-THE-SERVER";
  const asks: Record<string, (name: string) => string> = {
    static: (name) => `import file from "${name}" with { type: "file" }; export { file };`,
    assert: (name) => `import file from "${name}" assert { "type": 'file' }; export { file };`,
    exported: (name) => `export { default as file } from "${name}" with { type: "file" };`,
    unused: (name) => `import "${name}" with { type: "file" };`,
    late: (name) => `export const file = () => import("${name}", { with: { type: "file" } });`,
    unclear: (name) => `const how = { with: { type: "file" } }; export const file = () => import("${name}", how);`,
    "late in a template": (name) => `export const file = () => import(\`${name}\`, { with: { type: "file" } });`,
    "late with quoted keys": (name) => `export const file = () => import("${name}", { "with": { "type": "file" } });`,
    "late with assert": (name) => `export const file = () => import("${name}", { assert: { type: "file" } });`,
    "late with comments": (name) =>
      `export const file = () => import(/* a */ "${name}" /* b */, /* c */ { with: /* d */ { type: "file" } });`,
    "late from a choice": (name) =>
      `export const file = (yes) => import(yes ? "${name}" : "./lib", { with: { type: "file" } });`,
    "late in parts": (name) =>
      `export const file = () => import("./data/" + "${name.slice(7)}", { with: { type: "file" } });`,
    "at the start": (name) => `export const file = await import("${name}", { with: { type: "file" } });`,
    "at the start, unused": (name) => `await import("${name}", { with: { type: "file" } });`,
    resolved: (name) => `export const file = () => require.resolve("${name}");`,
    "with a query": (name) => `import file from "${name}?v=1" with { type: "file" }; export { file };`,
  };
  /** They publish a picture, a video, a sound or a font, and nothing else. */
  const plain: Record<string, (name: string) => string> = {
    static: (name) => `import file from "${name}"; export { file };`,
    "static with a query": (name) => `import file from "${name}?v=1"; export { file };`,
    late: (name) => `export const file = () => import("${name}");`,
    required: (name) => `export const file = () => require("${name}");`,
    exported: (name) => `export { default as file } from "${name}";`,
    copied: (name) => `import file from "${name}" with { type: "copy" }; export { file };`,
  };
  const island = `"use client"; import { LIMIT } from "./lib"; export default () => <b data-island>{LIMIT}</b>;`;
  const enhanced = {
    "box.tsx": `import { enhance } from "bloodjet";
    export default enhance(import.meta, () => <b data-island>5</b>, "./box.client.ts");`,
    "box.client.ts": `import { LIMIT } from "./lib"; export default (box: HTMLElement) => { box.title = String(LIMIT); };`,
  };
  const page = `pages: [{ path: "/", body: <main><Box /></main> }]`;
  const uses: Record<string, Record<string, string>> = {
    island: { "box.tsx": island, "site.tsx": `import Box from "./box"; export default { ${page} };` },
    enhance: { ...enhanced, "site.tsx": `import Box from "./box"; export default { ${page} };` },
    "with all of its names": {
      "box.tsx": `"use client"; import * as lib from "./lib"; export default () => <b data-island>{Object.keys(lib)}</b>;`,
      "site.tsx": `import Box from "./box"; export default { ${page} };`,
    },
    layout: {
      "box.tsx": island,
      "site.tsx": `import Box from "./box"; const layout = ({ children }) => <><Box />{children}</>;
      export default { layout, pages: [{ path: "/", body: <main>Page</main> }] };`,
    },
    "with a query": {
      "box.tsx": island.replace("./lib", "./lib.ts?v=1"),
      "site.tsx": `import Box from "./box"; export default { ${page} };`,
    },
    deep: {
      "box.tsx": island.replace("./lib", "./between"),
      "between.ts": `export * from "./lib";`,
      "site.tsx": `import Box from "./box"; export default { ${page} };`,
    },
  };
  const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)]!;
  const site = (ask: string, file: string, use: string) =>
    makeSite({ ...uses[use], [`data/${file}`]: secret, "lib.ts": `${ask}\nexport const LIMIT = 5;` });
  const isRefused = async (what: string, dir: string) => {
    const message = await publish(dir, { json: true }).then(() => "it was built", String);
    expect(message, what).toMatch(/"[^"]+lib\.ts[^"]*" imports "\.\/data\/s[^"]*" and is part of a browser bundle/);
    expect(existsSync(resolve(dir, "dist")), what).toBeFalse();
    using server = await dev(dir, 0, { logBuilds: false });
    const html = await (await fetch(server.url)).text();
    expect(html, what).toContain("is part of a browser bundle");
    for (const [address] of html.matchAll(/\/_bloodjet\/[\w.-]+/g))
      expect(await (await fetch(new URL(address, server.url))).text(), what).not.toContain(secret);
  };
  const cases = [
    ...Object.entries(asks).map(([name, ask]) => ({
      name,
      ask,
      file: pick(["s.csv", "s.png", "s.pdf", "s.bin", "s.pem"]),
    })),
    ...Object.entries(plain).map(([name, ask]) => ({
      name: `plain ${name}`,
      ask,
      file: pick(["s.pem", "s.key", "s.csv", "s.sql", "s.glb"]),
    })),
  ];
  await Promise.all(
    cases.map(async ({ name, ask, file }) => {
      const use = pick(Object.keys(uses));
      await isRefused(`${name} ${file} ${use}`, await site(ask(`./data/${file}`), file, use));
    }),
  );
  // What an import may publish still gets there, however it is written.
  for (const name of ["static", "late", "exported"]) {
    const dir = await site(plain[name]!("./data/s.mp4"), "s.mp4", pick(Object.keys(uses)));
    await publish(dir, { json: true });
    expect([...new Bun.Glob("**/*.mp4").scanSync(resolve(dir, "dist"))], name).toHaveLength(1);
  }
  // A package may bring files of its own.
  const dir = await site(`export { default as file } from "shapes";`, "s.pem", pick(Object.keys(uses)));
  await Bun.write(resolve(dir, "node_modules/shapes/package.json"), `{ "name": "shapes", "main": "index.js" }`);
  await Bun.write(resolve(dir, "node_modules/shapes/index.js"), `import file from "./shape.glb"; export default file;`);
  await Bun.write(resolve(dir, "node_modules/shapes/shape.glb"), "SHAPE");
  await publish(dir, { json: true });
}, 45_000);

test("browser code never puts a file of the site online as it is, whatever Bun makes of its kind", async () => {
  const data: Record<string, string> = {
    html: `<h1>SECRET</h1><script src="./part.js"></script>`,
    htm: "<h1>SECRET</h1>",
    toml: `a = "SECRET"`,
    yaml: "a: SECRET",
    json: `{ "a": "SECRET" }`,
    json5: "{ a: 'SECRET' }",
    jsonl: `{ "a": "SECRET" }`,
    txt: "SECRET",
    md: "# SECRET",
    xml: "<a>SECRET</a>",
    sql: "SECRET",
    sqlite: "SECRET",
    wasm: "SECRET",
    node: "SECRET",
    sh: "echo SECRET",
    map: "SECRET",
    js: `console.log("SECRET");`,
  };
  const ways: Record<string, (name: string) => string> = {
    static: (name) => `import * as file from "${name}"; const load = () => file;`,
    late: (name) => `const load = () => import("${name}");`,
    required: (name) => `const load = () => require("${name}");`,
    resolved: (name) => `const load = () => require.resolve("${name}");`,
    ...Object.fromEntries(
      ["html", "file", "text", "wasm", "sqlite", "napi", "md", "bunsh", "copy", "bytes"].map((type) => [
        `late as ${type}`,
        (name) => `const load = () => import("${name}", { with: { type: "${type}" } });`,
      ]),
    ),
  };
  const cases = Object.keys(data).flatMap((kind) => Object.keys(ways).map((way) => [kind, way] as const));
  /** What browser code itself reads is a part of it. Everything else would be a file of its own. */
  const onlyCode = (path: string) => /^(?:_bloodjet\/[\w-]+\.(?:js|css)|[^/]+)$/.test(path);
  let built = 0;
  const check = async ([kind, way]: (typeof cases)[number], isDev: boolean) => {
    const dir = await makeSite({
      [`data/s.${kind}`]: data[kind]!,
      "data/part.js": "console.log(1);",
      "box.tsx": `"use client"; ${ways[way]!(`./data/s.${kind}`)}
      export default () => <button onClick={async () => console.log(await load())}>Show</button>;`,
      "site.tsx": `import Box from "./box"; export default { pages: [{ path: "/", body: <main><Box /></main> }] };`,
    });
    if (isDev) {
      using server = await dev(dir, 0, { logBuilds: false });
      const page = await (await fetch(server.url)).text();
      expect(page, `${kind} ${way}`).toContain("is part of a browser bundle");
      return;
    }
    if (
      !(await publish(dir, { json: true }).then(
        () => true,
        () => false,
      ))
    )
      return;
    built++;
    const files = [...new Bun.Glob("**/*").scanSync(join(dir, "dist"))];
    expect(
      files.filter((path) => !onlyCode(path)),
      `${kind} ${way}`,
    ).toEqual([]);
  };
  await mapPool(cases, 16, (item) => check(item, false));
  expect(built).toBeGreaterThan(20);
  await check(["html", "late"], true);
  await check(["sql", "late as html"], true);
}, 60_000);

test("what browser code imports as text, bytes or a data: address is in its script when that uses it, and only then", async () => {
  const box = (uses: string, extension: string) => ({
    [`box.${extension}x`]: `"use client"; import { useEffect } from "preact/hooks"; import { ${uses} } from "./lib";
    export default () => { useEffect(() => { document.title = String(${uses === "LIMIT" ? uses : `${uses}()`}); }, []); return <b>x</b>; };`,
    [`lib.${extension}`]: `import text from "./data/a.csv" with { type: "text" };
    import bytes from './data/b.bin' with { type: "bytes" };
    import picture, { default as again } from "./data/c.svg" with { type: "dataurl" };
    export { default as more } from "./data/d.pem" with { type: "text" };
    export const LIMIT = 5;
    export const all = () => [text, new TextDecoder().decode(bytes), picture, again];`,
    "data/a.csv": "TEXT-OF-A-FILE",
    "data/b.bin": "BYTES-OF-A-FILE",
    "data/c.svg": `<svg xmlns="http://www.w3.org/2000/svg"><title>PICTURE-OF-A-FILE</title></svg>`,
    "data/d.pem": "ANOTHER-TEXT",
    "site.tsx": `import Box from "./box"; export default { pages: [{ path: "/", body: <main><Box /></main> }] };`,
  });
  for (const extension of ["ts", "js"]) {
    for (const uses of ["LIMIT", "all"]) {
      const dir = await makeSite(box(uses, extension));
      await publish(dir, { json: true });
      const files = [...new Bun.Glob("**/*").scanSync(join(dir, "dist"))];
      expect(files.filter((path) => /\.(?:csv|bin|svg|pem)$/.test(path))).toEqual([]);
      const scripts = await Promise.all(
        files.filter((path) => path.endsWith(".js")).map((path) => Bun.file(join(dir, "dist", path)).text()),
      );
      const isInside = [
        "TEXT-OF-A-FILE",
        btoa("BYTES-OF-A-FILE").slice(0, 16),
        "data:image/svg+xml",
        "ANOTHER-TEXT",
      ].map((part) => scripts.join("\n").includes(part));
      expect(isInside, `${uses} in .${extension}`).toEqual(
        uses === "all" ? [true, true, true, false] : [false, false, false, false],
      );

      using server = await dev(dir, 0, { logBuilds: false });
      const page = await (await fetch(server.url)).text();
      expect(page).toContain("<b>x</b>");
      for (const [address] of page.matchAll(/\/_bloodjet\/[\w.-]+\.js/g)) {
        const script = await fetch(new URL(address, server.url));
        expect(await script.text()).not.toBe("");
        expect(script.status).toBe(200);
      }
    }
  }
}, 30_000);

test("an import of a document stops the build and says where the file can go", async () => {
  const dir = await makeSite({
    "terms.pdf": "%PDF",
    "site.tsx": `import file from "./terms.pdf";
    export default { pages: [{ path: "/", body: <a href={file}>Read</a> }] };`,
  });
  await expect(publish(dir, { json: true })).rejects.toThrow(/Put it in public\/ .*\{ type: "file" \}/);
});

test("only an import that Bun reads as one without a type publishes its file", async () => {
  const typed: Record<string, string> = {
    quoted: `import x from "./NAME.png" with { "type": "file" };`,
    second: `import x from "./NAME.png" with { a: "b", type: "file" };`,
    escaped: String.raw`import x from "./NAME.png" with { "typ\u0065": "file" };`,
    assert: `import x from "./NAME.png" assert { type: "file" };`,
    after: `const a = <string>"a"; class K<T> { m<U>(k: unknown) { return <U>k } } import x from "./NAME.png" with { type: "file" };`,
    bytes: `import x from "./NAME.png" with { type: "bytes" };`,
    exported: `export { default as y } from "./NAME.png" with { type: "text" }; const x = 1;`,
    late: `const x = async () => (await import("./NAME.png", { "with": { "type": "file" } })).default;`,
    unclear: `const how = { with: { type: "file" } }; const x = async () => (await import("./NAME.png", how)).default;`,
    spread: `const how = { with: { type: "file" } }; const x = async () => (await import("./NAME.png", { ...how })).default;`,
  };
  const plain: Record<string, string> = {
    static: `import x from "./NAME.png";`,
    dynamic: `const x = async () => (await import("./NAME.png")).default;`,
  };
  const code = Object.entries({ ...typed, ...plain });
  const dir = await makeSite({
    ...Object.fromEntries(code.map(([name]) => [`lib/${name}.png`, `PICTURE-${name}`])),
    ...Object.fromEntries(
      code.map(([name, text]) => [`lib/${name}.ts`, `${text.replace("NAME", name)}\nexport default x;`]),
    ),
    "site.tsx": `${code.map(([name]) => `import ${name}_ from "./lib/${name}";`).join("\n")}
    const all = { ${code.map(([name]) => `${name}: ${name}_`).join(", ")} };
    // Bun leaves an import with spread options out of a bundle, so there it fails.
    const read = async (value) => (typeof value === "function" ? value().catch(String) : value);
    export default { visitor: null, pages: [{ path: "/", render: async () => {
      const values = await Promise.all(Object.entries(all).map(async ([name, value]) => [name, await read(value)]));
      return <main>{JSON.stringify(values.filter(([, value]) => String(value).startsWith("/_bloodjet/")).map(([name]) => name))}</main>;
    } }] };`,
  });
  // The pictures aren't real ones, so nothing may try to make sizes of them.
  for (const [name] of Object.entries(plain))
    await cp(resolve(import.meta.dir, "../templates/mark.png"), resolve(dir, `lib/${name}.png`));
  await publish(dir, { json: true, target: "docker" });
  const published = [...new Bun.Glob("**/*").scanSync(resolve(dir, "dist"))].filter((name) =>
    /-[0-9a-f]{20}\.png$/.test(name),
  );
  expect(published.map((name) => name.replace(/.*\/(\w+)-.*/, "$1")).sort()).toEqual(Object.keys(plain).sort());
  await using project = await runDeployed("server", dir);
  await using bundle = await runDeployed("docker", dir);
  for (const site of [project, bundle]) {
    const text = (await (await site.get("/")).text()).replaceAll("&quot;", '"');
    expect(JSON.parse(text.match(/<main>(.*)<\/main>/)![1]!).sort()).toEqual(Object.keys(plain).sort());
  }
}, 45_000);

test("the path of a file that code asks for without importing it is one on disk", async () => {
  const dir = await makeSite({
    "font.ttf": "FONT",
    "later.ttf": "LATER",
    "site.tsx": `import { createRequire } from "node:module";
    const paths = [
      require.resolve("./font.ttf"),
      import.meta.resolve("./font.ttf"),
      createRequire(import.meta.url).resolve("./font.ttf"),
      Bun.resolveSync("./font.ttf", import.meta.dir),
    ];
    const read = (path) => Bun.file(path.startsWith("file:") ? new URL(path) : path).text();
    const later = (await import("./later.ttf")).default;
    export default { pages: [{ path: "/", body: <main>{(await Promise.all(paths.map(read))).join()} {later}</main> }] };`,
  });
  await publish(dir, { json: true });
  expect(await Bun.file(resolve(dir, "dist/index.html")).text()).toMatch(
    /<main>FONT,FONT,FONT,FONT \/_bloodjet\/later-[0-9a-f]{20}\.ttf<\/main>/,
  );
});

test("a file with a picture can import anything else in two ways, and ask for the path of what it imports", async () => {
  const dir = await makeSite({
    "data.json": `{ "n": 1 }`,
    "note.txt": "NOTE",
    "font.ttf": "FONT",
    "site.tsx": `import picture from "./mark.png" with { type: "file" };
    import data from "./data.json"; import text from "./data.json" with { type: "text" };
    import note from "./note.txt" with { type: "text" }; import font from "./font.ttf" with { type: "bytes" };
    const options = { with: { type: "text" } };
    const again = (await import("./note.txt", options)).default;
    const isSame = require.resolve("./mark.png") === picture && require.resolve("./font.ttf").endsWith("font.ttf");
    export default { pages: [{ path: "/", body: <main>{[data.n, text.length, note, again, font.length, isSame].join()}</main> }] };`,
  });
  await cp(resolve(import.meta.dir, "../templates/mark.png"), resolve(dir, "mark.png"));
  await publish(dir, { json: true });
  expect(await Bun.file(resolve(dir, "dist/index.html")).text()).toContain("<main>1,10,NOTE,NOTE,4,true</main>");
});

test.each(["file", "bytes"])("a file imported as it is and as %s in one file stops the build", async (type) => {
  const both = `import address from "./mark.png"; import own from "./mark.png" with { type: "${type}" };`;
  const dir = await makeSite({
    "site.tsx": `${both} export default { pages: [{ path: "/", body: <img src={address} alt={typeof own} /> }] };`,
  });
  await cp(resolve(import.meta.dir, "../templates/mark.png"), resolve(dir, "mark.png"));
  await expect(publish(dir, { json: true })).rejects.toThrow(
    `imports "./mark.png" in two ways, which Bun can't tell apart in one file. Move the import with { type: "${type}" }`,
  );
});

test("an import in the code of the site can name a picture of a linked package, and content can't", async () => {
  const shared = await makeSite({ "package.json": `{ "name": "ui" }` });
  await cp(resolve(import.meta.dir, "../templates/mark.png"), resolve(shared, "logo.png"));
  await Bun.write(
    resolve(shared, "index.tsx"),
    `import logo from "./logo.png"; export const Logo = () => <img id="own" src={logo} alt="" />;`,
  );
  const dir = await makeSite({
    "posts/a.md": "Text",
    "site.tsx": `import { defineCollection } from "bloodjet/content";
    import linked from "ui/logo.png";
    import beside from ${JSON.stringify(`${shared}/logo.png`)};
    import { Logo } from "ui/index.tsx";
    const posts = defineCollection({ dir: "posts" });
    export default { pages: [
      { path: "/", body: <main><img src={linked} alt="" /><img src={beside} alt="" /><Logo /></main> },
      ...(await posts.pages()),
    ] };`,
  });
  await mkdir(resolve(dir, "node_modules"));
  await symlink(shared, resolve(dir, "node_modules/ui"));
  await publish(dir, { json: true });
  const html = await Bun.file(resolve(dir, "dist/index.html")).text();
  const sources = [...html.matchAll(/<img [^>]*src="([^"]+)"/g)].map(([, src]) => src!);
  expect(sources).toHaveLength(3);
  for (const src of sources) expect(await Bun.file(resolve(dir, `dist${src}`)).exists(), src).toBe(true);
  await Bun.write(resolve(dir, "posts/a.md"), `![Logo](${relative(resolve(dir, "posts"), shared)}/logo.png)`);
  await expect(publish(dir, { json: true })).rejects.toThrow("is outside posts/");
});

test.each(["server", "docker", "binary", "vercel"] as const)(
  "--target %s: errors are reported and logged where the site is deployed",
  async (target) => {
    const dir = await makeSite({
      "seen.ts": `export const seen = { registered: 0, errors: [], events: [] };`,
      "instrumentation.ts": `import { seen } from "./seen";
      export const register = () => void seen.registered++;
      export const onError = (error) => void seen.errors.push(error.message);`,
      "evlog.config.ts": `import { seen } from "./seen";
      export default { silent: true, enrich: ({ event }) => void seen.events.push(event.path) };`,
      "api/boom.ts": `export const GET = () => { throw new Error("no database"); };`,
      "api/seen.ts": `import { seen } from "../seen"; export const GET = () => Response.json(seen);`,
      "site.tsx": `export default { observability: true, pages: [{ path: "/", body: <main>Home</main> }] };`,
    });
    await publish(dir, { target, outfile: "dist-binary/app", json: true });
    await using site = await runDeployed(target, dir);
    const failed = await site.get("/api/boom");
    expect(failed.status).toBe(500);
    expect(failed.headers.get("x-request-id")).not.toBeNull();
    expect(await (await site.get("/healthz")).json()).toEqual({ status: "ok" });
    const seen = await (await site.get("/api/seen")).json();
    expect(seen).toMatchObject({ registered: 1, errors: ["no database"] });
    expect(seen.events).toContain("/api/boom");
  },
  45_000,
);

test("a binary can turn observability on where it runs, also when it was off during the build", async () => {
  const site = `export default { observability: Bun.env.WATCHED === "1", pages: [{ path: "/", body: <main>Home</main> }] };`;
  const dir = await makeSite({ "site.tsx": site });
  await publish(dir, { target: "binary", outfile: "dist-binary/app", json: true });
  Bun.env.WATCHED = "1";
  try {
    await using running = await runDeployed("binary", dir);
    expect((await running.get("/healthz")).status).toBe(200);
  } finally {
    delete Bun.env.WATCHED;
  }
}, 45_000);

test("binary target compiles standalone executable serving live islands, streaming, API, middleware, and WORKERS", async () => {
  const dir = await makeSite({
    ".env": "DB_PASSWORD=ENVSECRET123\n",
    "api/ping.ts": `export const GET = () => Response.json({ pong: true });`,
    "isle.tsx": `"use client";
    import { useState } from "preact/hooks";
    function I({ n }: { n: number }) { const [a, s] = useState(n); return <button onClick={() => s(a + 1)}>{a}</button>; }
    export default I;`,
    "site.tsx": `import { Defer, unauthorized, type Site } from "bloodjet";
    import Isle from "./isle";
    export default {
      basePath: "/app",
      middleware: { match: ["/priv"], handle: (req, _c, next) => (req.headers.get("x-key") === "1" ? next() : unauthorized) },
      visitor: null, pages: [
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
    for (let i = 0; i < 200; i++) {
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
  expect((await rawHttpRequest(server.port!, "GET", "/_bloodjet/%2e%2e/site.tsx")).status).toBe(404);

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
      for (let i = 0; i < 200; i++) {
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

test("what middleware guarded stays guarded when its address becomes one for assets", async () => {
  const site = (pages: string, settings = "") => `export default {
    middleware: (req) => req.headers.has("x-member") ? undefined : new Response("Sign in", { status: 401 }),
    visitor: null, style: "style.css", inlineStyles: false, ${settings}
    pages: [{ path: "/", body: <main>Home</main> }${pages}] };`;
  const secret = "FOR-MEMBERS";
  const addresses = {
    "a public file": ["/assets/", "/assets/contract.txt"],
    "a page": ["/guarded/", "/guarded/plan/index.html"],
  };
  for (const [what, [prefix, address]] of Object.entries(addresses)) {
    const isPage = what === "a page";
    const dir = await makeSite({
      "style.css": "body{color:red}",
      "site.tsx": site(isPage ? `, { path: "/guarded/plan/", body: <main>${secret}</main> }` : ""),
      ...(isPage ? {} : { "public/assets/contract.txt": secret }),
    });
    await publish(dir, { json: true });
    expect(await Bun.file(join(dir, "dist", address!)).text(), what).toContain(secret);
    const [style] = new Bun.Glob("_bloodjet/*.css").scanSync(join(dir, "dist"));
    await rm(join(dir, "public"), { recursive: true, force: true });
    // As a version of Bloodjet left it that kept everything under the prefix.
    await Bun.write(join(dir, ".data/assets/old.txt"), secret);
    await Bun.write(join(dir, "style.css"), "body{color:green}");
    await Bun.write(join(dir, "site.tsx"), site("", `assetPrefix: "${prefix}",`));
    await publish(dir, { json: true });
    const kept = [...new Bun.Glob("**/*").scanSync(join(dir, ".data/replaced-assets"))];
    expect(kept, what).toEqual([style!]);
    using server = await start(dir, 0);
    for (const path of [address!, `${prefix}old.txt`, "/old.txt"]) {
      const answer = await fetch(new URL(path, server.url));
      expect(await answer.text(), path).not.toContain(secret);
      expect(answer.status, path).toBe(401);
    }
  }
});

test("CLI bloodjet build --target runs all five targets and rejects unknown targets with exit 2", async () => {
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const dir = await makeSite({
    "isle.tsx": `"use client";
    import { useState } from "preact/hooks";
    function I({ n }: { n: number }) { const [a, s] = useState(n); return <button onClick={() => s(a + 1)}>{a}</button>; }
    export default I;`,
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

  // Unknown target fails immediately with exit 2 and lists valid targets.
  for (const bad of [
    ["build", "--target", "nonsense"],
    ["build", ".", "--target=bogus"],
    ["build", "--target="],
  ]) {
    const r = runCli(bad);
    expect(r.exitCode).toBe(2);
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
  // With **/ also in a folder: `COPY . .` would leave the file in a layer of the build.
  const ignored = readFileSync(resolve(dir, ".bloodjet/docker/Dockerfile.dockerignore"), "utf8").split("\n");
  for (const name of ["**/.env", "**/.env.*", ".bloodjet*", ".vercel", "dist-binary"]) expect(ignored).toContain(name);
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

test("pages with a native personal() part route to function in Vercel config.json, work in binary, and fail --target static", async () => {
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const dir = await makeSite({
    "badge.tsx": `"use client";
    import { useState } from "preact/hooks";
    function Badge({ n }: { n: number }) { const [c, s] = useState(n); return <button onClick={() => s(c + 1)}>B:{c}</button>; }
    export default Badge;`,
    "site.tsx": `import { personal, type Site } from "bloodjet";
    import Badge from "./badge";
    const Greeting = personal("deploy-greeting", (_props, { request }) => (
      <span>Hi:{request.headers.get("x-user") ?? "anon"}<Badge n={3} /></span>
    ));
    export default {
      visitor: null, pages: [
        {
          path: "/",
          body: (
            <main>
              <h1>Shop</h1>
              <Greeting fallback={<Badge n={0} />} />
            </main>
          ),
        },
      ],
    } satisfies Site;`,
  });

  // 1. CLI --target static must exit 1 and name the page with a personal part.
  const st = Bun.spawnSync([process.execPath, cli, "build", "--target", "static"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(st.exitCode).toBe(1);
  expect(st.stderr.toString()).toContain("personal() pages (/)");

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

  // 3. CLI --target binary serves a personal part with an island cleanly from standalone executable!
  expect(Bun.spawnSync([process.execPath, cli, "build", "--target", "binary"], { cwd: dir }).exitCode).toBe(0);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  // It runs no code of the folder it is started in.
  const folder = await makeSite({
    "bunfig.toml": 'preload = ["./first.ts"]',
    "first.ts": 'await Bun.write(import.meta.dir + "/ran", "yes");',
  });
  const proc = Bun.spawn([resolve(dir, "dist-binary/bloodjet-app")], {
    cwd: folder,
    env: { ...process.env, PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    for (let i = 0; i < 200; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/_bloodjet/health`)).status === 200) break;
      } catch {}
      await Bun.sleep(40);
    }
    expect(existsSync(resolve(folder, "ran"))).toBe(false);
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
      'import pic from "./pic.svg";',
      'const db = new Database(import.meta.dir + "/opened-at-build.sqlite");',
      'db.run("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY)");',
      "export default {",
      '  meta: { title: "DX", description: "DX" },',
      '  pages: [{ path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>DX</h1><img src={pic} alt="p" width={20} height={20} /></main> }],',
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

test("deploy startup check: fails with source-mapped Bun stderr on missing file across docker, binary, and vercel", async () => {
  const dir = await makeSite({
    "content/hello.md": "# Hello\n",
    "loader.ts": [
      'import { readFileSync } from "node:fs";',
      'export const greeting = readFileSync(import.meta.dir + "/content/hello.md", "utf8");',
    ].join("\n"),
    "site.tsx": [
      'import type { Site } from "bloodjet";',
      'import { greeting } from "./loader";',
      "export default {",
      '  meta: { title: "Missing", description: "Missing" },',
      '  visitor: null, pages: [{ path: "/", meta: { title: "Home", description: "Home" }, render: () => <main><h1>{greeting}</h1></main> }],',
      "} satisfies Site;",
    ].join("\n"),
  });
  await publish(dir, { json: true });
  const loaded = await loadSite(dir);
  for (const target of ["docker", "binary", "vercel"] as const) {
    let err: Error | undefined;
    try {
      await runDeployTarget({
        root: dir,
        distDir: resolve(dir, loaded.config.distDir),
        site: loaded.site,
        config: loaded.config,
        target,
        quiet: true,
      });
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeDefined();
    expect(err!.message).toContain(`${target} startup check failed`);
    expect(err!.message).toContain('"content/hello.md"');
    expect(err!.message).toContain("loader.ts");
  }
}, 25000);

const BLOG_SITE = `import { unauthorized, type Site } from "bloodjet";
import { defineCollection } from "bloodjet/content";
const blog = defineCollection<{ title: string }>({ dir: "content/blog", basePath: "/blog" });
export default {
  middleware: { match: ["/blog/geh\\u00e9im"], handle: () => unauthorized },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
    { path: "/list/", meta: { title: "List" }, render: async () => <main>{(await blog.all()).map((entry) => entry.data.title).join("|")}</main> },
    { path: "/preview/[slug]/", meta: { title: "Preview" }, render: async ({ params }) => {
      const entry = await blog.get(params.slug!, { includeDrafts: true });
      return <main>{entry ? <entry.Content /> : "none"}</main>;
    } },
    ...(await blog.pages()),
  ],
} satisfies Site;`;

test("a blog in Markdown works on every target with a server, which gets what the collection reads and nothing else", async () => {
  const pixel = (color: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9" fill="${color}"/></svg>`;
  const dir = await makeSite({
    "site.tsx": BLOG_SITE,
    "content/blog/trip/index.md":
      "---\ntitle: Trip\nimage: ./map/cover.svg\n---\n\nTrip words. ![Sea](./map/the%20sea.svg) [Plan](./map/plan.txt)\n",
    "content/blog/trip/map/cover.svg": pixel("red"),
    "content/blog/trip/map/the sea.svg": pixel("blue"),
    "content/blog/trip/map/plan.txt": "The plan",
    "content/blog/next.md":
      "---\ntitle: Next\ndraft: true\nimage: ./later.svg\n---\n\nDraft words. ![New](./new.svg)\n",
    "content/blog/new.svg": pixel("green"),
    "content/blog/gehéim.md": "---\ntitle: Secret\n---\n\nGuarded words.\n",
    "content/blog/unused.svg": pixel("black"),
    "content/blog/.env": "TOKEN=1",
    "content/blog/.hidden.md": "Hidden words",
    "content/blog/data.sqlite": "SQLite format 3",
  });
  // Pictures and downloads are in the public files, under their addresses, so a server needs only the text.
  const shipped = ["gehéim.md", "next.md", "trip/index.md"];
  const filesIn = (folder: string) => [...new Bun.Glob("**/*").scanSync({ cwd: resolve(dir, folder), dot: true })];
  const outputs = {
    server: ["dist", ""],
    docker: ["dist", ".bloodjet/docker/_content"],
    binary: ["dist", ".bloodjet/_content"],
    vercel: [".vercel/output", ".vercel/output/functions/index.func/_content"],
  } as const;
  for (const [target, [open, content]] of Object.entries(outputs)) {
    await publish(dir, { target, json: true, outfile: target === "binary" ? "dist-binary/app" : undefined });
    if (content) {
      const files = filesIn(content).filter((file) => !file.endsWith(".folder"));
      expect(files.map((file) => file.normalize("NFC")).sort()).toEqual(shipped.map((file) => `content/blog/${file}`));
    }
    for (const file of filesIn(open).filter((file) => !file.includes("_content/"))) {
      expect(`${file} ${await Bun.file(resolve(dir, open, file)).text()}`).not.toMatch(/Draft words|TOKEN=1/);
    }

    await using server = await runDeployed(target as keyof typeof outputs, dir);
    const read = async (path: string) => {
      const answer = await server.get(path);
      return `${target} ${answer.status} ${await answer.text()}`;
    };
    expect(await read("/list/")).toContain("<main>Secret|Trip</main>");
    for (const path of ["/blog/trip/", "/preview/trip/"]) {
      const page = await read(path);
      expect(page).toContain("Trip words.");
      const [, picture] = /src="(\/_bloodjet\/[^"]+)" alt="Sea"/.exec(page)!;
      expect(await read(picture!)).toContain('fill="blue"');
      const [, plan] = /href="(\/_bloodjet\/[^"]+)">Plan/.exec(page)!;
      expect(await read(plan!)).toEndWith(" 200 The plan");
    }
    expect(await read("/preview/next/")).toContain("Draft words.");
    for (const path of ["/blog/geh%C3%A9im/", "/blog/gehe%CC%81im/"]) {
      const page = await read(path);
      expect(page).not.toContain("Guarded words");
      expect(page).toMatch(/ 40[01] /);
    }
    for (const file of ["next.md", "geh%C3%A9im.md", "new.svg", "trip/index.md"]) {
      for (const folder of ["/_content", "/.bloodjet/_content", ""]) {
        expect(await read(`${folder}/content/blog/${file}`)).toStartWith(`${target} 404`);
      }
    }
    expect(await read("/blog/next/")).toStartWith(`${target} 404`);
  }
}, 60_000);

test("a bundled server takes a folder without entries, and the build names what it can't take", async () => {
  const site = (options: string) => `import { defineCollection } from "bloodjet/content";
    const posts = defineCollection({ ${options}, basePath: "/posts" });
    export default { pages: [{ path: "/", body: "Home" }, ...(await posts.pages())] };`;
  const post = "---\ntitle: Post\n---\n\nWords.\n";
  const build = async (files: Record<string, string>, target: string, link?: string) => {
    const dir = await makeSite({});
    const project = resolve(dir, "project");
    for (const [name, text] of Object.entries(files)) await Bun.write(resolve(dir, name), text);
    if (link) await symlink(project, resolve(dir, link), "junction");
    return publish(project, { target, json: true }).then(
      () => "built",
      (error: Error) => error.message,
    );
  };
  for (const target of ["docker", "binary", "vercel"]) {
    const live = `export const GET = () => new Response("live");`;
    const run = (options: string, files: Record<string, string>, link?: string) =>
      build({ "project/site.tsx": site(options), "project/api/live.ts": live, ...files }, target, link);
    expect(await run(`dir: "posts"`, { "project/posts/readme.txt": "Nothing yet" })).toBe("built");
    expect(await run(`dir: "../posts"`, { "posts/one.md": post })).toContain("posts");
    expect(await run(`dir: "../alias/posts"`, { "project/posts/one.md": post }, "alias")).toContain("alias/posts");
    expect(await run(`dir: ".posts"`, { "project/.posts/one.md": post })).toContain('".posts/one.md"');
    const database = { "project/posts/one.md": post, "project/posts/app.sqlite": post };
    expect(await run(`dir: "posts", glob: "**/*"`, database)).toContain('"posts/app.sqlite"');
    const mdx = {
      "project/ui.tsx": "export default () => <b>Part</b>;",
      "project/posts/one.mdx": `---\ntitle: One\n---\n\nimport Part from "../ui"\n\n<Part />\n`,
    };
    expect(await run(`dir: "posts"`, mdx)).toContain("Only a page.mdx in routes/ can have one");
  }
}, 60_000);

test("deploy startup check: non-ENOENT startup error and hanging top-level import warn and pass", async () => {
  const dirEnv = await makeSite({
    "site.tsx": [
      'import type { Site } from "bloodjet";',
      'if (process.env.BLOODJET_VERIFY_IMPORT === "1" && !process.env.ONLY_IN_PROD) throw new Error("Missing ONLY_IN_PROD");',
      "export default {",
      '  meta: { title: "Env", description: "Env" },',
      '  pages: [{ path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Env</h1></main> }],',
      "} satisfies Site;",
    ].join("\n"),
  });
  await publish(dirEnv, { json: true });
  const loadedEnv = await loadSite(dirEnv);
  const resEnv = await runDeployTarget({
    root: dirEnv,
    distDir: resolve(dirEnv, loadedEnv.config.distDir),
    site: loadedEnv.site,
    config: loadedEnv.config,
    target: "docker",
    quiet: true,
  });
  expect(resEnv.warnings?.[0]).toContain("exited with 1 (error: Missing ONLY_IN_PROD)");

  const dirHang = await makeSite({
    "site.tsx": [
      'import type { Site } from "bloodjet";',
      'if (process.env.BLOODJET_VERIFY_IMPORT === "1") await new Promise((r) => setTimeout(r, 10_000));',
      "export default {",
      '  meta: { title: "Hang", description: "Hang" },',
      '  pages: [{ path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Hang</h1></main> }],',
      "} satisfies Site;",
    ].join("\n"),
  });
  await publish(dirHang, { json: true });
  const loadedHang = await loadSite(dirHang);
  const resHang = await runDeployTarget({
    root: dirHang,
    distDir: resolve(dirHang, loadedHang.config.distDir),
    site: loadedHang.site,
    config: loadedHang.config,
    target: "docker",
    quiet: true,
    verifyTimeoutMs: 250,
  });
  expect(resHang.warnings?.[0]).toContain("timed out");
}, 20000);

test("docker target: copies local file: deps before bun install and rejects paths outside project root", async () => {
  const dir = await makeSite({
    "vendor/local-pkg.tgz": "fake-tgz",
    "package.json": JSON.stringify({
      name: "file-dep-test",
      dependencies: { "local-pkg": "file:./vendor/local-pkg.tgz" },
    }),
    "site.tsx": [
      'import type { Site } from "bloodjet";',
      "export default {",
      '  meta: { title: "Dep", description: "Dep" },',
      '  pages: [{ path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Dep</h1></main> }],',
      "} satisfies Site;",
    ].join("\n"),
  });
  await publish(dir, { json: true });
  const loaded = await loadSite(dir);
  await runDeployTarget({
    root: dir,
    distDir: resolve(dir, loaded.config.distDir),
    site: loaded.site,
    config: loaded.config,
    target: "docker",
    quiet: true,
  });
  const df = await Bun.file(resolve(dir, ".bloodjet/docker/Dockerfile")).text();
  const copyIdx = df.indexOf("COPY vendor/local-pkg.tgz ./vendor/local-pkg.tgz");
  const installIdx = df.indexOf("RUN bun install --frozen-lockfile");
  expect(copyIdx).toBeGreaterThan(-1);
  expect(copyIdx).toBeLessThan(installIdx);

  const dirOut = await makeSite({
    "package.json": JSON.stringify({
      name: "outside-dep",
      dependencies: { "bad-pkg": "file:../outside.tgz" },
    }),
    "site.tsx": [
      'import type { Site } from "bloodjet";',
      "export default {",
      '  meta: { title: "Bad", description: "Bad" },',
      '  pages: [{ path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Bad</h1></main> }],',
      "} satisfies Site;",
    ].join("\n"),
  });
  await publish(dirOut, { json: true });
  const loadedOut = await loadSite(dirOut);
  await expect(
    runDeployTarget({
      root: dirOut,
      distDir: resolve(dirOut, loadedOut.config.distDir),
      site: loadedOut.site,
      config: loadedOut.config,
      target: "docker",
      quiet: true,
    }),
  ).rejects.toThrow("points outside the project root");
});

test("bloodjet init starter passes --target docker startup check cleanly with inline engine SVG", async () => {
  const { init } = await import("../src/build/init");
  const { linkDir } = await import("./_platform");
  const starterDir = resolve(import.meta.dir, ".deploy-init-" + Bun.randomUUIDv7());
  temps.push(starterDir);
  await init(starterDir, { json: true });
  await mkdir(resolve(starterDir, "node_modules"), { recursive: true });
  await linkDir(resolve(import.meta.dir, ".."), resolve(starterDir, "node_modules/bloodjet"));
  await publish(starterDir, { target: "docker", json: true });
  const html = await Bun.file(resolve(starterDir, "dist/index.html")).text();
  expect(html).toContain("<svg");
  expect(existsSync(resolve(starterDir, ".bloodjet/docker/Dockerfile"))).toBe(true);
}, 20000);

test("only files the build listed are served, whatever is added to dist/ afterwards", async () => {
  const dir = await makeSite({
    "site.tsx": `export default { pages: [{ path: "/", meta: { title: "H" }, body: <main>H</main> }] };`,
    "public/ok.txt": "ok",
    "public/.well-known/security.txt": "contact",
    "public/.env": "SECRET=1",
  });
  await publish(dir, { json: true });
  await Bun.write(resolve(dir, "dist/backup.sql"), "added later");
  await Bun.write(resolve(dir, "dist/admin/index.html"), "added later");
  await using server = await start(dir, 0);
  const status = async (path: string) => (await fetch(new URL(path, server.url))).status;
  expect(await status("/ok.txt")).toBe(200);
  expect(await status("/.well-known/security.txt")).toBe(200);
  for (const path of ["/backup.sql", "/admin/", "/admin/index.html", "/.env", "/.bloodjet"]) {
    expect(await status(path), path).toBe(404);
  }
});

test("start refuses to serve a protected site whose code is missing, instead of serving it unprotected", async () => {
  const dir = await makeSite({
    "site.tsx": `export default {
      middleware: () => new Response("sign in", { status: 401 }),
      pages: [{ path: "/", meta: { title: "H" }, body: <main>PRIVATE</main> }],
    };`,
  });
  await publish(dir, { json: true });
  await rm(resolve(dir, "site.tsx"));
  await expect(start(dir, 0)).rejects.toThrow(/its site code is missing/);
});

test("a Markdown page that renders per request fails the bundled build and names the file", async () => {
  const dir = await makeSite({
    "site.tsx": `export default { visitor: null };`,
    "routes/page.tsx": `export default () => <main>H</main>;`,
    "routes/news/[id]/page.md": `---\ntitle: News\n---\n# News`,
  });
  await expect(publish(dir, { json: true, target: "docker" })).rejects.toThrow(/news\/\[id\]\/page\.md.*page\.tsx/s);
});
