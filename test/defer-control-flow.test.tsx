import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { memoryCacheStore, setCacheStore } from "../src/batteries/cache";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.defer-ctrl-" + Bun.randomUUIDv7();
  setCacheStore(memoryCacheStore());
});

afterEach(async () => {
  await rmSafe(root);
});

test("Defer rethrows notFound/forbidden/redirect in non-streaming modes even with error prop, and streams safe redirect in GET", async () => {
  await write(
    "site.tsx",
    `import { Defer, forbidden, notFound, redirect, unauthorized, type Site } from "bloodjet";
    export default {
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        { path: "/dest/", meta: { title: "Dest" }, body: <main>DEST</main> },
        {
          path: "/reval-ctrl/[kind]/",
          revalidate: 60,
          render: ({ params }) => (
            <main>
              <Defer fallback={<span>load</span>} error={(e) => <span>SWALLOWED:{e.message}</span>}>
                {async () => {
                  if (params.kind === "nf") throw notFound;
                  if (params.kind === "403") throw forbidden;
                  if (params.kind === "401") throw unauthorized;
                  if (params.kind === "redir") throw redirect("/dest/");
                  return <span>ok</span>;
                }}
              </Defer>
            </main>
          ),
        },
        {
          path: "/stream-ctrl/[kind]/",
          render: ({ params }) => (
            <main>
              <Defer fallback={<span>load</span>} error={(e) => <span>SWALLOWED:{e.message}</span>}>
                {async () => {
                  if (params.kind === "redir") throw redirect("/dest/");
                  if (params.kind === "bad-redir") throw new Response(null, { status: 303, headers: { Location: "javascript:alert(1)" } });
                  if (params.kind === "nf") throw notFound;
                  return <span>ok</span>;
                }}
              </Defer>
            </main>
          ),
        },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  using srv = await start(root, 0);
  const base = srv.url.origin;

  // 1) Non-streaming revalidate page: Defer throwing control flow MUST NOT be swallowed into 200 or cached!
  const rNf = await fetch(base + "/reval-ctrl/nf/", { redirect: "manual" });
  expect(rNf.status).toBe(404);
  expect(await rNf.text()).not.toContain("SWALLOWED");

  const r403 = await fetch(base + "/reval-ctrl/403/", { redirect: "manual" });
  expect(r403.status).toBe(403);

  const r401 = await fetch(base + "/reval-ctrl/401/", { redirect: "manual" });
  expect(r401.status).toBe(401);

  const rRedir = await fetch(base + "/reval-ctrl/redir/", { redirect: "manual" });
  expect(rRedir.status).toBe(303);
  expect(rRedir.headers.get("location")).toBe("/dest/");

  // 2) HEAD on a streaming page (non-streaming path) MUST return real 404 / 303 even when error prop is set!
  expect((await fetch(base + "/stream-ctrl/nf/", { method: "HEAD" })).status).toBe(404);
  const hRedir = await fetch(base + "/stream-ctrl/redir/", { method: "HEAD", redirect: "manual" });
  expect(hRedir.status).toBe(303);
  expect(hRedir.headers.get("location")).toBe("/dest/");

  // 3) Streaming GET throwing redirect("/dest/") emits safe location.replace + noscript meta refresh (never SWALLOWED:[object Response])
  const sRedir = await (await fetch(base + "/stream-ctrl/redir/")).text();
  expect(sRedir).toContain('location.replace("/dest/")');
  expect(sRedir).toContain('content="0;url=/dest/"');
  expect(sRedir).not.toContain("SWALLOWED");

  // A status comes too late for a page that has started. The author reads why, also in the log.
  const sNf = await (await fetch(base + "/stream-ctrl/nf/")).text();
  expect(sNf).toMatch(/SWALLOWED:.{0,40}can.{1,6}t answer with a status/);
  expect(sNf).not.toContain("Symbol(");

  // 4) Unsafe redirect target (javascript:) is never emitted as location.replace
  const sBad = await (await fetch(base + "/stream-ctrl/bad-redir/")).text();
  expect(sBad).not.toContain("location.replace");
  expect(sBad).not.toContain("javascript:");
});
