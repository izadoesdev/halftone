import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { memoryCacheStore, setCacheStore } from "../src/batteries/cache";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.shared-enc-key-" + Bun.randomUUIDv7();
  setCacheStore(memoryCacheStore());
});

afterEach(async () => {
  await rmSafe(root);
});

test("revalidate canonicalizes percent-encoded segments safely (%25, %3F, %23), preserves canonical/.md links, and keeps NFD cold/warm consistent", async () => {
  await write(
    "site.tsx",
    `import { notFound, type Site } from "bloodjet";
    import { revalidate } from "bloodjet/server";
    let version = 1;
    let renders = 0;
    const KNOWN = new Set(["café"]);
    export default {
      origin: "https://example.com",
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        {
          path: "/posts/[slug]/",
          revalidate: 300,
          render: ({ params, searchParams }) => {
            renders++;
            return (
              <main>
                SLUG:{String(params.slug)}|SEARCH:{Object.keys(searchParams).join()}|V{version}|R{renders}
              </main>
            );
          },
        },
        {
          path: "/articles/[slug]/",
          revalidate: 300,
          render: ({ params }) => {
            if (!KNOWN.has(String(params.slug))) return notFound;
            renders++;
            return <main>ARTICLE:{String(params.slug)}:V{version}:R{renders}</main>;
          },
        },
        {
          path: "/bump/",
          render: async ({ searchParams }) => {
            version++;
            await revalidate(String(searchParams.p ?? "/posts/hello/"));
            return <main>BUMPED:{version}</main>;
          },
        },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  using srv = await start(root, 0);
  const base = srv.url.origin;

  // 1) /posts/hello/ and /posts/%68ello/ share one cached render and invalidate together
  const h1 = await (await fetch(base + "/posts/hello/")).text();
  const h2 = await (await fetch(base + "/posts/%68ello/")).text();
  expect(h1).toContain("SLUG:hello|SEARCH:|V1|R1");
  expect(h2).toContain("SLUG:hello|SEARCH:|V1|R1");
  await fetch(base + "/bump/?p=/posts/hello/");
  const h3 = await (await fetch(base + "/posts/%68ello/")).text();
  expect(h3).toContain("SLUG:hello|SEARCH:|V2|R2");

  // 2) Double-encoded (%2541) and non-NFC (cafe%CC%81) are rejected at path admission with bare 400
  expect((await fetch(base + "/posts/a%2541/")).status).toBe(400);
  expect((await fetch(base + "/articles/cafe%CC%81/")).status).toBe(400);

  // %3F and %23 stay segment-encoded in anonReq.url, canonical link, and .md links
  for (const [wire, slug] of [
    ["/posts/x%3Fy/", "x?y"],
    ["/posts/x%23y/", "x#y"],
  ] as const) {
    const res = await fetch(base + wire);
    expect(res.status).toBe(200);
    const html = await res.text();
    const mdPath = wire.slice(0, -1) + ".md";
    expect(html).toContain(`SLUG:${slug}|SEARCH:|V2|`);
    expect(html).toContain(`<link rel="canonical" href="https://example.com${wire}"/>`);
    expect(html).toContain(`<link rel="alternate" type="text/markdown" href="https://example.com${mdPath}"/>`);
    expect(res.headers.get("link")).toContain(`<${mdPath}>; rel="alternate"; type="text/markdown"`);

    // Explicit .md twin fetches the same shared entry and emits non-double-encoded canonical Link header
    const mdRes = await fetch(base + mdPath);
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("link")).toContain(`<https://example.com${wire}>; rel="canonical"`);
    expect(await mdRes.text()).toContain(`SLUG:${slug}`);
  }

  // Single-encoded ASCII /posts/a%41/ canonicalizes to /posts/aA/
  const rAA = await (await fetch(base + "/posts/a%41/")).text();
  expect(rAA).toContain("SLUG:aA|SEARCH:|V2|");

  // 3) NFC /articles/caf%C3%A9/ caches cleanly and invalidates on revalidate("/articles/café/")
  const coldNfc = await fetch(base + "/articles/caf%C3%A9/");
  expect(coldNfc.status).toBe(200);
  const coldNfcHtml = await coldNfc.text();
  expect(coldNfcHtml).toContain("ARTICLE:café:V2:");
  expect(coldNfcHtml).toContain('<link rel="canonical" href="https://example.com/articles/caf%C3%A9/"/>');
  expect(coldNfcHtml).toContain(
    '<link rel="alternate" type="text/markdown" href="https://example.com/articles/caf%C3%A9.md"/>',
  );

  // Warm NFC hit reuses the exact same cached render (same R number)
  const warmNfcHtml = await (await fetch(base + "/articles/caf%C3%A9/")).text();
  expect(warmNfcHtml).toBe(coldNfcHtml);

  // revalidate("/articles/café/") invalidates NFC entry
  await fetch(base + "/bump/?p=" + encodeURIComponent("/articles/café/"));
  const afterNfc = await (await fetch(base + "/articles/caf%C3%A9/")).text();
  expect(afterNfc).toContain("ARTICLE:café:V3:");
});
