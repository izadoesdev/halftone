import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { compile, publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import { createI18n } from "../src/batteries/i18n";
import { resolveMetadata } from "../src/seo/head";
import { start } from "../src/server/serve";
import { launchChrome } from "./_chrome";
import { CHROMIUM_BIN, rmSafe, skipIfNoChromium } from "./_platform";

const root = resolve("test", `.content-meta-${Bun.randomUUIDv7()}`);
const srcPath = (p: string) => resolve(p).replaceAll("\\", "/");
let heroPng: Buffer;

function metaContent(html: string, attr: "name" | "property", key: string) {
  const m = html.match(new RegExp(`<meta\\s+${attr}="${key}"\\s+content="([^"]*)"`, "i"));
  return m?.[1];
}

async function openCdp(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = (e) => rej(e);
  });
  let seq = 0;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    const slot = msg.id ? pending.get(msg.id) : undefined;
    if (!slot) return;
    pending.delete(msg.id);
    if (msg.error) slot.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
    else slot.res(msg.result);
  });
  const send = (method: string, params?: Record<string, unknown>) =>
    new Promise<any>((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async <T = any>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result?.value as T;
  };
  const waitFor = async (expression: string, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await evalJs<boolean>(`Boolean(${expression})`)) return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/navigated|Execution context was destroyed|Cannot find context/i.test(msg)) throw err;
      }
      await Bun.sleep(40);
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  };
  return { ws, send, evalJs, waitFor };
}

beforeAll(async () => {
  mkdirSync(root, { recursive: true });
  heroPng = await sharp({
    create: { width: 1200, height: 630, channels: 3, background: { r: 34, g: 82, b: 140 } },
  })
    .png()
    .toBuffer();
});

afterAll(async () => {
  await rmSafe(root);
});

