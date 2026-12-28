import { loadBuiltCssModules } from "../styles/loaded-css";
import { realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { Site } from "../index";
import { jsxPrecompilePlugin } from "../core/jsx-precompile";
import { scanEndpoints } from "../routing/endpoints";
import { toMarkdownPath } from "../routing/negotiate";
import { errorOutputs, errorPages, isStaticProtected, manifestPath, type Manifest } from "../core/constants";
import { filename, outputToPath } from "../routing/route-match";
import { resolveSiteEntry } from "../site/load";
import { createMiddlewareMatcher, resolveMiddleware, type ResolvedConfig } from "../routing/rules";

const TARGETS = ["static", "server", "docker", "binary", "vercel"] as const;
export type DeployTarget = (typeof TARGETS)[number];

export interface DeployOptions {
  root: string;
  distDir: string;
  site: Site;
  config: ResolvedConfig;
  target: string;
  outfile?: string;
  cross?: string;
  compile?: boolean;
  allowStaticFallback?: boolean;
  baseImage?: string;
  port?: number;
  outDir?: string;
  runtime?: string;
  regions?: string[];
  maxDuration?: number;
  quiet?: boolean;
}

export interface DeployResult {
  target: DeployTarget;
  outDir: string;
  files?: string[];
  warnings?: string[];
}

const HTTP_RE = /^https?:\/\//i;
const MUTATING = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const writeJson = (p: string, v: unknown) => Bun.write(p, JSON.stringify(v, null, 2) + "\n");
const scanDist = (cwd: string) =>
  [...new Bun.Glob("**/*").scanSync({ cwd, dot: true })].map((n) => "/" + n.replaceAll("\\", "/")).sort();
const copyKeys = (src: string, dst: string, keys: string[]) =>
  Promise.all(keys.map((k) => Bun.write(resolve(dst, k.slice(1)), Bun.file(resolve(src, k.slice(1))))));

function realPathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // Path may not exist on disk yet (e.g. generated entry file); fall back to logical path.
    return p;
  }
}

