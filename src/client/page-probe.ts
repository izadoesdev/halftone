/**
 * Browser-side page probe: visual checks, island/hydration inspection, focus/hover/control/form probes.
 * Bundled into a self-executing IIFE once per process by `src/check/browser-worker.ts`.
 */
import {
  type ActiveFocusResult,
  attr,
  boxOf,
  type ControlTarget,
  closest,
  type DiscoverResult,
  type ElementBoxResult,
  type ExtraStateResult,
  elementSignature,
  FOCUSABLE_SEL,
  type FormTarget,
  type HoverTarget,
  INTERACTIVE_SEL,
  type IslandRecord,
  type IslandScanResult,
  isHiddenSubtree,
  isVisibleStyle,
  labelOf,
  landmarkOf,
  mixRgba,
  type NoJsIslandResult,
  nextFrames,
  normalizeSelector,
  type PageProbeApi,
  type PrepFocusResult,
  type ProbeSeverity,
  type ProbeWindow,
  parseColor,
  query,
  queryAll,
  type Rgba,
  relativeLuminance,
  rootEl,
  type StaticHit,
  scrollPageTo,
  selectorOf,
  sleep,
  styleOf,
  type VisualAuditOptions,
  walkVisibleDom,
} from "./page-probe-dom";
import {
  captureSnapshot,
  checkReverted,
  diffFromMark,
  diffSnapshots,
  getMarkedSnapshot,
  hasMoved,
  idleElements,
  installLayoutObservers,
  markIdleAfter,
  setMarkedSnapshot,
  takeClickLatencyMs,
  waitForPageSettle,
} from "./page-probe-layout";

export type {
  ActiveFocusResult,
  ControlTarget,
  DiffKind,
  DiffResult,
  DiscoverResult,
  ElementBoxResult,
  ExtraStateResult,
  FormTarget,
  HoverTarget,
  IslandRecord,
  IslandScanResult,
  MoveHit,
  NoJsIslandResult,
  PageProbeApi,
  PrepFocusResult,
  ProbeSeverity,
  Rect,
  SettleResult,
  StaticHit,
  VisualAuditOptions,
} from "./page-probe-dom";

interface IslandComment extends Comment {
  _bjUnmount?: unknown;
}
interface TextBox {
  element: Element;
  isFixed: boolean;
  snippet: string;
  left: number;
  top: number;
  width: number;
  height: number;
}
interface TapTarget {
  element: Element;
  box: DOMRect;
  isInlineProse: boolean;
}
interface VisualHitInput {
  kind: string;
  severity: ProbeSeverity;
  element: Element | null;
  detail: string;
  fix?: string;
  groupKey?: string;
  dedupKey?: string;
}
type AddVisualHit = (hit: VisualHitInput) => void;

interface VisualPageContext {
  options: VisualAuditOptions;
  viewportWidth: number;
  scrollWidth: number;
  worstOverflowEl: Element | null;
  tapTargets: TapTarget[];
  textBoxes: TextBox[];
  add: AddVisualHit;
}

const preFocusStyles = new Map<Element, string>();
const focusIds = new WeakMap<Element, number>();
let focusSequence = 0;

function checkImageElement(el: Element, box: DOMRect, add: AddVisualHit) {
  const img = el as HTMLImageElement;
  if (img.complete && !img.naturalWidth) {
    add({ kind: "broken-image", severity: "error", element: el, detail: `Image "${attr(el, "src")}" failed to load` });
  } else if (img.naturalWidth >= 400 && img.naturalWidth > box.width * 2.5 && img.naturalHeight > box.height * 2.5) {
    const dim = `${img.naturalWidth}x${img.naturalHeight} at ${Math.round(box.width)}x${Math.round(box.height)}`;
    add({
      kind: "oversized-image",
      severity: "warning",
      element: el,
      detail: `Image ${dim}`,
      groupKey: `oi|${normalizeSelector(selectorOf(el))}|${dim}`,
    });
  }
}

