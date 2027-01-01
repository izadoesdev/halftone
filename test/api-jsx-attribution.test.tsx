import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { rmSafe } from "./_platform";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.api-jsx-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

test("bloodjet check blames the offending api/*.ts file (with line and JSX hint) instead of site.tsx:1:1", async () => {
  await write(
    "site.tsx",
    `export default {
  pages: [{ path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> }],
};
`,
  );
  await write(
    "api/prices.ts",
    `export async function POST(req: Request) {
  const { price } = await req.json();
  return Response.json({ html: <strong>{price}</strong> });
}
`,
  );

  const proc = Bun.spawnSync([process.execPath, CLI, "check", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = proc.stdout.toString() + "\n" + proc.stderr.toString();
  expect(proc.exitCode).not.toBe(0);
  expect(out).not.toContain("site.tsx:1:1");
  expect(out).toContain("api/prices.ts:3");
  expect(out).toMatch(/JSX/i);
});

test("bloodjet check attributes ordinary syntax errors in src/api/*.ts to src/api/*.ts, not src/site.tsx:1:1", async () => {
  await write(
    "src/site.tsx",
    `export default {
  pages: [{ path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> }],
};
`,
  );
  await write(
    "src/api/broken.ts",
    `export function GET() {
  return Response.json({ ok: );
}
`,
  );

  const proc = Bun.spawnSync([process.execPath, CLI, "check", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = proc.stdout.toString() + "\n" + proc.stderr.toString();
  expect(proc.exitCode).not.toBe(0);
  expect(out).not.toContain("src/site.tsx:1:1");
  expect(out).toContain("src/api/broken.ts:2");
});

test("docs/realtime.md publish example uses data-only publish() without JSX in api/*.ts", async () => {
  const doc = await Bun.file(join(import.meta.dir, "..", "docs", "realtime.md")).text();
  expect(doc).not.toContain("publishHtml");
  expect(doc).toContain("ticker.publish(");
  expect(doc).not.toMatch(/Publish from any `api\/\*\.ts` or page `action`:\s*\n+```tsx/);
});
