import { afterAll, describe, expect, test } from "bun:test";
import { runRequestScope } from "../src/core/request-scope";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cached } from "../src/batteries/cache";
import { formAction } from "../src/batteries/forms";
import { createRealtime } from "../src/batteries/realtime";
import { publish } from "../src/build/build";
import { type CacheEntry, memoryCacheStore } from "../src/core/cache-store";
import { SizedCache } from "../src/core/sized-cache";
import { OneTimeKeys } from "../src/batteries/places";
import { createOgHandler, signOgUrl } from "../src/render/og";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";
import { mulberry32, testSeeds } from "./security/helpers";

const MB = 1024 * 1024;
const entryOf = (value: string): CacheEntry => ({
  value,
  tags: [],
  createdAt: Date.now(),
  staleAt: Date.now() + 60_000,
  expireAt: Date.now() + 60_000,
});

describe("what visitors can make a server remember", () => {
  test("many small entries can't keep a larger one out, and one that is too large pushes nothing out", () => {
    const cache = new SizedCache<string>(1000 * 1000);
    for (let i = 0; i < 5_000; i++) cache.set(`small${i}`, "small", 10);
    expect(cache.set("page", "page", 20_000).map(({ value }) => value)).toContain("small");
    for (let i = 0; i < 1_000; i++) cache.set(`later${i}`, "small", 10);
    expect(cache.get("page")).toBe("page");

    expect(cache.set("larger than all of it", "x", 1000 * 1000)).toHaveLength(1);
    expect(cache.get("page")).toBe("page");
  });

  test("the one goes that was used the longest ago, and what was deleted counts no more", () => {
    const cache = new SizedCache<number>(10_000);
    for (const key of ["a", "b", "c"]) cache.set(key, 1, 3_000);
    cache.get("a");
    expect(cache.set("d", 1, 3_000).map(({ key }) => key)).toEqual(["b"]);
    cache.delete("c");
    expect(cache.set("e", 1, 3_000)).toEqual([]);
    expect(cache.set("e", 2, 3_000)).toEqual([]);
  });

  test.each(testSeeds())("what goes is always the oldest, also after all of it was gone, BLOODJET_SEED=%d", (seed) => {
    const rand = mulberry32(seed);
    const [sized, store] = [new SizedCache<string>(20 * 1000), memoryCacheStore({ maxEntries: 20 })];
    // Twenty keys fit in each. The oldest is the first of this list.
    let expected: string[] = [];
    for (let step = 0; step < 20_000; step++) {
      const key = `k${Math.floor(rand() * 40)}`;
      const isThere = expected.includes(key);
      const chance = rand();
      if (chance < 0.001) {
        sized.clear();
        store.clear!();
        expected = [];
        continue;
      }
      if (chance < 0.6 || isThere) expected = expected.filter((other) => other !== key);
      if (chance < 0.5) {
        sized.set(key, key, 1000 - 256 - key.length);
        store.set(key, entryOf(key));
        expected = [...expected, key].slice(-20);
      } else if (chance < 0.6) {
        sized.delete(key);
        store.delete(key);
      } else {
        const found = isThere ? key : undefined;
        expect([sized.get(key), (store.get(key) as CacheEntry | undefined)?.value]).toEqual([found, found]);
        if (isThere) expected.push(key);
      }
    }
  });

  test("a new entry costs no more once many had to go for others", () => {
    const sized = new SizedCache<number>(32 * MB);
    const store = memoryCacheStore({ maxEntries: 100_000 });
    const ids = new OneTimeKeys<{ keys: string[]; holder: string; expiresAt: number }>(100_000);
    const entry = entryOf("1");
    const kinds: Record<string, (i: number) => unknown> = {
      SizedCache: (i) => sized.set(`key${i}`, i, 8),
      memoryCacheStore: (i) => store.set(`key${i}`, entry),
      OneTimeKeys: (i) => ids.add({ keys: [`key${i}`], holder: `visitor${i}`, expiresAt: Infinity }),
    };
    for (const [name, add] of Object.entries(kinds)) {
      let next = 0;
      /** The fastest of some parts, so that a pause of the computer doesn't count. */
      const fastest = () =>
        Math.min(
          ...Array.from({ length: 10 }, () => {
            const startedAt = performance.now();
            for (let i = 0; i < 500; i++) add(next++);
            return performance.now() - startedAt;
          }),
        );
      const whileEmpty = (fastest(), fastest());
      while (next < 150_000) add(next++);
      // Going over all that are gone takes 20 to 60 times as long.
      expect(fastest() / whileEmpty, name).toBeLessThan(8);
    }
  });

  test("a store counts a text with an emoji as the two bytes a character that it takes", () => {
    const store = memoryCacheStore({ maxBytes: 3_000 });
    store.set("first", entryOf(`${"x".repeat(1_000)}😀`));
    store.set("second", entryOf(`${"x".repeat(1_000)}😀`));
    expect([store.get("first"), store.get("second")].map(Boolean)).toEqual([false, true]);
  });

  test("a long argument of cached() is kept as its digest, and still has a value of its own", async () => {
    const keys = new Set<string>();
    const memory = memoryCacheStore();
    const store = { ...memory, get: (key: string) => (keys.add(key), memory.get(key)) };
    let loads = 0;
    const search = cached("long-search", async (words: string) => `${++loads}:${words.at(-1)}`, { store });
    const long = "x".repeat(100_000);
    expect(await search(`${long}a`)).toBe("1:a");
    expect(await search(`${long}b`)).toBe("2:b");
    expect(await search(`${long}a`)).toBe("1:a");
    // Asking for the digest of somebody's words doesn't lead to their value.
    const [digest] = [...keys].map((key) => key.slice(key.indexOf("#")));
    expect(await search(digest!)).toBe(`3:${digest!.at(-1)}`);
    expect(Math.max(...[...keys].map((key) => key.length))).toBeLessThan(200);
  });

  test("share images are kept up to a size, however many a visitor asks for", async () => {
    const secret = "s".repeat(32);
    let renders = 0;
    const image = new Uint8Array(5 * MB);
    const handler = createOgHandler({
      secret,
      _loadCore: async () => ({
        Renderer: class {
          inner = {
            needs: async () => ({ ignoredDeclarations: [], missingCharacters: [], images: [], fontFiles: [] }),
            render: async () => (renders++, image),
          };
        },
      }),
      render: () => "<div>Title</div>",
    } as unknown as Parameters<typeof createOgHandler>[0]);
    const ask = async (title: string) => {
      const response = await handler(new Request(`http://localhost${await signOgUrl("/og", { title }, secret)}`));
      expect([response.status, (await response.arrayBuffer()).byteLength]).toEqual([200, image.byteLength]);
    };
    for (let i = 0; i < 8; i++) await ask(`${i}`);
    await ask("7");
    expect(renders).toBe(8);
    await ask("0");
    expect(renders).toBe(9);
  });

  test("a form sent twice runs once, also when it led to an address too long to remember", async () => {
    let runs = 0;
    const order = formAction(async () => {
      runs++;
      return Response.redirect(`http://localhost/thanks/?note=${"x".repeat(10_000)}`, 303);
    });
    const context = { cookies: new Bun.CookieMap() } as unknown as Parameters<typeof order>[1];
    const send = async () => {
      const body = new URLSearchParams({ _token: "one-order", item: "lens" });
      const request = new Request("http://localhost/order/", {
        method: "POST",
        body,
        headers: { Origin: "http://localhost", Cookie: `__Host-bj_sent=${crypto.randomUUID()}.${crypto.randomUUID()}` },
      });
      return runRequestScope({ request, locals: {}, visitorSource: null }, () => order(request, context));
    };
    expect(((await send()) as Response).headers.get("location")).toStartWith("http://localhost/thanks/");
    expect(await send()).toMatchObject({ code: "already-sent", address: undefined });
    expect(runs).toBe(1);
  });

  test("nobody's message goes out twice because others send many, and long ids take no more room", async () => {
    const rt = createRealtime();
    const room = rt.channel<{ id: string }, string>("room:[id]");
    const first = await room.publish({ id: "a" }, "hello", { idempotencyKey: "mine" });
    Bun.gc(true);
    const before = process.memoryUsage.rss();
    for (let i = 0; i < 6_000; i++) {
      await room.publish({ id: `b${i % 1_000}` }, "spam", { idempotencyKey: i + "x".repeat(60_000) });
    }
    Bun.gc(true);
    expect((process.memoryUsage.rss() - before) / MB).toBeLessThan(100);
    expect(await room.publish({ id: "a" }, "hello", { idempotencyKey: "mine" })).toBe(first);
  });

  describe("cached pages", () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-memory-"));
    afterAll(() => rmSafe(dir));

    test("the pages of all routes together keep to one limit, however many addresses a visitor makes up", async () => {
      const route = (path: string) =>
        `{ path: "${path}", meta: { title: "Search" }, revalidate: 600, cacheQuery: ["q"], render: () => <p>{text()}</p> }`;
      await Bun.write(
        join(dir, "site.tsx"),
        `const text = () => Array.from({ length: 25_000 }, () => Math.random().toString(36).slice(2, 9)).join(" ");
        export default { pages: [{ path: "/", meta: { title: "Home" }, body: <p>Home</p> }, ${route("/a/")}, ${route("/b/")}, ${route("/c/")}] };`,
      );
      await publish(dir);
      using server = await start(dir, 0);
      const ask = async (path: string) => (await fetch(new URL(path, server.url))).text();
      const first = await ask("/a/?q=0");
      expect(await ask("/a/?q=0")).toBe(first);
      Bun.gc(true);
      const before = process.memoryUsage.rss();
      for (let i = 0; i < 80; i++) await Promise.all(["a", "b", "c"].map((name) => ask(`/${name}/?q=made-up-${i}`)));
      Bun.gc(true);
      expect((process.memoryUsage.rss() - before) / MB).toBeLessThan(300);
      const last = await ask("/a/?q=made-up-79");
      expect(await ask("/a/?q=made-up-79")).toBe(last);
    }, 60_000);
  });
});