function checkClippedText(
  el: Element,
  style: CSSStyleDeclaration,
  box: DOMRect,
  directText: string,
  add: AddVisualHit,
) {
  if (!directText || box.width < 10 || box.height < 10) return;
  const clipX =
    /hidden|clip/.test(style.overflowX) && style.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 3;
  const clipY =
    /hidden|clip/.test(style.overflowY) &&
    !(style.webkitLineClamp && style.webkitLineClamp !== "none") &&
    el.scrollHeight > el.clientHeight + 4;
  if (clipX || clipY) {
    add({
      kind: "text-clipped",
      severity: "warning",
      element: el,
      detail: `Text "${directText.slice(0, 22)}" clipped (${clipX ? `${el.scrollWidth}>${el.clientWidth}` : `${el.scrollHeight}>${el.clientHeight}`}px)`,
    });
  }
}

function checkTextContrast(
  el: Element,
  style: CSSStyleDeclaration,
  directText: string,
  bg: Rgba | null,
  darkMode: boolean,
  add: AddVisualHit,
) {
  if (!directText || !bg || (el as HTMLButtonElement).disabled) return;
  const fontSize = parseFloat(style.fontSize) || 16;
  const fg = fontSize >= 8 ? parseColor(style.color) : null;
  if (!fg) return;
  const fgLum = relativeLuminance(mixRgba(fg, fg.a * (+style.opacity || 1), bg));
  const bgLum = relativeLuminance(bg);
  const ratio = (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05);
  const required = fontSize >= 24 || (fontSize >= 18.66 && (+style.fontWeight || 400) >= 700) ? 3 : 4.5;
  if (ratio < required - 0.05) {
    const snippet = directText.slice(0, 20);
    const key = `lc|${darkMode ? "dark" : "light"}|${normalizeSelector(selectorOf(el))}|${snippet}`;
    add({
      kind: "low-contrast",
      severity: "warning",
      element: el,
      detail: `Contrast on "${snippet}" is ${ratio.toFixed(2)}:1${darkMode ? " in dark mode" : ""} (need ${required}:1)`,
      fix: `Adjust contrast to >= ${required}:1.`,
      groupKey: key,
      dedupKey: key,
    });
  }
}

function checkHorizontalOverflow(ctx: VisualPageContext) {
  if (ctx.scrollWidth <= ctx.viewportWidth + 2) return;
  const label = ctx.worstOverflowEl ? selectorOf(ctx.worstOverflowEl) : "Page";
  ctx.add({
    kind: "horizontal-overflow",
    severity: "error",
    element: ctx.worstOverflowEl,
    detail: `${label} overflows ${ctx.viewportWidth}px by ${Math.round(ctx.scrollWidth - ctx.viewportWidth)} px`,
  });
}

function checkSmallTapTargets(ctx: VisualPageContext) {
  if (!ctx.options.mobile || !ctx.tapTargets.length) return;
  const byContainer = new Map<Element, TapTarget[]>();
  const clampDist = (lo: number, hi: number, pt: number) => Math.max(lo - pt, 0, pt - hi);
  for (let i = 0; i < ctx.tapTargets.length; i++) {
    const target = ctx.tapTargets[i];
    if (target.isInlineProse || Math.min(target.box.width, target.box.height) >= 24) continue;
    const cx = target.box.left + target.box.width / 2;
    const cy = target.box.top + target.box.height / 2;
    const crowded = ctx.tapTargets.some((other, j) => {
      if (j === i || target.element.contains(other.element) || other.element.contains(target.element)) return false;
      const ob = other.box;
      return (
        Math.hypot(clampDist(ob.left, ob.right, cx), clampDist(ob.top, ob.bottom, cy)) < 12 ||
        (Math.min(ob.width, ob.height) < 24 &&
          Math.hypot(cx - (ob.left + ob.width / 2), cy - (ob.top + ob.height / 2)) < 24)
      );
    });
    if (!crowded) continue;
    const container =
      closest(target.element, "header,nav,footer,main,section,aside,form") ||
      target.element.parentElement ||
      document.body;
    const bucket = byContainer.get(container) ?? [];
    bucket.push(target);
    byContainer.set(container, bucket);
  }
  for (const [container, items] of byContainer) {
    ctx.add({
      kind: "small-tap-target",
      severity: "warning",
      element: items.length === 1 ? items[0].element : container,
      detail:
        items.length === 1
          ? `Tap target ${selectorOf(items[0].element)} (${Math.round(items[0].box.width)}x${Math.round(items[0].box.height)}px) < 24px`
          : `${items.length} tap targets in ${selectorOf(container)} < 24px: ${items
              .slice(0, 6)
              .map((t) => labelOf(t.element))
              .join(", ")}`,
    });
  }
}