describe("public middleware preserves /llms.txt and /llms-full.txt while private middleware hides protected pages", () => {
  test("i18n.middleware() alone and in composeMiddleware() emits full /llms.txt and /llms-full.txt with descriptions", async () => {
    for (const [name, mwExpr] of [
      ["alone", "i18n.middleware()"],
      ["composed", `composeMiddleware(i18n.middleware())`],
    ] as const) {
      const dir = join(root, `llms-${name}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from "${srcPath("src/index.tsx")}";
import { createI18n } from "${srcPath("src/batteries/i18n.ts")}";
import { composeMiddleware } from "${srcPath("src/server/public-server.ts")}";

const i18n = createI18n({ locales: ["en", "ar"] as const, defaultLocale: "en" });

export default {
  origin: "https://kestrel.example",
  meta: { title: "Kestrel", description: "Fast bilingual notes." },
  middleware: ${mwExpr},
  pages: [
    { path: "/", meta: i18n.meta("en", "/", { title: "Home", description: "English landing page." }), body: <main><h1>Kestrel EN</h1><p>Welcome home.</p></main> },
    { path: "/pricing/", meta: i18n.meta("en", "/pricing/", { title: "Pricing", description: "Simple plans." }), body: <main><h1>Pricing</h1><p>Free and Pro.</p></main> },
    { path: "/ar/", meta: i18n.meta("ar", "/", { title: "الرئيسية", description: "الصفحة العربية." }), body: <main><h1>كستريل</h1><p>مرحبا بكم.</p></main> },
  ],
} satisfies Site;
`,
      );

      const files = await compile(dir);
      const llms = await files.get("/llms.txt")?.text();
      const llmsFull = await files.get("/llms-full.txt")?.text();
      expect(llms).toBeDefined();
      expect(llmsFull).toBeDefined();
      expect(llms).toContain("Fast bilingual notes.");
      expect(llms).toContain("English landing page.");
      expect(llms).toContain("Simple plans.");
      expect(llms).toContain("الصفحة العربية.");
      expect(llms).toContain("https://kestrel.example/index.md");
      expect(llms).toContain("https://kestrel.example/pricing.md");
      expect(llms).toContain("https://kestrel.example/ar.md");
      expect(llmsFull).toContain("Kestrel EN");
      expect(llmsFull).toContain("كستريل");
    }
  });

  test("neighbouring case: private auth middleware still excludes protected pages and suppresses /llms-full.txt", async () => {
    const dir = join(root, "llms-private");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from "${srcPath("src/index.tsx")}";

export default {
  origin: "https://vault.example",
  meta: { title: "Vault", description: "Secret site summary." },
  middleware: {
    match: ["/members"],
    handle: async (req, _ctx, next) => (req.headers.get("cookie") ? next() : new Response("Denied", { status: 401 })),
  },
  pages: [
    { path: "/", meta: { title: "Public", description: "Public overview." }, body: <main><h1>Public</h1></main> },
    { path: "/members/secret/", meta: { title: "Secret", description: "Top secret roadmap." }, body: <main><h1>Secret</h1></main> },
  ],
} satisfies Site;
`,
    );

    const files = await compile(dir);
    const llms = await files.get("/llms.txt")?.text();
    expect(llms).toBeDefined();
    expect(llms).toContain("https://vault.example/index.md");
    expect(llms).not.toContain("/members/secret/");
    expect(llms).not.toContain("Top secret roadmap.");
    expect(llms).not.toContain("Secret site summary.");
    expect(files.has("/llms-full.txt")).toBe(false);
  });
});

describe("CDN-safe, prefetch-safe, no-JS language choice persistence without search-engine hijack or loops", () => {
  test("explicit switcher remembers locales via 307, direct visits stay CDN-cacheable, and prefetch headers never set cookies", async () => {
    const dir = join(root, "i18n-switch");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "hero.png"), heroPng);
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from "${srcPath("src/index.tsx")}";
import { createI18n } from "${srcPath("src/batteries/i18n.ts")}";
import hero from "./hero.png";

const i18n = createI18n({ locales: ["en", "ar"] as const, defaultLocale: "en" });

export default {
  origin: "https://kestrel.example",
  meta: { title: "Kestrel", description: "Bilingual app." },
  middleware: i18n.middleware(),
  pages: [
    {
      path: "/",
      meta: i18n.meta("en", "/", { title: "Home", description: "EN Home" }),
      body: (
        <main>
          <h1>Home</h1>
          <img src={hero} alt="Hero" width="1200" height="630" />
          <a href={i18n.href("ar", "/", { switch: true })}>العربية</a>
          <a href="/pricing/">Pricing</a>
        </main>
      ),
    },
    {
      path: "/pricing/",
      meta: i18n.meta("en", "/pricing/", { title: "Pricing", description: "EN Pricing" }),
      body: <main><h1>Pricing</h1><a href={i18n.href("ar", "/pricing/?plan=pro#faq", { switch: true })}>AR</a></main>,
    },
    {
      path: "/ar/",
      meta: i18n.meta("ar", "/", { title: "الرئيسية", description: "AR Home" }),
      body: <main><h1>الرئيسية</h1><a href={i18n.href("en", "/", { switch: true })}>English</a></main>,
    },
    {
      path: "/ar/pricing/",
      meta: i18n.meta("ar", "/pricing/", { title: "الأسعار", description: "AR Pricing" }),
      body: <main><h1>الأسعار</h1><a href={i18n.href("en", "/pricing/", { switch: true })}>EN</a></main>,
    },
  ],
} satisfies Site;
`,
    );

    await publish(dir, { fast: true });
    const homeHtml = await Bun.file(join(dir, "dist/index.html")).text();
    const pricingHtml = await Bun.file(join(dir, "dist/pricing/index.html")).text();
    const arHomeHtml = await Bun.file(join(dir, "dist/ar/index.html")).text();
    expect(homeHtml).toContain('href="/ar/?bj_locale=ar"');
    expect(pricingHtml).toContain('href="/ar/pricing/?plan=pro&amp;bj_locale=ar#faq"');
    expect(arHomeHtml).toContain('href="/en/"');
    // Speculation rules exclude ?bj_locale= switch links
    const spec = JSON.parse(homeHtml.match(/<script type="speculationrules">([^<]+)<\/script>/)![1]!);
    expect(JSON.stringify(spec.prefetch[0].where.and)).toContain("bj_locale=");

    using srv = await start(dir, 0);
    const go = (path: string, headers?: Record<string, string>) =>
      fetch(srv.url.origin + path, { redirect: "manual", headers });

    // 0. Prefetch / prerender headers MUST NEVER set cookies on any switch or auto-detect route
    for (const hdrs of [
      { "Sec-Purpose": "prefetch" },
      { "Sec-Purpose": "prefetch;prerender" },
      { Purpose: "prefetch" },
      { "X-Bloodjet-Prefetch": "1" },
      { "X-Moz": "prefetch" },
    ] as Record<string, string>[]) {
      for (const p of ["/ar/?bj_locale=ar", "/ar/pricing/?plan=pro&bj_locale=ar", "/en/", "/en/pricing/"]) {
        const pr = await go(p, { ...hdrs, "Accept-Language": "en-US" });
        expect([204, 425]).toContain(pr.status);
        expect(pr.headers.get("set-cookie")).toBeNull();
        expect(pr.headers.get("cache-control")).toContain("no-store");
      }
      const rootPr = await go("/", { ...hdrs, "Accept-Language": "ar-SA" });
      expect(rootPr.headers.get("set-cookie")).toBeNull();
    }

    // 1. Real click switcher EN -> AR sets bj_locale=ar on a private 307 bounce, then /ar/ is CDN-cacheable 200 with NO Set-Cookie
    const swAr = await go("/ar/pricing/?plan=pro&bj_locale=ar", { "Accept-Language": "en-US" });
    expect(swAr.status).toBe(307);
    expect(swAr.headers.get("location")).toBe("/ar/pricing/?plan=pro");
    expect(swAr.headers.get("set-cookie")).toContain("bj_locale=ar");
    expect(swAr.headers.get("cache-control")).toBe("private, no-store");

    const cdnArPage = await go("/ar/pricing/?plan=pro", { "Accept-Language": "en-US" });
    expect(cdnArPage.status).toBe(200);
    expect(cdnArPage.headers.get("set-cookie")).toBeNull();
    expect(cdnArPage.headers.get("cache-control")).toBe("no-cache");
    expect(cdnArPage.headers.get("etag")).toBeTruthy();
    expect(await cdnArPage.text()).toContain('<html lang="ar"');

    const arPage = await go("/ar/pricing/?plan=pro", { Cookie: "bj_locale=ar", "Accept-Language": "en-US" });
    expect(arPage.status).toBe(200);
    expect(arPage.headers.get("set-cookie")).toBeNull();
    expect(arPage.headers.get("cache-control")).toBe("no-cache");

    // 2. Returning to / remembers Arabic even with Accept-Language: en-US
    const rootRemembered = await go("/", { Cookie: "bj_locale=ar", "Accept-Language": "en-US" });
    expect(rootRemembered.status).toBe(307);
    expect(rootRemembered.headers.get("location")).toBe("/ar/");

    // 3. Neighbouring case: direct search-engine arrival at /ar/ does NOT overwrite existing bj_locale=en, and anonymous /ar/ stays CDN-cacheable
    const cdnArHome = await go("/ar/", { "Accept-Language": "en-US" });
    expect(cdnArHome.status).toBe(200);
    expect(cdnArHome.headers.get("set-cookie")).toBeNull();
    expect(cdnArHome.headers.get("cache-control")).toBe("no-cache");
    expect(cdnArHome.headers.get("etag")).toBeTruthy();

    const googleArrival = await go("/ar/", { Cookie: "bj_locale=en", "Accept-Language": "en-US" });
    expect(googleArrival.status).toBe(200);
    expect(googleArrival.headers.get("set-cookie")).toBeNull();

    const rootStillEn = await go("/", { Cookie: "bj_locale=en", "Accept-Language": "ar-SA" });
    expect(rootStillEn.status).toBe(200);
    expect(await rootStillEn.text()).toContain('<html lang="en"');

    // 4. Switching back to default locale via /en/ OR /?bj_locale=en both work
    const swEn = await go("/?bj_locale=en", { Cookie: "bj_locale=ar", "Accept-Language": "ar-SA" });
    expect(swEn.status).toBe(307);
    expect(swEn.headers.get("location")).toBe("/");
    expect(swEn.headers.get("set-cookie")).toContain("bj_locale=en");
    expect(swEn.headers.get("cache-control")).toBe("private, no-store");

    // 5. Invalid switch query parameter is ignored safely
    const badParam = await go("/ar/?bj_locale=//evil.com", { "Accept-Language": "en-US" });
    expect(badParam.status).toBe(200);
    expect(badParam.headers.get("set-cookie")).toBeNull();
  });

  test("href({ switch: true }) handles query/hash, prefix:always, cookie:false, domains, and never loops without cookies", async () => {
    const asNeeded = createI18n({ locales: ["en", "ar"] as const, defaultLocale: "en", prefix: "as-needed" });
    expect(asNeeded.href("en", "/pricing/", { switch: true })).toBe("/en/pricing/");
    expect(asNeeded.href("ar", "/pricing/", { switch: true })).toBe("/ar/pricing/?bj_locale=ar");
    expect(asNeeded.href("ar", "/pricing/?plan=pro#faq", { switch: true })).toBe(
      "/ar/pricing/?plan=pro&bj_locale=ar#faq",
    );
    expect(asNeeded.href("ar", "/pricing/")).toBe("/ar/pricing/");

    const always = createI18n({ locales: ["en", "ar"] as const, defaultLocale: "en", prefix: "always" });
    expect(always.href("en", "/about/", { switch: true })).toBe("/en/about/?bj_locale=en");
    expect(always.href("ar", "/about/", { switch: true })).toBe("/ar/about/?bj_locale=ar");

    const noCookie = createI18n({ locales: ["en", "ar"] as const, defaultLocale: "en", cookie: false });
    expect(noCookie.href("ar", "/about/", { switch: true })).toBe("/ar/about/");
    expect(noCookie.href("en", "/about/", { switch: true })).toBe("/about/");

    const dom = createI18n({
      locales: ["en", "ar"] as const,
      defaultLocale: "en",
      domains: { en: "https://en.example.test", ar: "https://ar.example.test" },
    });
    expect(dom.href("ar", "/pricing/", { switch: true })).toBe("https://ar.example.test/pricing/?bj_locale=ar");
    expect(dom.resolve(new Request("https://ar.example.test/pricing/?bj_locale=ar"))).toMatchObject({
      locale: "ar",
      redirect: "/pricing/",
      status: 307,
      setCookie: true,
    });
    const forged = dom.resolve(new Request("https://en.example.test/pricing/?bj_locale=ar"));
    expect(forged.redirect).toBeUndefined();
    expect(forged.setCookie).toBeUndefined();

    for (const inst of [asNeeded, always]) {
      const { handle: mw } = inst.middleware();
      for (const startUrl of [
        inst.href("ar", "/", { switch: true }),
        inst.href("en", "/", { switch: true }),
        inst.href("ar", "/pricing/", { switch: true }),
        inst.href("en", "/pricing/", { switch: true }),
      ]) {
        let cur = startUrl;
        let hops = 0;
        for (; hops < 5; hops++) {
          const res = (await mw(
            new Request("https://example.test" + cur, { headers: { "Accept-Language": "ar-SA" } }),
            { cookies: new Bun.CookieMap(), locals: {} },
            async () => new Response("ok"),
          )) as Response;
          if (res.status < 300 || res.status >= 400) break;
          cur = res.headers.get("location")!;
        }
        expect(hops).toBeLessThanOrEqual(2);
      }
    }
  });

  test("real Chromium: hovering switcher never changes language, and clicking after hover saves choice (with and without navigation: true, plus custom cookie server 204 fallback)", async () => {
    if (skipIfNoChromium("the language switcher in a browser")) return;
    const chrome = await launchChrome({ bin: CHROMIUM_BIN });
    try {
      for (const variant of [
        { name: "speculation-only", nav: false, cookie: "bj_locale" },
        { name: "navigation-on", nav: true, cookie: "bj_locale" },
        { name: "custom-cookie-server-204", nav: false, cookie: "lang_pref" },
        { name: "custom-cookie-nav-204", nav: true, cookie: "lang_pref" },
      ]) {
        const dir = join(root, `chrome-${variant.name}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "site.tsx"),
          `import type { Site } from "${srcPath("src/index.tsx")}";
import { createI18n } from "${srcPath("src/batteries/i18n.ts")}";

const i18n = createI18n({ locales: ["en", "ar"] as const, defaultLocale: "en", cookie: ${JSON.stringify(variant.cookie)} });

export default {
  origin: "https://kestrel.example",
  navigation: ${variant.nav},
  meta: { title: "Kestrel", description: "Bilingual." },
  middleware: i18n.middleware(),
  pages: [
    {
      path: "/",
      meta: i18n.meta("en", "/", { title: "Home", description: "EN" }),
      body: (
        <main style="padding:40px">
          <h1 id="title">English Home</h1>
          <a id="sw-ar" href={i18n.href("ar", "/", { switch: true })} style="display:inline-block;padding:16px">
            Switch to Arabic
          </a>
        </main>
      ),
    },
    {
      path: "/ar/",
      meta: i18n.meta("ar", "/", { title: "الرئيسية", description: "AR" }),
      body: (
        <main style="padding:40px">
          <h1 id="title">Arabic Home</h1>
          <a id="sw-en" href={i18n.href("en", "/", { switch: true })} style="display:inline-block;padding:16px">
            Switch to English
          </a>
        </main>
      ),
    },
  ],
} satisfies Site;
`,
        );

        await publish(dir, { fast: true });
        using srv = await start(dir, 0);
        const tab = await chrome.newTab();
        const cdp = await openCdp(tab.webSocketDebuggerUrl);
        try {
          await cdp.send("Page.enable");
          await cdp.send("Network.enable");
          await cdp.send("Network.clearBrowserCookies");
          await cdp.send("Network.setExtraHTTPHeaders", { headers: { "Accept-Language": "en-US,en;q=0.9" } });

          await cdp.send("Page.navigate", { url: srv.url.origin + "/" });
          await cdp.waitFor('document.getElementById("sw-ar") && document.readyState === "complete"');
          if (variant.nav) await cdp.waitFor("window.__bloodjetNav");

          // 1. Hover ONLY over the Arabic switcher link — wait long enough for both Speculation Rules & nav hover prefetch
          const arBox = await cdp.evalJs<{ x: number; y: number }>(
            `(() => { const r = document.getElementById("sw-ar").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
          );
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: arBox.x, y: arBox.y });
          await Bun.sleep(450);

          const cookiesAfterHover = await cdp.send("Network.getCookies", { urls: [srv.url.origin] });
          expect(cookiesAfterHover.cookies.find((c: { name: string }) => c.name === variant.cookie)).toBeUndefined();

          // Navigating to / must still stay in English after hover-only
          await cdp.send("Page.navigate", { url: srv.url.origin + "/" });
          await cdp.waitFor('document.getElementById("title")?.textContent === "English Home"');
          expect(await cdp.evalJs<string>("location.pathname")).toBe("/");

          // 2. Hover THEN real click over the Arabic switcher link -> must switch to /ar/ AND save the cookie
          const arBox2 = await cdp.evalJs<{ x: number; y: number }>(
            `(() => { const r = document.getElementById("sw-ar").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
          );
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: arBox2.x, y: arBox2.y });
          await Bun.sleep(350);
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: arBox2.x,
            y: arBox2.y,
            button: "left",
            clickCount: 1,
          });
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: arBox2.x,
            y: arBox2.y,
            button: "left",
            clickCount: 1,
          });

          await cdp.waitFor(
            'location.pathname === "/ar/" && document.getElementById("title")?.textContent === "Arabic Home"',
          );
          expect(await cdp.evalJs<string>("location.search")).toBe("");
          expect(await cdp.evalJs<string>("document.documentElement.getAttribute('lang')")).toBe("ar");
          expect(await cdp.evalJs<string>("document.documentElement.getAttribute('dir')")).toBe("rtl");

          const cookiesAfterClick = await cdp.send("Network.getCookies", { urls: [srv.url.origin] });
          expect(cookiesAfterClick.cookies.find((c: { name: string }) => c.name === variant.cookie)?.value).toBe("ar");

          // Returning to / remembers Arabic
          await cdp.send("Page.navigate", { url: srv.url.origin + "/" });
          await cdp.waitFor('location.pathname === "/ar/" && document.getElementById("sw-en")');

          // 3. Hover ONLY over the English switcher (/en/) -> cookie must stay "ar"
          const enBox = await cdp.evalJs<{ x: number; y: number }>(
            `(() => { const r = document.getElementById("sw-en").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
          );
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: enBox.x, y: enBox.y });
          await Bun.sleep(450);
          const cookiesAfterEnHover = await cdp.send("Network.getCookies", { urls: [srv.url.origin] });
          expect(cookiesAfterEnHover.cookies.find((c: { name: string }) => c.name === variant.cookie)?.value).toBe(
            "ar",
          );

          // Click English switcher -> lands on / and updates cookie to "en"
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: enBox.x,
            y: enBox.y,
            button: "left",
            clickCount: 1,
          });
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: enBox.x,
            y: enBox.y,
            button: "left",
            clickCount: 1,
          });
          await cdp.waitFor(
            'location.pathname === "/" && document.getElementById("title")?.textContent === "English Home"',
          );
          const cookiesAfterEnClick = await cdp.send("Network.getCookies", { urls: [srv.url.origin] });
          expect(cookiesAfterEnClick.cookies.find((c: { name: string }) => c.name === variant.cookie)?.value).toBe(
            "en",
          );
        } finally {
          cdp.ws.close();
          await chrome.closeTab(tab.id);
        }
      }
    } finally {
      await chrome.close();
    }
  }, 60_000);
});

