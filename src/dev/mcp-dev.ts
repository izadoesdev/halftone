import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { version } from "../../package.json";
import { auditSite, scanHtml } from "../check/check";
import type { PagePanelData } from "./dev-panel";
import { filename } from "../render/render";
import type { Snapshot } from "./dev";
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
  getSnapshot: () => Promise<Snapshot | null>;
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

export function parseErrorLocation(text: string): { file?: string; line?: number; column?: number } {
  const m = text.match(/(?:at\s+.*?\(?|^\s*)((?:[A-Za-z]:)?[^\s():]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?/m);
  return m ? { file: m[1], line: Number(m[2]), column: m[3] ? Number(m[3]) : undefined } : {};
}

const isLoopbackUrl = (raw: string, expectedPort: number, requireHttp = false) => {
  const u = URL.parse(raw);
  if (!u || (requireHttp && u.protocol !== "http:" && u.protocol !== "https:")) return false;
  if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return false;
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
let rtP: Promise<number> | undefined;
const CMSG: Record<string, string> = {
  hit: "Served from cache",
  stale: "Served stale",
  miss: "Rendered fresh",
  static: "Prebuilt HTML",
  shared: "Cached on visit",
  live: "Each visit",
  error: "Error",
};

async function inspectDevPage(state: DevMcpState, rawPath: string): Promise<PagePanelData> {
  const path = rawPath.split("?")[0] || "/",
    snap = await state.getSnapshot(),
    last = state.lastPages?.get(path),
    bp = snap?.config.basePath,
    tr = (p: string) => p.replace(/\/+$/, "") || "/",
    eff = bp && path.startsWith(bp) ? path.slice(bp.length) || "/" : path,
    e0 = tr(eff),
    site = snap?.site,
    page = site?.pages?.find((p) => {
      const a = tr(p.path);
      return a === e0 || (a.includes("[") && RegExp("^" + a.replace(/\[.*?\]/g, "[^/]+") + "$").test(e0));
    }),
    out = filename(page?.path ?? e0);
  if (snap?.ensure) await snap.ensure(eff);
  const pm = snap?.pageMeta?.get(out),
    fr = page && snap?.modeReasons?.get(page.path),
    rFile = snap?.routeManifest?.routes.find((r) => r.id === page?.path)?.file,
    errR = !snap
      ? "Build error"
      : last && last.s >= 400
        ? last.err
          ? "Runtime error"
          : "HTTP " + last.s
        : !page && !snap.files.has(out)
          ? "Not found"
          : "",
    liveR = fr?.startsWith("live")
      ? fr.slice(6)
      : page?.render
        ? "render()"
        : pm?.personal
          ? "<Personal>"
          : snap?.middleware && snap.mwMatches?.(eff)
            ? "middleware"
            : "",
    [mode, reason]: [PagePanelData["mode"], string] = errR
      ? ["error", errR]
      : page?.revalidate
        ? ["shared", `Every ${page.revalidate} s`]
        : liveR
          ? ["live", liveR]
          : ["static", ""],
    error = last?.err ?? (!snap || (last && last.s >= 500) ? state.getBuildError() : null),
    rel = (p: string) => relative(state.root, p).replace(/\\/g, "/"),
    sf = error?.file ? rel(error.file) : (rFile ?? (snap?.entry ? rel(snap.entry) : "")),
    sl =
      error?.line ||
      (sf && (rFile || page)
        ? (
            await Bun.file(join(state.root, sf))
              .text()
              .catch(() => "")
          )
            .split("\n")
            .findIndex((l) => {
              const p = page?.path ?? "";
              return rFile
                ? /revalidate|live|render|action|default|<Personal/.test(l)
                : l.includes("path:") && (l.includes(`"${p}"`) || l.includes(`'${p}'`));
            }) + 1 || undefined
        : undefined),
    evs = last?.ev ?? [],
    pEv = evs.findLast((x) => x.kind === "page"),
    data = evs.flatMap((x) =>
      x.kind === "data"
        ? [
            `${x.key}: ${CMSG[x.outcome] ?? x.outcome}${x.ageMs != null && x.outcome !== "miss" ? `, ${Math.round(x.ageMs / 1e3)}s` : ""}`,
          ]
        : [],
    ),
    clients = pm?.clients ?? [],
    items = await Promise.all(
      clients.map(async (c) => {
        const f = rel(c.path);
        return {
          name: c.name || f.split("/").pop()!,
          file: f,
          when: c.mode,
          bytes: await buildGz({ entrypoints: [c.path], external: ["preact", "preact/*"] }),
        };
      }),
    );
  if (clients.some((c) => c.mode !== "enhance")) {
    const f = join(state.root, ".bj.js");
    items.push({
      name: "Preact runtime",
      file: "",
      when: "shared",
      bytes: await (rtP ??= buildGz({
        entrypoints: [f],
        files: { [f]: `export*from"preact";export*from"preact/hooks";export*from"preact/jsx-runtime"` },
      })),
    });
  }
  const ab = await (last ? last.raw : snap?.files.get(out)?.arrayBuffer()),
    buf =
      ab && (last?.enc === "br" ? brotliDecompressSync(ab) : last?.enc === "gzip" ? gunzipSync(ab) : Buffer.from(ab)),
    status = !snap ? 500 : (last?.s ?? (mode === "error" ? 404 : 200)),
    problems: PagePanelData["problems"] = [];
  if (snap && buf?.length && status < 400) {
    problems.push(
      ...scanHtml(out.slice(1), buf, sf, 0, snap.config.trailingSlash, Boolean(page?.render), undefined, site?.origin)
        .issues,
    );
  }
  return {
    path,
    status,
    mode,
    reason,
    source: sf ? sf + (sl ? ":" + sl : "") : undefined,
    cache: {
      outcome: pEv ? pEv.outcome[0]!.toUpperCase() + pEv.outcome.slice(1) : mode === "static" ? "Static" : "None",
      reason: CMSG[pEv?.outcome ?? mode] ?? mode,
      ttl: page?.revalidate ?? (pEv?.ttlMs && Math.round(pEv.ttlMs / 1e3)),
      ageMs: pEv?.ageMs,
      tags: [...new Set([...(page?.tags ?? []), ...(pEv?.tags ?? [])])],
      data: data.length ? data : undefined,
    },
    js: { total: items.reduce((n, c) => n + c.bytes, 0), items },
    problems,
    error: error && { ...error, message: error.message.split("\n")[0]! },
  };
}

export const devPanelResponse = async (req: Request, state: DevMcpState): Promise<Response> =>
  !isLoopbackDevRequest(req, state.port)
    ? new Response("Forbidden", { status: 403 })
    : req.method === "POST"
      ? (state.hidePanel?.(), new Response(null, { status: 204 }))
      : Response.json(await inspectDevPage(state, new URL(req.url).searchParams.get("path") ?? "/"));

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
          const pages: { path: string; htmlBytes: number; markdownBytes: number | null; initialJsBytes: number }[] = [];
          for (const [k, blob] of snap.files) {
            if (!k.endsWith(".html")) continue;
            const pagePath = k === "/index.html" ? "/" : k.endsWith("/index.html") ? k.slice(0, -10) : k;
            const mdKey = pagePath === "/" ? "/index.md" : pagePath.replace(/\/$/, "") + ".md";
            let jsBytes = 0;
            for (const m of (await blob.text()).matchAll(/<script[^>]+src="([^"]+\.js)"/g)) {
              const local = m[1].replace(snap.config.publicAssetPrefix, snap.config.localAssetPrefix);
              if (!local.endsWith("/dev.js")) jsBytes += snap.files.get(local)?.size ?? 0;
            }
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

export function devCacheView(req: Request): Response {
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

export function formatServerTiming(events: { kind: string; key: string; outcome: string; reason: string }[]): string {
  let hits = 0;
  let stales = 0;
  let misses = 0;
  let bypasses = 0;
  let notes = "";
  for (const event of events) {
    if (event.outcome === "hit" || event.outcome === "coalesced") hits++;
    else if (event.outcome === "stale") stales++;
    else if (event.outcome === "miss") misses++;
    else if (event.outcome === "bypass") bypasses++;
    if (notes.length < 96 && event.kind !== "invalidate") {
      notes += ` ${event.key}:${event.outcome}(${event.reason})`;
    }
  }
  const desc = `${hits}h ${stales}s ${misses}m ${bypasses}b${notes}`.replace(/"/g, "'");
  return `bj-cache;desc="${desc}"`;
}
