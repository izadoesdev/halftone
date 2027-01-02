#!/usr/bin/env bun
import { restart } from "./core/restart";

const NO_DOWNLOADS = "--no-install";

/**
 * Bun downloads a package that a file imports and nobody installed, in whatever version is the newest. No command that
 * runs the site's code does that, so a missing package shows on the first run, and a server never waits for one. Nothing
 * else is loaded before this, because the restart would throw it away. An older Bun can't do it, and `main` says so.
 */
function mustRestart(args: string[]): boolean {
  const canRestart = process.platform === "win32" || process.execve !== undefined;
  return canRestart && args.length > 0 && args[0] !== "init" && !process.execArgv.includes(NO_DOWNLOADS);
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (mustRestart(args)) await restart(process.cwd(), [NO_DOWNLOADS], args);
  else await (await import("./commands")).main();
}
