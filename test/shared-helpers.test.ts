import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { memoryAtomicStore, redisAtomicStore, sqliteAtomicStore } from "../src/core/atomic-store";
import {
  fromBase64Url,
  openJson,
  randomId,
  sealJson,
  signValue,
  timingSafeEqual,
  toBase64Url,
  validateSecrets,
  verifyValue,
} from "../src/core/crypto";
import { memoryCacheStore } from "../src/core/cache-store";
import { after, dedupe, drainPendingAfter, getRequestScope, runRequestScope } from "../src/core/request-scope";
import { composeMiddleware } from "../src/routing/rules";
import { start } from "../src/server/serve";
import { useDataFolder } from "./_data-folder";

const dataFolder = useDataFolder();

const S1 = "a".repeat(32);
const S2 = "b".repeat(32);

test("shared crypto signs, verifies, seals, opens, rotates secrets, and rejects tampering/weak secrets", async () => {
  expect(() => validateSecrets([])).toThrow("at least one");
  expect(() => validateSecrets(["short"])).toThrow("32 bytes");
  expect(timingSafeEqual("abc", "abc")).toBe(true);
  expect(timingSafeEqual("abc", "abd")).toBe(false);
  expect(timingSafeEqual("abc", "abcd")).toBe(false);

  const b64 = toBase64Url(new Uint8Array([0, 255, 42]));
  expect([...fromBase64Url(b64)]).toEqual([0, 255, 42]);
  expect(randomId(16).length).toBeGreaterThanOrEqual(20);

  // HMAC sign + verify + rotation + tamper
  const tok = signValue("user:42", [S1], "test-sign");
  expect(verifyValue(tok, [S1], "test-sign")).toBe("user:42");
  expect(verifyValue(tok, [S2, S1], "test-sign")).toBe("user:42");
  expect(verifyValue(tok, [S2], "test-sign")).toBeNull();
  expect(verifyValue(tok, [S1], "other-purpose")).toBeNull();
  for (let i = 0; i < tok.length; i++) {
    for (const char of "A9_.") {
      const changed = tok.slice(0, i) + char + tok.slice(i + 1);
      if (changed !== tok) expect(verifyValue(changed, [S1], "test-sign")).toBeNull();
    }
  }
  for (const other of ["", ".", tok + ".", tok + ".x", "." + tok])
    expect(verifyValue(other, [S1], "test-sign")).toBeNull();

  // AES-256-GCM seal + open + AAD binding + rotation + expiry
  // Made with crypto.subtle, by the version before this one.
  const older = "UpERSInM0sgFPCCT.j_rH7xwQFnoNXkyyysct3mtVnXQmyheK2bQc89knUq9KhvxGXhoMjlldp15CHp8QCl6-EKEv";
  expect(openJson(older, [S2, S1], { purpose: "sess", aad: "sid" })?.data).toEqual({ role: "admin", name: "Žofie" });
  for (let at = 0; at < older.length; at += 7)
    expect(
      openJson(`${older.slice(0, at)}${older[at] === "A" ? "B" : "A"}${older.slice(at + 1)}`, [S1], {
        purpose: "sess",
        aad: "sid",
      }),
    ).toBeNull();

  const sealed = sealJson({ role: "admin" }, [S1], { purpose: "sess", aad: "sid", maxAgeSeconds: 60 });
  expect(openJson<{ role: string }>(sealed, [S1], { purpose: "sess", aad: "sid" })).toMatchObject({
    data: { role: "admin" },
    rotated: false,
  });
  expect(openJson(sealed, [S2, S1], { purpose: "sess", aad: "sid" })).toMatchObject({
    data: { role: "admin" },
    rotated: true,
  });
  expect(openJson(sealed, [S1], { purpose: "sess", aad: "other-cookie" })).toBeNull();
  const expired = sealJson({ x: 1 }, [S1], { purpose: "sess", maxAgeSeconds: -1 });
  expect(openJson(expired, [S1], { purpose: "sess" })).toBeNull();
});

test("shared memoryCacheStore enforces LRU maxEntries/maxBytes and tag stale/expire modes", async () => {
  const store = memoryCacheStore({ maxEntries: 2, maxBytes: 400 });
  const now = Date.now();
  await store.set("a", { value: "1", tags: ["posts"], createdAt: now, staleAt: now + 10_000, expireAt: now + 60_000 });
  await store.set("b", { value: "2", tags: ["posts"], createdAt: now, staleAt: now + 10_000, expireAt: now + 60_000 });
  expect((await store.get("a"))?.value).toBe("1"); // touches "a", making "b" oldest
  await store.set("c", { value: "3", tags: ["users"], createdAt: now, staleAt: now + 10_000, expireAt: now + 60_000 });
  expect(await store.get("b")).toBeUndefined();
  expect((await store.get("a"))?.value).toBe("1");

  await store.deleteByTag("posts", "stale");
  expect((await store.get("a"))?.staleAt).toBe(0);
  await store.deleteByTag("posts", "expire");
  expect(await store.get("a")).toBeUndefined();
  expect((await store.get("c"))?.value).toBe("3");
});

