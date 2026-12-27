/**
 * Opt-in Bloodjet MCP server (`bloodjet/mcp`) implementing MCP Streamable HTTP (2026-07-28).
 * Stateless, zero external deps, nothing exposed by default, mandatory auth + Origin validation.
 */
import { resolve } from "node:path";
import { toMarkdownPath } from "./negotiate";

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_SUPPORTED_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18"] as const;
export type McpProtocolVersion = (typeof MCP_SUPPORTED_VERSIONS)[number];
const SUPPORTED_SET = new Set<string>(MCP_SUPPORTED_VERSIONS);

export type JsonSchema = {
  type?: "object" | "string" | "number" | "integer" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  enum?: readonly (string | number | boolean)[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  items?: JsonSchema;
};

export interface McpTool<Input = Record<string, unknown>, Auth = unknown> {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  validate?: (input: unknown) => { ok: true; value: Input } | { ok: false; error: string };
  handler: (input: Input, context: { request: Request; auth: Auth }) => unknown | Promise<unknown>;
}

export interface McpResource<Auth = unknown> {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  read: (context: { request: Request; auth: Auth }) => string | Promise<string>;
}

export interface McpServerConfig<Auth = unknown> {
  name: string;
  version: string;
  /** Mandatory auth policy: pass an authorizer function or explicit `"public"`. */
  auth: "public" | ((request: Request) => Auth | false | null | undefined | Promise<Auth | false | null | undefined>);
  /** Allowed browser `Origin` headers (defaults to same-origin as the request URL). */
  allowedOrigins?: readonly string[];
  /** Max JSON-RPC POST body bytes (default 1 MiB). */
  maxBodyBytes?: number;
  tools?: readonly McpTool<any, Auth>[];
  resources?: readonly McpResource<Auth>[];
  /** Include error details from thrown tool handlers (default false to prevent stack/secret leaks). */
  exposeErrors?: boolean;
}

const TOOL_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export function defineTool<Input = Record<string, unknown>, Auth = unknown>(
  tool: McpTool<Input, Auth>,
): McpTool<Input, Auth> {
  if (!TOOL_NAME_RE.test(tool.name)) throw new Error(`Invalid MCP tool name: "${tool.name}"`);
  return tool;
}

export function defineResource<Auth = unknown>(resource: McpResource<Auth>): McpResource<Auth> {
  if (!resource.uri || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(resource.uri)) {
    throw new Error(`Invalid MCP resource URI: "${resource.uri}"`);
  }
  return resource;
}

/** Expose an explicit allowlist of built static pages as `text/markdown` MCP resources. */
export function pageResources(options: {
  distDir: string;
  origin?: string;
  pages: readonly { path: string; name?: string; description?: string }[];
}): McpResource[] {
  const dir = resolve(options.distDir);
  return options.pages.map((p) => {
    const cleanPath = p.path === "/" ? "/" : p.path.startsWith("/") ? p.path : "/" + p.path;
    const twinPath = toMarkdownPath(cleanPath);
    if (twinPath.includes("..") || twinPath.includes("\\")) throw new Error(`Unsafe page path: "${p.path}"`);
    const filePath = resolve(dir, "." + twinPath);
    if (!filePath.startsWith(dir + "/")) throw new Error(`Unsafe page path: "${p.path}"`);
    const uri = options.origin ? new URL(cleanPath, options.origin).href : `bloodjet://page${cleanPath}`;
    return defineResource({
      uri,
      name: p.name ?? cleanPath,
      description: p.description,
      mimeType: "text/markdown",
      async read() {
        const f = Bun.file(filePath);
        if (!(await f.exists())) throw new Error(`Markdown twin not found for ${cleanPath}`);
        return f.text();
      },
    });
  });
}

/** Zero-dependency JSON Schema validator for MCP tool inputs (rejects prototype-pollution keys). */
export function validateJsonSchema(schema: JsonSchema, value: unknown, path = "$"): string | null {
  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    return `${path} must be one of ${JSON.stringify(schema.enum)}`;
  }
  if (!schema.type) return null;
  if (schema.type === "string") {
    if (typeof value !== "string") return `${path} must be a string`;
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} length must be >= ${schema.minLength}`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} length must be <= ${schema.maxLength}`;
    return null;
  }
  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${path} must be a number`;
    if (schema.type === "integer" && !Number.isInteger(value)) return `${path} must be an integer`;
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be >= ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be <= ${schema.maximum}`;
    return null;
  }
  if (schema.type === "boolean") return typeof value === "boolean" ? null : `${path} must be a boolean`;
  if (schema.type === "array") {
    if (!Array.isArray(value)) return `${path} must be an array`;
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const err = validateJsonSchema(schema.items, value[i], `${path}[${i}]`);
        if (err) return err;
      }
    }
    return null;
  }
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return `${path} must be an object`;
    const obj = value as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") return `${path} contains forbidden key "${k}"`;
      if (schema.additionalProperties === false && (!schema.properties || !Object.hasOwn(schema.properties, k))) {
        return `${path} contains unexpected property "${k}"`;
      }
    }
    for (const req of schema.required ?? []) {
      if (!Object.hasOwn(obj, req) || obj[req] === undefined) return `${path}.${req} is required`;
    }
    for (const [k, propSchema] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(obj, k) && obj[k] !== undefined) {
        const err = validateJsonSchema(propSchema, obj[k], `${path}.${k}`);
        if (err) return err;
      }
    }
  }
  return null;
}

