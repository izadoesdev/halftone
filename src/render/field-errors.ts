import { decodeEntities } from "../core/entities";
import { safeHref } from "../core/redirect";

/** What an action refused, and the address the form was sent to. In `notice` is why nothing ran at all. */
export type Refused = { sentTo: string; result: { errors: Record<string, unknown> }; notice?: Notice };
/** The site can have its own words for `code`, see `markSentForm`. */
export type Notice = { code: string; text: string; address?: string };
type Element = HTMLRewriterTypes.Element;

/** One spelling for `items[0].name`, `items.0.name` and `tags[]`. */
const fieldPath = (name: string) =>
  name
    .split(/[.[\]]/)
    .filter(Boolean)
    .join(".");
const withoutSlash = (path: string) => (path.endsWith("/") ? path.slice(0, -1) : path);
const readAttribute = (element: Element, name: string) => decodeEntities(element.getAttribute(name) ?? "");

type Visitor = {
  field?: (field: Element, form: number) => void;
  form?: (form: Element, nr: number, island: number) => void;
  island?: (start: HTMLRewriterTypes.Comment, nr: number) => void;
  main?: (main: Element) => void;
};
/** Calls these for every form, field of a form and island, with their number in the page. An island of 0 is none. */
function visitForms(html: string, { field, form, island, main }: Visitor, rewriter = new HTMLRewriter()) {
  let forms = 0;
  let islands = 0;
  let isInForm = false;
  let isInIsland = false;
  return rewriter
    .on("form, input, select, textarea", {
      element(element) {
        if (element.tagName !== "form") {
          if (isInForm) field?.(element, forms);
          return;
        }
        // <form/> inside an <svg> or a <math> is no form, and has no end to wait for.
        if (!element.canHaveContent) return;
        forms++;
        isInForm = true;
        element.onEndTag(() => void (isInForm = false));
        form?.(element, forms, isInIsland ? islands : 0);
      },
    })
    .on("main", { element: (element) => main?.(element) })
    .onDocument({
      comments(comment) {
        if (comment.text === "/$i") isInIsland = false;
        if (!comment.text.startsWith("$i:")) return;
        isInIsland = true;
        islands++;
        island?.(comment, islands);
      },
    })
    .transform(html);
}

/**
 * Sets `aria-invalid` on the fields that an action refused, where the page did not say so itself. A screen reader then
 * reads it with the field, and the browser finds the first one to focus. Also writes the notice into the form, in the
 * words that the page holds in `data-already-sent` (or another code) on the form or around it. Empty ones say nothing.
 *
 * The form is one that `<Form>` wrote for this answer, which its token proves: content of the page can hold a copy of
 * the form, but no token of this request. When several go to the same action, nothing says which one was sent. Then none
 * is marked, and each has the notice. So this needs the whole page. After a deploy the action can have another name, so if
 * no form goes to it, the notice is in all that go to this page, and without any at the start of `<main>`. Nothing of the
 * request is written into the page, names are only compared.
 */
export function markSentForm(
  html: string,
  { sentTo, result, notice: reason }: Refused,
  tokens?: ReadonlySet<string>,
): string {
  const refused = Object.keys(result.errors).map(fieldPath);
  if (!reason && !(tokens?.size && refused.length)) return html;

  const sent = new URL(sentTo);
  let target: URL | null = null;
  let islandOfForm = 0;
  /** The number of each form that may be the one, with that of the island around it. */
  const toAction = new Map<number, number>();
  const toPage = new Map<number, number>();
  visitForms(html, {
    form(form, _nr, island) {
      target = URL.parse(readAttribute(form, "action"), sent);
      islandOfForm = island;
    },
    field(field, form) {
      if (!tokens?.has(readAttribute(field, "value"))) return;
      if (target?.origin !== sent.origin || withoutSlash(target.pathname) !== withoutSlash(sent.pathname)) return;
      toPage.set(form, islandOfForm);
      if (target.searchParams.get("_action") === sent.searchParams.get("_action")) toAction.set(form, islandOfForm);
    },
  });
  if (!toAction.size && !reason) return html;

  const sentForms = toAction.size ? toAction : toPage;
  let isPlaced = sentForms.size > 0;
  const address = safeHref(reason?.address ?? "", sent.href);
  // A proxy can have another name for this site, so an address on it goes without one.
  const href = address?.startsWith(`${sent.origin}/`) ? address.slice(sent.origin.length) : address;
  const words = new Map<string, string>();
  const rewriter = new HTMLRewriter();
  for (const name of reason ? [reason.code, "see-result"] : []) {
    rewriter.on(`[data-${name}]`, {
      element(element) {
        const around = words.get(name);
        words.set(name, readAttribute(element, `data-${name}`));
        if (element.canHaveContent)
          element.onEndTag(() => void (around === undefined ? words.delete(name) : words.set(name, around)));
      },
    });
  }
  const writeNotice = (put: (html: string, options: { html: true }) => unknown) => {
    const text = reason && (words.get(reason.code) ?? reason.text);
    if (!text) return;
    const label = words.get("see-result") ?? "See the result";
    const link = href && label ? ` <a href="${Bun.escapeHTML(href)}">${Bun.escapeHTML(label)}</a>` : "";
    put(`<p role="alert">${Bun.escapeHTML(text)}${link}</p>`, { html: true });
  };
  const islands = new Set(sentForms.values());
  return visitForms(
    html,
    {
      form(form, nr) {
        if (sentForms.get(nr) === 0) writeNotice((...notice) => form.append(...notice));
      },
      // An island that starts removes what its component didn't write.
      island(start, nr) {
        if (islands.has(nr)) writeNotice((...notice) => start.before(...notice));
      },
      main(main) {
        if (!isPlaced) writeNotice((...notice) => main.prepend(...notice));
        isPlaced = true;
      },
      field(field, form) {
        const name = fieldPath(readAttribute(field, "name"));
        const isRefused = !!name && refused.some((path) => path === name || path.startsWith(`${name}.`));
        if (toAction.size !== 1 || !toAction.has(form) || !isRefused || field.hasAttribute("aria-invalid")) return;
        if (readAttribute(field, "type").toLowerCase() !== "hidden") field.setAttribute("aria-invalid", "true");
      },
    },
    rewriter,
  );
}
