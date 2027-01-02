import { afterAll, beforeAll } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSafe } from "./_platform";

/** Runs a test file in a project of its own, so that its stores don't write into `.data/` of the repository. */
export function useDataFolder(): string {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "bj-data-")));
  writeFileSync(join(project, "package.json"), `{ "name": "stores-of-a-test" }`);
  const before = process.cwd();
  beforeAll(() => process.chdir(project));
  afterAll(async () => {
    process.chdir(before);
    await rmSafe(project);
  });
  return join(project, ".data");
}
