#!/usr/bin/env bun
import { resolve } from "node:path";
import { version } from "../package.json";
import { assetPrefix, type Files, manifestPath, serverPages } from "./build";
import { asset, prepare } from "./delivery";

const missing = new Response("Page not found", { status: 404 });
const methodError = new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });

async function build(root: string, request?: Request) {
  using graph = new Bun.ModuleGraph();
  const { compile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
  return await graph.run(compile, root, request, !request);
}

export async function publish(root: string) {
  const start = performance.now();
  const files = await build(root);
  const dist = root + "/dist";
  const temp = root + "/.halftone-" + Bun.randomUUIDv7();
  const replace = await Bun.file(dist + manifestPath).exists();
  if (!replace && (await Bun.$`test -e ${dist}`.nothrow()).exitCode === 0) {
    throw new Error("Refusing to overwrite a non-Halftone dist directory");
  }
  try {
    await Promise.all([...files].map(([name, data]) => Bun.write(temp + name, data)));
    if (!files.has(manifestPath)) await Bun.write(temp + manifestPath, "");
    await prepare(root, files);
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

export function dev(root: string, port: number) {
  let files: Files = new Map();
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    development: false,
    routes: apiRoutes(root),
    async fetch(req) {
      if (req.method !== "GET" && req.method !== "HEAD") return methodError.clone();
      const path = new URL(req.url).pathname;
      if (path === manifestPath) return missing.clone();
      let snapshot = files;
      if (
        !path.startsWith(assetPrefix) &&
        !(path.includes(".") && !path.endsWith(".html") && files.has(path))
      ) {
        try {
          snapshot = await build(root, req);
          files = snapshot;
        } catch (error) {
          console.error(error);
          return new Response(String(error), { status: 500, headers: { "Cache-Control": "no-store" } });
        }
      }
      if (snapshot.has(path + "/index.html")) return redirect(req);
      const key = path.endsWith("/") ? path + "index.html" : path;
      const file = snapshot.get(key) ?? snapshot.get("/404.html");
      if (!file) return missing.clone();
      return new Response(file, {
        status: snapshot.has(key) && key !== "/404.html" ? 200 : 404,
        headers: {
          "Content-Type": snapshot.has(key) ? Bun.file(key).type : "text/html;charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    },
  });
}

export async function start(root: string, port: number) {
  const dir = root + "/dist";
  if (!(await Bun.file(dir + "/index.html").exists())) throw new Error("Build the site first");
  const routes = apiRoutes(root);
  const live = await serverPages(root);
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    const file = Bun.file(dir + "/" + name);
    const immutable = name.startsWith(assetPrefix.slice(1));
    if (name === "404.html") continue;
    const page = name === "index.html" || name.endsWith("/index.html");
    const path = "/" + (page ? name.slice(0, -"index.html".length) : name);
    const headers = {
      "Content-Type": file.type,
      "Cache-Control": immutable ? "public,max-age=31536000,immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff",
    };
    const GET = live.get("/" + name) ?? (await asset(root, file, headers));
    routes[path] = { GET };
    if (page && path !== "/") routes[path.slice(0, -1)] = { GET: redirect };
  }
  const page = Bun.file(dir + "/404.html");
  const fallback = (await page.exists())
    ? await asset(
        root,
        page,
        { "Content-Type": page.type, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" },
        404,
      )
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

  dev     Rebuild on each page request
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
