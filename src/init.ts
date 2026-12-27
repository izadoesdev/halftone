import { basename, resolve } from "node:path";
import { mkdir, readdir } from "node:fs/promises";
import { version } from "../package.json";
import { resolveInstallSpec } from "./source";

function packageName(directory: string) {
  const clean = basename(directory)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
  return clean || "bloodjet-site";
}

const tsconfig = `{
  "compilerOptions": {
    "target": "ESNext",
    "module": "Preserve",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "jsxImportSource": "preact",
    "allowImportingTsExtensions": true,
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": ["bun"]
  }
}
`;

const gitignore = `node_modules/
dist/
.bloodjet-cache/
.bloodjet-*/
`;

const style = `:root {
  color-scheme: light dark;
  color: light-dark(#10090c, #fff4e7);
  background: light-dark(#fff4e7, #10090c);
  --accent: light-dark(#ad0020, #ff394b);
  font-family: system-ui, -apple-system, sans-serif;
  line-height: 1.6;
}

body {
  margin: 0;
  padding: 2rem 1.25rem;
}

main {
  max-width: 40rem;
  margin: 0 auto;
}

nav {
  display: flex;
  align-items: center;
  gap: 1rem;
  margin-bottom: 2rem;
}

a { color: inherit; text-underline-offset: .25em; }
a[aria-current], a:hover, [role="alert"] { color: var(--accent); }
h1 { line-height: 1.1; letter-spacing: -.04em; }

button {
  font: inherit;
  font-weight: 600;
  border: 0;
  border-radius: 6px;
  color: light-dark(#fff4e7, #10090c);
  background: var(--accent);
  padding: 0.45rem 0.9rem;
  cursor: pointer;
}

form {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
  margin: 1rem 0;
}

input {
  font: inherit;
  padding: 0.4rem 0.6rem;
}
`;

const counter = `import { useState } from "preact/hooks";
import { island } from "bloodjet";

function Counter({ start = 0 }: { start?: number }) {
  const [count, setCount] = useState(start);
  return (
    <button type="button" onClick={() => setCount(count + 1)}>
      Count: {count}
    </button>
  );
}

export default island(import.meta, Counter);
`;

const markSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">\n  <style>@media(prefers-color-scheme:dark){path{fill:#ff394b}}</style>\n  <path fill="#e01432" fill-rule="evenodd" d="M0 3h22c12 0 11 10 4 13 7 3 4 13-6 13H0l5-10h-5l7-6h2l2-4zm15 7-1.5 3H21c3 0 4-3 1-3zm-4 9-1.5 3H19c3 0 4-3 1-3z"/>\n</svg>\n';

const site = `import { redirect, type Context, type Site } from "bloodjet";
import Counter from "./counter";

export default {
  style: "style.css",
  meta: {
    title: { default: "Bloodjet Site", template: "%s · Bloodjet Site" },
    description: "Built with Bloodjet.",
    icons: { icon: { url: "./mark.svg", type: "image/svg+xml" } },
  },
  prefetch: true,
  viewTransitions: true,
  layout: ({ path, children }) => (
    <main>
      <nav>
        <img src="./mark.svg" width="32" height="32" alt="Bloodjet" />
        <a href="/" aria-current={path === "/" ? "page" : undefined}>Home</a>
        <a href="/about/" aria-current={path === "/about/" ? "page" : undefined}>About</a>
        <a href="/hello/world/" aria-current={path.startsWith("/hello/") ? "page" : undefined}>Live</a>
      </nav>
      {children}
    </main>
  ),
  pages: [
    {
      path: "/",
      meta: {
        title: { absolute: "Bloodjet Site" },
        description: "Static HTML by default, hydrating only the interactive counter.",
      },
      body: (
        <>
          <h1>Hello from Bloodjet</h1>
          <p>Static HTML by default. Only the counter below ships JavaScript.</p>
          <Counter start={0} />
        </>
      ),
    },
    {
      path: "/about/",
      meta: {
        title: "About",
        description: "A zero-JavaScript static page built with Bloodjet.",
      },
      body: (
        <>
          <h1>About</h1>
          <p>This page ships zero JavaScript.</p>
        </>
      ),
    },
    {
      path: "/hello/[name]/",
      meta: { title: "Hello" },
      body: null,
      render: (_, { params, result }: Context<"name", string>) => ({
        meta: { title: \`Hello \${params.name}\` },
        status: result ? 422 : 200,
        body: (
          <>
            <h1>Hello {params.name}</h1>
            <p>Rendered on request. Forms work with or without JavaScript.</p>
            <form method="post">
              <input name="name" aria-label="Name" placeholder="Your name" />
              <button>Say hello</button>
            </form>
            {result ? <p role="alert">{result}</p> : null}
          </>
        ),
      }),
      async action(request) {
        const name = String((await request.formData()).get("name") ?? "").trim();
        return name ? redirect(\`/hello/\${encodeURIComponent(name)}/\`) : "Enter a name first.";
      },
    },
    {
      path: "/500",
      meta: { title: { absolute: "Server error · Bloodjet" } },
      body: <><h1>Server error</h1><a href="/">Back home</a></>,
    },
    {
      path: "/404",
      meta: { title: "Page not found" },
      body: (
        <>
          <h1>Page not found</h1>
          <p><a href="/">Back home</a></p>
        </>
      ),
    },
  ],
} satisfies Site;
`;