describe("every way of setting an RTL language sets dir=rtl", () => {
  test("content frontmatter, Site.meta, Layout.meta, Page.meta, live View.meta, and script tags all infer dir=rtl", async () => {
    expect(resolveMetadata({ layers: [{ lang: "ar" }] }).dir).toBe("rtl");
    expect(resolveMetadata({ layers: [{ lang: "he-IL" }] }).dir).toBe("rtl");
    expect(resolveMetadata({ layers: [{ lang: "az-Arab" }] }).dir).toBe("rtl");
    expect(resolveMetadata({ layers: [{ lang: "en", dir: "ltr" }, { lang: "ar" }] }).dir).toBe("rtl");
    expect(resolveMetadata({ layers: [{ lang: "ar" }, { lang: "en" }] }).dir).toBeUndefined();
    // Neighbouring cases: plain English & Latin-script Arabic keep dir undefined; explicit dir always wins
    expect(resolveMetadata({ layers: [{ lang: "en" }] }).dir).toBeUndefined();
    expect(resolveMetadata({ layers: [{ lang: "ar-Latn" }] }).dir).toBeUndefined();
    expect(resolveMetadata({ layers: [{ lang: "ar", dir: "auto" }] }).dir).toBe("auto");
    expect(resolveMetadata({ layers: [{ lang: "ar", dir: "ltr" }] }).dir).toBe("ltr");

    const dir = join(root, "rtl-all");
    mkdirSync(join(dir, "content/ar"), { recursive: true });
    writeFileSync(
      join(dir, "content/ar/guide.md"),
      "---\ntitle: دليل\ndescription: شرح\nlang: ar\n---\n\n# دليل\n\nمرحبا\n",
    );
    writeFileSync(
      join(dir, "content/ar/override.md"),
      "---\ntitle: Override\ndescription: Explicit\nlang: ar\ndir: auto\n---\n\n# Override\n",
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Layout, Site } from "${srcPath("src/index.tsx")}";
import { withMeta } from "${srcPath("src/index.tsx")}";
import { defineCollection } from "${srcPath("src/content/index.ts")}";

const arDocs = defineCollection({ dir: "content/ar", basePath: "/ar/docs" });
const UrduLayout: Layout = withMeta(({ children }) => <div class="ur">{children}</div>, { lang: "ur" });

export default {
  origin: "https://rtl.example",
  meta: { title: "RTL Test", description: "Test", lang: "en" },
  visitor: null, pages: [
    { path: "/", meta: { title: "English" }, body: <main><h1>English</h1></main> },
    { path: "/he/", meta: { title: "עברית", lang: "he-IL" }, body: <main><h1>עברית</h1></main> },
    { path: "/ur/", layout: UrduLayout, meta: { title: "اردو" }, body: <main><h1>اردو</h1></main> },
    {
      path: "/live-fa/",
      meta: { title: "Live" },
      body: <main><h1>Fallback</h1></main>,
      render: () => ({ meta: { title: "فارسی", lang: "fa" }, body: <main><h1>فارسی</h1></main> }),
    },
    ...(await arDocs.pages(({ entry, Content }) => ({
      body: <main><h1>{String(entry.data.title)}</h1><Content /></main>,
    }))),
  ],
} satisfies Site;
`,
    );

    await publish(dir, { fast: true });
    expect(await Bun.file(join(dir, "dist/index.html")).text()).toMatch(/^<!doctype html><html lang="en"><head>/);
    expect(await Bun.file(join(dir, "dist/he/index.html")).text()).toContain('<html lang="he-IL" dir="rtl">');
    expect(await Bun.file(join(dir, "dist/ur/index.html")).text()).toContain('<html lang="ur" dir="rtl">');
    expect(await Bun.file(join(dir, "dist/ar/docs/guide/index.html")).text()).toContain('<html lang="ar" dir="rtl">');
    expect(await Bun.file(join(dir, "dist/ar/docs/override/index.html")).text()).toContain(
      '<html lang="ar" dir="auto">',
    );

    using srv = await start(dir, 0);
    const liveHtml = await (await fetch(srv.url.origin + "/live-fa/")).text();
    expect(liveHtml).toContain('<html lang="fa" dir="rtl">');
  });
});

test("HTML from somebody else can't make a file of the project the social image, and a public one it shows can", async () => {
  const dir = join(root, "social-image-of-others");
  mkdirSync(join(dir, "drafts/.hidden"), { recursive: true });
  mkdirSync(join(dir, "public"));
  for (const file of ["own.png", "public/shared.png"]) writeFileSync(join(dir, file), heroPng);
  // Bytes after the end of a PNG change nothing about the picture.
  for (const file of ["drafts/plan.png", "drafts/.hidden/plan.png"]) {
    writeFileSync(join(dir, file), Buffer.concat([heroPng, Buffer.from(file)]));
  }
  const page = (path: string, src: string, own = "") =>
    `{ path: "${path}", meta: { title: "T" }, body: <main><h1>T</h1><div dangerouslySetInnerHTML={{ __html: '<img src="${src}">' }} />${own}</main> }`;
  writeFileSync(
    join(dir, "site.tsx"),
    `import own from "./own.png";
    export default { origin: "https://launch.example", og: false, pages: [
      ${page("/", "./drafts/plan.png")},
      ${page("/hidden/", "./drafts/.hidden/plan.png")},
      ${page("/own/", "./drafts/plan.png", "<img src={own} alt='' />")},
      ${page("/shared/", "/shared.png")},
    ] };`,
  );
  await publish(dir, { fast: true });
  const imageOf = async (path: string) =>
    metaContent(await Bun.file(join(dir, "dist", path, "index.html")).text(), "property", "og:image");
  expect(await imageOf("/")).toBeUndefined();
  expect(await imageOf("/hidden/")).toBeUndefined();
  expect(await imageOf("/own/")).toMatch(/^https:\/\/launch\.example\/_bloodjet\/own-\w+\.png$/);
  expect(await imageOf("/shared/")).toBe("https://launch.example/shared.png");
  expect([...new Bun.Glob("**/*.png").scanSync(join(dir, "dist"))]).toHaveLength(2);
});

describe("live home social image uses only its own static body without running render() and stays deterministic", () => {
  test("live home with static body hero image supplies site default og:image without executing render() at build", async () => {
    const dir = join(root, "live-home-body");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "hero.png"), heroPng);
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from "${srcPath("src/index.tsx")}";
import hero from "./hero.png";
export default {
  origin: "https://launch.example",
  meta: { title: "Launch", description: "Launch site." },
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Home", description: "Home page." },
      body: <main><h1>Launch</h1><img src={hero} alt="Product preview" width="1200" height="630" /><a href="/about/">About</a></main>,
      action: () => ({ ok: true }),
      render: () => {
        if ((globalThis as Record<string, unknown>).__IN_BUILD__) throw new Error("render() must not run at build!");
        return <main><h1>Live Launch</h1><img src={hero} alt="Product preview" width="1200" height="630" /><a href="/about/">About</a></main>;
      },
    },
    {
      path: "/about/",
      meta: { title: "About", description: "About page." },
      body: <main><h1>About</h1><a href="/">Home</a></main>,
    },
    { path: "/bare/", meta: { title: "Bare", robots: "noindex", openGraph: { images: [] } }, body: <main><h1>Bare</h1></main> },
    { path: "/bare-now/", meta: { title: "Bare now", openGraph: { images: [] } }, render: () => <main><h1>Bare</h1></main> },
  ],
} satisfies Site;
`,
    );

    (globalThis as Record<string, unknown>).__IN_BUILD__ = true;
    try {
      await publish(dir, { fast: true });
    } finally {
      delete (globalThis as Record<string, unknown>).__IN_BUILD__;
    }

    const aboutHtml = await Bun.file(join(dir, "dist/about/index.html")).text();
    const aboutOg = metaContent(aboutHtml, "property", "og:image");
    expect(aboutOg).toMatch(/^https:\/\/launch\.example\/_bloodjet\/.+\.(?:png|webp)$/);

    using srv = await start(dir, 0);
    const liveHome = await (await fetch(srv.url.origin + "/")).text();
    expect(metaContent(liveHome, "property", "og:image")).toBe(aboutOg);
    expect((await fetch(srv.url.origin + new URL(aboutOg!).pathname)).status).toBe(200);
    // An empty list says that a page has no picture, whether it is made at build or for each request.
    for (const path of ["/bare/", "/bare-now/"])
      expect(await (await fetch(srv.url.origin + path)).text()).not.toContain("og:image");

    const report = await auditSite(dir);
    expect(report.issues.filter((i) => i.kind === "missing-social-image")).toEqual([]);
  });

  test("neighbouring repeatability case: live home with empty body never borrows unrelated post images across repeated builds and check points to Site.meta.openGraph.images / Site.og", async () => {
    const dir = join(root, "live-home-repeatable");
    mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 6; i++) {
      const buf = await sharp({
        create: { width: 1200, height: 630, channels: 3, background: { r: i * 35, g: 60, b: 140 } },
      })
        .png()
        .toBuffer();
      writeFileSync(join(dir, `post-${i}.png`), buf);
    }
    const postPages = Array.from(
      { length: 6 },
      (_, idx) =>
        `{ path: "/post-${idx + 1}/", meta: { title: "Post ${idx + 1}", description: "Post ${idx + 1}." }, body: <main><h1>Post ${idx + 1}</h1><img src={post${idx + 1}} alt="Post ${idx + 1}" width="1200" height="630" /><a href="/">Home</a></main> }`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from "${srcPath("src/index.tsx")}";
${postPages.map((_, i) => `import post${i + 1} from "./post-${i + 1}.png";`).join("\n")}
export default {
  origin: "https://launch.example",
  meta: { title: "Launch", description: "Launch site." },
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Home", description: "Home page." },
      body: null,
      render: () => <main><h1>Live Home</h1><a href="/pricing/">Pricing</a></main>,
    },
    {
      path: "/pricing/",
      meta: { title: "Pricing", description: "Plans." },
      body: <main><h1>Pricing</h1><a href="/">Home</a></main>,
    },
    ${postPages.join(",\n    ")},
  ],
} satisfies Site;
`,
    );

    // Build 6 times: /pricing/ must NEVER get a random post image
    for (let run = 0; run < 6; run++) {
      await publish(dir, { fast: true });
      const pricingHtml = await Bun.file(join(dir, "dist/pricing/index.html")).text();
      expect(metaContent(pricingHtml, "property", "og:image")).toBeUndefined();
      // Each post still gets its own image
      const post1Html = await Bun.file(join(dir, "dist/post-1/index.html")).text();
      const post2Html = await Bun.file(join(dir, "dist/post-2/index.html")).text();
      const p1Og = metaContent(post1Html, "property", "og:image");
      const p2Og = metaContent(post2Html, "property", "og:image");
      expect(p1Og).toMatch(/^https:\/\/launch\.example\/_bloodjet\/.+\.(?:png|webp)$/);
      expect(p2Og).toMatch(/^https:\/\/launch\.example\/_bloodjet\/.+\.(?:png|webp)$/);
      expect(p1Og).not.toBe(p2Og);
    }

    using srv = await start(dir, 0);
    const liveHome = await (await fetch(srv.url.origin + "/")).text();
    expect(metaContent(liveHome, "property", "og:image")).toBeUndefined();

    const report = await auditSite(dir);
    const missing = report.issues.filter((i) => i.kind === "missing-social-image");
    expect(missing).toHaveLength(1);
    expect(missing[0]!.fix).toContain("Site.meta.openGraph.images");
    expect(missing[0]!.fix).toContain("Site.og");
  });

  test("a page builds in time when its HTML has thousands of pictures that nobody closed", async () => {
    const dir = join(root, "unclosed");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "site.tsx"),
      `const __html = "<img ".repeat(150_000);
      export default { origin: "https://acme.example", pages: [{ path: "/", body: <main dangerouslySetInnerHTML={{ __html }} /> }] };`,
    );
    await publish(dir, { json: true });
    expect(await Bun.file(join(dir, "dist/index.html")).text()).toContain("<img <img ");
  });
});
