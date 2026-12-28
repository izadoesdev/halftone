import { apply, refreshEl } from "./realtime-dom.client";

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
  source.onmessage = (event) => {
    try {
      apply(el, m, n, JSON.parse(event.data));
    } catch {}
  };
  source.addEventListener("resync", refreshEl(el, l));
  source.addEventListener("revoked", () => source.close());
  addEventListener("pagehide", () => source.close(), { once: true });
  return () => source.close();
}
