import { existsSync } from "node:fs";
import { version } from "../package.json";
import { showOwnFiles } from "./core/constants";
import { projectRoot } from "./core/fw-path";
import { readPort } from "./core/http-utils";
import { logError } from "./core/log-error";
import { dirname, resolve } from "./core/paths";
import { checkBunVersion, cliFixFor, formatDevError } from "./core/site-errors";
import { restart } from "./core/restart";
import { countOf, serverLine, writeErr, writeJson, writeOut, writeStyled } from "./core/terminal";

const COMMANDS = ["init", "dev", "build", "start", "check", "indexnow", "typegen"] as const;
const DEPLOY_TARGETS = ["static", "server", "docker", "binary", "vercel"] as const;

const HELP = `Bloodjet ${version}

Usage: bloodjet <command> [dir] [options]

  init      Scaffold a starter site (--agents adds AGENTS.md and CLAUDE.md)
  dev       Live-reload dev server (default 127.0.0.1:4381, --host to bind)
  build     Write dist/ (--target static|server|docker|binary|vercel, --engine bun|blood, --fast)
  start     Serve dist/ (WORKERS=N|max on Linux, --engine bun|blood)
  check     Type-check and audit links, SEO, headings, and data shared between visitors
            (--browser for live UI, --visitor "session=..." twice for signed-in pages)
  typegen   Generate .bloodjet/routes.d.ts without building
  indexnow  Submit URLs to IndexNow (--key <key>)

Options: --port N (or PORT), --json. Directory defaults to ".".`;

function errorReason(message: string): string {
  if (/EADDRINUSE|Is port \d+ in use/i.test(message)) return "port_in_use";
  if (/Build the site first/.test(message)) return "build_missing";
  if (/non-empty/.test(message)) return "non_empty_dir";
  return "command_failed";
}

const messageOf = (error: unknown): string => showOwnFiles(error instanceof Error ? error.message : String(error));

/**
 * Every command for a site runs in its folder, and so does the site's own code. Bun reads tsconfig.json and .env there,
 * and names CSS module classes by their path from it. Paths in `args` have to be absolute, as the shell can be elsewhere.
 */
async function enterSite(directory: string, args: string[]) {
  const root = projectRoot(directory);
  if (root === projectRoot(process.cwd()) || !existsSync(root)) return;
  await restart(root, [], args);
  process.exit();
}

