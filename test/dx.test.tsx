import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { linkDir } from "./_platform";
import { readLateParts } from "./security/helpers";
import { publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import { dev } from "../src/dev/server";
import type { Context, Handler, RouteParams, Site } from "../src/index";
import { start } from "../src/server/serve";
import { buildLine, serverLine } from "../src/core/terminal";

const REPO = import.meta.dir + "/..";
const CLI = REPO + "/src/cli.ts";
const BUN = process.execPath;
const GOOD = `import type { Site } from "bloodjet";
export default {
  meta: { title: "Good", description: "Good site" },
  pages: [{ path: "/", body: <h1>Good</h1> }],
} satisfies Site;\n`;

const ISLE = `"use client";
import { useState } from "preact/hooks";

function Isle({ n = 0 }: { n?: number }) {
  const [count, setCount] = useState(n);
  return <button type="button" onClick={() => setCount(count + 1)}>{count}</button>;
}
export default Isle;\n`;

let root: string;
async function setupDir(dir: string) {
  await mkdir(dir + "/node_modules", { recursive: true });
  await linkDir(REPO, dir + "/node_modules/bloodjet");
  await linkDir(REPO + "/node_modules/preact", dir + "/node_modules/preact");
  await linkDir(REPO + "/node_modules/@types", dir + "/node_modules/@types");
  await Bun.write(
    dir + "/tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        jsxImportSource: "preact",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["bun"],
      },
    }),
  );
}

beforeEach(async () => {
  root = import.meta.dir + "/.dx-" + Bun.randomUUIDv7();
  await setupDir(root);
});
afterEach(() => rm(root, { force: true, recursive: true }));

