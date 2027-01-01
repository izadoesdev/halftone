import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineEnv, e, EnvValidationError, getSecrets, taint, type StandardSchemaV1 } from "../src/site/env";
import { serverOnlyPlugin } from "../src/site/client-files";

describe("bloodjet/env", () => {
  test("validates built-in e.* fields and Standard Schema v1 validators with strict types", () => {
    const customSk: StandardSchemaV1<unknown, string> = {
      "~standard": {
        version: 1,
        vendor: "mock-zod",
        validate: (v) =>
          typeof v === "string" && v.startsWith("sk_")
            ? { value: v }
            : { issues: [{ message: "must start with sk_" }] },
      },
    };
    const env = defineEnv({
      server: {
        DATABASE_URL: e.url(),
        PORT: e.number({ int: true, default: 4381 }),
        STRIPE_KEY: customSk,
        CUSTOM_SIGNING: e.secret(),
        MODE: e.enum(["dev", "prod"], { default: "dev" }),
        OPTIONAL_NOTE: e.string({ optional: true }),
        DEBUG: e.boolean({ default: false }),
      },
      public: {
        PUBLIC_API_URL: e.url(),
        PUBLIC_APP_NAME: e.string(),
        PUBLIC_COUNT: e.number({ int: true }),
        PUBLIC_FEATURE: e.boolean(),
        PUBLIC_OPT: e.string({ optional: true }),
      },
      source: {
        DATABASE_URL: "postgres://user:pass_secret_99@localhost:5432/app",
        STRIPE_KEY: "sk_live_fake_00112233",
        CUSTOM_SIGNING: "my_custom_signing_value_99",
        DEBUG: "yes",
        PUBLIC_API_URL: "https://api.example.com",
        PUBLIC_APP_NAME: "Bloodjet 日本語 🚀",
        PUBLIC_COUNT: "0",
        PUBLIC_FEATURE: "false",
      },
    });
    expect(env.DATABASE_URL).toBe("postgres://user:pass_secret_99@localhost:5432/app");
    expect(env.PORT).toBe(4381);
    expect(env.STRIPE_KEY).toBe("sk_live_fake_00112233");
    expect(env.CUSTOM_SIGNING).toBe("my_custom_signing_value_99");
    expect(env.MODE).toBe("dev");
    expect(env.OPTIONAL_NOTE).toBeUndefined();
    expect(env.DEBUG).toBe(true);
    expect(env.PUBLIC_API_URL).toBe("https://api.example.com");
    expect(env.PUBLIC_APP_NAME).toBe("Bloodjet 日本語 🚀");
    expect(env.PUBLIC_COUNT).toBe(0);
    expect(env.PUBLIC_FEATURE).toBe(false);
    expect(env.PUBLIC_OPT).toBeUndefined();
    expect(Object.isFrozen(env)).toBe(true);
    expect(() => {
      (env as Record<string, unknown>).PORT = 9999;
    }).toThrow(TypeError);
    expect(() => JSON.stringify(env)).toThrow(/Cannot serialize env/);
    const secs = getSecrets();
    expect(secs).toContain("my_custom_signing_value_99");
    // A name or a value that looks like a secret says nothing. The author does.
    expect(secs.join()).not.toMatch(/pass_secret_99|sk_live_fake/);
  });

  test("enforces PUBLIC_ boundary strictly, rejects forbidden keys and async validators, and never monkey-patches console", () => {
    const origLog = console.log;
    expect(() => defineEnv({ public: { SECRET_KEY: e.string() }, source: { SECRET_KEY: "x" } })).toThrow(
      /Invalid env key/,
    );
    expect(() => defineEnv({ server: { PUBLIC_LEAK: e.string() }, source: { PUBLIC_LEAK: "x" } })).toThrow(
      /Invalid env key/,
    );
    expect(() => defineEnv({ server: { constructor: e.string() }, source: { constructor: "x" } })).toThrow(
      /Invalid env key/,
    );
    expect(() => defineEnv({ server: { publicDefines: e.string() }, source: { publicDefines: "x" } })).toThrow(
      /Invalid env key/,
    );
    const asyncSchema: StandardSchemaV1<unknown, string> = {
      "~standard": { version: 1, vendor: "async", validate: async (v) => ({ value: String(v) }) },
    };
    expect(() => defineEnv({ server: { ASYNC_VAR: asyncSchema }, source: { ASYNC_VAR: "ok" } })).toThrow(/Async env/);
    defineEnv({ server: { MY_SECRET: e.secret() }, source: { MY_SECRET: "NO_CONSOLE_PATCH_SECRET_99" } });
    expect(console.log).toBe(origLog);
  });

  test("collects all missing/invalid keys and NEVER leaks raw secret values in EnvValidationError", () => {
    const rawSecret = "SUPER_SECRET_DB_PASS_9f8a7b6c";
    const leaky: StandardSchemaV1<unknown, string> = {
      "~standard": {
        version: 1,
        vendor: "leaky",
        validate: (v) => ({ issues: [{ message: `Rejected: ${String(v)}` }] }),
      },
    };
    const thrower: StandardSchemaV1<unknown, string> = {
      "~standard": {
        version: 1,
        vendor: "thrower",
        validate: (v) => {
          throw new Error(`Boom ${String(v)}`);
        },
      },
    };
    let caught: unknown;
    try {
      defineEnv({
        server: {
          MISSING_ONE: e.string(),
          EMPTY_ONE: e.string(),
          LEAKY_ONE: leaky,
          THROW_ONE: thrower,
          BAD_PORT: e.number({ int: true }),
          BAD_BOOL: e.boolean(),
          BAD_URL: e.url(),
          BAD_ENUM: e.enum(["a", "b"]),
        },
        public: { PUBLIC_MISSING: e.url() },
        source: {
          EMPTY_ONE: "",
          LEAKY_ONE: rawSecret,
          THROW_ONE: "THROW_SECRET_44556677",
          BAD_PORT: "3.14",
          BAD_BOOL: "maybe",
          BAD_URL: "not a url",
          BAD_ENUM: "c",
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.missing).toEqual(["MISSING_ONE", "EMPTY_ONE", "PUBLIC_MISSING"]);
    expect(Object.keys(err.invalid).sort()).toEqual([
      "BAD_BOOL",
      "BAD_ENUM",
      "BAD_PORT",
      "BAD_URL",
      "LEAKY_ONE",
      "THROW_ONE",
    ]);
    expect(err.message).not.toContain(rawSecret);
    expect(err.message).not.toContain("THROW_SECRET_44556677");
    expect(err.message).toContain("[REDACTED]");
  });

  test("blocks browser reads of server env vars and emits ONLY PUBLIC_* from publicDefines()", () => {
    const env = defineEnv({
      server: { API_SECRET: e.string() },
      public: { PUBLIC_SITE: e.string(), PUBLIC_OPT: e.string({ optional: true }) },
      source: { API_SECRET: "FAKE_ENV_SECRET_XYZ_111", PUBLIC_SITE: "https://bloodjet.dev" },
    });
    const defs = env.publicDefines();
    expect(defs).toEqual({
      "process.env.PUBLIC_SITE": '"https://bloodjet.dev"',
      "import.meta.env.PUBLIC_SITE": '"https://bloodjet.dev"',
      "process.env.PUBLIC_OPT": "undefined",
      "import.meta.env.PUBLIC_OPT": "undefined",
    });
    const proc = process as { browser?: boolean };
    const prev = proc.browser;
    try {
      proc.browser = true;
      expect(env.PUBLIC_SITE).toBe("https://bloodjet.dev");
      expect(() => env.API_SECRET).toThrow(/Server env "API_SECRET" blocked/);
    } finally {
      if (prev === undefined) delete proc.browser;
      else proc.browser = prev;
    }
  });

  test("only what the site declares is a secret, in every form that a page can show it", () => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.secrets")];
    const source = {
      API_KEY: "sk_live_abc123456789",
      DATABASE_URL: "postgres://app:hunter2secret@db.internal/app",
      QUOTED: 'k&y<9"zz12345',
      SHORT: "xyz789",
      LETTERS: "custom_explicit_secret_77",
    };
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const { API_KEY, DATABASE_URL, ...declared } = source;
    defineEnv({ server: { API_KEY: e.string(), DATABASE_URL: e.url() }, source });
    expect(getSecrets()).toEqual([]);
    const server = Object.fromEntries(Object.keys(declared).map((name) => [name, e.string({ secret: true })]));
    defineEnv({ server, source });

    expect(warn.mock.calls.join()).toContain('"SHORT" (6 chars)');
    const guard = (globalThis as Record<symbol, { find(s: string): string | undefined }>)[
      Symbol.for("bloodjet.secrets")
    ];
    // Text-node HTML escaping (quotes stay literal) & attribute escaping (quotes -> &quot;)
    expect(guard.find(`<main>k&amp;y&lt;9"zz12345</main>`)).toBe("QUOTED");
    expect(guard.find(`<i title="k&amp;y&lt;9&quot;zz12345"/>`)).toBe("QUOTED");
    expect(guard.find(`<p>xyz789</p>`)).toBe("SHORT");
    expect(guard.find("CUSTOM_EXPLICIT_SECRET_77")).toBe("LETTERS");
    expect(guard.find(`${API_KEY} ${DATABASE_URL}`)).toBeUndefined();

    taint("FAKE_TAINT_B_日本語_🔐");
    expect(guard.find(encodeURIComponent("FAKE_TAINT_B_日本語_🔐"))).toBe("secret");
    expect(() => e.string({ secret: false } as never)).toThrow(/remove `secret: false`/);
  });

  test("supports *_FILE (server only), rejects public embedding a server secret, and skipServerValidation keeps PUBLIC_* + defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-env-file-"));
    try {
      const dbFile = join(dir, "db_url");
      const pubFile = join(dir, "pub_val");
      writeFileSync(dbFile, "postgres://u:FILE_SECRET_PASS_8899@db.local/app\n");
      writeFileSync(pubFile, "should-not-read\n");
      const env = defineEnv({
        server: { DATABASE_URL: e.url() },
        public: { PUBLIC_TAG: e.string({ default: "ok" }) },
        source: { DATABASE_URL_FILE: dbFile, PUBLIC_TAG_FILE: pubFile },
      });
      expect(env.DATABASE_URL).toBe("postgres://u:FILE_SECRET_PASS_8899@db.local/app");
      expect(env.PUBLIC_TAG).toBe("ok");
      expect(() =>
        defineEnv({ server: { API_KEY: e.string() }, source: { API_KEY_FILE: join(dir, "missing") } }),
      ).toThrow(/unreadable API_KEY_FILE/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(() =>
      defineEnv({
        server: { STRIPE_SECRET: e.secret() },
        public: { PUBLIC_CONFIG: e.string() },
        source: {
          STRIPE_SECRET: "sk_live_EMBEDDED_7766",
          PUBLIC_CONFIG: "https://api.example.com?k=sk_live_EMBEDDED_7766",
        },
      }),
    ).toThrow(/Public "PUBLIC_CONFIG" leaks "STRIPE_SECRET"/);

    expect(() =>
      defineEnv({
        server: { DATABASE_URL: e.url() },
        public: { PUBLIC_API: e.url() },
        source: {},
        skipServerValidation: true,
      }),
    ).toThrow(EnvValidationError);
    const deferred = defineEnv({
      server: { DATABASE_URL: e.url(), PORT: e.number({ int: true, default: 4381 }) },
      public: { PUBLIC_API: e.url(), PUBLIC_MODE: e.string({ default: "docker" }) },
      source: { PUBLIC_API: "https://api.example.com" },
      skipServerValidation: true,
    });
    expect(deferred.PUBLIC_API).toBe("https://api.example.com");
    expect(deferred.PUBLIC_MODE).toBe("docker");
    expect(deferred.PORT).toBe(4381);
    expect(() => deferred.DATABASE_URL).toThrow(/Server env "DATABASE_URL" missing/);
  });
});

describe("bloodjet/server-only", () => {
  test("the import publishes no names, works on a server and throws in a browser", async () => {
    expect(Object.keys(await import("bloodjet/server-only"))).toEqual([]);
    const file = resolve(import.meta.dir, "../src/site/server-only.ts");
    const importIn = async (setup: string) => {
      const run = Bun.spawn([process.execPath, "-e", `${setup}; await import(${JSON.stringify(file)})`], {
        stderr: "pipe",
      });
      const [errors, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
      return { errors, code };
    };
    const [onServer, inBrowser] = await Promise.all([importIn(""), importIn("process.browser = true")]);
    expect(onServer).toEqual({ errors: "", code: 0 });
    expect(inBrowser.errors).toContain("Server-only in browser");
    expect(inBrowser.code).toBe(1);
  });

  test("serverOnlyPlugin blocks direct, multi-hop, barrel re-export, dynamic, JSON, dir-index, and bloodjet/env imports while allowing import type and clean islands", async () => {
    const outer = mkdtempSync(join(tmpdir(), "server-parent-"));
    const root = join(outer, "server", "app");
    const ws = join(outer, "packages", "shared");
    mkdirSync(join(root, "server"), { recursive: true });
    mkdirSync(ws, { recursive: true });
    const serverOnlyAbs = resolve(import.meta.dir, "../src/site/server-only.ts");
    const envAbs = resolve(import.meta.dir, "../src/site/env.ts");
    try {
      writeFileSync(
        join(root, "db.server.ts"),
        `export type User = { id: string }; export const SECRET = "FAKE_SRV_FILE_SECRET_1";\n`,
      );
      writeFileSync(join(root, "server/index.ts"), `export const KEY = "FAKE_SRV_DIR_SECRET_2";\n`);
      writeFileSync(join(root, "server/config.json"), JSON.stringify({ token: "FAKE_JSON_DIR_SECRET_3" }));
      writeFileSync(join(root, "keys.server.json"), JSON.stringify({ token: "FAKE_JSON_FILE_SECRET_4" }));
      writeFileSync(join(ws, "vault.server.ts"), `export const WS_SECRET = "FAKE_WS_SECRET_5";\n`);
      writeFileSync(
        join(root, "hop3.ts"),
        `import "bloodjet/server-only"; export const secret = "FAKE_HOP_SECRET_6";\n`,
      );
      writeFileSync(join(root, "hop2.ts"), `export { secret } from "./hop3";\n`);
      writeFileSync(join(root, "hop1.ts"), `export * from "./hop2";\n`);
      writeFileSync(join(root, "barrel.ts"), `export { SECRET } from "./db.server"; export const safe = 42;\n`);

      const buildCase = async (name: string, code: string) => {
        const entry = join(root, name);
        writeFileSync(entry, code);
        return Bun.build({
          entrypoints: [entry],
          target: "browser",
          minify: true,
          metafile: true,
          plugins: [serverOnlyPlugin(root)],
          throw: false,
        });
      };

      const ok = await buildCase(
        "clean.ts",
        `import type { User } from "./db.server"; export const u: User = { id: "1" };\n`,
      );
      expect(ok.success).toBe(true);
      expect(await ok.outputs[0].text()).not.toContain("FAKE_SRV_FILE_SECRET_1");

      const cases: [string, string][] = [
        ["bad-explicit.ts", `import "bloodjet/server-only"; export const x = 1;`],
        ["bad-pkg.ts", `import "server-only"; export const x = 1;`],
        ["bad-env-pkg.ts", `import { defineEnv } from "bloodjet/env"; export const x = defineEnv;`],
        ["bad-env-abs.ts", `import ${JSON.stringify(envAbs)}; export const x = 1;`],
        ["bad-so-abs.ts", `import ${JSON.stringify(serverOnlyAbs)}; export const x = 1;`],
        ["bad-server-pkg.ts", `import { revalidate } from "bloodjet/server"; export const x = revalidate;`],
        ["bad-build-pkg.ts", `import { compile } from "bloodjet/build"; export const x = compile;`],
        ["bad-dot-server.ts", `import { SECRET } from "./db.server"; console.log(SECRET);`],
        ["bad-dir-index.ts", `import { KEY } from "./server"; console.log(KEY);`],
        ["bad-dir-json.ts", `import c from "./server/config.json"; console.log(c.token);`],
        ["bad-file-json.ts", `import c from "./keys.server.json"; console.log(c.token);`],
        ["bad-workspace.ts", `import { WS_SECRET } from "../../packages/shared/vault.server"; console.log(WS_SECRET);`],
        ["bad-multi-hop.ts", `import { secret } from "./hop1"; console.log(secret);`],
        ["bad-barrel.ts", `import { safe } from "./barrel"; console.log(safe);`],
        ["bad-dynamic.ts", `export const f = () => import("./db.server");`],
        ["bad-dynamic-so.ts", `export const f = () => import("bloodjet/server-only");`],
      ];
      for (const [name, code] of cases) {
        const res = await buildCase(name, code);
        expect(res.success, `${name} must fail`).toBe(false);
        expect(res.outputs.length).toBe(0);
      }
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("serverOnlyPlugin blocks Windows backslash server paths and spoofed my_node_modules while allowing real node_modules", () => {
    const resolves: { filter: RegExp; cb: (args: { path: string; importer: string }) => unknown }[] = [];
    const loads: { filter: RegExp; cb: (args: { path: string }) => unknown }[] = [];
    serverOnlyPlugin("C:\\app\\site").setup({
      onResolve: (opts: { filter: RegExp }, cb: (args: { path: string; importer: string }) => unknown) =>
        resolves.push({ filter: opts.filter, cb }),
      onLoad: (opts: { filter: RegExp }, cb: (args: { path: string }) => unknown) =>
        loads.push({ filter: opts.filter, cb }),
      onEnd() {},
    } as never);
    const runResolve = (path: string, importer: string) => {
      for (const h of resolves) if (h.filter.test(path)) h.cb({ path, importer });
    };
    const runLoad = (path: string) => {
      for (const h of loads) if (h.filter.test(path)) h.cb({ path });
    };

    expect(() => runResolve(".\\server\\db.ts", "C:\\app\\site\\island.tsx")).toThrow(/Server-only/);
    expect(() => runResolve("C:\\app\\site\\secret.server.ts", "C:\\app\\site\\island.tsx")).toThrow(/Server-only/);
    expect(() => runResolve("C:\\app\\site\\my_node_modules\\secret.server.ts", "C:\\app\\site\\island.tsx")).toThrow(
      /Server-only/,
    );
    expect(() => runLoad("C:\\app\\site\\server\\db.ts")).toThrow(/Server-only/);
    expect(() => runLoad("C:\\app\\site\\my_node_modules\\secret.server.ts")).toThrow(/Server-only/);
    expect(() => runLoad("C:\\app\\site\\node_modules\\bloodjet\\src\\site\\env.ts")).toThrow(/Server-only/);
    expect(() => runLoad("C:\\app\\site\\node_modules\\bloodjet\\src\\server-only.ts")).toThrow(/Server-only/);

    expect(() =>
      runResolve(".\\server\\internal.ts", "C:\\app\\site\\node_modules\\third-party\\index.ts"),
    ).not.toThrow();
    expect(() => runLoad("C:\\app\\site\\node_modules\\third-party\\server\\index.ts")).not.toThrow();
    expect(() => runLoad("C:\\app\\site\\node_modules\\bloodjet\\src\\client\\forms-client.ts")).not.toThrow();
    expect(() => runLoad("C:\\app\\site\\node_modules\\bloodjet\\src\\build\\deploy.ts")).toThrow(/Server-only/);
    expect(() => runLoad("C:\\app\\site\\node_modules\\bloodjet\\src\\batteries\\realtime-dom.client.ts")).toThrow(
      /Server-only/,
    );
  });

  test("a browser bundle that can't be checked for code of the server is refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-unchecked-"));
    const entry = join(root, "island.tsx");
    writeFileSync(entry, `import { Image, personal } from "bloodjet";\nconsole.log(Image, personal);\n`);
    const built = (metafile: boolean, plugins: Bun.BunPlugin[] = []) =>
      Bun.build({ entrypoints: [entry], target: "browser", metafile, plugins: [...plugins, serverOnlyPlugin(root)] });
    try {
      await expect(built(true)).rejects.toThrow(/personal\(\) of bloodjet/);
      await expect(built(false)).rejects.toThrow("can't check it for code of the server: it has no metafile");
      // As if Bun named an output in another way than its metafile does.
      const ends: ((result: Bun.BuildOutput) => unknown)[] = [];
      serverOnlyPlugin(root).setup({ onResolve() {}, onLoad() {}, onEnd: (end: never) => ends.push(end) } as never);
      const metafile = {
        inputs: {},
        outputs: { "./a.js": { inputs: { "bloodjet-for:/island.tsx": { bytesInOutput: 9 } } } },
      };
      const result = { success: true, logs: [], outputs: [], metafile } as unknown as Bun.BuildOutput;
      for (const end of ends) await expect(end(result)).rejects.toThrow("it has no text for ./a.js");
      expect(ends).toHaveLength(1);
      writeFileSync(entry, "const broken = ;");
      await expect(built(false)).rejects.toThrow(/Bundle failed|Unexpected/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("exact realpath allowlist blocks symlinks, query strings, and non-allowlisted Bloodjet modules while allowing client entrypoints", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-bundle-allow-"));
    const bjSrc = resolve(import.meta.dir, "../src");
    try {
      mkdirSync(join(root, "src/server"), { recursive: true });
      writeFileSync(join(root, "src/server/secret.ts"), `export const DB_SECRET = "SUPER_SECRET_123";\n`);
      symlinkSync(join(root, "src/server/secret.ts"), join(root, "src/public-link.ts"));
      symlinkSync(join(bjSrc, "site/env.ts"), join(root, "src/env-link.ts"));
      symlinkSync(join(bjSrc, "build/deploy.ts"), join(root, "src/deploy-link.ts"));

      const buildOne = async (name: string, code: string) => {
        const entry = join(root, name);
        writeFileSync(entry, code);
        return Bun.build({
          entrypoints: [entry],
          target: "browser",
          metafile: true,
          plugins: [serverOnlyPlugin(root)],
          throw: false,
        });
      };

      const blocked: [string, string][] = [
        ["symlink-user-server.ts", `import { DB_SECRET } from "./src/public-link.ts"; console.log(DB_SECRET);`],
        ["symlink-bj-env.ts", `import * as e from "./src/env-link.ts"; console.log(e);`],
        ["symlink-bj-deploy.ts", `import * as d from "./src/deploy-link.ts"; console.log(d);`],
        ["query-bj-env.ts", `import * as e from ${JSON.stringify(join(bjSrc, "site/env.ts?v=1"))}; console.log(e);`],
        ["query-user-server.ts", `import { DB_SECRET } from "./src/server/secret.ts?x=1"; console.log(DB_SECRET);`],
        [
          "direct-bj-deploy.ts",
          `import * as d from ${JSON.stringify(join(bjSrc, "build/deploy.ts"))}; console.log(d);`,
        ],
        [
          "direct-bj-origin.ts",
          `import * as o from ${JSON.stringify(join(bjSrc, "routing/origin.ts"))}; console.log(o);`,
        ],
        [
          "direct-bj-outbound.ts",
          `import * as o from ${JSON.stringify(join(bjSrc, "core/outbound.ts"))}; console.log(o);`,
        ],
        [
          "direct-bj-session.ts",
          `import * as s from ${JSON.stringify(join(bjSrc, "batteries/session.ts"))}; console.log(s);`,
        ],
        [
          "direct-bj-rt-dom.ts",
          `import * as r from ${JSON.stringify(join(bjSrc, "batteries/realtime-dom.client.ts"))}; console.log(r);`,
        ],
        ["spec-deploy.ts", `import * as d from "bloodjet/deploy"; console.log(d);`],
        ["spec-session.ts", `import * as s from "bloodjet/session"; console.log(s);`],
        ["spec-forms.ts", `import * as f from "bloodjet/forms"; console.log(f);`],
        ["spec-mcp.ts", `import * as m from "bloodjet/mcp"; console.log(m);`],
        ["spec-og.ts", `import * as o from "bloodjet/og"; console.log(o);`],
      ];
      for (const [name, code] of blocked) {
        const res = await buildOne(name, code);
        expect(res.success, `${name} must be refused`).toBe(false);
        expect(res.outputs.length).toBe(0);
      }

      const allowed: [string, string][] = [
        [
          "ok-forms-client.ts",
          `import { callAction } from ${JSON.stringify(join(bjSrc, "client/forms-client.ts"))}; console.log(callAction);`,
        ],
        [
          "ok-prefetch.ts",
          `import { onIntent } from ${JSON.stringify(join(bjSrc, "client/prefetch.ts"))}; console.log(onIntent);`,
        ],
        [
          "ok-uploads-client.ts",
          `import { uploadFile } from ${JSON.stringify(join(bjSrc, "batteries/uploads.client.ts"))}; console.log(uploadFile);`,
        ],
        [
          "ok-vitals-client.ts",
          `import { reportBrowser } from ${JSON.stringify(join(bjSrc, "batteries/vitals.client.ts"))}; console.log(reportBrowser);`,
        ],
        [
          "ok-nav.ts",
          `import { usePathname } from ${JSON.stringify(join(bjSrc, "render/navigation.tsx"))}; console.log(usePathname);`,
        ],
        [
          "ok-index.ts",
          `import { Image, ErrorBoundary, href } from "bloodjet"; console.log(Image, ErrorBoundary, href);`,
        ],
        [
          "ok-i18n.ts",
          `import { createTranslator } from ${JSON.stringify(join(bjSrc, "batteries/i18n.ts"))}; console.log(createTranslator);`,
        ],
      ];
      for (const [name, code] of allowed) {
        const res = await buildOne(name, code);
        expect(res.success, `${name} must succeed: ${res.logs.map((l) => l.message).join("; ")}`).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { readdirSync, readFileSync } from "node:fs";

const ROOT_SRC = resolve(import.meta.dir, "../src");

function makeTmpSite(files: Record<string, string>) {
  const dir = join(import.meta.dir, ".env-e2e-" + Bun.randomUUIDv7());
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

/** The page at an address and every file of the site that it, or one of its files, names. */
async function filesOfPage(page: URL) {
  const seen = new Map<string, string>();
  const queue = [page.pathname];
  while (queue.length) {
    const path = queue.pop()!;
    if (seen.has(path)) continue;
    const answer = await fetch(new URL(path, page));
    const text = answer.ok ? await answer.text() : "";
    seen.set(path, text);
    for (const [, name] of text.matchAll(/["'(]((?:\/_bloodjet\/|\.\/)[^"'()\s]+)["')]/g))
      queue.push(new URL(name!, new URL("/_bloodjet/", page)).pathname);
  }
  return seen;
}

function collectFiles(dir: string): [string, string][] {
  const out: [string, string][] = [];
  const walk = (d: string, base: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name);
      const rel = base ? `${base}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else out.push([rel, readFileSync(full, "utf8")]);
    }
  };
  walk(dir, "");
  return out;
}

describe("end-to-end secret boundary & leak prevention", () => {
  test("ordinary server settings (APP_URL, EMAIL_FROM, AWS_REGION, DB_NAME, SITE_NAME) build cleanly without false alarms while HTML-escaped, attr, short, and uppercase real secrets are blocked", async () => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.secrets")];
    const okDir = makeTmpSite({
      "site.tsx": `
        /** @jsxImportSource preact */
        import type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
        import { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))};
        const env = defineEnv({
          server: { APP_URL: e.url(), EMAIL_FROM: e.string(), AWS_REGION: e.string(), DB_NAME: e.string(), SITE_NAME: e.string() },
          source: { APP_URL: "https://acme-shop.com", EMAIL_FROM: "hello@acme-shop.com", AWS_REGION: "us-east-1", DB_NAME: "postgres", SITE_NAME: "Acme Shop" },
        });
        export default {
          env,
          origin: "https://acme-shop.com",
          meta: { title: env.SITE_NAME, description: "Store" },
          pages: [{ path: "/", body: <main><h1>{env.SITE_NAME}</h1><p>Write to {env.EMAIL_FROM} in {env.AWS_REGION} on {env.DB_NAME}</p></main> }],
        } satisfies Site;
      `,
    });
    try {
      const files = await compile(okDir);
      expect(files.has("/index.html")).toBe(true);
    } finally {
      rmSync(okDir, { recursive: true, force: true });
    }

    const leakCases: [string, string, string][] = [
      ["plain", "sk_live_abc123456789", "{env.API_KEY}"],
      ["escaped-text", 'k&y<9"zz12345', "{env.API_KEY}"],
      ["escaped-attr", 'k&y<9"zz12345', "<i title={env.API_KEY}/>"],
      ["short-6-char", "abc123", "{env.API_KEY}"],
      ["uppercase", "sk_live_abc123456789", "{env.API_KEY.toUpperCase()}"],
    ];
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      for (const [label, secretVal, jsx] of leakCases) {
        delete (globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.secrets")];
        const d = makeTmpSite({
          "site.tsx": `
            /** @jsxImportSource preact */
            import type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
            import { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))};
            const env = defineEnv({ server: { API_KEY: e.secret() }, source: { API_KEY: ${JSON.stringify(secretVal)} } });
            export default { env, pages: [{ path: "/", body: <main>${jsx}</main> }] } satisfies Site;
          `,
        });
        try {
          await expect(compile(d), `leak case "${label}" must fail build`).rejects.toThrow(/Build blocked.*API_KEY/);
        } finally {
          rmSync(d, { recursive: true, force: true });
        }
      }
    } finally {
      console.warn = origWarn;
    }
  });

  test("real app with defineEnv + Site.env exposes PUBLIC_* in prod and dev HMR and leaks ZERO planted secrets across all built files and responses", async () => {
    const SECRETS = [
      "FAKE_SECRET_STRIPE_9a8b7c",
      "FAKE_DB_PASS_5d4e3f",
      "FAKE_UNDECLARED_ENV_777",
      "FAKE_COMMENT_SECRET_888",
      "FAKE_SERVER_FILE_SECRET_111",
      "FAKE_SERVER_JSON_SECRET_222",
    ];
    process.env.UNDECLARED_SECRET = "FAKE_UNDECLARED_ENV_777";
    process.env.STRIPE_SECRET = "FAKE_SECRET_STRIPE_9a8b7c";
    process.env.DATABASE_URL = "postgres://admin:FAKE_DB_PASS_5d4e3f@db.internal:5432/app";
    process.env.PUBLIC_APP_NAME = "BloodjetPublicDemo";
    process.env.PUBLIC_API_URL = "https://public.bloodjet.test";

    const dir = makeTmpSite({
      "env.ts": `import { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))}; export const env = defineEnv({ server: { STRIPE_SECRET: e.secret(), DATABASE_URL: e.url({ secret: true }) }, public: { PUBLIC_APP_NAME: e.string(), PUBLIC_API_URL: e.url() } });`,
      "db.server.ts": `import ${JSON.stringify(join(ROOT_SRC, "site/server-only.ts"))}; export const dbSecret = "FAKE_SERVER_FILE_SECRET_111"; export function status() { return "ok"; }`,
      "server/vault.json": JSON.stringify({ key: "FAKE_SERVER_JSON_SECRET_222" }),
      "widget.tsx": `
        /** @jsxImportSource preact */
        "use client";
        // FAKE_COMMENT_SECRET_888
        function Widget({ label }: { label: string }) {
          const check = () => [process.env.STRIPE_SECRET, process.env.UNDECLARED_SECRET];
          return <button data-app={process.env.PUBLIC_APP_NAME} data-api={import.meta.env.PUBLIC_API_URL} onClick={check}>{label}</button>;
        }
        export const hydrate = "load"; export default Widget;
      `,
      "api/status.ts": `import { env } from "../env"; import { status } from "../db.server"; import vault from "../server/vault.json"; export function GET() { return Response.json({ ok: status() === "ok" && env.STRIPE_SECRET.length > 0 && vault.key.length > 0, app: env.PUBLIC_APP_NAME }); }`,
      "site.tsx": `
        /** @jsxImportSource preact */
        import type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
        import { env } from "./env"; import { status } from "./db.server"; import Widget from "./widget";
        export default {
          env, origin: "https://demo.bloodjet.test", meta: { title: "Env Demo", description: "Env boundary demo" },
          visitor: null, pages: [
            { path: "/", body: <main><h1>{env.PUBLIC_APP_NAME}</h1><Widget label="Click" /></main> },
            { path: "/live/", body: <main><Widget label="Fallback" /></main>, render() { return <main><h1>Live {status()}</h1><Widget label={env.PUBLIC_APP_NAME} /></main>; } },
          ],
        } satisfies Site;
      `,
    });

    try {
      await publish(dir, { json: true });
      const built = collectFiles(join(dir, "dist"));
      expect(built.some(([p]) => p.endsWith(".map"))).toBe(false);
      const allJs = built
        .filter(([p]) => p.endsWith(".js"))
        .map(([, c]) => c)
        .join("\n");
      expect(allJs).toContain("BloodjetPublicDemo");
      expect(allJs).toContain("https://public.bloodjet.test");
      expect(allJs).not.toContain("DATABASE_URL");
      for (const [rel, content] of built) for (const sec of SECRETS) expect(content, `built ${rel}`).not.toContain(sec);

      const prod = await start(dir, 0);
      try {
        for (const path of ["/", "/index.md", "/llms.txt", "/live/", "/api/status"]) {
          const text = await (await fetch(new URL(path, prod.url))).text();
          for (const sec of SECRETS) expect(text, `prod ${path}`).not.toContain(sec);
        }
        expect(await (await fetch(new URL("/api/status", prod.url))).json()).toEqual({
          ok: true,
          app: "BloodjetPublicDemo",
        });
      } finally {
        await prod.stop(true);
      }

      const devSrv = dev(dir, 0);
      try {
        const html = await (await fetch(devSrv.url)).text();
        const jsPaths = (html.match(/src="(\/_bloodjet\/[^"]+\.js)"/g) ?? [])
          .map((x) => x.slice(5, -1))
          .filter((p) => !p.endsWith("/dev.js"));
        let devJs = "";
        for (const jp of jsPaths) devJs += await (await fetch(new URL(jp, devSrv.url))).text();
        expect(devJs).toContain("BloodjetPublicDemo");
        expect(devJs).toContain("https://public.bloodjet.test");
        for (const sec of SECRETS) {
          expect(html).not.toContain(sec);
          if (sec !== "FAKE_COMMENT_SECRET_888") expect(devJs).not.toContain(sec);
        }
      } finally {
        await devSrv.stop(true);
      }
    } finally {
      delete process.env.UNDECLARED_SECRET;
      delete process.env.STRIPE_SECRET;
      delete process.env.DATABASE_URL;
      delete process.env.PUBLIC_APP_NAME;
      delete process.env.PUBLIC_API_URL;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("blocks island imports of multi-hop server-only, barrel re-exports, JSON secrets, bloodjet/env, and dynamic imports in compile()", async () => {
    const attacks: [string, Record<string, string>][] = [
      [
        "multi-hop",
        {
          "hop3.ts": `import ${JSON.stringify(join(ROOT_SRC, "site/server-only.ts"))}; export const k = "FAKE_HOP_SECRET_333";`,
          "hop2.ts": `export { k } from "./hop3";`,
          "hop1.ts": `export * from "./hop2";`,
          "island.tsx": `/** @jsxImportSource preact */\n"use client";\nimport { k } from "./hop1";\nexport default () => <span>{k}</span>;`,
        },
      ],
      [
        "barrel-reexport",
        {
          "secret.server.ts": `export const s = "FAKE_BARREL_SECRET_444";`,
          "barrel.ts": `export * from "./secret.server"; export const ok = "hi";`,
          "island.tsx": `/** @jsxImportSource preact */\n"use client";\nimport { ok } from "./barrel";\nexport default () => <span>{ok}</span>;`,
        },
      ],
      [
        "json-secret",
        {
          "secrets.server.json": JSON.stringify({ key: "FAKE_JSON_SECRET_555" }),
          "island.tsx": `/** @jsxImportSource preact */\n"use client";\nimport s from "./secrets.server.json";\nexport default () => <span>{s.key}</span>;`,
        },
      ],
      [
        "dynamic-import",
        {
          "db.server.ts": `export const s = "FAKE_DYN_SECRET_666";`,
          "island.tsx": `/** @jsxImportSource preact */\n"use client";\nexport default () => <button onClick={() => void import("./db.server")}>go</button>;`,
        },
      ],
      [
        "import-env",
        {
          "env.ts": `import { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))}; export const env = defineEnv({ server: { S: e.secret() }, source: { S: "FAKE_ENV_IMPORT_777" } });`,
          "island.tsx": `/** @jsxImportSource preact */\n"use client";\nimport { env } from "./env";\nexport default () => <span>{String(Boolean(env))}</span>;`,
        },
      ],
    ];
    for (const [label, extra] of attacks) {
      const dir = makeTmpSite({
        ...extra,
        "site.tsx": `/** @jsxImportSource preact */\nimport type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nimport Island from "./island";\nexport default { pages: [{ path: "/", body: <Island /> }] } satisfies Site;`,
      });
      try {
        await expect(compile(dir), label).rejects.toThrow(/Server-only ".+" cannot be imported in a browser bundle/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("blocks server secrets through island props (direct, interpolated, base64, URI, Uint8Array, URL, whole env, spread, process.env, taint) and public JSON", async () => {
    const SECRET = "FAKE_PROP_SECRET_99887766",
      DB_PW = "FAKE_DB_PW_55443322",
      TAINTED = "FAKE_TAINT_TOKEN_11223344";
    const propExprs: [label: string, expression: string, refusedFor: string][] = [
      ["direct", `env.API_SECRET`, `props contain server secret "API_SECRET"`],
      ["interpolated", "`Bearer ${env.API_SECRET}`", `props contain server secret "API_SECRET"`],
      ["base64", `Buffer.from(env.API_SECRET).toString("base64")`, `props contain server secret "API_SECRET"`],
      [
        "url-encoded",
        "`https://evil.test/?k=${encodeURIComponent(env.API_SECRET)}`",
        `props contain server secret "API_SECRET"`,
      ],
      ["uint8array", `new TextEncoder().encode(env.API_SECRET)`, `props contain server secret "API_SECRET"`],
      ["url-obj", `new URL(env.DATABASE_URL)`, `props contain server secret "DATABASE_URL"`],
      ["whole-env", `env as any`, "cannot pass env"],
      ["spread-env", `{ ...env } as any`, `props contain server secret "DATABASE_URL"`],
      ["process-env", `process.env as any`, "cannot pass env"],
      ["tainted-token", `taintedToken`, `props contain server secret "DB_TOKEN"`],
    ];
    for (const [label, expr, refusedFor] of propExprs) {
      const dir = makeTmpSite({
        "widget.tsx": `/** @jsxImportSource preact */\n"use client";\nexport default ({ v }: { v: unknown }) => <span>{String(v)}</span>;`,
        "site.tsx": `
          /** @jsxImportSource preact */
          import type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
          import { defineEnv, e, taint } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))};
          import Widget from "./widget";
          const env = defineEnv({ server: { API_SECRET: e.secret(), DATABASE_URL: e.url({ secret: true }) }, source: { API_SECRET: ${JSON.stringify(SECRET)}, DATABASE_URL: "postgres://u:${DB_PW}@db.internal/app" } });
          const taintedToken = ${JSON.stringify(TAINTED)};
          taint(taintedToken, "DB_TOKEN");
          export default { env, pages: [{ path: "/", body: <Widget v={${expr}} /> }] } satisfies Site;
        `,
      });
      try {
        let caught: unknown;
        try {
          await compile(dir);
        } catch (err) {
          caught = err;
        }
        expect(caught, label).toBeInstanceOf(Error);
        const msg = (caught as Error).message;
        expect(msg, label).toContain(refusedFor);
        expect(msg).not.toContain(SECRET);
        expect(msg).not.toContain(DB_PW);
        expect(msg).not.toContain(TAINTED);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    for (const [file, content] of [
      ["leak.json", JSON.stringify({ oops: SECRET })],
      ["leak.svg", `<svg xmlns="http://www.w3.org/2000/svg"><desc>${SECRET}</desc></svg>`],
      [".well-known/leak", SECRET],
    ] as const) {
      const staticDir = makeTmpSite({
        [`public/${file}`]: content,
        "site.tsx": `/** @jsxImportSource preact */\nimport type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nimport { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))};\nconst env = defineEnv({ server: { API_SECRET: e.secret() }, source: { API_SECRET: ${JSON.stringify(SECRET)} } });\nexport default { env, pages: [{ path: "/", body: <p>ok</p> }] } satisfies Site;`,
      });
      try {
        await expect(compile(staticDir)).rejects.toThrow(new RegExp(`Build blocked.*"/${RegExp.escape(file)}"`));
      } finally {
        rmSync(staticDir, { recursive: true, force: true });
      }
    }
  });

  test("a secret in an error stays in the server's own log, and dev stops a page that shows one", async () => {
    const SECRET = "FAKE_THROW_SECRET_AABBCCDD",
      DB_PW = "FAKE_THROW_DBPW_EEFF0011";
    const dir = makeTmpSite({
      "env.ts": `import { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))}; export const env = defineEnv({ server: { API_SECRET: e.secret(), ODD: e.secret(), PIN: e.secret(), DATABASE_URL: e.url({ secret: true }) }, source: { API_SECRET: ${JSON.stringify(SECRET)}, ODD: "odd/${DB_PW}?#", PIN: "73914862", DATABASE_URL: "postgres://u:${DB_PW}@db.internal/app" } });`,
      "api/boom.ts": `import { env } from "../env"; export function GET() { throw new Error("API crashed " + env.API_SECRET); }`,
      "site.tsx": `
        /** @jsxImportSource preact */
        import { Defer, ErrorBoundary, personal, type Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
        import { env } from "./env";
        const secret = "at " + env.API_SECRET;
        const errors = {
          harmless: () => new Error("The shop is closed"),
          message: () => new Error(secret),
          text: () => secret,
          cause: () => new Error("a", { cause: new Error("b", { cause: secret }) }),
          many: () => new AggregateError([new Error("a"), new Error("b", { cause: new Error(secret) })], "c"),
          property: () => Object.assign(new Error("a"), { query: { values: [secret] } }),
          dom: () => new DOMException(secret, "DataError"),
          address: () => new URL("postgres://admin:" + env.API_SECRET + "@db.internal/app"),
          escaped: () => new URL("postgres://admin:" + encodeURIComponent(env.ODD) + "@db.internal/app"),
          addressAsCause: () => new Error("a", { cause: errors.address() }),
          ownText: () => ({ toString: () => secret }),
          ownClass: () => new Error("a", { cause: new (class Query { values = [secret]; })() }),
          headers: () => new Error("a", { cause: new Headers({ authorization: "Bearer " + env.API_SECRET }) }),
          bare: () => Object.assign(Object.create(null), { secret }),
          number: () => Object.assign(new Error("a"), { pin: Number(env.PIN) }),
          name: () => Object.assign(new Error("a"), { limits: { [env.API_SECRET]: 5 } }),
          longClass: () => new Error("a", { cause: new (class Query { values = [...Array(200).fill("x"), secret]; })() }),
          longMap: () => new Error("a", { cause: new Map([...Array(200).keys(), secret].map((key) => [key, 1])) }),
          bytes: () => new Error("a", { cause: new TextEncoder().encode(secret) }),
          ownJson: () => new Error("a", { cause: new (class Client { #key = secret; toJSON() { return { key: this.#key }; } })() }),
          errorJson: () => new (class Failed extends Error { #key = secret; toJSON() { return { key: this.#key }; } })("a"),
          ownInspect: () => new (class Failed extends Error { #key = secret; [Bun.inspect.custom]() { return this.#key; } })("a"),
          ownGetter: () => new (class Failed extends Error { #key = secret; get token() { return this.#key; } })("a"),
          inheritedGetter: () => new (class Late extends (class Failed extends Error { #key = secret; get token() { return this.#key; } }) {})("a"),
          getterInField: () => Object.assign(new Error("a"), { client: new (class Client { #key = secret; get token() { return this.#key; } })() }),
          // Nobody can say what is in these.
          throws: () => Object.defineProperty(new Error("a"), "query", { enumerable: true, get() { throw new Error("no"); } }),
          throwsJson: () => Object.assign(new Error("a"), { toJSON() { throw new Error("no"); } }),
          endless: () => Object.defineProperty(new Error("a"), "next", { enumerable: true, get: () => errors.endless() }),
          endlessJson: () => { const more = () => ({ toJSON: more }); return Object.assign(new Error("a"), { more: more() }); },
          huge: () => Object.assign(new Error("a"), { rows: Array.from({ length: 1e6 }, (_, i) => i) }),
          // All of these can be read to the end.
          circle: () => { const error = new Error("The shop is closed"); return Object.assign(error, { self: [error] }); },
          rich: () => Object.assign(new Error("The shop is closed"), { at: new Date(0), list: new Set([1]), rows: Array(500).fill({ a: 1n }), ask: () => 5 }),
          getters: () => Object.assign(new (class Failed extends Error { get code() { return 5; } ask() { return secret; } })("The shop is closed"), { list: new (class Rows extends Map { get first() { return 1; } })() }),
          ownMessage: () => Object.defineProperty(new Error(), "message", { get: () => "The shop is closed" }),
        };
        const fail = (kind) => { throw errors[kind](); };
        const Show = ({ error }) => {
          const json = (value) => { try { return JSON.stringify(value); } catch { return ""; } };
          return <pre>{Bun.inspect(error, { depth: 9 })}{error.message}{error.token}{error.client?.token}{json(error)}{json(error.cause)}</pre>;
        };
        const show = (error) => <Show error={error} />;
        const Fail = ({ kind }) => fail(kind);
        const Part = personal("part", async ({ kind }) => fail(kind), { error: show });
        const Late = personal("late", async () => <p>{env.API_SECRET}</p>);
        const places = {
          page: { error: Show, render: ({ params }) => fail(params.kind) },
          loading: { error: Show, loading: <p>wait</p>, render: async ({ params }) => fail(params.kind) },
          defer: { render: ({ params }) => <Defer error={show}>{async () => fail(params.kind)}</Defer> },
          personal: { render: ({ params }) => <Part kind={params.kind} /> },
          boundary: { render: ({ params }) => <ErrorBoundary fallback={show}><Fail kind={params.kind} /></ErrorBoundary> },
        };
        export default {
          env,
          visitor: null, pages: [
            ...Object.entries(places).map(([place, page]) => ({ path: "/" + place + "/[kind]/", ...page })),
            { path: "/shows/defer/", render: () => <Defer fallback={<p>wait</p>}>{async () => <p>{env.API_SECRET}</p>}</Defer> },
            { path: "/shows/personal/", render: () => <Late fallback={<p>wait</p>} /> },
            { path: "/", body: <h1>Home</h1> },
            { path: "/500", body: <h1>Custom 500</h1> },
            { path: "/shown/", error: ({ error }) => <p>Failed: {error.message}</p>, body: <p>fallback</p>, render() { throw new Error("Shown " + env.API_SECRET); } },
            { path: "/boom/", body: <p>fallback</p>, render() { throw new Error("Render crashed: " + env.DATABASE_URL + " " + env.API_SECRET); } },
            { path: "/oops/", body: <p>fallback</p>, render() { return <main><p>{env.API_SECRET}</p></main>; } },
            { path: "/defer-boom/", body: <p>fallback</p>, render() { return <main><Defer fallback={<p>wait</p>} error={<p>safe error</p>}>{async () => { throw new Error("Defer " + env.API_SECRET); }}</Defer></main>; } },
          ],
        } satisfies Site;
      `,
    });
    using printed = spyOn(console, "error").mockImplementation(() => {});
    try {
      await publish(dir, { json: true });
      const prod = await start(dir, 0);
      try {
        const r1 = await fetch(new URL("/boom/", prod.url));
        expect(r1.status).toBe(500);
        const t1 = await r1.text();
        expect(t1).toContain("Custom 500");
        expect(t1).not.toContain(SECRET);
        expect(t1).not.toContain(DB_PW);
        const api = await fetch(new URL("/api/boom", prod.url));
        expect([api.status, (await api.text()).includes(SECRET)]).toEqual([500, false]);
        expect(await (await fetch(new URL("/shown/", prod.url))).text()).toContain("Failed: Internal Server Error");
        for (const place of ["page", "loading", "defer", "personal", "boundary"]) {
          const show = async (kind: string) => (await fetch(new URL(`/${place}/${kind}/`, prod.url))).text();
          for (const kind of ["harmless", "circle", "rich", "getters", "ownMessage"])
            expect(await show(kind), `${place} ${kind}`).toContain("The shop is closed");
          for (const kind of [
            ...["message", "text", "cause", "many", "property", "dom", "address", "escaped", "addressAsCause"],
            ...["ownText", "ownClass", "headers", "bare", "number", "name", "longClass", "longMap", "bytes", "ownJson"],
            ...["errorJson", "ownInspect", "throws", "throwsJson", "endless", "endlessJson", "huge"],
            ...["ownGetter", "inheritedGetter", "getterInField"],
          ]) {
            const shown = await show(kind);
            expect(shown, `${place} ${kind}`).toContain("Internal Server Error");
            expect(shown, `${place} ${kind}`).not.toContain(SECRET);
            expect(shown, `${place} ${kind}`).not.toContain(DB_PW);
            expect(shown, `${place} ${kind}`).not.toContain("73914862");
          }
        }
        const t3 = await (await fetch(new URL("/defer-boom/", prod.url))).text();
        expect(t3).toContain("safe error");
        expect(t3).not.toContain(SECRET);
        expect(printed.mock.calls.join("\n")).toContain(`API crashed ${SECRET}`);
      } finally {
        await prod.stop(true);
      }

      const devSrv = dev(dir, 0);
      try {
        const rOops = await fetch(new URL("/oops/", devSrv.url));
        expect(rOops.status).toBe(500);
        const oopsBody = await rOops.text();
        expect(oopsBody).toContain("API_SECRET");
        expect(oopsBody).toContain("production skips live HTML body scans");
        expect(oopsBody).not.toContain(SECRET);
        for (const place of ["defer", "personal"]) {
          printed.mockClear();
          expect(await (await fetch(new URL(`/shows/${place}/`, devSrv.url))).text(), place).not.toContain(SECRET);
          expect(printed.mock.calls.join("\n"), place).toContain('rendered server secret "API_SECRET"');
        }
      } finally {
        await devSrv.stop(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // It asks for 150 pages, five of them with an error of a million parts.
  }, 20_000);

  describe("a secret that only code for a request declares", () => {
    const LATE = "FAKE_LATE_SECRET_5b1f9c77";
    const shows = "<p>{process.env.LATE_SECRET}</p>";
    const declares = `import { defineEnv, e } from "bloodjet/env";
      export const env = defineEnv({ server: { LATE_NEEDED: e.string(), LATE_SECRET: e.secret() } });`;
    const endpoint = `import { env } from "../lib/env";
      globalThis.lateEndpointRan = true;
      export const GET = () => Response.json({ ok: Boolean(env.LATE_SECRET) });`;
    const page = (path: string, more: string) => `{ path: "${path}", meta: { title: "Late" }, ${more} }`;
    const site = (...pages: string[]) => `export default { visitor: null, pages: [${pages.join()}] };`;
    const sites = {
      "an API route": { "api/pay.ts": endpoint, "site.tsx": site(page("/", `body: ${shows}`)) },
      "an import() in a page for each visitor": {
        "site.tsx": site(
          page("/", `body: ${shows}`),
          page("/buy/", `render: async () => <p>{typeof (await import("./lib/env")).env}</p>`),
        ),
      },
      "instrumentation.ts": {
        "instrumentation.ts": `import "./lib/env";`,
        "site.tsx": site(page("/", `body: ${shows}`)),
      },
    };
    beforeEach(() => {
      process.env.LATE_SECRET = LATE;
    });
    afterEach(() => {
      delete process.env.LATE_SECRET;
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.secrets")];
    });

    test.each(Object.entries(sites))("stops the build, %s", async (_, files) => {
      const dir = makeTmpSite({ "lib/env.ts": declares, ...files });
      using _dir = { [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
      // LATE_NEEDED is missing, as on a computer that only builds.
      await expect(publish(dir, { json: true })).rejects.toThrow('contains server secret "LATE_SECRET"');
      expect(globalThis).not.toHaveProperty("lateEndpointRan");
      delete process.env.LATE_SECRET;
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.secrets")];
      using warned = spyOn(console, "warn").mockImplementation(() => {});
      const other = makeTmpSite({ "lib/env.ts": declares, ...files });
      using _other = { [Symbol.dispose]: () => rmSync(other, { recursive: true, force: true }) };
      await publish(other, { json: true });
      expect(warned.mock.calls.join("\n")).not.toContain("LATE_");
    });

    test("isn't shown by dev, on the first page that anybody opens", async () => {
      const dir = makeTmpSite({
        "lib/env.ts": declares,
        "site.tsx": site(
          page("/", `body: "Home"`),
          page("/live/", `render: () => ${shows}`),
          page("/buy/", `render: async () => <p>{typeof (await import("./lib/env")).env}</p>`),
        ),
      });
      using _dir = { [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
      using _printed = spyOn(console, "error").mockImplementation(() => {});
      await using server = dev(dir, 0);
      const answer = await fetch(new URL("/live/", server.url));
      const text = await answer.text();
      expect([answer.status, text.includes(LATE)]).toEqual([500, false]);
      expect(text).toContain(Bun.escapeHTML('rendered server secret "LATE_SECRET"'));
    });

    test("is named in the log when the file that declares it can't run in a build", async () => {
      const dir = makeTmpSite({
        "lib/db.ts": `throw new Error("No database here");`,
        "api/pay.ts": `import "../lib/db";\n${declares}\nexport const GET = () => new Response("ok");`,
        "site.tsx": site(page("/", `body: "Home"`)),
      });
      using _dir = { [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
      using warned = spyOn(console, "warn").mockImplementation(() => {});
      await publish(dir, { json: true });
      const text = warned.mock.calls.join("\n");
      expect(text).toContain("Secrets that api/pay.ts declares may be in what is built");
      expect(text).toContain("No database here");
    });
  });

  test("no file that a dev server gives to the browser says in which folder the site is", async () => {
    const dir = makeTmpSite({
      "eager.tsx": `"use client";\nexport default ({ children }) => <b>{children}</b>;`,
      "later.tsx": `"use client";\nexport default () => <b>later</b>;\nexport const Other = () => <i>other</i>;`,
      "grow.client.ts": `export default (element) => void element.focus();`,
      "site.tsx": `
        import { enhance } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
        import Eager from "./eager"; import Later, { Other } from "./later";
        const Grow = enhance(import.meta, () => <textarea />, "./grow.client.ts");
        const body = <><Eager hydrate="load"><Other hydrate="visible" /></Eager><Later hydrate="visible" /><Grow /></>;
        export default { navigation: true, pages: [{ path: "/", body }] };`,
    });
    const server = dev(dir, 0);
    try {
      const seen = await filesOfPage(server.url);
      expect([...seen.values()].join()).toContain("later.tsx:default");
      for (const [path, text] of seen) expect(text.includes(dir), path).toBe(false);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unused bloodjet/env is never loaded at startup or build", async () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import "./src/index.tsx"; import "./src/server/serve.ts"; console.log(JSON.stringify(Object.keys(require.cache).filter((k) => /\\/src\\/(site\\/env|server\\/serve)\\.ts$/.test(k)).map((k) => k.split("/").pop())));`,
      ],
      { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual(["serve.ts"]);
  });
});
