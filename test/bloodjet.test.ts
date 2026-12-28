import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { rmSafe, skipIfNoSymlinks } from "./_platform";

let root: string;
const write = (name: string, body: string | Blob) => Bun.write(root + "/" + name, body);
const home = () => Bun.file(root + "/dist/index.html").text();
const site = (body: string, pages = "") =>
  write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: ${body} }, ${pages}] }`);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(async () => {
  await rmSafe(root);
});

test("builds an escaped static page and hydrates only the pages with islands", async () => {
  await write("style.css", "body { color: red; }");
  await write(
    "widget.tsx",
    `
    import { island } from "bloodjet";
    export default island(import.meta, ({name}) => <button>{name}</button>);
  `,
  );
  await write(
    "site.tsx",
    `
    import Widget from "./widget";
    export default { style: "style.css", layout: ({children}) => <main>{children}</main>, pages: [
      { path: "/", meta: { title: 'A & B' }, body: <h1>{'<test>'}</h1> },
      { path: "/work/a", meta: { title: 'Demo' }, body: <><Widget name={'"demo" & <script>'}/><Widget name="B"/></> }
    ] };
  `,
  );
  await publish(root);
  const html = await home();
  expect(html).toContain("<title>A &amp; B</title>");
  expect(html).toContain("<main><h1>&lt;test>");
  expect(html).not.toContain('<script type="module"');
  const demo = await Bun.file(root + "/dist/work/a/index.html").text();
  expect(demo.match(/<script type="module"/g)).toHaveLength(1);
  expect(demo.match(/<template data-bj-p="" data-props='/g)).toHaveLength(1);
  expect(demo.match(/<!--\$i:0:/g)).toHaveLength(2);
  expect(demo).toContain("<button>B</button>");
  for (const [, url] of demo.matchAll(/(?:src|href)="(\/_bloodjet\/[^"]+)"/g)) {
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
  for (const path of ["/", "/../outside", "/a//b", "/_bloodjet/css", "/x?y"]) {
    await site("null", `{path: "${path}", meta: { title: "Test" }, body: null}`);
    await expect(publish(root)).rejects.toThrow(/route/);
  }
  await write(".hidden", "private");
  const badAssets = ["./.hidden", "./../bloodjet.test.ts"];
  if (!skipIfNoSymlinks("bloodjet unsafe symlink asset")) {
    await Bun.$`ln -s ${import.meta.path} ${root + "/other.txt"}`;
    badAssets.push("./other.txt");
  }
  for (const src of badAssets) {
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
  await write("widget.tsx", 'import { island } from "bloodjet"; export default island(import.meta, () => <div/>);');
  for (const jsx of ["<Widget onClick={()=>0}/>", "<Widget><b>child</b></Widget>"]) {
    await write(
      "site.tsx",
      `import Widget from "./widget"; export default { pages:[{path:"/",meta: { title: "" },body:${jsx}}] }`,
    );
    await expect(publish(root)).rejects.toThrow("JSON data");
  }
});

test("serves the built snapshot, negotiates compression and validates caches", async () => {
  await write("photo.png", Bun.file(import.meta.dir + "/fixture.png"));
  await site(
    '<img src="./photo.png" alt="" width={32}/>',
    '{path:"/work", meta: { title: "Work" }, body:"Here"}, {path:"/404", meta: { title: "404" }, body:"Missing page"}',
  );
  await publish(root);
  const html = await home();
  const reservedHeight = Number(html.match(/<img [^>]*height="(\d+)"/)?.[1]);
  const sources = [...html.matchAll(/(\/_bloodjet\/\w+\.webp) (\d+)w/g)];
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
      ? res.body?.pipeThrough(new DecompressionStream(expected === "br" ? ("brotli" as CompressionFormat) : "gzip"))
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
  const missing = await get("/site.tsx", { headers: { Accept: "text/html" } });
  expect(missing.status).toBe(404);
  expect(await missing.text()).toContain("Missing page");
});

test("dev reloads imported components and recovers after errors", async () => {
  await write(
    "site.tsx",
    'import Title from "./title"; export default {pages:[{path:"/",meta: { title: "Test" },body:<Title/>}]}',
  );
  await write("title.tsx", "export default () => <h1>Before</h1>");
  using server = dev(root, 0);
  expect(await (await fetch(server.url)).text()).toContain("<h1>Before</h1>");
  await write("title.tsx", "export default () => {throw Error('Bad <script>title</script>')}");
  using log = spyOn(console, "error").mockImplementation(() => {});
  const broken = await fetch(server.url);
  expect(broken.status).toBe(500);
  const brokenHtml = await broken.text();
  expect(brokenHtml).toContain("Bad &lt;script&gt;title&lt;/script&gt;");
  expect(brokenHtml).not.toContain("<script>title");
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
  await write("site.tsx", 'export default { style:"style.css", pages:[{path:"/",meta: { title: "Test" },body:null}] }');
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
    import { enhance } from "bloodjet";
    const Greeting = enhance(import.meta, ({user}) => <button>{user}</button>, "./attach.ts");
    const view = user => <><img src="./avatar.png" width={32} fetchpriority="high"/><Greeting user={user}/></>;
    export default {
      origin: "https://example.org",
      layout: ({children}) => <main>{children}</main>,
      pages: [
        { path:"/", meta: { title: "Home" }, body: "Home" },
        { path:"/hello", meta: { title: "Hello" }, body: view("Visitor"), render: async ({ request }) => {
          const user = new URL(request.url).searchParams.get("name") ?? "Guest";
          await Bun.sleep(user === "Fast" ? 1 : 10);
          return view(user);
        }},
        { path:"/404", meta: { title: "Missing" }, body:null },
      ]
    }
  `,
  );
  await publish(root);
  const fallback = await Bun.file(root + "/dist/hello/index.html").text();
  expect(fallback).toContain("Visitor");
  expect(fallback).toContain('rel="preload" as="image"');
  expect(fallback).toContain("imagesrcset=");
  const script = fallback.match(/<script type="module"[^>]* src="([^"]+)"/)![1];
  expect(Bun.file(root + "/dist" + script).size).toBeLessThan(1024);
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
    expect((await get("/.bloodjet")).status).toBe(404);
    const sitemap = await (await get("/sitemap.xml")).text();
    expect(sitemap).toContain("<loc>https://example.org/hello</loc>");
    expect(sitemap).not.toContain("404");
  }
});

