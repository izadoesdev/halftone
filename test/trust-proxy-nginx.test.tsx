import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { compileTrustProxy, resolveClient } from "../src/routing/proxy";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.proxy-ng-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

function rawHttp(port: number, payload: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    sock.on("data", (d) => chunks.push(typeof d === "string" ? Buffer.from(d) : d));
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

test("resolveClient ignores Forwarded, X-Real-IP, X-Forwarded-Host, and X-Forwarded-Port unless explicitly named in trustProxy", () => {
  const reqWithAll = new Request("http://127.0.0.1/a", {
    headers: {
      Host: "app.example.com",
      "X-Forwarded-For": "5.5.5.5, 203.0.113.42",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "evil.attacker",
      "X-Forwarded-Port": "9999",
      "X-Real-IP": "9.9.9.9",
      Forwarded: 'for=1.2.3.4;proto=http;host="spoof.attacker:8443"',
      "CF-Connecting-IP": "198.51.100.8",
    },
  });

  // 1) Hop count uses X-Forwarded-For + X-Forwarded-Proto ONLY; ignores Forwarded, X-Real-IP, X-Forwarded-Host/Port.
  expect(resolveClient(reqWithAll, "127.0.0.1", compileTrustProxy(1)!)).toEqual({
    ip: "203.0.113.42",
    proto: "https",
    host: "app.example.com",
    origin: "https://app.example.com",
  });

  // 2) CIDR list uses X-Forwarded-For + X-Forwarded-Proto ONLY.
  expect(resolveClient(reqWithAll, "127.0.0.1", compileTrustProxy(["127.0.0.1"])!)).toEqual({
    ip: "203.0.113.42",
    proto: "https",
    host: "app.example.com",
    origin: "https://app.example.com",
  });

  // 3) Named IP header (cf-connecting-ip / x-real-ip) ignores Forwarded, XFF, and X-Forwarded-Host/Port.
  expect(resolveClient(reqWithAll, "127.0.0.1", compileTrustProxy("cf-connecting-ip")!)).toEqual({
    ip: "198.51.100.8",
    proto: "https",
    host: "app.example.com",
    origin: "https://app.example.com",
  });
  expect(resolveClient(reqWithAll, "127.0.0.1", compileTrustProxy("x-real-ip")!)).toEqual({
    ip: "9.9.9.9",
    proto: "https",
    host: "app.example.com",
    origin: "https://app.example.com",
  });

  // 4) Explicit opt-in to RFC 7239 Forwarded parses Forwarded ONLY (host= requires host: true; rejects short chains).
  const fwdHops1 = compileTrustProxy({ hops: 1, header: "forwarded" })!;
  expect(resolveClient(reqWithAll, "127.0.0.1", fwdHops1)).toEqual({
    ip: "1.2.3.4",
    proto: "http",
    host: "app.example.com",
    origin: "http://app.example.com",
  });
  const fwdHops1Host = compileTrustProxy({ hops: 1, header: "forwarded", host: true })!;
  expect(resolveClient(reqWithAll, "127.0.0.1", fwdHops1Host)).toEqual({
    ip: "1.2.3.4",
    proto: "http",
    host: "spoof.attacker:8443",
    origin: "http://spoof.attacker:8443",
  });
  const fwdHops2 = compileTrustProxy({ hops: 2, header: "forwarded" })!;
  expect(resolveClient(reqWithAll, "127.0.0.1", fwdHops2)).toEqual({
    ip: "127.0.0.1",
    proto: "http",
    host: "app.example.com",
    origin: "http://app.example.com",
  });

  // 5) Explicit opt-in to X-Forwarded-Host / X-Forwarded-Port via host: true (including IPv6 host + port).
  const withHost = compileTrustProxy({ hops: 1, host: true })!;
  expect(resolveClient(reqWithAll, "127.0.0.1", withHost)).toEqual({
    ip: "203.0.113.42",
    proto: "https",
    host: "evil.attacker:9999",
    origin: "https://evil.attacker:9999",
  });
  const ipv6Req = new Request("http://127.0.0.1/a", {
    headers: {
      Host: "internal",
      "X-Forwarded-For": "203.0.113.1",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "[::1]",
      "X-Forwarded-Port": "8443",
    },
  });
  expect(resolveClient(ipv6Req, "127.0.0.1", withHost).host).toBe("[::1]:8443");

  // 6) Invalid combinations rejected cleanly.
  expect(() => compileTrustProxy("forwarded")).toThrow(/hop count or CIDR/);
  expect(() => compileTrustProxy({ header: "forwarded" })).toThrow(/hop count or CIDR/);
  expect(() => compileTrustProxy({ hops: 1, cidrs: ["127.0.0.1"] })).toThrow();
});

test("repeated X-Forwarded-For headers over raw TCP pick rightmost trusted hop", async () => {
  await write("api/who.ts", "export const GET = (_req: Request, ctx: any) => Response.json(ctx.client);");
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default { trustProxy: 1, pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }] } satisfies Site;`,
  );
  await publish(root);
  using srv = await start(root, 0);
  const res = await rawHttp(
    srv.port!,
    "GET /api/who HTTP/1.1\r\n" +
      "Host: app.example.com\r\n" +
      "X-Forwarded-For: 5.5.5.5\r\n" +
      "X-Forwarded-For: 6.6.6.6\r\n" +
      "X-Forwarded-For: 203.0.113.77\r\n" +
      "X-Forwarded-Proto: https\r\n" +
      "X-Forwarded-Host: evil.attacker\r\n" +
      "Forwarded: for=1.2.3.4;proto=http;host=evil.attacker\r\n" +
      "Connection: close\r\n\r\n",
  );
  expect(res.status).toBe(200);
  expect(JSON.parse(res.body)).toEqual({
    ip: "203.0.113.77",
    proto: "https",
    host: "app.example.com",
    origin: "https://app.example.com",
  });
});

const NGINX_BIN = ["/usr/sbin/nginx", "/usr/bin/nginx"].find((p) => existsSync(p));
const PROXY_PARAMS = "/etc/nginx/proxy_params";

test.skipIf(!NGINX_BIN || !existsSync(PROXY_PARAMS))(
  "real nginx default /etc/nginx/proxy_params blocks Forwarded/X-Forwarded-Host/X-Real-IP spoofing and CSRF bypass",
  async () => {
    await write("api/who.ts", "export const GET = (_req: Request, ctx: any) => Response.json(ctx.client);");
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
      export default {
        trustProxy: 1,
        pages: [
          { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
          { path: "/form/", meta: { title: "Form" }, render: () => <main>Form</main>, action: () => ({ ok: true }) },
        ],
      } satisfies Site;`,
    );
    await publish(root);
    using srv = await start(root, 0);

    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const ngPort = probe.port!;
    await probe.stop(true);

    const ngDir = join(root, "nginx");
    mkdirSync(ngDir, { recursive: true });
    writeFileSync(
      join(ngDir, "nginx.conf"),
      `daemon off;
pid ${ngDir}/nginx.pid;
error_log ${ngDir}/error.log warn;
events {}
http {
  access_log off;
  client_body_temp_path ${ngDir}/body;
  proxy_temp_path ${ngDir}/proxy;
  fastcgi_temp_path ${ngDir}/fastcgi;
  uwsgi_temp_path ${ngDir}/uwsgi;
  scgi_temp_path ${ngDir}/scgi;
  server {
    listen 127.0.0.1:${ngPort};
    location / {
      include ${PROXY_PARAMS};
      proxy_pass http://127.0.0.1:${srv.port};
    }
  }
}
`,
    );
    const ng = Bun.spawn([NGINX_BIN!, "-c", join(ngDir, "nginx.conf")], { stdout: "pipe", stderr: "pipe" });
    try {
      // Wait for nginx to accept connections
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${ngPort}/`);
          if (r.status === 200) break;
        } catch {}
        await Bun.sleep(25);
      }

      // 1) Attacker sends every spoofed proxy header + repeated X-Forwarded-For through real nginx
      const who = await rawHttp(
        ngPort,
        "GET /api/who HTTP/1.1\r\n" +
          "Host: app.example.com\r\n" +
          "Forwarded: for=1.2.3.4;proto=https;host=evil.attacker\r\n" +
          "X-Real-IP: 9.9.9.9\r\n" +
          "X-Forwarded-For: 5.5.5.5\r\n" +
          "X-Forwarded-For: 6.6.6.6\r\n" +
          "X-Forwarded-Host: evil.attacker\r\n" +
          "X-Forwarded-Port: 9999\r\n" +
          "Connection: close\r\n\r\n",
      );
      expect(who.status).toBe(200);
      expect(JSON.parse(who.body)).toEqual({
        ip: "127.0.0.1",
        proto: "http",
        host: "app.example.com",
        origin: "http://app.example.com",
      });

      // 2) CSRF bypass attempt via Forwarded MUST be blocked (403)
      const csrfFwd = await rawHttp(
        ngPort,
        "POST /form/ HTTP/1.1\r\n" +
          "Host: app.example.com\r\n" +
          "Content-Type: application/x-www-form-urlencoded\r\n" +
          "Content-Length: 3\r\n" +
          "Forwarded: for=1.2.3.4;proto=https;host=evil.attacker\r\n" +
          "Origin: https://evil.attacker\r\n" +
          "Connection: close\r\n\r\na=1",
      );
      expect(csrfFwd.status).toBe(403);

      // 3) CSRF bypass attempt via X-Forwarded-Host + X-Forwarded-Port MUST be blocked (403)
      const csrfXfh = await rawHttp(
        ngPort,
        "POST /form/ HTTP/1.1\r\n" +
          "Host: app.example.com\r\n" +
          "Content-Type: application/x-www-form-urlencoded\r\n" +
          "Content-Length: 3\r\n" +
          "X-Forwarded-Host: evil.attacker\r\n" +
          "X-Forwarded-Port: 9999\r\n" +
          "Origin: http://evil.attacker:9999\r\n" +
          "Connection: close\r\n\r\na=1",
      );
      expect(csrfXfh.status).toBe(403);

      // 4) Real same-origin POST through nginx succeeds (200)
      const legit = await rawHttp(
        ngPort,
        "POST /form/ HTTP/1.1\r\n" +
          "Host: app.example.com\r\n" +
          "Content-Type: application/x-www-form-urlencoded\r\n" +
          "Content-Length: 3\r\n" +
          "Origin: http://app.example.com\r\n" +
          "Connection: close\r\n\r\na=1",
      );
      expect(legit.status).toBe(200);
    } finally {
      ng.kill("SIGTERM");
      await ng.exited;
    }
  },
);