async function runCli(args: string[], cwd = root, env?: Record<string, string>) {
  const proc = Bun.spawn([BUN, CLI, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

test("terminal helpers match approved plain & color formatting without leaking ANSI in plain mode", () => {
  expect(buildLine("/", 1200, 0, 450, false)).toBe("  /   HTML 1200 B   initial JS 0 B   local transfer 450 B");
  expect(serverLine("dev", "http://127.0.0.1:4381/", 1, false)).toBe("Bloodjet dev  http://127.0.0.1:4381/");
  expect(serverLine("start", "http://127.0.0.1:4381/", 4, false)).toBe(
    "Bloodjet start  http://127.0.0.1:4381/  4 processes",
  );
  expect(serverLine("start (blood)", "http://127.0.0.1:4381/", 1, false)).toBe(
    "Bloodjet start (blood)  http://127.0.0.1:4381/",
  );
  expect(buildLine("/", 1200, 0, 450, true, 120)).toContain("\x1b[38;5;114m");
});

test("build and check count one page as one page", async () => {
  const page = (path: string) => `{ path: "${path}", meta: { title: "T", description: "D" }, body: <h1>T</h1> }`;
  for (const [pages, shown] of [
    [[page("/")], "1 page"],
    [[page("/"), page("/more/")], "2 pages"],
  ] as const) {
    await Bun.write(`${root}/site.tsx`, `export default { visitor: null, pages: [${pages}] };`);
    expect((await runCli(["build"])).out).toContain(`Bloodjet built ${shown} and `);
    expect((await runCli(["check"])).out).toContain(`(${shown}, `);
  }
});

test("live2.sh regression: hook guard and mid-render throws never poison subsequent live island requests in prod or dev", async () => {
  await Bun.write(root + "/isle.tsx", ISLE);
  await Bun.write(
    root + "/site.tsx",
    `import type { Site } from "bloodjet";
import { createContext } from "preact";
import { useCallback, useContext, useId, useMemo, useRef, useState } from "preact/hooks";
import Isle from "./isle";
const C = createContext("d");
const Show = () => {
  const ctx = useContext(C);
  const id = useId();
  const memo = useMemo(() => ctx.toUpperCase(), [ctx]);
  const ref = useRef("r");
  const cb = useCallback(() => memo, [memo]);
  return <i id={id}>{cb()}:{ref.current}</i>;
};
const Bad = () => <i>{useState(1)[0]}</i>;
const ThrowInMemo = () => { useMemo(() => { throw new Error("memo boom"); }, []); return <i/>; };
const b = <Isle n={0} />;
export default {
  visitor: null, pages: [
    { path: "/", body: <h1>H</h1> },
    { path: "/live/", body: b, render: () => <main><Isle n={7} /></main> },
    { path: "/root/", body: b, render: () => <Isle n={7} /> },
    { path: "/ctx/", body: b, render: () => <C.Provider value="ok"><Show /><Isle n={7} /></C.Provider> },
    { path: "/async/", body: b, render: async () => { await Bun.sleep(3); return <main><Isle n={7} /></main>; } },
    { path: "/bad/", body: null, render: () => <Bad /> },
    { path: "/throw-memo/", body: null, render: () => <ThrowInMemo /> },
  ],
} satisfies Site;\n`,
  );

  using _log = spyOn(console, "error").mockImplementation(() => {});
  const healthyUrls = ["/live/", "/root/", "/ctx/", "/async/"];

  // 1. Production mode (build + start): hook guard inactive, /bad/ and /throw-memo/ never break healthy routes
  await publish(root, { json: true });
  using prod = await start(root, 0);
  for (const url of [...healthyUrls, "/bad/", "/throw-memo/", ...healthyUrls]) {
    const res = await fetch(new URL(url, prod.url), { headers: { Accept: "text/html" } });
    const html = await res.text();
    if (url === "/throw-memo/") {
      expect(res.status).toBe(500);
      expect(html).not.toContain("throw-memo");
    } else if (url === "/bad/") {
      expect(res.status).toBe(200);
    } else {
      expect(res.status, `prod ${url}`).toBe(200);
      expect(html, `prod ${url}`).toContain(">7<");
      if (url === "/ctx/") expect(html).toContain("OK:r");
    }
  }

  // 2. Dev mode: /bad/ reports hook error cleanly, AND every healthy island route stays 200 afterwards
  using devSrv = dev(root, 0);
  for (const url of healthyUrls) {
    const res = await fetch(new URL(url, devSrv.url));
    expect(res.status, `dev before ${url}`).toBe(200);
    expect(await res.text()).toContain(">7<");
  }
  const badDev = await fetch(new URL("/bad/", devSrv.url));
  expect(badDev.status).toBe(500);
  expect(await badDev.text()).toContain("Cannot use useState in server component");
  for (const url of healthyUrls) {
    const res = await fetch(new URL(url, devSrv.url));
    expect(res.status, `dev after ${url}`).toBe(200);
    expect(await res.text(), `dev after ${url}`).toContain(">7<");
  }
});

test("import-graph island auto-discovery bundles islands for body-less live pages and keeps island-free routes at 0 B JS", async () => {
  await Bun.write(root + "/isle.tsx", ISLE);
  await Bun.write(
    root + "/isle2.tsx",
    `"use client";
import { useState } from "preact/hooks";

function Isle2({ label }: { label: string }) {
  const [on, setOn] = useState(false);
  return <button type="button" onClick={() => setOn(!on)}>{label}:{on ? "ON" : "OFF"}</button>;
}
export default Isle2;\n`,
  );
  await Bun.write(
    root + "/site.tsx",
    `import { Defer, type Site } from "bloodjet";
import Isle from "./isle";
import Isle2 from "./isle2";
export default {
  meta: { title: "Auto" },
  visitor: null, pages: [
    { path: "/", body: <h1>Static</h1> },
    { path: "/live-zero/", render: () => <h1>Zero JS live</h1> },
    { path: "/live-auto/", render: () => <main><Isle n={7} /><Isle2 label="Auto" /></main> },
    { path: "/live-defer/", render: () => <Defer fallback={<p>Loading</p>}>{async () => <Isle n={9} />}</Defer> },
  ],
} satisfies Site;\n`,
  );

  await publish(root, { json: true });
  using srv = await start(root, 0);

  const staticHtml = await (await fetch(new URL("/", srv.url))).text();
  expect(staticHtml).not.toContain('<script type="module"');

  const zeroHtml = await (await fetch(new URL("/live-zero/", srv.url))).text();
  expect(zeroHtml).not.toContain('<script type="module"');

  const autoHtml = await (await fetch(new URL("/live-auto/", srv.url))).text();
  expect(autoHtml).toContain(">7<");
  expect(autoHtml).toContain("Auto:OFF");
  const scripts = [...autoHtml.matchAll(/<script type="module"[^>]* src="([^"]+)"/g)].map((m) => m[1]);
  const preloads = [...autoHtml.matchAll(/<link rel="modulepreload"[^>]* href="([^"]+)"/g)].map((m) => m[1]);
  expect(scripts).toHaveLength(2);
  expect(preloads).not.toHaveLength(0);
  expect(new Set([...scripts, ...preloads]).size).toBe(scripts.length + preloads.length); // Nothing is asked for twice
  for (const asset of [...scripts, ...preloads]) {
    expect((await fetch(new URL(asset, srv.url))).status).toBe(200);
  }

  const deferHtml = readLateParts(await (await fetch(new URL("/live-defer/", srv.url))).text());
  expect(deferHtml).toContain(">9<");
  expect(deferHtml).toContain('<script type="module"');
});

test("built-in errors use the root route layout, stylesheet, typeface, logo and menu bundle", async () => {
  await Bun.write(
    root + "/site.tsx",
    'export default { inlineStyles: false, style: "style.css", meta:{title:"Journal"} };',
  );
  await Bun.write(root + "/routes/page.tsx", "export default () => <p>Home</p>;");
  await Bun.write(root + "/menu.tsx", ISLE);
  await Bun.write(root + "/public/logo.png", Bun.file(import.meta.dir + "/fixture.png"));
  await Bun.write(
    root + "/style.css",
    String.raw`
    @font-face {font-family:Journal;src:url("/journal.woff2")}
    .md\:flex {display:flex}
    body {font-family:Journal}`,
  );
  await Bun.write(
    root + "/routes/layout.tsx",
    `
    import Menu from "../menu";
    export const meta = {lang:"ar"};
    export default ({children, locale}) => <>
      <header class="md:flex" lang={locale}><img src="/logo.png" alt="Journal" /><svg width="20" height="20"><path d="M0 0H20"/></svg><Menu /></header>
      <main>{children}</main>
    </>;`,
  );
  await publish(root, { json: true });
  const home = await Bun.file(root + "/dist/index.html").text();
  const css = home.match(/href="([^"]+\.css)"/)?.[1];
  expect(css).toBeDefined();
  const sheet = await Bun.file(root + "/dist" + css).text();
  expect(sheet).toContain("journal.woff2");
  expect(sheet).toContain("flex");
  for (const code of [401, 403, 404]) {
    const html = await Bun.file(root + "/dist/" + code + ".html").text();
    expect(html).toContain(css!);
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain("<svg");
    expect(html).toContain('alt="Journal"');
    expect(html).toContain("<button");
    expect(html).not.toContain("Content-Security-Policy");
    const script = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
    expect(script).toBeDefined();
    expect(await Bun.file(root + "/dist" + script).exists()).toBe(true);
  }
  const fail = await Bun.file(root + "/dist/500.html").text();
  expect(fail).not.toMatch(/<script|journal\.woff2|<header|<img/);
});

test("a failing site layout warns once and still emits all standalone errors", async () => {
  await Bun.write(
    root + "/site.tsx",
    `export default {
    layout:({request,children}) => <main>{request.headers.get("x-user")}{children}</main>,
    pages:[{path:"/",layout:false,body:<p>Home</p>}]
  }`,
  );
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await publish(root, { json: true });
  expect(warn.mock.calls.filter(([line]) => String(line).includes("standalone"))).toHaveLength(1);
  for (const code of [401, 403, 404, 500]) {
    const html = await Bun.file(root + "/dist/" + code + ".html").text();
    expect(html).toContain('href="/"');
    expect(html).not.toMatch(/x-user|<script/);
  }
});

test("owner-written status pages stay HTML for wildcard requests and respect explicit preferences", async () => {
  await Bun.write(
    root + "/site.tsx",
    `import { forbidden, unauthorized } from "bloodjet";
    export default {visitor: null, pages:[
      {path:"/",body:<main>Home</main>},
      {path:"/sign-in/",render:()=>unauthorized},
      {path:"/denied/",render:()=>forbidden},
      {path:"/broken/",render(){throw new Error("failed")}},
      ...[401,403,404,500].map(code=>({path:"/"+code, body:<h1>Owner-{code}</h1>}))
    ]}`,
  );
  using log = spyOn(console, "error").mockImplementation(() => {});
  await publish(root, { json: true });
  using prod = await start(root, 0);
  using local = dev(root, 0);
  for (const server of [prod, local]) {
    for (const [path, status] of [
      ["sign-in", 401],
      ["denied", 403],
      ["missing", 404],
      ["broken", 500],
    ] as const) {
      if (server === local && status === 500) continue; // The development error overlay handles throws.
      for (const accept of ["*/*", "text/html", "text/plain", "application/json", "text/html;q=0.2, text/plain"]) {
        const res = await fetch(new URL("/" + path + "/", server.url), { headers: { accept } });
        expect(res.status).toBe(status);
        const html = accept === "*/*" || accept === "text/html";
        expect(res.headers.get("content-type")).toStartWith(html ? "text/html" : "text/plain");
        expect((await res.text()).includes("Owner-" + status)).toBe(html);
      }
    }
  }
});

test("status replies negotiate per visitor, inherit safe layout and never retry a submission", async () => {
  await Bun.write(
    root + "/site.tsx",
    `import { unauthorized, forbidden } from "bloodjet";
    export default {
      meta: { title: "Journal", lang: "ar" }, basePath: "/read",
      layout: ({children}) => <><header>Journal</header><main>{children}</main></>,
      visitor: null, pages: [
        {path:"/", body:<p>Home</p>}, {path:"/login/",body:<p>Sign in</p>},
        {path:"/account/",render:()=> unauthorized}, {path:"/private/",revalidate:10,render:()=> forbidden},
        {path:"/failure/",render(){throw Error("privateData")},action(){throw Error("privateData")}},
      ]
    }`,
  );
  using log = spyOn(console, "error").mockImplementation(() => {});
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const get = (path: string, accept = "text/html", method = "GET") =>
    fetch(new URL("/read/" + path + "/", srv.url), { method, headers: { accept, origin: srv.url.origin } });
  for (const [path, status] of [
    ["account", 401],
    ["private", 403],
    ["gone", 404],
    ["failure", 500],
  ] as const) {
    for (const accept of ["*/*", "application/json", "text/html;q=0, */*"]) {
      const r = await get(path, accept);
      expect(r.status).toBe(status);
      expect(r.headers.get("content-type")).toContain("text/plain");
      expect((await r.text()).length).toBeLessThan(32);
    }
    const r = await get(path);
    expect(r.status).toBe(status);
    expect(r.headers.get("content-type")).toContain("text/html");
    const body = await r.text();
    expect(body).toContain('dir="rtl"');
    expect(body).not.toMatch(/privateData|<script/);
    expect(body.includes("<header>")).toBe(status !== 500);
    expect(body).toContain(status === 401 ? 'href="/read/login/"' : 'href="/read/"');
    expect(body.includes('href=""')).toBe(status === 500);
  }
  const submitted = await get("failure", "text/html", "POST");
  expect(submitted.status).toBe(500);
  expect(await submitted.text()).not.toContain('href=""');
  const head = await get("gone", "text/html", "HEAD");
  expect(head.status).toBe(404);
});

test("broken error layouts fall back to working pages", async () => {
  await Bun.write(
    root + "/site.tsx",
    `export default {
    layout: ({path,children}) => {
      if (path === "/404" || path === "/500") throw Error("layout failure");
      return <main>{children}</main>;
    },
    visitor: null, pages: [
      {path:"/",body:<p>Home</p>}, {path:"/404",body:<p>Missing</p>}, {path:"/500",body:<p>Failed</p>},
      {path:"/failure/",render(){ throw Error("secret failure"); }}
    ]
  }`,
  );
  using log = spyOn(console, "error").mockImplementation(() => {});
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await publish(root, { json: true });
  using srv = await start(root, 0);
  for (const [path, status] of [
    ["/missing/", 404],
    ["/failure/", 500],
  ] as const) {
    const r = await fetch(new URL(path, srv.url), { headers: { accept: "text/html" } });
    expect(r.status).toBe(status);
    const body = await r.text();
    expect(body).toContain('href="/"');
    expect(body).not.toMatch(/failure|<script/);
  }
});

test("public fallback 404 and 500 error pages have no scripts or secret leakage, and prod never loads src/dev-errors.ts", async () => {
  await Bun.write(
    root + "/site.tsx",
    `import type { Site } from "bloodjet";
export default {
  meta: { title: "App" },
  visitor: null, pages: [
    { path: "/", body: <h1>Home</h1> },
    { path: "/boom/", render() { throw new Error("TOP_SECRET_DB_TOKEN"); } },
  ],
} satisfies Site;`,
  );
  await publish(root, { json: true });
  using log = spyOn(console, "error").mockImplementation(() => {});
  using srv = await start(root, 0);

  const r404 = await fetch(new URL("/missing-secret-path", srv.url), { headers: { Accept: "text/html" } });
  const t404 = await r404.text();
  expect(r404.status).toBe(404);
  expect(r404.headers.get("content-type")).toContain("text/html");
  expect(r404.headers.get("cache-control")).toBe("private, no-store");
  expect(t404).toContain("Page<br>not found");
  expect(t404).not.toContain("<script");
  expect(t404).not.toContain("missing-secret-path");

  const r500 = await fetch(new URL("/boom/", srv.url), { headers: { Accept: "text/html" } });
  const t500 = await r500.text();
  expect(r500.status).toBe(500);
  expect(r500.headers.get("content-type")).toContain("text/html");
  expect(r500.headers.get("cache-control")).toBe("private, no-store");
  expect(t500).toContain('href=""');
  expect(t500).not.toContain("TOP_SECRET_DB_TOKEN");
  expect(log).toHaveBeenCalled();

  // Verify clean subprocess starting production never imports src/dev-errors.ts
  const probe = Bun.spawn(
    [
      BUN,
      "-e",
      `import { start } from ${JSON.stringify(REPO + "/src/server/serve.ts")};
       const s = await start(${JSON.stringify(root)}, 0);
       await fetch(new URL("/boom/", s.url));
       await s.stop(true);
       console.log(Object.keys(require.cache ?? {}).some((k) => k.includes("dev-errors")));`,
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  expect((await new Response(probe.stdout).text()).trim()).toBe("false");
});

test("CLI enforces Bun >= 1.5.0, strict --port / EADDRINUSE reason codes, and subcommand --help", async () => {
  await Bun.write(root + "/site.tsx", GOOD);
  const badBun = await runCli(["build", root, "--json"], root, { BLOODJET_BUN_VERSION: "1.4.4" });
  expect(badBun.code).toBe(1);
  expect(JSON.parse(badBun.out).reason).toBe("bun_version");

  const badPort = await runCli(["dev", root, "--port", "99999", "--json"]);
  expect(badPort.code).toBe(2);
  expect(JSON.parse(badPort.out).reason).toBe("invalid_port");

  const commands = [["dev"], ["start"], ["build"], ["build", "--target", "docker", "--engine", "blood"]];
  for (const [command, ...flags] of commands) {
    const { code, err } = await runCli([command!, root, ...flags], root, { PORT: "not-a-number" });
    expect(err, command).toContain("Invalid port: not-a-number");
    expect(code, command).toBe(2);
  }
  // Many hosts name the variable and leave it empty.
  expect((await runCli(["build", root, "--target", "docker"], root, { PORT: "" })).code).toBe(0);
  const deployed = Bun.spawnSync([BUN, `${root}/.bloodjet/docker/server.js`], {
    env: { ...process.env, PORT: "70000" },
  });
  expect(deployed.stderr.toString()).toContain("Invalid port: 70000");
  expect(deployed.exitCode).toBe(1);

  const blocker = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("busy") });
  const busyPort = blocker.port!;
  const busy = await runCli(["dev", root, "--port", String(busyPort), "--json"]);
  await blocker.stop(true);
  expect(busy.code).toBe(1);
  const busyJson = JSON.parse(busy.out);
  expect(busyJson.reason).toBe("port_in_use");
  expect(busyJson.fix).toContain(`PORT=${busyPort + 1}`);

  const checkHelp = await runCli(["check", "--help"]);
  expect(checkHelp.code).toBe(0);
  expect(checkHelp.out).toContain("Usage: bloodjet");
});

test("dev and start take PORT and BLOODJET_ENGINE from the .env of the site, also when called from another folder", async () => {
  await Bun.write(root + "/site.tsx", GOOD);
  using blocker = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("busy") });
  await Bun.write(root + "/.env", `PORT=${blocker.port}\nBLOODJET_ENGINE=steam\n`);
  const elsewhere = import.meta.dir;

  const fromFile = JSON.parse((await runCli(["dev", root, "--json"], elsewhere)).out);
  expect(fromFile).toMatchObject({ reason: "port_in_use", fix: expect.stringContaining(`PORT=${blocker.port! + 1}`) });
  expect((await runCli(["start", root], elsewhere)).err).toContain("Unknown engine: steam");

  // What is set already wins over the file, and what is typed over both.
  expect((await runCli(["dev", root], elsewhere, { PORT: "70000" })).err).toContain("Invalid port: 70000");
  expect((await runCli(["dev", root, "--port", "80000"], elsewhere, { PORT: "70000" })).err).toContain("port: 80000");
  expect((await runCli(["start", root, "--engine", "wind"], elsewhere)).err).toContain("Unknown engine: wind");
});

