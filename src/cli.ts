#!/usr/bin/env bun
import { resolve } from "node:path";
import { version } from "../package.json";
import { assetPrefix, manifestPath, serverPages } from "./build";
import { asset, httpCache } from "./delivery";
import { devSite } from "./dev";
import { waterfall } from "./report";

const missing = new Response("Page not found", { status: 404, headers: { "Cache-Control": "no-store" } });
const methodError = new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });

async function build(root: string) {
  using graph = new Bun.ModuleGraph();
  const { compile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
  return await graph.run(compile, root, { report: true });
}

export async function publish(root: string) {
  const start = performance.now();
  const dist = root + "/dist";
  const temp = root + "/.halftone-" + Bun.randomUUIDv7();
  const replace = await Bun.file(dist + manifestPath).exists();
  if (!replace && (await Bun.$`test -e ${dist}`.nothrow()).exitCode === 0) {
    throw new Error("Refusing to overwrite a non-Halftone dist directory");
  }
  const files = await build(root);
  try {
    await Promise.all([...files].map(([name, data]) => Bun.write(temp + name, data)));
    if (!files.has(manifestPath)) await Bun.write(temp + manifestPath, "");
    if (replace) await Bun.$`mv ${dist} ${temp + "-previous"}`;
    try {
      await Bun.$`mv ${temp} ${dist}`;
    } catch (error) {
      if (replace) await Bun.$`mv ${temp + "-previous"} ${dist}`;
      throw error;
    }
    if (replace) await Bun.$`rm -rf ${temp + "-previous"}`;
  } finally {
    await Bun.$`rm -rf ${temp}`;
  }
  const pages = [...files.keys()].filter((path) => path.endsWith(".html")).length;
  console.log(
    `Built ${pages} pages and ${files.size - pages - Number(files.has(manifestPath))} assets in ${Math.round(performance.now() - start)} ms`,
  );
}

function apiRoutes(root: string) {
  const routes: Record<string, { GET: Response | ((req: Request) => Response | Promise<Response>) }> = {};
  for (const name of new Bun.Glob("api/*.ts").scanSync({ cwd: root })) {
    if (!/^api\/[a-z0-9-]+\.ts$/.test(name)) continue;
    routes["/" + name.slice(0, -3)] = {
      GET: async (req) => (await import(`${root}/${name}`)).GET(req),
    };
  }
  return routes;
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

export function dev(root: string, port: number) {
  const site = devSite(root);
  const responses = new WeakMap<Blob, ReturnType<typeof asset>>();
  async function serve(req: Request, key: string, file: Blob) {
    const respond = await responses.getOrInsertComputed(file, () => asset(undefined, file, fileHeaders(key)));
    return respond(req);
  }
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    development: false,
    routes: apiRoutes(root),
    error(error) {
      console.error(error);
      return new Response(String(error), { status: 500, headers: { "Cache-Control": "no-store" } });
    },
    async fetch(req) {
      if (req.method !== "GET" && req.method !== "HEAD") return methodError.clone();
      const { pathname: path, searchParams } = new URL(req.url);
      if (path === manifestPath) return missing.clone();
      const cached = site.asset(path);
      if (cached) return serve(req, path, cached);
      const snapshot = await site.load();
      if (snapshot.files.has(path + "/index.html")) return redirect(req);
      const key = path.endsWith("/") ? path + "index.html" : path;
      if (path.endsWith("/")) {
        const inspect = req.method === "GET" && searchParams.has("__halftone");
        if (inspect) req.headers.set("accept-encoding", "identity");
        const live = site.render(snapshot, key, req);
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
        if (live) return live;
      }
      const file = !path.endsWith("/index.html") && key !== "/404.html" && snapshot.files.get(key);
      if (file) return serve(req, key, file);
      const fallback = snapshot.files.get("/404.html");
      return fallback
        ? new Response(fallback, { status: 404, headers: fileHeaders("/404.html", "no-store") })
        : missing.clone();
    },
  });
  // Bun exposes both stop() and synchronous disposal for a "using" declaration.
  const stop = server.stop.bind(server);
  server.stop = (force) => stop(force).finally(site.close);
  Object.defineProperty(server, Symbol.dispose, { value: () => void server.stop(true) });
  return server;
}

export async function start(root: string, port: number) {
  const dir = root + "/dist";
  if (!(await Bun.file(dir + "/index.html").exists())) throw new Error("Build the site first");
  const routes = apiRoutes(root);
  const live = await serverPages(root);
  const cache = httpCache(root);
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    const file = Bun.file(dir + "/" + name);
    if (name === "404.html") continue;
    const page = name === "index.html" || name.endsWith("/index.html");
    const path = "/" + (page ? name.slice(0, -"index.html".length) : name);
    const GET = live.get("/" + name) ?? (await asset(cache, file, fileHeaders("/" + name)));
    routes[path] = { GET };
    if (page && path !== "/") routes[path.slice(0, -1)] = { GET: redirect };
  }
  const page = Bun.file(dir + "/404.html");
  const fallback = (await page.exists())
    ? await asset(cache, page, fileHeaders("/404.html", "no-store"), 404)
    : () => missing.clone();
  return Bun.serve({
    hostname: Bun.env.HOST ?? "127.0.0.1",
    port,
    routes,
    development: false,
    error(error) {
      console.error(error);
      return new Response("Internal Server Error", { status: 500, headers: { "Cache-Control": "no-store" } });
    },
    fetch(req) {
      return req.method === "GET" || req.method === "HEAD" ? fallback(req) : methodError.clone();
    },
  });
}

if (import.meta.main) {
  const [, , command, directory = "."] = Bun.argv;
  const root = resolve(directory);
  const port = Number(Bun.env.PORT ?? 4381);
  if (command === "--version" || command === "-v") console.log(version);
  else if (command === "build") await publish(root);
  else if (command === "dev" || command === "start") {
    const server = command === "dev" ? dev(root, port) : await start(root, port);
    console.log(`Halftone ${command}  ${server.url}`);
  } else {
    const help = `Halftone ${version}

Usage: halftone <command> [site-directory]

  dev     Rebuild when site inputs change
  build   Write the site to dist/
  start   Serve the built site

The site directory defaults to the current directory. Set PORT to override 4381.`;
    if (!command || command === "--help" || command === "-h") console.log(help);
    else {
      console.error(`Unknown command: ${command}\n\n${help}`);
      process.exitCode = 1;
    }
  }
}
