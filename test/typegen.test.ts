import { linkDir } from "./_platform";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, rm, stat, symlink } from "node:fs/promises";
import { publish } from "../src/build/build";
import { href } from "../src/routing/route-match";
import { generateRouteTypes, writeRouteTypes } from "../src/routing/typegen";

let root: string;
const write = (rel: string, body: string) => Bun.write(`${root}/${rel}`, body);

beforeEach(async () => {
  root = `${import.meta.dir}/.typegen-${Bun.randomUUIDv7()}`;
  await mkdir(root, { recursive: true });
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("href() encodes RFC 3986 pchar, refuses dot traversal, and supports optional & catch-all segments", () => {
  expect(href("/")).toBe("/");
  expect(href("/about/")).toBe("/about/");
  expect(href("/posts/[slug]/", { slug: "hello world" })).toBe("/posts/hello%20world/");
  expect(href("/posts/[slug]/", { slug: "a/b?c#d" })).toBe("/posts/a%2Fb%3Fc%23d/");
  expect(href("/posts/[slug]/", { slug: "café" })).toBe("/posts/caf%C3%A9/");
  // RFC 3986 §3.3 pchar chars stay literal
  expect(href("/users/[handle]/", { handle: "@iza" })).toBe("/users/@iza/");
  expect(href("/tags/[tag]/", { tag: "c++" })).toBe("/tags/c++/");
  expect(href("/kv/[pair]/", { pair: "a=1,b:2" })).toBe("/kv/a=1,b:2/");
  // Optional & catch-all
  expect(href("/[[lang]]/about/")).toBe("/about/");
  expect(href("/[[lang]]/about/", { lang: "en" })).toBe("/en/about/");
  expect(href("/docs/[...slug]/", { slug: ["a", "b c"] })).toBe("/docs/a/b%20c/");
  expect(href("/docs/[...slug]/", { slug: ["a/b", "c"] })).toBe("/docs/a%2Fb/c/");
  expect(href("/docs/[[...slug]]/")).toBe("/docs/");
  expect(href("/docs/[[...slug]]/", { slug: ["x", "y"] })).toBe("/docs/x/y/");
  // Refuses missing params and dot traversal
  expect(() => href("/posts/[slug]/")).toThrow(/Missing required param/);
  expect(() => href("/docs/[...slug]/")).toThrow(/Missing required catch-all/);
  expect(() => href("/items/[id]/", { id: ".." })).toThrow(/Invalid route parameter/);
  expect(() => href("/items/[id]/", { id: "../../admin" })).toThrow(/Invalid route parameter/);
  expect(() => href("/items/[id]/", { id: "." })).toThrow(/Invalid route parameter/);
  expect(() => href("/docs/[...slug]/", { slug: ["a", "..", "b"] })).toThrow(/Invalid route parameter/);
});

test("generateRouteTypes types catch-alls as string[], supports basePath/trailingSlash, and omits errors", () => {
  const dts = generateRouteTypes(
    ["/", "/about/", "/posts/[slug]/", "/[[lang]]/guide/", "/docs/[...path]/", "/wiki/[[...all]]/", "/404", "/500"],
    { basePath: "/app", trailingSlash: false },
  );
  expect(dts).toContain('"/app": Record<never, never>;');
  expect(dts).toContain('"/app/posts/[slug]": { slug: string };');
  expect(dts).toContain('"/app/[[lang]]/guide": { lang?: string };');
  expect(dts).toContain('"/app/docs/[...path]": { path: string[] };');
  expect(dts).toContain('"/app/wiki/[[...all]]": { all: string[] };');
  expect(dts).not.toContain("/404");
  expect(dts).not.toContain("/500");
});

test("auto-generated types work with bun check without manual typegen, type catch-alls as string[], and catch typos", async () => {
  await mkdir(`${root}/node_modules`, { recursive: true });
  await linkDir(`${import.meta.dir}/..`, `${root}/node_modules/bloodjet`);
  await linkDir(`${import.meta.dir}/../node_modules/preact`, `${root}/node_modules/preact`);
  await linkDir(`${import.meta.dir}/../node_modules/@types`, `${root}/node_modules/@types`);
  await write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        jsxImportSource: "preact",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["bun"],
      },
    }),
  );
  await write("routes/page.tsx", `export default () => <h1>Home</h1>;`);
  await write("routes/about/page.tsx", `export default () => <h1>About</h1>;`);
  await write(
    "routes/posts/[slug]/page.tsx",
    `import { href, redirect } from "bloodjet";
     export default function Post(ctx: PageContext<"/posts/[slug]/">) {
       const slug: string = ctx.params.slug;
       const link: Href = href("/posts/[slug]/", { slug });
       if (slug === "old") return redirect("/about/");
       return <a href={link}>{slug}</a>;
     }`,
  );
  await write(
    "routes/docs/[...path]/page.tsx",
    `import { href } from "bloodjet";
     export default function Docs(ctx: PageContext<"/docs/[...path]/">) {
       const parts: string[] = ctx.params.path;
       const link: Href = href("/docs/[...path]/", { path: parts });
       return <a href={link}>{parts.join("/")}</a>;
     }`,
  );
  await write(
    "routes/api/items/[id]/route.ts",
    `export function GET(_req: Request, ctx: RouteContext<"/api/items/[id]">) {
       const id: string = ctx.params.id;
       return Response.json({ id });
     }`,
  );

  await publish(root);
  const dtsPath = `${root}/.bloodjet/routes.d.ts`;
  const mtime1 = (await stat(dtsPath)).mtimeMs;

  const ok = Bun.spawnSync([process.execPath, "check", "--no-pretty"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  expect(ok.exitCode).toBe(0);

  await Bun.sleep(15);
  await writeRouteTypes(root, [
    "/",
    "/about/",
    "/posts/[slug]/",
    "/docs/[...path]/",
    { path: "/api/items/[id]", kind: "endpoint" },
  ]);
  expect((await stat(dtsPath)).mtimeMs).toBe(mtime1);

  // Concurrent atomic writes never corrupt routes.d.ts
  await Promise.all(Array.from({ length: 8 }, (_, i) => writeRouteTypes(root, ["/", `/r${i}/`])));
  expect(await Bun.file(dtsPath).text()).toContain("BloodjetRouteMap");

  await writeRouteTypes(root, [
    "/",
    "/about/",
    "/posts/[slug]/",
    "/docs/[...path]/",
    { path: "/api/items/[id]", kind: "endpoint" },
  ]);
  await write(
    "bad-links.ts",
    `import { href, redirect } from "bloodjet";
     export const a = href("/does-not-exist/");
     export const b = href("/posts/[slug]/");
     export const c = href("/posts/[slug]/", { wrong: "x" });
     export const d = redirect("/typo/");`,
  );
  const bad = Bun.spawnSync([process.execPath, "check", "--no-pretty"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  expect(bad.exitCode).not.toBe(0);
  const out = bad.stdout.toString() + bad.stderr.toString();
  expect(out).toContain("/does-not-exist/");
  expect(out).toContain("/typo/");
});

test("bloodjet typegen CLI works with --json", async () => {
  await write("routes/page.tsx", `export default () => "Home";`);
  await write("routes/blog/[id]/page.tsx", `export default ({ params }: any) => params.id;`);
  const res = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "typegen", root, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(res.exitCode).toBe(0);
  const parsed = JSON.parse(res.stdout.toString());
  expect(parsed.ok).toBe(true);
  expect(await Bun.file(parsed.outPath).text()).toContain('"/blog/[id]/": { id: string };');
});

test("Context<...> and RouteParams<...> type catch-alls as string[], optional as string | undefined, and catch string mismatch", async () => {
  await mkdir(`${root}/node_modules`, { recursive: true });
  await linkDir(`${import.meta.dir}/..`, `${root}/node_modules/bloodjet`);
  await linkDir(`${import.meta.dir}/../node_modules/preact`, `${root}/node_modules/preact`);
  await linkDir(`${import.meta.dir}/../node_modules/@types`, `${root}/node_modules/@types`);
  await write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        jsxImportSource: "preact",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["bun"],
      },
    }),
  );
  await write(
    "good.ts",
    `import type { Context, RouteParams } from "bloodjet";
     export function a(ctx: Context<"[...key]">): string[] { return ctx.params.key; }
     export function b(ctx: Context<"[[...key]]">): string[] { return ctx.params.key; }
     export function c(ctx: Context<"[key]">): string { return ctx.params.key; }
     export function d(ctx: Context<"key">): string { return ctx.params.key; }
     export function e(ctx: Context<"[[lang]]">): string | undefined { return ctx.params.lang; }
     export function f(ctx: Context<"org" | "[...rest]">): [string, string[]] { return [ctx.params.org, ctx.params.rest]; }
     export function g(ctx: Context<"/api/files/[...key]">): string[] { return ctx.params.key; }
     export function h(p: RouteParams<"/[[lang]]/docs/[...path]/">): [string | undefined, string[]] { return [p.lang, p.path]; }
     export function i(ctx: Context<string, { ok: boolean }>): string { return ctx.params.any; }`,
  );
  const ok = Bun.spawnSync([process.execPath, "check", "--no-pretty"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  expect(ok.exitCode).toBe(0);

  await write(
    "bad.ts",
    `import type { Context } from "bloodjet";
     declare function needString(s: string): void;
     export function broken1(ctx: Context<"[...key]">) { needString(ctx.params.key); }
     export function broken2(ctx: Context<"/api/download/[...key]">) { needString(ctx.params.key); }`,
  );
  const bad = Bun.spawnSync([process.execPath, "check", "--no-pretty"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  expect(bad.exitCode).not.toBe(0);
  const out = bad.stdout.toString() + bad.stderr.toString();
  expect(out).toContain("bad.ts(3,");
  expect(out).toContain("bad.ts(4,");
  expect(out).toContain("string[]");
});
