import { ownOfDocument } from "../core/own-global";

/** Whether the rest of this page is still on its way. */
export const isUnfinished = (): boolean => ownOfDocument<string>("readyState") === "loading";

/**
 * Whether this is a form sent from a page that is still on its way. Chrome gives up the rest of the page then and ends it.
 * Safari gives it up too, but the page stays unfinished for good: it may never draw again, and a view transition never
 * begins. Nothing can go into such a page any more, so the browser itself loads the answer.
 */
export const leavesUnfinished = ({ formData, sourceElement }: NavigateEvent): boolean =>
  isUnfinished() && (!!formData || sourceElement?.closest("a,form") instanceof HTMLFormElement);

/** Lets the browser itself send what a form holds, so the answer is a full page. */
export function sendInFull(url: string, data: FormData | URLSearchParams): void {
  const createElement = ownOfDocument<(name: "form") => HTMLFormElement>("createElement");
  const form = Object.assign(createElement.call(document, "form"), { method: "post", action: url, hidden: true });
  if (data instanceof FormData) form.enctype = "multipart/form-data";
  // The browser asks for the fields while it sends, so a password is never in the page.
  form.addEventListener("formdata", ({ formData }) => {
    for (const [name, value] of data as Iterable<[string, string]>) formData.append(name, value);
  });
  ownOfDocument<HTMLElement>("body").append(form);
  form.submit();
  form.remove();
}

/**
 * Handles a move within this page. When the browser kept the page for Back while the move was running, Chrome up to 160
 * has forgotten the move and crashes the tab once it ends (`CHECK_EQ` in `NavigateEvent::ReactDone`). There the move never
 * ends, and the restored page loads its address anew. Other browsers keep the page as it is.
 */
export async function handleMove(
  { signal }: NavigateEvent,
  handle: (signal: AbortSignal) => Promise<unknown>,
  reload: () => void,
): Promise<void> {
  const forgotten = new AbortController();
  const onShow = ({ persisted }: PageTransitionEvent) => {
    if (!persisted || signal.aborted || !("chrome" in globalThis)) return;
    // Chrome would keep the load waiting until an older request for the same address has its answer.
    forgotten.abort();
    reload();
  };
  addEventListener("pageshow", onShow);
  try {
    await handle(AbortSignal.any([signal, forgotten.signal]));
  } finally {
    removeEventListener("pageshow", onShow);
    if (forgotten.signal.aborted) await new Promise(() => {});
  }
}
