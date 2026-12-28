/** Real-browser state, CLS, and unexpected-movement auditor (`bloodjet check --browser`). */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { cpus } from "node:os";
import { join, relative, resolve } from "node:path";
import { type CheckFinding, type CheckReport, type CheckSeverity, compileToTempDist, pagePathOf } from "./check";
import { parseErrorLocation } from "../dev/mcp-dev";
import { loadSite, onServerRenderIssue } from "../render/render";
import { routePatternToRegex } from "../seo/seo";
import { start } from "../server/serve";

export interface BrowserPageCoverage {
  cls: number;
  unexpectedMoves: number;
  visited: string[];
  unreached: { state: string; reason: string }[];
}
export interface BrowserCheckSummary {
  pages: Record<string, BrowserPageCoverage>;
  shotsDir?: string;
}
export interface BrowserCheckOptions {
  pages?: string[];
  shotsDir?: string;
  concurrency?: number;
  baseUrl?: string;
  distDir?: string;
  files?: Map<string, Blob>;
  loaded?: Awaited<ReturnType<typeof loadSite>>;
  failOn?: "error" | "warning" | "none";
}

interface WV extends EventTarget {
  navigate(u: string): Promise<void>;
  evaluate(s: string): Promise<unknown>;
  screenshot(o?: Record<string, unknown>): Promise<string | Blob | Buffer>;
  click(x: number, y: number): Promise<void>;
  press(k: string): Promise<void>;
  resize(w: number, h: number): Promise<void>;
  cdp(m: string, p?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}
type R4 = [number, number, number, number];
type MoveHit = [string, string, R4, R4, string, string, CheckSeverity, string, string?];
type StaticHit = [string, CheckSeverity, string, string, string, string?, string?];
type Raw = CheckFinding & { _lm?: string; _a?: string; _dk?: string; _loc?: boolean; _ov?: number };
type Settle = {
  total: number;
  cls: [number, string, R4 | null, R4 | null];
  moves: MoveHit[];
  caps: [boolean, boolean, boolean];
};
type ActFocus = [number, string, string, boolean, boolean, MoveHit[], string];

const WIDTHS = [1024, 900, 768, 640, 540, 390];
const RTL_RE = /^(?:ar|he|fa|ur|ps|sd|yi|dv|ug|ku)(?:-|$)/i;
const normSel = (s: string) => s.replace(/:nth-of-type\(\d+\)/g, "");
const FIX: Record<string, string> = {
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
  "focus-invisible": "Add a visible `:focus-visible` outline.",
  "focus-lost": "Keep focus visible and restore trigger focus on close.",
  "focus-trapped": "Trap Tab only in open modals with Escape.",
  "slow-click": "Defer heavy work in click handler.",
  "console-error": "Fix error in stack trace.",
  "failed-request": "Ensure local route/asset returns 2xx.",
};

/**
 * In-page helper serialized via `.toString()` so `bun build --minify` shrinks it.
 * Rule: a visitor-opened out-of-flow layer may cover content unless it shifts in-flow elements, extends off screen,
 * or cannot be closed. Same-flow elements pushed down below an expanding accordion/tab are expected; anything else
 * is collateral movement.
 */
function pageHelper() {
  const w = window as any,
    D = document,
    CS = getComputedStyle,
    M = Math,
    A = M.abs,
    P = performance;
  if (w.__bj) return;
  const SKIP = /^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT|LINK|META|DEFS|TITLE|HEAD)$/,
    INL = /^(?:CODE|SPAN|EM|STRONG|B|I|SMALL)$/,
    OV = "dialog,[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=tooltip],:popover-open",
    INT = "a[href],button:not(:disabled),summary,select,input:not([type=hidden]),[role=tab],[role=button],[role=link]",
    F_ALL = INT + ',textarea,[tabindex]:not([tabindex="-1"])';
  const clsE: any[] = [],
    idle = new Set<Element>(),
    preF = new Map<Element, string>(),
    fIds = new WeakMap<Element, number>(),
    cMap = new Map<string, number[]>();
  let clickMs = 0,
    early: any = null,
    mark: any = null,
    fSeq = 0,
    cCtx: CanvasRenderingContext2D | null = null;
  const de = () => D.documentElement,
    q = (s: string, r: ParentNode = D) => r.querySelector(s),
    qa = (s: string, r: ParentNode = D) => [...r.querySelectorAll(s)],
    ga = (e: Element | null, k: string) => e?.getAttribute(k) || "",
    cl = (e: Element | null, s: string) => e?.closest(s) ?? null,
    rect = (e: Element) => e.getBoundingClientRect(),
    vis = (c: CSSStyleDeclaration, t = 0.05) => c.display !== "none" && c.visibility !== "hidden" && +c.opacity > t,
    scr = (top = 0) => scrollTo({ top, left: 0, behavior: "instant" }),
    r1 = (n: number) => M.round(n),
    b4 = (x: number[]) => x.slice(0, 4) as R4,
    hid = (e: Element) => !!cl(e, "[inert]") || (!!cl(e, "details:not([open])") && !cl(e, "summary")),
    slp = (ms: number) => new Promise((r) => setTimeout(r, ms)),
    r2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    sigOf = (e: Element) =>
      `${e.tagName}.${typeof e.className === "string" ? e.className.trim() : ""}:${ga(e, "role")}`,
    pC = (s: string): number[] | null => {
      if (!s || s === "transparent") return [0, 0, 0, 0];
      if (/^rgba?\(/i.test(s)) return s.match(/\d[\d.]*/g)?.map(Number) ?? null;
      let o = cMap.get(s);
      if (!o && (cCtx ??= D.createElement("canvas").getContext("2d", { willReadFrequently: true }))) {
        cCtx.clearRect(0, 0, 1, 1);
        cCtx.fillStyle = s;
        cCtx.fillRect(0, 0, 1, 1);
        const d = cCtx.getImageData(0, 0, 1, 1).data;
        cMap.set(s, (o = [d[0], d[1], d[2], d[3] / 255]));
      }
      return o ?? null;
    },
    mix = (f: number[], a: number, b: number[]) => [0, 1, 2].map((i) => f[i] * a + b[i] * (1 - a)),
    ch = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4),
    lum = (c: number[]) => 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]),
    lm = (e: Element | null) =>
      cl(e, "header,footer,nav,main,[role=banner],[role=contentinfo],[role=navigation]")?.tagName.toLowerCase() ?? "",
    lbl = (e: Element | null) =>
      (ga(e, "aria-label") || e?.textContent || "").trim().replace(/\s+/g, " ").slice(0, 26) || sel(e),
    sel = (el: Element | null): string => {
      if (!el || el.nodeType !== 1) return "";
      const o: string[] = [];
      for (let c: Element | null = el, d = 0; c && c !== D.body && d < 3; d++, c = c.parentElement) {
        if (c.id) {
          o.unshift("#" + CSS.escape(c.id));
          break;
        }
        const k =
          typeof c.className === "string" &&
          c.className
            .trim()
            .split(/\s+/)
            .find((x) => x && !/^[_a-z0-9]{8,}$/i.test(x));
        const sb = c.parentElement ? [...c.parentElement.children].filter((x) => x.tagName === c!.tagName) : [];
        o.unshift(
          c.tagName.toLowerCase() +
            (k ? "." + CSS.escape(k) : "") +
            (sb.length > 1 ? `:nth-of-type(${sb.indexOf(c) + 1})` : ""),
        );
      }
      return o.join(">") || el.tagName.toLowerCase();
    };
  D.addEventListener(
    "click",
    () => {
      const t = P.now();
      requestAnimationFrame(() => (clickMs = M.round(P.now() - t)));
    },
    true,
  );
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries() as any[]) {
        const s = e.sources?.[0],
          rc = (x: any) => (x ? [r1(x.x), r1(x.y), r1(x.width), r1(x.height)] : null);
        clsE.push([
          e.value || 0,
          !!e.hadRecentInput,
          e.startTime || 0,
          s?.node?.nodeType === 1 ? sel(s.node) : "",
          rc(s?.previousRect),
          rc(s?.currentRect),
        ]);
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {}

  const walk = (
    fn: (
      el: Element,
      cs: CSSStyleDeclaration,
      r: DOMRect,
      ah: boolean,
      fx: boolean,
      pr: boolean,
      st: number,
      sl: number,
      ox: boolean,
      cp: R4,
      bg: number[] | null,
      inOv: boolean,
    ) => void,
  ) => {
    const rt0 = de();
    let rBg: number[] | null = rt0 && CS(rt0).colorScheme.includes("dark") ? [18, 18, 18] : [255, 255, 255];
    for (const rt of [rt0, D.body])
      if (rt) {
        const s = CS(rt),
          c = pC(s.backgroundColor);
        rBg = s.backgroundImage !== "none" ? null : rBg && c && (c[3] ?? 1) > 0 ? mix(c, c[3] ?? 1, rBg) : rBg;
      }
    const go = (
      el: Element | null,
      ah: boolean,
      fx: boolean,
      pr: boolean,
      st: number,
      sl: number,
      ox: boolean,
      cp: R4,
      bg: number[] | null,
      inOv: boolean,
    ) => {
      if (!el || el.nodeType !== 1 || SKIP.test(el.tagName) || hid(el)) return;
      const cs = CS(el);
      if (!vis(cs, 0.01)) return;
      const nah = ah || ga(el, "aria-hidden") === "true",
        nfx = fx || /fixed|sticky/.test(cs.position),
        r = rect(el);
      const nOv = inOv || el.matches(OV) || (/absolute|fixed/.test(cs.position) && +cs.zIndex >= 10);
      let nbg = cs.backgroundImage !== "none" || cs.backdropFilter !== "none" ? null : bg;
      if (nbg) {
        const bc = pC(cs.backgroundColor);
        if (bc && (bc[3] ?? 1) > 0) nbg = mix(bc, bc[3] ?? 1, nbg);
      }
      fn(el, cs, r, nah, nfx, pr, st, sl, ox, cp, nbg, nOv);
      if (el.tagName !== "svg" && !el.namespaceURI?.includes("svg")) {
        const nox = ox || /hidden|clip|auto|scroll/.test(cs.overflowX);
        const ncp: R4 =
          nox || /hidden|clip|auto|scroll/.test(cs.overflowY)
            ? [M.max(cp[0], r.left), M.max(cp[1], r.top), M.min(cp[2], r.right), M.min(cp[3], r.bottom)]
            : cp;
        for (
          let c = el.firstElementChild, np = pr || /^(?:P|LI|DD|TD|BLOCKQUOTE|FIGCAPTION)$/.test(el.tagName);
          c;
          c = c.nextElementSibling
        )
          go(c, nah, nfx, np, st + el.scrollTop, sl + el.scrollLeft, nox, ncp, nbg, nOv);
      }
    };
    if (D.body)
      for (let c = D.body.firstElementChild; c; c = c.nextElementSibling)
        go(c, false, false, false, 0, 0, false, [-1e9, -1e9, 1e9, 1e9], rBg, false);
  };

  const snap = () => {
    const m = new Map<Element, number[]>(),
      sx = scrollX,
      sy = scrollY;
    let t = 0;
    walk((el, cs, r, ah, fx, _p, st, sl) => {
      if (r.width <= 0.5 || r.height <= 0.5 || !++t || m.size >= 600) return;
      const oof = /absolute|fixed/.test(cs.position),
        ov = !!cl(el, OV + ",details[open]>:not(summary)");
      m.set(el, [
        r1(r.left + sl + (fx ? 0 : sx)),
        r1(r.top + st + (fx ? 0 : sy)),
        r1(r.width),
        r1(r.height),
        (ov ? 1 : 0) | (ah ? 2 : 0) | (fx ? 4 : 0) | (oof ? 8 : 0),
      ]);
    });
    return { t, sy: r1(sy), cw: de().clientWidth, m };
  };
  const cap = () => {
    if (!early && D.body) early = snap();
  };
  if (D.readyState === "loading")
    D.addEventListener("DOMContentLoaded", () => requestAnimationFrame(cap), { once: true });
  else requestAnimationFrame(cap);

  const mv = (a: number[], b: number[] | undefined, t: number) => !b || [0, 1, 2, 3].some((i) => A(a[i] - b[i]) > t);
  const diff = (
    before: any,
    after: any,
    kind: number,
    trig?: Element | null,
    own?: Set<Element>,
    bot?: number,
  ): [MoveHit[], string[]] => {
    const hits: MoveHit[] = [],
      sh: [Element, number[], number[], number, number, number][] = [],
      scr = A(after.sy - before.sy) > 0.5,
      tL = lbl(trig ?? null),
      openedOv: string[] = [];
    const L = ["Loading", "Pressing Tab", `Hovering ${tL}`, `Opening ${tL}`, "Submitting form"];
    if (kind === 3) {
      own ??= new Set<Element>();
      const newO = [...after.m]
        .filter(([el, a]) => a[4] & 9 && (!before.m.has(el) || before.m.get(el)[2] <= 1 || before.m.get(el)[3] <= 1))
        .map(([el]) => el);
      for (const el of newO.filter((e) => !newO.some((o) => o !== e && o.contains(e)))) {
        own.add(el);
        const s = sel(el),
          a = after.m.get(el)!;
        openedOv.push(s);
        if (a[0] < -2 || a[0] + a[2] > innerWidth + 2)
          hits.push([
            s,
            lm(el),
            b4(a),
            b4(a),
            `Opening ${tL} puts ${s} off screen`,
            "Clamp overlay within viewport.",
            "error",
            `off:${s}`,
            "horizontal-overflow",
          ]);
      }
    }
    const ov = (a: number[], b: number[]) => {
      const ay = a[4] & 4 ? a[1] + after.sy : a[1],
        by = b[4] & 4 ? b[1] + after.sy : b[1];
      const ix = M.min(a[0] + a[2], b[0] + b[2]) - M.max(a[0], b[0]),
        iy = M.min(ay + a[3], by + b[3]) - M.max(ay, by),
        ma = M.min(a[2] * a[3], b[2] * b[3]);
      return ix > 2 && iy > 2 && ma > 0 && ix * iy >= 24 ? (ix * iy) / ma : 0;
    };
    const isOwn = (e: Element) => !!own && [...own].some((r) => r === e || r.contains(e)),
      minD = kind ? 2 : 4;
    for (const [el, a] of after.m) {
      const b = before.m.get(el),
        ownE = isOwn(el),
        [ax, ay, aw, ah, af] = a;
      if (idle.has(el)) continue;
      if (
        hits.length < 2 &&
        !(af & 3) &&
        !(scr && af & 4) &&
        !(kind === 3 && ownE) &&
        !INL.test(el.tagName) &&
        ay + ah > 0 &&
        ax + aw > 0 &&
        !(b && b[1] + b[3] > 0 && b[0] + b[2] > 0 && M.hypot(ax - b[0], ay - b[1]) < 3)
      ) {
        let best: Element | null = null,
          bR = 0,
          bA = 1e18;
        for (const [oel, o] of after.m) {
          if (
            oel === el ||
            o[4] & 3 ||
            idle.has(oel) ||
            (kind === 3 && isOwn(oel)) ||
            ((scr || kind !== 1) && (af & 4) !== (o[4] & 4)) ||
            el.contains(oel) ||
            oel.contains(el) ||
            INL.test(oel.tagName)
          )
            continue;
          const r = ov(a, o),
            po = before.m.get(oel);
          if (r >= 0.2 && !(b && po && ov(b, po) >= 0.15) && o[2] * o[3] < bA) {
            best = oel;
            bR = r;
            bA = o[2] * o[3];
          }
        }
        if (best) {
          const sA = sel(el),
            sO = sel(best);
          hits.push([
            sA,
            lm(el) || lm(best),
            b ? b4(b) : [ax, -ah, aw, ah],
            b4(a),
            `${L[kind]} moves ${sA} over ${sO} (${M.round(bR * 100)}%)`,
            `Move ${sA} out of ${sO} or reserve space.`,
            "error",
            `ov:${sA}:${sO}`,
          ]);
        }
      }
      if (!b || ownE || (scr && af & 4)) continue;
      const dx = r1(ax - b[0]),
        dy = r1(ay - b[1]),
        dw = r1(aw - b[2]);
      if (A(dx) < minD && A(dy) < minD && A(dw) < (kind ? 3 : 4)) continue;
      const sc = A(ax + aw / 2 - (b[0] + b[2] / 2)) <= 2.5 && A(ay + ah / 2 - (b[1] + b[3] / 2)) <= 2.5;
      if (
        (el.tagName === "svg" && (sc || CS(el).transform !== "none")) ||
        (kind > 0 && kind < 3 && trig?.contains(el) && sc)
      )
        continue;
      if (
        kind === 3 &&
        bot !== undefined &&
        ((b[1] >= bot - 4 && A(dx) <= 1.5 && A(dw) <= 2) ||
          (trig && el.contains(trig) && A(dx) <= 1.5 && A(dy) <= 1.5 && A(dw) <= 2))
      )
        continue;
      sh.push([el, b, a, dx, dy, dw]);
    }
    if (hits.length >= 2 || !sh.length) return [hits, openedOv];
    const dcw = after.cw - before.cw;
    if (kind === 3 && dcw >= 10 && dcw <= 20) {
      const [el, b, a] =
        sh.find(([e]) => /^(?:HEADER|NAV)$/.test(e.tagName)) ?? sh.find(([e]) => e.tagName === "MAIN") ?? sh[0];
      const s = sel(el),
        n = sh.length - 1,
        px = M.round(M.max(dcw, ...sh.map((x) => M.max(A(x[3]), A(x[5])))));
      return [
        [
          [
            s,
            lm(el) || "header",
            b4(b),
            b4(a),
            `Opening ${tL} removes the scrollbar and moves ${el.tagName === "HEADER" ? "the header" : s} ${px} px${n ? ` (and ${n} element${n > 1 ? "s" : ""} inside/below)` : ""}`,
            "Add `scrollbar-gutter: stable` to html.",
            "error",
            `sb:${tL}:${s}`,
          ],
        ],
        openedOv,
      ];
    }
    const F = [
      "Set width/height, aspect-ratio, or <Defer> size.",
      "Use `outline` or `box-shadow` on `:focus-visible`.",
      "Use `transform`, `outline`, or `box-shadow` on `:hover`.",
      "Position overlays out of flow or reserve space.",
      "Reserve space for pending/error messages.",
    ];
    const [el, b, a, dx, dy, dw] = sh.find(([e]) => !sh.some(([o]) => o !== e && o.contains(e))) ?? sh[0],
      px = M.round(M.max(M.hypot(dx, dy), A(dw)));
    if (px >= 2) {
      const rest = sh.length - 1,
        s = sel(el);
      hits.push([
        s,
        lm(el),
        b4(b),
        b4(a),
        `${L[kind]} moves ${s} ${px} px${rest ? ` (and ${rest} element${rest > 1 ? "s" : ""} inside/below)` : ""}`,
        F[kind],
        M.hypot(dx, dy) >= 8 || A(dx) >= 4 ? "error" : "warning",
        `mv:${kind}:${s}:${M.round(dx)},${M.round(dy)},${M.round(dw)}`,
      ]);
    }
    return [hits, openedOv];
  };

  const settle = async (): Promise<Settle> => {
    try {
      await D.fonts.ready;
    } catch {}
    for (const end = P.now() + 1200; P.now() < end && q("[data-defer],template[data-bj-p]"); ) await slp(40);
    scr();
    await r2();
    let prev = snap();
    for (let i = 0; i < 6; i++) {
      await slp(75);
      const cur = snap(),
        ch = [...cur.m].some(([e, b]) => mv(b, prev.m.get(e), 1));
      prev = cur;
      if (!ch) break;
    }
    idle.clear();
    for (let k = 0; k < 2; k++) {
      await slp(120);
      const s1 = snap();
      for (const [e, b] of s1.m)
        if (
          (prev.m.has(e) && mv(b, prev.m.get(e), 0.3)) ||
          e.getAnimations?.().some((a) => a.playState === "running" && a.effect?.getTiming?.().iterations === Infinity)
        )
          idle.add(e);
      prev = s1;
    }
    let best = 0,
      win = 0,
      st = 0,
      pr = 0,
      src: any = ["", null, null];
    for (const e of clsE) {
      if (e[1] || e[0] <= 0) continue;
      if (!win || e[2] - pr > 1000 || e[2] - st > 5000) {
        win = e[0];
        st = e[2];
      } else win += e[0];
      if (((pr = e[2]), win > best)) {
        best = win;
        src = [e[3], e[4], e[5]];
      }
    }
    const r0 = de();
    let hasDark = CS(r0).colorScheme.includes("dark");
    if (!hasDark)
      for (const ss of D.styleSheets) {
        try {
          if ([...ss.cssRules].some((r) => r.cssText?.includes("prefers-color-scheme: dark"))) {
            hasDark = true;
            break;
          }
        } catch {}
      }
    return {
      total: prev.t,
      cls: [M.round(best * 1e4) / 1e4, ...src] as Settle["cls"],
      moves: early ? diff(early, prev, 0)[0] : [],
      caps: [
        hasDark,
        !!D.getAnimations?.().some((a) => a.playState === "running" && +(a.effect?.getTiming?.().duration ?? 0) > 50),
        r0.dir === "rtl" || /^(?:ar|he|fa|ur|ps|sd|yi|dv|ug|ku)(?:-|$)/i.test(r0.lang || ""),
      ],
    };
  };

  // fl: 1=mobile, 2=skipImg, 4=skipContrast, 8=rtl, 16=reducedMotion, 32=darkMode
  const audit = (fl: number) => {
    const out: StaticHit[] = [],
      seen = new Map<string, [number, number]>(),
      tb: any[] = [],
      tgs: [Element, DOMRect, boolean][] = [],
      vw = innerWidth,
      sw = de().scrollWidth;
    const add = (
      k: string,
      sv: CheckSeverity,
      el: Element | null,
      d: string,
      fix?: string,
      gk?: string,
      dk?: string,
    ) => {
      const s = el ? sel(el) : "html",
        key = gk ?? `${k}|${s}`,
        prev = seen.get(key);
      if (prev) {
        prev[1]++;
        return;
      }
      seen.set(key, [out.length, 1]);
      out.push([k, sv, s, lm(el), d, fix, dk]);
    };
    let worst: Element | null = null,
      maxO = 0;

    walk((el, cs, r, ah, fx, pr, _st, _sl, ox, cp, bg, inOv) => {
      if (sw > vw + 2 && !ox && r.width > 0 && r.height > 0) {
        const ov = M.max(r.right - vw, fl & 8 ? -r.left : 0);
        if (ov > maxO) {
          maxO = ov;
          worst = el;
        }
      }
      if (+cs.opacity <= 0.05 || r.width <= 0.5 || r.height <= 0.5) return;
      if (el.tagName === "IMG" && !(fl & 2)) {
        const im = el as HTMLImageElement;
        if (im.complete && !im.naturalWidth)
          add("broken-image", "error", el, `Image "${ga(el, "src")}" failed to load`);
        else if (im.naturalWidth >= 400 && im.naturalWidth > r.width * 2.5 && im.naturalHeight > r.height * 2.5) {
          const dim = `${im.naturalWidth}x${im.naturalHeight} at ${M.round(r.width)}x${M.round(r.height)}`;
          add(
            "oversized-image",
            "warning",
            el,
            `Image ${dim}`,
            undefined,
            `oi|${sel(el).replace(/:nth-of-type\(\d+\)/g, "")}|${dim}`,
          );
        }
      }
      if (ah || r.width <= 2 || r.height <= 2 || cs.clipPath.includes("inset(50%)")) return;
      let dt = "";
      const cTb = tb.length < 240 && !inOv && !cl(el, "details[open]>:not(summary)");
      for (const n of el.childNodes) {
        const t = n.nodeType === 3 ? n.nodeValue?.trim() : "";
        if (!t) continue;
        dt += (dt ? " " : "") + t;
        if (cTb) {
          const rg = D.createRange();
          rg.selectNodeContents(n);
          for (const gr of rg.getClientRects())
            if (
              gr.width > 2 &&
              gr.height > 2 &&
              gr.bottom > cp[1] + 1 &&
              gr.top < cp[3] - 1 &&
              gr.right > cp[0] + 1 &&
              gr.left < cp[2] - 1
            )
              tb.push([el, fx, t.slice(0, 20), gr.left, gr.top + gr.height * 0.2, gr.width, M.max(2, gr.height * 0.6)]);
        }
      }
      if (dt && r.width >= 10 && r.height >= 10) {
        const cx =
          /hidden|clip/.test(cs.overflowX) && cs.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 3;
        const cy =
          /hidden|clip/.test(cs.overflowY) &&
          !(cs.webkitLineClamp && cs.webkitLineClamp !== "none") &&
          el.scrollHeight > el.clientHeight + 4;
        if (cx || cy)
          add(
            "text-clipped",
            "warning",
            el,
            `Text "${dt.slice(0, 22)}" clipped (${cx ? `${el.scrollWidth}>${el.clientWidth}` : `${el.scrollHeight}>${el.clientHeight}`}px)`,
          );
      }
      if (dt && !(fl & 4) && bg && !(el as HTMLButtonElement).disabled) {
        const fs = parseFloat(cs.fontSize) || 16,
          fg = fs >= 8 ? pC(cs.color) : null;
        if (fg) {
          const l1 = lum(mix(fg, (fg[3] ?? 1) * (+cs.opacity || 1), bg)),
            l2 = lum(bg),
            ratio = (M.max(l1, l2) + 0.05) / (M.min(l1, l2) + 0.05),
            min = fs >= 24 || (fs >= 18.66 && (+cs.fontWeight || 400) >= 700) ? 3 : 4.5;
          if (ratio < min - 0.05) {
            const sn = dt.slice(0, 20),
              dk = `lc|${fl & 32}|${sel(el).replace(/:nth-of-type\(\d+\)/g, "")}|${sn}`;
            add(
              "low-contrast",
              "warning",
              el,
              `Contrast on "${sn}" is ${ratio.toFixed(2)}:1${fl & 32 ? " in dark mode" : ""} (need ${min}:1)`,
              `Adjust contrast to >= ${min}:1.`,
              dk,
              dk,
            );
          }
        }
      }
      if (fl & 1 && el.matches(INT)) tgs.push([el, r, el.tagName === "A" && cs.display === "inline" && pr]);
    });

    if (sw > vw + 2)
      add(
        "horizontal-overflow",
        "error",
        worst,
        `${worst ? sel(worst) : "Page"} overflows ${vw}px by ${M.round(sw - vw)} px`,
      );
    if (fl & 1 && tgs.length) {
      const byBox = new Map<Element, [Element, DOMRect][]>(),
        pt = (a: number, b: number, c: number) => M.max(a - c, 0, c - b);
      for (let i = 0; i < tgs.length; i++) {
        const [el, r, inl] = tgs[i];
        if (inl || M.min(r.width, r.height) >= 24) continue;
        const cx = r.left + r.width / 2,
          cy = r.top + r.height / 2;
        if (
          !tgs.some(
            ([o, or], j) =>
              j !== i &&
              !el.contains(o) &&
              !o.contains(el) &&
              (M.hypot(pt(or.left, or.right, cx), pt(or.top, or.bottom, cy)) < 12 ||
                (M.min(or.width, or.height) < 24 &&
                  M.hypot(cx - (or.left + or.width / 2), cy - (or.top + or.height / 2)) < 24)),
          )
        )
          continue;
        const box = cl(el, "header,nav,footer,main,section,aside,form") || el.parentElement || D.body;
        (byBox.get(box) ?? (byBox.set(box, []), byBox.get(box)!)).push([el, r]);
      }
      for (const [box, it] of byBox)
        add(
          "small-tap-target",
          "warning",
          it.length === 1 ? it[0][0] : box,
          it.length === 1
            ? `Tap target ${sel(it[0][0])} (${M.round(it[0][1].width)}x${M.round(it[0][1].height)}px) < 24px`
            : `${it.length} tap targets in ${sel(box)} < 24px: ${it
                .slice(0, 6)
                .map(([e]) => lbl(e))
                .join(", ")}`,
        );
    }
    for (let i = 0, c = 0; i < tb.length && c < 3; i++)
      for (let j = i + 1; j < tb.length && c < 3; j++) {
        const a = tb[i],
          b = tb[j];
        if (a[0] === b[0] || a[1] !== b[1] || a[0].contains(b[0]) || b[0].contains(a[0])) continue;
        const ix = M.min(a[3] + a[5], b[3] + b[5]) - M.max(a[3], b[3]),
          iy = M.min(a[4] + a[6], b[4] + b[6]) - M.max(a[4], b[4]);
        if (ix > 4 && iy > 3 && ix * iy >= 20 && (ix * iy) / M.min(a[5] * a[6], b[5] * b[6]) >= 0.25) {
          c++;
          add("text-overlap", "error", a[0], `Text "${a[2]}" overlaps "${b[2]}"`);
        }
      }
    if (fl & 16 && D.getAnimations) {
      const run = D.getAnimations().filter((a) => {
        const t = a.effect?.getTiming?.(),
          d = +(t?.duration ?? 0);
        return a.playState === "running" && d > 50 && (t?.iterations === Infinity || d >= 200);
      });
      if (run.length)
        add(
          "reduced-motion-ignored",
          "warning",
          ((run[0].effect as KeyframeEffect | null)?.target as Element | null) ?? null,
          `${run.length} animation(s) run under reduced motion`,
        );
    }
    for (const [idx, n] of seen.values()) if (n > 1) out[idx][4] += ` (and ${n - 1} similar)`;
    return out;
  };

  const scanIsl = () => {
    const pr: any[] = [],
      tw = D.createTreeWalker(D.body || de(), 128);
    for (let n: Node | null, cur: any = null; (n = tw.nextNode()); ) {
      const d = (n as Comment).data || "";
      if (d.startsWith("$i:")) cur = [n, d.slice(3)];
      else if (d === "/$i" && cur) {
        const els: Element[] = [],
          tags: string[] = [];
        let hyd = !!cur[0]._bjUnmount,
          txt = "";
        for (let k = cur[0].nextSibling; k && k !== n; k = k.nextSibling) {
          if (k.nodeType === 1) {
            const el = k as Element;
            els.push(el);
            tags.push(el.tagName);
            txt += (el.textContent || "").trim() + " ";
            if (!hyd)
              hyd = [el, ...qa("*", el)].some((nd) =>
                Object.getOwnPropertyNames(nd).some(
                  (p) => p.startsWith("__") || p === "_children" || p === "_listeners",
                ),
              );
          } else if (k.nodeType === 3 && k.nodeValue?.trim()) txt += k.nodeValue.trim() + " ";
        }
        const r = els[0] ? rect(els[0]) : null;
        pr.push([
          cur[1],
          els[0] ? sel(els[0]) : "island:" + cur[1],
          hyd,
          !!(r && r.width > 0 && r.height > 0),
          tags.join(",") + "|" + txt.trim().slice(0, 120),
          !els.length && !txt.trim(),
        ]);
        cur = null;
      }
    }
    return pr;
  };
  const fSt = (e: Element) => {
    const c = CS(e);
    return [
      c.outlineStyle,
      c.outlineWidth,
      c.outlineColor,
      c.boxShadow,
      c.borderColor,
      c.backgroundColor,
      c.color,
      c.textDecorationLine,
    ].join("|");
  };
  const tLen = () => (((q("main") as HTMLElement | null) || D.body)?.innerText || "").trim().length;

  const markIdle = async (sA: any) => {
    await slp(120);
    const sB = snap();
    let added = false;
    for (const [e, b] of sB.m) {
      if (!idle.has(e) && sA.m.has(e) && mv(b, sA.m.get(e), 0.5)) {
        idle.add(e);
        added = true;
      }
    }
    return added;
  };

  w.__bj = {
    st: settle,
    au: audit,
    r2,
    cm: () => {
      const v = clickMs;
      clickMs = 0;
      return v;
    },
    mk: () => {
      mark = snap();
    },
    df: async (kind: number, trigSel?: string, cid?: string, bot?: number) => {
      const trig = trigSel ? q(trigSel) : null,
        own = kind === 3 ? new Set<Element>(qa(OV)) : undefined;
      if (own && trig) {
        own.add(trig);
        for (const x of [
          cl(trig, "details"),
          cl(trig, "[role=tablist]"),
          D.getElementById(ga(trig, "aria-controls")),
          D.getElementById(cid || ""),
        ])
          if (x) own.add(x);
      }
      const cur = snap();
      let res = diff(mark, cur, kind, trig, own, bot);
      if (kind < 4 && res[0].length && (await markIdle(cur))) res = diff(mark, cur, kind, trig, own, bot);
      return res;
    },
    rev: (elSel: string, toR: R4) => {
      const e = q(elSel);
      if (!e || idle.has(e)) return false;
      const b = mark?.m.get(e),
        a = snap().m.get(e);
      if (!b || !a) return true;
      const dH = M.max(M.hypot(toR[0] - b[0], toR[1] - b[1]), A(toR[2] - b[2]));
      const dU = M.max(M.hypot(a[0] - b[0], a[1] - b[1]), A(a[2] - b[2]));
      if (dH >= 2 && dU > dH * 0.5 + 2) {
        idle.add(e);
        return false;
      }
      return true;
    },
    ovVis: (sels: string[]) =>
      sels.filter((s) => {
        const e = q(s);
        if (!e || hid(e)) return false;
        const r = rect(e);
        return r.width > 2 && r.height > 2 && vis(CS(e));
      }),
    isl: async (visB?: string[]) => {
      if (visB)
        return [
          tLen(),
          visB.filter((s) => {
            const e = q(s);
            return !!e && (e.textContent || "").trim().length > 20 && !vis(CS(e));
          }),
          scanIsl(),
        ];
      const m = M.max(0, de().scrollHeight - innerHeight);
      if (m > 0) {
        scr(m);
        await r2();
        await slp(80);
        scr();
        await r2();
      }
      return [
        scanIsl(),
        qa("template[data-e]").map((t) => sel(t.nextElementSibling || t.parentElement)),
        qa("[data-defer]").map(sel),
        !!q("[data-bj-e]"),
        qa("main,section,article,h1")
          .filter((e) => !cl(e, "[inert],[hidden]") && rect(e).width > 2 && vis(CS(e), 0.1))
          .map(sel),
        tLen(),
      ];
    },
    di: () => {
      const hv: [string, string, string][] = [],
        ct: [string, string, string, string, string][] = [],
        fm: [string, string, string][] = [],
        ln: string[] = [],
        seen = new Set<string>();
      let xHv = 0,
        xCt = 0;
      for (const el of qa("a[href],button:not(:disabled),summary,[role=tab],[role=button],form")) {
        if (hid(el) || !vis(CS(el))) continue;
        const r = rect(el);
        if (r.width <= 2 || r.height <= 2) continue;
        if (el.tagName === "FORM") {
          const sub =
            ga(el, "method") !== "dialog" &&
            q('button:not([type="button"]):not([type="reset"]),input[type="submit"]', el);
          if (sub && fm.length < 6) fm.push([sel(el), sel(sub), lm(el)]);
          continue;
        }
        const s = sel(el),
          sig = sigOf(el),
          land = lm(el);
        if (!seen.has("h" + sig)) {
          seen.add("h" + sig);
          if (hv.length < 24) hv.push([s, land, sig]);
          else xHv++;
        }
        if (el.tagName === "A") {
          const h = ga(el, "href");
          if (
            h.startsWith("/") &&
            !h.startsWith("//") &&
            !h.includes("#") &&
            !/\.[a-z0-9]{2,5}$/i.test(h) &&
            ln.length < 2 &&
            h !== location.pathname &&
            h + "/" !== location.pathname
          )
            ln.push(s);
          continue;
        }
        const rl = ga(el, "role"),
          hp = ga(el, "aria-haspopup"),
          cid = ga(el, "aria-controls") || ga(el, "popovertarget");
        const k =
          el.tagName === "SUMMARY"
            ? cl(el, "details")?.querySelector("nav")
              ? "menu"
              : "accordion"
            : rl === "tab"
              ? "tab"
              : hp === "dialog"
                ? "dialog"
                : hp === "listbox" || rl === "combobox"
                  ? "select"
                  : hp || ga(el, "popovertarget")
                    ? "menu"
                    : el.hasAttribute("aria-expanded") || cid
                      ? "accordion"
                      : "";
        if (k && !seen.has("c" + k + sig)) {
          seen.add("c" + k + sig);
          if (ct.length < 16) ct.push([s, k, cid, land, sig]);
          else xCt++;
        }
      }
      return [hv, ct, fm, ln, xHv, xCt];
    },
    ex: async (runRtl: boolean) => {
      const res: [string, StaticHit[]][] = [],
        rt = de();
      rt.style.fontSize = "200%";
      await r2();
      res.push(["text-200%", audit(6)]);
      rt.style.fontSize = "";
      if (runRtl) {
        const pd = ga(rt, "dir");
        rt.dir = "rtl";
        await r2();
        res.push(["rtl", audit(14)]);
        pd ? (rt.dir = pd) : rt.removeAttribute("dir");
      }
      await r2();
      return res;
    },
    pf: async (blurOnly?: boolean) => {
      (D.activeElement as HTMLElement | null)?.blur?.();
      scr();
      if (blurOnly) return [0, [], []];
      preF.clear();
      const sigs = new Set<string>(),
        mainF: [string, string][] = [],
        seenM = new Set<string>();
      for (const e of qa(F_ALL)) {
        if (hid(e) || !vis(CS(e))) continue;
        preF.set(e, fSt(e));
        const sg = sigOf(e),
          land = lm(e);
        sigs.add(sg);
        if ((!land || land === "main") && !seenM.has(sg)) {
          seenM.add(sg);
          mainF.push([sel(e), sg]);
        }
      }
      await r2();
      const s0 = snap();
      await slp(120);
      const s1 = snap();
      for (const [e, b] of s1.m) if (s0.m.has(e) && mv(b, s0.m.get(e), 0.3)) idle.add(e);
      mark = s1;
      return [preF.size, [...sigs], mainF];
    },
    fp: (s: string) => {
      const e = q(s);
      if (!e) return false;
      const all = qa(F_ALL).filter((x) => !hid(x) && vis(CS(x))),
        i = all.indexOf(e);
      e.scrollIntoView({ block: "center", behavior: "instant" });
      if (i > 0) (all[i - 1] as HTMLElement).focus({ preventScroll: true });
      else (D.activeElement as HTMLElement | null)?.blur?.();
      if (!preF.has(e)) preF.set(e, fSt(e));
      mark = snap();
      return true;
    },
    ac: async (wantDiff: boolean): Promise<ActFocus | null> => {
      const e = D.activeElement;
      if (!e || e === D.body || e === de()) return null;
      const an = e.getAnimations?.() ?? [];
      if (an.length) await Promise.race([Promise.allSettled(an.map((a) => a.finished)), slp(220)]);
      await r2();
      const cur = snap();
      let mvs = wantDiff ? diff(mark, cur, 1, e)[0] : [];
      if (mvs.length && (await markIdle(cur))) mvs = diff(mark, cur, 1, e)[0];
      mark = snap();
      const c = CS(e),
        r = rect(e),
        hasOut = c.outlineStyle !== "none" && parseFloat(c.outlineWidth) >= 1 && (pC(c.outlineColor)?.[3] ?? 1) > 0.05;
      let fid = fIds.get(e);
      if (!fid) fIds.set(e, (fid = ++fSeq));
      return [
        fid,
        sel(e),
        lm(e),
        !hasOut && preF.has(e) && preF.get(e) === fSt(e),
        r.width < 1 || r.height < 1 || !vis(c, 0.01) || r.right + scrollX <= 0 || r.bottom + scrollY <= 0,
        mvs,
        sigOf(e),
      ];
    },
    bx: (s: string) => {
      const e = q(s);
      if (!e) return null;
      e.scrollIntoView({ block: "center", behavior: "instant" });
      const r = rect(e);
      mark = snap();
      return [sel(e), r.left + r.width / 2, r.top + r.height / 2, r.bottom + scrollY];
    },
    cl: async () => {
      const d = q("dialog[open]");
      if (d) {
        (q("button", d) as HTMLElement | null)?.click();
        await slp(200);
      }
      return D.activeElement === D.body;
    },
    fm: (s: string, sub?: string) => {
      const f = q(s) as HTMLFormElement | null;
      if (!f) return;
      for (const i of qa("input,textarea", f) as (HTMLInputElement | HTMLTextAreaElement)[]) {
        if (!sub) {
          if (i.type === "email") i.value = "not-an-email";
          else if (i.required) i.value = "";
        } else if (i.type === "email") i.value = "check@example.test";
        else if (i.type === "number") i.value = "1";
        else if (!/^(?:hidden|submit|checkbox|radio)$/.test(i.type)) i.value = "Test User";
      }
      if (!sub) f.reportValidity?.();
      else (q(sub, f) as HTMLElement | null)?.click();
    },
  };
}

