import { Fragment, h, isValidElement, type VNode } from "preact";
import { ISLAND_OUTSIDE_PAGE_ERROR } from "../core/internal";
import {
  ENUM_ATTRS,
  escapeHtml,
  getTplNode,
  HTML_LOWER,
  INVALID_NAME,
  styleObjToCss,
  SVG_CAMEL,
  unwrapSignal,
  VOID_TAGS,
  XML_NS,
} from "../core/jsx-runtime";
import {
  ASYNC_BAIL,
  ASYNC_FN_CTOR,
  captureHooks,
  COMP_CHILD_SUSPEND,
  COMP_DIRTY,
  COMP_NEXT_STATE,
  COMP_VNODE,
  createAsyncScope,
  deferUnmount,
  describeInvalidObject,
  EMPTY_ARR,
  EMPTY_OBJ,
  flattenTopLevelFragment,
  flushUnmounts,
  isControlFlow,
  isDirty,
  isPromiseLike,
  isRecoverableError,
  isSignalObject,
  markAsDirty,
  renderClassComponent,
  resolveRenderOutput,
  VNODE_CHILDREN,
  VNODE_COMPONENT,
  VNODE_MASK,
  VNODE_PARENT,
  withSkipEffects,
  wrapSuspenseMarkers,
  type CapturedHooks,
  type RenderOutput,
} from "./ssr-hooks";
import { renderLegacyTpl, renderTplFull, renderTplPrim } from "./ssr-template";

export { ASYNC_BAIL, isControlFlow };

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
        if (INVALID_NAME.test(name) || ((name[0] === "o" || name[0] === "O") && (name[1] === "n" || name[1] === "N")))
          continue;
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
      part = renderTplFull(tp._s!, tp._e, tp._o, context, isSvgMode, selectValue, tv, hooks, renderNode);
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
      : renderTplFull(tplNode._s!, tplNode._e, tplNode._o, context, isSvgMode, selectValue, vnode, hooks, renderNode);
  }

  const type = vnode.type;
  const props = vnode.props as Record<string, unknown>;

  if (typeof type !== "function") {
    return renderElement(vnode, type as string, props, context, isSvgMode, selectValue, hooks);
  }

  if (type === Fragment) {
    if ("tpl" in props) {
      return renderLegacyTpl(
        props.tpl as readonly string[],
        props.exprs as unknown[] | undefined,
        context,
        isSvgMode,
        selectValue,
        vnode,
        hooks,
        renderNode,
      );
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
