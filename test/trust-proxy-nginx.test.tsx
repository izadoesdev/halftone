import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { compileTrustProxy, resolveClient } from "../src/routing/proxy";
import { start } from "../src/server/serve";
import { NGINX_BIN, PROXY_PARAMS, rmSafe, skipIfNoNginx } from "./_platform";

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

test("trustProxy accepts ONLY false | non-negative integer hops; never reads X-Forwarded-Proto/Host/Forwarded/CF-Connecting-IP", () => {
  const reqWithAll = new Request("http://127.0.0.1/a", {
    headers: {
      Host: "app.example.com",
      "X-Forwarded-For": "5.5.5.5, 203.0.113.42",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "evil.attacker",
      "X-Forwarded-Port": "9999",
      "X-Real-IP": "9.9.9.9",
      Forwarded: 'for=1.2.3.4;proto=https;host="spoof.attacker:8443"',
      "CF-Connecting-IP": "198.51.100.8",
    },
  });

  // 1) Hop count extracts IP from X-Forwarded-For ONLY; ignores XFP/XFH/Forwarded/X-Real-IP/CF-Connecting-IP
  expect(resolveClient(reqWithAll, "127.0.0.1", compileTrustProxy(1)!)).toEqual({
    ip: "203.0.113.42",
    proto: "http",
    host: "app.example.com",
    origin: "http://app.example.com",
  });
  expect(resolveClient(reqWithAll, "127.0.0.1", compileTrustProxy(2)!)).toEqual({
    ip: "5.5.5.5",
    proto: "http",
    host: "app.example.com",
    origin: "http://app.example.com",
  });
  // Too few hops -> falls back to socket peerIp
  expect(resolveClient(reqWithAll, "10.0.0.9", compileTrustProxy(3)!).ip).toBe("10.0.0.9");

  // 2) Public origin & proto come from Site.origin when provided
  expect(resolveClient(reqWithAll, "127.0.0.1", compileTrustProxy(1)!, "https://public.example")).toEqual({
    ip: "203.0.113.42",
    proto: "https",
    host: "public.example",
    origin: "https://public.example",
  });

  // 3) Invalid IP in XFF falls back to socket peerIp
  const badXff = new Request("http://127.0.0.1/a", {
    headers: { Host: "app.example.com", "X-Forwarded-For": "5.5.5.5, not-an-ip" },
  });
  expect(resolveClient(badXff, "10.0.0.7", compileTrustProxy(1)!).ip).toBe("10.0.0.7");

  // 4) false / 0 / undefined compile to null
  expect(compileTrustProxy(false)).toBeNull();
  expect(compileTrustProxy(0)).toBeNull();
  expect(compileTrustProxy(undefined)).toBeNull();

  // 5) Startup errors for unsupported forms (true, negative, float, header string, CIDR array, object)
  for (const bad of [
    true,
    -1,
    1.5,
    NaN,
    "cf-connecting-ip",
    "x-real-ip",
    "forwarded",
    ["127.0.0.1"],
    { hops: 1 },
    { hops: 1, host: true },
    { hops: 1, header: "forwarded" },
    { cidrs: ["10.0.0.0/8"] },
  ]) {
    expect(() => compileTrustProxy(bad)).toThrow(/trustProxy: 1.*Site\.origin/);
  }
});

test("repeated X-Forwarded-For headers over raw TCP pick rightmost trusted hop and ignore X-Forwarded-Proto/Host", async () => {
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
    proto: "http",
    host: "app.example.com",
    origin: "http://app.example.com",
  });
});

test.skipIf(skipIfNoNginx("the settings nginx comes with"))(
  "real nginx default /etc/nginx/proxy_params blocks Forwarded/X-Forwarded-Host/X-Real-IP spoofing and CSRF bypass",
  async () => {
    await write("api/who.ts", "export const GET = (_req: Request, ctx: any) => Response.json(ctx.client);");
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
      export default {
        trustProxy: 1,
        visitor: null, pages: [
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
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${ngPort}/`);
          if (r.status === 200) break;
        } catch {}
        await Bun.sleep(25);
      }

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
