#!/usr/bin/env bun
import { resolve } from "node:path";
import { version } from "../package.json";
import { checkBunVersion, cliFixFor, formatDevError } from "./dev-errors";
import { serverLine } from "./terminal";

const COMMANDS = ["init", "dev", "build", "start", "check", "indexnow", "typegen", "db"] as const;
const redactCli = (msg: string) =>
  (globalThis as Record<symbol, { redact(s: string): string } | undefined>)[Symbol.for("bloodjet.secrets")]?.redact(
    msg,
  ) ?? msg;
const DEPLOY_TARGETS = ["static", "server", "docker", "binary", "vercel"] as const;

const HELP = `Bloodjet ${version}

Usage: bloodjet <command> [dir] [--port N] [--engine bun|blood] [--fast] [--json]

  init      Scaffold a starter site (--agents adds AGENTS.md safely)
  dev       Live-reload dev server
  build     Write site to dist/ (--fast uses Brotli Q9)
  start     Serve dist/ (--engine blood for native static listener)
  check     Audit dist/ for SEO, links, anchors, canonicals, JSON-LD, hreflang
  indexnow  Submit URLs to IndexNow (opt-in)

Directory defaults to ".". Override port with PORT or --port (4381); WORKERS=N|max on Linux.`;

function suggestCommand(input: string): string | undefined {
  const target = input.toLowerCase();
  let best: string | undefined;
  let bestDist = 3;
  for (const cmd of COMMANDS) {
    const dp = Array.from({ length: cmd.length + 1 }, (_, j) => j);
    for (let i = 1; i <= target.length; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= cmd.length; j++) {
        const saved = dp[j];
        dp[j] = target[i - 1] === cmd[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = saved;
      }
    }
    if (dp[cmd.length] < bestDist) {
      bestDist = dp[cmd.length];
      best = cmd;
    }
  }
  return best;
}

function errorReason(message: string): string {
  if (/EADDRINUSE|Is port \d+ in use/i.test(message)) return "port_in_use";
  if (/Build the site first/.test(message)) return "build_missing";
  if (/non-empty/.test(message)) return "non_empty_dir";
  return "command_failed";
}

