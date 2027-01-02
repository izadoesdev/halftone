import {
  attr,
  closest,
  type ClsSummary,
  type DiffKind,
  type DiffResult,
  INLINE_TAGS,
  type LayoutSnapshot,
  labelOf,
  landmarkOf,
  type MoveHit,
  nextFrames,
  OVERLAY_SEL,
  type PageCapabilities,
  query,
  queryAll,
  type Rect,
  rootEl,
  type SettleResult,
  type SnapshotBox,
  scrollPageTo,
  selectorOf,
  sleep,
  styleOf,
  toRect,
  walkVisibleDom,
} from "./page-probe-dom";

interface LayoutShiftSource {
  node?: Node | null;
  previousRect?: DOMRectReadOnly;
  currentRect?: DOMRectReadOnly;
}
interface LayoutShiftEntry extends PerformanceEntry {
  value?: number;
  hadRecentInput?: boolean;
  sources?: LayoutShiftSource[];
}
interface ClsRecord {
  value: number;
  hadRecentInput: boolean;
  startTime: number;
  selector: string;
  from: Rect | null;
  to: Rect | null;
}
interface ShiftedElement {
  element: Element;
  before: SnapshotBox;
  after: SnapshotBox;
  dx: number;
  dy: number;
  dw: number;
}
export interface DiffSnapshotsInput {
  before: LayoutSnapshot;
  after: LayoutSnapshot;
  kind: DiffKind;
  trigger?: Element | null;
  own?: Set<Element>;
  bottom?: number;
}
interface OverlapSearchContext {
  element: Element;
  afterBox: SnapshotBox;
  beforeBox?: SnapshotBox;
  before: LayoutSnapshot;
  after: LayoutSnapshot;
  kind: DiffKind;
  scrolled: boolean;
  isOwned: (node: Element) => boolean;
  actionLabel: string;
}

const MOVE_FIXES: Record<DiffKind, string> = {
  load: "Set width/height, aspect-ratio, or <Defer> size.",
  focus: "Use `outline` or `box-shadow` on `:focus-visible`.",
  hover: "Use `transform`, `outline`, or `box-shadow` on `:hover`.",
  open: "Position overlays out of flow or reserve space.",
  submit: "Reserve space for pending/error messages.",
};

const clsEntries: ClsRecord[] = [];
export const idleElements = new Set<Element>();
let clickLatencyMs = 0;
let earlySnapshot: LayoutSnapshot | null = null;
let markedSnapshot: LayoutSnapshot | null = null;

function actionLabelFor(kind: DiffKind, triggerLabel: string): string {
  if (kind === "load") return "Loading";
  if (kind === "focus") return "Pressing Tab";
  if (kind === "hover") return `Hovering ${triggerLabel}`;
  if (kind === "open") return `Opening ${triggerLabel}`;
  return "Submitting form";
}

export function captureSnapshot(): LayoutSnapshot {
  const boxes = new Map<Element, SnapshotBox>();
  const sx = scrollX;
  const sy = scrollY;
  let total = 0;
  walkVisibleDom(({ element, style, box, ariaHidden, isFixed, scrollTop, scrollLeft }) => {
    if (box.width <= 0.5 || box.height <= 0.5 || !++total || boxes.size >= 600) return;
    boxes.set(element, {
      x: Math.round(box.left + scrollLeft + (isFixed ? 0 : sx)),
      y: Math.round(box.top + scrollTop + (isFixed ? 0 : sy)),
      width: Math.round(box.width),
      height: Math.round(box.height),
      inOverlay: !!closest(element, OVERLAY_SEL + ",details[open]>:not(summary)"),
      ariaHidden,
      fixed: isFixed,
      outOfFlow: /absolute|fixed/.test(style.position),
    });
  });
  return { total, scrollY: Math.round(sy), clientWidth: rootEl().clientWidth, boxes };
}

export function hasMoved(a: SnapshotBox, b: SnapshotBox | undefined, tolerance: number): boolean {
  if (!b) return true;
  return (
    Math.abs(a.x - b.x) > tolerance ||
    Math.abs(a.y - b.y) > tolerance ||
    Math.abs(a.width - b.width) > tolerance ||
    Math.abs(a.height - b.height) > tolerance
  );
}

export function setMarkedSnapshot(snapshot: LayoutSnapshot) {
  markedSnapshot = snapshot;
}

export function getMarkedSnapshot(): LayoutSnapshot | null {
  return markedSnapshot;
}

