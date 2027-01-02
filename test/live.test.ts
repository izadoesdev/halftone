import { resolve } from "node:path";
import { rmSafe, scanFiles } from "./_platform";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { freePort, readLateParts } from "./security/helpers";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = resolve(import.meta.dir, ".site-" + Bun.randomUUIDv7());
});
afterEach(() => rmSafe(root));

type Get = (path: string, init?: RequestInit) => Promise<Response>;
async function onBothServers(check: (get: Get) => Promise<void>) {
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    await check((path, init) => fetch(new URL(path, server.url), { redirect: "manual", ...init }));
  }
}

test("dynamic pages read params, set their own metadata and never shadow a fixed page", async () => {
  await write(
    "site.tsx",
    `import { notFound } from "bloodjet";
    export default { origin: "https://example.org", layout: ({path, children}) => <main data-path={path}>{children}</main>, visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: "Home" },
      { path: "/shows/new/", meta: { title: "New" }, body: "Add a show" },
      { path: "/shows/[city]/", meta: { title: "Show" }, body: null, render({ request, params }) {
        if (params.city === "nowhere") return notFound;
        return { meta: { title: params.city + " & co", description: "In " + params.city }, status: 203,
          headers: [["X-City", "yes"], ["Vary", "Cookie"], ["Set-Cookie", "a=1"], ["Set-Cookie", "b=2"]], body: <h1>{params.city}</h1> };
      }},
      { path: "/[team]/new/", meta: { title: "Team" }, body: null, render: ({ request, params }) => params.team },
      { path: "/404", meta: { title: "Missing" }, body: "Nothing here" },
    ]}`,
  );
  await onBothServers(async (get) => {
    const oslo = await get("/shows/S%C3%A3o%20Paulo%3Cb%3E/");
    expect(oslo.status).toBe(203);
    expect(oslo.headers.get("x-city")).toBe("yes");
    expect(oslo.headers.get("x-content-type-options")).toBe("nosniff");
    expect(oslo.headers.get("vary")).toBe("Accept-Encoding, Cookie, Accept");
    expect(oslo.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect((await get("/shows/Oslo", { method: "POST" })).status).toBe(308);
    const html = await oslo.text();
    expect(html).toContain("<title>São Paulo&lt;b&gt; &amp; co</title>");
    expect(html).toContain("<h1>São Paulo&lt;b></h1>");
    expect(html).toContain('content="In São Paulo');
    expect(html).toContain('href="https://example.org/shows/S%C3%A3o%20Paulo%3Cb%3E/"');
    expect(await (await get("/shows/new/")).text()).toContain("Add a show");
    expect(await (await get("/crew/new/")).text()).toContain("crew");
    const moved = await get("/shows/Oslo?day=1");
    expect(moved.status).toBe(308);
    expect(moved.headers.get("location")).toBe("/shows/Oslo/?day=1");
    for (const path of ["/shows/nowhere/", "/shows/a/b/"]) {
      const missing = await get(path, { headers: { Accept: "text/html" } });
      expect(missing.status).toBe(404);
      expect(await missing.text()).toContain("Nothing here");
    }
    // Path admission: double slashes and malformed % return bare 400
    for (const bad of ["/shows//", "/shows/%E0%A4%A/"]) {
      const res = await get(bad, { headers: { Accept: "text/html" } });
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    }
    expect(await (await get("/sitemap.xml")).text()).not.toContain("city");
  });
  const files = scanFiles("dist/**", { cwd: root });
  expect(files).toContain("dist/shows/new/index.html");
  expect(files.filter((file) => file.includes("city"))).toEqual([]);
});

test("forms work without JavaScript, keep errors on the page and reject other sites", async () => {
  await write(
    "site.tsx",
    `import { redirect } from "bloodjet";
    export default { visitor: null, pages: [{ path: "/", meta: { title: "Guests" }, body: null,
      render: ({ request, cookies, result }) => <p>{result?.error ?? "Hello " + (cookies.get("name") ?? "stranger")}</p>,
      async action(request, { cookies }) {
        const name = (await request.formData()).get("name");
        if (name === "away") return redirect("/elsewhere/");
        if (!name) return { error: "Enter a name" };
        cookies.set("name", name);
      }
    }, { path: "/static/", meta: { title: "Static" }, body: "Static" }]}`,
  );
  await onBothServers(async (get) => {
    const post = (name: string, headers: HeadersInit = {}) =>
      get("/?from=form", { method: "POST", body: new URLSearchParams({ name }), headers });
    const saved = await post("Ada", { "Sec-Fetch-Site": "same-origin" });
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/?from=form");
    const cookie = saved.headers.get("set-cookie")!;
    expect(cookie).toContain("name=Ada");
    expect(await (await get("/", { headers: { Cookie: cookie.split(";")[0] } })).text()).toContain("Hello Ada");
    expect(await (await get("/")).text()).toContain("Hello stranger");
    const invalid = await post("");
    expect(await invalid.text()).toContain("Enter a name");
    expect(invalid.headers.get("set-cookie")).toBeNull();
    expect((await post("away")).headers.get("location")).toBe("/elsewhere/");
    for (const headers of [
      { "Sec-Fetch-Site": "cross-site" } as HeadersInit,
      { "Sec-Fetch-Site": "same-site" },
      { Origin: "https://evil.example" },
      { Origin: "null" },
    ])
      expect((await post("Eve", headers)).status).toBe(403);
    expect((await get("/static/", { method: "POST" })).status).toBe(405);
  });
});

test("shared pages hide the visitor, refresh in the background and survive a failed refresh", async () => {
  const state = { renders: 0, fail: false, status: 200, headers: "" };
  Reflect.set(globalThis, root, state);
  using log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await write(
      "site.tsx",
      `const state = globalThis[import.meta.dir];
      export default { visitor: null, pages: [{ path: "/", meta: { title: "News" }, body: null, revalidate: 0.15, cacheQuery: ["q"], async render(context) {
        const count = ++state.renders;
        try { state.headers += context.request.headers.get("cookie") ?? ""; } catch {}
        await Bun.sleep(5);
        if (state.fail) throw Error("Feed is down");
        return { status: state.status, body: "Render " + count + ("q" in context.searchParams ? "?q" : "") + (context.result ?? "") };
      }, action: async request => (await request.text()) || undefined },
      { path: "/private/", meta: { title: "" }, body: null, revalidate: 1, render: ({ request, cookies }) => cookies.get("a") },
      { path: "/cookie-hdr/", meta: { title: "" }, body: null, revalidate: 1, render: () => ({ headers: { "Set-Cookie": "leak=1" }, body: "bad" }) }]}`,
    );
    await publish(root);
    using server = await start(root, 0);
    const get = (path = "/", init?: RequestInit) => fetch(new URL(path, server.url), init);
    const text = async (path?: string) => (await get(path)).text();
    const all = await Promise.all(Array.from({ length: 5 }, () => get("/", { headers: { Cookie: "session=secret" } })));
    for (const res of all) expect(await res.text()).toContain("Render 1");
    expect(state.headers).toBe("");
    const etag = all[0].headers.get("etag")!;
    expect((await get("/", { headers: { "If-None-Match": etag } })).status).toBe(304);
    expect(await text("/?q")).toContain("Render 2?q");
    await Bun.sleep(200);
    expect(await text()).toContain("Render 1");
    await Bun.sleep(40);
    expect(await text()).toContain("Render 3");
    state.fail = true;
    await Bun.sleep(200);
    expect(await text()).toContain("Render 3");
    await Bun.sleep(40);
    expect(await text()).toContain("Render 3");
    expect(log).toHaveBeenCalledTimes(1);
    state.fail = false;
    expect((await get("/", { method: "POST", redirect: "manual" })).status).toBe(303);
    const reply = await get("/", {
      method: "POST",
      body: "Thanks",
      headers: { Cookie: "session=secret", "Sec-Fetch-Site": "same-origin" },
    });
    expect(await reply.text()).toContain("Thanks");
    expect(state.headers).toBe("");
    const latest = state.renders + 1;
    expect(await text()).toContain("Render " + latest);
    state.status = 503;
    await get("/", { method: "POST", redirect: "manual" });
    expect((await get()).status).toBe(503);
    state.status = 200;
    expect((await get()).status).toBe(200);
    expect((await get("/private/")).status).toBe(500);
    expect((await get("/cookie-hdr/")).status).toBe(500);
  } finally {
    Reflect.deleteProperty(globalThis, root);
  }
});

