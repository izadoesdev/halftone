#!/usr/bin/env bun
import { resolve } from "node:path";
import { version } from "../package.json";

const COMMANDS = ["init", "dev", "build", "start", "check", "indexnow"] as const;

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

function suggestCommand(input: string): string | undefined {
  let best: string | undefined,
    bestDist = 3;
  for (const cmd of COMMANDS) {
    const d = editDistance(input.toLowerCase(), cmd);
    if (d < bestDist) {
      bestDist = d;
      best = cmd;
    }
  }
  return best;
}

function parseArgs(argv: string[]) {
  let engine = Bun.env.BLOODJET_ENGINE ?? "bun",
    fast = false,
    json = false,
    agents = false,
    help = false,
    showVersion = false;
  let unknownFlag: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") help = true;
    else if (a === "--version" || a === "-v") showVersion = true;
    else if (a === "--engine") engine = argv[++i] ?? "";
    else if (a.startsWith("--engine=")) engine = a.slice(9);
    else if (a === "--fast") fast = true;
    else if (a === "--json") json = true;
    else if (a === "--agents") agents = true;
    else if (a.startsWith("-")) unknownFlag ??= a;
    else positional.push(a);
  }
  return {
    command: positional[0],
    directory: positional[1] ?? ".",
    engine,
    fast,
    json,
    agents,
    help,
    showVersion,
    unknownFlag,
  };
}

const HELP = `Bloodjet ${version}

Usage: bloodjet <command> [site-directory] [--engine bun|blood] [--fast]

  init      Create a starter site in an empty directory
  dev       Rebuild when site inputs change
  build     Write the site to dist/ (--fast uses Brotli Q9 for faster cold builds)
  start     Serve the built site
  check     Audit built output for SEO, links, anchors, canonicals, JSON-LD, and hreflang
  indexnow  Submit built sitemap/URLs to IndexNow (opt-in)

The site directory defaults to the current directory. Set PORT to override 4381.
On Linux, set WORKERS to a number or "max" to start one server process per CPU.
Pass --engine blood on static sites to serve dist/ with the experimental native Blood listener.`;

if (import.meta.main) {
  const startedAt = performance.now(),
    rawArgv = Bun.argv.slice(2);
  if (rawArgv[0] === "check" || rawArgv[0] === "indexnow") {
    const sub = rawArgv[0];
    try {
      if (sub === "check") await (await import("./check")).runCheckCli(rawArgv.slice(1));
      else {
        const [{ runIndexNowCli }, { loadStartConfig }] = await Promise.all([import("./indexnow"), import("./serve")]);
        await runIndexNowCli(rawArgv.slice(1), loadStartConfig);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (rawArgv.includes("--json")) console.log(JSON.stringify({ ok: false, error: msg }));
      else console.error(`bloodjet ${sub}: ${msg}`);
      process.exitCode = 2;
    }
    process.exit(process.exitCode ?? 0);
  }

  const { command, directory, engine, fast, json, agents, help, showVersion, unknownFlag } = parseArgs(rawArgv);
  const root = resolve(directory),
    port = Number(Bun.env.PORT ?? 4381);
  const isWorker = Bun.env.BLOODJET_WORKER === "1" && !!process.send;
  const failCli = (error: unknown, fix: string, code = 1) => {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) console.log(JSON.stringify({ ok: false, error: msg, where: root, fix }));
    else console.error(`bloodjet ${command ?? ""}: ${msg}\n  Where: ${root}\n  Fix: ${fix}`);
    process.exitCode = code;
  };

  if (unknownFlag) failCli(`Unknown option: ${unknownFlag}`, 'Run "bloodjet --help" to see supported flags.');
  else if (showVersion && !command)
    console.log(json ? JSON.stringify({ ok: true, name: "bloodjet", version }) : version);
  else if (help || !command) console.log(json ? JSON.stringify({ ok: true, version, commands: COMMANDS }) : HELP);
  else if (command === "init") {
    try {
      await (await import("./init")).init(directory, { agentsOnly: agents, json });
    } catch (err) {
      failCli(err, 'Pass an empty directory, or run "bloodjet init --agents" to add AGENTS.md safely.');
    }
  } else if (
    !isWorker &&
    (command === "build" || command === "dev" || (command === "start" && engine !== "blood")) &&
    root !== process.cwd() &&
    (await Bun.file(root + "/tsconfig.json").exists()) &&
    !(await Bun.file(process.cwd() + "/tsconfig.json").exists())
  ) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--cwd",
        root,
        ...process.execArgv,
        import.meta.path,
        command,
        root,
        "--engine",
        engine,
        ...(fast ? ["--fast"] : []),
        ...(json ? ["--json"] : []),
      ],
      { stdio: ["inherit", "inherit", "inherit"] },
    );
    const forward = (s: NodeJS.Signals) => child.kill(s);
    process.on("SIGTERM", forward);
    process.on("SIGINT", forward);
    process.exitCode = await child.exited;
  } else if (command === "build") {
    try {
      await (await import("./build")).publish(root, { fast, json });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!json && msg.startsWith("Site.middleware covers static")) {
        console.error(msg);
        process.exitCode = 1;
      } else failCli(err, "Check site.tsx for syntax, route, or asset errors, then re-run bloodjet build.");
    }
  } else if (command === "start" && engine !== "bun" && engine !== "blood") {
    console.error(`Unknown engine: ${engine} (expected "bun" or "blood")`);
    process.exitCode = 1;
  } else if (command === "start" && engine === "blood") {
    try {
      const { execBlood, startBlood } = await import("./blood");
      if (!Bun.env.WORKERS || Bun.env.WORKERS === "1") await execBlood(root, port);
      const server = await startBlood(root, port, Bun.env.WORKERS);
      console.log(`Bloodjet start (blood)  ${server.url}${server.workers > 1 ? `  ${server.workers} processes` : ""}`);
      const shutdown = () => void server.stop().then(() => process.exit());
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (json) console.log(JSON.stringify({ ok: false, error: msg }));
      else console.error(msg);
      process.exitCode = 1;
    }
  } else if (command === "start" && !isWorker && Bun.env.WORKERS) {
    await (await import("./workers")).runWorkers(Bun.env.WORKERS, port);
  } else if (command === "dev") {
    const server = (await import("./dev-server")).dev(root, port, { logBuilds: true });
    console.log(`Bloodjet dev  ${server.url}  ready in ${Math.round(performance.now() - startedAt)} ms`);
  } else if (command === "start") {
    const server = await (await import("./serve")).start(root, port, isWorker);
    if (isWorker) process.send!({ ready: true });
    else console.log(`Bloodjet start  ${server.url}  ready in ${Math.round(performance.now() - startedAt)} ms`);
    process.once("SIGTERM", () => server.stop().then(() => process.exit()));
  } else {
    const hint = suggestCommand(command);
    failCli(
      `Unknown command: ${command}`,
      hint
        ? `Did you mean "${hint}"? Run "bloodjet --help" for usage.`
        : 'Run "bloodjet --help" for available commands.',
    );
  }
}
