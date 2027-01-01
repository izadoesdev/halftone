import { options, type VNode } from "preact";
import { isScriptUrl, isUrlAttribute } from "../core/script-url";
import { unwrapSignal } from "../core/signal";

// The Preact that browser code gets when it imports "preact". An island, a library and Bloodjet's own start code all
// reach it that way, and `jsx` does too, so no code can create an element before the rule below is in place.
export * from "preact";

/** Preact makes a listener of "on…". A name such as ONCLICK it writes as an attribute, whose text would run. */
const HANDLER = /^on/i;

/** Elements made in the browser follow the rule of the server: no attribute holds a `javascript:` address or a script. */
const leaveOutScripts: typeof options.vnode = (vnode) => {
  if (typeof vnode.type !== "string") return;
  const props = vnode.props as Record<string, unknown>;
  for (const name in props) {
    const given = props[name];
    let value = given;
    // This runs for every attribute of every element, so two letters rule out almost every name.
    if ((name[0] === "O" || name[1] === "N") && HANDLER.test(name)) value = undefined;
    else if (typeof given === "string" || (typeof given === "object" && isUrlAttribute(name))) {
      // A signal would later write its new value past this check. Its current value draws the element again instead.
      value = unwrapSignal(given);
      if (isScriptUrl(name, `${value}`)) value = undefined;
    }
    if (value !== given) vnode.props = { ...vnode.props, [name]: value };
  }
};

// A library adds its own step by assigning to `options.vnode`. The rule stays in front of it.
let step = leaveOutScripts;
Object.defineProperty(options, "vnode", {
  get: () => step,
  set(added: typeof options.vnode) {
    step = (vnode) => {
      leaveOutScripts(vnode);
      added?.(vnode);
    };
  },
});

/** What Preact calls on `document`, and Bun for an `import()` in a component. Bun reads `document.head` too. */
const CALLED = ["createElementNS", "createTextNode", "createElement", "querySelector"] as const;
/** What takes a name on `document`. An object does so by its `id` too, and an image that also has a `name`. */
const IN_THE_WAY = [...CALLED, "head"]
  .map((name) => `:is(embed,form,iframe,img,object)[name=${name}],:is(img,object)[id=${name}]`)
  .join();

/**
 * `<img name="createElementNS">` in page content takes that name on `document`, even from a property a script sets there.
 * Preact could then make no element anywhere on the page, so an element in the way loses what gives it the name.
 */
function giveBackNames(root: Element): void {
  for (const element of Element.prototype.querySelectorAll.call(root, IN_THE_WAY)) {
    Element.prototype.removeAttribute.call(element, "name");
    if (element instanceof HTMLObjectElement) Element.prototype.removeAttribute.call(element, "id");
  }
}

type PreactSteps = {
  /** Before a component renders. */
  __r?: (element: VNode) => void;
  /** After an element and what is in it are up to date, and before a new one is put on the page. */
  diffed?: (element: VNode & { __e?: Element & { _bjHtml?: string } }) => void;
  /** After a batch of renders, before its effects run. Its refs may have run already. */
  __c?: (...args: unknown[]) => void;
  /** After an error in a render or an effect. */
  __e?: (...args: unknown[]) => void;
  /** Before an element or component goes away. */
  unmount?: (...args: unknown[]) => void;
};
const steps = options as PreactSteps;
const { __r: beforeRender, diffed } = steps;

/**
 * Whether HTML may have come in since the names were last looked at. A render adds none of its own, so one look serves
 * all renders in a row. Other code can add some: it runs between two batches, or in an effect, a ref or a cleanup.
 */
let mayHaveNewHtml = true;
/** An element that adds HTML, or runs code, once it is on the page. That can be much later, so this stays true. */
let hasInstantHtml = false;

for (const name of ["__c", "__e", "unmount"] as const) {
  const step = steps[name];
  steps[name] = (...args) => {
    mayHaveNewHtml = true;
    step?.(...args);
  };
}

steps.__r = (element) => {
  if (mayHaveNewHtml || hasInstantHtml) {
    mayHaveNewHtml = false;
    const isTaken = CALLED.some((name) => !(document[name] instanceof Function));
    if (isTaken || !(document.head instanceof HTMLHeadElement))
      giveBackNames(Reflect.get(Document.prototype, "documentElement", document));
  }
  beforeRender?.(element);
};

steps.diffed = (element) => {
  const { dangerouslySetInnerHTML: content, is } = element.props as {
    dangerouslySetInnerHTML?: { __html: string };
    is?: string;
  };
  const { type, __e: holder } = element;
  if (content || is || type === "script" || (typeof type === "string" && type.includes("-"))) hasInstantHtml = true;
  if (content && holder && holder._bjHtml !== content.__html) {
    holder._bjHtml = content.__html;
    giveBackNames(holder);
  }
  diffed?.(element);
};