function checkOverlappingText(ctx: VisualPageContext) {
  const boxes = ctx.textBoxes;
  for (let i = 0, found = 0; i < boxes.length && found < 3; i++) {
    for (let j = i + 1; j < boxes.length && found < 3; j++) {
      const a = boxes[i];
      const b = boxes[j];
      if (
        a.element === b.element ||
        a.isFixed !== b.isFixed ||
        a.element.contains(b.element) ||
        b.element.contains(a.element)
      )
        continue;
      const ix = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
      const iy = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
      if (ix > 4 && iy > 3 && ix * iy >= 20 && (ix * iy) / Math.min(a.width * a.height, b.width * b.height) >= 0.25) {
        found++;
        ctx.add({
          kind: "text-overlap",
          severity: "error",
          element: a.element,
          detail: `Text "${a.snippet}" overlaps "${b.snippet}"`,
        });
      }
    }
  }
}

function checkReducedMotionIgnored(ctx: VisualPageContext) {
  if (!ctx.options.reducedMotion || !document.getAnimations) return;
  const running = document.getAnimations().filter((anim) => {
    const timing = anim.effect?.getTiming?.();
    const duration = +(timing?.duration ?? 0);
    return anim.playState === "running" && duration > 50 && (timing?.iterations === Infinity || duration >= 200);
  });
  if (running.length) {
    ctx.add({
      kind: "reduced-motion-ignored",
      severity: "warning",
      element: ((running[0].effect as KeyframeEffect | null)?.target as Element | null) ?? null,
      detail: `${running.length} animation(s) run under reduced motion`,
    });
  }
}

/** Add a new page-level visual check by appending one entry here. */
const PAGE_VISUAL_CHECKS: Array<(ctx: VisualPageContext) => void> = [
  checkHorizontalOverflow,
  checkSmallTapTargets,
  checkOverlappingText,
  checkReducedMotionIgnored,
];

