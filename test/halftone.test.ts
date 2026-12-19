import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { dev, publish, start } from "../src/cli";

let root: string;
const write = (name: string, body: string | Blob) => Bun.write(root + "/" + name, body);
const home = () => Bun.file(root + "/dist/index.html").text();
const site = (body: string, pages = "") =>
  write("site.tsx", `export default { pages: [{ path: "/", title: "Home", body: ${body} }, ${pages}] }`);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(async () => {
  await Bun.$`rm -rf ${root}`;
});

test("builds an escaped static page and hydrates only the pages with islands", async () => {
  await write("style.css", "body { color: red; }");
  await write(
    "widget.tsx",
    `
    import { island } from "halftonejs";
    export default island(import.meta, ({name}) => <button>{name}</button>);
  `,
  );
  await write(
    "site.tsx",
    `
    import Widget from "./widget";
    export default { style: "style.css", layout: ({children}) => <main>{children}</main>, pages: [
      { path: "/", title: 'A & B', body: <h1>{'<test>'}</h1> },
      { path: "/work/a", title: 'Demo', body: <><Widget name={'"demo" & <script>'}/><Widget name="B"/></> }
    ] };
  `,
  );
  await publish(root);
  const html = await home();
  expect(html).toContain("<title>A &amp; B</title>");
  expect(html).toContain("<main><h1>&lt;test>");
  expect(html).not.toContain("<script");
  const demo = await Bun.file(root + "/dist/work/a/index.html").text();
  expect(demo.match(/<script/g)).toHaveLength(1);
  expect(demo.match(/data-island="0"/g)).toHaveLength(2);
  expect(demo).toContain("<button>B</button>");
  for (const [, url] of demo.matchAll(/(?:src|href)="(\/_halftone\/[^"]+)"/g)) {
    const bundle = await Bun.file(root + "/dist" + url).text();
    expect(bundle.length).toBeGreaterThan(0);
    expect(bundle).not.toContain(root);
  }
  await site("<p>Changed</p>");
  await publish(root);
  expect(await Bun.file(root + "/dist/work/a/index.html").exists()).toBe(false);
});

test("rejects invalid routes and unsafe assets without replacing the last good build", async () => {
  await site("<p>Ready</p>");
  await publish(root);
  const original = await home();
  for (const path of ["/", "/../outside", "/a//b", "/_halftone/css", "/x?y"]) {
    await site("null", `{path: "${path}", title: "Test", body: null}`);
    await expect(publish(root)).rejects.toThrow(/route/);
  }
  await write(".hidden", "private");
  await Bun.$`ln -s ${import.meta.path} ${root + "/other.txt"}`;
  for (const src of ["./.hidden", "./../halftone.test.ts", "./other.txt"]) {
    await site(`<a download href="${src}">Download</a>`);
    await expect(publish(root)).rejects.toThrow("inside the site");
  }
  await site('<img src="./photo.png" srcset="./large.png 2x" />');
  await expect(publish(root)).rejects.toThrow("srcset");
  expect(await home()).toBe(original);
});

test("leaves a pre-existing output directory alone", async () => {
  await write("dist/index.html", "unrelated work");
  await site("<p>New page</p>");
  await expect(publish(root)).rejects.toThrow("Refusing to overwrite");
  expect(await home()).toBe("unrelated work");
});

test("does not discard component children or functions sent as island data", async () => {
  await write(
    "widget.tsx",
    'import { island } from "halftonejs"; export default island(import.meta, () => <div/>);',
  );
  for (const jsx of ["<Widget onClick={()=>0}/>", "<Widget><b>child</b></Widget>"]) {
    await write(
      "site.tsx",
      `import Widget from "./widget"; export default { pages:[{path:"/",title:"",body:${jsx}}] }`,
    );
    await expect(publish(root)).rejects.toThrow("JSON data");
  }
});

