const escapeCss = (value: string) => CSS.escape(value);

export function compareIds(a: string, b: string): number {
  const [aEpoch, aSeq] = a.split("-");
  const [bEpoch, bSeq] = b.split("-");
  return +aEpoch - +bEpoch || +aSeq - +bSeq;
}

function parseSafeFragment(html: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const script of template.content.querySelectorAll("script")) {
    script.remove();
  }
  return template.content;
}

type LivePayload = { action?: string; target?: string; html?: string; text?: unknown };

export function apply(el: HTMLElement, mode: string, max: number | undefined, payload: unknown) {
  const obj = payload as LivePayload | null | undefined;
  if (mode === "text") {
    el.textContent = typeof payload === "string" ? payload : ((obj?.text ?? payload ?? "") as string);
    return;
  }

  const action = obj?.action ?? mode;
  const target = obj?.target ? el.querySelector("#" + escapeCss(obj.target)) : null;
  if (action === "remove") {
    target?.remove();
    return;
  }

  const html = typeof payload === "string" ? payload : (obj?.html ?? "");
  const fragment = parseSafeFragment(html);
  if (action === "replace" && target) {
    target.replaceWith(fragment);
    return;
  }

  const isAppend = action === "append";
  if (isAppend || action === "prepend") {
    const children = fragment.children;
    const duplicate =
      children.length === 1 && children[0].id ? el.querySelector("#" + escapeCss(children[0].id)) : null;
    if (duplicate) {
      duplicate.replaceWith(fragment);
    } else {
      el[isAppend ? "append" : "prepend"](fragment);
    }
    while (max && el.children.length > max) {
      el.children[isAppend ? 0 : el.children.length - 1].remove();
    }
    return;
  }

  (target || el).replaceChildren(fragment);
}

export function refreshEl(el: HTMLElement, liveId: string): () => Promise<void> {
  return () =>
    fetch("")
      .then((response) => (response.ok ? response.text() : ""))
      .then((html) => {
        const fresh = html && parseSafeFragment(html).querySelector(`[data-live-id="${escapeCss(liveId)}"]`);
        if (fresh) el.innerHTML = fresh.innerHTML;
      })
      .catch(() => {
        // Offline resync fetch will be retried on the next reconnect.
      });
}
