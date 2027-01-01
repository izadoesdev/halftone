import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import net from "node:net";
import { startBlood } from "../src/blood/start";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { hasPinnedBlood } from "./_platform";

let root: string;
const write = (name: string, body: string) => Bun.write(`${root}/${name}`, body);

beforeEach(async () => {
  root = `${import.meta.dir}/.blood-fuzz-${Bun.randomUUIDv7()}`;
  await mkdir(root, { recursive: true });
});
afterEach(() => rm(root, { force: true, recursive: true }));

interface RawResp {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  timedOut: boolean;
}

function sendRaw(port: number, chunks: Buffer[], delayMs = 0, timeoutMs = 1500): Promise<RawResp> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    let done = false;
    const finish = (timedOut = false) => {
      if (done) return;
      done = true;
      sock.destroy();
      const raw = Buffer.concat(parts);
      const sep = raw.indexOf("\r\n\r\n");
      if (sep < 0) return resolve({ status: timedOut ? -2 : -1, headers: {}, body: raw, timedOut });
      const head = raw.subarray(0, sep).toString("latin1").split("\r\n");
      const m = /^HTTP\/1\.[01] (\d{3}) /.exec(head[0] ?? "");
      const status = m ? Number(m[1]) : -1;
      const pairs: [string, string][] = [];
      for (const line of head.slice(1)) {
        const c = line.indexOf(":");
        if (c > 0) {
          const k = line.slice(0, c).trim().toLowerCase();
          if (k === "date" || k === "connection" || k === "keep-alive" || k === "transfer-encoding") continue;
          pairs.push([k, line.slice(c + 1).trim()]);
        }
      }
      pairs.sort((a, b) => a[0].localeCompare(b[0]));
      resolve({ status, headers: Object.fromEntries(pairs), body: raw.subarray(sep + 4), timedOut });
    };
    const sock = net.connect(port, "127.0.0.1");
    const timer = setTimeout(() => finish(true), timeoutMs);
    sock.on("data", (d) => parts.push(Buffer.from(d)));
    sock.on("end", () => {
      clearTimeout(timer);
      finish(false);
    });
    sock.on("close", () => {
      clearTimeout(timer);
      finish(false);
    });
    sock.on("error", () => {
      clearTimeout(timer);
      finish(false);
    });
    sock.on("connect", async () => {
      for (let i = 0; i < chunks.length; i++) {
        if (done) return;
        sock.write(chunks[i]!);
        if (delayMs > 0 && i + 1 < chunks.length) await Bun.sleep(delayMs);
      }
    });
  });
}

function parsePipeline(raw: Buffer): number[] {
  const statuses: number[] = [];
  let pos = 0;
  while (pos < raw.length) {
    const sep = raw.indexOf("\r\n\r\n", pos);
    if (sep < 0) break;
    const head = raw.subarray(pos, sep).toString("latin1").split("\r\n");
    const m = /^HTTP\/1\.[01] (\d{3}) /.exec(head[0] ?? "");
    if (!m) break;
    statuses.push(Number(m[1]));
    let cl = 0;
    for (const line of head.slice(1)) {
      const c = line.indexOf(":");
      if (c > 0 && line.slice(0, c).trim().toLowerCase() === "content-length") cl = Number(line.slice(c + 1).trim());
    }
    pos = sep + 4 + cl;
  }
  return statuses;
}

