import { own } from "../core/own-document";

/** Without `crypto.randomUUID`, which only a page over HTTPS has. */
const newKey = () => crypto.getRandomValues(new Uint32Array(4)).join("-");

/** By this the server knows a browser that has no cookie yet when it sends a form again. It is never in the page. */
let ofThisPage: string | undefined;

export function signForPage(sent: FormData): void {
  const [key, mark = ""] = String(sent.get("_token") ?? "").split(".");
  if (key) sent.set("_token", [key, mark, (ofThisPage ??= newKey())].join("."));
}

/** A form of a shared page has no key of its own, so the page is the same for everybody. */
export function giveKey(form: Element, sent: FormData): void {
  if (!sent.has("_token")) {
    const value = newKey();
    own(form).append(Object.assign(document.createElement("input"), { type: "hidden", name: "_token", value }));
    sent.set("_token", value);
  }
  signForPage(sent);
}

/**
 * Gives a form whose answer arrived a new key, or the server takes the same text sent again for a double click and
 * doesn't save it. After a lost reply the key stays, so that a retry can't save twice.
 */
export function renewToken(sent?: FormData | URLSearchParams): void {
  const token = `${sent?.get("_token")}.`;
  // Only inputs, because HTML of others can hold an image with this name.
  for (const field of own(document).querySelectorAll<HTMLInputElement>("input[name=_token]")) {
    if (token.startsWith(`${field.value}.`)) field.value = field.value.replace(/[^.]*/, newKey());
  }
}

/** Where the focus goes after an error: the summary of all errors or the first refused field, whichever comes first. */
export const FIRST_ERROR = "[data-error-summary]:not(:empty),[aria-invalid=true]";

const notices = new WeakMap<Element, Element>();
export const clearNotSent = (form: Element | null): void => notices.get(form!)?.remove();

/**
 * Says that the form didn't go through. `status` is the one of the answer, or 0 without one. Only a refusal says that
 * nothing ran: after another error, or when the answer got lost, the server may have the form. The page can hold its own
 * words for the two in `data-not-sent` and `data-maybe-sent`, on the form or on anything around it. An empty text shows
 * nothing, for a page that says it elsewhere.
 */
export function showNotSent(form: HTMLFormElement, status = 0, reason?: string | false | null) {
  clearNotSent(form);
  const isRefused = status ? status === 503 || (status >= 400 && status < 500) : !navigator.onLine;
  const name = isRefused ? "data-not-sent" : "data-maybe-sent";
  const words =
    own(form).closest(`[${name}]`)?.getAttribute(name) ??
    (isRefused ? "Form not sent" : "Something went wrong, but the form may have been received");
  if (!words) return;
  const textContent = reason && !words.startsWith(reason) ? `${words}: ${reason}` : words;
  const notice = Object.assign(document.createElement("p"), { role: "alert", textContent });
  own(form).append(notice);
  notices.set(form, notice);
}