function runVisualChecks(options: VisualAuditOptions = {}): StaticHit[] {
  const hits: StaticHit[] = [];
  const seen = new Map<string, { index: number; count: number }>();
  const textBoxes: TextBox[] = [];
  const tapTargets: TapTarget[] = [];
  const viewportWidth = innerWidth;
  const scrollWidth = rootEl().scrollWidth;
  let worstOverflowEl: Element | null = null;
  let maxOverflow = 0;

  const add: AddVisualHit = ({ kind, severity, element, detail, fix, groupKey, dedupKey }) => {
    const selector = element ? selectorOf(element) : "html";
    const key = groupKey ?? `${kind}|${selector}`;
    const existing = seen.get(key);
    if (existing) {
      existing.count++;
      return;
    }
    seen.set(key, { index: hits.length, count: 1 });
    hits.push({
      kind,
      severity,
      selector,
      landmark: landmarkOf(element),
      detail,
      ...(fix ? { fix } : {}),
      ...(dedupKey ? { dedupKey } : {}),
    });
  };

  walkVisibleDom(({ element, style, box, ariaHidden, isFixed, inProse, clipsX, clipBounds, background, inOverlay }) => {
    if (scrollWidth > viewportWidth + 2 && !clipsX && box.width > 0 && box.height > 0) {
      const overflow = Math.max(box.right - viewportWidth, options.rtl ? -box.left : 0);
      if (overflow > maxOverflow) {
        maxOverflow = overflow;
        worstOverflowEl = element;
      }
    }
    if (+style.opacity <= 0.05 || box.width <= 0.5 || box.height <= 0.5) return;
    if (element.tagName === "IMG" && !options.skipImages) checkImageElement(element, box, add);
    if (ariaHidden || box.width <= 2 || box.height <= 2 || style.clipPath.includes("inset(50%)")) return;

    let directText = "";
    const collectText = textBoxes.length < 240 && !inOverlay && !closest(element, "details[open]>:not(summary)");
    for (const child of element.childNodes) {
      const trimmed = child.nodeType === 3 ? child.nodeValue?.trim() : "";
      if (!trimmed) continue;
      directText += (directText ? " " : "") + trimmed;
      if (!collectText) continue;
      const range = document.createRange();
      range.selectNodeContents(child);
      for (const rect of range.getClientRects()) {
        if (
          rect.width > 2 &&
          rect.height > 2 &&
          rect.bottom > clipBounds.top + 1 &&
          rect.top < clipBounds.bottom - 1 &&
          rect.right > clipBounds.left + 1 &&
          rect.left < clipBounds.right - 1
        ) {
          textBoxes.push({
            element,
            isFixed,
            snippet: trimmed.slice(0, 20),
            left: rect.left,
            top: rect.top + rect.height * 0.2,
            width: rect.width,
            height: Math.max(2, rect.height * 0.6),
          });
        }
      }
    }

    checkClippedText(element, style, box, directText, add);
    if (!options.skipContrast)
      checkTextContrast(element, style, directText, background, Boolean(options.darkMode), add);
    if (options.mobile && element.matches(INTERACTIVE_SEL)) {
      tapTargets.push({
        element,
        box,
        isInlineProse: element.tagName === "A" && style.display === "inline" && inProse,
      });
    }
  });

  const pageCtx: VisualPageContext = {
    options,
    viewportWidth,
    scrollWidth,
    worstOverflowEl,
    tapTargets,
    textBoxes,
    add,
  };
  for (const runCheck of PAGE_VISUAL_CHECKS) runCheck(pageCtx);
  for (const { index, count } of seen.values()) {
    if (count > 1) hits[index].detail += ` (and ${count - 1} similar)`;
  }
  return hits;
}

function scanIslands(): IslandRecord[] {
  const islands: IslandRecord[] = [];
  const walker = document.createTreeWalker(document.body || rootEl(), 128);
  let openMarker: { comment: IslandComment; name: string } | null = null;
  for (let node: Node | null; (node = walker.nextNode()); ) {
    const comment = node as IslandComment;
    const data = comment.data || "";
    if (data.startsWith("$i:")) openMarker = { comment, name: data.slice(3) };
    else if (data === "/$i" && openMarker) {
      const elements: Element[] = [];
      const tags: string[] = [];
      let hydrated = !!openMarker.comment._bjUnmount;
      let text = "";
      for (let cur = openMarker.comment.nextSibling; cur && cur !== node; cur = cur.nextSibling) {
        if (cur.nodeType === 1) {
          const el = cur as Element;
          elements.push(el);
          tags.push(el.tagName);
          text += (el.textContent || "").trim() + " ";
          if (!hydrated) {
            hydrated = [el, ...queryAll("*", el)].some((nd) =>
              Object.getOwnPropertyNames(nd).some(
                (prop) => prop.startsWith("__") || prop === "_children" || prop === "_listeners",
              ),
            );
          }
        } else if (cur.nodeType === 3 && cur.nodeValue?.trim()) {
          text += cur.nodeValue.trim() + " ";
        }
      }
      const box = elements[0] ? boxOf(elements[0]) : null;
      islands.push({
        name: openMarker.name,
        selector: elements[0] ? selectorOf(elements[0]) : `island:${openMarker.name}`,
        hydrated,
        hasBox: !!(box && box.width > 0 && box.height > 0),
        signature: `${tags.join(",")}|${text.trim().slice(0, 120)}`,
        isEmpty: !elements.length && !text.trim(),
      });
      openMarker = null;
    }
  }
  return islands;
}

