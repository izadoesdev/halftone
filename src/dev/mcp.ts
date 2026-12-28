import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { version } from "../../package.json";
import { auditSite, scanHtml } from "../check/check";
import type { PagePanelData } from "./panel";
import { filename, isValidRoutePath } from "../routing/route-match";
import type { Snapshot } from "./site";
import { createMcpHandler, defineTool } from "../batteries/mcp";

export interface DevRequestLog {
  ts: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  contentType: string;
  requestId?: unknown;
  route?: unknown;
  render?: unknown;
  cache?: unknown;
  traceId?: unknown;
  event?: Record<string, unknown>;
}
export interface DevErrorEntry {
  kind: "build" | "runtime";
  ts: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  why?: string;
  fix?: string;
  link?: string;
}
export interface DevMcpState {
  root: string;
  port: number;
  getSnapshot: (complete?: boolean, priority?: ReadonlySet<string>) => Promise<Snapshot | null>;
  getBuildError: () => DevErrorEntry | null;
  getRuntimeErrors: () => DevErrorEntry[];
  getRecentRequests: () => DevRequestLog[];
  lastPages?: Map<string, LastDevPage>;
  hidePanel?: () => void;
}
export interface DevCacheEvent {
  ts: string;
  kind: string;
  outcome: string;
  key: string;
  reason: string;
  ageMs?: number;
  ttlMs?: number;
  tags?: string[];
}
export interface LastDevPage {
  s: number;
  raw: Promise<ArrayBuffer>;
  enc: string | null;
  ev: DevCacheEvent[];
  err?: DevErrorEntry | null;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

import { formatServerTiming, parseErrorLocation } from "../core/constants";
export { formatServerTiming, parseErrorLocation };

const isLoopbackUrl = (raw: string, expectedPort: number, requireHttp = false) => {
  const u = URL.parse(raw);
  if (!u || (requireHttp && u.protocol !== "http:" && u.protocol !== "https:")) return false;
  const host = u.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host) && !host.endsWith(".localhost")) return false;
  return (u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80) === expectedPort;
};

export function isLoopbackDevRequest(req: Request, expectedPort: number): boolean {
  const host = req.headers.get("host");
  if (!host || !isLoopbackUrl(`http://${host}`, expectedPort)) return false;
  const origin = req.headers.get("origin");
  return !origin || isLoopbackUrl(origin, expectedPort, true);
}

const DOCS_DIR = resolve(import.meta.dir, "../../docs");

async function readBundledDocs(topic?: string, query?: string) {
  const names = [...new Bun.Glob("*.md").scanSync({ cwd: DOCS_DIR })].sort();
  if (topic) {
    const clean = topic.replace(/\.md$/, "").replace(/[^a-z0-9-]/gi, "");
    const file = Bun.file(join(DOCS_DIR, `${clean}.md`));
    if (!(await file.exists())) return { available: names, error: `Unknown doc topic "${topic}".` };
    return { topic: clean, file: `docs/${clean}.md`, content: await file.text() };
  }
  if (query) {
    const q = query.toLowerCase(),
      matches: { file: string; snippet: string }[] = [];
    for (const name of names) {
      const text = await Bun.file(join(DOCS_DIR, name)).text(),
        idx = text.toLowerCase().indexOf(q);
      if (idx !== -1)
        matches.push({
          file: `docs/${name}`,
          snippet: text.slice(Math.max(0, idx - 120), Math.min(text.length, idx + 480)),
        });
    }
    return { query, matches, available: names };
  }
  return {
    version,
    available: names.map((n) => n.replace(/\.md$/, "")),
    index: await Bun.file(join(DOCS_DIR, "index.md")).text(),
  };
}

const EMPTY_OBJ = { type: "object" as const, additionalProperties: false };

