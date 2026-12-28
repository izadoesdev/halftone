#!/usr/bin/env bun
import { dirname, resolve } from "node:path";
import { version } from "../package.json";
import { checkBunVersion, cliFixFor, formatDevError } from "./dev/errors";
import { serverLine } from "./core/terminal";

const COMMANDS = ["init", "dev", "build", "start", "check", "indexnow", "typegen"] as const;
const redactCli = (msg: string) =>
  (globalThis as Record<symbol, { redact(s: string): string } | undefined>)[Symbol.for("bloodjet.secrets")]?.redact(
    msg,
  ) ?? msg;
const DEPLOY_TARGETS = ["static", "server", "docker", "binary", "vercel"] as const;

const HELP = `Bloodjet ${version}

Usage: bloodjet <command> [dir] [options]

  init      Scaffold a starter site (--agents adds AGENTS.md and CLAUDE.md)
  dev       Live-reload dev server (default 127.0.0.1:4381, --host to bind)
  build     Write dist/ (--target static|server|docker|binary|vercel, --engine bun|blood, --fast)
  start     Serve dist/ (WORKERS=N|max on Linux, --engine bun|blood)
  check     Type-check and audit links, SEO, and headings (--browser for live UI)
  typegen   Generate .bloodjet/routes.d.ts without building
  indexnow  Submit URLs to IndexNow (--key <key>)

Options: --port N (or PORT), --json. Directory defaults to ".".`;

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
  const emitError = (
    label: string,
    error: unknown,
    reason: string,
    fix: string | undefined,
    where?: string,
    code = 1,
  ) => {
    const message = error instanceof Error ? error.message : String(error);
    if (wantJson) {
      console.log(JSON.stringify({ ok: false, reason, error: message, ...(where ? { where } : {}), fix }));
    } else if (isPlain(message)) {
      console.error(message);
    } else {
      console.error(`${label}: ${message}${where ? `\n  Where: ${where}` : ""}${fix ? `\n  Fix: ${fix}` : ""}`);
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
  if ((sub === "check" || sub === "indexnow") && !argv.includes("--help") && !argv.includes("-h")) {
    try {
      if (sub === "check") await (await import("./check/check")).runCheckCli(argv.slice(1));
      else {
        const [{ runIndexNowCli }, { loadStartConfig }] = await Promise.all([
          import("./seo/indexnow"),
          import("./server/serve"),
        ]);
        await runIndexNowCli(argv.slice(1), loadStartConfig);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (sub === "check" && !wantJson && !/Unknown check option/i.test(errMsg)) {
        console.error(redactCli(formatDevError(err, resolve(argv.slice(1).find((a) => a[0] !== "-") ?? "."))));
        process.exitCode = 2;
      } else emitError(`bloodjet ${sub}`, err, "command_failed", cliFixFor(err, sub), undefined, 2);
    }
    process.exit(process.exitCode ?? 0);
  }

  let engine = Bun.env.BLOODJET_ENGINE ?? "bun";
  let engineFlag = false;
  let portText = Bun.env.PORT ?? "4381";
  let host: string | undefined;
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
    } else if (arg === "--host" || arg.startsWith("--host=")) {
      host = arg.includes("=") ? arg.slice(7) : (argv[++i] ?? "");
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      target = arg.includes("=") ? arg.slice(9) : (argv[++i] ?? "");
    } else if (arg === "--outfile" || arg === "-o" || arg.startsWith("--outfile=")) {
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
      message.includes("--engine blood") ||
      message.startsWith("Blood ") ||
      message.startsWith("Cannot build a Blood") ||
      message.includes("BLOODJET_BLOOD_BIN");
    const resolvedFix =
      fix ??
      (message.startsWith("Cannot build a Blood")
        ? undefined
        : isBloodMsg && message.includes("Site.middleware")
          ? 'Run plain "bloodjet start" with Bun, or remove Site.middleware.'
          : isBloodMsg
            ? 'Install clang/lld and Blood (native/setup.sh), set BLOODJET_BLOOD_BIN, or omit "--engine blood" to use Bun.'
            : cliFixFor(error, command, Number.isFinite(port) ? port : 4381));
    const isBloodErr = isBloodMsg;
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
      ...(host ? ["--host", host] : []),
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
      const [{ isExactLivePage, loadSite }, { writeRouteTypes }, { scanEndpoints }] = await Promise.all([
        import("./site/load"),
        import("./routing/typegen"),
        import("./routing/endpoints"),
      ]);
      const { site, config, fileRoutes, srcDir } = await loadSite(root);
      const paths = [
        ...(fileRoutes?.manifest.routes
          .filter((r) => r.kind !== "error")
          .map((r) => ({ path: r.id, kind: r.kind as "page" | "endpoint" })) ?? []),
        ...scanEndpoints(root, srcDir).map((e) => ({ path: e.routePath, kind: "endpoint" as const })),
        ...site.pages.map((p) => ({
          path: p.path,
          kind: "page" as const,
          slash: isExactLivePage(site, p) ? p.path.endsWith("/") : config.trailingSlash,
        })),
      ];
      const outPath = await writeRouteTypes(root, paths, {
        basePath: config.basePath,
        trailingSlash: config.trailingSlash,
      });
      if (wantJson) console.log(JSON.stringify({ ok: true, outPath, routes: paths.length }));
      else console.log(`Bloodjet wrote ${outPath} (${paths.length} routes)`);
    } else if (command === "init") {
      await (await import("./build/init")).init(directory, { agentsOnly: agents, json: wantJson });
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
      if (engine === "blood" && target !== undefined) {
        if (target !== "binary" && target !== "docker") {
          fail(
            `--engine blood supports --target binary and --target docker (got "${target}").`,
            `Omit --engine blood to run --target ${target} with Bun.`,
          );
          return;
        }
        if (cross) {
          fail(
            "--engine blood builds native binaries for the current host and does not support --cross.",
            "Omit --engine blood to cross-compile a Bun binary with --cross.",
          );
          return;
        }
      }
      const { publish } = await import("./build/build");
      if (engine === "blood" && (target === "binary" || target === "docker")) {
        const { buildBloodDocker, packBloodSite } = await import("./blood/pack");
        await publish(root, {
          fast,
          json: wantJson,
          afterBuild: async ({ config }) => {
            if (target === "docker") return buildBloodDocker(root, config, { json: wantJson, port });
            const packed = await packBloodSite(root, outfile ?? "dist-binary/bloodjet-app", { json: wantJson });
            return { target: "binary", outDir: dirname(packed.out), files: [packed.out] };
          },
        });
      } else {
        await publish(root, {
          fast,
          json: wantJson,
          target,
          outfile,
          cross,
          allowStaticFallback,
        });
        if (engine === "blood") {
          const [{ resolveBloodBinary }, { buildBloodTable }] = await Promise.all([
            import("./blood/compiler"),
            import("./blood/table"),
          ]);
          await Promise.all([resolveBloodBinary(root), buildBloodTable(root)]);
        }
      }
    } else if (command === "dev") {
      const server = (await import("./dev/server")).dev(root, port, { logBuilds: true, ...(host ? { host } : {}) });
      console.log(serverLine("dev", server.url));
    } else if (command === "start") {
      if (engine !== "bun" && engine !== "blood") {
        fail(`Unknown engine: ${engine} (expected "bun" or "blood")`, "Pass --engine bun or --engine blood.");
      } else if (engine === "blood") {
        const [{ BloodUnavailableError }, { execBlood, startBlood }] = await Promise.all([
          import("./blood/compiler"),
          import("./blood/start"),
        ]);
        try {
          if (!Bun.env.WORKERS || Bun.env.WORKERS === "1") await execBlood(root, port);
          const server = await startBlood(root, port, Bun.env.WORKERS, () => process.exit(1));
          console.log(serverLine("start (blood)", server.url, server.workers));
          server.installSignals();
        } catch (err) {
          if (err instanceof BloodUnavailableError) {
            console.warn(`bloodjet start: ${err.message} Falling back to the default Bun engine.`);
            const { serve } = await import("./server/workers");
            await serve(port, async (reusePort) => (await import("./server/serve")).start(root, port, reusePort));
          } else {
            throw err;
          }
        }
      } else {
        const { serve } = await import("./server/workers");
        await serve(port, async (reusePort) => (await import("./server/serve")).start(root, port, reusePort));
      }
    } else {
      const hint = (await import("./site/validate")).nearestName(command, COMMANDS);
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
