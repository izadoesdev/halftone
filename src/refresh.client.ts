import "@prefresh/core";
import { Component, h, hydrate, render, type ComponentChildren, type ComponentType } from "preact";
import type { Mode } from "./internal";
import { decodeProps } from "./props";

type Cleanup = (() => void) | void;
type Enhance = (el: HTMLElement, props: unknown) => Cleanup;
type Mount = Enhance | ComponentType<object>;
type Client = {
  mode: Mode;
  version?: string;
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

class IdScope extends Component<{ p: string; c: ComponentChildren }> {
  __m?: [string, number];
  render() {
    this.__m ??= [this.props.p, 0];
    return this.props.c;
  }
}

function createIslandRoot(start: Comment, end: Comment) {
  const parent = start.parentNode!;
  return {
    nodeType: 1,
    get namespaceURI() {
      return (parent as Element).namespaceURI;
    },
    ownerDocument: parent.ownerDocument,
    get firstChild() {
      return start.nextSibling === end ? null : start.nextSibling;
    },
    get childNodes() {
      const nodes: ChildNode[] = [];
      for (let node = start.nextSibling; node && node !== end; node = node.nextSibling) nodes.push(node);
      return nodes;
    },
    insertBefore(node: Node, ref: Node | null) {
      return parent.insertBefore(node, ref && ref.parentNode === parent ? ref : end);
    },
    appendChild(node: Node) {
      return parent.insertBefore(node, end);
    },
    removeChild(node: Node) {
      return parent.removeChild(node);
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
  const propsBags: Record<string, unknown[]> = {};
  const enhanced = new Map<number, Map<HTMLElement, { cleanup: (() => void) | null; props: unknown }>>();
  let clients: Client[] = [];
  let updating = false;
  let pending: Promise<boolean> = Promise.resolve(false);
  let queue: Promise<boolean> = Promise.resolve(true);

  function loadPropsBags(root: ParentNode) {
    for (const el of root.querySelectorAll<HTMLTemplateElement>("template[data-bj-p]")) {
      const bagId = el.dataset.bjP || "";
      propsBags[bagId] = decodeProps(el.dataset.props || "[]") as unknown as unknown[];
      el.remove();
    }
  }

  async function mount(id: number, marker: IslandMarker) {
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
      } else {
        const vnode = h(IdScope, {
          p: marker.scope || `I${id}`,
          c: h(Loaded as ComponentType<object>, props),
        });
        const container = createIslandRoot(marker.start, marker.end);
        if (current.mode === "only") {
          while (marker.start.nextSibling && marker.start.nextSibling !== marker.end) {
            marker.start.nextSibling.remove();
          }
          render(vnode, container);
        } else {
          hydrate(vnode, container);
        }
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
      const all = () => list.forEach((marker) => void mount(id, marker));
      if (mode === "visible" && "IntersectionObserver" in window) {
        for (const marker of list) {
          const targets: Element[] = [];
          for (let node = marker.start.nextSibling; node && node !== marker.end; node = node.nextSibling) {
            if (node.nodeType === 1) targets.push(node as Element);
          }
          if (targets.length === 0 && marker.start.parentElement) targets.push(marker.start.parentElement);
          if (targets.length === 0) {
            void mount(id, marker);
            continue;
          }
          const observer = new IntersectionObserver(
            (entries) => {
              if (!entries.some((entry) => entry.isIntersecting)) return;
              observer.disconnect();
              void mount(id, marker);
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
  async function replace(next: Client[]) {
    const previous = clients;
    if (next.length !== previous.length) return false;
    clients = next;
    for (const [id, { mode, version, load }] of next.entries()) {
      if (mode !== previous[id]?.mode) return false;
      if (mode === "enhance") {
        if (version && version === previous[id]?.version) continue;
        const instances = enhanced.get(id);
        if (!instances?.size) continue;
        if ([...instances.values()].some((entry) => !entry.cleanup)) return false;
        const attach = (await load()) as Enhance;
        for (const [el, entry] of instances) {
          entry.cleanup!();
          const nextCleanup = attach(el, entry.props);
          instances.set(el, { cleanup: typeof nextCleanup === "function" ? nextCleanup : null, props: entry.props });
        }
        continue;
      }
      if (mounted.has(id) && !refresh.getSignature(await load())) return false;
    }
    const key = (type: unknown) => {
      const signature = refresh.getSignature(type);
      return signature?.key && refresh.computeKey(signature);
    };
    const updates = refresh.getPendingUpdates();
    refresh.flush();
    for (const [before, after] of updates) {
      const reset = key(before) !== key(after) || !!refresh.getSignature(after)?.forceReset;
      refresh.replaceComponent(before, after, reset);
    }
    return true;
  }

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
    $mount: mountAll,
    $bloodjet: {
      modules,
      page(next: Client[]) {
        if (updating) pending = replace(next);
        else {
          clients = next;
          mountAll(document);
        }
      },
      update(url: string) {
        const run = async () => {
          updating = true;
          pending = Promise.resolve(false);
          try {
            await import(url);
            return await pending;
          } catch (error) {
            console.error(error);
            return false;
          } finally {
            updating = false;
          }
        };
        return (queue = queue.then(run, run));
      },
    },
  });
}
