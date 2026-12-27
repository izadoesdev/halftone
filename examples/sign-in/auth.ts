import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { passkey } from "@better-auth/passkey";

function openSqlite(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  for (let i = 0; i < 8; i++) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      break;
    } catch (err) {
      if (i === 7) throw err;
      Bun.sleepSync(25 * (i + 1));
    }
  }
  return db;
}

function createAuth() {
  const db = openSqlite(process.env.AUTH_DB_PATH ?? "auth.sqlite");
  const allowedHosts = (process.env.AUTH_ALLOWED_HOSTS ?? "localhost:*,127.0.0.1:*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const trustedOrigins = (process.env.AUTH_TRUSTED_ORIGINS ?? "http://localhost:*,http://127.0.0.1:*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return betterAuth({
    database: db,
    basePath: process.env.AUTH_BASE_PATH ?? "/api/auth",
    baseURL: process.env.BETTER_AUTH_URL ?? {
      allowedHosts,
      fallback: "http://127.0.0.1:3000",
      protocol: process.env.AUTH_PROTOCOL === "https" ? "https" : "auto",
    },
    trustedOrigins,
    advanced: {
      trustedProxyHeaders: process.env.AUTH_TRUST_PROXY === "1",
      useSecureCookies: process.env.AUTH_PROTOCOL === "https" ? true : undefined,
      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
    secret: process.env.BETTER_AUTH_SECRET ?? "dev-only-change-me-at-least-32-chars!!",
    emailAndPassword: { enabled: true },
    socialProviders: {
      github: {
        clientId: process.env.GITHUB_CLIENT_ID ?? "dev-github-id",
        clientSecret: process.env.GITHUB_CLIENT_SECRET ?? "dev-github-secret",
      },
      google: {
        clientId: process.env.GOOGLE_CLIENT_ID ?? "dev-google-id",
        clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "dev-google-secret",
      },
    },
    plugins: [
      passkey({
        rpID: process.env.PASSKEY_RP_ID,
        rpName: "Acme",
        origin: process.env.PASSKEY_ORIGIN,
      }),
    ],
  });
}

let instance: ReturnType<typeof createAuth> | undefined;
let ready: Promise<void> | undefined;

// Lazy-init avoids opening SQLite during `bloodjet build` and lets Bun.ModuleGraph
// cleanly close and reopen bun:sqlite across `bloodjet dev` reloads.
export async function getAuth() {
  if (!instance) instance = createAuth();
  if (!ready) ready = getMigrations(instance.options).then(({ runMigrations }) => runMigrations());
  await ready;
  return instance;
}
