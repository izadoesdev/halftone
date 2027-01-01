import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import { startDevelopment } from "../src/core/development";
import { dev } from "../src/dev/server";
import { createI18n, createTranslator, extractLocale, localeDir, negotiateLocale } from "../src/batteries/i18n";
import { start } from "../src/server/serve";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-i18n-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

describe("CLDR plural rules (Arabic, Russian, Polish, English, Japanese)", () => {
  test("Arabic 6 plural categories (zero, one, two, few, many, other) + # formatting", () => {
    const ar = {
      books: {
        zero: "لا توجد كتب",
        one: "كتاب واحد",
        two: "كتابان",
        few: "{count} كتب (#)",
        many: "{count} كتاباً",
        other: "{count} كتاب",
      },
    } as const;
    const t = createTranslator("ar", ar);
    expect(t.dir).toBe("rtl");
    expect(t("books", { count: 0 })).toBe("لا توجد كتب");
    expect(t("books", { count: 1 })).toBe("كتاب واحد");
    expect(t("books", { count: 2 })).toBe("كتابان");
    expect(t("books", { count: 3 })).toContain("3 كتب");
    expect(t("books", { count: 10 })).toContain("10 كتب");
    expect(t("books", { count: 11 })).toBe("11 كتاباً");
    expect(t("books", { count: 99 })).toBe("99 كتاباً");
    expect(t("books", { count: 100 })).toBe("100 كتاب");
    expect(t("books", { count: 102 })).toBe("102 كتاب");
    expect(t("books", { count: 103 })).toContain("103 كتب");
    expect(t("books", { count: 111 })).toBe("111 كتاباً");
    expect(t("books", { count: 1.5 })).toBe("1.5 كتاب");
  });

  test("Russian vs Polish plural rules (101 is one in Russian, many in Polish)", () => {
    const ru = {
      files: { one: "{count} файл", few: "{count} файла", many: "{count} файлов", other: "{count} файла" },
    } as const;
    const pl = {
      files: { one: "{count} plik", few: "{count} pliki", many: "{count} plików", other: "{count} pliku" },
    } as const;
    const tRu = createTranslator("ru", ru);
    const tPl = createTranslator("pl", pl);

    expect(tRu("files", { count: 0 })).toBe("0 файлов");
    expect(tRu("files", { count: 1 })).toBe("1 файл");
    expect(tRu("files", { count: 2 })).toBe("2 файла");
    expect(tRu("files", { count: 5 })).toBe("5 файлов");
    expect(tRu("files", { count: 11 })).toBe("11 файлов");
    expect(tRu("files", { count: 21 })).toBe("21 файл");
    expect(tRu("files", { count: 101 })).toBe("101 файл");
    expect(tRu("files", { count: 1.5 })).toBe("1.5 файла");

    expect(tPl("files", { count: 0 })).toBe("0 plików");
    expect(tPl("files", { count: 1 })).toBe("1 plik");
    expect(tPl("files", { count: 2 })).toBe("2 pliki");
    expect(tPl("files", { count: 5 })).toBe("5 plików");
    expect(tPl("files", { count: 21 })).toBe("21 plików");
    expect(tPl("files", { count: 22 })).toBe("22 pliki");
    expect(tPl("files", { count: 101 })).toBe("101 plików");
    expect(tPl("files", { count: 1.5 })).toBe("1.5 pliku");
  });

  test("Japanese plurals, exact =0, ordinals, escaping, Intl number/date/timeZone, and fallback plural rules", () => {
    const en = {
      only: { one: "# apple", other: "# apples" },
      rank: { type: "ordinal", one: "#st", two: "#nd", few: "#rd", other: "#th" },
      col: "Color #fff {n}",
      esc: "Literal {{braces}} and {val}!",
      italian: "<span>esterno all'</span>editor {{ok}}",
      cta: "Submit",
      emptyBoth: "",
    } as const;
    const ja = {
      cart: { "=0": "カートは空です", other: "#点のアイテム ({user})" },
      cta: "",
      emptyBoth: "",
    } as unknown as typeof en & { cart: { "=0": string; other: string } };

    const i18n = createI18n({
      locales: ["en", "ja"] as const,
      defaultLocale: "en",
      timeZone: "UTC",
      messages: { en, ja },
    });

    const tEn = i18n.t("en");
    const tJa = i18n.t("ja");
    expect(tJa.dir).toBe("ltr");
    expect(
      (tJa as unknown as (k: string, v: Record<string, string | number>) => string)("cart", { count: 0, user: "花子" }),
    ).toBe("カートは空です");
    expect(
      (tJa as unknown as (k: string, v: Record<string, string | number>) => string)("cart", {
        count: 1200,
        user: "花子",
      }),
    ).toBe("1,200点のアイテム (花子)");

    // Fallback plural uses fallback language's (en) plural rules, NOT Japanese "other" ("1 apples")!
    expect(tJa("only", { count: 1 })).toBe("1 apple");
    expect(tJa("only", { count: 2 })).toBe("2 apples");
    // Including after t.pick() into a browser island!
    const picked = tJa.pick(["only"]);
    expect(createTranslator("ja", picked)("only", { count: 1 })).toBe("1 apple");
    expect(createTranslator("ja", picked)("only", { count: 2 })).toBe("2 apples");

    // Non-plural # stays literal; $&, $$, braces in vars are never corrupted
    expect(tEn("col", { n: 3 })).toBe("Color #fff 3");
    expect(tEn("esc", { val: "{n} $& {{" })).toBe("Literal {braces} and {n} $& {{!");
    expect(tEn("italian")).toBe("<span>esterno all'</span>editor {ok}");
    expect(tEn("rank", { count: 1 })).toBe("1st");
    expect(tEn("rank", { count: 2 })).toBe("2nd");
    expect(tEn("rank", { count: 3 })).toBe("3rd");
    expect(tEn("rank", { count: 4 })).toBe("4th");
    expect(tEn("rank", { count: 21 })).toBe("21st");

    // Empty-string TMS fallback
    expect(tJa("cta")).toBe("Submit");
    expect(tJa("emptyBoth")).toBe("");

    // Intl number, date, shared timeZone, invalid date RangeError
    expect(tJa.number(123456.78, { style: "currency", currency: "JPY" })).toContain("123,457");
    expect(tEn.date("2026-12-27T20:00:00Z", { year: "numeric", month: "short", day: "numeric" })).toBe("Dec 27, 2026");
    expect(
      tEn.date("2026-12-27T20:00:00Z", { timeZone: "Asia/Tokyo", year: "numeric", month: "short", day: "numeric" }),
    ).toBe("Dec 28, 2026");
    expect(() => tEn.date("not-a-date")).toThrow(RangeError);
    expect((tEn as unknown as (k: string, v: Record<string, unknown>) => string)("only", { count: undefined })).toBe(
      "0 apples",
    );
  });

  test("localeDir handles RTL and LTR locales accurately via maximized CLDR script", () => {
    for (const l of ["ar", "ar-EG", "he", "fa", "ur", "dv", "ckb", "ps", "yi", "ku-Arab", "syr", "nqo"]) {
      expect(localeDir(l)).toBe("rtl");
    }
    for (const l of ["en", "en-US", "ja", "ru", "pl", "zh-Hans", "fr-CA", "sr-Latn", "ku"]) {
      expect(localeDir(l)).toBe("ltr");
    }
  });
});