function relImport(fromFile: string, toFile: string): string {
  const realDir = realPathOrSelf(dirname(fromFile));
  const realTarget = realPathOrSelf(toFile);
  const rel = relative(realDir, realTarget).replaceAll("\\", "/");
  if (isAbsolute(rel) || /^[a-zA-Z]:\//.test(rel)) return realTarget.replaceAll("\\", "/");
  return rel.startsWith(".") ? rel : "./" + rel;
}

function toVercelRegex(pattern: string): string {
  if (pattern === "/") return "^/$";
  const parts = pattern
    .slice(1)
    .split("/")
    .map((seg) =>
      seg[0] === "*"
        ? seg[1]
          ? `(?<${seg.slice(1)}>.*)`
          : "(.*)"
        : seg[0] === ":"
          ? `(?<${seg.slice(1)}>[^/]+)`
          : escRe(seg),
    );
  return "^/" + parts.join("/") + "$";
}

function toVercelDest(tpl: string, bp: string): string {
  return (bp && tpl[0] === "/" ? bp + tpl : tpl).replace(/:([a-zA-Z_]\w*)/g, "$$$1");
}

// Everything but `path` and the bare object keeps Bun's own value inside the bundle.
const ownMeta = Object.fromEntries(
  ["dir", "dirname", "env", "file", "filename", "main", "require", "resolve", "resolveSync", "url"].map((key) => [
    `import.meta.${key}`,
    `import.meta.${key}`,
  ]),
);

/** Fix `island()` / `enhance()` IDs to site-relative paths at bundle/compile time. */
function islandIdPlugin(root: string, distDir: string): Bun.BunPlugin {
  const normRoot = realpathSync(root).replaceAll("\\", "/");
  const normDist = realpathSync(distDir).replaceAll("\\", "/");
  const toStable = (abs: string) => {
    const n = realpathSync(abs).replaceAll("\\", "/");
    return n.startsWith(normRoot + "/") ? n.slice(normRoot.length) : n;
  };
  const cssModules = loadBuiltCssModules(distDir);
  return {
    name: "bloodjet-stable-island-ids",
    setup(build) {
      if (cssModules)
        build.onLoad({ filter: /\.module\.css$/ }, (args) => {
          const classMap = cssModules[toStable(args.path).slice(1)];
          return classMap ? { contents: `export default ${JSON.stringify(classMap)};`, loader: "js" } : undefined;
        });
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        const p = args.path.replaceAll("\\", "/");
        if (
          !p.startsWith(normRoot + "/") ||
          p.includes("/node_modules/") ||
          p.includes("/.bloodjet/") ||
          p.startsWith(normDist + "/")
        )
          return;
        const text = await Bun.file(args.path).text();
        if (!text.includes("import.meta")) return;
        const id = toStable(args.path);
        const clients: Record<string, string> = {};
        for (const [, , spec] of text.matchAll(/,\s*(["'])([^"'\n]+)\1\s*,?\s*\)/g)) {
          try {
            clients[spec] = toStable(Bun.resolveSync(spec, dirname(args.path)));
          } catch {
            // The last string argument of some other call, not a file.
          }
        }
        const meta = JSON.stringify({ path: id, dir: dirname(id), clients });
        const ext = p.slice(p.lastIndexOf(".") + 1);
        const code = new Bun.Transpiler({
          loader: ext === "tsx" || ext === "ts" || ext === "jsx" ? ext : "js",
          target: "bun",
          define: { ...ownMeta, "import.meta.path": JSON.stringify(id), "import.meta": "__bj_meta" },
          tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__bj_h", jsxFragmentFactory: "__bj_f" } },
        }).transformSync(text);
        const jsx = 'import { h as __bj_h, Fragment as __bj_f } from "preact";\n';
        return { contents: `${jsx}const __bj_meta = ${meta};\n${code}`, loader: "js" };
      });
    },
  };
}

async function analyze(root: string, distDir: string, site: Site, config: ResolvedConfig) {
  let entry: string | undefined;
  let srcDir = root;
  try {
    ({ entry, srcDir } = resolveSiteEntry(root));
  } catch {
    // routes/-only sites have no site.tsx entry; fall back to root as srcDir.
  }
  const endpoints = scanEndpoints(root, srcDir);
  const pages = site.pages ?? [];
  const livePages = pages.filter((p) => typeof p.render === "function").map((p) => p.path);
  const mw = site.middleware
    ? createMiddlewareMatcher(
        typeof site.middleware === "object" && site.middleware ? site.middleware.match : undefined,
      )
    : null;
  const protectedStatic = mw
    ? pages.filter((p) => !p.render && !errorPages.has(p.path) && mw(p.path)).map((p) => p.path)
    : [];
  const personalOutputs = new Set<string>();
  const personalPages: string[] = [];
  const mf = Bun.file(resolve(distDir, manifestPath.slice(1)));
  if ((await mf.exists()) && mf.size > 0) {
    try {
      const parsed = (await mf.json()) as Manifest;
      for (const [out, route] of Object.entries(parsed.routes ?? {})) {
        if (route.personal) {
          personalOutputs.add(out);
          personalPages.push(outputToPath(out, config.trailingSlash));
        }
      }
    } catch {
      // Static-only or corrupt manifest JSON has no <Personal> routes to classify.
    }
  }
  const runtimeOutputs = new Set<string>(personalOutputs);
  for (const page of pages) {
    if (errorPages.has(page.path)) continue;
    const out = filename(page.path);
    if (typeof page.render === "function" || personalOutputs.has(out)) {
      runtimeOutputs.add(out);
      runtimeOutputs.add(toMarkdownPath(page.path));
    }
  }
  const rules = [...(site.redirects ?? []), ...(site.headers ?? []), ...(site.rewrites ?? [])];
  const hasCond = rules.some((r) => !!r.when || ("to" in r && HTTP_RE.test(r.to)));
  const runtime =
    livePages.length > 0 || personalPages.length > 0 || endpoints.length > 0 || !!site.middleware || hasCond;
  return { entry, endpoints, livePages, protectedStatic, runtimeOutputs, personalPages, mw, hasCond, runtime };
}

type Info = Awaited<ReturnType<typeof analyze>>;

function moduleImports(entryPath: string, info: Info) {
  const lines = info.entry ? [`import site from ${JSON.stringify(relImport(entryPath, info.entry))};`] : [];
  const eps = info.endpoints.map((ep, i) => {
    lines.push(`import * as e${i} from ${JSON.stringify(relImport(entryPath, resolve(ep.dir, ep.name)))};`);
    return `{name:${JSON.stringify(ep.name)},module:e${i}}`;
  });
  return { lines, siteRef: info.entry ? "site" : "undefined", epsExpr: `[${eps.join(",")}]` };
}

async function bundleEntry(
  o: DeployOptions,
  name: string,
  source: string,
  buildOpts: Partial<Bun.BuildConfig>,
  run = true,
) {
  const entry = resolve(o.root, `.bloodjet/${name}-entry.ts`);
  await Bun.write(entry, source);
  if (!run) return;
  const res = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    minify: true,
    external: ["sharp"],
    plugins: [islandIdPlugin(o.root, o.distDir), jsxPrecompilePlugin()],
    ...buildOpts,
  });
  if (!res.success) throw new Error(`${name} target failed:\n${res.logs.map((l) => l.message).join("\n")}`);
}

