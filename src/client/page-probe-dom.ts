/** Browser-only DOM, color, selector, and visible-tree traversal helpers for the page probe. */

export type ProbeSeverity = "error" | "warning";
export type DiffKind = "load" | "focus" | "hover" | "open" | "submit";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapshotBox extends Rect {
  inOverlay: boolean;
  ariaHidden: boolean;
  fixed: boolean;
  outOfFlow: boolean;
}

export interface LayoutSnapshot {
  total: number;
  scrollY: number;
  clientWidth: number;
  boxes: Map<Element, SnapshotBox>;
}

export interface VisualAuditOptions {
  mobile?: boolean;
  skipImages?: boolean;
  skipContrast?: boolean;
  rtl?: boolean;
  reducedMotion?: boolean;
  darkMode?: boolean;
}

export interface MoveHit {
  selector: string;
  landmark: string;
  from: Rect;
  to: Rect;
  detail: string;
  fix: string;
  severity: ProbeSeverity;
  dedupKey: string;
  kind?: string;
}

export interface DiffResult {
  moves: MoveHit[];
  openedOverlays: string[];
}

export interface StaticHit {
  kind: string;
  severity: ProbeSeverity;
  selector: string;
  landmark: string;
  detail: string;
  fix?: string;
  dedupKey?: string;
}

export interface ClsSummary {
  score: number;
  selector: string;
  from: Rect | null;
  to: Rect | null;
}

export interface PageCapabilities {
  hasDark: boolean;
  hasAnimations: boolean;
  isRtl: boolean;
}

export interface SettleResult {
  total: number;
  cls: ClsSummary;
  moves: MoveHit[];
  caps: PageCapabilities;
}

export interface ActiveFocusResult {
  focusId: number;
  selector: string;
  landmark: string;
  invisibleRing: boolean;
  lostOrHidden: boolean;
  moves: MoveHit[];
  signature: string;
}

export interface IslandRecord {
  name: string;
  selector: string;
  hydrated: boolean;
  hasBox: boolean;
  signature: string;
  isEmpty: boolean;
}

export interface IslandScanResult {
  islands: IslandRecord[];
  unmountedEnhance: string[];
  unswappedDefer: string[];
  hasNavigation: boolean;
  visibleBlocks: string[];
  textLength: number;
}

export interface NoJsIslandResult {
  textLength: number;
  hiddenBlocks: string[];
  islands: IslandRecord[];
}

export interface HoverTarget {
  selector: string;
  landmark: string;
  signature: string;
}

export interface ControlTarget {
  selector: string;
  kind: string;
  controlsId: string;
  landmark: string;
  signature: string;
}

export interface FormTarget {
  formSelector: string;
  submitSelector: string;
  landmark: string;
}

export interface DiscoverResult {
  hovers: HoverTarget[];
  controls: ControlTarget[];
  forms: FormTarget[];
  links: string[];
  extraHovers: number;
  extraControls: number;
}

export interface PrepFocusResult {
  total: number;
  signatures: string[];
  mainFocusables: { selector: string; signature: string }[];
}

export interface ElementBoxResult {
  selector: string;
  centerX: number;
  centerY: number;
  bottomY: number;
}

export interface ExtraStateResult {
  name: string;
  hits: StaticHit[];
}

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface ClipBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface VisibleElementContext {
  element: Element;
  style: CSSStyleDeclaration;
  box: DOMRect;
  ariaHidden: boolean;
  isFixed: boolean;
  inProse: boolean;
  scrollTop: number;
  scrollLeft: number;
  clipsX: boolean;
  clipBounds: ClipBounds;
  background: Rgba | null;
  inOverlay: boolean;
}

interface WalkNodeState {
  element: Element | null;
  ariaHidden: boolean;
  isFixed: boolean;
  inProse: boolean;
  scrollTop: number;
  scrollLeft: number;
  clipsX: boolean;
  clipBounds: ClipBounds;
  background: Rgba | null;
  inOverlay: boolean;
}

export interface PageProbeApi {
  settle: () => Promise<SettleResult>;
  audit: (options?: VisualAuditOptions) => StaticHit[];
  frames: () => Promise<void>;
  clickMs: () => number;
  mark: () => void;
  diff: (kind: DiffKind, triggerSel?: string, controlsId?: string, bottom?: number) => Promise<DiffResult>;
  reverted: (selector: string, toRect: Rect) => boolean;
  overlays: (selectors: string[]) => string[];
  islands: (visibleBlocks?: string[]) => Promise<IslandScanResult | NoJsIslandResult>;
  discover: () => DiscoverResult;
  extra: (runRtl: boolean) => Promise<ExtraStateResult[]>;
  prepFocus: (blurOnly?: boolean) => Promise<PrepFocusResult>;
  focusPrev: (selector: string) => boolean;
  activeFocus: (wantDiff: boolean) => Promise<ActiveFocusResult | null>;
  box: (selector: string) => ElementBoxResult | null;
  closeDialog: () => Promise<boolean>;
  fillForm: (formSelector: string, submitSelector?: string) => void;
}

