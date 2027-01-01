import type { DevErrorReport } from "../core/dev-error";

/** A script in the page itself. Bloodjet's own markers are scripts the browser doesn't run. */
const BODY_SCRIPT = 'script:not([type="bj"])';

/** The server sends this function as text, so what it needs comes as an argument. */
export function liveReload(reloadPage: () => void, devUrl = "/_bloodjet/dev.js") {
  const page = document.documentElement;
  const failed = page.dataset.bloodjetError;
  const assetBase = devUrl.slice(0, -6);
  const [visit] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  let current = failed ?? (visit?.serverTiming?.find(({ name }) => name === "bloodjet")?.description || undefined);
  const domParser = typeof DOMParser === "function" ? new DOMParser() : null;
  const parse = (html: string) => {
    const root = (domParser ?? new DOMParser()).parseFromString(html, "text/html").documentElement;
    // The script that adds those of the page has their tags in its text, see `sealScripts`.
    const adding = root.querySelector<HTMLScriptElement>("head [data-bj-scripts]");
    if (adding) adding.outerHTML = JSON.parse(adding.text.slice(adding.text.lastIndexOf('("') + 1, -1));
    return root;
  };
  const visitorOf = ({ ownerDocument: { firstChild } }: HTMLElement) =>
    firstChild?.nodeType === 8 && firstChild.nodeValue;
  const activeTheme = (globalThis as { __bloodjetTheme?: { attr?: string } }).__bloodjetTheme;
  const snapshotPage = () => {
    const copy = page.cloneNode(true) as HTMLElement;
    copy.removeAttribute("data-bj-loading");
    copy.removeAttribute("aria-busy");
    if (activeTheme) {
      copy.removeAttribute("style");
      copy.removeAttribute("class");
      if (activeTheme.attr) copy.removeAttribute(activeTheme.attr);
    }
    return copy;
  };
  let sourceElement: HTMLElement = snapshotPage();
  let sourcePath = location.pathname;
  type EnhEntry = { sig: string; tpl: HTMLElement; host: HTMLElement | null };
  const captureEnh = () =>
    [...document.body.querySelectorAll<HTMLElement>("script[data-e]")].map((tpl) => {
      const host = tpl.nextElementSibling as HTMLElement | null;
      if (host) host.setAttribute("data-bj-eh", "");
      return { sig: islandSig(tpl), tpl, host };
    });

  /** The error for an issue or an AI. All of it comes from files and requests, so nothing in it may end the block. */
  function errorAsMarkdown({ kind, text, versions }: DevErrorReport) {
    const facts = `Page: ${location.pathname}\n\n${text}`;
    let fence = "```";
    while (facts.includes(fence)) fence += "`";
    return `${kind === "build" ? "Build" : "Runtime"} error in development (${versions})\n\n${fence}text\n${facts}\n${fence}\n`;
  }

  function styleError(box: HTMLElement, report: DevErrorReport) {
    const { title, files, source, fix = "", text } = report;
    const host = document.createElement("div");
    if (!host.attachShadow) return;
    const root = host.attachShadow({ mode: "open" });
    box.replaceChildren(host);
    box.style.cssText =
      "all:initial;color-scheme:light dark;position:fixed;inset:0;z-index:2147483647;overflow:auto;overscroll-behavior:contain";
    box.role = "alert";
    const sheet = new CSSStyleSheet();
    // A <style> would need the permission of Site.csp.
    sheet.replaceSync(`
:host{all:initial;display:block;box-sizing:border-box;min-height:100%;padding:0 6vw 64px;overflow-wrap:anywhere;
color-scheme:light dark;background:light-dark(#edf1f1,#0d1114);color:light-dark(#141d23,#f3f4f1);
--accent:light-dark(#971329,#bf122b);--rule:1px solid light-dark(#bfc9cc,#394347);--muted:light-dark(#48565d,#bcc6cc);
--mono:ui-monospace,SFMono-Regular,Consolas,monospace;font:16px/1.5 system-ui;text-align:start}
main{max-width:1120px;margin:auto}
header,footer,strong{display:flex;align-items:center;gap:12px}
header,footer{justify-content:space-between;padding:clamp(16px,3.5vh,36px) 0}
header{border-bottom:var(--rule)}
strong{font-size:21px;letter-spacing:-.04em}
svg{color:var(--accent)}
button{display:inline-flex;align-items:center;gap:.65em;font:600 15px system-ui;cursor:pointer;color:inherit;border:none;border-radius:7px;padding:12px 0;background:none}
header button{background:light-dark(#1c272d,#edf1f1);color:light-dark(white,#12181b);padding:12px 18px}
button:hover{opacity:.8}button:focus-visible,[tabindex]:focus-visible{outline:2px solid;outline-offset:4px}
h1{font-size:clamp(31px,4.4vw,72px);line-height:1.07;letter-spacing:-.04em;font-weight:550;margin:clamp(32px,7vh,84px) 0 clamp(32px,6vh,76px);text-wrap:balance}
h1.long{font-size:clamp(24px,2.6vw,42px);line-height:1.21;text-wrap:pretty}
code{white-space:pre-line;font:600 clamp(14px,1.25vw,19px)/1.6 var(--mono)}
pre{font:clamp(13px,1.35vw,21px)/1.85 var(--mono);tab-size:2;margin:14px 0 0;border-block:var(--rule);padding:20px 0;overflow:auto;background:light-dark(#f8faf9,#171d21)}
section{width:max-content;min-width:100%}
section>span{display:block;padding-inline-end:1.4em}
i{display:inline-block;box-sizing:border-box;text-align:end;padding:0 1.3em;color:var(--muted);user-select:none;font-style:normal}
.mark{box-shadow:inset 4px 0 var(--accent);background:light-dark(#f9e5e6,#3c1820)}
.mark i{color:inherit;font-weight:bold}
u{text-decoration:underline wavy var(--accent);text-underline-offset:.24em}
.string{color:light-dark(#775016,#dfbe84)}
.keyword{color:light-dark(#225699,#91c4ec)}
p{font-size:clamp(16px,1.35vw,21px);margin:0;text-wrap:pretty}
footer button{flex-shrink:0}
footer button:before{content:"+";font:20px var(--mono)}
footer [aria-expanded=true]:before{content:"−"}
#trace{white-space:pre;overflow:auto;padding-bottom:12px;font:14px/1.75 var(--mono);color:var(--muted)}
@media(max-width:650px){footer{align-items:start;flex-direction:column}header button{font-size:14px;padding:11px 13px}i{padding:0 1em}pre{margin-inline:-6vw}#trace{margin-inline-end:-6vw}strong{gap:7px;font-size:18px}}
@media(prefers-reduced-motion:no-preference){button{transition:opacity .2s}}`);
    root.adoptedStyleSheets = [sheet];
    root.innerHTML = `<main>
<header><strong><svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="9" stroke="currentColor" stroke-width="13" stroke-dasharray="1.5 .86" fill="none"/></svg>Bloodjet</strong><button>Copy error</button></header>
<h1></h1><code></code><pre tabindex="0" aria-label="Source code"><section></section></pre>
<footer><p></p><button aria-controls="trace" aria-expanded="false">Full error</button></footer>
<div id="trace" tabindex="0" hidden></div></main>`;

    const heading = root.querySelector("h1")!;
    heading.textContent = title.replace(/^Error: /, "");
    if (title.length > 96) heading.className = "long";
    const [file, ...others] = files;
    const place = source ? `${file}:${source.line}:${source.column}` : file;
    root.querySelector("code")!.textContent = [place, ...others].join("\n");
    root.querySelector("p")!.textContent = fix;

    const block = root.querySelector("pre")!;
    const section = root.querySelector("section")!;
    const lines = source?.code.split("\n") ?? [];
    const indent = Math.min(...lines.filter((line) => line.trim()).map((line) => line.search(/\S/)));
    for (const [index, line] of lines.entries()) {
      const lineNumber = source!.firstLine + index;
      const row = document.createElement("span");
      const number = document.createElement("i");
      number.textContent = String(lineNumber);
      row.append(number);
      const marked = lineNumber === source!.line;
      if (marked) row.className = "mark";
      const caret = marked ? source!.column - 1 - indent : -1;
      const tokens = line
        .slice(indent)
        .split(
          /("[^"]*"|'[^']*'|\b(?:async|await|const|export|default|from|function|import|let|new|return|throw|type)\b|<\/?[\w.]+)/g,
        );
      let offset = 0;
      for (const [i, token] of tokens.entries()) {
        const node = document.createElement("span");
        if (i % 2) node.className = /^["']/.test(token) ? "string" : "keyword";
        const pos = caret - offset;
        if (pos >= 0 && pos < token.length) {
          const at = document.createElement("u");
          const word = /^\w*/.exec(token.slice(pos))![0];
          const end = pos + Math.max(source!.length, word.length);
          at.textContent = token.slice(pos, end);
          node.append(token.slice(0, pos), at, token.slice(end));
        } else node.textContent = token;
        offset += token.length;
        row.append(node);
      }
      section.append(row);
    }
    block.hidden = !section.childElementCount;
    requestAnimationFrame(() => {
      const at = block.querySelector("u");
      if (at)
        block.scrollLeft = Math.max(0, at.getBoundingClientRect().left - block.getBoundingClientRect().right + 56);
    });
    const [copy, toggle] = root.querySelectorAll("button");
    const trace = root.getElementById("trace")!;
    trace.textContent = text;
    toggle.onclick = () => {
      trace.hidden = !trace.hidden;
      toggle.ariaExpanded = String(!trace.hidden);
    };
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(errorAsMarkdown(report));
        copy.textContent = "Copied";
      } catch {
        trace.hidden = false;
        toggle.ariaExpanded = "true";
        getSelection()?.selectAllChildren(trace);
        copy.textContent = "Select and copy";
      }
      setTimeout(() => {
        copy.textContent = "Copy error";
      }, 2000);
    };
  }

  function overlay(error?: DevErrorReport) {
    if (!error && failed !== undefined) return;
    document.getElementById("bloodjet-error")?.remove();
    const inspector = document.getElementById("bloodjet-dev-panel");
    if (inspector) inspector.style.display = error ? "none" : "";
    if (!error) return;
    const box = document.createElement("pre");
    box.id = "bloodjet-error";
    box.textContent = error.text;
    styleError(box, error);
    document.body.append(box);
  }
  const failure = failed === undefined ? null : document.querySelector<HTMLElement>("#bloodjet-error[data-report]");
  if (failure) styleError(failure, JSON.parse(failure.dataset.report!) as DevErrorReport);

  const styleHref = (el: Element) =>
    el.getAttribute("href") ?? el.getAttribute("data-bloodjet-live-css") ?? el.getAttribute("data-bloodjet-css") ?? "";
  const styles = (root: Element) => [
    ...root.querySelectorAll<HTMLElement>(
      `link[rel="stylesheet"][href^="${assetBase}"],` +
        `style[data-bloodjet-live-css^="${assetBase}"],style[data-bloodjet-css]`,
    ),
  ];
  const isInlinedStyle = (el: Element) => el.tagName.toLowerCase() === "style" && el.hasAttribute("data-bloodjet-css");
  const blankStyleNode = (el: Element) => {
    if (isInlinedStyle(el)) {
      el.textContent = "";
      el.setAttribute("data-bloodjet-css", "");
    } else if (el.tagName.toLowerCase() === "style") {
      const link = document.createElement("link");
      link.setAttribute("rel", "stylesheet");
      link.setAttribute("href", "");
      el.after(link);
      el.remove();
    } else {
      el.setAttribute("href", "");
    }
  };
  const hasPublicStyle = () => !!page.querySelector(`link[rel="stylesheet"][href^="/"]:not([href^="${assetBase}"])`);
  const entryEl = (root: Element) =>
    [
      ...root.querySelectorAll<HTMLScriptElement>(`script[type="module"][src^="${assetBase}"]:not([src$="/dev.js"])`),
    ].find((el) => !el.hasAttribute("data-bj-nav")) ?? null;
  const entry = (root: Element) => entryEl(root)?.getAttribute("src");
  const attrSignature = (el: Element) =>
    [...el.attributes]
      .map((attr) => `${attr.name}=${attr.value}`)
      .sort()
      .join("\0");
  const islandSig = (element: Element) =>
    ["data-island", "data-e", "data-scope", "data-props"].map((attr) => element.getAttribute(attr) ?? "").join("\0");
  let liveEnh: EnhEntry[] = document.body ? captureEnh() : [];
  const propsBagsSig = (root: Element) =>
    [...root.querySelectorAll("script[data-bj-p]")]
      .map((el) => `${el.getAttribute("data-bj-p") ?? ""}=${el.getAttribute("data-props") ?? ""}`)
      .sort()
      .join("\0");

  type MarkerRange = { key: string; start: Comment; end: Comment };
  function topMarkerRanges(root: Element): MarkerRange[] {
    if (typeof document.createTreeWalker !== "function") return [];
    const walker = document.createTreeWalker(root, 128);
    const ranges: MarkerRange[] = [];
    const stack: Comment[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = (node as Comment).data;
      if (text.startsWith("$i:")) {
        stack.push(node as Comment);
      } else if (text === "/$i" && stack.length) {
        const start = stack.pop()!;
        if (!stack.length && start.parentNode === node.parentNode) {
          ranges.push({ key: start.data, start, end: node as Comment });
        }
      }
    }
    return ranges;
  }

  type SignatureKey = "outline" | "headOutline" | "attrSignature" | "propsBags";
  const signatureCache = new WeakMap<HTMLElement, Partial<Record<SignatureKey, string>>>();
  const cachedSignature = (root: HTMLElement, key: SignatureKey, compute: (el: HTMLElement) => string) => {
    let entry = signatureCache.get(root);
    if (!entry) {
      entry = {};
      signatureCache.set(root, entry);
    }
    return (entry[key] ??= compute(root));
  };

  function stripCommentIslands(root: HTMLElement) {
    for (const { start, end } of topMarkerRanges(root)) {
      while (start.nextSibling && start.nextSibling !== end) start.nextSibling.remove();
    }
  }

  function clearElementContentAndAttrs(element: Element) {
    element.textContent = "";
    for (let i = element.attributes.length - 1; i >= 0; i--) {
      element.removeAttribute(element.attributes[i].name);
    }
  }

  function outline(root: HTMLElement) {
    const copy = root.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll('[id="bloodjet-dev-panel"],link[rel="modulepreload"]')) el.remove();
    for (const el of copy.querySelectorAll("[data-island],[data-e],[data-bj-p],noscript")) el.textContent = "";
    stripCommentIslands(copy);
    for (const el of styles(copy)) blankStyleNode(el);
    for (const el of copy.querySelectorAll(`[src^="${assetBase}"][type="module"]`)) el.removeAttribute("src");
    return copy.outerHTML;
  }

  function headOutline(root: HTMLElement) {
    const head = root.querySelector("head");
    if (!head) return "";
    const copy = head.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll(
      'title,link[rel="modulepreload"],script[type="speculationrules"]:not([src])',
    ))
      el.remove();
    for (const el of styles(copy)) blankStyleNode(el);
    for (const el of copy.querySelectorAll(`script[type="module"][src^="${assetBase}"]`)) {
      if (!el.getAttribute("src")?.endsWith("/dev.js")) el.setAttribute("src", "");
    }
    for (const el of copy.querySelectorAll("meta[content]")) {
      if (el.hasAttribute("name") || el.hasAttribute("property")) el.setAttribute("content", "");
    }
    const elems = copy.children
      ? [...copy.children]
      : ([...copy.childNodes].filter((n) => "outerHTML" in n) as Element[]);
    return elems
      .map((el) => el.outerHTML)
      .sort()
      .join("");
  }

  function staticOutline(root: HTMLElement, hasMarkers = true, hasEnh = true) {
    const body = root.querySelector("body");
    if (!body) return "";
    const copy = body.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll('#bloodjet-error,[aria-live="polite"][role="status"],[data-bj-p]')) {
      el.remove();
    }
    if (hasEnh) {
      for (const tpl of copy.querySelectorAll("script[data-e]")) {
        if (tpl.nextElementSibling) clearElementContentAndAttrs(tpl.nextElementSibling);
        tpl.remove();
      }
      for (const el of copy.querySelectorAll("[data-bj-eh]")) clearElementContentAndAttrs(el);
    }
    for (const el of copy.querySelectorAll("[data-island],[data-e],noscript")) el.textContent = "";
    for (const el of copy.querySelectorAll("details,dialog")) el.removeAttribute("open");
    if (hasMarkers) stripCommentIslands(copy);
    return copy.outerHTML;
  }

  function syncStyles(liveStyles: HTMLElement[], nextStyles: HTMLElement[]): string | null {
    for (let i = 0; i < liveStyles.length; i++) {
      const currentStyle = liveStyles[i];
      const nextStyle = nextStyles[i];
      if (isInlinedStyle(currentStyle) && isInlinedStyle(nextStyle)) {
        void swapInlined(currentStyle, styleHref(nextStyle), nextStyle.textContent!);
      } else if (isInlinedStyle(currentStyle) !== isInlinedStyle(nextStyle)) {
        return "stylesheet delivery mode changed";
      } else {
        void swapLink(currentStyle, styleHref(nextStyle));
      }
    }
    return null;
  }

  /** Site.csp allows the styles that came with the page by their hash, so new ones may need a file. */
  async function swapInlined(style: HTMLElement, href: string, css: string) {
    if (style.textContent !== css) {
      style.textContent = css;
      if (style.isConnected && href && !(style as HTMLStyleElement).sheet) return swapLink(style, href);
    }
    style.setAttribute("data-bloodjet-css", href);
  }

  /** Resolves once the new stylesheet applies. */
  async function swapLink(link: HTMLElement, href: string, inlineCss?: string) {
    if (styleHref(link) === href) return;
    const nonce = link.getAttribute("nonce") || page.querySelector("[nonce]")?.getAttribute("nonce") || "";
    if (inlineCss !== undefined) {
      const style = document.createElement("style");
      style.setAttribute("data-bloodjet-live-css", href);
      if (nonce) style.setAttribute("nonce", nonce);
      style.textContent = inlineCss;
      link.after(style);
      if (style.sheet) return void link.remove();
      // Site.csp doesn't allow it.
      style.remove();
    }
    const fresh = document.createElement("link") as HTMLLinkElement;
    fresh.setAttribute("rel", "stylesheet");
    if (nonce) fresh.setAttribute("nonce", nonce);
    await new Promise<void>((done) => {
      fresh.onload = () => (link.remove(), done());
      fresh.onerror = () => (fresh.remove(), done());
      // A navigation can remove the link before it loads, and later edits still have to show.
      setTimeout(done, 1000);
      fresh.setAttribute("href", href);
      link.after(fresh);
    });
  }

  function patchBody(before: HTMLElement, after: HTMLElement): string | null {
    const nextBody = after.querySelector("body");
    if (!nextBody || !document.body) return "document body changed";
    if (
      cachedSignature(before, "attrSignature", attrSignature) !== cachedSignature(after, "attrSignature", attrSignature)
    )
      return "html attributes changed";
    if (cachedSignature(before, "headOutline", headOutline) !== cachedSignature(after, "headOutline", headOutline))
      return "head elements changed";
    if (document.body.querySelector(BODY_SCRIPT) || nextBody.querySelector(BODY_SCRIPT)) {
      return "inline body script changed";
    }

    const liveIslands = [...document.body.querySelectorAll<HTMLElement>("[data-island]")];
    const nextIslands = [...nextBody.querySelectorAll<HTMLElement>("[data-island]")];
    if (liveIslands.length !== nextIslands.length) return "island count changed";
    const bucketize = <T>(items: T[], keyOf: (item: T) => string) => {
      const map = new Map<string, T[]>();
      for (const item of items) {
        const key = keyOf(item);
        const list = map.get(key);
        if (list) list.push(item);
        else map.set(key, [item]);
      }
      return map;
    };
    const liveBuckets = bucketize(liveIslands, islandSig);
    const matchedEl = new Map<HTMLElement, HTMLElement>();
    for (const placeholder of nextIslands) {
      const list = liveBuckets.get(islandSig(placeholder));
      if (!list?.length) return "island props or order changed";
      matchedEl.set(placeholder, list.shift()!);
    }
    const nextEnh = [...nextBody.querySelectorAll<HTMLElement>("script[data-e]")];
    const activeEnh = liveEnh.filter((entry) => entry.tpl.isConnected || entry.host?.isConnected);
    if (activeEnh.length !== nextEnh.length) return "island count changed";
    const enhBuckets = bucketize(activeEnh, (entry) => entry.sig);
    const skipNextEnh = new Set<Element>();
    for (const placeholder of nextEnh) {
      const list = enhBuckets.get(islandSig(placeholder));
      if (!list?.length) return "island props or order changed";
      const match = list.shift()!;
      if (match.tpl.isConnected) matchedEl.set(placeholder, match.tpl);
      else skipNextEnh.add(placeholder);
      const nextHost = placeholder.nextElementSibling as HTMLElement | null;
      if (nextHost && match.host) matchedEl.set(nextHost, match.host);
    }

    if (cachedSignature(before, "propsBags", propsBagsSig) !== cachedSignature(after, "propsBags", propsBagsSig)) {
      return "island props or order changed";
    }
    const liveRanges = topMarkerRanges(document.body);
    const nextRanges = topMarkerRanges(nextBody);
    if (liveRanges.length !== nextRanges.length) return "island count changed";
    const rangeBuckets = bucketize(liveRanges, (range) => range.key);
    const matchedRange = new Map<Comment, { live: MarkerRange; nextEnd: Comment }>();
    for (const nextRange of nextRanges) {
      const list = rangeBuckets.get(nextRange.key);
      if (!list?.length) return "island props or order changed";
      matchedRange.set(nextRange.start, { live: list.shift()!, nextEnd: nextRange.end });
    }

    const liveStyles = styles(page);
    const nextStyles = styles(after);
    if (liveStyles.length !== nextStyles.length) return "stylesheet count changed";

    const nextTitle = after.querySelector("title")?.textContent;
    if (nextTitle != null && document.title !== nextTitle) document.title = nextTitle;
    const liveHead = page.querySelector("head");
    const nextHead = after.querySelector("head");
    if (liveHead && nextHead) {
      const liveMetas = [...liveHead.querySelectorAll("meta[content]")];
      const nextMetas = [...nextHead.querySelectorAll("meta[content]")];
      if (liveMetas.length === nextMetas.length) {
        for (let i = 0; i < liveMetas.length; i++) {
          const val = nextMetas[i].getAttribute("content") ?? "";
          if (liveMetas[i].getAttribute("content") !== val) liveMetas[i].setAttribute("content", val);
        }
      }
    }
    const syncAttrs = (liveElement: Element, nextElement: Element) => {
      const liveAttrs = liveElement.attributes;
      const nextAttrs = nextElement.attributes;
      if (!liveAttrs.length && !nextAttrs.length) return;
      const tag = liveElement.tagName.toLowerCase();
      const keepOpen = tag === "details" || tag === "dialog";
      for (let i = liveAttrs.length - 1; i >= 0; i--) {
        const name = liveAttrs[i].name;
        if (keepOpen && name === "open" && !nextElement.hasAttribute("open")) continue;
        if (!nextElement.hasAttribute(name)) liveElement.removeAttribute(name);
      }
      for (let i = 0; i < nextAttrs.length; i++) {
        const attr = nextAttrs[i];
        if (liveElement.getAttribute(attr.name) !== attr.value) liveElement.setAttribute(attr.name, attr.value);
      }
    };
    syncAttrs(document.body, nextBody);

    const liveSlices = new Map<Comment, Node[]>();
    const liveSliceStartSet = new Set<Node>();
    for (const { live } of matchedRange.values()) {
      const slice: Node[] = [live.start];
      for (let cur = live.start.nextSibling; cur; cur = cur.nextSibling) {
        slice.push(cur);
        if (cur === live.end) break;
      }
      liveSlices.set(live.start, slice);
      liveSliceStartSet.add(live.start);
    }
    const matchedLiveEls = new Set<HTMLElement>(matchedEl.values());

    const canMorph = typeof document.body.insertBefore === "function";
    type ActiveSnap = { el: HTMLElement; id: string; start?: number | null; end?: number | null; dir?: string | null };
    const rawActive = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const activeSnap: ActiveSnap | null =
      rawActive && rawActive !== document.body && document.body.contains?.(rawActive)
        ? {
            el: rawActive,
            id: rawActive.id || "",
            start: "selectionStart" in rawActive ? (rawActive as HTMLInputElement).selectionStart : undefined,
            end: "selectionEnd" in rawActive ? (rawActive as HTMLInputElement).selectionEnd : undefined,
            dir: "selectionDirection" in rawActive ? (rawActive as HTMLInputElement).selectionDirection : undefined,
          }
        : null;
    const winScroll: [number, number] =
      typeof window !== "undefined" ? [window.scrollX ?? 0, window.scrollY ?? 0] : [0, 0];
    type SavedElementState = {
      open?: boolean;
      value?: string;
      checked?: boolean;
      selectedOptions?: boolean[];
      scroll?: [number, number];
    };
    const savedById = new Map<string, SavedElementState>();
    if (canMorph) {
      for (const element of document.body.querySelectorAll<HTMLElement>("[id]")) {
        const tag = element.tagName.toLowerCase();
        const savedState: SavedElementState = {};
        if ((tag === "details" || tag === "dialog") && (element as HTMLDetailsElement).open) savedState.open = true;
        if (tag === "input") {
          const input = element as HTMLInputElement;
          if (input.type === "checkbox" || input.type === "radio") savedState.checked = input.checked;
          else savedState.value = input.value;
        } else if (tag === "textarea") {
          savedState.value = (element as HTMLTextAreaElement).value;
        } else if (tag === "select") {
          savedState.selectedOptions = [...(element as HTMLSelectElement).options].map((option) => option.selected);
        }
        if (element.scrollTop || element.scrollLeft) savedState.scroll = [element.scrollLeft, element.scrollTop];
        if (
          savedState.open ||
          savedState.value !== undefined ||
          savedState.checked !== undefined ||
          savedState.selectedOptions ||
          savedState.scroll
        ) {
          savedById.set(element.id, savedState);
        }
      }
    }

    const styleError = syncStyles(liveStyles, nextStyles);
    if (styleError) return styleError;

    const hasLiveIslands = matchedEl.size > 0 || matchedRange.size > 0;

    type Unit =
      | { kind: "range"; start: Comment; nodes: Node[] }
      | { kind: "island"; el: HTMLElement }
      | { kind: "node"; node: ChildNode };

    const toUnits = (parent: Node, isNext: boolean): Unit[] => {
      const units: Unit[] = [];
      const children = [...parent.childNodes];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (
          child.nodeType === 1 &&
          ((child as Element).hasAttribute("data-bj-p") || (isNext && skipNextEnh.has(child as Element)))
        ) {
          continue;
        }
        if (child.nodeType === 8) {
          if (isNext) {
            const rangeMatch = matchedRange.get(child as Comment);
            if (rangeMatch) {
              units.push({
                kind: "range",
                start: rangeMatch.live.start,
                nodes: liveSlices.get(rangeMatch.live.start)!,
              });
              while (i < children.length && children[i] !== rangeMatch.nextEnd) i++;
              continue;
            }
          } else if (liveSliceStartSet.has(child)) {
            const slice = liveSlices.get(child as Comment)!;
            units.push({ kind: "range", start: child as Comment, nodes: slice });
            const end = slice[slice.length - 1];
            while (i < children.length && children[i] !== end) i++;
            continue;
          }
        }
        const liveIsland = isNext
          ? matchedEl.get(child as HTMLElement)
          : matchedLiveEls.has(child as HTMLElement)
            ? (child as HTMLElement)
            : undefined;
        if (liveIsland) {
          units.push({ kind: "island", el: liveIsland });
          continue;
        }
        units.push({ kind: "node", node: child });
      }
      return units;
    };

    const cloneSingle = (child: ChildNode): Node => {
      if (!hasLiveIslands && typeof document.importNode === "function") return document.importNode(child, true);
      const copy = child.cloneNode(false);
      if (child.childNodes?.length) cloneChildren(child, copy as Element);
      return copy;
    };

    const cloneChildren = (parent: Node, target: Element) => {
      for (const unit of toUnits(parent, true)) {
        if (unit.kind === "range") target.append(...unit.nodes);
        else if (unit.kind === "island") target.append(unit.el);
        else if (
          (unit.node as Element).getAttribute?.("role") !== "status" ||
          (unit.node as Element).getAttribute?.("aria-live") !== "polite"
        ) {
          target.append(cloneSingle(unit.node));
        }
      }
    };

    const unitFirstNode = (unit: Unit | undefined): Node | null =>
      !unit ? null : unit.kind === "range" ? unit.nodes[0] : unit.kind === "island" ? unit.el : unit.node;

    const removeUnit = (unit: Unit) => {
      if (unit.kind === "node") (unit.node as ChildNode).remove();
    };

    const canMorphElement = (liveNode: ChildNode, nextNode: ChildNode): boolean => {
      if (liveNode.nodeType !== 1 || nextNode.nodeType !== 1) return false;
      const liveEl = liveNode as Element;
      const nextEl = nextNode as Element;
      return (
        liveEl.tagName === nextEl.tagName && (liveEl.getAttribute("id") ?? "") === (nextEl.getAttribute("id") ?? "")
      );
    };

    const morphChildren = (liveParent: Element, nextParent: Element) => {
      const liveChildren = liveParent.childNodes;
      const nextChildren = nextParent.childNodes;
      if (!liveChildren.length && !nextChildren.length) return;
      if (
        liveChildren.length === 1 &&
        nextChildren.length === 1 &&
        liveChildren[0].nodeType === 3 &&
        nextChildren[0].nodeType === 3
      ) {
        if (liveChildren[0].nodeValue !== nextChildren[0].nodeValue) {
          liveChildren[0].nodeValue = nextChildren[0].nodeValue;
        }
        return;
      }
      const liveUnits = toUnits(liveParent, false);
      const nextUnits = toUnits(nextParent, true);
      let liveIndex = 0;
      for (let nextIndex = 0; nextIndex < nextUnits.length; nextIndex++) {
        const nextUnit = nextUnits[nextIndex];
        const liveUnit = liveUnits[liveIndex];
        const anchor = unitFirstNode(liveUnit);

        if (nextUnit.kind !== "node") {
          const isSamePreservedUnit = (candidate: Unit | undefined) =>
            candidate?.kind === nextUnit.kind &&
            (nextUnit.kind === "range"
              ? candidate.kind === "range" && candidate.start === nextUnit.start
              : candidate.kind === "island" && candidate.el === nextUnit.el);
          if (isSamePreservedUnit(liveUnit)) {
            liveIndex++;
            continue;
          }
          const matchIndex = liveUnits.findIndex((candidate, idx) => idx > liveIndex && isSamePreservedUnit(candidate));
          if (matchIndex !== -1) {
            while (liveIndex < matchIndex) removeUnit(liveUnits[liveIndex++]);
            liveIndex++;
            continue;
          }
          if (nextUnit.kind === "range") {
            for (const node of nextUnit.nodes) liveParent.insertBefore(node, anchor);
          } else {
            liveParent.insertBefore(nextUnit.el, anchor);
          }
          continue;
        }

        if (liveUnit?.kind === "node") {
          if (
            liveUnit.node.nodeType === nextUnit.node.nodeType &&
            (liveUnit.node.nodeType === 3 || liveUnit.node.nodeType === 8)
          ) {
            if (liveUnit.node.nodeValue !== nextUnit.node.nodeValue) liveUnit.node.nodeValue = nextUnit.node.nodeValue;
            liveIndex++;
            continue;
          }
          if (canMorphElement(liveUnit.node, nextUnit.node)) {
            const liveEl = liveUnit.node as Element;
            const nextEl = nextUnit.node as Element;
            const tag = liveEl.tagName.toLowerCase();
            syncAttrs(liveEl, nextEl);
            if (tag === "textarea") {
              const textarea = liveEl as HTMLTextAreaElement;
              if (textarea.value === textarea.defaultValue) {
                const nextText = nextEl.textContent ?? "";
                if (textarea.textContent !== nextText) textarea.textContent = nextText;
              }
            } else {
              morphChildren(liveEl, nextEl);
            }
            liveIndex++;
            continue;
          }
          // Incompatible regular node: insert if liveUnit matches the next desired unit, else replace liveUnit in place.
          const lookaheadUnit = nextUnits[nextIndex + 1];
          if (lookaheadUnit?.kind === "node" && canMorphElement(liveUnit.node, lookaheadUnit.node)) {
            liveParent.insertBefore(cloneSingle(nextUnit.node), anchor);
          } else {
            liveParent.insertBefore(cloneSingle(nextUnit.node), anchor);
            removeUnit(liveUnit);
            liveIndex++;
          }
          continue;
        }
        // liveUnit is an island or undefined: insert static node before anchor without touching the island.
        liveParent.insertBefore(cloneSingle(nextUnit.node), anchor);
      }
      while (liveIndex < liveUnits.length) removeUnit(liveUnits[liveIndex++]);
    };

    if (canMorph) {
      morphChildren(document.body, nextBody);
      for (const [id, savedState] of savedById) {
        const element = document.getElementById(id);
        if (!element) continue;
        if (savedState.open && !(element as HTMLDetailsElement).open) (element as HTMLDetailsElement).open = true;
        if (savedState.checked !== undefined && (element as HTMLInputElement).checked !== savedState.checked) {
          (element as HTMLInputElement).checked = savedState.checked;
        }
        if (savedState.value !== undefined && (element as HTMLInputElement).value !== savedState.value) {
          (element as HTMLInputElement).value = savedState.value;
        }
        if (savedState.selectedOptions) {
          const options = (element as HTMLSelectElement).options;
          savedState.selectedOptions.forEach((selected, index) => {
            if (options[index] && options[index].selected !== selected) options[index].selected = selected;
          });
        }
        if (
          savedState.scroll &&
          (element.scrollLeft !== savedState.scroll[0] || element.scrollTop !== savedState.scroll[1])
        ) {
          element.scrollLeft = savedState.scroll[0];
          element.scrollTop = savedState.scroll[1];
        }
      }
      if (activeSnap) {
        const target = activeSnap.el.isConnected
          ? activeSnap.el
          : activeSnap.id
            ? document.getElementById(activeSnap.id)
            : null;
        if (target && document.activeElement !== target) {
          target.focus({ preventScroll: true });
          if (activeSnap.start != null && activeSnap.end != null && "setSelectionRange" in target) {
            try {
              (target as HTMLInputElement).setSelectionRange(
                activeSnap.start,
                activeSnap.end,
                (activeSnap.dir as "forward" | "backward" | "none" | undefined) ?? undefined,
              );
            } catch {}
          }
        }
      }
      if (typeof window !== "undefined" && (window.scrollX !== winScroll[0] || window.scrollY !== winScroll[1])) {
        window.scrollTo(winScroll[0], winScroll[1]);
      }
    } else {
      const nextFragment = document.createElement("div");
      cloneChildren(nextBody, nextFragment);
      document.body.replaceChildren(...[...nextFragment.childNodes]);
    }
    const hasMarkers = liveRanges.length > 0 || nextRanges.length > 0;
    const hasEnh = activeEnh.length > 0 || nextEnh.length > 0;
    if (staticOutline(page, hasMarkers, hasEnh) !== staticOutline(after, hasMarkers, hasEnh)) {
      return "static DOM verification mismatch";
    }
    return null;
  }

  let running = false;
  let queued = false;
  let publicChanged = false;
  let lastPub: number | undefined;
  let activeSocket: WebSocket | undefined;
  let pendingPush: { path: string; html: string } | null = null;
  type ScriptSwap = [string, string, string[]?];
  type BloodjetGlobal = {
    $bloodjet?: {
      update(url: string): Promise<string | null>;
      holds(ids: string[]): boolean;
      patch(url: string): Promise<string | null>;
    };
  };

  const sendSocketMessage = (payload: Record<string, string>) => {
    if (activeSocket?.readyState === 1) activeSocket.send(JSON.stringify(payload));
  };
  function notifyAndReload(reason: string) {
    if (reason) sendSocketMessage({ reloadReason: reason });
    reloadPage();
  }
  function forwardClientError(text: string) {
    if (text) sendSocketMessage({ clientError: text.slice(0, 800) });
  }
  const notifyDevUpdate = () => {
    (globalThis as { __bloodjetNav?: { invalidate?: () => void } }).__bloodjetNav?.invalidate?.();
    if (typeof dispatchEvent === "function") dispatchEvent(new Event("bloodjet:dev-update"));
  };
  if (typeof addEventListener === "function") {
    addEventListener("bloodjet:nav", (ev: Event) => {
      for (const el of page.querySelectorAll("style[data-bloodjet-live-css]")) el.remove();
      const html = (ev as CustomEvent<{ html?: string }>).detail?.html;
      if (html) sourceElement = parse(html);
      sourcePath = location.pathname;
      liveEnh = captureEnh();
    });
    addEventListener("error", (event: ErrorEvent) => {
      const loc = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : "";
      forwardClientError(event.error?.stack || `${event.message || "Error"}${loc}`);
    });
    addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      forwardClientError(reason?.stack || String(reason ?? "Unhandled rejection"));
    });
  }

  async function applyFastCss(pairs: [string, string, string?][]) {
    const replacements = new Map(pairs.map(([oldHref, nextHref, inlineCss]) => [oldHref, { nextHref, inlineCss }]));
    const loading: Promise<void>[] = [];
    const applyToRoot = (root: HTMLElement, isLiveDocument: boolean) => {
      let swappedAny = false;
      for (const link of styles(root)) {
        const replacement = replacements.get(styleHref(link));
        if (!replacement) continue;
        if (isInlinedStyle(link) && replacement.inlineCss !== undefined) {
          loading.push(swapInlined(link, replacement.nextHref, replacement.inlineCss));
        } else if (isLiveDocument) {
          loading.push(swapLink(link, replacement.nextHref, replacement.inlineCss));
        } else {
          link.setAttribute("href", replacement.nextHref);
        }
        swappedAny = true;
      }
      return swappedAny;
    };
    const swapped = applyToRoot(page, true);
    if (swapped) {
      applyToRoot(sourceElement, false);
      signatureCache.delete(sourceElement);
      await Promise.all(loading);
      notifyDevUpdate();
    }
    return swapped;
  }

  async function applyFastHmr(pairs: ScriptSwap[], cssPairs?: [string, string, string?][]) {
    if (cssPairs?.length) await applyFastCss(cssPairs);
    const prev = sourceElement;
    const scriptNode = entryEl(page);
    const currentUrl = scriptNode?.getAttribute("src") ?? entry(prev);
    if (!currentUrl) return true;
    const swap = pairs.find(([oldUrl]) => oldUrl === currentUrl);
    if (!swap) return false;
    const { $bloodjet } = globalThis as BloodjetGlobal;
    if (!$bloodjet) return (notifyAndReload("refresh runtime not loaded"), true);
    let [, nextUrl] = swap;
    if (swap[2]) {
      if ($bloodjet.holds(swap[2])) {
        const failed = await $bloodjet.patch(nextUrl);
        if (failed) notifyAndReload(failed);
        else notifyDevUpdate();
        return true;
      }
      // Part of the edit is in a file this page hasn't loaded yet, so it needs the whole bundle.
      const response = await fetch(location.href);
      const whole = response.ok && response.headers.has("X-Bloodjet-Page") && entry(parse(await response.text()));
      if (!whole) return false;
      nextUrl = whole;
    }
    const reason = await $bloodjet.update(nextUrl);
    if (reason) return (notifyAndReload(reason), true);
    scriptNode?.setAttribute("src", nextUrl);
    entryEl(prev)?.setAttribute("src", nextUrl);
    signatureCache.delete(prev);
    sourceElement = prev;
    notifyDevUpdate();
    return true;
  }

  async function update() {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      do {
        queued = false;
        const reloadPublic = publicChanged;
        publicChanged = false;
        if (failed !== undefined) return notifyAndReload("recovered from error");
        if (reloadPublic && hasPublicStyle()) return notifyAndReload("public stylesheet changed");
        if (sourcePath !== location.pathname) {
          sourceElement = snapshotPage();
          sourcePath = location.pathname;
          liveEnh = captureEnh();
        }
        const before = sourceElement;
        const pushed = pendingPush;
        pendingPush = null;
        let nextHtml: string;
        if (pushed && pushed.path === location.pathname && !location.search) {
          nextHtml = pushed.html;
        } else {
          const res = await fetch(location.href);
          if (!res.ok) return notifyAndReload(`page returned HTTP ${res.status}`);
          // This function reaches the browser as text, so it can't share `fitsOpenPage`.
          const isElsewhere = res.redirected && !res.url.startsWith(`${location.origin}/`);
          if (isElsewhere || !res.headers.has("X-Bloodjet-Page"))
            return notifyAndReload("page now answers with its own HTML");
          nextHtml = await res.text();
        }
        const after = parse(nextHtml);
        // Somebody may have signed in or out in another tab, see `visitorComment`.
        const visitor = visitorOf(after);
        if (visitor && visitor !== visitorOf(page)) return notifyAndReload("page is for another visitor");
        const links = styles(page);
        const next = styles(after);
        if (next.length !== links.length) return notifyAndReload("stylesheet count changed");
        let patched = false;
        const hasBodyScript = Boolean(
          document.body?.querySelector(BODY_SCRIPT) || after.querySelector("body")?.querySelector(BODY_SCRIPT),
        );
        if (
          !hasBodyScript ||
          cachedSignature(before, "outline", outline) !== cachedSignature(after, "outline", outline)
        ) {
          const patchErr = patchBody(before, after);
          if (patchErr) return notifyAndReload(patchErr);
          patched = true;
        }
        const script = entry(after);
        if (script !== entry(page) || script !== entry(before)) {
          const { $bloodjet } = globalThis as BloodjetGlobal;
          if (!script || !$bloodjet) return notifyAndReload("island script changed without refresh runtime");
          const reason = await $bloodjet.update(script);
          if (reason) return notifyAndReload(reason);
          entryEl(page)?.setAttribute("src", script);
        }
        const nextBuild = after.querySelector('meta[name="bloodjet-build"]')?.getAttribute("content");
        if (nextBuild) page.querySelector('meta[name="bloodjet-build"]')?.setAttribute("content", nextBuild);
        const liveHead = page.querySelector("head");
        const nextHead = after.querySelector("head");
        if (liveHead && nextHead) {
          const liveSpec = [...liveHead.querySelectorAll('script[type="speculationrules"]:not([src])')];
          const nextSpec = [...nextHead.querySelectorAll('script[type="speculationrules"]:not([src])')];
          if (
            liveSpec.length !== nextSpec.length ||
            liveSpec.some((el, i) => el.textContent !== nextSpec[i]?.textContent)
          ) {
            for (const el of liveSpec) el.remove();
            for (const el of nextSpec) {
              const fresh = document.createElement("script");
              for (const a of [...el.attributes]) fresh.setAttribute(a.name, a.value);
              fresh.textContent = el.textContent;
              liveHead.appendChild(fresh);
            }
          }
        }
        sourceElement = after;
        notifyDevUpdate();
        if (!patched) {
          const styleError = syncStyles(links, next);
          if (styleError) return notifyAndReload(styleError);
        }
      } while (queued);
    } finally {
      running = false;
    }
  }

  let fastChain: Promise<void> = Promise.resolve();
  let fastPending = 0;
  const enqueue = (task: () => Promise<void>) => {
    fastPending++;
    fastChain = fastChain.then(task, task).finally(() => {
      fastPending--;
    });
  };

  const sendPath = () => sendSocketMessage({ path: location.pathname });
  if (typeof addEventListener === "function") addEventListener("bloodjet:nav", sendPath);
  function connect() {
    const socket = new WebSocket(new URL(devUrl, location.href));
    activeSocket = socket;
    socket.onopen = sendPath;
    socket.onmessage = (event) => {
      const { id, from, pub, error, css, hmr, path, html } = JSON.parse(event.data) as {
        id?: string;
        from?: string;
        pub?: number;
        error?: DevErrorReport;
        css?: [string, string, string?][];
        hmr?: ScriptSwap[];
        path?: string;
        html?: string;
      };
      if (error !== undefined) {
        pendingPush = null;
        overlay(error);
        return;
      }
      overlay();
      const pubMoved = lastPub !== undefined && pub !== undefined && pub !== lastPub;
      if (pub !== undefined) lastPub = pub;
      if (pubMoved) publicChanged = true;
      if (id === current && !pubMoved) return;
      // Each edit changes the build before it, so a tab that missed one takes the whole page instead.
      const isNext = from === current;
      current = id;
      pendingPush = typeof html === "string" && path === location.pathname && !location.search ? { path, html } : null;
      if (failed === undefined && !pubMoved && isNext) {
        if (hmr?.length) {
          enqueue(async () => {
            if (!(await applyFastHmr(hmr, css))) await update();
          });
          return;
        }
        if (css?.length) {
          enqueue(async () => {
            if (!(await applyFastCss(css))) await update();
          });
          return;
        }
      }
      if (fastPending > 0 || running) {
        enqueue(() => update());
      } else {
        // Start synchronously when idle to avoid a microtask hop, while chaining fastChain so subsequent HMR/CSS waits.
        fastPending++;
        fastChain = update().finally(() => {
          fastPending--;
        });
      }
    };
    socket.onclose = () => {
      if (activeSocket === socket) activeSocket = undefined;
      setTimeout(connect, 1000);
    };
  }
  connect();
}