function focusStyleSignature(el: Element): string {
  const style = styleOf(el);
  return [
    style.outlineStyle,
    style.outlineWidth,
    style.outlineColor,
    style.boxShadow,
    style.borderColor,
    style.backgroundColor,
    style.color,
    style.textDecorationLine,
  ].join("|");
}

const mainTextLength = () => (((query("main") as HTMLElement | null) || document.body)?.innerText || "").trim().length;

function classifyControl(el: Element): { kind: string; controlsId: string } {
  const role = attr(el, "role");
  const hasPopup = attr(el, "aria-haspopup");
  const controlsId = attr(el, "aria-controls") || attr(el, "popovertarget");
  const kind =
    el.tagName === "SUMMARY"
      ? closest(el, "details")?.querySelector("nav")
        ? "menu"
        : "accordion"
      : role === "tab"
        ? "tab"
        : hasPopup === "dialog"
          ? "dialog"
          : hasPopup === "listbox" || role === "combobox"
            ? "select"
            : hasPopup || attr(el, "popovertarget")
              ? "menu"
              : el.hasAttribute("aria-expanded") || controlsId
                ? "accordion"
                : "";
  return { kind, controlsId };
}

function discoverInteractives(): DiscoverResult {
  const hovers: HoverTarget[] = [];
  const controls: ControlTarget[] = [];
  const forms: FormTarget[] = [];
  const links: string[] = [];
  const seen = new Set<string>();
  let extraHovers = 0;
  let extraControls = 0;

  for (const el of queryAll("a[href],button:not(:disabled),summary,[role=tab],[role=button],form")) {
    if (isHiddenSubtree(el) || !isVisibleStyle(styleOf(el))) continue;
    const box = boxOf(el);
    if (box.width <= 2 || box.height <= 2) continue;
    if (el.tagName === "FORM") {
      const submit =
        attr(el, "method") !== "dialog" &&
        query('button:not([type="button"]):not([type="reset"]),input[type="submit"]', el);
      if (submit && forms.length < 6) {
        forms.push({ formSelector: selectorOf(el), submitSelector: selectorOf(submit), landmark: landmarkOf(el) });
      }
      continue;
    }
    const selector = selectorOf(el);
    const signature = elementSignature(el);
    const landmark = landmarkOf(el);
    if (!seen.has("h" + signature)) {
      seen.add("h" + signature);
      if (hovers.length < 24) hovers.push({ selector, landmark, signature });
      else extraHovers++;
    }
    if (el.tagName === "A") {
      const href = attr(el, "href");
      if (
        href.startsWith("/") &&
        !href.startsWith("//") &&
        !href.includes("#") &&
        !/\.[a-z0-9]{2,5}$/i.test(href) &&
        links.length < 2 &&
        href !== location.pathname &&
        href + "/" !== location.pathname
      ) {
        links.push(selector);
      }
      continue;
    }
    const { kind, controlsId } = classifyControl(el);
    if (kind && !seen.has("c" + kind + signature)) {
      seen.add("c" + kind + signature);
      if (controls.length < 16) controls.push({ selector, kind, controlsId, landmark, signature });
      else extraControls++;
    }
  }
  return { hovers, controls, forms, links, extraHovers, extraControls };
}

