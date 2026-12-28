import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { attr, attrEnum, attrStyle, escapeHtml, expr, precompileJsx, tpl } from "../src/core/jsx-precompile";

const referenceTSX = new Bun.Transpiler({
  loader: "tsx",
  target: "bun",
  tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "h", jsxFragmentFactory: "Fragment" } },
});

let tmpDir: string;
beforeEach(() => {
  tmpDir = import.meta.dir + "/.jsx-precompile-" + Bun.randomUUIDv7();
});
afterEach(() => rm(tmpDir, { force: true, recursive: true }));

/** Import a TSX snippet both precompiled and standard-transpiled and assert byte-for-byte HTML parity. */
async function assertParity(snippet: string, expectTemplate = true) {
  const precompiled = precompileJsx(snippet, true);
  if (expectTemplate) {
    expect(precompiled).not.toBeNull();
    expect(precompiled!).toContain("__bj_t(");
  }
  const refCode = `import { h, Fragment } from "preact";\n` + referenceTSX.transformSync(snippet);
  const prePath = tmpDir + "/pre-" + Bun.randomUUIDv7() + ".mjs";
  const refPath = tmpDir + "/ref-" + Bun.randomUUIDv7() + ".mjs";
  await Promise.all([Bun.write(prePath, precompiled ?? refCode), Bun.write(refPath, refCode)]);
  const [preMod, refMod] = await Promise.all([import(prePath), import(refPath)]);
  const preHtml = renderToString(preMod.default());
  const refHtml = renderToString(refMod.default());
  expect(preHtml).toBe(refHtml);
  return { preHtml, preMod, refMod, precompiled };
}

test("HTML text and attribute escaping match preact-render-to-string byte-for-byte", async () => {
  const { preHtml } = await assertParity(`
    const text = '<script>"a & b"</script> > ok';
    const title = 'Say "hi" & <wave>';
    export default () => (
      <div title={title} data-raw={'<"a&b">'}>
        <p>{text}</p>
        <span>{'<static> & "quoted" > raw'}</span>
      </div>
    );
  `);
  expect(preHtml).toContain("&lt;script>&quot;a &amp; b&quot;&lt;/script> > ok");
  expect(preHtml).toContain('title="Say &quot;hi&quot; &amp; &lt;wave>"');
  expect(preHtml).toContain("&lt;static> &amp; &quot;quoted&quot; > raw");
});

test("style objects handle px units, unitless properties, CSS variables, and string styles", async () => {
  const { preHtml } = await assertParity(`
    const dyn = { marginTop: 12, opacity: 0.5, zIndex: 10, lineHeight: 1.4, fontWeight: 700, "--gap": 4, color: "red", empty: "", undef: undefined };
    export default () => (
      <section style="display:block">
        <div style={dyn} />
        <span style={{ paddingLeft: 8, flexGrow: 2, "--accent": "#fff" }} />
        <p style={false as any} />
        <em style={{}} />
      </section>
    );
  `);
  expect(preHtml).toContain(
    'style="margin-top:12px;opacity:0.5;z-index:10;line-height:1.4;font-weight:700;--gap:4;color:red;"',
  );
  expect(preHtml).toContain('style="padding-left:8px;flex-grow:2;--accent:#fff;"');
  expect(preHtml).toContain("<p></p><em></em>");
});

test("boolean, enumerated data-*/aria-*, and HTML attribute mappings match Preact", async () => {
  const { preHtml } = await assertParity(`
    const yes = true;
    const no = false;
    const empty = "";
    const undef = undefined;
    export default () => (
      <form noValidate acceptCharset="utf-8" onClick={() => {}}>
        <label htmlFor="a" className="lbl">A</label>
        <label for="winner" htmlFor="ignored" class="c1" className="c2">B</label>
        <input id="a" disabled={yes} hidden={no} readOnly={yes} defaultChecked={yes} defaultValue="v" tabIndex={0} />
        <div
          data-on={yes}
          data-off={no}
          data-empty={empty}
          data-nil={undef}
          aria-expanded={no}
          aria-hidden={yes}
          draggable={false}
          spellcheck={true}
          data-static-bool={false}
          aria-live="polite"
        />
      </form>
    );
  `);
  expect(preHtml).toContain('novalidate accept-charset="utf-8"');
  expect(preHtml).not.toContain("onClick");
  expect(preHtml).toContain('<label for="winner" class="c1">B</label>');
  expect(preHtml).toContain('data-on="true" data-off="false" data-empty');
  expect(preHtml).toContain('aria-expanded="false" aria-hidden="true" draggable="false" spellcheck="true"');
});

