import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { connect } from "node:net";
import { join } from "node:path";
import { dev } from "../src/dev/server";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.dev-rebind-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

function rawReq(port: number, payload: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    sock.on("data", (d) => {
      chunks.push(typeof d === "string" ? Buffer.from(d) : d);
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes("\r\n\r\n") && payload.includes("Connection: Upgrade")) {
        sock.end();
      }
    });
    sock.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const sep = text.indexOf("\r\n\r\n");
      const head = sep === -1 ? text : text.slice(0, sep);
      const body = sep === -1 ? "" : text.slice(sep + 4);
      const m = /^HTTP\/\S+\s+(\d+)/.exec(head);
      resolve({ status: m ? Number(m[1]) : 0, body });
    });
    sock.on("error", reject);
    sock.write(payload);
  });
}

test("dev blocks DNS rebinding with actionable 403 + deduped log, allows *.localhost and allowedOrigins, and ignores Bun.env.HOST", async () => {
  await write("api/secret.ts", `export const GET = () => Response.json({ secret: "DEV_PRIVATE" });`);
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      allowedOrigins: ["https://tunnel.example"],
      pages: [{ path: "/", meta: { title: "Home" }, body: <main>DEV_HOME</main> }],
    } satisfies Site;`,
  );

  const prevHost = Bun.env.HOST;
  Bun.env.HOST = "0.0.0.0";
  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    using srv = dev(root, 0);
    // dev() must NOT read Bun.env.HOST (prod HOST=0.0.0.0 in .env stays bound to 127.0.0.1)
    expect(srv.hostname).toBe("127.0.0.1");

    const port = srv.port!;
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/_bloodjet/cache`)).status).toBe(200);

    // *.localhost subdomains (multi-tenant local dev) MUST work (200)
    for (const h of [`app.localhost:${port}`, `tenant.app.localhost:${port}`]) {
      const rSub = await rawReq(port, `GET / HTTP/1.1\r\nHost: ${h}\r\nConnection: close\r\n\r\n`);
      expect(rSub.status).toBe(200);
      expect(rSub.body).toContain("DEV_HOME");
    }

    const evilHost = `evil-rebind.attacker:${port}`;
    const evilOrigin = `http://${evilHost}`;

    // 1) DNS rebinding on page -> 403 with actionable message naming the blocked host and allowedOrigins in site.tsx
    const rPage = await rawReq(
      port,
      `GET / HTTP/1.1\r\nHost: ${evilHost}\r\nOrigin: ${evilOrigin}\r\nConnection: close\r\n\r\n`,
    );
    expect(rPage.status).toBe(403);
    expect(rPage.body).not.toContain("DEV_HOME");
    expect(rPage.body).toContain(evilHost);
    expect(rPage.body).toContain("allowedOrigins");
    expect(rPage.body).toContain("site.tsx");

    // 2) DNS rebinding on /api/* -> 403, and repeated requests do NOT flood terminal logs (deduped)
    for (let i = 0; i < 4; i++) {
      const rApi = await rawReq(
        port,
        `GET /api/secret HTTP/1.1\r\nHost: ${evilHost}\r\nOrigin: ${evilOrigin}\r\nConnection: close\r\n\r\n`,
      );
      expect(rApi.status).toBe(403);
      expect(rApi.body).not.toContain("DEV_PRIVATE");
    }
    const hostWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes(evilHost));
    expect(hostWarns.length).toBe(1);
    expect(String(hostWarns[0]![0])).toContain("allowedOrigins");

    // 3) DNS rebinding & cross-origin on /_bloodjet/cache -> 403
    expect(
      (
        await rawReq(
          port,
          `GET /_bloodjet/cache HTTP/1.1\r\nHost: ${evilHost}\r\nOrigin: ${evilOrigin}\r\nConnection: close\r\n\r\n`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await rawReq(
          port,
          `GET /_bloodjet/cache HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.attacker\r\nConnection: close\r\n\r\n`,
        )
      ).status,
    ).toBe(403);

    // Browsers send no Origin for a picture, a frame or a link of another website, but they say where it comes from.
    const askTool = (path: string, from: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, { headers: { Accept: "text/html", "Sec-Fetch-Site": from } });
    for (const path of ["/_bloodjet/cache", "/_bloodjet/panel?path=/"]) {
      for (const from of ["cross-site", "same-site"]) expect((await askTool(path, from)).status, path).toBe(403);
      for (const from of ["same-origin", "none"]) expect((await askTool(path, from)).status, path).toBe(200);
    }
    expect((await askTool("/_bloodjet/cache", "none")).headers.get("X-Frame-Options")).toBe("DENY");

    // 4) DNS rebinding WebSocket upgrade on /_bloodjet/dev.js -> 403 (NOT 101!)
    const upgrade = (host: string) =>
      rawReq(
        port,
        `GET /_bloodjet/dev.js HTTP/1.1\r\nHost: ${host}\r\nOrigin: http://${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    expect((await upgrade(`127.0.0.1:${port}`)).status).toBe(101);
    expect((await upgrade(evilHost)).status).toBe(403);

    // 5) Explicitly configured allowedOrigins tunnel works on pages (while /_bloodjet/cache stays loopback-only)
    const rTunnel = await rawReq(
      port,
      `GET / HTTP/1.1\r\nHost: tunnel.example\r\nOrigin: https://tunnel.example\r\nConnection: close\r\n\r\n`,
    );
    expect(rTunnel.status).toBe(200);
    expect(rTunnel.body).toContain("DEV_HOME");
    expect(
      (
        await rawReq(
          port,
          `GET /_bloodjet/cache HTTP/1.1\r\nHost: tunnel.example\r\nOrigin: https://tunnel.example\r\nConnection: close\r\n\r\n`,
        )
      ).status,
    ).toBe(403);
  } finally {
    warnSpy.mockRestore();
    if (prevHost === undefined) delete Bun.env.HOST;
    else Bun.env.HOST = prevHost;
  }
});