async function main() {
  const argv = Bun.argv.slice(2);
  const wantJson = argv.includes("--json");
  const isPlain = (m: string) => m.startsWith("Site.middleware covers static") || m.includes("Run: bun add evlog");
  const emitError = (label: string, error: unknown, reason: string, fix: string, where?: string, code = 1) => {
    const message = error instanceof Error ? error.message : String(error);
    if (wantJson) {
      console.log(JSON.stringify({ ok: false, reason, error: message, ...(where ? { where } : {}), fix }));
    } else if (isPlain(message)) {
      console.error(message);
    } else {
      console.error(`${label}: ${message}${where ? `\n  Where: ${where}` : ""}\n  Fix: ${fix}`);
    }
    process.exitCode = code;
  };

  try {
    checkBunVersion();
  } catch (err) {
    emitError("bloodjet", err, "bun_version", cliFixFor(err));
    return;
  }

  const sub = argv[0];
  if ((sub === "check" || sub === "indexnow" || sub === "db") && !argv.includes("--help") && !argv.includes("-h")) {
    try {
      if (sub === "check") await (await import("./check")).runCheckCli(argv.slice(1));
      else if (sub === "db") await (await import("./batteries/db-migrate")).runDbCli(argv.slice(1));
      else {
        const [{ runIndexNowCli }, { loadStartConfig }] = await Promise.all([import("./indexnow"), import("./serve")]);
        await runIndexNowCli(argv.slice(1), loadStartConfig);
      }
    } catch (err) {
      emitError(`bloodjet ${sub}`, err, "command_failed", cliFixFor(err, sub), undefined, 2);
    }
    process.exit(process.exitCode ?? 0);
  }

  let engine = Bun.env.BLOODJET_ENGINE ?? "bun";
  let engineFlag = false;
  let portText = Bun.env.PORT ?? "4381";
  let target: string | undefined;
  let outfile: string | undefined;
  let cross: string | undefined;
  let allowStaticFallback = false;
  let fast = false;
  let agents = false;
  let help = false;
  let showVersion = false;
  let unknownFlag: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--version" || arg === "-v") showVersion = true;
    else if (arg === "--engine" || arg.startsWith("--engine=")) {
      engine = arg.includes("=") ? arg.slice(9) : (argv[++i] ?? "");
      engineFlag = true;
    } else if (arg === "--port" || arg === "-p" || arg.startsWith("--port=")) {
      portText = arg.includes("=") ? arg.slice(7) : (argv[++i] ?? "");
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      target = arg.includes("=") ? arg.slice(9) : (argv[++i] ?? "");
    } else if (arg === "--outfile" || arg.startsWith("--outfile=")) {
      outfile = arg.includes("=") ? arg.slice(10) : (argv[++i] ?? "");
    } else if (arg === "--cross" || arg.startsWith("--cross=")) {
      cross = arg.includes("=") ? arg.slice(8) : (argv[++i] ?? "");
    } else if (arg === "--allow-static-fallback") allowStaticFallback = true;
    else if (arg === "--fast") fast = true;
    else if (arg === "--agents") agents = true;
    else if (arg !== "--json") {
      if (arg.startsWith("-")) unknownFlag ??= arg;
      else positional.push(arg);
    }
  }

  const [command, directory = "."] = positional;
  const root = resolve(directory);
  const port = Number(portText);
  const isWorker = Bun.env.BLOODJET_WORKER === "1" && !!process.send;
  const fail = (error: unknown, fix?: string, reason?: string) => {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const message = redactCli(rawMsg);
    const resolvedReason = reason ?? errorReason(message);
    const isBloodMsg =
      message.includes("--engine blood") || message.startsWith("Blood ") || message.includes("BLOODJET_BLOOD_BIN");
    const resolvedFix =
      fix ??
      (isBloodMsg && message.includes("Site.middleware")
        ? 'Run plain "bloodjet start" with Bun, or remove Site.middleware.'
        : isBloodMsg
          ? 'Install clang/lld and Blood (native/setup.sh), set BLOODJET_BLOOD_BIN, or omit "--engine blood" to use Bun.'
          : cliFixFor(error, command, Number.isFinite(port) ? port : 4381));
    const isBloodErr =
      message.includes("--engine blood") || message.startsWith("Blood ") || message.includes("BLOODJET_BLOOD_BIN");
    const isBuildDiag =
      !wantJson &&
      error instanceof Error &&
      command === "build" &&
      resolvedReason !== "port_in_use" &&
      !isBloodErr &&
      !isPlain(message);
    if (isBuildDiag) {
      console.error(redactCli(formatDevError(error, root)));
      process.exitCode = 1;
      return;
    }
    emitError(`bloodjet ${command ?? ""}`, error, resolvedReason, resolvedFix, root);
  };

  if (help) {
    console.log(wantJson ? JSON.stringify({ ok: true, version, commands: COMMANDS }) : HELP);
    return;
  }
  if (unknownFlag) {
    fail(`Unknown option: ${unknownFlag}`, 'Run "bloodjet --help" to see supported flags.', "unknown_flag");
    return;
  }
  if (showVersion && !command) {
    console.log(wantJson ? JSON.stringify({ ok: true, name: "bloodjet", version }) : version);
    return;
  }
  if (!command) {
    console.log(wantJson ? JSON.stringify({ ok: true, version, commands: COMMANDS }) : HELP);
    return;
  }
  if ((command === "dev" || command === "start") && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    fail(`Invalid port: ${portText}`, "Set PORT or --port to an integer between 0 and 65535.", "invalid_port");
    return;
  }

  const needsCwd =
    !isWorker &&
    (command === "build" ||
      command === "dev" ||
      command === "typegen" ||
      (command === "start" && engine !== "blood")) &&
    root !== process.cwd() &&
    (await Bun.file(root + "/tsconfig.json").exists()) &&
    !(await Bun.file(process.cwd() + "/tsconfig.json").exists());

  if (needsCwd) {
    const args = [
      process.execPath,
      "--cwd",
      root,
      ...process.execArgv,
      import.meta.path,
      command,
      root,
      ...(command === "start" || (command === "build" && engineFlag) ? ["--engine", engine] : []),
      "--port",
      String(port),
      ...(target !== undefined ? ["--target", target] : []),
      ...(outfile ? ["--outfile", outfile] : []),
      ...(cross ? ["--cross", cross] : []),
      ...(allowStaticFallback ? ["--allow-static-fallback"] : []),
      ...(fast ? ["--fast"] : []),
      ...(wantJson ? ["--json"] : []),
    ];
    const child = Bun.spawn(args, { stdio: ["inherit", "inherit", "inherit"] });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGTERM", forward);
    process.on("SIGINT", forward);
    process.exitCode = await child.exited;
    return;
  }
  if (engineFlag && command && command !== "start" && command !== "build") {
    fail(
      `--engine is only supported on "bloodjet build" and "bloodjet start"`,
      'Omit --engine or use "bloodjet build|start --engine bun|blood".',
    );
    return;
  }

  try {
    if (command === "typegen") {
      const [{ loadSite }, { writeRouteTypes }] = await Promise.all([import("./render"), import("./typegen")]);
      const { site, config, fileRoutes } = await loadSite(root);
      const paths = [
        ...(fileRoutes?.manifest.routes
          .filter((r) => r.kind !== "error")
          .map((r) => ({ path: r.id, kind: r.kind as "page" | "endpoint" })) ?? []),
        ...site.pages.map((p) => p.path),
      ];
      const outPath = await writeRouteTypes(root, paths, {
        basePath: config.basePath,
        trailingSlash: config.trailingSlash,
      });
      if (wantJson) console.log(JSON.stringify({ ok: true, outPath, routes: paths.length }));
      else console.log(`Bloodjet wrote ${outPath} (${paths.length} routes)`);
    } else if (command === "init") {
      await (await import("./init")).init(directory, { agentsOnly: agents, json: wantJson });
    } else if (command === "build" && target !== undefined && !DEPLOY_TARGETS.includes(target as never)) {
      fail(
        `Unknown deploy target "${target}". Expected: ${DEPLOY_TARGETS.join(", ")}.`,
        `Pass --target with one of: ${DEPLOY_TARGETS.join(", ")}.`,
      );
    } else if (command === "build") {
      if (engine !== "bun" && engine !== "blood") {
        fail(`Unknown engine: ${engine} (expected "bun" or "blood")`, "Pass --engine bun or --engine blood.");
        return;
      }
      await (await import("./build")).publish(root, {
        fast,
        json: wantJson,
        target,
        outfile,
        cross,
        allowStaticFallback,
      });
      if (engine === "blood") {
        await (await import("./blood")).resolveBloodBinary(root);
      }
    } else if (command === "dev") {
      const server = (await import("./dev-server")).dev(root, port, { logBuilds: true });
      console.log(serverLine("dev", server.url));
    } else if (command === "start") {
      if (engine !== "bun" && engine !== "blood") {
        fail(`Unknown engine: ${engine} (expected "bun" or "blood")`, "Pass --engine bun or --engine blood.");
      } else if (engine === "blood") {
        const { execBlood, startBlood } = await import("./blood");
        if (!Bun.env.WORKERS || Bun.env.WORKERS === "1") await execBlood(root, port);
        const server = await startBlood(root, port, Bun.env.WORKERS);
        console.log(serverLine("start (blood)", server.url, server.workers));
        const stop = () => void server.stop().then(() => process.exit());
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      } else if (!isWorker && Bun.env.WORKERS) {
        await (await import("./workers")).runWorkers(Bun.env.WORKERS, port);
      } else {
        const { start } = await import("./serve");
        const server = await start(root, port, isWorker || Bun.env.REUSE_PORT === "1");
        if (isWorker) process.send!({ ready: true });
        else console.log(serverLine("start", server.url));
        (await import("./shutdown")).installSignalHandlers(server);
      }
    } else {
      const hint = suggestCommand(command);
      const fix = hint
        ? `Did you mean "${hint}"? Run "bloodjet --help" for usage.`
        : 'Run "bloodjet --help" for available commands.';
      fail(`Unknown command: ${command}`, fix, "unknown_command");
    }
  } catch (err) {
    fail(err);
  }
}

if (import.meta.main) await main();
