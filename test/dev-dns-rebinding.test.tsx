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

test("F-06: dev blocks DNS rebinding with actionable 403 + deduped log, allows *.localhost and allowedOrigins, and ignores Bun.env.HOST", async () => {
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

    // 4) DNS rebinding WebSocket upgrade on /_bloodjet/dev.js -> 403 (NOT 101!)
    const rWs = await rawReq(
      port,
      `GET /_bloodjet/dev.js HTTP/1.1\r\nHost: ${evilHost}\r\nOrigin: ${evilOrigin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    expect(rWs.status).toBe(403);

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

test("F-06: dev({ host: '0.0.0.0' }) allows literal IPs and *.local but still rejects arbitrary domain Hosts", async () => {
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
