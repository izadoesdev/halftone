import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createRealtime } from "../src/batteries/realtime";
import { type ChannelHandle, connect } from "../src/batteries/realtime.client";
import { createSession } from "../src/batteries/session";
import { publish } from "../src/build/build";
import { randomId } from "../src/core/crypto";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { launchChrome, openPage } from "./_chrome";
import { useDataFolder } from "./_data-folder";
import { skipIfNoChromium, skipIfNoRedis } from "./_platform";
import { openCable, startOwnRedis } from "./_redis";
import { mulberry32 } from "./security/helpers";

useDataFolder();

const root = mkdtempSync(join(tmpdir(), "bj-live-session-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A site whose connections belong to a stored session. */
async function makeSite(): Promise<string> {
  const dir = mkdtempSync(join(root, "site-"));
  const from = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
  writeFileSync(join(dir, "package.json"), `{ "name": "live-site" }`);
  mkdirSync(join(dir, "api"));
  writeFileSync(
    join(dir, "live.ts"),
    `import { createRealtime } from ${from("batteries/realtime.ts")};
import { createSession } from ${from("batteries/session.ts")};
export const sessions = createSession({ store: ${JSON.stringify(basename(dir).toLowerCase())}, rolling: 0 });
export const seen = { asked: 0 };
export const rt = createRealtime({ auth: (req, cookies) => (seen.asked++, sessions.get(req, cookies)) });
export const admins = rt.channel("admins", { history: 10, authorize: ({ auth }) => auth?.role === "admin" });
export const slow = { answer: Promise.resolve(), goOn() {} };
export const staff = rt.channel("staff", {
  authorize: async ({ request }) => (await slow.answer, (await sessions.get(request))?.role === "admin"),
});
`,
  );
  writeFileSync(
    join(dir, "api/do.ts"),
    `import { admins, seen, sessions, slow, staff } from "../live";
const actions = {
  in: (ctx) => sessions.regenerate(ctx, { role: "admin" }, { userId: "ann" }),
  clear: (ctx) => sessions.clear(ctx),
  others: (ctx) => sessions.revokeAll("ann", { except: ctx }),
  view: (ctx) => sessions.get(ctx),
  rename: (ctx) => sessions.set(ctx, { role: "admin", name: "Ann" }),
  consent: (ctx) => (ctx.cookies.delete("consent"), ctx.cookies.set("theme", crypto.randomUUID())),
  tell: () => admins.publish({}, "secret"),
  demote(ctx) {
    ({ promise: slow.answer, resolve: slow.goOn } = Promise.withResolvers());
    return sessions.set(ctx, { role: "guest" });
  },
  goOn: () => slow.goOn(),
  tellStaff: () => staff.publish({}, "secret"),
};
export const GET = () => new Response(String(seen.asked));
export async function POST(req, ctx) {
  await actions[new URL(req.url).searchParams.get("op")](ctx);
  return new Response("");
}`,
  );
  writeFileSync(
    join(dir, "site.tsx"),
    `import { rt, sessions } from "./live";
export default { visitor: sessions, realtime: rt, pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }] };`,
  );
  await publish(dir);
  return dir;
}

function browserOf(base: string) {
  const headers = (cookie: string) => ({ cookie, origin: base });
  return {
    async act(op: string, cookie = ""): Promise<string> {
      // On a connection of its own, because one that is used again reaches the same worker every time.
      const init = { method: "POST", headers: headers(cookie), keepalive: false };
      const res = await fetch(`${base}/api/do?op=${op}`, init);
      expect(res.status).toBe(200);
      return res.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    },
    socket: (cookie: string, join: object = {}, query = "") =>
      openSocket(`${base.replace("http", "ws")}/_bloodjet/rt${query}`, headers(cookie), join),
    async stream(cookie: string, query = "", channel = "admins") {
      const res = await fetch(`${base}/_bloodjet/rt?channel=${channel}${query}`, { headers: headers(cookie) });
      const reader = res.body!.getReader();
      const live = { status: res.status, text: "", ended: Promise.resolve() };
      const { promise, resolve } = Promise.withResolvers<void>();
      live.ended = (async () => {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          live.text += new TextDecoder().decode(part.value);
          if (live.text.includes("event: ok") || live.text.includes("data: ")) resolve();
        }
      })()
        .catch(() => {}) // The server stopped.
        .finally(resolve);
      await promise;
      return live;
    },
  };
}

/** A connection that asks for the channel. `answered` resolves when it was let in, refused or closed. */
async function openSocket(url: string, headers: Record<string, string>, join: object = {}) {
  const ws = new WebSocket(url, { headers } as never);
  const answer = Promise.withResolvers<void>();
  const end = Promise.withResolvers<void>();
  const live = {
    ws,
    frames: [] as { t: string; c?: string; d?: string; code?: string; r?: number }[],
    code: 0,
    ended: end.promise,
  };
  ws.onopen = () => ws.send(JSON.stringify({ t: "j", c: "admins", ...join }));
  ws.onmessage = ({ data }) => {
    const frame = JSON.parse(String(data));
    if (frame.t === "hi") return;
    live.frames.push(frame);
    if (frame.t === "ok" || frame.t === "e") answer.resolve();
    if (frame.t === "rv") end.resolve();
  };
  ws.onclose = ({ code }) => {
    live.code = code;
    answer.resolve();
    end.resolve();
  };
  await answer.promise;
  return live;
}

async function until(isTrue: () => unknown): Promise<void> {
  while (!isTrue()) await Bun.sleep(5);
}

type User = { id?: string; userId?: string; role?: string; cart?: number };
type Change = (ctx: { cookies: Bun.CookieMap; request: Request }) => Promise<unknown>;

/** Live connections whose `auth` reads a session, unless the test says something else. */
function serveSessions(options: Parameters<typeof createRealtime<User>>[0] = {}) {
  const sessions = createSession<User>({ store: ":memory:" });
  const rt = createRealtime<User>({ auth: (req, cookies) => sessions.get(req, cookies), ...options });
  const admins = rt.channel("admins", { history: 10, authorize: ({ auth }) => auth?.role === "admin" });
  const server = Bun.serve({ port: 0, websocket: rt.websocket, fetch: (req, srv) => rt.handle(req, srv) });
  rt.attach(server);
  return {
    sessions,
    rt,
    admins,
    ...browserOf(server.url.origin),
    /** A request of the browser with this cookie. Returns the cookie it has afterwards. */
    async visit(cookie: string, change: Change): Promise<string> {
      const cookies = new Bun.CookieMap(cookie);
      await change({ cookies, request: new Request(server.url, { headers: { cookie } }) });
      return cookies.toSetCookieHeaders()[0]?.split(";")[0] ?? "";
    },
    signIn(data: User, userId?: string): Promise<string> {
      return this.visit("", (ctx) => sessions.regenerate(ctx, data, { userId }));
    },
    [Symbol.asyncDispose]: async () => {
      rt.detach!(server);
      await server.stop(true);
    },
  };
}
const admin = { id: "ann", role: "admin" };
const heard = (live: { frames: { d?: string }[] }) => live.frames.filter(({ d }) => d === "secret").length;

describe("a live connection ends with its session", () => {
  test("at every way to end that session, in every tab, and no other device notices it", async () => {
    await using site = serveSessions();
    const { sessions, admins, signIn, visit, socket, stream } = site;
    const ways: [string, Change][] = [
      ["clear", (ctx) => sessions.clear(ctx)],
      ["regenerate", (ctx) => sessions.regenerate(ctx, admin)],
      ["another user in the same browser", (ctx) => sessions.set(ctx, { ...admin, userId: "8" })],
      ["revokeAll", () => sessions.revokeAll("7")],
    ];
    for (const [name, change] of ways) {
      // Only `revokeAll` needs to know the user.
      const userId = name === "revokeAll" ? "7" : undefined;
      const cookie = await signIn.call(site, admin, userId);
      const tabs = [await socket(cookie), await socket(cookie, {}, "?tab=2")];
      const streamed = await stream(cookie);
      const other = await socket(await signIn.call(site, admin));
      await visit(cookie, change);
      await admins.publish({}, "secret");
      await Promise.all([...tabs, streamed].map(({ ended }) => ended));
      expect([name, tabs.map(heard), tabs.map(({ code }) => code)]).toEqual([name, [0, 0], [4101, 4101]]);
      // Not told to stay away: the page may show a public channel.
      expect([streamed.text.includes("secret"), streamed.text.includes("revoked")]).toEqual([false, false]);
      while (!heard(other)) await Bun.sleep(1);
      expect(other.code).toBe(0);
    }
  });

  test("the device that signs out all others keeps its connections", async () => {
    await using site = serveSessions();
    const { sessions, admins, visit, socket, stream } = site;
    const [here, there] = [await site.signIn(admin, "7"), await site.signIn(admin, "7")];
    const [stays, staysToo, ends] = [await socket(here), await stream(here), await socket(there)];
    await visit(here, (ctx) => sessions.revokeAll("7", { except: ctx }));
    await admins.publish({}, "secret");
    await ends.ended;
    while (!heard(stays) || !staysToo.text.includes("secret")) await Bun.sleep(1);
    expect([ends.code, heard(ends), stays.code]).toEqual([4101, 0, 0]);
  });

  test("also when `auth` answers from a cache, or only a channel asks for the session", async () => {
    const cached = new Map<string, User>();
    const auth = (req: Request) => cached.get(req.headers.get("cookie")!) ?? { role: "guest" };
    await using site = serveSessions({ auth });
    const { sessions, rt, socket, visit } = site;
    rt.channel("own", { authorize: async ({ request }) => Boolean(await sessions.get(request)) });
    const [first, second, third] = [await site.signIn(admin), await site.signIn(admin), await site.signIn(admin, "7")];
    for (const cookie of [first, third]) cached.set(cookie, admin);
    const lives = [await socket(first), await socket(second, { c: "own" }), await socket(third)];
    expect(lives.map(({ frames }) => frames[0]!.t)).toEqual(["ok", "ok", "ok"]);
    for (const cookie of [first, second]) await visit(cookie, (ctx) => sessions.clear(ctx));
    // The cache knows this user as "ann", and their session was saved with "7".
    await sessions.revokeAll("7");
    await Promise.all(lives.map(({ ended }) => ended));
    expect(lives.map(({ code }) => code)).toEqual([4101, 4101, 4101]);
  });

  test("whichever of two sessions it needs, and under either id of the user", async () => {
    const staff = createSession<User>({ name: "staff", store: ":memory:" });
    let sessions: ReturnType<typeof serveSessions>["sessions"];
    await using site = serveSessions({
      auth: async (req, cookies) => {
        const [customer, own] = [await sessions.get(req, cookies), await staff.get(req, cookies)];
        return customer && own && { ...admin, id: "profile 1" };
      },
    });
    ({ sessions } = site);
    const { visit, socket } = site;
    const ways: Change[] = [
      (ctx) => sessions.clear(ctx),
      (ctx) => staff.clear(ctx),
      () => sessions.revokeAll("7"),
      () => sessions.revokeAll("profile 1"),
    ];
    for (const change of ways) {
      const both = `${await site.signIn(admin, "7")}; ${await visit("", (ctx) => staff.regenerate(ctx, {}))}`;
      const live = await socket(both);
      expect(live.frames[0]!.t).toBe("ok");
      await visit(both, change);
      await live.ended;
      expect(live.code).toBe(4101);
    }
  });

  test("only the cookie of the session counts, whatever else looks like one", async () => {
    await using site = serveSessions();
    const { sessions, admins, visit, socket, stream } = site;
    const [own, other] = [await site.signIn(admin), await site.signIn(admin)];
    const lookalikes = Array.from({ length: 50 }, (_, i) => `x${i}=${i ? randomId() : other.split("=")[1]}`);
    const cookie = [...lookalikes, own].join("; ");
    const [live, streamed] = [await socket(cookie), await stream(cookie)];
    await visit(other, (ctx) => sessions.clear(ctx));
    await admins.publish({}, "secret");
    while (!heard(live) || !streamed.text.includes("secret")) await Bun.sleep(1);
    expect(live.code).toBe(0);
    await visit(own, (ctx) => sessions.clear(ctx));
    await Promise.all([live.ended, streamed.ended]);
    expect(live.code).toBe(4101);
  });

  test("a role that goes with the data of the session is gone at once, and the connection stays", async () => {
    await using site = serveSessions();
    const { sessions, rt, admins, visit, socket, stream } = site;
    const news = rt.channel("news", { public: true });
    const cookie = await site.signIn(admin);
    const [live, streamed] = [await socket(cookie), await stream(cookie)];
    live.ws.send(JSON.stringify({ t: "j", c: "news" }));
    while (live.frames.length < 2) await Bun.sleep(1);
    await visit(cookie, (ctx) => sessions.set(ctx, { ...admin, role: "guest" }));
    await Promise.all([live.ended, streamed.ended]);
    await admins.publish({}, "secret");
    await news.publish({}, "for all");
    while (!live.frames.some(({ d }) => d === "for all")) await Bun.sleep(1);
    expect([live.code, heard(live), streamed.text.includes("secret")]).toEqual([0, 0, false]);
  });

  test("nothing that a site is asked or told because of it runs in the request that did it", async () => {
    const visitor = new AsyncLocalStorage<string>();
    const seen: [string, string | undefined][] = [];
    await using site = serveSessions();
    const { sessions, rt, visit, socket, stream } = site;
    let left = Promise.withResolvers<void>();
    rt.channel("own", {
      authorize: ({ auth }) => (seen.push(["authorize", visitor.getStore()]), auth?.role === "admin"),
      onLeave() {
        seen.push(["onLeave", visitor.getStore()]);
        left.resolve();
      },
    });
    const cookie = await site.signIn(admin);
    await socket(cookie, { c: "own" });
    await visitor.run("bob", () => visit(cookie, (ctx) => sessions.set(ctx, { ...admin, role: "guest" })));
    await left.promise;
    expect(seen.splice(0)).toEqual([
      ["authorize", undefined],
      ["authorize", undefined],
      ["onLeave", undefined],
    ]);
    const again = await site.signIn(admin);
    await stream(again, "", "own");
    left = Promise.withResolvers();
    await visitor.run("bob", () => visit(again, (ctx) => sessions.clear(ctx)));
    await left.promise;
    expect(seen.at(-1)).toEqual(["onLeave", undefined]);
  });

  /** An answer that the test gives when it wants. */
  function heldAnswers() {
    let asked = Promise.withResolvers<void>();
    let answered = Promise.withResolvers<void>();
    return {
      isHeld: false,
      async wait() {
        if (!this.isHeld) return;
        this.isHeld = false;
        asked.resolve();
        await answered.promise;
      },
      isAsked: () => asked.promise,
      goOn() {
        answered.resolve();
        [asked, answered] = [Promise.withResolvers(), Promise.withResolvers()];
      },
    };
  }

  test("also one that is still being let in, by every way", async () => {
    const auth = heldAnswers();
    let sessions: ReturnType<typeof serveSessions>["sessions"];
    await using site = serveSessions({
      auth: async (req, cookies) => {
        const user = await sessions.get(req, cookies);
        await auth.wait();
        return user;
      },
    });
    ({ sessions } = site);
    const { rt, admins, visit, socket, stream } = site;
    await admins.publish({}, "secret");
    const stays = await site.signIn(admin, "8");
    const [socketThatStays, streamThatStays] = [await socket(stays, { w: 10 }), await stream(stays, "&rewind=10")];
    await admins.publish({}, "later");
    await until(() => socketThatStays.frames.at(-1)?.d === "later" && streamThatStays.text.includes("later"));
    expect(heard(socketThatStays)).toBe(1);
    expect(streamThatStays.text).toContain("secret");
    const ways: Change[] = [
      (ctx) => sessions.clear(ctx),
      () => sessions.revokeAll("7"),
      () => rt.revoke({ userId: "ann" }),
      () => rt.revoke({ userId: "ann", reconnect: true }),
      (ctx) => sessions.set(ctx, { ...admin, role: "guest" }),
    ];
    for (const change of ways)
      for (const open of [socket, stream]) {
        const cookie = await site.signIn(admin, "7");
        auth.isHeld = true;
        const opening = open(cookie, (open === stream ? "&rewind=10" : { w: 10 }) as never);
        await auth.isAsked();
        await visit(cookie, change);
        auth.goOn();
        const live = await opening;
        if ("text" in live) await live.ended;
        expect("text" in live ? live.text.includes("secret") : heard(live) > 0).toBe(false);
      }
    // An event stream was asked for its channel before it was open, so only the revoke itself can end it.
    const cookie = await site.signIn(admin);
    auth.isHeld = true;
    const opening = stream(cookie, "&rewind=10");
    await auth.isAsked();
    await admins.revoke({}, "ann");
    auth.goOn();
    const live = await opening;
    await live.ended;
    expect(live.text.includes("secret")).toBe(false);
  });

  test("one that `auth` begins while it lets somebody in", async () => {
    let sessions: ReturnType<typeof serveSessions>["sessions"];
    let given = "";
    await using site = serveSessions({
      auth: async (req, cookies) => {
        const user = await sessions.get(req, cookies);
        if (user) return user;
        await sessions.regenerate({ cookies, request: req }, admin);
        given = cookies.toSetCookieHeaders()[0]!.split(";")[0]!;
        return admin;
      },
    });
    ({ sessions } = site);
    const live = await site.socket("");
    expect(live.frames[0]!.t).toBe("ok");
    await site.visit(given, (ctx) => sessions.clear(ctx));
    await live.ended;
    expect(live.code).toBe(4101);
  });

  test("of a login token that runs out begins again with the new token, and no message is missing", async () => {
    // A browser that gets a new token before the old one is over, as the libraries of Clerk and Supabase do.
    const tokenNow = () => String(performance.now() + 700);
    const isValid = (token: string | null) => Number(token) > performance.now();
    const rt = createRealtime<User>({
      recheckMs: 200,
      auth: (req) => (isValid(req.headers.get("x-token")) ? { id: "ann" } : null),
    });
    const feed = rt.channel<object, number>("feed", { history: 500, authorize: ({ auth }) => auth?.id === "ann" });
    await using server = Bun.serve({ port: 0, websocket: rt.websocket, fetch: (req, srv) => rt.handle(req, srv) });
    rt.attach(server);
    const { WebSocket: PlainWebSocket } = globalThis;
    globalThis.WebSocket = class extends PlainWebSocket {
      constructor(url: string) {
        super(url, { headers: { "x-token": tokenNow() } } as never);
      }
    } as typeof WebSocket;
    const got: unknown[] = [];
    const wrong: unknown[] = [];
    let opened = 0;
    const client = connect(server.url.href.replace("http", "ws") + "_bloodjet/rt", {
      onStatus: (status) => void (status === "open" && opened++),
    });
    try {
      client.join("feed", {
        onMessage: (data) => got.push(data),
        onError: (code) => wrong.push(code),
        onResync: () => wrong.push("resync"),
        onRevoked: () => wrong.push("revoked"),
      });
      await until(() => opened === 1);
      await feed.publish({}, 0);
      await until(() => got.length === 1);
      let sent = 1;
      while (opened < 4) {
        await feed.publish({}, sent++);
        await Bun.sleep(5);
      }
      await until(() => got.length >= sent);
      expect({ got, wrong }).toEqual({ got: Array.from({ length: sent }, (_, i) => i), wrong: [] });
    } finally {
      globalThis.WebSocket = PlainWebSocket;
      client.close();
    }
  });

  test("a check that began before the sign-out changes nothing any more", async () => {
    const auth = heldAnswers();
    let sessions: ReturnType<typeof serveSessions>["sessions"];
    await using site = serveSessions({
      recheckMs: 200,
      auth: async (req, cookies) => {
        const user = await sessions.get(req, cookies);
        await auth.wait();
        return user;
      },
    });
    ({ sessions } = site);
    const cookie = await site.signIn(admin);
    const live = await site.socket(cookie);
    auth.isHeld = true;
    await auth.isAsked();
    await site.visit(cookie, (ctx) => sessions.clear(ctx));
    auth.goOn();
    await site.admins.publish({}, "secret");
    await live.ended;
    expect([live.code, heard(live)]).toEqual([4101, 0]);
  });

  test("whoever joins a channel while a role is taken away is asked about it once more", async () => {
    const answers = heldAnswers();
    await using site = serveSessions();
    const { sessions, rt, visit, socket } = site;
    rt.channel("news", { public: true });
    rt.channel("plans", {
      history: 1,
      authorize: async ({ auth }) => {
        const isAdmin = auth?.role === "admin";
        await answers.wait();
        return isAdmin;
      },
    });
    const cookie = await site.signIn(admin);
    const live = await socket(cookie);
    answers.isHeld = true;
    live.ws.send(JSON.stringify({ t: "j", c: "plans" }));
    await answers.isAsked();
    await visit(cookie, (ctx) => sessions.set(ctx, { ...admin, role: "guest" }));
    await live.ended;
    answers.goOn();
    while (!live.frames.some(({ c }) => c === "plans")) await Bun.sleep(1);
    expect(live.frames.filter(({ c }) => c === "plans").map(({ t, code }) => [t, code])).toEqual([["e", "forbidden"]]);
  });

  test("a check asks once for each session and channel, whatever number of tabs, and its answer counts in all of them", async () => {
    const asked = { auth: 0, authorize: 0 };
    let isMember = true;
    await using site = serveSessions({ auth: () => (asked.auth++, admin) });
    site.rt.channel("room:[id]", { authorize: ({ params }) => (asked.authorize++, isMember || params.id !== "1") });
    const [cookie, other] = [await site.signIn(admin), await site.signIn(admin)];
    const tabs = await Promise.all([cookie, cookie, cookie, other].map((own) => site.socket(own, { c: "room:1" })));
    for (const { ws } of tabs) ws.send(JSON.stringify({ t: "j", c: "room:2" }));
    await until(() => tabs.every(({ frames }) => frames.length === 2));
    Object.assign(asked, { auth: 0, authorize: 0 });
    isMember = false;
    await site.visit(cookie, (ctx) => site.sessions.set(ctx, { ...admin, cart: 1 }));
    await Promise.all(tabs.slice(0, 3).map(({ ended }) => ended));
    expect(asked).toEqual({ auth: 1, authorize: 2 });
    expect(tabs.map(({ frames }) => frames.slice(2).map(({ t, c }) => [t, c]))).toEqual([
      [["rv", "room:1"]],
      [["rv", "room:1"]],
      [["rv", "room:1"]],
      [],
    ]);
  });

  test("an `auth` that writes to the session isn't asked again because of that", async () => {
    let asked = 0;
    let sessions: ReturnType<typeof serveSessions>["sessions"];
    await using site = serveSessions({
      auth: async (req, cookies) => {
        await sessions.set({ cookies, request: req }, { ...admin, cart: ++asked }).catch(() => {});
        return admin;
      },
    });
    ({ sessions } = site);
    const cookie = await site.signIn(admin);
    const live = await site.socket(cookie);
    await site.admins.publish({}, "secret");
    while (!heard(live)) await Bun.sleep(1);
    expect([live.code, asked]).toEqual([0, 1]);
  });

  test("nor an `authorize` that writes to it", async () => {
    let asked = 0;
    await using site = serveSessions();
    const { sessions, rt, visit, socket } = site;
    rt.channel("own", {
      authorize: async ({ request }) => {
        const cookies = new Bun.CookieMap(request.headers.get("cookie")!);
        await sessions.set({ cookies, request }, { ...admin, cart: ++asked });
        return true;
      },
    });
    const cookie = await site.signIn(admin);
    const live = await socket(cookie, { c: "own" });
    expect([live.frames[0]!.t, asked]).toEqual(["ok", 1]);
    await visit(cookie, (ctx) => sessions.set(ctx, { ...admin, cart: 0 }));
    while (asked < 2) await Bun.sleep(1);
    await Bun.sleep(20);
    expect([live.code, asked]).toEqual([0, 2]);
  });

  test("without `auth`, whoever a channel lets in belongs to the user of that session", async () => {
    let sessions: ReturnType<typeof serveSessions>["sessions"];
    await using site = serveSessions({ auth: undefined });
    ({ sessions } = site);
    site.rt.channel("own", { authorize: async ({ request }) => Boolean(await sessions.get(request)) });
    const cookie = await site.signIn(admin, "7");
    const lives = [await site.socket(cookie, { c: "own" }), await site.stream(cookie, "&channel=own", "own")];
    await sessions.revokeAll("7");
    await Promise.all(lives.map(({ ended }) => ended));
  });

  test("the old cookie opens nothing afterwards, not even the history", async () => {
    await using site = serveSessions();
    const cookie = await site.signIn(admin);
    await site.admins.publish({}, "secret");
    await site.visit(cookie, (ctx) => site.sessions.clear(ctx));
    const [late, streamed] = [await site.socket(cookie, { w: 10 }), await site.stream(cookie, "&rewind=10")];
    expect([late.frames[0]?.code, streamed.status, streamed.text.includes("secret")]).toEqual([
      "forbidden",
      401,
      false,
    ]);
  });

  // The attacker has a session as a guest, puts its cookie in the browser of ann, and waits for her to sign in with it.
  test("a page that was made for somebody else gets nothing, whoever has signed in since", async () => {
    using server = await start(await makeSite(), 0);
    const base = server.url.origin;
    const browser = browserOf(base);
    const signIn = await fetch(`${base}/api/do?op=in`, { method: "POST", headers: { origin: base } });
    const lines = signIn.headers.getSetCookie();
    const cookie = lines.map((line) => line.split(";")[0]).join("; ");
    const own = lines.map((line) => Bun.Cookie.parse(line)).find(({ name }) => name === "__Host-bj_visitor")!.value;

    const socketOf = (mark: string) => browser.socket(cookie, {}, `?visitor=${encodeURIComponent(mark)}`);
    const streamOf = (mark: string) => browser.stream(cookie, `&visitor=${encodeURIComponent(mark)}`);
    const [mine, myStream] = [await socketOf(own), await streamOf(own)];
    expect(mine.frames.map(({ t }) => t)).toEqual(["ok"]);
    await browser.act("tell");
    await until(() => mine.frames.length === 2 && myStream.text.includes("secret"));
    // Somebody else, nobody, and a page of whom nobody could tell. The history holds a message by now.
    for (const mark of ["f".repeat(32), "0", "?", ""]) {
      const other = await socketOf(mark);
      expect({ mark, code: other.code, frames: other.frames }).toEqual({ mark, code: 4102, frames: [] });
      const stream = await streamOf(mark);
      await browser.act("tell");
      expect(stream.text).toContain("event: visitor");
      expect(stream.text).not.toMatch(/secret|event: ok/);
    }
    mine.ws.close();
  });

  test("a connection with a planted cookie never becomes the one who signs in", async () => {
    await using site = serveSessions();
    const { sessions, admins, visit, socket } = site;
    for (const change of [sessions.regenerate, sessions.set]) {
      const planted = await site.signIn({ cart: 1 });
      const early = await socket(planted);
      const ann = await socket(await visit(planted, (ctx) => change(ctx, { ...admin, userId: "7" })));
      await early.ended;
      const late = await socket(planted);
      await admins.publish({}, "secret");
      while (!heard(ann)) await Bun.sleep(1);
      expect([heard(early), late.frames[0]!.code, heard(late)]).toEqual([0, "forbidden", 0]);
    }
  });

  test("whoever `auth` gives no answer about for as long as a yes counts is out, and comes back by themselves", async () => {
    let isHanging = false;
    await using site = serveSessions({
      recheckMs: 200,
      auth: () => (isHanging ? new Promise<never>(() => {}) : admin),
    });
    const failed = spyOn(console, "error").mockImplementation(() => {});
    try {
      const [live, streamed] = [await site.socket(""), await site.stream("")];
      isHanging = true;
      await Promise.all([live.ended, streamed.ended]);
      expect([live.code, streamed.text.includes("revoked")]).toEqual([4101, false]);
    } finally {
      failed.mockRestore();
    }
  });
});

describe("a right to be connected runs out by itself", () => {
  const SEED = Number(Bun.env.BLOODJET_LIVE_SEED ?? 20261230);
  const recheckMs = 200;
  const rightMs = 2 * recheckMs;
  const channels = ["own", "room"] as const;
  type Channel = (typeof channels)[number];

  /**
   * People whose rights end in every way and at every moment, on one server or on two that share Redis. Each message that
   * arrives is held against what the site would have answered when it was sent.
   */
  async function play(seed: number, steps: number, redis?: string) {
    const random = mulberry32(seed);
    const pick = <T>(all: readonly T[]) => all[Math.floor(random() * all.length)]!;
    const realNow = performance.now.bind(performance);
    let stoodStillMs = 0;
    const now = () => realNow() + stoodStillMs;
    const spies = [
      spyOn(performance, "now").mockImplementation(now),
      ...[spyOn(console, "error"), spyOn(console, "warn")].map((spy) => spy.mockImplementation(() => {})),
    ];
    const done: string[] = [];
    const wrong: string[] = [];

    /** Whom the site refuses: since when, and when each server heard of it. */
    const refused = new Map<string, { since: number; heardAt: Map<object, number> }>();
    const refuse = (key: string) => refused.getOrInsertComputed(key, () => ({ since: now(), heardAt: new Map() }));
    const isRefused = (key: string) => refused.has(key);
    /** `auth` knows nothing of her, so only what "room" says lets her stay. No revoke can name her. */
    const guest = "dora";
    const inChannel = (user: string, channel: string) => `${user} in ${channel}`;

    type Mood = "well" | "slow" | "silent" | "broken";
    /** Of `auth`, and of the `authorize` that asks by itself. */
    const moods: Record<"auth" | "authorize", Mood> = { auth: "well", authorize: "well" };
    let slowMs = 0;
    /** An answer is as old as its question, however late it comes. */
    const answer = async <T>(who: keyof typeof moods, read: () => T): Promise<T> => {
      const mood = moods[who];
      if (mood === "broken") throw new Error("no database");
      const found = read();
      if (mood === "silent") await new Promise(() => {});
      if (mood === "slow") await Bun.sleep(slowMs);
      return found;
    };

    type Visit = {
      server: Server;
      user: string;
      session: string;
      /** When `auth` had let them in. */
      letInAt?: number;
      askedAt: Partial<Record<Channel, number>>;
      ws?: WebSocket;
      got: number;
      /** What each channel said last to this connection. */
      isIn: Map<Channel, boolean>;
    };
    const visits: Visit[] = [];
    const sentAt: number[] = [];
    function arrived(visit: Visit, channel: Channel, message: number) {
      visit.got++;
      // It can't have gone out before any of these.
      const at = Math.max(sentAt[message]!, visit.letInAt!, visit.askedAt[channel]!);
      for (const key of [`session ${visit.session}`, inChannel(visit.user, channel)]) {
        const { since = Infinity, heardAt } = refused.get(key) ?? {};
        const what = `${key} got message ${message} ${Math.round(at - since)} ms after`;
        if (heardAt?.get(visit.server)! < at) wrong.push(`${what} it ended, and that was heard`);
        else if (at - since > rightMs) wrong.push(`${what} it ended`);
      }
    }

    type Auth = { id: string; sessionId: string; channels: Channel[] };
    type Server = ReturnType<typeof makeServer>;
    function makeServer() {
      const cable = redis ? openCable(redis) : undefined;
      const rt = createRealtime<Auth>({
        recheckMs,
        redis: cable?.url,
        auth: async ({ url }) => {
          const visit = visits[Number(new URL(url).searchParams.get("visit") ?? -1)];
          if (!visit) return null;
          const { user, session } = visit;
          if (user === guest) return void (visit.letInAt ??= performance.now());
          const found = await answer("auth", () => ({
            isIn: !isRefused(`session ${session}`),
            channels: channels.filter((channel) => !isRefused(inChannel(user, channel))),
          }));
          visit.letInAt ??= performance.now();
          return found.isIn && { id: user, sessionId: session, channels: found.channels };
        },
      });
      const rooms = {
        // What `auth` said decides here, and the site is asked once more there.
        own: rt.channel<object, number>("own", { history: 5, authorize: ({ auth }) => auth?.channels.includes("own") }),
        room: rt.channel<object, number>("room", {
          history: 5,
          authorize: ({ auth, request }) => {
            const { user } = visits[Number(new URL(request.url).searchParams.get("visit"))]!;
            return answer("authorize", () => (auth?.id ?? guest) === user && !isRefused(inChannel(user, "room")));
          },
        }),
      };
      const open = rt.channel("open", { public: true });
      const server = Bun.serve({
        port: 0,
        websocket: rt.websocket,
        fetch: async (req, srv) => {
          try {
            return await rt.handle(req, srv);
          } catch {
            return new Response("", { status: 500 });
          }
        },
      });
      rt.attach(server);
      const url = `${server.url.origin}/_bloodjet/rt`;
      // Somebody who is always there, so that `publish()` waits until this server has heard all that was said before.
      const passerBy = connect(url, { maxDelayMs: 20 });
      passerBy.join("open", {});
      return {
        rt,
        rooms,
        url,
        cable,
        isCut: false,
        async hearsAll() {
          for (let isHeard = false; !isHeard; ) {
            await Bun.sleep(1);
            await until(() => open.subscribers({}));
            isHeard = await open.publish({}, "").then(
              () => open.subscribers({}) > 0,
              () => false,
            );
          }
        },
        async [Symbol.asyncDispose]() {
          passerBy.close();
          rt.detach!(server);
          await server.stop(true);
          cable?.[Symbol.dispose]();
        },
      };
    }

    await using first = makeServer();
    await using second = redis ? makeServer() : undefined;
    const servers = second ? [first, second] : [first];
    const linked = () => servers.filter(({ isCut }) => !isCut);

    let sessionCount = 0;
    const users = ["ann", "bob", "cy"].map((name) => ({ name, sessions: [`${sessionCount++}`, `${sessionCount++}`] }));

    const everybody = [...users, { name: guest, sessions: [`${sessionCount++}`] }];

    function join(visit: Visit, channel: Channel) {
      visit.askedAt[channel] = now();
      visit.ws!.send(JSON.stringify({ t: "j", c: channel, w: 5 }));
    }
    async function readStream(visit: Visit, address: string, channel: Channel) {
      visit.askedAt[channel] = now();
      const { ok, body } = await fetch(`${address}&channel=${channel}&rewind=5`);
      let text = "";
      for await (const part of body!.pipeThrough(new TextDecoderStream())) {
        const events = (text + part).split("\n\n");
        text = events.pop()!;
        for (const event of ok ? events : []) {
          const message = !event.includes("event: ") && event.match(/^data: (\d+)$/m);
          if (message) arrived(visit, channel, Number(message[1]));
        }
      }
    }
    function come(
      server = pick(servers),
      user = pick(everybody),
      session = pick(user.sessions),
      channel = pick(channels),
    ) {
      const visit: Visit = { server, user: user.name, session, askedAt: {}, got: 0, isIn: new Map() };
      const address = `${server.url}?visit=${visits.push(visit) - 1}`;
      // Whoever isn't let in, or is cut off as the server ends, may fail in any way.
      if (random() < 0.5) return void readStream(visit, address, channel).catch(() => {});
      const ws = (visit.ws = new WebSocket(address.replace("http", "ws")));
      ws.onopen = () => join(visit, channel);
      ws.onmessage = ({ data }) => {
        const { t, c, d, code } = JSON.parse(String(data));
        if (t === "ok" || t === "rv" || code === "forbidden") visit.isIn.set(c, t === "ok");
        if (t !== "m") return;
        if (visit.isIn.get(c) === false) wrong.push(`${visit.user} got message ${d} after a no from ${c}`);
        arrived(visit, c, d);
      };
    }
    const tell = (server = pick(linked()), channel = pick(channels)) =>
      server.rooms[channel].publish({}, sentAt.push(now()) - 1);

    /** The site changes first, and says so then. */
    async function end(keys: string[], target: Parameters<typeof first.rt.revoke>[0]) {
      const ended = keys.map(refuse);
      const caller = pick(servers);
      const hears = (server: Server) => {
        for (const { heardAt } of ended) if (!heardAt.has(server)) heardAt.set(server, now());
      };
      const isTold = caller.rt.revoke({ ...target, reconnect: random() < 0.5 });
      hears(caller);
      if (caller.isCut) return void (await expect(isTold).rejects.toThrow());
      await isTold;
      for (const server of linked()) if (server !== caller) await server.hearsAll().then(() => hears(server));
    }

    async function reconnect() {
      for (const server of servers.filter(({ isCut }) => isCut)) {
        server.cable!.shut(false);
        await server.hearsAll();
        server.isCut = false;
      }
    }

    const does = {
      come: () => come(),
      goElsewhere() {
        const visit = pick(visits.filter(({ ws }) => ws?.readyState === WebSocket.OPEN));
        const channel = visit && channels.find((name) => !visit.askedAt[name]);
        if (channel) join(visit, channel);
      },
      /** Whoever is in a channel already is asked about once more, and a no counts at once. */
      async joinAgain() {
        const channel = pick(channels);
        const visit = pick(visits.filter(({ ws, isIn }) => ws?.readyState === WebSocket.OPEN && isIn.get(channel)));
        if (!visit) return;
        if (random() < 0.7) refuse(inChannel(visit.user, channel));
        Object.assign(moods, { auth: "well", authorize: "well" });
        visit.isIn.delete(channel);
        visit.ws!.send(JSON.stringify({ t: "j", c: channel }));
        for (let i = 0; i < 20 && !visit.isIn.has(channel); i++) await Bun.sleep(1);
        await tell(linked().includes(visit.server) ? visit.server : undefined, channel);
      },
      tell: () => tell(),
      signOut: () => {
        const sessionId = pick(pick(users).sessions);
        return end([`session ${sessionId}`], { sessionId });
      },
      ban: () => {
        const { name, sessions } = pick(users);
        return end(
          sessions.map((session) => `session ${session}`),
          { userId: name },
        );
      },
      closeChannel: () => {
        const [{ name }, channel] = [pick(users), pick(channels)];
        return end([inChannel(name, channel)], { userId: name, channel });
      },
      endWithoutAWord() {
        const { name, sessions } = pick(everybody);
        refuse(name !== guest && random() < 0.5 ? `session ${pick(sessions)}` : inChannel(name, pick(channels)));
      },
      allowAgain() {
        for (const { name, sessions } of everybody) {
          for (const channel of channels) refused.delete(inChannel(name, channel));
          for (const [i, session] of sessions.entries())
            if (isRefused(`session ${session}`)) sessions[i] = `${sessionCount++}`;
        }
      },
      changeMood() {
        moods[pick(["auth", "authorize"] as const)] = pick(["well", "well", "slow", "slow", "silent", "broken"]);
        slowMs = random() * 0.8 * rightMs;
      },
      /** The timers know nothing of it, and the first thing that happens is a message. */
      standStill() {
        stoodStillMs += random() * 1.5 * rightMs;
        return Promise.all(channels.map((channel) => tell(undefined, channel)));
      },
      wait: () => Bun.sleep(random() * 0.3 * rightMs),
      /** Their rights end while they are on their way in, and after that nobody may be there to ask. */
      async loseWhileComing() {
        does.allowAgain();
        const calm: typeof moods = { auth: "well", authorize: "well" };
        Object.assign(moods, calm, { [pick(["auth", "authorize"])]: "slow" });
        slowMs = 0.4 * rightMs;
        for (let i = 0; i < 6; i++) come();
        await Bun.sleep(0.2 * rightMs);
        await does[pick(["signOut", "ban", "closeChannel", "endWithoutAWord", "endWithoutAWord"] as const)]();
        await Bun.sleep(0.3 * rightMs);
        Object.assign(moods, calm, { [pick(["auth", "authorize"])]: pick(["well", "silent", "broken"]) });
        for (let i = 0; i < 3; i++) await does.standStill();
      },
      async cutOrReconnect() {
        if (linked().length < servers.length) return reconnect();
        const server = second && pick(servers);
        server?.cable!.shut(true);
        if (server) server.isCut = true;
      },
    };
    const often = [
      "come",
      "come",
      "come",
      "tell",
      "tell",
      "goElsewhere",
      "joinAgain",
      "standStill",
      "allowAgain",
      "loseWhileComing",
    ] as const;
    const all = [...often, ...(Object.keys(does) as (keyof typeof does)[])];

    try {
      for (let i = 0; i < steps; i++) {
        const step = pick(all);
        done.push(step === "changeMood" ? `${step} from ${Object.values(moods)}` : step);
        await does[step]();
        await Bun.sleep(random() * 10);
        expect(wrong).toEqual([]);
      }
      // Whoever may be here gets what is sent, or none of this would say anything.
      await reconnect();
      Object.assign(moods, { auth: "well", authorize: "well" });
      does.allowAgain();
      const before = visits.length;
      for (const server of servers)
        for (const user of everybody)
          for (const channel of user.name === guest ? (["room"] as const) : channels)
            for (let i = 0; i < 3; i++) come(server, user, user.sessions[0], channel);
      while (visits.slice(before).some(({ got }) => !got)) {
        for (const channel of channels) await tell(first, channel);
        await Bun.sleep(5);
      }
      // And nobody stays when nothing is sent and nothing is answered.
      Object.assign(moods, { auth: "silent", authorize: "silent" });
      const isEmpty = ({ rooms }: Server) => channels.every((channel) => !rooms[channel].subscribers({}));
      await until(() => servers.every(isEmpty));
      expect(wrong).toEqual([]);
    } catch (error) {
      throw new Error(`BLOODJET_LIVE_SEED=${seed} after ${done.join(", ")}`, { cause: error });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  test(`on one server (BLOODJET_LIVE_SEED=${SEED})`, () => play(SEED, 500), 60_000);
  test.skipIf(skipIfNoRedis("rights on two servers"))(
    `on two servers that lose Redis now and then (BLOODJET_LIVE_SEED=${SEED})`,
    async () => {
      const redis = await startOwnRedis();
      await play(SEED, 250, redis.url).finally(redis.stop);
    },
    60_000,
  );
});

describe("rt.revoke() for other ways to sign in", () => {
  /** A signed token in place of a session: the server can't end it by itself. */
  const auth = (_req: Request, cookies: Bun.CookieMap) => {
    const [id, sessionId] = cookies.get("token")?.split(".") ?? [];
    return id ? { ...admin, id, sessionId } : null;
  };

  test("ends one device, all of them, all but one, or only a channel, and says whether to come back", async () => {
    await using site = serveSessions({ auth });
    const { rt, socket, stream } = site;
    rt.channel("news", { public: true });
    const devices = ["ann.phone", "ann.laptop", "bob.phone2"];
    const ways: [Parameters<typeof rt.revoke>[0], string[], number][] = [
      [{ sessionId: "phone" }, ["ann.phone"], 4003],
      [{ userId: "ann" }, ["ann.phone", "ann.laptop"], 4003],
      [{ userId: "ann", reconnect: true }, ["ann.phone", "ann.laptop"], 4101],
      [{ userId: "ann", exceptSessionId: "laptop" }, ["ann.phone"], 4003],
      [{ userId: "bob", sessionId: "phone" }, [], 0],
      [{ userId: "ann", channel: "admins" }, ["ann.phone", "ann.laptop"], 0],
    ];
    for (const [target, expected, code] of ways) {
      const open = await Promise.all(
        devices.map(async (name) => {
          const [live, streamed] = [await socket(`token=${name}`), await stream(`token=${name}`)];
          return { name, live, streamed };
        }),
      );
      await rt.revoke(target);
      const ended = open.filter(({ name }) => expected.includes(name));
      const others = open.filter((device) => !ended.includes(device));
      await Promise.all(ended.flatMap(({ live, streamed }) => [live.ended, streamed.ended]));
      await site.admins.publish({}, "secret");
      while (!others.every(({ live, streamed }) => heard(live) && streamed.text.includes("secret"))) await Bun.sleep(1);
      expect(ended.map(({ live, streamed }) => [live.code, heard(live), streamed.text.includes("secret")])).toEqual(
        ended.map(() => [code, 0, false]),
      );
      const isTold = target.reconnect !== true;
      expect(ended.map(({ streamed }) => streamed.text.includes("event: revoked"))).toEqual(ended.map(() => isTold));
      expect(others.map(({ live }) => live.code)).toEqual(others.map(() => 0));
      for (const { live } of open) live.ws.close();
    }
  });

  test.each([[false], [true]])(
    "whoever joins a channel after it, with `reconnect: %p`, isn't let in by what `auth` said before it",
    async (reconnect) => {
      let role = "admin";
      await using site = serveSessions({ auth: () => ({ id: "ann", role }) });
      const join = JSON.stringify({ t: "j", c: "admins" });
      const inside = await site.socket("");
      const outside = await site.socket("", { c: "nowhere" });
      role = "guest";
      await site.rt.revoke({ channel: "admins", userId: "ann", reconnect });
      if (!reconnect) await until(() => inside.frames.at(-1)!.t === "rv");
      else await inside.ended;
      for (const { ws } of [inside, outside]) if (ws.readyState === WebSocket.OPEN) ws.send(join);
      await until(() => outside.frames.length === 2 && (reconnect || inside.frames.length === 3));
      await site.admins.publish({}, "secret");
      expect([inside, outside].map((live) => [live.code, live.frames.at(-1)!.code, heard(live)])).toEqual([
        reconnect ? [4101, undefined, 0] : [0, "forbidden", 0],
        [0, "forbidden", 0],
      ]);
      expect((await site.socket("")).frames.map(({ code }) => code)).toEqual(["forbidden"]);
    },
  );

  test("whoever `auth` still lets in joins again on the same connection, and one question is enough", async () => {
    let asked = 0;
    await using site = serveSessions({ auth: () => (asked++, admin) });
    const live = await site.socket("");
    await site.rt.revoke({ channel: "admins", userId: "ann" });
    await until(() => live.frames.at(-1)!.t === "rv");
    for (let count = 3; count <= 4; count++) {
      live.ws.send(JSON.stringify({ t: "j", c: "admins" }));
      await until(() => live.frames.length === count);
    }
    await site.admins.publish({}, "secret");
    await until(() => heard(live));
    expect([live.code, asked]).toEqual([0, 2]);
  });

  test("says so when it is given nobody", async () => {
    await using site = serveSessions({ auth });
    const live = await site.socket("token=ann.phone");
    for (const nobody of [{}, { userId: undefined }, { sessionId: "" }, { exceptSessionId: "phone" }])
      await expect(site.rt.revoke(nobody)).rejects.toThrow("needs a userId, a sessionId or a channel");
    await site.admins.publish({}, "secret");
    while (!heard(live)) await Bun.sleep(1);
    expect(live.code).toBe(0);
  });

  test("in development the log says that it has to be called, once, and not to a site with our sessions", async () => {
    const said = spyOn(console, "log").mockImplementation(() => {});
    const hints = () => said.mock.calls.filter(([line]) => String(line).includes("rt.revoke(")).length;
    try {
      await using own = serveSessions({ dev: true });
      expect((await own.socket(await own.signIn(admin))).frames[0]!.t).toBe("ok");
      await using named = serveSessions({ dev: true, auth });
      await named.socket("token=ann.phone");
      expect(hints()).toBe(0);
      await using other = serveSessions({ dev: true, auth: () => admin });
      for (let i = 0; i < 2; i++) await other.socket("");
      expect(hints()).toBe(1);
    } finally {
      said.mockRestore();
    }
  });
});

describe("a message that is sent while the connection is away", () => {
  const ann: User = { id: "ann" };

  test("goes out while the connection is there, and otherwise its sender hears that it didn't", async () => {
    const heard: string[] = [];
    const errors: string[] = [];
    const said: string[] = [];
    let line: Bun.ServerWebSocket<unknown>;
    let isOver = false;
    const rt = createRealtime<User>({ auth: () => ann });
    rt.channel<object, unknown, string>("chat", { onMessage: ({ data }) => void heard.push(data) });
    const websocket: typeof rt.websocket = {
      ...rt.websocket,
      open(ws) {
        line = ws;
        return isOver ? ws.close(4003, "Access revoked") : rt.websocket.open!(ws);
      },
    };
    await using server = Bun.serve({ port: 0, websocket, fetch: (req, srv) => rt.handle(req, srv) });
    rt.attach(server);
    let room: ChannelHandle | undefined;
    const client = connect(server.url.href.replace("http", "ws") + "_bloodjet/rt", {
      maxDelayMs: 20,
      onStatus(status) {
        said.push(status);
        room?.send(status);
      },
    });
    room = client.join("chat", { onError: (code) => errors.push(code) });
    room.send("connecting");
    await until(() => heard.length === 1);
    line!.terminate();
    await until(() => heard.length === 2);
    isOver = true;
    line!.terminate();
    await until(() => said.at(-1) === "closed");
    client.close();
    expect(heard).toEqual(["open", "open"]);
    // Each other word of `onStatus`, but the first one, which came before anybody could write.
    expect(errors).toEqual(said.filter((status) => status !== "open").map(() => "not_sent"));
  });

  test("of somebody `auth` knows by a header arrives when it is sent after 'open', also on the next connection", async () => {
    const heard: string[] = [];
    const errors: string[] = [];
    let cut = () => {};
    const rt = createRealtime<User>({ auth: (req) => JSON.parse(req.headers.get("x-user")!) });
    rt.channel<object, string>("chat", { onMessage: ({ auth, data }) => void heard.push(`${auth.id}: ${data}`) });
    const websocket: typeof rt.websocket = {
      ...rt.websocket,
      open: (ws) => ((cut = () => ws.terminate()), rt.websocket.open!(ws)),
    };
    await using server = Bun.serve({ port: 0, websocket, fetch: (req, srv) => rt.handle(req, srv) });
    rt.attach(server);
    const { WebSocket: PlainWebSocket } = globalThis;
    globalThis.WebSocket = class extends PlainWebSocket {
      constructor(url: string) {
        super(url, { headers: { "x-user": JSON.stringify(ann) } } as never);
      }
    } as never;
    try {
      let opened = 0;
      const client = connect(server.url.href.replace("http", "ws") + "_bloodjet/rt", {
        maxDelayMs: 20,
        onStatus(status) {
          if (status === "open") room.send(`open ${++opened}`);
        },
      });
      const room = client.join<never, string>("chat", { onError: (code) => errors.push(code) });
      while (heard.length < 1) await Bun.sleep(1);
      cut();
      while (heard.length < 2) await Bun.sleep(1);
      client.close();
    } finally {
      globalThis.WebSocket = PlainWebSocket;
    }
    expect([heard, errors]).toEqual([["ann: open 1", "ann: open 2"], []]);
  });

  test("that isn't sent is explained once in the console in dev, unless the page listens for it", async () => {
    const { BLOODJET_DEV } = process.env;
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    const explained = () => warned.mock.calls.filter(([text]) => String(text).includes('says "open"')).length;
    const refuse = (onError?: () => void) => {
      const client = connect("ws://127.0.0.1:9");
      const room = client.join<never, string>("chat", { onError });
      client.close();
      for (let i = 0; i < 2; i++) room.send("too late");
    };
    try {
      process.env.BLOODJET_DEV = "false";
      refuse();
      process.env.BLOODJET_DEV = "true";
      refuse(() => {});
      expect(explained()).toBe(0);
      refuse();
      refuse();
      expect(explained()).toBe(1);
    } finally {
      process.env.BLOODJET_DEV = BLOODJET_DEV;
      if (BLOODJET_DEV === undefined) delete process.env.BLOODJET_DEV;
      warned.mockRestore();
    }
  });

  test("waits for the answer to its join, however long `authorize` takes, and comes after what was missed", async () => {
    const asked: PromiseWithResolvers<boolean>[] = [];
    const heard: string[] = [];
    const rt = createRealtime<User>({ auth: () => ann });
    const room = rt.channel<object, string, string>("room", {
      history: 10,
      authorize() {
        asked.push(Promise.withResolvers());
        return asked.at(-1)!.promise;
      },
      onMessage: ({ data, reply }) => (heard.push(data), reply(`re: ${data}`)),
    });
    let cut = () => {};
    let arrived = 0;
    const websocket: typeof rt.websocket = {
      ...rt.websocket,
      open(ws) {
        cut = () => ws.terminate();
        return rt.websocket.open!(ws);
      },
      message(ws, text) {
        if (String(text).includes('"t":"m"')) arrived++;
        return rt.websocket.message!(ws, text);
      },
    };
    await using server = Bun.serve({ port: 0, websocket, fetch: (req, srv) => rt.handle(req, srv) });
    rt.attach(server);
    await room.publish({}, "missed");
    const got: string[] = [];
    let onAway = () => {};
    const opened = Promise.withResolvers<void>();
    let onOpen: () => void = opened.resolve;
    const client = connect(server.url.href.replace("http", "ws") + "_bloodjet/rt", {
      maxDelayMs: 20,
      onStatus(status) {
        if (status === "open") onOpen();
        if (status === "reconnecting") onAway();
      },
    });
    const handlers = {
      rewind: 10,
      onMessage: (text: string) => void got.push(text),
      onError: (code: string) => void got.push(code),
    };
    /** Lets somebody in or not, once what they sent is here and the server had time to refuse it. */
    const answer = async (count: number, isAllowed: boolean) => {
      await until(() => arrived === count && asked.length);
      await Bun.sleep(20);
      asked.splice(0).forEach(({ resolve }) => resolve(isAllowed));
    };

    const first = client.join<string, string>("room", handlers);
    await opened.promise;
    for (const text of ["1", "2", "3"]) first.send(text);
    await answer(3, true);
    await until(() => got.length === 4);
    expect([heard, got]).toEqual([
      ["1", "2", "3"],
      ["missed", "re: 1", "re: 2", "re: 3"],
    ]);

    // The line breaks, and something is published and written meanwhile.
    const away = Promise.withResolvers<unknown>();
    onAway = () => {
      away.resolve(room.publish({}, "missed too"));
      onAway = () => {};
    };
    onOpen = () => first.send("4");
    cut();
    await away.promise;
    await answer(4, true);
    await until(() => got.length === 6);
    expect(got.slice(4)).toEqual(["missed too", "re: 4"]);

    // What was sent to a channel that was left before it answered is held up by nothing any more.
    first.leave();
    for (let i = 5; i < 14; i++) {
      const left = client.join<string, string>("room", { ...handlers, rewind: 0 });
      left.send("too late");
      await until(() => arrived === i && asked.length);
      left.leave();
      await Bun.sleep(5);
      await answer(i, true);
      await Bun.sleep(5);
    }
    // A part of the page goes and comes back at once.
    const second = client.join<string, string>("room", { ...handlers, rewind: 0 });
    second.send("5");
    await answer(14, true);
    await until(() => got.length === 7);
    expect(got[6]).toBe("re: 5");

    second.leave();
    const third = client.join<string, string>("room", handlers);
    third.send("6");
    third.send("7");
    await answer(16, false);
    await until(() => got.length === 10);
    expect([heard.length, got.slice(7).sort()]).toEqual([5, ["forbidden", "not_sent", "not_sent"]]);
    client.close();
  }, 20_000);
});

describe("a site with live connections", () => {
  test("three tabs stay connected during 20 page views that extend the session, and no other cookie matters", async () => {
    using server = await start(await makeSite(), 0);
    const { act, socket, stream } = browserOf(server.url.origin);
    const cookie = `${await act("in")}; theme=dark; consent=all`;
    const tabs = [await socket(cookie), await socket(cookie, {}, "?tab=2")];
    const streamed = await stream(cookie);
    const asked = Number(await (await fetch(`${server.url.origin}/api/do`)).text());
    let rolled = 0;
    for (let i = 1; i <= 20; i++) {
      await Bun.sleep(2);
      if (await act("view", cookie)) rolled++;
      await act("consent", cookie);
    }
    await act("tell");
    while (!tabs.every(heard) || !streamed.text.includes("secret")) await Bun.sleep(1);
    expect(rolled).toBeGreaterThan(15);
    expect(tabs.map(({ code }) => code)).toEqual([0, 0]);
    // No live connection was asked about because of it.
    expect(Number(await (await fetch(`${server.url.origin}/api/do`)).text())).toBe(asked);
    await act("clear", cookie);
    await Promise.all([...tabs, streamed].map(({ ended }) => ended));
  }, 20_000);

  test("a lost role counts at once, also when a channel reads the session after that page was answered", async () => {
    using server = await start(await makeSite(), 0);
    const { act, socket } = browserOf(server.url.origin);
    const cookie = await act("in");
    const live = await socket(cookie, { c: "staff" });
    expect(live.frames[0]!.t).toBe("ok");
    await act("demote", cookie);
    await act("goOn");
    await live.ended;
    await act("tellStaff");
    expect([live.code, live.frames.map(({ t }) => t)]).toEqual([0, ["ok", "rv"]]);
  });

  test("in development without HTTPS, where cookies have other names, a check lets everybody stay who may", async () => {
    await using server = dev(await makeSite(), 0);
    const { act, socket, stream } = browserOf(server.url.origin);
    const asked = async () => Number(await (await fetch(`${server.url.origin}/api/do`)).text());
    const cookie = await act("in");
    expect(cookie).toStartWith("bloodjet_session=");
    const live = await socket(cookie);
    // This channel reads the session itself, when somebody joins and at each check.
    const reads = await socket(cookie, { c: "staff" }, "?tab=2");
    const streamed = await stream(cookie, "", "staff");
    expect([live.frames[0]!.t, reads.frames[0]!.t, streamed.status]).toEqual(["ok", "ok", 200]);

    const before = await asked();
    await act("rename", cookie);
    // Once for both sockets, and once for the event stream, which came with other headers.
    while ((await asked()) < before + 2) await Bun.sleep(5);
    await act("tell");
    await act("tellStaff");
    await Promise.race([live.ended, reads.ended, until(() => heard(live) && heard(reads))]);
    expect([live.code, reads.code, reads.frames.map(({ t }) => t)]).toEqual([0, 0, ["ok", "m"]]);
    while (!streamed.text.includes("secret")) await Bun.sleep(5);

    await act("clear", cookie);
    await Promise.all([live.ended, reads.ended, streamed.ended]);
    expect([live.code, reads.code]).toEqual([4101, 4101]);
  }, 20_000);

  test.skipIf(process.platform !== "linux")(
    "two sessions of one user in several workers without Redis: one ends everywhere, the other stays",
    async () => {
      const dir = await makeSite();
      using probe = Bun.serve({ port: 0, fetch: () => new Response() });
      const port = probe.port!;
      await probe.stop(true);
      const site = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "start", dir], {
        env: {
          ...process.env,
          NODE_ENV: "production",
          HOST: "127.0.0.1",
          WORKERS: "2",
          PORT: String(port),
        },
        stdout: "ignore",
        stderr: "inherit",
      });
      try {
        const base = `http://127.0.0.1:${port}`;
        while (!(await fetch(base).catch(() => null))?.ok) await Bun.sleep(25);
        const { act, socket } = browserOf(base);
        for (const change of ["clear", "others"]) {
          const [phone, laptop] = [await act("in"), await act("in")];
          // Each connection reaches either worker, so with 20 both have some.
          const open = (cookie: string) => Promise.all(Array.from({ length: 20 }, () => socket(cookie)));
          const [ends, stays] = [await open(phone), await open(laptop)];
          expect([...ends, ...stays].every(({ frames }) => frames[0]?.t === "ok")).toBe(true);
          await act(change, change === "clear" ? phone : laptop);
          // Which worker answers is chance too.
          await Promise.all(Array.from({ length: 10 }, () => act("tell")));
          await Promise.all(ends.map(({ ended }) => ended));
          expect(ends.filter(heard)).toEqual([]);
          // Each worker tells only its own, and all ten can have reached the same one.
          while (!stays.every(heard)) await act("tell");
          expect(stays.filter(({ code }) => code)).toEqual([]);
          for (const { ws } of stays) ws.close();
        }
      } finally {
        site.kill("SIGTERM");
        await site.exited;
      }
    },
    30_000,
  );
});

describe("a live connection gets the request that middleware left", () => {
  /** Middleware names the visitor. What the visitor says about that must never arrive. */
  async function makeNamedSite(): Promise<string> {
    const dir = mkdtempSync(join(root, "named-"));
    mkdirSync(join(dir, "api"));
    writeFileSync(
      join(dir, "live.ts"),
      `import { createRealtime } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/realtime.ts"))};
export const asked = [];
export const rt = createRealtime({
  maxConnections: 1,
  auth: (req) => {
    asked.push({ user: req.headers.get("x-user"), proxy: req.headers.get("proxy-authorization"), path: new URL(req.url).pathname });
    return { id: req.headers.get("x-user") };
  },
});
rt.channel("admins", { authorize: ({ auth }) => auth?.id === "guest" });
`,
    );
    writeFileSync(
      join(dir, "api/asked.ts"),
      `import { asked } from "../live";
export const GET = () => Response.json(asked.splice(0));
`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import { rt } from "./live";
export default {
  visitor: null,
  realtime: rt,
  rewrites: [{ from: "/live", to: "/_bloodjet/rt" }],
  middleware: (req, _ctx, next) => (req.headers.set("x-user", "guest"), next()),
  pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }],
};`,
    );
    await publish(dir);
    return dir;
  }

  test("whatever the visitor names, encodes or sends along", async () => {
    using server = await start(await makeNamedSite(), 0);
    const base = server.url.origin;
    const headers = {
      origin: base,
      cookie: `sid=${"s".repeat(40)}`,
      "x-user": "admin",
      "proxy-authorization": "Basic YTpi",
    };
    const asked = async () => (await fetch(`${base}/api/asked`)).json();
    const guestAt = (path: string) => ({ user: "guest", proxy: null, path });

    const socket = await openSocket(`${base.replace("http", "ws")}/_bloodjet/rt`, headers);
    expect(socket.frames.map(({ t }) => t)).toEqual(["ok"]);
    socket.ws.close();
    await socket.ended;
    const [first, ...later] = await asked();
    expect(first).toEqual(guestAt("/_bloodjet/rt"));
    for (const request of later) expect(request).toEqual(first);

    // There is one place, so each of these also shows that the one before it was noticed to have left.
    for (const address of ["/_bloodjet/%72t", "/live", "/_bloodjet/rt"]) {
      const visitor = new AbortController();
      let status = 503;
      while (status === 503) {
        const res = await fetch(`${base}${address}?channel=admins`, { headers, signal: visitor.signal });
        status = res.status;
        if (status === 503) await res.body?.cancel();
      }
      expect({ address, status }).toEqual({ address, status: 200 });
      visitor.abort();
      expect((await asked())[0]).toEqual(guestAt("/_bloodjet/rt"));
    }
  });

  const ann = `sid=ann${"a".repeat(40)}`;
  const bob = `sid=bob${"b".repeat(40)}`;
  const sealed = `sid=${"x".repeat(40)}`;
  test.each([
    { does: "signs the visitor out", holds: ann, onEach: null, onChange: "", answers: "sid=; Max-Age=0" },
    { does: "makes them another visitor", holds: ann, onEach: null, onChange: bob, answers: bob },
    { does: "opens a sealed cookie", holds: sealed, onEach: ann, onChange: ann, answers: "sid=; Max-Age=0" },
  ])(
    "the browser hears of a new visitor by the cookies it holds, when middleware $does for the page",
    async (cookies) => {
      const dir = mkdtempSync(join(root, "changing-"));
      writeFileSync(
        join(dir, "site.tsx"),
        `const { onEach, onChange, answers } = ${JSON.stringify(cookies)};
export default {
  navigation: true,
  middleware: async (req, _ctx, next) => {
    const isChange = new URL(req.url).pathname === "/change/";
    const cookie = isChange ? onChange : onEach;
    if (cookie !== null) req.headers.set("cookie", cookie);
    const answer = await next();
    if (isChange) answer.headers.append("Set-Cookie", answers + "; Path=/; HttpOnly");
    return answer;
  },
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
    { path: "/change/", meta: { title: "Change" }, render: ({ cookies }) => <main>{cookies.get("sid") ?? "nobody"}</main> },
  ],
};`,
      );
      await publish(dir);
      using server = await start(dir, 0);
      const get = async (path: string, cookie: string) => {
        const answer = await fetch(new URL(path, server.url), { headers: { origin: server.url.origin, cookie } });
        const lines = answer.headers.getSetCookie().map((line) => Bun.Cookie.parse(line));
        return { text: await answer.text(), mark: lines.find(({ name }) => name === "__Host-bj_visitor") };
      };
      const marks = `__Host-bj_visitor=${"a".repeat(32)}; __Host-bj_visitor_key=${"b".repeat(32)}`;
      const before = await get("/change/", `${cookies.holds}; ${marks}`);
      expect(before.text).toContain(cookies.onChange.slice(4) || "nobody");
      // The browser hears of whom it has the cookies now, whatever middleware read in them.
      if (cookies.answers === bob) expect(before.mark?.value).toMatch(/^[0-9a-f]{32}$/);
      else expect(before.mark).toMatchObject({ value: "", maxAge: 0 });
    },
  );

  test("a session that middleware opens from a cookie of its own ends the connection too", async () => {
    const dir = mkdtempSync(join(root, "sealed-"));
    const from = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
    writeFileSync(
      join(dir, "site.tsx"),
      `import { createRealtime } from ${from("batteries/realtime.ts")};
import { createSession } from ${from("batteries/session.ts")};
const sessions = createSession({ store: ":memory:" });
// Only middleware reads the session.
const rt = createRealtime({ auth: (req) => ({ id: req.headers.get("x-profile") }) });
rt.channel("admins");
let held = "";
export default {
  visitor: sessions,
  realtime: rt,
  middleware: async (req, ctx, next) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/in/") await sessions.regenerate(ctx, { profile: "p1" }, { userId: "7" });
    if (pathname === "/all/") await sessions.revokeAll("7");
    if (req.headers.get("cookie") === "sealed=1") req.headers.set("cookie", held);
    const user = await sessions.get(req);
    if (user) req.headers.set("x-profile", user.profile);
    if (pathname === "/out/") await sessions.clear(ctx);
    const answer = await next();
    if (pathname === "/in/") held = ctx.cookies.toSetCookieHeaders()[0].split(";")[0];
    return answer;
  },
  pages: ["/", "/in/", "/out/", "/all/"].map((path) => ({ path, meta: { title: "Page" }, render: () => <main>Page</main> })),
};`,
    );
    await publish(dir);
    using server = await start(dir, 0);
    const base = server.url.origin;
    const headers = { origin: base, cookie: "sealed=1" };
    for (const way of ["/out/", "/all/"]) {
      await fetch(`${base}/in/`);
      const live = await openSocket(`${base.replace("http", "ws")}/_bloodjet/rt`, headers);
      expect(live.frames[0]!.t).toBe("ok");
      await fetch(base + way, { headers });
      await live.ended;
      expect([way, live.code]).toEqual([way, 4101]);
    }
  });
});

test.each(["the session", "a header of middleware"])(
  "a sign-out while the connection is still in slow middleware counts, when `auth` reads %s",
  async (source) => {
    const dir = mkdtempSync(join(root, "slow-"));
    const from = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
    writeFileSync(
      join(dir, "site.tsx"),
      `import { createRealtime } from ${from("batteries/realtime.ts")};
import { createSession } from ${from("batteries/session.ts")};
const sessions = createSession({ store: ":memory:" });
const readsHeader = ${source !== "the session"};
const rt = createRealtime({
  auth: (req, cookies) => (readsHeader ? { id: req.headers.get("x-user") } : sessions.get(req, cookies)),
});
const inbox = rt.channel("admins", { history: 1, authorize: ({ auth }) => auth?.id === "ann" });
let asked = Promise.withResolvers();
let goOn = Promise.withResolvers();
export default {
  visitor: sessions,
  realtime: rt,
  middleware: async (req, ctx, next) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/in/") await sessions.regenerate(ctx, { id: "ann" }, { userId: "7" });
    if (pathname === "/tell/") await inbox.publish({}, "secret");
    if (pathname === "/asked/") await asked.promise;
    if (pathname === "/go-on/") goOn.resolve();
    if (pathname === "/out/") await sessions.clear(ctx);
    if (pathname === "/all/") await sessions.revokeAll("7");
    if (pathname === "/again/") [asked, goOn] = [Promise.withResolvers(), Promise.withResolvers()];
    if (pathname === rt.path) {
      const user = await sessions.get(req);
      if (user) req.headers.set("x-user", user.id);
      asked.resolve();
      await goOn.promise;
    }
    return next();
  },
  pages: ["/", "/in/", "/tell/", "/asked/", "/go-on/", "/out/", "/all/", "/again/"].map((path) => ({
    path,
    meta: { title: "Page" },
    render: () => <main>Page</main>,
  })),
};`,
    );
    await publish(dir);
    using server = await start(dir, 0);
    const base = server.url.origin;
    const { socket, stream } = browserOf(base);
    const visit = async (path: string, cookie = "") => {
      const res = await fetch(base + path, { headers: { cookie } });
      expect(res.status).toBe(200);
      return res.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    };
    await visit("/tell/");
    for (const way of ["/out/", "/all/"])
      for (const open of [socket, stream]) {
        const cookie = await visit("/in/");
        const opening = open(cookie, (open === stream ? "&rewind=1" : { w: 1 }) as never);
        await visit("/asked/");
        await visit(way, cookie);
        await visit("/go-on/");
        const live = await opening;
        if ("text" in live) await live.ended;
        expect([way, "text" in live ? live.text.includes("secret") : heard(live) > 0]).toEqual([way, false]);
        await visit("/again/");
      }
  },
);

describe("many clients that come back together", () => {
  test("event streams get different times to come back, and pages that must load again do so spread out", async () => {
    const rt = createRealtime();
    rt.channel("admins", { public: true });
    using server = Bun.serve({ port: 0, websocket: rt.websocket, fetch: (req, srv) => rt.handle(req, srv) });
    rt.attach(server);
    const { socket, stream } = browserOf(`http://127.0.0.1:${server.port}`);
    const streams = await Promise.all(Array.from({ length: 20 }, () => stream("")));
    const waits = streams.map(({ text }) => Number(text.match(/^retry: (\d+)$/m)![1]));
    expect(new Set(waits).size).toBeGreaterThan(10);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(5000);

    const waitOf = (live: { frames: { r?: number }[] }) => live.frames.at(-1)!.r!;
    const greedy = await socket("", { s: "1-1" });
    for (let i = 0; i < 50; i++) greedy.ws.send(JSON.stringify({ t: "j", c: "admins", s: "1-1" }));
    while (greedy.frames.length < 51) await Bun.sleep(5);
    // Who asks often makes nobody wait: 20 streams and 2 sockets are open.
    expect(waitOf(await socket("", { s: "1-1" }))).toBeLessThanOrEqual(220);

    const many = await Promise.all(Array.from({ length: 1000 }, () => socket("")));
    for (const { ws } of many) ws.send(JSON.stringify({ t: "j", c: "admins", s: "1-1" }));
    while (many.some(({ frames }) => frames.length < 2)) await Bun.sleep(5);
    const seconds = Map.groupBy(many.map(waitOf), (wait) => Math.floor(wait / 1000));
    expect(seconds.size).toBeGreaterThanOrEqual(10);
    expect(Math.max(...[...seconds.values()].map(({ length }) => length))).toBeLessThan(200);
    for (const { ws } of [...many, greedy]) ws.close();
    rt.detach!(server);
  }, 20_000);
});
