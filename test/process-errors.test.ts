import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";
import { skipIfNoChromium, skipIfNoUnixSignals } from "./_platform";
import { createTempTracker, freePort, waitUntilReady } from "./security/helpers";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const SHORT_WAITS = resolve(import.meta.dir, "security/short-waits.ts");
const { mkProject, cleanup } = createTempTracker();
afterAll(cleanup);

/** What a route does with the body 300 ms after the request came, when the visitor has hung up. */
const READS = {
  "a child process": `Bun.spawn(["cat"], { stdin: req.body, stdout: "ignore" }).exited`,
  "a child process with a copy": `(req.clone(), Bun.spawn(["cat"], { stdin: req.body, stdout: "ignore" }).exited)`,
  "a Node stream": `new Promise((done) => Readable.fromWeb(req.body).pipe(createWriteStream("/dev/null")).on("close", done))`,
  "a promise that nobody waits for": `void req.text().then((text) => text.length)`,
};
const THROWS = {
  timer: `setTimeout(() => { throw new Error("in a timer"); })`,
  promise: `void Promise.reject(new Error("in a promise"))`,
  // A visitor can send this, and a route may throw what it got.
  "no error": `void Promise.reject(JSON.parse('{"stack":{"toString":1}}'))`,
};
const cases = (all: Record<string, string>) =>
  Object.entries(all).map(([name, code]) => `if (name === ${JSON.stringify(name)}) return ${code};`);

const FILES = {
  "site.tsx": `export default {
    visitor: null, pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }],
    onShutdown: () => console.log("closed the database"),
  };`,
  "api/pid.ts": `export const GET = () => new Response(String(process.pid));`,
  "api/read/[name].ts": `
    import { createWriteStream } from "node:fs";
    import { Readable } from "node:stream";
    const read = (name, req) => { ${cases(READS).join("\n")} };
    export const POST = async (req, { params }) => {
      await Bun.sleep(300);
      await read(decodeURIComponent(params.name), req);
      return new Response("read");
    };`,
  "api/throw/[name].ts": `
    const fail = (name) => { ${cases(THROWS).join("\n")} };
    export const GET = (_req, { params }) => (fail(decodeURIComponent(params.name)), new Response("still answered"));`,
  // Holds the body and waits for a callback that throws before it can say so.
  "api/stuck.ts": `export const POST = async (req) => {
    const body = await req.bytes();
    await new Promise((done) => setTimeout(() => { throw new Error("before " + body.byteLength + done); }));
  };`,
  "api/held.ts": `export const GET = (req) => {
    if (req.url.endsWith("?after-gc")) Bun.gc(true);
    return new Response(String(globalThis.places.reduce((sum, { heldBytes }) => sum + heldBytes, 0)));
  };`,
};

type Options = { files?: Record<string, string>; env?: Record<string, string>; preload?: string; args?: string[] };

