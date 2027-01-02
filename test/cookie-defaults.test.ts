import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { publish } from "../src/build/build";
import { createCookieJar } from "../src/core/cookies";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

const root = resolve(import.meta.dir, ".site-" + Bun.randomUUIDv7());
const attributes = (header: string) => header.split("; ").slice(1).sort();
const only = (headers: string[]) => {
  expect(headers).toHaveLength(1);
  return Bun.Cookie.parse(headers[0]!);
};

describe("every way to write a cookie starts from the safe defaults", () => {
  const writes: Record<string, (jar: Bun.CookieMap) => void> = {
    "set(name, value)": (jar) => jar.set("sid", "v"),
    "set(name, value, options)": (jar) => jar.set("sid", "v", { maxAge: 60 }),
    "set(name, value, undefined options)": (jar) =>
      jar.set("sid", "v", { httpOnly: undefined, secure: undefined, sameSite: undefined, path: undefined }),
    "set(init)": (jar) => jar.set({ name: "sid", value: "v" }),
    "set(Bun.Cookie)": (jar) => jar.set(new Bun.Cookie("sid", "v")),
    "set(parsed Bun.Cookie)": (jar) => jar.set(Bun.Cookie.parse("sid=v; Max-Age=60")),
    "a method taken off the jar": (jar) => {
      const { set } = jar;
      set("sid", "v");
    },
    "set after delete": (jar) => {
      jar.delete("sid");
      jar.set("sid", "v");
    },
  };
  for (const [shape, write] of Object.entries(writes)) {
    test(shape, () => {
      const jar = createCookieJar("sid=old");
      write(jar);
      expect(jar.get("sid")).toBe("v");
      const cookie = only(jar.toSetCookieHeaders());
      expect(cookie).toMatchObject({ value: "v", httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    });
  }

  test("options the author chose are kept", () => {
    const jar = createCookieJar();
    jar.set("theme", "dark", { httpOnly: false, sameSite: "strict", path: "/app/", maxAge: 60 });
    expect(only(jar.toSetCookieHeaders())).toMatchObject({
      httpOnly: false,
      secure: true,
      sameSite: "strict",
      path: "/app/",
      maxAge: 60,
    });
    expect(() => createCookieJar().set("x", "v", { sameSite: "none", secure: false })).toThrow("secure: true");
    expect(() => (createCookieJar().set as (name: string) => void)("x")).toThrow(TypeError);
  });

  test("a name with a prefix gets what browsers ask of it, in any case of its letters", () => {
    for (const prefix of ["__Host-", "__Secure-", "__Http-", "__Host-Http-"])
      for (const name of [prefix, prefix.toLowerCase(), prefix.toUpperCase()].map((start) => `${start}sid`)) {
        const set = (options: Partial<Bun.CookieInit>) => () => createCookieJar().set(name, "v", options);
        expect(set({}), name).not.toThrow();
        expect(set({ secure: false }), name).toThrow("secure: true");
        const isHost = prefix.startsWith("__Host-");
        for (const options of [{ path: "/app/" }, { domain: "example.org" }])
          if (isHost) expect(set(options), name).toThrow('path: "/"');
          else expect(set(options), name).not.toThrow();
        if (prefix.includes("Http")) expect(set({ httpOnly: false }), name).toThrow("httpOnly: true");
        else expect(set({ httpOnly: false }), name).not.toThrow();
      }
  });

  test("delete() sends attributes a browser accepts for the cookie it removes", () => {
    const deletes: Record<string, (jar: Bun.CookieMap) => void> = {
      name: (jar) => jar.delete("__Host-sid"),
      options: (jar) => jar.delete({ name: "__Host-sid" }),
      both: (jar) => jar.delete("__Host-sid", { path: "/" }),
      "after set": (jar) => {
        jar.set("__Host-sid", "new");
        jar.delete("__Host-sid");
      },
    };
    for (const remove of Object.values(deletes)) {
      const jar = createCookieJar("__Host-sid=1; other=2");
      remove(jar);
      expect(jar.get("__Host-sid")).toBeNull();
      expect(jar.has("__Host-sid")).toBe(false);
      const cookie = only(jar.toSetCookieHeaders());
      expect(cookie).toMatchObject({ value: "", httpOnly: true, secure: true, path: "/" });
      expect(cookie.isExpired()).toBe(true);
    }
    const jar = createCookieJar("a=1");
    jar.delete({ name: "a", path: "/app/", domain: "example.org" });
    expect(only(jar.toSetCookieHeaders())).toMatchObject({ path: "/app/", domain: "example.org", secure: true });
  });
});

describe("through the real servers", () => {
  beforeAll(async () => {
    await Bun.write(
      root + "/site.tsx",
      `export default {
        middleware: (req, { cookies }, next) => { if (req.url.includes("/mw/")) cookies.set("mw", "1"); return next(); },
        visitor: null, pages: [
          { path: "/", meta: { title: "H", description: "d" }, body: "Home" },
          { path: "/mw/", meta: { title: "M", description: "d" }, render: () => <p>mw</p> },
          { path: "/page/", meta: { title: "P", description: "d" }, render: ({ cookies }) => { cookies.set("page", "1"); return <p>page</p>; },
            action: (_req, { cookies }) => { cookies.set({ name: "action", value: "1" }); return new Response("ok"); } },
        ],
      };`,
    );
    await Bun.write(
      root + "/api/item.ts",
      `export const GET = (_req, { cookies }) => { cookies.set("api", "1"); cookies.delete("old"); return Response.json({}); };
      export const POST = () => new Response("ok", { headers: { "Set-Cookie": "raw=1; Path=/x" } });`,
    );
    await publish(root);
  }, 60_000);
  afterAll(() => rmSafe(root));

  for (const [server, open, secure] of [
    ["start", start, ["Secure"]],
    ["dev over plain http", dev, []],
  ] as const) {
    test(server, async () => {
      using running = await open(root, 0);
      const cookies = async (path: string, init?: RequestInit) => {
        const res = await fetch(new URL(path, running.url), init);
        await res.body?.cancel();
        return res.headers.getSetCookie();
      };
      const defaults = ["HttpOnly", "Path=/", "SameSite=Lax", ...secure];
      const post = { method: "POST", body: new URLSearchParams({ a: "1" }) };
      for (const headers of [await cookies("/mw/"), await cookies("/page/"), await cookies("/page/", post)]) {
        expect(headers).toHaveLength(1);
        expect(attributes(headers[0]!)).toEqual(defaults);
      }
      const api = await cookies("/api/item", { headers: { cookie: "old=1" } });
      expect(api).toHaveLength(2);
      for (const header of api) expect(attributes(header)).toEqual(expect.arrayContaining(defaults));
      expect(await cookies("/api/item", post)).toEqual(["raw=1; Path=/x"]);
    }, 60_000);
  }
});
