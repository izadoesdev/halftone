/**
 * Dev-only MCP endpoint mounted at `/_bloodjet/mcp` during `bloodjet dev`.
 * Strictly loopback-only with Host (DNS rebinding) & Origin validation. Never mounted in production.
 */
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
}

export interface DevErrorEntry {
  kind: "build" | "runtime";
  ts: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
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

/** Parse source file/line/column from Bun error text when available. */
export function parseErrorLocation(text: string): { file?: string; line?: number; column?: number } {
  const m = text.match(/(?:at\s+.*?\(?|^\s*)([^\s():]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?/m);
  if (!m) return {};
  return { file: m[1], line: Number(m[2]), column: m[3] ? Number(m[3]) : undefined };
}

/** Strict DNS rebinding & cross-site check: Host and optional Origin must both be loopback on this server's port. */
export function isLoopbackDevRequest(req: Request, expectedPort: number): boolean {
  const hostHeader = req.headers.get("host");
  if (!hostHeader) return false;
  const parsedHost = URL.parse(`http://${hostHeader}`);
  if (!parsedHost || !LOOPBACK_HOSTS.has(parsedHost.hostname.toLowerCase())) return false;
  const hostPort = parsedHost.port ? Number(parsedHost.port) : 80;
  if (hostPort !== expectedPort) return false;

  const origin = req.headers.get("origin");
  if (origin) {
    const parsedOrigin = URL.parse(origin);
    if (!parsedOrigin || (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:")) return false;
    if (!LOOPBACK_HOSTS.has(parsedOrigin.hostname.toLowerCase())) return false;
    const originPort = parsedOrigin.port ? Number(parsedOrigin.port) : parsedOrigin.protocol === "https:" ? 443 : 80;
    if (originPort !== expectedPort) return false;
  }
  return true;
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
    const q = query.toLowerCase();
    const matches: { file: string; snippet: string }[] = [];
    for (const name of names) {
      const text = await Bun.file(join(DOCS_DIR, name)).text();
      const idx = text.toLowerCase().indexOf(q);
      if (idx !== -1) {
        const start = Math.max(0, idx - 120);
        const end = Math.min(text.length, idx + 480);
        matches.push({ file: `docs/${name}`, snippet: text.slice(start, end) });
      }
    }
    return { query, matches, available: names };
  }
  return { version, available: names.map((n) => n.replace(/\.md$/, "")), index: await Bun.file(join(DOCS_DIR, "index.md")).text() };
}

export function createDevMcpHandler(state: DevMcpState): (req: Request) => Promise<Response> {
  const mcp = createMcpHandler({
    name: "bloodjet-dev",
    version,
    auth: "public",
    allowedOrigins: [
      `http://127.0.0.1:${state.port}`,
      `http://localhost:${state.port}`,
      `http://[::1]:${state.port}`,
    ],
    tools: [
      defineTool({
        name: "list_routes",
        description: "List all static pages, live routes, API endpoints, and redirects/rewrites in the current dev build.",
        inputSchema: { type: "object", additionalProperties: false },
        async handler() {
          const snap = await state.getSnapshot();
          if (!snap) return { error: "No successful build yet", buildError: state.getBuildError() };
          const staticPages = [...snap.files.keys()]
            .filter((k) => k.endsWith(".html") && !/^\/(?:401|403|404|500)\.html$/.test(k))
            .map((k) => (k === "/index.html" ? "/" : k.replace(/index\.html$/, "")))
            .sort();
          const liveAndApi = snap.routes
            .filter((r) => !r.path.endsWith(".md"))
            .map((r) => ({ path: r.path, methods: Object.keys(r.methods) }));
          return {
            buildId: snap.id,
            basePath: snap.config.basePath,
            trailingSlash: snap.config.trailingSlash,
            staticPages,
            liveAndApi,
            redirectsCount: snap.rules.redirects.length,
            rewritesCount: snap.rules.rewrites.length,
          };
        },
      }),
      defineTool({
        name: "get_errors",
        description: "Get the current build error and recent runtime errors with source file/line/column positions.",
        inputSchema: { type: "object", additionalProperties: false },
        handler() {
          return { buildError: state.getBuildError(), runtimeErrors: state.getRuntimeErrors() };
        },
      }),
      defineTool({
        name: "get_page_weights",
        description: "Get HTML bytes, Markdown twin bytes, and initial local JS/CSS counts for each built page.",
        inputSchema: { type: "object", additionalProperties: false },
        async handler() {
          const snap = await state.getSnapshot();
          if (!snap) return { error: "No successful build yet" };
          const pages: { path: string; htmlBytes: number; markdownBytes: number | null; initialJsBytes: number }[] = [];
          for (const [k, blob] of snap.files) {
            if (!k.endsWith(".html")) continue;
            const pagePath = k === "/index.html" ? "/" : k.endsWith("/index.html") ? k.slice(0, -"index.html".length) : k;
            const mdKey = pagePath === "/" ? "/index.md" : pagePath.replace(/\/$/, "") + ".md";
            const text = await blob.text();
            let jsBytes = 0;
            for (const m of text.matchAll(/<script[^>]+src="([^"]+\.js)"/g)) {
              const local = m[1].replace(snap.config.publicAssetPrefix, snap.config.localAssetPrefix);
              if (local.endsWith("/dev.js")) continue;
              jsBytes += snap.files.get(local)?.size ?? 0;
            }
            pages.push({ path: pagePath, htmlBytes: blob.size, markdownBytes: snap.files.get(mdKey)?.size ?? null, initialJsBytes: jsBytes });
          }
          pages.sort((a, b) => a.path.localeCompare(b.path));
          return { pages };
        },
      }),
      defineTool({
        name: "get_recent_requests",
        description: "Get recent dev HTTP requests (method, path, status, durationMs, contentType; credentials never logged).",
        inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
        handler({ limit }: { limit?: number }) {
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
        handler({ topic, query }: { topic?: string; query?: string }) {
          return readBundledDocs(topic, query);
        },
      }),
      defineTool({
        name: "run_seo_check",
        description: "Run bloodjet check SEO and link audit against the current dev build snapshot.",
        inputSchema: { type: "object", additionalProperties: false },
        async handler() {
          const snap = await state.getSnapshot();
          if (!snap) return { error: "No successful build yet", buildError: state.getBuildError() };
          const tmp = await mkdtemp(join(tmpdir(), "bloodjet-dev-check-"));
          try {
            await Promise.all([
              ...[...snap.files].map(([name, blob]) => Bun.write(tmp + name, blob)),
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

  return async (req: Request) => {
    if (!isLoopbackDevRequest(req, state.port)) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Forbidden: loopback Host and Origin required" } }), {
        status: 403,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    return mcp(req);
  };
}
