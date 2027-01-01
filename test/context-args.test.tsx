import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import type { Context, SharedContext, Site } from "../src/index";
import { start } from "../src/server/serve";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tmpDirs: string[] = [];

afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function makeSite(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "bj-ctx-args-"));
  tmpDirs.push(dir);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules/preact"), join(dir, "node_modules/preact"));
  symlinkSync(join(REPO_ROOT, "node_modules/@types"), join(dir, "node_modules/@types"));
  symlinkSync(REPO_ROOT, join(dir, "node_modules/bloodjet"));
  writeFileSync(
    join(dir, "tsconfig.json"),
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
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

async function buildDisk(root: string) {
  const files = await compile(root);
  const dist = join(root, "dist");
  rmSync(dist, { recursive: true, force: true });
  for (const [rel, blob] of files) {
    const out = join(dist, rel);
    mkdirSync(dirname(out), { recursive: true });
    await Bun.write(out, blob);
  }
}

// Type-level proof: old 2-argument (req, ctx) page render is a TypeScript error
export const _typeCheckSite: Site = {
  visitor: null,
  pages: [
    { path: "/", body: <h1>H</h1> },
    {
      path: "/ok/[id]",
      render: ({ params, searchParams, request }) => (
        <p>
          {params.id}:{String(searchParams.q ?? "")}:{request.method}
        </p>
      ),
    },
    {
      path: "/bad/[id]",
      // @ts-expect-error Page.render takes a single context object, not (req, ctx)
      render: (_req: Request, { params }: { params: Record<string, string> }) => <p>{params.id}</p>,
    },
    {
      path: "/shared/",
      revalidate: 60,
      render: ({ params, searchParams, log }) => [params.id, searchParams.q, typeof log],
    },
    { path: "/shared/[id]/", revalidate: 60, render: ({ params }: SharedContext<"/shared/[id]/">) => params.id },
    // @ts-expect-error a page that is made once for all visitors has no request
    {
      path: "/shared/bad/",
      revalidate: 60,
      render: ({ request }: Context) => request.url,
    },
  ],
};

describe("Single object signature for pages, layouts, and meta/head", () => {
  test("pages, layouts, and meta/head receive one plain object; API routes, middleware, and actions stay (request, ctx)", async () => {
    const root = makeSite({
      "site.tsx": `export default {
        visitor: null,
        middleware: async (req: Request, ctx: any, next: () => Promise<Response>) => {
          ctx.locals.who = req.headers.get("x-who") ?? "anon";
          return next();
        },
      };`,
      "routes/layout.tsx": `export default function RootLayout({ children, path, locale, params, locals }: any) {
        return <div data-path={path} data-locale={locale} data-id={params.id ?? params.slug ?? ""} data-who={locals?.who ?? ""}>{children}</div>;
      }`,
      "routes/page.tsx": `export const meta = { title: "Home", description: "Home" };
        export default () => <h1>Home</h1>;`,
      "routes/e/[id]/not-found.tsx": `export default function NF({ path, params, searchParams }: any) {
        return <p>nf:{path}:{params.id}:{String(searchParams.why ?? "")}</p>;
      }`,
      "routes/e/[id]/error.tsx": `export default function Err({ error, path, params, searchParams }: any) {
        return <p>err:{error.message}:{path}:{params.id}:{String(searchParams.tag ?? "")}</p>;
      }`,
      "routes/e/[id]/page.tsx": `import { notFound } from "bloodjet";
        export const meta = ({ params, searchParams }: any) => ({ title: "Item " + params.id + (searchParams.q ? ":" + searchParams.q : "") });
        export const head = ({ params, searchParams }: any) => <meta name="x-item" content={params.id + ":" + String(searchParams.q ?? "")} />;
        export default ({ params, searchParams, request, cookies, locals, result }: any) => {
          if (params.id === "missing") return notFound;
          if (params.id === "boom") throw new Error("kaboom");
          return <main>id={params.id};q={String(searchParams.q ?? "")};tags={JSON.stringify(searchParams.tag ?? [])};m={request.method};c={cookies.get("c") ?? ""};who={locals.who};res={String(result ?? "")}</main>;
        };
        export async function action(req: Request, { params }: any) {
          const fd = await req.formData();
          return params.id + ":" + String(fd.get("v") ?? "");
        }`,
      "routes/posts/[slug]/page.tsx": `export const live = false;
        export const meta = ({ params, searchParams }: any) => ({ title: "Post " + params.slug + ":" + Object.keys(searchParams).length });
        export function staticParams() { return [{ slug: "hello" }]; }
        export default ({ params }: any) => <article>post={params.slug}</article>;`,
      "routes/api/items/[id]/route.ts": `export const GET = (req: Request, { params }: any) => Response.json({ id: params.id, method: req.method });`,
      "routes/wrong/page.tsx": `export default (req: any) => <p>{req.url}</p>;`,
    });

    await buildDisk(root);
    const s = await start(root, 0);
    try {
      // Live page + layout + meta + head + middleware locals + cookies + searchParams
      const rE = await fetch(new URL("/e/42/?q=hi&tag=a&tag=b", s.url), {
        headers: { "x-who": "ada", cookie: "c=ok" },
      });
      expect(rE.status).toBe(200);
      const tE = await rE.text();
      expect(tE).toContain("<title>Item 42:hi</title>");
      expect(tE).toContain('<meta name="x-item" content="42:hi"');
      expect(tE).toContain('data-id="42"');
      expect(tE).toContain('data-who="ada"');
      expect(tE).toContain("id=42;q=hi;tags=[&quot;a&quot;,&quot;b&quot;];m=GET;c=ok;who=ada;res=");

      // Action still receives (req, ctx) and feeds result into render({ result })
      const rPost = await fetch(new URL("/e/42/", s.url), {
        method: "POST",
        headers: { origin: s.url.origin, "x-who": "ada" },
        body: new URLSearchParams({ v: "saved" }),
      });
      expect(rPost.status).toBe(200);
      expect(await rPost.text()).toContain("res=42:saved");

      // Static page via staticParams + meta({ params }) + layout params
      const rStatic = await fetch(new URL("/posts/hello/", s.url));
      expect(rStatic.status).toBe(200);
      const tStatic = await rStatic.text();
      expect(tStatic).toContain("<title>Post hello:0</title>");

      // Status view (not-found.tsx) and error boundary (error.tsx) receive the same Context fields
      const rNf = await fetch(new URL("/e/missing/?why=gone", s.url));
      expect(rNf.status).toBe(404);
      expect(await rNf.text()).toContain("nf:/e/missing/:missing:gone");
      const rErr = await fetch(new URL("/e/boom/?tag=x", s.url));
      expect(rErr.status).toBe(500);
      expect(await rErr.text()).toContain("err:kaboom:/e/[id]/:boom:x");
      expect(tStatic).toContain('data-id="hello"');
      expect(tStatic).toContain("post=hello");

      // API route stays standard GET(request, { params })
      const rApi = await fetch(new URL("/api/items/99", s.url));
      expect(await rApi.json()).toEqual({ id: "99", method: "GET" });
    } finally {
      await s.stop();
    }

    // Runtime guard: reading .url / .headers straight off page arg gives clear fix message
    const d = await dev(root, 0);
    try {
      const rWrong = await fetch(new URL("/wrong/", d.url));
      expect(rWrong.status).toBe(500);
      const txt = await rWrong.text();
      expect(txt).toContain("Page functions take ({ request, params, ... }), not Request. Use request.url.");
    } finally {
      await d.stop();
    }
  });
});

test("a layout and an error page that ask a shared page for the visitor get nothing, and keep what the page says", async () => {
  const seen = `[request?.url, cookies?.get("who"), locals?.user].join() + "|" + path`;
  const root = makeSite({
    "site.tsx": "export default { visitor: null };",
    "routes/layout.tsx": `export default ({ request, cookies, locals, path, children }) => <div id="layout" title={${seen}}>{children}</div>;`,
    "routes/error.tsx": `export default ({ error, request, cookies, locals, path }) => <p title={${seen}}>{error.message}</p>;`,
    "routes/not-found.tsx": `export default ({ request, cookies, locals, path }) => <p title={${seen}}>nothing here</p>;`,
    "routes/page.tsx": `export default () => "Home";`,
    "routes/fine/page.tsx": `export const revalidate = 60; export const render = () => "fine";`,
    "routes/broken/page.tsx": `export const revalidate = 60; export const render = () => { throw new Error("its own error"); };`,
    "routes/missing/page.tsx": `import { notFound } from "bloodjet"; export const revalidate = 60; export const render = () => notFound;`,
  });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await publish(root, { json: true });
    using server = await start(root, 0);
    const ask = async (path: string) => {
      const answer = await fetch(new URL(path, server.url), { headers: { cookie: "who=ann" } });
      return { status: answer.status, html: await answer.text() };
    };
    for (const [path, status, text, asked = ""] of [
      ["/fine/", 200, "fine"],
      ["/broken/", 500, "its own error"],
      // This page is from the build, where every page has this address.
      ["/missing/", 404, "nothing here", "http://bloodjet.local/404"],
    ] as const) {
      const answer = await ask(path);
      expect(answer.status, path).toBe(status);
      expect(answer.html, path).toContain(text);
      expect(
        [...answer.html.matchAll(/title="([^"]*\|)/g)].map(([, title]) => title),
        path,
      ).toContain(`${asked},,|`);
      expect(answer.html, path).not.toContain("ann");
    }
  } finally {
    errors.mockRestore();
  }
});

