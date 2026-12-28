export function liveReload(devUrl = "/_bloodjet/dev.js") {
  const page = document.documentElement;
  const failed = page.dataset.bloodjetError;
  const assetBase = devUrl.slice(0, -6);
  const [visit] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  let current = failed ?? (visit?.serverTiming?.find(({ name }) => name === "bloodjet")?.description || undefined);
  const domParser = typeof DOMParser === "function" ? new DOMParser() : null;
  const parse = (html: string) => (domParser ?? new DOMParser()).parseFromString(html, "text/html").documentElement;
  const parsed = page.cloneNode(true) as HTMLElement;
  const activeTheme = (globalThis as { __bloodjetTheme?: { attr?: string } }).__bloodjetTheme;
  if (activeTheme) {
    parsed.removeAttribute("style");
    parsed.removeAttribute("class");
    if (activeTheme.attr) parsed.removeAttribute(activeTheme.attr);
  }
  let sourceElement: HTMLElement = parsed;
  type EnhEntry = { sig: string; tpl: HTMLElement; host: HTMLElement | null };
  const captureEnh = () =>
    [...document.body.querySelectorAll<HTMLElement>("template[data-e]")].map((tpl) => {
      const host = tpl.nextElementSibling as HTMLElement | null;
      if (host) host.setAttribute("data-bj-eh", "");
      return { sig: islandSig(tpl), tpl, host };
    });

  function styleError(box: HTMLElement) {
    box.style.cssText =
      "all:initial;position:fixed;inset:0;z-index:2147483647;margin:0;padding:clamp(22px,6vw,96px);overflow:auto;" +
      "scrollbar-color:#ff6983 #170d14;background:#170d14;color:#fffaf3;border-top:5px solid #bd002c;" +
      "font:15px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;text-align:start";
    box.tabIndex = 0;
    box.role = "alert";
    const raw = (box.textContent ?? "").trimEnd();
    const lines = raw.split(/\n\s*\n/)[0].split("\n");
    const message = lines.find((line) => /^\s*(?:\w*Error|error):/i.test(line)) ?? lines[0];
    const locationText = lines.find((line) => /:\d+:\d+\)?\s*$/.test(line))?.trim();
    const caret = lines.findIndex((line) => /^\s*\^+/.test(line));
    const sourceLine = caret > 0 ? lines.slice(caret - 1, caret + 1).join("\n") : "";
    const explicitFix = lines.find((line) => /^Fix:\s*/i.test(line))?.replace(/^Fix:\s*/i, "");
    const fix =
      explicitFix ??
      (/closing.*tag/i.test(message)
        ? "Use the same tag name on both sides of this element."
        : /cannot find|could not resolve|module not found/i.test(message)
          ? "Check the import path and filename casing. For a package, check package.json and run bun install."
          : /limits\.(?:js|transfer)/.test(message)
            ? "Check the page sizes in the build report. Move optional code into a deferred island."
            : /syntax|expected|unexpected|unterminated/i.test(message)
              ? "Check the marked expression and the line above it for an unclosed tag, quote or bracket."
              : /is not defined|can't find variable/i.test(message)
                ? "Check the name and its import in this file."
                : "Start at the first frame in your project. Save your changes to rebuild.");
    box.textContent = "";
    function row(text: string, css: string) {
      const node = document.createElement("span");
      node.style.cssText = "display:block;max-width:75rem;margin:0 auto 18px;" + css;
      node.textContent = text;
      box.append(node);
      return node;
    }
    row("Bloodjet  /  Development error", "color:#ff6983;font-weight:700");
    row(message.trim(), "font:750 clamp(24px,3vw,44px)/1.15 system-ui;letter-spacing:-.04em");
    if (locationText) row(locationText, "color:#ffb4c1");
    if (sourceLine) {
      const block = row(
        sourceLine,
        "padding:16px;box-sizing:border-box;border-inline-start:3px solid #ff6983;" +
          "background:#2c1822;overflow:auto;white-space:pre",
      );
      block.tabIndex = 0;
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          const marker = document.createRange();
          marker.selectNodeContents(block);
          marker.setStart(block.firstChild!, sourceLine.indexOf("^", sourceLine.indexOf("\n")));
          block.scrollLeft =
            marker.getBoundingClientRect().left - block.getBoundingClientRect().left - block.clientWidth / 2;
        });
      }
    }
    row(fix, "font:17px/1.55 system-ui");
    row(raw, "border-top:1px solid #ffffff30;padding-top:22px;color:#cec1c5;overflow:auto;white-space:pre").tabIndex =
      0;
  }

  function overlay(error?: string) {
    document.getElementById("bloodjet-error")?.remove();
    if (!error) return;
    const box = document.createElement("pre");
    box.id = "bloodjet-error";
    box.textContent = error;
    styleError(box);
    document.body.append(box);
  }
  if (failed !== undefined) styleError(document.querySelector("pre")!);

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
    [...root.querySelectorAll("template[data-bj-p]")]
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
    return copy.outerHTML;
  }

  function staticOutline(root: HTMLElement, hasMarkers = true, hasEnh = true) {
    const body = root.querySelector("body");
    if (!body) return "";
    const copy = body.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll('#bloodjet-error,[aria-live="polite"][role="status"],[data-bj-p]')) {
      el.remove();
    }
    if (hasEnh) {
      for (const tpl of copy.querySelectorAll("template[data-e]")) {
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
        if (currentStyle.textContent !== nextStyle.textContent) currentStyle.textContent = nextStyle.textContent;
        currentStyle.setAttribute("data-bloodjet-css", nextStyle.getAttribute("data-bloodjet-css") || "");
      } else if (isInlinedStyle(currentStyle) !== isInlinedStyle(nextStyle)) {
        return "stylesheet delivery mode changed";
      } else {
        swapLink(currentStyle, styleHref(nextStyle));
      }
    }
    return null;
  }

  function swapLink(link: HTMLElement, href: string, inlineCss?: string) {
    if (styleHref(link) === href) return;
    const nonce = link.getAttribute("nonce") || page.querySelector("[nonce]")?.getAttribute("nonce") || "";
    const hasMetaCsp = !!page.querySelector('meta[http-equiv="Content-Security-Policy"]');
    if (inlineCss !== undefined && (nonce || !hasMetaCsp)) {
      const style = document.createElement("style");
      style.setAttribute("data-bloodjet-live-css", href);
      if (nonce) style.setAttribute("nonce", nonce);
      style.textContent = inlineCss;
      link.after(style);
      link.remove();
      return;
    }
    const fresh = document.createElement("link") as HTMLLinkElement;
    fresh.setAttribute("rel", "stylesheet");
    if (nonce) fresh.setAttribute("nonce", nonce);
    fresh.onload = () => link.remove();
    fresh.onerror = () => fresh.remove();
    fresh.setAttribute("href", href);
    link.after(fresh);
  }

  /** Patch static body HTML in place, preserving hydrated [data-island] and comment-marker islands. */
  function patchBody(before: HTMLElement, after: HTMLElement): string | null {
    const nextBody = after.querySelector("body");
    if (!nextBody || !document.body) return "document body changed";
    if (
      cachedSignature(before, "attrSignature", attrSignature) !== cachedSignature(after, "attrSignature", attrSignature)
    )
      return "html attributes changed";
    if (cachedSignature(before, "headOutline", headOutline) !== cachedSignature(after, "headOutline", headOutline))
      return "head elements changed";
    if (document.body.querySelector("script") || nextBody.querySelector("script")) {
      return "inline body script changed";
    }

    // 1. Match legacy [data-island] wrappers and enhance() template[data-e] markers (+ preserved host elements).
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
    const nextEnh = [...nextBody.querySelectorAll<HTMLElement>("template[data-e]")];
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

    // 2. Match wrapperless comment-marker islands (<!--$i:...-->...<!--/$i-->) & props bags.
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

    // Snapshot live comment-marker slices before morphing.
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

    // Capture focus, selection, open details/dialog, uncontrolled static form values, and scroll for replaced nodes.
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

        // Regular static node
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
      // Restore state if any keyed element was replaced during morph.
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
  type BloodjetGlobal = { $bloodjet?: { update(url: string): Promise<string | null> } };

  const sendSocketMessage = (payload: Record<string, string>) => {
    if (activeSocket?.readyState === 1) activeSocket.send(JSON.stringify(payload));
  };
  function notifyAndReload(reason: string) {
    if (reason) sendSocketMessage({ reloadReason: reason });
    location.reload();
  }
  function forwardClientError(text: string) {
    if (text) sendSocketMessage({ clientError: text.slice(0, 800) });
  }
  const notifyDevUpdate = () => {
    if (typeof dispatchEvent === "function") dispatchEvent(new Event("bloodjet:dev-update"));
  };
  if (typeof addEventListener === "function") {
    addEventListener("bloodjet:nav", (ev: Event) => {
      for (const el of page.querySelectorAll("style[data-bloodjet-live-css]")) el.remove();
      const html = (ev as CustomEvent<{ html?: string }>).detail?.html;
      if (html) sourceElement = parse(html);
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
    const applyToRoot = (root: HTMLElement, isLiveDocument: boolean) => {
      let swappedAny = false;
      for (const link of styles(root)) {
        const replacement = replacements.get(styleHref(link));
        if (!replacement) continue;
        if (isInlinedStyle(link) && replacement.inlineCss !== undefined) {
          link.textContent = replacement.inlineCss;
          link.setAttribute("data-bloodjet-css", replacement.nextHref);
        } else if (isLiveDocument) {
          swapLink(link, replacement.nextHref, replacement.inlineCss);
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
      notifyDevUpdate();
    }
    return swapped;
  }

  async function applyFastHmr(pairs: [string, string][], cssPairs?: [string, string, string?][]) {
    if (cssPairs?.length) await applyFastCss(cssPairs);
    const prev = sourceElement;
    const scriptNode = entryEl(page);
    const currentUrl = scriptNode?.getAttribute("src") ?? entry(prev);
    if (!currentUrl) return true;
    const nextUrl = new Map(pairs).get(currentUrl);
    if (!nextUrl) return false;
    const { $bloodjet } = globalThis as BloodjetGlobal;
    if (!$bloodjet) return (notifyAndReload("refresh runtime not loaded"), true);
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
        const before = sourceElement;
        const pushed = pendingPush;
        pendingPush = null;
        let nextHtml: string;
        if (pushed && pushed.path === location.pathname && !location.search) {
          nextHtml = pushed.html;
        } else {
          const res = await fetch(location.href);
          if (!res.ok) return notifyAndReload(`page returned HTTP ${res.status}`);
          nextHtml = await res.text();
        }
        const after = parse(nextHtml);
        const links = styles(page);
        const next = styles(after);
        if (next.length !== links.length) return notifyAndReload("stylesheet count changed");
        let patched = false;
        const hasBodyScript = Boolean(document.body?.querySelector("script") || after.querySelector("body script"));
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
      const { id, pub, error, css, hmr, path, html } = JSON.parse(event.data) as {
        id?: string;
        pub?: number;
        error?: string;
        css?: [string, string, string?][];
        hmr?: [string, string][];
        path?: string;
        html?: string;
      };
      if (error !== undefined) {
        pendingPush = null;
        current = "";
        overlay(error);
        return;
      }
      overlay();
      const pubMoved = lastPub !== undefined && pub !== undefined && pub !== lastPub;
      if (pub !== undefined) lastPub = pub;
      if (pubMoved) publicChanged = true;
      if (id === current && !pubMoved) return;
      current = id;
      pendingPush = typeof html === "string" && path === location.pathname && !location.search ? { path, html } : null;
      if (failed === undefined && !pubMoved) {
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
