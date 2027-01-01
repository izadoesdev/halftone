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
  onReport?: (report: BrowserReport) => void;
};

type VitalEntry = PerformanceEntry & {
  hadRecentInput?: boolean;
  value?: number;
  interactionId?: number;
  activationStart?: number;
  responseStart?: number;
};

const THRESHOLDS: Record<VitalName, [number, number]> = {
  LCP: [2500, 4000],
  CLS: [0.1, 0.25],
  INP: [200, 500],
  FCP: [1800, 3000],
  TTFB: [800, 1800],
};
export function reportBrowser(input: string | BrowserReportOptions): () => void {
  if (typeof window === "undefined") return () => {};
  const options = typeof input === "string" ? { url: input } : input;
  const endpoint = options.url;
  const win = window;
  const perf = performance;
  if (!endpoint || (options.sampleRate !== undefined && Math.random() >= options.sampleRate)) return () => {};

  const cleanups: (() => void)[] = [];
  const sameOrigin = endpoint[0] === "/";
  const listen = <E extends Event = Event>(
    target: EventTarget,
    eventName: string,
    handler: (event: E) => void,
    listenerOpts?: boolean | AddEventListenerOptions,
  ) => {
    target.addEventListener(eventName, handler as EventListener, listenerOpts);
    cleanups.push(() =>
      target.removeEventListener(
        eventName,
        handler as EventListener,
        typeof listenerOpts === "boolean" ? listenerOpts : listenerOpts?.capture,
      ),
    );
  };

  const sendReport = (report: BrowserReport) => {
    options.onReport?.(report);
    try {
      const body = JSON.stringify(report);
      if (!navigator.sendBeacon?.(endpoint, sameOrigin ? new Blob([body], { type: "application/json" }) : body)) {
        fetch(endpoint, {
          method: "POST",
          body,
          keepalive: true,
          ...(sameOrigin && { headers: { "content-type": "application/json" } }),
        })
          // Unread, the answer would keep one of the few connections of the browser.
          .then((res) => res.body?.cancel())
          .catch(() => {
            // Telemetry delivery is best-effort and must never cause unhandled rejections in the page.
          });
      }
    } catch {
      // Telemetry serialization/beacon failure must never break page execution.
    }
  };

  if (options.errors !== false) {
    const seen = new Set<string>();
    const reportError = (message: unknown, stack?: string, source?: string, line?: number, col?: number) => {
      const text = String(message || "Unknown error").slice(0, 500);
      const dedupeKey = text + "|" + (line ?? "");
      if (seen.size < 10 && !seen.has(dedupeKey) && !text.startsWith("ResizeObserver loop")) {
        seen.add(dedupeKey);
        sendReport({
          type: "error",
          message: text,
          path: location.pathname,
          ...(stack && { stack: stack.slice(0, 2048) }),
          ...(source && { source: source.replace(/[?#].*$/, "").slice(0, 500) }),
          ...(line && { line }),
          ...(col && { col }),
        });
      }
    };
    listen(win, "error", (event) => {
      const errEvent = event as ErrorEvent;
      const errObj = errEvent.error as Error | undefined;
      reportError(
        errEvent.message || errObj?.message,
        errObj?.stack,
        errEvent.filename,
        errEvent.lineno,
        errEvent.colno,
      );
    });
    listen(win, "unhandledrejection", (event) => {
      const reason = (event as PromiseRejectionEvent).reason;
      reportError(
        reason instanceof Error ? reason.message : reason,
        reason instanceof Error ? reason.stack : undefined,
      );
    });
  }

  if (options.vitals !== false && typeof PerformanceObserver !== "undefined") {
    const sent = new Set<VitalName>();
    const sessionId = `v1-${Date.now()}-${(Math.random() * 1e9) | 0}`;
    const interactions = new Map<number, number>();
    const getEntries = (type: string) => (perf.getEntriesByType?.(type) ?? []) as VitalEntry[];
    const activationStart = getEntries("navigation")[0]?.activationStart ?? 0;
    const hiddenEntry = getEntries("visibility-state").find(
      (entry) => entry.name === "hidden" && entry.startTime >= activationStart,
    );
    let firstHiddenTime = hiddenEntry ? hiddenEntry.startTime : document.visibilityState === "hidden" ? 0 : Infinity;
    let lcp = -1;
    let cls = 0;
    let clsWindow = 0;
    let clsWindowStart = 0;
    let prevShiftTime = 0;
    let inp = -1;

    const emitVital = (name: VitalName, rawValue: number) => {
      if (sent.has(name) || !Number.isFinite(rawValue) || rawValue < 0) return;
      sent.add(name);
      const [goodMax, poorMin] = THRESHOLDS[name];
      const scale = name === "CLS" ? 1e4 : 10;
      const value = Math.round(rawValue * scale) / scale;
      sendReport({
        type: "vital",
        name,
        value,
        rating: value <= goodMax ? "good" : value <= poorMin ? "needs-improvement" : "poor",
        id: `${sessionId}-${name}`,
        path: location.pathname,
      });
    };

    const observe = (
      type: string,
      callback: (entries: VitalEntry[]) => void,
      extra?: Record<string, unknown>,
    ): PerformanceObserver | undefined => {
      try {
        const observer = new PerformanceObserver((list) => callback(list.getEntries() as VitalEntry[]));
        observer.observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
        cleanups.push(() => observer.disconnect());
        return observer;
      } catch {
        // Browsers throw TypeError for unsupported PerformanceObserver entry types.
      }
    };

    observe("largest-contentful-paint", (entries) => {
      const latest = entries.at(-1);
      if (latest && latest.startTime < firstHiddenTime) lcp = Math.max(0, latest.startTime - activationStart);
    });
    observe("layout-shift", (entries) => {
      for (const entry of entries) {
        if (!entry.hadRecentInput && entry.value) {
          const t = entry.startTime;
          clsWindow =
            clsWindow && t - prevShiftTime < 1e3 && t - clsWindowStart < 5e3
              ? clsWindow + entry.value
              : ((clsWindowStart = t), entry.value);
          prevShiftTime = t;
          cls = Math.max(cls, clsWindow);
        }
      }
    });
    observe(
      "event",
      (entries) => {
        for (const entry of entries) {
          if (entry.interactionId && entry.duration > (interactions.get(entry.interactionId) ?? 0)) {
            interactions.set(entry.interactionId, entry.duration);
            inp = Math.max(inp, entry.duration);
          }
        }
      },
      { durationThreshold: 40 },
    );
    const fcpObserver = observe("paint", (entries) => {
      const firstPaint = entries.find((entry) => entry.name === "first-contentful-paint");
      if (firstPaint && firstPaint.startTime < firstHiddenTime) {
        emitVital("FCP", Math.max(0, firstPaint.startTime - activationStart));
        fcpObserver?.disconnect();
      }
    });
    const navObserver = observe("navigation", (entries) => {
      if (entries[0]) {
        emitVital("TTFB", Math.max(0, entries[0].responseStart! - (entries[0].activationStart ?? 0)));
        navObserver?.disconnect();
      }
    });

    const flush = () => {
      if (lcp >= 0) emitVital("LCP", lcp);
      emitVital("CLS", cls);
      if (inp >= 0) emitVital("INP", inp);
    };
    for (const eventName of ["keydown", "click"]) {
      listen(
        win,
        eventName,
        (event) => {
          if (event.isTrusted && lcp >= 0) emitVital("LCP", lcp);
        },
        { capture: true, once: true },
      );
    }
    listen(
      win,
      "visibilitychange",
      () => {
        if (document.visibilityState === "hidden") {
          firstHiddenTime = Math.min(firstHiddenTime, perf.now());
          flush();
        }
      },
      true,
    );
    listen(win, "pagehide", flush, true);
  }

  return () => {
    for (const stop of cleanups) stop();
  };
}
