#!/usr/bin/env bun
import { watch, type FSWatcher } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { version } from "../package.json";
import { assetPrefix, devScript, manifestPath } from "./build";
import { asset, httpCache } from "./delivery";
import { devSite, liveReload } from "./dev";
import { init } from "./init";
import { match, serverRoutes, type Route } from "./live";
import { waterfall } from "./report";
import { runWorkers, worker } from "./workers";

const missing = new Response("Page not found", { status: 404, headers: { "Cache-Control": "no-store" } });
const methodError = new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });

async function build(root: string, fast = false) {
  using graph = new Bun.ModuleGraph();
  const { compile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
  return await graph.run(compile, root, { report: true, fast });
}

export async function publish(root: string, options?: { fast?: boolean }) {
  const start = performance.now();
  const dist = root + "/dist";
  const temp = root + "/.bloodjet-" + Bun.randomUUIDv7();
  const replace = await Bun.file(dist + manifestPath).exists();
  if (
    !replace &&
    (await stat(dist).then(
      () => true,
      () => false,
    ))
  ) {
    throw new Error("Refusing to overwrite a non-Bloodjet dist directory");
  }
  const files = await build(root, options?.fast);
  try {
    await Promise.all([...files].map(([name, data]) => Bun.write(temp + name, data)));
    if (!files.has(manifestPath)) await Bun.write(temp + manifestPath, "");
    if (replace) await rename(dist, temp + "-previous");
    try {
      await rename(temp, dist);
    } catch (error) {
      if (replace) await rename(temp + "-previous", dist);
      throw error;
    }
    if (replace) await rm(temp + "-previous", { recursive: true, force: true });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const pages = [...files.keys()].filter((path) => path.endsWith(".html")).length;
  console.log(
    `Bloodjet built ${pages} pages and ${files.size - pages - Number(files.has(manifestPath))} assets in ${Math.round(performance.now() - start)} ms`,
  );
}

function redirect(req: Request) {
  const url = new URL(req.url);
  return new Response(null, { status: 308, headers: { Location: url.pathname + "/" + url.search } });
}

function fileHeaders(key: string, revalidate = "no-cache") {
  return {
    "Content-Type": Bun.file(key).type,
    "Cache-Control": key.startsWith(assetPrefix) ? "public,max-age=31536000,immutable" : revalidate,
    "X-Content-Type-Options": "nosniff",
  };
}

// Bun prints a failed bundle once and then inspects it as an empty string, but its parts stay readable.
function describe(error: unknown) {
  const errors = error instanceof AggregateError && error.errors.length ? error.errors : [error];
  return errors.map((item) => Bun.inspect(item)).join("\n\n");
}

export function dev(root: string, port: number) {
  const site = devSite(root);
  const responses = new WeakMap<Blob, ReturnType<typeof asset>>();
  async function serve(req: Request, key: string, file: Blob) {
    const respond = await responses.getOrInsertComputed(file, () => asset(undefined, file, fileHeaders(key)));
    return respond(req);
  }
  // Open tabs learn about each new build, or the error that prevented it.
  const channel = "bloodjet";
  let checking = false;
  let recheck = false;
  let status = "";
  let timer: Timer | undefined;
  let watcher: FSWatcher | undefined;
  let logged: unknown;
  function log(error: unknown) {
    if (error !== logged) console.error(error);
    logged = error;
  }
  async function check() {
    if (checking) {
      recheck = true;
      return;
    }
    checking = true;
    try {
      do {
        recheck = false;
        const next = JSON.stringify(
          await site.check().then(
            ({ id, pub }) => ({ id, pub }),
            (error) => {
              log(error);
              return { error: describe(error) };
            },
          ),
        );
        if (next !== status) server.publish(channel, (status = next));
      } while (recheck);
    } finally {
      checking = false;
    }
  }
  const ignoredWatch = /^(?:dist|\.bloodjet-|\.vercel|\.git|node_modules|\.DS_Store)(?:[/\\]|$)/;
  function startWatching() {
    if (!timer) timer = setInterval(check, 1000);
    if (watcher) return;
    try {
      watcher = watch(root, { recursive: true }, (_, name) => {
        if (!name || !ignoredWatch.test(name)) void check();
      });
      watcher.on("error", () => {});
    } catch {}
  }
  function stopWatching() {
    clearInterval(timer);
    timer = undefined;
    watcher?.close();
    watcher = undefined;
  }
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    development: false,
    websocket: {
      open(ws) {
        ws.subscribe(channel);
        if (status) ws.send(status);
        startWatching();
        void check();
      },
      message() {},
      close() {
        if (server.subscriberCount(channel)) return;
        stopWatching();
        status = "";
      },
    },
    // Bun answers some failed bundles itself without calling its error handler.
    fetch: async (req) => {
      const response = await respond(req).catch(failed);
      // A tab compares this with the current build, in case an edit lands while it is still loading.
      if (response?.headers.get("Content-Type")?.startsWith("text/html")) {
        const headers = new Headers(response.headers);
        headers.set("Server-Timing", `bloodjet;desc="${builds.get(req) ?? ""}"`);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    },
  });
  const builds = new WeakMap<Request, string>();
  async function respond(req: Request) {
    const { pathname: path, searchParams, host } = new URL(req.url);
    if (path === devScript) {
      if (req.headers.get("upgrade") !== "websocket")
        return new Response(`(${liveReload})()`, {
          headers: { "Content-Type": "text/javascript", "Cache-Control": "no-store" },
        });
      // Build errors include source, so other sites cannot listen in.
      const allowed = URL.parse(req.headers.get("origin") ?? "")?.host === host;
      if (allowed && server.upgrade(req)) return;
      return new Response(null, { status: 403 });
    }
    if (path === manifestPath) return missing.clone();
    const cached = site.asset(path);
    const reads = req.method === "GET" || req.method === "HEAD";
    if (cached) return reads ? serve(req, path, cached) : methodError.clone();
    const snapshot = await site.load();
    builds.set(req, snapshot.id);
    const inspect = req.method === "GET" && searchParams.has("__bloodjet");
    if (inspect) req.headers.set("accept-encoding", "identity");
    const key = path.endsWith("/") ? path + "index.html" : path;
    const live = site.render(snapshot, path, req);
    if (live && !(inspect && path.endsWith("/"))) return live;
    const slash = match(snapshot.routes, path + "/");
    if (slash && (reads || req.method === "POST")) return redirect(req);
    if (!reads) return methodError.clone();
    if (snapshot.files.has(path + "/index.html")) return redirect(req);
    if (path.endsWith("/")) {
      if (inspect) {
        const page = live ? await live : snapshot.files.get(key);
        if (page)
          return new Response(
            (await page.text()).replace(
              "</head>",
              () => "<script>(" + waterfall.toString() + ")()</script></head>",
            ),
            { headers: fileHeaders(key, "no-store") },
          );
      }
    }
    const file =
      !path.endsWith("/index.html") && key !== "/404.html" && key !== "/500.html" && snapshot.files.get(key);
    if (file) return serve(req, key, file);
    const fallback = snapshot.files.get("/404.html");
    return fallback
      ? new Response(fallback, { status: 404, headers: fileHeaders("/404.html", "no-store") })
      : missing.clone();
  }
  function failed(error: unknown) {
    log(error);
    // The reload script replaces this page after the next successful build.
    return new Response(
      `<!doctype html><html data-bloodjet-error="${site.build()}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Bloodjet · Development error</title><pre role="alert">${Bun.escapeHTML(describe(error))}</pre><script type="module" src="${devScript}"></script>`,
      { status: 500, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } },
    );
  }
  // Bun exposes both stop() and synchronous disposal for a "using" declaration.
  const stop = server.stop.bind(server);
  server.stop = (force) => {
    stopWatching();
    return stop(force).finally(site.close);
  };
  Object.defineProperty(server, Symbol.dispose, { value: () => void server.stop(true) });
  return server;
}