export interface ProbeWindow extends Window {
  __bj?: PageProbeApi;
}

const SKIP_TAGS = /^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT|LINK|META|DEFS|TITLE|HEAD)$/;
export const INLINE_TAGS = /^(?:CODE|SPAN|EM|STRONG|B|I|SMALL)$/;
export const OVERLAY_SEL =
  "dialog,[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=tooltip],:popover-open";
export const INTERACTIVE_SEL =
  "a[href],button:not(:disabled),summary,select,input:not([type=hidden]),[role=tab],[role=button],[role=link]";
export const FOCUSABLE_SEL = INTERACTIVE_SEL + ',textarea,[tabindex]:not([tabindex="-1"])';

const colorCache = new Map<string, Rgba>();
let colorContext: CanvasRenderingContext2D | null = null;

export const rootEl = () => document.documentElement;
export const query = (selector: string, scope: ParentNode = document) => scope.querySelector(selector);
export const queryAll = (selector: string, scope: ParentNode = document) => [...scope.querySelectorAll(selector)];
export const attr = (el: Element | null, name: string) => el?.getAttribute(name) || "";
export const closest = (el: Element | null, selector: string) => el?.closest(selector) ?? null;
export const boxOf = (el: Element) => el.getBoundingClientRect();
export const styleOf = (el: Element) => getComputedStyle(el);
export const isVisibleStyle = (style: CSSStyleDeclaration, minOpacity = 0.05) =>
  style.display !== "none" && style.visibility !== "hidden" && +style.opacity > minOpacity;
export const scrollPageTo = (top = 0) => scrollTo({ top, left: 0, behavior: "instant" });
export const toRect = (box: Rect): Rect => ({ x: box.x, y: box.y, width: box.width, height: box.height });
export const isHiddenSubtree = (el: Element) =>
  !!closest(el, "[inert]") || (!!closest(el, "details:not([open])") && !closest(el, "summary"));
export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
export const nextFrames = () =>
  new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
export const elementSignature = (el: Element) =>
  `${el.tagName}.${typeof el.className === "string" ? el.className.trim() : ""}:${attr(el, "role")}`;
export const landmarkOf = (el: Element | null) =>
  closest(el, "header,footer,nav,main,[role=banner],[role=contentinfo],[role=navigation]")?.tagName.toLowerCase() ?? "";
export const labelOf = (el: Element | null) =>
  (attr(el, "aria-label") || el?.textContent || "").trim().replace(/\s+/g, " ").slice(0, 26) || selectorOf(el);
export const normalizeSelector = (selector: string) => selector.replace(/:nth-of-type\(\d+\)/g, "");

