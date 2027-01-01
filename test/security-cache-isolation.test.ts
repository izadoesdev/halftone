import { describe, expect, test } from "bun:test";
import { rmSafeSync } from "./_platform";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";

/**
 * Full shared-cache isolation matrix across:
 *   1. Module-level cached() first fill (runs outside any visitor scope)
 *   2. Module-level cached() background stale-while-revalidate refresh
 *   3. Calling cached() inside a request scope (throws module-level guidance)
 *   4. Passing non-JSON visitor objects (Request, Headers, ctx, CookieMap, class, fn, undefined prop)
 *   5. Page with `revalidate: 60` (both GET and POST form action re-render)
 */
const LOADER_PROBES = [
  "getContext-cookies",
  "getRequest-headers",
  "getClient-ip",
  "clientIp",
  "getContext-locals",
  "draft-isEnabled",
  "csp-nonce",
] as const;

const REVALIDATE_PROBES = [
  "ctx-cookies",
  "getContext-cookies",
  "ctx-req-headers-cookie",
  "ctx-req-headers-auth",
  "getRequest",
  "ctx-client",
  "getClient",
  "clientIp",
  "ctx-locals",
  "getContext-locals",
  "session-get",
  "draft-verify",
  "csp-nonce",
] as const;

describe("Per-visitor shared-cache isolation matrix (module-level cached(), SWR refresh, revalidate)", () => {
  test("every per-visitor handle throws across cached() first fill, background SWR refresh, and revalidate GET/POST", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-cache-iso-matrix-"));
    const repo = join(import.meta.dir, "..");
    try {
      const secret = "0123456789abcdef0123456789abcdef-draft";
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(repo, "src/index.tsx"))};
import { cached, getClient, getContext, getNonce, getRequest, revalidateTag } from ${JSON.stringify(join(repo, "src/server/public-server.ts"))};
import { clientIp } from ${JSON.stringify(join(repo, "src/batteries/ratelimit.ts"))};
import { createSession, sqliteSessionStore } from ${JSON.stringify(join(repo, "src/batteries/session.ts"))};
import { draftMode } from ${JSON.stringify(join(repo, "src/batteries/draft.ts"))};

const sessions = createSession<{ user: string }>({ store: sqliteSessionStore(":memory:") });
const swrSeeded = new Set<string>();
const swrErrors: Record<string, string> = {};

function runLoaderProbe(kind: string) {
  switch (kind) {
    case "getContext-cookies": return getContext().cookies.get("u");
    case "getRequest-headers": return getRequest().headers.get("cookie");
    case "getClient-ip": return getClient().ip;
    case "clientIp": return clientIp();
    case "getContext-locals": return getContext().locals.who;
    case "draft-isEnabled": return draftMode.isEnabled();
    case "csp-nonce": return getNonce();
    default: throw new Error("unknown probe " + kind);
  }
}

const getFirstProbe = cached("first-probe", async (kind: string) => String(runLoaderProbe(kind) ?? "empty"), { ttl: 60 });
const getSwrProbe = cached(
  "swr-probe",
  async (kind: string) => {
    if (!swrSeeded.has(kind)) {
      swrSeeded.add(kind);
      return "SEED";
    }
    try {
      const leaked = runLoaderProbe(kind);
      swrErrors[kind] = "LEAKED:" + String(leaked);
      return "LEAKED:" + String(leaked);
    } catch (e: any) {
      swrErrors[kind] = "THREW:" + e.message;
      throw e;
    }
  },
  { ttl: 60, swr: 60, tags: (kind) => ["swr-" + kind] },
);
const getArgTest = cached("arg-test", async (x: unknown) => x, { ttl: 60 });

const mw = async (req: Request, ctx: any, next: () => Promise<Response>) => {
  ctx.locals.who = req.headers.get("x-who") ?? "anon";
  return next();
};

export default {
  csp: true,
  draftSecret: ${JSON.stringify(secret)},
  middleware: mw,
  visitor: null, pages: [
    { path: "/", meta: { title: "H" }, body: <h1>H</h1> },
    {
      path: "/first/[kind]/",
      render: async (ctx) => {
        const kind = ctx.params.kind!;
        let out = "NO_THROW";
        try {
          const val = await getFirstProbe(kind);
          out = "LEAKED:" + val;
        } catch (e: any) {
          out = "THREW:" + e.message;
        }
        return <pre id="out">{out}</pre>;
      },
    },
    {
      path: "/swr/[kind]/",
      render: async (ctx) => {
        const kind = ctx.params.kind!;
        const val = await getSwrProbe(kind);
        return <pre id="out">{val}|{swrErrors[kind] ?? "NONE"}</pre>;
      },
    },
    {
      path: "/stale/[kind]/",
      render: async (ctx) => {
        await revalidateTag("swr-" + ctx.params.kind!, "stale");
        return <p>STALED</p>;
      },
    },
    {
      path: "/bad-def/",
      render: async (ctx) => {
        try {
          const fn = cached("in-req", async () => ctx.request.headers.get("authorization"));
          return <pre>{String(await fn())}</pre>;
        } catch (e: any) {
          return <pre>THREW:{e.message}</pre>;
        }
      },
    },
    {
      path: "/bad-args/",
      render: async (ctx) => {
        const cases: [string, unknown][] = [
          ["req", ctx.request],
          ["hdr", ctx.request.headers],
          ["ctx", ctx],
          ["getContext", getContext()],
          ["cookies", ctx.cookies],
          ["class", new Date()],
          ["fn", () => 1],
          ["undefProp", { a: undefined }],
        ];
        const results: Record<string, string> = {};
        for (const [k, v] of cases) {
          try {
            await getArgTest(v);
            results[k] = "ALLOWED";
          } catch (e: any) {
            results[k] = "THREW:" + e.message;
          }
        }
        return <pre>{JSON.stringify(results)}</pre>;
      },
    },
    {
      path: "/reval/[kind]/",
      revalidate: 60,
      render: async (ctx) => {
        const kind = ctx.params.kind!;
        let out = "NO_THROW";
        try {
          let v: unknown;
          if (kind === "ctx-cookies") v = ctx.cookies.get("u");
          else if (kind === "getContext-cookies") v = getContext().cookies.get("u");
          else if (kind === "ctx-req-headers-cookie") v = ctx.request.headers.get("cookie");
          else if (kind === "ctx-req-headers-auth") v = ctx.request.headers.get("authorization");
          else if (kind === "getRequest") v = getRequest().url;
          else if (kind === "ctx-client") v = ctx.client?.ip;
          else if (kind === "getClient") v = getClient().ip;
          else if (kind === "clientIp") v = clientIp();
          else if (kind === "ctx-locals") v = ctx.locals.who;
          else if (kind === "getContext-locals") v = getContext().locals.who;
          else if (kind === "session-get") v = await sessions.get(ctx.request);
          else if (kind === "draft-verify") v = draftMode.verify(ctx.request, { secret: ${JSON.stringify(secret)} });
          else if (kind === "csp-nonce") v = getNonce();
          out = "LEAKED:" + String(v);
        } catch (e: any) {
          out = "THREW:" + e.message;
        }
        return <pre id="out">{out}</pre>;
      },
      action: async () => ({ failed: true }),
    },
  ],
} satisfies Site;
`,
      );

      await publish(dir, { json: true });
      using srv = await start(dir, 0);
      const base = srv.url.origin;
      const alice = { Cookie: "u=ALICE_SECRET", Authorization: "Bearer ALICE_BEARER", "x-who": "ALICE_LOCAL" };

      // 1) cached() first fill: every per-visitor probe throws
      for (const kind of LOADER_PROBES) {
        const text = await (await fetch(`${base}/first/${kind}/`, { headers: alice })).text();
        expect(text, `first:${kind}`).toContain("THREW:");
        expect(text, `first:${kind}`).not.toContain("ALICE_");
      }

      // 2) cached() stale background refresh: seed -> stale -> Alice triggers background refresh -> throws & Bob sees SEED
      for (const kind of LOADER_PROBES) {
        const seed = await (await fetch(`${base}/swr/${kind}/`)).text();
        expect(seed, `swr-seed:${kind}`).toContain("SEED");
        await fetch(`${base}/stale/${kind}/`);
        await fetch(`${base}/swr/${kind}/`, { headers: alice });
        await Bun.sleep(20);
        const bob = await (await fetch(`${base}/swr/${kind}/`)).text();
        expect(bob, `swr-bob:${kind}`).toContain("SEED|THREW:");
        expect(bob, `swr-bob:${kind}`).not.toContain("ALICE_");
      }

      // 3) Calling cached() inside a request scope throws module-level guidance
      const badDef = await (await fetch(`${base}/bad-def/`, { headers: alice })).text();
      expect(badDef).toContain("THREW:");
      expect(badDef).toContain("module level");

      // 4) Non-JSON arguments (Request, Headers, ctx, getContext(), cookies, Date, fn, undefined prop) all throw
      const badArgs = await (await fetch(`${base}/bad-args/`, { headers: alice })).text();
      expect(badArgs).not.toContain("ALLOWED");
      for (const k of ["req", "hdr", "ctx", "getContext", "cookies", "class", "fn", "undefProp"]) {
        expect(badArgs).toContain(`&quot;${k}&quot;:&quot;THREW:`);
      }

      // 5) revalidate shared page render: every per-visitor probe throws on BOTH GET and POST action re-render
      for (const kind of REVALIDATE_PROBES) {
        const text = await (await fetch(`${base}/reval/${kind}/`, { headers: alice })).text();
        expect(text, `reval-get:${kind}`).toContain("THREW:");
        expect(text, `reval-get:${kind}`).toContain("is the same for everybody (revalidate)");
        expect(text, `reval-get:${kind}`).not.toContain("ALICE_");
      }
      const postRes = await fetch(`${base}/reval/getRequest/`, {
        method: "POST",
        headers: { ...alice, Origin: base, "Content-Type": "application/x-www-form-urlencoded" },
        body: "a=1",
      });
      const postText = await postRes.text();
      expect(postText).toContain("THREW:");
      expect(postText).toContain("is the same for everybody (revalidate)");
      expect(postText).not.toContain("ALICE_");
    } finally {
      rmSafeSync(dir);
    }
  });
});