const buildGz = async (o: Parameters<typeof Bun.build>[0]) => {
  const r = await Bun.build({ target: "browser", minify: true, ...o }).catch(() => null);
  return r?.outputs[0] ? gzipSync(await r.outputs[0].arrayBuffer()).byteLength : 0;
};
let preactRuntimeBytes: Promise<number> | undefined;
const CACHE_LABELS: Record<string, string> = {
  hit: "Served from cache",
  stale: "Served stale",
  miss: "Rendered fresh",
  static: "Prebuilt HTML",
  shared: "Cached on visit",
  live: "Each visit",
  error: "Error",
};

const stripTrailingSlash = (path: string) => path.replace(/\/+$/, "") || "/";

function initialJsBytes(snap: Snapshot, html: string) {
  let bytes = 0;
  for (const m of html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)) {
    const local = m[1].replace(snap.config.publicAssetPrefix, snap.config.localAssetPrefix);
    if (local.endsWith("/dev.js")) continue;
    const file = snap.files.get(local);
    if (!file) return;
    bytes += file.size;
  }
  return bytes;
}

async function inspectDevPage(state: DevMcpState, rawPath: string, summary = false): Promise<PagePanelData> {
  const path = rawPath.split("?")[0] || "/";
  const snap = await state.getSnapshot(false, new Set([path]));
  const last = state.lastPages?.get(path);
  const basePath = snap?.config.basePath;
  const effectivePath = basePath && path.startsWith(basePath) ? path.slice(basePath.length) || "/" : path;
  const normalizedPath = stripTrailingSlash(effectivePath);
  if (snap?.ensure && !(last && last.s >= 400)) await snap.ensure(effectivePath);

  const site = snap?.site;
  const page = site?.pages?.find((candidate) => {
    const pattern = stripTrailingSlash(candidate.path);
    return (
      pattern === normalizedPath ||
      (pattern.includes("[") && RegExp("^" + pattern.replace(/\[.*?\]/g, "[^/]+") + "$").test(normalizedPath))
    );
  });
  const targetPath = page?.path ?? normalizedPath;
  const outputPath = isValidRoutePath(targetPath) ? filename(targetPath) : "";
  const pageMeta = outputPath ? snap?.pageMeta?.get(outputPath) : undefined;
  const modeReason = page && snap?.modeReasons?.get(page.path);
  const routeFile = snap?.routeManifest?.routes.find((route) => route.id === page?.path)?.file;
  const errorReason = !snap
    ? "Build error"
    : last && last.s >= 400
      ? last.err
        ? "Runtime error"
        : "HTTP " + last.s
      : !page && !snap.files.has(outputPath)
        ? "Not found"
        : "";
  const liveReason = modeReason?.startsWith("live")
    ? modeReason.slice(6)
    : page?.render
      ? "render()"
      : pageMeta?.personal
        ? "<Personal>"
        : snap?.middleware && snap.mwMatches?.(effectivePath)
          ? "middleware"
          : "";
  const [mode, reason]: [PagePanelData["mode"], string] = errorReason
    ? ["error", errorReason]
    : page?.revalidate
      ? ["shared", `Every ${page.revalidate} s`]
      : liveReason
        ? ["live", liveReason]
        : ["static", ""];
  const error = last?.err ?? (!snap || (last && last.s >= 500) ? state.getBuildError() : null);
  const toRelative = (filePath: string) => relative(state.root, filePath).replace(/\\/g, "/");
  const sourceFile = error?.file ? toRelative(error.file) : (routeFile ?? (snap?.entry ? toRelative(snap.entry) : ""));
  let sourceLine = error?.line;
  if (!sourceLine && !summary && sourceFile && (routeFile || page)) {
    const sourceText = await Bun.file(join(state.root, sourceFile))
      .text()
      .catch(() => "");
    const pagePath = page?.path ?? "";
    const matchIndex = sourceText
      .split("\n")
      .findIndex((line) =>
        routeFile
          ? /revalidate|live|render|action|default|<Personal/.test(line)
          : line.includes("path:") && (line.includes(`"${pagePath}"`) || line.includes(`'${pagePath}'`)),
      );
    sourceLine = matchIndex + 1 || undefined;
  }

  const events = last?.ev ?? [];
  const pageEvent = events.findLast((event) => event.kind === "page");
  const dataEvents = events.flatMap((event) => {
    if (event.kind !== "data") return [];
    const label = CACHE_LABELS[event.outcome] ?? event.outcome;
    const age = event.ageMs != null && event.outcome !== "miss" ? `, ${Math.round(event.ageMs / 1e3)}s` : "";
    return [`${event.key}: ${label}${age}`];
  });

  const clients = summary ? [] : (pageMeta?.clients ?? []);
  const items = await Promise.all(
    clients.map(async (client) => {
      const file = toRelative(client.path);
      return {
        name: client.name || file.split("/").pop()!,
        file,
        when: client.mode,
        bytes: await buildGz({ entrypoints: [client.path], external: ["preact", "preact/*"] }),
      };
    }),
  );
  if (clients.some((client) => client.mode !== "enhance")) {
    const runtimeEntry = join(state.root, ".bj.js");
    items.push({
      name: "Preact runtime",
      file: "",
      when: "shared",
      bytes: await (preactRuntimeBytes ??= buildGz({
        entrypoints: [runtimeEntry],
        files: { [runtimeEntry]: `export*from"preact";export*from"preact/hooks";export*from"preact/jsx-runtime"` },
      })),
    });
  }

  const rawHtml = await (last ? last.raw : snap?.files.get(outputPath)?.arrayBuffer());
  const htmlBytes =
    rawHtml &&
    (last?.enc === "br"
      ? brotliDecompressSync(rawHtml)
      : last?.enc === "gzip"
        ? gunzipSync(rawHtml)
        : Buffer.from(rawHtml));
  const status = !snap ? 500 : (last?.s ?? (mode === "error" ? 404 : 200));
  const problems: PagePanelData["problems"] = [];
  if (snap && htmlBytes?.length && status < 400) {
    problems.push(
      ...scanHtml(outputPath.slice(1), htmlBytes, {
        sourceFile,
        maxHtml: 0,
        trailingSlash: snap.config.trailingSlash,
        isLive: Boolean(page?.render),
        origin: site?.origin,
      }).issues,
    );
  }

  return {
    path,
    status,
    mode,
    reason,
    source: sourceFile ? sourceFile + (sourceLine ? ":" + sourceLine : "") : undefined,
    cache: {
      outcome: pageEvent
        ? pageEvent.outcome[0]!.toUpperCase() + pageEvent.outcome.slice(1)
        : mode === "static"
          ? "Static"
          : "None",
      reason: CACHE_LABELS[pageEvent?.outcome ?? mode] ?? mode,
      ttl: page?.revalidate ?? (pageEvent?.ttlMs && Math.round(pageEvent.ttlMs / 1e3)),
      ageMs: pageEvent?.ageMs,
      tags: [...new Set([...(page?.tags ?? []), ...(pageEvent?.tags ?? [])])],
      data: dataEvents.length ? dataEvents : undefined,
    },
    initialJsBytes: snap && htmlBytes && !snap.htmlStale ? initialJsBytes(snap, htmlBytes.toString()) : undefined,
    js: { total: items.reduce((sum, item) => sum + item.bytes, 0), items },
    problems,
    error: error && { ...error, message: error.message.split("\n")[0]! },
  };
}

