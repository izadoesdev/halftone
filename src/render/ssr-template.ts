import { attr, attrEnum, attrStyle, escapeHtml, rawHtml, type Template } from "../core/jsx-runtime";
import type { CapturedHooks, RenderOutput } from "./ssr-hooks";

function formatTplOp(op: string, value: unknown): string {
  const ch = op.charCodeAt(0);
  if (ch === 58) return attrStyle(value);
  if (ch === 61) return attrEnum(op.slice(1), value);
  return attr(op, value);
}

export function renderTplFull(
  { strings, ops, list }: Template,
  values: unknown,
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
  rawStrings = false,
): RenderOutput {
  if (!values) return strings[0] ?? "";
  const exprs = list ? list(values) : (values as unknown[]);
  // With one value more or less, others would be in the wrong gap.
  if (exprs.length !== strings.length - 1) throw new Error("An element needs one value for each gap");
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
    if (op === 2) {
      text = `${text}${rawHtml(value, hooks.foreign)}${tail}`;
      continue;
    }
    if (typeof op === "string") {
      text = `${text}${formatTplOp(op, value)}${tail}`;
      continue;
    }
    if (value == null || typeof value === "boolean") {
      text += tail;
      continue;
    }
    if (typeof value === "string") {
      text = `${text}${rawStrings ? value : escapeHtml(value)}${tail}`;
      continue;
    }
    if (typeof value === "number" || typeof value === "bigint") {
      text = `${text}${value}${tail}`;
      continue;
    }
    if (multi) path[depth] = i;
    const part = renderChild(value, context, isSvgMode, selectValue, parent, hooks);
    if (typeof part === "string") {
      text = `${text}${part}${tail}`;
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