test("spread ({ ...props }) and rest ({ children, ...rest }) work on page, layout, not-found, and error views across live, revalidate, and static pages", async () => {
  const root = makeSite({
    "site.tsx": "export default { visitor: null };",
    "routes/layout.tsx": `function Shell(p: any) {
        return <div
          data-shell-keys={Object.keys(p).sort().join(",")}
          data-shell-id={p.params?.id ?? p.params?.slug ?? ""}
          data-shell-q={String(p.searchParams?.q ?? "")}
          data-shell-req={"request" in p ? p.request.method : ""}
          data-shell-path={p.path ?? ""}
          data-shell-locale={p.locale ?? ""}
        >{p.children}</div>;
      }
      export default function RootLayout(props: any) {
        const { children, ...rest } = props;
        const spread = { ...props };
        return <Shell {...rest} data-spread-ok={String(spread.params === props.params && spread.searchParams === props.searchParams)}>
          <span data-rest-keys={Object.keys(rest).sort().join(",")} />
          {children}
        </Shell>;
      }`,
    "routes/page.tsx": `export const live = false;
      export default function Home(ctx: any) {
        const spread = { ...ctx };
        const { request, ...rest } = ctx;
        return <main data-page-keys={Object.keys(spread).sort().join(",")} data-rest-keys={Object.keys(rest).sort().join(",")} data-req={request.method}>home</main>;
      }`,
    "routes/live/[id]/page.tsx": `import { notFound } from "bloodjet";
        export default function LivePage(ctx: any) {
          if (ctx.params.id === "nf") return notFound;
          if (ctx.params.id === "err") throw new Error("boom-spread");
          const spread = { ...ctx };
          const { request, ...rest } = ctx;
          return <main
            data-page-keys={Object.keys(spread).sort().join(",")}
            data-rest-keys={Object.keys(rest).sort().join(",")}
            data-page-id={spread.params.id}
            data-page-q={String(spread.searchParams.q ?? "-")}
            data-page-tags={JSON.stringify(spread.searchParams.tag ?? [])}
            data-page-req={request.method}
          >live</main>;
        }`,
    "routes/live/[id]/not-found.tsx": `export default function NF(props: any) {
        const spread = { ...props };
        const { path, ...rest } = props;
        return <section
          data-nf-keys={Object.keys(spread).sort().join(",")}
          data-nf-rest-keys={Object.keys(rest).sort().join(",")}
          data-nf-id={rest.params.id}
          data-nf-q={String(rest.searchParams.why ?? "")}
          data-nf-path={path}
          data-nf-req={rest.request.method}
        >nf</section>;
      }`,
    "routes/live/[id]/error.tsx": `export default function Err(props: any) {
        const spread = { ...props };
        const { error, ...rest } = props;
        return <section
          data-err-keys={Object.keys(spread).sort().join(",")}
          data-err-rest-keys={Object.keys(rest).sort().join(",")}
          data-err-msg={error.message}
          data-err-id={rest.params.id}
          data-err-q={String(rest.searchParams.tag ?? "")}
          data-err-path={rest.path}
          data-err-req={rest.request.method}
        >err</section>;
      }`,
    "routes/shared/[id]/page.tsx": `export const revalidate = 60;
        export default function SharedPage(ctx: any) {
          // Spreading a revalidate page context must NEVER throw!
          const spread = { ...ctx };
          const { params, ...rest } = ctx;
          const isRefused = (name: string) => {
            try { void ctx[name]; } catch (e: any) { return e.message.includes("revalidate"); }
          };
          return <main
            data-page-keys={Object.keys(spread).sort().join(",")}
            data-rest-keys={Object.keys(rest).sort().join(",")}
            data-page-id={spread.params.id}
            data-refused={["request", "cookies", "locals", "client"].filter(isRefused).join(",")}
          >shared</main>;
        }`,
    "routes/posts/[slug]/page.tsx": `export const live = false;
        export function staticParams() { return [{ slug: "alpha" }]; }
        export default function PostPage(ctx: any) {
          const spread = { ...ctx };
          const { request, ...rest } = ctx;
          return <article
            data-page-keys={Object.keys(spread).sort().join(",")}
            data-rest-keys={Object.keys(rest).sort().join(",")}
            data-page-slug={spread.params.slug}
            data-page-req={request.method}
          >post</article>;
        }`,
  });
  await buildDisk(root);
  const s = await start(root, 0);
  try {
    // 1. Live page without query
    const rLivePlain = await fetch(new URL("/live/7/", s.url));
    expect(rLivePlain.status).toBe(200);
    const tLivePlain = await rLivePlain.text();
    expect(tLivePlain).toContain(`data-page-keys="params,request,searchParams"`);
    expect(tLivePlain).toContain(`data-rest-keys="params,searchParams"`);
    expect(tLivePlain).toContain(`data-page-id="7"`);
    expect(tLivePlain).toContain(`data-page-q="-"`);
    expect(tLivePlain).toContain(`data-rest-keys="locale,params,path,request,searchParams"`);
    expect(tLivePlain).toContain(`data-shell-id="7"`);
    expect(tLivePlain).toContain(`data-shell-req="GET"`);
    expect(tLivePlain).toContain(`data-shell-path="/live/7/"`);

    // 2. Live page with query
    const rLiveQ = await fetch(new URL("/live/7/?q=hi&tag=a&tag=b", s.url));
    expect(rLiveQ.status).toBe(200);
    const tLiveQ = await rLiveQ.text();
    expect(tLiveQ).toContain(`data-page-keys="params,request,searchParams"`);
    expect(tLiveQ).toContain(`data-page-q="hi"`);
    expect(tLiveQ).toContain(`data-page-tags="[&quot;a&quot;,&quot;b&quot;]"`);
    expect(tLiveQ).toContain(`data-shell-q="hi"`);

    // 3. Not-found view spread + rest
    const rNf = await fetch(new URL("/live/nf/?why=gone", s.url));
    expect(rNf.status).toBe(404);
    const tNf = await rNf.text();
    expect(tNf).toContain(`data-nf-keys="params,path,request,searchParams"`);
    expect(tNf).toContain(`data-nf-rest-keys="params,request,searchParams"`);
    expect(tNf).toContain(`data-nf-id="nf"`);
    expect(tNf).toContain(`data-nf-q="gone"`);
    expect(tNf).toContain(`data-nf-path="/live/nf/"`);
    expect(tNf).toContain(`data-nf-req="GET"`);

    // 4. Error view spread + rest
    const rErr = await fetch(new URL("/live/err/?tag=x", s.url));
    expect(rErr.status).toBe(500);
    const tErr = await rErr.text();
    expect(tErr).toContain(`data-err-keys="error,params,path,request,searchParams"`);
    expect(tErr).toContain(`data-err-rest-keys="params,path,request,searchParams"`);
    expect(tErr).toContain(`data-err-msg="boom-spread"`);
    expect(tErr).toContain(`data-err-id="err"`);
    expect(tErr).toContain(`data-err-q="x"`);
    expect(tErr).toContain(`data-err-path="/live/[id]/"`);
    expect(tErr).toContain(`data-err-req="GET"`);

    // 5. Revalidate (shared) page + layout spread + rest (must never throw on cookies)
    const rShared = await fetch(new URL("/shared/9/", s.url));
    expect(rShared.status).toBe(200);
    const tShared = await rShared.text();
    expect(tShared).toContain(`data-page-keys="params,searchParams"`);
    expect(tShared).toContain(`data-page-id="9"`);
    expect(tShared).toContain(`data-refused="request,cookies,locals,client"`);
    expect(tShared).toContain(`data-rest-keys="locale,params,path,searchParams"`);
    expect(tShared).toContain(`data-shell-id="9"`);

    // 6. Static pages (plain + staticParams) + layout spread + rest
    const rHome = await fetch(new URL("/", s.url));
    expect(rHome.status).toBe(200);
    const tHome = await rHome.text();
    expect(tHome).toContain(`data-page-keys="params,request,searchParams"`);
    expect(tHome).toContain(`data-rest-keys="locale,params,path,request,searchParams"`);
    expect(tHome).toContain(`data-shell-req="GET"`);

    const rPost = await fetch(new URL("/posts/alpha/", s.url));
    expect(rPost.status).toBe(200);
    const tPost = await rPost.text();
    expect(tPost).toContain(`data-page-keys="params,request,searchParams"`);
    expect(tPost).toContain(`data-page-slug="alpha"`);
    expect(tPost).toContain(`data-rest-keys="locale,params,path,request,searchParams"`);
    expect(tPost).toContain(`data-shell-id="alpha"`);
    expect(tPost).toContain(`data-shell-req="GET"`);
  } finally {
    await s.stop();
  }
});