test("serves the built snapshot, negotiates compression and validates caches", async () => {
  await write("photo.png", Bun.file(import.meta.dir + "/fixture.png"));
  await site(
    '<img src="./photo.png" alt="" width={32}/>',
    '{path:"/work", title:"Work", body:"Here"}, {path:"/404", title:"404", body:"Missing page"}',
  );
  await publish(root);
  const html = await home();
  const reservedHeight = Number(html.match(/<img [^>]*height="(\d+)"/)?.[1]);
  const sources = [...html.matchAll(/(\/_halftone\/\w+\.webp) (\d+)w/g)];
  expect(sources).toHaveLength(2);
  using server = await start(root, 0);
  const get = (path: string, init?: BunFetchRequestInit) => fetch(new URL(path, server.url), init);
  await Bun.$`rm -rf ${root + "/dist"}`;
  for (const [, url, width] of sources) {
    const img = await get(url);
    expect(img.headers.get("cache-control")).toContain("immutable");
    const size = await new Bun.Image(await img.bytes()).metadata();
    expect(size.width).toBe(Number(width));
    expect(size.height / size.width).toBe(reservedHeight / 32);
  }
  for (const [accept, expected] of [
    ["gzip, br", "br"],
    ["br;q=0, gzip", "gzip"],
    ["gzip;q=0", null],
    ["*;q=1,br;q=0", "gzip"],
  ] as const) {
    const res = await get("/", { headers: { "Accept-Encoding": accept }, decompress: false });
    expect(res.headers.get("content-encoding")).toBe(expected);
    const body = expected
      ? res.body?.pipeThrough(
          new DecompressionStream(expected === "br" ? ("brotli" as CompressionFormat) : "gzip"),
        )
      : res.body;
    expect(await new Response(body).text()).toBe(html);
  }
  expect((await get("/", { headers: { "accept-encoding": "*;q=0" } })).status).toBe(406);
  const head = await get("/", { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect((await get("/", { headers: { "if-none-match": head.headers.get("etag") ?? "" } })).status).toBe(304);
  expect((await get("/", { method: "POST" })).status).toBe(405);
  const moved = await get("/work?from=home", { redirect: "manual" });
  expect(moved.status).toBe(308);
  expect(moved.headers.get("location")).toBe("/work/?from=home");
  const missing = await get("/site.tsx");
  expect(missing.status).toBe(404);
  expect(await missing.text()).toContain("Missing page");
});

test("dev reloads imported components and recovers after errors", async () => {
  await write(
    "site.tsx",
    'import Title from "./title"; export default {pages:[{path:"/",title:"Test",body:<Title/>}]}',
  );
  await write("title.tsx", "export default () => <h1>Before</h1>");
  using server = dev(root, 0);
  expect(await (await fetch(server.url)).text()).toContain("<h1>Before</h1>");
  await write("title.tsx", "export default () => {throw Error('Bad title')}");
  using log = spyOn(console, "error").mockImplementation(() => {});
  const broken = await fetch(server.url);
  expect(broken.status).toBe(500);
  expect(await broken.text()).toContain("Bad title");
  await write("title.tsx", "export default () => <h1>After</h1>");
  expect(await (await fetch(server.url)).text()).toContain("<h1>After</h1>");
  expect(log).toHaveBeenCalledTimes(1);
});

test("public assets keep their URLs and GET endpoints stay out of static output", async () => {
  await write("public/data/map.geojson", '{"type":"Point","coordinates":[1,2]}');
  await write("public/.env", "hidden");
  await write(
    "api/data.ts",
    'export function GET(req) { return Response.json(new URL(req.url).searchParams.get("q")) }',
  );
  await write("style.css", 'body { background-image: url("/photo.webp"); }');
  await write("site.tsx", 'export default { style:"style.css", pages:[{path:"/",title:"Test",body:null}] }');
  await publish(root);
  expect(await Bun.file(root + "/dist/api/data.ts").exists()).toBe(false);
  expect(await Bun.file(root + "/dist/.env").exists()).toBe(false);
  using production = await start(root, 0);
  using development = dev(root, 0);
  for (const server of [production, development]) {
    const data = await fetch(new URL("/data/map.geojson", server.url));
    expect(await data.json()).toEqual({ type: "Point", coordinates: [1, 2] });
    expect(data.headers.get("cache-control")).not.toContain("immutable");
    expect(await (await fetch(new URL("/api/data?q=ok", server.url))).json()).toBe("ok");
    expect((await fetch(new URL("/api/data.ts", server.url))).status).toBe(404);
  }
});

test("renders private requests independently, reuses build assets and ships a static fallback", async () => {
  await write("avatar.png", Bun.file(import.meta.dir + "/fixture.png"));
  await write("attach.ts", "export default function mount(root, data){root.title = data.user}");
  await write(
    "site.tsx",
    `
    import { enhance } from "halftonejs";
    const Greeting = enhance(import.meta, ({user}) => <button>{user}</button>, "./attach.ts");
    const view = user => <><img src="./avatar.png" width={32} fetchpriority="high"/><Greeting user={user}/></>;
    export default {
      origin: "https://example.org",
      layout: ({children}) => <main>{children}</main>,
      pages: [
        { path:"/", title:"Home", body: "Home" },
        { path:"/hello", title:"Hello", body: view("Visitor"), render: async request => {
          const user = new URL(request.url).searchParams.get("name") ?? "Guest";
          await Bun.sleep(user === "Fast" ? 1 : 10);
          return view(user);
        }},
        { path:"/404", title:"Missing", body:null },
      ]
    }
  `,
  );
  await publish(root);
  const fallback = await Bun.file(root + "/dist/hello/index.html").text();
  expect(fallback).toContain("Visitor");
  expect(fallback).toContain('rel="preload" as="image"');
  expect(fallback).toContain("imagesrcset=");
  const script = fallback.match(/<script type="module" src="([^"]+)"/)![1];
  expect(Bun.file(root + "/dist" + script).size).toBeLessThan(512);
  using production = await start(root, 0);
  using development = dev(root, 0);
  for (const server of [production, development]) {
    const get = (path: string) => fetch(new URL(path, server.url));
    const [slow, fast] = await Promise.all([get("/hello/?name=%3Ci%3E"), get("/hello/?name=Fast")]);
    expect(slow.headers.get("cache-control")).toContain("no-store");
    const html = await slow.text();
    expect(html).toContain("<button>&lt;i>");
    expect(html).not.toContain("Fast");
    expect(html).toContain(script);
    expect(html).toContain('rel="canonical" href="https://example.org/hello"');
    expect(await fast.text()).toContain("<button>Fast</button>");
    expect(await (await get("/hello/index.html")).text()).not.toContain("&lt;i>");
    expect((await get("/.halftone")).status).toBe(404);
    const sitemap = await (await get("/sitemap.xml")).text();
    expect(sitemap).toContain("<loc>https://example.org/hello</loc>");
    expect(sitemap).not.toContain("404");
  }
});

test("delays the Preact runtime for visible and idle islands until their triggers", async () => {
  for (const mode of ["visible", "idle"]) {
    await write(
      `${mode}.tsx`,
      `import { island } from "halftonejs";
      export default island(import.meta, () => <button>${mode}</button>, "${mode}");`,
    );
  }
  await write(
    "site.tsx",
    `import A from "./visible"; import B from "./idle";
    export default { pages: [{ path:"/", title:"Test", body:<><A/><B/></> }] };`,
  );
  await publish(root);
  const html = await home();
  expect(html).toContain("<button>visible</button>");
  const url = html.match(/<script type="module" src="([^"]+)"/)![1];
  const entry = await Bun.file(root + "/dist" + url).text();
  expect(entry).toContain("IntersectionObserver");
  expect(entry).toContain("requestIdleCallback");
  expect(entry.length).toBeLessThan(2000);
  for (const [, path] of entry.matchAll(/import\("([^"]+)"\)/g)) {
    expect(await Bun.file(root + "/dist" + path).exists()).toBe(true);
  }
});

