export type ProbeSeverity = "error" | "warning";
export type R4 = [number, number, number, number];
export type MoveHit = [string, string, R4, R4, string, string, ProbeSeverity, string, string?];
export type StaticHit = [string, ProbeSeverity, string, string, string, string?, string?];
export type Settle = {
  total: number;
  cls: [number, string, R4 | null, R4 | null];
  moves: MoveHit[];
  caps: [boolean, boolean, boolean];
};
export type ActFocus = [number, string, string, boolean, boolean, MoveHit[], string];

/**
 * In-page helper serialized via `.toString()` so `bun build --minify` shrinks it.
 * Rule: a visitor-opened out-of-flow layer may cover content unless it shifts in-flow elements, extends off screen,
 * or cannot be closed. Same-flow elements pushed down below an expanding accordion/tab are expected; anything else
 * is collateral movement.
 */
export function pageHelper() {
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
      sv: ProbeSeverity,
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
