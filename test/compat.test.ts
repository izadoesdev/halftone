import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { compile, publish } from "../src/build/build";
import { checkIncompatiblePackage } from "../src/site/compat";
import { renderToReadableStream, renderToString } from "../src/render/compat-server";
import { precompileJsx } from "../src/core/jsx-precompile";

let tmpDir: string;
beforeEach(() => {
  tmpDir = import.meta.dir + "/.compat-" + Bun.randomUUIDv7();
});
afterEach(() => rm(tmpDir, { force: true, recursive: true }));

test("React islands (default, named, and inside Personal) work with zero setup across build, start, and dev", async () => {
  await Bun.write(
    tmpDir + "/react-widget.tsx",
    `/** @jsxImportSource react */
import React, { cloneElement, createContext, forwardRef, useContext, useId, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { c } from "react/compiler-runtime";
import { island } from "../../src/index.tsx";

const Theme = createContext("ink");
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn));
const snapshot = () => 10;

function Slot({ asChild, children, ...rest }: { asChild?: boolean; children: React.ReactElement; [k: string]: unknown }) {
  return asChild ? cloneElement(children, rest) : <span {...rest}>{children}</span>;
}

const Input = forwardRef<HTMLInputElement, { label: string }>(function Input({ label }, ref) {
  const id = useId();
  const theme = useContext(Theme);
  return (
    <label htmlFor={id} data-theme={theme}>
      {label}
      <input id={id} ref={ref} defaultValue="ready" />
    </label>
  );
});

function Widget({ initial = 1 }: { initial?: number }) {
  const $ = c(1);
  const [count, setCount] = useState(initial);
  const ext = useSyncExternalStore(subscribe, snapshot, snapshot);
  return (
    <Theme.Provider value="bloodjet">
      <section data-count={count} data-ext={ext} data-cache={Array.isArray($) ? "ok" : "no"}>
        <Input label="Query" />
        <Slot asChild aria-haspopup="dialog" data-state="closed">
          <button type="button" onClick={() => setCount((n) => n + 1)}>
            Open {count}
          </button>
        </Slot>
        {typeof document !== "undefined" ? createPortal(<span>portal</span>, document.body) : null}
      </section>
    </Theme.Provider>
  );
}

export const NamedWidget = island(import.meta, Widget);
export default island(import.meta, Widget);
`,
  );
  await Bun.write(
    tmpDir + "/site.tsx",
    `import { Personal, type Site } from "../../src/index.tsx";
import Widget, { NamedWidget } from "./react-widget";
export default {
  markdown: false,
  llms: false,
  pages: [
    { path: "/", meta: { title: "React Compat" }, body: <main><Widget initial={5} /></main> },
    {
      path: "/personal/",
      meta: { title: "Personal React" },
      revalidate: 60,
      body: <main><NamedWidget initial={0} /></main>,
      render: () => (
        <main>
          <Personal fallback={<p>Loading</p>}>
            {async (_req, { cookies }) => <NamedWidget initial={Number(cookies.get("n") ?? "7")} />}
          </Personal>
        </main>
      ),
    },
    { path: "/static/", meta: { title: "Static" }, body: <main><p>Zero JS</p></main> },
  ],
} satisfies Site;
`,
  );

  // Run in an isolated subprocess to verify cold-start compat without mutating parent Preact global options.
  const script = `
    import { compile, publish } from ${JSON.stringify(import.meta.dir + "/../src/build/build.tsx")};
    import { dev } from ${JSON.stringify(import.meta.dir + "/../src/dev/dev-server.ts")};
    import { start } from ${JSON.stringify(import.meta.dir + "/../src/server/serve.ts")};
    const dir = ${JSON.stringify(tmpDir)};
    await publish(dir);
    const files = await compile(dir);
    const jsEntry = [...files.entries()].find(([k]) => k.endsWith(".js"));
    if (!jsEntry) throw new Error("missing js bundle");
    const jsCode = await jsEntry[1].text();
    if (/from\\s*["']react(?:-dom)?(?:\\/|["'])/.test(jsCode)) throw new Error("unaliased react import remained");
    for (const [mode, open] of [["start", start], ["dev", dev]] as const) {
      using server = await open(dir, 0);
      const html = await (await fetch(server.url)).text();
      for (const expected of ['data-count="5"', 'data-ext="10"', 'data-cache="ok"', 'data-theme="bloodjet"', 'aria-haspopup="dialog"', 'data-state="closed"', "Open 5"]) {
        if (!html.includes(expected)) throw new Error(mode + " missing " + expected + " in: " + html);
      }
      const pHtml = await (await fetch(new URL("/personal/", server.url), { headers: { cookie: "n=9" } })).text();
      if (!pHtml.includes('data-count="9"') || !pHtml.includes('aria-haspopup="dialog"')) {
        throw new Error(mode + " Personal missing rendered named React island: " + pHtml);
      }
      const staticHtml = await (await fetch(new URL("/static/", server.url))).text();
      if (mode === "start" && staticHtml.includes('<script type="module"')) throw new Error("static page shipped script");
    }
    console.log("OK");
  `;
  const proc = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(proc.stderr.toString() || proc.stdout.toString());
  }
  expect(proc.stdout.toString().trim()).toEndWith("OK");
});