test("shared request-scope isolates dedupe per request and drains after() tasks safely", async () => {
  expect(() => after(() => {})).toThrow("request scope");
  let calls = 0;
  const done: string[] = [];

  const [r1] = await Promise.all([
    runRequestScope({ request: new Request("http://a/1"), locals: {} }, async () => {
      expect(getRequestScope()?.request.url).toBe("http://a/1");
      after(async () => {
        await Bun.sleep(5);
        done.push("ok-1");
      });
      after(() => {
        throw new Error("isolated-after-error");
      });
      const [x, y] = await Promise.all([dedupe("k", async () => ++calls), dedupe("k", async () => ++calls)]);
      return [x, y];
    }),
    runRequestScope({ request: new Request("http://a/2"), locals: {} }, async () => {
      after(() => {
        done.push("ok-2");
      });
      return dedupe("k", async () => ++calls);
    }),
  ]);

  expect(r1[0]).toBe(r1[1]);
  expect(calls).toBe(2);
  await drainPendingAfter(1000);
  expect(done.sort()).toEqual(["ok-1", "ok-2"]);

  // composeMiddleware in a request scope
  const order: string[] = [];
  const { handle: mw } = composeMiddleware(
    async (_req, ctx, next) => {
      order.push("a:before");
      ctx.locals.tag = "ok";
      after(() => order.push("after"));
      const res = await next();
      order.push("a:after");
      return res;
    },
    async (_req, ctx, next) => {
      order.push("b:" + ctx.locals.tag + ":" + Boolean(getRequestScope()));
      return next();
    },
  );
  const request = new Request("http://a/");
  const res = await runRequestScope({ request, locals: {} }, ({ locals }) =>
    mw(request, { cookies: new Bun.CookieMap(), locals }, async () => new Response("hi")),
  );
  expect(res instanceof Response && (await res.text())).toBe("hi");
  await drainPendingAfter(1000);
  expect(order).toEqual(["a:before", "b:ok:true", "a:after", "after"]);
});

