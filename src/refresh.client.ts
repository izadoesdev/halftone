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

class IdScope extends Component<{ p: string; c: ComponentChildren }> {
  __m?: [string, number];
  render() {
    this.__m ??= [this.props.p, 0];
    return this.props.c;
  }
}

/** Runs in the browser on dev pages with islands. */
export default function start(modules: Record<string, unknown>) {
  const { __PREFRESH__: refresh } = globalThis as unknown as { __PREFRESH__: Refresh };
  const mounted = new Set<number>();
  const mountedEls = new WeakSet<HTMLElement>();
  const enhanced = new Map<number, Map<HTMLElement, (() => void) | null>>();
  let clients: Client[] = [];
  let updating = false;
  let pending: Promise<boolean> = Promise.resolve(false);
  let queue: Promise<boolean> = Promise.resolve(true);

  async function mount(id: number, el: HTMLElement) {
    if (mountedEls.has(el)) return;
    mountedEls.add(el);
    try {
      // Re-check after awaiting in case an edit replaced the loader while it was in flight.
      let current = clients[id];
      const props = decodeProps(el.dataset.props!);
      mounted.add(id);
      let Loaded = await current.load();
      while (clients[id] !== current) {
        current = clients[id];
        Loaded = await current.load();
      }
      if (current.mode === "enhance") {
        const cleanup = (Loaded as Enhance)(el, props);
        let instances = enhanced.get(id);
        if (!instances) enhanced.set(id, (instances = new Map()));
        instances.set(el, typeof cleanup === "function" ? cleanup : null);
      } else {
        const vnode = h(IdScope, { p: el.dataset.scope ?? `I${id}`, c: h(Loaded as ComponentType<object>, props) });
        if (current.mode === "only") {
          el.textContent = "";
          render(vnode, el);
        } else {
          hydrate(vnode, el);
        }
      }
    } catch (error) {
      console.error(error);
    }
  }

  function mountAll(root: ParentNode) {
    for (const [id, { mode }] of clients.entries()) {
      const elements = [...root.querySelectorAll<HTMLElement>(`[data-island="${id}"]`)];
      if (!elements.length) continue;
      const all = () => elements.forEach((el) => void mount(id, el));
      if (mode === "visible" && "IntersectionObserver" in window) {
        const observer = new IntersectionObserver(
          (entries) => {
            for (const { isIntersecting, target } of entries) {
              if (!isIntersecting) continue;
              observer.unobserve(target);
              void mount(id, target as HTMLElement);
            }
          },
          { rootMargin: "200px" },
        );
        elements.forEach((el) => observer.observe(el));
      } else if (mode === "idle" && "requestIdleCallback" in window) {
        requestIdleCallback(all, { timeout: 1500 });
      } else if (mode.startsWith("media:")) {
        const mq = matchMedia(mode.slice(6));
        if (mq.matches) all();
        else {
          const on = (e: MediaQueryListEvent) => {
            if (!e.matches) return;
            mq.removeEventListener("change", on);
            all();
          };
          mq.addEventListener("change", on);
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
        // Leave unchanged enhance controls alone so island edits keep their state.
        if (version && version === previous[id]?.version) continue;
        const instances = enhanced.get(id);
        if (!instances?.size) continue;
        // Without a cleanup function, re-attaching would stack listeners, so reload instead.
        if ([...instances.values()].some((cleanup) => !cleanup)) return false;
        const attach = (await load()) as Enhance;
        for (const [el, cleanup] of instances) {
          cleanup!();
          const nextCleanup = attach(el, decodeProps(el.dataset.props!));
          instances.set(el, typeof nextCleanup === "function" ? nextCleanup : null);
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
      // Serialize updates so rapid edits cannot apply an older bundle after a newer one.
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
