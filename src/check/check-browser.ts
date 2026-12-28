/** Real-browser state, CLS, and unexpected-movement auditor (`bloodjet check --browser`). */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { cpus } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  type BrowserCheckSummary,
  type BrowserPageCoverage,
  type CheckFinding,
  type CheckReport,
  type CheckSeverity,
  compileToTempDist,
  pagePathOf,
} from "./shared";
export type { BrowserCheckSummary, BrowserPageCoverage };
import { parseErrorLocation } from "../core/constants";
import { loadSite } from "../site/load";
import { onServerRenderIssue } from "../render/hook-guard";
import { routePatternToRegex } from "../seo/structured-data";
import { pageHelper } from "../client/page-probe";
import { start } from "../server/serve";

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