describe("Missing translations in dev vs production & prototype safety", () => {
  test("throws in dev when missing everywhere, warns & falls back when present in defaultLocale; never throws in prod", () => {
    const en = { hello: "Hello", onlyEn: "Only English" } as const;
    const ar = { hello: "مرحباً" } as unknown as typeof en;

    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a.join(" "));
    const stopDevelopment = startDevelopment();
    try {
      const tDev = createTranslator("ar", ar, { fallback: en, fallbackLocale: "en" });
      expect(tDev("onlyEn")).toBe("Only English");
      expect(warns.some((w) => w.includes("onlyEn"))).toBe(true);
      expect(() => (tDev as unknown as (k: string) => string)("nonexistent.key")).toThrow(/Missing/);
      expect(() => (tDev as unknown as (k: string) => string)("__proto__.x")).toThrow(/Missing/);

      stopDevelopment();
      const tProd = createTranslator("ar", ar, { fallback: en, fallbackLocale: "en" });
      expect(tProd("onlyEn")).toBe("Only English");
      expect((tProd as unknown as (k: string) => string)("nonexistent.key")).toBe("nonexistent.key");
      expect((tProd as unknown as (k: string) => string)("constructor")).toBe("constructor");
      expect((tProd as unknown as (k: string) => string)("__proto__.polluted")).toBe("__proto__.polluted");
      expect((tProd as unknown as (k: string) => string)("toString")).toBe("toString");
    } finally {
      stopDevelopment();
      console.warn = origWarn;
    }
  });
});

