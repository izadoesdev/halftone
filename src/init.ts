import { basename, resolve } from "node:path";
import { mkdir, readdir } from "node:fs/promises";
import { version } from "../package.json";

function packageName(directory: string) {
  const clean = basename(directory)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
  return clean || "halftone-site";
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
.halftone-cache/
.halftone-*/
`;

const style = `:root {
  color-scheme: light dark;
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
  gap: 1rem;
  margin-bottom: 2rem;
}

button {
  font: inherit;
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
import { island } from "halftonejs";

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

const site = `import { redirect, type Context, type Site } from "halftonejs";
import Counter from "./counter";

export default {
  style: "style.css",
  prefetch: true,
  viewTransitions: true,
  layout: ({ path, children }) => (
    <main>
      <nav>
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
      title: "Halftone Site",
      body: (
        <>
          <h1>Hello from Halftone</h1>
          <p>Static HTML by default. Only the counter below ships JavaScript.</p>
          <Counter start={0} />
        </>
      ),
    },
    {
      path: "/about/",
      title: "About",
      body: (
        <>
          <h1>About</h1>
          <p>This page ships zero JavaScript.</p>
        </>
      ),
    },
    {
      path: "/hello/[name]/",
      title: "Hello",
      body: null,
      render: (_, { params, result }: Context<"name", string>) => ({
        title: \`Hello \${params.name}\`,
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
      path: "/404",
      title: "Page not found",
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

/** Scaffold a new Halftone site in an empty or new directory. */
export async function init(directory: string) {
  const root = resolve(directory);
  const existing = await readdir(root).catch((error: Bun.SystemError) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing && existing.some((name) => name !== ".git")) {
    throw new Error(`Refusing to initialize non-empty directory: ${root}`);
  }
  await mkdir(root, { recursive: true });
  const pkg = {
    name: packageName(root),
    private: true,
    type: "module",
    scripts: {
      dev: "halftone dev",
      build: "halftone build",
      start: "halftone start",
      check: "bun check",
    },
    dependencies: {
      halftonejs: `github:izadoesdev/halftone#v${version}`,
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
    Bun.write(root + "/counter.tsx", counter),
    Bun.write(root + "/site.tsx", site),
  ]);
  const quoted = /[^\w./@-]/.test(directory) ? `'${directory.replaceAll("'", "'\\''")}'` : directory;
  const target = directory === "." ? "" : `  cd ${quoted}\n`;
  console.log(`Created Halftone site in ${root}\n\n${target}  bun install\n  bun run dev`);
}
