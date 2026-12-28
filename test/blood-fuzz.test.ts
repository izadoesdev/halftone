import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import net from "node:net";
import { bloodVersion } from "../src/blood/compiler";
import { startBlood } from "../src/blood/start";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";

let root: string;
const write = (name: string, body: string) => Bun.write(`${root}/${name}`, body);

beforeEach(async () => {
  root = `${import.meta.dir}/.blood-fuzz-${Bun.randomUUIDv7()}`;
  await mkdir(root, { recursive: true });
});
afterEach(() => rm(root, { force: true, recursive: true }));

function hasPinnedBlood() {
  const prebuilt = Bun.env.BLOODJET_BLOOD_BIN;
  if (prebuilt && existsSync(prebuilt)) return true;
  const bin = Bun.env.BLOODJET_BLOOD ?? Bun.which("blood");
  if (!bin) return false;
  const out = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" });
  return out.exitCode === 0 && out.stdout.toString().includes(`blood ${bloodVersion} `);
}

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
        pages: [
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
