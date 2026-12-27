import "@prefresh/core";
import { h, hydrate, type ComponentType } from "preact";

type Mount = ((el: HTMLElement, props: unknown) => void) | ComponentType<object>;
type Client = { mode: "load" | "visible" | "idle" | "enhance"; load: () => Promise<Mount> };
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

/** Runs in the browser on dev pages with islands. */
export default function start(modules: Record<string, unknown>) {
  const { __PREFRESH__: refresh } = globalThis as unknown as { __PREFRESH__: Refresh };
  const mounted = new Set<number>();
  let clients: Client[] = [];
  let updating = false;
  let pending: Promise<boolean> = Promise.resolve(false);

  async function mount(id: number, el: HTMLElement) {
    // Edits can arrive before a lazy island loads, so always read the latest list.
    const { mode, load } = clients[id];
    const props = JSON.parse(el.dataset.props!);
    mounted.add(id);
    const Component = await load();
    if (mode === "enhance") (Component as (el: HTMLElement, props: unknown) => void)(el, props);
    else hydrate(h(Component as ComponentType<object>, props), el);
  }

  function mountAll(root: ParentNode) {
    for (const [id, { mode }] of clients.entries()) {
      const elements = root.querySelectorAll<HTMLElement>(`[data-island="${id}"]`);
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
      } else if (mode === "idle" && "requestIdleCallback" in window)
        requestIdleCallback(all, { timeout: 1500 });
      else all();
    }
  }

  /** Load the new code for every island on screen. False means its state cannot be kept. */
  async function replace(next: Client[]) {
    clients = next;
    for (const [id, { mode, load }] of next.entries()) {
      if (mode === "enhance") return false;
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
    $halftone: {
      modules,
      page(next: Client[]) {
        if (updating) pending = replace(next);
        else {
          clients = next;
          mountAll(document);
        }
      },
      async update(url: string) {
        updating = true;
        try {
          await import(url);
          return await pending;
        } catch (error) {
          console.error(error);
          return false;
        }
      },
    },
  });
}
