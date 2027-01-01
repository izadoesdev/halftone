import { Component, Fragment, h, isValidElement, options, type ComponentType, type VNode } from "preact";
import { useId } from "preact/hooks";
import { jsx } from "preact/jsx-runtime";
import { commentMark, secretGuard } from "./internal";
import { findEnvValue } from "./secrets";

const TAG = "$t";
const ENV_SYM = Symbol.for("bloodjet.env");
const HAS_BUN = typeof Bun !== "undefined";
const ASYNC_FN_CTOR = (async () => {}).constructor;
const PICK_FIELDS = "Pass only the fields the component shows, for example user={{ name: user.name }}.";
const fail = (path: string, key: string, msg = "must be JSON data"): never => {
  throw new TypeError(`${path}: island prop "${key}" ${msg}`);
};

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (
    v !== null &&
    (typeof v === "object" || typeof v === "function") &&
    typeof (v as { then?: unknown }).then === "function"
  );
}

/** How island props name a client component: its key, and 1 when its code may arrive after the island around it. */
export type ClientRef = [key: string, late?: 1];
export type ClientRefResolver = (type: ComponentType<Record<string, unknown>>) => ClientRef | null;

type AnyComponent = ComponentType<Record<string, unknown>>;
const lateParts = new WeakMap<AnyComponent, AnyComponent>();

/**
 * A client component inside an island whose code may arrive later. The server puts its HTML between $s marks, which
 * Preact leaves alone until the component is ready, and it counts useId() for itself, so the ids match whenever it starts.
 */
function latePart(Part: AnyComponent): AnyComponent {
  return lateParts.getOrInsertComputed(Part, () => {
    class LatePart extends Component<Record<string, unknown>> {
      __m?: [string, number];
      render() {
        this.__m ??= [useId(), 0];
        const part = jsx(Part, this.props);
        if (process.browser) return part;
        return [commentMark("$s"), part, commentMark("/$s")];
      }
    }
    return LatePart as unknown as AnyComponent;
  });
}

export type SsrExpansionOwner = {
  vnode?: Record<string, unknown>;
  context?: Record<string, unknown>;
};

/**
 * Each call of a component gets its own props. An element made once, such as one at the top of a file, comes back for
 * every visitor, and what a component writes to its props or sorts in its children must not reach the next one.
 * Only the context of a page or layout is no plain object. It is made for one request and has getters a copy would lose.
 */
export function ownProps(props: Record<string, unknown>): Record<string, unknown> {
  const proto = Object.getPrototypeOf(props);
  if (proto !== Object.prototype && proto !== null) return props;
  const own = { ...props };
  if (Array.isArray(own.children)) own.children = own.children.slice();
  return own;
}

type PropWriteCheck = (type: Function, given: Record<string, unknown>, own: Record<string, unknown>) => void;
/** Set in dev only: compares what a component was given with what it left behind. */
export let checkPropWrites: PropWriteCheck | undefined;
export function setPropWriteCheck(check: PropWriteCheck) {
  checkPropWrites = check;
}

/**
 * Expand a server component passed inside a client island's JSX children into VNodes (not HTML strings, so nested
 * client components stay live VNodes inside their parent's Preact Context tree). We cannot use preact-render-to-string
 * (returns HTML, and isn't a runtime dep) or the normal ssr.ts pass (runs after Island must serialize data-props and
 * register deps). Setting Preact's SSR frame fields (__v, __n, __c, __, options.__r) lets useContext and useId work
 * identically to ssr.ts; test/use-client.test.tsx verifies these Preact internals so upgrades fail loudly.
 */
