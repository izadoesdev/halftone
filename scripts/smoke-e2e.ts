/**
 * Cross-platform end-to-end smoke test (macOS, Windows, Linux):
 * init -> dev (request static + edit + verify live reload + clean stop)
 * -> build -> start (request static, live, and api + clean stop).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const cli = resolve(repoRoot, "src/cli.ts");
const tmp = mkdtempSync(join(tmpdir(), "bj-e2e-smoke-"));
const appDir = join(tmp, "app");

function freePort(): number {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

async function waitForOk(url: string, proc: Bun.Subprocess, ms = 15_000): Promise<string> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (proc.exitCode !== null) throw new Error(`Server exited early (${proc.exitCode}) waiting for ${url}`);
    try {
      const res = await fetch(url);
      if (res.ok) return await res.text();
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function stopClean(proc: Bun.Subprocess) {
  proc.kill();
  const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
  if (!exited) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

try {
  // 1. bloodjet init
  const init = Bun.spawnSync([process.execPath, cli, "init", appDir], { stdout: "pipe", stderr: "pipe" });
  if (init.exitCode !== 0) {
    throw new Error(`init failed (${init.exitCode}): ${init.stderr.toString()}\n${init.stdout.toString()}`);
  }
  // Link local bloodjet + preact so the scaffolded app resolves the repo under test without network
  const pkg = JSON.parse(await Bun.file(join(appDir, "package.json")).text());
  pkg.dependencies.bloodjet = `file:${repoRoot}`;
  writeFileSync(join(appDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  const inst = Bun.spawnSync([process.execPath, "install"], { cwd: appDir, stdout: "pipe", stderr: "pipe" });
  if (inst.exitCode !== 0) {
    throw new Error(`install failed (${inst.exitCode}): ${inst.stderr.toString()}`);
  }

  // Add a live page and an api/ endpoint alongside the static home page
  mkdirSync(join(appDir, "api"), { recursive: true });
  writeFileSync(
    join(appDir, "api/ping.ts"),
    `export const GET = () => Response.json({ ok: true, engine: "bloodjet" });\n`,
  );
  const makeSite = (banner: string) => `import type { Site } from "bloodjet";
export default {
  origin: "https://smoke.example",
  pages: [
    { path: "/", meta: { title: "Smoke" }, body: <main><h1>${banner}</h1></main> },
    {
      path: "/live/",
      meta: { title: "Live" },
      render: (req) => <main><p>live-ok:{new URL(req.url).searchParams.get("v") ?? "none"}</p></main>,
    },
  ],
} satisfies Site;
`;
  writeFileSync(join(appDir, "site.tsx"), makeSite("SMOKE_V1"));

  // 2. bloodjet dev + one edit + clean stop
  const devPort = freePort();
  const devProc = Bun.spawn([process.execPath, cli, "dev", appDir], {
    env: { ...process.env, PORT: String(devPort), HOST: "127.0.0.1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const v1 = await waitForOk(`http://127.0.0.1:${devPort}/`, devProc);
    if (!v1.includes("SMOKE_V1")) throw new Error(`dev initial HTML missing SMOKE_V1: ${v1.slice(0, 200)}`);

    writeFileSync(join(appDir, "site.tsx"), makeSite("SMOKE_V2_EDITED"));
    let updated = false;
    for (let i = 0; i < 60; i++) {
      const html = await (await fetch(`http://127.0.0.1:${devPort}/`)).text();
      if (html.includes("SMOKE_V2_EDITED")) {
        updated = true;
        break;
      }
      await Bun.sleep(100);
    }
    if (!updated) throw new Error("dev did not reflect site.tsx edit within 6s");
  } finally {
    await stopClean(devProc);
  }

  // 3. bloodjet build
  const build = Bun.spawnSync([process.execPath, cli, "build", appDir], { stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) {
    throw new Error(`build failed (${build.exitCode}): ${build.stderr.toString()}\n${build.stdout.toString()}`);
  }

  // 4. bloodjet start + static, live, and api requests + clean stop
  const startPort = freePort();
  const startProc = Bun.spawn([process.execPath, cli, "start", appDir], {
    env: { ...process.env, PORT: String(startPort), HOST: "127.0.0.1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const staticHtml = await waitForOk(`http://127.0.0.1:${startPort}/`, startProc);
    if (!staticHtml.includes("SMOKE_V2_EDITED")) throw new Error("start static / missing SMOKE_V2_EDITED");

    const liveRes = await fetch(`http://127.0.0.1:${startPort}/live/?v=42`);
    if (liveRes.status !== 200 || !(await liveRes.text()).includes("live-ok:42")) {
      throw new Error(`start live /live/ failed (${liveRes.status})`);
    }

    const apiRes = await fetch(`http://127.0.0.1:${startPort}/api/ping`);
    const apiJson = (await apiRes.json()) as { ok?: boolean; engine?: string };
    if (apiRes.status !== 200 || !apiJson.ok || apiJson.engine !== "bloodjet") {
      throw new Error(`start api /api/ping failed (${apiRes.status}): ${JSON.stringify(apiJson)}`);
    }
  } finally {
    await stopClean(startProc);
  }

  console.log(
    `E2E smoke passed on ${process.platform} (${process.arch}): init, dev+edit, build, start (static/live/api), clean stop.`,
  );
} finally {
  for (let i = 0; i < 5; i++) {
    try {
      rmSync(tmp, { recursive: true, force: true });
      break;
    } catch {
      await Bun.sleep(100);
    }
  }
}
