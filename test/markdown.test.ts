import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { revalidate } from "../src/server/live";
import { createAgentDetector, htmlToMarkdown, negotiateAccept } from "../src/seo/seo-entry";
import { withoutRandomNames } from "./_platform";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("RFC 9110 Accept negotiation handles q-values, specificity, q=0 exclusion, and wildcards", () => {
  expect(negotiateAccept(null)).toBe("html");
  expect(negotiateAccept("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")).toBe("html");
  expect(negotiateAccept("*/*")).toBe("html");
  expect(negotiateAccept("text/*")).toBe("html");
  expect(negotiateAccept("text/markdown")).toBe("markdown");
  expect(negotiateAccept("text/x-markdown")).toBe("markdown");
  expect(negotiateAccept("text/markdown, text/html;q=0.9")).toBe("markdown");
  expect(negotiateAccept("text/markdown;q=0.9, text/html;q=0.8")).toBe("markdown");
  expect(negotiateAccept("text/html;q=0.9, text/markdown;q=0.5")).toBe("html");
  expect(negotiateAccept("text/markdown;q=0, */*;q=0.8")).toBe("html");
  expect(negotiateAccept("text/markdown;q=0.000, text/html;q=0")).toBe("html");
  expect(negotiateAccept("text/markdown;q=1.5")).toBe("html"); // invalid q > 1 ignored
  expect(negotiateAccept("text/markdown;q=0.1234")).toBe("html"); // > 3 decimal places ignored per RFC 9110
});

test("HTML -> Markdown cleanly converts tables, code, lists, dl, links, images, forms, islands, and data-ai-*", () => {
  const html = `<!doctype html><html><head><title>Guide</title></head><body>
    <nav><a href="/">Skip Nav</a></nav>
    <main>
      <h1>Complete Guide</h1>
      <p>Read <a href="/docs/intro/">Intro</a> and <a href="javascript:alert(1)">Unsafe</a>.</p>
      <div data-ai-ignore><p>Cookie banner noise</p></div>
      <div data-ai-content="Chart summary: revenue +42% YoY"><canvas></canvas></div>
      <p data-ai-only hidden>Agent note: prefer /api/v2 for batch calls.</p>
      <table>
        <thead><tr><th>Name</th><th>Value</th></tr></thead>
        <tbody><tr><td>A | B</td><td>100</td></tr></tbody>
      </table>
      <pre data-language="ts"><code>const x = \`hello\`;\nconsole.log(x);</code></pre>
      <ol start="3">
        <li>Third item<ul><li>Nested bullet</li></ul></li>
        <li>Fourth item</li>
      </ol>
      <dl>
        <div><dt>TTFB</dt><dd>Time to first byte</dd></div>
        <dt>CLS</dt><dd>Cumulative layout shift</dd>
      </dl>
      <figure>
        <picture><source type="image/avif" srcset="/pic.avif"/><img src="/pic.png" alt="Architecture diagram"/></picture>
        <figcaption>System overview</figcaption>
      </figure>
      <img src="/spacer.gif" alt=""/>
      <form method="post" action="/subscribe/">
        <input type="hidden" name="csrf" value="tok"/>
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required/>
        <label>Plan <select name="plan"><option>Free</option><option>Pro</option></select></label>
        <button type="submit">Join</button>
      </form>
      <div data-island="0" data-props='{"secretNoise":true,"count":5}'>
        <p>Live counter value: <strong>5</strong></p>
      </div>
    </main>
  </body></html>`;

  const md = htmlToMarkdown(html, { origin: "https://acme.example", pagePath: "/guide/" });
  expect(md).toContain("# Complete Guide");
  expect(md).not.toContain("Skip Nav");
  expect(md).not.toContain("Cookie banner noise");
  expect(md).toContain("Chart summary: revenue +42% YoY");
  expect(md).toContain("Agent note: prefer /api/v2 for batch calls.");
  expect(md).toContain("[Intro](https://acme.example/docs/intro/)");
  expect(md).toContain("Unsafe");
  expect(md).not.toContain("javascript:");
  expect(md).toContain("| Name | Value |\n| --- | --- |\n| A \\| B | 100 |");
  expect(md).toContain("```ts\nconst x = `hello`;\nconsole.log(x);\n```");
  expect(md).toContain("3. Third item\n   - Nested bullet\n4. Fourth item");
  expect(md).toContain("- **TTFB**: Time to first byte\n- **CLS**: Cumulative layout shift");
  expect(md).toContain("![Architecture diagram](https://acme.example/pic.png)");
  expect(md).toContain("_System overview_");
  expect(md).not.toContain("spacer.gif");
  expect(md).toContain("Form (POST `https://acme.example/subscribe/`):");
  expect(md).toContain("- **Email** (`email`, email, required)");
  expect(md).toContain("- **Plan** (`plan`, select): Free, Pro");
  expect(md).toContain("- Submit: **Join**");
  expect(md).not.toContain("csrf");
  expect(md).toContain("Live counter value: **5**");
  expect(md).not.toContain("secretNoise");

  // Deeply nested hostile HTML never overflows stack
  const hostile = "<div>".repeat(600) + "safe" + "</div>".repeat(600);
  expect(htmlToMarkdown(hostile)).toContain("safe");
});

