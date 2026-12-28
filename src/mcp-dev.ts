import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { version } from "../package.json";
import { auditSite } from "./check";
import type { Snapshot } from "./dev";
import { createMcpHandler, defineTool } from "./mcp";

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
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function parseErrorLocation(text: string): { file?: string; line?: number; column?: number } {
  const m = text.match(/(?:at\s+.*?\(?|^\s*)([^\s():]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?/m);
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

const DOCS_DIR = resolve(import.meta.dir, "../docs");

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
