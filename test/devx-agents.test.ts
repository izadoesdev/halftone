import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSafe } from "./_platform";
import { mkdir } from "node:fs/promises";
import { init } from "../src/build/init";
import { MCP_PROTOCOL_VERSION } from "../src/batteries/mcp";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rmSafe(root));

function devMcp(url: string, method: string, params?: Record<string, unknown>, headers?: Record<string, string>) {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    "Mcp-Method": method,
    ...headers,
  };
  if (method === "tools/call" && typeof params?.name === "string") h["Mcp-Name"] = params.name;
  return fetch(url, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}

test("bloodjet init writes version-matched AGENTS.md & CLAUDE.md and NEVER overwrites user files", async () => {
  const siteDir = root + "/fresh";
  await init(siteDir);
  const agents = await Bun.file(siteDir + "/AGENTS.md").text();
  const claude = await Bun.file(siteDir + "/CLAUDE.md").text();
  expect(agents).toContain("node_modules/bloodjet/docs/index.md");
  expect(agents).toContain("bloodjet check --json");
  expect(claude).toBe("@AGENTS.md\n");

  // User customizes AGENTS.md; re-running --agents or init never overwrites it!
  await Bun.write(siteDir + "/AGENTS.md", "# My Custom Team Rules\n");
  await init(siteDir, { agentsOnly: true });
  expect(await Bun.file(siteDir + "/AGENTS.md").text()).toBe("# My Custom Team Rules\n");

  // Pre-existing AGENTS.md in an otherwise empty directory is preserved during init!
  const preDir = root + "/pre";
  await mkdir(preDir, { recursive: true });
  await Bun.write(preDir + "/AGENTS.md", "# Pre-existing\n");
  await init(preDir);
  expect(await Bun.file(preDir + "/AGENTS.md").text()).toBe("# Pre-existing\n");
  expect(await Bun.file(preDir + "/CLAUDE.md").text()).toBe("@AGENTS.md\n");
});

