/**
 * Cross-platform packed-install end-to-end smoke test (macOS, Windows, Linux):
 * bun pm pack -> packed `bloodjet init` -> `bun check` (starter + all exports)
 * -> `bloodjet dev` (request static + edit + live reload + clean stop)
 * -> `bloodjet build` -> `bloodjet check` -> `bloodjet start` (static, live, api + clean stop).
 */
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const pkgJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
  bin: { bloodjet: string };
  exports: Record<string, string>;
};
const tmp = mkdtempSync(join(tmpdir(), "bj-e2e-smoke-"));
const packDir = join(tmp, "pack");
const toolDir = join(tmp, "tool");
const appDir = join(tmp, "app");
mkdirSync(packDir, { recursive: true });
mkdirSync(toolDir, { recursive: true });

const installedCli = (dir: string) => [process.execPath, join(dir, "node_modules/bloodjet", pkgJson.bin.bloodjet)];

function runCli(dir: string, args: string[]) {
  return Bun.spawnSync([...installedCli(dir), ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
}

function spawnCli(dir: string, args: string[], env: Record<string, string>) {
  const cmd = [...installedCli(dir), ...args];
  return Bun.spawn(cmd, { cwd: dir, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
}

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
  // 0. Pack bloodjet tarball and install CLI into a clean outside-the-repo folder
  const pack = Bun.spawnSync([process.execPath, "pm", "pack", "--destination", packDir, "--quiet"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (pack.exitCode !== 0) throw new Error(`pack failed: ${pack.stderr.toString()}`);
  const tgzName = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  if (!tgzName) throw new Error("bun pm pack produced no tarball");
  const tgz = join(packDir, tgzName);

  writeFileSync(
    join(toolDir, "package.json"),
    JSON.stringify({ name: "bj-tool", private: true, dependencies: { bloodjet: `file:${tgz}`, preact: "^11.3.0" } }),
  );
  const toolInst = Bun.spawnSync([process.execPath, "install"], { cwd: toolDir, stdout: "pipe", stderr: "pipe" });
  if (toolInst.exitCode !== 0) throw new Error(`tool install failed: ${toolInst.stderr.toString()}`);

  // 1. Packed `bloodjet init` + install default dependencies only
  const init = Bun.spawnSync([process.execPath, "run", "bloodjet", "init", appDir], {
    cwd: toolDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (init.exitCode !== 0) {
    throw new Error(`init failed (${init.exitCode}): ${init.stderr.toString()}\n${init.stdout.toString()}`);
  }
  const pkg = JSON.parse(await Bun.file(join(appDir, "package.json")).text());
  pkg.dependencies.bloodjet = `file:${tgz}`;
  writeFileSync(join(appDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  const inst = Bun.spawnSync([process.execPath, "install"], { cwd: appDir, stdout: "pipe", stderr: "pipe" });
  if (inst.exitCode !== 0) {
    throw new Error(`install failed (${inst.exitCode}): ${inst.stderr.toString()}`);
  }

  // 1b. Type-check starter AND every public export from the packed install (bun check)
  const exportSpecs = Object.keys(pkgJson.exports).map((k) => (k === "." ? "bloodjet" : `bloodjet/${k.slice(2)}`));
  writeFileSync(
    join(appDir, "_all-exports.ts"),
    exportSpecs.map((s, i) => `import * as e${i} from ${JSON.stringify(s)};`).join("\n") +
      `\nexport const all = [${exportSpecs.map((_, i) => `e${i}`).join(", ")}];\n`,
  );
  const tc = Bun.spawnSync([process.execPath, "check"], { cwd: appDir, stdout: "pipe", stderr: "pipe" });
  if (tc.exitCode !== 0) {
    throw new Error(
      `bun check failed on packed starter + all exports:\n${tc.stdout.toString()}${tc.stderr.toString()}`,
    );
  }
  rmSync(join(appDir, "_all-exports.ts"));

  // 1c. Build the untouched starter first (exercises real Counter island, CSS, and default site.tsx)
  const realAppDir = realpathSync.native(appDir);
  console.log(
    `Smoke paths: raw=${appDir} real=${realAppDir} preactRaw=${Bun.resolveSync("preact", appDir)} preactReal=${Bun.resolveSync("preact", realAppDir)} preactFw=${Bun.resolveSync("preact", join(appDir, "node_modules/bloodjet/dist"))}`,
  );
  const starterBuild = runCli(appDir, ["build"]);
  if (starterBuild.exitCode !== 0) {
    throw new Error(
      `untouched starter build failed (${starterBuild.exitCode}): ${starterBuild.stderr.toString()}${starterBuild.stdout.toString()}`,
    );
  }

  // Add a live page and an api/ endpoint alongside the static home page
  mkdirSync(join(appDir, "api"), { recursive: true });
  writeFileSync(
    join(appDir, "api/ping.ts"),
    `export const GET = () => Response.json({ ok: true, engine: "bloodjet" });\n`,
  );
  const makeSite = (banner: string) => `import type { Site } from "bloodjet";
export default {
  visitor: null,
  origin: "https://smoke.example",
  pages: [
    { path: "/", meta: { title: "Smoke" }, body: <main><h1>${banner}</h1></main> },
    {
      path: "/live/",
      meta: { title: "Live" },
      render: ({ request: req }) => <main><p>live-ok:{new URL(req.url).searchParams.get("v") ?? "none"}</p></main>,
    },
  ],
} satisfies Site;
`;
  writeFileSync(join(appDir, "site.tsx"), makeSite("SMOKE_V1"));

  // 2. Packed `bloodjet dev` + one edit + clean stop
  const devPort = freePort();
  const devProc = spawnCli(appDir, ["dev"], { PORT: String(devPort), HOST: "127.0.0.1" });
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

  // 3. Packed `bloodjet build` + `bloodjet check`
  const build = runCli(appDir, ["build"]);
  if (build.exitCode !== 0) {
    throw new Error(`build failed (${build.exitCode}): ${build.stderr.toString()}\n${build.stdout.toString()}`);
  }
  const bjCheck = runCli(appDir, ["check"]);
  if (bjCheck.exitCode !== 0) {
    throw new Error(
      `bloodjet check failed (${bjCheck.exitCode}): ${bjCheck.stderr.toString()}\n${bjCheck.stdout.toString()}`,
    );
  }

  // 4. Packed `bloodjet start` + static, live, and api requests + clean stop
  const startPort = freePort();
  const startProc = spawnCli(appDir, ["start"], { PORT: String(startPort), HOST: "127.0.0.1" });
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
    `Packed E2E smoke passed on ${process.platform} (${process.arch}): ` +
      "init, bun check, dev+edit, build, bloodjet check, start (static/live/api), clean stop.",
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
