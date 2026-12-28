import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { cached, memoryCacheStore, revalidate, setCacheStore } from "../src/batteries/cache";
import { publish } from "../src/build/build";
import { getClient, getContext, getRequest, runRequestScope } from "../src/core/request-scope";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.shared-iso-" + Bun.randomUUIDv7();
  setCacheStore(memoryCacheStore());
});

afterEach(async () => {
  await rmSafe(root);
});

test("revalidate shared render runs render, layout, components, Defer, Markdown twin, in-flight dedupe, and SWR refresh in ONE anonymous scope", async () => {
  await write(
    "site.tsx",
    `import { Defer, Personal, type Layout, type Site } from "bloodjet";
    import { getClient, getContext, getRequest } from "bloodjet/server";

    function probe(tag: string) {
      const req = getRequest();
      const ctx = getContext();
      let ckErr = "NO-THROW";
      try { void ctx.cookies.get("session"); } catch (e: any) { ckErr = e.message; }
      let cliErr = "NO-THROW";
      try { void getClient().ip; } catch (e: any) { cliErr = e.message; }
      return [
        tag,
        "url=" + new URL(req.url).pathname,
        "ck=" + (req.headers.get("cookie") ?? "empty"),
        "auth=" + (req.headers.get("authorization") ?? "empty"),
        "loc=" + String(ctx.locals.user ?? "empty"),
        "ckErr=" + (ckErr.includes("cannot use cookies") ? "OK" : ckErr),
        "cliErr=" + (cliErr.includes("cannot use client") ? "OK" : cliErr),
      ].join("|");
    }

    function ChildComp() {
      return <section data-comp={probe("comp")}>shared</section>;
    }
    function HeadComp() {
      return <meta name="x-head-probe" content={probe("head")} />;
    }

    const Shell: Layout = ({ children }) => {
      let val = "build";
      try { val = probe("layout"); } catch {}
      return <div data-layout={val}>{children}</div>;
    };

    const mw = async (req: Request, ctx: any, next: () => Promise<Response>) => {
      ctx.locals.user = req.headers.get("x-user") ?? "anon";
      if (req.headers.get("x-set-mw-cookie") === "1") {
        ctx.cookies.set("mw_only", "alice-cookie", { path: "/" });
      }
      return next();
    };
    (mw as any).public = true;

    let refreshCount = 0;
    let failSwr = false;

    export default {
      origin: "https://example.com",
      layout: Shell,
      middleware: mw,
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        {
          path: "/shared/",
          revalidate: 60,
          markdown: ({ html }) => "MD:" + probe("md") + "\\n" + html.length,
          render: () => ({
            head: <HeadComp />,
            body: (
              <main data-render={probe("render")}>
                <ChildComp />
                <Defer fallback={<span>loading</span>}>
                  {async () => <aside data-defer={probe("defer")}>done</aside>}
                </Defer>
              </main>
            ),
          }),
        },
        {
          path: "/dedupe/",
          revalidate: 60,
          render: async () => {
            await Bun.sleep(40);
            return <main data-dedupe={probe("dedupe")}>deduped</main>;
          },
        },
        {
          path: "/swr/",
          revalidate: 1,
          swr: 60,
          render: () => {
            if (failSwr) throw new Error("swr-boom:" + probe("swr-err"));
            refreshCount++;
            return <main data-swr={probe("swr")} data-gen={String(refreshCount)}>gen-{refreshCount}</main>;
          },
        },
        {
          path: "/toggle-swr-err/",
          render: () => {
            failSwr = !failSwr;
            return <main>failSwr={String(failSwr)}</main>;
          },
        },
        {
          path: "/personal/",
          revalidate: 60,
          render: () => (
            <main data-shell={probe("shell")}>
              <Personal>{(req) => <span data-slot={req.headers.get("cookie") ?? "guest"} />}</Personal>
            </main>
          ),
        },
        {
          path: "/bad-cookie/",
          revalidate: 60,
          render: () => ({ body: <main>bad</main>, headers: { "Set-Cookie": "leak=1" } }),
        },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  using srv = await start(root, 0);
  const base = srv.url.origin;
  const aliceHeaders = {
    Cookie: "session=ALICE-SECRET",
    Authorization: "Bearer ALICE-TOKEN",
    "x-user": "alice-admin",
    "x-set-mw-cookie": "1",
  };

  // 1) Alice triggers cold render with middleware Set-Cookie, cookies, auth, locals
  const rAlice = await fetch(base + "/shared/", { headers: aliceHeaders });
  expect(rAlice.status).toBe(200);
  expect(rAlice.headers.get("set-cookie")).toContain("mw_only=alice-cookie");
  const htmlAlice = await rAlice.text();
  expect(htmlAlice).not.toContain("ALICE-SECRET");
  expect(htmlAlice).not.toContain("ALICE-TOKEN");
  expect(htmlAlice).not.toContain("alice-admin");
  for (const tag of ["render", "layout", "comp", "head", "defer"]) {
    expect(htmlAlice).toContain(`${tag}|url=/shared/|ck=empty|auth=empty|loc=empty|ckErr=OK|cliErr=OK`);
  }

  // 2) Bob gets the cached copy: zero Alice data and NO middleware Set-Cookie saved in cache
  const rBob = await fetch(base + "/shared/");
  expect(rBob.status).toBe(200);
  expect(rBob.headers.get("set-cookie")).toBeNull();
  const htmlBob = await rBob.text();
  expect(htmlBob).not.toContain("ALICE-SECRET");
  expect(htmlBob).not.toContain("ALICE-TOKEN");
  expect(htmlBob).not.toContain("alice-admin");
  for (const tag of ["render", "layout", "comp", "head", "defer"]) {
    expect(htmlBob).toContain(`${tag}|url=/shared/|ck=empty|auth=empty|loc=empty|ckErr=OK|cliErr=OK`);
  }

  // 3) Markdown twin also ran inside the anonymous scope
  const rMd = await fetch(base + "/shared.md");
  expect(rMd.status).toBe(200);
  const mdText = await rMd.text();
  expect(mdText).toContain("MD:md|url=/shared/|ck=empty|auth=empty|loc=empty|ckErr=OK|cliErr=OK");
  expect(mdText).not.toContain("ALICE");

  // 4) In-flight deduplication: Visitor B joins Visitor A's slow render
  const [dA, dB] = await Promise.all([fetch(base + "/dedupe/", { headers: aliceHeaders }), fetch(base + "/dedupe/")]);
  const [tA, tB] = await Promise.all([dA.text(), dB.text()]);
  expect(tA).toContain("dedupe|url=/dedupe/|ck=empty|auth=empty|loc=empty|ckErr=OK|cliErr=OK");
  expect(tB).toContain("dedupe|url=/dedupe/|ck=empty|auth=empty|loc=empty|ckErr=OK|cliErr=OK");
  expect(dB.headers.get("set-cookie")).toBeNull();

  // 5) Background SWR refresh triggered by Alice never leaks Alice's scope into Bob's next hit
  const swr1 = await fetch(base + "/swr/");
  expect(await swr1.text()).toContain('data-gen="1"');
  await revalidate("/swr/", "stale");
  const swrAlice = await fetch(base + "/swr/", { headers: aliceHeaders });
  expect(swrAlice.status).toBe(200);
  // Wait for background refresh to complete by polling until gen=2
  let swrBobHtml = "";
  for (let i = 0; i < 40; i++) {
    swrBobHtml = await (await fetch(base + "/swr/")).text();
    if (swrBobHtml.includes('data-gen="2"')) break;
    await Bun.sleep(25);
  }
  expect(swrBobHtml).toContain('data-gen="2"');
  expect(swrBobHtml).toContain("swr|url=/swr/|ck=empty|auth=empty|loc=empty|ckErr=OK|cliErr=OK");
  expect(swrBobHtml).not.toContain("ALICE");

  // 5b) Stale-if-error: failed background refresh triggered by Alice still runs isolated and preserves anonymous stale copy
  await fetch(base + "/toggle-swr-err/");
  await revalidate("/swr/", "stale");
  const swrErrAlice = await fetch(base + "/swr/", { headers: aliceHeaders });
  expect(swrErrAlice.status).toBe(200);
  const swrErrBob = await (await fetch(base + "/swr/")).text();
  expect(swrErrBob).toContain('data-gen="2"');
  expect(swrErrBob).not.toContain("ALICE");

  // 6) <Personal> shell is isolated while slot gets each visitor's own cookies
  const [pA, pB, pMd] = await Promise.all([
    fetch(base + "/personal/", { headers: aliceHeaders }).then((r) => r.text()),
    fetch(base + "/personal/", { headers: { Cookie: "session=BOB" } }).then((r) => r.text()),
    fetch(base + "/personal.md").then((r) => r.text()),
  ]);
  expect(pA).toContain("shell|url=/personal/|ck=empty|auth=empty|loc=empty|ckErr=OK|cliErr=OK");
  expect(pA).toContain('data-slot="session=ALICE-SECRET"');
  expect(pB).toContain("shell|url=/personal/|ck=empty|auth=empty|loc=empty|ckErr=OK|cliErr=OK");
  expect(pB).toContain('data-slot="session=BOB"');
  expect(pB).not.toContain("ALICE");
  expect(pMd).not.toContain("ALICE");
  expect(pMd).not.toContain("BOB");

  // 7) Set-Cookie returned by render() throws (500) and is never cached
  const bad = await fetch(base + "/bad-cookie/");
  expect(bad.status).toBe(500);
  expect(bad.headers.get("set-cookie")).toBeNull();
});

test("dev warns by name when a revalidate component reads private headers, and never leaks in dev without middleware", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    import { getRequest } from "bloodjet/server";
    function Comp() {
      const ck = getRequest().headers.get("cookie") ?? "none";
      const auth = getRequest().headers.get("authorization") ?? "none";
      return <main>ck={ck}|auth={auth}</main>;
    }
    export default {
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        { path: "/shared/", revalidate: 60, render: () => <Comp /> },
      ],
    } satisfies Site;`,
  );

  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    using devSrv = dev(root, 0);
    const rAlice = await fetch(new URL("/shared/", devSrv.url), {
      headers: { Cookie: "session=ALICE-DEV", Authorization: "Bearer TOPSECRET" },
    });
    expect(rAlice.status).toBe(200);
    const tAlice = await rAlice.text();
    const tBob = await (await fetch(new URL("/shared/", devSrv.url))).text();
    expect(tAlice).toContain("ck=none|auth=none");
    expect(tBob).toContain("ck=none|auth=none");
    expect(tBob).not.toContain("ALICE-DEV");
    expect(tBob).not.toContain("TOPSECRET");

    const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warnings.some((w) => w.includes("/shared/") && w.includes("cookie"))).toBe(true);
    expect(warnings.some((w) => w.includes("/shared/") && w.includes("authorization"))).toBe(true);
  } finally {
    warnSpy.mockRestore();
  }
});