test("endpoints accept every method, read params and pick up edits in dev", async () => {
  await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }] }');
  const source = `export const GET = (request, { params }) => Response.json({ id: params.id, version: 1 });
    export async function PUT(request, { params, cookies }) {
      cookies.set("seen", params.id);
      return new Response(await request.text(), { status: 201 });
    }`;
  await write("api/items/[id].ts", source);
  await onBothServers(async (get) => {
    expect(await (await get("/api/items/hello%20world")).json()).toEqual({ id: "hello world", version: 1 });
    // Path admission: encoded slash %2F is rejected with bare 400
    expect((await get("/api/items/a%2Fb")).status).toBe(400);
    const saved = await get("/api/items/7", { method: "PUT", body: "Saved" });
    expect(saved.status).toBe(201);
    expect(await saved.text()).toBe("Saved");
    expect(saved.headers.get("set-cookie")).toContain("seen=7");
    const denied = await get("/api/items/7", { method: "DELETE" });
    expect(denied.status).toBe(405);
    expect(denied.headers.get("allow")).toBe("GET, PUT, HEAD");
    expect((await get("/api/items/7", { method: "HEAD" })).status).toBe(200);
  });
  using server = dev(root, 0);
  const version = async () => (await (await fetch(new URL("/api/items/1", server.url))).json()).version;
  expect(await version()).toBe(1);
  await write("api/items/[id].ts", source.replace("version: 1", "version: 2"));
  expect(await version()).toBe(2);
});

test("rejects routes that could never work before replacing the published site", async () => {
  const page = (extra: string) =>
    write(
      "site.tsx",
      `export default { pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }, { meta: { title: "" }, body: null, ${extra} }] }`,
    );
  for (const extra of [
    'path: "/[a]/[a]/", render: () => ""',
    'path: "/[a]/"',
    'path: "/x/", action() {}',
    'path: "/x/", revalidate: 5',
    'path: "/x/", revalidate: 0, render: () => ""',
  ]) {
    await page(extra);
    await expect(publish(root)).rejects.toThrow(/route|needs render/);
  }
  await page('path: "/[a]/", render: () => "" }, { path: "/[b]/", meta: { title: "" }, body: null, render: () => ""');
  await expect(publish(root)).rejects.toThrow("same addresses");
});

test("navigation hints ship no executable script", async () => {
  await write(
    "site.tsx",
    `export default { prefetch: true, viewTransitions: true, limits: { js: 0 },
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }] }`,
  );
  await publish(root);
  const html = await Bun.file(root + "/dist/index.html").text();
  const rules = JSON.parse(html.match(/<script type="speculationrules">(.+?)<\/script>/)![1]);
  expect(rules.prefetch[0].eagerness).toBe("moderate");
  expect(html).toContain("@view-transition");
  expect(html).not.toContain("dev.js");
});

test("open tabs hear about a broken build once, then the fix, and strangers hear nothing", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  const source = `export default { visitor: null, pages: [{ path: "/", meta: { title: "Home" }, body: "Ready" },
    { path: "/live/", meta: { title: "Live" }, body: null, render: () => "Now" }] }`;
  await write("site.tsx", source);
  const server = dev(root, 0);
  try {
    for (const path of ["/", "/live/"]) {
      const res = await fetch(new URL(path, server.url));
      expect(await res.text()).toContain('src="/_bloodjet/dev.js"');
    }
    const url = new URL("/_bloodjet/dev.js", server.url);
    const open = (origin: string) => {
      const socket = new WebSocket(url.href.replace("http", "ws"), { headers: { Origin: origin } } as never);
      const messages: { id?: string; error?: { text: string } }[] = [];
      socket.onmessage = ({ data }) => messages.push(JSON.parse(data));
      return { socket, messages };
    };
    const until = async (ready: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 100; i++) {
        if (await ready()) return;
        await Bun.sleep(30);
      }
      throw new Error(`Tab only received ${JSON.stringify(messages)}`);
    };
    const servesLatest = async () => {
      const timing = (await fetch(server.url)).headers.get("server-timing");
      return timing === `bloodjet;desc="${messages.at(-1)?.id}"`;
    };
    const errors = () => messages.filter((message) => message.error);
    const stranger = open("https://evil.example");
    const { socket, messages } = open(url.origin);
    // macOS can report the save from before the server started, which rebuilds once more.
    await until(servesLatest);
    await Bun.sleep(300);
    await until(servesLatest);
    const first = messages.at(-1)!.id;
    await write("site.tsx", "export default {");
    await until(() => errors().length > 0);
    expect(errors()[0].error!.text).toContain("site.tsx");
    await Bun.sleep(700);
    expect(errors()).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(1);
    await write("site.tsx", source.replace("Ready", "Fixed"));
    await until(servesLatest);
    expect(messages.at(-1)!.id).not.toBe(first);
    expect(stranger.messages).toEqual([]);
    socket.close();
  } finally {
    await server.stop(true);
  }
});

test("a page rendered per request sends the props of an enhance() element once, as a static page does", async () => {
  await write("tag.ts", "export default (el, { id }) => { el.title = id }");
  await write(
    "site.tsx",
    `import { enhance } from "bloodjet";
    const Tag = enhance(import.meta, () => <b>tag</b>, "./tag.ts");
    export default { visitor: null, pages: [
      { path: "/", meta: { title: "Static" }, body: <Tag id="only-once"/> },
      { path: "/live/", meta: { title: "Live" }, body: <Tag id="only-once"/>, render: () => <Tag id="only-once"/> },
    ]}`,
  );
  await onBothServers(async (get) => {
    for (const path of ["/", "/live/"])
      expect([path, (await (await get(path)).text()).split("only-once").length - 1]).toEqual([path, 1]);
  });
});

