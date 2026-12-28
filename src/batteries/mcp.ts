import { timingSafeEqual } from "../core/crypto";
import { resolve } from "node:path";
import { toMarkdownPath } from "../routing/negotiate";
import { checkOrigin, OWN_ORIGIN_CHECK } from "../routing/origin";
import { getRequestScope } from "../core/request-scope";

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
type AnyMcpTool<Auth = unknown> = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  validate?: (input: unknown) => { ok: true; value: unknown } | { ok: false; error: string };
  handler: (input: never, context: { request: Request; auth: Auth }) => unknown | Promise<unknown>;
};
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
  /** Static Bearer token (e.g. `token: Bun.env.MCP_TOKEN`). Throws at startup if missing/empty; compared in constant time. */
  token?: string;
  auth?:
    | "public"
    | ((
        request: Request,
      ) => Auth | Response | false | null | undefined | Promise<Auth | Response | false | null | undefined>);
  allowedOrigins?: readonly string[];
  maxBodyBytes?: number;
  tools?: readonly AnyMcpTool<Auth>[];
  resources?: readonly McpResource<Auth>[];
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
  if (!resource.uri || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(resource.uri))
    throw new Error(`Invalid MCP resource URI: "${resource.uri}"`);
  return resource;
}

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
    if (!filePath.replaceAll("\\", "/").startsWith(dir.replaceAll("\\", "/") + "/"))
      throw new Error(`Unsafe page path: "${p.path}"`);
    return defineResource({
      uri: options.origin ? new URL(cleanPath, options.origin).href : `bloodjet://page${cleanPath}`,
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

export function validateJsonSchema(schema: JsonSchema, value: unknown, path = "$"): string | null {
  if (schema.enum && !schema.enum.includes(value as string | number | boolean))
    return `${path} must be one of ${JSON.stringify(schema.enum)}`;
  if (!schema.type) return null;
  if (schema.type === "string") {
    if (typeof value !== "string") return `${path} must be a string`;
    if (schema.minLength !== undefined && value.length < schema.minLength)
      return `${path} length must be >= ${schema.minLength}`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      return `${path} length must be <= ${schema.maxLength}`;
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
    if (schema.items)
      for (let i = 0; i < value.length; i++) {
        const err = validateJsonSchema(schema.items, value[i], `${path}[${i}]`);
        if (err) return err;
      }
    return null;
  }
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return `${path} must be an object`;
    const obj = value as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") return `${path} contains forbidden key "${k}"`;
      if (schema.additionalProperties === false && (!schema.properties || !Object.hasOwn(schema.properties, k)))
        return `${path} contains unexpected property "${k}"`;
    }
    for (const req of schema.required ?? [])
      if (!Object.hasOwn(obj, req) || obj[req] === undefined) return `${path}.${req} is required`;
    for (const [k, propSchema] of Object.entries(schema.properties ?? {}))
      if (Object.hasOwn(obj, k) && obj[k] !== undefined) {
        const err = validateJsonSchema(propSchema, obj[k], `${path}.${k}`);
        if (err) return err;
      }
  }
  return null;
}

const rpcRes = (status: number, body: Record<string, unknown>, version: string = MCP_PROTOCOL_VERSION) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE, "Content-Type": "application/json; charset=utf-8", "MCP-Protocol-Version": version },
  });
const rpcOk = (id: unknown, result: unknown, version: string) => rpcRes(200, { jsonrpc: "2.0", id, result }, version);
const rpcErr = (
  status: number,
  id: unknown,
  code: number,
  message: string,
  version: string = MCP_PROTOCOL_VERSION,
  data?: unknown,
) =>
  rpcRes(
    status,
    { jsonrpc: "2.0", id: id ?? null, error: data !== undefined ? { code, message, data } : { code, message } },
    version,
  );

async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const cl = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader(),
    chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  for (let i = 0, off = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].byteLength;
  }
  return out;
}

