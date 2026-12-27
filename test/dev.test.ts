import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { dev, publish, start } from "../src/cli";
import { inputChanges } from "../src/dev";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("dev tracks same-tick saves and invalidates import resolution when names change", async () => {
  await write("app/file.ts", "before");
  await write("app/other.ts", "untouched");
  const file = root + "/app/file.ts";
  utimesSync(file, 0, 0); // Keep the save observable on filesystems with coarse timestamps.
  const poll = inputChanges(root);
  const changes = () => [...poll()].map((path) => path.slice(root.length)).sort();
  poll();
  writeFileSync(file, "second");
  expect(changes()).toEqual(["/app/file.ts"]);
  writeFileSync(file + ".tmp", "second");
  renameSync(file + ".tmp", file);
  expect(changes()).toEqual(["/app/file.ts"]);
  await write("dist/temp.txt", "built");
  await write(".bloodjet-cache/images/x.avif", "ignored");
  await write(".vercel/cache/data.json", "ignored");
  expect(changes()).toEqual([]);
  await write("app.ts", "export {}");
  expect(changes()).toEqual(["", "/app.ts"]);
  await write("app/new/deep/data.json", "[]");
  const added = ["/app", "/app/new", "/app/new/deep", "/app/new/deep/data.json"];
  expect(changes()).toEqual(added);
  rmSync(root + "/app/new", { recursive: true });
  expect(changes()).toEqual(added);
  rmSync(file);
  await write("app/file.ts/index.ts", "directory");
  expect(changes()).toEqual(["/app", "/app/file.ts", "/app/file.ts/index.ts"]);
  rmSync(file, { recursive: true });
  writeFileSync(file, "regular");
  expect(changes()).toEqual(["/app", "/app/file.ts", "/app/file.ts/index.ts"]);
  expect(changes()).toEqual([]);
});

test("dev shares a build across redirects and concurrent pages, and keeps the previous assets", async () => {
  await write("app/theme.css", "body { color: red }");
  await write("app/data.txt", "Before");
  await write(
    "site.tsx",
    `const id = Bun.randomUUIDv7();
    const data = await Bun.file(import.meta.dir + "/app/data.txt").text();
    export default {style:"app/theme.css", pages: ["/", "/about"].map(path => ({
      path, title: id, body: <main>{data}</main>
    }))}`,
  );
  using server = dev(root, 0);
  const get = (path: string) => fetch(new URL(path, server.url));
  const html = async (path = "/") => (await get(path)).text();
  const css = (body: string) => body.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1];
  const [home, about] = await Promise.all([html(), html("/about")]);
  expect(about).toBe(home);
  expect(home).toContain("Before");
  const first = css(home);
  expect((await get(first)).headers.get("cache-control")).toContain("immutable");
  const headers = (await get("/")).headers;
  const validate = () => fetch(server.url, { headers: { "If-None-Match": headers.get("etag")! } });
  expect((await validate()).status).toBe(304);
  const stylesheet = await get(first);
  expect(stylesheet.headers.get("cache-control")).toContain("immutable");
  const red = await stylesheet.text();
  const etag = stylesheet.headers.get("etag")!;
  expect(etag).toBeTruthy();
  const style = (headers: HeadersInit) => fetch(new URL(first, server.url), { headers });
  expect((await style({ "If-None-Match": etag })).status).toBe(304);
  expect(await (await style({ Range: "bytes=0-2", "If-Range": etag })).text()).toBe(red.slice(0, 3));
  await write(".bloodjet-cache/ignored.txt", "cache");
  await write("dist/index.html", "build output");
  expect(await html()).toBe(home);

  await write("app/data.tmp", "After!");
  await rename(root + "/app/data.tmp", root + "/app/data.txt");
  const updated = await validate();
  expect(updated.status).toBe(200);
  expect(await updated.text()).toContain("After!");
  await write("app/theme.css", "body { color: blue }");
  const next = css(await html());
  expect(next).not.toBe(first);
  expect(await html(next)).not.toBe(red);
  expect(await html(first)).toBe(red);
  await write("public/docs/test.txt", "Added");
  expect(await html("/docs/test.txt")).toBe("Added");
  expect((await get(first)).status).toBe(404);
  await rm(root + "/public/docs/test.txt");
  expect((await get("/docs/test.txt")).status).toBe(404);
});

