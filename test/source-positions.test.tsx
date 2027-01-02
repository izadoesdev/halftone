import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { publish } from "../src/build/build";
import { precompileJsx } from "../src/core/jsx-precompile";
import { freePort, waitUntilReady } from "./security/helpers";
import { rmSafe, rmSafeSync } from "./_platform";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rmSafe(dirs.pop()!);
});

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const BJ_IMPORT = JSON.stringify(resolve(import.meta.dir, "../src/index.tsx"));

async function makeProject(files: Record<string, string>) {
  const dir = mkdtempSync(join(import.meta.dir, ".srcpos-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(resolve(abs, ".."), { recursive: true });
    await Bun.write(abs, content);
  }
  return dir;
}

async function plainBunPosition(filePath: string, callExpr: string): Promise<{ line: number; col: number }> {
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import * as m from ${JSON.stringify(filePath)}; try { ${callExpr}; } catch (e) { console.log(e.stack); }`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const norm = filePath.replaceAll("\\", "/");
  const escaped = norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`${escaped}:(\\d+):(\\d+)`).exec(out.replaceAll("\\", "/"));
  if (!m) throw new Error(`Plain Bun did not report ${norm} in:\n${out}`);
  return { line: Number(m[1]), col: Number(m[2]) };
}

function extractFrame(text: string, filePath: string): { line: number; col: number } {
  const norm = filePath.replaceAll("\\", "/");
  const base = basename(norm);
  const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const clean = text.replaceAll("\\", "/");
  const m = new RegExp(`(?:${esc(norm)}|\\b${esc(base)}):(\\d+):(\\d+)`).exec(clean);
  if (!m) throw new Error(`No frame for ${norm} in:\n${text}`);
  return { line: Number(m[1]), col: Number(m[2]) };
}

async function fetchFromRealDev(dir: string, pathname = "/"): Promise<{ status: number; text: string }> {
  const port = freePort();
  const proc = Bun.spawn([process.execPath, CLI, "dev", dir, "--port", String(port)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const url = `http://127.0.0.1:${port}${pathname}`;
    const deadline = performance.now() + 15_000;
    while (performance.now() < deadline) {
      if (proc.exitCode !== null) {
        const stderr = await new Response(proc.stderr).text();
        throw new Error(`dev server exited ${proc.exitCode}: ${stderr}`);
      }
      try {
        const res = await fetch(url, { headers: { accept: "text/html" } });
        return { status: res.status, text: await res.text() };
      } catch {
        await Bun.sleep(15);
      }
    }
    throw new Error(`dev server timed out for ${url}`);
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

test("dev 1: throw inside JSX reports exact source line and column", async () => {
  const siteSrc = [
    `import type { Site } from ${BJ_IMPORT};`,
    "",
    "type User = { name: string };",
    'const label = "Hello";',
    "export function Greeting({ user }: { user: User | undefined }) {",
    "  // line 6",
    "  // line 7",
    "  // line 8",
    "  // line 9",
    "  // line 10",
    "  // line 11",
    "  // line 12",
    "  // line 13",
    "  // line 14",
    "  // line 15",
    "  return <p>{label} {(user as User).name}</p>;",
    "}",
    "export default {",
    '  pages: [{ path: "/", body: <Greeting user={undefined} /> }],',
    "} satisfies Site;",
    "",
  ].join("\n");
  const dir = await makeProject({ "site.tsx": siteSrc });
  const sitePath = join(dir, "site.tsx");
  const expected = await plainBunPosition(sitePath, "m.Greeting({ user: undefined })");
  expect(expected.line).toBe(16);

  const res = await fetchFromRealDev(dir);
  expect(res.status).toBe(500);
  expect(extractFrame(res.text, sitePath)).toEqual(expected);
});

test("dev 2: throw after a multi-line JSX block reports exact source line and column", async () => {
  const siteSrc = [
    `import type { Site } from ${BJ_IMPORT};`,
    "",
    "type User = { name: string };",
    "export function AfterBlock({ user }: { user: User | undefined }) {",
    "  const card = (",
    '    <article class="card">',
    "      <header>",
    "        <h2>Title</h2>",
    "      </header>",
    "      <p>Multi-line body</p>",
    "    </article>",
    "  );",
    "  const name = (user as User).name;",
    "  return <div>{card}{name}</div>;",
    "}",
    "export default {",
    '  pages: [{ path: "/", body: <AfterBlock user={undefined} /> }],',
    "} satisfies Site;",
    "",
  ].join("\n");
  const dir = await makeProject({ "site.tsx": siteSrc });
  const sitePath = join(dir, "site.tsx");
  const expected = await plainBunPosition(sitePath, "m.AfterBlock({ user: undefined })");
  expect(expected.line).toBe(13);

  const res = await fetchFromRealDev(dir);
  expect(res.status).toBe(500);
  expect(extractFrame(res.text, sitePath)).toEqual(expected);
});

test("dev 3: throw inside an island server render reports exact source line and column", async () => {
  const viewSrc = [
    "export function IslandView({ user }: { user?: { name: string } }) {",
    '  const prefix = "Hi";',
    "  return <section><span>{prefix}</span> <strong>{user!.name}</strong></section>;",
    "}",
    "",
  ].join("\n");
  const islandSrc = [
    `"use client";`,
    `import { IslandView } from "./island-view";`,
    "function Widget({ user }: { user?: { name: string } }) {",
    "  return <IslandView user={user} />;",
    "}",
    "export default Widget;",
    "",
  ].join("\n");
  const siteSrc = [
    `import type { Site } from ${BJ_IMPORT};`,
    `import Widget from "./widget";`,
    "export default {",
    '  pages: [{ path: "/", body: <Widget /> }],',
    "} satisfies Site;",
    "",
  ].join("\n");
  const dir = await makeProject({ "island-view.tsx": viewSrc, "widget.tsx": islandSrc, "site.tsx": siteSrc });
  const viewPath = join(dir, "island-view.tsx");
  const expected = await plainBunPosition(viewPath, "m.IslandView({})");
  expect(expected.line).toBe(3);

  const res = await fetchFromRealDev(dir);
  expect(res.status).toBe(500);
  expect(extractFrame(res.text, viewPath)).toEqual(expected);
});

test("dev 4: throw inside a layout reports exact source line and column", async () => {
  const siteSrc = [
    `import type { Site } from ${BJ_IMPORT};`,
    "const meta: { title?: { text: string } } = {};",
    "export function Shell({ children }: { children?: unknown }) {",
    "  return (",
    '    <div class="shell">',
    "      <header>{meta.title!.text}</header>",
    "      <main>{children}</main>",
    "    </div>",
    "  );",
    "}",
    "export default {",
    "  layout: Shell,",
    '  pages: [{ path: "/", body: <p>home</p> }],',
    "} satisfies Site;",
    "",
  ].join("\n");
  const dir = await makeProject({ "site.tsx": siteSrc });
  const sitePath = join(dir, "site.tsx");
  const expected = await plainBunPosition(sitePath, "m.Shell({ children: null })");
  expect(expected.line).toBe(6);

  const res = await fetchFromRealDev(dir);
  expect(res.status).toBe(500);
  expect(extractFrame(res.text, sitePath)).toEqual(expected);
});

test("dev 5: throw in an imported file reports exact source line and column", async () => {
  const helperSrc = [
    "export function ProfileCard({ user }: { user?: { name: string } }) {",
    '  const intro = "Profile:";',
    '  return <div class="profile"><em>{intro}</em> <b>{user!.name}</b></div>;',
    "}",
    "",
  ].join("\n");
  const siteSrc = [
    `import type { Site } from ${BJ_IMPORT};`,
    `import { ProfileCard } from "./helper";`,
    "export default {",
    '  pages: [{ path: "/", body: <ProfileCard /> }],',
    "} satisfies Site;",
    "",
  ].join("\n");
  const dir = await makeProject({ "helper.tsx": helperSrc, "site.tsx": siteSrc });
  const helperPath = join(dir, "helper.tsx");
  const expected = await plainBunPosition(helperPath, "m.ProfileCard({})");
  expect(expected.line).toBe(3);

  const res = await fetchFromRealDev(dir);
  expect(res.status).toBe(500);
  expect(extractFrame(res.text, helperPath)).toEqual(expected);
});

test("dev 6: throw in a file with long lines reports exact source line and column", async () => {
  const pad = "a".repeat(180);
  const siteSrc = [
    `import type { Site } from ${BJ_IMPORT};`,
    `const longStatic = "${pad}";`,
    "export function LongLine({ user }: { user?: { name: string } }) {",
    `  const note = <p data-long="${pad}" class="wide"><span>{longStatic}</span></p>;`,
    `  const prefix = "${pad}"; const value = user!.name;`,
    "  return <div>{note}{prefix}{value}</div>;",
    "}",
    "export default {",
    '  pages: [{ path: "/", body: <LongLine /> }],',
    "} satisfies Site;",
    "",
  ].join("\n");
  const dir = await makeProject({ "site.tsx": siteSrc });
  const sitePath = join(dir, "site.tsx");
  const expected = await plainBunPosition(sitePath, "m.LongLine({})");
  expect(expected.line).toBe(5);
  expect(expected.col).toBeGreaterThan(200);

  const res = await fetchFromRealDev(dir);
  expect(res.status).toBe(500);
  expect(extractFrame(res.text, sitePath)).toEqual(expected);
});

test("the production server names the line of the source, wherever an element breaks", async () => {
  const source = `// The first line is a comment.
import type { Site } from ${BJ_IMPORT};

/* Comments, types and empty lines
   don't take part in the compiled code. */
type Item = { id: number; name?: string };

const items: Item[] = [{ id: 1 }, { id: 2 }];
const fail = (name: string): string => {
  throw new Error(name);
};
const identity = <T,>(value: T) => value;

const Card = ({ title, children }: { title: string; children?: unknown }) => (
  <section title={title!}>
    {/* It's a comment with an apostrophe */}
    <h2>It's {title}</h2>

    {children}
  </section>
);

const breaks: Record<string, () => unknown> = {
  attribute: () => (
    <main class="a">
      <p
        id="b"
        title={fail("attribute")}
      >
        text
      </p>
    </main>
  ),
  child: () => (
    <main>
      <h1>Don't</h1>

      {
        // Why it is here
        fail("child")
      }
    </main>
  ),
  list: () => (
    <ul>
      {items.map((item) => (
        <li key={item.id} class={identity<string>("x")}>
          <b>{item.id}</b>
          {item.id > 1 && fail("list")}
        </li>
      ))}
    </ul>
  ),
  prop: () => (
    <Card
      title="one"
    >
      <Card title={fail("prop")} />
    </Card>
  ),
  svg: () => (
    <svg viewBox="0 0 1 1">
      <path
        d={fail("svg")}
      />
    </svg>
  ),
  after: () => {
    const element = (
      <p>
        a
      </p>
    );
    return [element, fail("after")];
  },
};

export default {
  visitor: null, pages: [
    { path: "/", body: <h1>Home</h1> },
    ...Object.entries(breaks).map(([name, render]) => ({
      path: \`/\${name}/\`,
      render: ({ request }: { request: Request }) => (request.url ? render() : null) as never,
    })),
  ],
} satisfies Site;
`;
  const names = ["attribute", "child", "list", "prop", "svg", "after"];
  const dir = await makeProject({ "site.tsx": source });
  await publish(dir, { json: true });
  const port = freePort();
  const server = Bun.spawn([process.execPath, CLI, "start", dir], {
    env: { ...process.env, NODE_ENV: "production", PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });
  let log = "";
  try {
    for await (const chunk of server.stdout.pipeThrough(new TextDecoderStream())) {
      log += chunk;
      if (log.includes(String(port))) break;
    }
    for (const name of names) expect((await fetch(`http://127.0.0.1:${port}/${name}/`)).status).toBe(500);
  } finally {
    server.kill();
    await server.exited;
  }
  log = await new Response(server.stderr).text();
  const lineOf = (text: string) => source.slice(0, source.indexOf(text)).split("\n").length;
  const found = names.map((name) => {
    const frames = log
      .slice(log.indexOf(`Error: ${name}`))
      .split("\n")
      .slice(1, 3)
      .join("\n");
    return [name, [...frames.matchAll(/site\.tsx:(\d+):/g)].map((match) => Number(match[1]))];
  });
  expect(found).toEqual(names.map((name) => [name, [lineOf("throw new Error"), lineOf(`fail("${name}")`)]]));
});

test("precompileJsx never corrupts string literals containing HTML tags after apostrophes or regexes", async () => {
  const dir = await makeProject({});
  const cases = [
    {
      name: "default-apostrophe",
      code: "export default <p>don\x27t</p>;\nexport const s = \x27x, <b>x</b>\x27;\n",
      expected: "x, <b>x</b>",
    },
    {
      name: "regex-after-paren",
      code: "export const ok = (a: string) => { if (a) /\x27/.test(a); return <p>ok</p>; };\nexport const s = \x27q, <b>x</b>\x27;\n",
      expected: "q, <b>x</b>",
    },
  ];
  for (const c of cases) {
    const out = precompileJsx(c.code, true);
    expect(out).not.toBeNull();
    const modPath = join(dir, `${c.name}.tsx`);
    await Bun.write(modPath, out!);
    const mod = (await import(modPath)) as { s: string };
    expect(mod.s).toBe(c.expected);
  }
});

test("dev HTML matches production HTML byte-for-byte after removing the dev-only script", async () => {
  const stripDev = (html: string) =>
    html
      .replace(/<script type="module" src="\/_bloodjet\/dev\.js"[^>]*><\/script>/g, "")
      .replace(/data-bloodjet-css="\/_bloodjet\/[a-z0-9]+\.css"/g, 'data-bloodjet-css="/_bloodjet/HASH.css"');

  // 1. Example static page (/static/ has 0 islands, so prod & dev share identical HTML except dev.js)
  const exDir = await makeProject({});
  const example = resolve(import.meta.dir, "../example");
  for (const name of ["public", "copy.client.ts", "copy.tsx", "jet.svg", "site.tsx", "style.css"])
    await cp(join(example, name), join(exDir, name), { recursive: true });
  await publish(exDir, { json: true });
  const prodStatic = await Bun.file(join(exDir, "dist/static/index.html")).text();
  const devStatic = await fetchFromRealDev(exDir, "/static/");
  expect(devStatic.status).toBe(200);
  expect(stripDev(devStatic.text)).toBe(stripDev(prodStatic));

  // 2. 301-route folder site: compare /, /p1/, /p150/, /p300/
  const files: Record<string, string> = {
    "routes/layout.tsx": `export default function Layout({ children }: { children?: unknown }) { return <div class="wrap"><header>Site</header><main>{children}</main></div>; }\n`,
    "routes/page.tsx": `export const meta = { title: "Home" };\nexport default function Home() { return <h1>Home</h1>; }\n`,
  };
  for (let i = 1; i <= 300; i++) {
    files[`routes/p${i}/page.tsx`] =
      `export const meta = { title: "Page ${i}" };\nexport default function P${i}() { return <article><h1>Page ${i}</h1><p>Body ${i}</p></article>; }\n`;
  }
  const bigDir = await makeProject(files);
  await publish(bigDir, { json: true });
  const port = freePort();
  const proc = Bun.spawn([process.execPath, CLI, "dev", bigDir, "--port", String(port)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    for (const [route, distRel] of [
      ["/", "dist/index.html"],
      ["/p1/", "dist/p1/index.html"],
      ["/p150/", "dist/p150/index.html"],
      ["/p300/", "dist/p300/index.html"],
    ]) {
      const prodHtml = await Bun.file(join(bigDir, distRel)).text();
      const devHtml = await (await waitUntilReady(proc, port, route)).text();
      expect(stripDev(devHtml)).toBe(prodHtml);
    }
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
});
