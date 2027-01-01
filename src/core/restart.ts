/** Runs the command again with these settings for Bun: as the same process, or on Windows as one that ends with it. */
export async function restart(cwd: string, bunFlags: string[], args: string[]) {
  const cli = Bun.resolveSync("../cli", import.meta.dir);
  // The flags come from this process, which has already gone to the folder of a --cwd among them. The last one counts.
  const command = [process.execPath, ...process.execArgv, ...bunFlags, "--cwd", cwd, cli, ...args];
  if (process.platform !== "win32") process.execve!(process.execPath, command, process.env);
  const child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
  // Windows tells both about Ctrl+C, and the child may need a moment to finish its answers.
  process.on("SIGINT", () => {});
  process.exitCode = await child.exited;
}
