import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { devSite } from "../src/dev/site";

let root: string;
const write = (name: string, body: string) => Bun.write(root + "/" + name, body);
beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("dev retains unrelated HTML, nested styles and client outputs, and updates generated file imports", async () => {
  await write("base.css", "body{color:black}");
  await write("section.css", '@import "./palette.css";');
  await write("palette.css", "strong{color:red}");
  await write("item.ts", 'export const value="original"');
  await write(
    "client.ts",
    'import {value} from "./item";import url from "./data.mp3";export default el=>el.innerText=value+url',
  );
  await write("data.mp3", "[]");
  await write("version", "1");
  await write("icon.svg", "<svg></svg>");
  await write(
    "site.tsx",
    `
    import {enhance} from "bloodjet";
    import icon from "./icon.svg";
    const C=enhance(import.meta,()=><strong>content</strong>,"./client.ts");
    const version=await Bun.file(import.meta.dir+"/version").text();
    const body=<img src={icon}/>;
    export default {style:"base.css",inlineStyles:false,assets:{"data.mp3":"["+version+"]"},visitor: null, pages:[
      {path:"/",meta: { title: "" },body,style:"base.css",render:()=>body},
      {path:"/a",meta: { title: "" },body:<C/>,style:"section.css"},
      {path:"/b",meta: { title: "" },body:<em>plain</em>,style:"section.css"}
    ]}`,
  );
  const site = devSite(root);
  try {
    const load = async () => (await site.load()).files;
    const home = "/index.html",
      a = "/a/index.html",
      b = "/b/index.html";
    const first = await load();
    const data = [...first.keys()].find((k) => k.endsWith(".mp3"))!;
    expect(await first.get(data)!.text()).toBe("[1]");
    const css = async (files: Map<string, Blob>, page: string) =>
      [...(await files.get(page)!.text()).matchAll(/href="([^"]+\.css)"/g)].map((m) => m[1]);
    const shared = await css(first, home);
    expect(shared.length).toBe(1);
    expect(await css(first, a)).toEqual(await css(first, b));
    expect((await css(first, a))[0]).toBe(shared[0]);
    expect((await css(first, a)).length).toBe(2);
    await write("item.ts", 'export const value="new dependency"');
    const second = await load();
    expect(second.get(a)).not.toBe(first.get(a));
    expect(second.get(b)).toBe(first.get(b));
    expect(second.get(home)).toBe(first.get(home));
    expect(second.get(shared[0])).toBe(first.get(shared[0]));
    await write("palette.css", "strong{color:purple}");
    const third = await load();
    expect(third.get(b)).not.toBe(second.get(b));
    expect(third.get(a)).not.toBe(second.get(a));
    expect(third.get(home)).toBe(second.get(home));
    const snap = await site.load();
    const { match } = await import("../src/server/live");
    const hit = match(snap.routes, "/")!;
    const rendered = await snap.graph.run(() => hit.route.methods.GET!(new Request("http://localhost/"), hit.params));
    expect(await rendered.text()).toContain('src="/_bloodjet/');
    await write("version", "2");
    const edited = await load();
    expect(edited.has(data)).toBeFalse();
    expect(edited.get(a)).not.toBe(third.get(a));
    expect(edited.get(b)).toBe(third.get(b));
    await write("icon.svg", "<svg><title>different</title></svg>");
    const last = await load();
    expect(last.get(home)).not.toBe(edited.get(home));
    expect(last.get(a)).toBe(edited.get(a));
    const icon = (await last.get(home)!.text()).match(/<img [^>]*src="([^"]+)"/)![1];
    expect(await last.get(icon)!.text()).toContain("different");
  } finally {
    site.close();
  }
});

