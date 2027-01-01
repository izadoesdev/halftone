import { linkDir, typeCheck } from "./_platform";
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

/** Lets `bun check` find the packages and check this folder as a site made by `bloodjet init` is checked. */
async function setUpTypeCheck() {
  await mkdir(`${root}/node_modules`, { recursive: true });
  await linkDir(`${import.meta.dir}/..`, `${root}/node_modules/bloodjet`);
  await linkDir(`${import.meta.dir}/../node_modules/preact`, `${root}/node_modules/preact`);
  await linkDir(`${import.meta.dir}/../node_modules/@types`, `${root}/node_modules/@types`);
  await write("site.tsx", "export default { visitor: null };");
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
}

test("href() encodes RFC 3986 pchar, refuses dot traversal, and supports optional & catch-all segments", () => {
  expect(href("/")).toBe("/");
  expect(href("/about/")).toBe("/about/");
  expect(href("/posts/[slug]/", { slug: "hello world" })).toBe("/posts/hello%20world/");
  expect(href("/posts/[slug]/", { slug: "a?c#d" })).toBe("/posts/a%3Fc%23d/");
  expect(() => href("/posts/[slug]/", { slug: "a/b" })).toThrow(/path separators/);
  expect(() => href("/posts/[slug]/", { slug: "a\\b" })).toThrow(/path separators/);
  expect(href("/posts/[slug]/", { slug: "café" })).toBe("/posts/caf%C3%A9/");
  // RFC 3986 §3.3 pchar chars stay literal
  expect(href("/users/[handle]/", { handle: "@iza" })).toBe("/users/@iza/");
  expect(href("/tags/[tag]/", { tag: "c++" })).toBe("/tags/c++/");
  expect(href("/kv/[pair]/", { pair: "a=1,b:2" })).toBe("/kv/a=1,b:2/");
  // Optional & catch-all
  expect(href("/[[lang]]/about/")).toBe("/about/");
  expect(href("/[[lang]]/about/", { lang: "en" })).toBe("/en/about/");
  expect(href("/docs/[...slug]/", { slug: ["a", "b c"] })).toBe("/docs/a/b%20c/");
  expect(() => href("/docs/[...slug]/", { slug: ["a/b", "c"] })).toThrow(/path separators/);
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
  await setUpTypeCheck();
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

  const ok = typeCheck(root);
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
  const bad = typeCheck(root);
  expect(bad.exitCode).not.toBe(0);
  const out = bad.stdout.toString() + bad.stderr.toString();
  expect(out).toContain("/does-not-exist/");
  expect(out).toContain("/typo/");
});