export async function devPanelResponse(req: Request, state: DevMcpState, rebuildMs?: number): Promise<Response> {
  if (!isLoopbackDevRequest(req, state.port)) return new Response("Forbidden", { status: 403 });
  if (req.method === "POST") {
    state.hidePanel?.();
    return new Response(null, { status: 204 });
  }
  const searchParams = new URL(req.url).searchParams;
  const rawPath = searchParams.get("path") ?? "/";
  const pathOnly = rawPath.split("?")[0] || "/";
  if (
    !pathOnly.startsWith("/") ||
    pathOnly.startsWith("//") ||
    /[\x00-\x1f\x7f\\]/.test(pathOnly) ||
    pathOnly.split("/").some((s) => s === "." || s === "..")
  ) {
    return new Response("Invalid path", { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const data = await inspectDevPage(state, rawPath, searchParams.has("summary"));
  return Response.json({ ...data, rebuildMs });
}

export function createDevMcpHandler(state: DevMcpState): (req: Request) => Promise<Response> {
  const mcp = createMcpHandler({
    name: "bloodjet-dev",
    version,
    auth: "public",
    allowedOrigins: [`http://127.0.0.1:${state.port}`, `http://localhost:${state.port}`, `http://[::1]:${state.port}`],
    tools: [
      defineTool({
        name: "list_routes",
        description:
          "List all static pages, live routes, API endpoints, and redirects/rewrites in the current dev build.",
        inputSchema: EMPTY_OBJ,
        async handler() {
          const snap = await state.getSnapshot();
          if (!snap) return { error: "No successful build yet", buildError: state.getBuildError() };
          return {
            buildId: snap.id,
            basePath: snap.config.basePath,
            trailingSlash: snap.config.trailingSlash,
            staticPages: [...snap.files.keys()]
              .filter((k) => k.endsWith(".html") && !/^\/(?:401|403|404|500)\.html$/.test(k))
              .map((k) => (k === "/index.html" ? "/" : k.replace(/index\.html$/, "")))
              .sort(),
            liveAndApi: snap.routes
              .filter((r) => !r.path.endsWith(".md"))
              .map((r) => ({ path: r.path, methods: Object.keys(r.methods) })),
            redirectsCount: snap.rules.redirects.length,
            rewritesCount: snap.rules.rewrites.length,
          };
        },
      }),
      defineTool({
        name: "get_errors",
        description: "Get the current build error and recent runtime errors with source file/line/column positions.",
        inputSchema: EMPTY_OBJ,
        handler: () => ({ buildError: state.getBuildError(), runtimeErrors: state.getRuntimeErrors() }),
      }),
      defineTool({
        name: "get_page_weights",
        description: "Get HTML bytes, Markdown twin bytes, and initial local JS/CSS counts for each built page.",
        inputSchema: EMPTY_OBJ,
        async handler() {
          const snap = await state.getSnapshot();
          if (!snap) return { error: "No successful build yet" };
          const pages: { path: string; htmlBytes: number; markdownBytes: number | null; initialJsBytes?: number }[] =
            [];
          for (const [k, blob] of snap.files) {
            if (!k.endsWith(".html")) continue;
            const pagePath = k === "/index.html" ? "/" : k.endsWith("/index.html") ? k.slice(0, -10) : k;
            const mdKey = pagePath === "/" ? "/index.md" : pagePath.replace(/\/$/, "") + ".md";
            const jsBytes = initialJsBytes(snap, await blob.text());
            pages.push({
              path: pagePath,
              htmlBytes: blob.size,
              markdownBytes: snap.files.get(mdKey)?.size ?? null,
              initialJsBytes: jsBytes,
            });
          }
          return { pages: pages.sort((a, b) => a.path.localeCompare(b.path)) };
        },
      }),
      defineTool({
        name: "get_recent_requests",
        description:
          "Get recent dev HTTP requests (method, path, status, durationMs, contentType; credentials never logged).",
        inputSchema: {
          type: "object",
          properties: { limit: { type: "integer", minimum: 1, maximum: 50 } },
          additionalProperties: false,
        },
        handler: ({ limit }: { limit?: number }) => {
          const all = state.getRecentRequests();
          return { requests: limit ? all.slice(-limit) : all };
        },
      }),
      defineTool({
        name: "lookup_docs",
        description: "Read or search the installed Bloodjet package's bundled Markdown documentation.",
        inputSchema: {
          type: "object",
          properties: { topic: { type: "string" }, query: { type: "string" } },
          additionalProperties: false,
        },
        handler: ({ topic, query }: { topic?: string; query?: string }) => readBundledDocs(topic, query),
      }),
      defineTool({
        name: "run_seo_check",
        description: "Run bloodjet check SEO and link audit against the current dev build snapshot.",
        inputSchema: EMPTY_OBJ,
        async handler() {
          const snap = await state.getSnapshot();
          if (!snap) return { error: "No successful build yet", buildError: state.getBuildError() };
          const tmp = await mkdtemp(join(tmpdir(), "bloodjet-dev-check-"));
          try {
            await Promise.all([
              ...[...snap.files].map(([n, b]) => Bun.write(tmp + n, b)),
              Bun.write(tmp + snap.config.basePath + "/_bloodjet/dev.js", ""),
            ]);
            return await auditSite(tmp);
          } finally {
            await rm(tmp, { recursive: true, force: true });
          }
        },
      }),
      defineTool({
        name: "inspect_page",
        description: "Inspect a page.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        handler: ({ path }: { path: string }) => inspectDevPage(state, path),
      }),
      defineTool({
        name: "run_browser_check",
        description: "Run real-browser state, CLS, and unexpected-movement audit against the running dev server.",
        inputSchema: {
          type: "object",
          properties: { page: { type: "string" } },
          additionalProperties: false,
        },
        async handler({ page }: { page?: string }) {
          const snap = await state.getSnapshot();
          if (!snap) return { error: "No successful build yet", buildError: state.getBuildError() };
          const browserMod = "../check/check-browser";
          const { auditSiteBrowser } = (await import(browserMod)) as typeof import("../check/check-browser");
          const pages = page
            ? [page.startsWith("/") ? page : `/${page}`]
            : [...snap.files.keys()]
                .filter((k) => k.endsWith(".html") && !/^\/(?:401|403|404|500)\.html$/.test(k))
                .map((k) => (k === "/index.html" ? "/" : k.replace(/index\.html$/, "")))
                .sort();
          return await auditSiteBrowser(state.root, {
            baseUrl: `http://127.0.0.1:${state.port}`,
            pages,
          });
        },
      }),
    ],
  });

  return async (req: Request) =>
    isLoopbackDevRequest(req, state.port)
      ? mcp(req)
      : new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Forbidden: loopback Host and Origin required" },
          }),
          {
            status: 403,
            headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
          },
        );
}