test.each(["server", "observability", "server in <Defer>"])(
  "after() of bloodjet/%s holds up no answer, also when it never waits",
  async (from) => {
    const dir = mkdtempSync(join(tmpdir(), "bj-after-"));
    const [hasAnswer, said] = [join(dir, "has-answer"), join(dir, "said")];
    const module = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
    const script = `
    import { existsSync, writeFileSync } from "node:fs";
    import { after, runRequestScope } from ${module("core/request-scope.ts")};
    import { start } from ${module("server/serve.ts")};
    import { after as afterOfLog, initObservability } from ${module("batteries/observability.ts")};
    /** Keeps the whole process busy until the visitor has the answer, or for five seconds. */
    const work = () => {
      const end = Date.now() + 5000;
      while (!existsSync(${JSON.stringify(hasAnswer)}) && Date.now() < end);
      writeFileSync(${JSON.stringify(said)}, Date.now() < end ? "the answer came first" : "the answer waited");
    };
    const obs = await initObservability({}, { silent: true, health: false }, "prod");
    globalThis.work = work;
    const inDefer = ${JSON.stringify(from)}.includes("Defer") && (await start(${JSON.stringify(dir)}, 0));
    const answers = {
      server: (request) => runRequestScope({ request, locals: {} }, async () => (after(work), new Response("Thanks"))),
      observability: obs.wrap((request) =>
        runRequestScope({ request, locals: {} }, async () => (afterOfLog(work), new Response("Thanks")))),
    };
    console.log((inDefer || Bun.serve({ port: 0, fetch: answers[${JSON.stringify(from)}] })).url.href);`;
    if (from.includes("Defer")) {
      const page = `import { Defer } from ${module("index.tsx")};
      import { after } from ${module("core/request-scope.ts")};
      const Late = async () => (await Bun.sleep(1), after(globalThis.work), <b>Thanks</b>);
      export default { visitor: null, pages: [{ path: "/", render: ({ request }) => request && <Defer fallback="Wait">{Late}</Defer> }] };`;
      writeFileSync(join(dir, "site.tsx"), page);
      await publish(dir, { json: true });
    }
    const site = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    try {
      const { value } = await site.stdout.getReader().read();
      expect(await (await fetch(new TextDecoder().decode(value).trim())).text()).toContain("Thanks");
      writeFileSync(hasAnswer, "");
      while (!existsSync(said) || !readFileSync(said, "utf8")) await Bun.sleep(5);
      expect(readFileSync(said, "utf8")).toBe("the answer came first");
    } finally {
      site.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20_000,
);

test("after() starts once the page has gone out, with all its parts, or once what is kept for everybody is made", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-after-"));
  const module = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
  const site = `import { Defer } from ${module("index.tsx")};
    import { after, cached, getRequest } from ${module("server/public-server.ts")};
    const steps = globalThis.afterSteps;
    const note = (step) => { steps.push(step); };
    const Part = ({ ms }) => <Defer fallback="Wait">{async () => {
      await Bun.sleep(ms);
      after(() => note("after"));
      note("part");
      return <b>{ms}</b>;
    }}</Defer>;
    const load = cached("after-steps", async () => {
      after(() => { note("after"); getRequest(); });
      await Bun.sleep(20);
      note("made");
      return 1;
    });
    const page = async () => (after(() => note("after")), await Bun.sleep(20), note("made"), <p>Page</p>);
    const parts = ({ request }) => (after(() => note("after")), request && <><Part ms={1} /><Part ms={40} /></>);
    const paths = { "/": { body: "Home" }, "/shared/": { render: page, revalidate: 60 }, "/parts/": { render: parts },
      "/replaced/": { render: parts }, "/cached/": { render: async () => <p>{await load()}</p> } };
    const middleware = async (req, _ctx, next) => {
      const answer = await next();
      return req.url.includes("replaced") ? new Response("Another", answer) : answer;
    };
    export default { visitor: null, middleware, pages: Object.entries(paths).map(([path, page]) => ({ path, ...page })) };`;
  const steps: string[] = [];
  const shared = globalThis as { afterSteps?: string[] };
  shared.afterSteps = steps;
  writeFileSync(join(dir, "site.tsx"), site);
  // A stream of the site itself may never end, so only the site knows when it has.
  mkdirSync(join(dir, "api"));
  writeFileSync(
    join(dir, "api/stream.ts"),
    `import { after } from ${module("server/public-server.ts")};
    const note = (step) => { globalThis.afterSteps.push(step); };
    export const GET = () => {
      after(() => note("answer is out"));
      let parts = 0;
      return new Response(new ReadableStream({ async pull(body) {
        await Bun.sleep(20);
        if (parts++ < 2) return body.enqueue("part");
        after(() => note("after"));
        note("end");
        body.close();
      } }));
    };`,
  );
  using printed = spyOn(console, "error").mockImplementation(() => {});
  try {
    await publish(dir, { json: true });
    const server = await start(dir, 0);
    const stepsOf = async (path: string, init?: RequestInit) => {
      const answer = await fetch(new URL(path, server.url), init);
      const read = answer.text().catch(() => {});
      if (init?.signal) await Bun.sleep(20);
      return { read, steps: async () => (await read, await drainPendingAfter(1000), steps.splice(0)) };
    };
    try {
      expect(await (await stepsOf("/parts/")).steps()).toEqual(["part", "part", "after", "after", "after"]);
      expect(await (await stepsOf("/shared/")).steps()).toEqual(["made", "after"]);
      expect(await (await stepsOf("/cached/")).steps()).toEqual(["made", "after"]);
      expect(await (await stepsOf("/api/stream")).steps()).toEqual(["answer is out", "end", "after"]);
      expect(printed.mock.calls.join()).toContain("Cannot access getRequest() inside cached()");
      // Nobody reads the parts of a page that middleware didn't send, or of one whose visitor has left.
      const plain = { "accept-encoding": "identity" };
      expect(await (await stepsOf("/replaced/", { headers: plain })).steps()).toContain("after");
      // Its parts are still made.
      await Bun.sleep(60);
      steps.length = 0;
      const visitor = new AbortController();
      const left = await stepsOf("/parts/", { signal: visitor.signal });
      expect(steps).toEqual(["part"]);
      visitor.abort();
      await left.read;
      while (!steps.includes("after")) await Bun.sleep(1);
    } finally {
      await server.stop(true);
    }
  } finally {
    delete shared.afterSteps;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("functions given to after() that never finish are named in the log once, before they fill the memory", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const { promise: service, resolve: answer } = Promise.withResolvers<void>();
  const visit = () => runRequestScope({ request: new Request("http://a/"), locals: {} }, () => after(() => service));
  const warnings = () => warn.mock.calls.filter(([text]) => String(text).includes("after()"));
  try {
    for (let i = 0; i < 900; i++) visit();
    await Bun.sleep(1);
    expect(warnings()).toEqual([]);
    for (let i = 0; i < 1200; i++) visit();
    await Bun.sleep(1);
    expect(warnings()).toHaveLength(1);
    expect(await drainPendingAfter(1)).toBe(2100);
  } finally {
    answer();
    warn.mockRestore();
  }
  expect(await drainPendingAfter(1000)).toBe(0);
});

test("AtomicStore GCRA: 100 parallel checks allow exactly N, a full store still counts, and SQLite cold-opens across 8 processes with bounded expiry cleanup", async () => {
  const N = 10;
  const mem = memoryAtomicStore({ maxCounters: 5 });
  const hits = await Promise.all(
    Array.from({ length: 100 }, () => mem.gcra([{ key: "ip:1", limit: N, windowMs: 60_000 }])),
  );
  expect(hits.filter((r) => r[0]!.allowed)).toHaveLength(N);

  for (let i = 2; i <= 5; i++) await mem.gcra([{ key: `ip:${i}`, limit: N, windowMs: 60_000 }]);
  const sixth = await Promise.all(
    Array.from({ length: 100 }, () => mem.gcra([{ key: "ip:6", limit: N, windowMs: 60_000 }])),
  );
  expect(sixth.filter((r) => r[0]!.allowed)).toHaveLength(N);
  expect(mem.size).toBe(5);
  mem.reset("ip:1");
  expect((await mem.gcra([{ key: "ip:1", limit: N, windowMs: 60_000 }]))[0]!.allowed).toBe(true);

  const { Database } = await import("bun:sqlite");
  const coldPath = `${dataFolder}/limits/cold.sqlite`;
  try {
    const coldScript = `
      import { sqliteAtomicStore } from ${JSON.stringify(import.meta.dir + "/../src/core/atomic-store.ts")};
      const store = sqliteAtomicStore("cold");
      let allowed = 0;
      for (let i = 0; i < 25; i++) if (store.gcra([{ key: "cold:k", limit: ${N}, windowMs: 60_000 }])[0].allowed) allowed++;
      store.close!();
      console.log(allowed);
    `;
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn([process.execPath, "-e", coldScript], { stdout: "pipe", stderr: "pipe" }),
    );
    const outs = await Promise.all(
      procs.map(async (p) => {
        const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        expect(await p.exited, err).toBe(0);
        return Number(out.trim());
      }),
    );
    expect(outs.reduce((a, b) => a + b, 0)).toBe(N);

    const grow = sqliteAtomicStore("cold");
    const old = Date.now() - 1_000_000;
    for (let i = 0; i < 200; i++) grow.gcra([{ key: `old:${i}`, limit: 10, windowMs: 1000 }], old);
    for (let i = 0; i < 5; i++) grow.gcra([{ key: `fresh:${i}`, limit: 10, windowMs: 60_000 }]);
    grow.close!();
    const checkDb = new Database(coldPath);
    const count = checkDb.query<{ c: number }, []>("SELECT count(*) c FROM _bj_counters").get()!.c;
    checkDb.close();
    expect(count).toBeLessThan(20);
  } finally {
    await rm(coldPath, { force: true });
    await rm(coldPath + "-wal", { force: true });
    await rm(coldPath + "-shm", { force: true });
  }
}, 25_000);

import { REDIS_BIN, skipIfNoRedis } from "./_platform";

test.skipIf(skipIfNoRedis("shared redisAtomicStore"))(
  "redisAtomicStore executes atomic GCRA Lua against a real Redis server",
  async () => {
    let proc: Bun.Subprocess | undefined;
    let url = Bun.env.REDIS_URL;
    if (!url) {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port!;
      await probe.stop(true);
      proc = Bun.spawn(
        [REDIS_BIN!, "--port", String(port), "--save", "", "--appendonly", "no", "--loglevel", "warning"],
        { stdout: "ignore", stderr: "pipe" },
      );
      url = `redis://127.0.0.1:${port}`;
      for (let i = 0; i < 40; i++) {
        try {
          const c = new Bun.RedisClient(url);
          await c.send("PING", []);
          c.close();
          break;
        } catch {
          await Bun.sleep(25);
        }
      }
    }
    const client = new Bun.RedisClient(url);
    try {
      const store = redisAtomicStore(
        client as unknown as { send(cmd: string, args: (string | number)[]): Promise<unknown> },
      );
      const key = "test:" + Bun.randomUUIDv7();
      const hits = await Promise.all(
        Array.from({ length: 100 }, () => store.gcra([{ key, limit: 10, windowMs: 60_000 }])),
      );
      expect(hits.filter((r) => r[0]!.allowed)).toHaveLength(10);
      await store.reset(key);
      expect((await store.gcra([{ key, limit: 10, windowMs: 60_000 }]))[0]!.allowed).toBe(true);
    } finally {
      client.close();
      if (proc) {
        proc.kill("SIGTERM");
        await proc.exited;
      }
    }
  },
  25_000,
);
