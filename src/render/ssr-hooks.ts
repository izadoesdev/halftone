import { Fragment, options, type VNode } from "preact";
import { getTplNode } from "../core/jsx-precompile";
import { forbidden, notFound, unauthorized } from "../index";

export const OPT_DIFF = "__b";
export const OPT_RENDER = "__r";
export const OPT_DIFFED = "diffed";
export const OPT_COMMIT = "__c";
export const OPT_SKIP_EFFECTS = "__s";
export const OPT_ROOT = "__";
export const VNODE_COMPONENT = "__c";
export const VNODE_CHILDREN = "__k";
export const VNODE_PARENT = "__";
export const VNODE_MASK = "__m";
export const COMP_VNODE = "__v";
export const COMP_DIRTY = "__d";
export const COMP_BITS = "__g";
export const COMP_NEXT_STATE = "__s";
export const COMP_CHILD_SUSPEND = "__c";
export const DIRTY_BIT = 1 << 3;

export const EMPTY_OBJ: Record<string, unknown> = {};
export const EMPTY_ARR: unknown[] = [];
const RECOVERABLE_TYPE = Symbol.for("react.recoverable");
export const ASYNC_FN_CTOR = (async () => {}).constructor;

/** Internal sentinel thrown by renderServerSync when a tree hits async work. */
export const ASYNC_BAIL = Symbol("bloodjet.asyncBail");

/** True for HTTP control-flow values that must bypass ErrorBoundary and bubble to route handlers. */
export function isControlFlow(value: unknown): boolean {
  return value === notFound || value === unauthorized || value === forbidden || value instanceof Response;
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export function isSignalObject(value: unknown): value is { peek: () => unknown; value: unknown } {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { peek?: unknown }).peek === "function" &&
    "value" in value
  );
}

export function isRecoverableError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { $$typeof?: unknown }).$$typeof === RECOVERABLE_TYPE;
}

export function describeInvalidObject(value: object): string {
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const keys = Object.keys(value);
    const preview = keys.slice(0, 5).join(", ") + (keys.length > 5 ? ", ..." : "");
    return `object with keys {${preview}}`;
  }
  return Object.prototype.toString.call(value);
}

export function setDirty(component: Record<string, unknown>) {
  if (component[COMP_BITS] !== undefined) {
    component[COMP_BITS] = (component[COMP_BITS] as number) | DIRTY_BIT;
  } else {
    component[COMP_DIRTY] = true;
  }
}

export function unsetDirty(component: Record<string, unknown>) {
  if (component[COMP_BITS] !== undefined) {
    component[COMP_BITS] = (component[COMP_BITS] as number) & ~DIRTY_BIT;
  } else {
    component[COMP_DIRTY] = false;
  }
}

export function isDirty(component: Record<string, unknown>): boolean {
  if (component[COMP_BITS] !== undefined) {
    return ((component[COMP_BITS] as number) & DIRTY_BIT) !== 0;
  }
  return component[COMP_DIRTY] === true;
}

export function markAsDirty(this: Record<string, unknown>) {
  setDirty(this);
}

export type CapturedHooks = {
  beforeDiff?: (vnode: VNode) => void;
  afterDiff?: (vnode: VNode) => void;
  renderHook?: (vnode: VNode) => void;
  unmountHook?: (vnode: VNode) => void;
  rootHook?: (vnode: VNode, parent: unknown) => void;
  commitHook?: (vnode: VNode, queue: unknown[]) => void;
  errorBoundaries: boolean;
  unmounts?: unknown[];
  deferred?: Set<unknown>;
  done: boolean;
  bailOnAsync: boolean;
  path: number[];
};

export function captureHooks(bailOnAsync: boolean): CapturedHooks {
  const opts = options as Record<string, unknown>;
  return {
    beforeDiff: opts[OPT_DIFF] as CapturedHooks["beforeDiff"],
    afterDiff: opts[OPT_DIFFED] as CapturedHooks["afterDiff"],
    renderHook: opts[OPT_RENDER] as CapturedHooks["renderHook"],
    unmountHook: opts.unmount as CapturedHooks["unmountHook"],
    rootHook: opts[OPT_ROOT] as CapturedHooks["rootHook"],
    commitHook: opts[OPT_COMMIT] as CapturedHooks["commitHook"],
    errorBoundaries: opts.errorBoundaries !== false,
    done: false,
    bailOnAsync,
    path: [],
  };
}

function findMaskPrefix(node: Record<string, unknown> | undefined): string {
  let current = node;
  while (current) {
    const owner = (current[VNODE_COMPONENT] || current) as Record<string, unknown>;
    const mask = owner[VNODE_MASK] as [string, number] | undefined;
    if (mask) return mask[0];
    current = current[VNODE_PARENT] as Record<string, unknown> | undefined;
  }
  return "P0";
}

