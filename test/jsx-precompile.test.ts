import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { publish } from "../src/build";
import { dev } from "../src/dev-server";
import { start } from "../src/serve";
import { attr, attrEnum, attrStyle, escapeHtml, expr, precompileJsx, tpl } from "../src/jsx-precompile";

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
  const refCode =
    `import { h, Fragment } from "preact";\n` + referenceTSX.transformSync(snippet);
  const prePath = tmpDir + "/pre-" + Bun.randomUUIDv7() + ".mjs";
  const refPath = tmpDir + "/ref-" + Bun.randomUUIDv7() + ".mjs";
  await Promise.all([
    Bun.write(prePath, precompiled ?? refCode),
    Bun.write(refPath, refCode),
  ]);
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
  expect(preHtml).toContain('&lt;script>&quot;a &amp; b&quot;&lt;/script> > ok');
  expect(preHtml).toContain('title="Say &quot;hi&quot; &amp; &lt;wave>"');
  expect(preHtml).toContain('&lt;static> &amp; &quot;quoted&quot; > raw');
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
  expect(preHtml).toContain('style="margin-top:12px;opacity:0.5;z-index:10;line-height:1.4;font-weight:700;--gap:4;color:red;"');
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
  expect(expr(null)).toBeNull();
  expect(expr(true)).toBeNull();
  expect(expr(() => {})).toBeNull();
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
        { path: "/live/", meta: { title: "Live" }, body: <Counter label="" />, render: (req) => view(new URL(req.url).searchParams.get("q") ?? "<Live>") },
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