test("bloodjet check names the route file, line and export that Bloodjet can't read, and accepts every right form", async () => {
  await setUpTypeCheck();
  await write(
    "routes/layout.tsx",
    `export const meta = { title: { template: "%s | Site", default: "Site" }, openGraph: { type: "website" } };
     export default ({ children, cookies, locals, params }: LayoutProps) => <div>{children}{cookies?.get("a")}{locals?.user}{params.id}</div>;
     type LayoutProps = {
       children: preact.VNode;
       cookies: Bun.CookieMap | undefined;
       locals: { user: string } | undefined;
       params: { id?: string };
     };`,
  );
  await write(
    "routes/page.tsx",
    `export const meta = { title: "Home", twitter: { card: "summary" }, robots: { index: true } };
     export const revalidate = 60, tags = ["home"];
     export const Helper = () => <b />;
     export default <main><h1>Home</h1></main>;`,
  );
  await write(
    "routes/user/[id]/page.tsx",
    `import type { Context, Metadata } from "bloodjet";
     export const live = true;
     export async function meta({ params }: PageContext<"/user/[id]/">): Promise<Metadata> { return { title: params.id }; }
     export const action = async (request: Request, context: Context) => ({ sent: await request.text() });
     export default ({ params, locals }: Context<"/user/[id]/", unknown, { user: string }>) => <h1>{params.id + locals.user}</h1>;`,
  );
  await write(
    "routes/shop/[id]/page.tsx",
    `import type { SharedContext } from "bloodjet";
     export const revalidate = 60;
     export const meta = ({ params }: SharedContext<"/shop/[id]/">) => ({ title: params.id });
     export const action = async (request: Request, { cookies }: PageContext<"/shop/[id]/">) => cookies.get("a");
     export default ({ params, searchParams }: SharedContext<"/shop/[id]/">) => <h1>{params.id + searchParams.size}</h1>;`,
  );
  await write(
    "routes/api/[id]/route.ts",
    `export const GET = (_: Request, { params }: RouteContext<"/api/[id]">) => new Response(params.id);`,
  );
  const check = () => {
    const command = [process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", root, "--json"];
    const { stdout } = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
    const { issues } = JSON.parse(stdout.toString()) as {
      issues: { kind: string; file: string; line: number; detail: string }[];
    };
    return issues.filter(({ kind }) => kind === "type-error");
  };
  expect(check()).toEqual([]);

  await write(
    "routes/page.tsx",
    `export const meta = { title: "Home" };\nexport const revalidate = "60";\nexport default <h1>Home</h1>;`,
  );
  await write(
    "routes/user/[id]/page.tsx",
    `export const live = true;\nexport default ({ params }: { params: { slug: string } }) => <h1>{params.slug}</h1>;`,
  );
  await write(
    "routes/shop/[id]/page.tsx",
    `export const revalidate = 60;\nexport default ({ cookies }: PageContext<"/shop/[id]/">) => <h1>{cookies.get("a")}</h1>;`,
  );
  await write("routes/api/[id]/route.ts", `\nexport const GET = () => ({ ok: true });`);
  await write(
    "routes/layout.tsx",
    `import type { Context } from "bloodjet";
export default ({ children, context }: { children?: unknown; context?: Context }) => <div>{children as string}{context?.params.id}</div>;`,
  );
  const found = check().map(({ file, line, detail }) => [file, line, /"(\w+)"/.exec(detail)?.[1], detail]);
  expect(found.sort()).toEqual([
    ["routes/api/[id]/route.ts", 2, "GET", expect.stringContaining("'Response'")],
    ["routes/layout.tsx", 2, "default", expect.stringContaining("LayoutGetsParamsCookiesAndLocalsWithoutContext")],
    ["routes/page.tsx", 2, "revalidate", expect.stringContaining("Type 'string' is not assignable to type 'number'")],
    ["routes/shop/[id]/page.tsx", 2, "default", expect.stringContaining("SharedContext")],
    ["routes/user/[id]/page.tsx", 2, "default", expect.stringContaining("Property 'slug' is missing")],
  ]);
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
  await setUpTypeCheck();
  await write(
    "good.ts",
    `import type { Context, Page, RouteParams } from "bloodjet";
     export function a(ctx: Context<"[...key]">): string[] { return ctx.params.key; }
     export function b(ctx: Context<"[[...key]]">): string[] { return ctx.params.key; }
     export function c(ctx: Context<"[key]">): string { return ctx.params.key; }
     export function d(ctx: Context<"key">): string { return ctx.params.key; }
     export function e(ctx: Context<"[[lang]]">): string | undefined { return ctx.params.lang; }
     export function f(ctx: Context<"org" | "[...rest]">): [string, string[]] { return [ctx.params.org, ctx.params.rest]; }
     export function g(ctx: Context<"/api/files/[...key]">): string[] { return ctx.params.key; }
     export function h(p: RouteParams<"/[[lang]]/docs/[...path]/">): [string | undefined, string[]] { return [p.lang, p.path]; }
     export function i(ctx: Context<string, { ok: boolean }>): string { return ctx.params.any; }
     export const pages = [
       { path: "/own/", render: (ctx) => ctx.request.url },
       { path: "/all/", revalidate: 60, meta: (ctx) => ({ title: ctx.params.a }), render: ({ params, result }) => params.a + result },
     ] satisfies Page[];`,
  );
  const ok = typeCheck(root);
  expect(ok.exitCode).toBe(0);

  await write(
    "bad.ts",
    `import type { Context, Page } from "bloodjet";
     declare function needString(s: string): void;
     export function broken1(ctx: Context<"[...key]">) { needString(ctx.params.key); }
     export function broken2(ctx: Context<"/api/download/[...key]">) { needString(ctx.params.key); }
     export const page = { path: "/all/", revalidate: 60, render: (ctx) => ctx.request.url } satisfies Page;`,
  );
  const bad = typeCheck(root);
  expect(bad.exitCode).not.toBe(0);
  const out = bad.stdout.toString() + bad.stderr.toString();
  expect(out).toContain("bad.ts(3,");
  expect(out).toContain("bad.ts(4,");
  expect(out).toContain("string[]");
  expect(out).toContain("Property 'request' does not exist on type 'AnySharedContext");
});
