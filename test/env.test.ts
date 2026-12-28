import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineEnv, e, EnvValidationError, getSecrets, taint, type StandardSchemaV1 } from "../src/site/env";
import { assertServerOnly, serverOnlyPlugin } from "../src/site/server-only";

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
    expect(secs).toContain("sk_live_fake_00112233");
    expect(secs).toContain("my_custom_signing_value_99");
    expect(secs).toContain("pass_secret_99");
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

  test("classifies 33 ordinary OSS .env.example settings as NON-secret (zero false alarms) while classifying real secrets, HTML-escaped, short (<8 warn), and uppercase forms", () => {
    // Reset secret registry for clean false-alarm verification
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.secrets")];

    const ordinary: Record<string, string> = {
      APP_URL: "https://acme-shop.com",
      SITE_URL: "https://acme-shop.com",
      NEXTAUTH_URL: "https://acme-shop.com",
      BASE_URL: "https://acme-shop.com",
      API_URL: "https://api.acme-shop.com",
      EMAIL_FROM: "hello@acme-shop.com",
      SMTP_FROM: "noreply@acme-shop.com",
      SMTP_HOST: "smtp.postmarkapp.com",
      SMTP_USER: "postmark-sender",
      AWS_REGION: "us-east-1",
      AWS_DEFAULT_REGION: "eu-west-1",
      S3_PREFIX: "uploads/v1",
      REDIS_PORT: "6379",
      S3_BUCKET: "acme-uploads-prod",
      S3_ENDPOINT: "https://s3.us-east-1.amazonaws.com",
      DB_NAME: "postgres",
      DB_HOST: "db.internal.local",
      DB_USER: "app_readonly",
      POSTGRES_DB: "myapp_prod",
      POSTGRES_USER: "postgres",
      REDIS_HOST: "redis.internal",
      SITE_NAME: "Acme Shop",
      APP_NAME: "Acme Shop",
      NODE_ENV: "production",
      LOG_LEVEL: "info",
      TZ: "America/New_York",
      DEFAULT_LOCALE: "en-US",
      CORS_ORIGIN: "https://acme-shop.com",
      SENTRY_ORG: "acme-corp",
      SENTRY_PROJECT: "web-frontend",
      GITHUB_CLIENT_ID: "Iv1.8a61f9b3a7aba766",
      GOOGLE_CLIENT_ID: "1234567890-abc.apps.googleusercontent.com",
      STRIPE_PRICE_ID: "price_1Nxyz12345",
      TURNSTILE_SITE_KEY: "0x4AAAAAAA_site_key",
      STRIPE_PUBLISHABLE_KEY: "pk_live_1234567890abcdef",
      OPT_OUT_KEY: "explicitly-non-secret-key",
    };
    const serverSchemas: Record<string, StandardSchemaV1> = {};
    for (const k of Object.keys(ordinary)) {
      serverSchemas[k] = k === "OPT_OUT_KEY" ? e.string({ secret: false }) : e.string();
    }
    defineEnv({ server: serverSchemas, source: ordinary });
    expect(getSecrets()).toEqual([]);

    // Now test real secrets: HTML chars, short secret warning, uppercase, provider prefix, e.secret(), and taint()
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      defineEnv({
        server: {
          API_KEY: e.string(),
          SHORT_KEY: e.string(),
          PROVIDER_VAL: e.string(),
          EXPLICIT_SECRET: e.secret(),
        },
        source: {
          API_KEY: 'k&y<9"zz12345',
          SHORT_KEY: "abc123",
          PROVIDER_VAL: "sk_live_abc123456789",
          EXPLICIT_SECRET: "custom_explicit_secret_77",
        },
      });
    } finally {
      console.warn = origWarn;
    }

    expect(warnings.some((w) => w.includes("SHORT_KEY") && w.includes("6 chars"))).toBe(true);
    const guard = (globalThis as Record<symbol, { find(s: string): string | undefined; redact(s: string): string }>)[
      Symbol.for("bloodjet.secrets")
    ];
    // Text-node HTML escaping (quotes stay literal) & attribute escaping (quotes -> &quot;)
    expect(guard.find(`<main>k&amp;y&lt;9"zz12345</main>`)).toBe("API_KEY");
    expect(guard.find(`<i title="k&amp;y&lt;9&quot;zz12345"/>`)).toBe("API_KEY");
    // Short 6-char secret still caught
    expect(guard.find(`<p>abc123</p>`)).toBe("SHORT_KEY");
    // Uppercase transform & provider prefix caught
    expect(guard.find("SK_LIVE_ABC123456789")).toBe("PROVIDER_VAL");
    expect(guard.find("custom_explicit_secret_77")).toBe("EXPLICIT_SECRET");

    taint("FAKE_TAINT_B_日本語_🔐");
    expect(guard.find(encodeURIComponent("FAKE_TAINT_B_日本語_🔐"))).toBe("secret");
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
        server: { STRIPE_SECRET: e.string() },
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
  test("runtime guard passes on Bun server and throws when process.browser is true", () => {
    expect(() => assertServerOnly()).not.toThrow();
    const proc = process as { browser?: boolean };
    const prev = proc.browser;
    try {
      proc.browser = true;
      expect(() => assertServerOnly()).toThrow(/Server-only/);
    } finally {
      if (prev === undefined) delete proc.browser;
      else proc.browser = prev;
    }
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
  });
});