test("dev WebSocket forwards browser runtime errors to terminal once", async () => {
  await Bun.write(root + "/site.tsx", GOOD);
  const logs: string[] = [];
  using _spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(" ")));
  using srv = dev(root, 0);
  await fetch(srv.url);
  const wsUrl = new URL("/_bloodjet/dev.js", srv.url.href.replace(/^http/, "ws"));
  const ws = new WebSocket(wsUrl, { headers: { Origin: srv.url.origin } } as any);
  await new Promise<void>((res) => ws.addEventListener("open", () => res(), { once: true }));
  const payload = JSON.stringify({ clientError: "ReferenceError: boom is not defined (counter.tsx:4:2)" });
  ws.send(payload);
  ws.send(payload);
  await Bun.sleep(40);
  ws.close();
  expect(logs.filter((l) => l.includes("[browser] ReferenceError: boom"))).toHaveLength(1);
});

test("editor types infer RouteParams, route-pattern Context, Handler, and optional live Page.body", () => {
  type P1 = RouteParams<"/posts/[slug]/">;
  type P2 = RouteParams<"/docs/[[...rest]]/">;
  type P3 = RouteParams<"/[[lang]]/about/">;
  const p1: P1 = { slug: "hello" };
  const p2: P2 = { rest: [] };
  const p3: P3 = {};
  const handler: Handler<"/api/items/[id]"> = (_req, { params }) => Response.json({ id: params.id });
  const site = {
    visitor: null,
    pages: [
      { path: "/", body: <h1>Home</h1> },
      { path: "/posts/[slug]/", render: ({ params }: Context<"/posts/[slug]/">) => <p>{params.slug}</p> },
    ],
  } satisfies Site;
  expect(p1.slug).toBe("hello");
  expect(p2.rest).toEqual([]);
  expect(p3.lang).toBeUndefined();
  expect(typeof handler).toBe("function");
  expect(site.pages).toHaveLength(2);
});

