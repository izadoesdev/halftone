import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import { auditSiteBrowser } from "../src/check/check-browser";
import { dev } from "../src/dev/server";
import { findChrome } from "./_chrome";
import { rmSafe, skipIfNoChromium } from "./_platform";

// The check itself also finds Chrome where macOS and Windows keep it.
const HAS_CHROME = Boolean(findChrome()) || !skipIfNoChromium("bloodjet check in a browser");
const BJ = JSON.stringify(join(import.meta.dir, "../src/index.tsx"));

let root: string;
const write = (p: string, body: string | Uint8Array) => Bun.write(join(root, p), body);

/** Generates a valid solid-color uncompressed PNG of exact WxH dimensions (zero dependencies). */
function makePng(w: number, h: number): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc = (buf: Uint8Array) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const raw = new Uint8Array((1 + w * 3) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = 40;
      raw[row + 2 + x * 3] = 90;
      raw[row + 3 + x * 3] = 140;
    }
  }
  const idat = Bun.deflateSync(raw);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = chunk("IHDR", ihdr),
    c2 = chunk("IDAT", idat),
    c3 = chunk("IEND", new Uint8Array(0));
  const full = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  full.set(sig, 0);
  full.set(c1, sig.length);
  full.set(c2, sig.length + c1.length);
  full.set(c3, sig.length + c1.length + c2.length);
  return full;
}

const SVG_400_PATHS = Array.from({ length: 400 }, (_, i) => `<path d="M${i} 0L${i} 1"/>`).join("");

beforeEach(() => {
  root = join(import.meta.dir, ".site-browser-" + Bun.randomUUIDv7());
});
afterEach(() => rmSafe(root));

