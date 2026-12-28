import { apply, compareIds, refreshEl } from "./realtime-dom.client";

type MountProps = {
  u: string;
  c: string;
  m: string;
  n?: number;
  w?: number;
  l: string;
};

/** Auto-mounted by <Live transport="sse"> via Bloodjet enhance(). */
export default function mount(el: HTMLElement, { u, c, m, n, w, l }: MountProps) {
  const rewindParam = w ? `&rewind=${w}` : "";
  const source = new EventSource(`${u}?channel=${encodeURIComponent(c)}${rewindParam}`);
  const refresh = refreshEl(el, l);
  let lastId = "";
  source.onmessage = (event) => {
    const id = event.lastEventId;
    if (id) {
      if (lastId && compareIds(id, lastId) <= 0) return;
      lastId = id;
    }
    try {
      apply(el, m, n, JSON.parse(event.data));
    } catch {
      // Ignore malformed SSE data payloads.
    }
  };
  source.addEventListener("resync", (event) => {
    lastId = (event as MessageEvent).lastEventId || "";
    void refresh();
  });
  source.addEventListener("revoked", () => source.close());
  addEventListener("pagehide", () => source.close(), { once: true });
  return () => source.close();
}