test("void elements, SVG with foreignObject, dangerouslySetInnerHTML, select/option/textarea, fragments, spreads, and dynamic tags", async () => {
  await assertParity(`
    export default () => (
      <>
        <br />
        <hr class="sep" />
        <img src="/a.png" alt="a" />
        <input type="text" value="hi" />
        <meta name="x" content="1" />
      </>
    );
  `);

  const { preHtml: svgHtml } = await assertParity(`
    export default () => (
      <div class="wrap">
        <svg viewBox="0 0 10 10">
          <g clipRule="evenodd" fillOpacity={0.5}>
            <path d="M0 0h10" strokeWidth={2} strokeLinecap="round" />
            <foreignObject width={10} height={10}>
              <div className="inner"><span>HTML inside SVG</span></div>
            </foreignObject>
          </g>
        </svg>
      </div>
    );
  `);
  expect(svgHtml).toContain('clip-rule="evenodd"');
  expect(svgHtml).toContain('fill-opacity="0.5"');
  expect(svgHtml).toContain('stroke-width="2"');
  expect(svgHtml).toContain('stroke-linecap="round"');
  expect(svgHtml).toContain('<div class="inner"><span>HTML inside SVG</span></div>');

  const { preHtml: specialHtml } = await assertParity(`
    const props = { id: "spread-id", "data-x": "1" };
    const Tag = "article" as any;
    export default () => (
      <div>
        <div dangerouslySetInnerHTML={{ __html: "<b>raw</b>" }} />
        <select value="b">
          <option value="a">A</option>
          <option value="b">B</option>
        </select>
        <textarea value="line <1> & 2" />
        <div {...props} class="after">spread</div>
        <Tag className="dyn">dynamic</Tag>
        <div children="prop-child" />
      </div>
    );
  `);
  expect(specialHtml).toContain("<div><b>raw</b></div>");
  expect(specialHtml).toContain('<option selected value="b">B</option>');
  expect(specialHtml).toContain("<textarea>line &lt;1> &amp; 2</textarea>");
  expect(specialHtml).toContain('<div id="spread-id" data-x="1" class="after">spread</div>');
  expect(specialHtml).toContain('<article class="dyn">dynamic</article>');
  expect(specialHtml).toContain("<div>prop-child</div>");
});

test("shared arrays rendered twice are not mutated and never double-escaped", async () => {
  const { preMod, refMod } = await assertParity(`
    const shared = ["<a> & b", 42, null, false, <em>{"<c>"}</em>];
    export const list = shared;
    export default () => <section>{shared}</section>;
  `);
  const first = renderToString(preMod.default());
  const second = renderToString(preMod.default());
  const expected = renderToString(refMod.default());
  expect(first).toBe(expected);
  expect(second).toBe(expected);
  expect(first).toBe("<section>&lt;a> &amp; b42<em>&lt;c></em></section>");
  expect(preMod.list[0]).toBe("<a> & b");
});