test("a slow part streams after the page, brings its islands and waits its turn when nested", async () => {
  await write("tag.ts", "export default el => { el.title = 'ready' }");
  await write(
    "site.tsx",
    `import { createContext } from "preact";
    import { useContext } from "preact/hooks";
    import { Defer, enhance } from "bloodjet";
    const Tag = enhance(import.meta, ({ name }) => <b>{name}</b>, "./tag.ts");
    const Theme = createContext("light");
    const Themed = () => <i>{useContext(Theme)}</i>;
    const slow = ({ searchParams } = {}) => <Theme.Provider value="dark"><h1>Shell</h1>
      <Defer fallback={<p>Loading</p>}>{async () => {
        await Bun.sleep(120);
        return <><Tag name="<Slow>"/><Themed/><Defer fallback="Inner">{async () => <em>Nested</em>}</Defer></>;
      }}</Defer>
      <Defer fallback="Wait" error={<p>Sorry</p>}>{async () => {
        if (Object.keys(searchParams ?? {}).length) throw Error("Down");
        return "Fine";
      }}</Defer></Theme.Provider>;
    export default { visitor: null, pages: [
      { path: "/", meta: { title: "Static" }, body: slow() },
      { path: "/live/", meta: { title: "Live" }, body: <Tag name=""/>, render: slow },
      { path: "/shared/", meta: { title: "Shared" }, body: <Tag name=""/>, revalidate: 60, render: slow },
    ]}`,
  );
  using log = spyOn(console, "error").mockImplementation(() => {});
  await onBothServers(async (get) => {
    for (const path of ["/", "/shared/"]) {
      const whole = await (await get(path)).text();
      expect(whole).toContain("&lt;Slow>");
      expect(whole).toContain("<i>dark</i>");
      expect(whole).toContain("<em>Nested</em>");
      expect(whole).toContain("Fine");
      expect(whole).not.toMatch(/Loading|Inner|data-bj-late|<template data-defer/);
    }
    for (const encoding of ["identity", "gzip"]) {
      const res = await get("/live/?fail", { headers: { "Accept-Encoding": encoding } });
      expect(res.headers.get("content-encoding")).toBe(encoding === "gzip" ? "gzip" : null);
      const parts: string[] = [];
      const times: number[] = [];
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        parts.push(chunk);
        times.push(performance.now());
      }
      expect(times.at(-1)! - times[0]).toBeGreaterThan(80);
      expect(parts[0]).toContain("Shell");
      expect(parts[0]).toContain("Loading");
      expect(parts[0]).toMatch(/<script type="module" async fetchpriority="low" src="[^"]+"><\/script>/);
      const html = readLateParts(parts.join(""));
      expect(html.indexOf("<p>Sorry</p>")).toBeLessThan(html.indexOf("&lt;Slow>"));
      expect(html.indexOf("&lt;Slow>")).toBeLessThan(html.indexOf("Nested"));
      expect(html).toContain("<i>dark</i>");
      expect(html).not.toContain("Down");
      expect(html.endsWith("</body></html>")).toBe(true);
    }
    const rawGz = await get("/live/?fail", {
      headers: { "Accept-Encoding": "gzip" },
      decompress: false,
    } as RequestInit);
    expect(rawGz.headers.get("content-encoding")).toBe("gzip");
    expect(new TextDecoder().decode(Bun.gunzipSync(await rawGz.bytes()))).toContain("</body></html>");
    expect((await get("/live/", { method: "HEAD" })).status).toBe(200);
  });
  expect(log).toHaveBeenCalled();
});

for (const navigation of [false, true])
  test(`who gets no island gets the same page before and after somebody who does, navigation: ${navigation}`, async () => {
    await write("counter.tsx", '"use client"; export default function Counter() { return <button>Count</button>; }');
    await write(
      "site.tsx",
      `import Counter from "./counter";
      const body = ({ request }) => <main><h1>1 &lt; 2 🙂</h1>{request.headers.get("x-member") && <Counter />}<p>End</p></main>;
      export default { visitor: null, navigation: ${navigation}, origin: "https://example.org", bodyAttrs: { class: "site" }, pages: [
        { path: "/", meta: { title: "Home" }, body: <main /> },
        { path: "/plain/", meta: { title: "Plain & simple" }, render: body },
        { path: "/own/", meta: { title: "Own" }, render: (context) => ({ meta: { title: "Mine" }, bodyAttrs: { id: "mine" }, body: body(context) }) },
        { path: "/of/[name]/", meta: { title: "Of" }, render: body },
      ] };`,
    );
    await onBothServers(async (get) => {
      for (const path of ["/plain/", "/own/", "/of/ada/"]) {
        const visit = async (init?: RequestInit) => {
          const answer = await get(path, init);
          const headers = Object.fromEntries(answer.headers);
          delete headers.date;
          return { status: answer.status, headers, html: await answer.text() };
        };
        const before = await visit();
        expect((await visit({ headers: { "X-Member": "1" } })).html).toContain("<button>Count</button>");
        expect(before.html).not.toContain("Count");
        expect(await visit()).toEqual(before);
      }
    });
  });

test("dev islands get a bundle that keeps state, and production does not", async () => {
  await write(
    "part.tsx",
    'import { useState } from "preact/hooks";\nexport default function Part() {\n  const [n] = useState(1);\n  return <b>{n}</b>;\n}',
  );
  await write(
    "counter.tsx",
    '"use client"; import Part from "./part"; function Counter() { return <Part /> } export const hydrate = "load"; export default Counter;',
  );
  await write(
    "lazy.tsx",
    '"use client"; import Part from "./part"; const Lazy = () => <Part />; export const hydrate = "visible"; export default Lazy;',
  );
  await write(
    "site.tsx",
    'import C from "./counter"; import L from "./lazy"; export default { limits: { js: 21400 }, pages: [{ path: "/", meta: { title: "" }, body: <><C/><L/></> }] }',
  );
  await publish(root);
  using server = dev(root, 0);
  const scripts = async () => {
    const html = await (await fetch(server.url)).text();
    return html.match(/type="module"[^>]* src="(\/_bloodjet\/(?!dev)[^"]+)"/)![1];
  };
  const first = await scripts();
  expect(await Bun.file(root + "/dist" + first).exists()).toBe(false);
  const code = await (await fetch(new URL(first, server.url))).text();
  expect(code).toContain("$RefreshReg$(Counter, ");
  const runtime = code.match(/"(\/_bloodjet\/refresh-[^"]+)"/)![1];
  expect((await fetch(new URL(runtime, server.url))).status).toBe(200);
  const chunks = [code];
  for (const [, url] of code.matchAll(/from "(\/_bloodjet\/[^"]+)"/g))
    chunks.push(await (await fetch(new URL(url, server.url))).text());
  expect(chunks.length).toBeGreaterThan(1);
  for (const chunk of chunks) {
    if (chunk.includes("$bloodjet.modules")) expect(chunk).toContain(`import "${runtime}"`.replace(" ", ""));
  }
  await write("part.tsx", "export default function Part() { return <b>changed</b> }");
  expect(await scripts()).not.toBe(first);
});

