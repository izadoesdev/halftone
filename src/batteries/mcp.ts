import { timingSafeEqual } from "../core/crypto";
import { parseSafeJson, readBoundedBody, validateStandardSchema, type StandardSchemaV1 } from "../core/http-body";
import { NO_STORE, requirePositiveInt } from "../core/http-utils";
import { logError } from "../core/log-error";
import { resolve } from "node:path";
import { toMarkdownPath } from "../routing/negotiate";
import { checkOrigin, OWN_ORIGIN_CHECK } from "../routing/origin";
import { normalizeNfc } from "../routing/route-match";
import { getRequestScope } from "../core/request-scope";

export { parseSafeJson, type StandardSchemaV1 };
export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_SUPPORTED_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18"] as const;
export type McpProtocolVersion = (typeof MCP_SUPPORTED_VERSIONS)[number];
const SUPPORTED_SET = new Set<string>(MCP_SUPPORTED_VERSIONS);

/** Says what a tool takes and checks it: Zod 4.2, ArkType, Valibot with `toStandardJsonSchema()`. */
type ToolSchema<Input> = StandardSchemaV1<unknown, Input> & {
  readonly "~standard": { readonly jsonSchema: { input: (options: { target: string }) => Record<string, unknown> } };
};
/** What a tool does, so that an agent knows which calls need no confirmation. Without it, clients assume the worst. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}
export interface McpTool<Input = Record<string, unknown>, Auth = unknown> {
  name: string;
  description: string;
  /** Without it the tool takes no arguments, and the handler gets none. */
  inputSchema?: ToolSchema<Input>;
  annotations?: McpToolAnnotations;
  handler: (input: Input, context: { request: Request; auth: Auth }) => unknown | Promise<unknown>;
}
type AnyMcpTool<Auth = unknown> = {
  name: string;
  description: string;
  inputSchema?: ToolSchema<unknown>;
  annotations?: McpToolAnnotations;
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
  token?: string;
  auth?:
    | "public"
    | ((
        request: Request,
      ) => Auth | Response | false | null | undefined | Promise<Auth | Response | false | null | undefined>);
  origin?: string;
  allowedOrigins?: readonly string[];
  maxBodyBytes?: number;
  tools?: readonly AnyMcpTool<Auth>[];
  resources?: readonly McpResource<Auth>[];
}

const TOOL_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;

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
    const cleanPath = normalizeNfc(p.path.startsWith("/") ? p.path : "/" + p.path);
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

const NO_ARGUMENTS = { type: "object", additionalProperties: false };

/** What `tools/list` shows. A schema that can only show or only check is refused at the start, not when an agent calls. */
function describeInput({ name, inputSchema }: AnyMcpTool<never>): Record<string, unknown> {
  if (inputSchema === undefined) return NO_ARGUMENTS;
  const standard = (inputSchema as Partial<ToolSchema<unknown>> | null)?.["~standard"];
  if (typeof standard?.validate !== "function" || typeof standard.jsonSchema?.input !== "function") {
    throw new Error(
      `MCP tool "${name}": inputSchema must be a schema that checks the arguments and says what they are, such as z.object({ … }) of Zod 4.2 or later. Plain JSON Schema checks nothing.`,
    );
  }
  const described = standard.jsonSchema.input({ target: "draft-2020-12" });
  if ((described.type ?? "object") !== "object") throw new Error(`MCP tool "${name}": inputSchema must be an object`);
  return { type: "object", ...described };
}

const formatSchemaIssues = (res: { errors: Record<string, string[]>; formErrors: string[] }): string => {
  const parts: string[] = [...res.formErrors];
  for (const [key, msgs] of Object.entries(res.errors)) {
    for (const msg of msgs) parts.push(`${key}: ${msg}`);
  }
  return parts.join("; ") || "Validation failed";
};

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
  if ("exposeErrors" in config) {
    throw new Error(
      'bloodjet/mcp: "exposeErrors" is gone. Catch the error in the handler of the tool and return the text that the agent may read.',
    );
  }
  const maxBodyBytes = requirePositiveInt(config.maxBodyBytes ?? 1_048_576, "maxBodyBytes");
  const toolMap = new Map<string, AnyMcpTool<Auth>>(),
    inputs = new Map<string, Record<string, unknown>>(),
    resourceMap = new Map<string, McpResource<Auth>>();
  for (const t of config.tools ?? []) {
    if (!TOOL_NAME_RE.test(t.name)) throw new Error(`Invalid MCP tool name: "${t.name}"`);
    if (toolMap.has(t.name)) throw new Error(`Duplicate MCP tool: "${t.name}"`);
    toolMap.set(t.name, t);
    inputs.set(t.name, describeInput(t));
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
    const scope = getRequestScope();
    if (
      !checkOrigin(request, {
        origin: config.origin ?? scope?.siteOrigin ?? undefined,
        allowedOrigins: config.allowedOrigins,
        dev: scope?.dev,
      })
    ) {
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
    if ((request.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase() !== "application/json")
      return rpcErr(415, null, -32600, "Content-Type must be application/json");

    const bodyResult = await readBoundedBody(request, maxBodyBytes, {
      setting: "maxBodyBytes of createMcpHandler()",
      by: "reader",
    });
    if ("status" in bodyResult) {
      return rpcErr(
        bodyResult.status,
        null,
        -32600,
        bodyResult.status === 413 ? `Request body exceeds ${maxBodyBytes} bytes` : "Failed to read request body",
      );
    }
    let msg: { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: Record<string, unknown> };
    try {
      msg = parseSafeJson(new TextDecoder().decode(bodyResult.bytes), 32) as typeof msg;
    } catch (err) {
      if (err instanceof RangeError) return rpcErr(400, null, -32602, err.message);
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
            inputSchema: inputs.get(t.name),
            annotations: t.annotations,
          })),
        },
        ver,
      );
    if (method === "tools/call") {
      const tool = toolMap.get(String(params.name));
      if (!tool) return rpcErr(isModern ? 404 : 200, id, -32602, `Unknown tool: ${String(params.name)}`, ver);
      const rawArgs = params.arguments ?? {};
      if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return rpcErr(isModern ? 400 : 200, id, -32602, "Invalid tool arguments: must be an object", ver);
      }
      const answer = (text: string, isError: boolean) => rpcOk(id, { content: [{ type: "text", text }], isError }, ver);
      try {
        let parsedArgs: unknown = {};
        if (tool.inputSchema) {
          const res = await validateStandardSchema(tool.inputSchema, rawArgs);
          // Not a protocol error, because agents show their model only this one, which can then try again.
          if (!res.ok) return answer(`Invalid arguments: ${formatSchemaIssues(res)}`, true);
          parsedArgs = res.value;
        }
        const out = await (tool.handler as (input: unknown, ctx: { request: Request; auth: Auth }) => unknown)(
          parsedArgs,
          { request, auth: authVal },
        );
        return answer(typeof out === "string" ? out : JSON.stringify(out, null, 2), false);
      } catch (err) {
        logError(err, `[bloodjet] MCP tool "${tool.name}" failed`);
        return answer("Tool execution failed", true);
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