export function createAsyncScope(parent: Record<string, unknown>, hooks: CapturedHooks): Record<string, unknown> {
  const base = findMaskPrefix(parent);
  const suffix = hooks.path.length > 0 ? hooks.path.join("_") : "";
  return { [VNODE_PARENT]: parent, [VNODE_MASK]: [base + "a" + suffix, 0, true] };
}

export function withSkipEffects<T>(fn: () => T): T {
  const opts = options as Record<string, unknown>;
  const prev = opts[OPT_SKIP_EFFECTS];
  opts[OPT_SKIP_EFFECTS] = true;
  try {
    return fn();
  } finally {
    opts[OPT_SKIP_EFFECTS] = prev;
  }
}

export function deferUnmount(vnode: VNode, component: Record<string, unknown> | undefined, hooks: CapturedHooks) {
  if (!hooks.unmountHook) return;
  if (component && typeof component.render === "function") {
    const deferred = (hooks.deferred ??= new Set());
    if (deferred.has(component)) return;
    deferred.add(component);
  }
  (hooks.unmounts ??= []).push(vnode, component);
}

export function flushUnmounts(hooks: CapturedHooks): { error: unknown } | undefined {
  hooks.done = true;
  const list = hooks.unmounts;
  if (!list || !hooks.unmountHook) return undefined;
  hooks.unmounts = hooks.deferred = undefined;
  let failure: { error: unknown } | undefined;
  withSkipEffects(() => {
    for (let i = 0; i < list.length; i += 2) {
      const vnode = list[i] as Record<string, unknown>;
      const component = list[i + 1];
      const prevComp = vnode[VNODE_COMPONENT];
      vnode[VNODE_COMPONENT] = component;
      try {
        hooks.unmountHook!(vnode as unknown as VNode);
      } catch (error) {
        if (!failure) failure = { error };
      } finally {
        vnode[VNODE_COMPONENT] = prevComp;
      }
    }
  });
  return failure;
}

export type RenderOutput = string | Promise<string> | RenderOutput[];

export function resolveRenderOutput(result: RenderOutput): Promise<string> {
  return Promise.resolve(result).then((value) =>
    Array.isArray(value) ? Promise.all(value.map(resolveRenderOutput)).then((parts) => parts.join("")) : value,
  );
}

export function wrapSuspenseMarkers(result: RenderOutput, clientOnly = false): RenderOutput {
  const start = clientOnly ? "<!--$s!-->" : "<!--$s-->";
  const end = "<!--/$s-->";
  if (Array.isArray(result)) {
    result.unshift(start);
    result.push(end);
    return result;
  }
  if (typeof result !== "string") {
    return result.then((value) => wrapSuspenseMarkers(value, clientOnly) as string);
  }
  return start + result + end;
}

export function flattenTopLevelFragment(rendered: unknown): unknown {
  if (
    rendered != null &&
    typeof rendered === "object" &&
    !getTplNode(rendered) &&
    (rendered as VNode).type === Fragment &&
    (rendered as VNode).key == null &&
    ((rendered as VNode).props as Record<string, unknown>)?.tpl == null &&
    !("UNSTABLE_comment" in ((rendered as VNode).props as Record<string, unknown>))
  ) {
    return ((rendered as VNode).props as Record<string, unknown>).children;
  }
  return rendered;
}

export function renderClassComponent(
  vnode: Record<string, unknown>,
  cctx: unknown,
  hooks: CapturedHooks,
  globalContext: Record<string, unknown>,
): unknown {
  const CompClass = vnode.type as (new (
    props: unknown,
    ctx: unknown,
  ) => Record<string, unknown>) & {
    getDerivedStateFromProps?: (props: unknown, state: unknown) => Record<string, unknown> | null;
  };
  let isMounting = true;
  let component: Record<string, unknown>;
  if (vnode[VNODE_COMPONENT]) {
    isMounting = false;
    component = vnode[VNODE_COMPONENT] as Record<string, unknown>;
    component.state = component[COMP_NEXT_STATE];
  } else {
    component = new CompClass(vnode.props, cctx);
  }
  vnode[VNODE_COMPONENT] = component;
  component[COMP_VNODE] = vnode;
  component.props = vnode.props;
  component.context = cctx;
  component.__n = globalContext;
  setDirty(component);
  if (component.state == null) component.state = EMPTY_OBJ;
  if (component[COMP_NEXT_STATE] == null) component[COMP_NEXT_STATE] = component.state;

  if (CompClass.getDerivedStateFromProps) {
    const derived = CompClass.getDerivedStateFromProps(component.props, component.state);
    component.state = Object.assign({}, component.state, derived);
  } else if (isMounting && typeof component.componentWillMount === "function") {
    component.componentWillMount();
    if (component[COMP_NEXT_STATE] !== component.state) component.state = component[COMP_NEXT_STATE];
  } else if (!isMounting && typeof component.componentWillUpdate === "function") {
    component.componentWillUpdate();
  }
  if (hooks.renderHook) hooks.renderHook(vnode as unknown as VNode);
  return (component.render as (p: unknown, s: unknown, c: unknown) => unknown)(component.props, component.state, cctx);
}
