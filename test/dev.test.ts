import { tmpdir } from "node:os";
import { join, resolve, toNative } from "../src/core/paths";
import { linkDirSync, rmSafe, rmSafeSync } from "./_platform";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { hash } from "../src/core/cache";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { createFileWatch } from "../src/dev/file-watch";
import { liveReload } from "../src/client/live-reload";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = resolve(import.meta.dir, ".site-" + Bun.randomUUIDv7());
});
afterEach(() => rmSafe(root));

test("dev tracks same-tick saves and invalidates import resolution when names change", async () => {
  await write("app/file.ts", "before");
  await write("app/other.ts", "untouched");
  const file = root + "/app/file.ts";
  utimesSync(file, 0, 0); // Keep the save observable on filesystems with coarse timestamps.
  const watch = createFileWatch(root);
  const changes = () => [...watch.changes()].map((path) => path.slice(root.length)).sort();
  watch.changes();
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
    export default {style:"app/theme.css", inlineStyles: false, pages: ["/", "/about"].map(path => ({
      path, meta: { title: id }, body: <main>{data}</main>
    }))}`,
  );
  using server = dev(root, 0);
  const get = (path: string) => fetch(new URL(path, server.url));
  const html = async (path = "/") => (await get(path)).text();
  const css = (body: string) => body.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1];
  const [home, about] = await Promise.all([html(), html("/about")]);
  expect(about.replace("/about.md", "/index.md")).toBe(home);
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
  const key = toNative(root); // import.meta.dir of its site
  Reflect.set(globalThis, key, gates);
  try {
    await write("data.txt", "Draft");
    await write(
      "site.tsx",
      `const gates = globalThis[import.meta.dir];
      gates.graphs.push(Bun.ModuleGraph.current);
      const value = await Bun.file(import.meta.dir + "/data.txt").text();
      gates.building.resolve();
      await gates.resume.promise;
      export default { visitor: null, pages: [{ path: "/", meta: { title: "Test" }, body: value, async render({ request: req }) {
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
      gates.graphs[2].run(() => {});
    } finally {
      gates.resume.resolve();
      gates.finish.resolve();
      await server.stop(true);
    }
    expect(() => gates.graphs[2].run(() => {})).toThrow();
  } finally {
    Reflect.deleteProperty(globalThis, key);
  }
});

test("dev recovers from a malformed site on first use and keeps existing assets available across errors", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  await write("site.tsx", "export default {");
  using server = dev(root, 0);
  expect((await fetch(server.url)).status).toBe(500);
  await write("app.css", "body { color: red }");
  const source =
    'export default { style: "app.css", inlineStyles: false, ' +
    'pages: [{path:"/", meta: { title: "Home" }, body:"Ready"}] }';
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

test("a file that a page names per request is not published, and its answer stays private", async () => {
  await write(
    "site.tsx",
    `export default { visitor: null, pages: [{ path: "/", meta: { title: "Test" }, body: "Fallback", render({ request }) {
      const src = new URL(request.url).searchParams.get("picture");
      return src ? <img alt="" src={src} srcset={src + " 2x"}/> : "Personal";
    }}] }`,
  );
  await publish(root);
  using production = await start(root, 0);
  using development = dev(root, 0);
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await Bun.write(root + "/private.png", Bun.file(import.meta.dir + "/fixture.png"));
  for (const server of [development, production]) {
    for (const [path, text] of [
      ["/", "Personal"],
      ["/?picture=./private.png", 'src="./private.png"'],
    ] as const) {
      const answer = await fetch(new URL(path, server.url));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toContain("private");
      expect(await answer.text()).toContain(text);
    }
    const address = `/_bloodjet/private-${hash(await Bun.file(root + "/private.png").bytes())}.png`;
    expect((await fetch(new URL(address, server.url))).status).toBe(404);
  }
  expect(warn.mock.lastCall?.[0]).toContain("./private.png");
});

test("every build says that an address doesn't work, also when it broke before", async () => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  const told = () => warn.mock.calls.flat().filter((line) => String(line).includes("./gone.png")).length;
  const page = (body: string) =>
    write(
      "site.tsx",
      `const gone = ["./gone.png"]; export default { pages: [{ path: "/", body: <main>${body}</main> }] }`,
    );
  await page('<img alt="" src={gone[0]}/>');
  await publish(root);
  await publish(root);
  expect(told()).toBe(2);

  using server = dev(root, 0);
  const show = async (text: string) => {
    for (let i = 0; i < 100 && !(await (await fetch(server.url)).text()).includes(text); i++) await Bun.sleep(30);
  };
  await show("./gone.png");
  expect(told()).toBe(3);
  await page("Fixed");
  await show("Fixed");
  expect(told()).toBe(3);
  await page('<img alt="" src={gone[0]}/>');
  await show("./gone.png");
  expect(told()).toBe(4);
});

test("liveReload patches body/title in-place without reload and falls back when head, islands, or errors change", async () => {
  const VOID = new Set(["meta", "link", "br", "hr", "img", "input"]);

  class MiniNode {
    parent: MiniElement | null = null;
    constructor(public text = "") {}
    get textContent(): string {
      return this.text;
    }
    set textContent(v: string) {
      this.text = v;
    }
    cloneNode(): MiniNode {
      return new MiniNode(this.text);
    }
    remove() {
      if (!this.parent) return;
      const idx = this.parent.childNodes.indexOf(this);
      if (idx !== -1) this.parent.childNodes.splice(idx, 1);
      this.parent = null;
    }
    get outerHTML(): string {
      return this.text;
    }
  }

  class MiniElement extends MiniNode {
    tagName: string;
    attrs = new Map<string, string>();
    childNodes: MiniNode[] = [];
    ownerDocument = {};
    style = { cssText: "" };
    role = "";
    onload: (() => void) | null = null;

    constructor(tag: string) {
      super("");
      this.tagName = tag.toLowerCase();
    }
    get id() {
      return this.attrs.get("id") ?? "";
    }
    set id(v: string) {
      this.attrs.set("id", v);
    }
    get href() {
      return this.attrs.get("href") ?? "";
    }
    set href(v: string) {
      this.attrs.set("href", v);
    }
    get attributes() {
      return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    get dataset(): Record<string, string | undefined> {
      const out: Record<string, string | undefined> = {};
      for (const [k, v] of this.attrs) {
        if (!k.startsWith("data-")) continue;
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        out[camel] = v;
      }
      return out;
    }
    hasAttribute(name: string) {
      return this.attrs.has(name);
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
    }
    append(...nodes: MiniNode[]) {
      for (const n of nodes) {
        n.remove();
        n.parent = this;
        this.childNodes.push(n);
      }
    }
    prepend(...nodes: MiniNode[]) {
      for (const n of [...nodes].reverse()) {
        n.remove();
        n.parent = this;
        this.childNodes.unshift(n);
      }
    }
    after(node: MiniNode) {
      if (!this.parent) return;
      node.remove();
      node.parent = this.parent;
      const idx = this.parent.childNodes.indexOf(this);
      this.parent.childNodes.splice(idx + 1, 0, node);
    }
    replaceChildren(...nodes: MiniNode[]) {
      for (const old of this.childNodes) old.parent = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    override get textContent(): string {
      return this.childNodes.map((n) => n.textContent).join("");
    }
    override set textContent(v: string) {
      this.replaceChildren(...(v ? [new MiniNode(v)] : []));
    }
    override cloneNode(deep = false): MiniElement {
      const copy = new MiniElement(this.tagName);
      for (const [k, v] of this.attrs) copy.attrs.set(k, v);
      if (deep) {
        for (const c of this.childNodes) {
          const cloned = c instanceof MiniElement ? c.cloneNode(true) : c.cloneNode();
          cloned.parent = copy;
          copy.childNodes.push(cloned);
        }
      }
      return copy;
    }
    override get outerHTML(): string {
      const attrs = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join("");
      if (VOID.has(this.tagName)) return `<${this.tagName}${attrs}>`;
      return `<${this.tagName}${attrs}>${this.childNodes.map((c) => c.outerHTML).join("")}</${this.tagName}>`;
    }
    matches(selector: string): boolean {
      return selector.split(",").some((part) => {
        const s = part.trim();
        if (s === "head" || s === "body" || s === "title" || s === "pre" || s === "script" || s === "noscript")
          return this.tagName === s;
        if (s === "[data-island]") return this.hasAttribute("data-island");
        if (s === 'link[rel="stylesheet"][href^="/_bloodjet/"]')
          return (
            this.tagName === "link" &&
            this.getAttribute("rel") === "stylesheet" &&
            (this.getAttribute("href") ?? "").startsWith("/_bloodjet/")
          );
        if (s === 'link[rel="stylesheet"][href^="/"]:not([href^="/_bloodjet/"])') {
          const href = this.getAttribute("href") ?? "";
          return (
            this.tagName === "link" &&
            this.getAttribute("rel") === "stylesheet" &&
            href.startsWith("/") &&
            !href.startsWith("/_bloodjet/")
          );
        }
        if (s === 'script[type="module"][src^="/_bloodjet/"]:not([src$="/dev.js"])') {
          const src = this.getAttribute("src") ?? "";
          return (
            this.tagName === "script" &&
            this.getAttribute("type") === "module" &&
            src.startsWith("/_bloodjet/") &&
            !src.endsWith("/dev.js")
          );
        }
        if (s === '[src^="/_bloodjet/"][type="module"]')
          return (this.getAttribute("src") ?? "").startsWith("/_bloodjet/") && this.getAttribute("type") === "module";
        if (s === 'link[rel="modulepreload"]')
          return this.tagName === "link" && this.getAttribute("rel") === "modulepreload";
        return false;
      });
    }
    querySelectorAll(selector: string): MiniElement[] {
      const out: MiniElement[] = [];
      const walk = (el: MiniElement) => {
        for (const child of el.childNodes) {
          if (child instanceof MiniElement) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector: string): MiniElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  function parseHtml(html: string): MiniElement {
    const cleaned = html.replace(/<!doctype[^>]*>/i, "");
    const root = new MiniElement("root");
    const stack: MiniElement[] = [root];
    const tokenRe = /<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>|([^<]+)/g;
    const attrRe = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(cleaned))) {
      const top = stack[stack.length - 1];
      if (m[1]) {
        const close = m[1].toLowerCase();
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === close) {
            stack.length = i;
            break;
          }
        }
      } else if (m[2]) {
        const el = new MiniElement(m[2]);
        const attrStr = m[3];
        attrRe.lastIndex = 0;
        let a: RegExpExecArray | null;
        while ((a = attrRe.exec(attrStr))) {
          el.setAttribute(a[1], a[2] ?? a[3] ?? a[4] ?? "");
        }
        top.append(el);
        if (!m[4] && !VOID.has(el.tagName)) stack.push(el);
      } else if (m[5]) {
        top.append(new MiniNode(m[5]));
      }
    }
    return root.querySelector("html") ?? root;
  }

  function runHarness(initialHtml: string, initialBuild: string, fetchHtml: () => string) {
    const docEl = parseHtml(initialHtml);
    let reloads = 0;
    let onMessage: ((event: { data: string }) => void) | undefined;
    const doc = {
      documentElement: docEl,
      get body() {
        return docEl.querySelector("body")!;
      },
      get title() {
        return docEl.querySelector("title")?.textContent ?? "";
      },
      set title(v: string) {
        const t = docEl.querySelector("title");
        if (t) t.textContent = v;
      },
      getElementById(id: string) {
        const walk = (el: MiniElement): MiniElement | null => {
          for (const c of el.childNodes) {
            if (c instanceof MiniElement) {
              if (c.id === id) return c;
              const found = walk(c);
              if (found) return found;
            }
          }
          return null;
        };
        return walk(docEl);
      },
      createElement(tag: string) {
        return new MiniElement(tag);
      },
      querySelector(sel: string) {
        return docEl.querySelector(sel);
      },
      importNode(node: MiniNode, deep: boolean) {
        return node instanceof MiniElement ? node.cloneNode(deep) : node.cloneNode();
      },
    };

    const FakeWebSocket = class {
      set onmessage(fn: (e: { data: string }) => void) {
        onMessage = fn;
      }
      onclose: (() => void) | null = null;
      constructor(_url: URL) {}
    };
    const FakeDOMParser = class {
      parseFromString(html: string) {
        return { documentElement: parseHtml(html) };
      }
    };
    const fakeLocation = {
      href: "http://127.0.0.1:4381/",
      reload() {
        reloads++;
      },
    };
    const fakePerformance = {
      getEntriesByType: () => [{ serverTiming: [{ name: "bloodjet", description: initialBuild }] }],
    };
    const fakeFetch = async () => new Response(fetchHtml(), { headers: { "X-Bloodjet-Page": "1" } });

    const run = new Function(
      "document",
      "location",
      "performance",
      "DOMParser",
      "WebSocket",
      "fetch",
      `(${liveReload})(() => location.reload());`,
    );
    run(doc, fakeLocation, fakePerformance, FakeDOMParser, FakeWebSocket, fakeFetch);
    return {
      doc,
      get reloads() {
        return reloads;
      },
      async notify(payload: { id?: string; pub?: number; error?: string }) {
        onMessage?.({ data: JSON.stringify(payload) });
        await Bun.sleep(10);
      },
    };
  }

  // 1. Fast in-place DOM patch across multiple body + title + body-attribute edits (0 full reloads).
  let currentHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>V1</title><link rel="stylesheet" href="/_bloodjet/a.css"><script type="module" src="/_bloodjet/dev.js"></script></head><body data-theme="light"><main><h1>Before</h1></main></body></html>';
  const fast = runHarness(currentHtml, "b1", () => currentHtml);
  await fast.notify({ id: "b1", pub: 0 });
  currentHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>V2</title><link rel="stylesheet" href="/_bloodjet/a.css"><script type="module" src="/_bloodjet/dev.js"></script></head><body data-theme="dark" class="updated"><main><h1>After</h1><p>Patched</p></main></body></html>';
  await fast.notify({ id: "b2", pub: 0 });
  expect(fast.reloads).toBe(0);
  expect(fast.doc.title).toBe("V2");
  expect(fast.doc.body.getAttribute("data-theme")).toBe("dark");
  expect(fast.doc.body.getAttribute("class")).toBe("updated");
  expect(fast.doc.body.outerHTML).toContain("<h1>After</h1><p>Patched</p>");

  // Second consecutive edit also patches in-place and removes stale body attributes.
  currentHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>V3</title><link rel="stylesheet" href="/_bloodjet/a.css"><script type="module" src="/_bloodjet/dev.js"></script></head><body><main><h1>Third</h1></main></body></html>';
  await fast.notify({ id: "b3", pub: 0 });
  expect(fast.reloads).toBe(0);
  expect(fast.doc.title).toBe("V3");
  expect(fast.doc.body.hasAttribute("data-theme")).toBe(false);
  expect(fast.doc.body.outerHTML).toContain("<h1>Third</h1>");

  // 2. Fallback to full reload when <head> changes (e.g., new <meta> or changed stylesheet with body edit).
  currentHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="description" content="New"><title>V4</title><link rel="stylesheet" href="/_bloodjet/a.css"><script type="module" src="/_bloodjet/dev.js"></script></head><body><main><h1>Fourth</h1></main></body></html>';
  await fast.notify({ id: "b4", pub: 0 });
  expect(fast.reloads).toBe(1);

  // 3. Preserve hydrated island DOM node when only surrounding body HTML changes; reload when island props change.
  let islandHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Island</title>' +
    '<script type="module" src="/_bloodjet/dev.js"></script></head><body>' +
    `<div data-island="0" data-props='{"n":1}'><button>1</button></div><p>Old</p></body></html>`;
  const withIsland = runHarness(islandHtml, "i1", () => islandHtml);
  await withIsland.notify({ id: "i1", pub: 0 });
  const mountedIsland = withIsland.doc.body.querySelector("[data-island]");
  islandHtml = islandHtml.replace("<p>Old</p>", "<p>New</p>");
  await withIsland.notify({ id: "i2", pub: 0 });
  expect(withIsland.reloads).toBe(0);
  expect(withIsland.doc.body.querySelector("[data-island]")).toBe(mountedIsland);
  expect(withIsland.doc.body.outerHTML).toContain("<p>New</p>");
  islandHtml = islandHtml.replace("data-props='{\"n\":1}'", "data-props='{\"n\":2}'");
  await withIsland.notify({ id: "i3", pub: 0 });
  expect(withIsland.reloads).toBe(1);

  // 4. Fallback to full reload when recovering from a development error page.
  const errHtml =
    '<!doctype html><html data-bloodjet-error="e1"><head><title>Error</title></head><body><pre role="alert">Boom</pre></body></html>';
  const recovered = runHarness(errHtml, "e1", () => currentHtml);
  await recovered.notify({ id: "e2", pub: 0 });
  expect(recovered.reloads).toBe(1);
});

test("dev logs a one-line rebuild summary with changed file and duration when logBuilds is enabled", async () => {
  await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "One" }, body: "v1" }] };');
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    using server = dev(root, 0, { logBuilds: true });
    expect(await (await fetch(server.url)).text()).toContain("v1");
    expect(lines).toHaveLength(0);
    await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Two" }, body: "v2" }] };');
    expect(await (await fetch(server.url)).text()).toContain("v2");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^  rebuilt in \d+ ms  \(site\.tsx\)$/);
  } finally {
    console.log = origLog;
  }
});

