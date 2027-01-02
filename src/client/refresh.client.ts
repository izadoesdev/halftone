import { ownGlobal } from "../core/own-global";
import "@prefresh/core";
import { Component, type ComponentChildren, type ComponentType, h, hydrate, options, render } from "preact";
import type { Mode } from "../core/internal";
import { collectVNodeRefKeys, decodeProps, reviveProps } from "../core/props";
import { repeatEarlyInput } from "./early-replay";
import { runEffectsAfterUpdate } from "./effects";
import { type Island, islandsIn, propsTexts, takeProps } from "./islands";

runEffectsAfterUpdate();

type Cleanup = (() => void) | void;
type Enhance = (el: HTMLElement, props: unknown) => Cleanup;
type Mount = Enhance | ComponentType<object>;
type RefLoaders = Record<string, () => Promise<unknown>>;
type Client = {
  mode: Mode;
  version?: string;
  key: string;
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
type DevProviderBridge = {
  p: Map<string, { host: unknown; wrap: (c: ComponentChildren) => ComponentChildren }>;
  s: Set<{ el: unknown; update: () => void }>;
};
type HostProps = {
  p: string;
  client: Client;
  e?: unknown;
  Comp: ComponentType<Record<string, unknown>>;
  props: Record<string, unknown>;
  roots: Map<Client, Set<IdScope>>;
};
type EnhancedMap = Map<Client, Map<HTMLElement, { cleanup: (() => void) | null; props: unknown }>>;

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
    this.props.roots.getOrInsertComputed(this.props.client, () => new Set()).add(this);
    const b = ownGlobal<DevProviderBridge>("__bjP");
    if (b) {
      this._sub = { el: this.props.e, update: () => this.forceUpdate() };
      b.s.add(this._sub);
    }
  }
  componentWillUnmount() {
    this.props.roots.get(this.props.client)?.delete(this);
    if (this._sub) {
      ownGlobal<DevProviderBridge>("__bjP")?.s.delete(this._sub);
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
    const b = ownGlobal<DevProviderBridge>("__bjP");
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

function attachEnhanceInstance(
  enhanced: EnhancedMap,
  client: Client,
  el: HTMLElement,
  fn: Enhance,
  props: Record<string, unknown>,
) {
  const cleanup = fn(el, props);
  const instances = enhanced.getOrInsertComputed(client, () => new Map());
  const cleanFn = typeof cleanup === "function" ? cleanup : null;
  instances.set(el, { cleanup: cleanFn, props });
  if (cleanFn) {
    el.setAttribute("data-bj-e", "");
    const host = el as HTMLElement & { _bjUnmount?: () => void };
    host._bjUnmount = () => {
      host._bjUnmount = undefined;
      instances.delete(el);
      cleanFn();
    };
  }
}

function onIdle(run: () => void) {
  const idle = ownGlobal<typeof requestIdleCallback>("requestIdleCallback");
  if (idle) idle(run, { timeout: 1500 });
  else setTimeout(run);
}

function observeVisibleMarker([start, end]: Island, mountOne: () => void) {
  const targets: Element[] = [];
  for (let node = start.nextSibling; node && node !== end; node = node.nextSibling) {
    if (node.nodeType === 1) targets.push(node as Element);
  }
  if (
    !targets.some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    })
  ) {
    return onIdle(mountOne);
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      mountOne();
    },
    { rootMargin: "200px" },
  );
  for (const target of targets) observer.observe(target);
}

function unwrapComponent(fn: unknown): unknown {
  const obj = fn as { type?: unknown; render?: unknown } | null | undefined;
  if (typeof obj?.type === "function") return unwrapComponent(obj.type);
  if (typeof obj?.render === "function") return obj.render;
  return fn;
}

/** Files keep the components they imported, so a replaced one is looked up each time it renders. */
const latest = new WeakMap<object, unknown>();
function newestType(type: unknown) {
  while (typeof type === "function" && latest.has(type)) type = latest.get(type);
  return type;
}
const { vnode: previousVnodeHook } = options;
options.vnode = (vnode) => {
  vnode.type = newestType(vnode.type) as typeof vnode.type;
  previousVnodeHook?.(vnode);
};

