import { fwPath } from "../core/fw-path";
import type {
  ActiveFocusResult,
  ControlTarget,
  DiffResult,
  DiscoverResult,
  ElementBoxResult,
  ExtraStateResult,
  IslandRecord,
  IslandScanResult,
  MoveHit,
  NoJsIslandResult,
  PrepFocusResult,
  SettleResult,
  StaticHit,
  VisualAuditOptions,
} from "../client/page-probe";
import { normalizeSelector } from "../client/page-probe-dom";
import { parseErrorLocation } from "../core/constants";
import type { BrowserPageCoverage, CheckFinding, CheckSeverity } from "./shared";

export { normalizeSelector };

export interface RawBrowserFinding extends CheckFinding {
  landmark?: string;
  screenshotBase64?: string;
  dedupKey?: string;
  located?: boolean;
  overflowPx?: number;
}

export interface BrowserPageJob {
  page: string;
  htmlRel: string;
  sourceFile: string;
  isErrorPage: boolean;
  full: boolean;
  checkNavigation: boolean;
  templateKey: string;
  representativePage?: string;
}

export interface BrowserWorkerConfig {
  origin: string;
  hasNavigation: boolean;
  siteHasRtl: boolean;
}

interface TabState {
  suppressErrors: boolean;
  simulateFormError: boolean;
  formErrorTriggered: boolean;
  throttleResources: boolean;
  isErrorPage: boolean;
  onError: (message: string) => void;
  onHttpError: (status: number, path: string) => void;
}

interface BrowserTab {
  view: Bun.WebView;
  probeScript: string;
  state: TabState;
  cdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  emulate: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  moveMouse: (x: number, y: number) => Promise<Record<string, unknown>>;
  callProbe: <T = unknown>(fn: string, ...args: unknown[]) => Promise<T>;
  captureShot: () => Promise<string>;
  close: () => void;
}

interface PageRunContext {
  tab: BrowserTab;
  config: BrowserWorkerConfig;
  job: BrowserPageJob;
  url: string;
  repSigs: Set<string>;
  findings: RawBrowserFinding[];
  visited: string[];
  unreached: { state: string; reason: string }[];
  maxCls: number;
  unexpectedMoves: number;
  currentState: string;
  currentWidth: number;
  initialSettle: SettleResult;
  brokenImageUrls: Set<string>;
  islands: IslandRecord[];
  visibleBlocks: string[];
  textWithJs: number;
  discovered: DiscoverResult;
  stopEarly: boolean;
  enterState: (name: string) => void;
  recordUnreached: (state: string, reason: string) => void;
  pushFinding: (
    kind: string,
    severity: CheckSeverity,
    element: string,
    detail: string,
    extra?: Partial<RawBrowserFinding>,
  ) => void;
  visit: (throttle?: boolean) => Promise<SettleResult>;
  recordMoves: (moves: MoveHit[], state?: string) => Promise<void>;
  recordCls: (result: SettleResult, state: string) => Promise<void>;
  recordStaticHits: (hits: StaticHit[]) => Promise<void>;
  auditVisual: (options?: VisualAuditOptions) => Promise<void>;
}

type BrowserStateCheck = (ctx: PageRunContext) => Promise<void>;

const VIEWPORT_WIDTHS = [1024, 900, 768, 640, 540, 390];
const SLOW_RESOURCE_DELAYS: Record<string, number> = { Stylesheet: 100, Font: 220, Image: 160, Script: 240 };

export const BROWSER_FIXES: Record<string, string> = {
  cls: "Set width/height, font fallback, or <Defer> size.",
  "horizontal-overflow": "Add `max-width: 100%`, `min-width: 0`, or `overflow-x: auto`.",
  "text-clipped": "Allow wrapping, remove fixed size, or use ellipsis.",
  "text-overlap": "Remove fixed height or negative margins.",
  "small-tap-target": "Make targets >= 24px or add 24px spacing.",
  "broken-image": "Fix src or add file in public/.",
  "oversized-image": "Use <Image> or responsive srcset.",
  "reduced-motion-ignored": "Disable in `@media (prefers-reduced-motion: reduce)`.",
  "island-not-started": "Fix client errors and island/enhance export.",
  "hydration-mismatch": "Keep SSR deterministic; move browser code to useEffect.",
  "hidden-without-js": "Render initial HTML visible without JS.",
  "defer-main-content":
    "Render primary content directly (or use a personal() part without fallback) and keep <Defer> for secondary sections.",
  "focus-invisible": "Add a visible `:focus-visible` outline.",
  "focus-lost": "Keep focus visible and restore trigger focus on close.",
  "focus-trapped": "Trap Tab only in open modals with Escape.",
  "slow-click": "Defer heavy work in click handler.",
  "console-error": "Fix error in stack trace.",
  "failed-request": "Ensure local route/asset returns 2xx.",
};

let cachedProbeScript: Promise<string> | undefined;