function locateSrc(sources: [string, string][], el: string, fallback: string): [string, number] {
  if (!el || el.startsWith("/")) return [fallback, 1];
  const idM = el.match(/#([a-zA-Z0-9_-]+)/),
    cls = [...el.matchAll(/\.([a-zA-Z0-9_-]+)/g)]
      .map((m) => m[1])
      .filter((c) => c.length > 2 && c !== "wrap")
      .reverse();
  for (const n of [
    ...(idM ? [`id="${idM[1]}"`, `id='${idM[1]}'`] : []),
    ...cls.flatMap((c) => [`class="${c}`, `className="${c}`, `.${c}`]),
  ])
    for (const [rel, txt] of sources) {
      const i = txt.indexOf(n);
      if (i >= 0) return [rel, txt.slice(0, i).split("\n").length];
    }
  return [fallback, 1];
}

async function createWorker(origin: string, hasNav: boolean, siteHasRtl: boolean) {
  const Ctor = (Bun as unknown as { WebView?: new (o: Record<string, unknown>) => WV }).WebView;
  if (!Ctor) throw new Error("Bun.WebView requires Bun 1.5.0+.");
  let sup = false,
    fSim = false,
    fHit = false,
    slow = false,
    isErr = false;
  let onErr = (_m: string) => {},
    onHttp = (_s: number, _p: string) => {};
  let view: WV;
  try {
    const argv = process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
    view = new Ctor({
      backend: { type: "chrome", url: false, ...(argv.length ? { argv } : {}) },
      width: 1280,
      height: 800,
      console: (t: string, ...a: unknown[]) =>
        !sup &&
        t === "error" &&
        onErr(
          a
            .map((x) =>
              typeof x === "object" && x && "description" in x
                ? String((x as { description: string }).description)
                : String(x),
            )
            .join(" "),
        ),
    });
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    throw /chrome|chromium|browser|executable|not found|enoent/i.test(m)
      ? new Error(`${m}\n\nInstall Chrome or set BUN_CHROME_PATH.`)
      : e;
  }
  let q: Promise<unknown> = Promise.resolve();
  const sl = Bun.sleep;
  const cdp = (m: string, p?: Record<string, unknown>) => (
    (q = q.then(() => view.cdp(m, p)).catch(() => ({}))), q as Promise<Record<string, unknown>>
  );
  const ft = (m: string, p: Record<string, unknown>) => cdp("Fetch." + m, p);
  const em = (m: string, p: Record<string, unknown>) => cdp("Emulation." + m, p);
  const mvM = (x: number, y: number) => cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const call = <T = unknown>(fn: string, ...a: unknown[]) =>
    view.evaluate(`window.__bj.${fn}(${a.map((x) => JSON.stringify(x)).join(",")})`) as Promise<T>;
  const shot = () =>
    view.screenshot({ format: "webp", quality: 55, encoding: "base64" }).then(
      (s) => s as string,
      () => "",
    );

  view.addEventListener("Fetch.requestPaused", (e: Event) => {
    const {
      requestId: id,
      request: req,
      resourceType: rt,
    } = (e as MessageEvent).data as {
      requestId: string;
      resourceType?: string;
      request: { url: string; method: string };
    };
    const u = URL.parse(req.url);
    if (!u || !/^(?:127\.0\.0\.1|localhost)$/.test(u.hostname))
      return void ft("failRequest", { requestId: id, errorReason: "BlockedByClient" });
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (fSim && rt !== "Document") {
        fHit = true;
        void sl(140).then(() =>
          ft("fulfillRequest", {
            requestId: id,
            responseCode: 500,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: btoa('{"error":"Simulated"}'),
          }),
        );
      } else void ft("failRequest", { requestId: id, errorReason: "Aborted" });
      return;
    }
    const ms = !slow
      ? 0
      : rt === "Stylesheet"
        ? 100
        : rt === "Font"
          ? 220
          : rt === "Image"
            ? 160
            : rt === "Script"
              ? 240
              : 0;
    if (ms) void sl(ms).then(() => ft("continueRequest", { requestId: id }));
    else void ft("continueRequest", { requestId: id });
  });
  view.addEventListener("Runtime.exceptionThrown", (e: Event) => {
    if (!sup) {
      const d = (e as MessageEvent).data as {
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      };
      onErr(d.exceptionDetails?.exception?.description || d.exceptionDetails?.text || "Uncaught exception");
    }
  });
  view.addEventListener("Network.responseReceived", (e: Event) => {
    if (sup || isErr) return;
    const r = ((e as MessageEvent).data as { response?: { status?: number; url?: string } }).response;
    if ((r?.status ?? 0) >= 400 && (r?.url ?? "").startsWith(origin)) onHttp(r!.status!, r!.url!.slice(origin.length));
  });

  await view.navigate("about:blank");
  for (const [m, p] of [
    ["Network.enable"],
    ["Runtime.enable"],
    ["DOM.enable"],
    ["CSS.enable"],
    ["Fetch.enable", { patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }] }],
    ["Page.addScriptToEvaluateOnNewDocument", { source: `(${pageHelper})()` }],
  ] as [string, Record<string, unknown>?][])
    await cdp(m, p);

  async function run(
    page: string,
    htmlRel: string,
    srcFile: string,
    errPage: boolean,
    full: boolean,
    doNav: boolean,
    repSigs: Set<string>,
    repPage?: string,
  ) {
    const findings: Raw[] = [],
      visited: string[] = [],
      unreached: { state: string; reason: string }[] = [],
      seenErr = new Set<string>(),
      pageSeen = new Map<string, number>();
    let maxCls = 0,
      moves = 0,
      curSt = "load",
      curW = 1280;
    const go = (s: string) => visited.push((curSt = s)),
      miss = (state: string, reason: string) => unreached.push({ state, reason });
    const push = (kind: string, sev: CheckSeverity, el: string, detail: string, ex: Partial<Raw> = {}) => {
      const st = ex.state ?? curSt,
        wd = ex.width ?? curW,
        ns = normSel(el);
      const rec: Raw = {
        kind,
        severity: sev,
        page,
        file: htmlRel,
        sourceFile: srcFile,
        line: 1,
        detail,
        fix: FIX[kind] ?? "Inspect element.",
        width: wd,
        state: st,
        element: el,
        ...ex,
      };
      if (kind === "horizontal-overflow") {
        rec._ov = Number(detail.match(/by (\d+) px/)?.[1] ?? 0);
        const pi = pageSeen.get("ho|" + ns);
        if (pi !== undefined) {
          if (rec._ov > (findings[pi]._ov ?? 0)) findings[pi] = rec;
          return;
        }
        pageSeen.set("ho|" + ns, findings.length);
      } else {
        const pk = `${kind}|${ns}|${ex._dk ?? detail}`;
        if (pageSeen.has(pk)) return;
        pageSeen.set(pk, findings.length);
      }
      findings.push(rec);
    };

    sup = fSim = fHit = slow = false;
    isErr = errPage;
    onErr = (msg) => {
      if (!msg || /ERR_BLOCKED_BY_CLIENT|Simulated|Transition was aborted/i.test(msg)) return;
      const k = `c|${curSt}|${msg.slice(0, 90)}`;
      if (!seenErr.has(k)) {
        seenErr.add(k);
        const loc = parseErrorLocation(msg);
        push("console-error", "error", "window", msg.slice(0, 220), {
          sourceFile: loc.file ?? srcFile,
          line: loc.line ?? 1,
          _loc: true,
        });
      }
    };
    onHttp = (status, path) => {
      const k = `r|${status}|${path}`;
      if (!seenErr.has(k)) {
        seenErr.add(k);
        push("failed-request", "error", path, `HTTP ${status} for ${path}`);
      }
    };

    await view.resize(1280, 800);
    await em("setEmulatedMedia", { features: [] });
    await em("setScriptExecutionDisabled", { value: false });
    await cdp("Network.setCacheDisabled", { cacheDisabled: false });

    const url = `${origin}${page}`;
    const visit = async (isSlow = false) => {
      if (isSlow) {
        slow = true;
        await cdp("Network.setCacheDisabled", { cacheDisabled: true });
      }
      await view.navigate(url);
      const r = await call<Settle>("st");
      if (isSlow) {
        slow = false;
        await cdp("Network.setCacheDisabled", { cacheDisabled: false });
      }
      return r;
    };
    const addMvs = async (mvs: MoveHit[], st?: string) => {
      if (!mvs.length) return;
      const aS = await shot();
      for (const h of mvs) {
        moves++;
        push(h[8] ?? "unexpected-movement", h[6], h[0], h[4], {
          ...(st ? { state: st } : {}),
          fix: h[5],
          moved: { from: h[2], to: h[3] },
          _lm: h[1],
          _a: aS,
          _dk: h[7],
        });
      }
    };
    const recCls = async (res: Settle, st: string) => {
      maxCls = Math.max(maxCls, res.cls[0]);
      if (res.cls[0] >= 0.1)
        push(
          "cls",
          res.cls[0] > 0.25 ? "error" : "warning",
          res.cls[1] || "body",
          `CLS ${res.cls[0]} on ${st} (>0.1)`,
          {
            state: st,
            ...(res.cls[2] && res.cls[3] ? { moved: { from: res.cls[2], to: res.cls[3] } } : {}),
            _a: await shot(),
          },
        );
    };
    const addHits = async (list: StaticHit[]) => {
      if (!list.length) return;
      const a = await shot();
      for (const [k, sv, el, lm, det, fix, dk] of list)
        push(k, sv, el, det, { _lm: lm, _a: a, ...(fix ? { fix } : {}), ...(dk ? { _dk: dk } : {}) });
    };
    const addS = async (fl: number) => addHits(await call("au", fl));

    const ld = await visit();
    go("load@1280");
    if (ld.total < 2) {
      push("uncheckable-page", "error", "body", `Only ${ld.total} visible non-SVG element(s)`, {
        fix: "Render visible content outside hidden SVGs.",
        _a: await shot(),
      });
      return { findings, coverage: { cls: 0, unexpectedMoves: 0, visited, unreached } };
    }

    await addS(0);
    const brkSrcs = new Set(
      findings.filter((f) => f.kind === "broken-image").map((f) => f.detail.match(/"([^"]+)"/)?.[1] ?? ""),
    );
    if (brkSrcs.size)
      for (let i = findings.length - 1; i >= 0; i--)
        if (findings[i].kind === "failed-request" && brkSrcs.has(findings[i].element ?? "")) findings.splice(i, 1);
    await recCls(ld, "load");
    if (!brkSrcs.size || ld.cls[0] >= 0.1) await addMvs(ld.moves, "load");

    let [pr, unEnh, unDef, hasN, visB, textOn] =
      await call<
        [[string, string, boolean, boolean, string, boolean][], string[], string[], boolean, string[], number]
      >("isl");
    if (!findings.some((f) => f.kind === "console-error" || f.kind === "failed-request")) {
      for (let t = 0; t < 16 && (pr.some((i) => i[3] && !i[2]) || (!hasNav && !hasN && unEnh.length > 0)); t++) {
        await sl(50);
        [pr, unEnh, unDef, hasN, visB, textOn] = await call("isl");
      }
    }
    visited.push("islands");
    for (const i of pr) if (i[3] && !i[2]) push("island-not-started", "error", i[1], `Island ${i[0]} never hydrated`);
    if (!hasNav && !hasN) for (const s of unEnh) push("island-not-started", "error", s, `enhance() ${s} never mounted`);
    for (const s of unDef) push("island-not-started", "error", s, `<Defer> ${s} never swapped`);
    if (errPage) return { findings, coverage: { cls: maxCls, unexpectedMoves: moves, visited, unreached } };

    const [hovers, controls, forms, links, xHv, xCt] =
      await call<
        [
          [string, string, string][],
          [string, string, string, string, string][],
          [string, string, string][],
          string[],
          number,
          number,
        ]
      >("di");
    const runCtrl = async (sel: string, kind: string, cid: string, label: string) => {
      curSt = label;
      const bx = await call<[string, number, number, number] | null>("bx", sel);
      if (!bx) return;
      await call("cm");
      await view.click(bx[1], bx[2]);
      await call("r2");
      const ms = await call<number>("cm");
      if (ms > 200)
        push("slow-click", ms > 500 ? "error" : "warning", sel, `Clicking ${sel} took ${ms} ms`, {
          state: `click:${sel}`,
        });
      await sl(110);
      const [mvs, openOv] = await call<[MoveHit[], string[]]>(
        "df",
        3,
        sel,
        cid,
        kind === "accordion" || kind === "tab" ? bx[3] : undefined,
      );
      await addMvs(mvs, `${label}(${sel})`);
      await addS(2);
      curSt = `close:${kind}`;
      if (kind === "accordion") {
        await view.click(bx[1], bx[2]);
        await sl(90);
      } else if (kind !== "tab") {
        await view.press("Escape");
        await sl(220);
        if ((await call<boolean>("cl")) && kind === "dialog")
          push("focus-lost", "warning", sel, `Closing dialog (${sel}) dropped focus to body`, {
            state: `close:dialog(${sel})`,
          });
      }
      if (openOv.length && kind !== "tab") {
        let stuck = await call<string[]>("ovVis", openOv);
        if (stuck.length && kind !== "dialog") {
          await view.click(bx[1], bx[2]);
          await sl(110);
          stuck = await call<string[]>("ovVis", openOv);
        }
        if (stuck.length)
          push("focus-trapped", "error", stuck[0], `Opening ${sel} leaves ${stuck[0]} unable to close`, {
            state: `close:${kind}(${sel})`,
            fix: "Close overlay on Escape and trigger toggle.",
            _a: await shot(),
          });
      }
    };
    const runHovers = async (list: [string, string, string][]) => {
      if (!list.length) return;
      go("hover");
      const rootId = ((await cdp("DOM.getDocument", { depth: 0 })) as { root?: { nodeId?: number } })?.root?.nodeId;
      for (let i = 0, hm = 0; i < list.length && hm < 2; i++) {
        const [sel, , sig] = list[i];
        if (full) repSigs.add("h|" + sig);
        const bx = await call<[string, number, number, number] | null>("bx", sel);
        if (!bx) continue;
        const nid = rootId
          ? ((await cdp("DOM.querySelector", { nodeId: rootId, selector: sel })) as { nodeId?: number })?.nodeId
          : 0;
        if (nid) await cdp("CSS.forcePseudoState", { nodeId: nid, forcedPseudoClasses: ["hover"] });
        await mvM(bx[1], bx[2]);
        await call("r2");
        const [mvs] = await call<[MoveHit[], string[]]>("df", 2, sel);
        const hShot = mvs.length ? await shot() : "";
        if (nid) await cdp("CSS.forcePseudoState", { nodeId: nid, forcedPseudoClasses: [] });
        await mvM(1, 1);
        if (mvs.length) {
          await call("r2");
          const real: MoveHit[] = [];
          for (const h of mvs) if (await call<boolean>("rev", h[0], h[3])) real.push(h);
          if (real.length) {
            hm += real.length;
            for (const h of real) {
              moves++;
              push(h[8] ?? "unexpected-movement", h[6], h[0], h[4], {
                state: `hover:${sel}`,
                fix: h[5],
                moved: { from: h[2], to: h[3] },
                _lm: h[1],
                _a: hShot,
                _dk: h[7],
              });
            }
          }
        }
      }
      await mvM(1, 1);
    };
    let invF = 0,
      lostF = 0;
    const recFocus = async (act: ActFocus, stLabel: string) => {
      if (act[5].length) await addMvs(act[5], stLabel);
      if (act[4] && !lostF++)
        push("focus-lost", "error", act[1], `Tab focused hidden/offscreen ${act[1]}`, { state: stLabel, _lm: act[2] });
      else if (act[3] && invF++ < 2)
        push("focus-invisible", "warning", act[1], `${act[1]} has no visible focus ring`, {
          state: stLabel,
          _lm: act[2],
        });
    };

    const [totalF, allFSigs, mainF] = await call<[number, string[], [string, string][]]>("pf");
    if (full) {
      go("tab");
      const seenF: number[] = [],
        seenSigs = new Set<string>();
      for (let st = 0, tm = 0; st < 48; st++) {
        await view.press("Tab");
        const act = await call<ActFocus | null>("ac", tm < 2);
        if (!act) {
          if (!st && totalF > 0 && !lostF++) push("focus-lost", "warning", "body", "First Tab left focus on body");
          break;
        }
        seenSigs.add(act[6]);
        repSigs.add("f|" + act[6]);
        tm += act[5].length;
        await recFocus(act, `tab#${st + 1}`);
        if (seenF.includes(act[0]) && st > 1) {
          if (act[0] !== seenF[0] && totalF >= 4)
            push("focus-trapped", "error", act[1], `Tab focus trapped at ${act[1]}`, {
              state: `tab#${st + 1}`,
              _lm: act[2],
            });
          break;
        }
        seenF.push(act[0]);
        if (st >= 15 && seenSigs.size >= allFSigs.length) break;
      }
      const missedF = allFSigs.filter((s) => !seenSigs.has(s)).length;
      if (missedF > 0) miss("tab", `${missedF} distinct focusable kind(s) not reached within 48 Tabs`);
      await call("pf", true);

      if (hovers.length) await runHovers(hovers);
      else miss("hover", "no interactive elements");
      if (xHv > 0) miss("hover", `${xHv} distinct hover target(s) beyond cap`);

      const tested = new Set<string>();
      for (const [sel, kind, cid, , sig] of controls) {
        tested.add(kind);
        repSigs.add(`c|${kind}|${sig}`);
        visited.push(`${kind}:open/close`);
        await runCtrl(sel, kind, cid, `open:${kind}`);
      }
      for (const k of ["menu", "dialog", "tab", "accordion", "select"]) if (!tested.has(k)) miss(k, `no ${k}`);
      if (xCt > 0) miss("controls", `${xCt} distinct control kind(s) beyond cap`);
    } else {
      for (const [fSel, sig] of mainF) {
        if (repSigs.has("f|" + sig)) continue;
        go("tab");
        if (await call<boolean>("fp", fSel)) {
          await view.press("Tab");
          const act = await call<ActFocus | null>("ac", true);
          if (act) await recFocus(act, `tab:${fSel}`);
        }
      }
      await runHovers(hovers.filter(([, l, sg]) => (!l || l === "main") && !repSigs.has("h|" + sg)));
      for (const [sel, kind, cid, l, sg] of controls)
        if ((!l || l === "main") && !repSigs.has(`c|${kind}|${sg}`)) {
          visited.push(`${kind}:open/close`);
          await runCtrl(sel, kind, cid, `open:${kind}`);
        }
      miss("shared-states", `same layout & chrome as ${repPage ?? "earlier page"}`);
    }
    await call("pf", true);

    for (const w of full ? WIDTHS : [768, 390]) {
      curW = w;
      go(`w:${w}`);
      await view.resize(w, w < 500 ? 844 : w < 800 ? 1024 : 800);
      await call("r2");
      await addS((w <= 420 ? 1 : 0) | 2 | (w !== 390 ? 4 : 0));
    }
    await view.resize(1280, 800);
    curW = 1280;
    await call("r2");

    for (const [ok, name, fn, fv, fl, why] of [
      [ld.caps[0], "dark-mode", "prefers-color-scheme", "dark", 34, "no dark CSS"],
      [ld.caps[1], "reduced-motion", "prefers-reduced-motion", "reduce", 22, "no animations"],
    ] as [boolean, string, string, string, number, string][]) {
      if (!ok) {
        miss(name, why);
        continue;
      }
      go(name);
      await em("setEmulatedMedia", { features: [{ name: fn, value: fv }] });
      await call("r2");
      await addS(fl);
      await em("setEmulatedMedia", { features: [] });
    }
    const runRtl = siteHasRtl || ld.caps[2];
    if (!runRtl) miss("rtl", "no RTL page or locale");
    for (const [name, hits] of await call<[string, StaticHit[]][]>("ex", runRtl)) {
      go(name);
      await addHits(hits);
    }

    const activeForms = full ? forms : forms.filter((f) => !f[2] || f[2] === "main");
    if (activeForms.length) {
      for (const [fSel, sSel] of activeForms) {
        visited.push("form:invalid", "form:submitting", "form:error");
        curSt = "form:invalid";
        await call("mk");
        await call("fm", fSel);
        await call("r2");
        curSt = "form:submitting";
        fSim = sup = true;
        fHit = false;
        await call("fm", fSel, sSel);
        await sl(70);
        const [mP] = await call<[MoveHit[], string[]]>("df", 4);
        await sl(160);
        curSt = "form:error";
        const [mE] = await call<[MoveHit[], string[]]>("df", 4);
        sup = fSim = false;
        if (fHit) {
          await addMvs(mP.slice(0, 2), "form:submitting");
          await addMvs(mE.slice(0, 2), "form:error");
        }
      }
    } else if (full) miss("form", "no form");

    if (doNav && links.length) {
      go(hasNav ? "navigation:soft" : "navigation:link");
      await view.navigate(url);
      await call("r2");
      await view.evaluate(`document.querySelector(${JSON.stringify(links[0])})?.click()`).catch(() => {});
      for (const ex of ["history.back()", "history.forward()"]) {
        await sl(240);
        await view.evaluate(ex).catch(() => {});
      }
      await sl(240);
    } else if (full && !links.length) miss("navigation", "no internal link");

    if (full) {
      go("slow-load");
      const slR = await visit(true);
      await recCls(slR, "slow-load");
      if (!brkSrcs.size || slR.cls[0] >= 0.1) await addMvs(slR.moves.slice(0, 2), "slow-load");

      go("js-off");
      await em("setScriptExecutionDisabled", { value: true });
      await view.navigate(url);
      const [njLen, njHid, ssr] = (await view.evaluate(
        `((${pageHelper})(),window.__bj.isl(${JSON.stringify(visB)}))`,
      )) as [number, string[], [string, string, boolean, boolean, string, boolean][]];
      const hid = njHid.length > 0 || (textOn > 80 && njLen < textOn * 0.45),
        njShot = hid ? await shot() : "";
      await em("setScriptExecutionDisabled", { value: false });
      if (hid)
        push(
          "hidden-without-js",
          "error",
          njHid[0] || "main",
          njHid.length
            ? `Hidden without JS: ${njHid.slice(0, 3).join(", ")}`
            : `Text dropped ${textOn}->${njLen} chars without JS`,
          { state: "js-off", _a: njShot },
        );
      const ssrM = new Map(ssr.map((s) => [s[0], s]));
      for (const i of pr) {
        const s = ssrM.get(i[0]);
        if (s && !s[5] && s[4] !== i[4])
          push("hydration-mismatch", "error", i[1], `SSR markup differed from hydrated DOM on ${i[1]}`, {
            state: "hydration",
          });
      }
    }
    return { findings, coverage: { cls: maxCls, unexpectedMoves: moves, visited, unreached } };
  }

  return { run, close: () => view.close() };
}

