import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { resolveMiddleware } from "../src/routing/rules";
import { rmSafe } from "./_platform";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.mw-cfg-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

test("resolveMiddleware rejects array or malformed Site.middleware with an actionable composeMiddleware message", () => {
  const noop = (_req: Request, _ctx: unknown, next: () => Promise<Response>) => next();
  expect(() => resolveMiddleware([{ match: ["/admin/*"], handle: noop }] as never)).toThrow(
    /Site\.middleware[\s\S]*composeMiddleware/,
  );
  expect(() => resolveMiddleware({ match: ["/admin/*"] } as never)).toThrow(/Site\.middleware/);
  expect(() => resolveMiddleware({ match: "/admin/*", handle: noop } as never)).toThrow(/Site\.middleware\.match/);
});

test("bloodjet check reports a clear Site.middleware / composeMiddleware error instead of crashing on middleware.handle.public", async () => {
  await write(
    "site.tsx",
    `export default {
  origin: "https://example.com",
  middleware: [
    { match: ["/admin/*"], handle: (_req: Request, _ctx: unknown, next: () => Promise<Response>) => next() },
  ],
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
  ],
};
`,
  );

  const proc = Bun.spawnSync([process.execPath, CLI, "check", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = proc.stdout.toString() + "\n" + proc.stderr.toString();
  expect(proc.exitCode).not.toBe(0);
  expect(out).not.toContain("middleware.handle.public");
  expect(out).not.toContain("undefined is not an object");
  expect(out).toContain("Site.middleware");
  expect(out).toContain("composeMiddleware");
  expect(out).toContain("site.tsx:3:");
});
