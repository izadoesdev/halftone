import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { redirect } from "bloodjet";
import { rateLimit } from "bloodjet/ratelimit";

// Per address, for the login page and every POST to Better Auth together: each of them can try a password.
export const loginLimit = rateLimit({ limit: 20, window: "1m", name: "login", onError: "closed" });

function openDatabase(path: string) {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  // The timeout doesn't count for this switch, which processes that start together all make on a new file.
  for (let tries = 1; ; tries++) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return db;
    } catch (err) {
      if (tries === 8) throw err;
      Bun.sleepSync(25 * tries);
    }
  }
}

/**
 * Before every route of Better Auth, for each field that says where to go next, such as `callbackURL` and `redirectTo`.
 * redirect() throws for a path that doesn't stay on this site, so nobody gets sent elsewhere.
 */
const checkAddresses = createAuthMiddleware(async ({ query, body }) => {
  for (const [name, value] of [query, body].flatMap((fields) => Object.entries(fields ?? {}))) {
    if (!/ur[il]|redirect/i.test(name)) continue;
    for (const address of [value].flat()) {
      if (typeof address !== "string" || !address.startsWith("/")) continue;
      try {
        new Headers({ Location: address }); // throws for a letter that no header can hold
        redirect(address);
      } catch {
        throw new APIError("FORBIDDEN", { message: `${name} has to be an address of this site` });
      }
    }
  }
});

const listOf = (value: string) => value.split(",").map((item) => item.trim());

function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("Set BETTER_AUTH_SECRET (>= 32 characters) before starting the server.");
  }
  const { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = process.env;
  return betterAuth({
    // Or memoized `new Pool({ connectionString: process.env.DATABASE_URL })` from "pg".
    database: openDatabase(process.env.AUTH_DB_PATH ?? "auth.sqlite"),
    basePath: process.env.AUTH_BASE_PATH ?? "/api/auth",
    // Better Auth trusts these addresses and no others. Without a setting that is your own computer, so a server needs one.
    baseURL: process.env.BETTER_AUTH_URL ?? {
      allowedHosts: listOf(process.env.AUTH_ALLOWED_HOSTS ?? "localhost,localhost:*,127.0.0.1:*"),
      protocol: process.env.AUTH_PROTOCOL === "https" ? "https" : "auto",
    },
    advanced: {
      trustedProxyHeaders: process.env.AUTH_TRUST_PROXY === "1",
      useSecureCookies: process.env.AUTH_PROTOCOL === "https" ? true : undefined,
    },
    secret,
    hooks: { before: checkAddresses },
    emailAndPassword: { enabled: true },
    // loginLimit counts by address. This one counts everybody together where no proxy names the address, so one visitor
    // could keep all others out. A GET takes no password, and its tokens are too long to guess.
    rateLimit: { enabled: false },
    socialProviders: {
      ...(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET
        ? { github: { clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_CLIENT_SECRET } }
        : {}),
      ...(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET
        ? { google: { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET } }
        : {}),
    },
  });
}

let instance: ReturnType<typeof createAuth> | undefined;
let ready: Promise<void> | undefined;

/** One process at a time, because those that start together on a new database would all create the same tables. */
async function createTables({ options }: ReturnType<typeof createAuth>) {
  options.database.exec("BEGIN IMMEDIATE");
  try {
    await (await getMigrations(options)).runMigrations();
    options.database.exec("COMMIT");
  } catch (err) {
    options.database.exec("ROLLBACK");
    throw err;
  }
}

export async function getAuth() {
  instance ??= createAuth();
  ready ??= createTables(instance);
  try {
    await ready;
  } catch (err) {
    ready = undefined; // the next request tries again
    throw err;
  }
  return instance;
}