test("dev({ host: '0.0.0.0' }) allows literal IPs and *.local but still rejects arbitrary domain Hosts", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main>LAN_HOME</main> }] } satisfies Site;`,
  );

  using srv = dev(root, 0, { host: "0.0.0.0" });
  const port = srv.port!;
  await fetch(`http://127.0.0.1:${port}/`);

  // Literal IPv4/IPv6, *.local, and *.localhost are allowed on wildcard bind
  for (const h of [`192.168.1.50:${port}`, `[fe80::1]:${port}`, `mybox.local:${port}`, `app.localhost:${port}`]) {
    const r = await rawReq(port, `GET / HTTP/1.1\r\nHost: ${h}\r\nConnection: close\r\n\r\n`);
    expect(r.status).toBe(200);
    expect(r.body).toContain("LAN_HOME");
  }

  // Arbitrary domain name (DNS rebinding vector) is STILL blocked with 403 even on 0.0.0.0!
  const rDomain = await rawReq(
    port,
    `GET / HTTP/1.1\r\nHost: evil-rebind.attacker:${port}\r\nConnection: close\r\n\r\n`,
  );
  expect(rDomain.status).toBe(403);
  expect(rDomain.body).toContain("evil-rebind.attacker");
  expect(rDomain.body).toContain("allowedOrigins");
});

test("in dev a browser takes the cookies of a site behind an https tunnel, and each cookie that has to be Secure is", async () => {
  await write(
    "site.tsx",
    `import { createSession } from "bloodjet/session";
    const sessions = createSession({ store: ":memory:" });
    export default {
      allowedOrigins: ["https://tunnel.example", "http://plain.example"],
      visitor: sessions,
      pages: [{ path: "/", meta: { title: "Home" }, render: async (ctx) => {
        ctx.cookies.set("own", "1");
        ctx.cookies.set("__Secure-own", "1");
        return "home";
      }, action: async (_request, ctx) => (await sessions.set(ctx, { userId: "ann" }), new Response("in")) }],
    };`,
  );
  using _log = spyOn(console, "log").mockImplementation(() => {});
  using server = dev(root, 0);
  const cookiesFor = async (host: string, method: string) => {
    const headers = { Host: host, "Content-Type": "application/x-www-form-urlencoded" };
    const answer = await fetch(`http://127.0.0.1:${server.port}/`, { method, headers });
    expect(answer.status).toBe(200);
    return answer.headers.getSetCookie().map((line) => Bun.Cookie.parse(line));
  };
  for (const [host, isSecure] of [
    ["tunnel.example", true],
    ["plain.example", false],
    [`localhost:${server.port}`, false],
  ] as const) {
    const cookies = [...(await cookiesFor(host, "GET")), ...(await cookiesFor(host, "POST"))];
    const session = cookies.find(({ name }) => name.endsWith("bloodjet_session"));
    expect([host, session?.name]).toEqual([host, isSecure ? "__Host-bloodjet_session" : "bloodjet_session"]);
    for (const { name, secure } of cookies)
      expect([host, name, secure]).toEqual([host, name, isSecure || name === "__Secure-own"]);
  }
});