test("dev liveReload initializes from parsed DOM without an only-if-cached fetch", () => {
  let fetchCalls = 0;
  let sockets = 0;
  const fakeDoc = {
    documentElement: {
      dataset: {},
      cloneNode: () => ({ removeAttribute() {} }),
    },
  };
  const fakePerf = {
    getEntriesByType: () => [{ serverTiming: [{ name: "bloodjet", description: "b1" }] }],
  };
  const fakeWs = class {
    onmessage: unknown = null;
    onclose: unknown = null;
    constructor() {
      sockets++;
    }
  };
  const fakeFetch = async () => {
    fetchCalls++;
    return new Response("<html></html>");
  };
  new Function(
    "document",
    "location",
    "performance",
    "DOMParser",
    "WebSocket",
    "fetch",
    `(${liveReload})(() => location.reload());`,
  )(
    fakeDoc,
    { href: "http://127.0.0.1:4381/live/", reload() {} },
    fakePerf,
    class {
      parseFromString() {
        return { documentElement: fakeDoc.documentElement };
      }
    },
    fakeWs,
    fakeFetch,
  );
  expect(sockets).toBe(1);
  expect(fetchCalls).toBe(0);
});

test("dev counts one save once, however many events it brings and whichever scan sees them", async () => {
  await write("app.ts", "before");
  const file = root + "/app.ts";
  const watch = createFileWatch(root);
  watch.changes();
  writeFileSync(file, "second");
  watch.hint(file);
  expect([...watch.changes()]).toEqual([file]);
  watch.hint(file);
  expect(watch.sweep()).toBe(false);
  expect(watch.changes().size).toBe(0);

  writeFileSync(file, "third!");
  watch.hint(file);
  expect(watch.sweep()).toBe(true);
  expect([...watch.changes()]).toEqual([file]);
  watch.hint(root + "/new.ts");
  expect(watch.sweep()).toBe(true);
});