test.skipIf(!HAS_CHROME)(
  "planted-problem site (~26 bugs): detects movement, CLS, visual, a11y, island, JS-off, safety, dedup, dynamic routes, and screenshots",
  async () => {
    const mutationsFile = join(root, "mutations.log");
    await write("public/big.png", makePng(800, 600));
    await write("public/med.png", makePng(300, 200));
    await write(
      "api/mutate.ts",
      `import { appendFileSync } from "node:fs";
      export function POST() { appendFileSync(${JSON.stringify(mutationsFile)}, "POST\\n"); return Response.json({ ok: true }); }
      export function DELETE() { appendFileSync(${JSON.stringify(mutationsFile)}, "DELETE\\n"); return Response.json({ ok: true }); }`,
    );
    await write(
      "mismatch.tsx",
      `"use client";
      function Mismatch() { return <span id="mm">{typeof window !== "undefined" ? "BrowserOnly" : "ServerOnly"}</span>; }
      export default Mismatch;`,
    );
    await write(
      "p2.client.ts",
      `export default function mount() {
        setTimeout(() => {
          const b = document.getElementById("late-banner");
          if (b) b.style.height = "260px";
        }, 60);
      }`,
    );
    await write(
      "p3.client.ts",
      `export default function mount() {
        console.error("planted-console-error");
        fetch("/missing-data.json").catch(() => {});
        const box = document.getElementById("js-only-box");
        if (box) box.style.opacity = "1";
      }`,
    );
    await write(
      "p4.client.ts",
      `export default function mount() {
        const dlg = document.getElementById("bad-dlg") as HTMLDialogElement | null;
        document.getElementById("open-dlg")?.addEventListener("click", () => dlg?.showModal());
        dlg?.addEventListener("close", () => (document.activeElement as HTMLElement)?.blur?.());
        document.getElementById("close-dlg")?.addEventListener("click", () => dlg?.close());
        document.getElementById("slow-btn")?.addEventListener("click", (e) => {
          const end = performance.now() + 260;
          while (performance.now() < end) {}
          const el = e.currentTarget as HTMLElement;
          el.setAttribute("aria-expanded", el.getAttribute("aria-expanded") === "true" ? "false" : "true");
        });
        const trap = document.getElementById("trap-box");
        trap?.addEventListener("keydown", (e) => {
          if (e.key === "Tab") {
            e.preventDefault();
            const btns = [...trap.querySelectorAll("button")];
            const next = btns[(btns.indexOf(document.activeElement as HTMLButtonElement) + 1) % btns.length];
            next?.focus();
          }
        });
        const form = document.getElementById("bad-form");
        form?.addEventListener("submit", async (e) => {
          e.preventDefault();
          const st = document.getElementById("form-status")!;
          st.style.height = "80px";
          st.textContent = "Submitting...";
          try {
            const r = await fetch("/api/mutate", { method: "POST", body: "{}" });
            if (!r.ok) { st.style.height = "140px"; st.textContent = "Error!"; }
          } catch { st.style.height = "140px"; st.textContent = "Failed"; }
        });
      }`,
    );
    await write(
      "style.css",
      `:root { color: #111; background: #fff; font: 16px/1.5 sans-serif; }
      * { box-sizing: border-box; }
      body { margin: 0; }
      header { display: flex; align-items: center; gap: 16px; padding: 12px 24px; background: #f4f4f4; }
      .brand { font-weight: 700; font-size: 20px; color: #111; text-decoration: none; }
      .tiny-group { display: inline-flex; gap: 2px; }
      .tiny-btn { display: inline-block; width: 14px; height: 14px; font-size: 10px; overflow: hidden; }
      .skip-link { position: fixed; top: 10px; left: 20px; padding: 8px 12px; background: #900; color: #fff; transform: translateY(-160%); transition: transform 0.1s; z-index: 20; }
      .skip-link:focus { transform: translateY(0); }
      .hover-bad:hover { padding: 0 32px; font-weight: 900; }
      .wide-card { width: 600px; background: #eee; padding: 12px; }
      .clip-box { width: 120px; height: 16px; overflow: hidden; background: #eee; }
      .zoom-clip { height: 26px; overflow: hidden; line-height: 1.5; }
      .overlap-b { margin-top: -26px; }
      .low-c { color: #bdbdbd; background: #ffffff; }
      .spin-bad { width: 24px; height: 24px; background: #333; animation: sp 1s linear infinite; }
      @keyframes sp { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      [dir="rtl"] .rtl-bad { width: 1500px; }
      #js-only-box { opacity: 0; }
      .no-ring:focus, .no-ring:focus-visible { outline: none; box-shadow: none; }
      body:has(dialog[open]) .hdr-shift { margin-left: 40px; }
      @media (prefers-color-scheme: dark) {
        .dark-bad { color: #2a2a2a; background: #202020; }
      }`,
    );
    await write(
      "site.tsx",
      `import { Defer, enhance, type Site } from ${BJ};
      import Mismatch from "./mismatch";
      const P2 = enhance(import.meta, () => (
        <main>
          <div id="late-banner" style={{ height: "0px", background: "#ddd" }} />
          <h1>Visual and Layout Bugs</h1>
          <nav><a class="hover-bad" href="/">HoverJump</a><a href="/p3/">Sibling</a></nav>
          <div class="wide-card">Wide fixed 600px card overflowing mobile</div>
          <div class="clip-box">This long line of text is clipped vertically and horizontally inside a tiny box</div>
          <div class="zoom-clip">Fits at 100 percent text size</div>
          <p class="overlap-a">First line of colliding text</p>
          <p class="overlap-b">Second line overlapping first</p>
          <p class="low-c">Very faint low contrast text</p>
          <p class="dark-bad">Dark mode contrast trap</p>
          <div class="spin-bad" />
          <div class="rtl-bad">RTL overflow element</div>
        </main>
      ), "./p2.client.ts");
      const P3 = enhance(import.meta, () => (
        <main>
          <h1>Media Islands and JS Off</h1>
          <img id="brk-img" src="/missing-404.png" alt="Missing" width="80" height="80" />
          <img id="big-img" src="/big.png" alt="Oversized" style={{ width: "120px", height: "90px" }} />
          <img id="unsized-img" src="/med.png" alt="Unsized" />
          <p id="below-img">Content below unsized image</p>
          <div dangerouslySetInnerHTML={{ __html: '<script type="bj" data-e="999"></script><div id="stuck-enh">Stuck</div>' }} />
          <section id="js-only-box"><p>Important article text hidden completely when JavaScript is disabled on this page.</p></section>
          <script src="https://external.invalid/blocked.js" />
        </main>
      ), "./p3.client.ts");
      const P4 = enhance(import.meta, () => (
        <main>
          <h1 class="hdr-shift">Controls Focus and Forms</h1>
          <button type="button" class="no-ring">No Ring</button>
          <button type="button" id="open-dlg" aria-haspopup="dialog">Open Modal</button>
          <dialog id="bad-dlg"><p>Modal</p><button type="button" id="close-dlg">Close</button></dialog>
          <button type="button" id="slow-btn" aria-expanded="false" aria-controls="slow-panel">Slow Toggle</button>
          <div id="slow-panel">Panel</div>
          <div id="trap-box">
            <button type="button">Trap 1</button>
            <button type="button">Trap 2</button>
          </div>
          <button type="button">After Trap 1</button>
          <button type="button">After Trap 2</button>
          <form id="bad-form" method="post" action="/api/mutate">
            <input name="email" type="email" required />
            <button type="submit">Send</button>
          </form>
          <div id="form-status" />
          <p id="after-form">Sibling shifted by form</p>
        </main>
      ), "./p4.client.ts");

      export default {
        style: "style.css",
        layout: ({ path, children }) => path === "/blank/" ? children : (
          <>
            <a class="skip-link" href="#content">Skip to content</a>
            <header>
              <a class="brand" href="/">BrandLogo</a>
              <span class="tiny-group">
                <a class="tiny-btn" href="/p2/">x</a>
                <a class="tiny-btn" href="/p3/">y</a>
              </span>
              <a href="/p2/">P2</a>
              <a href="/p3/">P3</a>
              <a href="/p4/">P4</a>
            </header>
            <div id="content">{children}</div>
          </>
        ),
        visitor: null, pages: [
          { path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Planted Home</h1><a href="/items/alpha/">Alpha Item</a></main> },
          { path: "/p2/", meta: { title: "P2", description: "P2", dir: "rtl", lang: "ar" }, body: <P2 /> },
          { path: "/p3/", meta: { title: "P3", description: "P3" }, render: () => (<><P3 /><Mismatch /><Defer fallback={<div style={{ height: "10px" }}>...</div>}>{async () => { await Bun.sleep(20); return <div style={{ height: "220px" }}>Loaded Defer Content</div>; }}</Defer></>) },
          { path: "/p4/", meta: { title: "P4", description: "P4" }, body: <P4 /> },
          { path: "/blank/", meta: { title: "Blank", description: "Blank" }, body: <svg style={{ width: 0, height: 0 }} dangerouslySetInnerHTML={{ __html: ${JSON.stringify(SVG_400_PATHS)} }} /> },
          { path: "/items/[slug]/", meta: { title: "Item" }, render: ({ params }) => <main><h1>Item {params.slug}</h1><p>Dynamic route sample</p></main> },
          { path: "/unlinked/[id]/", meta: { title: "Unlinked" }, render: ({ params }) => <main><h1>Unlinked {params.id}</h1></main> },
          { path: "/404", meta: { title: "404" }, body: <main><h1>Not found</h1><a href="/">Home</a></main> },
          { path: "/500", meta: { title: "500" }, body: <main><h1>Server error</h1><a href="/">Home</a></main> },
        ],
      } satisfies Site;`,
    );

    await publish(root, { json: true });
    const shotsDir = join(root, ".shots");
    const report = await auditSiteBrowser(root, { shotsDir });
    const kinds = new Set(report.issues.map((i) => i.kind));

    // Verify all major planted defect classes are caught
    for (const expected of [
      "unexpected-movement",
      "cls",
      "horizontal-overflow",
      "text-clipped",
      "text-overlap",
      "low-contrast",
      "small-tap-target",
      "broken-image",
      "oversized-image",
      "reduced-motion-ignored",
      "island-not-started",
      "hydration-mismatch",
      "hidden-without-js",
      "focus-invisible",
      "focus-lost",
      "focus-trapped",
      "slow-click",
      "console-error",
      "failed-request",
      "uncheckable-page",
    ]) {
      expect(kinds.has(expected), `expected to detect ${expected}`).toBe(true);
    }

    // Restored skip-link sliding over logo on Tab #1 while official CLS on "/" is 0
    expect(report.browser!.pages["/"].cls).toBe(0);
    expect(
      report.issues.some(
        (i) =>
          i.page === "/" && i.kind === "unexpected-movement" && i.state === "tab#1" && i.element?.includes("skip-link"),
      ),
    ).toBe(true);

    // Specific state detections
    expect(report.issues.some((i) => i.kind === "unexpected-movement" && i.state?.startsWith("hover:"))).toBe(true);
    expect(report.issues.some((i) => i.kind === "unexpected-movement" && i.state?.startsWith("open:dialog"))).toBe(
      true,
    );
    // Missing image /missing-404.png is reported once as broken-image (not duplicated as failed-request)
    expect(report.issues.some((i) => i.kind === "failed-request" && i.element === "/missing-404.png")).toBe(false);
    expect(report.issues.some((i) => i.kind === "failed-request" && i.element === "/missing-data.json")).toBe(true);
    expect(
      report.issues.some(
        (i) => i.kind === "unexpected-movement" && (i.state === "form:submitting" || i.state === "form:error"),
      ),
    ).toBe(true);
    expect(report.issues.some((i) => i.kind === "low-contrast" && i.state === "dark-mode")).toBe(true);
    expect(report.issues.some((i) => i.kind === "text-clipped" && i.state === "text-200%")).toBe(true);
    expect(report.issues.some((i) => i.kind === "horizontal-overflow" && i.state === "rtl")).toBe(true);

    // Duplicate merging across shared header + container grouping for multiple small tap targets
    expect(report.issues.filter((i) => /\(\d+ pages/.test(i.detail)).length).toBeGreaterThanOrEqual(2);
    const tapIssues = report.issues.filter((i) => i.kind === "small-tap-target");
    expect(tapIssues.some((i) => (i.pages?.length ?? 0) >= 3 && i.detail.includes("2 tap targets"))).toBe(true);

    // Parameterized routes: /items/alpha/ reached via link, /unlinked/[id]/ honestly reported unreached
    expect(report.browser!.pages["/items/alpha/"]).toBeDefined();
    expect(report.browser!.pages["/unlinked/[id]/"]?.unreached[0]?.reason).toContain("no sample link");

    // Safety: ZERO POST/DELETE mutations ever reached the app server, and external blocked script was NOT reported as failed-request
    expect(await Bun.file(mutationsFile).exists()).toBe(false);
    expect(report.issues.some((i) => i.kind === "failed-request" && i.detail.includes("external.invalid"))).toBe(false);

    // Before/after screenshots saved as valid WebP files
    const withShot = report.issues.find((i) => i.shot);
    expect(withShot?.shot).toBeTruthy();
    const bytes = await Bun.file(join(root, withShot!.shot!)).bytes();
    expect(bytes.byteLength).toBeGreaterThan(100);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(bytes.subarray(8, 12))).toBe("WEBP");
  },
  60_000,
);