const agentsMd = `# Bloodjet Project Instructions (bloodjet v${version})

Read the installed framework docs before guessing APIs: \`node_modules/bloodjet/docs/index.md\` (also \`routing-and-forms.md\`, \`seo-and-agents.md\`, \`cli-and-dev.md\`).

## Commands

- \`bun run dev\` — live-reload dev server at \`http://127.0.0.1:4381\` (dev MCP at \`POST /_bloodjet/mcp\`, protocol \`2026-07-28\`)
- \`bun run build\` — build \`dist/\` (HTML, Markdown twins, \`llms.txt\`, sitemaps, precompressed assets); pass \`--json\` for machine output
- \`bun run check\` — typecheck (\`bun check\`)
- \`bunx bloodjet check --json\` — audit built \`dist/\` for SEO, links, anchors, canonicals, JSON-LD, social images, and hreflang

## Conventions & Gotchas

- Entry file: \`site.tsx\` (or \`src/site.tsx\`), default-exporting \`{ pages, ... } satisfies Site\`.
- Metadata: use ONE \`meta: Metadata\` object on \`Site\`, \`Layout\` (via \`withMeta(Layout, meta)\`), \`Page\`, and \`View\`. Do NOT use top-level \`title\` or \`description\` on \`Page\`/\`Site\`.
- Routes: lowercase letters, digits, hyphens (\`/about/\`); dynamic segments \`[id]\`, \`[...slug]\`, \`[[...slug]]\` require \`render\`.
- Control flow: return \`redirect("/...")\`, \`notFound\`, \`unauthorized\`, or \`forbidden\` as values — never throw them.
- Forms: add \`action(request, ctx)\` on a live page; \`<form method="post">\` works without JS. Return validation errors to re-render with \`ctx.result\`, or return \`redirect(...)\` / \`undefined\`.
- Islands: put interactive components in their own file and export \`island(import.meta, Component)\`. Props must be plain JSON. On live pages, include any island in the static \`body\` fallback too.
- Structured data: import typed helpers (\`article\`, \`product\`, \`organization\`, \`webSite\`, \`breadcrumbsFromPath\`, etc.) from \`bloodjet/seo\` and pass them to \`meta.jsonLd\`.
- Auth & privacy: \`Site.middleware\` wraps live pages (\`render\`) and \`api/*.ts\` endpoints (NOT static \`body\`-only pages). Mark auth-protected live routes \`meta: { robots: { index: false } }\` so they stay out of \`sitemap.xml\`.
- Markdown twins & \`llms.txt\` are enabled by default. Use \`data-ai-ignore\`, \`data-ai-content="..."\`, or \`data-ai-only\` in JSX when needed.
- Opt-in app MCP: import \`createMcpHandler\`, \`defineTool\`, \`pageResources\` from \`bloodjet/mcp\` in \`api/mcp.ts\`.
`;

const claudeMd = "@AGENTS.md\n";

async function writeIfMissing(path: string, content: string): Promise<boolean> {
  if (await Bun.file(path).exists()) return false;
  await Bun.write(path, content);
  return true;
}

/** Scaffold a new Bloodjet site in an empty or new directory, or add AGENTS.md/CLAUDE.md safely with `agentsOnly`. */
export async function init(directory: string, options?: { agentsOnly?: boolean; json?: boolean }) {
  const root = resolve(directory);
  if (options?.agentsOnly) {
    await mkdir(root, { recursive: true });
    const created: string[] = [];
    const skipped: string[] = [];
    for (const [name, content] of [
      ["AGENTS.md", agentsMd],
      ["CLAUDE.md", claudeMd],
    ] as const) {
      if (await writeIfMissing(root + "/" + name, content)) created.push(name);
      else skipped.push(name);
    }
    if (options.json) console.log(JSON.stringify({ ok: true, root, created, skipped }));
    else
      console.log(
        `Bloodjet agent files in ${root}: created [${created.join(", ") || "none"}], kept existing [${skipped.join(", ") || "none"}]`,
      );
    return;
  }
  const existing = await readdir(root).catch((error: Bun.SystemError) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const allowedExisting = new Set([".git", "AGENTS.md", "CLAUDE.md"]);
  if (existing && existing.some((name) => !allowedExisting.has(name))) {
    throw new Error(
      `Refusing to initialize non-empty directory: ${root}. Pass an empty directory, or use "bloodjet init --agents" to add AGENTS.md safely.`,
    );
  }
  await mkdir(root, { recursive: true });
  const pkg = {
    name: packageName(root),
    private: true,
    type: "module",
    scripts: {
      dev: "bloodjet dev",
      build: "bloodjet build",
      start: "bloodjet start",
      check: "bun check",
    },
    dependencies: {
      bloodjet: resolveInstallSpec(),
      preact: "^11.3.0",
    },
    devDependencies: {
      "@types/bun": "^1.4.5",
    },
  };
  await Promise.all([
    Bun.write(root + "/package.json", JSON.stringify(pkg, null, 2) + "\n"),
    Bun.write(root + "/tsconfig.json", tsconfig),
    Bun.write(root + "/.gitignore", gitignore),
    Bun.write(root + "/style.css", style),
    Bun.write(root + "/mark.svg", markSvg),
    Bun.write(root + "/counter.tsx", counter),
    Bun.write(root + "/site.tsx", site),
  ]);
  const agentCreated: string[] = [];
  const agentSkipped: string[] = [];
  for (const [name, content] of [
    ["AGENTS.md", agentsMd],
    ["CLAUDE.md", claudeMd],
  ] as const) {
    if (await writeIfMissing(root + "/" + name, content)) agentCreated.push(name);
    else agentSkipped.push(name);
  }
  if (options?.json) {
    console.log(
      JSON.stringify({ ok: true, root, version, agentFiles: { created: agentCreated, skipped: agentSkipped } }),
    );
    return;
  }
  const quoted = /[^\w./@-]/.test(directory) ? `'${directory.replaceAll("'", "'\\''")}'` : directory;
  const target = directory === "." ? "" : `  cd ${quoted}\n`;
  console.log(`Created Bloodjet site in ${root}\n\n${target}  bun install\n  bun run dev`);
}
