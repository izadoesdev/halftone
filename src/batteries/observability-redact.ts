type JsonRecord = Record<string, unknown>;

export type EvlogErrorInfo = { status: number; message: string; why?: string; fix?: string; link?: string };

const REDACTED = "[REDACTED]";
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const API_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g;
const CONTROL_STRIP_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const SENSITIVE_KEY_RE =
  /(?:(?:password|passwd|passphrase|password[-_]?hash|secrets?|token|authorization|auth[-_]?header|cookies?|credentials?|set[-_]?cookie|(?:api|private|secret|signing|encryption|master|access|session)[-_]?key|session[-_]?id|card[-_]?number|credit[-_]?card|connection[-_]?string|database[-_]?url)$|^(?:pwd|jwt|ssn|cv[vc]|bearer|sid|pin)$|(?:[-_]|(?<=[a-z]))(?:pwd|jwt|ssn|cv[vc])$)/i;
const URL_PASSWORD_RE = /([a-z][a-z0-9+.-]*:\/\/[^\s:/?#@]*:)(?!\d{1,5}[/?#])[^\s/]+@/gi;
const SECRET_VALUE_RE =
  /\bBearer\s+[\w\-.~+/]{8,}=*|-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/gi;
const INLINE_SECRET_RE =
  /(\b(?:password|passwd|secret|token|api[-_]?key|private[-_]?key|session[-_]?id|authorization|cookie)\s*[:=]\s*["']?)[^\s"',;&]+/gi;
const REDACT_BUILTINS = "creditCard email ipv4 phone jwt bearer apiKeys privateKey urlPassword iban secrets".split(" ");

export const isSensitiveKey = (key: string) => SENSITIVE_KEY_RE.test(key);

export function scrubSensitiveKeys<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== "object" || seen.has(value as object)) return value;
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (const item of value) scrubSensitiveKeys(item, seen);
  } else if (value instanceof Map) {
    for (const [key, item] of value) {
      if (typeof key === "string" && SENSITIVE_KEY_RE.test(key) && item != null && typeof item !== "boolean") {
        value.set(key, REDACTED);
      } else {
        scrubSensitiveKeys(item, seen);
      }
    }
  } else if ((Object.getPrototypeOf(value) ?? Object.prototype) === Object.prototype) {
    const rec = value as JsonRecord;
    for (const key of Object.keys(rec)) {
      const item = rec[key];
      if (SENSITIVE_KEY_RE.test(key) && item != null && typeof item !== "boolean") rec[key] = REDACTED;
      else if (item && typeof item === "object") scrubSensitiveKeys(item, seen);
    }
  }
  return value;
}

export const cleanLine = (text: string) => text.replace(CONTROL_STRIP_RE, "").replace(/[\r\n]+/g, " ");

export const redactText = (text: string) =>
  cleanLine(text)
    .replace(URL_PASSWORD_RE, "$1***@")
    .replace(SECRET_VALUE_RE, REDACTED)
    .replace(API_KEY_RE, REDACTED)
    .replace(SSN_RE, REDACTED)
    .replace(INLINE_SECRET_RE, `$1${REDACTED}`);

export const formatError = (err: unknown) =>
  redactText(err instanceof Error ? `${err.name}: ${err.message}` : String(err));

export const buildRedactConfig = (raw: unknown) =>
  raw === false
    ? false
    : {
        builtins: REDACT_BUILTINS,
        ...(raw as JsonRecord | undefined),
        patterns: [
          ...((raw as { patterns?: RegExp[] } | undefined)?.patterns ?? []),
          SSN_RE,
          API_KEY_RE,
          CONTROL_STRIP_RE,
        ],
      };

export const extractEvlogError = (err: unknown): EvlogErrorInfo | null => {
  const e = err && typeof err === "object" ? (err as JsonRecord) : null;
  if (!e || !(e.name === "EvlogError" || e.__evlog || e.why || e.fix)) return null;
  const data = e.data as JsonRecord | undefined;
  const out: EvlogErrorInfo = {
    status: typeof e.status === "number" ? e.status : 500,
    message: String(e.message ?? "Error"),
  };
  for (const key of ["why", "fix", "link"] as const) {
    const val = e[key] ?? data?.[key];
    if (val) out[key] = String(val);
  }
  return out;
};

export const devErrMeta = (err: unknown) => {
  const info = extractEvlogError(err);
  if (!info) return {};
  return {
    ...(info.why && { why: info.why }),
    ...(info.fix && { fix: info.fix }),
    ...(info.link && { link: info.link }),
  };
};

export const devErrPrefix = (err: unknown) => {
  const info = extractEvlogError(err);
  return info
    ? `${[info.why && `Why: ${info.why}`, info.fix && `Fix: ${info.fix}`, info.link && `Docs: ${info.link}`].filter(Boolean).join("\n")}\n\n`
    : "";
};
