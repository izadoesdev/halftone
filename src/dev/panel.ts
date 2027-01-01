export interface PagePanelData {
  path: string;
  status: number;
  rebuildMs?: number;
  initialJsBytes?: number;
  mode: "static" | "live" | "shared" | "error";
  reason: string;
  source?: string;
  cache: { outcome: string; reason: string; ttl?: number; ageMs?: number; tags: string[]; data?: string[] };
  js: { total: number; items: { name: string; file: string; when: string; bytes: number }[] };
  problems: { kind: string; severity?: string; cat?: string; detail: string; fix: string }[];
  error?: { message: string; file?: string; line?: number; fix?: string } | null;
}

// Serialized into the dev script. Keep every runtime dependency inside this function.
export function mountDevPanel(base = "") {
  if (document.documentElement.hasAttribute("data-bloodjet-error")) return;
  const host = document.createElement("bloodjet-panel");
  const root = host.attachShadow({ mode: "open" });
  host.id = "bloodjet-dev-panel";
  const sheet = new CSSStyleSheet();
  // A <style> would need the permission of Site.csp.
  sheet.replaceSync(`
:host{all:initial;position:fixed;bottom:14px;right:14px;z-index:2147483647;color-scheme:light dark;font:13px/1.4 system-ui;--ink:light-dark(#961027,#ff8796);--rule:#85919845}
button{border:0;font:inherit;color:inherit;cursor:pointer;background:none}
#t,section{color:light-dark(#172128,#eef3f5);background:light-dark(#f7fafa,#192025);border:1px solid var(--rule);box-shadow:0 5px 24px #00132224,0 2px 5px #0002}
#t{display:flex;align-items:center;gap:7px;padding:9px;border-radius:28px;font-weight:650}
svg{fill:var(--ink)}
span{border-radius:20px;min-width:24px;line-height:24px}
.warn{color:white;background:#941029}
section{overscroll-behavior:contain;position:absolute;right:0;bottom:50px;width:min(360px,90vw);max-height:72dvh;overflow:auto;overflow-wrap:anywhere;border-radius:16px;transform-origin:bottom right;display:block!important}
[hidden]{visibility:hidden;opacity:0;transform:translateY(6px) scale(.96)}
@media(prefers-reduced-motion:no-preference){section{transition:opacity .18s,transform .22s,visibility .22s}svg{transition:.32s}[aria-expanded=true] svg{rotate:90deg}}
header,article{padding:12px 16px;border-bottom:1px solid var(--rule)}
header{background:#87949816;font-weight:650}strong{font:600 13px monospace}
header button{float:right;padding:10px;margin:-10px}
b,small{display:block}
small{font-size:12px;opacity:.76}
article:first-child>b:first-child{font-size:16px}
button:has(.warn)+section article:first-child>b:first-child{color:var(--ink)}
code{float:right;font-size:13px}
b~code,b~b{margin-top:9px;font-weight:550}
button:hover{color:var(--ink)}
button:focus-visible{outline:2px solid var(--ink);outline-offset:2px}`);
  root.adoptedStyleSheets = [sheet];
  root.innerHTML = `<button id=t aria-label="Bloodjet inspector" aria-expanded=false aria-controls=p><svg width=24 viewBox="-16 -16 32 32">${Array.from({ length: 24 }, (_, i) => `<path transform="rotate(${i * 15})" d="M0-3Q-4-10 0-16H3Q-2-10 0-3"/>`).join("")}<circle r="3"/></svg><span aria-live=polite>…</span></button><section id=p aria-label=Bloodjet hidden><header><button>Hide</button>Bloodjet &nbsp; <strong></strong></header><div></div></section>`;
  const [toggle, panel] = root.children as unknown as [HTMLButtonElement, HTMLElement];
  const [header, body] = panel.children as unknown as [HTMLElement, HTMLElement];
  const [hideButton, title] = header.children as unknown as [HTMLButtonElement, HTMLElement];
  const badge = toggle.lastElementChild!;
  const joinParts = (...parts: unknown[]) => parts.filter(Boolean).join(" · ");
  const formatBytes = (bytes: number) => (bytes < 1024 ? bytes + " B" : (bytes / 1024).toFixed(1) + " KB");
  const panelUrl = base + "/_bloodjet/panel";
  let requestSeq = 0;
  let loadedDetails = false;

  async function load() {
    if (!host.isConnected) return;
    const id = ++requestSeq;
    const path = location.pathname + location.search;
    const stats = document.querySelector<HTMLElement>("[data-bloodjet-stats]");
    const includeDetails = !panel.hidden;
    loadedDetails = includeDetails;

    try {
      const query = "?path=" + encodeURIComponent(path) + (includeDetails ? "" : "&summary=1");
      const res = await fetch(panelUrl + query);
      if (!res.ok) throw res;
      const {
        path: route,
        mode,
        reason,
        source,
        cache,
        js,
        problems,
        error,
        status,
        rebuildMs,
        initialJsBytes,
      } = (await res.json()) as PagePanelData;
      if (id !== requestSeq) return;

      const problemCount = problems.length;
      const summaryText =
        mode === "error"
          ? "HTTP " + status
          : problemCount
            ? problemCount + (problemCount === 1 ? " problem" : " problems")
            : "No problems";
      badge.textContent = mode === "error" ? "!" : problemCount ? String(problemCount) : "✓";
      badge.className = problemCount || mode === "error" ? "warn" : "";
      toggle.ariaLabel = "Bloodjet inspector · " + summaryText;
      if (stats) {
        stats.textContent = joinParts(
          mode !== "error" && initialJsBytes != null && formatBytes(initialJsBytes) + " of JavaScript on this page",
          rebuildMs != null && "Rebuilt in " + rebuildMs + "\u00a0ms",
        );
      }
      body.replaceChildren();
      if (!includeDetails) return;

      title.textContent = route;
      const addGroup = (label: string, subtitle?: string, amount?: string) => {
        const row = body.appendChild(document.createElement("article"));
        const appendText = (tag: string, text?: string) => {
          if (text) row.appendChild(document.createElement(tag)).textContent = text;
        };
        const addLine = (text: string, detail?: string, value?: string) => {
          appendText("code", value);
          appendText("b", text);
          appendText("small", detail);
        };
        addLine(label, subtitle, amount);
        return addLine;
      };

      if (mode === "error") {
        addGroup(joinParts(status, error?.message || reason), joinParts(source, error?.fix));
      } else {
        const addProblem = addGroup(summaryText);
        for (const problem of problems) addProblem(problem.detail, problem.fix);
        const modeLabel = { static: "Built once", live: "On each visit", shared: "Shared page" }[mode];
        addGroup(modeLabel, joinParts(reason, source));
      }

      addGroup(
        "Cache",
        joinParts(
          cache.reason !== reason && cache.reason,
          cache.ttl && cache.ttl + "s",
          cache.ageMs != null && Math.round(cache.ageMs / 1000) + "s old",
          ...cache.tags,
          ...(cache.data || []),
        ),
        cache.outcome,
      );

      const addJsItem = addGroup("JavaScript", "", formatBytes(js.total));
      for (const item of js.items) {
        addJsItem(item.name, joinParts(item.when, item.file), formatBytes(item.bytes));
      }
    } catch {
      if (requestSeq === id) {
        if (stats) stats.textContent = "";
        title.textContent = path;
        body.textContent = toggle.ariaLabel = "Inspector unavailable";
        badge.textContent = "?";
      }
    }
  }

  function flip() {
    panel.hidden = !panel.hidden;
    toggle.ariaExpanded = String(!panel.hidden);
    toggle.focus();
    if (!panel.hidden && !loadedDetails) load();
  }

  toggle.onclick = flip;
  hideButton.onclick = () => {
    host.remove();
    fetch(panelUrl, { method: "POST" }).catch(() => undefined);
  };
  addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Escape" && !panel.hidden) flip();
  });
  addEventListener("bloodjet:nav", load);
  // The answer needs the server's copy rebuilt, which would hold up the next save in a run of edits.
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  addEventListener("bloodjet:dev-update", () => {
    clearTimeout(updateTimer);
    updateTimer = setTimeout(load, 1000);
  });
  document.documentElement.append(host);
  load();
}