test("useId values stay unique across shell, Defer parts and multiple island instances", async () => {
  await write(
    "field.tsx",
    `"use client";
import { useId } from "preact/hooks";
    
    function Field({ label }: { label: string }) {
      const id = useId();
      return <label for={id}>{label}<input id={id} /></label>;
    }
    export default Field;`,
  );
  await write(
    "site.tsx",
    `import { useId } from "preact/hooks";
    import { Defer } from "bloodjet";
    import Field from "./field";
    function ServerField({ name }: { name: string }) {
      const id = useId();
      return <span data-id={id}>{name}</span>;
    }
    const page = () => <>
      <ServerField name="shell" />
      <Field label="a" />
      <Field label="b" />
      <Defer fallback="...">{async () => <><ServerField name="d0" /><Field label="c" /></>}</Defer>
      <Defer fallback="...">{async () => <ServerField name="d1" />}</Defer>
    </>;
    export default { visitor: null, pages: [
      { path: "/", meta: { title: "Static" }, body: page() },
      { path: "/live/", meta: { title: "Live" }, body: <Field label="" />, render: page },
    ] };`,
  );
  await onBothServers(async (get) => {
    for (const path of ["/", "/live/"]) {
      const html = await (await get(path)).text();
      const ids = [...html.matchAll(/(?:data-id|id)="([^"]+)"/g)].map((m) => m[1]);
      expect(ids.length).toBe(6);
      expect(new Set(ids).size).toBe(6);
    }
    // Even a small streamed shell uses gzip when requested.
    const gz = await get("/live/", { headers: { "Accept-Encoding": "gzip" } });
    expect(gz.headers.get("content-encoding")).toBe("gzip");
  });
});

test("dev preserves immutable headers on HTML responses from fetch", async () => {
  await write(
    "site.tsx",
    `export default { visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: "Home" },
      { path: "/proxy/", meta: { title: "Proxy" }, body: null, render: async () => {
        const res = new Response("<h1>Upstream</h1>", { headers: { "Content-Type": "text/html" } });
        Object.defineProperty(res, "headers", { value: Object.assign(new Headers(res.headers), {
          set() { throw new TypeError("Headers are immutable"); },
        }) });
        return res;
      }},
    ] };`,
  );
  using server = dev(root, 0);
  const res = await fetch(new URL("/proxy/", server.url));
  expect(res.status).toBe(200);
  expect(res.headers.get("server-timing")).toContain("bloodjet;desc=");
  expect(await res.text()).toBe("<h1>Upstream</h1>");
});

test("dev tracks enhance client versions separately from islands so unchanged enhance controls stay mounted", async () => {
  await write("enh.ts", "export default function attach(el) { el.dataset.v = '1'; return () => {}; }");
  await write(
    "widget.tsx",
    '"use client"; import { useState } from "preact/hooks"; export default function Widget() { const [n] = useState(0); return <b>{n}</b>; };',
  );
  await write(
    "site.tsx",
    `import { enhance } from "bloodjet";
    import Widget from "./widget";
    const Enh = enhance(import.meta, () => <button>Go</button>, "./enh.ts");
    export default { pages: [{ path: "/", meta: { title: "" }, body: <><Enh /><Widget /></> }] };`,
  );
  using server = dev(root, 0);
  const entryCode = async () => {
    const html = await (await fetch(server.url)).text();
    const url = html.match(/type="module"[^>]* src="(\/_bloodjet\/(?!dev)[^"]+)"/)![1];
    return await (await fetch(new URL(url, server.url))).text();
  };
  const v1 = (await entryCode()).match(/version:\s*\[([^\]]+)\]\[0\]/)?.[1];
  expect(v1).toBeTruthy();
  await write(
    "widget.tsx",
    '"use client"; import { useState } from "preact/hooks"; export default function Widget() { const [n] = useState(0); return <b>v2:{n}</b>; };',
  );
  const v2 = (await entryCode()).match(/version:\s*\[([^\]]+)\]\[0\]/)?.[1];
  expect(v2).toBe(v1);
  await write("enh.ts", "export default function attach(el) { el.dataset.v = '2'; return () => {}; }");
  const v3 = (await entryCode()).match(/version:\s*\[([^\]]+)\]\[0\]/)?.[1];
  expect(v3).toBeTruthy();
  expect(v3).not.toBe(v2);
});

test("middleware guards live pages and endpoints, passes locals, sets cookies and keeps revalidate anonymous", async () => {
  await write(
    "api/me.ts",
    `export const GET = (req, { locals, cookies }) => {
      cookies.set("api", "1");
      return Response.json({ user: locals.user });
    };`,
  );
  await write(
    "site.tsx",
    `import { notFound, redirect } from "bloodjet";
    export default {
      async middleware(request, { cookies, locals }, next) {
        const path = new URL(request.url).pathname;
        if (path === "/hidden/") return notFound;
        const user = cookies.get("user");
        if (path.startsWith("/app/") && !user) return redirect("/login/");
        locals.user = user ?? "guest";
        cookies.set("mw", "yes");
        const res = await next();
        res.headers.set("X-Guard", "ok");
        return res;
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Static" },
        { path: "/login/", meta: { title: "Login" }, body: "Please sign in" },
        { path: "/app/", meta: { title: "App" }, body: null, render: ({ locals }) => "User:" + locals.user },
        { path: "/hidden/", meta: { title: "Hidden" }, body: null, render: () => "Secret" },
        { path: "/shared/", meta: { title: "Shared" }, body: null, revalidate: 60, render: (ctx) => { let u = "blocked"; try { u = String(ctx.locals.user); } catch {} return "Shared:" + u; } },
        { path: "/404", meta: { title: "Missing" }, body: "Custom 404" },
      ],
    };`,
  );
  await onBothServers(async (get) => {
    const denied = await get("/app/");
    expect(denied.status).toBe(303);
    expect(denied.headers.get("location")).toBe("/login/");
    const allowed = await get("/app/", { headers: { Cookie: "user=ada" } });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("x-guard")).toBe("ok");
    expect(allowed.headers.get("set-cookie")).toContain("mw=yes");
    expect(await allowed.text()).toContain("User:ada");
    const hidden = await get("/hidden/", { headers: { Accept: "text/html" } });
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toContain("Custom 404");
    const shared = await get("/shared/", { headers: { Cookie: "user=ada" } });
    expect(shared.headers.get("x-guard")).toBe("ok");
    expect(shared.headers.get("set-cookie")).toContain("mw=yes");
    expect(await shared.text()).toContain("Shared:blocked");
    const api = await get("/api/me", { headers: { Cookie: "user=ada" } });
    expect(api.headers.get("x-guard")).toBe("ok");
    expect(api.headers.getSetCookie().join(";")).toContain("mw=yes");
    expect(api.headers.getSetCookie().join(";")).toContain("api=1");
    expect(await api.json()).toEqual({ user: "ada" });
  });
});