test("delays the Preact runtime for visible and idle islands until their triggers", async () => {
  for (const mode of ["visible", "idle"]) {
    await write(
      `${mode}.tsx`,
      `import { island } from "bloodjet";
      export default island(import.meta, () => <button>${mode}</button>, "${mode}");`,
    );
  }
  await write(
    "site.tsx",
    `import A from "./visible"; import B from "./idle";
    export default { pages: [{ path:"/", meta: { title: "Test" }, body:<><A/><B/></> }] };`,
  );
  await publish(root);
  const html = await home();
  expect(html).toContain("<button>visible</button>");
  const url = html.match(/<script type="module"[^>]* src="([^"]+)"/)![1];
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
    `import {enhance} from "bloodjet";
    const Button = enhance(import.meta, () => <button>Hide</button>, "./action.ts");
    export default {limits: { js: 0 }, pages: [{path:"/", meta: { title: "Test" },body:<Button/>}]}`,
  );
  await expect(publish(root)).rejects.toThrow("limits.js");
  expect(await home()).toBe(original);
});

test.skipIf(skipIfNoSymlinks("public symlink guard"))(
  "does not publish a public symlink to a file outside the site",
  async () => {
    await site("null");
    await write("public/ok.txt", "ok");
    await Bun.$`ln -s ${import.meta.path} ${root + "/public/private.txt"}`;
    await publish(root);
    expect(await Bun.file(root + "/dist/private.txt").exists()).toBe(false);
  },
);

test("the CLI reports its version, suggests command typos, and rejects unknown flags", async () => {
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", ...args]);
  const version = cli("--version");
  expect(version.exitCode).toBe(0);
  expect(version.stdout.toString().trim()).toBe((await Bun.file(import.meta.dir + "/../package.json").json()).version);
  expect(cli("--help").exitCode).toBe(0);
  const typo = cli("biuld");
  expect(typo.exitCode).toBe(1);
  const typoErr = typo.stderr.toString();
  expect(typoErr).toContain('Did you mean "build"?');
  expect(typoErr).not.toContain("Usage:");
  const badFlag = cli("build", "--bogus");
  expect(badFlag.exitCode).toBe(1);
  expect(badFlag.stderr.toString()).toContain("Unknown option: --bogus");
});