export function takeClickLatencyMs(): number {
  const value = clickLatencyMs;
  clickLatencyMs = 0;
  return value;
}

export function installLayoutObservers() {
  document.addEventListener(
    "click",
    () => {
      const started = performance.now();
      requestAnimationFrame(() => {
        clickLatencyMs = Math.round(performance.now() - started);
      });
    },
    true,
  );
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as LayoutShiftEntry[]) {
        const src = entry.sources?.[0];
        const toRoundedRect = (r?: DOMRectReadOnly): Rect | null =>
          r
            ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
            : null;
        clsEntries.push({
          value: entry.value || 0,
          hadRecentInput: !!entry.hadRecentInput,
          startTime: entry.startTime || 0,
          selector: src?.node?.nodeType === 1 ? selectorOf(src.node as Element) : "",
          from: toRoundedRect(src?.previousRect),
          to: toRoundedRect(src?.currentRect),
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {
    // Layout shift observer is optional in environments without PerformanceObserver support.
  }
  const captureEarly = () => {
    if (!earlySnapshot && document.body) earlySnapshot = captureSnapshot();
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => requestAnimationFrame(captureEarly), { once: true });
  } else {
    requestAnimationFrame(captureEarly);
  }
}

function overlapRatio(a: SnapshotBox, b: SnapshotBox, scrollOffset: number): number {
  const ay = a.fixed ? a.y + scrollOffset : a.y;
  const by = b.fixed ? b.y + scrollOffset : b.y;
  const ix = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const iy = Math.min(ay + a.height, by + b.height) - Math.max(ay, by);
  const minArea = Math.min(a.width * a.height, b.width * b.height);
  return ix > 2 && iy > 2 && minArea > 0 && ix * iy >= 24 ? (ix * iy) / minArea : 0;
}

function collectOpenedOverlays(
  before: LayoutSnapshot,
  after: LayoutSnapshot,
  triggerLabel: string,
  own: Set<Element>,
  hits: MoveHit[],
): string[] {
  const opened: string[] = [];
  const candidates = [...after.boxes]
    .filter(([el, afterBox]) => {
      const prev = before.boxes.get(el);
      return (afterBox.inOverlay || afterBox.outOfFlow) && (!prev || prev.width <= 1 || prev.height <= 1);
    })
    .map(([el]) => el);
  for (const el of candidates.filter((node) => !candidates.some((other) => other !== node && other.contains(node)))) {
    own.add(el);
    const sel = selectorOf(el);
    const box = after.boxes.get(el)!;
    opened.push(sel);
    if (box.x < -2 || box.x + box.width > innerWidth + 2) {
      hits.push({
        selector: sel,
        landmark: landmarkOf(el),
        from: toRect(box),
        to: toRect(box),
        detail: `Opening ${triggerLabel} puts ${sel} off screen`,
        fix: "Clamp overlay within viewport.",
        severity: "error",
        dedupKey: `off:${sel}`,
        kind: "horizontal-overflow",
      });
    }
  }
  return opened;
}

function findOverlapHit(ctx: OverlapSearchContext): MoveHit | null {
  const { element, afterBox, beforeBox, before, after, kind, scrolled, isOwned, actionLabel } = ctx;
  let bestTarget: Element | null = null;
  let bestRatio = 0;
  let bestArea = 1e18;
  for (const [otherEl, otherBox] of after.boxes) {
    if (
      otherEl === element ||
      otherBox.inOverlay ||
      otherBox.ariaHidden ||
      idleElements.has(otherEl) ||
      (kind === "open" && isOwned(otherEl)) ||
      ((scrolled || kind !== "focus") && afterBox.fixed !== otherBox.fixed) ||
      element.contains(otherEl) ||
      otherEl.contains(element) ||
      INLINE_TAGS.test(otherEl.tagName)
    ) {
      continue;
    }
    const ratio = overlapRatio(afterBox, otherBox, after.scrollY);
    const prevOther = before.boxes.get(otherEl);
    if (
      ratio >= 0.2 &&
      !(beforeBox && prevOther && overlapRatio(beforeBox, prevOther, after.scrollY) >= 0.15) &&
      otherBox.width * otherBox.height < bestArea
    ) {
      bestTarget = otherEl;
      bestRatio = ratio;
      bestArea = otherBox.width * otherBox.height;
    }
  }
  if (!bestTarget) return null;
  const selA = selectorOf(element);
  const selB = selectorOf(bestTarget);
  return {
    selector: selA,
    landmark: landmarkOf(element) || landmarkOf(bestTarget),
    from: beforeBox
      ? toRect(beforeBox)
      : { x: afterBox.x, y: -afterBox.height, width: afterBox.width, height: afterBox.height },
    to: toRect(afterBox),
    detail: `${actionLabel} moves ${selA} over ${selB} (${Math.round(bestRatio * 100)}%)`,
    fix: `Move ${selA} out of ${selB} or reserve space.`,
    severity: "error",
    dedupKey: `ov:${selA}:${selB}`,
  };
}

function summarizeShiftHit(
  shifted: ShiftedElement[],
  widthDelta: number,
  kind: DiffKind,
  triggerLabel: string,
  actionLabel: string,
): MoveHit | null {
  if (kind === "open" && widthDelta >= 10 && widthDelta <= 20) {
    const primary =
      shifted.find((s) => /^(?:HEADER|NAV)$/.test(s.element.tagName)) ??
      shifted.find((s) => s.element.tagName === "MAIN") ??
      shifted[0];
    const sel = selectorOf(primary.element);
    const rest = shifted.length - 1;
    const px = Math.round(Math.max(widthDelta, ...shifted.map((s) => Math.max(Math.abs(s.dx), Math.abs(s.dw)))));
    return {
      selector: sel,
      landmark: landmarkOf(primary.element) || "header",
      from: toRect(primary.before),
      to: toRect(primary.after),
      detail: `Opening ${triggerLabel} removes the scrollbar and moves ${primary.element.tagName === "HEADER" ? "the header" : sel} ${px} px${rest ? ` (and ${rest} element${rest > 1 ? "s" : ""} inside/below)` : ""}`,
      fix: "Add `scrollbar-gutter: stable` to html.",
      severity: "error",
      dedupKey: `sb:${triggerLabel}:${sel}`,
    };
  }

  const primary =
    shifted.find((s) => !shifted.some((other) => other.element !== s.element && other.element.contains(s.element))) ??
    shifted[0];
  const px = Math.round(Math.max(Math.hypot(primary.dx, primary.dy), Math.abs(primary.dw)));
  if (px < 2) return null;
  const rest = shifted.length - 1;
  const sel = selectorOf(primary.element);
  return {
    selector: sel,
    landmark: landmarkOf(primary.element),
    from: toRect(primary.before),
    to: toRect(primary.after),
    detail: `${actionLabel} moves ${sel} ${px} px${rest ? ` (and ${rest} element${rest > 1 ? "s" : ""} inside/below)` : ""}`,
    fix: MOVE_FIXES[kind],
    severity: Math.hypot(primary.dx, primary.dy) >= 8 || Math.abs(primary.dx) >= 4 ? "error" : "warning",
    dedupKey: `mv:${kind}:${sel}:${Math.round(primary.dx)},${Math.round(primary.dy)},${Math.round(primary.dw)}`,
  };
}

/** Whether something around the element moves all the time and takes it along, such as a banner that scrolls by itself. */
function isCarried(element: Element, from: SnapshotBox, to: SnapshotBox, { before, after }: DiffSnapshotsInput) {
  for (let around = element.parentElement; around; around = around.parentElement) {
    const start = before.boxes.get(around);
    const end = after.boxes.get(around);
    if (!idleElements.has(around) || !start || !end) continue;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if ((dx || dy) && Math.abs(to.x - from.x - dx) <= 1 && Math.abs(to.y - from.y - dy) <= 1) return true;
  }
  return false;
}

export function diffSnapshots(input: DiffSnapshotsInput): DiffResult {
  const { before, after, kind, trigger, bottom } = input;
  const hits: MoveHit[] = [];
  const shifted: ShiftedElement[] = [];
  const scrolled = Math.abs(after.scrollY - before.scrollY) > 0.5;
  const triggerLabel = labelOf(trigger ?? null);
  const actionLabel = actionLabelFor(kind, triggerLabel);
  const own = kind === "open" ? (input.own ?? new Set<Element>()) : input.own;
  const openedOverlays = kind === "open" ? collectOpenedOverlays(before, after, triggerLabel, own!, hits) : [];
  const isOwned = (el: Element) => !!own && [...own].some((root) => root === el || root.contains(el));
  const minDelta = kind === "load" ? 4 : 2;

  for (const [element, afterBox] of after.boxes) {
    if (idleElements.has(element)) continue;
    const beforeBox = before.boxes.get(element);
    if (beforeBox && isCarried(element, beforeBox, afterBox, input)) continue;
    const owned = isOwned(element);
    const checkOverlap =
      hits.length < 2 &&
      !afterBox.inOverlay &&
      !afterBox.ariaHidden &&
      !(scrolled && afterBox.fixed) &&
      !(kind === "open" && owned) &&
      !INLINE_TAGS.test(element.tagName) &&
      afterBox.y + afterBox.height > 0 &&
      afterBox.x + afterBox.width > 0 &&
      !(
        beforeBox &&
        beforeBox.y + beforeBox.height > 0 &&
        beforeBox.x + beforeBox.width > 0 &&
        Math.hypot(afterBox.x - beforeBox.x, afterBox.y - beforeBox.y) < 3
      );
    if (checkOverlap) {
      const overlap = findOverlapHit({
        element,
        afterBox,
        beforeBox,
        before,
        after,
        kind,
        scrolled,
        isOwned,
        actionLabel,
      });
      if (overlap) hits.push(overlap);
    }

    if (!beforeBox || owned || (scrolled && afterBox.fixed)) continue;
    const dx = Math.round(afterBox.x - beforeBox.x);
    const dy = Math.round(afterBox.y - beforeBox.y);
    const dw = Math.round(afterBox.width - beforeBox.width);
    if (Math.abs(dx) < minDelta && Math.abs(dy) < minDelta && Math.abs(dw) < (kind === "load" ? 4 : 3)) continue;

    const sameCenter =
      Math.abs(afterBox.x + afterBox.width / 2 - (beforeBox.x + beforeBox.width / 2)) <= 2.5 &&
      Math.abs(afterBox.y + afterBox.height / 2 - (beforeBox.y + beforeBox.height / 2)) <= 2.5;
    if (
      (element.tagName === "svg" && (sameCenter || styleOf(element).transform !== "none")) ||
      ((kind === "focus" || kind === "hover") && trigger?.contains(element) && sameCenter)
    ) {
      continue;
    }
    if (
      kind === "open" &&
      bottom !== undefined &&
      ((beforeBox.y >= bottom - 4 && Math.abs(dx) <= 1.5 && Math.abs(dw) <= 2) ||
        (trigger && element.contains(trigger) && Math.abs(dx) <= 1.5 && Math.abs(dy) <= 1.5 && Math.abs(dw) <= 2))
    ) {
      continue;
    }
    shifted.push({ element, before: beforeBox, after: afterBox, dx, dy, dw });
  }

  const onlySelfOnFocus =
    kind === "focus" &&
    shifted.length > 0 &&
    shifted.every((s) => {
      const isTrigger = !!trigger && (s.element === trigger || trigger.contains(s.element));
      const wasOrIsOffscreen =
        s.before.x + s.before.width <= 0 ||
        s.before.y + s.before.height <= 0 ||
        s.after.x + s.after.width <= 0 ||
        s.after.y + s.after.height <= 0;
      return isTrigger || (shifted.length === 1 && wasOrIsOffscreen);
    });
  if (hits.length < 2 && shifted.length && !onlySelfOnFocus) {
    const shiftHit = summarizeShiftHit(
      shifted,
      after.clientWidth - before.clientWidth,
      kind,
      triggerLabel,
      actionLabel,
    );
    if (shiftHit) hits.push(shiftHit);
  }
  return { moves: hits, openedOverlays };
}

export async function markIdleAfter(prev: LayoutSnapshot): Promise<boolean> {
  await sleep(120);
  const next = captureSnapshot();
  let added = false;
  for (const [el, box] of next.boxes) {
    if (!idleElements.has(el) && prev.boxes.has(el) && hasMoved(box, prev.boxes.get(el), 0.5)) {
      idleElements.add(el);
      added = true;
    }
  }
  return added;
}

export async function diffFromMark(
  kind: DiffKind,
  triggerSel?: string,
  controlsId?: string,
  bottom?: number,
): Promise<DiffResult> {
  if (!markedSnapshot) return { moves: [], openedOverlays: [] };
  const trigger = triggerSel ? query(triggerSel) : null;
  const own = kind === "open" ? new Set<Element>(queryAll(OVERLAY_SEL)) : undefined;
  if (own && trigger) {
    own.add(trigger);
    for (const related of [
      closest(trigger, "details"),
      closest(trigger, "[role=tablist]"),
      document.getElementById(attr(trigger, "aria-controls")),
      document.getElementById(controlsId || ""),
    ]) {
      if (related) own.add(related);
    }
  }
  const after = captureSnapshot();
  let result = diffSnapshots({ before: markedSnapshot!, after, kind, trigger, own, bottom });
  if (kind !== "submit" && result.moves.length && (await markIdleAfter(after))) {
    result = diffSnapshots({ before: markedSnapshot!, after, kind, trigger, own, bottom });
  }
  return result;
}

export function checkReverted(elSel: string, toRectBox: Rect): boolean {
  const el = query(elSel);
  if (!el || idleElements.has(el)) return false;
  const before = markedSnapshot?.boxes.get(el);
  const after = captureSnapshot().boxes.get(el);
  if (!before || !after) return true;
  const movedDist = Math.max(
    Math.hypot(toRectBox.x - before.x, toRectBox.y - before.y),
    Math.abs(toRectBox.width - before.width),
  );
  const residualDist = Math.max(
    Math.hypot(after.x - before.x, after.y - before.y),
    Math.abs(after.width - before.width),
  );
  if (movedDist >= 2 && residualDist > movedDist * 0.5 + 2) {
    idleElements.add(el);
    return false;
  }
  return true;
}

function computeWorstCls(): ClsSummary {
  let bestCls = 0;
  let windowSum = 0;
  let windowStart = 0;
  let prevTime = 0;
  let worst: Omit<ClsSummary, "score"> = { selector: "", from: null, to: null };
  for (const entry of clsEntries) {
    if (entry.hadRecentInput || entry.value <= 0) continue;
    if (!windowSum || entry.startTime - prevTime > 1000 || entry.startTime - windowStart > 5000) {
      windowSum = entry.value;
      windowStart = entry.startTime;
    } else {
      windowSum += entry.value;
    }
    prevTime = entry.startTime;
    if (windowSum > bestCls) {
      bestCls = windowSum;
      worst = { selector: entry.selector, from: entry.from, to: entry.to };
    }
  }
  return { score: Math.round(bestCls * 1e4) / 1e4, ...worst };
}

function detectPageCapabilities(): PageCapabilities {
  const html = rootEl();
  let hasDark = styleOf(html).colorScheme.includes("dark");
  if (!hasDark) {
    for (const sheet of document.styleSheets) {
      try {
        if ([...sheet.cssRules].some((rule) => rule.cssText?.includes("prefers-color-scheme: dark"))) {
          hasDark = true;
          break;
        }
      } catch {
        // Cross-origin stylesheets throw SecurityError when reading cssRules.
      }
    }
  }
  const hasAnimations = !!document
    .getAnimations?.()
    .some((anim) => anim.playState === "running" && +(anim.effect?.getTiming?.().duration ?? 0) > 50);
  const isRtl = html.dir === "rtl" || /^(?:ar|he|fa|ur|ps|sd|yi|dv|ug|ku)(?:-|$)/i.test(html.lang || "");
  return { hasDark, hasAnimations, isRtl };
}

export async function waitForPageSettle(): Promise<SettleResult> {
  try {
    await document.fonts.ready;
  } catch {
    // FontFaceSet.ready can reject on broken @font-face rules; continue with fallback fonts.
  }
  for (
    const deadline = performance.now() + 1200;
    performance.now() < deadline && query("[data-bj-late],script[data-bj-p]");
  ) {
    await sleep(40);
  }
  scrollPageTo();
  await nextFrames();
  let prev = captureSnapshot();
  for (let i = 0; i < 6; i++) {
    await sleep(75);
    const cur = captureSnapshot();
    const changed = [...cur.boxes].some(([el, box]) => hasMoved(box, prev.boxes.get(el), 1));
    prev = cur;
    if (!changed) break;
  }
  idleElements.clear();
  for (let pass = 0; pass < 2; pass++) {
    await sleep(120);
    const next = captureSnapshot();
    for (const [el, box] of next.boxes) {
      if (
        (prev.boxes.has(el) && hasMoved(box, prev.boxes.get(el), 0.3)) ||
        el
          .getAnimations?.()
          .some((anim) => anim.playState === "running" && anim.effect?.getTiming?.().iterations === Infinity)
      ) {
        idleElements.add(el);
      }
    }
    prev = next;
  }
  return {
    total: prev.total,
    cls: computeWorstCls(),
    moves: earlySnapshot ? diffSnapshots({ before: earlySnapshot, after: prev, kind: "load" }).moves : [],
    caps: detectPageCapabilities(),
  };
}