test("pages can nest one or more layouts or opt out of the site layout", async () => {
  await write(
    "site.tsx",
    `const SiteLayout = ({ path, children }) => <div data-site={path}>{children}</div>;
    const DocsLayout = ({ children }) => <section data-docs="">{children}</section>;
    const InnerLayout = ({ children }) => <article data-inner="">{children}</article>;
    export default {
      layout: SiteLayout,
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/docs/", meta: { title: "Docs" }, layout: DocsLayout, body: "Guide" },
        { path: "/docs/deep/", meta: { title: "Deep" }, layout: [DocsLayout, InnerLayout], body: "Deep" },
        { path: "/bare/", meta: { title: "Bare" }, layout: false, body: "Bare", render: () => "Bare live" },
      ],
    };`,
  );
  await onBothServers(async (get) => {
    const docs = await (await get("/docs/")).text();
    expect(docs).toContain('<div data-site="/docs/"><section data-docs>Guide</section></div>');
    const deep = await (await get("/docs/deep/")).text();
    expect(deep).toContain(
      '<div data-site="/docs/deep/"><section data-docs><article data-inner>Deep</article></section></div>',
    );
    const bare = await (await get("/bare/")).text();
    expect(bare).toContain("<body>Bare live</body>");
    expect(bare).not.toContain("data-site");
  });
});

test("catch-all routes match multi-segment pages and endpoints with proper precedence and validation", async () => {
  await write("api/files/[...path].ts", "export const GET = (_, { params }) => Response.json(params.path);");
  await write(
    "site.tsx",
    `export default {
      origin: "https://example.org",
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/docs/intro/", meta: { title: "Intro" }, body: "Fixed intro" },
        { path: "/docs/[section]/", meta: { title: "Section" }, body: null, render: ({ params }) => "Section:" + params.section },
        { path: "/docs/[...slug]/", meta: { title: "Docs" }, body: null, render: ({ params }) => "Catch:" + params.slug },
        { path: "/404", meta: { title: "404" }, body: "Not here" },
      ],
    };`,
  );
  await onBothServers(async (get) => {
    expect(await (await get("/docs/intro/")).text()).toContain("Fixed intro");
    expect(await (await get("/docs/routing/")).text()).toContain("Section:routing");
    expect(await (await get("/docs/guides/getting%20started/")).text()).toContain("Catch:guides,getting started");
    const moved = await get("/docs/a/b?x=1");
    expect(moved.status).toBe(308);
    expect(moved.headers.get("location")).toBe("/docs/a/b/?x=1");
    // Path admission: double slashes and malformed % return bare 400
    expect((await get("/docs/a//b/")).status).toBe(400);
    expect((await get("/docs/%E0%A4%A/b/")).status).toBe(400);
    expect((await get("/docs/a/b/", { method: "POST" })).status).toBe(405);
    expect(await (await get("/api/files/a/b%20c/d.txt")).json()).toEqual(["a", "b c", "d.txt"]);
    expect(await (await get("/sitemap.xml")).text()).not.toContain("slug");
  });
  await write(
    "site.tsx",
    'export default { visitor: null, pages: [{ path: "/", meta: { title: "" }, body: "" }, { path: "/docs/[...slug]/edit/", meta: { title: "" }, body: null, render: () => "" }] }',
  );
  await expect(publish(root)).rejects.toThrow("Invalid route");
  await write(
    "site.tsx",
    'export default { visitor: null, pages: [{ path: "/", meta: { title: "" }, body: "" }, { path: "/docs/[...a]/", meta: { title: "" }, body: null, render: () => "" }, { path: "/docs/[...b]/", meta: { title: "" }, body: null, render: () => "" }] }',
  );
  await expect(publish(root)).rejects.toThrow("same addresses");
});

test("custom /500 page serves production errors without appearing in sitemap or direct routes", async () => {
  await write(
    "site.tsx",
    `export default {
      origin: "https://example.org",
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/boom/", meta: { title: "Boom" }, body: null, render() { throw new Error("kaboom"); } },
        { path: "/500", meta: { title: "Oops" }, body: <h1>Custom 500</h1> },
      ],
    };`,
  );
  await publish(root);
  const sitemap = await Bun.file(root + "/dist/sitemap.xml").text();
  expect(sitemap).not.toContain("500");
  expect(await Bun.file(root + "/dist/500.html").text()).toContain('content="noindex"');
  using log = spyOn(console, "error").mockImplementation(() => {});
  using server = await start(root, 0);
  const boom = await fetch(new URL("/boom/", server.url), { headers: { Accept: "text/html" } });
  expect(boom.status).toBe(500);
  expect(boom.headers.get("cache-control")).toBe("private, no-store");
  expect(await boom.text()).toContain("<h1>Custom 500</h1>");
  expect((await fetch(new URL("/500.html", server.url))).status).toBe(404);
  expect(log).toHaveBeenCalled();
});

test("bloodjet init scaffolds a buildable site and refuses non-empty directories", async () => {
  const { init } = await import("../src/build/init");
  const { mkdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { linkDir } = await import("./_platform");
  const target = root + "/starter";
  await init(target);
  await expect(init(target)).rejects.toThrow("non-empty");
  await mkdir(target + "/node_modules", { recursive: true });
  await linkDir(import.meta.dir + "/..", target + "/node_modules/bloodjet");
  await linkDir(import.meta.dir + "/../node_modules/preact", target + "/node_modules/preact");
  // Running the CLI from a plain folder with no ancestor tsconfig.json must also work.
  const plain = join(tmpdir(), "bloodjet-cli-" + Bun.randomUUIDv7());
  await mkdir(plain, { recursive: true });
  try {
    const cliInit = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", "init", "from-cli"], {
      cwd: plain,
    });
    expect(cliInit.exitCode).toBe(0);
    const cliBuild = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", "build", target], {
      cwd: plain,
    });
    expect(cliBuild.exitCode).toBe(0);
  } finally {
    await rmSafe(plain);
  }
  using server = await start(target, 0);
  const home = await (await fetch(server.url)).text();
  expect(home).toContain("<output>");
  expect(home).toContain('type="module"');
  expect((await fetch(new URL("/index.md", server.url))).ok).toBeTrue();
  const missing = await fetch(new URL("/missing/", server.url), { headers: { Accept: "text/html" } });
  expect(missing.status).toBe(404);
  expect(await missing.text()).not.toContain('type="module"');
}, 25_000);

test("starter passes bloodjet check after adding routes/blog/page.tsx, a form, and a computed redirect", async () => {
  const { init } = await import("../src/build/init");
  const { mkdir } = await import("node:fs/promises");
  const { linkDir } = await import("./_platform");
  const target = root + "/starter-ext";
  await init(target);
  await mkdir(target + "/node_modules", { recursive: true });
  await linkDir(import.meta.dir + "/..", target + "/node_modules/bloodjet");
  await linkDir(import.meta.dir + "/../node_modules/preact", target + "/node_modules/preact");
  await mkdir(target + "/routes/blog", { recursive: true });
  await Bun.write(
    target + "/routes/blog/page.tsx",
    `import { redirect, type Context } from "bloodjet";
import { fail, formAction, type FormResult } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";
export const meta = { title: "Blog" };
export default function Blog({ result }: Context<string, FormResult>) {
  return <main><h1>Blog</h1>{result?.ok && <p role="status">Saved</p>}<Form><input name="slug" /><button>Go</button></Form></main>;
}
export const action = formAction(
  (d) => (String(d.slug ?? "").trim() ? { slug: String(d.slug).trim() } : fail({ slug: "Required" })),
  ({ slug }) => { const dest: string = "/" + encodeURIComponent(slug) + "/"; return redirect(dest); },
);
`,
  );
  const res = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", "check", target, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(res.exitCode, res.stdout.toString() + res.stderr.toString()).toBe(0);
  const report = JSON.parse(res.stdout.toString());
  expect(report.errors).toBe(0);
  expect(report.warnings).toBe(0);
}, 25_000);