test("responsive preloads match escaped sizes and reuse unchanged variants across edits", async () => {
  const { createBuildCache } = await import("../src/build/build");
  const cache = createBuildCache();
  const build = async () => {
    using graph = new Bun.ModuleGraph();
    const { compile } = await graph.import<typeof import("../src/build/build")>(
      import.meta.dir + "/../src/build/build.tsx",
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
  expect(variants.map((v) => Number(v.split(" ")[1].slice(0, -1))).sort((a, b) => a - b)).toEqual([8, 16, 32, 64, 192]);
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
  expect(cache.images.size).toBe(1);
  await site(image.replace("8 16 32 256", "12 -1"));
  await assert.rejects(build, /Invalid image widths/);
});

test("builds responsive pictures once per size, repairs damaged cache entries and drops stale sizes", async () => {
  const { default: sharp } = await import("sharp");
  const data = Buffer.alloc(1024 * 512);
  for (let i = 0; i < data.length; i++) data[i] = ((i >> 1) ^ (i >> 11)) & 1 ? 200 : 0;
  const photo = sharp(data, { raw: { width: 1024, height: 512, channels: 1 } });
  await write("grid.png", new Blob([new Uint8Array(await photo.png({ compressionLevel: 0 }).toBuffer())]));
  await write(
    "site.tsx",
    `
    import {Image} from "bloodjet";
    const picture = <Image src="./grid.png" alt="Grid" priority width={512} sizes="(width < 600px) 100vw, 512px"/>;
    export default { pages: [{path:"/",meta: { title: "Test" }, body:<>{picture}{picture}</>,render:()=>picture}] }`,
  );
  await publish(root);
  const html = await home();
  expect(html).toContain('<picture><source type="image/avif"');
  expect(html).toContain("></picture>");
  expect(html).not.toContain("data-avif");
  expect(html).not.toContain('<script type="module"');
  expect(html.match(/rel="preload"/g)).toHaveLength(1);
  const avif = html.match(/<source [^>]*srcset="([^"]+)"/)![1];
  const webp = html.match(/<img [^>]*srcset="([^"]+)"/)![1];
  expect(html).toContain(`imagesrcset="${avif}"`);
  expect(html.match(/sizes="\(width &lt; 600px\) 100vw, 512px"/g)).toHaveLength(5);
  for (const set of [avif, webp]) {
    expect(set.split(",")).toHaveLength(2);
    for (const pair of set.split(",")) {
      const [url, w] = pair.split(" ");
      const meta = await sharp(root + "/dist" + url).metadata();
      expect(meta.width).toBe(parseInt(w));
      expect(meta.height).toBe(meta.width / 2);
      expect(meta.mediaType).toBe(set === avif ? "image/avif" : "image/webp");
    }
  }
  using server = await start(root, 0);
  expect(await (await fetch(server.url)).text()).toContain(`srcset="${avif}"`);
  const cached = () => [...new Bun.Glob(".bloodjet-cache/images/*").scanSync({ cwd: root })].sort();
  const entries = cached();
  expect(entries).toHaveLength(4);
  const timestamps = () => entries.map((path) => Bun.file(root + "/" + path).lastModified);
  const before = timestamps();
  await publish(root);
  expect(timestamps()).toEqual(before);
  await write(entries[0], "broken");
  await publish(root);
  expect(await home()).toBe(html);
  expect(timestamps()[0]).toBeGreaterThan(before[0]);
  expect(timestamps().slice(1)).toEqual(before.slice(1));
  await site('<><img src="./grid.png" loading="lazy" alt=""/><a download href="./grid.png">Original</a></>');
  await publish(root);
  const resized = await home();
  expect(resized).toContain('width="1024"');
  expect(resized).toContain('height="512"');
  expect(resized).toContain('sizes="auto, (max-width: 1024px) 100vw, 1024px"');
  expect(resized).toContain(" 480w");
  expect(resized).toContain(" 768w");
  expect(resized).toMatch(/<a [^>]*href="[^"]+\.png"/);
  expect(cached().some((p) => p.endsWith(".avif"))).toBe(false);
});

test("keeps animation intact and uses oriented image dimensions", async () => {
  const { default: sharp } = await import("sharp");
  // Two 1px frames, red then blue. libvips alone decodes just the red pixel.
  const apng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEAAgAAVGxhaAAAAAxJREFUeJxj+M/AAAADAQEAyf6S7wAAABpmY1RMAAAAAQAAAAEAAAABAAAAAAAAAAAAAQACAADPH4u8AAAAEGZkQVQAAAACeJxjYGD4DwABAwEAaL/t9AAAAABJRU5ErkJggg==",
    "base64",
  );
  await write("animated.png", new Blob([apng]));
  const frames = Buffer.concat([Buffer.alloc(16 * 16 * 3), Buffer.alloc(16 * 16 * 3, 255)]);
  const image = sharp(frames, { raw: { width: 16, height: 32, channels: 3, pageHeight: 16 } });
  const motion = await image.clone().webp().toBuffer();
  await write("motion.webp", new Blob([new Uint8Array(motion)]));
  const jpg = await sharp({ create: { width: 80, height: 40, channels: 3, background: "blue" } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  await write("photo.jpg", new Blob([new Uint8Array(jpg)]));
  await site('<><img src="./motion.webp" width={8}/><img src="./photo.jpg" width={20}/><img src="./animated.png"/></>');
  await publish(root);
  const [animated, upright, png] = [...(await home()).matchAll(/<img [^>]+>/g)].map((m) => m[0]);
  expect(animated).not.toContain("srcset");
  const file = (tag: string) => root + "/dist" + tag.match(/src="([^"]+)"/)![1];
  expect(await Bun.file(file(animated)).bytes()).toEqual(new Uint8Array(motion));
  expect((await sharp(file(animated)).metadata()).pages).toBe(2);
  expect(await Bun.file(file(png)).bytes()).toEqual(new Uint8Array(apng));
  expect(upright).toContain('height="40"');
  expect((await sharp(file(upright)).metadata()).autoOrient).toEqual({ width: 20, height: 40 });
});

