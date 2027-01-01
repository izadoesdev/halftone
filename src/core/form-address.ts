import { queryOf } from "./query";

/** In the address of a form that is the same for everybody, which has no key of its own and may run for whoever sends it. */
export const FOR_EVERYBODY = "_shared";
export function forEverybody(action = ""): string {
  // Another website gets its address as the author wrote it.
  if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(action)) return action;
  const [address = "", ...hash] = withoutShared(action).split(/(?=#)/);
  return address + (address.includes("?") ? "&" : "?") + FOR_EVERYBODY + hash.join("");
}
/** The address of a form without that, to find the same form in the page for one visitor. It is always the last part. */
export const withoutShared = (action: string | null | undefined): string => (action ?? "").replace(/[?&]_shared\b/, "");
/** In the address of a form that the browser sends again to bring its cookie. It is never asked for a third time. */
export const SENT_AGAIN = "_b";

/** For the author of a page, whose visitors would otherwise be the first to notice. */
export const PLAIN_FORM = {
  detail: "A plain <form> can't say whose page it is on, so formAction() doesn't run it",
  fix: 'Use the component: import { Form } from "bloodjet/navigation", then <Form action="save">…</Form> instead of <form method="post">.',
};

/** A query as the site is to see it, and otherwise as the browser wrote it. Whoever sends it can encode any letter. */
export function withoutFormSigns(search: string): string {
  if (!/_shared|_b|%/.test(search)) return search;
  const isSign = (part: string) => {
    const [name] = queryOf(`?${part}`).keys();
    return name === FOR_EVERYBODY || name === SENT_AGAIN;
  };
  const rest = search.slice(1).split("&");
  const kept = rest.filter((part) => !isSign(part));
  return kept.length < rest.length ? (kept.length ? `?${kept.join("&")}` : "") : search;
}

/** A name written as the `action` of a form runs that action of the page. Addresses hold a slash, a dot or a "?". */
export const isActionName = (action: unknown): action is string =>
  typeof action === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(action);

/** Whether the address in `action` or `formaction` says where a form goes. An empty one or "#" is the page the form is on. */
export const isOtherAddress = (address: string | null | undefined): boolean => !/^\s*(?:#|$)/.test(address ?? "");
