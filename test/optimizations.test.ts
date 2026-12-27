import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { dev, publish } from "../src/cli";
import { devSite } from "../src/dev";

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
    'import {value} from "./item";import url from "./data.json" with {type:"file"};export default el=>el.innerText=value+url',
  );
  await write("data.json", "[]");
  await write("version", "1");
  await write("icon.svg", "<svg></svg>");
  await write(
    "site.tsx",
    `
    import {enhance} from "halftonejs";
    const C=enhance(import.meta,()=><strong>content</strong>,"./client.ts");
    const version=await Bun.file(import.meta.dir+"/version").text();
    const body=<img src="./icon.svg"/>;
    export default {style:"base.css",assets:{"data.json":"["+version+"]"},pages:[
      {path:"/",title:"",body,style:"base.css",render:()=>body},
      {path:"/a",title:"",body:<C/>,style:"section.css"},
      {path:"/b",title:"",body:<em>plain</em>,style:"section.css"}
    ]}`,
  );
  const site = devSite(root);
  try {
    const load = async () => (await site.load()).files;
    const home = "/index.html",
      a = "/a/index.html",
      b = "/b/index.html";
    const first = await load();
    const data = [...first.keys()].find((k) => k.endsWith(".json"))!;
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
    const rendered = await site.render(await site.load(), "/", new Request("http://localhost/"))!;
    expect(await rendered.text()).toContain('src="/_halftone/');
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
      `export default {style:"style.css",maxTransferBytes:${limit},pages:[{
    path:"/",title:"test",body:<><script src="/x.js"/><link rel="modulepreload" href="/x.js"/><script src="https://cdn.example.com/file.js?private=123"/></>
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
  await assert.rejects(publish(root), /exceeding maxTransferBytes/);
  expect(await Bun.file(root + "/dist/index.html").text()).toBe(home);
  await site(-1);
  await assert.rejects(publish(root), /non-negative/);
});

test("the opt-in dev waterfall works for static and live HTML without entering production", async () => {
  await write(
    "site.tsx",
    `export default {pages:[{path:"/",title:"test",body:"static"},{path:"/live",title:"",body:"static",render:()=>"live".repeat(256)}]}`,
  );
  using server = dev(root, 0);
  for (const path of ["", "live/"]) {
    const url = new URL(path, server.url);
    const plain = await (await fetch(url)).text();
    expect(plain).not.toContain("PerformanceObserver");
    const diagnostic = await fetch(url + "?__halftone");
    expect(diagnostic.headers.get("cache-control")).toBe("no-store");
    const html = await diagnostic.text();
    expect(html).toContain("PerformanceObserver");
    expect(html.replace(/<script>[\s\S]+?<\/script>/, "")).toEqual(plain);
  }
  await publish(root);
  expect(await Bun.file(root + "/dist/index.html").text()).not.toContain("PerformanceObserver");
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
    `import {Image,ImagePreload} from "halftonejs";
  const props={src:"./photo.png",width:180,widths:[220],sizes:"(width < 500px) 44vw, 180px"};
  export default {pages:[
    {path:"/",title:"",body:<template><ImagePreload {...props}/><ImagePreload src="./icon.svg"/></template>},
    {path:"/project",title:"",body:<><Image {...props} alt="photo" priority/><Image src="./icon.svg" alt="" priority/></>}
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