test("dev-only /_bloodjet/mcp exposes routes, weights, requests, docs, errors, SEO check, blocks DNS rebinding/Origins, and is absent in prod", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      meta: { title: "Acme", description: "Acme site" },
      visitor: null, pages: [
        { path: "/", body: <main><h1>Home</h1><a href="/about/">About</a></main> },
        { path: "/about/", meta: { title: "About", description: "About us" }, body: <main><h1>About</h1><a href="/">Home</a></main> },
        { path: "/live/", meta: { title: "Live" }, body: null, render: () => <main><h1>Live</h1></main> },
      ],
    } satisfies Site;`,
  );

  // 1. Verify dev server /_bloodjet/mcp works and blocks hostile Host & Origin
  using devServer = dev(root, 0);
  const mcpUrl = new URL("/_bloodjet/mcp", devServer.url).href;

  // Hit a route first so recentRequests has an entry (with a sensitive Cookie that must NOT be logged)
  await fetch(new URL("/", devServer.url), { headers: { Cookie: "session=top-secret" } });

  // Cross-site Origin blocked with 403
  const badOrigin = await devMcp(mcpUrl, "tools/list", undefined, { Origin: "https://evil.example" });
  expect(badOrigin.status).toBe(403);

  // DNS rebinding (attacker Host header) blocked with 403
  const dnsRebind = await devMcp(mcpUrl, "tools/list", undefined, { Host: `evil.example:${devServer.port}` });
  expect(dnsRebind.status).toBe(403);

  // Legitimate loopback calls succeed
  const listRes = await devMcp(mcpUrl, "tools/list");
  expect(listRes.status).toBe(200);
  const { tools } = (await listRes.json()).result;
  // An agent asks its user before every call of a tool that doesn't say it only reads.
  expect(tools.filter((tool: any) => tool.annotations?.readOnlyHint !== true)).toEqual([]);
  expect(tools.map((tool: any) => tool.name)).toEqual([
    "list_routes",
    "get_errors",
    "get_page_weights",
    "get_recent_requests",
    "lookup_docs",
    "run_check",
    "inspect_page",
  ]);

  const routesOut = JSON.parse(
    (await (await devMcp(mcpUrl, "tools/call", { name: "list_routes", arguments: {} })).json()).result.content[0].text,
  );
  expect(routesOut.staticPages).toContain("/");
  expect(routesOut.staticPages).toContain("/about/");

  const weightsOut = JSON.parse(
    (await (await devMcp(mcpUrl, "tools/call", { name: "get_page_weights", arguments: {} })).json()).result.content[0]
      .text,
  );
  expect(weightsOut.pages.find((p: any) => p.path === "/").initialJsBytes).toBe(0);
  expect(weightsOut.pages.find((p: any) => p.path === "/").markdownBytes).toBeGreaterThan(5);

  const reqsOut = JSON.parse(
    (await (await devMcp(mcpUrl, "tools/call", { name: "get_recent_requests", arguments: { limit: 10 } })).json())
      .result.content[0].text,
  );
  expect(reqsOut.requests.some((r: any) => r.path === "/" && r.status === 200)).toBe(true);
  expect(JSON.stringify(reqsOut)).not.toContain("top-secret");

  const docsOut = JSON.parse(
    (await (await devMcp(mcpUrl, "tools/call", { name: "lookup_docs", arguments: { topic: "seo-and-agents" } })).json())
      .result.content[0].text,
  );
  expect(docsOut.content).toContain("bloodjet/mcp");

  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await (await devMcp(mcpUrl, "tools/call", { name, arguments: args })).json()).result.content[0].text);

  // docs/api.md names it in several sections, and so do other pages.
  for (const [name, given, reason] of [
    ["get_recent_requests", { limit: 51 }, "limit: must be a whole number from 1 to 50"],
    ["lookup_docs", { topic: 5 }, "topic: must be a string"],
    ["run_check", { url: "/" }, "url: unknown, expected: browser, page"],
    ["inspect_page", {}, "path: missing"],
  ] as const) {
    const { result } = await (await devMcp(mcpUrl, "tools/call", { name, arguments: given })).json();
    expect([result.isError, result.content[0].text]).toEqual([true, `Invalid arguments: ${reason}`]);
  }
  const { matches } = await call("lookup_docs", { query: "defineTool" });
  expect(new Set(matches.map((match: any) => match.file)).size).toBeGreaterThan(1);
  for (const match of matches) expect(match.text).toContain("defineTool");
  const both = await call("lookup_docs", { query: "ttl tags" });
  expect(both.matches.length).toBeGreaterThan(2);
  for (const match of both.matches) expect(match.text.toLowerCase()).toMatch(/ttl[^]*tags|tags[^]*ttl/);

  // The same findings as `bloodjet check`: a type error and a broken link, which the SEO check alone never told.
  expect(await call("run_check", {})).toMatchObject({ schema: 1, errors: 0 });
  await write("lib/price.ts", `export const price: number = "free";\n`);
  await write("site.tsx", (await Bun.file(`${root}/site.tsx`).text()).replace('href="/"', 'href="/gone/"'));
  const broken = await call("run_check", {});
  const kinds = broken.issues.map((issue: any) => issue.kind);
  expect(kinds).toContain("type-error");
  expect(kinds).toContain("broken-link");
  await write("lib/price.ts", "");
  await write("site.tsx", (await Bun.file(`${root}/site.tsx`).text()).replace('href="/gone/"', 'href="/"'));

  // 2. Verify production start() NEVER mounts /_bloodjet/mcp!
  await publish(root);
  using prodServer = await start(root, 0);
  const prodMcp = await devMcp(new URL("/_bloodjet/mcp", prodServer.url).href, "tools/list");
  expect(prodMcp.status).not.toBe(200);
});

test("CLI --json works on --version, init, build, and unknown commands with proper exit codes", async () => {
  const runCli = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  };

  const ver = await runCli("--version", "--json");
  expect(ver.code).toBe(0);
  expect(JSON.parse(ver.stdout).name).toBe("bloodjet");

  const bad = await runCli("buidl", "--json");
  expect(bad.code).toBe(2);
  const badJson = JSON.parse(bad.stdout);
  expect(badJson.ok).toBe(false);
  expect(badJson.fix).toContain("build");

  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Hi" }, body: <h1>Hi</h1> }] };`);
  const built = await runCli("build", root, "--json");
  expect(built.code).toBe(0);
  const builtJson = JSON.parse(built.stdout);
  expect(builtJson.ok).toBe(true);
  expect(builtJson.pages).toBe(1);
});

test("docs/api.md includes full option/interface field types and omits removed island()", async () => {
  const actual = await Bun.file(`${import.meta.dir}/../docs/api.md`).text();
  expect(actual).toContain("## `bloodjet`");
  expect(actual).toContain("interface Context<");
  expect(actual).toContain("request: Request;");
  expect(actual).toContain("type RateLimitOptions =");
  expect(actual).toContain("type CollectionOptions<");
  expect(actual).toContain("interface CacheOptions<");
  expect(actual).toContain("interface RedirectRule");
  expect(actual).toContain("signIn(path: string");
  expect(actual).not.toContain("function island<");
});