test("production accounts for compressed resources once and never replaces a good build over budget", async () => {
  await write("public/x.js", 'console.log("hello");'.repeat(500));
  await write("public/other.txt", "text");
  await write("style.css", "h1{color:blue}");
  const site = (limit: number) =>
    write(
      "site.tsx",
      `export default {style:"style.css",inlineStyles:false,limits:{transfer:${limit}},pages:[{
    path:"/",meta: { title: "test" },body:<><script src="/x.js"/><link rel="modulepreload" href="/x.js"/><script src="https://cdn.example.com/file.js?private=123"/></>
  }]}`,
    );
  await site(500);
  const logs: string[] = [];
  using log = spyOn(console, "log").mockImplementation((...args) => {
    logs.push(args.join(" "));
  });
  await publish(root);
  const report = logs.join("\n");
  expect(report).toContain("https://cdn.example.com/file.js");
  expect(report).not.toContain("private");
  expect(report).toContain("other.txt");
  expect(report).not.toContain("public file /x.js");
  const home = await Bun.file(root + "/dist/index.html").text();
  const encoded = async (text: string) =>
    (
      await new Response(
        new Blob([text]).stream().pipeThrough(new CompressionStream("brotli" as CompressionFormat)),
      ).bytes()
    ).length;
  const bytes =
    (await encoded(home)) +
    (await encoded(await Bun.file(root + "/public/x.js").text())) +
    Bun.file(root + "/dist" + home.match(/href="([^"]+.css)"/)![1]).size;
  expect(report).toContain("local transfer " + bytes + " B");
  await site(bytes);
  await publish(root);
  await site(bytes - 1);
  await assert.rejects(publish(root), /exceeding limits\.transfer/);
  expect(await Bun.file(root + "/dist/index.html").text()).toBe(home);
  await site(-1);
  await assert.rejects(publish(root), /non-negative/);
});

const INLINE_SCRIPT = /<script(?![^>]*(?: src=| type="speculationrules"))/;

test("dev never injects waterfall script into static or live HTML (?__bloodjet does no HTML editing)", async () => {
  await write(
    "site.tsx",
    `export default {visitor: null, pages:[{path:"/",meta: { title: "test" },body:"static"},{path:"/live/",meta: { title: "" },body:"static",render:()=>"live".repeat(256)}]}`,
  );
  using server = dev(root, 0);
  for (const path of ["", "live/"]) {
    const url = new URL(path, server.url);
    const plain = await (await fetch(url)).text();
    expect(plain).toContain(path ? "livelive" : "static");
    expect(plain).not.toMatch(INLINE_SCRIPT);
    const diagnostic = await fetch(url + "?__bloodjet");
    const html = await diagnostic.text();
    expect(html).toEqual(plain);
  }
  await publish(root);
  expect(await Bun.file(root + "/dist/index.html").text()).not.toMatch(INLINE_SCRIPT);
});

test("deferred image hints stay in their template and select the same resource as the destination", async () => {
  const { default: sharp } = await import("sharp");
  const pattern = Buffer.alloc(600 * 400);
  for (let i = 0; i < pattern.length; i++) pattern[i] = ((i % 600) ^ Math.floor(i / 600)) % 256;
  await Bun.write(
    root + "/photo.png",
    await sharp(pattern, { raw: { width: 600, height: 400, channels: 1 } })
      .png()
      .toBuffer(),
  );
  await write("icon.svg", "<svg/>");
  await write(
    "site.tsx",
    `import {Image,ImagePreload} from "bloodjet";
  import icon from "./icon.svg";
  import photo from "./photo.png";
  const props={src:photo,width:180,widths:[220],sizes:"(width < 500px) 44vw, 180px"};
  export default {pages:[
    {path:"/",meta: { title: "" },body:<template><ImagePreload {...props}/><ImagePreload src={icon}/></template>},
    {path:"/project",meta: { title: "" },body:<><Image {...props} alt="photo" priority/><Image src={icon} alt="" priority/></>}
  ]}`,
  );
  await publish(root);
  const home = await Bun.file(root + "/dist/index.html").text();
  const page = await Bun.file(root + "/dist/project/index.html").text();
  const hints = page.match(/<link rel="preload"[^>]+>/g)!;
  expect(hints.length).toBe(2);
  expect(hints.join("")).toContain('imagesizes="(width &lt; 500px) 44vw, 180px"');
  expect(hints.join("")).toContain(" 220w");
  expect(home).toContain("<template>" + hints.join("") + "</template>");
  expect(home.split("</head>")[0]).not.toContain('rel="preload"');
});