function expandServerComponent(
  el: VNode<Record<string, unknown>>,
  fn: ComponentType<Record<string, unknown>>,
  elProps: Record<string, unknown>,
  path: string,
  owner: SsrExpansionOwner,
): { rendered: unknown; childContext: Record<string, unknown>; childVNode: Record<string, unknown> } {
  const compName = (fn as { displayName?: string }).displayName || fn.name || "Anonymous";
  const asyncMsg = () =>
    new TypeError(
      `Async server component <${compName}> cannot be passed inside JSX children of a "use client" component in ${path}. ` +
        `Await its data in the parent server component or page and pass plain props instead.`,
    );
  if (fn.constructor === ASYNC_FN_CTOR) throw asyncMsg();

  const ctx = owner.context ?? {};
  const ctxType = (fn as { contextType?: { __c: string; __: unknown } }).contextType;
  let cctx: unknown = ctx;
  if (ctxType != null) {
    const provider = ctx[ctxType.__c] as { props?: { value: unknown } } | undefined;
    cctx = provider ? provider.props?.value : ctxType.__;
  }

  const node: Record<string, unknown> = { ...(el as unknown as Record<string, unknown>), __: owner.vnode };
  const opts = options as Record<string, unknown>;
  const renderHook = opts.__r as ((v: unknown) => void) | undefined;
  const diffedHook = opts.diffed as ((v: unknown) => void) | undefined;
  const unmountHook = opts.unmount as ((v: unknown) => void) | undefined;
  const proto = fn.prototype as
    | { render?: (p: Record<string, unknown>, s: unknown, c: unknown) => unknown }
    | undefined;
  const isClass = Boolean(proto && typeof proto.render === "function");

  let comp: Record<string, unknown>;
  let rendered: unknown;
  try {
    if (isClass) {
      const inst = new (fn as unknown as new (p: Record<string, unknown>, c: unknown) => Record<string, unknown>)(
        elProps,
        cctx,
      );
      inst.props = elProps;
      inst.context = cctx;
      inst.__n = ctx;
      inst.__v = node;
      comp = inst;
      node.__c = comp;
      renderHook?.(node);
      rendered = (inst.render as (p: Record<string, unknown>, s: unknown, c: unknown) => unknown)(
        elProps,
        inst.state,
        cctx,
      );
    } else {
      comp = {
        __v: node,
        context: cctx,
        __n: ctx,
        props: elProps,
        setState: () => {},
        forceUpdate: () => {},
        __d: false,
      };
      node.__c = comp;
      renderHook?.(node);
      rendered = (fn as (this: unknown, p: Record<string, unknown>, c: unknown) => unknown).call(comp, elProps, cctx);
    }
  } finally {
    diffedHook?.(node);
    unmountHook?.(node);
  }

  checkPropWrites?.(fn, el.props, elProps);

  if (isThenable(rendered)) {
    Promise.resolve(rendered).catch(() => {});
    throw asyncMsg();
  }

  let childContext = ctx;
  if (typeof comp.getChildContext === "function") {
    childContext = Object.assign({}, ctx, (comp.getChildContext as () => Record<string, unknown>)());
  }
  return { rendered, childContext, childVNode: node };
}