function applyPrefreshUpdates(
  refresh: Refresh,
  roots: Map<Client, Set<IdScope>>,
  loadedRoots: [Client, ComponentType<Record<string, unknown>>][],
) {
  const sigKey = (type: unknown) => {
    const s = refresh.getSignature(type);
    return s?.key && refresh.computeKey(s);
  };
  const updates = refresh.getPendingUpdates();
  refresh.flush();
  const replaced = new Set<unknown>();
  const resetRoots = new Set<unknown>();

  for (const [before, after] of updates) {
    const beforeInner = unwrapComponent(before);
    const afterInner = unwrapComponent(after);
    const innerChanged = beforeInner !== before || afterInner !== after;
    const beforeSig = sigKey(innerChanged ? beforeInner : before);
    const afterSig = sigKey(innerChanged ? afterInner : after);
    const reset = beforeSig !== afterSig || !!refresh.getSignature(innerChanged ? afterInner : after)?.forceReset;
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

  for (const [client, Loaded] of loadedRoots) {
    for (const host of roots.get(client) ?? []) {
      const prev = host.comp;
      if (prev === Loaded) continue;
      if (replaced.has(prev)) {
        if (resetRoots.has(prev)) host.remount(Loaded);
        else host.comp = Loaded;
        continue;
      }
      const prevInner = unwrapComponent(prev);
      const nextInner = unwrapComponent(Loaded);
      const prevWrapped = prevInner !== prev;
      const nextWrapped = nextInner !== Loaded;
      const sigChanged =
        sigKey(prevWrapped ? prevInner : prev) !== sigKey(nextWrapped ? nextInner : Loaded) ||
        prevWrapped !== nextWrapped ||
        !!refresh.getSignature(nextWrapped ? nextInner : Loaded)?.forceReset;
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
}

let imported = 0;
/** Undoing an edit brings back an earlier URL, and a browser runs each URL only once. */
const once = (url: string) => `${url}?${++imported}`;

export default function start(modules: Record<string, unknown>) {
  const { __PREFRESH__: refresh } = globalThis as unknown as { __PREFRESH__: Refresh };
  const mounted = new Set<Client>();
  const mountedMarkers = new WeakSet<Node>();
  const roots = new Map<Client, Set<IdScope>>();
  const contexts = new Map<string, unknown>();
  const held = new Map<string, Record<string, Record<string, unknown>>>();
  const enhanced: EnhancedMap = new Map();
  /** The components of the page on screen. Each page numbers its own, and this is their order there. */
  let clients: Client[] = [];
  /** Every component met so far. An island of a layout stays when the page changes, and it has to keep to its own. */
  const known = new Map<string, Client>();
  let refLoaders: RefLoaders = {};
  let updating = false;
  let pending: Promise<string | null> = Promise.resolve("no refresh update ran");
  let queue: Promise<string | null> = Promise.resolve(null);

  async function loadLatest(client: Client): Promise<Mount> {
    mounted.add(client);
    let load: Client["load"];
    let loaded: Mount;
    do {
      load = client.load;
      loaded = await load();
    } while (client.load !== load);
    return loaded;
  }

  /** Props of an island, read from its marker because soft navigation points the marker at the next page's props. */
  async function readProps(marker: Comment): Promise<Record<string, unknown>> {
    const place = marker.data;
    const [, , index, , bagId = ""] = place.split(":");
    const text = propsTexts[bagId];
    const raw = (JSON.parse(text ?? "[]") as unknown[])[Number(index)] ?? {};
    const keys = collectVNodeRefKeys(raw);
    if (!keys.size) return reviveProps(raw, undefined);
    const components: Record<string, unknown> = {};
    await Promise.all(
      [...keys].map(async (key) => {
        const loader = refLoaders[key];
        if (loader) components[key] = await loader();
      }),
    );
    // The visitor may be on another page by now, whose props count instead.
    if (marker.data !== place || propsTexts[bagId] !== text) return readProps(marker);
    return reviveProps(raw, components);
  }

  async function mount(client: Client, [start, end, , scope]: Island) {
    if (mountedMarkers.has(start)) return;
    mountedMarkers.add(start);
    try {
      const Loaded = await loadLatest(client);
      const props = await readProps(start);
      if (!start.isConnected) return;
      if (client.mode === "enhance") {
        attachEnhanceInstance(enhanced, client, findEnhanceElement(start, end), Loaded as Enhance, props);
        return;
      }
      const container = createIslandRoot(start, end);
      const draw = (Comp: Mount, nextProps: Record<string, unknown>, put: (vnode: ComponentChildren) => void) => {
        const g = globalThis as { __bjCur?: unknown };
        const previous = ownGlobal("__bjCur");
        g.__bjCur = start;
        try {
          put(
            h(IdScope, {
              e: start,
              p: scope,
              client,
              Comp: Comp as ComponentType<Record<string, unknown>>,
              props: nextProps,
              roots,
            }),
          );
        } finally {
          g.__bjCur = previous;
        }
      };
      const isStale = (start as Comment & { _bjStale?: boolean })._bjStale;
      draw(Loaded, props, (vnode) => {
        if (client.mode !== "only" && !isStale) return hydrate(vnode, container);
        while (start.nextSibling && start.nextSibling !== end) start.nextSibling.remove();
        render(vnode, container);
      });
      const host = start as Comment & {
        _bjUnmount?: () => void;
        _bjUpdate?: () => Promise<void>;
        _bjRestore?: (() => void) | 0;
      };
      repeatEarlyInput(host);
      host._bjUpdate = async () => {
        const NextComp = await loadLatest(client);
        const nextProps = await readProps(start);
        if (!host._bjUpdate || !start.isConnected) return;
        draw(NextComp, nextProps, (vnode) => {
          if (host._bjRestore) host._bjRestore();
          render(vnode, container);
        });
      };
      host._bjUnmount = () => {
        host._bjUnmount = undefined;
        host._bjUpdate = undefined;
        render(null, container);
      };
    } catch (error) {
      console.error(error);
    }
  }

  async function mountEnhance(client: Client, tpl: HTMLElement) {
    const el = (tpl.nextElementSibling as HTMLElement | null) ?? tpl.parentElement;
    const rawProps = tpl.dataset.props || "{}";
    tpl.remove();
    if (!el || mountedMarkers.has(el)) return;
    mountedMarkers.add(el);
    try {
      const props = decodeProps(rawProps) as Record<string, unknown>;
      const Loaded = await loadLatest(client);
      attachEnhanceInstance(enhanced, client, el, Loaded as Enhance, props);
    } catch (error) {
      console.error(error);
    }
  }

  function mountAll(root: ParentNode) {
    const islands = islandsIn(root, mountedMarkers);
    for (const [id, client] of clients.entries()) {
      const { mode } = client;
      if (mode === "enhance") {
        for (const tpl of root.querySelectorAll<HTMLElement>(`script[data-e="${id}"]`)) {
          void mountEnhance(client, tpl);
        }
        continue;
      }
      const list = islands[id];
      if (!list?.length) continue;
      const all = () => list.forEach((marker) => void mount(client, marker));
      if (mode === "visible" && "IntersectionObserver" in window) {
        for (const marker of list) observeVisibleMarker(marker, () => void mount(client, marker));
      } else if (mode === "idle") {
        onIdle(all);
      } else if (mode.startsWith("media:")) {
        const mq = matchMedia(mode.slice(6));
        if (mq.matches) all();
        else {
          const onChange = (event: MediaQueryListEvent) => {
            if (!event.matches) return;
            mq.removeEventListener("change", onChange);
            all();
          };
          mq.addEventListener("change", onChange);
          const host = list[0]![0] as Comment & { _bjUnmount?: () => void };
          host._bjUnmount?.();
          host._bjUnmount = () => {
            host._bjUnmount = undefined;
            mq.removeEventListener("change", onChange);
          };
        }
      } else {
        all();
      }
    }
  }

  async function replace(next: Client[]): Promise<string | null> {
    if (next.length !== clients.length) return "island count changed";
    for (const [id, { key, mode }] of next.entries()) {
      const client = clients[id]!;
      if (key !== client.key) return "island component changed";
      if (mode !== client.mode) return `island mode changed (${client.mode} -> ${mode})`;
    }
    const changed = clients.filter((client, id) => {
      const { version } = next[id]!;
      const isSame = !!version && version === client.version;
      Object.assign(client, next[id]);
      return !isSame;
    });
    const loadedRoots: [Client, ComponentType<Record<string, unknown>>][] = [];
    for (const client of changed) {
      if (client.mode === "enhance") {
        const instances = enhanced.get(client);
        if (!instances?.size) continue;
        if ([...instances.values()].some((entry) => !entry.cleanup)) return "enhance module has no cleanup function";
        const attach = (await client.load()) as Enhance;
        for (const [el, entry] of instances) {
          entry.cleanup!();
          const nextCleanup = attach(el, entry.props);
          instances.set(el, { cleanup: typeof nextCleanup === "function" ? nextCleanup : null, props: entry.props });
        }
        continue;
      }
      if (!mounted.has(client)) continue;
      const fn = (await client.load()) as ComponentType<Record<string, unknown>>;
      if (typeof fn !== "function" && (typeof fn !== "object" || fn === null)) return "invalid island export";
      loadedRoots.push([client, fn]);
    }
    applyPrefreshUpdates(refresh, roots, loadedRoots);
    return null;
  }

  const prevMount = ownGlobal<(root: ParentNode) => void>("$mount");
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
        if (!hit) contexts.set(id, (hit = factory(initial)));
        else {
          const box = hit as { _defaultValue?: T; __?: T };
          box._defaultValue = initial;
          box.__ = initial;
        }
        return hit;
      },
      page(next: Client[], root: ParentNode, refs?: RefLoaders) {
        takeProps(root);
        if (refs) refLoaders = { ...refLoaders, ...refs };
        if (updating) pending = replace(next);
        else {
          clients = next.map((client) =>
            Object.assign(known.getOrInsert(`${client.mode} ${client.key}`, client), client),
          );
          mountAll(root);
        }
      },
      /** Each file hands over what it imports, so a later patch of that file can use the same copies. */
      hold(id: string, imports: Record<string, Record<string, unknown>>) {
        held.set(id, { ...held.get(id), ...imports });
      },
      held: (id: string, specifier: string) => held.get(id)![specifier]!,
      holds: (ids: string[]) => ids.every((id) => held.has(id)),
      patch(url: string): Promise<string | null> {
        const run = async (): Promise<string | null> => {
          try {
            await import(once(url));
            for (const [before, after] of refresh.getPendingUpdates()) latest.set(before as object, after);
            applyPrefreshUpdates(refresh, roots, []);
            return null;
          } catch (error) {
            console.error(error);
            return `HMR error: ${error instanceof Error ? error.message : String(error)}`;
          }
        };
        return (queue = queue.then(run, run));
      },
      update(url: string): Promise<string | null> {
        const run = async (): Promise<string | null> => {
          updating = true;
          pending = Promise.resolve("refresh bundle did not call page()");
          try {
            await import(once(url));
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