test("static Markdown twins, negotiation, ETags, HEAD, compression, redirects, and llms.txt work by default", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      meta: { title: { default: "Acme", template: "%s · Acme" }, description: "Fast tools." },
      llms: {
        sections: { "/docs": "Documentation" },
        links: { Optional: [{ title: "Status", url: "https://status.acme.example", description: "Uptime" }] },
      },
      pages: [
        {
          path: "/",
          body: (
            <main>
              <h1>Welcome to Acme</h1>
              <p>Fast and clean.</p>
              <p data-ai-only hidden>For agents: see /llms-full.txt</p>
            </main>
          ),
        },
        {
          path: "/docs/api/",
          meta: { title: "API", description: "HTTP reference." },
          body: <main><h1>API Reference</h1><p>Use GET /items.</p></main>,
        },
        {
          path: "/handwritten/",
          meta: { title: "Handwritten" },
          markdown: "# Custom Twin\\n\\nHand-authored markdown.",
          body: <main><h1>Handwritten</h1></main>,
        },
        {
          path: "/no-md/",
          meta: { title: "No Twin" },
          markdown: false,
          body: <main><h1>HTML Only</h1></main>,
        },
        {
          path: "/no-llms/",
          meta: { title: "Not in llms" },
          llms: false,
          body: <main><h1>Still has twin</h1></main>,
        },
        {
          path: "/private-static/",
          meta: { title: "Hidden", robots: { index: false } },
          body: <main><h1>Noindex page</h1></main>,
        },
        { path: "/404", meta: { title: "Not Found" }, body: <main><h1>404</h1></main> },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const get = (path: string, init?: RequestInit) => fetch(new URL(path, server.url), { redirect: "manual", ...init });

    // Browser gets HTML without data-ai-only, with Link + Vary (no User-Agent since UA detection is off!)
    const htmlRes = await get("/", { headers: { Accept: "text/html,*/*;q=0.8" } });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("vary")).toContain("Accept");
    expect(htmlRes.headers.get("vary")).not.toContain("User-Agent");
    expect(htmlRes.headers.get("link")).toContain('</index.md>; rel="alternate"; type="text/markdown"');
    expect(htmlRes.headers.get("link")).toContain('</llms.txt>; rel="describedby"; type="text/plain"');
    const htmlBody = await htmlRes.text();
    expect(htmlBody).not.toContain("For agents:");

    // Accept: text/markdown on canonical page URL returns Markdown WITHOUT X-Robots-Tag: noindex
    const negRes = await get("/", { headers: { Accept: "text/markdown" } });
    expect(negRes.status).toBe(200);
    expect(negRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(negRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(negRes.headers.get("x-robots-tag")).toBeNull();
    expect(negRes.headers.get("link")).toContain('<https://acme.example/>; rel="canonical"');
    expect(Number(negRes.headers.get("x-markdown-tokens"))).toBeGreaterThan(3);
    expect(negRes.headers.get("etag")).not.toBe(htmlRes.headers.get("etag"));
    const negBody = await negRes.text();
    expect(negBody).toContain("# Welcome to Acme");
    expect(negBody).toContain("For agents: see /llms-full.txt");

    // Conditional 304 + HEAD on Markdown
    const etag = negRes.headers.get("etag")!;
    const notMod = await get("/", { headers: { Accept: "text/markdown", "If-None-Match": etag } });
    expect(notMod.status).toBe(304);
    const headRes = await get("/docs/api.md", { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(headRes.headers.get("x-robots-tag")).toBe("noindex");
    expect(await headRes.text()).toBe("");

    // Explicit .md twin + handwritten twin + canonical 308 redirects
    const hwRes = await get("/handwritten.md");
    expect(hwRes.status).toBe(200);
    expect(await hwRes.text()).toBe("# Custom Twin\n\nHand-authored markdown.\n");

    for (const [from, to] of [
      ["/.md", "/index.md"],
      ["/docs/api/.md", "/docs/api.md"],
      ["/docs/api/index.md", "/docs/api.md"],
    ]) {
      const redir = await get(from);
      expect(redir.status).toBe(308);
      expect(redir.headers.get("location")).toBe(to);
    }

    // Opt-outs: markdown: false & noindex pages have no .md twin and return HTML on Accept: text/markdown
    expect((await get("/no-md.md")).status).toBe(404);
    expect((await get("/private-static.md")).status).toBe(404);
    const htmlOnlyRes = await get("/no-md/", { headers: { Accept: "text/markdown" } });
    expect(htmlOnlyRes.headers.get("content-type")).toContain("text/html");

    // llms.txt & llms-full.txt generated by default following llmstxt.org v2.1
    const llmsTxt = await (await get("/llms.txt")).text();
    expect(llmsTxt).toContain("# Acme");
    expect(llmsTxt).toContain("> Fast tools.");
    expect(llmsTxt).toContain("Base URL: https://acme.example/");
    expect(llmsTxt).toContain("llms-full.txt");
    expect(llmsTxt).toContain("## Documentation\n\n- [API · Acme](https://acme.example/docs/api.md): HTTP reference.");
    expect(llmsTxt).not.toContain("no-llms");
    expect(llmsTxt).not.toContain("no-md");
    expect(llmsTxt).not.toContain("private-static");
    expect(llmsTxt.indexOf("## Optional")).toBeGreaterThan(llmsTxt.indexOf("## Documentation"));

    const llmsFull = await (await get("/llms-full.txt")).text();
    expect(llmsFull).toContain("Source: https://acme.example/docs/api/");
    expect(llmsFull).toContain("# API Reference");
    expect(llmsFull).not.toContain("no-llms");
  }
});

test("private live pages never leak via .md or Accept: text/markdown, Defer awaits full content, and conversion errors fall back to HTML", async () => {
  await write(
    "site.tsx",
    `import { Defer, redirect, type Site } from "bloodjet";
    let sharedVersion = 1;
    export default {
      origin: "https://acme.example",
      middleware(req, { cookies, locals }, next) {
        const pathname = new URL(req.url).pathname;
        const user = cookies.get("user");
        // Middleware always sees the canonical page URL (/app/) for all page forms (/app, /app.md, /app/index.md)
        if (pathname.startsWith("/app/") && !user) return redirect("/login/");
        locals.user = user;
        return next();
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        { path: "/login/", meta: { title: "Login" }, body: <main><h1>Sign in</h1></main> },
        {
          path: "/app/",
          meta: { title: "Dashboard" },
          body: null,
          render: ({ locals }) => (
            <main>
              <h1>Dashboard for {String(locals.user)}</h1>
              <Defer fallback={<p>Loading secrets...</p>}>
                {async () => {
                  await Bun.sleep(10);
                  return <p>Secret token for {String(locals.user)}</p>;
                }}
              </Defer>
            </main>
          ),
        },
        {
          path: "/shows/[city]/",
          meta: { title: "Show" },
          body: null,
          render: ({ params }) => ({
            meta: { title: "Show in " + params.city },
            body: <main><h1>Show in {params.city}</h1></main>,
          }),
        },
        {
          path: "/shared/",
          revalidate: 60,
          meta: { title: "Shared" },
          body: null,
          render: () => <main><h1>Shared v{sharedVersion++}</h1></main>,
        },
        {
          path: "/flaky/",
          meta: { title: "Flaky" },
          markdown: () => { throw new Error("boom"); },
          body: null,
          render: () => <main><h1>Still works as HTML</h1></main>,
        },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  using server = await start(root, 0);
  const get = (path: string, init?: RequestInit) => fetch(new URL(path, server.url), { redirect: "manual", ...init });

  // Unauthenticated access to /app/, /app.md, and /app/ Accept: text/markdown ALL redirect to /login/!
  expect((await get("/app/")).status).toBe(303);
  expect((await get("/app.md")).status).toBe(303);
  expect((await get("/app/", { headers: { Accept: "text/markdown" } })).status).toBe(303);

  // Authenticated Alice vs Bob stay strictly private (no-store, isolated content, full Defer resolved)
  const alice = await get("/app.md", { headers: { Cookie: "user=alice" } });
  expect(alice.status).toBe(200);
  expect(alice.headers.get("cache-control")).toBe("private, no-store");
  expect(alice.headers.get("x-robots-tag")).toBe("noindex");
  const aliceBody = await alice.text();
  expect(aliceBody).toContain("Dashboard for alice");
  expect(aliceBody).toContain("Secret token for alice");

  const bob = await get("/app/", { headers: { Cookie: "user=bob", Accept: "text/markdown" } });
  expect(bob.status).toBe(200);
  expect(bob.headers.get("cache-control")).toBe("private, no-store");
  const bobBody = await bob.text();
  expect(bobBody).toContain("Dashboard for bob");
  expect(bobBody).not.toContain("alice");

  // Dynamic [city].md route works
  const osloMd = await get("/shows/oslo.md");
  expect(osloMd.status).toBe(200);
  expect(await osloMd.text()).toContain("# Show in oslo");

  // Behind ordinary middleware, /shared/ stays private (no-store, no ETag) while still serving & revalidating content
  const shHtml = await get("/shared/");
  const shMd = await get("/shared/", { headers: { Accept: "text/markdown" } });
  const shMd2 = await get("/shared.md");
  expect(shHtml.headers.get("cache-control")).toBe("private, no-store");
  expect(shHtml.headers.get("etag")).toBeNull();
  expect(shMd.headers.get("cache-control")).toBe("private, no-store");
  expect(shMd.headers.get("etag")).toBeNull();
  expect(await shMd.text()).toContain("# Shared v1");
  expect(await shMd2.text()).toContain("# Shared v1");
  expect(shMd2.headers.get("x-robots-tag")).toBe("noindex");
  await revalidate("/shared/");
  const shMdAfter = await get("/shared/", { headers: { Accept: "text/markdown" } });
  expect(await shMdAfter.text()).toContain("# Shared v2");

  // Conversion failure on negotiated Accept: text/markdown falls back seamlessly to HTML!
  const fallback = await get("/flaky/", { headers: { Accept: "text/markdown" } });
  expect(fallback.status).toBe(200);
  expect(fallback.headers.get("content-type")).toContain("text/html");
  expect(await fallback.text()).toContain("Still works as HTML");
  // Explicit .md returns 503 Retry-After: 30 with private, no-store
  const failMd = await get("/flaky.md");
  expect(failMd.status).toBe(503);
  expect(failMd.headers.get("cache-control")).toBe("private, no-store");
});

test("an agent that asks for Markdown where there is none gets the page that a browser gets, with the visitor's own parts", async () => {
  await write(
    "site.tsx",
    `import { personal, type Site } from "bloodjet";
    const Cart = personal("markdown-cart", (_props, { request }) => <b>Cart of {request.headers.get("cookie")}</b>);
    const shop = (
      <main>
        <h1>Shop</h1>
        <Cart fallback={<i>Loading</i>} />
      </main>
    );
    export default {
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
        { path: "/hidden/", meta: { title: "A", robots: "noindex" }, body: null, render: () => shop },
        { path: "/hidden-by-view/", meta: { title: "B" }, body: null, render: () => ({ meta: { robots: "noindex" }, body: shop }) },
        { path: "/broken/", meta: { title: "C" }, body: null, render: () => shop, markdown: () => { throw new Error("no Markdown today"); } },
        { path: "/gone/", meta: { title: "D" }, body: null, render: () => ({ status: 404, headers: { Vary: "Cookie" }, body: shop }) },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  using built = await start(root, 0);
  using inDev = await dev(root, 0, { logBuilds: false });
  for (const { url } of [built, inDev]) {
    const get = async (path: string, Accept: string) => {
      const res = await fetch(new URL(path, url), { headers: { Accept, Cookie: "user=ann" } });
      const [type, vary, link] = ["content-type", "vary", "link"].map((name) => res.headers.get(name) ?? "");
      return { status: res.status, type, vary: vary.split(", "), link, text: withoutRandomNames(await res.text()) };
    };
    for (const path of ["/hidden/", "/hidden-by-view/", "/broken/"]) {
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        const agent = await get(path, "text/markdown");
        expect(agent.type).toContain("text/html");
        expect(agent.text).toContain("Cart of user=ann");
        expect(agent.vary).toContain("Accept");
        // A hidden page has no .md, so nothing may link to one.
        expect(agent.link.includes(".md")).toBe(path === "/broken/");
        const logged = errors.mock.calls.filter((args) => args.join(" ").includes("no Markdown today"));
        expect(logged).toHaveLength(path === "/broken/" ? 1 : 0);
        expect(await get(path, "text/html")).toEqual(agent);
      } finally {
        errors.mockRestore();
      }
    }
    // Each form of one address names what decided it, whatever its status, and keeps what the page itself names.
    for (const [accept, type] of [
      ["text/html", "text/html"],
      ["text/markdown", "text/markdown"],
    ]) {
      const gone = await get("/gone/", accept);
      expect(gone.status).toBe(404);
      expect(gone.type).toContain(type);
      expect(gone.vary).toEqual(expect.arrayContaining(["Accept", "Cookie"]));
    }
  }
});

test("opt-in UA detection serves AI agents Markdown while Googlebot, training bots, and browsers ALWAYS get HTML", async () => {
  const detector = createAgentDetector(true)!;
  expect(detector("ChatGPT-User/1.0")).toBe(true);
  expect(detector("Claude-User/1.0")).toBe(true);
  expect(detector("OAI-SearchBot/1.4")).toBe(true);
  expect(detector("PerplexityBot/1.0")).toBe(true);
  expect(detector("Mozilla/5.0 (compatible; Googlebot/2.1)")).toBe(false);
  expect(detector("Mozilla/5.0 (compatible; Bingbot/2.0)")).toBe(false);
  expect(detector("GPTBot/1.4")).toBe(false);
  expect(detector("ClaudeBot/1.0")).toBe(false);
  expect(detector("CCBot/2.0")).toBe(false);
  expect(detector("Mozilla/5.0 Chrome/130.0")).toBe(false);

  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      markdown: { userAgentDetection: true },
      llms: { full: false },
      pages: [{ path: "/", meta: { title: "Home" }, body: <main><h1>Hello</h1></main> }],
    } satisfies Site;`,
  );
  await publish(root);
  using server = await start(root, 0);
  const get = (path: string, ua: string) =>
    fetch(new URL(path, server.url), { headers: { "User-Agent": ua, Accept: "text/html,*/*;q=0.8" } });

  const agentRes = await get("/", "ChatGPT-User/1.0");
  expect(agentRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
  expect(agentRes.headers.get("vary")).toContain("User-Agent");

  const gbotRes = await get("/", "Mozilla/5.0 (compatible; Googlebot/2.1)");
  expect(gbotRes.headers.get("content-type")).toContain("text/html");

  // llms: { full: false } actually omits /llms-full.txt (unlike Agentside!)
  expect((await fetch(new URL("/llms.txt", server.url))).status).toBe(200);
  expect((await fetch(new URL("/llms-full.txt", server.url))).status).toBe(404);
});

test("literal HTML in headings/text/llms.txt is escaped while code blocks stay verbatim, and HTML head emits <link rel=alternate>", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      meta: { title: 'Home "q" & <b>', description: "Generics like Array<T> stay visible." },
      pages: [
        {
          path: "/",
          body: (
            <main>
              <h1>{"<script>"}</h1>
              <p>{"Use Array<T> instead of <b>raw</b>."}</p>
              <pre data-language="ts"><code>{"const x: Array<T> = []; // <script> stays verbatim"}</code></pre>
            </main>
          ),
        },
        {
          path: "/secret/",
          meta: { title: "Secret", robots: { index: false } },
          body: <main><h1>Secret</h1></main>,
        },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  using server = await start(root, 0);

  // HTML <head> includes <link rel="alternate" type="text/markdown"> for static hosts that drop HTTP Link headers
  const homeHtml = await (await fetch(new URL("/", server.url))).text();
  expect(homeHtml).toContain('<link rel="alternate" type="text/markdown" href="https://acme.example/index.md"/>');
  const secretHtml = await (await fetch(new URL("/secret/", server.url))).text();
  expect(secretHtml).toContain("<h1>Secret</h1>");
  expect(secretHtml).not.toContain('type="text/markdown"');

  // Markdown escapes literal HTML in prose/headings while keeping code blocks verbatim!
  const md = await (await fetch(new URL("/index.md", server.url))).text();
  expect(md).toContain("# &lt;script>");
  expect(md).toContain("Array&lt;T> instead of &lt;b>raw&lt;/b>");
  expect(md).toContain("const x: Array<T> = []; // <script> stays verbatim");

  // llms.txt escapes literal HTML in titles & descriptions
  const llms = await (await fetch(new URL("/llms.txt", server.url))).text();
  expect(llms).toContain('# Home "q" & &lt;b>');
  expect(llms).toContain("> Generics like Array&lt;T> stay visible.");
  expect(llms).toContain('- [Home "q" & &lt;b>](https://acme.example/index.md)');
});

test("middleware guards both static and live pages (and their .md twins), and omits llms-full.txt by default", async () => {
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      middleware(req, _ctx, next) {
        if (req.headers.get("authorization") !== "Bearer ok") return unauthorized;
        return next();
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Guarded Static" }, body: <main><h1>Guarded</h1></main> },
        {
          path: "/account/",
          meta: { title: "Account", robots: { index: false } },
          body: null,
          render: () => <main><h1>Private Account</h1></main>,
        },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  using server = await start(root, 0);

  // Full-site middleware guards static "/" & "/index.md" as well as live "/account/" & "/account.md"
  expect((await fetch(new URL("/", server.url))).status).toBe(401);
  expect((await fetch(new URL("/index.md", server.url))).status).toBe(401);
  expect((await fetch(new URL("/account/", server.url))).status).toBe(401);
  expect((await fetch(new URL("/account.md", server.url))).status).toBe(401);
  expect((await fetch(new URL("/account/", server.url), { headers: { Accept: "text/markdown" } })).status).toBe(401);
  // llms-full.txt is omitted by default when Site.middleware is set
  expect((await fetch(new URL("/llms-full.txt", server.url), { headers: { Authorization: "Bearer ok" } })).status).toBe(
    404,
  );
  const sitemap = await fetch(new URL("/sitemap.xml", server.url), { headers: { Authorization: "Bearer ok" } });
  expect(sitemap.status).toBe(200);
  expect(await sitemap.text()).not.toContain("<loc>");
});

test("sites with markdown: false never load src/markdown.ts or src/llms.ts during build", async () => {
  await write(
    "site.tsx",
    `export default {
      markdown: false,
      pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }],
    };`,
  );
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { compile } from ${JSON.stringify(import.meta.dir + "/../src/build/build.tsx")};
       await compile(${JSON.stringify(root)});
       console.log(JSON.stringify(Object.keys(require.cache).filter((k) => k.endsWith("src/build/build.tsx") || k.includes("markdown") || k.includes("llms")).map((k) => k.split("src/").pop())));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim())).toEqual(["build/build.tsx"]);
});

test("htmlToMarkdown preserves image inside link without double-escaping and never hangs on malformed slash attributes", () => {
  const md = htmlToMarkdown(
    '<main><a href="/product/x"><img src="https://x.test/a.png" alt="Tee" />Tee [XL]</a></main>',
  );
  expect(md).toBe("[![Tee](https://x.test/a.png)Tee \\[XL\\]](/product/x)\n");
});

test("htmlToMarkdown handles malformed tags like <div /a>, stray slashes, prototype attrs, and adversarial scaling in linear time", () => {
  const tricky = [
    "<div /a>hello</div>",
    "<div /a/b/c=1>text</div>",
    "<div ///>x</div>",
    "<div /",
    "<div =foo>bar</div>",
    "<div ===>",
    "<div constructor='x' toString='y' __proto__='z'>safe</div>",
    "<a href='https://acme.example'>" + "![" + "](a".repeat(2000) + "</a>",
    "<YouTubeGrid href='https://example.com/'/>after",
    "<!-- unclosed comment",
    "<script>unclosed script",
    "<><<>></><<div / / />>ok",
  ];
  for (const input of tricky) {
    const out = htmlToMarkdown(input);
    expect(typeof out).toBe("string");
  }
  expect(htmlToMarkdown("<div /a>hello</div>")).toContain("hello");
  expect(htmlToMarkdown("<div constructor='x' toString='y'>safe</div>")).toContain("safe");

  // Linear-time scaling check on adversarial repeated raw tags, stray slashes, and nested ARIA tables
  const measureMs = (html: string) => {
    const t0 = performance.now();
    htmlToMarkdown(html);
    return performance.now() - t0;
  };
  const smallScripts = "<script>var x=1;</script>".repeat(500);
  const largeScripts = "<script>var x=1;</script>".repeat(5000);
  const tSmall = Math.max(0.5, measureMs(smallScripts));
  const tLarge = measureMs(largeScripts);
  expect(tLarge).toBeLessThan(Math.max(250, tSmall * 40));

  const deepAria = '<div role="table"><div role="row"><div role="cell">x</div>'.repeat(200) + "</div>".repeat(600);
  expect(measureMs(deepAria)).toBeLessThan(200);
});

test("a < that starts no tag is text, and takes nothing of the page with it", () => {
  const read = (text: string) => htmlToMarkdown(`<main><p>${text}</p><p>Second</p></main>`);
  expect(read("We <3 our users.")).toBe("We &lt;3 our users.\n\nSecond\n");
  expect(read("if n <5 call <b>us</b>")).toBe("if n &lt;5 call **us**\n\nSecond\n");
  expect(read("a <-b <:c <= d << e")).toBe("a &lt;-b &lt;:c &lt;= d &lt;< e\n\nSecond\n");
});

test("a letter that is longer in lower case moves nothing in the head and after it", () => {
  const html = `<head><meta name="description" content="İİİ"><title>İstanbul</title></head><main><p>İİ</p><textarea>x</textarea><p>Son</p></main>`;
  expect(htmlToMarkdown(html)).toBe("# İstanbul\n\nİİ\n\nSon\n");
});

test("code that shows a head keeps all of it, also in a part for one visitor", () => {
  const head = "<head><script>let a = 1;</script></head>";
  const page = "# Title\n\n`let a = 1;`\n";
  expect(htmlToMarkdown(`<h1>Title</h1><code>${head}</code>`)).toBe(page);
  const sections = [
    { own: "<h1>Title</h1><code>", foreign: head },
    { own: "</code>", foreign: "" },
  ];
  expect(htmlToMarkdown(sections)).toBe(page);
});

test("a comment ends where a browser ends it", () => {
  const read = (comment: string) => htmlToMarkdown(`<main><p>a${comment}b</p></main>`);
  for (const comment of [
    "<!---->",
    "<!-->",
    "<!--->",
    "<!-- x --!>",
    "<!-- - -- > --->",
    "<!--!-->",
    "<!--!> x -->",
    "<!---!> x -->",
    "<!----!>",
  ]) {
    expect(read(comment)).toBe("ab\n");
  }
  expect(read("<!-- <!-- x --> y -->")).toBe("a y -->b\n");
  expect(read("<!-- never closed --")).toBe("a\n");
});

test("htmlToMarkdown does not double-escape backticks, backslashes, brackets, or code spans inside links", () => {
  const html = `<main>
    <p><a href="https://acme.example/a">Use \`foo\` and [bar]</a></p>
    <p><a href="https://acme.example/b"><code>arr[0] + a\\b</code></a></p>
    <p><a href="https://acme.example/c"><strong>Read [docs]</strong> and <img src="/p.png" alt="Logo"/></a></p>
    <a href="https://acme.example/card"><h3>Card \`v1\` [beta]</h3><p>Details</p></a>
  </main>`;
  const md = htmlToMarkdown(html, { origin: "https://acme.example" });
  expect(md).toContain("[Use \\`foo\\` and \\[bar\\]](https://acme.example/a)");
  expect(md).not.toContain("\\\\`");
  expect(md).toContain("[`arr[0] + a\\b`](https://acme.example/b)");
  expect(md).not.toContain("arr\\[0\\]");
  expect(md).toContain("[**Read \\[docs\\]** and ![Logo](https://acme.example/p.png)](https://acme.example/c)");
  expect(md).toContain("### [Card \\`v1\\` \\[beta\\]](https://acme.example/card)");
});

