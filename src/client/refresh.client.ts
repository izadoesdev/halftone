import "@prefresh/core";
import { Component, h, hydrate, render, type ComponentChildren, type ComponentType } from "preact";
import type { Mode } from "../core/internal";
import { decodeProps } from "../core/props";

type Cleanup = (() => void) | void;
type Enhance = (el: HTMLElement, props: unknown) => Cleanup;
type Mount = Enhance | ComponentType<object>;
type Client = {
  mode: Mode;
  version?: string;
  key?: string;
  load: () => Promise<Mount>;
};
type Signature = { key?: string; forceReset?: boolean };
type Refresh = {
  register(type: unknown, id: string): void;
  sign(type: unknown, key: string, reset: boolean, hooks: unknown, status: string): string;
  getSignature(type: unknown): Signature | undefined;
  computeKey(signature: Signature): string;
  getPendingUpdates(): [unknown, unknown][];
  flush(): void;
  replaceComponent(before: unknown, after: unknown, reset: boolean): void;
};
type IslandMarker = {
  start: Comment;
  end: Comment;
  propIndex: number;
  scope: string;
  bagId: string;
};

type DevProviderBridge = {
  p: Map<string, { host: unknown; wrap: (c: ComponentChildren) => ComponentChildren }>;
  s: Set<{ el: unknown; update: () => void }>;
};

type HostProps = {
  p: string;
  id: number;
  e?: unknown;
  Comp: ComponentType<Record<string, unknown>>;
  props: Record<string, unknown>;
  roots: Map<number, Set<IdScope>>;
};

class IdScope extends Component<HostProps, { gen: number }> {
  __m?: [string, number];
  comp: ComponentType<Record<string, unknown>>;
  _sub?: { el: unknown; update: () => void } | null;
  constructor(props: HostProps) {
    super(props);
    this.__m = [props.p, 0];
    this.comp = props.Comp;
    this.state = { gen: 0 };
  }
  componentDidMount() {
    let set = this.props.roots.get(this.props.id);
    if (!set) this.props.roots.set(this.props.id, (set = new Set()));
    set.add(this);
    const b = (globalThis as { __bjP?: DevProviderBridge }).__bjP;
    if (b) {
      this._sub = { el: this.props.e, update: () => this.forceUpdate() };
      b.s.add(this._sub);
    }
  }
  componentWillUnmount() {
    this.props.roots.get(this.props.id)?.delete(this);
    if (this._sub) {
      (globalThis as { __bjP?: DevProviderBridge }).__bjP?.s.delete(this._sub);
      this._sub = null;
    }
  }
  remount(nextComp: ComponentType<Record<string, unknown>>) {
    this.comp = nextComp;
    this.setState((s) => ({ gen: s.gen + 1 }));
  }
  render() {
    this.__m ??= [this.props.p, 0];
    let c: ComponentChildren = h(this.comp, { ...this.props.props, key: this.state.gen });
    const b = (globalThis as { __bjP?: DevProviderBridge }).__bjP;
    if (b) {
      for (const v of b.p.values()) {
        if (v.host !== this.props.e) c = v.wrap(c);
      }
    }
    return c;
  }
}

function createIslandRoot(start: Comment, end: Comment) {
  const parent = () => start.parentNode!;
  return {
    nodeType: 1,
    get namespaceURI() {
      return (parent() as Element).namespaceURI;
    },
    get ownerDocument() {
      return start.ownerDocument;
    },
    get firstChild() {
      return start.nextSibling === end ? null : start.nextSibling;
    },
    get childNodes() {
      const nodes: ChildNode[] = [];
      for (let node = start.nextSibling; node && node !== end; node = node.nextSibling) nodes.push(node);
      return nodes;
    },
    insertBefore(node: Node, ref: Node | null) {
      const p = parent();
      return p.insertBefore(node, ref && ref.parentNode === p ? ref : end);
    },
    appendChild(node: Node) {
      return parent().insertBefore(node, end);
    },
    removeChild(node: Node) {
      return parent().removeChild(node);
    },
  } as unknown as Element;
}

function findEnhanceElement(start: Comment, end: Comment): HTMLElement {
  for (let node = start.nextSibling; node && node !== end; node = node.nextSibling) {
    if (node.nodeType === 1) return node as HTMLElement;
  }
  return start.parentElement!;
}