test("a script over budget cannot replace the published site", async () => {
  await site('"Before"');
  await publish(root);
  const original = await home();
  await write("action.ts", "export default el => el.onclick = () => el.toggleAttribute('hidden')");
  await write(
    "site.tsx",
    `import {enhance} from "halftonejs";
    const Button = enhance(import.meta, () => <button>Hide</button>, "./action.ts");
    export default {maxClientBytes: 0, pages: [{path:"/", title:"Test",body:<Button/>}]}`,
  );
  await expect(publish(root)).rejects.toThrow("maxClientBytes");
  expect(await home()).toBe(original);
});

test("does not publish a public symlink to a file outside the site", async () => {
  await site("null");
  await write("public/ok.txt", "ok");
  await Bun.$`ln -s ${import.meta.path} ${root + "/public/private.txt"}`;
  await publish(root);
  expect(await Bun.file(root + "/dist/private.txt").exists()).toBe(false);
});

test("the CLI reports its version and fails on unknown commands", async () => {
  const cli = (arg: string) => Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", arg]);
  const version = cli("--version");
  expect(version.exitCode).toBe(0);
  expect(version.stdout.toString().trim()).toBe(
    (await Bun.file(import.meta.dir + "/../package.json").json()).version,
  );
  expect(cli("--help").exitCode).toBe(0);
  expect(cli("buid").exitCode).toBe(1);
});

test("responsive preloads match escaped sizes and reuse unchanged variants across edits", async () => {
  const { createBuildCache } = await import("../src/build");
  const cache = createBuildCache();
  const build = async () => {
    using graph = new Bun.ModuleGraph();
    const { compile } = await graph.import<typeof import("../src/build")>(
      import.meta.dir + "/../src/build.tsx",
    );
    return await graph.run(compile, root, { cache });
  };
  const photo = Bun.file(import.meta.dir + "/fixture.png");
  await write("photo.png", photo);
  const image =
    '<img src="./photo.png" width={32} data-widths="8 16 32 256" sizes="(width < 600px) 16px, 64px" fetchpriority="high"/>';
  await site(image);
  const files = await build();
  const html = await files.get("/index.html")!.text();
  expect(html.match(/sizes="\(width &lt; 600px\) 16px, 64px"/g)).toHaveLength(2);
  expect(html).not.toContain("data-widths");
  const variants = html.match(/<img [^>]*srcset="([^"]+)"/)![1].split(",");
  expect(variants.map((v) => Number(v.split(" ")[1].slice(0, -1))).sort((a, b) => a - b)).toEqual([
    8, 16, 32, 64, 192,
  ]);
  await site(`<div>${image}</div>`);
  const changed = await build();
  for (const variant of variants) {
    const [url, width] = variant.split(" ");
    expect(changed.get(url)).toBe(files.get(url));
    expect((await new Bun.Image(changed.get(url)!).metadata()).width).toBe(parseInt(width));
  }
  await write("photo.png", new Blob([(await new Bun.Image(photo).resize(48, 24).png().bytes()).slice()]));
  const resized = await build();
  expect(await resized.get("/index.html")!.text()).toContain('height="16"');
  expect(resized.has(variants[0].split(" ")[0])).toBe(false);
  expect(cache.size).toBe(1);
  await site(image.replace("8 16 32 256", "12 -1"));
  await assert.rejects(build, /Invalid image widths/);
});
