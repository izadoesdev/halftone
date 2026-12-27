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
      const temp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = temp;
    }
  }
  return dp[b.length];
}

function suggestCommand(input: string): string | undefined {
  let best: string | undefined;
  let bestDist = 3;
  for (const cmd of COMMANDS) {
    const dist = editDistance(input.toLowerCase(), cmd);
    if (dist < bestDist) {
      bestDist = dist;
      best = cmd;
    }
  }
  return best;
}

function parseArgs(argv: string[]) {
  let engine = Bun.env.BLOODJET_ENGINE ?? "bun";
  let fast = false;
  let json = false;
  let agents = false;
  let help = false;
  let showVersion = false;
  let unknownFlag: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--version" || arg === "-v") showVersion = true;
    else if (arg === "--engine") engine = argv[++i] ?? "";
    else if (arg.startsWith("--engine=")) engine = arg.slice("--engine=".length);
    else if (arg === "--fast") fast = true;
    else if (arg === "--json") json = true;
    else if (arg === "--agents") agents = true;
    else if (arg.startsWith("-")) {
      unknownFlag ??= arg;
    } else positional.push(arg);
  }
  return { command: positional[0], directory: positional[1] ?? ".", engine, fast, json, agents, help, showVersion, unknownFlag };
}

const HELP = `Bloodjet ${version}

Usage: bloodjet <command> [site-directory] [--engine bun|blood] [--fast]

  init    Create a starter site in an empty directory
  dev     Rebuild when site inputs change
  build   Write the site to dist/ (--fast uses Brotli Q9 for faster cold builds)
  start     Serve the built site
  check     Audit built output for SEO, links, anchors, canonicals, JSON-LD, and hreflang
  indexnow  Submit built sitemap/URLs to IndexNow (opt-in)

The site directory defaults to the current directory. Set PORT to override 4381.
On Linux, set WORKERS to a number or "max" to start one server process per CPU.
Pass --engine blood on static sites to serve dist/ with the experimental native Blood listener.`;

if (import.meta.main) {
  const startedAt = performance.now();
  const rawArgv = Bun.argv.slice(2);
  if (rawArgv[0] === "check") {
    try {
      const { runCheckCli } = await import("./check");
      await runCheckCli(rawArgv.slice(1));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (rawArgv.includes("--json")) console.log(JSON.stringify({ ok: false, error: msg }));
      else console.error(`bloodjet check: ${msg}`);
      process.exitCode = 2;
    }
    process.exit(process.exitCode ?? 0);
  }
  if (rawArgv[0] === "indexnow") {
    try {
      const [{ runIndexNowCli }, { loadStartConfig }] = await Promise.all([import("./indexnow"), import("./serve")]);
      await runIndexNowCli(rawArgv.slice(1), loadStartConfig);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (rawArgv.includes("--json")) console.log(JSON.stringify({ ok: false, error: msg }));
      else console.error(`bloodjet indexnow: ${msg}`);
      process.exitCode = 2;
    }
    process.exit(process.exitCode ?? 0);
  }
  const { command, directory, engine, fast, json, agents, help, showVersion, unknownFlag } = parseArgs(rawArgv);
  const root = resolve(directory);
  const port = Number(Bun.env.PORT ?? 4381);
  const isWorker = Bun.env.BLOODJET_WORKER === "1" && !!process.send;

  const failCli = (error: unknown, fix: string, code = 1) => {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) console.log(JSON.stringify({ ok: false, error: msg, where: root, fix }));
    else console.error(`bloodjet ${command ?? ""}: ${msg}\n  Where: ${root}\n  Fix: ${fix}`);
    process.exitCode = code;
  };
  if (unknownFlag) {
    failCli(`Unknown option: ${unknownFlag}`, 'Run "bloodjet --help" to see supported flags.', 1);
  } else if (showVersion && !command) {
    if (json) console.log(JSON.stringify({ ok: true, name: "bloodjet", version }));
    else console.log(version);
  } else if (help || !command) {
    if (json) console.log(JSON.stringify({ ok: true, version, commands: COMMANDS }));
    else console.log(HELP);
  } else if (command === "init") {
    try {
      const { init } = await import("./init");
      await init(directory, { agentsOnly: agents, json });
    } catch (err) {
      failCli(err, 'Pass an empty directory, or run "bloodjet init --agents" to add AGENTS.md safely.', 1);
    }
  } else if (
    !isWorker &&
    (command === "build" || command === "dev" || (command === "start" && engine !== "blood")) &&
    root !== process.cwd() &&
    (await Bun.file(root + "/tsconfig.json").exists()) &&
    !(await Bun.file(process.cwd() + "/tsconfig.json").exists())
  ) {
    // Bun reads tsconfig.json from the initial working directory, so re-launch with --cwd.
    const args = [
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
    ];
    const child = Bun.spawn(args, {
      stdio: ["inherit", "inherit", "inherit"],
    });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGTERM", forward);
    process.on("SIGINT", forward);
    process.exitCode = await child.exited;
  } else if (command === "build") {
    try {
      const { publish } = await import("./serve");
      await publish(root, { fast, json });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!json && msg.startsWith("Site.middleware covers static")) {
        console.error(msg);
        process.exitCode = 1;
      } else {
        failCli(err, "Check site.tsx for syntax, route, or asset errors, then re-run bloodjet build.", 1);
      }
    }
  } else if (command === "start" && engine !== "bun" && engine !== "blood") {
    console.error(`Unknown engine: ${engine} (expected "bun" or "blood")`);
    process.exitCode = 1;
  } else if (command === "start" && engine === "blood") {
    try {
      const { execBlood, startBlood } = await import("./blood");
      if (!Bun.env.WORKERS || Bun.env.WORKERS === "1") {
        await execBlood(root, port);
      }
      const server = await startBlood(root, port, Bun.env.WORKERS);
      const suffix = server.workers > 1 ? `  ${server.workers} processes` : "";
      console.log(`Bloodjet start (blood)  ${server.url}${suffix}`);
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
    const { runWorkers } = await import("./workers");
    await runWorkers(Bun.env.WORKERS, port);
  } else if (command === "dev" || command === "start") {
    const { dev, start } = await import("./serve");
    const server = command === "dev" ? dev(root, port, { logBuilds: true }) : await start(root, port, isWorker);
    if (isWorker) process.send!({ ready: true });
    else console.log(`Bloodjet ${command}  ${server.url}  ready in ${Math.round(performance.now() - startedAt)} ms`);
    // Let requests in progress finish when a host replaces this process.
    if (command === "start") process.once("SIGTERM", () => server.stop().then(() => process.exit()));
  } else {
    const hint = suggestCommand(command);
    const fix = hint ? `Did you mean "${hint}"? Run "bloodjet --help" for usage.` : 'Run "bloodjet --help" for available commands.';
    failCli(`Unknown command: ${command}`, fix, 1);
  }
}
