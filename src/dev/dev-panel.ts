export interface PagePanelData {
  path: string;
  status: number;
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
  const el = (t: string) => document.createElement(t),
    host = el("bloodjet-panel"),
    root = host.attachShadow({ mode: "open" });
  host.id = "bloodjet-dev-panel";
  root.innerHTML = `<style>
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
button:focus-visible{outline:2px solid var(--ink);outline-offset:2px}

</style><button id=t aria-expanded=false aria-controls=p><svg width=24 viewBox="-16 -16 32 32">${Array.from({ length: 24 }, (_, i) => `<path transform="rotate(${i * 15})" d="M0-3Q-4-10 0-16H3Q-2-10 0-3"/>`).join("")}<circle r="3"/></svg><span aria-live=polite>…</span></button><section id=p aria-label=Bloodjet hidden><header><button>Hide</button>Bloodjet &nbsp; <strong></strong></header><div></div></section>`;
  const [, toggle, panel] = root.children as unknown as [Element, HTMLButtonElement, HTMLElement],
    [header, body] = panel.children,
    [hide, title] = header.children as unknown as [HTMLButtonElement, HTMLElement],
    badge = toggle.lastElementChild!,
    join = (...a: unknown[]) => a.filter(Boolean).join(" · "),
    size = (n: number) => (n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KB"),
    ep = base + "/_bloodjet/panel";
  let seq = 0,
    full = false;
  async function load() {
    if (!host.isConnected) return;
    const id = ++seq,
      path = location.pathname + location.search,
      want = !panel.hidden;
    full = want;
    try {
      const res = await fetch(ep + "?path=" + encodeURIComponent(path) + (want ? "" : "&summary=1"));
      if (!res.ok) throw res;
      const {
        path: route,
        mode,
        reason,
        source,
        cache: c,
        js,
        problems,
        error,
        status,
      } = (await res.json()) as PagePanelData;
      if (id !== seq) return;
      const n = problems.length,
        isErr = mode === "error",
        resText = isErr ? "HTTP " + status : n ? n + " problem" + (n > 1 ? "s" : "") : "No problems";
      badge.textContent = isErr ? "!" : n ? String(n) : "✓";
      badge.className = n || isErr ? "warn" : "";
      toggle.ariaLabel = "Bloodjet · " + resText;
      body.replaceChildren();
      if (!want) return;
      title.textContent = route;
      const group = (label: string, sub?: string, value?: string) => {
        const row = body.appendChild(el("article")),
          put = (t: string, s?: string) => {
            if (s) row.appendChild(el(t)).textContent = s;
          },
          line = (t: string, d?: string, a?: string) => {
            put("code", a);
            put("b", t);
            put("small", d);
          };
        line(label, sub, value);
        return line;
      };
      if (isErr) group(join(status, error?.message || reason), join(source, error?.fix));
      else {
        const add = group(resText);
        for (const p of problems) add(p.detail, p.fix);
        group({ static: "Built once", live: "On each visit", shared: "Shared page" }[mode], join(reason, source));
      }
      group(
        "Cache",
        join(
          c.reason !== reason && c.reason,
          c.ttl && c.ttl + "s",
          c.ageMs != null && Math.round(c.ageMs / 1000) + "s old",
          ...c.tags,
          ...(c.data || []),
        ),
        c.outcome,
      );
      const item = group("JavaScript", "", size(js.total));
      for (const x of js.items) item(x.name, join(x.when, x.file), size(x.bytes));
    } catch {
      if (seq === id) {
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
    if (!panel.hidden && !full) load();
  }
  toggle.onclick = flip;
  hide.onclick = () => {
    host.remove();
    fetch(ep, { method: "POST" }).catch(() => {});
  };
  addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Escape" && !panel.hidden) flip();
  });
  addEventListener("bloodjet:nav", load);
  addEventListener("bloodjet:dev-update", load);
  document.documentElement.append(host);
  load();
}