test("counts inline executable bytes in the budget and ignores data blocks", async () => {
  const markup = `<><script type="application/ld+json">{"{}"}</script><script type="module">{'void 0//🟢'}</script></>`;
  const build = async (n: number) => {
    await write("site.tsx", `export default {limits:{js:${n}},pages:[{path:"/",meta: { title: "" },body:${markup}}]}`);
    return publish(root);
  };
  const bytes = Buffer.byteLength("void 0//🟢");
  await build(bytes);
  await expect(build(bytes - 1)).rejects.toThrow("limits.js");
});

test("one lazy island takes one deferred request and shared styles load only once", async () => {
  for (const id of ["a", "b"]) {
    await write(id + ".css", "." + id + "{color:red}");
    await write(
      id + ".tsx",
      `import {island} from "bloodjet";import "./${id}.css";
       export default island(import.meta,()=><p class="${id}">${id}</p>,"visible");`,
    );
  }
  await write(
    "site.tsx",
    `import A from "./a";import B from "./b";
    export default {pages:[{path:"/",meta: { title: "" },body:<A/>},{path:"/both",meta: { title: "" },body:<><A/><B/></>}]}`,
  );
  await publish(root);
  for (const path of ["", "both/"]) {
    const html = await Bun.file(root + "/dist/" + path + "index.html").text();
    expect(html).not.toContain("modulepreload");
    const styles = [...html.matchAll(/<style data-bloodjet-css="([^"]+)">([\s\S]*?)<\/style>/g)];
    expect(styles).toHaveLength(1);
    const css = styles[0][2];
    expect(css).toContain(".a");
    const entry = await Bun.file(root + "/dist" + html.match(/type="module"[^>]* src="([^"]+)"/)![1]).text();
    if (path) {
      expect(css).toContain(".b");
      expect(entry).toContain("modulepreload");
    } else {
      expect(css).not.toContain(".b");
      expect(entry.match(/import\(/g)).toHaveLength(1);
      expect(entry).not.toContain("modulepreload");
      const deferred = await Bun.file(root + "/dist" + entry.match(/import\("([^"]+)"/)![1]).text();
      expect(deferred).not.toMatch(/from\s*["']/);
    }
  }
});

test("build data survives a new graph, expires and recovers without caching a fallback", async () => {
  await write("source.json", '{"day":1,"value":"first"}');
  await write(
    "site.tsx",
    `
    import {cacheJSON} from "bloodjet/build";
    const day = Number(await Bun.file(import.meta.dir + "/day").text());
    const load = async () => Bun.file(import.meta.dir + "/source.json").json();
    const read = () => cacheJSON(import.meta.dir, "feed", load, (data) => data.day === day);
    const [a,b] = await Promise.all([read(),read()]);
    export default { pages: [{path:"/", meta: { title: a.value },body:b.value}] }`,
  );
  await write("day", "1");
  await publish(root);
  await write("source.json", '{"day":1,"value":"fallback"}');
  await publish(root);
  expect(await home()).toContain("<title>first</title>");
  await write("day", "2");
  await publish(root);
  expect(await home()).toContain("fallback");
  await write("source.json", '{"day":2,"value":"recovered"}');
  await publish(root);
  expect(await home()).toContain("recovered");
  const files = [...new Bun.Glob(".bloodjet-cache/data/*.json").scanSync({ cwd: root })];
  expect(files).toHaveLength(1);
  await write(files[0], "broken");
  await write("source.json", '{"day":2,"value":"repaired"}');
  await publish(root);
  expect(await home()).toContain("repaired");
});

test("install source stays centralized in src/source.ts and aligned with README.md", async () => {
  const { installSpec, ref } = await import("../src/core/source");
  const readme = await Bun.file(import.meta.dir + "/../README.md").text();
  expect(readme).toContain(`bunx ${installSpec} init my-site`);
  expect(readme).toContain(`bun add preact@11 ${installSpec}`);
  expect(readme).toContain(`--branch ${ref}`);
});

test("resolveInstallSpec pins the exact GitHub commit and falls back to ^version on npm", async () => {
  const { rm } = await import("node:fs/promises");
  const { resolveInstallSpec } = await import("../src/core/source");
  const base = import.meta.dir + "/.spec-" + Bun.randomUUIDv7();
  try {
    // 1. Enclosing bun.lock from bunx github:owner/repo#ref
    const lockCase = base + "/bunx/node_modules/halftone";
    await Bun.write(
      base + "/bunx/bun.lock",
      '{"packages":{"halftone":["bloodjet@github:izadoesdev/halftone#86c5267",{}]}}',
    );
    await Bun.write(lockCase + "/package.json", "{}");
    expect(resolveInstallSpec(lockCase, "0.1.0")).toBe("github:izadoesdev/halftone#86c5267");

    // 2. .bun-tag fallback
    const tagCase = base + "/tag";
    await Bun.write(tagCase + "/.bun-tag", "izadoesdev-halftone-deadbee\n");
    expect(resolveInstallSpec(tagCase, "0.1.0")).toBe("github:izadoesdev/halftone#deadbee");

    // 3. Local git checkout (works with or without git binary, and in .git-less copies)
    const fakeGit = base + "/git-checkout";
    await Bun.write(fakeGit + "/.git/HEAD", "ref: refs/heads/parity\n");
    await Bun.write(fakeGit + "/.git/refs/heads/parity", "a".repeat(40) + "\n");
    expect(resolveInstallSpec(fakeGit, "0.1.0")).toBe("github:izadoesdev/halftone#" + "a".repeat(40));
    if (await Bun.file(import.meta.dir + "/../.git/HEAD").exists()) {
      expect(resolveInstallSpec(import.meta.dir + "/..", "0.1.0")).toMatch(
        /^github:izadoesdev\/halftone#[0-9a-f]{40}$/,
      );
    }

    // A copy inside someone else's repository must not pin that repository's commit.
    expect(resolveInstallSpec(import.meta.dir, "1.2.3")).toBe("^1.2.3");

    // 4. Published npm release (clean folder with no bun.lock, .bun-tag, or .git)
    const npmCase = "/tmp/bloodjet-npm-spec-" + Bun.randomUUIDv7();
    try {
      await Bun.write(npmCase + "/package.json", "{}");
      expect(resolveInstallSpec(npmCase, "1.2.3")).toBe("^1.2.3");
    } finally {
      await rm(npmCase, { force: true, recursive: true });
    }
  } finally {
    await rm(base, { force: true, recursive: true });
  }
});

test("public allows _headers, _redirects, and .well-known/* while keeping real dotfiles excluded", async () => {
  await write("public/_headers", "/*\n  X-Test: 1\n");
  await write("public/_redirects", "/old /new 301\n");
  await write("public/.well-known/security.txt", "Contact: mailto:sec@example.com\n");
  await write("public/.well-known/apple-app-site-association", '{"applinks":{}}');
  await write("public/.env", "SECRET=1\n");
  await write("public/.env.local", "SECRET=2\n");
  await write("public/.well-known/.hidden", "nope\n");
  await write(
    "site.tsx",
    `export default { pages: [{ path: "/", meta: { title: "Host" }, body: <main><h1>Ok</h1></main> }] }`,
  );
  await publish(root);
  expect(await Bun.file(root + "/dist/_headers").text()).toContain("X-Test: 1");
  expect(await Bun.file(root + "/dist/_redirects").text()).toContain("/old /new 301");
  expect(await Bun.file(root + "/dist/.well-known/security.txt").text()).toContain("sec@example.com");
  expect(await Bun.file(root + "/dist/.well-known/apple-app-site-association").text()).toContain("applinks");
  expect(await Bun.file(root + "/dist/.env").exists()).toBe(false);
  expect(await Bun.file(root + "/dist/.env.local").exists()).toBe(false);
  expect(await Bun.file(root + "/dist/.well-known/.hidden").exists()).toBe(false);
  using server = await start(root, 0);
  expect((await fetch(new URL("/.well-known/security.txt", server.url))).status).toBe(200);
  expect((await fetch(new URL("/.well-known/apple-app-site-association", server.url))).status).toBe(200);
  expect((await fetch(new URL("/.env", server.url))).status).toBe(404);
});
