/**
 * The document or a form, read past the page. `<img name="body">` in page content makes `document.body` that image, and in
 * a form it stands in front of whatever has its name there. This reads and calls what the browser itself put there. It is
 * not a node, so give the node itself to a function that asks for one.
 *
 * It uses nothing from outside, because in development its text goes into the page. Every script has its own copy, so what
 * is read this way already says so by a symbol, which no HTML can give as a name.
 */
export function own<T extends object>(node: T): T {
  const isOwn = Symbol.for("bloodjet.own");
  if (Reflect.get(node, isOwn)) return node;
  return new Proxy(Object.getPrototypeOf(node), {
    get(members, name) {
      if (name === isOwn) return true;
      const value = Reflect.get(members, name, node);
      return typeof value === "function" ? value.bind(node) : value;
    },
    set: (members, name, value) => Reflect.set(members, name, value, node),
  });
}

/**
 * Leaves `<noscript>` with a text in it, as a browser that runs scripts reads it. `DOMParser` and templates read elements
 * there, and in the open page their styles would count and their images load.
 */
export function quietNoscript(root: ParentNode): void {
  for (const element of root.querySelectorAll("noscript")) element.textContent = element.innerHTML;
}

/** A page that a script fetched, before anything of it goes into the open one. */
export function parsePage(html: string): Document {
  const page = own(new DOMParser().parseFromString(html, "text/html"));
  quietNoscript(page);
  return page;
}