describe("CLDR negotiation, href handling, basePath, and open-redirect hardening", () => {
  test("CLDR script & region matching: Chinese Hant/Hans, Serbian, Portuguese, English AU/CA, Spanish, Norwegian, q=0, *", () => {
    expect(negotiateLocale("zh-TW,zh;q=0.9", ["en", "zh-Hans", "zh-Hant"], "en")).toBe("zh-Hant");
    expect(negotiateLocale("zh-HK", ["zh-CN", "zh-TW"], "en")).toBe("zh-TW");
    expect(negotiateLocale("zh-MO", ["zh-CN", "zh-TW"], "en")).toBe("zh-TW");
    expect(negotiateLocale("zh-SG", ["zh-TW", "zh-CN"], "en")).toBe("zh-CN");
    expect(negotiateLocale("zh-TW", ["en", "zh-Hans"], "en")).toBe("en");
    expect(negotiateLocale("sr-Latn", ["en", "sr-Cyrl", "sr-Latn"], "en")).toBe("sr-Latn");
    expect(negotiateLocale("sr-ME", ["en", "sr-Cyrl", "sr-Latn"], "en")).toBe("sr-Latn");
    expect(negotiateLocale("sr-Latn", ["en", "sr-Cyrl"], "en")).toBe("sr-Cyrl");
    expect(negotiateLocale("sr", ["fr", "sr-Latn"], "fr")).toBe("sr-Latn");
    expect(negotiateLocale("pt", ["en", "pt-PT", "pt-BR"], "en")).toBe("pt-BR");
    expect(negotiateLocale("pt-AO", ["en", "pt-BR", "pt-PT"], "en")).toBe("pt-PT");
    expect(negotiateLocale("en-AU", ["fr", "en-US", "en-GB"], "fr")).toBe("en-GB");
    expect(negotiateLocale("en-IN", ["fr", "en-US", "en-GB"], "fr")).toBe("en-GB");
    expect(negotiateLocale("en-CA", ["fr", "en-GB", "en-US"], "fr")).toBe("en-US");
    expect(negotiateLocale("es-MX", ["en", "es-ES", "es-419"], "en")).toBe("es-419");
    expect(negotiateLocale("es-AR", ["en", "es-ES", "es-419"], "en")).toBe("es-419");
    expect(negotiateLocale("nb-NO,no;q=0.9", ["en", "no"], "en")).toBe("no");
    expect(negotiateLocale("no", ["en", "nb"], "en")).toBe("nb");
    expect(negotiateLocale("nn", ["fr", "nb"], "fr")).toBe("nb");
    expect(negotiateLocale("de-AT", ["en", "de-CH", "de-DE"], "en")).toBe("de-DE");
    expect(negotiateLocale("fr;q=0.5,ar-EG", ["en", "ar", "fr"], "en")).toBe("ar");
    expect(negotiateLocale("en;q=0, *;q=0.5", ["en", "ar", "ja"], "en")).toBe("ar");
    expect(negotiateLocale("en;q=invalid, ja;q=0.8", ["en", "ja"], "en")).toBe("ja");

    const spam = "xx-YY;q=0.1,".repeat(10_000) + "ja;q=0.9";
    const t0 = performance.now();
    expect(negotiateLocale(spam, ["en", "ja"], "en")).toBe("en");
    expect(performance.now() - t0).toBeLessThan(20);
  });

  test("href preserves query/hash, never slashes files, keeps hash-only anchors, and rejects non-path URL schemes", () => {
    const slashOn = createI18n({ locales: ["en", "ja", "ar"] as const, defaultLocale: "en", trailingSlash: true });
    expect(slashOn.href("ja", "/search?q=1")).toBe("/ja/search/?q=1");
    expect(slashOn.href("ja", "/a#top")).toBe("/ja/a/#top");
    expect(slashOn.href("ja", "/search/?q=a/b")).toBe("/ja/search/?q=a/b");
    expect(slashOn.href("ja", "/file.pdf")).toBe("/ja/file.pdf");
    expect(() => slashOn.href("ja", "https://x.com/a")).toThrow();
    expect(() => slashOn.href("ja", "http://x.com/a")).toThrow();
    expect(() => slashOn.href("ja", "mailto:a@b.c")).toThrow();
    expect(() => slashOn.href("ja", "javascript:alert(1)")).toThrow();
    expect(slashOn.href("ja", "#section")).toBe("#section");
    expect(slashOn.href("ja", "/ja")).toBe("/ja/");
    expect(slashOn.href("ja", "/japan/")).toBe("/ja/japan/");

    const slashOff = createI18n({ locales: ["en", "ja", "ar"] as const, defaultLocale: "en", trailingSlash: false });
    expect(slashOff.href("ja", "/search?q=1")).toBe("/ja/search?q=1");
    expect(slashOff.href("ja", "/a#top")).toBe("/ja/a#top");
    expect(slashOff.href("ja", "/search/?q=a/b")).toBe("/ja/search?q=a/b");
    expect(slashOff.href("ja", "/file.pdf")).toBe("/ja/file.pdf");
    expect(() => slashOff.href("ja", "https://x.com/a")).toThrow();
    expect(() => slashOff.href("ja", "mailto:a@b.c")).toThrow();
    expect(slashOff.href("ja", "/ja")).toBe("/ja");
    expect(slashOff.href("ja", "/japan/")).toBe("/ja/japan");
  });

  test("basePath matches whole segments only (/app never matches /apple/) and open-redirect attacks stay same-origin", () => {
    const app = createI18n({
      locales: ["en", "ja"] as const,
      defaultLocale: "en",
      basePath: "/app",
      trailingSlash: false,
    });
    expect(app.href("en", "/")).toBe("/app");
    expect(app.href("ja", "/")).toBe("/app/ja");
    expect(app.href("ja", "/about")).toBe("/app/ja/about");
    expect(
      app.resolve(new Request("https://x.com/apple/", { headers: { "Accept-Language": "ja" } }), { detect: "all" }),
    ).toEqual({ locale: "en", pathname: "/apple/" });
    expect(app.resolve(new Request("https://x.com/app", { headers: { "Accept-Language": "ja" } })).redirect).toBe(
      "/app/ja",
    );
    expect(app.resolve(new Request("https://x.com/app/en/")).redirect).toBe("/app");

    const i18n = createI18n({
      locales: ["en", "ja", "ar"] as const,
      defaultLocale: "en",
      domains: { en: "https://example.test", ar: "https://ar.example.test" },
    });
    const attacks = [
      "/en//evil.com/",
      "/en/%2f%2fevil.com",
      "/en/\\evil.com",
      "/en/%5cevil.com",
      "/en/.//evil.com",
      "/en/..//evil.com",
      "/en/%2e%2e//evil.com",
      "/EN/x/?a=1",
      "/ja?x=1",
      "/en?next=//e.com",
      "/JA//evil.com",
    ];
    for (const u of attacks) {
      const r = i18n.resolve(new Request("https://x.com" + u), { detect: "all" });
      if (r.redirect) expect(new URL(r.redirect, "https://x.com").host).toBe("x.com");
    }
    for (const badHost of ["ar.example.test@evil.com", "ar.example.test/evil", "ar.example.test:99999", "evil.com"]) {
      expect(i18n.resolve(new Request("https://other.test/", { headers: { Host: badHost } })).locale).toBe("en");
    }
    expect(extractLocale("/arabic/docs/", ["ar", "en"])).toEqual({ pathname: "/arabic/docs/" });
  });

  test("middleware runs only where it can redirect, skips POST, and never loops", async () => {
    const noCk = createI18n({ locales: ["en", "ar"] as const, defaultLocale: "en", cookie: false });
    const { match, handle: mw } = noCk.middleware();
    const ask = (path: string, query = "") =>
      match({ path, searchParams: Object.fromEntries(new URLSearchParams(query)) });
    expect([ask("/"), ask("/en/about/"), ask("/AR/about/")]).toEqual([true, true, true]);
    expect([ask("/about/"), ask("/ar/about/"), ask("/about/", "bj_locale=ar")]).toEqual([false, false, false]);

    const redir = (await mw(
      new Request("https://example.test/", { headers: { "Accept-Language": "ar" } }),
      { cookies: new Bun.CookieMap(), locals: {} },
      async () => new Response("ok"),
    )) as Response;
    expect(redir.status).toBe(307);
    expect(redir.headers.get("set-cookie")).toBeNull();

    const postRes = (await mw(
      new Request("https://example.test/", { method: "POST", headers: { "Accept-Language": "ar" } }),
      { cookies: new Bun.CookieMap(), locals: {} },
      async () => new Response("posted"),
    )) as Response;
    expect(postRes.status).toBe(200);

    // Loop fuzzer across prefix modes, cookie-jar vs cookieless, Accept-Language, and case variants
    for (const prefix of ["as-needed", "always"] as const) {
      const i18n = createI18n({ locales: ["en", "ar", "ja"] as const, defaultLocale: "en", prefix });
      const { handle } = i18n.middleware();
      const starts = ["/", "/en/", "/ar/", "/ja/", "/AR/about/", "/en/about/", "/about/"];
      const als = ["", "en-US", "ar-EG", "ja", "fr-FR"];
      for (const withCookies of [true, false]) {
        for (const startPath of starts) {
          for (const al of als) {
            let path = startPath;
            let cookie = "";
            let hops = 0;
            for (; hops < 6; hops++) {
              const headers: Record<string, string> = {};
              if (al) headers["Accept-Language"] = al;
              if (withCookies && cookie) headers["Cookie"] = cookie;
              const cookies = new Bun.CookieMap(headers["Cookie"] ?? "");
              const res = (await handle(
                new Request("https://example.test" + path, { headers }),
                { cookies, locals: {} },
                async () => new Response("ok", { status: 200 }),
              )) as Response;
              for (const sc of cookies.toSetCookieHeaders()) cookie = sc.split(";", 1)[0];
              if (res.status < 300 || res.status >= 400) break;
              const loc = res.headers.get("location")!;
              expect(new URL(loc, "https://example.test").host).toBe("example.test");
              path = loc;
            }
            expect(hops).toBeLessThanOrEqual(2);
          }
        }
      }
    }
  });
});