export async function auditSiteBrowser(targetDir: string, options: BrowserCheckOptions = {}): Promise<CheckReport> {
  const started = performance.now(),
    root = resolve(targetDir);
  let loaded = options.loaded;
  if (!loaded) {
    try {
      loaded = await loadSite(root);
    } catch {}
  }
  const slash = loaded?.config.trailingSlash ?? true;
  const wantDist = options.distDir
    ? resolve(options.distDir)
    : loaded
      ? resolve(root, loaded.config.distDir)
      : existsSync(join(root, "dist"))
        ? join(root, "dist")
        : root;
  const built = !options.baseUrl && !existsSync(wantDist) ? await compileToTempDist(root) : undefined;
  const distDir = built?.distDir ?? wantDist,
    files = options.files ?? built?.files;
  try {
    const htmlFiles = new Map<string, string>(),
      sigs = new Map<string, string>(),
      links = new Set<string>(),
      dyn: string[] = [],
      unreached: [string, string][] = [],
      srcMap = new Map<string, string>();
    let siteHasRtl = false;
    try {
      for (const raw of [...new Bun.Glob("**/*.html").scanSync({ cwd: distDir })].sort()) {
        const rel = raw.replaceAll("\\", "/");
        const text = await Bun.file(join(distDir, rel)).text(),
          hTag = text.match(/<html\b[^>]*>/i)?.[0] ?? "";
        if (/\bdir\s*=\s*["']?rtl/i.test(hTag) || RTL_RE.test(hTag.match(/\blang\s*=\s*["']([^"']+)/i)?.[1] ?? ""))
          siteHasRtl = true;
        if (/^(?:401|403|404|500)\.html$/.test(rel)) continue;
        const pg = pagePathOf(rel, slash);
        htmlFiles.set(pg, rel);
        const hL = text.match(/<header\b[^>]*>[\s\S]*?<\/header>/i)?.[0]?.length ?? 0;
        const fL = text.match(/<footer\b[^>]*>[\s\S]*?<\/footer>/i)?.[0]?.length ?? 0;
        const sc = [...text.matchAll(/<script\b[^>]+src="([^"]+)"/gi)]
          .map((m) => m[1])
          .sort()
          .join(",");
        sigs.set(
          pg,
          `${pg === "/" ? "/" : ""}|${hL}|${fL}|${sc}|${/<form\b/i.test(text)}|${/<dialog\b/i.test(text)}|${/<details\b/i.test(text)}|${text.includes("<!--$i:")}|${text.includes("data-defer")}`,
        );
        for (const m of text.matchAll(/<a[^>]+href="([^"]+)"/gi)) {
          const h = m[1].split(/[?#]/, 1)[0];
          if (h.startsWith("/") && !h.startsWith("//") && !/\.[a-z0-9]{2,5}$/i.test(h)) links.add(h);
        }
      }
    } catch {}
    const defSrc = loaded?.entry ? relative(root, loaded.entry) || "site.tsx" : "site.tsx",
      hasNav = !!loaded?.site.navigation;
    for (const r of loaded?.fileRoutes?.manifest.routes ?? [])
      if (r.kind === "page") srcMap.set(r.id, relative(root, r.file));
    const statics = [...htmlFiles.keys()],
      known = new Set(statics.flatMap((p) => [p, p.endsWith("/") && p !== "/" ? p.slice(0, -1) : p + "/"]));
    for (const pg of loaded?.site.pages ?? []) {
      if (!pg.path.includes("[")) continue;
      const re = routePatternToRegex(pg.path),
        m = [...links]
          .filter((l) => !known.has(l) && re.test(l))
          .sort()
          .slice(0, 3);
      if (m.length) dyn.push(...m);
      else unreached.push([pg.path, "no sample link"]);
    }
    const pages = options.pages?.length ? options.pages : [...new Set([...statics, ...dyn])].sort();
    const srvErrs = new Map<string, { msg: string; file: string; line: number; fix: string }>();
    const onError = (err: unknown, p: string) => {
      if (srvErrs.has(p)) return;
      const msg = err instanceof Error ? err.message : String(err);
      const st = err instanceof Error ? (err.stack ?? msg) : msg;
      const loc = parseErrorLocation(st);
      const file = loc.file
        ? loc.file.startsWith(root)
          ? relative(root, loc.file).replaceAll("\\", "/")
          : loc.file.replaceAll("\\", "/")
        : (srcMap.get(p) ?? defSrc);
      const fix = /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|Unable to connect/i.test(msg)
        ? "Start the upstream service or check its URL/env config, and handle connection errors."
        : "Fix the server error at the reported location.";
      srvErrs.set(p, { msg, file, line: loc.line ?? 1, fix });
    };
    const appSrv = options.baseUrl ? null : await start(root, 0, false, { ...(files ? { files } : {}), onError });
    const origin = options.baseUrl ? new URL(options.baseUrl).origin : `http://127.0.0.1:${appSrv!.port}`;

    const all: Raw[] = [],
      covPages: Record<string, BrowserPageCoverage> = {};
    onServerRenderIssue((kind, pg, err) => {
      all.push({
        kind,
        severity: kind === "server-hook" ? "error" : "warning",
        page: pg,
        file: htmlFiles.get(pg) ?? pg.replace(/^\//, ""),
        sourceFile: srcMap.get(pg) ?? defSrc,
        line: 1,
        detail: err.message,
        fix:
          kind === "server-hook"
            ? "Move client hooks to an island(import.meta, Component)."
            : 'Add method="post" or use <Form>.',
        width: 1280,
        state: "ssr",
        element: "server",
        _loc: true,
      });
    });

    try {
      const seenTpl = new Map<string, string>(),
        tplSigs = new Map<string, Set<string>>();
      type Job = [string, string, string, boolean, boolean, boolean, string, string | undefined];
      const batches: [Job[], Job[]] = [[], []];
      pages.forEach((p, i) => {
        const sRel = srcMap.get(p) ?? defSrc,
          tKey = `${sRel}|${sigs.get(p) ?? p}`,
          rep = seenTpl.get(tKey);
        if (!rep) {
          seenTpl.set(tKey, p);
          tplSigs.set(tKey, new Set());
          batches[0].push([p, htmlFiles.get(p) ?? p.replace(/^\//, ""), sRel, false, true, i === 0, tKey, undefined]);
        } else batches[1].push([p, htmlFiles.get(p) ?? p.replace(/^\//, ""), sRel, false, false, false, tKey, rep]);
      });
      if (!options.pages?.length)
        batches[1].push(["/__bloodjet_check_404__/", "404.html", defSrc, true, false, false, "_e", undefined]);
      const resList: [string, Raw[], BrowserPageCoverage][] = [];
      const workers = await Promise.all(
        Array.from(
          {
            length: Math.max(
              1,
              Math.min(options.concurrency ?? 6, cpus().length, batches[0].length + batches[1].length),
            ),
          },
          () => createWorker(origin, hasNav, siteHasRtl),
        ),
      );
      try {
        for (const batch of batches) {
          let cur = 0;
          await Promise.all(
            workers.map(async (wk) => {
              while (cur < batch.length) {
                const [p, rel, sRel, isErr, full, doNav, tKey, rep] = batch[cur++];
                const r = await wk.run(p, rel, sRel, isErr, full, doNav, tplSigs.get(tKey) ?? new Set(), rep);
                resList.push([p, r.findings, r.coverage]);
              }
            }),
          );
        }
      } finally {
        for (const wk of workers) wk.close();
      }
      for (const [p, fs, cov] of resList.sort((a, b) => a[0].localeCompare(b[0]))) {
        covPages[p] = cov;
        all.push(...fs);
      }
      for (const [pat, reason] of unreached)
        covPages[pat] = { cls: 0, unexpectedMoves: 0, visited: [], unreached: [{ state: "route", reason }] };
    } finally {
      onServerRenderIssue(null);
      await appSrv?.stop(true);
    }

    const cmp = (a: CheckFinding, b: CheckFinding) =>
      a.sourceFile.localeCompare(b.sourceFile) ||
      a.line - b.line ||
      a.kind.localeCompare(b.kind) ||
      (a.width ?? 0) - (b.width ?? 0) ||
      (a.state ?? "").localeCompare(b.state ?? "") ||
      a.detail.localeCompare(b.detail);
    all.sort((a, b) => a.page.localeCompare(b.page) || cmp(a, b));
    const merged = new Map<string, Raw>();
    const MG =
      /^(?:failed-request|oversized-image|horizontal-overflow|low-contrast|small-tap-target|text-clipped|focus-invisible|unexpected-movement)$/;
    for (const f of all) {
      if (f.kind === "failed-request" && (f.element === "/favicon.ico" || f.element?.endsWith("/favicon.ico"))) {
        f.page = "/";
        f.file = "index.html";
        f.sourceFile = defSrc;
        f.line = 1;
        f._loc = true;
        f.detail = `Missing ${f.element} (HTTP 404)`;
        f.fix = "Add public/favicon.ico or set meta.icons.";
        if (merged.has("favicon")) {
          continue;
        }
        merged.set("favicon", f);
        continue;
      }
      if (f.kind === "failed-request" && f.detail.startsWith("HTTP 500 ")) {
        const se = srvErrs.get(f.element ?? f.page);
        if (se) {
          f.detail = `Server error (500) on ${f.element}: ${se.msg.slice(0, 180)}`;
          f.sourceFile = se.file;
          f.line = se.line;
          f.fix = se.fix;
          f._loc = true;
        }
      }
      const ns = normSel(f.element ?? ""),
        detKey = (f._dk ?? f.detail).replace(/ \(and \d+ similar\)$/, "");
      const key = `${f._lm || MG.test(f.kind) ? "" : f.page}|${f.kind}|${f.kind === "horizontal-overflow" ? "" : f.width}|${/^(?:low-contrast|oversized-image)$/.test(f.kind) ? "" : f.state}|${ns}|${detKey}`;
      const ex = merged.get(key);
      if (ex) {
        (ex.pages ??= [ex.page]).includes(f.page) || ex.pages.push(f.page);
      } else merged.set(key, f);
    }

    const sources = merged.size
      ? await Promise.all(
          [...new Bun.Glob("**/*.{tsx,ts,jsx,js,css}").scanSync({ cwd: root })]
            .map((p) => p.replaceAll("\\", "/"))
            .filter((p) => !/^(?:node_modules|dist|\.bloodjet|test|tests)\/|\.test\.|\.spec\.|\.d\.ts$/.test(p))
            .slice(0, 60)
            .map(
              async (p): Promise<[string, string]> => [
                p,
                await Bun.file(join(root, p))
                  .text()
                  .catch(() => ""),
              ],
            ),
        )
      : [];
    const shotsDir = options.shotsDir ?? join(root, ".bloodjet", "check-shots");
    let wrote = false,
      idx = 1;
    const issues: CheckFinding[] = [];
    for (const f of merged.values()) {
      const { _lm, _a, _dk, _loc, _ov, ...clean } = f;
      void _lm;
      void _dk;
      void _ov;
      if (_a) {
        if (!wrote) {
          await mkdir(shotsDir, { recursive: true });
          wrote = true;
        }
        const abs = join(
          shotsDir,
          `${String(idx++).padStart(2, "0")}-${clean.kind}-${(clean.state ?? "s").replace(/[^a-z0-9]+/gi, "-")}`.slice(
            0,
            64,
          ) + ".webp",
        );
        await Bun.write(abs, Buffer.from(_a, "base64"));
        clean.shot = relative(root, abs).replaceAll("\\", "/");
      }
      if (!_loc && clean.element) [clean.sourceFile, clean.line] = locateSrc(sources, clean.element, clean.sourceFile);
      if (clean.pages && clean.pages.length > 1) clean.detail += ` (${clean.pages.length} pages)`;
      issues.push(clean);
    }
    issues.sort(cmp);
    const errors = issues.filter((i) => i.severity === "error").length;
    return {
      schema: 1,
      tool: "bloodjet-check",
      root: distDir,
      pages: Object.keys(covPages).length,
      files: htmlFiles.size,
      errors,
      warnings: issues.length - errors,
      issues_count: issues.length,
      elapsed_ms: Number((performance.now() - started).toFixed(2)),
      issues,
      browser: { pages: covPages, ...(wrote ? { shotsDir: relative(root, shotsDir).replaceAll("\\", "/") } : {}) },
    };
  } finally {
    built?.cleanup();
  }
}