async function inspectIslands(visibleBlocks?: string[]): Promise<IslandScanResult | NoJsIslandResult> {
  if (visibleBlocks) {
    return {
      textLength: mainTextLength(),
      hiddenBlocks: visibleBlocks.filter((sel) => {
        const el = query(sel);
        return !!el && (el.textContent || "").trim().length > 20 && !isVisibleStyle(styleOf(el));
      }),
      islands: scanIslands(),
    };
  }
  const maxScroll = Math.max(0, rootEl().scrollHeight - innerHeight);
  if (maxScroll > 0) {
    scrollPageTo(maxScroll);
    await nextFrames();
    await sleep(80);
    scrollPageTo();
    await nextFrames();
  }
  return {
    islands: scanIslands(),
    unmountedEnhance: queryAll("template[data-e]").map((tpl) =>
      selectorOf(tpl.nextElementSibling || tpl.parentElement),
    ),
    unswappedDefer: queryAll("[data-defer]").map(selectorOf),
    hasNavigation: !!query("[data-bj-e]"),
    visibleBlocks: queryAll("main,section,article,h1")
      .filter((el) => !closest(el, "[inert],[hidden]") && boxOf(el).width > 2 && isVisibleStyle(styleOf(el), 0.1))
      .map(selectorOf),
    textLength: mainTextLength(),
  };
}

async function runExtraStates(runRtl: boolean): Promise<ExtraStateResult[]> {
  const results: ExtraStateResult[] = [];
  const html = rootEl();
  html.style.fontSize = "200%";
  await nextFrames();
  results.push({ name: "text-200%", hits: runVisualChecks({ skipImages: true, skipContrast: true }) });
  html.style.fontSize = "";
  if (runRtl) {
    const prevDir = attr(html, "dir");
    html.dir = "rtl";
    await nextFrames();
    results.push({ name: "rtl", hits: runVisualChecks({ skipImages: true, skipContrast: true, rtl: true }) });
    prevDir ? (html.dir = prevDir) : html.removeAttribute("dir");
  }
  await nextFrames();
  return results;
}

async function prepareFocus(blurOnly?: boolean): Promise<PrepFocusResult> {
  (document.activeElement as HTMLElement | null)?.blur?.();
  scrollPageTo();
  if (blurOnly) return { total: 0, signatures: [], mainFocusables: [] };
  preFocusStyles.clear();
  const signatures = new Set<string>();
  const mainFocusables: { selector: string; signature: string }[] = [];
  const seenMain = new Set<string>();
  for (const el of queryAll(FOCUSABLE_SEL)) {
    if (isHiddenSubtree(el) || !isVisibleStyle(styleOf(el))) continue;
    preFocusStyles.set(el, focusStyleSignature(el));
    const signature = elementSignature(el);
    const land = landmarkOf(el);
    signatures.add(signature);
    if ((!land || land === "main") && !seenMain.has(signature)) {
      seenMain.add(signature);
      mainFocusables.push({ selector: selectorOf(el), signature });
    }
  }
  await nextFrames();
  const before = captureSnapshot();
  await sleep(120);
  const after = captureSnapshot();
  for (const [el, box] of after.boxes) {
    if (before.boxes.has(el) && hasMoved(box, before.boxes.get(el), 0.3)) idleElements.add(el);
  }
  setMarkedSnapshot(after);
  return { total: preFocusStyles.size, signatures: [...signatures], mainFocusables };
}

function focusBefore(sel: string): boolean {
  const el = query(sel);
  if (!el) return false;
  const all = queryAll(FOCUSABLE_SEL).filter((node) => !isHiddenSubtree(node) && isVisibleStyle(styleOf(node)));
  const idx = all.indexOf(el);
  el.scrollIntoView({ block: "center", behavior: "instant" });
  if (idx > 0) (all[idx - 1] as HTMLElement).focus({ preventScroll: true });
  else (document.activeElement as HTMLElement | null)?.blur?.();
  if (!preFocusStyles.has(el)) preFocusStyles.set(el, focusStyleSignature(el));
  setMarkedSnapshot(captureSnapshot());
  return true;
}