test("compat-server supports async renderToReadableStream (React Email) and rejects mismatched React 19 elements", async () => {
  const { h } = await import("preact");
  const stream = await renderToReadableStream(h("div", { id: "mail" }, "Hello"));
  await stream.allReady;
  const html = await new Response(stream).text();
  expect(html).toBe('<div id="mail">Hello</div>');

  const fakeReact19El = { $$typeof: Symbol.for("react.transitional.element"), type: "div", props: {} };
  expect(() => renderToString(fakeReact19El as never)).toThrow(/native React element/);
  await expect(renderToReadableStream(fakeReact19El as never)).rejects.toThrow(/native React element/);
});

test("incompatible packages fail cleanly with working alternatives and never expose implementation details", () => {
  for (const [pkg, alt] of [
    ["@react-three/fiber", "three"],
    ["@react-pdf/renderer", "pdf-lib"],
    ["@ariakit/react", "@base-ui/react"],
    ["react-pdf", "pdfjs-dist"],
  ] as const) {
    let msg = "";
    try {
      checkIncompatiblePackage(pkg);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain(alt);
    expect(msg.toLowerCase()).not.toContain("preact");
  }
});

test("jsx-precompile preserves real VNodes for islands, cloneElement, asChild, and JSX props while precompiling React pages", () => {
  const reactPage = precompileJsx(
    `import * as React from "react";\nexport const Table = () => <table><tbody><tr><td>Fast</td></tr></tbody></table>;`,
    true,
  );
  expect(reactPage).not.toBeNull();
  expect(reactPage!).toContain("__bj_t(");

  expect(
    precompileJsx(
      `import { island } from "bloodjet";\nfunction C() { return <button>Hi</button>; }\nexport default island(import.meta, C);`,
      true,
    ),
  ).toBeNull();
  expect(
    precompileJsx(`import { cloneElement } from "react";\nexport const x = (c: any) => cloneElement(c, {});`, true),
  ).toBeNull();

  const helper = precompileJsx(
    `export function Box() {
      return (
        <div>
          <Trigger asChild><button className="btn">Open</button></Trigger>
          <Popover render={<button className="pop">Tip</button>} />
          <p className="static">Kept fast</p>
        </div>
      );
    }`,
    true,
  );
  expect(helper).not.toBeNull();
  expect(helper!).toContain("__bj_t(");
  expect(helper!).toContain('__bj_h("button"');
  expect(helper!).not.toContain('<button class=\\"btn\\">');
  expect(helper!).not.toContain('<button class=\\"pop\\">');
});

test("pure Preact sites pay zero client JS overhead and never load preact/compat", async () => {
  await Bun.write(
    tmpDir + "/counter.tsx",
    `import { useState } from "preact/hooks";
import { island } from "../../src/index.tsx";
function Counter() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}
export default island(import.meta, Counter, "load");
`,
  );
  await Bun.write(
    tmpDir + "/site.tsx",
    `import type { Site } from "../../src/index.tsx";
import Counter from "./counter";
export default {
  markdown: false,
  llms: false,
  pages: [
    { path: "/", meta: { title: "Preact" }, body: <Counter /> },
    { path: "/about/", meta: { title: "About" }, body: <p>Static</p> },
  ],
} satisfies Site;
`,
  );

  await publish(tmpDir);
  const files = await compile(tmpDir);
  const jsEntries = [...files.entries()].filter(([k]) => k.endsWith(".js"));
  expect(jsEntries.length).toBe(1);
  const js = await jsEntries[0][1].text();
  expect(js).not.toContain("createPortal");
  expect(jsEntries[0][1].size).toBeLessThan(14600);
  expect(await files.get("/about/index.html")!.text()).not.toContain('<script type="module"');
});

test("real CLI bloodjet start precompiles both site.tsx and routes/ TSX files (and docker bundle precompiles too)", async () => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "bj-precompile-cli-"));
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  try {
    mkdirSync(join(root, "routes/file-check"), { recursive: true });
    writeFileSync(
      join(root, "site.tsx"),
      `import type { Site } from "bloodjet";
      export default {
        origin: "https://precompile.test",
        pages: [
          { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
          {
            path: "/site-check/",
            meta: { title: "Site Check" },
            render: () => {
              const mk = () => <section class="ok"><span>from-site</span></section>;
              const vnode = mk();
              const precompiled = Array.isArray((vnode as { _s?: unknown })._s) && vnode.type === "section";
              return <main data-site-precompiled={String(precompiled)}>{vnode}</main>;
            },
          },
        ],
      } satisfies Site;`,
    );
    writeFileSync(
      join(root, "routes/file-check/page.tsx"),
      `export const live = true;
      export const meta = { title: "File Check" };
      export default function Page() {
        const mk = () => <article class="ok"><h2>from-route</h2></article>;
        const vnode = mk();
        const precompiled = Array.isArray((vnode as { _s?: unknown })._s) && vnode.type === "article";
        return <main data-route-precompiled={String(precompiled)}>{vnode}</main>;
      }`,
    );

    const build = Bun.spawnSync([process.execPath, cli, "build", root], { stdout: "pipe", stderr: "pipe" });
    expect(build.exitCode).toBe(0);

    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);

    const proc = Bun.spawn([process.execPath, cli, "start", root], {
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let ready = false;
      for (let i = 0; i < 120; i++) {
        if (proc.exitCode !== null) break;
        try {
          const r = await fetch(`http://127.0.0.1:${port}/`);
          if (r.status === 200) {
            ready = true;
            break;
          }
        } catch {}
        await Bun.sleep(25);
      }
      expect(ready).toBe(true);

      const siteHtml = await (await fetch(`http://127.0.0.1:${port}/site-check/`)).text();
      expect(siteHtml).toContain('data-site-precompiled="true"');

      const routeHtml = await (await fetch(`http://127.0.0.1:${port}/file-check/`)).text();
      expect(routeHtml).toContain('data-route-precompiled="true"');
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
    }

    // Verify bundled deploy output (--target docker) also precompiles user site JSX
    const dockerBuild = Bun.spawnSync([process.execPath, cli, "build", root, "--target", "docker"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(dockerBuild.exitCode).toBe(0);
    const bundled = await Bun.file(join(root, ".bloodjet/docker/server.js")).text();
    expect(bundled).toContain('<section class="ok"><span>from-site</span></section>');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 25_000);
