import { type Context, href, redirect, type Site } from "bloodjet";
import { fail, formAction, type FormResult } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";
import Install from "./copy";

const source = "https://github.com/izadoesdev/halftone/tree/parity";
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

/** Runs in the build, so a server without the project's files has no need of these two. */
async function Home() {
  const [jet, copy] = await Promise.all([
    Bun.file(import.meta.dir + "/jet.svg").text(),
    Bun.file(import.meta.dir + "/copy.tsx").text(),
  ]);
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
            <p>Use Bun 1.5.0 or later.</p>
          </div>
          <Install command={`bunx bloodjet init my-site
cd my-site
bun install
bun run dev`} />
        </div>
        <div class="row">
          <div>
            <h2>Make the copy button work</h2>
            <p><code>enhance</code> attaches a click handler without loading Preact. Add <code>"use client"</code> at the top of a file to hydrate its components.</p>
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
  visitor: null, // Nobody signs in here.
  style: "style.css",
  prefetch: true,
  viewTransitions: true,
  meta: {
    title: { default: "Bloodjet · Bun web framework", template: "%s · Bloodjet" },
    description,
    themeColor: "#10090c",
    icons: { icon: { url: "/mark.svg", type: "image/svg+xml" }, apple: "/apple-touch-icon.png" },
    openGraph: {
      siteName: "Bloodjet",
      images: [{ url: "https://raw.githubusercontent.com/izadoesdev/halftone/parity/example/public/bloodjet.png", alt: "Bloodjet · Fast Bun web framework with zero JavaScript by default." }],
    },
  },
  head: <link rel="preload" as="font" href="/hanken.woff2" type="font/woff2" crossOrigin="anonymous" />,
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
      meta: { title: { absolute: "Bloodjet · Bun web framework" } },
      layout: false,
      body: <main><Home /></main>,
    },
    {
      path: "/static/",
      meta: { title: "Static HTML" },
      body: (
        <>
          <h1>Static HTML</h1>
          <p>Bun rendered this page at build time. The production page loads zero JavaScript.</p>
          <pre><code>{`{
  path: "/static/",
  meta: { title: "Static HTML" },
  body: <h1>Static HTML</h1>,
}`}</code></pre>
        </>
      ),
    },
    {
      path: "/hello/[name]/",
      meta: { title: "Hello" },
      body: null,
      render: ({ params, result }: Context<string, FormResult>) => ({
        meta: { title: `Hello ${params.name}` },
        body: (
          <>
            <h1>Hello {params.name}</h1>
            <p>Bun rendered this page when you asked for it. The form works without JavaScript.</p>
            <Form>
              <label>Your name <input name="name" autocomplete="given-name" /></label>
              <button>Say hello</button>
              {result?.errors?.name && <p role="alert">{result.errors.name[0]}</p>}
            </Form>
          </>
        ),
      }),
      action: formAction((input) => {
        const name = String(input.name ?? "").trim();
        // The name becomes part of the address, so "..", which would lead to another page, is no name.
        const isName = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'-]*$/u.test(name);
        return isName ? redirect(href("/hello/[name]/", { name })) : fail({ name: "Enter a name, such as Ada." });
      }),
    },
    { path: "/404", meta: { title: "Page not found" }, body: <h1>Page not found</h1> },
    { path: "/500", meta: { title: "Server error" }, body: <h1>Server error</h1> },
  ],
} satisfies Site;