function serverEntrySource(entry: string, info: Info, rootExpr: string, extra: string[], filesField: string): string {
  const { lines, siteRef, epsExpr } = moduleImports(entry, info);
  const serveSpec = JSON.stringify(relImport(entry, resolve(import.meta.dir, "../server/serve.ts")));
  const workersSpec = JSON.stringify(relImport(entry, resolve(import.meta.dir, "../server/workers.ts")));
  return [
    `import { start } from ${serveSpec};`,
    `import { serve } from ${workersSpec};`,
    ...lines,
    ...extra,
    `const port = Number(Bun.env.PORT ?? 4381);`,
    `await serve(port, (reuse) =>`,
    `  start(${rootExpr}, port, reuse, { site: ${siteRef}, ${filesField}endpoints: ${epsExpr} }));`,
    ``,
  ].join("\n");
}

async function buildDocker(o: DeployOptions, info: Info): Promise<DeployResult> {
  const outDir = resolve(o.root, o.outDir ?? ".bloodjet/docker");
  const img = o.baseImage ?? "oven/bun:1.5-slim";
  const port = o.port ?? 4381;
  const d = o.config.distDir;
  const entry = resolve(o.root, ".bloodjet/docker-entry.ts");
  const rootExpr = `([import.meta.dir, process.cwd(), resolve(import.meta.dir, "../..")].find((p) => existsSync(resolve(p, ${JSON.stringify(d + "/index.html")}))) ?? import.meta.dir)`;
  const src = serverEntrySource(
    entry,
    info,
    rootExpr,
    ['import { existsSync } from "node:fs";', 'import { resolve } from "node:path";'],
    "",
  );
  await bundleEntry(o, "docker", src, { format: "esm", outdir: outDir, naming: "server.js" });
  const hp = JSON.stringify((o.config.basePath || "") + "/_bloodjet/health");
  const hc =
    `fetch("http://127.0.0.1:"+(process.env.PORT||"${port}")+${hp})` +
    `.then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`;
  await mkdir(resolve(o.root, ".bloodjet-cache/http"), { recursive: true });
  const df = resolve(outDir, "Dockerfile");
  const di = resolve(outDir, "Dockerfile.dockerignore");
  await Promise.all([
    Bun.write(
      df,
      [
        `# syntax=docker/dockerfile:1`,
        `FROM ${img} AS build`,
        `WORKDIR /app`,
        `COPY package.json bun.lock* ./`,
        `RUN bun install --frozen-lockfile`,
        `COPY . .`,
        `RUN bun node_modules/.bin/bloodjet build . --target docker`,
        `FROM ${img} AS runner`,
        `WORKDIR /app`,
        `ENV NODE_ENV=production HOST=0.0.0.0 PORT=${port}`,
        `COPY --from=build --chown=bun:bun /app/${d} ./${d}`,
        `COPY --from=build --chown=bun:bun /app/.bloodjet-cache/http ./.bloodjet-cache/http`,
        `COPY --from=build --chown=bun:bun /app/.bloodjet/docker/server.js ./server.js`,
        `USER bun`,
        `EXPOSE ${port}`,
        `STOPSIGNAL SIGTERM`,
        `HEALTHCHECK --timeout=5s CMD ["bun","-e",${JSON.stringify(hc)}]`,
        `CMD ["bun","server.js"]`,
        ``,
      ].join("\n"),
    ),
    Bun.write(di, `node_modules\n.git\n.DS_Store\n.env\n.env.*\n*.log\n.bloodjet*\n.vercel\ndist-binary\ntest\n${d}\n`),
  ]);
  return { target: "docker", outDir, files: [df, di, resolve(outDir, "server.js")] };
}

