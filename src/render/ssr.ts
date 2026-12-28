import { ISLAND_OUTSIDE_PAGE_ERROR } from "../core/internal";
import { Fragment, h, isValidElement, options, type VNode } from "preact";
import { forbidden, notFound, unauthorized } from "../index";
import {
  attr,
  attrEnum,
  attrStyle,
  ENUM_ATTRS,
  escapeHtml,
  getTplNode,
  HTML_LOWER,
  INVALID_NAME,
  styleObjToCss,
  SVG_CAMEL,
  type TplOp,
  unwrapSignal,
  VOID_TAGS,
  XML_NS,
} from "../core/jsx-precompile";

// Preact 11 internal option and VNode/Component property names (verified against preact@11.3.0).
const OPT_DIFF = "__b";
const OPT_RENDER = "__r";
const OPT_DIFFED = "diffed";
const OPT_COMMIT = "__c";
const OPT_SKIP_EFFECTS = "__s";
const OPT_ROOT = "__";
const VNODE_COMPONENT = "__c";
const VNODE_CHILDREN = "__k";
const VNODE_PARENT = "__";
const VNODE_MASK = "__m";
const COMP_VNODE = "__v";
const COMP_DIRTY = "__d";
const COMP_BITS = "__g";
const COMP_NEXT_STATE = "__s";
const COMP_CHILD_SUSPEND = "__c";
const DIRTY_BIT = 1 << 3;

const EMPTY_OBJ: Record<string, unknown> = {};
const EMPTY_ARR: unknown[] = [];
const RECOVERABLE_TYPE = Symbol.for("react.recoverable");
const ASYNC_FN_CTOR = (async () => {}).constructor;
const FUSED_TPL = new WeakMap<readonly string[], { ops: readonly TplOp[]; chunks: readonly string[] | null }>();

/** Internal sentinel thrown by renderServerSync when a tree hits async work. */
export const ASYNC_BAIL = Symbol("bloodjet.asyncBail");

/** True for HTTP control-flow values that must bypass ErrorBoundary and bubble to route handlers. */
export function isControlFlow(value: unknown): boolean {
  return value === notFound || value === unauthorized || value === forbidden || value instanceof Response;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function isSignalObject(value: unknown): value is { peek: () => unknown; value: unknown } {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { peek?: unknown }).peek === "function" &&
    "value" in value
  );
}

function isRecoverableError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { $$typeof?: unknown }).$$typeof === RECOVERABLE_TYPE;
}

function describeInvalidObject(value: object): string {
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const keys = Object.keys(value);
    const preview = keys.slice(0, 5).join(", ") + (keys.length > 5 ? ", ..." : "");
    return `object with keys {${preview}}`;
  }
  return Object.prototype.toString.call(value);
}

function setDirty(component: Record<string, unknown>) {
  if (component[COMP_BITS] !== undefined) {
    component[COMP_BITS] = (component[COMP_BITS] as number) | DIRTY_BIT;
  } else {
    component[COMP_DIRTY] = true;
  }
}

function unsetDirty(component: Record<string, unknown>) {
  if (component[COMP_BITS] !== undefined) {
    component[COMP_BITS] = (component[COMP_BITS] as number) & ~DIRTY_BIT;
  } else {
    component[COMP_DIRTY] = false;
  }
}

function isDirty(component: Record<string, unknown>): boolean {
  if (component[COMP_BITS] !== undefined) {
    return ((component[COMP_BITS] as number) & DIRTY_BIT) !== 0;
  }
  return component[COMP_DIRTY] === true;
}

function markAsDirty(this: Record<string, unknown>) {
  setDirty(this);
}

