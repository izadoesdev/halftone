import { attr, attrEnum, attrStyle, escapeHtml, type TplOp, unwrapSignal } from "../core/jsx-runtime";
import type { CapturedHooks, RenderOutput } from "./ssr-hooks";

const FUSED_TPL = new WeakMap<readonly string[], { ops: readonly TplOp[]; chunks: readonly string[] | null }>();

export function renderLegacyTpl(
  tplStrings: readonly string[],
  tplExprs: unknown[] | undefined,
  context: Record<string, unknown>,
  isSvgMode: boolean,
  selectValue: unknown,
  vnode: Record<string, unknown>,
  hooks: CapturedHooks,
  renderChild: (
    node: unknown,
    context: Record<string, unknown>,
    isSvgMode: boolean,
    selectValue: unknown,
    parent: Record<string, unknown>,
    hooks: CapturedHooks,
  ) => RenderOutput,
): RenderOutput {
  let text = "";
  let mixed: RenderOutput[] | undefined;
  const multi = !hooks.bailOnAsync && tplExprs !== undefined && tplExprs.length > 1;
  const path = hooks.path;
  const depth = path.length;
  if (multi) path.push(0);
  for (let i = 0; i < tplStrings.length; i++) {
    text += tplStrings[i];
    if (!tplExprs || i >= tplExprs.length) continue;
    const value = tplExprs[i];
    if (value == null) continue;
    if (typeof value === "string") {
      text += value;
    } else {
      if (multi) path[depth] = i;
      const part = renderChild(value, context, isSvgMode, selectValue, vnode, hooks);
      if (typeof part === "string") {
        text += part;
      } else {
        if (!mixed) mixed = [];
        if (text) {
          mixed.push(text);
          text = "";
        }
        if (Array.isArray(part)) mixed.push(...part);
        else mixed.push(part);
      }
    }
  }
  if (multi) path.length = depth;
  if (mixed) {
    if (text) mixed.push(text);
    return mixed;
  }
  return text;
}

function formatTplOp(op: string, value: unknown): string {
  const ch = op.charCodeAt(0);
  if (ch === 58) return attrStyle(value);
  if (ch === 61) return attrEnum(op.slice(1), value);
  return attr(op, value);
}

export function renderTplFull(
  strings: readonly string[],
  exprs: unknown[] | undefined,
  ops: readonly TplOp[] | undefined,
  context: Record<string, unknown>,
  isSvgMode: boolean,
  selectValue: unknown,
  parent: Record<string, unknown>,
  hooks: CapturedHooks,
  renderChild: (
    node: unknown,
    context: Record<string, unknown>,
    isSvgMode: boolean,
    selectValue: unknown,
    parent: Record<string, unknown>,
    hooks: CapturedHooks,
  ) => RenderOutput,
): RenderOutput {
  if (!exprs) return strings[0] ?? "";
  let text = strings[0] ?? "";
  let mixed: RenderOutput[] | undefined;
  const elen = exprs.length;
  const multi = !hooks.bailOnAsync && elen > 1;
  const path = hooks.path;
  const depth = path.length;
  if (multi) path.push(0);
  for (let i = 0; i < elen; i++) {
    const op = ops ? ops[i] : 0;
    const tail = strings[i + 1] ?? "";
    if (op === 1) {
      text += tail;
      continue;
    }
    const value = exprs[i];
    if (op === 3) {
      const u = value !== null && typeof value === "object" ? unwrapSignal(value) : value;
      text += (u ?? "") + tail;
      continue;
    }
    if (op === 2) {
      const u =
        value !== null && typeof value === "object" ? (unwrapSignal(value) as { __html?: unknown } | null) : null;
      text += (u?.__html ?? "") + tail;
      continue;
    }
    if (typeof op === "string") {
      text += formatTplOp(op, value) + tail;
      continue;
    }
    if (value == null || typeof value === "boolean") {
      text += tail;
      continue;
    }
    if (typeof value === "string") {
      text += escapeHtml(value) + tail;
      continue;
    }
    if (typeof value === "number" || typeof value === "bigint") {
      text += value + tail;
      continue;
    }
    if (multi) path[depth] = i;
    const part = renderChild(value, context, isSvgMode, selectValue, parent, hooks);
    if (typeof part === "string") {
      text += part + tail;
    } else {
      if (!mixed) mixed = [];
      if (text) {
        mixed.push(text);
        text = "";
      }
      if (Array.isArray(part)) mixed.push(...part);
      else mixed.push(part);
      if (tail) text = tail;
    }
  }
  if (multi) path.length = depth;
  if (mixed) {
    if (text) mixed.push(text);
    return mixed;
  }
  return text;
}