import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/dev-server";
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
            const env = defineEnv({ server: { API_KEY: e.string() }, source: { API_KEY: ${JSON.stringify(secretVal)} } });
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
      "env.ts": `import { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))}; export const env = defineEnv({ server: { STRIPE_SECRET: e.string(), DATABASE_URL: e.url() }, public: { PUBLIC_APP_NAME: e.string(), PUBLIC_API_URL: e.url() } });`,
      "db.server.ts": `import ${JSON.stringify(join(ROOT_SRC, "site/server-only.ts"))}; export const dbSecret = "FAKE_SERVER_FILE_SECRET_111"; export function status() { return "ok"; }`,
      "server/vault.json": JSON.stringify({ key: "FAKE_SERVER_JSON_SECRET_222" }),
      "widget.tsx": `
        /** @jsxImportSource preact */
        import { island } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
        // FAKE_COMMENT_SECRET_888
        function Widget({ label }: { label: string }) {
          const check = () => [process.env.STRIPE_SECRET, process.env.UNDECLARED_SECRET];
          return <button data-app={process.env.PUBLIC_APP_NAME} data-api={import.meta.env.PUBLIC_API_URL} onClick={check}>{label}</button>;
        }
        export default island(import.meta, Widget, "load");
      `,
      "api/status.ts": `import { env } from "../env"; import { status } from "../db.server"; import vault from "../server/vault.json"; export function GET() { return Response.json({ ok: status() === "ok" && env.STRIPE_SECRET.length > 0 && vault.key.length > 0, app: env.PUBLIC_APP_NAME }); }`,
      "site.tsx": `
        /** @jsxImportSource preact */
        import type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
        import { env } from "./env"; import { status } from "./db.server"; import Widget from "./widget";
        export default {
          env, origin: "https://demo.bloodjet.test", meta: { title: "Env Demo", description: "Env boundary demo" },
          pages: [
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
          "island.tsx": `/** @jsxImportSource preact */\nimport { island } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nimport { k } from "./hop1";\nexport default island(import.meta, () => <span>{k}</span>);`,
        },
      ],
      [
        "barrel-reexport",
        {
          "secret.server.ts": `export const s = "FAKE_BARREL_SECRET_444";`,
          "barrel.ts": `export * from "./secret.server"; export const ok = "hi";`,
          "island.tsx": `/** @jsxImportSource preact */\nimport { island } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nimport { ok } from "./barrel";\nexport default island(import.meta, () => <span>{ok}</span>);`,
        },
      ],
      [
        "json-secret",
        {
          "secrets.server.json": JSON.stringify({ key: "FAKE_JSON_SECRET_555" }),
          "island.tsx": `/** @jsxImportSource preact */\nimport { island } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nimport s from "./secrets.server.json";\nexport default island(import.meta, () => <span>{s.key}</span>);`,
        },
      ],
      [
        "dynamic-import",
        {
          "db.server.ts": `export const s = "FAKE_DYN_SECRET_666";`,
          "island.tsx": `/** @jsxImportSource preact */\nimport { island } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nexport default island(import.meta, () => <button onClick={() => void import("./db.server")}>go</button>);`,
        },
      ],
      [
        "import-env",
        {
          "env.ts": `import { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))}; export const env = defineEnv({ server: { S: e.secret() }, source: { S: "FAKE_ENV_IMPORT_777" } });`,
          "island.tsx": `/** @jsxImportSource preact */\nimport { island } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nimport { env } from "./env";\nexport default island(import.meta, () => <span>{String(Boolean(env))}</span>);`,
        },
      ],
    ];
    for (const [label, extra] of attacks) {
      const dir = makeTmpSite({
        ...extra,
        "site.tsx": `/** @jsxImportSource preact */\nimport type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nimport Island from "./island";\nexport default { pages: [{ path: "/", body: <Island /> }] } satisfies Site;`,
      });
      try {
        await expect(compile(dir), label).rejects.toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("blocks server secrets through island props (direct, interpolated, base64, URI, Uint8Array, URL, whole env, spread, process.env, taint) and public JSON", async () => {
    const SECRET = "FAKE_PROP_SECRET_99887766",
      DB_PW = "FAKE_DB_PW_55443322",
      TAINTED = "FAKE_TAINT_TOKEN_11223344";
    const propExprs: [string, string][] = [
      ["direct", `env.API_SECRET`],
      ["interpolated", "`Bearer ${env.API_SECRET}`"],
      ["base64", `Buffer.from(env.API_SECRET).toString("base64")`],
      ["url-encoded", "`https://evil.test/?k=${encodeURIComponent(env.API_SECRET)}`"],
      ["uint8array", `new TextEncoder().encode(env.API_SECRET)`],
      ["url-obj", `new URL(env.DATABASE_URL)`],
      ["url-password", `new URL(env.DATABASE_URL).password`],
      ["whole-env", `env as any`],
      ["spread-env", `{ ...env } as any`],
      ["process-env", `process.env as any`],
      ["tainted-token", `taintedToken`],
    ];
    for (const [label, expr] of propExprs) {
      const dir = makeTmpSite({
        "widget.tsx": `/** @jsxImportSource preact */\nimport { island } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nexport default island(import.meta, ({ v }: { v: unknown }) => <span>{String(v)}</span>);`,
        "site.tsx": `
          /** @jsxImportSource preact */
          import type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
          import { defineEnv, e, taint } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))};
          import Widget from "./widget";
          const env = defineEnv({ server: { API_SECRET: e.string(), DATABASE_URL: e.url() }, source: { API_SECRET: ${JSON.stringify(SECRET)}, DATABASE_URL: "postgres://u:${DB_PW}@db.internal/app" } });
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
        expect(msg).not.toContain(SECRET);
        expect(msg).not.toContain(DB_PW);
        expect(msg).not.toContain(TAINTED);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    const staticDir = makeTmpSite({
      "public/leak.json": JSON.stringify({ oops: SECRET }),
      "site.tsx": `/** @jsxImportSource preact */\nimport type { Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};\nimport { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))};\nconst env = defineEnv({ server: { API_SECRET: e.string() }, source: { API_SECRET: ${JSON.stringify(SECRET)} } });\nexport default { env, pages: [{ path: "/", body: <p>ok</p> }] } satisfies Site;`,
    });
    try {
      await expect(compile(staticDir)).rejects.toThrow(/Build blocked.*leak\.json/);
    } finally {
      rmSync(staticDir, { recursive: true, force: true });
    }
  });

  test("redacts secrets from thrown errors (prod 500, dev HTML, dev WS, dev MCP, Defer, API, logs) and dev-only live HTML leak check", async () => {
    const SECRET = "FAKE_THROW_SECRET_AABBCCDD",
      DB_PW = "FAKE_THROW_DBPW_EEFF0011";
    const dir = makeTmpSite({
      "env.ts": `import { defineEnv, e } from ${JSON.stringify(join(ROOT_SRC, "site/env.ts"))}; export const env = defineEnv({ server: { API_SECRET: e.string(), DATABASE_URL: e.url() }, source: { API_SECRET: ${JSON.stringify(SECRET)}, DATABASE_URL: "postgres://u:${DB_PW}@db.internal/app" } });`,
      "api/boom.ts": `import { env } from "../env"; export function GET() { throw new Error("API crashed " + env.API_SECRET); }`,
      "site.tsx": `
        /** @jsxImportSource preact */
        import { Defer, type Site } from ${JSON.stringify(join(ROOT_SRC, "index.tsx"))};
        import { env } from "./env";
        export default {
          env,
          pages: [
            { path: "/", body: <h1>Home</h1> },
            { path: "/500", body: <h1>Custom 500</h1> },
            { path: "/boom/", body: <p>fallback</p>, render() { throw new Error("Render crashed: " + env.DATABASE_URL + " " + env.API_SECRET); } },
            { path: "/oops/", body: <p>fallback</p>, render() { return <main><p>{env.API_SECRET}</p></main>; } },
            { path: "/defer-boom/", body: <p>fallback</p>, render() { return <main><Defer fallback={<p>wait</p>} error={<p>safe error</p>}>{async () => { throw new Error("Defer " + env.API_SECRET); }}</Defer></main>; } },
          ],
        } satisfies Site;
      `,
    });
    const origError = console.error;
    const logs: string[] = [];
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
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
        expect((await fetch(new URL("/api/boom", prod.url))).status).toBe(500);
        const t3 = await (await fetch(new URL("/defer-boom/", prod.url))).text();
        expect(t3).toContain("safe error");
        expect(t3).not.toContain(SECRET);
      } finally {
        await prod.stop(true);
      }

      const devSrv = dev(dir, 0);
      try {
        const dt1 = await (await fetch(new URL("/boom/", devSrv.url))).text();
        expect(dt1).toContain("[REDACTED]");
        expect(dt1).not.toContain(SECRET);
        expect(dt1).not.toContain(DB_PW);

        const rOops = await fetch(new URL("/oops/", devSrv.url));
        expect(rOops.status).toBe(500);
        const oopsBody = await rOops.text();
        expect(oopsBody).toContain("API_SECRET");
        expect(oopsBody).toContain("production skips live HTML body scans");
        expect(oopsBody).not.toContain(SECRET);

        const mcpText = await (
          await fetch(new URL("/_bloodjet/mcp", devSrv.url), {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "get_errors", arguments: {} },
            }),
          })
        ).text();
        expect(mcpText).not.toContain(SECRET);
        expect(mcpText).not.toContain(DB_PW);
      } finally {
        await devSrv.stop(true);
      }

      const allLogs = logs.join("\n");
      expect(allLogs).toContain("[REDACTED]");
      expect(allLogs).not.toContain(SECRET);
      expect(allLogs).not.toContain(DB_PW);
    } finally {
      console.error = origError;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unused bloodjet/env is never loaded at startup or build", async () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import "./src/index.tsx"; import "./src/server/serve.ts"; console.log(JSON.stringify(Object.keys(require.cache).filter((k) => k.endsWith("/src/site/env.ts"))));`,
      ],
      { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual([]);
  });
});