function rpcResponse(status: number, body: Record<string, unknown>, version: string = MCP_PROTOCOL_VERSION) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE, "Content-Type": "application/json; charset=utf-8", "MCP-Protocol-Version": version },
  });
}

function rpcError(status: number, id: unknown, code: number, message: string, version: string = MCP_PROTOCOL_VERSION, data?: unknown) {
  return rpcResponse(status, {
    jsonrpc: "2.0",
    id: id ?? null,
    error: data !== undefined ? { code, message, data } : { code, message },
  }, version);
}

function isOriginAllowed(req: Request, allowed?: readonly string[]): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const parsed = URL.parse(origin);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return false;
  if (allowed?.length) {
    return allowed.some((a) => URL.parse(a)?.origin === parsed.origin);
  }
  return parsed.origin === new URL(req.url).origin;
}

/** Create a stateless Streamable HTTP (2026-07-28) MCP request handler suitable for Bloodjet `api/mcp.ts`. */
export function createMcpHandler<Auth = unknown>(config: McpServerConfig<Auth>): (request: Request) => Promise<Response> {
  if (config.auth !== "public" && typeof config.auth !== "function") {
    throw new Error('bloodjet/mcp requires an explicit auth function or auth: "public". Nothing is exposed by default.');
  }
  const maxBodyBytes = config.maxBodyBytes ?? 1_048_576;
  const toolMap = new Map<string, McpTool<any, Auth>>();
  for (const t of config.tools ?? []) {
    defineTool(t);
    if (toolMap.has(t.name)) throw new Error(`Duplicate MCP tool: "${t.name}"`);
    toolMap.set(t.name, t);
  }
  const resourceMap = new Map<string, McpResource<Auth>>();
  for (const r of config.resources ?? []) {
    defineResource(r);
    if (resourceMap.has(r.uri)) throw new Error(`Duplicate MCP resource: "${r.uri}"`);
    resourceMap.set(r.uri, r);
  }

  return async (request: Request): Promise<Response> => {
    // 2026-07-28 Streamable HTTP: POST only (GET/DELETE return 405).
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { ...NO_STORE, Allow: "POST" } });
    }
    // Mandatory Origin validation (DNS rebinding / CSRF defense).
    if (!isOriginAllowed(request, config.allowedOrigins)) {
      return rpcError(403, null, -32000, "Forbidden origin");
    }
    // Mandatory auth check before parsing untrusted payload.
    let authVal: Auth = undefined as Auth;
    if (typeof config.auth === "function") {
      const checked = await config.auth(request);
      if (!checked) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }), {
          status: 401,
          headers: { ...NO_STORE, "Content-Type": "application/json; charset=utf-8", "WWW-Authenticate": "Bearer" },
        });
      }
      authVal = checked;
    }

    const ct = (request.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.includes("application/json")) {
      return rpcError(415, null, -32600, "Content-Type must be application/json");
    }

    // Streaming bounded read: cancels immediately on chunked bodies exceeding maxBodyBytes without buffering.
    const cl = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(cl) && cl > maxBodyBytes) {
      return rpcError(413, null, -32600, `Request body exceeds ${maxBodyBytes} bytes`);
    }
    let rawBytes: Uint8Array;
    if (!request.body) {
      rawBytes = new Uint8Array(0);
    } else {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBodyBytes) {
            await reader.cancel().catch(() => {});
            return rpcError(413, null, -32600, `Request body exceeds ${maxBodyBytes} bytes`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      rawBytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { rawBytes.set(c, off); off += c.byteLength; }
    }

    let msg: any;
    try {
      msg = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return rpcError(400, null, -32700, "Parse error");
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return rpcError(400, msg?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request");
    }

    const id = msg.id;
    const method: string = msg.method;
    const params: Record<string, unknown> = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {};

    // Per-version protocol header validation: 2026-07-28 (strict mirrored headers) + 2025-11-25 / 2025-06-18 (stateless).
    const hdrVersion = request.headers.get("mcp-protocol-version");
    if (hdrVersion !== null && !SUPPORTED_SET.has(hdrVersion)) {
      return rpcError(400, id, -32020, `Unsupported MCP-Protocol-Version "${hdrVersion}" (supported: ${MCP_SUPPORTED_VERSIONS.join(", ")})`);
    }
    const reqParamVer = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
    const protocolVersion: string =
      hdrVersion ?? (method === "initialize" && reqParamVer && SUPPORTED_SET.has(reqParamVer) ? reqParamVer : "2025-11-25");

    if (protocolVersion === "2026-07-28") {
      const decodeMcpHeader = (raw: string | null): string | null => {
        if (raw === null) return null;
        const m = /^=\?base64\?([A-Za-z0-9+/=]+)\?=$/.exec(raw);
        if (!m) return raw;
        try { return Buffer.from(m[1], "base64").toString("utf8"); } catch { return null; }
      };
      const metaVersion = (params._meta as Record<string, unknown> | undefined)?.["io.modelcontextprotocol/protocolVersion"];
      if (metaVersion !== undefined && metaVersion !== protocolVersion) {
        return rpcError(400, id, -32020, "HeaderMismatch: _meta protocolVersion disagrees with MCP-Protocol-Version", protocolVersion);
      }
      if (request.headers.get("mcp-method") !== method) {
        return rpcError(400, id, -32020, "HeaderMismatch: Mcp-Method must match JSON-RPC method", protocolVersion);
      }
      if (method === "tools/call" || method === "resources/read") {
        const expectedName = method === "tools/call" ? params.name : params.uri;
        const decodedName = decodeMcpHeader(request.headers.get("mcp-name"));
        if (typeof expectedName !== "string" || decodedName !== expectedName) {
          return rpcError(400, id, -32020, "HeaderMismatch: Mcp-Name must match target name or uri", protocolVersion);
        }
      }
    }

    // Notifications (no id, including notifications/initialized) -> 202 Accepted with empty body.
    if (id === undefined) {
      return new Response(null, { status: 202, headers: { ...NO_STORE, "MCP-Protocol-Version": protocolVersion } });
    }

    const isModern = protocolVersion === "2026-07-28";

    if (method === "ping") {
      return rpcResponse(200, { jsonrpc: "2.0", id, result: {} }, protocolVersion);
    }
    if (method === "server/info" || method === "initialize") {
      return rpcResponse(200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          serverInfo: { name: config.name, version: config.version },
          capabilities: {
            ...(toolMap.size ? { tools: {} } : {}),
            ...(resourceMap.size ? { resources: {} } : {}),
          },
        },
      }, protocolVersion);
    }
    if (method === "tools/list") {
      return rpcResponse(200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [...toolMap.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        },
      }, protocolVersion);
    }
    if (method === "tools/call") {
      const tool = toolMap.get(String(params.name));
      if (!tool) return rpcError(isModern ? 404 : 200, id, -32602, `Unknown tool: ${String(params.name)}`, protocolVersion);
      const args = params.arguments ?? {};
      const schemaErr = validateJsonSchema(tool.inputSchema, args);
      if (schemaErr) return rpcError(isModern ? 400 : 200, id, -32602, `Invalid tool arguments: ${schemaErr}`, protocolVersion);
      let parsedArgs: unknown = args;
      if (tool.validate) {
        const res = tool.validate(args);
        if (!res.ok) return rpcError(isModern ? 400 : 200, id, -32602, `Invalid tool arguments: ${res.error}`, protocolVersion);
        parsedArgs = res.value;
      }
      try {
        const out = await tool.handler(parsedArgs, { request, auth: authVal });
        const text = typeof out === "string" ? out : JSON.stringify(out, null, 2);
        return rpcResponse(200, {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text }], isError: false },
        }, protocolVersion);
      } catch (err) {
        const msgText = config.exposeErrors && err instanceof Error ? err.message : "Tool execution failed";
        return rpcResponse(200, {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: msgText }], isError: true },
        }, protocolVersion);
      }
    }
    if (method === "resources/list") {
      return rpcResponse(200, {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [...resourceMap.values()].map((r) => ({
            uri: r.uri, name: r.name, description: r.description, mimeType: r.mimeType ?? "text/markdown",
          })),
        },
      }, protocolVersion);
    }
    if (method === "resources/read") {
      const resDef = resourceMap.get(String(params.uri));
      if (!resDef) return rpcError(isModern ? 404 : 200, id, -32002, `Resource not found: ${String(params.uri)}`, protocolVersion);
      try {
        const text = await resDef.read({ request, auth: authVal });
        return rpcResponse(200, {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri: resDef.uri, mimeType: resDef.mimeType ?? "text/markdown", text }] },
        }, protocolVersion);
      } catch {
        return rpcError(500, id, -32603, "Failed to read resource", protocolVersion);
      }
    }

    return rpcError(isModern ? 404 : 200, id, -32601, `Method not found: ${method}`, protocolVersion);
  };
}