test("dev watcher follows linked folders and ignores links that loop", () => {
  const base = mkdtempSync(join(tmpdir(), "bj-watch-"));
  const root = join(base, "site");
  try {
    for (const dir of ["site/a", "site/b", "shared"]) mkdirSync(join(base, dir), { recursive: true });
    writeFileSync(join(base, "shared/lib.ts"), "1");
    linkDirSync(join(base, "shared"), join(root, "shared"));
    linkDirSync(root, join(root, "a/up"));
    linkDirSync(join(root, "a"), join(root, "b/to-a"));
    linkDirSync(join(root, "b"), join(root, "a/to-b"));

    const watch = createFileWatch(root);
    expect(watch.changes().size).toBeLessThan(20);
    expect(watch.changes().size).toBe(0);
    writeFileSync(join(base, "shared/lib.ts"), "22");
    expect([...watch.changes()].map((path) => path.replaceAll("\\", "/").slice(root.length))).toEqual([
      "/shared/lib.ts",
    ]);
  } finally {
    rmSafeSync(base);
  }
});

test.skipIf(process.platform !== "linux")("dev knows which files the system won't report edits of", () => {
  const root = mkdtempSync(join(tmpdir(), "bj-watch-"));
  try {
    writeFileSync(join(root, "local.ts"), "1");
    const watch = createFileWatch(root);
    watch.changes();
    expect(watch.hasSilentFiles).toBe(false);
    // Like a folder mounted from the host of a container, /proc is a file system of its own inside a normal one.
    watch.watch(["/proc/version"]);
    expect(watch.hasSilentFiles).toBe(true);
  } finally {
    rmSafeSync(root);
  }
});