type CapturedHooks = {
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

function captureHooks(bailOnAsync: boolean): CapturedHooks {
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

function createAsyncScope(parent: Record<string, unknown>, hooks: CapturedHooks): Record<string, unknown> {
  const base = findMaskPrefix(parent);
  const suffix = hooks.path.length > 0 ? hooks.path.join("_") : "";
  return { [VNODE_PARENT]: parent, [VNODE_MASK]: [base + "a" + suffix, 0, true] };
}

function withSkipEffects<T>(fn: () => T): T {
  const opts = options as Record<string, unknown>;
  const prev = opts[OPT_SKIP_EFFECTS];
  opts[OPT_SKIP_EFFECTS] = true;
  try {
    return fn();
  } finally {
    opts[OPT_SKIP_EFFECTS] = prev;
  }
}

function deferUnmount(vnode: VNode, component: Record<string, unknown> | undefined, hooks: CapturedHooks) {
  if (!hooks.unmountHook) return;
  if (component && typeof component.render === "function") {
    const deferred = (hooks.deferred ??= new Set());
    if (deferred.has(component)) return;
    deferred.add(component);
  }
  (hooks.unmounts ??= []).push(vnode, component);
}

function flushUnmounts(hooks: CapturedHooks): { error: unknown } | undefined {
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

type RenderOutput = string | Promise<string> | RenderOutput[];

function resolveRenderOutput(result: RenderOutput): Promise<string> {
  return Promise.resolve(result).then((value) =>
    Array.isArray(value) ? Promise.all(value.map(resolveRenderOutput)).then((parts) => parts.join("")) : value,
  );
}

function wrapSuspenseMarkers(result: RenderOutput, clientOnly = false): RenderOutput {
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

function flattenTopLevelFragment(rendered: unknown): unknown {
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

function renderClassComponent(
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

function renderElement(
  vnode: Record<string, unknown>,
  tag: string,
  props: Record<string, unknown>,
  context: Record<string, unknown>,
  isSvgMode: boolean,
  selectValue: unknown,
  hooks: CapturedHooks,
): RenderOutput {
  let openTag = "<" + tag;
  let rawHtml = "";
  let children: unknown;

  for (const rawName in props) {
    let val = props[rawName];
    if (val !== null && typeof val === "object") val = unwrapSignal(val);
    if (rawName === "children") {
      children = val;
      continue;
    }
    if (rawName === "dangerouslySetInnerHTML") {
      rawHtml = (val as { __html?: string } | null)?.__html ?? "";
      continue;
    }
    if (typeof val === "function" && rawName !== "class" && rawName !== "className") continue;

    let name = rawName;
    switch (name) {
      case "key":
      case "ref":
      case "__self":
      case "__source":
        continue;
      case "htmlFor":
        if ("for" in props) continue;
        name = "for";
        break;
      case "className":
        if ("class" in props) continue;
        name = "class";
        break;
      case "defaultChecked":
        name = "checked";
        break;
      case "defaultSelected":
        name = "selected";
        break;
      case "defaultValue":
      case "value":
        name = "value";
        if (tag === "textarea") {
          children = val;
          continue;
        }
        if (tag === "select") {
          selectValue = val;
          continue;
        }
        if (tag === "option" && selectValue == val && !("selected" in props)) {
          openTag += " selected";
        }
        break;
      case "style":
        if (val != null && typeof val === "object") {
          val = styleObjToCss(val as Record<string, unknown>);
        }
        break;
      case "acceptCharset":
        name = "accept-charset";
        break;
      case "httpEquiv":
        name = "http-equiv";
        break;
      default: {
        if (INVALID_NAME.test(name) || (name[0] === "o" && name[1] === "n")) continue;
        if (XML_NS.test(name)) {
          name = name.replace(XML_NS, "$1:$2").toLowerCase();
        } else if ((name[4] === "-" || ENUM_ATTRS.has(name)) && val != null) {
          val = "" + val;
        } else if (isSvgMode) {
          if (SVG_CAMEL.test(name)) {
            name = name === "panose1" ? "panose-1" : name.replace(/([A-Z])/g, "-$1").toLowerCase();
          }
        } else if (HTML_LOWER.test(name)) {
          name = name.toLowerCase();
        }
      }
    }

    if (val != null && val !== false) {
      if (val === true || val === "") {
        openTag += " " + name;
      } else {
        openTag += " " + name + '="' + escapeHtml("" + val) + '"';
      }
    }
  }

  if (INVALID_NAME.test(tag)) {
    throw new Error(`${tag} is not a valid HTML tag name in ${openTag}>`);
  }

  let body: RenderOutput = rawHtml;
  if (!rawHtml) {
    if (typeof children === "string") {
      body = escapeHtml(children);
    } else if (children != null && children !== false && children !== true) {
      const childSvg = tag === "svg" || (tag !== "foreignObject" && isSvgMode);
      body = renderNode(children, context, childSvg, selectValue, vnode, hooks);
    }
  }

  if (hooks.afterDiff) hooks.afterDiff(vnode as unknown as VNode);
  if (hooks.unmountHook) hooks.unmountHook(vnode as unknown as VNode);

  if (body === "" && VOID_TAGS.has(tag)) return openTag + "/>";
  const startTag = openTag + ">";
  const endTag = "</" + tag + ">";
  if (typeof body === "string") return startTag + body + endTag;
  if (Array.isArray(body)) return [startTag, ...body, endTag];
  return [startTag, body, endTag];
}

function renderList(
  items: unknown[],
  context: Record<string, unknown>,
  isSvgMode: boolean,
  selectValue: unknown,
  parent: Record<string, unknown>,
  hooks: CapturedHooks,
): RenderOutput {
  let text = "";
  let mixed: RenderOutput[] | undefined;
  parent[VNODE_CHILDREN] = items;
  const multi = !hooks.bailOnAsync && items.length > 1;
  const path = hooks.path;
  const depth = path.length;
  if (multi) path.push(0);

  const noBeforeDiff = !hooks.beforeDiff;
  for (let i = 0; i < items.length; i++) {
    const child = items[i];
    if (child == null || typeof child === "boolean") continue;
    let part: RenderOutput;
    const tp = noBeforeDiff ? getTplNode(child) : null;
    if (tp) {
      const fast = renderTplPrim(tp._s!, tp._e, tp._o);
      if (fast !== null) {
        text += fast;
        continue;
      }
      if (multi) path[depth] = i;
      const tv = tp as unknown as Record<string, unknown>;
      tv[VNODE_PARENT] = parent;
      part = renderTplFull(tp._s!, tp._e, tp._o, context, isSvgMode, selectValue, tv, hooks);
    } else {
      if (multi) path[depth] = i;
      part = renderNode(child, context, isSvgMode, selectValue, parent, hooks);
    }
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
  if (multi) path.length = depth;

  if (mixed) {
    if (text) mixed.push(text);
    return mixed;
  }
  return text;
}

function renderNode(
  node: unknown,
  context: Record<string, unknown>,
  isSvgMode: boolean,
  selectValue: unknown,
  parent: Record<string, unknown>,
  hooks: CapturedHooks,
): RenderOutput {
  if (node == null || node === true || node === false || node === "") return "";

  const kind = typeof node;
  if (kind === "string") return escapeHtml(node as string);
  if (kind === "number" || kind === "bigint") return "" + node;
  if (kind === "function") {
    const fnName = (node as { name?: string }).name || "anonymous";
    throw new TypeError(`Functions are not valid JSX children (got function "${fnName}"). Did you mean <${fnName} />?`);
  }
  if (kind === "symbol") {
    throw new TypeError(`Symbols are not valid JSX children (got ${String(node)}).`);
  }

  if (Array.isArray(node)) {
    return renderList(node, context, isSvgMode, selectValue, parent, hooks);
  }

  if (!isValidElement(node)) {
    if (isSignalObject(node)) {
      return renderNode(node.value, context, isSvgMode, selectValue, parent, hooks);
    }
    if (isPromiseLike(node)) {
      if (hooks.bailOnAsync) throw ASYNC_BAIL;
      const asyncScope = createAsyncScope(parent, hooks);
      return Promise.resolve(node).then((resolved) => {
        if (hooks.done) return "";
        hooks.path.length = 0;
        const next = withSkipEffects(() => renderNode(resolved, context, isSvgMode, selectValue, asyncScope, hooks));
        return typeof next === "string" ? next : resolveRenderOutput(next);
      });
    }
    if (typeof (node as Iterable<unknown>)[Symbol.iterator] === "function") {
      return renderList([...(node as Iterable<unknown>)], context, isSvgMode, selectValue, parent, hooks);
    }
    const found = describeInvalidObject(node as object);
    throw new TypeError(
      `Objects are not valid JSX children (found ${found}). Render a string, number, or JSX element instead.`,
    );
  }

  const vnode = node as unknown as Record<string, unknown>;
  vnode[VNODE_PARENT] = parent;
  if (hooks.beforeDiff) hooks.beforeDiff(vnode as unknown as VNode);

  const tplNode = getTplNode(vnode);
  if (tplNode) {
    const fast = renderTplPrim(tplNode._s!, tplNode._e, tplNode._o);
    return fast !== null
      ? fast
      : renderTplFull(tplNode._s!, tplNode._e, tplNode._o, context, isSvgMode, selectValue, vnode, hooks);
  }

  const type = vnode.type;
  const props = vnode.props as Record<string, unknown>;

  if (typeof type !== "function") {
    return renderElement(vnode, type as string, props, context, isSvgMode, selectValue, hooks);
  }

  if (type === Fragment) {
    if ("tpl" in props) {
      const tplStrings = props.tpl as readonly string[];
      const tplExprs = props.exprs as unknown[] | undefined;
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
          const part = renderNode(value, context, isSvgMode, selectValue, vnode, hooks);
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
    if ("UNSTABLE_comment" in props) {
      return "<!--" + escapeHtml(String(props.UNSTABLE_comment)) + "-->";
    }
    const savedDepth = hooks.path.length;
    try {
      return renderNode(props.children, context, isSvgMode, selectValue, vnode, hooks);
    } catch (error) {
      hooks.path.length = savedDepth;
      if (!isPromiseLike(error)) throw error;
      if (hooks.bailOnAsync) throw ASYNC_BAIL;
      return retrySuspended(
        error,
        vnode,
        Fragment,
        props,
        context,
        isSvgMode,
        selectValue,
        parent,
        hooks,
        props.children,
      );
    }
  }

  return renderComponent(vnode, type as Function, props, context, isSvgMode, selectValue, parent, hooks);
}

function renderComponent(
  vnode: Record<string, unknown>,
  type: Function & {
    contextType?: { __c: string; __: unknown };
    getDerivedStateFromError?: (error: unknown) => Record<string, unknown>;
  },
  props: Record<string, unknown>,
  context: Record<string, unknown>,
  isSvgMode: boolean,
  selectValue: unknown,
  parent: Record<string, unknown>,
  hooks: CapturedHooks,
): RenderOutput {
  if (hooks.bailOnAsync && type.constructor === ASYNC_FN_CTOR) {
    throw ASYNC_BAIL;
  }

  let cctx: unknown = context;
  if (type.contextType != null) {
    const provider = context[type.contextType.__c] as { props?: { value: unknown } } | undefined;
    cctx = provider ? provider.props?.value : type.contextType.__;
  }

  const isClass = Boolean(type.prototype && typeof type.prototype.render === "function");
  let component: Record<string, unknown>;
  let rendered: unknown;

  if (isClass) {
    rendered = renderClassComponent(vnode, cctx, hooks, context);
    component = vnode[VNODE_COMPONENT] as Record<string, unknown>;
  } else {
    component = {
      [COMP_VNODE]: vnode,
      context: cctx,
      __n: context,
      props,
      setState: markAsDirty,
      forceUpdate: markAsDirty,
      [COMP_DIRTY]: true,
    };
    vnode[VNODE_COMPONENT] = component;

    let count = 0;
    while (component[COMP_DIRTY] === true && count++ < 25) {
      component[COMP_DIRTY] = false;
      if (hooks.renderHook) hooks.renderHook(vnode as unknown as VNode);
      try {
        rendered = type.call(component, props, cctx);
      } catch (error) {
        if (isPromiseLike(error)) {
          if (hooks.bailOnAsync) throw ASYNC_BAIL;
          vnode._suspended = true;
        }
        if (hooks.unmountHook) deferUnmount(vnode as unknown as VNode, component, hooks);
        throw error;
      }
      if (!component[COMP_DIRTY] || isPromiseLike(rendered)) break;
    }
    component[COMP_DIRTY] = true;

    if (component.getChildContext === undefined && !component[COMP_CHILD_SUSPEND] && !hooks.beforeDiff) {
      const tp = getTplNode(rendered);
      if (tp) {
        const fast = renderTplPrim(tp._s!, tp._e, tp._o);
        if (fast !== null) {
          if (hooks.afterDiff) hooks.afterDiff(vnode as unknown as VNode);
          if (hooks.unmountHook) hooks.unmountHook(vnode as unknown as VNode);
          return vnode._suspended ? wrapSuspenseMarkers(fast) : fast;
        }
      }
    }
  }

  if (typeof component.getChildContext === "function") {
    context = Object.assign({}, context, component.getChildContext());
  }

  // Handle async function components and functions returning a Promise.
  if (!getTplNode(rendered) && isPromiseLike(rendered)) {
    if (hooks.bailOnAsync) throw ASYNC_BAIL;
    const asyncScope = createAsyncScope(parent, hooks);
    if (hooks.afterDiff) hooks.afterDiff(vnode as unknown as VNode);
    if (hooks.unmountHook) deferUnmount(vnode as unknown as VNode, component, hooks);
    return Promise.resolve(rendered).then((resolved) => {
      if (hooks.done) return "";
      hooks.path.length = 0;
      const next = withSkipEffects(() =>
        renderNode(flattenTopLevelFragment(resolved), context, isSvgMode, selectValue, asyncScope, hooks),
      );
      return typeof next === "string" ? next : resolveRenderOutput(next);
    });
  }

  // Class ErrorBoundary: catches BOTH sync throws and async rejections (never HTTP control flow).
  if (isClass && hooks.errorBoundaries && (type.getDerivedStateFromError || component.componentDidCatch)) {
    const childTree = flattenTopLevelFragment(rendered);
    const recoverBoundary = (error: unknown, fallbackParent: Record<string, unknown>): RenderOutput => {
      if (
        error === ASYNC_BAIL ||
        isControlFlow(error) ||
        isRecoverableError(error) ||
        (hooks.bailOnAsync &&
          error instanceof Error &&
          (error.message === "Use Defer inside a page and outside islands" ||
            error.message === "Use Personal inside a page and outside islands" ||
            error.message === ISLAND_OUTSIDE_PAGE_ERROR))
      ) {
        throw error;
      }
      if (type.getDerivedStateFromError) {
        component[COMP_NEXT_STATE] = type.getDerivedStateFromError(error);
      }
      if (typeof component.componentDidCatch === "function") {
        component.componentDidCatch(error, EMPTY_OBJ);
      }
      if (!isDirty(component)) return "";
      const fallbackTree = withSkipEffects(() => {
        const nextRendered = renderClassComponent(vnode, cctx, hooks, context);
        const nextComp = vnode[VNODE_COMPONENT] as Record<string, unknown>;
        const nextCtx =
          typeof nextComp.getChildContext === "function"
            ? Object.assign({}, context, nextComp.getChildContext())
            : context;
        const nextTree = flattenTopLevelFragment(nextRendered);
        return renderNode(nextTree, nextCtx, isSvgMode, selectValue, fallbackParent, hooks);
      });
      return fallbackTree;
    };

    const savedDepth = hooks.path.length;
    let result: RenderOutput = "";
    try {
      result = renderNode(childTree, context, isSvgMode, selectValue, vnode, hooks);
      if (typeof result !== "string") {
        const asyncFallbackScope = createAsyncScope(vnode, hooks);
        result = resolveRenderOutput(result).catch((error) => {
          hooks.path.length = 0;
          const recovered = recoverBoundary(error, asyncFallbackScope);
          return typeof recovered === "string" ? recovered : resolveRenderOutput(recovered);
        });
      }
      return result;
    } catch (error) {
      hooks.path.length = savedDepth;
      return recoverBoundary(error, vnode);
    } finally {
      if (hooks.afterDiff) hooks.afterDiff(vnode as unknown as VNode);
      if (hooks.unmountHook) {
        if (typeof result !== "string") deferUnmount(vnode as unknown as VNode, component, hooks);
        else hooks.unmountHook(vnode as unknown as VNode);
      }
    }
  }

  const childTree = flattenTopLevelFragment(rendered);
  const recoverSuspense: false | ((error: unknown) => RenderOutput) = component[COMP_CHILD_SUSPEND]
    ? (error: unknown): RenderOutput => {
        if (!isRecoverableError(error)) throw error;
        const fallback = withSkipEffects(() =>
          hooks.done ? "" : renderNode(props.fallback, context, isSvgMode, selectValue, vnode, hooks),
        );
        return wrapSuspenseMarkers(typeof fallback === "string" ? fallback : resolveRenderOutput(fallback), true);
      }
    : false;

  const savedDepth = hooks.path.length;
  let unmounted = false;
  try {
    const out = renderNode(childTree, context, isSvgMode, selectValue, vnode, hooks);
    if (hooks.afterDiff) hooks.afterDiff(vnode as unknown as VNode);
    if (hooks.unmountHook) {
      unmounted = true;
      if (typeof out !== "string" || isClass) {
        deferUnmount(vnode as unknown as VNode, component, hooks);
      } else {
        hooks.unmountHook(vnode as unknown as VNode);
      }
    }
    if (recoverSuspense && typeof out !== "string") {
      return resolveRenderOutput(out).catch((err) => {
        const recovered = recoverSuspense(err);
        return typeof recovered === "string" ? recovered : resolveRenderOutput(recovered);
      });
    }
    return vnode._suspended ? wrapSuspenseMarkers(out) : out;
  } catch (error) {
    hooks.path.length = savedDepth;
    if (hooks.unmountHook && !unmounted) deferUnmount(vnode as unknown as VNode, component, hooks);
    if (isRecoverableError(error)) {
      if (!recoverSuspense) throw error;
      return recoverSuspense(error);
    }
    if (!isPromiseLike(error)) throw error;
    if (hooks.bailOnAsync) throw ASYNC_BAIL;
    return retrySuspended(
      error,
      vnode,
      type,
      props,
      context,
      isSvgMode,
      selectValue,
      parent,
      hooks,
      childTree,
      recoverSuspense,
    );
  }
}

function retrySuspended(
  promise: PromiseLike<unknown>,
  vnode: Record<string, unknown>,
  type: Function,
  props: Record<string, unknown>,
  context: Record<string, unknown>,
  isSvgMode: boolean,
  selectValue: unknown,
  parent: Record<string, unknown>,
  hooks: CapturedHooks,
  childTree?: unknown,
  recoverSuspense?: false | ((error: unknown) => RenderOutput),
): Promise<string> {
  const owner = (type === Fragment ? parent[VNODE_COMPONENT] : undefined) as Record<string, unknown> | undefined;
  const mask = owner?.[VNODE_MASK] as [string, number] | undefined;

  const attempt = (): string | Promise<string> => {
    if (hooks.done) return "";
    hooks.path.length = 0;
    if (mask) mask[1] = 0;
    try {
      const next = withSkipEffects(() =>
        childTree !== undefined
          ? renderNode(childTree, context, isSvgMode, selectValue, vnode, hooks)
          : renderComponent(vnode, type, props, context, isSvgMode, selectValue, parent, hooks),
      );
      const wrapped = childTree === undefined && vnode._suspended ? wrapSuspenseMarkers(next) : next;
      return typeof wrapped === "string" ? wrapped : resolveRenderOutput(wrapped);
    } catch (error) {
      if (!isPromiseLike(error)) throw error;
      return Promise.resolve(error).then(attempt);
    }
  };

  const retried = Promise.resolve(promise).then(attempt);
  if (!recoverSuspense) return retried;
  return retried.catch((err) => {
    const recovered = recoverSuspense(err);
    return typeof recovered === "string" ? recovered : resolveRenderOutput(recovered);
  });
}

/**
 * Render a Preact VNode tree to HTML.
 * Returns a plain `string` synchronously when no async components or Promise children are encountered,
 * or a `Promise<string>` resolving parallel async subtrees in exact document order.
 */
function formatTplOp(op: string, value: unknown): string {
  const ch = op.charCodeAt(0);
  if (ch === 58) return attrStyle(value);
  if (ch === 61) return attrEnum(op.slice(1), value);
  return attr(op, value);
}

function renderTplFull(
  strings: readonly string[],
  exprs: unknown[] | undefined,
  ops: readonly TplOp[] | undefined,
  context: Record<string, unknown>,
  isSvgMode: boolean,
  selectValue: unknown,
  parent: Record<string, unknown>,
  hooks: CapturedHooks,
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
    const part = renderNode(value, context, isSvgMode, selectValue, parent, hooks);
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
  if (typeof v === "string") return v.length > 0 ? escapeHtml(v) : null;
  if (typeof v === "number" || typeof v === "bigint") return "" + v;
  return null;
}

function renderTplPrim(strings: readonly string[], exprs?: unknown[], ops?: readonly TplOp[]): string | null {
  if (!exprs) return strings[0] ?? "";
  const elen = exprs.length;
  if (elen > 6 || strings.length !== elen + 1) return null;
  const tail = exprs[elen - 1];
  if (tail !== null && typeof tail === "object" && (!ops || ops[elen - 1] !== 1)) return null;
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

export function renderServer(vnode: unknown, context?: object, bailOnAsync = false): string | Promise<string> {
  const hooks = captureHooks(bailOnAsync);
  const root = hooks.rootHook
    ? (h(Fragment, null) as unknown as Record<string, unknown>)
    : ({} as Record<string, unknown>);
  root[VNODE_CHILDREN] = [vnode];
  if (hooks.rootHook) {
    hooks.rootHook(vnode as VNode, { [VNODE_CHILDREN]: root, nodeType: 1 });
  }

  let output: RenderOutput;
  try {
    output = withSkipEffects(() =>
      renderNode(vnode, (context as Record<string, unknown>) || EMPTY_OBJ, false, undefined, root, hooks),
    );
  } catch (error) {
    flushUnmounts(hooks);
    if (hooks.commitHook) withSkipEffects(() => hooks.commitHook!(vnode as VNode, EMPTY_ARR));
    EMPTY_ARR.length = 0;
    throw error;
  }

  if (typeof output === "string") {
    const unmountError = flushUnmounts(hooks);
    if (hooks.commitHook) withSkipEffects(() => hooks.commitHook!(vnode as VNode, EMPTY_ARR));
    EMPTY_ARR.length = 0;
    if (unmountError) throw unmountError.error;
    return output;
  }

  return resolveRenderOutput(output).then(
    (html) => {
      const unmountError = flushUnmounts(hooks);
      if (hooks.commitHook) withSkipEffects(() => hooks.commitHook!(vnode as VNode, EMPTY_ARR));
      EMPTY_ARR.length = 0;
      if (unmountError) throw unmountError.error;
      return html;
    },
    (error) => {
      flushUnmounts(hooks);
      if (hooks.commitHook) withSkipEffects(() => hooks.commitHook!(vnode as VNode, EMPTY_ARR));
      EMPTY_ARR.length = 0;
      throw error;
    },
  );
}
