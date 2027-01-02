import { writeWarn } from "../core/terminal";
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
type Opt<T> = { optional?: boolean; default?: T; secret?: true };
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
function die(m: string): never {
  throw new Error(m);
}
const isBrowser = () =>
  !!(process as { browser?: boolean }).browser || (typeof window !== "undefined" && typeof Bun === "undefined");
const noGuess = (sec?: boolean) =>
  sec === false ? die("bloodjet/env: remove `secret: false`. Only what you declare with e.secret() is one.") : sec;
const scrub = (m: string, r: unknown) => (typeof r === "string" && r.length >= 3 ? m.replaceAll(r, "[REDACTED]") : m);

const mk = <T>(fn: (s: string) => T, o?: Opt<T>, sec = o?.secret): S1<T | undefined> & { [TAG]?: boolean } => ({
  [TAG]: noGuess(sec),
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

const charOf = (hex: string) =>
  Number.parseInt(hex, 16) <= 0x10ffff ? String.fromCodePoint(Number.parseInt(hex, 16)) : "";
/** Each reads back what one kind of text escapes: HTML and XML, the end of CDATA, JSON and code, Markdown, an address. */
const READERS: readonly ((text: string) => string)[] = [
  (text) =>
    text.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, decimal, name) =>
      name ? ENTITIES[name.toLowerCase()]! : charOf(hex ?? Number(decimal).toString(16)),
    ),
  (text) => text.replaceAll("]]><![CDATA[", ""),
  (text) =>
    text.replace(/\\(?:u([\da-f]{4})|u\{([\da-f]+)\}|x([\da-f]{2})|([^]))/gi, (_, unit, point, byte, char) =>
      char ? (/[bfnrt]/.test(char) ? JSON.parse(`"\\${char}"`) : char) : charOf(unit ?? point ?? byte),
    ),
  (text) => text.replace(/\\([!-/:-@[-`{-~])/g, "$1"),
  (text) => text.replace(/(?:%[\da-f]{2})+/gi, (bytes) => Buffer.from(bytes.replaceAll("%", ""), "hex").toString()),
];
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** Such as an address in JSON in HTML. */
const MOST_READS = 3;

type Secret = {
  name: string;
  value: string;
  /** Letters and digits stay as they are in every kind of text, so most texts need no more than a look for these. */
  plain: string[];
};
/** HTML and Markdown make one space of many, and an address a "+", so in a secret that has any none of them count. */
const SPACES = /[\s+\x00-\x1f]+/g;

function shows(text: string, { value, plain }: Secret): boolean {
  if (!plain.every((part) => text.includes(part))) return false;
  const withoutSpaces = (from: string) => (/[\s\x00-\x1f]/.test(value) ? from.replace(SPACES, "") : from);
  const wanted = withoutSpaces(value);
  let texts = new Set([text]);
  for (let reads = 0; texts.size; reads++) {
    if (texts.values().some((one) => withoutSpaces(one).includes(wanted))) return true;
    if (reads === MOST_READS || plain[0] === value) return false;
    texts = new Set([...texts].flatMap((one) => READERS.map((read) => read(one)).filter((other) => other !== one)));
  }
  return false;
}

/** As hex, and as base64 of both alphabets wherever it begins in what is encoded, such as after a user name. */
function encodingsOf(secret: Buffer): string[] {
  const hex = secret.toString("hex");
  const base64 = [0, 1, 2].map((before) => {
    const text = Buffer.concat([Buffer.alloc(before), secret])
      .toString("base64")
      .replaceAll("=", "");
    // The first and the last letters also depend on what is around it.
    return text.slice(before && before + 1, (before + secret.length) % 3 ? -1 : undefined);
  });
  return [hex, hex.toUpperCase(), ...base64, ...base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_"))];
}

type Guard = { l: Secret[]; find(t: string): string | undefined; values(): readonly string[] };
const gs = globalThis as Record<symbol, Guard | undefined>;

function reg(name: string, secret: string, warn = true) {
  if (secret.length < 8 && warn) writeWarn(`bloodjet/env: short secret "${name}" (${secret.length} chars)`);
  if (secret.length < 4) return;
  const g = (gs[SYM] ??= {
    l: [],
    find(text) {
      return this.l.find((one) => shows(text, one))?.name;
    },
    values() {
      return this.l.map(({ value }) => value);
    },
  });
  if (g.l.some(({ value }) => value === secret) || g.l.length >= 16_384) return;
  const values = new Set([secret]);
  // btoa() takes a letter such as "é" as one byte.
  if (secret.length >= 6)
    for (const charset of ["utf8", "latin1"] as const)
      for (const value of encodingsOf(Buffer.from(secret, charset))) values.add(value);
  if (secret.length >= 10) values.add(secret.toUpperCase()).add(secret.toLowerCase());
  for (const value of values) {
    const plain = (value.match(/[a-z\d]+/gi) ?? []).sort((a, b) => b.length - a.length);
    g.l.push({ name, value, plain });
  }
  // As UTF-16, such as in a .txt of Windows or the title of an MP3. Only the whole of it says anything.
  const wide = [...secret].join("\0");
  g.l.push({ name, value: wide, plain: [wide] });
  // One can be part of another, and the longer one says more.
  g.l.sort((a, b) => b.value.length - a.value.length);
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
        const isDeclared = !defd && (sc as S1 & { [TAG]?: boolean })[TAG];
        if (isDeclared && (typeof val === "string" || typeof val === "number")) reg(k, String(val));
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
