import { z } from "zod";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createMcpHandler, defineTool, MCP_PROTOCOL_VERSION, pageResources } from "../src/batteries/mcp";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

function mcpPost(
  url: string,
  method: string,
  params?: Record<string, unknown>,
  opts?: { id?: number | null; headers?: Record<string, string>; name?: string; version?: string; methodHdr?: string },
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "MCP-Protocol-Version": opts?.version ?? MCP_PROTOCOL_VERSION,
    "Mcp-Method": opts?.methodHdr ?? method,
    ...opts?.headers,
  };
  if (opts?.name !== undefined) headers["Mcp-Name"] = opts.name;
  else if (method === "tools/call" && typeof params?.name === "string") headers["Mcp-Name"] = params.name;
  else if (method === "resources/read" && typeof params?.uri === "string") headers["Mcp-Name"] = params.uri;

  const body: Record<string, unknown> = { jsonrpc: "2.0", method };
  if (opts?.id !== null) body.id = opts?.id ?? 1;
  if (params !== undefined) body.params = params;
  return fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
}

test("bloodjet/mcp enforces auth, Origin checks, 2026-07-28 headers, input validation, and exposes chosen tools & page resources", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Acme Docs</h1><p>Public guide.</p></main> },
        { path: "/secret/", meta: { title: "Secret" }, body: <main><h1>Not exposed</h1></main> },
      ],
    } satisfies Site;`,
  );
  await write(
    "api/mcp.ts",
    `import { createMcpHandler, defineTool, pageResources } from "bloodjet/mcp";
    import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
    const handler = createMcpHandler({
      name: "acme-mcp",
      version: "1.0.0",
      auth: (req) => {
        const auth = req.headers.get("authorization");
        return auth === "Bearer secret-token" ? { user: "alice" } : null;
      },
      tools: [
        defineTool({
          name: "sum",
          description: "Add two numbers",
          inputSchema: z.strictObject({ a: z.number(), b: z.number() }),
          handler: ({ a, b }, { auth }) => ({ total: a + b, by: auth.user }),
        }),
        defineTool({
          name: "crash",
          description: "Throws internal error",
          handler: () => { throw new Error("DATABASE_PASSWORD=leaked"); },
        }),
      ],
      resources: pageResources({
        distDir: import.meta.dir + "/../dist",
        origin: "https://acme.example",
        pages: [{ path: "/", name: "Home", description: "Public docs home" }],
      }),
    });
    export const POST = (req: Request) => handler(req);
    export const GET = (req: Request) => handler(req);`,
  );

  await publish(root);
  using server = await start(root, 0);
  const url = new URL("/api/mcp", server.url).href;
  const auth = { Authorization: "Bearer secret-token" };

  // 1. GET returns 405 (2026-07-28 is POST-only)
  expect((await fetch(url)).status).toBe(405);

  // 2. Disallowed Origin rejected with 403 BEFORE auth
  const badOrigin = await mcpPost(url, "tools/list", undefined, {
    headers: { ...auth, Origin: "https://evil.example" },
  });
  expect(badOrigin.status).toBe(403);

  // 3. Missing/wrong auth rejected with 401 + WWW-Authenticate
  const unauth = await mcpPost(url, "tools/list");
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("www-authenticate")).toBe("Bearer");

  // 4. 2026-07-28 HeaderMismatch (-32020) -> HTTP 400
  const badVer = await mcpPost(url, "tools/list", undefined, { version: "2024-11-05", headers: auth });
  expect(badVer.status).toBe(400);
  expect((await badVer.json()).error.code).toBe(-32020);

  const badMethodHdr = await mcpPost(url, "tools/list", undefined, { methodHdr: "ping", headers: auth });
  expect(badMethodHdr.status).toBe(400);
  expect((await badMethodHdr.json()).error.code).toBe(-32020);

  const badNameHdr = await mcpPost(
    url,
    "tools/call",
    { name: "sum", arguments: { a: 1, b: 2 } },
    { name: "other", headers: auth },
  );
  expect(badNameHdr.status).toBe(400);
  expect((await badNameHdr.json()).error.code).toBe(-32020);

  // 5. tools/list & valid tools/call
  const listRes = await mcpPost(url, "tools/list", undefined, { headers: auth });
  expect(listRes.status).toBe(200);
  expect((await listRes.json()).result.tools.map((t: any) => t.name)).toEqual(["sum", "crash"]);

  const callRes = await mcpPost(url, "tools/call", { name: "sum", arguments: { a: 19, b: 23 } }, { headers: auth });
  expect(callRes.status).toBe(200);
  expect(JSON.parse((await callRes.json()).result.content[0].text)).toEqual({ total: 42, by: "alice" });

  // 6. Wrong arguments go back to the model, which can correct them; prototype pollution is rejected with -32602
  for (const [reason, args] of [
    ["a: Invalid input: expected number, received string", { a: "nope", b: 2 }],
    ["b: Invalid input: expected number, received undefined", { a: 1 }],
    ['Unrecognized key: "extra"', { a: 1, b: 2, extra: 3 }],
  ]) {
    const refused = await mcpPost(url, "tools/call", { name: "sum", arguments: args }, { headers: auth });
    expect(refused.status).toBe(200);
    expect((await refused.json()).result).toEqual({
      content: [{ type: "text", text: `Invalid arguments: ${reason}` }],
      isError: true,
    });
  }

  const protoAttack = await fetch(url, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "sum",
    },
    body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"sum","arguments":{"a":1,"b":2,"__proto__":{"polluted":true}}}}',
  });
  expect(protoAttack.status).toBe(400);

  // Prototype-pollution keys MUST also be rejected when additionalProperties is NOT false (default)
  const openProto = await fetch(url, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "crash",
    },
    body: '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"crash","arguments":{"constructor":{"prototype":{"p":1}}}}}',
  });
  expect(openProto.status).toBe(400);
  expect((await openProto.json()).error.code).toBe(-32602);

  // 7. Thrown tool error is masked (never leaks secrets/stack traces)
  const crashRes = await mcpPost(url, "tools/call", { name: "crash", arguments: {} }, { headers: auth });
  expect(crashRes.status).toBe(200);
  const crashJson = await crashRes.json();
  expect(crashJson.result.isError).toBe(true);
  expect(crashJson.result.content[0].text).not.toContain("DATABASE_PASSWORD");

  // 8. Resources: ONLY explicitly allowed "/" exposed; "/secret/" & traversal rejected with 404/-32002
  const resList = await mcpPost(url, "resources/list", undefined, { headers: auth });
  expect((await resList.json()).result.resources.map((r: any) => r.uri)).toEqual(["https://acme.example/"]);

  const resRead = await mcpPost(url, "resources/read", { uri: "https://acme.example/" }, { headers: auth });
  expect(resRead.status).toBe(200);
  const readJson = await resRead.json();
  expect(readJson.result.contents[0].mimeType).toBe("text/markdown");
  expect(readJson.result.contents[0].text).toContain("# Acme Docs");

  const secretRead = await mcpPost(url, "resources/read", { uri: "https://acme.example/secret/" }, { headers: auth });
  expect(secretRead.status).toBe(404);
  expect((await secretRead.json()).error.code).toBe(-32002);

  // 9. Unknown method -> HTTP 404 + -32601; notification -> 202 Accepted
  const unknown = await mcpPost(url, "nope/method", undefined, { headers: auth });
  expect(unknown.status).toBe(404);
  expect((await unknown.json()).error.code).toBe(-32601);

  const notif = await mcpPost(url, "notifications/cancelled", undefined, { id: null, headers: auth });
  expect(notif.status).toBe(202);
});

test("bloodjet/mcp requires explicit auth config and rejects oversized bodies", async () => {
  expect(() => createMcpHandler({ name: "x", version: "1", auth: undefined as any })).toThrow(/auth/);
  const h = createMcpHandler({ name: "x", version: "1", auth: "public", maxBodyBytes: 64 });
  const res = await h(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        "Mcp-Method": "ping",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(200) } }),
    }),
  );
  expect(res.status).toBe(413);
});

test("bloodjet/mcp cancels oversized chunked streams without full buffering and decodes base64 Mcp-Name", async () => {
  let chunksPulled = 0;
  const h = createMcpHandler({
    name: "x",
    version: "1",
    auth: "public",
    maxBodyBytes: 256,
    tools: [defineTool({ name: "echo", description: "Echo", handler: () => "ok" })],
  });
  const stream = new ReadableStream({
    pull(ctrl) {
      chunksPulled++;
      ctrl.enqueue(new Uint8Array(100).fill(97));
      if (chunksPulled > 100) ctrl.close();
    },
  });
  const over = await h(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        "Mcp-Method": "ping",
      },
      body: stream,
    }),
  );
  expect(over.status).toBe(413);
  expect(chunksPulled).toBeLessThan(10);

  // Base64-encoded Mcp-Name per 2026-07-28 spec
  const encoded = `=?base64?${Buffer.from("echo").toString("base64")}?=`;
  const okRes = await h(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": encoded,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } }),
    }),
  );
  expect(okRes.status).toBe(200);
});

test("a tool shows the schema that checks its arguments, and one that can't check them is refused at the start", async () => {
  const serve = (tool: object) =>
    createMcpHandler({ name: "x", version: "1", auth: "public", tools: [tool as ReturnType<typeof defineTool>] });
  const tool = { name: "t", description: "T", handler: (input: unknown) => input };
  const call = async (over: object, method: string, args?: object) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name: "t", arguments: args } });
    const headers = { "Content-Type": "application/json" };
    return (
      await (await serve({ ...tool, ...over })(new Request("http://x.test/", { method: "POST", headers, body }))).json()
    ).result;
  };
  const inputSchema = z.object({ a: z.number() });
  expect((await call({ inputSchema }, "tools/list")).tools[0].inputSchema).toMatchObject({
    type: "object",
    properties: { a: { type: "number" } },
    required: ["a"],
  });
  expect((await call({}, "tools/list")).tools[0].inputSchema).toEqual({ type: "object", additionalProperties: false });
  // A tool that takes nothing gets nothing, whatever an agent sends.
  expect((await call({}, "tools/call", { a: 1 })).content[0].text).toBe("{}");

  const { validate, jsonSchema } = inputSchema["~standard"];
  for (const cannot of [
    { type: "object", properties: { a: { type: "number" } } },
    { "~standard": { version: 1, validate } },
    { "~standard": { version: 1, jsonSchema } },
    null,
  ]) {
    expect(() => serve({ ...tool, inputSchema: cannot })).toThrow('MCP tool "t": inputSchema must be a schema that');
  }
  expect(() => serve({ ...tool, inputSchema: z.string() })).toThrow("must be an object");
});

test("bloodjet/mcp supports stateless 2025-11-25 and 2025-06-18 initialize/initialized negotiation without Mcp-Method headers", async () => {
  const h = createMcpHandler({
    name: "compat-mcp",
    version: "1.0.0",
    auth: "public",
    tools: [
      defineTool({
        name: "double",
        description: "Double a number",
        inputSchema: z.object({ n: z.number() }),
        handler: ({ n }) => n * 2,
      }),
    ],
  });

  for (const ver of ["2025-11-25", "2025-06-18"]) {
    // 1. initialize without MCP-Protocol-Version header negotiates requested version
    const initRes = await h(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: ver, capabilities: {}, clientInfo: { name: "sdk", version: "1" } },
        }),
      }),
    );
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-protocol-version")).toBe(ver);
    expect(initRes.headers.get("mcp-session-id")).toBeNull();
    const initJson = await initRes.json();
    expect(initJson.result.protocolVersion).toBe(ver);

    // 2. notifications/initialized -> 202 Accepted
    const notifRes = await h(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "MCP-Protocol-Version": ver },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
    );
    expect(notifRes.status).toBe(202);

    // 3. tools/list & tools/call work with MCP-Protocol-Version header and NO Mcp-Method/Mcp-Name
    const listRes = await h(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": ver,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      }),
    );
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).result.tools.map((t: any) => t.name)).toEqual(["double"]);

    const callRes = await h(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": ver,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "double", arguments: { n: 21 } },
        }),
      }),
    );
    expect(callRes.status).toBe(200);
    expect((await callRes.json()).result.content[0].text).toBe("42");
  }

  // Unsupported version (2024-11-05) still rejected with 400
  const oldRes = await h(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "2024-11-05" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    }),
  );
  expect(oldRes.status).toBe(400);
});

test("bloodjet/mcp accepts any app-supplied bearer-token auth returning Auth, false (401), or Response (403/429/503)", async () => {
  const h = createMcpHandler<{ sub: string }>({
    name: "bearer-test",
    version: "1.0.0",
    auth: (req) => {
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
      if (!token) return false;
      if (token === "no-scope") return new Response("Forbidden", { status: 403 });
      if (token === "limited")
        return new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "10" } });
      if (token === "down") return new Response("Unavailable", { status: 503, headers: { "Retry-After": "5" } });
      if (token === "good") return { sub: "usr_42" };
      return false;
    },
    tools: [
      defineTool({
        name: "whoami",
        description: "Return caller subject",
        handler: (_input, { auth }) => ({ sub: auth.sub }),
      }),
    ],
  });
  const call = (token?: string) =>
    h(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        }),
      }),
    );

  const missing = await call();
  expect(missing.status).toBe(401);
  expect(missing.headers.get("www-authenticate")).toBe("Bearer");
  expect((await missing.json()).error.code).toBe(-32001);

  expect((await call("bad")).status).toBe(401);
  expect((await call("no-scope")).status).toBe(403);
  const limited = await call("limited");
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("10");
  const down = await call("down");
  expect(down.status).toBe(503);
  expect(down.headers.get("retry-after")).toBe("5");

  const ok = await call("good");
  expect(ok.status).toBe(200);
  expect(await ok.text()).toContain("usr_42");
});

test("F-14b: createMcpHandler checks exact media type application/json (rejects text/plain; x=application/json)", async () => {
  const handler = createMcpHandler({ name: "t", version: "1.0.0", auth: "public" });
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  const bad = await handler(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "content-type": "text/plain; x=application/json" },
      body,
    }),
  );
  expect(bad.status).toBe(415);
  const ok = await handler(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body,
    }),
  );
  expect(ok.status).toBe(200);
});

test("a tool that fails tells the agent nothing, and the server's own log why", async () => {
  const tool = defineTool({
    name: "sync",
    description: "Fetches from GitHub",
    handler: () => {
      throw new Error("GitHub refused token=ghp_1234567890");
    },
  });
  const config = { name: "x", version: "1", auth: "public", tools: [tool] } as const;
  const request = new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sync", arguments: {} } }),
  });
  using printed = spyOn(console, "error").mockImplementation(() => {});
  const { result } = await (await createMcpHandler(config)(request)).json();
  expect(result).toEqual({ content: [{ type: "text", text: "Tool execution failed" }], isError: true });
  expect(printed.mock.calls.join()).toContain('MCP tool "sync" failed: Error: GitHub refused token=ghp_1234567890');
  expect(() => createMcpHandler({ ...config, exposeErrors: true } as never)).toThrow(/"exposeErrors" is gone. Catch/);
});

test("createMcpHandler returns 400 (not 413) when request body stream fails mid-read", async () => {
  const h = createMcpHandler({ name: "err-stream", version: "1.0.0", auth: "public" });
  const broken = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error("connection reset"));
    },
  });
  const res = await h(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: broken,
    }),
  );
  expect(res.status).toBe(400);
  expect((await res.json()).error.message).not.toContain("exceeds");
});
