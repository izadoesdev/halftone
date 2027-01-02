import { askForPage } from "../client/ask-for-page";

/** What `<Live>` writes into its script tag: address, channel, mode, limit, rewind and the id of its element. */
export type LiveProps = {
  u: string;
  c: string;
  m: string;
  n?: number;
  w?: number;
  l: string;
};

export function compareIds(a: string, b: string): number {
  const [aEpoch, aSeq] = a.split("-");
  const [bEpoch, bSeq] = b.split("-");
  return +aEpoch - +bEpoch || +aSeq - +bSeq;
}

function payloadText(payload: unknown): string | null {
  if (typeof payload === "string") return payload;
  if (typeof payload === "number" || typeof payload === "boolean") return String(payload);
  const text = (payload as { text?: unknown } | null | undefined)?.text;
  return typeof text === "string" ? text : null;
}

function applyText(el: HTMLElement, mode: string, max: number | undefined, payload: unknown) {
  if (mode === "remove") {
    el.remove();
    return;
  }
  const text = payloadText(payload);
  if (text === null) return;
  if (mode === "append" || mode === "prepend") {
    const item = Document.prototype.createElement.call(document, "div");
    item.textContent = text;
    const given = (payload as { id?: unknown }).id;
    const id = typeof given === "string" ? given : "";
    const prev = id ? el.querySelector(`[data-live-item-id="${CSS.escape(id)}"]`) : null;
    if (id) item.setAttribute("data-live-item-id", id);
    if (prev) prev.replaceWith(item);
    else el[mode](item);
    while (max && el.children.length > max) {
      (mode === "append" ? el.firstElementChild : el.lastElementChild)!.remove();
    }
    return;
  }
  el.textContent = text;
}

/** What a `<Live>` element does with its messages, however they arrive. */
export const showText = (el: HTMLElement, { m, n, l }: LiveProps) => ({
  onMessage: (data: unknown) => applyText(el, m, n, data),
  /** Messages were missed, so the text comes from the page itself. */
  onResync: () =>
    askForPage(async (ask) => {
      const { res, mayUse, markIn } = await ask("", {});
      // Also read when it failed: a body that nobody reads keeps its connection.
      const html = await res.text();
      markIn(html);
      const page = new DOMParser().parseFromString(html, "text/html");
      const fresh = page.querySelector(`script+[data-live-id="${CSS.escape(l)}"]`);
      if (!mayUse() || !fresh || !res.ok) return;
      const items = m === "text" ? [] : fresh.children;
      el.textContent = items.length ? "" : fresh.textContent;
      for (const item of items) {
        applyText(el, "append", 0, { id: item.getAttribute("data-live-item-id"), text: item.textContent });
      }
    }, true).catch(() => {
      // Offline. The next connection asks again.
    }),
});