async function buildBinary(o: DeployOptions, info: Info): Promise<DeployResult> {
  const rawOut = resolve(o.root, o.outfile ?? "dist-binary/bloodjet-app");
  const out =
    process.platform === "win32" && !o.cross && !rawOut.toLowerCase().endsWith(".exe") ? rawOut + ".exe" : rawOut;
  const entry = resolve(o.root, ".bloodjet/binary-entry.ts");
  const keys = scanDist(o.distDir);
  if (!keys.includes("/index.html")) throw new Error(`binary target: missing /index.html in ${o.distDir}`);
  const imps = keys.map((k, i) => {
    const spec = JSON.stringify(relImport(entry, resolve(o.distDir, k.slice(1))));
    return `import f${i} from ${spec} with {type:"file"};`;
  });
  const pairs = keys.map((k, i) => `[${JSON.stringify(k)},Bun.file(f${i})]`).join(",");
  const src = serverEntrySource(
    entry,
    info,
    `""`,
    [...imps, `const files = new Map<string, Blob>([${pairs}]);`],
    "files, ",
  );
  if (o.compile !== false) await mkdir(dirname(out), { recursive: true });
  const compile = (o.cross ? { outfile: out, target: o.cross } : { outfile: out }) as Bun.BuildConfig["compile"];
  await bundleEntry(o, "binary", src, { compile }, o.compile !== false);
  return { target: "binary", outDir: dirname(out), files: [out] };
}

