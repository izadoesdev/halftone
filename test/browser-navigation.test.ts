/** @jsxImportSource preact */
import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { publish } from "../src/build/build";
import { decodeEntities } from "../src/core/entities";
import { bootstrap } from "../src/build/bootstrap";
import { softNavRedirect } from "../src/render/navigation";
import { start } from "../src/server/serve";
import { launchChrome } from "./_chrome";
import { CHROMIUM_BIN, linkDirSync, rmSafe, skipIfNoChromium } from "./_platform";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");
const fixturePng = join(import.meta.dir, "fixture.png");

function makeSite(prefix: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(import.meta.dir, `.${prefix}-`));
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  linkDirSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: prefix, private: true, type: "module" }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

describe("Browser, hydration, and navigation regressions", () => {
  test("#2: softNavRedirect signals 307/308 method preservation via X-Bloodjet-Nav", () => {
    const softReq = new Request("http://localhost/post", { method: "POST", headers: { "X-Bloodjet-Nav": "1" } });
    const r308 = softNavRedirect(new Response(null, { status: 308, headers: { Location: "/post/" } }), softReq);
    expect(r308.status).toBe(204);
    expect(r308.headers.get("x-bloodjet-redirect")).toBe("/post/");
    expect(r308.headers.get("x-bloodjet-nav")).toBe("308");

    const r307 = softNavRedirect(new Response(null, { status: 307, headers: { Location: "/post/" } }), softReq);
    expect(r307.status).toBe(204);
    expect(r307.headers.get("x-bloodjet-nav")).toBe("307");

    const r303 = softNavRedirect(new Response(null, { status: 303, headers: { Location: "/done/" } }), softReq);
    expect(r303.status).toBe(204);
    expect(r303.headers.get("x-bloodjet-nav")).toBe("1");
  });

  test("#3, #5, #10, #16, #17: action Set-Cookie on redirect, streaming loading notFound, Defer soft-nav parity, a personal part with a <divider> as fallback, thrown redirect softNavRedirect", async () => {
    const dir = makeSite("nav-srv", {
      "site.tsx": `/** @jsxImportSource preact */
import { Defer, notFound, personal, redirect, unauthorized, type Layout, type Site } from "${repoRoot}/src/index.tsx";
import { formAction } from "${repoRoot}/src/batteries/forms.ts";
import { Form } from "${repoRoot}/src/render/navigation.tsx";

const Shell: Layout = ({ children }) => <div id="shell"><main>{children}</main></div>;
const Hello = personal("nav-hello", () => <span id="p-ok">HELLO</span>);

export default {
  navigation: { prefetch: false },
  layout: Shell,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
    {
      path: "/login/",
      meta: { title: "Login" },
      render: () => <Form method="post" action="/login/"><input name="u" value="alice" /><button type="submit">Go</button></Form>,
      action: formAction(async (raw) =>
        redirect("/whoami/", 303, { "Set-Cookie": \`session_user=\${String(raw.u ?? "anon")}; HttpOnly; Path=/; SameSite=Lax\` }),
      ),
    },
    {
      path: "/whoami/",
      meta: { title: "Who" },
      render: ({ cookies }) => <div id="who">{cookies.get("session_user") ?? "ANON"}</div>,
    },
    {
      path: "/loading-404/",
      meta: { title: "L404" },
      loading: <div id="spin">Loading</div>,
      async render() {
        await Bun.sleep(10);
        return notFound;
      },
    },
    {
      path: "/loading-401-throw/",
      meta: { title: "L401" },
      loading: <div id="spin">Loading</div>,
      async render() {
        await Bun.sleep(10);
        throw unauthorized;
      },
    },
    {
      path: "/defer-reject/",
      meta: { title: "DR" },
      render: () => (
        <Defer fallback={<p>wait</p>}>
          {async () => {
            await Bun.sleep(10);
            throw new Error("boom");
          }}
        </Defer>
      ),
    },
    {
      path: "/defer-ext-redir/",
      meta: { title: "DER" },
      render: () => (
        <Defer fallback={<p>wait</p>}>
          {async () => {
            await Bun.sleep(10);
            throw redirect("https://example.com/oauth", 303);
          }}
        </Defer>
      ),
    },
    {
      path: "/personal-div/",
      meta: { title: "PD" },
      body: (
        <div>
          <Hello fallback={<divider>Loading...</divider> as any} />
          <footer id="page-footer">FOOTER_SURVIVES</footer>
        </div>
      ),
    },
  ],
} satisfies Site;
`,
    });
    try {
      await publish(dir);
      using srv = await start(dir, 0);
      const origin = srv.url.origin;

      // #3: Set-Cookie preserved on X-Bloodjet-Form: html and X-Bloodjet-Form: 1
      const [, token] = /name="_token" value="([^"]+)"/.exec(await (await fetch(`${origin}/login/`)).text())!;
      for (const mode of ["html", "1"]) {
        const res = await fetch(`${origin}/login/`, {
          method: "POST",
          headers: {
            "X-Bloodjet-Form": mode,
            Origin: origin,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: `u=alice&_token=${mode}${token}`,
        });
        expect(res.status).toBe(200);
        expect(res.headers.getSetCookie().join(";")).toContain("session_user=alice");
        expect(await res.json()).toEqual({ ok: true, redirect: "/whoami/" });
      }

      // #5: Streaming loading.tsx returning/throwing status symbol renders HTML fragment, never raw <!doctype html>
      for (const p of ["/loading-404/", "/loading-401-throw/"]) {
        const html = decodeEntities(await (await fetch(`${origin}${p}`, { headers: { Accept: "text/html" } })).text());
        expect(html.match(/<!doctype/gi)).toHaveLength(1);
        expect(html).toContain('id="status-page"');
      }

      // #10: Rejected <Defer> without error prop returns 200 on both direct GET and soft nav
      const direct = await fetch(`${origin}/defer-reject/`);
      expect(direct.status).toBe(200);
      await direct.text();
      const soft = await fetch(`${origin}/defer-reject/`, {
        headers: { "X-Bloodjet-Nav": "1", Accept: "text/html" },
      });
      expect(soft.status).toBe(200);
      await soft.text();

      // #16: A personal part with a <divider> as fallback on soft-nav preserves following siblings
      const pdRes = await fetch(`${origin}/personal-div/`, {
        headers: { "X-Bloodjet-Nav": "1", Accept: "text/html" },
      });
      const pdHtml = await pdRes.text();
      expect(pdHtml).toContain("HELLO");
      expect(pdHtml).toContain("FOOTER_SURVIVES");

      // #17: a redirect thrown from <Defer> comes as a late part, which the open page follows, also when it waits for all
      const extRes = await fetch(`${origin}/defer-ext-redir/`, {
        headers: { "X-Bloodjet-Nav": "1", "X-Bloodjet-Parts": "0", Accept: "text/html" },
        redirect: "manual",
      });
      expect(extRes.status).toBe(200);
      expect(await extRes.text()).toMatch(
        /<template data-defer="[^"]+" data-leads-to="https:\/\/example\.com\/oauth">/,
      );
    } finally {
      await rmSafe(dir);
    }
  });

  test("#6, #7, #12, #14: client Image & prop image rewrite, lazy island isConnected guard, custom assetPrefix, protocol-relative remote Image", async () => {
    // #7: bootstrap emits isConnected guards for lazy islands
    const mods = bootstrap(
      "/app/.bloodjet.js",
      [{ path: "/app/src/Vis.tsx", mode: "visible" }],
      false,
      undefined,
      true,
    );
    const lazy = mods["/app/.bloodjet.js.0.js"]!;
    expect(lazy).toContain("if(!s.isConnected)return;");

    // #6, #12, #14: build with static image prop, client <Image>, custom assetPrefix, and // remote image
    const dir = makeSite("nav-img-pref", {
      "src/PropImg.tsx": `"use client";
export const hydrate = "load";
export default function PropImg({ img }: { img: string }) {
  return <img id="p-img" src={img} width={100} height={100} alt="Prop" />;
}
`,
      "src/ClientImg.tsx": `"use client";
export const hydrate = "load";
import { Image } from "bloodjet";
import hero from "../hero.png";
export default function ClientImg() {
  return <Image id="c-img" src={hero as any} width={100} height={100} alt="Client" />;
}
`,
      "site.tsx": `/** @jsxImportSource preact */
import { Image, type Site } from "${repoRoot}/src/index.tsx";
import hero from "./hero.png";
import PropImg from "./src/PropImg.tsx";
import ClientImg from "./src/ClientImg.tsx";

export default {
  navigation: { prefetch: false },
  assetPrefix: "/assets/",
  images: { remoteOrigins: ["https://cdn.example.com"] },
  pages: [
    {
      path: "/",
      meta: { title: "Home" },
      body: (
        <div>
          <PropImg img={hero} />
          <ClientImg />
          <Image src="//cdn.example.com/photo.jpg" width={400} height={300} alt="Remote" />
        </div>
      ),
    },
  ],
} satisfies Site;
`,
    });
    try {
      copyFileSync(fixturePng, join(dir, "hero.png"));
      await publish(dir);
      const html = await Bun.file(join(dir, "dist/index.html")).text();
      // #6: data-props has the address of the picture under assetPrefix
      expect(html).not.toContain("/_bloodjet/hero-");
      const [hero] = /\/assets\/hero-\w+\.png/.exec(html.slice(html.indexOf("data-props")))!;
      expect(await Bun.file(join(dir, "dist", hero)).exists()).toBe(true);
      // #6: client <Image> omits <picture> wrapper on SSR so hydration matches
      expect(html).not.toContain("<picture>");
      // #14: protocol-relative URL normalized to https:// in remote image route query
      expect(html).toContain("https%3A%2F%2Fcdn.example.com%2Fphoto.jpg");
      // #12: nav bundle includes custom assetPrefix "/assets/"
      const navSrc = /<script[^>]*src="([^"]+)"[^>]*data-bj-nav/.exec(html)?.[1];
      expect(navSrc).toStartWith("/assets/");
      const navJs = await Bun.file(join(dir, "dist", navSrc!)).text();
      expect(navJs).toContain('assetPrefix:"/assets/"');
    } finally {
      await rmSafe(dir);
    }
  });

  test.skipIf(skipIfNoChromium("browser-navigation"))(
    "real Chromium E2E: #2, #4, #8, #9, #11, #12, #13, #15, #18, #19",
    async () => {
      const dir = makeSite("nav-e2e", {
        "site.css": "body { margin: 0; font-family: sans-serif; }\n",
        "sub-layout.css": ".cascade-target { color: rgb(255, 0, 0); }\n",
        "card.module.css": ".card { color: rgb(0, 128, 0); }\n",
        "src/PathReader.tsx": `"use client";
export const hydrate = "load";
import { usePathname, useSearchParams } from "${repoRoot}/src/render/navigation.tsx";
export default function PathReader() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  return <div id="path-reader" data-pathname={pathname} data-search={search}>{pathname}?{search}</div>;
}
`,
        "src/LayoutCounter.tsx": `"use client";
export const hydrate = "load";
import { useState } from "preact/hooks";
export default function LayoutCounter() {
  const [n, setN] = useState(0);
  return <button id="layout-cnt" onClick={() => setN(n + 1)}>Layout {n}</button>;
}
`,
        "src/FormBinder.tsx": `"use client";
export const hydrate = "load";
import { useEffect, useRef } from "preact/hooks";
import { enhanceForm } from "${repoRoot}/src/client/forms-client.ts";
export default function FormBinder({ opt }: { opt?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    return enhanceForm(
      ref.current?.parentElement ?? document,
      opt
        ? {
            onOptimistic() {
              const el = document.getElementById("opt-status");
              if (el) el.textContent = "OPT";
              return () => {
                if (el) el.textContent = "ROLLED_BACK";
              };
            },
          }
        : undefined,
    );
  }, []);
  return <div ref={ref} style="display:none" />;
}
`,
        "src/InnerWidget.tsx": `"use client";
export const hydrate = "load";
import { useState } from "preact/hooks";
export default function InnerWidget() {
  const [n, setN] = useState(0);
  return <button type="button" id="inner-w" onClick={() => setN(n + 1)}>W {n}</button>;
}
`,
        "site.tsx": `/** @jsxImportSource preact */
import { redirect, withStyle, type Layout, type Site } from "${repoRoot}/src/index.tsx";
import { fail, formAction } from "${repoRoot}/src/batteries/forms.ts";
import { Form } from "${repoRoot}/src/render/navigation.tsx";
import { revalidate } from "${repoRoot}/src/batteries/cache.ts";
import cardStyles from "./card.module.css";
import PathReader from "./src/PathReader.tsx";
import LayoutCounter from "./src/LayoutCounter.tsx";
import FormBinder from "./src/FormBinder.tsx";
import InnerWidget from "./src/InnerWidget.tsx";

const items = ["initial"];
let postCount = 0;

const Shell: Layout = ({ children }) => (
  <div>
    <LayoutCounter />
    <nav>
      <a id="l-home" href="/">Home</a>
      <a id="l-cascade" href="/cascade/">Cascade</a>
      <a id="l-redir" href="/old/">Old</a>
      <a id="l-settings" href="/settings/">Settings</a>
      <a id="l-list" href="/list/">List</a>
      <a id="l-add" href="/add/">Add</a>
      <a id="l-post308" href="/post-308/">Post308</a>
      <a id="l-wform" href="/wform/">WForm</a>
    </nav>
    <main>{children}</main>
  </div>
);

const SubLayout: Layout = withStyle(({ children }) => <section>{children}</section>, "./sub-layout.css");

export default {
  navigation: { prefetch: false, staleTimeMs: 30_000, viewTransitions: true },
  darkMode: true,
  assetPrefix: "/assets/",
  style: "./site.css",
  layout: Shell,
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Home" },
      body: <div class={\`cascade-target \${cardStyles.card}\`}>Home</div>,
    },
    {
      path: "/cascade/",
      meta: { title: "Cascade" },
      layout: SubLayout,
      body: <div id="cascade-box" class={\`cascade-target \${cardStyles.card}\`}>Box</div>,
    },
    {
      path: "/old/",
      render: () => redirect("/new/?tab=profile", 303),
    },
    {
      path: "/new/",
      meta: { title: "New" },
      render: () => <PathReader />,
    },
    {
      path: "/settings/",
      meta: { title: "Settings" },
      body: <div id="p-settings"><button id="tg" data-theme-toggle>Theme</button></div>,
    },
    {
      path: "/list/",
      meta: { title: "List" },
      revalidate: 60,
      render: () => <ul id="items">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>,
    },
    {
      path: "/add/",
      meta: { title: "Add" },
      render: () => (
        <div>
          <FormBinder />
          <Form method="post" action="/add/"><input name="t" value="added" /><button id="add-go" type="submit">Add</button></Form>
        </div>
      ),
      action: formAction(async (raw) => {
        items.push(String(raw.t ?? ""));
        await revalidate("/list/");
        return redirect("/list/", 303);
      }),
    },
    {
      path: "/post-308/",
      meta: { title: "Post308" },
      render: () => (
        <div>
          <span id="p308-n">{postCount}</span>
          <Form method="post" action="/post-308"><input name="m" value="hi" /><button id="p308-go" type="submit">Send</button></Form>
        </div>
      ),
      action: formAction(async () => {
        postCount++;
        return redirect("/post-308/", 303);
      }),
    },
    {
      path: "/wform/",
      meta: { title: "WForm" },
      render: ({ result }: { result?: { errors?: Record<string, string[]>; values?: Record<string, string> } }) => (
        <div>
          <FormBinder opt />
          <div id="opt-status">IDLE</div>
          <Form method="post" action="/wform/"><input name="email" value={String(result?.values?.email ?? "")} />{result?.errors?.email?.[0] && <span data-field-error="email">{result.errors.email[0]}</span>}<InnerWidget /><button id="wf-go" type="submit">Go</button></Form>
        </div>
      ),
      action: formAction(async () => fail({ email: "Required" })),
    },
  ],
} satisfies Site;
`,
      });
      try {
        await publish(dir);
        using srv = await start(dir, 0);
        const origin = srv.url.origin;
        const chrome = await launchChrome({ bin: CHROMIUM_BIN! });
        try {
          const tab = await chrome.newTab();
          const ws = new WebSocket(tab.webSocketDebuggerUrl);
          await new Promise<void>((res, rej) => {
            ws.onopen = () => res();
            ws.onerror = rej;
          });
          let seq = 1;
          const send = (method: string, params: Record<string, unknown> = {}) =>
            new Promise<Record<string, unknown>>((res, rej) => {
              const id = seq++;
              const onMsg = (ev: MessageEvent) => {
                const msg = JSON.parse(String(ev.data)) as {
                  id?: number;
                  result?: Record<string, unknown>;
                  error?: unknown;
                };
                if (msg.id !== id) return;
                ws.removeEventListener("message", onMsg);
                if (msg.error) rej(new Error(JSON.stringify(msg.error)));
                else res(msg.result ?? {});
              };
              ws.addEventListener("message", onMsg);
              ws.send(JSON.stringify({ id, method, params }));
            });
          const evalJs = async <T = unknown>(expression: string): Promise<T> =>
            (
              (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result as {
                value: T;
              }
            )?.value;
          const waitFor = async (expr: string, ms = 5000) => {
            const end = Date.now() + ms;
            while (Date.now() < end) {
              if (await evalJs(expr)) return;
              await Bun.sleep(25);
            }
            throw new Error(`waitFor timeout: ${expr}`);
          };
          try {
            await send("Page.enable");
            await send("Page.navigate", { url: `${origin}/` });
            await waitFor("Boolean(window.__bloodjetNav) && Boolean(document.getElementById('layout-cnt'))");

            // #12 + #19: custom assetPrefix + darkMode toggle on /settings/ keeps soft nav & layout state, and toggle works!
            await evalJs(`window.__persist = 1; document.getElementById("layout-cnt").click();`);
            await waitFor(`document.getElementById("layout-cnt").textContent === "Layout 1"`);
            await evalJs(`document.getElementById("l-settings").click()`);
            await waitFor(`location.pathname === "/settings/" && Boolean(document.getElementById("tg"))`);
            expect(await evalJs(`window.__persist`)).toBe(1);
            expect(await evalJs(`document.getElementById("layout-cnt").textContent`)).toBe("Layout 1");
            await evalJs(`document.getElementById("tg").click()`);
            await Bun.sleep(40);
            expect(await evalJs(`document.documentElement.classList.contains("dark")`)).toBe(true);

            // #11: CSS cascade order matches nextStyles (card.module.css green beats sub-layout.css red)
            await evalJs(`document.getElementById("l-cascade").click()`);
            await waitFor(`location.pathname === "/cascade/" && Boolean(document.getElementById("cascade-box"))`);
            expect(await evalJs(`getComputedStyle(document.getElementById("cascade-box")).color`)).toBe(
              "rgb(0, 128, 0)",
            );

            // #9: Redirected soft-nav syncs load island usePathname()/useSearchParams()
            await evalJs(`document.getElementById("l-redir").click()`);
            await waitFor(`location.pathname === "/new/" && Boolean(document.getElementById("path-reader"))`);
            await Bun.sleep(80);
            expect(await evalJs(`document.getElementById("path-reader").dataset.pathname`)).toBe("/new/");
            expect(await evalJs(`document.getElementById("path-reader").dataset.search`)).toBe("tab=profile");

            // #2: 308 redirect on POST form preserves POST & runs action
            await evalJs(`document.getElementById("l-post308").click()`);
            await waitFor(`location.pathname === "/post-308/" && Boolean(document.getElementById("p308-go"))`);
            await evalJs(`document.getElementById("p308-go").click()`);
            await waitFor(`document.getElementById("p308-n").textContent === "1"`);

            // #4: enhanceForm invalidates nav cache before push(url)
            await evalJs(`document.getElementById("l-list").click()`);
            await waitFor(`location.pathname === "/list/" && Boolean(document.getElementById("items"))`);
            await evalJs(`document.getElementById("l-add").click()`);
            await waitFor(`location.pathname === "/add/" && Boolean(document.getElementById("add-go"))`);
            await Bun.sleep(50);
            await evalJs(`document.getElementById("add-go").click()`);
            await waitFor(`location.pathname === "/list/"`);
            await Bun.sleep(80);
            expect(await evalJs(`[...document.querySelectorAll("#items li")].map(x => x.textContent)`)).toEqual([
              "initial",
              "added",
            ]);

            // #13: enhanceForm 422 restores & remounts nested island inside form
            await evalJs(`document.getElementById("l-wform").click()`);
            await waitFor(`location.pathname === "/wform/" && Boolean(document.getElementById("inner-w"))`);
            await Bun.sleep(50);
            await evalJs(`document.getElementById("inner-w").click()`);
            await waitFor(`document.getElementById("inner-w").textContent === "W 1"`);
            await evalJs(`document.getElementById("wf-go").click()`);
            await waitFor(`Boolean(document.querySelector('[data-field-error="email"]'))`);
            await Bun.sleep(50);
            await evalJs(`document.getElementById("inner-w").click()`);
            await waitFor(`document.getElementById("inner-w").textContent === "W 1"`);
            expect(await evalJs(`document.getElementById("opt-status").textContent`)).toBe("ROLLED_BACK");
          } finally {
            ws.close();
          }
        } finally {
          await chrome.close();
        }
      } finally {
        await rmSafe(dir);
      }
    },
    30_000,
  );
});
