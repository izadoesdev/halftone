import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, realpath, rm, symlink } from "node:fs/promises";
import { dirname } from "node:path";
import { compile, publish } from "../src/build/build";
import { checkIncompatiblePackage } from "../src/site/compat";
import { renderToReadableStream, renderToString } from "../src/render/compat-server";
import { precompileJsx } from "../src/core/jsx-precompile";
import { launchChrome, openPage } from "./_chrome";
import { skipIfNoChromium } from "./_platform";
import { waitUntilReady } from "./security/helpers";

let tmpDir: string;
beforeEach(() => {
  tmpDir = import.meta.dir + "/.compat-" + Bun.randomUUIDv7();
});
afterEach(() => rm(tmpDir, { force: true, recursive: true }));

test("React islands (default, named, and inside a personal part) work with zero setup across build, start, and dev", async () => {
  await Bun.write(
    tmpDir + "/react-widget.tsx",
    `/** @jsxImportSource react */
"use client";
import React, { cloneElement, createContext, forwardRef, useContext, useId, useState, useSyncExternalStore } from "react";

import { createPortal } from "react-dom";

import { c } from "react/compiler-runtime";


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

export const NamedWidget = Widget;
export default Widget;
`,
  );
  await Bun.write(
    tmpDir + "/site.tsx",
    `import { personal, type Site } from "../../src/index.tsx";
import Widget, { NamedWidget } from "./react-widget";
const Mine = personal("react-mine", async (_props, { cookies }) => <NamedWidget initial={Number(cookies.get("n") ?? "7")} />);
export default {
  markdown: false,
  llms: false,
  visitor: null, pages: [
    { path: "/", meta: { title: "React Compat" }, body: <main><Widget initial={5} /></main> },
    {
      path: "/personal/",
      meta: { title: "Personal React" },
      revalidate: 60,
      body: <main><NamedWidget initial={0} /></main>,
      render: () => (
        <main>
          <Mine fallback={<p>Loading</p>} />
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
    import { dev } from ${JSON.stringify(import.meta.dir + "/../src/dev/server.ts")};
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
        throw new Error(mode + " personal part is missing the named React island: " + pHtml);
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
    precompileJsx(`"use client";\nfunction C() { return <button>Hi</button>; }\nexport default C;`, true),
  ).toBeNull();
  expect(
    precompileJsx(`import { cloneElement } from "react";\nexport const x = cloneElement(<b>Hi</b>, {});`, true),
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
    `"use client";
import { useState } from "preact/hooks";

function Counter() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}
export const hydrate = "load"; export default Counter;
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
  expect(js).not.toContain("isReactComponent");
  expect(jsEntries[0][1].size).toBeLessThan(17_550);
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
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
          {
            path: "/site-check/",
            meta: { title: "Site Check" },
            render: () => {
              const mk = () => <section class="ok"><span>from-site</span></section>;
              const vnode = mk();
              const precompiled = Boolean((vnode as { _t?: unknown })._t) && vnode.type === "section";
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
        const precompiled = Boolean((vnode as { _t?: unknown })._t) && vnode.type === "article";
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
      expect((await waitUntilReady(proc, port, "/")).status).toBe(200);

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

test.skipIf(skipIfNoChromium("linked-package"))(
  "a linked package that has its own Preact uses the site's, on the server and in the browser",
  async () => {
    const preact = await realpath(dirname(Bun.resolveSync("preact/package.json", import.meta.dir)));
    await cp(preact, tmpDir + "/ui/node_modules/preact", { recursive: true });
    await Bun.write(tmpDir + "/ui/package.json", `{ "name": "ui", "type": "module", "exports": "./index.tsx" }`);
    await Bun.write(
      tmpDir + "/ui/index.tsx",
      `import { createContext } from "preact";
import { useContext, useState } from "preact/hooks";
export const Color = createContext("none");
export const useCount = () => useState(0);
export const Shown = () => <b>{useContext(Color)}</b>;
`,
    );
    const site = tmpDir + "/site";
    await Bun.write(
      site + "/counter.tsx",
      `"use client";
import { useState } from "preact/hooks";
import { Color, Shown, useCount } from "ui";
export const hydrate = "load";
export default function Counter() {
  const [color] = useState("red");
  const [count, setCount] = useCount();
  const [step] = useState(5);
  return <Color.Provider value={color}><button onClick={() => setCount(count + step)}>{count}<Shown /></button></Color.Provider>;
}
`,
    );
    await Bun.write(
      site + "/site.tsx",
      `import Counter from "./counter";
export default {
  visitor: null, pages: [
    { path: "/", meta: { title: "Static" }, body: <Counter /> },
    { path: "/live/", meta: { title: "Live" }, render: () => <Counter /> },
  ],
};
`,
    );
    await Bun.write(site + "/node_modules/.keep", "");
    await symlink(tmpDir + "/ui", site + "/node_modules/ui");

    const bun = (script: string) =>
      Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
    const build = bun(`await (await import("../src/build/build")).publish(${JSON.stringify(site)}, { json: true });`);
    expect([await build.exited, await new Response(build.stderr).text()]).toEqual([0, ""]);
    await using server = bun(
      `console.log((await (await import("../src/server/serve")).start(${JSON.stringify(site)}, 0)).url.href);`,
    );
    let url = "";
    for await (const chunk of server.stdout) {
      url = /http:\S+/.exec(new TextDecoder().decode(chunk))?.[0] ?? "";
      if (url) break;
    }
    const chrome = await launchChrome();
    try {
      using page = await openPage(chrome);
      const button = `document.querySelector("button")`;
      for (const path of ["", "live/"]) {
        await page.open(url + path);
        await page.waitFor(`${button}?.textContent === "0red"`);
        // A press counts from the moment the island runs.
        await page.waitFor(`(${button}.click(), Number.parseInt(${button}.textContent) > 0)`);
        expect(await page.run<string>(`${button}.textContent`)).toMatch(/^\d*[05]red$/);
      }
    } finally {
      await chrome.close();
    }
  },
  30_000,
);
