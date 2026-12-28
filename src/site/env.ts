import { readFileSync } from "node:fs";

export type StandardSchemaV1<I = unknown, O = I> = {
  readonly "~standard": {
    version: 1;
    vendor: string;
    validate: (
      v: unknown,
    ) => { value: O; issues?: undefined } | { issues: readonly { message: string }[] } | Promise<unknown>;
    types?: { input: I; output: O };
  };
};
type S1<O = unknown> = StandardSchemaV1<unknown, O>;
export type EnvSchemaMap = Record<string, S1>;
type Opt<T> = { optional?: boolean; default?: T; secret?: boolean };
type Out<S> = S extends StandardSchemaV1<infer _I, infer O> ? O : never;
type F<T, O> = S1<O extends { optional: true } ? T | undefined : T>;
type P<T, X extends object = {}> = <O extends Opt<T> & Partial<X> = {}>(o?: O) => F<T, O>;
export type DefinedEnv<S extends EnvSchemaMap = EnvSchemaMap, U extends EnvSchemaMap = EnvSchemaMap> = Readonly<
  { [K in keyof S]: Out<S[K]> } & { [K in keyof U]: Out<U[K]> }
> & { readonly publicDefines: () => Record<string, string> };

const SYM = Symbol.for("bloodjet.secrets"),
  ENV = Symbol.for("bloodjet.env"),
  TAG = Symbol.for("bloodjet.secretSchema");
const BAD = /^(__proto__|constructor|prototype|publicDefines|toJSON|then)$/;
const S_NAME = /(^|_)(SECRET|TOKEN|PASS(W(OR)?D)?|KEY|PRIVATE|CREDENTIAL)S?($|_)/i;
const NO_SEC = /(^|_)(PUBLIC|PUBLISHABLE|SITE)_KEY$|_KEY_ID$/i;
const S_VAL =
  /^(sk_(live|test)_|rk_(live|test)_|whsec_|gh[pous]_|github_pat_|glpat-|xox[bpoa]-|AKIA[0-9A-Z]{16}|-----BEGIN )/;
function die(m: string): never {
  throw new Error(m);
}
const isBrowser = () =>
  !!(process as { browser?: boolean }).browser || (typeof window !== "undefined" && typeof Bun === "undefined");
const scrub = (m: string, r: unknown) => (typeof r === "string" && r.length >= 3 ? m.replaceAll(r, "[REDACTED]") : m);

const mk = <T>(fn: (s: string) => T, o?: Opt<T>, sec?: boolean): S1<T | undefined> & { [TAG]?: boolean } => ({
  [TAG]: sec ?? o?.secret,
  "~standard": {
    version: 1,
    vendor: "bloodjet",
    validate(r: unknown) {
      if (!r && r !== 0 && r !== false)
        return o?.default !== undefined
          ? { value: o.default }
          : o?.optional
            ? { value: undefined }
            : { issues: [{ message: "missing" }] };
      try {
        return { value: fn(String(r)) };
      } catch (x) {
        return { issues: [{ message: x instanceof Error ? x.message : String(x) }] };
      }
    },
  },
});

export const e = {
  string: ((o) => mk((s) => s, o)) as P<string>,
  secret: ((o) => mk((s) => s, o, true)) as P<string>,
  number: ((o) =>
    mk((s) => {
      const n = s.trim() ? +s : NaN;
      return Number.isFinite(n) && (!o?.int || Number.isSafeInteger(n)) ? n : die("number");
    }, o)) as P<number, { int: boolean }>,
  boolean: ((o) =>
    mk(
      (s) => (/^(true|1|yes)$/i.test(s.trim()) ? true : /^(false|0|no)$/i.test(s.trim()) ? false : die("boolean")),
      o,
    )) as P<boolean>,
  url: ((o) => mk((s) => (!/[\x00-\x1f\x7f]/.test(s) && URL.parse(s) ? s : die("URL")), o)) as P<string>,
  enum: <const T extends readonly [string, ...string[]], O extends Opt<T[number]> = {}>(
    vs: T,
    o?: O,
  ): F<T[number], O> => mk((s) => (vs.includes(s) ? s : die(vs.join("|"))), o) as F<T[number], O>,
};

export class EnvValidationError extends Error {
  constructor(
    readonly missing: readonly string[],
    readonly invalid: Readonly<Record<string, readonly string[]>>,
  ) {
    super(
      [
        "Invalid env:",
        ...missing.map((k) => `  - ${k}: missing`),
        ...Object.entries(invalid).map(([k, m]) => `  - ${k}: ${m.join("; ")}`),
      ].join("\n"),
    );
    this.name = "EnvValidationError";
    Object.freeze(missing);
    Object.freeze(invalid);
  }
}

type Guard = {
  s: Set<string>;
  l: [string, string][];
  find(t: string): string | undefined;
  redact(t: string): string;
  values(): readonly string[];
};
const gs = globalThis as Record<symbol, Guard | undefined>;