test("route precedence, fixed-route 405, middleware behind a page that throws and template literal default export", async () => {
  await write(
    "demo.tsx",
    `"use client";
import { useState } from "preact/hooks";
    
    const sample = \`
export default function Fake() {}
\`;
    export default function Demo() {
      const [n] = useState(1);
      return <pre>{sample}{n}</pre>;
    }`,
  );
  await write(
    "site.tsx",
    `"use client";
    import Demo from "./demo";
    export const Wrapped = Demo;
    export default {
      async middleware(request, _ctx, next) {
        if (new URL(request.url).pathname === "/sync-throw/") {
          const answer = await next();
          return new Response("got a " + answer.status);
        }
        return next();
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <Wrapped /> },
        { path: "/docs/intro/", meta: { title: "Intro" }, body: "Fixed" },
        { path: "/docs/[section]/[item]/", meta: { title: "Item" }, body: null, render: ({ params }) => "Param:" + params.section + "/" + params.item },
        { path: "/docs/reference/[...slug]/", meta: { title: "Ref" }, body: null, render: ({ params }) => "Ref:" + params.slug, action: () => "act" },
        { path: "/docs/[...slug]/", meta: { title: "Any" }, body: null, render: ({ params }) => "Any:" + params.slug, action: () => "any-act" },
        { path: "/[city]/[...path]/", meta: { title: "City" }, body: null, render: ({ params }) => "City:" + params.city + "/" + params.path },
        { path: "/[team]/new/[...rest]/", meta: { title: "TeamNew" }, body: null, render: ({ params }) => "TeamNew:" + params.team + "/" + params.rest },
        { path: "/sync-throw/", meta: { title: "Throw" }, body: null, render() { throw new Error("sync"); } },
      ],
    };`,
  );
  await onBothServers(async (get) => {
    expect(await (await get("/docs/reference/start/")).text()).toContain("Ref:start");
    expect(await (await get("/docs/guide/start/")).text()).toContain("Param:guide/start");
    expect((await get("/docs/intro/", { method: "POST" })).status).toBe(405);
    expect(await (await get("/crew/new/page/")).text()).toContain("TeamNew:crew/page");
    expect(await (await get("/sync-throw/")).text()).toBe("got a 500");
  });
});

test.skipIf(process.platform !== "linux")("workers share a port and clear each other's pages and values", async () => {
  await write(
    "site.tsx",
    `import { cached, memoryCacheStore, revalidateTag } from "bloodjet/server";
    const start = process.pid; let n = 0; let loads = 0;
    const prices = memoryCacheStore();
    const getPrice = cached("price", async () => ++loads, { store: prices, tags: ["price"] });
    let answersForm = false;
    const full = memoryCacheStore();
    const failing = { ...full, deleteByTag: async (tag, mode) => {
      if (!answersForm) return full.deleteByTag(tag, mode);
      while (!(await Bun.file(import.meta.dir + "/release").exists())) await Bun.sleep(10);
      throw new Error("disk full");
    } };
    const getStock = cached("stock", async () => ++loads, { store: failing, tags: ["stock"] });
    export default { visitor: null, pages: [
      { path: "/price/", meta: { title: "" }, body: null, render: async () => start + ":" + await getPrice(),
        action: () => revalidateTag("price", "expire", prices) },
      { path: "/stock/", meta: { title: "" }, body: null, render: async () => start + ":" + await getStock(),
        action: () => { answersForm = true; return revalidateTag("stock", "expire", failing); } },
      { path: "/", meta: { title: "" }, body: null, revalidate: 60, render: () => start + ":" + ++n, action() {} },
      { path: "/crash/", meta: { title: "" }, body: null, render: () => process.exit(1) }] }`,
  );
  await publish(root);
  const port = freePort();
  const cli = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root], {
    env: { ...process.env, PORT: String(port), WORKERS: "3" },
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    for await (const chunk of cli.stdout) if (new TextDecoder().decode(chunk).includes("3 processes")) break;
    const url = `http://127.0.0.1:${port}/`;
    const visit = async (page = "") => {
      const seen = new Map<string, number>();
      for (let i = 0; i < 60; i++) {
        const html = await (await fetch(url + page, { headers: { Connection: "close" }, keepalive: false })).text();
        const [, pid, n] = html.match(/<body>(\d+):(\d+)/)!;
        seen.set(pid, Number(n));
      }
      return seen;
    };
    for (const page of ["", "price/"]) {
      const before = await visit(page);
      expect(before.size).toBe(3);
      expect((await fetch(url + page, { method: "POST", redirect: "manual" })).status).toBe(303);
      for (const [pid, n] of await visit(page)) expect(n).toBe(before.get(pid)! + 1);
    }
    // The store hangs in the worker with the form. The two others clear theirs meanwhile. Then it fails, and its code hears of it.
    const before = await visit("stock/");
    const form = fetch(url + "stock/", { method: "POST", redirect: "manual" });
    let cleared = 0;
    while (cleared < 2) {
      cleared = [...(await visit("stock/"))].filter(([pid, loads]) => loads > before.get(pid)!).length;
    }
    await write("release", "");
    expect((await form).status).toBe(500);
    await fetch(url + "crash/").catch(() => {});
    await Bun.sleep(1000);
    expect((await visit()).size).toBe(3);
  } finally {
    cli.kill("SIGTERM");
  }
  expect(await cli.exited).toBe(0);
});

test.each(["fails", "throws", "hangs"])(
  "when the cache of the site %s, a form that has saved is answered, and code that clears it is told",
  async (how) => {
    await write(
      "site.tsx",
      `import { memoryCacheStore, revalidateTag } from "bloodjet/server";
    const how = {
      fails: () => Promise.reject(new Error("no disk")),
      throws: () => { throw new Error("no disk"); },
      hangs: () => new Promise(() => {}),
    };
    const saved = [];
    export default {
      cache: { ...memoryCacheStore(), deleteByTag: how.${how} },
      visitor: null, pages: [
        { path: "/", meta: { title: "Form" }, body: null, revalidate: 60, render: () => "Form", async action() {
          saved.push("order");
          for (const tag of ["a", "b"]) await revalidateTag(tag).catch(() => void saved.push("failed " + tag));
        } },
        { path: "/saved/", meta: { title: "Saved" }, body: null, render: () => "Saved: " + saved },
      ],
    };`,
    );
    await publish(root);
    const printed: string[] = [];
    using _warn = spyOn(console, "warn").mockImplementation((text) => void printed.push(String(text)));
    using server = await start(root, 0);
    expect((await fetch(server.url, { method: "POST", redirect: "manual" })).status).toBe(303);
    expect(await (await fetch(server.url + "saved/")).text()).toContain("Saved: order,failed a,failed b<");
    const lines = printed.filter((text) => text.includes("[bloodjet/cache] deleteByTag failed"));
    // The three waits of this form for a store that hangs don't add up.
    expect(lines).toHaveLength(how === "hangs" ? 1 : 3);
  },
);