test("dev says once that a component writes to its props, and says nothing of one that does not", async () => {
  await write(
    "site.tsx",
    `const Greets = (props) => { props.name = "Ann"; return <b>{props.name}</b>; };
    const Sorts = async ({ children }) => { await 0; children.reverse(); return <ul>{children}</ul>; };
    const Reads = ({ name, children }) => <i title={name}>{[...children].reverse()}</i>;
    const body = <main><Greets /><Greets name="Bob" /><Sorts><li>1</li><li>2</li></Sorts><Reads name="Cy">a<b>b</b></Reads></main>;
    export default { visitor: null, pages: [{ path: "/", meta: { title: "Home" }, render: () => body }] };`,
  );
  const lines: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((line) => void lines.push(String(line)));
  try {
    using server = dev(root, 0);
    for (const _visit of [1, 2]) {
      expect(await (await fetch(server.url)).text()).toContain("<ul><li>2</li><li>1</li></ul>");
    }
  } finally {
    warn.mockRestore();
  }
  const told = lines
    .filter((line) => line.includes("changes its prop"))
    .map((line) => line.slice(0, line.indexOf(".")));
  expect(told).toEqual([
    '[bloodjet] <Greets> changes its prop "name"',
    '[bloodjet] <Sorts> changes its prop "children"',
  ]);
});