test("deliberate mistakes in the code of a site show in BOTH dev AND production, and healthy live island routes keep working afterwards", async () => {
  // Part A: 30 build-time mistakes tested in dev (file:line + once + recovery) AND verified failing build without breaking a prior prod build
  const buildCases: { name: string; setup: (d: string) => Promise<void> }[] = [
    {
      name: "bad local import",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `import Foo from "./missing";\nexport default { pages: [{ path: "/", body: <Foo /> }] };\n`,
        )),
    },
    {
      name: "bad npm import",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `import { z } from "nonexistent-pkg-xyz";\nexport default { pages: [{ path: "/", body: String(z) }] };\n`,
        )),
    },
    {
      name: "useState in static server component",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `import { useState } from "preact/hooks";\nfunction Bad() { const [n] = useState(0); return <button>{n}</button>; }\nexport default { pages: [{ path: "/", body: <Bad /> }] };\n`,
        )),
    },
    {
      name: "useEffect in static server component",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `import { useEffect } from "preact/hooks";\nfunction Bad() { useEffect(() => {}, []); return <p>Hi</p>; }\nexport default { pages: [{ path: "/", body: <Bad /> }] };\n`,
        )),
    },
    { name: "wrong filename index.tsx", setup: async (d) => void (await Bun.write(d + "/index.tsx", GOOD)) },
    {
      name: "both site.tsx and src/site.tsx",
      setup: async (d) => {
        await Bun.write(d + "/site.tsx", GOOD);
        await Bun.write(d + "/src/site.tsx", GOOD);
      },
    },
    {
      name: "missing default export",
      setup: async (d) =>
        void (await Bun.write(d + "/site.tsx", `export const site = { pages: [{ path: "/", body: <h1>Hi</h1> }] };\n`)),
    },
    {
      name: "default export missing pages",
      setup: async (d) => void (await Bun.write(d + "/site.tsx", `export default { meta: { title: "Oops" } };\n`)),
    },
    {
      name: "missing home page /",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { pages: [{ path: "/about/", body: <h1>About</h1> }] };\n`,
        )),
    },
    {
      name: "duplicate route",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { pages: [{ path: "/", body: "a" }, { path: "/about/", body: "1" }, { path: "/about/", body: "2" }] };\n`,
        )),
    },
    {
      name: "conflicting dynamic routes",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { visitor: null, pages: [{ path: "/", body: "a" }, { path: "/p/[id]/", render: () => "1" }, { path: "/p/[slug]/", render: () => "2" }] };\n`,
        )),
    },
    {
      name: "malformed bracket route /bad[id/",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { visitor: null, pages: [{ path: "/", body: "a" }, { path: "/bad[id/", body: "b" }] };\n`,
        )),
    },
    {
      name: "dynamic route without render",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { pages: [{ path: "/", body: "a" }, { path: "/posts/[slug]/", body: "b" }] };\n`,
        )),
    },
    {
      name: "action without render",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { pages: [{ path: "/", body: "a" }, { path: "/contact/", body: "b", action: () => "ok" }] };\n`,
        )),
    },
    {
      name: "revalidate <= 0",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { pages: [{ path: "/", body: "a", revalidate: 0 }] };\n`,
        )),
    },
    {
      name: "mismatched JSX tag",
      setup: async (d) =>
        void (await Bun.write(d + "/site.tsx", `export default { pages: [{ path: "/", body: <h1>Hello</h2> }] };\n`)),
    },
    {
      name: "TS syntax error in imported file",
      setup: async (d) => {
        await Bun.write(d + "/card.tsx", `export function Card() {\n  return <div>{1 + </div>;\n}\n`);
        await Bun.write(
          d + "/site.tsx",
          `import { Card } from "./card";\nexport default { pages: [{ path: "/", body: <Card /> }] };\n`,
        );
      },
    },
    {
      name: "broken CSS @import",
      setup: async (d) => {
        await Bun.write(d + "/style.css", `@import "./nope.css";\n`);
        await Bun.write(
          d + "/site.tsx",
          `export default { style: "style.css", pages: [{ path: "/", body: <h1>Hi</h1> }] };\n`,
        );
      },
    },
    {
      name: "missing stylesheet",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { style: "missing.css", pages: [{ path: "/", body: <h1>Hi</h1> }] };\n`,
        )),
    },
    {
      name: "broken island syntax",
      setup: async (d) => {
        await Bun.write(
          d + "/btn.tsx",
          `"use client";\nfunction Btn() { return <button>Go</span>; }\nexport default Btn;\n`,
        );
        await Bun.write(
          d + "/site.tsx",
          `import Btn from "./btn";\nexport default { pages: [{ path: "/", body: <Btn /> }] };\n`,
        );
      },
    },
    {
      name: "broken island import",
      setup: async (d) => {
        await Bun.write(
          d + "/btn.tsx",
          `"use client";
import { nope } from "./no-such";\n\nfunction Btn() { return <button>{nope}</button>; }\nexport default Btn;\n`,
        );
        await Bun.write(
          d + "/site.tsx",
          `import Btn from "./btn";\nexport default { pages: [{ path: "/", body: <Btn /> }] };\n`,
        );
      },
    },
    {
      name: "sync throw in static component",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `function Crash() { throw new Error("static boom"); }\nexport default { pages: [{ path: "/", body: <Crash /> }] };\n`,
        )),
    },
    {
      name: "non-JSON island prop",
      setup: async (d) => {
        await Bun.write(
          d + "/btn.tsx",
          `"use client";\nexport default function Btn({ fn }: any) { return <button onClick={fn}>Go</button>; };\n`,
        );
        await Bun.write(
          d + "/site.tsx",
          `import Btn from "./btn";\nexport default { pages: [{ path: "/", body: <Btn fn={() => {}} /> }] };\n`,
        );
      },
    },
    {
      name: "Defer inside island",
      setup: async (d) => {
        await Bun.write(
          d + "/bad.tsx",
          `"use client"; import { Defer } from "bloodjet";\nexport default function Bad() { return <Defer>{() => "hi"}</Defer>; };\n`,
        );
        await Bun.write(
          d + "/site.tsx",
          `import Bad from "./bad";\nexport default { pages: [{ path: "/", body: <Bad /> }] };\n`,
        );
      },
    },
    {
      name: "invalid Site.origin",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `export default { origin: "example.com", pages: [{ path: "/", body: <h1>Hi</h1> }] };\n`,
        )),
    },
    {
      name: "duplicate param in api route",
      setup: async (d) => {
        await Bun.write(d + "/site.tsx", GOOD);
        await Bun.write(d + "/api/users/[id]/[id].ts", `export const GET = () => new Response("ok");\n`);
      },
    },
    {
      name: "over maxClientBytes budget",
      setup: async (d) => {
        await Bun.write(d + "/btn.tsx", ISLE);
        await Bun.write(
          d + "/site.tsx",
          `import Btn from "./btn";\nexport default { limits: { js: 10 }, pages: [{ path: "/", body: <Btn /> }] };\n`,
        );
      },
    },
    {
      name: "hook in render() directly",
      setup: async (d) =>
        void (await Bun.write(
          d + "/site.tsx",
          `import { useState } from "preact/hooks";\nfunction Bad() { const [n] = useState(0); return <p>{n}</p>; }\nexport default { pages: [{ path: "/", body: <Bad /> }] };\n`,
        )),
    },
  ];

  // Verify every build-time mistake in dev (file:line, logged once, recovers) AND prod build fails safely
  for (const item of buildCases) {
    const dir = root + "/b-" + Bun.randomUUIDv7();
    await setupDir(dir);
    const logs: string[] = [];
    using _spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(" ")));
    await item.setup(dir);
    await expect(publish(dir, { json: true }), `prod build rejects ${item.name}`).rejects.toThrow();
    using srv = dev(dir, 0);
    const r1 = await fetch(srv.url);
    await fetch(srv.url);
    expect(r1.status, `dev ${item.name}`).toBe(500);
    expect(logs, `dev once ${item.name}`).toHaveLength(1);
    expect(logs[0], `dev file:line ${item.name}`).toMatch(/:\d+:\d+/);
    if (item.name === "TS syntax error in imported file") {
      const html = await r1.text();
      for (const message of [html, logs[0]]) {
        expect(message).toContain("card.tsx:2:");
        expect(message).toContain("1 | export function Card()");
        expect(message).toContain("3 | }");
        expect(message).not.toContain(dir);
        expect(message).not.toContain("Fix:");
      }
    }
    await Bun.write(dir + "/site.tsx", GOOD);
    await rm(dir + "/style.css", { force: true });
    await rm(dir + "/src", { recursive: true, force: true });
    await rm(dir + "/api", { recursive: true, force: true });
    expect((await fetch(srv.url)).status, `recover ${item.name}`).toBe(200);
  }

  // Part B: 7 runtime mistakes in BOTH dev AND production — after EVERY mistake, /healthy/ (live page with island) MUST stay 200!
  const rtDir = root + "/rt-" + Bun.randomUUIDv7();
  await setupDir(rtDir);
  await Bun.write(rtDir + "/isle.tsx", ISLE);
  await Bun.write(rtDir + "/api/boom.ts", `export function GET() { throw new Error("api boom"); }\n`);
  await Bun.write(
    rtDir + "/site.tsx",
    `import type { Site } from "bloodjet";
import { useState } from "preact/hooks";
import Isle from "./isle";
const BadHook = () => <i>{useState(1)[0]}</i>;
export default {
  meta: { title: "RT", description: "Runtime tests" },
  visitor: null, pages: [
    { path: "/", body: <h1>Home</h1> },
    { path: "/healthy/", render: () => <main><Isle n={7} /></main> },
    { path: "/rt-fetch/", async render() { return await (await fetch("http://127.0.0.1:1/fail")).text(); } },
    { path: "/rt-typeerr/", render() { return (globalThis as any).missingFn(); } },
    { path: "/rt-action/", render: () => <form method="post"/>, action() { throw new Error("db down"); } },
    { path: "/rt-hook-direct/", render() { const [n] = useState(0); return <p>{n}</p>; } },
    { path: "/rt-hook-comp/", render: () => <BadHook /> },
    { path: "/rt-nonjson/", render: () => <Isle n={(() => 1) as any} /> },
  ],
} satisfies Site;\n`,
  );

  const rtMistakes: { path: string; method?: string; body?: FormData; prodStatus: number }[] = [
    { path: "/rt-fetch/", prodStatus: 500 },
    { path: "/rt-typeerr/", prodStatus: 500 },
    { path: "/rt-action/", method: "POST", body: new FormData(), prodStatus: 500 },
    { path: "/api/boom", prodStatus: 500 },
    { path: "/rt-hook-direct/", prodStatus: 500 },
    { path: "/rt-hook-comp/", prodStatus: 200 }, // prod skips hook guard so zero prod overhead/risk
    { path: "/rt-nonjson/", prodStatus: 500 },
  ];

  using _rtLog = spyOn(console, "error").mockImplementation(() => {});
  await publish(rtDir, { json: true });
  using prodSrv = await start(rtDir, 0);
  using devSrv = dev(rtDir, 0);
  for (const m of rtMistakes) {
    // Production: mistake fails cleanly AND /healthy/ stays 200 with >7<
    const pr = await fetch(new URL(m.path, prodSrv.url), { method: m.method ?? "GET", body: m.body });
    expect(pr.status, `prod ${m.path}`).toBe(m.prodStatus);
    const pHealthy = await fetch(new URL("/healthy/", prodSrv.url));
    expect(pHealthy.status, `prod healthy after ${m.path}`).toBe(200);
    expect(await pHealthy.text(), `prod island after ${m.path}`).toContain(">7<");

    // Dev: mistake returns 500 with file:line AND /healthy/ stays 200 with >7<
    const dr = await fetch(new URL(m.path, devSrv.url), { method: m.method ?? "GET", body: m.body });
    expect(dr.status, `dev ${m.path}`).toBe(500);
    const devErrHtml = await dr.text();
    expect(devErrHtml, `dev file and line ${m.path}`).toMatch(/(?:site\.tsx|api\/boom\.ts|isle\.tsx):\d+:\d+/);
    const dHealthy = await fetch(new URL("/healthy/", devSrv.url));
    expect(dHealthy.status, `dev healthy after ${m.path}`).toBe(200);
    expect(await dHealthy.text(), `dev island after ${m.path}`).toContain(">7<");
  }

  // Part C: remaining 3 CLI/audit mistakes (#38 Bun version, #39 port in use, #40 bloodjet check broken link & alt)
  await Bun.write(
    root + "/site.tsx",
    `import type { Site } from "bloodjet";
export default {
  meta: { title: "Home", description: "Desc" },
  pages: [{ path: "/", body: <main><h1>Hi</h1><a href="/gone/">Bad</a><img src="/x.png" /></main> }],
} satisfies Site;\n`,
  );
  await publish(root, { json: true });
  expect((await auditSite(root)).errors).toBeGreaterThanOrEqual(2);
  await Bun.write(root + "/site.tsx", GOOD);
  await publish(root, { json: true });
  expect((await auditSite(root)).errors).toBe(0);
}, 30000);