/** A page for each kind of store. Only the worker that answers the form can clear the broken ones. The others try all. */
const brokenStoresSite = `import { cached, memoryCacheStore, revalidateTag } from "bloodjet/server";
  let answersForm = false;
  const clears = (elsewhere) => {
    const store = memoryCacheStore();
    const deleteByTag = (tag, mode) => answersForm ? store.deleteByTag(tag, mode) : elsewhere();
    return { ...store, deleteByTag };
  };
  const fails = () => { throw new Error("broken store") };
  const page = (path, store, tag) => {
    let loads = 0;
    const load = cached(path, async () => ++loads, { store, tags: [tag] });
    return { path, meta: { title: "" }, body: null, render: async () => process.pid + ":" + await load(), async action() {
      answersForm = true;
      let failed = 0;
      for (let i = 0; i < 3; i++) await revalidateTag(tag, "expire", store).catch(() => failed++);
      return new Response(failed + " failed");
    } };
  };
  const siteStore = clears(fails);
  export default { visitor: null, cache: siteStore, pages: [
    { path: "/", meta: { title: "" }, body: "Home" },
    page("/broken/", clears(fails), "price"),
    page("/healthy/", memoryCacheStore(), "price"),
    page("/hanging/", clears(() => new Promise(() => {})), "price"),
    page("/site-store/", siteStore, "site"),
  ] }`;

test.skipIf(process.platform !== "linux")(
  "a store that fails or hangs in another worker holds up neither the visitor nor the other stores, and the code is told",
  async () => {
    await write("site.tsx", brokenStoresSite);
    await publish(root);
    const port = freePort();
    const cli = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root], {
      env: { ...process.env, PORT: String(port), WORKERS: "3" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const log = new Response(cli.stderr).text();
    try {
      for await (const chunk of cli.stdout) if (new TextDecoder().decode(chunk).includes("3 processes")) break;
      const send = (path: string, method = "GET") =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          redirect: "manual",
          headers: { Connection: "close" },
          keepalive: false,
        });
      const visit = async () => {
        const seen = new Map<string, number>();
        for (let i = 0; i < 60; i++) {
          const [, pid, loads] = (await (await send("/healthy/")).text()).match(/<body>(\d+):(\d+)/)!;
          seen.set(pid, Number(loads));
        }
        return seen;
      };
      const before = await visit();
      expect(before.size).toBe(3);
      expect(await (await send("/broken/", "POST")).text()).toBe("3 failed");
      // The worker with the form clears the store it was asked to clear. The two others clear this one too.
      const cleared = [...(await visit())].filter(([pid, loads]) => loads > before.get(pid)!);
      expect(cleared.length).toBe(2);
      expect(await (await send("/site-store/", "POST")).text()).toBe("3 failed");
    } finally {
      cli.kill("SIGTERM");
    }
    expect(await cli.exited).toBe(0);
    const lines = await log;
    expect(lines).toContain("deleteByTag failed: Error: broken store");
    // Only the first of the three clears waited for the store that hangs. Both workers wait for two seconds, so the log has
    // the line of whichever gave up first.
    expect(lines).toMatch(/No answer from every other worker|The store gave no answer/);
    expect(lines.split("No answer from every other worker").length).toBeLessThanOrEqual(2);
  },
  20_000,
);

test.skipIf(process.platform !== "linux")(
  "the site goes on when a worker leaves before the others have answered it",
  async () => {
    await write(
      "site.tsx",
      `import { cached, memoryCacheStore, revalidateTag } from "bloodjet/server";
      const file = (name) => Bun.file(import.meta.dir + "/" + name);
      let answersForm = false;
      const store = memoryCacheStore();
      const slow = { ...store, deleteByTag: async (tag, mode) => {
        while (!answersForm && !(await file("release").exists())) await Bun.sleep(10);
        return store.deleteByTag(tag, mode);
      } };
      const getPrice = cached("price", async () => 1, { store: slow, tags: ["price"] });
      export default { visitor: null, pages: [
        { path: "/", meta: { title: "" }, body: null, render: async () => "Price " + await getPrice(), async action() {
          answersForm = true;
          const cleared = revalidateTag("price", "expire", slow);
          process.disconnect();
          await file("left").write("");
          await cleared;
        } },
      ] };`,
    );
    await publish(root);
    const port = freePort();
    const cli = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root], {
      env: { ...process.env, PORT: String(port), WORKERS: "2" },
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      for await (const chunk of cli.stdout) if (new TextDecoder().decode(chunk).includes("2 processes")) break;
      const send = (method: string) =>
        fetch(`http://127.0.0.1:${port}/`, { method, redirect: "manual", headers: { Connection: "close" } });
      const form = send("POST");
      while (!(await Bun.file(`${root}/left`).exists())) await Bun.sleep(10);
      await write("release", "");
      expect((await form).status).toBe(303);
      // Linux may have given a new connection to the one that leaves, which then cuts it off. A browser asks again too.
      const page = await send("GET").catch(() => send("GET"));
      expect(await page.text()).toContain("Price 1");
    } finally {
      cli.kill("SIGTERM");
    }
    expect(await cli.exited).toBe(0);
  },
);