async function buildVercel(o: DeployOptions, info: Info): Promise<DeployResult> {
  const outDir = resolve(o.root, o.outDir ?? ".vercel/output");
  const bp = o.config.basePath;
  await rm(outDir, { recursive: true, force: true });
  const pub: string[] = [];
  const priv: string[] = [];
  for (const k of scanDist(o.distDir)) {
    if (k === manifestPath) {
      priv.push(k);
      continue;
    }
    const pg = k === "/index.html" ? "/" : k.endsWith("/index.html") ? k.slice(0, -10) : k;
    const guarded =
      info.runtimeOutputs.has(k) || (!!info.mw && isStaticProtected(k, o.config.localAssetPrefix) && info.mw(pg));
    if (guarded || errorOutputs.has(k) || k === "/index.html") priv.push(k);
    if (!guarded) pub.push(k);
  }
  await copyKeys(o.distDir, bp ? resolve(outDir, "static", bp.slice(1)) : resolve(outDir, "static"), pub);
  const assetPath = (bp + o.config.localAssetPrefix).replace(/\/+$/, "");
  const routes: Record<string, unknown>[] = [
    {
      src: `^${escRe(assetPath)}/(.+)$`,
      headers: { "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
      continue: true,
    },
    {
      src: "^(.*\\.md)$",
      headers: { "Content-Type": "text/markdown; charset=utf-8", "X-Robots-Tag": "noindex" },
      continue: true,
    },
  ];
  for (const r of o.site.redirects ?? []) {
    if (!r.when) {
      routes.push({
        src: toVercelRegex(bp + r.from),
        status: r.status ?? 307,
        headers: { Location: toVercelDest(r.to, bp) },
      });
    }
  }
  for (const h of o.site.headers ?? []) {
    if (!h.when) routes.push({ src: toVercelRegex(bp + h.match), headers: { ...h.set }, continue: true });
  }
  for (const rw of o.site.rewrites ?? []) {
    if (!rw.when && !HTTP_RE.test(rw.to)) {
      routes.push({ src: toVercelRegex(bp + rw.from), dest: toVercelDest(rw.to, bp) });
    }
  }
  routes.push({ src: `^${escRe(bp)}(/.+)/index\\.md$`, status: 308, headers: { Location: `${bp}$1.md` } });
  if (info.runtime) {
    routes.push({ src: bp ? `^${escRe(bp)}(?:/.*)?$` : "/(.*)", methods: MUTATING, dest: "/index" });
    for (const r of [...(o.site.redirects ?? []), ...(o.site.rewrites ?? [])]) {
      if (r.when || HTTP_RE.test(r.to)) routes.push({ src: toVercelRegex(bp + r.from), dest: "/index" });
    }
  } else {
    routes.push({ src: "/(.*)", methods: MUTATING, status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const pubPages = pub.filter((k) => k !== "/index.html" && k.endsWith("/index.html"));
  const addSlashRule = (noSlash: string, destFile: string) => {
    if (o.config.trailingSlash) {
      routes.push({ src: `^${escRe(noSlash)}$`, status: 308, headers: { Location: noSlash + "/" } });
    } else {
      routes.push(
        { src: `^${escRe(noSlash)}/$`, status: 308, headers: { Location: noSlash } },
        { src: `^${escRe(noSlash)}$`, dest: destFile },
      );
    }
  };
  if (bp && pub.includes("/index.html")) addSlashRule(bp, bp + "/index.html");
  for (const k of pubPages) addSlashRule(bp + k.slice(0, -11), bp + k);
  routes.push({ handle: "filesystem" });
  if (info.runtime) {
    const fDir = resolve(outDir, "functions/index.func");
    const entry = resolve(o.root, ".bloodjet/vercel-entry.ts");
    await copyKeys(o.distDir, resolve(fDir, "_dist"), priv);
    const { lines, siteRef, epsExpr } = moduleImports(entry, info);
    const serveSpec = JSON.stringify(relImport(entry, resolve(import.meta.dir, "../server/serve.ts")));
    const src = [
      `import { resolve } from "node:path";`,
      `import { createAppHandler } from ${serveSpec};`,
      ...lines,
      `const d = resolve(import.meta.dir, "_dist");`,
      `const keys: string[] = ${JSON.stringify(priv)};`,
      `const files = new Map<string, Blob>(keys.map((k) => [k, Bun.file(resolve(d, k.slice(1)))]));`,
      `let app: ReturnType<typeof createAppHandler> | undefined;`,
      `export default {`,
      `  async fetch(req: Request) {`,
      `    app ??= createAppHandler({`,
      `      site: ${siteRef}, files, endpoints: ${epsExpr}, root: import.meta.dir, nativeRoutes: false,`,
      `    });`,
      `    return (await app).fetch(req);`,
      `  },`,
      `};`,
      ``,
    ].join("\n");
    await bundleEntry(o, "vercel", src, { format: "esm", outdir: fDir, naming: "index.js" });
    const vc = {
      runtime: o.runtime ?? "bun1.x",
      handler: "index.js",
      launcherType: "Nodejs",
      supportsResponseStreaming: true,
      ...(o.regions ? { regions: o.regions } : {}),
      ...(o.maxDuration !== undefined ? { maxDuration: o.maxDuration } : {}),
    };
    await Promise.all([
      writeJson(resolve(fDir, ".vc-config.json"), vc),
      Bun.write(resolve(fDir, "package.json"), '{"type":"module"}\n'),
    ]);
    routes.push({ src: bp ? `^${escRe(bp)}(?:/.*)?$` : "/(.*)", dest: "/index" });
    if (bp && pub.includes("/404.html")) routes.push({ src: "/(.*)", status: 404, dest: `${bp}/404.html` });
  } else if (pub.includes("/404.html")) {
    routes.push({ src: "/(.*)", status: 404, dest: `${bp}/404.html` });
  }
  await writeJson(resolve(outDir, "config.json"), { version: 3, routes });
  return { target: "vercel", outDir };
}

/** Emit deployment artifacts for static, server, docker, binary, or vercel targets. */
export async function runDeployTarget(o: DeployOptions): Promise<DeployResult> {
  if (!TARGETS.includes(o.target as DeployTarget)) {
    throw new Error(`Unknown deploy target "${o.target}". Expected: ${TARGETS.join(", ")}.`);
  }
  const target = o.target as DeployTarget;
  const info = await analyze(o.root, o.distDir, o.site, o.config);
  if (target === "static") {
    if (info.protectedStatic.length) {
      throw new Error(
        `Site.middleware covers static page(s) (${info.protectedStatic.join(", ")}), ` +
          `which --target static cannot protect.`,
      );
    }
    const reasons: string[] = [];
    if (info.personalPages.length) reasons.push(`<Personal> pages (${info.personalPages.join(", ")})`);
    if (info.livePages.length) reasons.push(`live pages (${info.livePages.join(", ")})`);
    if (info.endpoints.length) {
      reasons.push(`api/ routes (${info.endpoints.map((e) => "/" + e.name.slice(0, -3)).join(", ")})`);
    }
    if (info.hasCond) reasons.push("conditional or proxy rules");
    if (reasons.length) {
      const msg =
        `static target cannot run ${reasons.join(", ")}. ` +
        `Use "bloodjet start", --target docker/binary/vercel, or --allow-static-fallback.`;
      if (!o.allowStaticFallback) throw new Error(msg);
      if (!o.quiet) console.warn(`[bloodjet] ${msg}`);
      return { target, outDir: o.distDir, warnings: [msg] };
    }
    return { target, outDir: o.distDir };
  }
  if (target === "server") return { target, outDir: o.distDir };
  return target === "docker" ? buildDocker(o, info) : target === "binary" ? buildBinary(o, info) : buildVercel(o, info);
}
