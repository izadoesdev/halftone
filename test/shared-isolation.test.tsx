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
    `import { Defer, personal, type Layout, type Site } from "bloodjet";
    import { getClient, getContext, getRequest } from "bloodjet/server";

    function probe(tag: string) {
      // Stricter shared-cache isolation: getRequest(), locals, cookies, and client all throw inside revalidate renders.
      const checkThrow = (fn: () => unknown, substr: string) => {
        try {
          fn();
          return "NO-THROW";
        } catch (e: any) {
          return String(e?.message ?? e).includes(substr) ? "OK" : String(e?.message ?? e);
        }
      };
      return [
        tag,
        "reqErr=" + checkThrow(() => getRequest(), "can't use getRequest()"),
        "locErr=" + checkThrow(() => getContext().locals, "can't use locals"),
        "ckErr=" + checkThrow(() => getContext().cookies.get("session"), "can't use cookies"),
        "cliErr=" + checkThrow(() => getClient().ip, "can't use getClient()"),
      ].join("|");
    }

    const Slot = personal("shared-isolation-slot", (_props, { request }) => (
      <span data-slot={request.headers.get("cookie") ?? "guest"}>{request.headers.get("cookie")}</span>
    ));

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
      visitor: null, pages: [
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
              <h1>Yours</h1>
              <Slot />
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
    expect(htmlAlice).toContain(`${tag}|reqErr=OK|locErr=OK|ckErr=OK|cliErr=OK`);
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
    expect(htmlBob).toContain(`${tag}|reqErr=OK|locErr=OK|ckErr=OK|cliErr=OK`);
  }

  // 3) Markdown twin also ran inside the anonymous scope
  const rMd = await fetch(base + "/shared.md");
  expect(rMd.status).toBe(200);
  const mdText = await rMd.text();
  expect(mdText).toContain("MD:md|reqErr=OK|locErr=OK|ckErr=OK|cliErr=OK");
  expect(mdText).not.toContain("ALICE");

  // 4) In-flight deduplication: Visitor B joins Visitor A's slow render
  const [dA, dB] = await Promise.all([fetch(base + "/dedupe/", { headers: aliceHeaders }), fetch(base + "/dedupe/")]);
  const [tA, tB] = await Promise.all([dA.text(), dB.text()]);
  expect(tA).toContain("dedupe|reqErr=OK|locErr=OK|ckErr=OK|cliErr=OK");
  expect(tB).toContain("dedupe|reqErr=OK|locErr=OK|ckErr=OK|cliErr=OK");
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
  expect(swrBobHtml).toContain("swr|reqErr=OK|locErr=OK|ckErr=OK|cliErr=OK");
  expect(swrBobHtml).not.toContain("ALICE");

  // 5b) Stale-if-error: failed background refresh triggered by Alice still runs isolated and preserves anonymous stale copy
  await fetch(base + "/toggle-swr-err/");
  await revalidate("/swr/", "stale");
  const swrErrAlice = await fetch(base + "/swr/", { headers: aliceHeaders });
  expect(swrErrAlice.status).toBe(200);
  const swrErrBob = await (await fetch(base + "/swr/")).text();
  expect(swrErrBob).toContain('data-gen="2"');
  expect(swrErrBob).not.toContain("ALICE");

  // 6) A page with a personal part is isolated, while the part gets each visitor's own cookies
  const [pA, pB, pMd] = await Promise.all([
    fetch(base + "/personal/", { headers: aliceHeaders }).then((r) => r.text()),
    fetch(base + "/personal/", { headers: { Cookie: "session=BOB" } }).then((r) => r.text()),
    fetch(base + "/personal.md", { headers: { Cookie: "session=BOB" } }).then((r) => r.text()),
  ]);
  expect(pA).toContain("shell|reqErr=OK|locErr=OK|ckErr=OK|cliErr=OK");
  expect(pA).toContain('data-slot="session=ALICE-SECRET"');
  expect(pB).toContain("shell|reqErr=OK|locErr=OK|ckErr=OK|cliErr=OK");
  expect(pB).toContain('data-slot="session=BOB"');
  expect(pB).not.toContain("ALICE");
  expect(pMd).toContain("Yours");
  expect(pMd).not.toContain("ALICE");
  expect(pMd).not.toContain("BOB");

  // 7) Set-Cookie returned by render() throws (500) and is never cached
  using errors = spyOn(console, "error").mockImplementation(() => {});
  const bad = await fetch(base + "/bad-cookie/");
  expect(bad.status).toBe(500);
  expect(String(errors.mock.lastCall)).toContain("A page with revalidate cannot set cookies");
  expect(bad.headers.get("set-cookie")).toBeNull();
});

test("a shared page has no request, whichever way it asks, and hears why", async () => {
  const ways = {
    "get-request": `render: () => <Comp />`,
    get: `render: ({ request }) => <p>{request.headers.get("cookie")}</p>`,
    address: `render: (context) => <p>{context.request.url}</p>`,
    cookies: `render: ({ cookies }) => <p>{cookies.get("session")}</p>`,
    context: `render: () => <Reads />`,
    meta: `meta: ({ request }) => ({ title: request.headers.get("cookie") }), render: () => <p>Page</p>`,
  };
  const pages = Object.entries(ways).map(([name, code]) => `{ path: "/${name}/", revalidate: 60, ${code} },`);
  await write(
    "site.tsx",
    `import { getContext, getRequest } from "bloodjet/server";
    const Comp = () => <main>{getRequest().headers.get("cookie")}</main>;
    const Reads = () => <main>{getContext().request.headers.get("cookie")}</main>;
    export default { visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
      ${pages.join("\n")}
    ] };`,
  );
  using devSrv = dev(root, 0);
  using _quiet = spyOn(console, "error").mockImplementation(() => {});
  const visit = async (name: string) => {
    const headers = { Cookie: "session=ALICE-DEV", Authorization: "Bearer TOPSECRET" };
    const res = await fetch(new URL(`/${name}/`, devSrv.url), { headers });
    const text = await res.text();
    expect(text).not.toContain("ALICE-DEV");
    expect(text).not.toContain("TOPSECRET");
    return { name, status: res.status, isExplained: text.includes("is the same for everybody (revalidate)") };
  };
  for (const name of Object.keys(ways)) expect(await visit(name)).toEqual({ name, status: 500, isExplained: true });
});

test("cached() runs outside visitor scope: getClient(), getContext().cookies, getRequest(), and getContext().locals throw", async () => {
  const getIsoCheck = cached("iso-check-shared", () => {
    const catchMsg = (fn: () => unknown) => {
      try {
        fn();
        return "";
      } catch (e: any) {
        return e.message;
      }
    };
    return {
      clientErr: catchMsg(() => getClient()),
      cookieErr: catchMsg(() => getContext().cookies),
      reqErr: catchMsg(() => getRequest()),
      localsErr: catchMsg(() => getContext().locals),
    };
  });
  const req = new Request("https://example.com/secret", {
    headers: { Cookie: "session=ALICE", Authorization: "Bearer SECRET" },
  });
  const out = await runRequestScope(
    {
      request: req,
      locals: { user: "alice" },
      client: { ip: "203.0.113.5", proto: "https", host: "example.com", origin: "https://example.com" },
    },
    () => getIsoCheck(),
  );
  expect(out.clientErr).toContain("Cannot access getClient() inside cached()");
  expect(out.cookieErr).toContain("Cannot access getContext() inside cached()");
  expect(out.reqErr).toContain("Cannot access getRequest() inside cached()");
  expect(out.localsErr).toContain("Cannot access getContext() inside cached()");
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