export async function start(root: string, port: number, reusePort = false) {
  const dir = root + "/dist";
  if (!(await Bun.file(dir + "/index.html").exists())) throw new Error("Build the site first");
  const routes: Record<string, Record<string, (req: Bun.BunRequest) => Response | Promise<Response>>> = {};
  const allowedMethods: Record<string, string> = {};
  const allRoutes = await serverRoutes(root);
  const hasCatchAll = allRoutes.some((route) => route.path.includes("*"));
  const dynamic: Route[] = [];
  for (const route of allRoutes) {
    const { path, methods, allow } = route;
    // When catch-alls exist, dispatch all dynamic patterns through one precedence-aware matcher.
    if (path.includes("*") || (hasCatchAll && path.includes(":"))) {
      dynamic.push(route);
      continue;
    }
    routes[path] = {};
    if (allow !== undefined) allowedMethods[path] = allow;
    for (const [method, handle] of Object.entries(methods))
      routes[path][method] = (req) => {
        if (!path.includes(":") || !req.url.includes("%")) return handle(req, req.params);
        const found = match([route], new URL(req.url).pathname);
        return found ? handle(req, found.params) : fallback(req);
      };
    if (path !== "/" && path.endsWith("/")) routes[path.slice(0, -1)] = { GET: redirect, POST: redirect };
  }
  const cache = httpCache(root);
  const pending: { name: string; path: string; page: boolean }[] = [];
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    if (name === "404.html" || name === "500.html") continue;
    const page = name === "index.html" || name.endsWith("/index.html");
    const path = "/" + (page ? name.slice(0, -"index.html".length) : name);
    if (routes[path]) continue;
    pending.push({ name, path, page });
  }
  let nextIdx = 0;
  const loadConcurrency = Math.min(32, Math.max(1, pending.length));
  await Promise.all(
    Array.from({ length: loadConcurrency }, async () => {
      while (nextIdx < pending.length) {
        const { name, path, page } = pending[nextIdx++];
        routes[path] = { GET: await asset(cache, Bun.file(dir + "/" + name), fileHeaders("/" + name)) };
        if (page && path !== "/") routes[path.slice(0, -1)] = { GET: redirect };
      }
    }),
  );
  const page404 = Bun.file(dir + "/404.html");
  const fallback = (await page404.exists())
    ? await asset(cache, page404, fileHeaders("/404.html", "no-store"), 404)
    : () => missing.clone();
  const page500 = Bun.file(dir + "/500.html");
  const serverError = (await page500.exists())
    ? new Response(await page500.arrayBuffer(), { status: 500, headers: fileHeaders("/500.html", "no-store") })
    : new Response("Internal Server Error", { status: 500, headers: { "Cache-Control": "no-store" } });
  return Bun.serve({
    hostname: Bun.env.HOST ?? "127.0.0.1",
    port,
    reusePort,
    routes,
    // Slow data must not look like a dead connection.
    idleTimeout: 60,
    development: false,
    error(error) {
      console.error(error);
      return serverError.clone();
    },
    fetch(req) {
      if (dynamic.length) {
        const pathname = new URL(req.url).pathname;
        // Fixed routes own their exact address even for unsupported methods.
        if (Object.hasOwn(routes, pathname)) {
          const allow =
            allowedMethods[pathname] ??
            [...Object.keys(routes[pathname]), ...(routes[pathname].GET ? ["HEAD"] : [])].join(", ");
          return new Response(null, { status: 405, headers: { Allow: allow } });
        }
        const found = match(dynamic, pathname);
        if (found) {
          const verb = req.method === "HEAD" ? "GET" : req.method;
          const handle = found.route.methods[verb];
          if (handle) return handle(req, found.params);
          const allowed = Object.keys(found.route.methods);
          if (found.route.methods.GET) allowed.push("HEAD");
          return new Response(null, { status: 405, headers: { Allow: allowed.join(", ") } });
        }
        if (
          (req.method === "GET" || req.method === "HEAD" || req.method === "POST") &&
          match(dynamic, pathname + "/")
        )
          return redirect(req);
      }
      return req.method === "GET" || req.method === "HEAD" ? fallback(req) : methodError.clone();
    },
  });
}