test("precompileJsx returns null cleanly on fallback/unsupported paths and runtime helpers unwrap signals", () => {
  expect(precompileJsx("/** @jsxImportSource react */\nexport const x = <div/>;", true)).toBeNull();
  expect(precompileJsx("/** @jsx myH */\nexport const x = <div/>;", true)).toBeNull();
  expect(precompileJsx("export const x = 1 + 2;", true)).toBeNull();
  expect(precompileJsx("export const x = <div", true)).toBeNull();

  // Direct runtime helper unit checks (including signal-like objects)
  const sig = { peek: () => "a&b", value: "a&b" };
  expect(escapeHtml('a"b&c<d>')).toBe("a&quot;b&amp;c&lt;d>");
  expect(attr("title", sig)).toBe(' title="a&amp;b"');
  expect(attr("disabled", false)).toBe("");
  expect(attr("disabled", true)).toBe(" disabled");
  expect(attr("onClick", () => {})).toBe("");
  expect(attrEnum("aria-hidden", { peek: () => false, value: false })).toBe(' aria-hidden="false"');
  expect(attrStyle({ peek: () => ({ width: 20, opacity: 1 }), value: { width: 20, opacity: 1 } })).toBe(
    ' style="width:20px;opacity:1;"',
  );
  expect(attrStyle({ "--label": '"a&<b>"' })).toBe(' style="--label:&quot;a&amp;&lt;b>&quot;;"');
  expect(expr(null)).toBeNull();
  expect(expr(true)).toBeNull();
  expect(() => expr(() => {})).toThrow(TypeError);
  expect(expr(123)).toBe("123");
  expect(expr("<b>")).toBe("&lt;b>");
  const node = h("span", null, "ok");
  expect(expr(node)).toBe(node);
  const v = tpl(["<p>", "</p>"], [expr("x&y")]);
  expect(v.type).toBe(Fragment);
  expect(renderToString(v)).toBe("<p>x&amp;y</p>");
});