test.skipIf(!hasPinnedBlood())(
  "differential fuzz: malformed heads, Range/If-*, Host/paths, split/pipelined, smuggling, disconnects, and 250 mutated payloads",
  async () => {
    await write("public/data.txt", "0123456789abcdefghij");
    await write(
      "api/echo.ts",
      `export const GET = (req: Request) => Response.json({ m: "GET", url: new URL(req.url).pathname, h: req.headers.get("x-test"), peer: req.headers.get("x-bloodjet-peer") });
export const POST = async (req: Request) => Response.json({ m: "POST", body: await req.text(), h: req.headers.get("x-test"), peer: req.headers.get("x-bloodjet-peer") });`,
    );
    await write(
      "site.tsx",
      `export default {
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "<main><h1>Home</h1><p>${"alpha beta ".repeat(40)}</p></main>" },
          { path: "/work/", meta: { title: "Work" }, body: "<main><h1>Work</h1></main>" },
          { path: "/live/", meta: { title: "Live" }, render: () => "<main><h1>LiveOK</h1></main>" },
        ],
      };`,
    );
    await publish(root, { json: true });

    // Start Blood first so .bloodjet-cache/http is prepared identically for both servers.
    using bloodSrv = await startBlood(root, 0, "1");
    using bunSrv = await start(root, 0);
    const bp = Number(bunSrv.url.port);
    const blp = Number(bloodSrv.url.port);

    const rHome = await fetch(new URL("/", bunSrv.url));
    const homeEtag = rHome.headers.get("etag") ?? "";
    const homeLm = rHome.headers.get("last-modified") ?? "";
    const rData = await fetch(new URL("/data.txt", bunSrv.url));
    const dataEtag = rData.headers.get("etag") ?? "";

    // 1. Exact status + sorted headers + body parity for Range, If-*, Host, split requests, and chunked bodies.
    const exactParity: Array<{ name: string; req: string; split?: boolean }> = [
      {
        name: "range_0_0",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-0\r\nConnection: close\r\n\r\n",
      },
      {
        name: "range_suffix_5",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=-5\r\nConnection: close\r\n\r\n",
      },
      {
        name: "range_open_15",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=15-\r\nConnection: close\r\n\r\n",
      },
      {
        name: "range_inverted",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=10-5\r\nConnection: close\r\n\r\n",
      },
      {
        name: "range_oob",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=500-600\r\nConnection: close\r\n\r\n",
      },
      {
        name: "range_neg0",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=-0\r\nConnection: close\r\n\r\n",
      },
      {
        name: "range_multi",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-2, 5-7\r\nConnection: close\r\n\r\n",
      },
      {
        name: "range_bad_unit",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: items=0-2\r\nConnection: close\r\n\r\n",
      },
      {
        name: "range_garbage",
        req: "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=abc-def\r\nConnection: close\r\n\r\n",
      },
      {
        name: "if_range_match",
        req: `GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-3\r\nIf-Range: ${dataEtag}\r\nConnection: close\r\n\r\n`,
      },
      {
        name: "if_range_weak",
        req: `GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-3\r\nIf-Range: W/${dataEtag}\r\nConnection: close\r\n\r\n`,
      },
      {
        name: "if_range_miss",
        req: `GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-3\r\nIf-Range: "nope"\r\nConnection: close\r\n\r\n`,
      },
      {
        name: "range_with_br",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: br\r\nRange: bytes=0-10\r\nConnection: close\r\n\r\n",
      },
      { name: "inm_star", req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-None-Match: *\r\nConnection: close\r\n\r\n" },
      {
        name: "inm_multi",
        req: `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-None-Match: "x", ${homeEtag}, "y"\r\nConnection: close\r\n\r\n`,
      },
      {
        name: "inm_weak",
        req: `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-None-Match: W/${homeEtag}\r\nConnection: close\r\n\r\n`,
      },
      {
        name: "ims_exact",
        req: `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-Modified-Since: ${homeLm}\r\nConnection: close\r\n\r\n`,
      },
      {
        name: "ims_invalid",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-Modified-Since: not-a-date\r\nConnection: close\r\n\r\n",
      },
      {
        name: "inm_miss_ims_hit",
        req: `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-None-Match: "wrong"\r\nIf-Modified-Since: ${homeLm}\r\nConnection: close\r\n\r\n`,
      },
      {
        name: "if_match_miss",
        req: 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-Match: "wrong"\r\nConnection: close\r\n\r\n',
      },
      { name: "no_host_10", req: "GET / HTTP/1.0\r\n\r\n" },
      { name: "host_ipv6", req: "GET / HTTP/1.1\r\nHost: [::1]:4381\r\nConnection: close\r\n\r\n" },
      {
        name: "abs_uri_static",
        req: "GET http://127.0.0.1/work/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      },
      {
        name: "chunk_upper_hex",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nA\r\n0123456789\r\n0\r\n\r\n",
      },
      {
        name: "chunk_lead_zeros",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n00005\r\nhello\r\n0\r\n\r\n",
      },
      {
        name: "chunk_ext_trailer",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5;ext=1\r\nhello\r\n0\r\nX-Tr: ok\r\n\r\n",
      },
      {
        name: "te_case_mixed",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: ChUnKeD\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
      },
      { name: "split_static", req: "GET /work/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n", split: true },
      {
        name: "split_api_post",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nX-Test: split\r\nConnection: close\r\n\r\nhello",
        split: true,
      },
      {
        name: "split_chunked",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
        split: true,
      },
    ];
    for (const v of exactParity) {
      const buf = Buffer.from(v.req, "latin1");
      const chunks = v.split ? Array.from({ length: buf.length }, (_, i) => buf.subarray(i, i + 1)) : [buf];
      const [rb, rbl] = await Promise.all([
        sendRaw(bp, chunks, v.split ? 1 : 0),
        sendRaw(blp, chunks, v.split ? 1 : 0),
      ]);
      expect(rbl.status, v.name).toBe(rb.status);
      expect(rbl.headers, v.name).toEqual(rb.headers);
      expect(rbl.body.equals(rb.body), v.name).toBe(true);
    }

    // 2. Malformed heads, invalid HTTP versions, and request smuggling MUST all be rejected cleanly (never 2xx, never hang!).
    const mustReject: Array<{ name: string; req: string; wantStatus: number }> = [
      {
        name: "obs_fold",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Fold: a\r\n b\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "space_before_colon",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Bad : 1\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "missing_colon",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nNoColonHere\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "nul_in_header",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Nul: a\x00b\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "ctl_in_header",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Ctl: a\x01b\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "bad_version_12",
        req: "GET / HTTP/1.2\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        wantStatus: 505,
      },
      {
        name: "bad_version_99",
        req: "GET / HTTP/9.9\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        wantStatus: 505,
      },
      { name: "no_host_11", req: "GET / HTTP/1.1\r\nConnection: close\r\n\r\n", wantStatus: 400 },
      {
        name: "dup_host",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: evil.com\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      { name: "host_empty", req: "GET / HTTP/1.1\r\nHost: \r\nConnection: close\r\n\r\n", wantStatus: 400 },
      {
        name: "host_port_oob",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1:99999\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "host_userinfo",
        req: "GET / HTTP/1.1\r\nHost: user@127.0.0.1\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "host_slash",
        req: "GET / HTTP/1.1\r\nHost: 127.0.0.1/evil\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "smuggle_cl_te",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 6\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\nG",
        wantStatus: 400,
      },
      {
        name: "smuggle_te_cl",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\nConnection: close\r\n\r\n0\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "smuggle_te_xchunked",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: xchunked\r\nConnection: close\r\n\r\n0\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "smuggle_te_dup",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\nConnection: close\r\n\r\n0\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "smuggle_te_sp_colon",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding : chunked\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
        wantStatus: 400,
      },
      {
        name: "smuggle_cl_cl_diff",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nContent-Length: 10\r\nConnection: close\r\n\r\nhello12345",
        wantStatus: 400,
      },
      {
        name: "smuggle_cl_neg",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: -5\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "smuggle_cl_plus",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: +5\r\nConnection: close\r\n\r\nhello",
        wantStatus: 400,
      },
      {
        name: "smuggle_cl_overflow",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 99999999999999999999999\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "chunk_overflow",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nfffffffffffffffff\r\nhello\r\n0\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "chunk_neg",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n-5\r\nhello\r\n0\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "chunk_lead_sp",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n 5\r\nhello\r\n0\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "chunk_bare_lf",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\nhello\n0\n\n",
        wantStatus: 400,
      },
      {
        name: "chunk_bad_term",
        req: "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhelloXX0\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "options_star",
        req: "OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        wantStatus: 400,
      },
      {
        name: "trace_method",
        req: "TRACE / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        wantStatus: 405,
      },
      {
        name: "connect_method",
        req: "CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\nConnection: close\r\n\r\n",
        wantStatus: 405,
      },
      {
        name: "huge_uri_70k",
        req: `GET /${"a".repeat(70000)} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
        wantStatus: 414,
      },
      {
        name: "huge_hdr_70k",
        req: `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: ${"x".repeat(70000)}\r\nConnection: close\r\n\r\n`,
        wantStatus: 431,
      },
      {
        name: "many_hdrs_150",
        req: `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n${Array.from({ length: 150 }, (_, i) => `X-H${i}: v`).join("\r\n")}\r\nConnection: close\r\n\r\n`,
        wantStatus: 431,
      },
    ];
    for (const v of mustReject) {
      const rbl = await sendRaw(blp, [Buffer.from(v.req, "latin1")]);
      expect(rbl.timedOut, `${v.name} timed out`).toBe(false);
      expect(rbl.status, v.name).toBe(v.wantStatus);
      // Poison check: a benign follow-up on a fresh connection must always get clean /work/ 200
      const ok = await fetch(new URL("/work/", bloodSrv.url), { keepalive: false });
      expect(ok.status, `post-${v.name}`).toBe(200);
    }

    // Streamed chunk-overflow arriving in 2 separate TCP packets MUST also reject 400 (no hang!)
    const splitOverflow = await sendRaw(
      blp,
      [
        Buffer.from(
          "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
        ),
        Buffer.from("fffffffffffffffff\r\nhello\r\n0\r\n\r\n"),
      ],
      20,
    );
    expect(splitOverflow.timedOut).toBe(false);
    expect(splitOverflow.status).toBe(400);

    // Forged internal peer header & Connection hop-by-hop abuse must NEVER leak x-bloodjet-peer to app
    for (const req of [
      "GET /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive, x-bloodjet-peer\r\nX-Bloodjet-Peer: 1.2.3.4\r\nConnection: close\r\n\r\n",
      "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Bloodjet-Peer: 8.8.8.8\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi",
    ]) {
      const r = await sendRaw(blp, [Buffer.from(req)]);
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body.toString("utf8")).peer).toBeNull();
    }

    // 3. Mixed 5-request pipelining matches Bun exactly
    const pipeReq = Buffer.from(
      "GET /work/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n" +
        "GET /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Test: p2\r\n\r\n" +
        "GET /live/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n" +
        "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\n\r\nbody" +
        "GET /missing HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    );
    const readAll = (port: number) =>
      new Promise<Buffer>((res) => {
        const parts: Buffer[] = [];
        const s = net.connect(port, "127.0.0.1", () => s.write(pipeReq));
        const t = setTimeout(() => {
          s.destroy();
          res(Buffer.concat(parts));
        }, 1500);
        s.on("data", (d) => parts.push(Buffer.from(d)));
        s.on("close", () => {
          clearTimeout(t);
          res(Buffer.concat(parts));
        });
      });
    expect(parsePipeline(await readAll(blp))).toEqual(parsePipeline(await readAll(bp)));

    // 4. Early TCP RST disconnect storm (100 sockets) leaves zero leaked fds and healthy server
    const myFdsBefore = process.platform === "linux" ? readdirSync("/proc/self/fd").length : 0;
    for (let i = 0; i < 100; i++) {
      await new Promise<void>((res) => {
        const s = net.connect(blp, "127.0.0.1", () => {
          s.write(
            i % 2 === 0
              ? "GET / HTTP/1.1\r\nHost: 127"
              : "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2048\r\n\r\npartial",
          );
          setTimeout(() => {
            s.destroy();
            res();
          }, 1);
        });
        s.on("error", () => res());
      });
    }
    await Bun.sleep(50);
    if (process.platform === "linux") {
      expect(readdirSync("/proc/self/fd").length).toBeLessThanOrEqual(myFdsBefore + 8);
    }

    // 5. Deterministic 250-payload randomized mutation fuzzer against Blood (no crash, no hang, stays healthy)
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const templates = [
      "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
      "POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nabc\r\n0\r\n\r\n",
      "GET /data.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-5\r\nConnection: close\r\n\r\n",
    ];
    for (let i = 0; i < 250; i++) {
      const base = Buffer.from(templates[rand() % templates.length]!);
      const mut = Buffer.from(base);
      const ops = 1 + (rand() % 4);
      for (let k = 0; k < ops; k++) {
        const idx = rand() % mut.length;
        const kind = rand() % 4;
        if (kind === 0) mut[idx] = rand() & 0xff;
        else if (kind === 1) mut[idx] = [0, 10, 13, 32, 58, 37][rand() % 6]!;
        else if (kind === 2) mut[idx] = 0x20 + (rand() % 95);
        else mut[idx] = mut[idx]! ^ (1 << (rand() % 8));
      }
      const res = await sendRaw(blp, [mut], 0, 250);
      expect(res.status).not.toBe(500);
    }

    // Server must still serve static, live SSR, and API cleanly after the full attack!
    expect((await fetch(new URL("/", bloodSrv.url))).status).toBe(200);
    expect(await (await fetch(new URL("/live/", bloodSrv.url))).text()).toContain("LiveOK");
    expect(await (await fetch(new URL("/api/echo", bloodSrv.url))).json()).toEqual({
      m: "GET",
      url: "/api/echo",
      h: null,
      peer: null,
    });
  },
  90_000,
);

const PAGES = `[
  { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1><p>{"alpha beta ".repeat(300)}</p></main> },
  { path: "/work/", meta: { title: "Work" }, body: <main><h1>Work</h1><p>{"gamma delta ".repeat(100)}</p></main> },
  { path: "/work/small/", meta: { title: "Small" }, body: <main>Small</main> },
]`;

/** Everything a request can bring that the two servers could read differently. Most requests get a few of them. */
function randomRequests(seed: number, count: number, paths: string[], tags: string[], modified: string): string[] {
  let state = seed;
  const below = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
  const otherPaths = [
    "/missing",
    "/missing/",
    "/%77ork/",
    "/work/%2e/",
    "/%ZZ",
    "/a%2Fb",
    "//work/",
    "/work//",
    "/caf%C3%A9/",
    "/a%20b",
    "/a%00",
    "/a%2541",
    "/a%zz",
    "/a|b",
    "/[a]",
    "/a\\b",
  ];
  const encodings = [
    "br",
    "gzip",
    "identity",
    "gzip, deflate, br, zstd",
    "gzip, br",
    "br;q=0.3, gzip;q=0.8",
    "*",
    "*;q=0",
    "BR",
  ];
  const oddEncodings = [
    "identity;q=0",
    "br;q=0, gzip;q=0, identity;q=0",
    "deflate",
    "",
    ",",
    "gzip;q=2",
    "br ; q=0",
    "br;q=0",
  ];
  const accepts = [
    "*/*",
    "text/html",
    "text/markdown",
    "text/markdown, text/html;q=0.9",
    "text/html, text/markdown;q=0.5",
  ];
  const otherAccepts = [
    "application/json",
    "text/plain",
    "text/*;q=0.5",
    "image/png",
    "text/html;q=0",
    "text/markdown;q=x",
    "",
  ];
  const hosts = [
    "localhost",
    "localhost",
    "localhost:3000",
    "a_b.example",
    "EXAMPLE.com.",
    "-a",
    "a:",
    "xn--caf-dma.fr:443",
  ];
  const badHosts = [
    "a..b",
    "foo:080",
    "a".repeat(256),
    "[::1]",
    "[::1]:80",
    "a b",
    "",
    ":80",
    "a:b:c",
    "a:99999",
    "a/b",
    "a@b",
  ];
  const dates = [modified, "Thu, 01 Jan 1970 00:00:00 GMT", "Fri, 31 Dec 2100 23:59:59 GMT", "yesterday", "0", ""];
  const tagLists = () =>
    pick([pick(tags), `W/${pick(tags)}`, `"x", ${pick(tags)}`, "*", '"x"', "x", "", `${pick(tags)}, "x"`]);
  const ranges = [
    "bytes=0-0",
    "bytes=-5",
    "bytes=3-",
    "bytes=9-5",
    "bytes=9999999-",
    "bytes=-0",
    "bytes=0-1,3-4",
    "items=0-1",
    "x",
  ];
  const headers: [name: string, value: () => string][] = [
    ["Accept-Encoding", () => pick(encodings)],
    ["Accept-Encoding", () => pick(below(2) ? encodings : oddEncodings)],
    ["Accept", () => pick(below(2) ? accepts : otherAccepts)],
    ["If-None-Match", tagLists],
    ["If-Match", tagLists],
    ["If-Modified-Since", () => pick(dates)],
    ["If-Unmodified-Since", () => pick(dates)],
    ["Range", () => pick(ranges)],
    ["If-Range", () => pick([...tags, ...dates])],
    ["X-Bloodjet-Build", () => "an-older-one"],
    ["X-Bloodjet-Nav", () => "1"],
    ["Sec-Purpose", () => "prefetch"],
    ["Content-Length", () => "0"],
  ];
  return Array.from({ length: count }, () => {
    const method = below(4) ? "GET" : pick(["HEAD", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"]);
    const path =
      pick(below(8) ? paths : otherPaths) + pick(["", "", "", "?", "?a=1", "?a=%ZZ", "?b=/../", "?a=it's|{b}^[`100%"]);
    const version = pick(["1.1", "1.1", "1.1", "1.0"]);
    const lines = [`${method} ${path} HTTP/${version}`];
    if (version === "1.1" || below(2)) lines.push(`Host: ${pick(below(10) ? hosts : badHosts)}`);
    for (let left = below(4); left > 0; left--) {
      const [name, value] = pick(headers);
      lines.push(`${name}: ${value()}`);
    }
    return [...lines, "Connection: close", "", ""].join("\r\n");
  });
}

test.skipIf(!hasPinnedBlood()).each([
  ["files only", false, `csp: true, pages: ${PAGES}`, ""],
  ["files under a base path", false, `basePath: "/app", pages: ${PAGES}`, "/app"],
  [
    "files without a slash at the end, and a page for 404",
    false,
    `trailingSlash: false, pages: [...${PAGES}, { path: "/404", meta: { title: "Lost" }, body: <main>Lost</main> }]`,
    "",
  ],
  ["with Bun behind it", true, `csp: true, navigation: true, pages: ${PAGES}`, ""],
])(
  "Blood and Bun answer random requests the same: %s",
  async (_name, needsBun, site, base) => {
    await write("site.tsx", `export default { ${site} };`);
    await write("public/data.txt", "0123456789abcdefghij");
    await publish(root, { json: true });
    using blood = await startBlood(root, 0);
    using bun = await start(root, 0);

    const pages = [
      "/",
      "",
      "/work/",
      "/work",
      "/work/small/",
      "/work/small",
      "/work.md",
      "/work/index.md",
      "/index.md",
    ];
    const files = [
      "/data.txt",
      "/data.txt/",
      "/404.html",
      "/llms.txt",
      "/robots.txt",
      "/_bloodjet/health",
      "/index.html",
    ];
    const paths = [...pages, ...files].map((path) => base + path || "/");
    const tags = new Set<string>();
    let modified = "";
    for (const path of paths) {
      for (const encoding of ["identity", "br", "gzip"]) {
        const { headers } = await fetch(new URL(path, bun.url), { headers: { "Accept-Encoding": encoding } });
        if (headers.has("etag")) tags.add(headers.get("etag")!);
        modified = headers.get("last-modified") ?? modified;
      }
    }
    const differences: string[] = [];
    const policies = new Set<string>();
    const compare = async (request: string) => {
      const [ours, theirs] = await Promise.all(
        [blood.url.port, bun.url.port].map((port) =>
          sendRaw(Number(port), [Buffer.from(request, "latin1")], 0, 10_000),
        ),
      );
      // The differences that docs/deploy.md names.
      const path = request.split(/[ ?]/)[1]!;
      const host = /^Host: (.*)\r$/m.exec(request)?.[1] ?? "";
      const isRefused =
        path.includes("/%2e") || path.includes("\\") || (host.startsWith("[") && !needsBun) || host.endsWith(":");
      if (isRefused && ours!.status === 400) return;
      const isPrefetch = request.includes("Sec-Purpose: prefetch");
      if (isPrefetch && !needsBun && ours!.status >= 400 && theirs!.status === 425) return;
      const conditions = Array.from(request.matchAll(/^If-[\w-]+/gm), ([name]) => name);
      if (new Set(conditions).size < conditions.length && ours!.status === 200 && theirs!.status === 304) return;
      // The page for a refused method there has no style, because it is made before the request has a CSP nonce.
      if (path.endsWith("/_bloodjet/health") && ours!.status === 405 && theirs!.status === 405) return;
      const policy = ours!.headers["content-security-policy"];
      if (policy) policies.add(policy);
      if (!needsBun) expect(policy ?? "").not.toContain("nonce-");
      // Bun gives the page for a refused method a new nonce each time, and Blood allows its style by a hash.
      const hasNonce = theirs!.headers["content-security-policy"]?.includes("nonce-");
      for (const answer of hasNonce ? [ours!, theirs!] : []) {
        delete answer.headers["content-security-policy"];
        answer.body = Buffer.from(answer.body.toString("latin1").replace(/ nonce="[^"]*"/, ""), "latin1");
      }
      const parts = ({ status, headers, body }: RawResp) => {
        // The answer to a HEAD request may leave the length out.
        const { "content-length": length, ...others } = headers;
        const isHead = request.startsWith("HEAD") && !theirs!.headers["content-length"];
        return {
          status: String(status),
          body: body.toString("latin1"),
          length: isHead || hasNonce ? "" : length,
          ...others,
        };
      };
      const [a, b] = [parts(ours!), parts(theirs!)] as Record<string, string | undefined>[];
      const names = Object.keys({ ...a, ...b }).filter((name) => a![name] !== b![name]);
      if (!names.length) return;
      const lines = names.map((name) => `  ${name}: Blood ${a![name]?.slice(0, 300)} | Bun ${b![name]?.slice(0, 300)}`);
      differences.push([request.trim().replace("\r\nConnection: close", ""), ...lines].join("\n"));
    };
    const requests = randomRequests(20_261_230, 1500, paths, [...tags], modified);
    for (let at = 0; at < requests.length; at += 32) await Promise.all(requests.slice(at, at + 32).map(compare));
    expect(differences.slice(0, 20).join("\n\n"), `${differences.length} of ${requests.length} differ`).toBe("");
    expect(policies.size > 0).toBe(site.startsWith("csp: true"));
  },
  60_000,
);

/** The status of every answer in one connection, and the address that the site saw for each request. */
const answersIn = ({ status, body }: RawResp) => {
  const text = body.toString("latin1");
  return {
    // Bun says 505 to a first line that Blood calls malformed.
    statuses: [
      status === 505 ? 400 : status,
      ...Array.from(text.matchAll(/HTTP\/1\.1 (\d{3}) /g), ([, code]) => Number(code)),
    ],
    addresses: Array.from(text.matchAll(/"address":("[^"]*")/g), ([, address]) => JSON.parse(address!) as string),
  };
};

test.skipIf(!hasPinnedBlood())(
  "an address with characters that browsers don't escape ends in the same place for Blood and Bun",
  async () => {
    await write("site.tsx", `export default { pages: ${PAGES} };`);
    await write(
      "api/echo.ts",
      `const echo = ({ url }: Request) => Response.json({ address: url.slice(url.indexOf("/api")) });
      export const GET = echo;
      export const POST = async (req: Request) => (await req.text(), echo(req));`,
    );
    await publish(root, { json: true });
    using blood = await startBlood(root, 0);
    using bun = await start(root, 0);
    const next = "GET /api/echo?next HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    const head = "Host: localhost\r\n";
    const odd = "a|b{c}^d`e[f]\\g%zz%4";
    for (const [name, request, addresses] of [
      ["in the query", `GET /api/echo?q=${odd} HTTP/1.1\r\n${head}\r\n`, [`/api/echo?q=${odd}`, "/api/echo?next"]],
      ["at the very end", `GET /api/echo?q=100% HTTP/1.1\r\n${head}\r\n`, ["/api/echo?q=100%", "/api/echo?next"]],
      ["of a page", `GET /work/?q=${odd} HTTP/1.1\r\n${head}\r\n`, ["/api/echo?next"]],
      ["in the path", `GET /x|y HTTP/1.1\r\n${head}\r\n`, ["/api/echo?next"]],
      [
        "before a body that looks like a request",
        `POST /api/echo?q=${odd} HTTP/1.1\r\n${head}Content-Length: ${next.length}\r\n\r\n${next}`,
        [`/api/echo?q=${odd}`, "/api/echo?next"],
      ],
      ["with a second version", `GET /api/echo?q=| HTTP/1.1 HTTP/1.1\r\n${head}\r\n`, []],
      ["with two lengths", `POST /api/echo?q=| HTTP/1.1\r\n${head}Content-Length: 0\r\nContent-Length: 9\r\n\r\n`, []],
      ["with a bare line feed", `GET /api/echo?q=|\nX: y HTTP/1.1\r\n${head}\r\n`, []],
    ] as const) {
      const [ours, theirs] = await Promise.all(
        [blood, bun].map(async ({ url }) => answersIn(await sendRaw(Number(url.port), [Buffer.from(request + next)]))),
      );
      expect(ours!.addresses, name).toEqual([...addresses]);
      expect(ours, name).toEqual(theirs!);
    }
  },
  30_000,
);

test.skipIf(!hasPinnedBlood()).each([
  ["files only", `pages: ${PAGES}`],
  ["with Bun behind it", `navigation: true, pages: ${PAGES}`],
])(
  "what Blood's own parser refuses ends the connection and repeats nothing: %s",
  async (_name, site) => {
    await write("site.tsx", `export default { ${site} };`);
    await publish(root, { json: true });
    using blood = await startBlood(root, 0);
    const next = "GET /work/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    for (const [address, host] of [
      ['/?q="marker"', "localhost"],
      ["/?q=<marker>", "localhost"],
      ["/marker#marker", "localhost"],
      ["/marker\u00e9|", "localhost"],
      ["/marker x|", "localhost"],
      ["/work/", "marker:"],
    ]) {
      const request = `GET ${address} HTTP/1.1\r\nHost: ${host}\r\n\r\n${next}`;
      const refused = await sendRaw(Number(blood.url.port), [Buffer.from(request, "latin1")]);
      expect([refused.status, refused.body.length, refused.timedOut], address).toEqual([400, 0, false]);
      expect(Object.keys(refused.headers), address).not.toBeEmpty();
      expect(JSON.stringify(refused.headers), address).not.toContain("marker");
    }
  },
  30_000,
);