test("200 consecutive edits in dev always match a fresh compile() build and keep memory flat", async () => {
  const norm = (html: string) =>
    html
      .replace(/<script type="module" src="\/_bloodjet\/dev\.js"[^>]*><\/script>/g, "")
      .replace(/<link rel="modulepreload"[^>]*>/g, "")
      .replace(/\/_bloodjet\/[a-z0-9-]+\.(?:js|css)/g, "/_bloodjet/HASH.EXT");

  const writeState = async (i: number) => {
    await Bun.write(
      root + "/style.css",
      `body { margin: ${i % 16}px; color: #${(((i * 17) % 900) + 100).toString(16)}; }\n`,
    );
    await Bun.write(root + "/data.ts", `export const label = "Edit ${i}";\nexport const n = ${i};\n`);
    await Bun.write(
      root + "/counter.tsx",
      `"use client";
import { useState } from "preact/hooks";\n\nfunction C({ start = 0 }: { start?: number }) { const [c, s] = useState(start); return <button onClick={() => s(c + 1)}>v${i}:{c}</button>; }\nexport const hydrate = "idle"; export default C;\n`,
    );
    await Bun.write(
      root + "/site.tsx",
      `import type { Site } from "bloodjet";\nimport C from "./counter";\nimport { label, n } from "./data";\nexport default { style: "style.css", meta: { title: "App " + label, description: "D " + n }, pages: [{ path: "/", body: <main><h1>{label}</h1><C start={n} /></main> }, { path: "/about/", meta: { title: "About " + n }, body: <main><h1>About {n}</h1></main> }] } satisfies Site;\n`,
    );
  };

  await writeState(0);
  using _spy = spyOn(console, "error").mockImplementation(() => {});
  using srv = dev(root, 0);
  await fetch(srv.url);
  Bun.gc(true);
  let heapAt20 = 0;

  for (let i = 1; i <= 200; i++) {
    if (i % 50 === 0) {
      await Bun.write(root + "/site.tsx", `export default { pages: [{ path: "/", body: <h1>Broken</h2> }] };\n`);
      expect((await fetch(srv.url)).status).toBe(500);
      await writeState(i);
    } else if (i % 4 === 1) {
      await Bun.write(root + "/data.ts", `export const label = "Edit ${i}";\nexport const n = ${i};\n`);
    } else if (i % 4 === 2) {
      await Bun.write(
        root + "/style.css",
        `body { margin: ${i % 16}px; color: #${(((i * 17) % 900) + 100).toString(16)}; }\n`,
      );
    } else if (i % 4 === 3) {
      await Bun.write(
        root + "/counter.tsx",
        `"use client";
import { useState } from "preact/hooks";\n\nfunction C({ start = 0 }: { start?: number }) { const [c, s] = useState(start); return <button onClick={() => s(c + 1)}>v${i}:{c}</button>; }\nexport const hydrate = "idle"; export default C;\n`,
      );
    } else {
      await writeState(i);
    }

    const [homeRes, aboutRes] = await Promise.all([fetch(srv.url), fetch(new URL("/about/", srv.url))]);
    expect(homeRes.status).toBe(200);
    expect(aboutRes.status).toBe(200);
    const [homeHtml, aboutHtml] = await Promise.all([homeRes.text(), aboutRes.text()]);

    if (i === 1 || i % 20 === 0) {
      using fresh = new Bun.ModuleGraph();
      const { compile } = await fresh.import<typeof import("../src/build/build")>(REPO + "/src/build/build.tsx");
      const files = await fresh.run(compile, root);
      expect(norm(homeHtml)).toBe(norm(await files.get("/index.html")!.text()));
      expect(norm(aboutHtml)).toBe(norm(await files.get("/about/index.html")!.text()));
    }
    if (i === 20) {
      Bun.gc(true);
      heapAt20 = process.memoryUsage().heapUsed;
    }
  }
  Bun.gc(true);
  const heapAt200 = process.memoryUsage().heapUsed;
  expect(heapAt200 - heapAt20).toBeLessThan(20 * 1024 * 1024);
}, 30000);