async function measureActiveFocus(wantDiff: boolean): Promise<ActiveFocusResult | null> {
  const el = document.activeElement;
  if (!el || el === document.body || el === rootEl()) return null;
  const anims = el.getAnimations?.() ?? [];
  if (anims.length) await Promise.race([Promise.allSettled(anims.map((anim) => anim.finished)), sleep(220)]);
  await nextFrames();
  const cur = captureSnapshot();
  let moves = wantDiff
    ? diffSnapshots({ before: getMarkedSnapshot()!, after: cur, kind: "focus", trigger: el }).moves
    : [];
  if (moves.length && (await markIdleAfter(cur))) {
    moves = diffSnapshots({ before: getMarkedSnapshot()!, after: cur, kind: "focus", trigger: el }).moves;
  }
  setMarkedSnapshot(captureSnapshot());
  const style = styleOf(el);
  const box = boxOf(el);
  const hasOutline =
    style.outlineStyle !== "none" &&
    parseFloat(style.outlineWidth) >= 1 &&
    (parseColor(style.outlineColor)?.a ?? 1) > 0.05;
  let focusId = focusIds.get(el);
  if (!focusId) focusIds.set(el, (focusId = ++focusSequence));
  return {
    focusId,
    selector: selectorOf(el),
    landmark: landmarkOf(el),
    invisibleRing: !hasOutline && preFocusStyles.has(el) && preFocusStyles.get(el) === focusStyleSignature(el),
    lostOrHidden:
      box.width < 1 ||
      box.height < 1 ||
      !isVisibleStyle(style, 0.01) ||
      box.right + scrollX <= 0 ||
      box.bottom + scrollY <= 0,
    moves,
    signature: elementSignature(el),
  };
}

function measureBox(sel: string): ElementBoxResult | null {
  const el = query(sel);
  if (!el) return null;
  el.scrollIntoView({ block: "center", behavior: "instant" });
  const box = boxOf(el);
  setMarkedSnapshot(captureSnapshot());
  return {
    selector: selectorOf(el),
    centerX: box.left + box.width / 2,
    centerY: box.top + box.height / 2,
    bottomY: box.bottom + scrollY,
  };
}

async function closeOpenDialog(): Promise<boolean> {
  const dialog = query("dialog[open]");
  if (dialog) {
    (query("button", dialog) as HTMLElement | null)?.click();
    await sleep(200);
  }
  return document.activeElement === document.body;
}

function fillForm(formSel: string, submitSel?: string) {
  const form = query(formSel) as HTMLFormElement | null;
  if (!form) return;
  for (const input of queryAll("input,textarea", form) as (HTMLInputElement | HTMLTextAreaElement)[]) {
    if (!submitSel) {
      if (input.type === "email") input.value = "not-an-email";
      else if (input.required) input.value = "";
    } else if (input.type === "email") input.value = "check@example.test";
    else if (input.type === "number") input.value = "1";
    else if (!/^(?:hidden|submit|checkbox|radio)$/.test(input.type)) input.value = "Test User";
  }
  if (!submitSel) form.reportValidity?.();
  else (query(submitSel, form) as HTMLElement | null)?.click();
}

function createPageProbe(): PageProbeApi {
  return {
    settle: waitForPageSettle,
    audit: runVisualChecks,
    frames: nextFrames,
    clickMs: takeClickLatencyMs,
    mark: () => setMarkedSnapshot(captureSnapshot()),
    diff: diffFromMark,
    reverted: checkReverted,
    overlays: (selectors) =>
      selectors.filter((sel) => {
        const el = query(sel);
        if (!el || isHiddenSubtree(el)) return false;
        const box = boxOf(el);
        return box.width > 2 && box.height > 2 && isVisibleStyle(styleOf(el));
      }),
    islands: inspectIslands,
    discover: discoverInteractives,
    extra: runExtraStates,
    prepFocus: prepareFocus,
    focusPrev: focusBefore,
    activeFocus: measureActiveFocus,
    box: measureBox,
    closeDialog: closeOpenDialog,
    fillForm,
  };
}

function installPageProbe() {
  const probeWindow = window as ProbeWindow;
  if (probeWindow.__bj) return;
  installLayoutObservers();
  probeWindow.__bj = createPageProbe();
}

installPageProbe();