export function devCacheView(req: Request, expectedPort?: number): Response {
  if (expectedPort !== undefined && !isLoopbackDevRequest(req, expectedPort)) {
    return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const sym = Symbol.for("bloodjet.devCacheEvents");
  const events =
    (
      globalThis as Record<
        symbol,
        {
          ts: string;
          kind: string;
          outcome: string;
          key: string;
          reason: string;
          ageMs?: number;
          ttlMs?: number;
          tags?: string[];
        }[]
      >
    )[sym] ?? [];
  if (!req.headers.get("accept")?.includes("text/html")) {
    return Response.json({ events }, { headers: { "Cache-Control": "no-store" } });
  }
  const rows = events
    .slice()
    .reverse()
    .map(
      (event) =>
        `<tr><td>${event.ts.slice(11, 23)}</td><td>${event.kind}</td><td><b>${event.outcome}</b></td>` +
        `<td>${Bun.escapeHTML(event.key)}</td><td>${Bun.escapeHTML(event.reason)}</td>` +
        `<td>${event.ageMs ?? "-"}</td><td>${event.ttlMs ?? "-"}</td>` +
        `<td>${Bun.escapeHTML((event.tags ?? []).join(", "))}</td></tr>`,
    )
    .join("");
  const html =
    `<!doctype html><meta charset=utf-8><title>Bloodjet Cache</title>` +
    `<style>body{font:13px/1.5 ui-monospace,monospace;margin:20px}` +
    `table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:4px 8px;text-align:left}</style>` +
    `<h1>Cache Events (${events.length})</h1>` +
    `<table><thead><tr><th>Time</th><th>Kind</th><th>Outcome</th><th>Key</th>` +
    `<th>Why</th><th>Age ms</th><th>TTL ms</th><th>Tags</th></tr></thead><tbody>${rows}</tbody></table>`;
  return new Response(html, { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } });
}