export function encodeProps(
  props: object,
  path: string,
  resolveClientRef?: ClientRefResolver,
  ssrOwner?: SsrExpansionOwner,
  ssrClientComps?: Record<string, unknown>,
): { data: string; typed: boolean; hasVNodes: boolean; value: Record<string, unknown> } {
  let typed = false;
  let hasVNodes = false;
  let seen: WeakSet<object> | undefined;
  const pathStack: (string | number)[] = [];
  const defaultOwner: SsrExpansionOwner = ssrOwner ?? {};
  const tag = (t: string, v?: unknown) => ((typed = true), v === undefined ? { [TAG]: t } : { [TAG]: t, v });
  const asData = (out: Record<string, unknown>) => (Object.hasOwn(out, TAG) ? tag("O", out) : out);
  const formatKey = () => {
    let out = "";
    const add = (seg: string | number) => {
      out = typeof seg === "number" ? `${out}[${seg}]` : out ? `${out}.${seg}` : seg;
    };
    for (let i = 0; i < pathStack.length; i++) add(pathStack[i]!);
    return out;
  };

  /** The props of an element. They can hold spread data, so a key of that data must not read like a tag of ours. */
  function encElementProps(props: Record<string, unknown>, depth: number, owner: SsrExpansionOwner): unknown {
    const out: Record<string, unknown> = {};
    for (const key in props) {
      if (!Object.hasOwn(props, key) || key === "ref" || key === "__proto__") continue;
      const value = props[key];
      if (value === undefined) continue;
      pathStack.push(key);
      out[key] = enc(value, depth, owner);
      pathStack.pop();
    }
    return asData(out);
  }

  function encVNode(el: VNode<Record<string, unknown>>, depth: number, owner: SsrExpansionOwner): unknown {
    if (depth > 64) fail(path, formatKey(), "exceeds maximum JSX nesting depth");
    hasVNodes = true;
    const type = el.type;
    const elProps = (el.props ?? {}) as Record<string, unknown>;
    const element = (name: unknown, props: unknown) => tag("V", el.key != null ? [name, props, el.key] : [name, props]);
    if (type === Fragment) return element(0, encElementProps({ children: elProps.children }, depth + 1, owner));
    if (typeof type === "string") return element(type, encElementProps(elProps, depth + 1, owner));
    if (typeof type === "function") {
      const component = type as ComponentType<Record<string, unknown>>;
      const ref = resolveClientRef?.(component);
      if (ref) return element(ref, encElementProps(elProps, depth + 1, owner));
      const expanded = expandServerComponent(el, component, ownProps(elProps), path, owner);
      return enc(expanded.rendered, depth + 1, { vnode: expanded.childVNode, context: expanded.childContext });
    }
    fail(path, formatKey());
  }

  function enc(v: unknown, depth = 0, owner: SsrExpansionOwner = defaultOwner): unknown {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (v === undefined) return tag("u");
    if (typeof v === "number") {
      if (v !== 0 && Number.isFinite(v)) return v;
      if (Object.is(v, -0)) return tag("N", "-0");
      return v === 0 ? 0 : tag("N", Number.isNaN(v) ? "NaN" : v > 0 ? "Inf" : "-Inf");
    }
    if (typeof v === "bigint") return tag("B", v.toString());
    if (typeof v !== "object") fail(path, formatKey(), `must be JSON data, not a ${typeof v}. ${PICK_FIELDS}`);

    const obj = v as object;
    if (Array.isArray(obj)) {
      const len = obj.length;
      const out = new Array(len);
      let tracked = false;
      for (let i = 0; i < len; i++) {
        const item = obj[i];
        if (
          item === null ||
          typeof item === "string" ||
          typeof item === "boolean" ||
          (typeof item === "number" && item !== 0 && Number.isFinite(item))
        ) {
          out[i] = item;
          continue;
        }
        if (!tracked) {
          if (seen?.has(obj)) fail(path, formatKey(), "contains a circular reference");
          (seen ??= new WeakSet()).add(obj);
          tracked = true;
        }
        pathStack.push(i);
        out[i] = enc(item, depth, owner);
        pathStack.pop();
      }
      if (tracked) seen!.delete(obj);
      return out;
    }

    if ("type" in obj && "props" in obj && isValidElement(obj)) {
      if (!resolveClientRef) fail(path, formatKey());
      return encVNode(obj as VNode<Record<string, unknown>>, depth, owner);
    }

    const proto = Object.getPrototypeOf(obj);
    if (proto === Object.prototype || proto === null) {
      if (obj === process.env || (HAS_BUN && obj === Bun.env) || Object.hasOwn(obj, ENV_SYM)) {
        throw new Error(`${path}: cannot pass env or process.env as island props`);
      }
      const rec = obj as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      let tracked = false;
      for (const k in rec) {
        if (!Object.hasOwn(rec, k) || k === "__proto__") continue;
        const val = rec[k];
        if (val === undefined) continue;
        if (
          val === null ||
          typeof val === "string" ||
          typeof val === "boolean" ||
          (typeof val === "number" && val !== 0 && Number.isFinite(val))
        ) {
          out[k] = val;
          continue;
        }
        if (typeof val === "object") {
          if (!tracked) {
            if (seen?.has(obj)) fail(path, formatKey(), "contains a circular reference");
            (seen ??= new WeakSet()).add(obj);
            tracked = true;
          }
        }
        pathStack.push(k);
        out[k] = enc(val, depth, owner);
        pathStack.pop();
      }
      if (tracked) seen!.delete(obj);
      return asData(out);
    }

    if (obj === process.env || (HAS_BUN && obj === Bun.env) || Object.hasOwn(obj, ENV_SYM)) {
      throw new Error(`${path}: cannot pass env or process.env as island props`);
    }
    if (obj instanceof Date) return tag("D", Number.isNaN(obj.getTime()) ? "NaN" : obj.toISOString());
    if (obj instanceof URL) return tag("L", obj.href);
    if (obj instanceof RegExp) return tag("R", [obj.source, obj.flags]);
    if (obj instanceof Uint8Array)
      return tag("U", Buffer.from(obj.buffer, obj.byteOffset, obj.byteLength).toString("base64"));
    if (obj instanceof Map || obj instanceof Set) {
      if (seen?.has(obj)) fail(path, formatKey(), "contains a circular reference");
      (seen ??= new WeakSet()).add(obj);
      if (obj instanceof Map) {
        const pairs: [unknown, unknown][] = [];
        let i = 0;
        for (const [k, a] of obj) {
          pathStack.push(`k[${i}]`);
          const ek = enc(k, depth, owner);
          pathStack.pop();
          pathStack.push(`v[${i}]`);
          const ea = enc(a, depth, owner);
          pathStack.pop();
          pairs.push([ek, ea]);
          i++;
        }
        seen.delete(obj);
        return tag("M", pairs);
      }
      const items: unknown[] = [];
      let i = 0;
      for (const a of obj) {
        pathStack.push(i++);
        items.push(enc(a, depth, owner));
        pathStack.pop();
      }
      seen.delete(obj);
      return tag("S", items);
    }
    const className = (obj as { constructor?: { name?: string } }).constructor?.name || "a class";
    fail(path, formatKey(), `must be JSON data, not an instance of ${className}. ${PICK_FIELDS}`);
  }

  const encoded = enc(props);
  const data = JSON.stringify(encoded);
  const leaked = secretGuard()?.find(data);
  if (leaked) throw new Error(`${path}: island props contain server secret "${leaked}". ${PICK_FIELDS}`);
  const fromEnv = findEnvValue(encoded as object);
  if (fromEnv) {
    fail(
      path,
      fromEnv.prop,
      `has the value of the environment variable ${fromEnv.name} and would be sent to the browser. ${PICK_FIELDS} If everybody may read it, put it in a variable whose name starts with PUBLIC_.`,
    );
  }
  return {
    data,
    typed,
    hasVNodes,
    value: (typed ? decodeProps(data, hasVNodes ? ssrClientComps : undefined) : encoded) as Record<string, unknown>,
  };
}