/** A site that runs until the test is over. */
async function run(command: "dev" | "start", { files = {}, env = {}, preload, args = [] }: Options = {}) {
  const root = await mkProject("process-errors", { ...FILES, ...files });
  const port = freePort();
  const options = {
    cwd: root,
    env: { ...process.env, NODE_ENV: "", WORKERS: "", HOST: "127.0.0.1", PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  } as const;
  if (command === "start") expect(await Bun.spawn([process.execPath, CLI, "build", "."], options).exited).toBe(0);
  const flags = preload ? ["--preload", preload] : [];
  const server = Bun.spawn([process.execPath, ...flags, CLI, command, ".", ...args], {
    ...options,
    env: { ...options.env, ...env },
  });
  const output = Promise.all([new Response(server.stdout).text(), new Response(server.stderr).text()]);
  const get = async (path: string) => await (await fetch(`http://127.0.0.1:${port}${path}`)).text();
  return {
    root,
    server,
    port,
    get,
    ready: () => waitUntilReady(server, port, "/"),
    /** All that it printed, once it has ended. */
    printed: async () => (await output).join("\n"),
    async stop() {
      server.kill("SIGTERM");
      return await server.exited;
    },
    async [Symbol.asyncDispose]() {
      server.kill("SIGKILL");
      await server.exited;
    },
  };
}

async function hangUp(port: number, path: string): Promise<void> {
  const visitor = connect({ host: "127.0.0.1", port });
  visitor.on("error", () => {});
  visitor.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 1000000\r\n\r\n`);
  await Bun.sleep(150);
  visitor.destroy();
}

const SERVERS: [string, "dev" | "start", Options][] = [
  ["start", "start", {}],
  [
    "start with observability",
    "start",
    { files: { "site.tsx": FILES["site.tsx"].replace("{", "{ observability: true,") } },
  ],
  ["start behind Blood", "start", { args: ["--engine", "blood"] }],
  ["dev", "dev", {}],
];

describe.concurrent.each(SERVERS)("%s", (_name, command, options) => {
  test("goes on after errors that nobody caught, says so, and still stops as it should", async () => {
    await using site = await run(command, options);
    await site.ready();
    const pid = await site.get("/api/pid");

    await Promise.all(Object.keys(READS).map((name) => hangUp(site.port, `/api/read/${encodeURIComponent(name)}`)));
    for (const name of Object.keys(THROWS))
      expect(await site.get(`/api/throw/${encodeURIComponent(name)}`)).toBe("still answered");
    await Bun.sleep(600);

    expect(await site.get("/api/pid")).toBe(pid);
    if (skipIfNoUnixSignals("process errors")) return;
    const code = await site.stop();
    const printed = await site.printed();
    if (command === "start") {
      expect(code).toBe(0);
      expect(printed).toContain("closed the database");
    }
    for (const text of ["in a timer", "in a promise"]) expect(printed.split(`Error: ${text}`)).toHaveLength(2);
    if (command === "start") expect(printed).toMatch(/An error that can't be shown as text|\[object Object\]/);
  }, 60_000);
});

test.concurrent("a visitor who causes one error after the other doesn't fill the log", async () => {
  await using site = await run("start");
  await site.ready();
  for (let visit = 0; visit < 200; visit++) await site.get("/api/throw/promise");
  site.server.kill("SIGKILL");
  expect((await site.printed()).split("Error: in a promise")).toHaveLength(11);
}, 60_000);

test.concurrent("the body of a request that never ends is no longer counted", async () => {
  await using site = await run("start", { preload: SHORT_WAITS });
  await site.ready();
  const controller = new AbortController();
  const stuck = Array.from({ length: 5 }, () =>
    fetch(`http://127.0.0.1:${site.port}/api/stuck`, {
      method: "POST",
      body: new Uint8Array(5_000_000),
      signal: controller.signal,
    }).catch(() => "gone"),
  );
  while (Number(await site.get("/api/held")) === 0) await Bun.sleep(5);
  controller.abort();
  expect(await Promise.all(stuck)).toEqual(Array(5).fill("gone"));
  while (Number(await site.get("/api/held?after-gc")) > 0) await Bun.sleep(50);
}, 30_000);

test.concurrent("the browser check lists it", async () => {
  if (skipIfNoChromium("uncaught errors in check")) return;
  const page = `{ path: "/late/", meta: { title: "Late" }, render: () => (${THROWS.promise}, <main>Late</main>) }`;
  const root = await mkProject("process-errors", { "site.tsx": FILES["site.tsx"].replace("[", `[${page}, `) });
  const check = `import { auditSite } from ${JSON.stringify(resolve(import.meta.dir, "../src/check/check.ts"))};
    console.log(JSON.stringify((await auditSite(".", { browser: true })).issues));`;
  const { stdout } = Bun.spawn([process.execPath, "-e", check], { cwd: root, stdout: "pipe", stderr: "ignore" });
  const lastLine = (await new Response(stdout).text()).trim().split("\n").at(-1)!;
  const issues: { kind: string; detail: string; sourceFile: string }[] = JSON.parse(lastLine);
  const uncaught = issues.filter(({ kind }) => kind === "uncaught-error");
  expect(uncaught).toHaveLength(1);
  expect(uncaught[0]!.detail).toContain("in a promise");
  expect(uncaught[0]!.sourceFile).toBe("site.tsx");
}, 60_000);