describe("End-to-end static pages, islands, SEO/sitemaps, crawlers, CDNs, and domain routing", () => {
  test("EN/AR/JA static site: RTL, hreflang, sitemap xhtml:link, 0B static JS, minimal island props, bloodjet check 0/0", async () => {
    await write("style.css", "body{font-family:system-ui;margin-inline:auto;max-width:48rem;padding:1rem}");
    await write(
      "CartIsland.tsx",
      `"use client";
import { useState } from "preact/hooks";
      
      import { createTranslator, type Catalog } from "bloodjet/i18n";
      function Cart({ locale, messages }: { locale: string; messages: Catalog }) {
        const [count, setCount] = useState(0);
        const t = createTranslator(locale, messages);
        return (
          <div dir={t.dir}>
            <p>{t("cart.items", { count })}</p>
            <button type="button" onClick={() => setCount(count + 1)}>{t("cart.add")}</button>
          </div>
        );
      }
      export default Cart;`,
    );
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
      import { createI18n } from "bloodjet/i18n";
      import CartIsland from "./CartIsland";

      const bigNoise = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [\`unused_\${i}\`, \`SECRET_UNUSED_STRING_\${i}\`]));
      const en = {
        ...bigNoise,
        title: "Acme Global",
        desc: "Fast multilingual store in English.",
        aboutTitle: "About Acme",
        aboutDesc: "Learn about our multilingual platform.",
        hero: "Welcome, {name}!",
        cart: { add: "Add item", items: { "=0": "Empty cart", one: "# item", other: "# items" } },
      } as const;
      const ar = {
        ...bigNoise,
        title: "أكمي العالمية",
        desc: "متجر سريع متعدد اللغات بالعربية.",
        aboutTitle: "عن أكمي",
        aboutDesc: "تعرف على منصتنا متعددة اللغات.",
        hero: "مرحباً يا {name}!",
        cart: { add: "أضف منتجاً", items: { zero: "السلة فارغة", one: "منتج واحد", two: "منتجان", few: "# منتجات", many: "# منتجاً", other: "# منتج" } },
      } as const;
      const ja = {
        ...bigNoise,
        title: "アクメ・グローバル",
        desc: "日本語の高速な多言語ストア。",
        aboutTitle: "アクメについて",
        aboutDesc: "多言語プラットフォームのご案内。",
        hero: "ようこそ、{name}さん！",
        cart: { add: "追加する", items: { "=0": "カートは空です", other: "#点の商品" } },
      } as const;

      const i18n = createI18n({
        locales: ["en", "ar", "ja"] as const,
        defaultLocale: "en",
        prefix: "as-needed",
        messages: { en, ar, ja },
      });

      const Nav = ({ path, current }: { path: string; current: "en" | "ar" | "ja" }) => (
        <nav>
          {i18n.locales.map((l) => (
            <a href={i18n.href(l, path)} hreflang={l} lang={l} aria-current={l === current ? "page" : undefined}>{l}</a>
          ))}
          <a href={i18n.href(current, "/about/")}>About</a>
          <a href={i18n.href(current, "/")}>Home</a>
        </nav>
      );

      export default {
        origin: "https://acme.example",
        style: "style.css",
        middleware: i18n.middleware(),
        pages: [
          ...i18n.pages([
            {
              path: "/",
              page: (loc, t) => ({
                meta: { title: t("title"), description: t("desc") },
                body: (
                  <main>
                    <Nav path="/" current={loc} />
                    <h1>{t("hero", { name: "<script>alert(1)</script>" })}</h1>
                    <p>{t.number(1999, { style: "currency", currency: loc === "ja" ? "JPY" : "USD" })}</p>
                    <CartIsland locale={loc} messages={t.pick(["cart.add", "cart.items"])} />
                  </main>
                ),
              }),
            },
            {
              path: "/about/",
              page: (loc, t) => ({
                meta: { title: t("aboutTitle"), description: t("aboutDesc") },
                body: <main><Nav path="/about/" current={loc} /><h1>{t("aboutTitle")}</h1><p>{t("aboutDesc")}</p></main>,
              }),
            },
          ]),
          { path: "/404", meta: { title: "Not found" }, body: <main><h1>Not found</h1></main> },
        ],
      } satisfies Site;`,
    );

    await publish(root);

    const enAbout = await Bun.file(root + "/dist/about/index.html").text();
    const arHome = await Bun.file(root + "/dist/ar/index.html").text();
    const arAbout = await Bun.file(root + "/dist/ar/about/index.html").text();
    const jaHome = await Bun.file(root + "/dist/ja/index.html").text();
    expect(enAbout).toContain('<html lang="en" dir="ltr">');
    expect(enAbout).not.toContain('<script type="module"');
    expect(arHome).toContain('<html lang="ar" dir="rtl">');
    expect(arAbout).not.toContain('<script type="module"');
    expect(jaHome).toContain('<html lang="ja" dir="ltr">');
    // XSS escaped in HTML!
    expect(arHome).not.toContain("<script>alert(1)</script>");
    expect(arHome).toContain("&lt;script>alert(1)&lt;/script>");
    // Alternate hreflang emitted via seo.ts
    expect(arHome).toContain('<link rel="alternate" hreflang="en" href="https://acme.example/"/>');
    expect(arHome).toContain('<link rel="alternate" hreflang="ar" href="https://acme.example/ar/"/>');
    expect(arHome).toContain('<link rel="alternate" hreflang="ja" href="https://acme.example/ja/"/>');
    expect(arHome).toContain('<link rel="alternate" hreflang="x-default" href="https://acme.example/"/>');
    // Island data-props ONLY contains picked keys for active locale
    expect(arHome).toContain("أضف منتجاً");
    expect(arHome).not.toContain("SECRET_UNUSED_STRING_");
    expect(arHome).not.toContain("Add item");
    expect(arHome).not.toContain("追加する");

    const sm = await Bun.file(root + "/dist/sitemap.xml").text();
    expect(sm).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
    expect(sm).toContain("<loc>https://acme.example/</loc>");
    expect(sm).toContain("<loc>https://acme.example/ar/</loc>");
    expect(sm).toContain("<loc>https://acme.example/ja/</loc>");
    expect(sm).toContain('hreflang="ar" href="https://acme.example/ar/about/"');

    const report = await auditSite(root);
    expect(report.errors).toBe(0);

    for (const open of [start, dev]) {
      using server = await open(root, 0);
      const go = (p: string, headers?: Record<string, string>) =>
        fetch(server.url.origin + p, { redirect: "manual", headers });

      for (const p of ["/", "/about/", "/ar/", "/ar/about/", "/ja/", "/ja/about/"]) {
        const res = await go(p, { "User-Agent": "Googlebot/2.1" });
        expect(res.status).toBe(200);
        expect(res.headers.get("set-cookie")).toBeNull();
      }

      for (const p of ["/ar/", "/ar/about/", "/ja/", "/ja/about/"]) {
        const res = await go(p, { "User-Agent": "bingbot/2.0", "Accept-Language": "en-US,en;q=0.9" });
        expect(res.status).toBe(200);
        expect(res.headers.get("set-cookie")).toBeNull();
        expect(res.headers.get("etag")).toBeTruthy();
      }

      const r1 = await go("/", { "Accept-Language": "ar-SA,ar;q=0.9" });
      expect(r1.status).toBe(307);
      expect(r1.headers.get("location")).toBe("/ar/");
      expect(r1.headers.get("cache-control")).toBe("private, no-store");
      expect(r1.headers.get("set-cookie")).toContain("bj_locale=ar");

      const r2 = await go("/ar/", { Cookie: "bj_locale=ar", "Accept-Language": "ar-SA" });
      expect(r2.status).toBe(200);
      expect(r2.headers.get("set-cookie")).toBeNull();

      const r3 = await go("/", { Cookie: "bj_locale=ja", "Accept-Language": "ar" });
      expect(r3.status).toBe(307);
      expect(r3.headers.get("location")).toBe("/ja/");
      expect(r3.headers.get("set-cookie")).toBeNull();

      const r4 = await go("/en/about/", { Cookie: "bj_locale=ar", "Accept-Language": "ar" });
      expect(r4.status).toBe(307);
      expect(r4.headers.get("location")).toBe("/about/");
      expect(r4.headers.get("set-cookie")).toContain("bj_locale=en");

      const r5 = await go("/", { Cookie: "bj_locale=en", "Accept-Language": "ar" });
      expect(r5.status).toBe(200);
      expect(r5.headers.get("cache-control")).toBe("private, no-store");

      expect((await go("/about/", { "Accept-Language": "ar" })).status).toBe(200);
    }
  });

  test("prefix: always builds root fallback, redirects / once, and domain routing serves each host cleanly", async () => {
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
      import { createI18n } from "bloodjet/i18n";
      const i18n = createI18n({
        locales: ["en", "ar"] as const,
        defaultLocale: "en",
        prefix: "always",
        domains: { en: "https://example.test", ar: "https://ar.example.test" },
        messages: { en: { title: "Home EN", about: "About EN" }, ar: { title: "الرئيسية", about: "عن الموقع" } },
      });
      export default {
        origin: "https://example.test",
        rewrites: i18n.rewrites(["/", "/about/"]),
        middleware: i18n.middleware(),
        pages: i18n.pages([
          { path: "/", page: (_l, t) => ({ meta: { title: t("title"), description: t("title") }, body: <main><h1>{t("title")}</h1></main> }) },
          { path: "/about/", page: (_l, t) => ({ meta: { title: t("about"), description: t("about") }, body: <main><h1>{t("about")}</h1></main> }) },
        ]),
      } satisfies Site;`,
    );
    await publish(root);
    using server = await start(root, 0);
    const go = (p: string, headers?: Record<string, string>) =>
      fetch(server.url.origin + p, { redirect: "manual", headers });

    const arRes = await go("/about/", { Host: "ar.example.test", "Accept-Language": "en-US" });
    expect(arRes.status).toBe(200);
    const arHtml = await arRes.text();
    expect(arHtml).toContain('<html lang="ar" dir="rtl">');
    expect(arHtml).toContain('<link rel="canonical" href="https://ar.example.test/about/"/>');
    expect(arHtml).toContain('hreflang="en" href="https://example.test/about/"');
    expect(arHtml).toContain('hreflang="ar" href="https://ar.example.test/about/"');

    const enRes = await go("/about/", { Host: "example.test", "Accept-Language": "ar" });
    expect(enRes.status).toBe(200);
    expect(await enRes.text()).toContain('<html lang="en" dir="ltr">');

    const rootRedir = await go("/", { Host: "localhost", "Accept-Language": "ar" });
    expect(rootRedir.status).toBe(307);
    expect(rootRedir.headers.get("location")).toBe("/ar/");
    expect((await go("/ar/", { Host: "localhost" })).status).toBe(200);
    expect((await go("/sitemap.xml", { Host: "ar.example.test" })).status).toBe(200);
  });
});

describe("Scale, failure recovery & concurrency: 50 languages x 5,000 strings", () => {
  test("lazy loading deduplicates, recovers after disk failure, isolates concurrent requests, and picks O(k)", async () => {
    const locales = [
      "en",
      "ar",
      "ja",
      "ru",
      "pl",
      "fr",
      "de",
      "es",
      "it",
      "pt",
      "pt-BR",
      "zh-Hans",
      "zh-Hant",
      "ko",
      "nl",
      "sv",
      "da",
      "fi",
      "nb",
      "cs",
      "sk",
      "uk",
      "el",
      "tr",
      "he",
      "fa",
      "ur",
      "hi",
      "bn",
      "ta",
      "th",
      "vi",
      "id",
      "ms",
      "ro",
      "hu",
      "bg",
      "hr",
      "sr",
      "sl",
      "lt",
      "lv",
      "et",
      "ca",
      "eu",
      "gl",
      "is",
      "ga",
      "cy",
      "sw",
    ] as const;

    let loaderCalls = 0;
    const i18n = createI18n({
      locales,
      defaultLocale: "en",
      messages: async (loc) => {
        loaderCalls++;
        const cat: Record<string, string | { one: string; other: string }> = {};
        for (let i = 0; i < 4999; i++) cat[`k_${i}`] = `[${loc}] Value {n} #${i}`;
        cat["items"] = { one: `[${loc}] 1 item`, other: `[${loc}] # items` };
        return cat;
      },
    });

    const all = await Promise.all([...locales, ...locales].map((l) => i18n.load(l)));
    expect(loaderCalls).toBe(50);

    await Promise.all(
      all.map(async (tr, idx) => {
        const expectedLoc = locales[idx % 50];
        expect(tr.locale).toBe(expectedLoc);
        expect(tr("k_4998", { n: idx })).toBe(`[${expectedLoc}] Value ${idx} #4998`);
        expect(tr("items", { count: 42 })).toContain(`[${expectedLoc}]`);
      }),
    );

    const picked = i18n.t("ar").pick(["k_0", "k_4998", "items"]);
    expect(Object.keys(picked)).toEqual(["k_0", "k_4998", "items"]);
    expect(JSON.stringify(picked).length).toBeLessThan(150);

    // Failed async load clears inflight entry and recovers on retry
    let attempts = 0;
    const flaky = createI18n({
      locales: ["en", "ja"] as const,
      defaultLocale: "en",
      messages: async (loc) => {
        attempts++;
        if (loc === "ja" && attempts < 3) throw new Error("disk");
        return { hi: `hi-${loc}` };
      },
    });
    const first = await Promise.allSettled([flaky.load("ja"), flaky.load("ja")]);
    expect(first.every((r) => r.status === "rejected")).toBe(true);
    const recovered = await flaky.load("ja");
    expect(recovered("hi")).toBe("hi-ja");
  });
});

