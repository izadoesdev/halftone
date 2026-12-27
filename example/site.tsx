import { redirect, type Site } from "bloodjet";
import Install from "./copy";

const [jet, copy] = await Promise.all([
  Bun.file(import.meta.dir + "/jet.svg").text(),
  Bun.file(import.meta.dir + "/copy.tsx").text(),
]);

const repo = "izadoesdev/halftone";
const branch = "bloodjet-rebrand";
const source = `https://github.com/${repo}/tree/${branch}`;
const description = "Bloodjet uses Bun to render Preact as HTML at build time or on request.";

function Header() {
  return (
    <nav aria-label="Main">
      <a href="/" aria-label="Bloodjet home"><img src="/mark.svg" width="36" height="36" alt="" /></a>
      <a href="/#setup">Setup</a>
      <a href="/#examples">Examples</a>
      <a href={source + "#readme"}>Docs</a>
      <a href={source}>GitHub ↗</a>
    </nav>
  );
}

function Home() {
  return (
    <>
      <section class="hero">
        <Header />
        <div class="intro">
          <h1>Ship less JavaScript with Preact</h1>
          <p>{description}</p>
          <a class="button" href="#setup">Set up Bloodjet <span aria-hidden="true">↓</span></a>
        </div>
        <div class="art" dangerouslySetInnerHTML={{ __html: jet }} />
      </section>
      <section class="guide" id="setup">
        <div class="row">
          <div>
            <h2>Run Bloodjet locally</h2>
            <p>Use Bun 1.4.5 or later. Bloodjet is not on npm yet.</p>
          </div>
          <Install command={`bunx github:${repo}#${branch} init my-site
cd my-site
bun install
bun run dev`} />
        </div>
        <div class="row">
          <div>
            <h2>Make the copy button work</h2>
            <p><code>enhance</code> attaches a click handler without loading Preact. Use <code>island</code> to hydrate an individual component.</p>
            <a href={source + "/example/copy.client.ts"}>View the handler ↗</a>
          </div>
          <pre><code>{copy.trim()}</code></pre>
        </div>
      </section>
      <section id="examples">
        <div class="row">
          <div>
            <h2>Try both rendering modes</h2>
            <p>Explore a static page and submit a form to a live server with JavaScript disabled.</p>
          </div>
          <div class="links">
            <a href="/static/">Static HTML <span>→</span></a>
            <a href="/hello/world/">Live form <span>→</span></a>
          </div>
        </div>
        <div class="row">
          <div>
            <h2>Serve a static site with Blood</h2>
            <p>Blood is an optional experimental server for fully static sites. Its makers <a href="https://github.com/anomalyco/blood/blob/HEAD/.github/SECURITY.md">advise against production use</a>.</p>
          </div>
          <div class="links">
            <a href={source + "#deployment"}>Deployment guide <span>↗</span></a>
          </div>
        </div>
      </section>
      <footer>
        <a href="/"><img src="/wordmark.svg#cream" alt="Bloodjet" width="142" height="32" /></a>
        <a href={source + "/LICENSE"}>MIT © Issa Nassar</a>
      </footer>
    </>
  );
}

export default {
  style: "style.css",
  description,
  prefetch: true,
  viewTransitions: true,
  head: (
    <>
      <link rel="icon" type="image/svg+xml" href="/mark.svg" />
      <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
      <link rel="preload" as="font" href="/hanken.woff2" type="font/woff2" crossOrigin="anonymous" />
      <meta name="theme-color" content="#10090c" />
      <meta property="og:image" content={`https://raw.githubusercontent.com/${repo}/${branch}/example/public/bloodjet.png`} />
      <meta property="og:image:alt" content="Bloodjet · Render Preact with Bun and send JavaScript only where you need it." />
      <meta name="twitter:card" content="summary_large_image" />
    </>
  ),
  layout: ({ children }) => (
    <main class="inner">
      <Header />
      <section>
        {children}
        <a href="/">← Back to Bloodjet</a>
      </section>
    </main>
  ),
  pages: [
    {
      path: "/",
      title: "Bloodjet · Bun and Preact web framework",
      layout: false,
      body: <main><Home /></main>,
    },
    {
      path: "/static/",
      title: "Static HTML · Bloodjet",
      body: (
        <>
          <h1>Static HTML</h1>
          <p>Bun rendered this page at build time. The production page loads zero JavaScript.</p>
          <pre><code>{`{
  path: "/static/",
  title: "Static HTML · Bloodjet",
  body: <h1>Static HTML</h1>,
}`}</code></pre>
        </>
      ),
    },
    {
      path: "/hello/[name]/",
      title: "Hello · Bloodjet",
      body: null,
      render: (_, { params, result }) => ({
        title: `Hello ${params.name} · Bloodjet`,
        status: result ? 422 : 200,
        body: (
          <>
            <h1>Hello {params.name}</h1>
            <p>Bun rendered this page when you asked for it. The form works without JavaScript.</p>
            <form method="post">
              <label>Your name <input name="name" autocomplete="given-name" /></label>
              <button>Say hello</button>
              {result ? <p role="alert">{String(result)}</p> : null}
            </form>
          </>
        ),
      }),
      async action(request) {
        const name = String((await request.formData()).get("name") ?? "").trim();
        return name ? redirect(`/hello/${encodeURIComponent(name)}/`) : "Enter your name first.";
      },
    },
    { path: "/404", title: "Page not found · Bloodjet", body: <h1>Page not found</h1> },
    { path: "/500", title: "Server error · Bloodjet", body: <h1>Server error</h1> },
  ],
} satisfies Site;