function parseArgs(argv: string[]) {
  let engine = Bun.env.BLOODJET_ENGINE ?? "bun";
  let fast = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--engine") {
      engine = argv[++i] ?? "";
    } else if (arg.startsWith("--engine=")) {
      engine = arg.slice("--engine=".length);
    } else if (arg === "--fast") {
      fast = true;
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0], directory: positional[1] ?? ".", engine, fast };
}

if (import.meta.main) {
  const { command, directory, engine, fast } = parseArgs(Bun.argv.slice(2));
  const root = resolve(directory);
  const port = Number(Bun.env.PORT ?? 4381);
  if (command === "--version" || command === "-v") console.log(version);
  else if (command === "init") await init(directory);
  else if (
    !worker &&
    (command === "build" || command === "dev" || (command === "start" && engine !== "blood")) &&
    root !== process.cwd() &&
    (await Bun.file(root + "/tsconfig.json").exists()) &&
    !(await Bun.file(process.cwd() + "/tsconfig.json").exists())
  ) {
    // Bun reads tsconfig.json from the initial working directory, so re-launch with --cwd.
    const args = [
      process.execPath,
      "--cwd",
      root,
      ...process.execArgv,
      import.meta.path,
      command,
      root,
      "--engine",
      engine,
      ...(fast ? ["--fast"] : []),
    ];
    const child = Bun.spawn(args, {
      stdio: ["inherit", "inherit", "inherit"],
    });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGTERM", forward);
    process.on("SIGINT", forward);
    process.exitCode = await child.exited;
  } else if (command === "build") await publish(root, { fast });
  else if (command === "start" && engine !== "bun" && engine !== "blood") {
    console.error(`Unknown engine: ${engine} (expected "bun" or "blood")`);
    process.exitCode = 1;
  } else if (command === "start" && engine === "blood") {
    const { execBlood, startBlood } = await import("./blood");
    if (!Bun.env.WORKERS || Bun.env.WORKERS === "1") {
      await execBlood(root, port);
    }
    const server = await startBlood(root, port, Bun.env.WORKERS);
    const suffix = server.workers > 1 ? `  ${server.workers} processes` : "";
    console.log(`Bloodjet start (blood)  ${server.url}${suffix}`);
    const shutdown = () => void server.stop().then(() => process.exit());
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } else if (command === "start" && !worker && Bun.env.WORKERS) await runWorkers(Bun.env.WORKERS, port);
  else if (command === "dev" || command === "start") {
    const server = command === "dev" ? dev(root, port) : await start(root, port, worker);
    if (worker) process.send!({ ready: true });
    else console.log(`Bloodjet ${command}  ${server.url}`);
    // Let requests in progress finish when a host replaces this process.
    if (command === "start") process.once("SIGTERM", () => server.stop().then(() => process.exit()));
  } else {
    const help = `Bloodjet ${version}

Usage: bloodjet <command> [site-directory] [--engine bun|blood] [--fast]

  init    Create a starter site in an empty directory
  dev     Rebuild when site inputs change
  build   Write the site to dist/ (--fast uses Brotli Q9 for faster cold builds)
  start   Serve the built site

The site directory defaults to the current directory. Set PORT to override 4381.
On Linux, set WORKERS to a number or "max" to start one server process per CPU.
Pass --engine blood on static sites to serve dist/ with the experimental native Blood listener.`;
    if (!command || command === "--help" || command === "-h") console.log(help);
    else {
      console.error(`Unknown command: ${command}\n\n${help}`);
      process.exitCode = 1;
    }
  }
}