test("unused feature guarantee: site without bloodjet/i18n never loads src/i18n.ts and emits no dir attribute", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      pages: [{ path: "/", meta: { title: "Plain" }, body: <main><h1>Plain</h1></main> }],
    } satisfies Site;`,
  );
  const proc = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { compile } from ${JSON.stringify(import.meta.dir + "/../src/build/build.tsx")};
     const files = await compile(${JSON.stringify(root)});
     const html = await files.get("/index.html")!.text();
     if (html.includes("dir=")) throw new Error("unexpected dir attr");
     console.log(Object.keys(require.cache).filter((k) => k.endsWith("/i18n.ts")).length);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(proc.exitCode).toBe(0);
  expect(proc.stdout.toString().trim()).toBe("0");
});

test("switching back to the default language answers a browser preload with 425, so the click still navigates", () => {
  const i18n = createI18n({ locales: ["en", "ar"] as const, defaultLocale: "en", prefix: "as-needed" });
  const resolve = (headers: Record<string, string>) =>
    i18n.resolve(new Request("https://x.test" + i18n.href("en", "/pricing/", { switch: true }), { headers }));
  expect(resolve({ "sec-purpose": "prefetch" }).status).toBe(425);
  expect(resolve({ "x-bloodjet-prefetch": "1" }).status).toBe(204);
  expect(resolve({})).toMatchObject({ status: 307, redirect: "/pricing/", setCookie: true });
});

test("a domain is found for every way to write its host, also in a request of the site's own code", () => {
  const i18n = createI18n({
    locales: ["en", "fr", "de"] as const,
    defaultLocale: "en",
    domains: { fr: "fr.example.com", de: "de.example.com." },
  });
  const localeAt = (host: string) =>
    i18n.resolve(new Request("http://proxy.test/", { headers: { Host: host } })).locale;
  for (const host of ["fr.example.com", "fr.example.com.", "FR.example.com.:8080"]) expect(localeAt(host)).toBe("fr");
  for (const host of ["de.example.com", "de.example.com."]) expect(localeAt(host)).toBe("de");
  expect(localeAt("fr.example.com.evil.test")).toBe("en");
  expect(() =>
    createI18n({ locales: ["en", "fr"], defaultLocale: "en", domains: { en: "a.example", fr: "a.example." } }),
  ).toThrow(/Invalid domain/);
});

test("i18n.middleware({ detect: false }) skips Accept-Language auto-redirect while honoring saved locale cookies", async () => {
  const i18n = createI18n({
    locales: ["en", "ar"] as const,
    defaultLocale: "en",
    prefix: "as-needed",
    messages: { en: { hi: "Hello" }, ar: { hi: "مرحبا" } },
  });
  const { handle: mw } = i18n.middleware({ detect: false });
  const next = async () => new Response("OK", { headers: { "Content-Type": "text/html" } });

  // 1. Accept-Language: ar with NO cookie stays on "/" (no auto-redirect)
  const r1 = (await mw(
    new Request("http://example.com/", { headers: { Accept: "text/html", "Accept-Language": "ar,en;q=0.5" } }),
    { params: {}, locals: {} } as never,
    next,
  )) as Response;
  expect(r1.status).toBe(200);

  // 2. Explicit switch sets bj_locale=ar on ctx.cookies, then "/" redirects 307 -> "/ar/"
  const jar = new Bun.CookieMap();
  const sw = (await mw(
    new Request("http://example.com/ar/books/?bj_locale=ar", { headers: { Accept: "text/html" } }),
    { params: {}, locals: {}, cookies: jar } as never,
    next,
  )) as Response;
  expect(sw.status).toBe(307);
  expect(sw.headers.get("location")).toBe("/ar/books/");
  const ck = jar.toSetCookieHeaders()[0]!.split(";")[0]!;
  expect(ck).toBe("bj_locale=ar");

  const r2 = (await mw(
    new Request("http://example.com/", { headers: { Accept: "text/html", Cookie: ck } }),
    { params: {}, locals: {} } as never,
    next,
  )) as Response;
  expect(r2.status).toBe(307);
  expect(r2.headers.get("location")).toBe("/ar/");

  // 3. Explicit switch back to English keeps "/" on English
  const r3 = (await mw(
    new Request("http://example.com/", {
      headers: { Accept: "text/html", Cookie: "bj_locale=en", "Accept-Language": "ar" },
    }),
    { params: {}, locals: {} } as never,
    next,
  )) as Response;
  expect(r3.status).toBe(200);
});

test("dynamic i18n.pages emit real expanded hreflang per rendered request, and bj_locale Secure uses trusted-proxy client.proto (not NODE_ENV or raw headers)", async () => {
  const loc = createI18n({
    locales: ["en", "ar"] as const,
    defaultLocale: "en",
    prefix: "as-needed",
    messages: { en: { title: "Shop" }, ar: { title: "سوق" } },
  });

  // 1. Dynamic page definition omits unexpanded [id] from static Page.meta and injects real hreflang on render
  const dynPages = loc.pages([
    {
      path: "/products/[id]/",
      page: (_l, f) => ({
        meta: { title: f("title") },
        render: async (ctx) => ({
          meta: { title: `Item ${ctx.params.id}` },
          body: (await import("preact")).h("h1", null, String(ctx.params.id)),
        }),
      }),
    },
    {
      path: "/plain/[slug]/",
      page: (_l, f) => ({
        meta: { title: f("title") },
        render: async (ctx) => (await import("preact")).h("h1", null, String(ctx.params.slug)),
      }),
    },
  ]);
  const dynMeta = dynPages[0]!.meta;
  expect(typeof dynMeta === "object" ? dynMeta.alternates?.languages : undefined).toBeUndefined();

  // Render EN /products/mug/ and AR /ar/products/mug/
  const enView = (await dynPages[0]!.render!({
    request: new Request("https://shop.example/products/mug/"),
    params: { id: "mug" },
  } as any)) as any;
  expect(enView.meta.title).toBe("Item mug");
  expect(enView.meta.alternates.languages).toEqual({
    en: "/products/mug/",
    ar: "/ar/products/mug/",
    "x-default": "/products/mug/",
  });

  const arView = (await dynPages[1]!.render!({
    request: new Request("https://shop.example/ar/products/mug/"),
    params: { id: "mug" },
  } as any)) as any;
  expect(arView.meta.alternates.languages).toEqual({
    en: "/products/mug/",
    ar: "/ar/products/mug/",
    "x-default": "/products/mug/",
  });

  // Plain JSX return gets wrapped in View with real hreflang too
  const plainView = (await dynPages[2]!.render!({
    request: new Request("https://shop.example/plain/tea/"),
    params: { slug: "tea" },
  } as any)) as any;
  expect(plainView.meta.alternates.languages).toEqual({
    en: "/plain/tea/",
    ar: "/ar/plain/tea/",
    "x-default": "/plain/tea/",
  });

  // 2. bj_locale is always Secure except in the dev server over plain HTTP (never decided from NODE_ENV or req.url)
  const { handle: mw } = loc.middleware();
  const { runRequestScope } = await import("../src/core/request-scope");
  const prevEnv = Bun.env.NODE_ENV;
  Bun.env.NODE_ENV = "production";
  try {
    // Production server over plain HTTP -> ALWAYS Secure
    const cProd = new Bun.CookieMap();
    const prodReq = new Request("http://127.0.0.1:4381/ar/products/mug/?bj_locale=ar");
    await runRequestScope({ request: prodReq, locals: {}, dev: false, siteOrigin: null }, () =>
      mw(prodReq, { cookies: cProd, locals: {} }, async () => new Response("ok")),
    );
    expect(cProd.toSetCookieHeaders()[0]).toContain("Secure");

    // Dev server over plain HTTP (without https Site.origin) -> NOT Secure
    const cDevHttp = new Bun.CookieMap();
    const devReq = new Request("http://127.0.0.1:4381/ar/products/mug/?bj_locale=ar");
    await runRequestScope({ request: devReq, locals: {}, dev: true, siteOrigin: null }, () =>
      mw(devReq, { cookies: cDevHttp, locals: {} }, async () => new Response("ok")),
    );
    expect(cDevHttp.toSetCookieHeaders()[0]).not.toContain("Secure");
  } finally {
    if (prevEnv === undefined) delete Bun.env.NODE_ENV;
    else Bun.env.NODE_ENV = prevEnv;
  }
});

test("i18n.middleware() obeys Site.trailingSlash: false without repeating trailingSlash in createI18n()", async () => {
  const { createTestApp } = await import("../src/server/test-helpers");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "bj-i18n-noslash-"));
  try {
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from ${JSON.stringify(join(import.meta.dir, "../src/index.tsx"))};
import { createI18n } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/i18n.ts"))};
const i18n = createI18n({
  locales: ["en", "de"] as const,
  defaultLocale: "en",
  prefix: "always",
  messages: { en: { title: "Home" }, de: { title: "Start" } },
});
export default {
  trailingSlash: false,
  middleware: i18n.middleware(),
  pages: i18n.pages([{ path: "/", page: (_l, f) => ({ meta: { title: f("title") }, body: <h1>{f("title")}</h1> }) }]),
} satisfies Site;
`,
    );
    using app = await createTestApp(dir);
    const rAuto = await app.get("/", { headers: { "Accept-Language": "de-DE,de;q=0.9" } });
    expect(rAuto.status).toBe(307);
    expect(rAuto.headers.get("location")).toBe("/de");
    const rSwitch = await app.get("/de?bj_locale=de");
    expect(rSwitch.status).toBe(307);
    expect(rSwitch.headers.get("location")).toBe("/de");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
