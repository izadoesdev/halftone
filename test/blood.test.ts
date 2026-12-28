import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { bloodVersion, execBlood, prepareBloodIndex, resolveBloodBinary, startBlood } from "../src/blood";
import { publish } from "../src/build";
import { start } from "../src/serve";

let root: string;
const write = (name: string, body: string | Blob) => Bun.write(root + "/" + name, body);

beforeEach(() => {
  root = import.meta.dir + "/.blood-site-" + Bun.randomUUIDv7();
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

test("CLI rejects unknown engines and --engine blood rejects live sites and missing binaries", async () => {
  const bad = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--engine", "nope"]);
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toContain("Unknown engine: nope");

  await write(
    "site.tsx",
    'export default { pages: [{ path: "/", meta: { title: "Live" }, body: "Home", render: () => "Now" }] }',
  );
  await publish(root);
  await expect(prepareBloodIndex(root)).rejects.toThrow("static sites only");

  await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Static" }, body: "Home" }] }');
  await write("api/ping.ts", 'export const GET = () => new Response("ok")');
  await publish(root);
  await expect(prepareBloodIndex(root)).rejects.toThrow("static sites only");

  await rm(root + "/api", { recursive: true, force: true });
  const prevBin = Bun.env.BLOODJET_BLOOD_BIN;
  const prevBlood = Bun.env.BLOODJET_BLOOD;
  const prevPath = Bun.env.PATH;
  try {
    Bun.env.BLOODJET_BLOOD_BIN = root + "/does-not-exist";
    await expect(resolveBloodBinary(root)).rejects.toThrow("BLOODJET_BLOOD_BIN does not exist");
    delete Bun.env.BLOODJET_BLOOD_BIN;
    delete Bun.env.BLOODJET_BLOOD;
    Bun.env.PATH = "";
    await expect(resolveBloodBinary(root)).rejects.toThrow(new RegExp(`Blood ${bloodVersion}`));

    const prevHost = Bun.env.HOST;
    try {
      Bun.env.HOST = "::1";
      await expect(startBlood(root, 0)).rejects.toThrow("IPv4 HOST");
      await expect(execBlood(root, 0)).rejects.toThrow("IPv4 HOST");
    } finally {
      if (prevHost === undefined) delete Bun.env.HOST;
      else Bun.env.HOST = prevHost;
    }
  } finally {
    if (prevBin === undefined) delete Bun.env.BLOODJET_BLOOD_BIN;
    else Bun.env.BLOODJET_BLOOD_BIN = prevBin;
    if (prevBlood === undefined) delete Bun.env.BLOODJET_BLOOD;
    else Bun.env.BLOODJET_BLOOD = prevBlood;
    Bun.env.PATH = prevPath;
  }
});

test.skipIf(!hasPinnedBlood())(
  "Blood static engine matches Bun HTTP semantics, repairs damaged cache and runs multi-worker on Linux",
  async () => {
    const big = "<p>" + "Bloodjet static content. ".repeat(40) + "</p>";
    await write("style.css", "body { color: #111; margin: 0; }");
    await write("public/data.txt", "0123456789abcdefghij");
    await write(
      "site.tsx",
      `export default {
        style: "style.css",
        pages: [
          { path: "/", meta: { title: "Home" }, body: ${JSON.stringify(big)} },
          { path: "/work/", meta: { title: "Work" }, body: "Work page" },
          { path: "/404", meta: { title: "Missing" }, body: "Custom 404" },
        ],
      }`,
    );
    await publish(root);

    // Corrupt a cached Brotli file to prove Blood preparation repairs it just like Bun.
    const brFile = [...new Bun.Glob(".bloodjet-cache/http/*.br").scanSync({ cwd: root })][0];
    expect(brFile).toBeTruthy();
    await write(brFile, "corrupted-brotli-bytes");

    using bunServer = await start(root, 0);
    using bloodServer = await startBlood(root, 0, process.platform === "linux" ? "2" : undefined);

    const req = async (base: URL, path: string, init?: BunFetchRequestInit) => {
      const res = await fetch(new URL(path, base), { redirect: "manual", decompress: false, ...init });
      return {
        status: res.status,
        encoding: res.headers.get("content-encoding"),
        etag: res.headers.get("etag"),
        cache: res.headers.get("cache-control"),
        location: res.headers.get("location"),
        allow: res.headers.get("allow"),
        contentRange: res.headers.get("content-range"),
        bytes: new Uint8Array(await res.arrayBuffer()),
      };
    };

    const html = await Bun.file(root + "/dist/index.html").text();
    const cssPath = html.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1];

    for (const [path, init] of [
      ["/", { headers: { "Accept-Encoding": "gzip, br" } }],
      ["/", { headers: { "Accept-Encoding": "br;q=0.2, gzip;q=0.9" } }],
      ["/", { headers: { "Accept-Encoding": "identity" } }],
      ["/", { headers: { "Accept-Encoding": "*;q=0" } }],
      ["/", { method: "HEAD", headers: { "Accept-Encoding": "br" } }],
      ["/", { method: "POST" }],
      ["/work?from=home", {}],
      ["/work?", {}],
      [cssPath, { headers: { "Accept-Encoding": "br, gzip" } }],
      ["/data.txt", { headers: { Range: "bytes=2-6" } }],
      ["/data.txt", { headers: { Range: "bytes=999-" } }],
      ["/missing/", { headers: { "Accept-Encoding": "br, gzip" } }],
    ] as [string, BunFetchRequestInit][]) {
      const a = await req(bunServer.url, path, init);
      const b = await req(bloodServer.url, path, init);
      expect(b.status).toBe(a.status);
      expect(b.encoding).toBe(a.encoding);
      expect(b.etag).toBe(a.etag);
      expect(b.cache).toBe(a.cache);
      expect(b.location).toBe(a.location);
      expect(b.allow).toBe(a.allow);
      expect(b.contentRange).toBe(a.contentRange);
      expect(b.bytes).toEqual(a.bytes);
    }

    // ETag 304 and If-Match 412 parity.
    const first = await req(bloodServer.url, "/", { headers: { "Accept-Encoding": "br" } });
    expect(first.etag).toBeTruthy();
    const notMod = await req(bloodServer.url, "/", {
      headers: { "Accept-Encoding": "br", "If-None-Match": first.etag! },
    });
    expect(notMod.status).toBe(304);
    const failedPre = await req(bloodServer.url, "/", {
      headers: { "Accept-Encoding": "br", "If-Match": '"wrong"' },
    });
    expect(failedPre.status).toBe(412);

    // Graceful stop returns cleanly.
    await bloodServer.stop();

    // Single-worker CLI start execs directly into the Blood binary.
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const execPort = probe.port!;
    probe.stop(true);
    const cli = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "start", root, "--engine", "blood"], {
      env: { ...process.env, PORT: String(execPort), HOST: "127.0.0.1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let ok = false;
      for (let i = 0; i < 400; i++) {
        if (cli.exitCode !== null) break;
        try {
          const res = await fetch(`http://127.0.0.1:${execPort}/`);
          if (res.status === 200 && (await res.text()).includes("Bloodjet static content.")) {
            ok = true;
            break;
          }
        } catch {}
        await Bun.sleep(25);
      }
      if (!ok) {
        cli.kill("SIGTERM");
        const err = await new Response(cli.stderr).text();
        throw new Error(`CLI --engine blood did not serve / on :${execPort} (exit=${cli.exitCode}): ${err}`);
      }
      expect(ok).toBe(true);
    } finally {
      cli.kill("SIGTERM");
      await cli.exited;
    }
  },
  // The first run downloads the locked Blood packages and compiles the server.
  60_000,
);