test("precompiled server JSX works end-to-end with useId, Defer, and island in build, start, and dev", async () => {
  await Bun.write(
    tmpDir + "/counter.tsx",
    `import { useId } from "preact/hooks";
    import { island } from "bloodjet";
    function Counter({ label }: { label: string }) {
      const id = useId();
      return <label htmlFor={id} className="ctrl">{label}<input id={id} defaultValue="0" /></label>;
    }
    export default island(import.meta, Counter);`,
  );
  await Bun.write(
    tmpDir + "/site.tsx",
    `import { useId } from "preact/hooks";
    import { Defer } from "bloodjet";
    import Counter from "./counter";
    function Heading({ text }: { text: string }) {
      const id = useId();
      return <h1 id={id} style={{ marginTop: 4, opacity: 1 }}>{text}</h1>;
    }
    const view = (name: string) => (
      <main data-ready={true}>
        <Heading text={name} />
        <Counter label="Count" />
        <Defer fallback={<p>Loading</p>}>{async () => <aside data-streamed={true}>Done: {name}</aside>}</Defer>
      </main>
    );
    export default {
      pages: [
        { path: "/", meta: { title: "Pre" }, body: view("<Static>") },
        { path: "/live/", meta: { title: "Live" }, body: <Counter label="" />, render: ({ request: req }) => view(new URL(req.url).searchParams.get("q") ?? "<Live>") },
      ],
    };`,
  );

  await publish(tmpDir);
  for (const open of [start, dev]) {
    using server = await open(tmpDir, 0);
    const staticHtml = await (await fetch(server.url)).text();
    expect(staticHtml).toContain('style="margin-top:4px;opacity:1;"');
    expect(staticHtml).toContain("&lt;Static>");
    expect(staticHtml).toContain('data-ready="true"');
    expect(staticHtml).toContain('data-streamed="true"');
    expect(staticHtml).toContain('class="ctrl"');

    const liveHtml = await (await fetch(new URL("/live/?q=%3COK%3E", server.url))).text();
    expect(liveHtml).toContain("&lt;OK>");
    expect(liveHtml).toContain("Done: &lt;OK>");
    const ids = [...liveHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
  }
});

test("differential parity: edge cases (void children, duplicate keys, httpEquiv, SVG helpers, signals, error boundaries, Suspense, shebangs)", async () => {
  const { options } = await import("preact");
  const { renderToStringAsync } = await import("preact-render-to-string");
  const refCompiler = new Bun.Transpiler({
    loader: "tsx",
    target: "bun",
    tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__ref_h", jsxFragmentFactory: "__ref_f" } },
  });

  async function checkDiff(snippet: string, asyncMode = false) {
    const precompiled = precompileJsx(snippet, true);
    let refInput = snippet,
      shebang = "";
    if (snippet.startsWith("#!")) {
      const nl = snippet.indexOf("\n");
      shebang = snippet.slice(0, nl + 1);
      refInput = snippet.slice(nl + 1);
    }
    const refCode =
      `${shebang}import { h as __ref_h, Fragment as __ref_f } from "preact";\n` + refCompiler.transformSync(refInput);
    const id = Bun.randomUUIDv7();
    const prePath = `${tmpDir}/diff-pre-${id}.mjs`;
    const refPath = `${tmpDir}/diff-ref-${id}.mjs`;
    await Promise.all([Bun.write(prePath, precompiled ?? refCode), Bun.write(refPath, refCode)]);
    const [preMod, refMod] = await Promise.all([import(prePath), import(refPath)]);
    const render = asyncMode ? renderToStringAsync : renderToString;
    expect(await render(preMod.default())).toBe(await render(refMod.default()));
  }

  const opts = options as { errorBoundaries?: boolean };
  const prevEB = opts.errorBoundaries;
  opts.errorBoundaries = true;
  try {
    const cases: [string, boolean?][] = [
      [
        `export default () => <div><br>{null}</br><hr>{false}</hr><input>{""}</input><img src="a">{undefined}</img></div>;`,
      ],
      [
        `const x: any = ""; const y: any = false; export default () => <div><br>{x}</br><hr>{y}</hr><wbr>{null}</wbr></div>;`,
      ],
      [`export default () => <div id="first" id="second" title="a" title="b" />;`],
      [
        `export default () => <><meta httpEquiv={false as any} /><meta httpEquiv={true as any} /><meta http-equiv={false as any} /></>;`,
      ],
      [`const fn = () => "x"; export default () => <div class={fn as any} className={fn as any} />;`],
      [
        `const p = <g clipRule="evenodd" fillOpacity={0.5}><path d="M0 0" strokeWidth={2} strokeLinecap="round" /></g>; export default () => <svg viewBox="0 0 10 10">{p}</svg>;`,
      ],
      [
        `function Path() { return <path d="M0 0" strokeWidth={2} clipRule="evenodd" fillOpacity={0.5} />; } export default () => <svg viewBox="0 0 10 10"><Path /></svg>;`,
      ],
      [
        `function Link() { return <a xlinkHref="#x" clipRule="evenodd"><title>T</title></a>; } export default () => <svg><Link /></svg>;`,
      ],
      [`export default () => <svg><font-face panose1="2 0 5 3" /><use xlinkHref="#a" xmlLang="en" /></svg>;`],
      [
        `const sig = { peek: () => "a&<b>", value: "a&<b>" }; export default () => <div title={sig as any} data-s={sig as any}>{sig as any}</div>;`,
      ],
      [
        `import { Fragment } from "preact"; export default () => <><Fragment><span>a</span></Fragment><Fragment key="k"><span>b</span></Fragment><Fragment UNSTABLE_comment="hi & <x>" /></>;`,
      ],
      [
        `import { createContext } from "preact"; import { useContext, useState, useMemo, useReducer, useId } from "preact/hooks"; const C = createContext("d"); function I() { const v = useContext(C); const [s] = useState(1); const m = useMemo(() => s + 2, [s]); const [r] = useReducer((a: number) => a, 5); return <p id={useId()}>{v}-{s}-{m}-{r}</p>; } export default () => <C.Provider value="v"><section><I /><I /></section></C.Provider>;`,
      ],
      [
        `import { Component } from "preact"; class EB extends Component<any, { err?: string }> { static getDerivedStateFromError(e: Error) { return { err: e.message }; } render() { return this.state.err ? <p>Caught: {this.state.err}</p> : this.props.children; } } function Boom(): any { throw new Error("kaboom"); } export default () => <div className="box"><EB><Boom /></EB></div>;`,
      ],
      [`#!/usr/bin/env bun\nexport default () => <div className="cli">ok</div>;`],
      [
        `function Opt({ v }: { v: string }) { return <option value={v}>{v}</option>; } export default () => <select value="b"><optgroup label="g"><Opt v="a" /><Opt v="b" /></optgroup></select>;`,
      ],
      [
        `const s = "<script>\\"&'></script>\\u2028\\u2029🚀"; export default () => <div title={s} data-x={s} aria-label={s}>{s}</div>;`,
      ],
    ];
    for (const [snippet, asyncMode] of cases) await checkDiff(snippet, asyncMode);

    // 150 seeded randomized component trees comparing precompiled vs plain renderer
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const pick = <T>(arr: T[]): T => arr[Math.floor(rand() * arr.length)];
    const tags = [
      "div",
      "span",
      "p",
      "section",
      "a",
      "button",
      "label",
      "ul",
      "li",
      "br",
      "hr",
      "img",
      "input",
      "meta",
      "svg",
      "g",
      "path",
      "foreignObject",
      "select",
      "textarea",
      "Fragment",
    ];
    const attrNames = [
      "id",
      "class",
      "className",
      "for",
      "htmlFor",
      "title",
      "hidden",
      "disabled",
      "tabIndex",
      "readOnly",
      "data-val",
      "aria-hidden",
      "draggable",
      "spellcheck",
      "style",
      "httpEquiv",
      "acceptCharset",
      "xlinkHref",
      "defaultValue",
      "value",
      "onClick",
      "strokeWidth",
      "clipRule",
      "fillOpacity",
    ];
    const valExprs = [
      `""`,
      `"hello"`,
      `'<script>&"\\'>'`,
      `"a & b"`,
      `true`,
      `false`,
      `null`,
      `undefined`,
      `0`,
      `42`,
      `-1`,
      `dynStr`,
      `dynBool`,
      `dynNull`,
      `dynNum`,
      `{ marginTop: 8, opacity: 0.5, "--x": 2 }`,
      `(() => {})`,
    ];

    function genNode(depth: number): string {
      if (depth <= 0)
        return pick([
          `{"leaf & <1>"}`,
          `{dynStr}`,
          `{dynNum}`,
          `{null}`,
          `{false}`,
          `{true}`,
          `{0}`,
          `<UseIdLeaf />`,
          `<CtxLeaf />`,
        ]);
      const tag = pick(tags);
      if (tag === "Fragment") {
        const kids = Array.from({ length: 1 + Math.floor(rand() * 2) }, () => genNode(depth - 1)).join("");
        return rand() < 0.5 ? `<>${kids}</>` : `<Fragment>${kids}</Fragment>`;
      }
      const isVoid = ["br", "hr", "img", "input", "meta"].includes(tag);
      const used = new Set<string>();
      let attrs = "";
      for (let i = 0, n = Math.floor(rand() * 4); i < n; i++) {
        const k = pick(attrNames);
        if (used.has(k)) continue;
        used.add(k);
        attrs += ` ${k}={${pick(valExprs)} as any}`;
      }
      if (isVoid) return rand() < 0.2 ? `<${tag}${attrs}>{null}</${tag}>` : `<${tag}${attrs} />`;
      if (tag === "textarea") return rand() < 0.5 ? `<textarea${attrs} />` : `<textarea>{"text <1> & 2"}</textarea>`;
      if (tag === "select")
        return `<select value="b"><option value="a">A</option><option value="b">B</option></select>`;
      const kids = Array.from({ length: Math.floor(rand() * 3) }, () => genNode(depth - 1)).join("");
      return `<${tag}${attrs}>${kids}</${tag}>`;
    }

    for (let i = 0; i < 150; i++) {
      const tree = genNode(3);
      await checkDiff(`
        import { Fragment, createContext } from "preact";
        import { useContext, useId } from "preact/hooks";
        const Ctx = createContext("ctx0");
        function UseIdLeaf() { return <i id={useId()}>id</i>; }
        function CtxLeaf() { return <b>{useContext(Ctx)}</b>; }
        const dynStr = '<"a & b">';
        const dynBool = ${i % 2 === 0};
        const dynNull = null;
        const dynNum = ${i};
        export default () => <Ctx.Provider value="ctx-${i}">${tree}</Ctx.Provider>;
      `);
    }

    // Async Suspense parity (tested last so preact/compat hook doesn't affect pure-Preact fuzzing above)
    await checkDiff(
      `
      import { Suspense } from "preact/compat";
      import { useId } from "preact/hooks";
      let done = false;
      function AsyncChild() {
        const id = useId();
        if (!done) throw new Promise(r => setTimeout(() => { done = true; r(undefined); }, 5));
        return <em id={id}>Resolved!</em>;
      }
      export default () => <section className="outer"><div><Suspense fallback={<p>Wait</p>}><AsyncChild /></Suspense></div></section>;
    `,
      true,
    );
  } finally {
    opts.errorBoundaries = prevEB;
  }
});

test("differential parity: component children & props work with cloneElement, filter, count, and inspection from external modules", async () => {
  const refCompiler = new Bun.Transpiler({
    loader: "tsx",
    target: "bun",
    tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__ref_h", jsxFragmentFactory: "__ref_f" } },
  });

  // External library component (no cloneElement/asChild in the caller file!)
  const libPath = `${tmpDir}/ext-lib-${Bun.randomUUIDv7()}.mjs`;
  await Bun.write(
    libPath,
    `import { cloneElement, h, toChildArray } from "preact";
    export function Cloner({ children, icon }) {
      const list = toChildArray(children);
      const kept = list.filter((c) => c && typeof c === "object" && c.type !== "del");
      const cloned = kept.map((c, i) =>
        c && typeof c === "object" ? cloneElement(c, { "aria-label": "item-" + i, "data-tag": String(c.type), "data-cls": c.props?.className ?? "" }) : c,
      );
      const iconCloned = icon ? cloneElement(icon, { "data-icon": "yes" }) : null;
      return h("section", { "data-count": String(list.length) }, iconCloned, cloned);
    }`,
  );

  const callerSnippet = `
    import { Cloner } from ${JSON.stringify(libPath)};
    const savedBtn = <button className="saved"><span>Saved</span></button>;
    const items = ["a", "b"];
    export default () => (
      <main>
        <Cloner icon={<span className="ic">I</span>}>
          <button className="primary"><span>Go</span></button>
          <del>skip</del>
          {savedBtn}
          {items.map((x) => <li key={x} className={"row-" + x}>{x}</li>)}
        </Cloner>
      </main>
    );
  `;

  const precompiled = precompileJsx(callerSnippet, true);
  expect(precompiled).not.toBeNull();
  // Inner HTML like <span>Saved</span> and <main> is still precompiled, while Cloner's children/props stay real VNodes.
  expect(precompiled!).toContain("__bj_t(");

  const refCode =
    `import { h as __ref_h, Fragment as __ref_f } from "preact";\n` + refCompiler.transformSync(callerSnippet);
  const prePath = `${tmpDir}/cloner-pre.mjs`;
  const refPath = `${tmpDir}/cloner-ref.mjs`;
  await Promise.all([Bun.write(prePath, precompiled!), Bun.write(refPath, refCode)]);
  const [preMod, refMod] = await Promise.all([import(prePath), import(refPath)]);
  const preHtml = renderToString(preMod.default());
  const refHtml = renderToString(refMod.default());
  expect(preHtml).toBe(refHtml);
  expect(preHtml).toContain('data-count="5"');
  expect(preHtml).toContain('data-icon="yes"');
  expect(preHtml).toContain('aria-label="item-0" data-tag="button" data-cls="primary"');
  expect(preHtml).toContain('aria-label="item-1" data-tag="button" data-cls="saved"');
  expect(preHtml).toContain('aria-label="item-2" data-tag="li" data-cls="row-a"');
  expect(preHtml).not.toContain("<del>");
});

test("lazy TplVNode materializes identically across every JS shape, preserves key/ref/events/mutations, and rejects spoofed objects", async () => {
  const { cloneElement, Fragment, h, isValidElement, toChildArray } = await import("preact");
  const { renderServer } = await import("../src/render/ssr");

  // Compile a module containing all shapes: helper fn, rows.map(row), early return, object prop, array literal,
  // .push(), spread props, wrapper component, Fragment, key, ref, and onClick handler.
  const src = `
    export const mkBtn = (cls: string, onClick?: () => void, ref?: any) => (
      <button key="k-btn" ref={ref} className={cls} onClick={onClick} data-kind="act">Go <span>now</span></button>
    );
    export const row = (t: string, i: number) => <li key={i} class="r">{t}</li>;
    export const map = { a: <a href="/go" class="m">link</a> };
    export const pick = (flag: boolean) => { if (flag) return <button class="p">pick</button>; return null; };
    export const makeList = () => {
      const items: any[] = [];
      for (const t of ["x", "y"]) items.push(<li key={t}>{t}</li>);
      return items;
    };
    export const makeFrag = () => <><p>one</p><p>two</p></>;
    export const makeSimple = () => <div class="orig">hi</div>;
  `;
  const compiled = precompileJsx(src, true)!;
  expect(compiled).toContain("__bj_t(");

  const tmpMod = `${import.meta.dir}/.lazy-tpl-${Bun.randomUUIDv7()}.mjs`;
  await Bun.write(tmpMod, compiled);
  try {
    const mod = await import(tmpMod);

    // 0) preact/compat React.isValidElement / React.cloneElement / React.Children (Radix Slot & Base UI path!)
    const compat = await import("preact/compat");
    const compatBtn = mod.mkBtn("compat-cls");
    expect(compat.isValidElement(compatBtn)).toBe(true);
    expect(compat.Children.count(compatBtn)).toBe(1);
    const compatCloned = compat.cloneElement(compatBtn, { "data-slot": "ok" });
    expect(String(renderServer(compatCloned, undefined, true))).toContain('data-slot="ok"');

    // 1) isValidElement, key, ref, type, props, onClick preserved without breaking fast SSR
    const refObj = { current: null };
    const handler = () => {};
    const btn = mod.mkBtn("primary", handler, refObj);
    expect(isValidElement(btn)).toBe(true);
    expect(btn.key).toBe("k-btn");
    expect(btn.ref).toBe(refObj);
    expect(btn.type).toBe("button");
    expect(btn.props.className).toBe("primary");
    expect(btn.props.onClick).toBe(handler);
    expect(btn.props["data-kind"]).toBe("act");

    // cloneElement merges attrs cleanly onto materialized TplVNode
    const cloned = cloneElement(btn, { "aria-haspopup": "menu" });
    const expectedCloned = cloneElement(
      h("button", { className: "primary", onClick: handler, "data-kind": "act" }, "Go ", h("span", null, "now")),
      { "aria-haspopup": "menu" },
    );
    expect(String(renderServer(cloned, undefined, true))).toBe(String(renderServer(expectedCloned, undefined, true)));

    // 2) List keys preserved (key is real user key, not internal negative counter!)
    const mapped = ["a", "b"].map(mod.row);
    expect(mapped.map((el: any) => el.key)).toEqual([0, 1]);
    const clonedList = toChildArray(mapped).map((c: any, idx) => cloneElement(c, { "data-i": idx }));
    const expectedList = ["a", "b"].map((t, idx) =>
      cloneElement(h("li", { key: idx, class: "r" }, t), { "data-i": idx }),
    );
    expect(String(renderServer(h("ul", null, clonedList), undefined, true))).toBe(
      String(renderServer(h("ul", null, expectedList), undefined, true)),
    );

    // 3) Object prop, early return, items.push(), and Fragment inspection
    expect(mod.map.a.type).toBe("a");
    expect(mod.map.a.props.href).toBe("/go");
    expect(mod.pick(true).type).toBe("button");
    const pushed = mod.makeList();
    expect(pushed.map((el: any) => el.key)).toEqual(["x", "y"]);
    expect(pushed.map((el: any) => el.type)).toEqual(["li", "li"]);
    const frag = mod.makeFrag();
    expect(frag.type).toBe(Fragment);
    expect(toChildArray(frag.props.children).map((c: any) => c.type)).toEqual(["p", "p"]);

    // 4) In-place props mutation after inspection renders mutated props (never stale template!)
    const mut = mod.makeSimple();
    mut.props.class = "mutated";
    expect(String(renderServer(mut, undefined, true))).toBe('<div class="mutated">hi</div>');

    // 5) Uninspected TplVNode still takes fast path and renders identical HTML
    const fast = mod.makeSimple();
    expect(Array.isArray(fast._s)).toBe(true);
    expect(String(renderServer(fast, undefined, true))).toBe('<div class="orig">hi</div>');

    // 6) Plain user object with `_s` property is NOT mistaken for TplVNode
    expect(() => renderServer(h("div", null, { _s: ["<b>spoof</b>"] } as any), undefined, true)).toThrow(
      /Objects are not valid JSX children/,
    );
  } finally {
    await Bun.file(tmpMod)
      .delete()
      .catch(() => {});
  }
});

test("precompiles dangerouslySetInnerHTML into raw template slots with exact SSR and lazy materialization", async () => {
  const { renderServer } = await import("../src/render/ssr");
  const src = `
    export const lit = () => <div class="raw" dangerouslySetInnerHTML={{ __html: "<b>ok</b>" }} />;
    export const dyn = (html: string) => (
      <section>
        <h2>Title</h2>
        <p dangerouslySetInnerHTML={{ __html: html }} />
      </section>
    );
    export const obj = (raw: { __html?: string } | undefined) => <div dangerouslySetInnerHTML={raw} />;
    export const nested = (a: string, b: string) => (
      <article>
        <p dangerouslySetInnerHTML={{ __html: a }} />
        <p dangerouslySetInnerHTML={{ __html: b }} />
      </article>
    );
  `;
  const compiled = precompileJsx(src, true);
  expect(compiled).not.toBeNull();
  expect(compiled!).toContain("__bj_t(");

  const tmpMod = `${import.meta.dir}/.tmp-precompile-raw-${Bun.randomUUIDv7()}.ts`;
  await Bun.write(tmpMod, compiled!);
  try {
    const mod = await import(tmpMod);
    expect(String(renderServer(mod.lit(), undefined, true))).toBe(`<div class="raw"><b>ok</b></div>`);
    expect(String(renderServer(mod.dyn("<em>hi &amp; bye</em>"), undefined, true))).toBe(
      `<section><h2>Title</h2><p><em>hi &amp; bye</em></p></section>`,
    );
    expect(String(renderServer(mod.obj({ __html: "<span>x</span>" }), undefined, true))).toBe(
      `<div><span>x</span></div>`,
    );
    expect(String(renderServer(mod.obj(undefined), undefined, true))).toBe(`<div></div>`);
    expect(String(renderServer(mod.obj({}), undefined, true))).toBe(`<div></div>`);
    expect(String(renderServer(mod.nested("<i>1</i>", "<b>2</b>"), undefined, true))).toBe(
      `<article><p><i>1</i></p><p><b>2</b></p></article>`,
    );

    const node = mod.lit();
    expect(node.type).toBe("div");
    expect(node.props.class).toBe("raw");
    expect(node.props.dangerouslySetInnerHTML).toEqual({ __html: "<b>ok</b>" });

    const objNode = mod.obj({ __html: "<u>m</u>" });
    expect(objNode.type).toBe("div");
    expect(objNode.props.dangerouslySetInnerHTML).toEqual({ __html: "<u>m</u>" });
  } finally {
    await Bun.file(tmpMod)
      .delete()
      .catch(() => {});
  }
});