test("null-prototype empty params/searchParams, lazy non-enumerable client throwing on revalidate & build-time, and dev-only revalidate query warnings only on read keys", async () => {
  const root = makeSite({
    "site.tsx": `export default {
        visitor: null,
      middleware: async (_req: Request, ctx: any, next: () => Promise<Response>) => {
        void ctx.client.ip;
        return next();
      },
    };`,
    "routes/layout.tsx": `export default function RootLayout(props: any) {
      let clientStatus = "ok";
      try {
        clientStatus = props.client?.ip ? "ip:" + props.client.ip : "none";
      } catch (e: any) {
        clientStatus = "err:" + e.message;
      }
      return (
        <div
          data-layout-keys={Object.keys(props).sort().join(",")}
          data-layout-has-client={String("client" in { ...props })}
          data-layout-client={clientStatus}
          data-layout-sp-proto={String(Object.getPrototypeOf(props.searchParams) === null)}
          data-layout-sp-ctor={String(props.searchParams.constructor)}
        >
          {props.children}
        </div>
      );
    }`,
    "routes/page.tsx": `export const live = false;
      export default function Home(ctx: any) {
      let clientErr = "";
      try { void ctx.client; } catch (e: any) { clientErr = e.message; }
      return (
        <main
          data-p-proto={String(Object.getPrototypeOf(ctx.params) === null)}
          data-p-ctor={String(ctx.params.constructor)}
          data-sp-proto={String(Object.getPrototypeOf(ctx.searchParams) === null)}
          data-sp-ctor={String(ctx.searchParams.constructor)}
          data-client-err={clientErr}
          data-has-client={String("client" in { ...ctx })}
        >home</main>
      );
    }`,
    "routes/live/[id]/page.tsx": `export default function LivePage(ctx: any) {
      const ip = ctx.client.ip;
      const spread = { ...ctx };
      return (
        <main
          data-live-keys={Object.keys(spread).sort().join(",")}
          data-has-client={String("client" in spread)}
          data-live-ip={ip}
          data-sp-proto={String(Object.getPrototypeOf(ctx.searchParams) === null)}
          data-sp-ctor={String(ctx.searchParams.constructor)}
        >live</main>
      );
    }`,
    "routes/unread/page.tsx": `export const revalidate = 60;
      export default function UnreadPage(ctx: any) {
        let clientErr = "";
        try { void ctx.client; } catch (e: any) { clientErr = e.message; }
        const spread = { ...ctx };
        return (
          <main
            data-unread-keys={Object.keys(spread).sort().join(",")}
            data-client-err={clientErr}
            data-sp-proto={String(Object.getPrototypeOf(ctx.searchParams) === null)}
          >unread</main>
        );
      }`,
    "routes/live-plain/page.tsx": `export const live = true;
      export default function LivePlain(ctx: any) {
        return <main data-lp-proto={String(Object.getPrototypeOf(ctx.params) === null)} data-lp-ctor={String(ctx.params.constructor)}>lp</main>;
      }`,
    "routes/reads/page.tsx": `export const revalidate = 60;
      export default function ReadsPage({ searchParams }: any) {
        return <main>page={String(searchParams.page ?? "none")}</main>;
      }`,
  });

  // 1. Production build + start: verify null prototypes and lazy non-enumerable client behavior
  await buildDisk(root);
  const prod = await start(root, 0);
  try {
    const tHome = await (await fetch(new URL("/", prod.url))).text();
    expect(tHome).toContain(`data-p-proto="true"`);
    expect(tHome).toContain(`data-p-ctor="undefined"`);
    expect(tHome).toContain(`data-sp-proto="true"`);
    expect(tHome).toContain(`data-sp-ctor="undefined"`);
    expect(tHome).toContain(`data-has-client="false"`);
    expect(tHome).toContain("runs at build time and cannot use client");
    expect(tHome).toContain(`data-layout-has-client="false"`);
    expect(tHome).toContain("err:/ runs at build time and cannot use client");

    const tLive = await (await fetch(new URL("/live/42/", prod.url))).text();
    expect(tLive).toContain(`data-live-keys="params,request,searchParams"`);
    expect(tLive).toContain(`data-has-client="false"`);
    expect(tLive).toContain(`data-live-ip="127.0.0.1"`);
    expect(tLive).toContain(`data-sp-proto="true"`);
    expect(tLive).toContain(`data-sp-ctor="undefined"`);
    expect(tLive).toContain(`data-layout-has-client="false"`);
    expect(tLive).toContain(`data-layout-client="ip:127.0.0.1"`);

    const tLivePlain = await (await fetch(new URL("/live-plain/", prod.url))).text();
    expect(tLivePlain).toContain(`data-lp-proto="true"`);
    expect(tLivePlain).toContain(`data-lp-ctor="undefined"`);

    const tUnread = await (await fetch(new URL("/unread/?utm_source=x", prod.url))).text();
    expect(tUnread).toContain(`data-unread-keys="params,searchParams"`);
    expect(tUnread).toContain("is the same for everybody (revalidate), so it can't use client");
    expect(tUnread).toContain(`data-sp-proto="true"`);
    expect(tUnread).toContain(`data-layout-client="none"`);
  } finally {
    await prod.stop();
  }

  // 2. Dev: unread ?utm_source=x emits ZERO warnings; reading searchParams.page emits ONE warning naming page only
  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  const devServer = dev(root, 0);
  try {
    const rUnread = await fetch(new URL("/unread/?utm_source=campaign&fbclid=123", devServer.url));
    expect(rUnread.status).toBe(200);
    const unreadWarnings = warnSpy.mock.calls.filter((args) =>
      String(args[0]).includes("ignored unlisted query param"),
    );
    expect(unreadWarnings.length).toBe(0);

    const rReads = await fetch(new URL("/reads/?utm_source=campaign&page=2", devServer.url));
    expect(rReads.status).toBe(200);
    expect(await rReads.text()).toContain("page=none");
    const readWarnings = warnSpy.mock.calls.filter((args) => String(args[0]).includes("ignored unlisted query param"));
    expect(readWarnings.length).toBe(1);
    expect(String(readWarnings[0]![0])).toContain("[page]");
    expect(String(readWarnings[0]![0])).toContain(`cacheQuery: ["page"]`);
    expect(String(readWarnings[0]![0])).not.toContain("utm_source");
  } finally {
    await devServer.stop();
    warnSpy.mockRestore();
  }
});