test("cached() blocks getClient() and getContext().cookies and isolates getRequest()/locals", async () => {
  const req = new Request("https://example.com/secret", {
    headers: { Cookie: "session=ALICE", Authorization: "Bearer SECRET" },
  });
  const out = await runRequestScope(
    {
      request: req,
      locals: { user: "alice" },
      client: { ip: "203.0.113.5", proto: "https", host: "example.com", origin: "https://example.com" },
    },
    () =>
      cached("iso-check", () => {
        let clientErr = "";
        let cookieErr = "";
        try {
          void getClient();
        } catch (e: any) {
          clientErr = e.message;
        }
        try {
          void getContext().cookies;
        } catch (e: any) {
          cookieErr = e.message;
        }
        return {
          ck: getRequest().headers.get("cookie"),
          auth: getRequest().headers.get("authorization"),
          user: getContext().locals.user ?? null,
          clientErr,
          cookieErr,
        };
      }),
  );
  expect(out.ck).toBeNull();
  expect(out.auth).toBeNull();
  expect(out.user).toBeNull();
  expect(out.clientErr).toContain("cached()");
  expect(out.cookieErr).toContain("cached()");
});

test("static build never inherits an outer RequestScope (e.g. dev rebuild during a request)", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    import { getRequest } from "bloodjet/server";
    function StaticComp() {
      let info = "no-scope";
      try { info = "LEAKED:" + (getRequest().headers.get("cookie") ?? "req"); } catch {}
      return <main>{info}</main>;
    }
    export default {
      pages: [{ path: "/", meta: { title: "Home" }, body: <StaticComp /> }],
    } satisfies Site;`,
  );

  const req = new Request("https://example.com/", { headers: { Cookie: "session=ALICE-BUILD-LEAK" } });
  await runRequestScope({ request: req, locals: { user: "alice" } }, () => publish(root));
  const builtHtml = await Bun.file(join(root, "dist/index.html")).text();
  expect(builtHtml).toContain("no-scope");
  expect(builtHtml).not.toContain("ALICE-BUILD-LEAK");
});