function reg(k: string, v: string, warn = true) {
  if (v.length < 8 && warn) console.warn(`bloodjet/env: short secret "${k}" (${v.length} chars)`);
  if (v.length < 4) return;
  const g = (gs[SYM] ??= {
    s: new Set(),
    l: [],
    find(t) {
      for (const [x, n] of this.l) if (t.includes(x)) return n;
    },
    redact(t) {
      for (const [x] of this.l) t = t.replaceAll(x, "[REDACTED]");
      return t;
    },
    values() {
      return this.l.map(([x]) => x);
    },
  });
  if (g.s.has(v) || g.s.size >= 256) return;
  g.s.add(v);
  const he = Bun.escapeHTML(v),
    ha = he.replaceAll("&#x27;", "'");
  const vs = new Set([v, he, ha, ha.replaceAll("&quot;", '"'), JSON.stringify(v).slice(1, -1)]);
  try {
    vs.add(encodeURIComponent(v));
  } catch {
    // Lone surrogates cannot be URI-encoded; raw secret variant is already registered.
  }
  if (v.length >= 6) vs.add(Buffer.from(v).toString("base64"));
  if (v.length >= 10) vs.add(v.toUpperCase()).add(v.toLowerCase());
  for (const x of vs) g.l.push([x, k]);
  g.l.sort((a, b) => b[0].length - a[0].length);
}

export const taint = (v: string, k = "secret") => {
  if (typeof v === "string") reg(k, v, false);
};
export const getSecrets = (): readonly string[] => gs[SYM]?.values() ?? [];

export function defineEnv<
  S extends EnvSchemaMap = Record<never, never>,
  U extends EnvSchemaMap = Record<never, never>,
>(opts: {
  server?: S;
  public?: U;
  source?: Record<string, string | undefined>;
  skipServerValidation?: boolean;
}): DefinedEnv<S, U> {
  const src = opts.source ?? Bun.env,
    br = isBrowser(),
    defer = !!opts.skipServerValidation;
  const own = (x: string) => (Object.hasOwn(src, x) ? src[x] : undefined);
  const miss: string[] = [],
    bad: Record<string, readonly string[]> = {},
    pub: [string, unknown][] = [],
    env: Record<string, unknown> = {};
  for (const [srv, map] of [
    [true, opts.server],
    [false, opts.public],
  ] as const) {
    for (const [k, sc] of Object.entries((map ?? {}) as EnvSchemaMap)) {
      if (BAD.test(k) || (srv ? k.startsWith("PUBLIC_") : !k.startsWith("PUBLIC_"))) die(`Invalid env key "${k}"`);
      if (srv && br) {
        Object.defineProperty(env, k, { enumerable: true, get: () => die(`Server env "${k}" blocked`) });
        continue;
      }
      let raw = own(k),
        f = srv && !raw ? own(`${k}_FILE`) : undefined,
        result: ReturnType<S1["~standard"]["validate"]>,
        defd = false,
        val: unknown;
      if (f) {
        try {
          raw = readFileSync(f, "utf8").replace(/\r?\n$/, "");
        } catch {
          bad[k] = [`unreadable ${k}_FILE`];
          continue;
        }
      }
      try {
        result = sc["~standard"].validate(raw);
      } catch (x) {
        bad[k] = [scrub(x instanceof Error ? x.message : String(x), raw)];
        continue;
      }
      if (result && "then" in result) die(`Async env "${k}"`);
      if ("issues" in result && result.issues) {
        if (!raw) {
          if (srv && defer) defd = true;
          else miss.push(k);
        } else
          bad[k] = result.issues.length ? result.issues.map((i) => scrub(i.message || "invalid", raw)) : ["invalid"];
        if (!defd) continue;
      } else if ("value" in result) val = result.value;
      if (srv) {
        Object.defineProperty(env, k, {
          enumerable: true,
          get: () => (isBrowser() ? die(`Server env "${k}" blocked`) : defd ? die(`Server env "${k}" missing`) : val),
        });
        if (!defd && typeof val === "string") {
          const ex = (sc as S1 & { [TAG]?: boolean })[TAG];
          if (ex === true || (ex !== false && ((S_NAME.test(k) && !NO_SEC.test(k)) || S_VAL.test(val)))) reg(k, val);
          const pw = ex !== false ? URL.parse(val)?.password : "";
          if (pw) {
            try {
              reg(`${k}:password`, decodeURIComponent(pw));
            } catch {
              reg(`${k}:password`, pw);
            }
          }
        }
      } else {
        pub.push([k, val]);
        env[k] = val;
      }
    }
  }
  if (miss.length || Object.keys(bad).length) throw new EnvValidationError(miss, bad);
  if (gs[SYM])
    for (const [k, v] of pub)
      if (typeof v === "string") {
        const hit = gs[SYM]!.find(v);
        if (hit) die(`Public "${k}" leaks "${hit}"`);
      }
  Object.defineProperties(env, {
    [ENV]: { value: true },
    publicDefines: {
      value: () => {
        const o: Record<string, string> = {};
        for (const [k, v] of pub)
          o[`process.env.${k}`] = o[`import.meta.env.${k}`] = v === undefined ? "undefined" : JSON.stringify(v);
        return o;
      },
    },
    toJSON: { value: () => die("Cannot serialize env") },
  });
  return Object.freeze(env) as DefinedEnv<S, U>;
}
