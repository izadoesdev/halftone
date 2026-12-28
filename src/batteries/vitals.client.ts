export type VitalName = "LCP" | "CLS" | "INP" | "FCP" | "TTFB";
export type BrowserReport =
  | {
      type: "vital";
      name: VitalName;
      value: number;
      rating: "good" | "needs-improvement" | "poor";
      id: string;
      path: string;
    }
  | { type: "error"; message: string; stack?: string; source?: string; line?: number; col?: number; path: string };
export type BrowserReportOptions = {
  url: string;
  vitals?: boolean;
  errors?: boolean;
  sampleRate?: number;
  onReport?: (r: BrowserReport) => void;
};
const T: Record<VitalName, [number, number]> = {
  LCP: [2500, 4000],
  CLS: [0.1, 0.25],
  INP: [200, 500],
  FCP: [1800, 3000],
  TTFB: [800, 1800],
};
export function reportBrowser(inp: string | BrowserReportOptions): () => void {
  if (typeof window === "undefined") return () => {};
  const o = typeof inp === "string" ? { url: inp } : inp,
    u = o.url,
    W = window,
    P = performance;
  if (!u || (o.sampleRate !== undefined && Math.random() >= o.sampleRate)) return () => {};
  const off: (() => void)[] = [],
    same = u[0] === "/";
  const on = (t: EventTarget, e: string, f: any, c?: any) => {
    t.addEventListener(e, f, c);
    off.push(() => t.removeEventListener(e, f, typeof c === "boolean" ? c : c?.capture));
  };
  const post = (r: BrowserReport) => {
    o.onReport?.(r);
    try {
      const b = JSON.stringify(r);
      if (!navigator.sendBeacon?.(u, same ? new Blob([b], { type: "application/json" }) : b))
        fetch(u, {
          method: "POST",
          body: b,
          keepalive: true,
          ...(same && { headers: { "content-type": "application/json" } }),
        }).catch(() => {});
    } catch {}
  };
  if (o.errors !== false) {
    const seen = new Set<string>(),
      fail = (m: unknown, st?: string, s?: string, l?: number, c?: number) => {
        const msg = String(m || "Unknown error").slice(0, 500),
          k = msg + "|" + (l ?? "");
        if (seen.size < 10 && !seen.has(k) && !msg.startsWith("ResizeObserver loop")) {
          seen.add(k);
          post({
            type: "error",
            message: msg,
            path: location.pathname,
            ...(st && { stack: st.slice(0, 2048) }),
            ...(s && { source: s.replace(/[?#].*$/, "").slice(0, 500) }),
            ...(l && { line: l }),
            ...(c && { col: c }),
          });
        }
      };
    on(W, "error", (e: any) => fail(e.message || e.error?.message, e.error?.stack, e.filename, e.lineno, e.colno));
    on(W, "unhandledrejection", ({ reason: r }: any) =>
      fail(r instanceof Error ? r.message : r, r instanceof Error ? r.stack : undefined),
    );
  }
  if (o.vitals !== false && typeof PerformanceObserver !== "undefined") {
    const D = document;
    const sent = new Set<VitalName>(),
      id0 = `v1-${Date.now()}-${(Math.random() * 1e9) | 0}`,
      im = new Map<number, number>(),
      ge = (t: string) => P.getEntriesByType?.(t) ?? [];
    const act = (ge("navigation")[0] as any)?.activationStart ?? 0,
      vis = ge("visibility-state").find((e) => e.name === "hidden" && e.startTime >= act);
    let hid = vis ? vis.startTime : D.visibilityState === "hidden" ? 0 : Infinity,
      lcp = -1,
      cls = 0,
      w = 0,
      ws = 0,
      pv = 0,
      iv = -1;
    const send = (n: VitalName, v: number) => {
      if (sent.has(n) || !Number.isFinite(v) || v < 0) return;
      sent.add(n);
      const [g, p] = T[n],
        m = n === "CLS" ? 1e4 : 10,
        value = Math.round(v * m) / m;
      post({
        type: "vital",
        name: n,
        value,
        rating: value <= g ? "good" : value <= p ? "needs-improvement" : "poor",
        id: `${id0}-${n}`,
        path: location.pathname,
      });
    };
    const obs = (t: string, cb: (es: any[]) => void, ex?: any) => {
      try {
        const po = new PerformanceObserver((l) => cb(l.getEntries()));
        po.observe({ type: t, buffered: true, ...ex });
        off.push(() => po.disconnect());
        return po;
      } catch {}
    };
    obs("largest-contentful-paint", (es) => {
      const e = es.at(-1);
      if (e && e.startTime < hid) lcp = Math.max(0, e.startTime - act);
    });
    obs("layout-shift", (es) => {
      for (const e of es)
        if (!e.hadRecentInput && e.value) {
          const t = e.startTime;
          w = w && t - pv < 1e3 && t - ws < 5e3 ? w + e.value : ((ws = t), e.value);
          pv = t;
          if (w > cls) cls = w;
        }
    });
    obs(
      "event",
      (es) => {
        for (const e of es)
          if (e.interactionId && e.duration > (im.get(e.interactionId) ?? 0)) {
            im.set(e.interactionId, e.duration);
            if (e.duration > iv) iv = e.duration;
          }
      },
      { durationThreshold: 40 },
    );
    const fcp = obs("paint", (es) => {
      const f = es.find((e) => e.name === "first-contentful-paint");
      if (f && f.startTime < hid) {
        send("FCP", Math.max(0, f.startTime - act));
        fcp?.disconnect();
      }
    });
    const nav = obs("navigation", (es) => {
      if (es[0]) {
        send("TTFB", Math.max(0, es[0].responseStart - (es[0].activationStart ?? 0)));
        nav?.disconnect();
      }
    });
    const flush = () => {
      if (lcp >= 0) send("LCP", lcp);
      send("CLS", cls);
      if (iv >= 0) send("INP", iv);
    };
    for (const ev of ["keydown", "click"])
      on(
        W,
        ev,
        (e: Event) => {
          if (e.isTrusted && lcp >= 0) send("LCP", lcp);
        },
        { capture: true, once: true },
      );
    on(
      D,
      "visibilitychange",
      () => {
        if (D.visibilityState === "hidden") {
          hid = Math.min(hid, P.now());
          flush();
        }
      },
      true,
    );
    on(W, "pagehide", flush, true);
  }
  return () => {
    for (const f of off) f();
  };
}
