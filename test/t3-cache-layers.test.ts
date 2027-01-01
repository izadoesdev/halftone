import { afterAll, beforeAll, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { replaceFile } from "../src/core/local-file";
import { skipIfNoRedis } from "./_platform";
import { startOwnRedis } from "./_redis";
import {
  createTempTracker,
  freePort,
  mulberry32,
  pick,
  shorterLists,
  smallestCase,
  testSeeds,
  waitUntilReady,
  withoutFormSignature,
} from "./security/helpers";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const READ_ALL_HEADERS = resolve(import.meta.dir, "security/read-all-headers.ts");
const STEPS_PER_SEED = Number(Bun.env.BLOODJET_STEPS ?? 100);
const { mkTmp, mkProject, cleanup } = createTempTracker();

/**
 * Every render reads the data file, so a page without any cache would always show its current versions. A loader reads
 * first and then waits while its item is held: that is a slow render that started before a change.
 */
const SITE = `
  import { readFileSync } from "node:fs";
  import { personal } from "bloodjet";
  import { Component, createContext } from "preact";
  import { useContext } from "preact/hooks";
  import { fail, formAction } from "bloodjet/forms";
  import Panel from "./panel";
  import { build } from "./build";
  import { cached, memoryCacheStore, redisCacheStore, sqliteCacheStore } from "bloodjet/server";

  const read = () => JSON.parse(readFileSync(Bun.env.DATA_FILE, "utf8"));
  const readItem = async (id) => {
    const { versions } = read();
    while (read().held.includes(id)) await Bun.sleep(2);
    // Two visitors share one load, so it may only fail while the database is down for both of them.
    if (read().failing.includes(id)) throw new Error("The database is down");
    return "item-" + id + "-" + (versions[id] ?? 0);
  };
  const loadItem = cached("item", readItem, { ttl: 300, tags: (id) => ["item-" + id] });
  const loadList = cached("list", async () => (await loadItem("a")) + " " + (await loadItem("b")), { ttl: 300 });
  // Neither says what is in it, and a page adds a layer of its own.
  const loadDeep = cached("deep", async () => (await Promise.all([loadList(), loadItem("c")])).join(" "), { ttl: 300, tags: ["deep"] });
  const user = (cookies) => "user-" + (cookies.get("user") ?? "nobody");

  /** Made once for every visitor. Each part writes the visitor down on itself, and shows what it finds from before. */
  const Visitor = createContext("nobody");
  const Note = (props) => {
    const earlier = props.note;
    props.note = useContext(Visitor);
    return <i>{earlier}</i>;
  };
  const SlowNote = async (props) => {
    const visitor = useContext(Visitor);
    await Bun.sleep(1);
    const earlier = props.note;
    props.note = visitor;
    return <i>{earlier}</i>;
  };
  const List = (props) => {
    const earlier = [...props.children];
    props.children.push(useContext(Visitor));
    return <i>{earlier}</i>;
  };
  class Remembers extends Component {
    static contextType = Visitor;
    componentWillMount() {
      this.setState({ visitor: this.context });
    }
    render() {
      return <i>{this.state.visitor === this.context ? "" : this.state.visitor}</i>;
    }
  }
  const PassesOn = ({ children }) => <div>{children}</div>;
  const madeOnce = (
    <div>
      <Note note={undefined} /><SlowNote /><Remembers />
      <List><Note /><Remembers /></List>
      <PassesOn><Note /></PassesOn>
      <Panel><Note /><List>a<b>b</b></List></Panel>
    </div>
  );
  const For = ({ visitor }) => <Visitor.Provider value={visitor}>{madeOnce}</Visitor.Provider>;

  const Account = personal("t3-account", (_props, { cookies }) => <b>{user(cookies)}<For visitor={user(cookies)} /></b>);
  const Basket = personal("t3-basket", async (_props, { cookies }) => <b>{user(cookies)} {await loadDeep()}</b>);
  const Name = personal("t3-name", (_props, { cookies }) => <b>{user(cookies)}</b>);

  const Main = ({ children }) => <main>{build} {children}</main>;

  const stores = {
    small: () => memoryCacheStore({ maxEntries: 3 }),
    sqlite: () => sqliteCacheStore("main"),
    redis: () => redisCacheStore(Bun.env.REDIS_URL, { prefix: Bun.env.STORE_PREFIX }),
  };
  const shared = { revalidate: 300 };
  export default {
    origin: "https://own.example",
    cache: stores[Bun.env.STORE]?.(),
    middleware: { match: "/private/", handle: (request, context, next) => next() },
    visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
      { path: "/item/[id]/", meta: { title: "Item" }, ...shared, render: async ({ params }) => <Main>{await loadItem(params.id)}</Main> },
      { path: "/list/", meta: { title: "List" }, ...shared, render: async () => <Main>{await loadList()}<For visitor="user-of-shared-page" /></Main> },
      { path: "/deep/", meta: { title: "Deep" }, ...shared, render: async () => <Main>{await loadDeep()}</Main> },
      { path: "/basket/", meta: { title: "Basket" }, ...shared, render: () => <Main><Basket /></Main> },
      { path: "/direct/", meta: { title: "Direct" }, ...shared, tags: ["item-direct"], render: async () => <Main>{await readItem("direct")}</Main> },
      {
        path: "/account/",
        meta: { title: "Account" },
        ...shared,
        render: async () => <Main>{await loadItem("a")} <Account /></Main>,
      },
      {
        path: "/mixed/",
        meta: { title: "Mixed" },
        ...shared,
        render: async () => {
          const extra = Bun.env.IS_SECOND ? await loadItem("c") : "";
          return <Main>{await loadItem("a")} {extra} <Name /></Main>;
        },
      },
      { path: "/me/", meta: { title: "Me" }, render: async ({ cookies }) => <Main>{await loadItem("a")} {user(cookies)} <For visitor={user(cookies)} /></Main> },
      {
        path: "/form/",
        meta: { title: "Form" },
        ...shared,
        action: formAction((data) => (data.word === "ok" ? data : fail({ word: "wrong" })), () => undefined, { keep: ["word"] }),
        render: async ({ result }) => <Main>{await loadItem("b")} {result?.values?.word}</Main>,
      },
      {
        path: "/search/",
        meta: { title: "Search" },
        ...shared,
        cacheQuery: ["q"],
        render: async ({ searchParams }) => <Main>{await loadItem("a")} query-{searchParams.q}{searchParams.secret}</Main>,
      },
      {
        path: "/private/",
        meta: { title: "Private" },
        ...shared,
        render: async () => <Main>{await loadItem("b")}</Main>,
      },
    ],
  };`;

const FILES = {
  "site.tsx": SITE,
  "panel.tsx": `"use client";
    export default ({ children }) => <section>{children}</section>;`,
  "api/changed.ts": `import { revalidate, revalidateTag } from "bloodjet/server";
    export const POST = async (req) => {
      const { path, tag, mode } = await req.json();
      await (path ? revalidate(path, mode) : revalidateTag(tag, mode));
      return new Response();
    };`,
};

type Item = "a" | "b" | "c" | "direct";
const ITEMS: readonly Item[] = ["a", "b", "c", "direct"];
const VISITORS = [null, "alice", "bob"] as const;
type Visit = { visitor: string | null; path: string; posts?: string; isConditional?: boolean; server: number };

/** What each page shows, by the item it reads. This is the whole model: a site without a cache. */
const PAGES: {
  path: string;
  items: Item[];
  /** Read only when the second of two processes makes the page. The other one sends that page too if they share a store. */
  extraOnSecond?: Item;
  showsVisitor?: true;
  isPrivate?: true;
  query?: string;
}[] = [
  { path: "/item/a/", items: ["a"] },
  { path: "/item/b/", items: ["b"] },
  { path: "/item/c/", items: ["c"] },
  { path: "/item/a.md", items: ["a"] },
  { path: "/list/", items: ["a", "b"] },
  { path: "/deep/", items: ["a", "b", "c"] },
  { path: "/basket/", items: ["a", "b", "c"], showsVisitor: true, isPrivate: true },
  { path: "/direct/", items: ["direct"] },
  { path: "/account/", items: ["a"], showsVisitor: true, isPrivate: true },
  { path: "/mixed/", items: ["a"], extraOnSecond: "c", showsVisitor: true, isPrivate: true },
  { path: "/me/", items: ["a"], showsVisitor: true, isPrivate: true },
  { path: "/form/", items: ["b"] },
  { path: "/search/?q=one", items: ["a"], query: "query-one" },
  { path: "/search/?q=two&secret=user-alice", items: ["a"], query: "query-two" },
  { path: "/private/", items: ["b"], isPrivate: true },
];

/** Each kind keeps pages in other places: native routes, memory, a file or server that two processes share. */
type Kind = { servers: number; env: Record<string, string>; engine?: "blood"; readsAllHeaders?: true; builds?: number };
const DEPLOYMENTS: Record<string, Kind> = {
  memory: { servers: 1, env: {} },
  "memory with room for three entries": { servers: 1, env: { STORE: "small" } },
  "two workers": { servers: 1, env: { WORKERS: "2" } },
  "two processes sharing SQLite": { servers: 2, env: { STORE: "sqlite" } },
  "a deploy with two builds sharing SQLite": { servers: 2, env: { STORE: "sqlite" }, builds: 2 },
  Blood: { servers: 1, env: {}, engine: "blood" },
  "two processes sharing Redis": { servers: 2, env: { STORE: "redis" } },
};

type Step =
  | { kind: "visit"; visits: Visit[] }
  | { kind: "change"; item: Item; mode: "expire" | "stale"; server: number; during: Visit[] }
  | { kind: "fail"; item: Item; server: number }
  | { kind: "recover"; server: number }
  | { kind: "fill the cache"; server: number }
  | { kind: "restart"; server: number };

const randomVisit = (rand: () => number, pages = PAGES): Visit => {
  const { path } = pick(rand, pages);
  const visit: Visit = { visitor: pick(rand, VISITORS), path, server: Math.floor(rand() * 2) };
  if (path === "/form/" && rand() < 0.4) return { ...visit, posts: pick(rand, ["typed-one", "typed-two", "ok"]) };
  return rand() < 0.3 ? { ...visit, isConditional: true } : visit;
};

function randomStep(rand: () => number): Step {
  const server = Math.floor(rand() * 2);
  const item = pick(rand, ITEMS);
  const some = (pages = PAGES) => Array.from({ length: 1 + Math.floor(rand() * 4) }, () => randomVisit(rand, pages));
  const chance = rand();
  if (chance < 0.5) return { kind: "visit", visits: some() };
  if (chance < 0.65) return { kind: "change", item, mode: rand() < 0.7 ? "expire" : "stale", server, during: [] };
  if (chance < 0.83) {
    return {
      kind: "change",
      item,
      mode: "expire",
      server,
      during: some(PAGES.filter((p) => p.items.includes(item) || p.extraOnSecond === item)),
    };
  }
  if (chance < 0.88) return { kind: "fail", item, server };
  if (chance < 0.94) return { kind: "recover", server };
  return { kind: chance < 0.97 ? "fill the cache" : "restart", server };
}

type Data = { versions: Record<string, number>; held: Item[]; failing: Item[] };

/** The same site twice: only the name of the build, which every page shows, is different. */
let roots: string[];
beforeAll(async () => {
  roots = await Promise.all(
    [0, 1].map(async (index) => {
      const root = await mkProject("t3", { ...FILES, "build.ts": `export const build = "build-${index}";` });
      const build = Bun.spawn([process.execPath, CLI, "build", "."], {
        cwd: root,
        env: { ...process.env, DATA_FILE: "", NODE_ENV: "production" },
        stdout: "ignore",
        stderr: "pipe",
      });
      if ((await build.exited) !== 0) throw new Error(await Bun.readableStreamToText(build.stderr));
      return root;
    }),
  );
}, 60_000);
afterAll(cleanup);

/** Servers of one deployment and the data behind them. */
async function deploy({ servers: count, env, engine, readsAllHeaders, builds = 1 }: Kind) {
  const redis = env.STORE === "redis" && (await startOwnRedis());
  const folder = mkTmp("t3-data");
  const dataFile = join(folder, "data.json");
  const writeData = async (data: Data) => {
    await Bun.write(`${dataFile}.new`, JSON.stringify(data));
    await replaceFile(`${dataFile}.new`, dataFile);
  };
  const ports = Array.from({ length: count }, freePort);
  const processes: Bun.Subprocess[] = [];
  const startServer = async (index: number) => {
    const preload = readsAllHeaders ? ["--preload", READ_ALL_HEADERS] : [];
    const options = engine ? ["--engine", engine] : [];
    const child = Bun.spawn([process.execPath, ...preload, CLI, "start", ".", ...options], {
      cwd: roots[index % builds]!,
      env: {
        ...process.env,
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: String(ports[index]),
        WORKERS: "1",
        DATA_FILE: dataFile,
        IS_SECOND: index === 1 ? "yes" : "",
        BLOODJET_DATA_DIR: join(folder, "data"),
        STORE_PREFIX: folder,
        REDIS_URL: redis ? redis.url : "",
        ...env,
      },
      stdout: "ignore",
      stderr: "pipe",
    });
    processes[index] = child;
    await waitUntilReady(child, ports[index]!, "/");
  };
  const stopServer = async (index: number) => {
    processes[index]!.kill("SIGTERM");
    await processes[index]!.exited;
  };
  await writeData({ versions: {}, held: [], failing: [] });
  await Promise.all(ports.map((_, index) => startServer(index)));
  return {
    writeData,
    isSecond: (server: number) => server % count === 1,
    /** Two builds that use one store each keep their own pages. */
    isPageShared: count > 1 && builds === 1,
    buildOf: (server: number) => `build-${(server % count) % builds}`,
    request: (server: number, path: string, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${ports[server % count]}${path}`, { redirect: "manual", keepalive: false, ...init }),
    restart: async (server: number) => {
      await stopServer(server % count);
      await startServer(server % count);
    },
    stop: async () => {
      await Promise.all(ports.map((_, index) => stopServer(index)));
      if (redis) await redis.stop();
    },
  };
}

type Running = Awaited<ReturnType<typeof deploy>>;

/** Runs the steps and returns the first answer that a site without a cache could not have given. */
async function findProblem(deployment: Kind, steps: Step[]): Promise<string | null> {
  const running = await deploy(deployment);
  try {
    return await runSteps(running, steps);
  } finally {
    await running.stop();
  }
}

async function runSteps(
  { request, writeData, restart, buildOf, isSecond, isPageShared }: Running,
  steps: Step[],
): Promise<string | null> {
  const data: Data = { versions: Object.fromEntries(ITEMS.map((item) => [item, 0])), held: [], failing: [] };
  /** Versions a visitor may still see. Only a change that asks for "stale" leaves more than one. */
  const allowed = Object.fromEntries(ITEMS.map((item) => [item, new Set([0])])) as Record<Item, Set<number>>;
  const factsByTag = new Map<string, string[]>();
  const lastTag = new Map<string, string>();
  let pagesChecked = 0;

  const visit = async (
    { visitor, path, posts, isConditional, server }: Visit,
    allowedVersions: Record<Item, Set<number>>,
  ): Promise<string | null> => {
    const page = PAGES.find((candidate) => candidate.path === path)!;
    const headers = new Headers(visitor ? { Cookie: `user=${visitor}` } : {});
    const knownTag = isConditional ? lastTag.get(path) : undefined;
    if (knownTag) headers.set("If-None-Match", knownTag);
    if (posts) headers.set("Origin", "https://own.example");
    const init = posts ? { method: "POST", headers, body: new URLSearchParams({ word: posts }) } : { headers };
    const response = await request(server, path, init);
    const text = await response.text();
    const { status } = response;
    const items = isSecond(server) && page.extraOnSecond ? [page.extraOnSecond, ...page.items] : page.items;
    const isFailing = items.some((item) => data.failing.includes(item));
    // A personal part that fails leaves its place empty, and the page around it is still sent.
    const isPartMissing = path === "/basket/" && status === 200 && !text.includes("user-");
    if ((status === 500 || isPartMissing) && isFailing) return null;
    if (posts === "ok") return status === 303 ? null : `a good form answered ${status}`;
    if (status !== (knownTag && status === 304 ? 304 : posts ? 422 : 200)) return `status ${status}`;

    const tag = response.headers.get("etag");
    const facts =
      status === 304
        ? factsByTag.get(`${path} ${knownTag}`)!
        : (text.match(/\b(?:build|item|user|query|typed)-[\w-]+/g) ?? []);
    if (tag && status === 200) {
      factsByTag.set(`${path} ${tag}`, facts);
      lastTag.set(path, tag);
    }
    const shown = facts
      .filter((fact) => !fact.startsWith("item-"))
      .sort()
      .join(" ");
    const expected = [
      buildOf(server),
      ...(page.showsVisitor ? [`user-${visitor ?? "nobody"}`] : []),
      ...(page.query ? [page.query] : []),
      ...(posts ? [posts] : []),
    ];
    if (shown !== expected.sort().join(" ")) return `shows "${shown}" instead of "${expected.join(" ")}"`;
    const shownItems = facts
      .filter((fact) => fact.startsWith("item-"))
      .map((fact) => fact.slice("item-".length).split("-"));
    const maySee = [items];
    if (isPageShared && page.extraOnSecond) maySee.push(page.items, [page.extraOnSecond, ...page.items]);
    const seen = shownItems.map(([item]) => item).sort();
    if (!maySee.some((list) => [...list].sort().join() === seen.join()))
      return `shows the items "${shownItems.join(" ")}"`;
    for (const [item, version] of shownItems) {
      const versions = allowedVersions[item as Item];
      if (!versions.has(Number(version)))
        return `shows version ${version} of ${item}, not ${[...versions].join(" or ")}`;
    }
    const cacheControl = response.headers.get("cache-control") ?? "";
    if ((page.isPrivate || posts) && cacheControl !== "private, no-store")
      return `is private but says "${cacheControl}"`;
    if (response.headers.has("set-cookie")) return "sets a cookie";
    pagesChecked++;
    return null;
  };
  const visitAll = async (visits: Visit[], allowedVersions = allowed): Promise<string | null> => {
    const problems = await Promise.all(visits.map((one) => visit(one, allowedVersions)));
    const found = problems.findIndex(Boolean);
    return found < 0 ? null : `${JSON.stringify(visits[found])} ${problems[found]}`;
  };
  const invalidate = async (item: Item, mode: "expire" | "stale", server: number) => {
    // A page that reads the database itself can be named by its path as well as by its tag.
    const byPath = item === "direct" && data.versions[item]! % 2 === 1;
    const body = JSON.stringify(byPath ? { path: "/direct/", mode } : { tag: `item-${item}`, mode });
    const { status } = await request(server, "/api/changed", {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", Origin: "https://own.example" },
    });
    if (status !== 200) throw new Error(`Invalidation answered ${status}`);
  };

  const runStep = async (step: Step): Promise<string | null> => {
    switch (step.kind) {
      case "visit":
        return visitAll(step.visits);
      case "change": {
        const { item, mode, server, during } = step;
        const isSlow = during.length > 0;
        if (isSlow) {
          data.held = [item];
          await writeData(data);
          await invalidate(item, "expire", server);
        }
        const early = visitAll(during);
        if (isSlow) await Bun.sleep(20);
        data.versions[item]!++;
        await writeData(data);
        allowed[item].add(data.versions[item]!);
        await invalidate(item, mode, server);
        // The same visits again, while the slow renders from before the change still run.
        const late = visitAll(during, { ...allowed, [item]: new Set([data.versions[item]!]) });
        if (isSlow) await Bun.sleep(20);
        data.held = [];
        await writeData(data);
        const problem = (await early) ?? (await late);
        if (mode === "expire") allowed[item] = new Set([data.versions[item]!]);
        return problem;
      }
      case "fail":
        data.failing = [...data.failing, step.item];
        await writeData(data);
        await invalidate(step.item, "expire", step.server);
        allowed[step.item] = new Set([data.versions[step.item]!]);
        return null;
      case "recover":
        data.failing = [];
        await writeData(data);
        return null;
      case "fill the cache": {
        const others = Array.from({ length: 300 }, (_, i) => `/item/other${i}/`);
        for (let i = 0; i < others.length; i += 30) {
          await Promise.all(others.slice(i, i + 30).map(async (path) => (await request(step.server, path)).text()));
        }
        return null;
      }
      case "restart":
        await restart(step.server);
        return null;
    }
  };

  /** A change marked "stale" may show the old version while the new one renders, but not for good. */
  const everythingBecomesCurrent = async (): Promise<string | null> => {
    await runStep({ kind: "recover", server: 0 });
    for (const item of ITEMS) allowed[item] = new Set([data.versions[item]!]);
    const visits = PAGES.flatMap(({ path }) => [0, 1].map((server) => ({ visitor: null, path, server })));
    let problem: string | null = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      problem = await visitAll(visits);
      if (!problem) return null;
      await Bun.sleep(20);
    }
    return `step ${steps.length} (the end, 2 seconds later): ${problem}`;
  };

  for (const [index, step] of steps.entries()) {
    const problem = await runStep(step);
    if (problem) return `step ${index + 1} (${step.kind}): ${problem}`;
  }
  if (steps.length >= STEPS_PER_SEED) expect(pagesChecked).toBeGreaterThan(STEPS_PER_SEED / 4);
  return everythingBecomesCurrent();
}

/** Leaves out steps, or one of several visits in a step. */
const simplerSteps = (steps: Step[]): Step[][] => [
  ...shorterLists(steps),
  ...steps.flatMap((step, i) =>
    step.kind === "visit" && step.visits.length > 1
      ? step.visits.map((_, v) => steps.with(i, { ...step, visits: step.visits.toSpliced(v, 1) }))
      : [],
  ),
];

for (const [name, deployment] of Object.entries(DEPLOYMENTS)) {
  const isSkipped = deployment.env.STORE === "redis" && skipIfNoRedis("a cache that two servers share");
  test.concurrent.skipIf(isSkipped).each(testSeeds())(
    `every answer is one a site without a cache could give: ${name}, BLOODJET_SEED=%d`,
    async (seed) => {
      const rand = mulberry32(seed);
      const steps = Array.from({ length: STEPS_PER_SEED }, () => randomStep(rand));
      const problem = await findProblem(deployment, steps);
      if (!problem) return;
      console.error(`BLOODJET_SEED=${seed}, ${name}: ${problem}`);
      const upTo = steps.slice(0, Number(/^step (\d+)/.exec(problem)![1]));
      const smallest = await smallestCase(
        upTo,
        simplerSteps,
        async (fewer) => (await findProblem(deployment, fewer)) !== null,
      );
      const lines = smallest.map((step) => JSON.stringify(step)).join("\n  ");
      throw new Error(`BLOODJET_SEED=${seed}, ${name}: ${problem}\n  ${lines}`);
    },
    240_000,
  );
}

/** Dates and seconds left differ per request. */
const headersOf = ({ headers }: Response, ignored?: string): string[] =>
  [...headers]
    .filter(([name]) => !["date", "age", "x-bloodjet-cache", ignored].includes(name))
    .map((header) => withoutFormSignature(header.join(": ")));

test.each(testSeeds())(
  "a private answer has the same headers when the server reads them all, BLOODJET_SEED=%d",
  async (seed) => {
    const rand = mulberry32(seed);
    const steps = Array.from({ length: STEPS_PER_SEED }, () => randomStep(rand));
    const [usual, readsAll] = await Promise.all([
      deploy(DEPLOYMENTS.memory!),
      deploy({ servers: 1, env: {}, readsAllHeaders: true }),
    ]);
    let compared = 0;
    const both: Running = {
      ...usual,
      writeData: async (data) => void (await Promise.all([usual.writeData(data), readsAll.writeData(data)])),
      restart: async (server) => void (await Promise.all([usual.restart(server), readsAll.restart(server)])),
      request: async (...args) => {
        const [answer, other] = await Promise.all([usual.request(...args), readsAll.request(...args)]);
        // The island in a personal part gets a random id, and during a change one server can read the data a moment later.
        const isSameText = (await answer.clone().text()) === (await other.text());
        const ignored = isSameText ? undefined : "content-length";
        const isPrivate = ({ headers }: Response) => headers.get("cache-control") === "private, no-store";
        const [, path, init] = args;
        const mustBePrivate = init?.method === "POST" || PAGES.some((page) => page.path === path && page.isPrivate);
        // A shared page is not kept when its data changes while it is made, and that may happen on one server only.
        const isComparable = isPrivate(answer) && (mustBePrivate || isPrivate(other));
        if (answer.status === other.status && isComparable) {
          expect(headersOf(answer, ignored), args[1]).toEqual(headersOf(other, ignored));
          compared++;
        }
        return answer;
      },
    };
    try {
      expect(await runSteps(both, steps)).toBeNull();
      expect(compared).toBeGreaterThan(STEPS_PER_SEED / 4);
    } finally {
      await Promise.all([usual.stop(), readsAll.stop()]);
    }
  },
  240_000,
);

test("the generated steps are not trivial", () => {
  const rand = mulberry32(1);
  const kinds = new Set(Array.from({ length: 300 }, () => randomStep(rand).kind));
  expect(kinds.size).toBe(6);
});