function reviveObj(obj: Record<string, unknown>, comps?: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) if (k !== "__proto__") out[k] = revive(obj[k], comps);
  return out;
}

function revive(v: unknown, comps?: Record<string, unknown>): unknown {
  if (!v || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((i) => revive(i, comps));
  const obj = v as Record<string, unknown>;
  const t = obj[TAG],
    x = obj.v;
  if (t) {
    if (t === "u") return undefined;
    if (t === "D") return x === "NaN" ? new Date(NaN) : new Date(x as string);
    if (t === "M") return new Map((x as [unknown, unknown][]).map(([k, a]) => [revive(k, comps), revive(a, comps)]));
    if (t === "S") return new Set((x as unknown[]).map((i) => revive(i, comps)));
    if (t === "B") return BigInt(x as string);
    if (t === "R") return new RegExp((x as [string, string])[0], (x as [string, string])[1]);
    if (t === "L") return new URL(x as string);
    if (t === "U") return Uint8Array.from(atob(x as string), (c) => c.charCodeAt(0));
    if (t === "N") return x === "Inf" ? Infinity : x === "-Inf" ? -Infinity : x === "-0" ? -0 : NaN;
    if (t === "V") {
      const a = x as [string | number | ClientRef, Record<string, unknown>, string | undefined];
      let tagOrComp: unknown = a[0] || Fragment;
      if (Array.isArray(a[0])) {
        const [key, late] = a[0];
        const Part = comps?.[key] as AnyComponent | undefined;
        tagOrComp = late && Part ? latePart(Part) : Part;
      }
      return jsx(tagOrComp as string, revive(a[1], comps) as Record<string, unknown>, a[2]);
    }
    if (t === "O") return reviveObj(x as Record<string, unknown>, comps);
  }
  return reviveObj(obj, comps);
}

export function collectVNodeRefKeys(v: unknown, out = new Set<string>()): Set<string> {
  if (!v || typeof v !== "object") return out;
  if (Array.isArray(v)) {
    for (const item of v) collectVNodeRefKeys(item, out);
    return out;
  }
  const obj = v as Record<string, unknown>;
  const t = obj[TAG];
  const x = obj.v;
  if (t) {
    if (t === "O" && x && typeof x === "object") {
      for (const val of Object.values(x as Record<string, unknown>)) collectVNodeRefKeys(val, out);
    } else if (t === "M" && Array.isArray(x)) {
      for (const pair of x as [unknown, unknown][]) {
        collectVNodeRefKeys(pair[0], out);
        collectVNodeRefKeys(pair[1], out);
      }
    } else if (t === "S" && Array.isArray(x)) {
      for (const item of x) collectVNodeRefKeys(item, out);
    } else if (t === "V" && Array.isArray(x)) {
      if (Array.isArray(x[0]) && typeof x[0][0] === "string") out.add(x[0][0]);
      collectVNodeRefKeys(x[1], out);
    }
    return out;
  }
  for (const val of Object.values(obj)) collectVNodeRefKeys(val, out);
  return out;
}

export function reviveProps(raw: unknown, comps?: Record<string, unknown>): Record<string, unknown> {
  return revive(raw, comps) as Record<string, unknown>;
}

export function decodeProps(data: string, comps?: Record<string, unknown>): Record<string, unknown> {
  return (data.includes('"$t"') ? revive(JSON.parse(data), comps) : JSON.parse(data)) as Record<string, unknown>;
}

/**
 * `revive` as the browser runs it. With parts, it also makes elements, from the components in `c`, and it leaves the props
 * it gets as they are, because a navigation reads them again.
 */
function decoderText(hasParts: boolean): string {
  const c = hasParts ? ",c" : "";
  const each = hasParts ? "i=>$w(i,c)" : "$w";
  const element = 't=="V"?jsx(Array.isArray(x[0])?x[0][1]?$z(x[0][0]):c[x[0][0]]:x[0]||Fragment,$w(x[1],c),x[2]):';
  return (
    (hasParts
      ? 'const $o=(o,c)=>{const r={};for(const k in o)k!="__proto__"&&(r[k]=$w(o[k],c));return r},$w=(v,c)=>{'
      : "const $o=o=>{for(const k in o)o[k]=$w(o[k]);return o},$w=v=>{") +
    `if(!v||typeof v!="object")return v;if(Array.isArray(v))return v.map(${each});const t=v.$t,x=v.v;if(t)return ` +
    't=="u"?void 0:t=="D"?new Date(x=="NaN"?NaN:x):' +
    `t=="M"?new Map(x.map(([k,a])=>[$w(k${c}),$w(a${c})])):t=="S"?new Set(x.map(${each})):` +
    't=="B"?BigInt(x):t=="R"?new RegExp(x[0],x[1]):t=="L"?new URL(x):' +
    't=="U"?Uint8Array.from(atob(x),b=>b.charCodeAt(0)):t=="N"?x=="Inf"?1/0:x=="-Inf"?-1/0:x=="-0"?-0:NaN:' +
    `${hasParts ? element : ""}$o(x${c});return $o(v${c})}`
  );
}

export const clientPropsDecoder = decoderText(false) + ",$d=s=>s.includes('\"$t\"')?$w(JSON.parse(s)):JSON.parse(s);";
export const clientPropsReviverV = decoderText(true) + ";";

/** Collects the client components in raw props: `m` the ones an island waits for, `l` the ones that may arrive later. */
export const clientVNodeKeyCollector =
  'const $k=(v,c,m,l)=>{if(!v||typeof v!="object")return;if(Array.isArray(v)){for(const i of v)$k(i,c,m,l);return}const t=v.$t,x=v.v;if(t){if(t=="O"){for(const k in x)$k(x[k],c,m,l);return}if(t=="M"){for(const [a,b] of x){$k(a,c,m,l);$k(b,c,m,l)}return}if(t=="S"){for(const i of x)$k(i,c,m,l);return}if(t=="V"){if(Array.isArray(x[0])){const [k,z]=x[0];z?l.add(k):k in c||m.add(k)}$k(x[1],c,m,l)}return}for(const k in v)$k(v[k],c,m,l)};';

/**
 * The browser half of `latePart`. Until its code is there a part throws the pending import; Preact then keeps the
 * server's HTML for it, and the part renders again once the import settles. Needs `$L`, the import for each key.
 * Meanwhile the comment before it collects what the visitor does there (`_bjReplay`), and `$on` repeats that.
 * Preact's short names: options.__e is its error hook, __c a node's component, __n is null once that is unmounted, __z the
 * comment before the server's HTML of a component that waits.
 */
export const clientLateParts = (onError: string) =>
  "const $c={},$p={},$n=k=>$p[k]||=(async()=>{$c[k]=await $L[k]()})(),$q={}," +
  "$z=k=>$q[k]||=class extends Component{render(p){this.__m??=[useId(),0];if($c[k])return jsx($c[k],p);this.$z=1;throw $n(k)}" +
  "componentDidMount(){this.$d()}componentDidUpdate(){this.$d()}$d(){$c[k]&&this.__z&&$on(this.__z)}}," +
  "$x=options.__e;options.__e=(e,v,...a)=>{const c=v.__c;" +
  `if(c?.$z&&e?.then){if(c.__z)c.__z._bjReplay||=[];e.then(()=>{c.__n&&c.forceUpdate()},x=>{${onError}})}else $x(e,v,...a)};`;