function findIslandMarkers(root: ParentNode): Map<number, IslandMarker[]> {
  const map = new Map<number, IslandMarker[]>();
  const stack: { start: Comment; meta: string[] }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = (node as Comment).data;
    if (text.startsWith("$i:")) {
      stack.push({ start: node as Comment, meta: text.slice(3).split(":") });
    } else if (text === "/$i" && stack.length > 0) {
      const item = stack.pop()!;
      const id = Number(item.meta[0]);
      let list = map.get(id);
      if (!list) {
        list = [];
        map.set(id, list);
      }
      list.push({
        start: item.start,
        end: node as Comment,
        propIndex: Number(item.meta[1]),
        scope: item.meta[2] || "",
        bagId: item.meta[3] || "",
      });
    }
  }
  return map;
}

/** Runs in the browser on dev pages with islands. */
export default function start(modules: Record<string, unknown>) {
  const { __PREFRESH__: refresh } = globalThis as unknown as { __PREFRESH__: Refresh };
  const mounted = new Set<number>();
  const mountedMarkers = new WeakSet<Node>();
  const roots = new Map<number, Set<IdScope>>();
  const contexts = new Map<string, unknown>();
  const propsBags: Record<string, unknown[]> = ((globalThis as unknown as Record<string, unknown>).$bjP ??=
    {}) as Record<string, unknown[]>;
  const enhanced = new Map<number, Map<HTMLElement, { cleanup: (() => void) | null; props: unknown }>>();
  let clients: Client[] = [];
  let updating = false;
  let pending: Promise<string | null> = Promise.resolve("no refresh update ran");
  let queue: Promise<string | null> = Promise.resolve(null);

  function loadPropsBags(root: ParentNode) {
    for (const el of root.querySelectorAll<HTMLTemplateElement>("template[data-bj-p]")) {
      const bagId = el.dataset.bjP || "";
      propsBags[bagId] = decodeProps(el.dataset.props || "[]") as unknown as unknown[];
      el.remove();
    }
  }

  async function mount(id: number, marker: IslandMarker, soft = false) {
    if (mountedMarkers.has(marker.start)) return;
    mountedMarkers.add(marker.start);
    try {
      let current = clients[id];
      const bag = propsBags[marker.bagId];
      const props = (bag ? bag[marker.propIndex] : {}) as Record<string, unknown>;
      mounted.add(id);
      let Loaded = await current.load();
      while (clients[id] !== current) {
        current = clients[id];
        Loaded = await current.load();
      }
      if (current.mode === "enhance") {
        const el = findEnhanceElement(marker.start, marker.end);
        const cleanup = (Loaded as Enhance)(el, props);
        let instances = enhanced.get(id);
        if (!instances) enhanced.set(id, (instances = new Map()));
        instances.set(el, { cleanup: typeof cleanup === "function" ? cleanup : null, props });
        if (typeof cleanup === "function") {
          el.setAttribute("data-bj-e", "");
          const host = el as HTMLElement & { _bjUnmount?: () => void };
          host._bjUnmount = () => {
            host._bjUnmount = undefined;
            instances!.delete(el);
            cleanup();
          };
        }
      } else {
        const vnode = h(IdScope, {
          e: marker.start,
          p: marker.scope || `I${id}`,
          id,
          Comp: Loaded as ComponentType<Record<string, unknown>>,
          props,
          roots,
        });
        const container = createIslandRoot(marker.start, marker.end);
        const g = globalThis as { __bjCur?: unknown };
        const prevCur = g.__bjCur;
        g.__bjCur = marker.start;
        try {
          if (current.mode === "only" || soft) {
            while (marker.start.nextSibling && marker.start.nextSibling !== marker.end) {
              marker.start.nextSibling.remove();
            }
            render(vnode, container);
          } else {
            hydrate(vnode, container);
          }
        } finally {
          g.__bjCur = prevCur;
        }
        const host = marker.start as Comment & { _bjUnmount?: () => void };
        host._bjUnmount = () => {
          host._bjUnmount = undefined;
          render(null, container);
        };
      }
    } catch (error) {
      console.error(error);
    }
  }

  async function mountEnhance(id: number, tpl: HTMLTemplateElement) {
    const el = (tpl.nextElementSibling as HTMLElement | null) ?? tpl.parentElement;
    const rawProps = tpl.dataset.props || "{}";
    tpl.remove();
    if (!el || mountedMarkers.has(el)) return;
    mountedMarkers.add(el);
    try {
      let current = clients[id];
      const props = decodeProps(rawProps) as Record<string, unknown>;
      mounted.add(id);
      let Loaded = await current.load();
      while (clients[id] !== current) {
        current = clients[id];
        Loaded = await current.load();
      }
      const cleanup = (Loaded as Enhance)(el, props);
      let instances = enhanced.get(id);
      if (!instances) enhanced.set(id, (instances = new Map()));
      instances.set(el, { cleanup: typeof cleanup === "function" ? cleanup : null, props });
      if (typeof cleanup === "function") {
        el.setAttribute("data-bj-e", "");
        const host = el as HTMLElement & { _bjUnmount?: () => void };
        host._bjUnmount = () => {
          host._bjUnmount = undefined;
          instances!.delete(el);
          cleanup();
        };
      }
    } catch (error) {
      console.error(error);
    }
  }

  function mountAll(root: ParentNode) {
    loadPropsBags(root);
    const markers = findIslandMarkers(root);
    for (const [id, { mode }] of clients.entries()) {
      if (mode === "enhance") {
        for (const tpl of root.querySelectorAll<HTMLTemplateElement>(`template[data-e="${id}"]`))
          void mountEnhance(id, tpl);
        continue;
      }
      const list = markers.get(id);
      if (!list || list.length === 0) continue;
      const soft = root !== document;
      const all = () => list.forEach((marker) => void mount(id, marker, soft));
      if (mode === "visible" && "IntersectionObserver" in window) {
        for (const marker of list) {
          const targets: Element[] = [];
          for (let node = marker.start.nextSibling; node && node !== marker.end; node = node.nextSibling) {
            if (node.nodeType === 1) targets.push(node as Element);
          }
          if (
            !targets.some((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 || r.height > 0;
            })
          ) {
            const run = () => void mount(id, marker, soft);
            if ("requestIdleCallback" in window) requestIdleCallback(run, { timeout: 1500 });
            else setTimeout(run);
            continue;
          }
          const observer = new IntersectionObserver(
            (entries) => {
              if (!entries.some((entry) => entry.isIntersecting)) return;
              observer.disconnect();
              void mount(id, marker, soft);
            },
            { rootMargin: "200px" },
          );
          targets.forEach((target) => observer.observe(target));
        }
      } else if (mode === "idle" && "requestIdleCallback" in window) {
        requestIdleCallback(all, { timeout: 1500 });
      } else if (mode.startsWith("media:")) {
        const mq = matchMedia(mode.slice(6));
        if (mq.matches) {
          all();
        } else {
          const onChange = (event: MediaQueryListEvent) => {
            if (!event.matches) return;
            mq.removeEventListener("change", onChange);
            all();
          };
          mq.addEventListener("change", onChange);
        }
      } else {
        all();
      }
    }
  }

  /** Load the new code for every island on screen. False means its state cannot be kept. */
  /** Load new code for mounted islands. Returns null on clean HMR, or a reload reason string. */
  async function replace(next: Client[]): Promise<string | null> {
    const previous = clients;
    if (next.length !== previous.length) return "island count changed";
    clients = next;
    const loadedRoots: [number, ComponentType<Record<string, unknown>>][] = [];
    for (const [id, { mode, version, key: regKey, load }] of next.entries()) {
      if (mode !== previous[id]?.mode) return `island mode changed (${previous[id]?.mode} -> ${mode})`;
      if (regKey && previous[id]?.key && regKey !== previous[id]?.key) return "island component changed";
      if (mode === "enhance") {
        if (version && version === previous[id]?.version) continue;
        const instances = enhanced.get(id);
        if (!instances?.size) continue;
        if ([...instances.values()].some((entry) => !entry.cleanup)) {
          return "enhance module has no cleanup function";
        }
        const attach = (await load()) as Enhance;
        for (const [el, entry] of instances) {
          entry.cleanup!();
          const nextCleanup = attach(el, entry.props);
          instances.set(el, { cleanup: typeof nextCleanup === "function" ? nextCleanup : null, props: entry.props });
        }
        continue;
      }
      if (!mounted.has(id) || (version && version === previous[id]?.version)) continue;
      const fn = (await load()) as ComponentType<Record<string, unknown>>;
      if (typeof fn !== "function" && (typeof fn !== "object" || fn === null)) return "invalid island export";
      loadedRoots.push([id, fn]);
    }
    const key = (type: unknown) => {
      const signature = refresh.getSignature(type);
      return signature?.key && refresh.computeKey(signature);
    };
    const unwrap = (fn: unknown): unknown => {
      const obj = fn as { type?: unknown; render?: unknown } | null | undefined;
      if (typeof obj?.type === "function") return unwrap(obj.type);
      if (typeof obj?.render === "function") return obj.render;
      return fn;
    };
    const updates = refresh.getPendingUpdates();
    refresh.flush();
    const replaced = new Set<unknown>();
    const resetRoots = new Set<unknown>();
    for (const [before, after] of updates) {
      const beforeInner = unwrap(before);
      const afterInner = unwrap(after);
      const innerChanged = beforeInner !== before || afterInner !== after;
      const beforeSig = innerChanged ? key(beforeInner) : key(before);
      const afterSig = innerChanged ? key(afterInner) : key(after);
      const sigTarget = innerChanged ? afterInner : after;
      const reset = beforeSig !== afterSig || !!refresh.getSignature(sigTarget)?.forceReset;
      refresh.replaceComponent(before, after, reset);
      replaced.add(before);
      if (reset) resetRoots.add(before);
      if (
        innerChanged &&
        typeof beforeInner === "function" &&
        typeof afterInner === "function" &&
        beforeInner !== afterInner
      ) {
        refresh.replaceComponent(beforeInner, afterInner, reset);
        replaced.add(beforeInner);
      }
    }
    for (const [id, Loaded] of loadedRoots) {
      for (const host of roots.get(id) ?? []) {
        const prev = host.comp;
        if (prev === Loaded) continue;
        if (replaced.has(prev)) {
          if (resetRoots.has(prev)) host.remount(Loaded);
          else host.comp = Loaded;
          continue;
        }
        const prevInner = unwrap(prev);
        const nextInner = unwrap(Loaded);
        const prevWrapped = prevInner !== prev;
        const nextWrapped = nextInner !== Loaded;
        const prevSig = prevWrapped ? key(prevInner) : key(prev);
        const nextSig = nextWrapped ? key(nextInner) : key(Loaded);
        const sigTarget = nextWrapped ? nextInner : Loaded;
        const sigChanged =
          prevSig !== nextSig || prevWrapped !== nextWrapped || !!refresh.getSignature(sigTarget)?.forceReset;
        if (sigChanged) {
          host.remount(Loaded);
        } else {
          host.comp = Loaded;
          refresh.replaceComponent(prev, Loaded, false);
          if (prevWrapped && nextWrapped && prevInner !== nextInner) {
            refresh.replaceComponent(prevInner, nextInner, false);
          }
        }
      }
    }
    return null;
  }

  const prevMount = (globalThis as { $mount?: (root: ParentNode) => void }).$mount;
  Object.assign(globalThis, {
    $RefreshReg$: refresh.register,
    $RefreshSig$() {
      let status = "begin";
      let saved: unknown;
      return (type: unknown, key: string, reset: boolean, hooks: unknown) => {
        saved ??= type;
        status = refresh.sign(type ?? saved, key, reset, hooks, status);
        return type;
      };
    },
    $mount: (root: ParentNode) => {
      prevMount?.(root);
      mountAll(root);
    },
    $bloodjet: {
      modules,
      ctx<T>(id: string, initial: T, factory: (v: T) => unknown) {
        let hit = contexts.get(id);
        if (!hit) {
          hit = factory(initial);
          contexts.set(id, hit);
        } else {
          const box = hit as { _defaultValue?: T; __?: T };
          box._defaultValue = initial;
          box.__ = initial;
        }
        return hit;
      },
      page(next: Client[], root: ParentNode = document) {
        if (updating) pending = replace(next);
        else {
          clients = next;
          mountAll(root);
        }
      },
      update(url: string): Promise<string | null> {
        const run = async (): Promise<string | null> => {
          updating = true;
          pending = Promise.resolve("refresh bundle did not call page()");
          try {
            await import(url);
            return await pending;
          } catch (error) {
            console.error(error);
            return `HMR error: ${error instanceof Error ? error.message : String(error)}`;
          } finally {
            updating = false;
          }
        };
        return (queue = queue.then(run, run));
      },
    },
  });
}