function loadPageProbeScript(): Promise<string> {
  return (cachedProbeScript ??= Bun.build({
    entrypoints: [fwPath(import.meta.dir, "../client/page-probe.ts")],
    target: "browser",
    format: "iife",
    minify: true,
  }).then(async (result) => {
    if (!result.success) throw new Error(result.logs.map((log) => log.message).join("\n"));
    return result.outputs[0].text();
  }));
}

async function openBrowserTab(origin: string): Promise<BrowserTab> {
  const state: TabState = {
    suppressErrors: false,
    simulateFormError: false,
    formErrorTriggered: false,
    throttleResources: false,
    isErrorPage: false,
    onError: () => {},
    onHttpError: () => {},
  };

  let view: Bun.WebView;
  try {
    const argv = process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
    view = new Bun.WebView({
      backend: { type: "chrome", url: false, ...(argv.length ? { argv } : {}) },
      width: 1280,
      height: 800,
      console: (type: string, ...args: unknown[]) => {
        if (state.suppressErrors || type !== "error") return;
        const message = args
          .map((arg) =>
            typeof arg === "object" && arg && "description" in arg
              ? String((arg as { description: string }).description)
              : String(arg),
          )
          .join(" ");
        state.onError(message);
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw /chrome|chromium|browser|executable|not found|enoent/i.test(msg)
      ? new Error(`${msg}\n\nInstall Chrome or set BUN_CHROME_PATH.`)
      : err;
  }

  let cdpQueue: Promise<unknown> = Promise.resolve();
  const cdp = (method: string, params?: Record<string, unknown>) => {
    // CDP commands are serialized per tab; closed/navigated targets resolve to an empty object.
    cdpQueue = cdpQueue.then(() => view.cdp(method, params)).catch(() => ({}));
    return cdpQueue as Promise<Record<string, unknown>>;
  };
  const fetchCdp = (method: string, params: Record<string, unknown>) => cdp(`Fetch.${method}`, params);
  const emulate = (method: string, params: Record<string, unknown>) => cdp(`Emulation.${method}`, params);
  const moveMouse = (x: number, y: number) => cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const callProbe = <T = unknown>(fn: string, ...args: unknown[]) =>
    view.evaluate(`window.__bj.${fn}(${args.map((arg) => JSON.stringify(arg)).join(",")})`) as Promise<T>;
  const captureShot = () =>
    view.screenshot({ format: "webp", quality: 55, encoding: "base64" }).then(
      (data) => data as string,
      () => "",
    );

  view.addEventListener("Fetch.requestPaused", (event: Event) => {
    const { requestId, request, resourceType } = (event as MessageEvent).data as {
      requestId: string;
      resourceType?: string;
      request: { url: string; method: string };
    };
    // A page can show text and images of others, and those must not reach what else runs on this computer.
    if (URL.parse(request.url)?.origin !== origin) {
      void fetchCdp("failRequest", { requestId, errorReason: "BlockedByClient" });
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      if (state.simulateFormError && resourceType !== "Document") {
        state.formErrorTriggered = true;
        void Bun.sleep(140).then(() =>
          fetchCdp("fulfillRequest", {
            requestId,
            responseCode: 500,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: btoa('{"error":"Simulated"}'),
          }),
        );
      } else {
        void fetchCdp("failRequest", { requestId, errorReason: "Aborted" });
      }
      return;
    }
    const delayMs = state.throttleResources ? (SLOW_RESOURCE_DELAYS[resourceType ?? ""] ?? 0) : 0;
    if (delayMs) void Bun.sleep(delayMs).then(() => fetchCdp("continueRequest", { requestId }));
    else void fetchCdp("continueRequest", { requestId });
  });

  view.addEventListener("Runtime.exceptionThrown", (event: Event) => {
    if (state.suppressErrors) return;
    const data = (event as MessageEvent).data as {
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    state.onError(data.exceptionDetails?.exception?.description || data.exceptionDetails?.text || "Uncaught exception");
  });

  view.addEventListener("Network.responseReceived", (event: Event) => {
    if (state.suppressErrors || state.isErrorPage) return;
    const response = ((event as MessageEvent).data as { response?: { status?: number; url?: string } }).response;
    if ((response?.status ?? 0) >= 400 && (response?.url ?? "").startsWith(origin)) {
      state.onHttpError(response!.status!, response!.url!.slice(origin.length));
    }
  });

  const probeScript = await loadPageProbeScript();
  await view.navigate("about:blank");
  for (const [method, params] of [
    ["Network.enable"],
    ["Runtime.enable"],
    ["DOM.enable"],
    ["CSS.enable"],
    ["Fetch.enable", { patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }] }],
    ["Page.addScriptToEvaluateOnNewDocument", { source: probeScript }],
  ] as [string, Record<string, unknown>?][]) {
    await cdp(method, params);
  }

  return { view, probeScript, state, cdp, emulate, moveMouse, callProbe, captureShot, close: () => view.close() };
}

async function checkIslandsAndHydration(ctx: PageRunContext) {
  let scan = await ctx.tab.callProbe<IslandScanResult>("islands");
  if (!ctx.findings.some((f) => f.kind === "console-error" || f.kind === "failed-request")) {
    for (
      let attempt = 0;
      attempt < 16 &&
      (scan.islands.some((item) => item.hasBox && !item.hydrated) ||
        (!ctx.config.hasNavigation && !scan.hasNavigation && scan.unmountedEnhance.length > 0));
      attempt++
    ) {
      await Bun.sleep(50);
      scan = await ctx.tab.callProbe<IslandScanResult>("islands");
    }
  }
  ctx.islands = scan.islands;
  ctx.visibleBlocks = scan.visibleBlocks;
  ctx.textWithJs = scan.textLength;
  ctx.visited.push("islands");
  for (const item of scan.islands) {
    if (item.hasBox && !item.hydrated) {
      ctx.pushFinding("island-not-started", "error", item.selector, `Island ${item.name} never hydrated`);
    }
  }
  if (!ctx.config.hasNavigation && !scan.hasNavigation) {
    for (const sel of scan.unmountedEnhance)
      ctx.pushFinding("island-not-started", "error", sel, `enhance() ${sel} never mounted`);
  }
  for (const sel of scan.unswappedDefer)
    ctx.pushFinding("island-not-started", "error", sel, `<Defer> ${sel} never swapped`);
  if (ctx.job.isErrorPage) {
    ctx.stopEarly = true;
    return;
  }
  ctx.discovered = await ctx.tab.callProbe<DiscoverResult>("discover");
}

async function checkKeyboardFocus(ctx: PageRunContext) {
  let invisibleCount = 0;
  let lostCount = 0;
  const recordFocus = async (active: ActiveFocusResult, stateLabel: string) => {
    if (active.moves.length) await ctx.recordMoves(active.moves, stateLabel);
    if (active.lostOrHidden && !lostCount++) {
      ctx.pushFinding("focus-lost", "error", active.selector, `Tab focused hidden/offscreen ${active.selector}`, {
        state: stateLabel,
        landmark: active.landmark,
      });
    } else if (active.invisibleRing && invisibleCount++ < 2) {
      ctx.pushFinding("focus-invisible", "warning", active.selector, `${active.selector} has no visible focus ring`, {
        state: stateLabel,
        landmark: active.landmark,
      });
    }
  };

  const prep = await ctx.tab.callProbe<PrepFocusResult>("prepFocus");
  if (ctx.job.full) {
    ctx.enterState("tab");
    const visitedIds: number[] = [];
    const seenSigs = new Set<string>();
    for (let step = 0, moveCount = 0; step < 48; step++) {
      await ctx.tab.view.press("Tab");
      const active = await ctx.tab.callProbe<ActiveFocusResult | null>("activeFocus", moveCount < 2);
      if (!active) {
        if (!step && prep.total > 0 && !lostCount++) {
          ctx.pushFinding("focus-lost", "warning", "body", "First Tab left focus on body");
        }
        break;
      }
      seenSigs.add(active.signature);
      ctx.repSigs.add(`f|${active.signature}`);
      moveCount += active.moves.length;
      await recordFocus(active, `tab#${step + 1}`);
      if (visitedIds.includes(active.focusId) && step > 1) {
        if (active.focusId !== visitedIds[0] && prep.total >= 4) {
          ctx.pushFinding("focus-trapped", "error", active.selector, `Tab focus trapped at ${active.selector}`, {
            state: `tab#${step + 1}`,
            landmark: active.landmark,
          });
        }
        break;
      }
      visitedIds.push(active.focusId);
      if (step >= 15 && seenSigs.size >= prep.signatures.length) break;
    }
    const missedFocus = prep.signatures.filter((sig) => !seenSigs.has(sig)).length;
    if (missedFocus > 0)
      ctx.recordUnreached("tab", `${missedFocus} distinct focusable kind(s) not reached within 48 Tabs`);
    await ctx.tab.callProbe("prepFocus", true);
    return;
  }

  for (const { selector, signature } of prep.mainFocusables) {
    if (ctx.repSigs.has(`f|${signature}`)) continue;
    ctx.enterState("tab");
    if (await ctx.tab.callProbe<boolean>("focusPrev", selector)) {
      await ctx.tab.view.press("Tab");
      const active = await ctx.tab.callProbe<ActiveFocusResult | null>("activeFocus", true);
      if (active) await recordFocus(active, `tab:${selector}`);
    }
  }
}

async function checkHoverStates(ctx: PageRunContext) {
  const targets = ctx.job.full
    ? ctx.discovered.hovers
    : ctx.discovered.hovers.filter(
        ({ landmark, signature }) => (!landmark || landmark === "main") && !ctx.repSigs.has(`h|${signature}`),
      );

  if (!targets.length) {
    if (ctx.job.full) ctx.recordUnreached("hover", "no interactive elements");
    return;
  }

  ctx.enterState("hover");
  const rootId = ((await ctx.tab.cdp("DOM.getDocument", { depth: 0 })) as { root?: { nodeId?: number } })?.root?.nodeId;
  for (let i = 0, hoverMoves = 0; i < targets.length && hoverMoves < 2; i++) {
    const { selector, signature } = targets[i];
    if (ctx.job.full) ctx.repSigs.add(`h|${signature}`);
    const box = await ctx.tab.callProbe<ElementBoxResult | null>("box", selector);
    if (!box) continue;
    const nodeId = rootId
      ? ((await ctx.tab.cdp("DOM.querySelector", { nodeId: rootId, selector })) as { nodeId?: number })?.nodeId
      : 0;
    if (nodeId) await ctx.tab.cdp("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
    await ctx.tab.moveMouse(box.centerX, box.centerY);
    await ctx.tab.callProbe("frames");
    const { moves } = await ctx.tab.callProbe<DiffResult>("diff", "hover", selector);
    const hoverShot = moves.length ? await ctx.tab.captureShot() : "";
    if (nodeId) await ctx.tab.cdp("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
    await ctx.tab.moveMouse(1, 1);
    if (!moves.length) continue;

    await ctx.tab.callProbe("frames");
    const realMoves: MoveHit[] = [];
    for (const hit of moves) {
      if (await ctx.tab.callProbe<boolean>("reverted", hit.selector, hit.to)) realMoves.push(hit);
    }
    if (!realMoves.length) continue;
    hoverMoves += realMoves.length;
    for (const hit of realMoves) {
      ctx.unexpectedMoves++;
      ctx.pushFinding(hit.kind ?? "unexpected-movement", hit.severity, hit.selector, hit.detail, {
        state: `hover:${selector}`,
        fix: hit.fix,
        moved: { from: hit.from, to: hit.to },
        landmark: hit.landmark,
        screenshotBase64: hoverShot,
        dedupKey: hit.dedupKey,
      });
    }
  }
  await ctx.tab.moveMouse(1, 1);
  if (ctx.job.full && ctx.discovered.extraHovers > 0) {
    ctx.recordUnreached("hover", `${ctx.discovered.extraHovers} distinct hover target(s) beyond cap`);
  }
}

async function exerciseControl(ctx: PageRunContext, control: ControlTarget, stateLabel: string) {
  const { selector, kind, controlsId } = control;
  ctx.currentState = stateLabel;
  const box = await ctx.tab.callProbe<ElementBoxResult | null>("box", selector);
  if (!box) return;
  await ctx.tab.callProbe("clickMs");
  await ctx.tab.view.click(box.centerX, box.centerY);
  await ctx.tab.callProbe("frames");
  const ms = await ctx.tab.callProbe<number>("clickMs");
  if (ms > 200) {
    ctx.pushFinding("slow-click", ms > 500 ? "error" : "warning", selector, `Clicking ${selector} took ${ms} ms`, {
      state: `click:${selector}`,
    });
  }
  await Bun.sleep(110);
  const { moves, openedOverlays } = await ctx.tab.callProbe<DiffResult>(
    "diff",
    "open",
    selector,
    controlsId,
    kind === "accordion" || kind === "tab" ? box.bottomY : undefined,
  );
  await ctx.recordMoves(moves, `${stateLabel}(${selector})`);
  await ctx.auditVisual({ skipImages: true });

  ctx.currentState = `close:${kind}`;
  if (kind === "accordion") {
    await ctx.tab.view.click(box.centerX, box.centerY);
    await Bun.sleep(90);
  } else if (kind !== "tab") {
    await ctx.tab.view.press("Escape");
    await Bun.sleep(220);
    if ((await ctx.tab.callProbe<boolean>("closeDialog")) && kind === "dialog") {
      ctx.pushFinding("focus-lost", "warning", selector, `Closing dialog (${selector}) dropped focus to body`, {
        state: `close:dialog(${selector})`,
      });
    }
  }
  if (openedOverlays.length && kind !== "tab") {
    let stuck = await ctx.tab.callProbe<string[]>("overlays", openedOverlays);
    if (stuck.length && kind !== "dialog") {
      await ctx.tab.view.click(box.centerX, box.centerY);
      await Bun.sleep(110);
      stuck = await ctx.tab.callProbe<string[]>("overlays", openedOverlays);
    }
    if (stuck.length) {
      ctx.pushFinding("focus-trapped", "error", stuck[0], `Opening ${selector} leaves ${stuck[0]} unable to close`, {
        state: `close:${kind}(${selector})`,
        fix: "Close overlay on Escape and trigger toggle.",
        screenshotBase64: await ctx.tab.captureShot(),
      });
    }
  }
}

async function checkInteractiveControls(ctx: PageRunContext) {
  if (ctx.job.full) {
    const testedKinds = new Set<string>();
    for (const control of ctx.discovered.controls) {
      testedKinds.add(control.kind);
      ctx.repSigs.add(`c|${control.kind}|${control.signature}`);
      ctx.visited.push(`${control.kind}:open/close`);
      await exerciseControl(ctx, control, `open:${control.kind}`);
    }
    for (const kind of ["menu", "dialog", "tab", "accordion", "select"]) {
      if (!testedKinds.has(kind)) ctx.recordUnreached(kind, `no ${kind}`);
    }
    if (ctx.discovered.extraControls > 0) {
      ctx.recordUnreached("controls", `${ctx.discovered.extraControls} distinct control kind(s) beyond cap`);
    }
  } else {
    for (const control of ctx.discovered.controls) {
      if (
        (!control.landmark || control.landmark === "main") &&
        !ctx.repSigs.has(`c|${control.kind}|${control.signature}`)
      ) {
        ctx.visited.push(`${control.kind}:open/close`);
        await exerciseControl(ctx, control, `open:${control.kind}`);
      }
    }
    ctx.recordUnreached("shared-states", `same layout & chrome as ${ctx.job.representativePage ?? "earlier page"}`);
  }
  await ctx.tab.callProbe("prepFocus", true);
}

async function checkResponsiveViewports(ctx: PageRunContext) {
  for (const width of ctx.job.full ? VIEWPORT_WIDTHS : [768, 390]) {
    ctx.currentWidth = width;
    ctx.enterState(`w:${width}`);
    await ctx.tab.view.resize(width, width < 500 ? 844 : width < 800 ? 1024 : 800);
    await ctx.tab.callProbe("frames");
    await ctx.auditVisual({ mobile: width <= 420, skipImages: true, skipContrast: width !== 390 });
  }
  await ctx.tab.view.resize(1280, 800);
  ctx.currentWidth = 1280;
  await ctx.tab.callProbe("frames");
}

async function checkMediaAndTextZoom(ctx: PageRunContext) {
  const mediaChecks: {
    enabled: boolean;
    name: string;
    feature: string;
    value: string;
    audit: VisualAuditOptions;
    reason: string;
  }[] = [
    {
      enabled: ctx.initialSettle.caps.hasDark,
      name: "dark-mode",
      feature: "prefers-color-scheme",
      value: "dark",
      audit: { skipImages: true, darkMode: true },
      reason: "no dark CSS",
    },
    {
      enabled: ctx.initialSettle.caps.hasAnimations,
      name: "reduced-motion",
      feature: "prefers-reduced-motion",
      value: "reduce",
      audit: { skipImages: true, skipContrast: true, reducedMotion: true },
      reason: "no animations",
    },
  ];
  for (const check of mediaChecks) {
    if (!check.enabled) {
      ctx.recordUnreached(check.name, check.reason);
      continue;
    }
    ctx.enterState(check.name);
    await ctx.tab.emulate("setEmulatedMedia", {
      features:
        check.name === "dark-mode"
          ? [
              { name: check.feature, value: check.value },
              { name: "prefers-reduced-motion", value: "reduce" },
            ]
          : [{ name: check.feature, value: check.value }],
    });
    if (check.name === "dark-mode") {
      await ctx.tab.view
        .evaluate(
          "(() => { const s = document.createElement('style'); s.id = '__bj_notrans'; s.textContent = '*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-duration:0s!important}'; document.head?.appendChild(s); try { document.getAnimations?.().forEach((a) => a.finish()); } catch {} })()",
        )
        .catch(() => {});
    }
    await ctx.tab.callProbe("frames");
    await ctx.auditVisual(check.audit);
    await ctx.tab.emulate("setEmulatedMedia", { features: [] });
    if (check.name === "dark-mode") {
      // A color that changes back takes its time without this style, and would still move in the next check.
      await ctx.tab.callProbe("frames");
      await ctx.tab.view.evaluate("document.getElementById('__bj_notrans')?.remove()").catch(() => {});
    }
  }
  const runRtl = ctx.config.siteHasRtl || ctx.initialSettle.caps.isRtl;
  if (!runRtl) ctx.recordUnreached("rtl", "no RTL page or locale");
  for (const extra of await ctx.tab.callProbe<ExtraStateResult[]>("extra", runRtl)) {
    ctx.enterState(extra.name);
    await ctx.recordStaticHits(extra.hits);
  }
}

const MAX_FORMS = 6;

async function checkForms(ctx: PageRunContext) {
  const activeForms = ctx.job.full
    ? ctx.discovered.forms
    : ctx.discovered.forms.filter((form) => !form.landmark || form.landmark === "main");
  if (!activeForms.length) {
    if (ctx.job.full) ctx.recordUnreached("form", "no form");
    return;
  }
  if (activeForms.length > MAX_FORMS) {
    ctx.recordUnreached("form", `${activeForms.length - MAX_FORMS} form(s) beyond cap`);
  }
  for (const { formSelector, submitSelector } of activeForms.slice(0, MAX_FORMS)) {
    ctx.visited.push("form:invalid", "form:submitting", "form:error");
    ctx.currentState = "form:invalid";
    await ctx.tab.callProbe("mark");
    await ctx.tab.callProbe("fillForm", formSelector);
    await ctx.tab.callProbe("frames");
    ctx.currentState = "form:submitting";
    ctx.tab.state.simulateFormError = true;
    ctx.tab.state.suppressErrors = true;
    ctx.tab.state.formErrorTriggered = false;
    await ctx.tab.callProbe("fillForm", formSelector, submitSelector);
    await Bun.sleep(70);
    const pending = await ctx.tab.callProbe<DiffResult>("diff", "submit");
    await Bun.sleep(160);
    ctx.currentState = "form:error";
    const errored = await ctx.tab.callProbe<DiffResult>("diff", "submit");
    ctx.tab.state.suppressErrors = false;
    ctx.tab.state.simulateFormError = false;
    if (ctx.tab.state.formErrorTriggered) {
      await ctx.recordMoves(pending.moves.slice(0, 2), "form:submitting");
      await ctx.recordMoves(errored.moves.slice(0, 2), "form:error");
    }
  }
}

async function checkNavigation(ctx: PageRunContext) {
  const { link, extraLinks } = ctx.discovered;
  const { full, checkNavigation: isFollowed } = ctx.job;
  if (full && !link) ctx.recordUnreached("navigation", "no internal link");
  else if (full && !isFollowed) ctx.recordUnreached("navigation", "links are followed on the first page only");
  else if (full && extraLinks) ctx.recordUnreached("navigation", `${extraLinks} other internal link(s) not followed`);
  if (!link || !isFollowed) return;
  ctx.enterState(ctx.config.hasNavigation ? "navigation:soft" : "navigation:link");
  await ctx.tab.view.navigate(ctx.url);
  await ctx.tab.callProbe("frames");
  // Navigation click/history steps may reject if the target triggers a full document swap mid-evaluate.
  await ctx.tab.view.evaluate(`document.querySelector(${JSON.stringify(link)})?.click()`).catch(() => {});
  for (const expr of ["history.back()", "history.forward()"]) {
    await Bun.sleep(240);
    await ctx.tab.view.evaluate(expr).catch(() => {});
  }
  await Bun.sleep(240);
}

async function checkSlowLoadAndJsOff(ctx: PageRunContext) {
  if (!ctx.job.full) return;
  ctx.enterState("slow-load");
  const slowSettle = await ctx.visit(true);
  await ctx.recordCls(slowSettle, "slow-load");
  if (!ctx.brokenImageUrls.size || slowSettle.cls.score >= 0.1) {
    await ctx.recordMoves(slowSettle.moves.slice(0, 2), "slow-load");
  }

  ctx.enterState("js-off");
  await ctx.tab.emulate("setScriptExecutionDisabled", { value: true });
  await ctx.tab.view.navigate(ctx.url);
  const noJs = (await ctx.tab.view.evaluate(
    `(() => { ${ctx.tab.probeScript}; return window.__bj.islands(${JSON.stringify(ctx.visibleBlocks)}); })()`,
  )) as NoJsIslandResult;
  const deferOnlyMain = (await ctx.tab.view.evaluate(`(() => {
    const main = document.querySelector("main");
    if (!main) return false;
    const boxes = [...main.querySelectorAll("[data-bj-late]")];
    if (!boxes.length) return false;
    const hasFallback = boxes.some((el) => (el.textContent || "").trim().length > 0);
    const hasTemplate = boxes.some((el) =>
      Boolean(document.querySelector(\`template[data-defer="\${CSS.escape(el.getAttribute("data-bj-late") || "")}"]\`)),
    );
    if (!hasFallback || !hasTemplate) return false;
    const clone = main.cloneNode(true);
    for (const el of clone.querySelectorAll("[data-bj-late],template,script,style")) el.remove();
    return (clone.textContent || "").trim().length === 0;
  })()`)) as boolean;
  const hiddenWithoutJs =
    noJs.hiddenBlocks.length > 0 || (ctx.textWithJs > 80 && noJs.textLength < ctx.textWithJs * 0.45);
  const noJsShot = hiddenWithoutJs ? await ctx.tab.captureShot() : "";
  await ctx.tab.emulate("setScriptExecutionDisabled", { value: false });
  if (deferOnlyMain) {
    ctx.pushFinding(
      "defer-main-content",
      "warning",
      "main",
      "Main content sits only inside <Defer> or a personal() part with a fallback; visitors without JavaScript stay on the fallback",
      { state: "js-off" },
    );
  }
  if (hiddenWithoutJs) {
    ctx.pushFinding(
      "hidden-without-js",
      "error",
      noJs.hiddenBlocks[0] || "main",
      noJs.hiddenBlocks.length
        ? `Hidden without JS: ${noJs.hiddenBlocks.slice(0, 3).join(", ")}`
        : `Text dropped ${ctx.textWithJs}->${noJs.textLength} chars without JS`,
      { state: "js-off", screenshotBase64: noJsShot },
    );
  }
  const ssrByName = new Map(noJs.islands.map((item) => [item.name, item]));
  for (const hydrated of ctx.islands) {
    const ssr = ssrByName.get(hydrated.name);
    if (ssr && !ssr.isEmpty && ssr.signature !== hydrated.signature) {
      ctx.pushFinding(
        "hydration-mismatch",
        "error",
        hydrated.selector,
        `SSR markup differed from hydrated DOM on ${hydrated.selector}`,
        { state: "hydration" },
      );
    }
  }
}

const BROWSER_STATE_CHECKS: BrowserStateCheck[] = [
  checkIslandsAndHydration,
  checkKeyboardFocus,
  checkHoverStates,
  checkInteractiveControls,
  checkResponsiveViewports,
  checkMediaAndTextZoom,
  checkForms,
  checkNavigation,
  checkSlowLoadAndJsOff,
];

function createPageRunContext(
  tab: BrowserTab,
  config: BrowserWorkerConfig,
  job: BrowserPageJob,
  repSigs: Set<string>,
): PageRunContext {
  const findings: RawBrowserFinding[] = [];
  const visited: string[] = [];
  const unreached: { state: string; reason: string }[] = [];
  const pageSeen = new Map<string, number>();

  const ctx: PageRunContext = {
    tab,
    config,
    job,
    url: `${config.origin}${job.page}`,
    repSigs,
    findings,
    visited,
    unreached,
    maxCls: 0,
    unexpectedMoves: 0,
    currentState: "load",
    currentWidth: 1280,
    initialSettle: {
      total: 0,
      cls: { score: 0, selector: "", from: null, to: null },
      moves: [],
      caps: { hasDark: false, hasAnimations: false, isRtl: false },
    },
    brokenImageUrls: new Set<string>(),
    islands: [],
    visibleBlocks: [],
    textWithJs: 0,
    discovered: { hovers: [], controls: [], forms: [], link: "", extraHovers: 0, extraControls: 0, extraLinks: 0 },
    stopEarly: false,
    enterState: (name) => {
      ctx.currentState = name;
      visited.push(name);
    },
    recordUnreached: (state, reason) => unreached.push({ state, reason }),
    pushFinding: (kind, severity, element, detail, extra = {}) => {
      const normalized = normalizeSelector(element);
      const record: RawBrowserFinding = {
        kind,
        severity,
        page: job.page,
        file: job.htmlRel,
        sourceFile: job.sourceFile,
        line: 1,
        detail,
        fix: BROWSER_FIXES[kind] ?? "Inspect element.",
        width: extra.width ?? ctx.currentWidth,
        state: extra.state ?? ctx.currentState,
        element,
        ...extra,
      };
      if (kind === "horizontal-overflow") {
        record.overflowPx = Number(detail.match(/by (\d+) px/)?.[1] ?? 0);
        const prevIdx = pageSeen.get(`ho|${normalized}`);
        if (prevIdx !== undefined) {
          if (record.overflowPx > (findings[prevIdx].overflowPx ?? 0)) findings[prevIdx] = record;
          return;
        }
        pageSeen.set(`ho|${normalized}`, findings.length);
      } else {
        const key = `${kind}|${normalized}|${extra.dedupKey ?? detail}`;
        if (pageSeen.has(key)) return;
        pageSeen.set(key, findings.length);
      }
      findings.push(record);
    },
    visit: async (throttle = false) => {
      if (throttle) {
        tab.state.throttleResources = true;
        await tab.cdp("Network.setCacheDisabled", { cacheDisabled: true });
      }
      await tab.view.navigate(ctx.url);
      const result = await tab.callProbe<SettleResult>("settle");
      if (throttle) {
        tab.state.throttleResources = false;
        await tab.cdp("Network.setCacheDisabled", { cacheDisabled: false });
      }
      return result;
    },
    recordMoves: async (moves, state) => {
      if (!moves.length) return;
      const shot = await tab.captureShot();
      for (const hit of moves) {
        ctx.unexpectedMoves++;
        ctx.pushFinding(hit.kind ?? "unexpected-movement", hit.severity, hit.selector, hit.detail, {
          ...(state ? { state } : {}),
          fix: hit.fix,
          moved: { from: hit.from, to: hit.to },
          landmark: hit.landmark,
          screenshotBase64: shot,
          dedupKey: hit.dedupKey,
        });
      }
    },
    recordCls: async (result, state) => {
      ctx.maxCls = Math.max(ctx.maxCls, result.cls.score);
      if (result.cls.score < 0.1) return;
      ctx.pushFinding(
        "cls",
        result.cls.score > 0.25 ? "error" : "warning",
        result.cls.selector || "body",
        `CLS ${result.cls.score} on ${state} (>0.1)`,
        {
          state,
          ...(result.cls.from && result.cls.to ? { moved: { from: result.cls.from, to: result.cls.to } } : {}),
          screenshotBase64: await tab.captureShot(),
        },
      );
    },
    recordStaticHits: async (hits) => {
      if (!hits.length) return;
      const shot = await tab.captureShot();
      for (const hit of hits) {
        ctx.pushFinding(hit.kind, hit.severity, hit.selector, hit.detail, {
          landmark: hit.landmark,
          screenshotBase64: shot,
          ...(hit.fix ? { fix: hit.fix } : {}),
          ...(hit.dedupKey ? { dedupKey: hit.dedupKey } : {}),
        });
      }
    },
    auditVisual: async (options = {}) => ctx.recordStaticHits(await tab.callProbe<StaticHit[]>("audit", options)),
  };
  return ctx;
}

async function resetTabForPage(ctx: PageRunContext) {
  const { tab, job } = ctx;
  const seenErrors = new Set<string>();
  tab.state.suppressErrors = false;
  tab.state.simulateFormError = false;
  tab.state.formErrorTriggered = false;
  tab.state.throttleResources = false;
  tab.state.isErrorPage = job.isErrorPage;
  tab.state.onError = (message) => {
    if (!message || /ERR_BLOCKED_BY_CLIENT|Simulated|Transition was aborted/i.test(message)) return;
    const key = `c|${ctx.currentState}|${message.slice(0, 90)}`;
    if (seenErrors.has(key)) return;
    seenErrors.add(key);
    const loc = parseErrorLocation(message);
    ctx.pushFinding("console-error", "error", "window", message.slice(0, 220), {
      sourceFile: loc.file ?? job.sourceFile,
      line: loc.line ?? 1,
      located: true,
    });
  };
  tab.state.onHttpError = (status, path) => {
    const key = `r|${status}|${path}`;
    if (seenErrors.has(key)) return;
    seenErrors.add(key);
    ctx.pushFinding("failed-request", "error", path, `HTTP ${status} for ${path}`);
  };
  await tab.view.resize(1280, 800);
  await tab.emulate("setEmulatedMedia", { features: [] });
  await tab.emulate("setScriptExecutionDisabled", { value: false });
  await tab.cdp("Network.setCacheDisabled", { cacheDisabled: false });
}

async function runInitialLoadChecks(ctx: PageRunContext): Promise<boolean> {
  ctx.initialSettle = await ctx.visit();
  ctx.enterState("load@1280");
  if (ctx.initialSettle.total < 2) {
    ctx.pushFinding("uncheckable-page", "error", "body", `Only ${ctx.initialSettle.total} visible non-SVG element(s)`, {
      fix: "Render visible content outside hidden SVGs.",
      screenshotBase64: await ctx.tab.captureShot(),
    });
    return false;
  }

  await ctx.auditVisual();
  ctx.brokenImageUrls = new Set(
    ctx.findings.filter((f) => f.kind === "broken-image").map((f) => f.detail.match(/"([^"]+)"/)?.[1] ?? ""),
  );
  if (ctx.brokenImageUrls.size) {
    for (let i = ctx.findings.length - 1; i >= 0; i--) {
      if (ctx.findings[i].kind === "failed-request" && ctx.brokenImageUrls.has(ctx.findings[i].element ?? "")) {
        ctx.findings.splice(i, 1);
      }
    }
  }
  await ctx.recordCls(ctx.initialSettle, "load");
  if (!ctx.brokenImageUrls.size || ctx.initialSettle.cls.score >= 0.1) {
    await ctx.recordMoves(ctx.initialSettle.moves, "load");
  }
  return true;
}

async function auditSinglePage(
  tab: BrowserTab,
  config: BrowserWorkerConfig,
  job: BrowserPageJob,
  repSigs: Set<string>,
): Promise<{ findings: RawBrowserFinding[]; coverage: BrowserPageCoverage }> {
  const ctx = createPageRunContext(tab, config, job, repSigs);
  await resetTabForPage(ctx);
  if (!(await runInitialLoadChecks(ctx))) {
    return {
      findings: ctx.findings,
      coverage: { cls: 0, unexpectedMoves: 0, visited: ctx.visited, unreached: ctx.unreached },
    };
  }
  for (const runStateCheck of BROWSER_STATE_CHECKS) {
    await runStateCheck(ctx);
    if (ctx.stopEarly) break;
  }
  return {
    findings: ctx.findings,
    coverage: { cls: ctx.maxCls, unexpectedMoves: ctx.unexpectedMoves, visited: ctx.visited, unreached: ctx.unreached },
  };
}

export async function createBrowserWorker(config: BrowserWorkerConfig) {
  const tab = await openBrowserTab(config.origin);
  return {
    runPage: (job: BrowserPageJob, repSigs: Set<string>) => auditSinglePage(tab, config, job, repSigs),
    close: () => tab.close(),
  };
}