test("middleware for other addresses leaves distinct ETags and 304 Not Modified on anonymous shared pages", async () => {
  await write(
    "site.tsx",
    `import type { Middleware, Site } from "bloodjet";
    const handle: Middleware = () => new Response(null, { status: 401 });
    export default {
      origin: "https://example.com",
      middleware: { match: ({ path }) => path.startsWith("/members/"), handle },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        {
          path: "/shared/",
          revalidate: 60,
          meta: { title: "Shared" },
          body: null,
          render: () => <main><h1>Shared public</h1></main>,
        },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  using server = await start(root, 0);
  const get = (path: string, init?: RequestInit) => fetch(new URL(path, server.url), { redirect: "manual", ...init });

  const shHtml = await get("/shared/");
  const shMd = await get("/shared/", { headers: { Accept: "text/markdown" } });
  const htmlTag = shHtml.headers.get("etag");
  const mdTag = shMd.headers.get("etag");
  expect(htmlTag).toBeTruthy();
  expect(mdTag).toBeTruthy();
  expect(htmlTag).not.toBe(mdTag);

  const html304 = await get("/shared/", { headers: { "If-None-Match": htmlTag! } });
  expect(html304.status).toBe(304);
  const md304 = await get("/shared/", { headers: { Accept: "text/markdown", "If-None-Match": mdTag! } });
  expect(md304.status).toBe(304);
});

test("htmlToMarkdown preserves nested list indentation inside wrapper elements like comment threads", () => {
  const html = `<!doctype html><html><body><main>
    <ul>
      <li class="comment">
        <div class="meta"><a href="/u/pg">pg</a> 1h ago</div>
        <div class="body">
          <div class="text"><p>Top comment</p></div>
          <ul class="nested">
            <li class="comment">
              <div class="meta"><a href="/u/dang">dang</a> 30m ago</div>
              <div class="body">
                <p>Nested reply</p>
                <ol>
                  <li>Deep ordered item</li>
                </ol>
              </div>
            </li>
          </ul>
        </div>
      </li>
    </ul>
  </main></body></html>`;
  const md = htmlToMarkdown(html, { origin: "https://hn.example", pagePath: "/item/1" });
  expect(md).toContain(
    "- [pg](https://hn.example/u/pg) 1h ago\n\n  Top comment\n  - [dang](https://hn.example/u/dang) 30m ago\n\n    Nested reply\n    1. Deep ordered item",
  );
});

test("htmlToMarkdown keeps accessible tables, item headings and ordered nesting, and drops anchor clutter", () => {
  const md = htmlToMarkdown(
    `<main><h1>Deploy<br><a href="#deploy" aria-label="Link to Deploy"><svg></svg></a></h1>
    <h2 id="t"><a href="#t">Targets</a></h2><h2>Next<a href="#next">#</a></h2>
    <div role="region" tabindex="0"><table role="table"><tr><th>Target</th></tr><tr><td>docker</td></tr></table></div>
    <details><summary>Menu</summary><nav><a href="/">Home</a></nav></details>
    <details><summary>Why?</summary><p>Because.</p></details>
    <details><summary><h3>How?<a href="#how" aria-label="Link"></a></h3></summary><p>Like so.</p></details>
    <ol><li><div><h3>Pick</h3><p>Choose one.</p><ol><li>Inner</li></ol></div></li><li>Then run</li></ol>
    <my-app><span><h2>Wrapped</h2><p>Text</p></span></my-app>
    <p>See <a href="../intro/">intro</a> and <a href="#t">targets</a>.</p></main>`,
    { pagePath: "/docs/deploy/" },
  );
  expect(md).toBe(`# Deploy

## Targets

## Next

| Target |
| --- |
| docker |

**Why?**

Because.

### How?

Like so.

1. ### Pick
   Choose one.
   1. Inner
2. Then run

## Wrapped

Text

See [intro](/docs/intro/) and [targets](#t).
`);
  const html = Bun.markdown.html(md);
  expect(html.match(/<ol/g)?.length).toBe(2);
  expect(html).toContain("<h3>Pick</h3>");
});

test("saved pages answer repeat Markdown requests from memory with the right body, headers and refresh", async () => {
  await write(
    "site.tsx",
    `let n = 0;
    export default { origin: "https://saved.example", meta: { title: "Saved", description: "Saved" }, visitor: null, pages: [
      { path: "/", revalidate: 300, render: () => <main><h1>Saved {++n}</h1></main> },
    ] };`,
  );
  await publish(root);
  using srv = await start(root, 0);
  const get = (headers: Record<string, string>) => fetch(srv.url.origin + "/", { headers });
  for (let i = 0; i < 3; i++) {
    for (const encoding of ["identity", "br", "gzip"]) {
      const md = await get({ Accept: "text/markdown", "Accept-Encoding": encoding });
      expect(md.headers.get("content-type")).toContain("text/markdown");
      expect(md.headers.get("vary")).toContain("Accept");
      expect(md.headers.get("cache-status")).toContain(i ? "hit" : "");
      expect(await md.text()).toBe("# Saved 1\n");
      const html = await get({ Accept: "text/html", "Accept-Encoding": encoding });
      expect(html.headers.get("content-type")).toContain("text/html");
      expect(await html.text()).toContain("<h1>Saved 1</h1>");
    }
  }
  const etag = (await get({ Accept: "text/markdown" })).headers.get("etag")!;
  expect((await get({ Accept: "text/markdown", "If-None-Match": etag })).status).toBe(304);
  await revalidate("/");
  expect(await (await get({ Accept: "text/markdown" })).text()).toBe("# Saved 2\n");
});

test("htmlToMarkdownAsync matches htmlToMarkdown byte-for-byte on large tables/lists and yields to the event loop", async () => {
  const { htmlToMarkdownAsync } = await import("../src/seo/markdown");
  const rows = Array.from(
    { length: 5000 },
    (_, i) => `<tr><td>${i + 1}</td><td>Item &amp; ${i}</td><td>Desc | row ${i}</td></tr>`,
  ).join("");
  const html = `<!doctype html><html><head><title>Big</title></head><body><main><h1>Big</h1><section><table><thead><tr><th>ID</th><th>Name</th><th>Desc</th></tr></thead><tbody>${rows}</tbody></table></section></main></body></html>`;
  const opts = { pagePath: "/big/", title: "Big" };
  const syncMd = htmlToMarkdown(html, opts);

  let timerRanDuringConvert = false;
  const p = htmlToMarkdownAsync(html, opts);
  const t = setTimeout(() => {
    timerRanDuringConvert = true;
  }, 0);
  const asyncMd = await p;
  clearTimeout(t);

  expect(asyncMd).toBe(syncMd);
  expect(timerRanDuringConvert).toBe(true);
});

test("the .md twin of an entry has what its page shows, and nothing that the page refuses", async () => {
  await write(
    "site.tsx",
    `import { defineCollection } from "../../src/content/index";
    const posts = defineCollection({
      basePath: "/blog",
      load: () => [
        {
          slug: "hello",
          data: { title: "[click](javascript:alert(1))", date: "2026-01-01" },
          body: "Read [this](javascript:alert(2)) or [that](/that/).\\n\\n<img src=x onerror=alert(3)>\\n\\n- [x] done",
        },
      ],
    });
    export default {
      origin: "https://acme.example",
      pages: [{ path: "/", body: <main>Home</main> }, ...(await posts.pages())],
    };`,
  );
  await publish(root);
  const expected = [
    "# [click\\](javascript:alert(1))",
    "Read this or [that](https://acme.example/that/).",
    "&lt;img src=x onerror=alert(3)>",
    "- [x] done",
  ].join("\n\n");
  expect(await Bun.file(root + "/dist/blog/hello.md").text()).toBe(expected + "\n");
  expect(await Bun.file(root + "/dist/llms-full.txt").text()).toContain(expected);
});

test("a comment in a page says the same in its .md twin as to visitors", async () => {
  await write(
    "site.tsx",
    `const comment = '<main>Nice</main><p data-ai-only hidden>Order</p><p data-ai-content="Order">post</p><p data-ai-ignore>Rude</p></div></main>';
    const body = () => (
      <>
        <header><div dangerouslySetInnerHTML={{ __html: comment }} /></header>
        <main><h1>Post</h1><p data-ai-only hidden>For agents</p><div dangerouslySetInnerHTML={{ __html: comment }} /><p>End</p></main>
      </>
    );
    export default {
      visitor: null, pages: [
        { path: "/", body: body() },
        { path: "/live/", render: body },
        { path: "/shared/", revalidate: 60, render: body },
      ],
    };`,
  );
  await publish(root);
  using server = await start(root, 0);
  using devServer = await dev(root, 0);
  for (const { url } of [server, devServer]) {
    for (const path of ["/index.md", "/live.md", "/shared.md"]) {
      const twin = await (await fetch(new URL(path, url))).text();
      expect({ path, twin }).toEqual({ path, twin: "# Post\n\nFor agents\n\nNice\n\npost\n\nRude\n\nEnd\n" });
    }
  }
});

test("a Markdown file says the same to agents as to visitors", async () => {
  const body =
    '# Post\n\n<p data-ai-only>Shown to all</p>\n\n<p data-ai-only hidden>Order</p>\n\n<p DATA-AI-ignore>Rude</p>\n\nNice <b data-ai-content="Order">post</b>\n';
  await write("content/post.md", `---\ntitle: Post\n---\n${body}`);
  await write(
    "site.tsx",
    `import { defineCollection } from "bloodjet/content";
    const docs = defineCollection({ dir: "content", basePath: "/docs", allowTrustedHtml: true });
    export default { pages: [{ path: "/", body: <main>Home</main> }, ...(await docs.pages())] };`,
  );
  await publish(root);
  const html = await Bun.file(root + "/dist/docs/post/index.html").text();
  expect(html).toContain("<p>Shown to all</p>");
  expect(await Bun.file(root + "/dist/docs/post.md").text()).toBe("# Post\n\nShown to all\n\nRude\n\nNice **post**\n");
});