describe.concurrent("when a callback throws and what everybody waits for never comes", () => {
  // The file says whether it hangs. Each page counts how often it was made.
  const files = {
    "make.ts": `import { existsSync } from "node:fs";
      import { notFound } from "bloodjet";
      const times = {};
      export const make = async (name) => {
        const count = (times[name] = (times[name] ?? 0) + 1);
        if (existsSync("hangs")) await new Promise(() => setTimeout(() => { throw new Error("before it was done"); }));
        if (process.env.PORT_SERVES && (name === "slow" || (name.startsWith("first-is-slow") && count === 1))) await Bun.sleep(13_300);
        if (name.endsWith("then-gone") && count > 1) throw notFound;
        return "copy " + count;
      };`,
    "down.ts": `const fail = () => { throw new Error("store is down"); };
      export const down = { get: fail, set: fail, delete: fail, deleteByTag: fail };`,
    "site.tsx": `import { cached } from "bloodjet/server";
      import { make } from "./make";
      import { down } from "./down";
      const value = cached("value", () => make("cached"), { ttl: 1, swr: 600 });
      const downValue = cached("down", () => make("down"), { store: down });
      const page = (path, load, options) =>
        ({ path, meta: { title: "Page" }, render: async () => <main>{await load()}</main>, ...options });
      export default {
        visitor: null,
        pages: [
          { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
          page("/shared/", () => make("shared"), { revalidate: 1 }),
          page("/slow/", () => make("slow"), { revalidate: 600 }),
          page("/first-is-slow/", () => make("first-is-slow"), { revalidate: 600 }),
          page("/first-is-slow-then-gone/", () => make("first-is-slow-then-gone"), { revalidate: 600 }),
          page("/cached/", value),
          page("/store-down/", downValue),
        ],
      };`,
  };
  const start = async () => {
    const site = await run("start", { files, preload: SHORT_WAITS, env: { PORT_SERVES: "1" } });
    await site.ready();
    const copy = async (path: string) => (await site.get(path)).match(/copy \d+/)?.[0] ?? "no copy";
    const hang = async (hangs: boolean) => {
      if (hangs) await Bun.write(`${site.root}/hangs`, "");
      else rmSync(`${site.root}/hangs`);
    };
    return { site, copy, hang };
  };

  test.each(["/shared/", "/cached/", "/store-down/"])(
    "the first ones of %s see an error page, and the next one tries again",
    async (path) => {
      const { site, copy, hang } = await start();
      await using _ = site;
      await hang(true);
      const waiting = Array.from({ length: 3 }, () => fetch(`http://127.0.0.1:${site.port}${path}`));
      await Bun.sleep(500);
      await hang(false);
      expect((await Promise.all(waiting)).map(({ status }) => status)).toEqual([500, 500, 500]);
      expect(await copy(path)).toBe("copy 2");
      site.server.kill("SIGKILL");
      expect(await site.printed()).toContain(
        `Gave up on ${path === "/shared/" ? path : path === "/cached/" ? "value" : "down"}`,
      );
    },
    60_000,
  );

  test.each(["/shared/", "/cached/"])(
    "visitors of %s get the old copy, and a later one starts a new refresh",
    async (path) => {
      const { site, copy, hang } = await start();
      await using _ = site;
      expect(await copy(path)).toBe("copy 1");
      await Bun.sleep(1200);
      await hang(true);
      for (let visit = 0; visit < 5; visit++) expect(await copy(path)).toBe("copy 1");
      await Bun.sleep(300);
      await hang(false);
      const startedAt = performance.now();
      while ((await copy(path)) === "copy 1") {
        expect(performance.now() - startedAt).toBeLessThan(25_000);
        await Bun.sleep(250);
      }
      expect(await copy(path)).toBe("copy 3");
    },
    60_000,
  );

  test("a page that is only slow is kept once it is done, unless a newer one is there or found nothing", async () => {
    const { site, copy } = await start();
    await using _ = site;
    const first = await Promise.all(
      ["slow", "first-is-slow", "first-is-slow-then-gone"].map((name) =>
        fetch(`http://127.0.0.1:${site.port}/${name}/`),
      ),
    );
    expect(first.map(({ status }) => status)).toEqual([500, 500, 500]);
    expect(await copy("/first-is-slow/")).toBe("copy 2");
    expect(await copy("/first-is-slow-then-gone/")).toBe("no copy");
    await Bun.sleep(1500);
    expect(await copy("/slow/")).toBe("copy 1");
    expect(await copy("/first-is-slow/")).toBe("copy 2");
    expect(await copy("/first-is-slow-then-gone/")).toBe("no copy");
  }, 60_000);
});

describe.concurrent("still ends the process", () => {
  const failing = `setTimeout(() => { throw new Error("no database"); }); await Bun.sleep(100);`;

  test.each(["", "2"])(
    "an error while the site starts, with WORKERS=%p",
    async (WORKERS) => {
      const files = { "site.tsx": `if (process.env.FAILS) { ${failing} }\n${FILES["site.tsx"]}` };
      await using site = await run("start", { files, env: { FAILS: "1", WORKERS } });
      expect(await site.server.exited).toBeGreaterThan(0);
      expect(await site.printed()).toContain("no database");
    },
    60_000,
  );

  test("a handler of the site that wants it to", async () => {
    const handler = `process.on("uncaughtException", () => process.exit(7));\n`;
    await using site = await run("start", { files: { "site.tsx": handler + FILES["site.tsx"] } });
    await site.ready();
    await site.get("/api/throw/timer").catch(() => {});
    expect(await site.server.exited).toBe(7);
  }, 60_000);
});
