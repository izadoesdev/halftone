import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local"];
export const ENV_FILE_RE = /(?:^|\/)\.env(?:\.(?:local|development(?:\.local)?))?$/;
const NULL_CFG = process.platform === "win32" ? "NUL" : "/dev/null";
const normEnvKey = (key: string) => (process.platform === "win32" ? key.toUpperCase() : key);

function declaredDotEnvKeys(root: string): Set<string> {
  const keys = new Set<string>();
  for (const name of ENV_FILES) {
    const file = join(root, name);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/^\s*(?:export\s+)?([A-Za-z0-9_.-]+)\s*=/gm)) {
        keys.add(normEnvKey(m[1]!));
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EACCES" && code !== "EBUSY") throw error;
    }
  }
  return keys;
}

function hasAnyDotEnv(root: string): boolean {
  return ENV_FILES.some((name) => statSync(join(root, name), { throwIfNoEntry: false })?.isFile());
}

/** Load .env* in root using Bun's own exact parser/precedence/expansion, without running project preload. */
function probeBunEnv(root: string, baseEnv: Record<string, string>): Record<string, string> | undefined {
  try {
    const proc = Bun.spawnSync(
      [process.execPath, `--config=${NULL_CFG}`, "-e", "process.stdout.write(JSON.stringify(process.env))"],
      { cwd: root, env: baseEnv, stdout: "pipe", stderr: "ignore" },
    );
    if (proc.exitCode !== 0) return undefined;
    const parsed = JSON.parse(proc.stdout.toString()) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : undefined;
  } catch {
    // Subprocess spawn or JSON parse failed; leave current process.env unchanged until next valid edit.
    return undefined;
  }
}

export function createDevEnvSync(root: string) {
  const shellEnv: Record<string, string> = {};
  const shellNorm = new Set<string>();
  const startupNorm = new Map<string, string>();
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    shellEnv[key] = value;
    const norm = normEnvKey(key);
    shellNorm.add(norm);
    startupNorm.set(norm, value);
  }
  const managedEnv = new Set<string>();
  const origEnv = new Map<string, string | undefined>();
  const rememberOrig = (key: string) => {
    if (!origEnv.has(key)) origEnv.set(key, startupNorm.get(normEnvKey(key)));
  };

  function sync() {
    const declared = declaredDotEnvKeys(root);
    const loaded = declared.size ? probeBunEnv(root, shellEnv) : {};
    if (!loaded) return;
    const nextDotEnv = new Map<string, string>();
    for (const [key, value] of Object.entries(loaded)) {
      const norm = normEnvKey(key);
      if (declared.has(norm) && !shellNorm.has(norm)) nextDotEnv.set(key, value);
    }
    for (const key of [...managedEnv]) {
      if (!nextDotEnv.has(key)) {
        rememberOrig(key);
        delete process.env[key];
        managedEnv.delete(key);
      }
    }
    for (const [key, value] of nextDotEnv) {
      rememberOrig(key);
      process.env[key] = value;
      managedEnv.add(key);
    }
  }

  if (hasAnyDotEnv(root)) {
    if (resolve(process.cwd()) === resolve(root)) {
      const declared = declaredDotEnvKeys(root);
      const dotenvOnly = declared.size ? probeBunEnv(root, {}) : undefined;
      if (dotenvOnly) {
        const dotenvKeys = Object.keys(dotenvOnly).filter((key) => declared.has(normEnvKey(key)));
        if (dotenvKeys.length) {
          const dotenvNorm = new Set(dotenvKeys.map(normEnvKey));
          const withoutDotenv: Record<string, string> = {};
          for (const [key, value] of Object.entries(shellEnv)) {
            if (!dotenvNorm.has(normEnvKey(key))) withoutDotenv[key] = value;
          }
          const expanded = probeBunEnv(root, withoutDotenv) ?? dotenvOnly;
          for (const key of dotenvKeys) {
            const norm = normEnvKey(key);
            if (!startupNorm.has(norm) || startupNorm.get(norm) === expanded[key]) {
              for (const shellKey of Object.keys(shellEnv)) {
                if (normEnvKey(shellKey) === norm) delete shellEnv[shellKey];
              }
              shellNorm.delete(norm);
              managedEnv.add(key);
            }
          }
        }
      }
    } else {
      sync();
    }
  }

  return {
    sync,
    restore() {
      for (const [key, orig] of origEnv) {
        if (orig === undefined) delete process.env[key];
        else process.env[key] = orig;
      }
      origEnv.clear();
      managedEnv.clear();
    },
  };
}