test("dev retries edits during compilation and lets an in-flight render finish on its original graph", async () => {
  const gates = {
    building: Promise.withResolvers<void>(),
    resume: Promise.withResolvers<void>(),
    rendering: Promise.withResolvers<void>(),
    finish: Promise.withResolvers<void>(),
    graphs: [] as Bun.ModuleGraph[],
  };
  Reflect.set(globalThis, root, gates);
  try {
    await write("data.txt", "Draft");
    await write(
      "site.tsx",
      `const gates = globalThis[import.meta.dir];
      gates.graphs.push(Bun.ModuleGraph.current);
      const value = await Bun.file(import.meta.dir + "/data.txt").text();
      gates.building.resolve();
      await gates.resume.promise;
      export default { pages: [{ path: "/", title: "Test", body: value, async render(req) {
        if (new URL(req.url).search) {
          gates.rendering.resolve();
          await gates.finish.promise;
          await Bun.sleep(1);
        }
        return value;
      }}] }`,
    );
    const server = dev(root, 0);
    try {
      const html = async (path = "/") => (await fetch(new URL(path, server.url))).text();
      const first = html();
      await gates.building.promise;
      await write("data.txt", "Ready");
      gates.resume.resolve();
      expect(await first).toContain("Ready");
      const slow = html("/?slow");
      await gates.rendering.promise;
      await write("data.txt", "Final");
      expect(await html()).toContain("Final");
      gates.finish.resolve();
      expect(await slow).toContain("Ready");
      expect(gates.graphs).toHaveLength(3);
      expect(() => gates.graphs[1].run(() => {})).toThrow();
    } finally {
      gates.resume.resolve();
      gates.finish.resolve();
      await server.stop(true);
    }
    expect(() => gates.graphs[2].run(() => {})).toThrow();
  } finally {
    Reflect.deleteProperty(globalThis, root);
  }
});

test("dev recovers from a malformed site on first use and keeps existing assets available across errors", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  await write("site.tsx", "export default {");
  using server = dev(root, 0);
  expect((await fetch(server.url)).status).toBe(500);
  await write("app.css", "body { color: red }");
  const source = 'export default { style: "app.css", pages: [{path:"/", title:"Home", body:"Ready"}] }';
  await write("site.tsx", source);
  const html = await (await fetch(server.url)).text();
  const url = new URL(html.match(/href="([^"]+\.css)"/)![1], server.url);
  await write("site.tsx", "export default {");
  expect((await fetch(server.url)).status).toBe(500);
  expect((await fetch(url)).status).toBe(200);
  await write("site.tsx", source.replace("app.css", "missing.css"));
  const missingCss = await fetch(server.url);
  expect(missingCss.status).toBe(500);
  expect(await missingCss.text()).toContain("missing.css");
  await write("site.tsx", source.replace("Ready", "Changed"));
  const recovered = await fetch(server.url);
  expect(recovered.status).toBe(200);
  expect(await recovered.text()).toContain("Changed");
});

test("dev and production reject request-only assets without leaking a private response", async () => {
  await write("private.txt", "Only on the server");
  await write(
    "site.tsx",
    `export default { pages: [{ path: "/", title: "Test", body: "Fallback", render(request) {
      return new URL(request.url).search ? <a download href="./private.txt"/> : "Personal";
    }}] }`,
  );
  await publish(root);
  using production = await start(root, 0);
  using development = dev(root, 0);
  using log = spyOn(console, "error").mockImplementation(() => {});
  for (const server of [development, production]) {
    const invalid = await fetch(new URL("/?private", server.url));
    expect(invalid.status).toBe(500);
    expect(invalid.headers.get("cache-control")).toContain("no-store");
    const valid = await fetch(server.url);
    expect(valid.headers.get("cache-control")).toContain("private");
    expect(await valid.text()).toContain("Personal");
  }
});
