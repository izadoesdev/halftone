import { logError } from "../core/log-error";
import { Fragment, h, isValidElement, type VNode } from "preact";
import { isReadyHtml, ISLAND_OUTSIDE_PAGE_ERROR, PERSONAL_OUTSIDE_PAGE_ERROR, withoutSecret } from "../core/internal";
import {
  ENUM_ATTRS,
  escapeHtml,
  getTplNode,
  htmlTemplate,
  siteHtml,
  HTML_LOWER,
  INVALID_NAME,
  invalidChildError,
  styleObjToCss,
  SUBMIT_HANDLER,
  SVG_CAMEL,
  VOID_TAGS,
  XML_NS,
} from "../core/jsx-runtime";
import { noteFailedPart } from "../core/request-scope";
import { isInIsland } from "./hook-guard";
import { isOtherAddress } from "../core/form-address";
import { isScriptUrl } from "../core/script-url";
import { unwrapSignal } from "../core/signal";
import {
  ASYNC_BAIL,
  ASYNC_FN_CTOR,
  captureHooks,
  COMP_CHILD_SUSPEND,
  COMP_DIRTY,
  COMP_NEXT_STATE,
  COMP_RENDER,
  COMP_VNODE,
  createAsyncScope,
  deferUnmount,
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
  ownElement,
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
import { checkPropWrites, ownProps } from "../core/props";
import type { ForeignHtml } from "./foreign-html";
import { renderTplFull } from "./ssr-template";

export { ASYNC_BAIL, isControlFlow };

/**
 * Components that waited for something once. `lazy()` waits only until its code is loaded, but in the browser it waits
 * again, on each page. Only marks around it tell Preact there which elements belong to it.
 */
let waitedBefore: WeakSet<Function> | undefined;

/**
 * A form without a written method, in the context of all it holds. Where such a form goes wrong, the browser puts every
 * field, a password too, in the address of the page. So these two leave as a POST:
 * - One with a password field, which nobody means to have in an address.
 * - One with a submit handler and no address. Only the code of its island can send it, but it may be pressed before.
 */
type OpenForm = { hasPassword: boolean };
const OPEN_FORM = Symbol("form");
const hasSubmitHandler = (props: Record<string, unknown>) =>
  Object.keys(props).some((name) => SUBMIT_HANDLER.test(name) && props[name]);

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
  let form: OpenForm | undefined;
  let formAround: OpenForm | undefined;
  if (tag === "form" && !unwrapSignal(props.method)) {
    form = { hasPassword: false };
    context = { ...context, [OPEN_FORM]: form };
    props = { ...props, method: undefined }; // Of two methods in a tag, an empty one first, the browser takes the first.
  } else if (tag === "input") {
    formAround = (context as { [OPEN_FORM]?: OpenForm })[OPEN_FORM];
  }

  for (const rawName in props) {
    let val = props[rawName];
    if (val !== null && typeof val === "object") val = unwrapSignal(val);
    if (rawName === "children") {
      children = val;
      continue;
    }
    if (rawName === "dangerouslySetInnerHTML") {
      rawHtml = siteHtml((val as { __html?: string } | null)?.__html);
      if (hooks.foreign) rawHtml = hooks.foreign.keep(rawHtml);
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
        const text = "" + val;
        if (formAround && /^password$/i.test(text) && name.toLowerCase() === "type") formAround.hasPassword = true;
        if (!isScriptUrl(name, text)) openTag = `${openTag} ${name}="${escapeHtml(text)}"`;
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
  const endTag = `</${tag}>`;
  if (form) {
    const action = unwrapSignal(props.action);
    const hasNoText = action == null || action === false || typeof action === "function";
    const hasAddress = !hasNoText && isOtherAddress(`${action}`);
    const needsIsland = hasSubmitHandler(props) && !hasAddress;
    const close = (html: string) =>
      openTag + (needsIsland || form.hasPassword ? ' method="post">' : ">") + html + endTag;
    return typeof body === "string" ? close(body) : resolveRenderOutput(body).then(close);
  }
  const startTag = openTag + ">";
  if (typeof body === "string") return `${startTag}${body}${endTag}`;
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
      const template = tp._t!;
      const fast = template.write(tp._e, hooks.foreign);
      if (fast !== null) {
        text += fast;
        continue;
      }
      if (multi) path[depth] = i;
      const tv = tp as unknown as Record<string, unknown>;
      tv[VNODE_PARENT] = parent;
      part = renderTplFull(template, tp._e, context, isSvgMode, selectValue, tv, hooks, renderNode);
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
  if (kind === "function" || kind === "symbol") throw invalidChildError(node);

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
    throw invalidChildError(node);
  }

  const vnode = ownElement(node as unknown as Record<string, unknown>, hooks);
  vnode[VNODE_PARENT] = parent;
  if (hooks.beforeDiff) hooks.beforeDiff(vnode as unknown as VNode);

  const tplNode = getTplNode(vnode);
  if (tplNode) {
    const template = tplNode._t!;
    return (
      template.write(tplNode._e, hooks.foreign) ??
      renderTplFull(template, tplNode._e, context, isSvgMode, selectValue, vnode, hooks, renderNode)
    );
  }

  const type = vnode.type;
  const props = vnode.props as Record<string, unknown>;

  if (typeof type !== "function") {
    return renderElement(vnode, type as string, props, context, isSvgMode, selectValue, hooks);
  }

  if (type === Fragment) {
    if (isReadyHtml(props.tpl)) {
      return renderTplFull(
        htmlTemplate(props.tpl),
        props.exprs,
        context,
        isSvgMode,
        selectValue,
        vnode,
        hooks,
        renderNode,
        true,
      );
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

  return renderComponent(vnode, type as Function, ownProps(props), context, isSvgMode, selectValue, parent, hooks);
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
    rendered = renderClassComponent(vnode, props, cctx, hooks, context);
    component = vnode[VNODE_COMPONENT] as Record<string, unknown>;
    checkPropWrites?.(type, vnode.props as Record<string, unknown>, props);
  } else {
    component = {
      [COMP_VNODE]: vnode,
      context: cctx,
      __n: context,
      props,
      setState: markAsDirty,
      forceUpdate: markAsDirty,
      [COMP_DIRTY]: true,
      [COMP_RENDER]: hooks,
    };
    vnode[VNODE_COMPONENT] = component;
    if (waitedBefore?.has(type)) vnode._suspended = true;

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
          (waitedBefore ??= new WeakSet()).add(type);
        }
        if (hooks.unmountHook) deferUnmount(vnode as unknown as VNode, component, hooks);
        throw error;
      }
      if (!component[COMP_DIRTY] || isPromiseLike(rendered)) break;
    }
    component[COMP_DIRTY] = true;
    checkPropWrites?.(type, vnode.props as Record<string, unknown>, props);

    if (component.getChildContext === undefined && !component[COMP_CHILD_SUSPEND] && !hooks.beforeDiff) {
      const tp = getTplNode(rendered);
      if (tp) {
        const fast = tp._t!.write(tp._e, hooks.foreign);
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

  if (!getTplNode(rendered) && isPromiseLike(rendered)) {
    if (hooks.bailOnAsync) throw ASYNC_BAIL;
    const asyncScope = createAsyncScope(parent, hooks);
    if (hooks.afterDiff) hooks.afterDiff(vnode as unknown as VNode);
    if (hooks.unmountHook) deferUnmount(vnode as unknown as VNode, component, hooks);
    return Promise.resolve(rendered).then((resolved) => {
      checkPropWrites?.(type, vnode.props as Record<string, unknown>, props);
      if (hooks.done) return "";
      hooks.path.length = 0;
      const next = withSkipEffects(() =>
        renderNode(flattenTopLevelFragment(resolved), context, isSvgMode, selectValue, asyncScope, hooks),
      );
      return typeof next === "string" ? next : resolveRenderOutput(next);
    });
  }

  // Class ErrorBoundary: catches both sync throws and async rejections (never HTTP control flow).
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
            error.message === PERSONAL_OUTSIDE_PAGE_ERROR ||
            error.message === ISLAND_OUTSIDE_PAGE_ERROR))
      ) {
        throw error;
      }
      if (!isInIsland(context)) {
        const { displayName, name } = type as { displayName?: string; name?: string };
        if (noteFailedPart(`<${displayName || name || "Component"}>`, error)) logError(error);
      }
      if (type.getDerivedStateFromError) {
        component[COMP_NEXT_STATE] = type.getDerivedStateFromError(withoutSecret(error));
      }
      if (typeof component.componentDidCatch === "function") {
        // The one that reports gets the error as it is. Without the method above it is also what the page shows.
        component.componentDidCatch(type.getDerivedStateFromError ? error : withoutSecret(error), EMPTY_OBJ);
      }
      if (!isDirty(component)) return "";
      const fallbackTree = withSkipEffects(() => {
        const nextRendered = renderClassComponent(vnode, props, cctx, hooks, context);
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

/** With `foreign`, the HTML of every `dangerouslySetInnerHTML` is kept there, and a stand-in is written. */
export function renderServer(
  vnode: unknown,
  context?: object,
  bailOnAsync = false,
  foreign?: ForeignHtml,
): string | Promise<string> {
  const hooks = captureHooks(bailOnAsync, foreign);
  const root = hooks.rootHook
    ? (h(Fragment, null) as unknown as Record<string, unknown>)
    : ({} as Record<string, unknown>);
  root[VNODE_CHILDREN] = [vnode];
  if (hooks.rootHook) {
    hooks.rootHook(vnode as VNode, { [VNODE_CHILDREN]: root, nodeType: 1 });
  }

  const cleanup = () => {
    const unmountError = flushUnmounts(hooks);
    if (hooks.commitHook) withSkipEffects(() => hooks.commitHook!(vnode as VNode, EMPTY_ARR));
    EMPTY_ARR.length = 0;
    return unmountError;
  };

  let output: RenderOutput;
  try {
    output = withSkipEffects(() =>
      renderNode(vnode, (context as Record<string, unknown>) || EMPTY_OBJ, false, undefined, root, hooks),
    );
  } catch (error) {
    cleanup();
    throw error;
  }

  if (typeof output === "string") {
    const unmountError = cleanup();
    if (unmountError) throw unmountError.error;
    return output;
  }

  return resolveRenderOutput(output).then(
    (html) => {
      const unmountError = cleanup();
      if (unmountError) throw unmountError.error;
      return html;
    },
    (error) => {
      cleanup();
      throw error;
    },
  );
}