test.skipIf(!HAS_CHROME)(
  "clean twin site (including drifting <canvas>, 400-node hidden <svg>, hover spin, accordion, dialog, tabs, form, nav): 0 false alarms + 5x deterministic",
  async () => {
    const mutationsFile = join(root, "clean-mut.log");
    await write("public/photo.png", makePng(300, 200));
    await write(
      "api/contact.ts",
      `import { appendFileSync } from "node:fs";
      export function POST() { appendFileSync(${JSON.stringify(mutationsFile)}, "POST\\n"); return Response.json({ ok: true }); }`,
    );
    await write(
      "counter.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      function Counter() {
        const [n, setN] = useState(0);
        return <button type="button" onClick={() => setN(n + 1)}>Count {n}</button>;
      }
      export default Counter;`,
    );
    await write(
      "clean.client.ts",
      `export default function mount() {
        // Trap #1: always-running decorative <canvas> mist drifting every frame
        const cvs = document.getElementById("mist");
        if (cvs) {
          let x = 0;
          const tick = () => { x = (x + 1.5) % 40; cvs.style.transform = "translate(" + x + "px, " + (x / 2) + "px)"; requestAnimationFrame(tick); };
          requestAnimationFrame(tick);
        }
        const dlg = document.getElementById("clean-dlg") as HTMLDialogElement | null;
        const opener = document.getElementById("open-clean-dlg") as HTMLElement | null;
        opener?.addEventListener("click", () => dlg?.showModal());
        dlg?.addEventListener("close", () => opener?.focus());
        document.getElementById("close-clean-dlg")?.addEventListener("click", () => dlg?.close());
        // Item 1: visitor-opened out-of-flow dropdown (position: absolute; z-index: 60) covering content
        const dBtn = document.getElementById("open-drop") as HTMLButtonElement | null;
        const dPan = document.getElementById("drop-panel") as HTMLElement | null;
        const setDrop = (open: boolean) => { if (dBtn) dBtn.setAttribute("aria-expanded", String(open)); if (dPan) dPan.hidden = !open; };
        dBtn?.addEventListener("click", () => setDrop(!!dPan?.hidden));
        document.addEventListener("keydown", (e) => { if (e.key === "Escape" && dPan && !dPan.hidden) setDrop(false); });
      }`,
    );
    await write(
      "style.css",
      `:root { color-scheme: light dark; scrollbar-gutter: stable; color: #111; background: #fff; font: 16px/1.5 sans-serif; }
      * { box-sizing: border-box; }
      body { margin: 0; }
      header, main, footer { max-width: 960px; margin: 0 auto; padding: 16px; }
      header { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
      a, button, summary, input { min-height: 36px; min-width: 36px; padding: 6px 12px; display: inline-flex; align-items: center; gap: 6px; color: inherit; background: transparent; border: 1px solid #888; text-decoration: none; }
      :focus-visible { outline: 2px solid #900; outline-offset: 2px; }
      .brand svg { width: 24px; height: 24px; transition: transform 0.2s; }
      .brand:hover svg { transform: rotate(100deg); }
      .defs { position: absolute; width: 0; height: 0; }
      #mist { position: fixed; right: 12px; bottom: 12px; width: 48px; height: 48px; pointer-events: none; opacity: 0.2; }
      .card { overflow-wrap: anywhere; }
      .drop-wrap { position: relative; display: inline-block; }
      .drop-panel { position: absolute; left: 0; top: calc(100% + 6px); width: min(320px, 85vw); z-index: 60; background: #fff; color: #111; border: 1px solid #888; padding: 12px; }
      .drop-panel[hidden] { display: none; }
      .repeat-grid { display: grid; grid-template-columns: 1fr; gap: 16px; margin-top: 16px; }
      .repeat-card img { width: 100%; max-width: 300px; aspect-ratio: 3 / 2; height: auto; display: block; }
      .repeat-card svg { width: 20px; height: 20px; }
      .oklch-copy { color: oklch(0.21 0.034 264.665); background: oklch(0.985 0.002 247.839); padding: 6px 10px; }
      .marquee { display: flex; gap: 12px; animation: marq 20s linear infinite; }
      @keyframes marq { from { transform: translateX(0); } to { transform: translateX(-80px); } }
      .toast-fixed { position: fixed; right: 12px; bottom: 72px; z-index: 20; background: #fff; color: #111; border: 1px solid #888; padding: 8px 12px; }
      img { max-width: 100%; height: auto; display: block; }
      footer { display: flex; gap: 18px; flex-wrap: wrap; }
      footer a { min-height: 22px; min-width: 22px; padding: 0 4px; border: 0; }
      p a.prose-link { display: inline; min-height: 0; min-width: 0; padding: 0; border: 0; text-decoration: underline; }
      [dir="rtl"] .card { width: 1500px; }
      @media (prefers-color-scheme: dark) { :root { color: #f1f5f9; background: #0f172a; } .drop-panel, .toast-fixed { background: #1e293b; color: #f1f5f9; } }
      @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }`,
    );
    await write(
      "public/mark.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
    );
    await write(
      "site.tsx",
      `import { Defer, enhance, type Site } from ${BJ};
      import Counter from "./counter";
      const Home = enhance(import.meta, () => (
        <main class="card">
          <h1>Clean Twin Home</h1>
          <p class="oklch-copy">Zero false alarms across all browser states, including <a class="prose-link" href="/about/">inline sentence links</a>, OKLCH colors, always-running canvas and hidden SVG defs.</p>
          <div class="drop-wrap">
            <button type="button" id="open-drop" aria-expanded="false">Dropdown Search</button>
            <div id="drop-panel" class="drop-panel" hidden>
              <input type="search" aria-label="Filter items" placeholder="Filter..." />
              <div class="drop-meta">Showing 2 of 6 items</div>
              <a href="/about/">Item Alpha</a>
            </div>
          </div>
          <img src="/photo.png" width="300" height="200" alt="Sized photo" />
          <div class="repeat-grid">
            {[1, 2, 3, 4, 5, 6].map((n) => (
              <article key={n} class="repeat-card">
                <img src="/photo.png" width="300" height="200" alt={"Card " + n} />
                <div class="body">
                  <div class="meta">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" /></svg>
                    <span>Card {n}</span>
                  </div>
                </div>
              </article>
            ))}
          </div>
          <details>
            <summary>FAQ Accordion</summary>
            <p>Expanding an in-flow accordion pushes content straight down without collateral movement.</p>
          </details>
          <p>Content below accordion</p>
          <button type="button" id="open-clean-dlg" aria-haspopup="dialog">Search</button>
          <dialog id="clean-dlg">
            <p>Search dialog</p>
            <button type="button" id="close-clean-dlg">Close</button>
          </dialog>
          <form method="post" action="/api/contact">
            <label htmlFor="nm">Name</label>
            <input id="nm" name="name" required />
            <button type="submit">Submit</button>
          </form>
          <div class="marquee" aria-hidden="true"><span>Promo A</span><span>Promo B</span></div>
          <div class="toast-fixed">Welcome banner</div>
          <canvas id="mist" aria-hidden="true" width="48" height="48" />
        </main>
      ), "./clean.client.ts");

      export default {
        style: "style.css",
        navigation: true,
        meta: { icons: { icon: { url: "/mark.svg", type: "image/svg+xml" } } },
        layout: ({ children }) => (
          <>
            {/* Trap #3: 400-element hidden inline SVG before real page content */}
            <svg class="defs" aria-hidden="true" dangerouslySetInnerHTML={{ __html: ${JSON.stringify(SVG_400_PATHS)} }} />
            <header>
              <a class="brand" href="/">
                <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /></svg>
                CleanSite
              </a>
              <nav><a href="/about/">About</a></nav>
            </header>
            {children}
            <footer><a href="/">Home</a><a href="/about/">About</a><a href="/about/">Docs</a></footer>
          </>
        ),
        visitor: null, pages: [
          { path: "/", meta: { title: "Clean Home", description: "Clean twin home" }, render: () => (<><Home /><div class="card"><Counter /></div><Defer fallback={<div style={{ height: "40px" }}>Loading...</div>}>{async () => { await Bun.sleep(15); return <div style={{ height: "40px" }}>Ready</div>; }}</Defer></>) },
          { path: "/about/", meta: { title: "About", description: "Clean twin about" }, body: <main class="card"><h1>About</h1><p>Clean static page.</p><a href="/">Back</a></main> },
          { path: "/404", meta: { title: "Not Found" }, body: <main><h1>Not Found</h1><a href="/">Home</a></main> },
          { path: "/500", meta: { title: "Server Error" }, body: <main><h1>Server Error</h1><a href="/">Home</a></main> },
        ],
      } satisfies Site;`,
    );

    await publish(root, { json: true });
    const report = await auditSite(root, { browser: true });
    expect(report.issues).toEqual([]);
    expect(report.errors).toBe(0);
    expect(report.warnings).toBe(0);
    expect(report.browser!.pages["/"].unreached.some((u) => u.state === "rtl")).toBe(true);
    expect(await Bun.file(mutationsFile).exists()).toBe(false);

    // Determinism: 5 consecutive runs produce identical finding signatures
    const sigs: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await auditSiteBrowser(root, { pages: ["/"] });
      sigs.push(JSON.stringify(r.issues.map((x) => `${x.kind}|${x.page}|${x.width}|${x.state}|${x.element}`)));
    }
    expect([...new Set(sigs)]).toEqual([sigs[0]]);
  },
  90_000,
);

test.skipIf(!HAS_CHROME)(
  "dev MCP looks at a single page in the browser with run_check",
  async () => {
    await write(
      "site.tsx",
      `import type { Site } from ${BJ};
    export default {
      pages: [
        { path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Hello</h1><p style={{ color: "#ccc", background: "#fff" }}>Faint</p></main> },
      ],
    } satisfies Site;`,
    );
    const srv = dev(root, 0);
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const rpc = async (method: string, params: Record<string, unknown> = {}) => {
        const res = await fetch(`${base}/_bloodjet/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            host: `127.0.0.1:${srv.port}`,
            origin: base,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return res.json() as Promise<any>;
      };
      const check = async (page: string) => {
        const out = await rpc("tools/call", { name: "run_check", arguments: { browser: true, page } });
        return JSON.parse(out.result.content[0].text);
      };
      const project = () =>
        [...new Bun.Glob("**/*").scanSync({ cwd: root, dot: true })]
          .filter((file) => !/^(?:node_modules|\.bloodjet-cache)\//.test(file))
          .map((file) => `${file} ${statSync(join(root, file)).mtimeMs}`)
          .sort();
      await fetch(base);
      const before = project();
      const parsed = await check("/");
      expect(parsed.schema).toBe(1);
      expect(parsed.tool).toBe("bloodjet-check");
      expect(parsed.browser.pages["/"]).toBeDefined();
      expect(parsed.issues.some((i: any) => i.kind === "low-contrast")).toBe(true);
      // It tells agents that it only reads, so its screenshots go to the cache folder.
      expect(existsSync(join(root, parsed.browser.shotsDir))).toBe(true);
      expect(project()).toEqual(before);
      for (const other of ["--shots-dir", "//example.com/", "https://example.com/", "/../x", "/\\example.com"])
        expect(await check(other)).toMatchObject({ error: expect.stringContaining("is not a page of this site") });
    } finally {
      await srv.stop(true);
    }
  },
  45_000,
);

test.skipIf(!HAS_CHROME)(
  "works with no dist/ (auto-builds to temp dir) and collapses scrollbar-removal header jump into one scrollbar-gutter finding",
  async () => {
    await write(
      "modal.client.ts",
      `export default function mount() {
        const dlg = document.getElementById("s-dlg") as HTMLDialogElement | null;
        const btn = document.getElementById("s-open") as HTMLElement | null;
        btn?.addEventListener("click", () => { document.documentElement.style.overflow = "hidden"; dlg?.showModal(); });
        dlg?.addEventListener("close", () => { document.documentElement.style.overflow = ""; btn?.focus(); });
        document.getElementById("s-close")?.addEventListener("click", () => dlg?.close());
      }`,
    );
    await write(
      "style.css",
      `:root { color: #111; background: #fff; font: 16px/1.5 sans-serif; }
      body { margin: 0; min-height: 200vh; }
      .site-hdr { display: flex; justify-content: space-between; align-items: center; padding: 12px 24px; background: #f4f4f4; }
      nav { display: flex; gap: 16px; }
      a, button { min-height: 36px; padding: 6px 12px; color: inherit; background: transparent; border: 1px solid #888; }
      :focus-visible { outline: 2px solid #900; outline-offset: 2px; }`,
    );
    await write(
      "site.tsx",
      `import { enhance, type Site } from ${BJ};
      const Home = enhance(import.meta, () => (
        <>
          <header class="site-hdr">
            <a href="/">Brand</a>
            <nav>
              <a href="/">Docs</a>
              <a href="/">Blog</a>
              <button type="button" id="s-open" aria-haspopup="dialog">Search</button>
            </nav>
          </header>
          <main style={{ padding: "24px" }}>
            <h1>Tall Page</h1>
            <p>Scrollable page where opening Search hides the scrollbar.</p>
            <dialog id="s-dlg"><p>Search</p><button type="button" id="s-close">Close</button></dialog>
          </main>
        </>
      ), "./modal.client.ts");
      export default {
        style: "style.css",
        pages: [{ path: "/", meta: { title: "Home", description: "Home" }, body: <Home /> }],
      } satisfies Site;`,
    );

    // Notice: NO publish(root) / NO dist/ directory!
    const report = await auditSite(root, { browser: true });
    expect(await Bun.file(join(root, "dist/index.html")).exists()).toBe(false);
    const moves = report.issues.filter((i) => i.kind === "unexpected-movement");
    expect(moves.length).toBe(1);
    expect(moves[0].fix).toBe("Add `scrollbar-gutter: stable` to html.");
    expect(moves[0].detail).toContain("removes the scrollbar");
    expect(moves[0].detail).toContain("and ");
    expect(moves[0].sourceFile).not.toBe("index.html");
    expect(moves[0].line).toBeGreaterThan(1);
  },
  45_000,
);

test.skipIf(!HAS_CHROME)(
  "41-page shared-template pair: clean has 0 findings; bug catches all 7 real single-page bugs (incl. below-fold hover, dark-mode contrast label, single missing-image finding, 0px drop) and captures onServerRenderIssue",
  async () => {
    const buildPair = async (dir: string, bug: boolean) => {
      const w = (p: string, body: string | Uint8Array) => Bun.write(join(dir, p), body);
      await w("public/pic.png", makePng(640, 360));
      await w("public/og.png", makePng(1200, 630));
      await w("public/favicon.ico", makePng(32, 32));
      await w(
        "style.css",
        `*{box-sizing:border-box}html{scrollbar-gutter:stable;color-scheme:light dark}body{margin:0;font:16px/1.6 system-ui,sans-serif;background:#fff;color:#1b1b1b}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}a{color:#9cf}.card,dialog,[popover]{background:#222;color:#eee}}
        header{position:sticky;top:0;display:flex;flex-wrap:wrap;gap:8px 20px;padding:12px 16px;background:inherit;border-bottom:1px solid #8884;z-index:5}header a{padding:6px 2px}main{max-width:720px;margin:auto;padding:24px 16px}img{max-width:100%;height:auto}button{font:inherit;min-height:44px;padding:8px 16px}:focus-visible{outline:3px solid #07f;outline-offset:2px}
        .menu{position:relative}.menu ul{position:absolute;top:100%;right:0;width:200px;margin:0;padding:8px;list-style:none;border:1px solid #8886;background:#fff;color:#111;z-index:9}.menu ul a{display:block;padding:8px;color:#036}.menu summary{padding:8px;cursor:pointer}
        .cookie{position:fixed;inset:auto 0 0 0;padding:12px 16px;background:#222;color:#fff;display:flex;gap:12px;align-items:center;justify-content:center}.track{overflow-x:auto;display:flex;gap:12px}.track>div{flex:0 0 260px;height:120px;background:#8883;border-radius:8px}[popover]{border:1px solid #8886;padding:16px;border-radius:8px;max-width:300px}.spin{width:20px;height:20px;border:3px solid #8886;border-top-color:#07f;border-radius:50%;animation:s 1s linear infinite}@keyframes s{to{rotate:1turn}}@media(prefers-reduced-motion:reduce){.spin{animation:none}}.faq p{margin:0 0 16px}table{border-collapse:collapse}.scroll{overflow-x:auto}td,th{padding:8px;border:1px solid #8886;white-space:nowrap}
        .wide{width:900px}.low{color:#bbb}@media(prefers-color-scheme:dark){.low{color:#444}}.tiny a{display:block;font-size:9px;line-height:10px}.jump:hover{margin-top:40px}.nofocus:focus-visible{outline:none}`,
      );
      const planted = bug
        ? {
            5: '<div class="wide">too wide</div>',
            9: '<img src="/pic.png" alt="x"/>',
            13: '<p class="low">Hard to read text on this page</p>',
            17: '<p><button class="jump">Hover me</button></p><p>below</p>',
            21: '<p><a class="nofocus" href="/">No focus ring here</a></p>',
            25: '<img src="/missing.png" alt="x" width="100" height="100"/>',
            29: '<div class="tiny"><a href="/a1/">one</a><a href="/a2/">two</a><a href="/a3/">three</a></div>',
            33: '<div class="spin" style="animation:s 1s linear infinite!important"></div>',
          }
        : {};
      await w(
        "site.tsx",
        `import { useState } from "preact/hooks";
        import type { Site } from ${BJ};
        const L = ({ children }: any) => (
          <>
            <header>
              <a href="/">Home</a>
              <a href="/a1/">Articles</a>
              <details class="menu"><summary>More</summary><ul><li><a href="/a2/">Second</a></li><li><a href="/a3/">Third</a></li></ul></details>
            </header>
            {children}
            <footer style={{ padding: "24px 16px 120px" }}><a href="/">Back to start</a></footer>
            <div class="cookie">We use cookies <button type="button">OK</button></div>
          </>
        );
        const W = "Rivers carry sand and silt down from the hills and drop it where the water slows.".split(" ");
        const words = (i: number, n: number) => Array.from({ length: n }, (_, k) => W[(k * 7 + i * 3) % W.length]).join(" ");
        const extra: Record<number, string> = ${JSON.stringify(planted)};
        function BadServerHook() { const [v] = useState(1); return <p>Hook {v}</p>; }
        export default {
          origin: "https://x.test",
          style: "./style.css",
          meta: { title: "Field notes", description: "Notes about rivers and sand from the field.", openGraph: { images: ["/og.png"] } },
          visitor: null, pages: [
            { path: "/", meta: { title: "Field notes home", description: "The start page of the field notes about rivers." }, body: <L><main><h1>Field notes</h1><p>{words(1, 60)}</p><ul>{Array.from({ length: 40 }, (_, i) => <li><a href={"/a" + i + "/"}>Article number {i}</a></li>)}</ul></main></L> },
            ...Array.from({ length: 40 }, (_, i) => ({
              path: "/a" + i + "/",
              meta: { title: "Article " + i + " on rivers", description: "Article " + i + ": how sand and silt move along rivers." },
              body: (
                <L>
                  <main>
                    <h1>Article {i} {i % 4 ? "" : "with a considerably longer headline that wraps"}</h1>
                    <p>{words(i, 50 + i * 3)}</p>
                    <img src="/pic.png" alt="River" width="640" height="360" />
                    <div dangerouslySetInnerHTML={{ __html: extra[i] ?? "" }} />
                    <details class="faq"><summary>Why does it slow down?</summary><p>{words(i + 5, 40)}</p></details>
                    <button type="button" popovertarget={"tip" + i}>What is silt?</button>
                    <div popover="auto" id={"tip" + i}>Fine particles.</div>
                    {i % 3 ? null : <div class="track" tabIndex={0} role="region" aria-label="Photos"><div /><div /><div /><div /></div>}
                    {i % 5 ? null : <div class="scroll" tabIndex={0} role="region" aria-label="Table"><table><tr><th>River</th><th>Load</th><th>Measured</th><th>Country</th></tr><tr><td>Long river</td><td>120000</td><td>Spring</td><td>Somewhere</td></tr></table></div>}
                    {i % 7 ? null : <div class="spin" role="img" aria-label="Busy" />}
                    <p>{words(i, 80)}</p>
                  </main>
                </L>
              ),
            })),
            ${bug ? '{ path: "/live-hook/", meta: { title: "Live Hook", description: "Live hook test" }, render: () => <L><main><h1>Live Hook</h1><BadServerHook /></main></L> },' : ""}
          ],
        } satisfies Site;`,
      );
    };

    const cleanDir = join(root, "clean41");
    const bugDir = join(root, "bug41");
    await buildPair(cleanDir, false);
    await buildPair(bugDir, true);

    const cleanRep = await auditSite(cleanDir, { browser: true });
    expect(cleanRep.issues).toEqual([]);
    expect(cleanRep.errors).toBe(0);
    expect(cleanRep.warnings).toBe(0);

    const bugRep = await auditSite(bugDir, { browser: true });
    // All 7 real single-page bugs caught (/a9/ is auto-sized by Bloodjet so not a bug)
    expect(bugRep.issues.some((i) => i.page === "/a5/" && i.kind === "horizontal-overflow")).toBe(true);
    const lc13 = bugRep.issues.filter((i) => i.page === "/a13/" && i.kind === "low-contrast");
    expect(lc13.some((i) => !i.detail.includes("in dark mode"))).toBe(true);
    expect(lc13.some((i) => i.detail.includes("in dark mode"))).toBe(true);
    expect(
      bugRep.issues.some(
        (i) => i.page === "/a17/" && i.kind === "unexpected-movement" && i.state?.startsWith("hover:"),
      ),
    ).toBe(true);
    expect(bugRep.issues.some((i) => i.page === "/a21/" && i.kind === "focus-invisible")).toBe(true);
    // /a25/ missing image = ONE finding total (no failed-request, no missing-asset, no 0px move, no 404 collapse shift)
    const a25 = bugRep.issues.filter((i) => i.page === "/a25/");
    expect(a25.length).toBe(1);
    expect(a25[0].kind).toBe("broken-image");
    expect(bugRep.issues.some((i) => i.page === "/a29/" && i.kind === "small-tap-target")).toBe(true);
    expect(bugRep.issues.some((i) => i.page === "/a33/" && i.kind === "reduced-motion-ignored")).toBe(true);
    // No "moves ... 0 px" findings anywhere
    expect(bugRep.issues.some((i) => i.detail.includes(" 0 px"))).toBe(false);
    // onServerRenderIssue live server-hook captured
    expect(bugRep.issues.some((i) => i.page === "/live-hook/" && i.kind === "server-hook")).toBe(true);
  },
  90_000,
);

test.skipIf(!HAS_CHROME)(
  "constant JS animation is not blamed on hover/Tab while a real hover jump on the same page is still caught, /favicon.ico is reported once, and HTTP 500 surfaces real server error + location",
  async () => {
    await write(
      "anim.client.ts",
      `export default function mount() {
        const orb = document.getElementById("orb");
        if (!orb) return;
        let t = 0;
        // Start moving continuously via JS transform (and periodically jump every ~90ms like a live diagram)
        const tick = () => {
          t += 0.18;
          orb.style.transform = "translate(" + (Math.sin(t) * 28).toFixed(1) + "px, " + (Math.cos(t) * 14).toFixed(1) + "px)";
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }`,
    );
    await write(
      "boom.ts",
      `export function loadUpstream(): string {
        throw new Error("ECONNREFUSED: Unable to connect to upstream API");
      }`,
    );
    await write(
      "style.css",
      `:root { color: #111; background: #fff; font: 16px/1.5 sans-serif; }
      body { margin: 0; }
      header, main { max-width: 720px; margin: 0 auto; padding: 16px; }
      header { display: flex; gap: 16px; }
      a, button { min-height: 40px; padding: 8px 14px; display: inline-flex; align-items: center; color: inherit; background: transparent; border: 1px solid #888; text-decoration: none; }
      :focus-visible { outline: 2px solid #900; outline-offset: 2px; }
      .stage { position: relative; height: 120px; overflow: hidden; }
      #orb { width: 40px; height: 40px; background: #07f; border-radius: 8px; }
      .real-jump:hover { margin-top: 36px; }`,
    );
    await write(
      "site.tsx",
      `import { enhance, type Site } from ${BJ};
      import { loadUpstream } from "./boom";
      const AnimClean = enhance(import.meta, () => (
        <main>
          <h1>Animated Clean Page</h1>
          <div class="stage"><div id="orb" /></div>
          <p>Constant JS animation must not trigger hover or Tab movement errors.</p>
          <button type="button">Steady Button</button>
        </main>
      ), "./anim.client.ts");
      const AnimWithHoverBug = enhance(import.meta, () => (
        <main>
          <h1>Animated Page With Real Hover Bug</h1>
          <div class="stage"><div id="orb" /></div>
          <p><button type="button" class="real-jump">Hover Jump</button></p>
          <p>Sibling pushed by real hover jump</p>
        </main>
      ), "./anim.client.ts");

      export default {
        style: "style.css",
        layout: ({ children }) => (
          <>
            <header><a href="/">Home</a><a href="/with-bug/">Bug</a><a href="/boom/">Boom</a></header>
            {children}
          </>
        ),
        visitor: null, pages: [
          { path: "/", meta: { title: "Anim Clean", description: "Clean animated page" }, body: <AnimClean /> },
          { path: "/with-bug/", meta: { title: "Anim Bug", description: "Animated page with hover jump" }, body: <AnimWithHoverBug /> },
          { path: "/boom/", meta: { title: "Boom", description: "Server 500" }, render: () => <main><h1>{loadUpstream()}</h1></main> },
        ],
      } satisfies Site;`,
    );

    const report = await auditSite(root, { browser: true });
    // 1. Clean animated page "/" has ZERO unexpected-movement findings (JS animation never blamed on hover/Tab)
    expect(report.issues.filter((i) => i.page === "/" && i.kind === "unexpected-movement")).toEqual([]);
    // 2. Same page "/with-bug/" with constant JS animation + real hover jump STILL catches the real hover jump and ignores #orb
    const bugMoves = report.issues.filter((i) => i.page === "/with-bug/" && i.kind === "unexpected-movement");
    expect(bugMoves.length).toBe(1);
    expect(bugMoves[0].state).toContain("hover:");
    expect(bugMoves[0].element).toContain("real-jump");
    expect(bugMoves[0].detail).not.toContain("#orb");
    // 3. Missing /favicon.ico reported at most once site-wide with page "/" and no "(N pages)"
    const favs = report.issues.filter((i) => i.kind === "failed-request" && i.element === "/favicon.ico");
    expect(favs.length).toBeLessThanOrEqual(1);
    if (favs.length === 1) {
      expect(favs[0].page).toBe("/");
      expect(favs[0].detail).toContain("Missing /favicon.ico");
      expect(favs[0].detail).not.toContain("pages)");
    }
    // 4. HTTP 500 on "/boom/" surfaces real ECONNREFUSED error + boom.ts location + actionable fix
    const boom = report.issues.find((i) => i.kind === "failed-request" && i.element === "/boom/");
    expect(boom).toBeDefined();
    expect(boom!.detail).toContain("ECONNREFUSED");
    expect(boom!.sourceFile).toBe("boom.ts");
    expect(boom!.line).toBeGreaterThanOrEqual(1);
    expect(boom!.fix).toContain("upstream");
  },
  45_000,
);

test.skipIf(!HAS_CHROME)(
  "browser check: the text of a banner that always moves is not blamed on loading, while a part that loading pushes down is",
  async () => {
    // The check waits for fonts. The slow one here gives the banner time for its step, and nothing moves while it looks.
    await write("api/font.ts", "export async function GET() { await Bun.sleep(1500); return new Response(); }");
    await write(
      "late.client.ts",
      `export default function mount(root: HTMLElement) {
        const font = new FontFace("Late", "url(/api/font)");
        document.fonts.add(font);
        font.load().catch(() => {});
        if (root.id === "pushed") setTimeout(() => root.querySelector("i")?.removeAttribute("hidden"), 600);
      }`,
    );
    await write(
      "style.css",
      `body { margin: 0; font: 16px/1.5 sans-serif; }
      main { animation: glow 4s linear infinite; }
      i { display: block; height: 120px; }
      i[hidden] { display: none; }
      .banner { display: flex; gap: 12px; animation: step 10s linear infinite; }
      @keyframes glow { to { background: #eef; } }
      @keyframes step { 0%, 10% { transform: none; } 12%, 100% { transform: translateX(-80px); } }`,
    );
    await write(
      "site.tsx",
      `import { enhance, type Site } from ${BJ};
      const Page = enhance(import.meta, ({ id }: { id: string }) => (
        <main id={id}><h1>News</h1><i hidden /><p>First text</p>
          <div class="banner"><span>Offer A</span><b>Offer B</b></div></main>
      ), "./late.client.ts");
      export default {
        style: "style.css",
        pages: ["/", "/pushed/"].map((path) => ({
          path, meta: { title: path, description: path }, body: <Page id={path === "/" ? "still" : "pushed"} />,
        })),
      } satisfies Site;`,
    );
    await publish(root, { json: true });
    const { issues } = await auditSiteBrowser(root);
    const moved = issues.filter(({ kind }) => kind === "unexpected-movement" || kind === "text-overlap");
    expect(moved.filter(({ page }) => page === "/")).toEqual([]);
    expect(moved.map(({ page, element }) => [page, element])).toContainEqual([
      "/pushed/",
      expect.stringMatching(/>p$/),
    ]);
  },
  45_000,
);

test.skipIf(!HAS_CHROME)(
  "browser check: focusing an element that moves only itself (no sibling shift) is clean, while shifting a sibling fails",
  async () => {
    await write(
      "style.css",
      `
    body { margin: 0; padding-top: 48px; font: 16px/1.5 system-ui; }
    header { padding: 16px; background: #eee; }
    .reveal { position: fixed; left: -9999px; top: 4px; padding: 6px 12px; background: #111; color: #fff; }
    .reveal:focus-visible { left: 8px; outline: 2px solid #06f; }
  `,
    );
    await write(
      "site.tsx",
      `import type { Site } from ${BJ};
    export default {
      style: "style.css",
      meta: { title: "Clean Focus", description: "Clean focus reveal" },
      pages: [{
        path: "/",
        meta: { title: "Home", description: "Home" },
        body: (
          <div>
            <a class="reveal" href="#main">Jump to content</a>
            <header><nav><a href="/">Home</a></nav></header>
            <main id="main"><h1>Clean Focus</h1><p>No sibling shifts when Tab reveals the jump link.</p></main>
          </div>
        ),
      }],
    } satisfies Site;`,
    );
    await publish(root);
    const cleanReport = await auditSite(root, { browser: true });
    expect(cleanReport.issues.filter((i) => i.kind === "unexpected-movement")).toHaveLength(0);

    await write(
      "style.css",
      `
    body { margin: 0; font: 16px/1.5 system-ui; }
    .bad-btn { padding: 6px 12px; border: 1px solid #222; }
    .bad-btn:focus-visible { padding: 24px 12px; outline: 2px solid #06f; }
  `,
    );
    await write(
      "site.tsx",
      `import type { Site } from ${BJ};
    export default {
      style: "style.css",
      meta: { title: "Bad Focus", description: "Shifting focus" },
      pages: [{
        path: "/",
        meta: { title: "Home", description: "Home" },
        body: (
          <main>
            <h1>Bad Focus</h1>
            <button type="button" class="bad-btn">First</button>
            <p>This sibling paragraph gets pushed down on Tab focus.</p>
          </main>
        ),
      }],
    } satisfies Site;`,
    );
    await publish(root);
    const shiftReport = await auditSite(root, { browser: true });
    expect(shiftReport.issues.some((i) => i.kind === "unexpected-movement")).toBe(true);
  },
  45_000,
);

test.skipIf(!HAS_CHROME)(
  "a site without an icon gets a warning, and any missing file that a page asks for is an error",
  async () => {
    const check = async (icons: string, script = "") => {
      const page = `{ path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Home</h1>${script}</main> }`;
      await write("site.tsx", `export default { meta: { icons: ${icons} }, pages: [${page}] };`);
      await publish(root, { json: true });
      const { issues } = await auditSite(root, { browser: true });
      return issues.map(({ severity, detail }) => `${severity}: ${detail}`);
    };
    expect(await check("undefined")).toEqual(["warning: Missing /favicon.ico (HTTP 404)"]);
    expect(await check('{ icon: "/favicon.ico" }')).toContainEqual(expect.stringMatching(/^error: .*favicon\.ico/));
    const script = `<script dangerouslySetInnerHTML={{ __html: 'fetch("/list.json")' }} />`;
    expect(await check("undefined", script)).toContainEqual(expect.stringMatching(/^error: .*list\.json/));
  },
  45_000,
);

test.skipIf(!HAS_CHROME)(
  "browser check: colors that fade back from dark mode are no animation that ignores reduced motion",
  async () => {
    await write(
      "style.css",
      `:root { color-scheme: light dark; }
    a { color: light-dark(#024, #def); }
    @media (prefers-reduced-motion: no-preference) { a { transition: color 5s; } i { animation: turn 9s infinite; } }
    .always { animation: turn 9s infinite !important; }
    @keyframes turn { to { transform: rotate(1turn); } }`,
    );
    // Somebody who reads a style all the time makes the browser start each change at once, not with the next frame.
    const script = `const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { getComputedStyle(document.links[0]).color; port2.postMessage(0); }; port2.postMessage(0);`;
    const ignored = async (className: string) => {
      const body = `<main><h1>Colors</h1><a href="/">Home</a><i class="${className}">x</i><script dangerouslySetInnerHTML={{ __html: ${JSON.stringify(script)} }} /></main>`;
      await write(
        "site.tsx",
        `export default { style: "style.css", pages: [{ path: "/", meta: { title: "Colors", description: "Two sets" }, body: ${body} }] };`,
      );
      await publish(root);
      const { issues } = await auditSite(root, { browser: true });
      return issues.filter(({ kind }) => kind === "reduced-motion-ignored").map(({ detail }) => detail);
    };
    expect(await ignored("")).toEqual([]);
    expect(await ignored("always")).toEqual(["1 animation(s) run under reduced motion"]);
  },
  45_000,
);

test.skipIf(!HAS_CHROME)(
  "browser check: GET search form navigating on submit never crashes diffFromMark on null markedSnapshot",
  async () => {
    await write("public/favicon.ico", new Uint8Array([0, 0, 1, 0]));
    await write(
      "site.tsx",
      `import type { Site } from ${BJ};
      export default {
        meta: { title: "Shop", description: "Catalog search" },
        visitor: null, pages: [{
          path: "/",
          meta: { title: "Catalog", description: "Shop catalog" },
          render: ({ searchParams }) => (
            <main>
              <h1>Catalog</h1>
              <form method="get" action="/" role="search">
                <label for="q">Search</label>
                <input id="q" name="q" type="search" value={String(searchParams.q ?? "")} />
                <button type="submit">Find</button>
              </form>
              <p>Query: {String(searchParams.q ?? "all")}</p>
            </main>
          ),
        }],
      } satisfies Site;`,
    );
    await publish(root);
    const report = await auditSite(root, { browser: true });
    expect(report.errors).toBe(0);
  },
  45_000,
);

test.skipIf(!HAS_CHROME)(
  "what a page shows from elsewhere never reaches another program on this computer",
  async () => {
    const asked: string[] = [];
    await using other = Bun.serve({
      port: 0,
      fetch(request) {
        asked.push(new URL(request.url).pathname);
        return new Response("Not for a page");
      },
    });
    const [port, elsewhere] = [other.port, "https://cdn.invalid/own.png"];
    await write(
      "site.tsx",
      `const meta = { title: "Comments", description: "What others wrote" };
    export default { pages: [{ path: "/", meta, body: <main>
      <h1>Comments</h1>
      <img src="http://127.0.0.1:${port}/image" alt="One" width="40" height="40" />
      <img src="http://localhost:${port}/other-name" alt="Two" width="40" height="40" />
      <img src="${elsewhere}" alt="Three" width="40" height="40" />
      <iframe src="http://127.0.0.1:${port}/frame" title="Four" width="40" height="40" />
      <img src="/missing.png" alt="Five" width="40" height="40" />
    </main> }] };`,
    );
    const report = await auditSiteBrowser(root);
    expect(report.browser!.pages["/"]!.visited.length).toBeGreaterThan(1);
    expect(asked).toEqual([]);
    // The check never loaded the others, so it can't say that they are broken.
    const broken = report.issues.filter(({ kind }) => kind === "broken-image");
    expect(broken.map(({ detail }) => detail)).toEqual(['Image "/missing.png" failed to load']);
  },
);

test.skipIf(!HAS_CHROME)(
  "browser check says which forms and links of a page it left out",
  async () => {
    await write(
      "site.tsx",
      `const meta = { title: "Forms", description: "More than one look can take" };
    const Send = ({ id }) => <form id={id} method="post" action="/"><button style={{ width: 60, height: 60 }}>{id}</button></form>;
    const page = (path, forms) => ({ path, meta, body: <>
      <main><h1>Forms</h1>{Array.from({ length: forms }, (_, i) => <Send id={"f" + i} />)}</main>
      <nav><a href="/">Home</a> <a href="/b/">B</a> <a href="/b/#top">Top of B</a> <a href="/b/">Again B</a> <a href="/c/">C</a></nav>
    </> });
    export default { pages: [page("/", 8), page("/b/", 2), page("/c/", 6)] };`,
    );
    const { browser } = await auditSiteBrowser(root, { pages: ["/", "/b/"] });
    const leftOut = (path: string) =>
      browser!.pages[path]!.unreached.filter(({ state }) => state === "form" || state === "navigation");
    expect(leftOut("/")).toEqual([
      { state: "form", reason: "2 form(s) beyond cap" },
      { state: "navigation", reason: "1 other internal link(s) not followed" },
    ]);
    expect(leftOut("/b/")).toEqual([{ state: "navigation", reason: "links are followed on the first page only" }]);
  },
  45_000,
);
