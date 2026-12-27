import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { dev, publish, start } from "../src/cli";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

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
    `import { notFound } from "halftonejs";
    export default { origin: "https://example.org", layout: ({path, children}) => <main data-path={path}>{children}</main>, pages: [
      { path: "/", title: "Home", body: "Home" },
      { path: "/shows/new/", title: "New", body: "Add a show" },
      { path: "/shows/[city]", title: "Show", body: null, render(request, { params }) {
        if (params.city === "nowhere") return notFound;
        return { title: params.city + " & co", description: "In " + params.city, status: 203,
          headers: { "X-City": "yes" }, body: <h1>{params.city}</h1> };
      }},
      { path: "/[team]/new/", title: "Team", body: null, render: (request, { params }) => params.team },
      { path: "/404", title: "Missing", body: "Nothing here" },
    ]}`,
  );
  await onBothServers(async (get) => {
    const oslo = await get("/shows/S%C3%A3o%20Paulo%3Cb%3E/");
    expect(oslo.status).toBe(203);
    expect(oslo.headers.get("x-city")).toBe("yes");
    const html = await oslo.text();
    expect(html).toContain("<title>São Paulo&lt;b> &amp; co</title>");
    expect(html).toContain("<h1>São Paulo&lt;b></h1>");
    expect(html).toContain('content="In São Paulo');
    expect(html).toContain('href="https://example.org/shows/S%C3%A3o%20Paulo%3Cb%3E/"');
    expect(await (await get("/shows/new/")).text()).toContain("Add a show");
    expect(await (await get("/crew/new/")).text()).toContain("crew");
    const moved = await get("/shows/Oslo?day=1");
    expect(moved.status).toBe(308);
    expect(moved.headers.get("location")).toBe("/shows/Oslo/?day=1");
    for (const path of ["/shows/nowhere/", "/shows/a/b/", "/shows//"]) {
      const missing = await get(path);
      expect(missing.status).toBe(404);
      expect(await missing.text()).toContain("Nothing here");
    }
    expect(await (await get("/sitemap.xml")).text()).not.toContain("city");
  });
  expect([...new Bun.Glob("dist/**/*city*").scanSync({ cwd: root })]).toEqual([]);
});

test("forms work without JavaScript, keep errors on the page and reject other sites", async () => {
  await write(
    "site.tsx",
    `import { redirect } from "halftonejs";
    export default { pages: [{ path: "/", title: "Guests", body: null,
      render: (request, { cookies, result }) => <p>{result?.error ?? "Hello " + (cookies.get("name") ?? "stranger")}</p>,
      async action(request, { cookies }) {
        const name = (await request.formData()).get("name");
        if (name === "away") return redirect("/elsewhere/");
        if (!name) return { error: "Enter a name" };
        cookies.set("name", name);
      }
    }, { path: "/static/", title: "Static", body: "Static" }]}`,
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
      export default { pages: [{ path: "/", title: "News", body: null, revalidate: 0.15, async render(request) {
        const count = ++state.renders;
        state.headers += request.headers.get("cookie") ?? "";
        await Bun.sleep(5);
        if (state.fail) throw Error("Feed is down");
        return { status: state.status, body: "Render " + count + new URL(request.url).search };
      }, action() {} },
      { path: "/private/", title: "", body: null, revalidate: 1, render: (request, { cookies }) => cookies.get("a") }]}`,
    );
    await publish(root);
    using server = await start(root, 0);
    const get = (path = "/", init?: RequestInit) => fetch(new URL(path, server.url), init);
    const text = async (path?: string) => (await get(path)).text();
    const all = await Promise.all(
      Array.from({ length: 5 }, () => get("/", { headers: { Cookie: "session=secret" } })),
    );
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
    const latest = state.renders + 1;
    expect(await text()).toContain("Render " + latest);
    state.status = 503;
    await get("/", { method: "POST", redirect: "manual" });
    expect((await get()).status).toBe(503);
    state.status = 200;
    expect((await get()).status).toBe(200);
    expect((await get("/private/")).status).toBe(500);
  } finally {
    Reflect.deleteProperty(globalThis, root);
  }
});

test("endpoints accept every method, read params and pick up edits in dev", async () => {
  await write("site.tsx", 'export default { pages: [{ path: "/", title: "Home", body: "Home" }] }');
  const source = `export const GET = (request, { params }) => Response.json({ id: params.id, version: 1 });
    export async function PUT(request, { params, cookies }) {
      cookies.set("seen", params.id);
      return new Response(await request.text(), { status: 201 });
    }`;
  await write("api/items/[id].ts", source);
  await onBothServers(async (get) => {
    expect(await (await get("/api/items/a%2Fb")).json()).toEqual({ id: "a/b", version: 1 });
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
      `export default { pages: [{ path: "/", title: "Home", body: "Home" }, { title: "", body: null, ${extra} }] }`,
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
  await page('path: "/[a]/", render: () => "" }, { path: "/[b]/", title: "", body: null, render: () => ""');
  await expect(publish(root)).rejects.toThrow("same addresses");
});

test("navigation hints ship no executable script", async () => {
  await write(
    "site.tsx",
    `export default { prefetch: true, viewTransitions: true, maxClientBytes: 0,
      pages: [{ path: "/", title: "Home", body: "Home" }] }`,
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
  const source = `export default { pages: [{ path: "/", title: "Home", body: "Ready" },
    { path: "/live/", title: "Live", body: null, render: () => "Now" }] }`;
  await write("site.tsx", source);
  const server = dev(root, 0);
  try {
    for (const path of ["/", "/live/"])
      expect(await (await fetch(new URL(path, server.url))).text()).toContain('src="/_halftone/dev.js"');
    const url = new URL("/_halftone/dev.js", server.url);
    const open = (origin: string) => {
      const socket = new WebSocket(url.href.replace("http", "ws"), { headers: { Origin: origin } } as never);
      const messages: { id?: string; error?: string }[] = [];
      socket.onmessage = ({ data }) => messages.push(JSON.parse(data));
      return { socket, messages };
    };
    const until = async (ready: () => boolean) => {
      for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(30);
      expect(ready()).toBe(true);
    };
    const stranger = open("https://evil.example");
    const { socket, messages } = open(url.origin);
    await until(() => messages.length === 1);
    const first = messages[0].id;
    expect(first).toBeTruthy();
    await write("site.tsx", "export default {");
    await until(() => messages.length === 2);
    expect(messages[1].error).toContain("site.tsx");
    await Bun.sleep(700);
    expect(messages).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
    await write("site.tsx", source.replace("Ready", "Fixed"));
    await until(() => messages.length === 3);
    expect(messages[2].id).not.toBe(first);
    expect(stranger.messages).toEqual([]);
    socket.close();
  } finally {
    await server.stop(true);
  }
});
