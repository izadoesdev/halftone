import { isValidElement } from "preact";
import { secretGuard } from "./internal";

const TAG = "$t";
const fail = (path: string, key: string, msg = "must be JSON data"): never => {
  throw new TypeError(`${path}: island prop "${key}" ${msg}`);
};

/** Serialize island props with tagged support for Date, Map, Set, URL, RegExp, BigInt, Uint8Array, undefined, and special numbers. */
export function encodeProps(
  props: object,
  path: string,
): { data: string; typed: boolean; value: Record<string, unknown> } {
  let typed = false;
  const seen = new WeakSet<object>();
  const tag = (t: string, v?: unknown) => ((typed = true), v === undefined ? { [TAG]: t } : { [TAG]: t, v });

  function enc(v: unknown, key: string): unknown {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (v === undefined) return tag("u");
    if (typeof v === "number") {
      if (Object.is(v, -0)) return tag("N", "-0");
      return Number.isFinite(v) ? v : tag("N", Number.isNaN(v) ? "NaN" : v > 0 ? "Inf" : "-Inf");
    }
    if (typeof v === "bigint") return tag("B", v.toString());
    if (typeof v !== "object" || isValidElement(v)) fail(path, key);
    if (
      v === process.env ||
      (typeof Bun !== "undefined" && v === Bun.env) ||
      Object.hasOwn(v as object, Symbol.for("bloodjet.env"))
    ) {
      throw new Error(`${path}: cannot pass env or process.env as island props`);
    }
    if (v instanceof Date) return tag("D", Number.isNaN(v.getTime()) ? "NaN" : v.toISOString());
    if (v instanceof URL) return tag("L", v.href);
    if (v instanceof RegExp) return tag("R", [v.source, v.flags]);
    if (v instanceof Uint8Array) return tag("U", Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64"));
    const obj = v as object;
    if (seen.has(obj)) fail(path, key, "contains a circular reference");
    seen.add(obj);
    try {
      if (Array.isArray(v)) return Array.from({ length: v.length }, (_, i) => enc(v[i], `${key}[${i}]`));
      if (v instanceof Map)
        return tag(
          "M",
          [...v].map(([k, a], i) => [enc(k, `${key}.k[${i}]`), enc(a, `${key}.v[${i}]`)]),
        );
      if (v instanceof Set)
        return tag(
          "S",
          [...v].map((a, i) => enc(a, `${key}[${i}]`)),
        );
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) fail(path, key);
      const out: Record<string, unknown> = {};
      let hasTag = false;
      for (const [k, val] of Object.entries(v)) {
        if (val === undefined) continue;
        if (k === TAG) hasTag = true;
        out[k] = enc(val, key ? `${key}.${k}` : k);
      }
      return hasTag ? tag("O", out) : out;
    } finally {
      seen.delete(obj);
    }
  }

  const data = JSON.stringify(enc(props, ""));
  const leaked = secretGuard()?.find(data);
  if (leaked)
    throw new Error(`${path}: island props contain server secret "${leaked}". Pass only public data to islands.`);
  return { data, typed, value: (typed ? decodeProps(data) : JSON.parse(data)) as Record<string, unknown> };
}

function reviveObj(obj: Record<string, unknown>) {
  for (const k of Object.keys(obj)) obj[k] = revive(obj[k]);
  return obj;
}

function revive(v: unknown): unknown {
  if (!v || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(revive);
  const obj = v as Record<string, unknown>;
  const t = obj[TAG],
    x = obj.v;
  if (t) {
    if (t === "u") return undefined;
    if (t === "D") return x === "NaN" ? new Date(NaN) : new Date(x as string);
    if (t === "M") return new Map((x as [unknown, unknown][]).map(([k, a]) => [revive(k), revive(a)]));
    if (t === "S") return new Set((x as unknown[]).map(revive));
    if (t === "B") return BigInt(x as string);
    if (t === "R") return new RegExp((x as [string, string])[0], (x as [string, string])[1]);
    if (t === "L") return new URL(x as string);
    if (t === "U") return Uint8Array.from(atob(x as string), (c) => c.charCodeAt(0));
    if (t === "N") return x === "Inf" ? Infinity : x === "-Inf" ? -Infinity : x === "-0" ? -0 : NaN;
    if (t === "O") return reviveObj(x as Record<string, unknown>);
  }
  return reviveObj(obj);
}

/** Decode serialized island props back to native JS values. */
export function decodeProps(data: string): Record<string, unknown> {
  return (data.includes('"$t"') ? revive(JSON.parse(data)) : JSON.parse(data)) as Record<string, unknown>;
}

/** Compact browser-side decoder emitted only when a page has live or typed island props. */
export const clientPropsDecoder =
  'const $o=o=>{for(const k in o)o[k]=$w(o[k]);return o},$w=v=>{if(!v||typeof v!="object")return v;if(Array.isArray(v))return v.map($w);const t=v.$t,x=v.v;if(t)return t=="u"?void 0:t=="D"?new Date(x=="NaN"?NaN:x):t=="M"?new Map(x.map(([k,a])=>[$w(k),$w(a)])):t=="S"?new Set(x.map($w)):t=="B"?BigInt(x):t=="R"?new RegExp(x[0],x[1]):t=="L"?new URL(x):t=="U"?Uint8Array.from(atob(x),c=>c.charCodeAt(0)):t=="N"?x=="Inf"?1/0:x=="-Inf"?-1/0:x=="-0"?-0:NaN:$o(x);return $o(v)},$d=s=>s.includes(\'"$t"\')?$w(JSON.parse(s)):JSON.parse(s);';