export function selectorOf(element: Element | null): string {
  if (!element || element.nodeType !== 1) return "";
  const parts: string[] = [];
  for (
    let cur: Element | null = element, depth = 0;
    cur && cur !== document.body && depth < 3;
    depth++, cur = cur.parentElement
  ) {
    if (cur.id) {
      parts.unshift("#" + CSS.escape(cur.id));
      break;
    }
    const cls =
      typeof cur.className === "string" &&
      cur.className
        .trim()
        .split(/\s+/)
        .find((token) => token && !/^[_a-z0-9]{8,}$/i.test(token));
    const siblings = cur.parentElement
      ? [...cur.parentElement.children].filter((child) => child.tagName === cur.tagName)
      : [];
    parts.unshift(
      cur.tagName.toLowerCase() +
        (cls ? "." + CSS.escape(cls) : "") +
        (siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(cur) + 1})` : ""),
    );
  }
  return parts.join(">") || element.tagName.toLowerCase();
}

export function parseColor(cssColor: string): Rgba | null {
  if (!cssColor || cssColor === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (/^rgba?\(/i.test(cssColor)) {
    const nums = cssColor.match(/\d[\d.]*/g)?.map(Number);
    return nums ? { r: nums[0], g: nums[1], b: nums[2], a: nums[3] ?? 1 } : null;
  }
  let cached = colorCache.get(cssColor);
  if (!cached && (colorContext ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true }))) {
    colorContext.clearRect(0, 0, 1, 1);
    colorContext.fillStyle = cssColor;
    colorContext.fillRect(0, 0, 1, 1);
    const px = colorContext.getImageData(0, 0, 1, 1).data;
    cached = { r: px[0], g: px[1], b: px[2], a: px[3] / 255 };
    colorCache.set(cssColor, cached);
  }
  return cached ?? null;
}

export const mixRgba = (fg: Rgba, alpha: number, bg: Rgba): Rgba => ({
  r: fg.r * alpha + bg.r * (1 - alpha),
  g: fg.g * alpha + bg.g * (1 - alpha),
  b: fg.b * alpha + bg.b * (1 - alpha),
  a: 1,
});

const linearChannel = (channel: number) =>
  (channel /= 255) <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

export const relativeLuminance = (color: Rgba) =>
  0.2126 * linearChannel(color.r) + 0.7152 * linearChannel(color.g) + 0.0722 * linearChannel(color.b);

function resolveRootBackground(): Rgba | null {
  const html = rootEl();
  let rootBg: Rgba | null =
    html && styleOf(html).colorScheme.includes("dark")
      ? { r: 18, g: 18, b: 18, a: 1 }
      : { r: 255, g: 255, b: 255, a: 1 };
  for (const node of [html, document.body]) {
    if (!node) continue;
    const style = styleOf(node);
    const bgColor = parseColor(style.backgroundColor);
    rootBg =
      style.backgroundImage !== "none"
        ? null
        : rootBg && bgColor && bgColor.a > 0
          ? mixRgba(bgColor, bgColor.a, rootBg)
          : rootBg;
  }
  return rootBg;
}

export function walkVisibleDom(visit: (ctx: VisibleElementContext) => void) {
  const rootBg = resolveRootBackground();
  const walkNode = (state: WalkNodeState) => {
    const el = state.element;
    if (!el || el.nodeType !== 1 || SKIP_TAGS.test(el.tagName) || isHiddenSubtree(el)) return;
    const style = styleOf(el);
    if (!isVisibleStyle(style, 0.01)) return;
    const ariaHidden = state.ariaHidden || attr(el, "aria-hidden") === "true";
    const isFixed = state.isFixed || /fixed|sticky/.test(style.position);
    const box = boxOf(el);
    const inOverlay =
      state.inOverlay || el.matches(OVERLAY_SEL) || (/absolute|fixed/.test(style.position) && +style.zIndex >= 10);
    let background = style.backgroundImage !== "none" || style.backdropFilter !== "none" ? null : state.background;
    if (background) {
      const parsed = parseColor(style.backgroundColor);
      if (parsed && parsed.a > 0) background = mixRgba(parsed, parsed.a, background);
    }

    visit({
      element: el,
      style,
      box,
      ariaHidden,
      isFixed,
      inProse: state.inProse,
      scrollTop: state.scrollTop,
      scrollLeft: state.scrollLeft,
      clipsX: state.clipsX,
      clipBounds: state.clipBounds,
      background,
      inOverlay,
    });
    if (el.tagName === "svg" || el.namespaceURI?.includes("svg")) return;

    const clipsX = state.clipsX || /hidden|clip|auto|scroll/.test(style.overflowX);
    const clipBounds: ClipBounds =
      clipsX || /hidden|clip|auto|scroll/.test(style.overflowY)
        ? {
            left: Math.max(state.clipBounds.left, box.left),
            top: Math.max(state.clipBounds.top, box.top),
            right: Math.min(state.clipBounds.right, box.right),
            bottom: Math.min(state.clipBounds.bottom, box.bottom),
          }
        : state.clipBounds;
    const inProse = state.inProse || /^(?:P|LI|DD|TD|BLOCKQUOTE|FIGCAPTION)$/.test(el.tagName);
    const scrollTop = state.scrollTop + el.scrollTop;
    const scrollLeft = state.scrollLeft + el.scrollLeft;

    for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
      walkNode({
        element: child,
        ariaHidden,
        isFixed,
        inProse,
        scrollTop,
        scrollLeft,
        clipsX,
        clipBounds,
        background,
        inOverlay,
      });
    }
  };

  if (!document.body) return;
  const unbounded: ClipBounds = { left: -1e9, top: -1e9, right: 1e9, bottom: 1e9 };
  for (let child = document.body.firstElementChild; child; child = child.nextElementSibling) {
    walkNode({
      element: child,
      ariaHidden: false,
      isFixed: false,
      inProse: false,
      scrollTop: 0,
      scrollLeft: 0,
      clipsX: false,
      clipBounds: unbounded,
      background: rootBg,
      inOverlay: false,
    });
  }
}