function getFusedChunks(strings: readonly string[], ops: readonly TplOp[]): readonly string[] | null {
  const hit = FUSED_TPL.get(strings);
  if (hit !== undefined) return hit.ops === ops ? hit.chunks : null;
  const elen = ops.length;
  for (let i = 0; i < elen; i++) {
    const op = ops[i];
    if (typeof op === "string" && op.charCodeAt(0) === 58) {
      FUSED_TPL.set(strings, { ops, chunks: null });
      return null;
    }
  }
  const chunks = new Array<string>(elen + 1);
  for (let i = 0; i <= elen; i++) {
    const prev = i > 0 ? ops[i - 1] : 0;
    const next = i < elen ? ops[i] : 0;
    chunks[i] =
      (typeof prev === "string" ? '"' : "") +
      strings[i] +
      (typeof next === "string" ? " " + (next.charCodeAt(0) === 61 ? next.slice(1) : next) + '="' : "");
  }
  FUSED_TPL.set(strings, { ops, chunks });
  return chunks;
}

function fastPrim(v: unknown): string | null {
  if (v == null || typeof v === "boolean") return "";
  if (typeof v === "string") return escapeHtml(v);
  if (typeof v === "number" || typeof v === "bigint") return "" + v;
  return null;
}

function fastSlot(op: TplOp, v: unknown): string | null {
  if (op === 0) return fastPrim(v);
  if (op === 1) return "";
  if (op === 3) return typeof v === "string" ? v : v == null ? "" : null;
  if (op === 2) {
    if (v == null) return "";
    if (typeof v === "object") {
      const u = unwrapSignal(v) as { __html?: unknown } | null;
      return typeof u?.__html === "string" ? u.__html : u?.__html == null ? "" : null;
    }
    return "";
  }
  if (typeof v === "string") return v.length > 0 ? escapeHtml(v) : null;
  if (typeof v === "number" || typeof v === "bigint") return "" + v;
  return null;
}

export function renderTplPrim(strings: readonly string[], exprs?: unknown[], ops?: readonly TplOp[]): string | null {
  if (!exprs) return strings[0] ?? "";
  const elen = exprs.length;
  if (elen > 6 || strings.length !== elen + 1) return null;
  const tail = exprs[elen - 1];
  if (tail !== null && typeof tail === "object" && (!ops || (ops[elen - 1] !== 1 && ops[elen - 1] !== 2))) return null;
  if (!ops) {
    const p0 = fastPrim(exprs[0]);
    if (p0 === null) return null;
    if (elen === 1) return strings[0] + p0 + strings[1];
    const p1 = fastPrim(exprs[1]);
    if (p1 === null) return null;
    if (elen === 2) return strings[0] + p0 + strings[1] + p1 + strings[2];
    const p2 = fastPrim(exprs[2]);
    if (p2 === null) return null;
    if (elen === 3) return strings[0] + p0 + strings[1] + p1 + strings[2] + p2 + strings[3];
    const p3 = fastPrim(exprs[3]);
    if (p3 === null) return null;
    if (elen === 4) return strings[0] + p0 + strings[1] + p1 + strings[2] + p2 + strings[3] + p3 + strings[4];
    const p4 = fastPrim(exprs[4]);
    if (p4 === null) return null;
    if (elen === 5)
      return strings[0] + p0 + strings[1] + p1 + strings[2] + p2 + strings[3] + p3 + strings[4] + p4 + strings[5];
    const p5 = fastPrim(exprs[5]);
    if (p5 === null) return null;
    return (
      strings[0] +
      p0 +
      strings[1] +
      p1 +
      strings[2] +
      p2 +
      strings[3] +
      p3 +
      strings[4] +
      p4 +
      strings[5] +
      p5 +
      strings[6]
    );
  }
  const c = getFusedChunks(strings, ops);
  if (c === null) return null;
  const p0 = fastSlot(ops[0], exprs[0]);
  if (p0 === null) return null;
  if (elen === 1) return c[0] + p0 + c[1];
  const p1 = fastSlot(ops[1], exprs[1]);
  if (p1 === null) return null;
  if (elen === 2) return c[0] + p0 + c[1] + p1 + c[2];
  const p2 = fastSlot(ops[2], exprs[2]);
  if (p2 === null) return null;
  if (elen === 3) return c[0] + p0 + c[1] + p1 + c[2] + p2 + c[3];
  const p3 = fastSlot(ops[3], exprs[3]);
  if (p3 === null) return null;
  if (elen === 4) return c[0] + p0 + c[1] + p1 + c[2] + p2 + c[3] + p3 + c[4];
  const p4 = fastSlot(ops[4], exprs[4]);
  if (p4 === null) return null;
  if (elen === 5) return c[0] + p0 + c[1] + p1 + c[2] + p2 + c[3] + p3 + c[4] + p4 + c[5];
  const p5 = fastSlot(ops[5], exprs[5]);
  if (p5 === null) return null;
  return c[0] + p0 + c[1] + p1 + c[2] + p2 + c[3] + p3 + c[4] + p4 + c[5] + p5 + c[6];
}