test("probeImage parses PNG, JPEG (+EXIF orientation), GIF, WebP (VP8/VP8L/VP8X), and AVIF headers", async () => {
  const { probeImage } = await import("../src/images/optimize");
  const { default: sharp } = await import("sharp");

  const png = await sharp({ create: { width: 123, height: 77, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  expect(probeImage(new Uint8Array(png))).toMatchObject({ format: "png", width: 123, height: 77 });

  const jpgNormal = await sharp({ create: { width: 90, height: 45, channels: 3, background: "green" } })
    .jpeg()
    .toBuffer();
  expect(probeImage(new Uint8Array(jpgNormal))).toMatchObject({ format: "jpeg", width: 90, height: 45 });

  const jpgRotated = await sharp({ create: { width: 80, height: 40, channels: 3, background: "blue" } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  expect(probeImage(new Uint8Array(jpgRotated))).toMatchObject({ format: "jpeg", width: 40, height: 80 });

  const gif = await sharp({ create: { width: 32, height: 24, channels: 3, background: "yellow" } })
    .gif()
    .toBuffer();
  expect(probeImage(new Uint8Array(gif))).toMatchObject({ format: "gif", width: 32, height: 24 });

  const webpLossy = await sharp({ create: { width: 64, height: 48, channels: 3, background: "purple" } })
    .webp({ lossless: false })
    .toBuffer();
  expect(probeImage(new Uint8Array(webpLossy))).toMatchObject({ format: "webp", width: 64, height: 48 });

  const webpLossless = await sharp({
    create: { width: 50, height: 30, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } },
  })
    .webp({ lossless: true })
    .toBuffer();
  expect(probeImage(new Uint8Array(webpLossless))).toMatchObject({ format: "webp", width: 50, height: 30 });

  const frames = Buffer.concat([Buffer.alloc(18 * 14 * 3), Buffer.alloc(18 * 14 * 3, 255)]);
  const webpAnimated = await sharp(frames, { raw: { width: 18, height: 28, channels: 3, pageHeight: 14 } })
    .webp()
    .toBuffer();
  expect(probeImage(new Uint8Array(webpAnimated))).toMatchObject({ format: "webp", width: 18, height: 14 });

  const avif = await sharp({ create: { width: 72, height: 36, channels: 3, background: "orange" } })
    .avif({ effort: 0 })
    .toBuffer();
  expect(probeImage(new Uint8Array(avif))).toMatchObject({ format: "avif", width: 72, height: 36 });

  // Truncated / unrecognized inputs return undefined safely.
  expect(probeImage(new Uint8Array([1, 2, 3]))).toBeUndefined();
  expect(probeImage(new Uint8Array(32))).toBeUndefined();
});

test("bloodjet build --fast uses Brotli Q9 and produces valid compressed output", async () => {
  const rules = Array.from(
    { length: 30 },
    (_, i) => `.fast-rule-${i} { color: #${String(i).padStart(3, "0")}; padding: ${i}px; }`,
  ).join("\n");
  await write("style.css", rules);
  await write(
    "site.tsx",
    `export default {
      style: "style.css",
      pages: [{ path: "/", meta: { title: "Fast" }, body: <main>{"Bloodjet fast build content. ".repeat(80)}</main> }],
    }`,
  );
  const cli = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", "build", root, "--fast"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(cli.exitCode).toBe(0);
  const html = await Bun.file(root + "/dist/index.html").text();
  expect(html).toContain("Bloodjet fast build content.");
  const brFiles = [...new Bun.Glob(".bloodjet-cache/http/*.br").scanSync({ cwd: root })];
  expect(brFiles.length).toBeGreaterThanOrEqual(2);
  for (const rel of brFiles) {
    const decoded = await new Response(
      Bun.file(root + "/" + rel)
        .stream()
        .pipeThrough(new DecompressionStream("brotli" as CompressionFormat)),
    ).text();
    expect(decoded.length).toBeGreaterThan(128);
  }
});
