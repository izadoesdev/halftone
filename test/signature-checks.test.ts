import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { compile } from "../src/build/build";
import { linkDirSync, rmSafe } from "./_platform";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tmpDirs: string[] = [];

afterAll(async () => {
  for (const d of tmpDirs) await rmSafe(d);
});

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "bj-sig-"));
  tmpDirs.push(dir);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  linkDirSync(join(REPO_ROOT, "node_modules/preact"), join(dir, "node_modules/preact"));
  linkDirSync(join(REPO_ROOT, "node_modules/@types"), join(dir, "node_modules/@types"));
  linkDirSync(REPO_ROOT, join(dir, "node_modules/bloodjet"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

describe("Page/meta 2-arg and action 1-arg signature checks", () => {
  test("rejects 2-arg Page.render, file-route default, meta, and layout", async () => {
    const r1 = makeProject({
      "site.tsx":
        'export default { pages: [{ path: "/", body: <h1>H</h1> }, { path: "/p/[slug]/", render: (_req: any, { params }: any) => <h1>{params.slug}</h1> }] };\n',
    });
    await expect(compile(r1)).rejects.toThrow(/takes 2 arguments.*one object/);

    const r3 = makeProject({
      "routes/page.tsx": "export default function Home() { return <h1>H</h1>; }\n",
      "routes/posts/[slug]/page.tsx":
        'export const staticParams = () => [{ slug: "a" }];\nexport default function Post(_req: any, { params }: any) { return <h1>{params.slug}</h1>; }\n',
    });
    await expect(compile(r3)).rejects.toThrow(/Page component.*takes 2 arguments.*one object/);

    const r4 = makeProject({
      "routes/page.tsx": "export default function Home() { return <h1>H</h1>; }\n",
      "routes/posts/[slug]/page.tsx":
        'export const staticParams = () => [{ slug: "a" }];\nexport const meta = (_req: any, { params }: any) => ({ title: params.slug });\nexport default function Post({ params }: any) { return <h1>{params.slug}</h1>; }\n',
    });
    await expect(compile(r4)).rejects.toThrow(/Page meta.*takes 2 arguments.*one object/);
  });

  test("rejects 1-arg destructured page-context in Page.action (arrow, function decl/expr, and object method shorthand)", async () => {
    const arrow = makeProject({
      "site.tsx":
        'export default { pages: [{ path: "/", render: () => <form method="post"><button>Go</button></form>, action: async ({ request }: any) => new Response(request.method) }] };\n',
    });
    await expect(compile(arrow)).rejects.toThrow(/destructures a page context object.*actions take \(request, ctx\)/);

    const withDefault = makeProject({
      "site.tsx":
        'export default { pages: [{ path: "/", render: () => <form method="post"><button>Go</button></form>, action: async ({ params } = {} as any) => new Response(String(params)) }] };\n',
    });
    await expect(compile(withDefault)).rejects.toThrow(
      /destructures a page context object.*actions take \(request, ctx\)/,
    );

    const fnDecl = makeProject({
      "routes/page.tsx":
        'export async function action({ request }: any) { return new Response(request.method); }\nexport default function Home() { return <form method="post"><button>Go</button></form>; }\n',
    });
    await expect(compile(fnDecl)).rejects.toThrow(/destructures a page context object.*actions take \(request, ctx\)/);

    const fnExpr = makeProject({
      "site.tsx":
        'export default { pages: [{ path: "/", render: () => <form method="post"><button>Go</button></form>, action: async function ({ request }: any) { return new Response(request.method); } }] };\n',
    });
    await expect(compile(fnExpr)).rejects.toThrow(/destructures a page context object.*actions take \(request, ctx\)/);

    const shorthand = makeProject({
      "site.tsx":
        'export default { pages: [{ path: "/", render: () => <form method="post"><button>Go</button></form>, async action({ request }: any) { return new Response(request.method); } }] };\n',
    });
    await expect(compile(shorthand)).rejects.toThrow(
      /destructures a page context object.*actions take \(request, ctx\)/,
    );
  });

  test("keeps valid shapes quiet (defaults, rest, destructuring, Request destructuring, formAction, actions)", async () => {
    const ok = makeProject({
      "site.tsx":
        [
          'import type { Site } from "bloodjet";',
          'import { actions, formAction } from "bloodjet/forms";',
          "export default {",
          '  meta: { title: "Valid" },',
          "  layout: ({ children, ...rest }) => <main data-l={rest.locale}>{children}</main>,",
          "  pages: [",
          '    { path: "/", body: <h1>Home</h1> },',
          '    { path: "/rest/", render: (...args) => <p>{args.length}</p>, action: (...args) => new Response(String(args.length)) },',
          '    { path: "/def/", render: ({ searchParams = {} } = {} as any) => <p>{String(searchParams.q ?? "")}</p>, action: (req, ctx = {} as any) => new Response(req.method + String(!!ctx)) },',
          '    { path: "/req-destr/", render: () => <form method="post"><button>Go</button></form>, action: async ({ method, headers }) => new Response(method + String(!!headers)) },',
          '    { path: "/fa/", render: () => <form method="post"><button>Go</button></form>, action: formAction(async () => {}) },',
          '    { path: "/acts/", render: () => <form method="post"><button>Go</button></form>, action: actions({ save: async (req) => new Response(req.method) }) },',
          '    { path: "/shorthand-req/", render: () => <form method="post"><button>Go</button></form>, async action(request) { return new Response(request.method); } },',
          '    { path: "/shorthand-destr/", render: () => <form method="post"><button>Go</button></form>, async action({ headers, url }) { return new Response(url + String(!!headers)); } },',
          '    { path: "/two-arg/", render: () => <form method="post"><button>Go</button></form>, action: (request, { params }) => new Response(request.method + String(!!params)) },',
          "  ],",
          "} satisfies Site;",
        ].join("\n") + "\n",
      "routes/posts/[slug]/page.tsx":
        [
          'export const staticParams = () => [{ slug: "ok" }];',
          "export const meta = ({ params: { slug } = { slug: '' } }: any) => ({ title: slug });",
          "export default function Post({ params = { slug: '' }, ...rest }: any) { return <h1 data-p={rest.path}>{params.slug}</h1>; }",
        ].join("\n") + "\n",
    });
    const files = await compile(ok);
    expect(await files.get("/posts/ok/index.html")!.text()).toContain("ok");
  });
});