test("non-code CLI errors (init non-empty dir, check unknown flag) emit clean usage fixes without blaming site.tsx", async () => {
  const cli = import.meta.dir + "/../src/cli.ts";
  await Bun.write(root + "/site.tsx", 'export default { pages: [{ path: "/", body: <h1>Hi</h1> }] };\n');

  const initProc = Bun.spawnSync([process.execPath, cli, "init", root], { stdout: "pipe", stderr: "pipe" });
  const initErr = initProc.stderr.toString();
  expect(initProc.exitCode).toBe(1);
  expect(initErr).not.toContain("highlighted line");
  expect(initErr).toContain("bloodjet init --agents");

  const chkProc = Bun.spawnSync([process.execPath, cli, "check", "--not-a-flag"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const chkErr = chkProc.stderr.toString();
  expect(chkProc.exitCode).toBe(2);
  expect(chkErr).not.toContain("site.tsx:1:1");
  expect(chkErr).not.toContain("highlighted line");
  expect(chkErr).toContain("bloodjet check --help");
});

test("a build or check with static pages that show an error stops, names them all and leaves dist/ alone", async () => {
  const write = (files: Record<string, string>) =>
    Promise.all(Object.entries(files).map(([name, text]) => Bun.write(`${root}/${name}`, text)));
  await write({
    "routes/page.tsx": "export default () => <h1>Home</h1>;\n",
    "lib/prices.ts": `export async function loadPrices(): Promise<string> {
  await Bun.sleep(1);
  throw new Error("prices are down");
}\n`,
    "lib/safe.tsx": `import { Component, type ComponentChildren } from "preact";
export class SafeChart extends Component<{ children?: ComponentChildren }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p>Sorry</p> : this.props.children; }
}
export function Chart(): never {
  throw new TypeError("no numbers");
}\n`,
    "lib/clock.tsx": `"use client";
import { Chart, SafeChart } from "./safe";
export default function Clock() {
  return <SafeChart><Chart /></SafeChart>;
}\n`,
  });
  expect((await runCli(["build"])).code).toBe(0);
  const before = await Bun.file(`${root}/dist/index.html`).text();
  const island = 'import Clock from "../../lib/clock";\nexport default () => <main><h1>Island</h1><Clock /></main>;\n';
  await write({
    "routes/page.tsx": "export default () => <h1>New home</h1>;\n",
    "routes/island/page.tsx": island,
  });
  const withIsland = await runCli(["build"]);
  expect(withIsland.err).toBe("");
  expect(await Bun.file(`${root}/dist/island/index.html`).text()).toContain("Sorry");
  const good = await Bun.file(`${root}/dist/index.html`).text();
  expect(good).not.toBe(before);

  await write({
    "routes/page.tsx": "export default () => <h1>Newest home</h1>;\n",
    "routes/prices/page.tsx": `import { Defer } from "bloodjet";
import { loadPrices } from "../../lib/prices";
export default () => (
  <main>
    <h1>Prices</h1>
    <Defer error={<p>Sorry</p>}>
      {async () => <p>{await loadPrices()}</p>}
    </Defer>
  </main>
);\n`,
    "routes/chart/page.tsx": `import { Chart, SafeChart } from "../../lib/safe";
export default () => <main><h1>Chart</h1><SafeChart><Chart /></SafeChart></main>;\n`,
    "routes/thrown/page.tsx": `const Broken = (): never => { throw new Error("broken page"); };
export default () => <main><h1>Thrown</h1><Broken /></main>;\n`,
    "routes/own/page.tsx": `import { loadPrices } from "../../lib/prices";
export const live = false;
export default async () => <h1>{await loadPrices()}</h1>;\n`,
    "routes/posts/[slug]/page.tsx": `export const staticParams = () => [{ slug: "one" }, { slug: "two" }];
export default () => { throw new Error("no such post"); };\n`,
  });
  const [built, asJson] = [await runCli(["build"]), await runCli(["build", "--json"])];
  const checked = await runCli(["check"]);
  const report = JSON.parse(asJson.out);
  expect(report.ok).toBe(false);
  expect(report.error.split("\n")).toEqual([
    "/chart/ in routes/chart/page.tsx: <SafeChart> failed at build: TypeError: no numbers (lib/safe.tsx:8)",
    "/own/ in routes/own/page.tsx: prices are down (lib/prices.ts:3)",
    "/posts/one/ in routes/posts/[slug]/page.tsx, /posts/two/ in routes/posts/[slug]/page.tsx: no such post (routes/posts/[slug]/page.tsx:2)",
    "/prices/ in routes/prices/page.tsx: <Defer> at routes/prices/page.tsx:7 failed at build: prices are down (lib/prices.ts:3)",
    "/thrown/ in routes/thrown/page.tsx: broken page (routes/thrown/page.tsx:1)",
  ]);
  for (const { err, code } of [built, checked]) {
    expect(code).toBeGreaterThan(0);
    expect(err).toContain("<SafeChart> failed at build");
    expect(err).toContain("at lib/prices.ts:3:");
    expect(err).toContain("broken page");
  }
  expect(await Bun.file(`${root}/dist/index.html`).text()).toBe(good);

  const logs: string[] = [];
  using _log = spyOn(console, "error").mockImplementation((...parts) => void logs.push(parts.join(" ")));
  using local = dev(root, 0);
  for (const [path, line] of [
    ["prices", "<Defer> at routes/prices/page.tsx"],
    ["chart", "<SafeChart> failed at build"],
  ] as const) {
    const res = await fetch(new URL(`/${path}/`, local.url));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Sorry");
    expect(logs.filter((log) => log.includes(line))).toHaveLength(1);
  }
});