test("production fault isolation: a throwing render never breaks subsequent live, async, or interactive pages", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    await write(
      "counter.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function Counter({ start = 0 }: { start?: number }) {
        const [n, setN] = useState(start);
        return <button onClick={() => setN(n + 1)}>Count:{n}</button>;
      }
      export default Counter;`,
    );
    await write(
      "site.tsx",
      `import { Defer, type Site } from "bloodjet";
      import Counter from "./counter";
      export default {
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
          {
            path: "/throw/",
            meta: { title: "Throw" },
            body: null,
            render: () => { throw new Error("SECRET_RENDER_BOOM"); },
          },
          {
            path: "/live/",
            meta: { title: "Live" },
            body: null,
            render: ({ request: req }) => <p>Live:{new URL(req.url).searchParams.get("v") ?? "ok"}</p>,
          },
          {
            path: "/async/",
            meta: { title: "Async" },
            body: null,
            render: async () => (
              <main>
                <p>Shell</p>
                <Defer fallback={<p>Loading</p>}>{async () => <p>Streamed:ok</p>}</Defer>
              </main>
            ),
          },
          {
            path: "/interactive/",
            meta: { title: "Interactive" },
            body: <Counter start={0} />,
            render: () => <Counter start={7} />,
          },
        ],
      } satisfies Site;`,
    );
    await publish(root);
    using server = await start(root, 0);

    // Trigger throwing render first and verify production never leaks the error text.
    const bad = await fetch(new URL("/throw/", server.url));
    expect(bad.status).toBe(500);
    expect(await bad.text()).not.toContain("SECRET_RENDER_BOOM");
    expect(Bun.inspect(errSpy.mock.calls)).toContain("SECRET_RENDER_BOOM");

    // Subsequent healthy live, async (Defer), and interactive (island) pages MUST all return 200.
    const live = await fetch(new URL("/live/?v=healthy", server.url));
    expect(live.status).toBe(200);
    expect(await live.text()).toContain("Live:healthy");

    const streamed = await fetch(new URL("/async/", server.url));
    expect(streamed.status).toBe(200);
    const streamBody = await streamed.text();
    expect(streamBody).toContain("Shell");
    expect(streamBody).toContain("Streamed:ok");

    const interactive = await fetch(new URL("/interactive/", server.url));
    expect(interactive.status).toBe(200);
    const intBody = await interactive.text();
    expect(intBody).toContain("Count:7");
    expect(intBody).toContain("<!--$i:0:");
  } finally {
    errSpy.mockRestore();
  }
});

test("redirect() preserves multi-value Set-Cookie headers and Cache-Control: no-store", async () => {
  const { redirect } = await import("../src/index");
  const res = redirect("/account/", 303, [
    ["Set-Cookie", "a=1; HttpOnly"],
    ["Set-Cookie", "b=2; HttpOnly"],
  ]);
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/account/");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.getSetCookie()).toEqual(["a=1; HttpOnly", "b=2; HttpOnly"]);
});

test("api/** supports dots/uppercase/underscores/index.ts, skips tests & helpers, and errors on misspelled methods or conflicts", async () => {
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] };`);
  await write("api/index.ts", `export const GET = () => Response.json({ root: true });`);
  await write("api/foo/index.ts", `export const GET = () => Response.json({ foo: "index" });`);
  await write("api/scim/v2.0/Users.ts", `export const GET = () => Response.json({ scim: "users" });`);
  await write(
    "api/scim/v2.0/[directoryId]/Users.ts",
    `export const GET = (_r: Request, { params }: { params: Record<string, string> }) => Response.json({ dir: params.directoryId });`,
  );
  await write("api/.well-known/openid_config.ts", `export const GET = () => Response.json({ issuer: "ok" });`);
  // Test/spec/d.ts and shared helper files must NOT be registered or imported
  await write("api/m.test.ts", `import { test, expect } from "bun:test"; test("x", () => expect(1).toBe(1));`);
  await write("api/m.spec.ts", `throw new Error("spec must never be imported");`);
  await write("api/types.d.ts", `export type Foo = string;`);
  await write("api/shared-helper.ts", `export function formatUser(n: string) { return n.toUpperCase(); }`);

  await onBothServers(async (get) => {
    expect(await (await get("/api")).json()).toEqual({ root: true });
    expect(await (await get("/api/foo")).json()).toEqual({ foo: "index" });
    expect((await get("/api/foo/index")).status).toBe(404);
    expect((await get("/api/m.test")).status).toBe(404);
    expect((await get("/api/shared-helper")).status).toBe(404);
    expect(await (await get("/api/scim/v2.0/Users")).json()).toEqual({ scim: "users" });
    expect(await (await get("/api/scim/v2.0/dir-9/Users")).json()).toEqual({ dir: "dir-9" });
    expect(await (await get("/api/.well-known/openid_config")).json()).toEqual({ issuer: "ok" });
  });

  // Lowercase HTTP method must fail build clearly
  await write("api/lower.ts", `export function get() { return new Response("no"); }`);
  await expect(publish(root)).rejects.toThrow(/Invalid HTTP method export "get".*uppercase "GET"/);
  await rm(root + "/api/lower.ts");

  // Non-function uppercase constants next to GET must never be flagged as misspelled methods,
  // even when module top-level code requires runtime-only env vars during build.
  await write("api/with-const.ts", `export const PORT = 1; export const GET = () => Response.json({ port: PORT });`);
  await write(
    "api/runtime-env.ts",
    `if (!Bun.env.ONLY_AT_RUNTIME_XYZ) throw new Error("runtime only"); export const PORT = 1; export const GET = () => Response.json({ ok: true });`,
  );
  await write(
    "api/runtime-const-only.ts",
    `if (!Bun.env.ONLY_AT_RUNTIME_XYZ) throw new Error("runtime DB"); export const PORT = 1;`,
  );
  await publish(root);
  await rm(root + "/api/with-const.ts");
  await rm(root + "/api/runtime-env.ts");
  await rm(root + "/api/runtime-const-only.ts");

  // Misspelled HTTP method function must fail build clearly (including transpositions like POTS)
  await write("api/typo.ts", `export const DELET = () => new Response("no");`);
  await expect(publish(root)).rejects.toThrow(/Misspelled HTTP method export "DELET".*DELETE/);
  await write("api/typo.ts", `export function POTS() { return new Response("no"); }`);
  await expect(publish(root)).rejects.toThrow(/Misspelled HTTP method export "POTS".*POST/);
  await rm(root + "/api/typo.ts");

  // Conflicting api/foo.ts and api/foo/index.ts must fail build
  await write("api/foo.ts", `export const GET = () => new Response("a");`);
  await expect(publish(root)).rejects.toThrow(/Conflicting API routes.*api\/foo\.ts.*api\/foo\/index\.ts/);
  await rm(root + "/api/foo.ts");

  // Invalid characters on an actual endpoint must fail build loudly
  await write("api/bad space.ts", `export const GET = () => new Response("x");`);
  await expect(publish(root)).rejects.toThrow(/Invalid API route "api\/bad space\.ts"/);
  await rm(root + "/api/bad space.ts");

  // Catch-all not last must fail build loudly
  await write("api/[...rest]/more.ts", `export const GET = () => new Response("x");`);
  await expect(publish(root)).rejects.toThrow(/catch-all segment/i);
  await rm(root + "/api/[...rest]/more.ts");

  // Same rules in routes/**: test/spec/d.ts skipped, non-function constants allowed, lowercase/misspelled method fails build
  await write(
    "routes/api/ping/route.ts",
    `export const PORT = 1; export const GET = () => Response.json({ ok: true, port: PORT });`,
  );
  await write("routes/api/ping/route.test.ts", `import { test } from "bun:test"; test("never", () => {});`);
  await write("routes/api/ping/route.spec.ts", `throw new Error("never");`);
  await write("routes/api/ping/types.d.ts", `export type P = number;`);
  await publish(root);
  await write("routes/api/bad/route.ts", `export const post = () => new Response("no");`);
  await expect(publish(root)).rejects.toThrow(/Invalid HTTP method export "post".*uppercase "POST"/);
  await write("routes/api/bad/route.ts", `export const PACH = () => new Response("no");`);
  await expect(publish(root)).rejects.toThrow(/Misspelled HTTP method export "PACH".*PATCH/);
  await write("routes/api/bad/route.ts", `export function POTS() { return new Response("no"); }`);
  await expect(publish(root)).rejects.toThrow(/Misspelled HTTP method export "POTS".*POST/);
});