export async function main() {
  const given = Bun.argv.slice(2);
  const dashes = given.includes("--") ? given.indexOf("--") : given.length;
  // What follows "--" is no option, and a whole path doesn't look like one.
  const argv = [...given.slice(0, dashes), ...given.slice(dashes + 1).map((path) => resolve(path))];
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
    const message = messageOf(error);
    if (wantJson) {
      writeJson({ ok: false, reason, error: message, ...(where ? { where } : {}), fix });
    } else if (isPlain(message)) {
      logError(message);
    } else {
      logError(`${label}: ${message}${where ? `\n  Where: ${where}` : ""}${fix ? `\n  Fix: ${fix}` : ""}`);
    }
    process.exitCode = code;
  };

  try {
    checkBunVersion();
  } catch (err) {
    // Our own text. An older Bun may not be able to load the printer.
    const { message } = err as Error;
    const fix = cliFixFor(err);
    if (wantJson) writeJson({ ok: false, reason: "bun_version", error: message, fix });
    else writeErr(`bloodjet: ${message}\n  Fix: ${fix}`);
    process.exitCode = 1;
    return;
  }

  const [sub, ...args] = argv;
  const enter = (directory: string) => enterSite(directory, [sub!, ...args]);
  if ((sub === "check" || sub === "indexnow") && !argv.includes("--help") && !argv.includes("-h")) {
    try {
      if (sub === "check") await (await import("./check/check")).runCheckCli(args, enter);
      else {
        const [{ runIndexNowCli }, { openServedProject }] = await Promise.all([
          import("./seo/indexnow"),
          import("./server/serve"),
        ]);
        await runIndexNowCli(args, async (root) => {
          await enter(root);
          return (await openServedProject(root)).project.runtime;
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (sub === "check" && !wantJson && !/Unknown check option/i.test(errMsg)) {
        logError(formatDevError(err, resolve(argv.slice(1).find((a) => a[0] !== "-") ?? ".")));
        process.exitCode = 2;
      } else emitError(`bloodjet ${sub}`, err, "command_failed", cliFixFor(err, sub), undefined, 2);
    }
    process.exit(process.exitCode ?? 0);
  }

  let engineFlag: string | undefined;
  let portFlag: string | undefined;
  let host: string | undefined;
  let target: string | undefined;
  let outfile: string | undefined;
  let cross: string | undefined;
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
      engineFlag = arg.includes("=") ? arg.slice(9) : (argv[++i] ?? "");
    } else if (arg === "--port" || arg === "-p" || arg.startsWith("--port=")) {
      portFlag = arg.includes("=") ? arg.slice(7) : (argv[++i] ?? "");
    } else if (arg === "--host" || arg.startsWith("--host=")) {
      host = arg.includes("=") ? arg.slice(7) : (argv[++i] ?? "");
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      target = arg.includes("=") ? arg.slice(9) : (argv[++i] ?? "");
    } else if (arg === "--outfile" || arg === "-o" || arg.startsWith("--outfile=")) {
      // Read here, because the build itself runs in the folder of the site.
      outfile = resolve(arg.includes("=") ? arg.slice(10) : (argv[++i] ?? ""));
    } else if (arg === "--cross" || arg.startsWith("--cross=")) {
      cross = arg.includes("=") ? arg.slice(8) : (argv[++i] ?? "");
    } else if (arg === "--fast") fast = true;
    else if (arg === "--agents") agents = true;
    else if (arg !== "--json") {
      if (arg.startsWith("-")) unknownFlag ??= arg;
      else positional.push(arg);
    }
  }

  const [command, directory = "."] = positional;
  const root = projectRoot(directory);
  const engine = engineFlag ?? Bun.env.BLOODJET_ENGINE ?? "bun";
  let port = 4381;
  const isWorker = Bun.env.BLOODJET_WORKER === "1" && !!process.send;
  const fail = (error: unknown) => {
    const message = messageOf(error);
    const reason = errorReason(message);
    const isBloodMsg =
      message.includes("--engine blood") ||
      message.startsWith("Blood ") ||
      message.startsWith("Cannot build a Blood") ||
      message.includes("BLOODJET_BLOOD_BIN");
    const fix = message.startsWith("Cannot build a Blood")
      ? undefined
      : isBloodMsg && message.includes("Site.middleware")
        ? 'Run plain "bloodjet start" with Bun, or remove Site.middleware.'
        : isBloodMsg
          ? 'Install clang/lld and Blood (native/setup.sh), set BLOODJET_BLOOD_BIN, or omit "--engine blood" to use Bun.'
          : cliFixFor(error, command, port);
    const isBloodErr = isBloodMsg;
    const isBuildDiag =
      !wantJson &&
      error instanceof Error &&
      command === "build" &&
      reason !== "port_in_use" &&
      !isBloodErr &&
      !isPlain(message);
    if (isBuildDiag) {
      logError(formatDevError(error, root));
      process.exitCode = 1;
      return;
    }
    emitError(`bloodjet ${command ?? ""}`, error, reason, fix, root);
  };
  /** The command itself is wrong, so nothing ran. */
  const refuse = (message: string, fix: string, reason = errorReason(message)) =>
    emitError(`bloodjet ${command ?? ""}`, message, reason, fix, undefined, 2);

  if (help) {
    if (wantJson) writeJson({ ok: true, version, commands: COMMANDS });
    else writeOut(HELP);
    return;
  }
  if (unknownFlag) {
    await refuse(`Unknown option: ${unknownFlag}`, 'Run "bloodjet --help" to see supported flags.', "unknown_flag");
    return;
  }
  if (showVersion && !command) {
    if (wantJson) writeJson({ ok: true, name: "bloodjet", version });
    else writeOut(version);
    return;
  }
  if (!command) {
    if (wantJson) writeJson({ ok: true, version, commands: COMMANDS });
    else writeOut(HELP);
    return;
  }
  if (command === "dev" || command === "start" || command === "build") {
    try {
      port = readPort(portFlag);
    } catch (err) {
      await refuse((err as Error).message, "Set PORT or --port to an integer between 0 and 65535.", "invalid_port");
      return;
    }
  }

  if (!isWorker && ["build", "dev", "start", "typegen"].includes(command)) {
    // Only what was typed: anything else can stand in the .env of the site, which is read once the command is there.
    await enterSite(root, [
      command,
      root,
      ...(engineFlag !== undefined ? ["--engine", engineFlag] : []),
      ...(portFlag !== undefined ? ["--port", portFlag] : []),
      ...(host ? ["--host", host] : []),
      ...(target !== undefined ? ["--target", target] : []),
      ...(outfile ? ["--outfile", outfile] : []),
      ...(cross ? ["--cross", cross] : []),
      ...(fast ? ["--fast"] : []),
      ...(wantJson ? ["--json"] : []),
    ]);
  }
  if (engineFlag !== undefined && command !== "start" && command !== "build") {
    await refuse(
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
        scan: fileRoutes?.scan,
      });
      if (wantJson) writeJson({ ok: true, outPath, routes: paths.length });
      else writeOut(`Bloodjet wrote ${outPath} (${countOf(paths.length, "route")})`);
    } else if (command === "init") {
      await (await import("./build/init")).init(directory, { agentsOnly: agents, json: wantJson });
    } else if (command === "build" && target !== undefined && !DEPLOY_TARGETS.includes(target as never)) {
      await refuse(
        `Unknown deploy target "${target}". Expected: ${DEPLOY_TARGETS.join(", ")}.`,
        `Pass --target with one of: ${DEPLOY_TARGETS.join(", ")}.`,
      );
    } else if (command === "build") {
      if (engine !== "bun" && engine !== "blood") {
        await refuse(`Unknown engine: ${engine} (expected "bun" or "blood")`, "Pass --engine bun or --engine blood.");
        return;
      }
      if (engine === "blood" && target !== undefined) {
        if (target !== "binary" && target !== "docker") {
          await refuse(
            `--engine blood supports --target binary and --target docker (got "${target}").`,
            `Omit --engine blood to run --target ${target} with Bun.`,
          );
          return;
        }
        if (cross) {
          await refuse(
            "--engine blood builds native binaries for the current host and does not support --cross.",
            "Omit --engine blood to cross-compile a Bun binary with --cross.",
          );
          return;
        }
      }
      const { publish } = await import("./build/publish");
      if (engine === "blood" && (target === "binary" || target === "docker")) {
        const { buildBloodDocker, packBloodSite } = await import("./blood/pack");
        await publish(root, {
          fast,
          json: wantJson,
          freshProcess: true,
          outfile,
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
          freshProcess: true,
          target,
          outfile,
          cross,
        });
        if (engine === "blood") {
          await (await import("./blood/compiler")).resolveBloodBinary(root);
        }
      }
    } else if (command === "dev") {
      const server = (await import("./dev/server")).dev(root, port, { logBuilds: true, ...(host ? { host } : {}) });
      writeStyled(serverLine("dev", server.url));
    } else if (command === "start") {
      if (engine !== "bun" && engine !== "blood") {
        await refuse(`Unknown engine: ${engine} (expected "bun" or "blood")`, "Pass --engine bun or --engine blood.");
      } else if (engine === "blood") {
        const [{ BloodUnavailableError }, { execBlood, startBlood }] = await Promise.all([
          import("./blood/compiler"),
          import("./blood/start"),
        ]);
        try {
          if (!Bun.env.WORKERS || Bun.env.WORKERS === "1") await execBlood(root, port);
          const server = await startBlood(root, port, Bun.env.WORKERS, () => process.exit(1));
          writeStyled(serverLine("start (blood)", server.url, server.workers));
        } catch (err) {
          if (err instanceof BloodUnavailableError) {
            logError(`bloodjet start: ${err.message} Falling back to the default Bun engine.`);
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
      await refuse(`Unknown command: ${command}`, fix, "unknown_command");
    }
  } catch (err) {
    fail(err);
  }
  // A site's own modules may keep timers or sockets open; a finished command must still end.
  if (command !== "dev" && command !== "start") process.exit(process.exitCode ?? 0);
}