const decodeMcpHeader = (raw: string | null): string | null => {
  if (raw === null) return null;
  const m = /^=\?base64\?([A-Za-z0-9+/=]+)\?=$/.exec(raw);
  if (!m) return raw;
  try {
    return Buffer.from(m[1], "base64").toString("utf8");
  } catch {
    return null;
  }
};

export function createMcpHandler<Auth = unknown>(
  config: McpServerConfig<Auth>,
): (request: Request) => Promise<Response> {
  let checkAuth: ((request: Request) => unknown | Promise<unknown>) | undefined;
  if ("token" in config) {
    if (config.auth !== undefined) throw new Error('bloodjet/mcp: pass either "token" or "auth", not both.');
    if (typeof config.token !== "string" || !config.token.trim()) {
      throw new Error('bloodjet/mcp: "token" must be a non-empty string (check your environment variable).');
    }
    const sha256 = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest();
    const expected = sha256(`Bearer ${config.token}`);
    checkAuth = (request) => {
      const header = request.headers.get("authorization");
      return !!header && timingSafeEqual(sha256(header), expected);
    };
  } else if (typeof config.auth === "function") {
    checkAuth = config.auth;
  } else if (config.auth !== "public") {
    throw new Error(
      'bloodjet/mcp requires "token", an explicit auth function, or auth: "public". Nothing is exposed by default.',
    );
  }
  const maxBodyBytes = config.maxBodyBytes ?? 1_048_576;
  const toolMap = new Map<string, AnyMcpTool<Auth>>(),
    resourceMap = new Map<string, McpResource<Auth>>();
  for (const t of config.tools ?? []) {
    if (!TOOL_NAME_RE.test(t.name)) throw new Error(`Invalid MCP tool name: "${t.name}"`);
    if (toolMap.has(t.name)) throw new Error(`Duplicate MCP tool: "${t.name}"`);
    toolMap.set(t.name, t);
  }
  for (const r of config.resources ?? []) {
    defineResource(r);
    if (resourceMap.has(r.uri)) throw new Error(`Duplicate MCP resource: "${r.uri}"`);
    resourceMap.set(r.uri, r);
  }

  const handler = async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { ...NO_STORE, Allow: "POST" } });
    }
    if (!checkOrigin(request, { allowedOrigins: config.allowedOrigins, client: getRequestScope()?.client })) {
      return rpcErr(403, null, -32000, "Forbidden origin");
    }
    let authVal: Auth = undefined as Auth;
    if (checkAuth) {
      const checked = await checkAuth(request);
      if (checked instanceof Response) return checked;
      if (!checked)
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }),
          {
            status: 401,
            headers: { ...NO_STORE, "Content-Type": "application/json; charset=utf-8", "WWW-Authenticate": "Bearer" },
          },
        );
      authVal = checked as Auth;
    }
    if (!(request.headers.get("content-type") ?? "").toLowerCase().includes("application/json"))
      return rpcErr(415, null, -32600, "Content-Type must be application/json");

    const rawBytes = await readBoundedBody(request, maxBodyBytes);
    if (!rawBytes) return rpcErr(413, null, -32600, `Request body exceeds ${maxBodyBytes} bytes`);

    let msg: { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return rpcErr(400, null, -32700, "Parse error");
    }
    if (
      !msg ||
      typeof msg !== "object" ||
      Array.isArray(msg) ||
      msg.jsonrpc !== "2.0" ||
      typeof msg.method !== "string"
    )
      return rpcErr(400, msg?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request");

    const { id, method } = msg as { id: unknown; method: string };
    const params: Record<string, unknown> =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {};
    const hdrVer = request.headers.get("mcp-protocol-version");
    if (hdrVer !== null && !SUPPORTED_SET.has(hdrVer))
      return rpcErr(
        400,
        id,
        -32020,
        `Unsupported MCP-Protocol-Version "${hdrVer}" (supported: ${MCP_SUPPORTED_VERSIONS.join(", ")})`,
      );
    const reqParamVer = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
    const ver: string =
      hdrVer ?? (method === "initialize" && reqParamVer && SUPPORTED_SET.has(reqParamVer) ? reqParamVer : "2025-11-25");
    const isModern = ver === "2026-07-28";

    if (isModern) {
      const metaVer = (params._meta as Record<string, unknown> | undefined)?.[
        "io.modelcontextprotocol/protocolVersion"
      ];
      if (metaVer !== undefined && metaVer !== ver)
        return rpcErr(
          400,
          id,
          -32020,
          "HeaderMismatch: _meta protocolVersion disagrees with MCP-Protocol-Version",
          ver,
        );
      if (request.headers.get("mcp-method") !== method)
        return rpcErr(400, id, -32020, "HeaderMismatch: Mcp-Method must match JSON-RPC method", ver);
      if (method === "tools/call" || method === "resources/read") {
        const expected = method === "tools/call" ? params.name : params.uri;
        if (typeof expected !== "string" || decodeMcpHeader(request.headers.get("mcp-name")) !== expected)
          return rpcErr(400, id, -32020, "HeaderMismatch: Mcp-Name must match target name or uri", ver);
      }
    }

    if (id === undefined)
      return new Response(null, { status: 202, headers: { ...NO_STORE, "MCP-Protocol-Version": ver } });
    if (method === "ping") return rpcOk(id, {}, ver);
    if (method === "server/info" || method === "initialize")
      return rpcOk(
        id,
        {
          protocolVersion: ver,
          serverInfo: { name: config.name, version: config.version },
          capabilities: { ...(toolMap.size ? { tools: {} } : {}), ...(resourceMap.size ? { resources: {} } : {}) },
        },
        ver,
      );
    if (method === "tools/list")
      return rpcOk(
        id,
        {
          tools: [...toolMap.values()].map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
        ver,
      );
    if (method === "tools/call") {
      const tool = toolMap.get(String(params.name));
      if (!tool) return rpcErr(isModern ? 404 : 200, id, -32602, `Unknown tool: ${String(params.name)}`, ver);
      const args = params.arguments ?? {};
      const schemaErr = validateJsonSchema(tool.inputSchema, args);
      if (schemaErr) return rpcErr(isModern ? 400 : 200, id, -32602, `Invalid tool arguments: ${schemaErr}`, ver);
      let parsedArgs: unknown = args;
      if (tool.validate) {
        const res = tool.validate(args);
        if (!res.ok)
          return rpcErr(
            isModern ? 400 : 200,
            id,
            -32602,
            `Invalid tool arguments: ${"error" in res ? res.error : "invalid"}`,
            ver,
          );
        parsedArgs = res.value;
      }
      try {
        const out = await (tool.handler as (input: unknown, ctx: { request: Request; auth: Auth }) => unknown)(
          parsedArgs,
          { request, auth: authVal },
        );
        return rpcOk(
          id,
          {
            content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }],
            isError: false,
          },
          ver,
        );
      } catch (err) {
        return rpcOk(
          id,
          {
            content: [
              {
                type: "text",
                text: config.exposeErrors && err instanceof Error ? err.message : "Tool execution failed",
              },
            ],
            isError: true,
          },
          ver,
        );
      }
    }
    if (method === "resources/list")
      return rpcOk(
        id,
        {
          resources: [...resourceMap.values()].map((r) => ({
            uri: r.uri,
            name: r.name,
            description: r.description,
            mimeType: r.mimeType ?? "text/markdown",
          })),
        },
        ver,
      );
    if (method === "resources/read") {
      const resDef = resourceMap.get(String(params.uri));
      if (!resDef) return rpcErr(isModern ? 404 : 200, id, -32002, `Resource not found: ${String(params.uri)}`, ver);
      try {
        return rpcOk(
          id,
          {
            contents: [
              {
                uri: resDef.uri,
                mimeType: resDef.mimeType ?? "text/markdown",
                text: await resDef.read({ request, auth: authVal }),
              },
            ],
          },
          ver,
        );
      } catch {
        return rpcErr(500, id, -32603, "Failed to read resource", ver);
      }
    }
    return rpcErr(isModern ? 404 : 200, id, -32601, `Method not found: ${method}`, ver);
  };
  return Object.assign(handler, { [OWN_ORIGIN_CHECK]: true });
}
