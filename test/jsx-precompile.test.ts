import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { mulberry32, pick, readLateParts, testSeeds } from "./security/helpers";
import { attr, attrEnum, attrStyle, escapeHtml, htmlTemplate, precompileJsx, tpl } from "../src/core/jsx-precompile";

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

/** Imports a TSX snippet both precompiled and standard-transpiled. */
async function loadBoth(snippet: string) {
  const precompiled = precompileJsx(snippet, true);
  const refCode = `import { h, Fragment } from "preact";\n` + referenceTSX.transformSync(snippet);
  const prePath = tmpDir + "/pre-" + Bun.randomUUIDv7() + ".tsx";
  const refPath = tmpDir + "/ref-" + Bun.randomUUIDv7() + ".mjs";
  await Promise.all([Bun.write(prePath, precompiled ?? refCode), Bun.write(refPath, refCode)]);
  const [preMod, refMod] = await Promise.all([import(prePath), import(refPath)]);
  return { preMod, refMod, precompiled };
}

/** Asserts byte-for-byte HTML parity of both. */
async function assertParity(snippet: string, expectTemplate = true) {
  const { preMod, refMod, precompiled } = await loadBoth(snippet);
  if (expectTemplate) {
    expect(precompiled).not.toBeNull();
    expect(precompiled!).toContain("__bj_t(");
  }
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

test("escaping gives the same text at every length, position and character, in text and in attributes", () => {
  const reference = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  const wrong: string[] = [];
  const check = (text: string) => {
    const wanted = reference(text);
    const isRight =
      escapeHtml(text) === wanted &&
      attr("title", text) === (text ? ` title="${wanted}"` : " title") &&
      attrEnum("data-x", text) === (text ? ` data-x="${wanted}"` : " data-x");
    if (!isRight) wrong.push(JSON.stringify(text));
  };
  const units = [...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)), "\ud800", "\udc00", "é", "😀"];
  for (const length of [0, 1, 2, 3, 31, 32, 33, 34, 64]) {
    check("a".repeat(length));
    for (let at = 0; at < length; at++) {
      for (const unit of units) {
        check("a".repeat(at) + unit + "a".repeat(length - at - 1));
        check('"'.repeat(at) + unit + "<".repeat(length - at - 1));
      }
    }
  }
  expect(wrong).toEqual([]);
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
  expect(preHtml).toMatch(/<label for="winner" class="c[12]">B<\/label>/);
  expect(preHtml).toContain('data-on="true" data-off="false" data-empty');
  expect(preHtml).toContain('aria-expanded="false" aria-hidden="true" draggable="false" spellcheck="true"');
});

test("a form without a method becomes a POST if it holds a password field, or a handler and no address", async () => {
  const snippet = `
    const send = () => {};
    const signal = (value) => ({ value, peek: () => value, subscribe: () => () => {}, brand: Symbol.for("preact-signals") });
    const Password = ({ type = "password" }) => <label>Password <input name="p" type={type} /></label>;
    const Late = async ({ ms, children }) => { await Bun.sleep(ms); return <div>{children}</div>; };
    const LatePassword = async () => { await Bun.sleep(2); return <Password />; };
    export default () => <main>
      <form id="post-direct"><p><input type="password" /></p></form>
      <form id="post-component" action="/login"><Password /></form>
      <form id="post-slow"><Late ms={3}><Late ms={1}><Password type="PassWord" /></Late></Late></form>
      <form id="post-capitals"><input TYPE="password" /></form>
      <form id="post-late"><LatePassword /></form>
      <form id="post-empty" method=""><Password /></form>
      <form id="post-signal" method={signal("")} onSubmit={send} />
      <form id="post-list">{[1, 2].map((n) => <Password key={n} type={n === 1 ? "text" : "password"} />)}</form>
      <form id="post-handler" onSubmit={send}><input type="text" /></form>
      <form id="get-written" method="get"><Password /></form>
      <form id="get-signal" method={signal("get")} onSubmit={send}><Password /></form>
      <form id="none-slow"><Late ms={2}><Password type="text" /></Late></form>
      <form id="none-search"><input type="search" name="q" /></form>
      <form id="none-address" action="/search" onSubmit={send}><input name="q" /></form>
      <Password />
    </main>;`;
  const { preMod, refMod } = await loadBoth(snippet);
  const { renderServer } = await import("../src/render/ssr");
  for (const page of [preMod, refMod]) {
    const html = await renderServer(h(page.default, null));
    const wrong: string[] = [];
    let forms = 0;
    new HTMLRewriter()
      .on("form", {
        element(form) {
          forms++;
          const methods = [...form.attributes].filter(([name]) => name === "method").map(([, value]) => value);
          const [expected] = form.getAttribute("id")!.split("-");
          if (methods.join() !== (expected === "none" ? "" : expected))
            wrong.push(`${form.getAttribute("id")}: ${methods}`);
        },
      })
      .transform(html);
    expect(wrong).toEqual([]);
    expect(forms).toBe(14);
  }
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
  expect(precompileJsx("export const x = <div/>;", true)).not.toBeNull();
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
  const v = tpl(htmlTemplate(["<p>", "</p>"]), [h("b", null, "x&y")]);
  expect(v.type).toBe(Fragment);
  expect(renderToString(v)).toBe("<p><b>x&amp;y</b></p>");
});

const HOSTILE = '<img src=x onerror="alert(1)">';

/** Elements whose values could end up in the gap of another one, for example in raw HTML. */
const VALUES_THAT_COULD_MOVE = {
  "a spread child before raw HTML": "<p>{...v.tags}<i dangerouslySetInnerHTML={{ __html: v.icon }} /></p>",
  "a spread child after raw HTML": "<p><i dangerouslySetInnerHTML={{ __html: v.icon }} />{...v.tags}{v.icon}</p>",
  "a spread child in a fragment": "<>{...v.tags}<i dangerouslySetInnerHTML={{ __html: v.icon }} /></>",
  "a spread child in an inner element":
    "<div><p>{...v.tags}</p><i dangerouslySetInnerHTML={{ __html: v.icon }} /></div>",
  "a comma in a child": "<p>{v.call, v.tags[0]}<i dangerouslySetInnerHTML={{ __html: v.icon }} /></p>",
  "a comma in an attribute": "<p title={v.call, v.tags[0]}><i dangerouslySetInnerHTML={{ __html: v.icon }} /></p>",
  "two comparisons that read like types":
    "<p title={v.n < v.m} lang={v.m > (v.n)}>{v.tags[0]}<i dangerouslySetInnerHTML={{ __html: v.icon }} /></p>",
  "a call between two comparisons":
    "<p title={v.call < v.m} lang={v.m > (v.n)}>{v.tags[0]}<i dangerouslySetInnerHTML={{ __html: v.icon }} /></p>",
  "comparisons as props of a component":
    "<Box a={v.n < v.m} b={v.m > (v.n)} c={v.n, v.tags[0]}><i>{v.icon, 1}</i></Box>",
  "a comment at the end": "<p>{v.tags[0] // , v.icon\n}<i dangerouslySetInnerHTML={{ __html: v.icon /* } */ }} /></p>",
  "an empty spread child": "<p>{...[]}<i dangerouslySetInnerHTML={{ __html: v.icon }} />{v.tags[0]}</p>",
};

for (const [name, element] of Object.entries(VALUES_THAT_COULD_MOVE)) {
  test(`every value stays in its own gap: ${name}`, async () => {
    const { preMod, refMod } = await loadBoth(`
      const Box = ({ a, b, c, children }: any) => <p title={a} lang={b}>{c}{children}<b>icon</b></p>;
      export default (v: any) => ${element};`);
    const { renderServer } = await import("../src/render/ssr");
    const value = { tags: [HOSTILE, HOSTILE], icon: "<b>icon</b>", n: 1, m: 2, call: (text: unknown) => text };
    const html = String(renderServer(preMod.default(value), undefined, true));
    expect(html).toBe(String(renderServer(refMod.default(value), undefined, true)));
    expect(html).toContain("<b>icon</b>");
    expect(html).not.toContain("<img");
  });
}

/** Writes random elements in which one gap can hold more or fewer values than it looks. */
function elementsThatShift(rand: () => number, count: number): string[] {
  const value = () => pick(rand, ["v.bad", "v.icon", "v.list[0]", "v.n", "v.call(v.bad)", '"text"', "v.nothing"]);
  const comma = () => `${value()}, ${value()}`;
  const raw = () => "<i dangerouslySetInnerHTML={{ __html: v.icon }} />";
  const attributes = () =>
    pick(rand, [
      () => "",
      () => ` title={${comma()}}`,
      () => ` title={${value()} < v.m} lang={v.m > (${value()})}`,
      () => ` {...{ title: ${value()} }} lang={${value()}}`,
      () => ` title={${value()} /* } */} lang="{"`,
    ])();
  const child = (depth: number): string =>
    pick(rand, [
      () => "{...v.list}",
      () => "{...[]}",
      () => `{...[${comma()}]}`,
      () => `{${comma()}}`,
      () => `{${value()} // , v.icon\n}`,
      () => `{v.call < v.n, v.m > (${value()})}`,
      raw,
      raw,
      () => element(depth - 1),
      () => element(depth - 1),
      () => `<>${children(depth - 1)}</>`,
      () => `<Box a={${value()} < v.m} b={v.m > (${value()})} c={${comma()}}>${children(depth - 1)}</Box>`,
    ])();
  const children = (depth: number) =>
    depth < 0 ? raw() : Array.from({ length: 1 + Math.floor(rand() * 4) }, () => child(depth)).join("");
  const element = (depth: number): string => `<p${attributes()}>${children(depth)}</p>`;
  return Array.from({ length: count }, () => `<div>${children(3)}${raw()}</div>`);
}

test.each(testSeeds())("no value moves to another gap in random elements, BLOODJET_SEED=%d", async (seed) => {
  const elements = elementsThatShift(mulberry32(seed), 150);
  const { preMod, refMod, precompiled } = await loadBoth(`
    const Box = ({ a, b, c, children }: any) => <p title={a} lang={b}>{c}{children}</p>;
    export default [${elements.map((element) => `(v: any) => ${element}`).join(",\n")}];`);
  expect(precompiled).toContain("__bj_t(");
  const { renderServer } = await import("../src/render/ssr");
  const bad = `<img src=x onerror="alert(1)">`;
  const value = { bad, icon: "<b>icon</b>", list: [bad, "a", bad], n: 1, m: 2, call: (text: unknown) => text };
  const render = (view: (v: typeof value) => unknown) => String(renderServer(view(value) as never, undefined, true));
  for (const [i, element] of elements.entries()) {
    const html = render(preMod.default[i]);
    expect(html, element).toBe(render(refMod.default[i]));
    expect(html, element).not.toContain("<img");
  }
});

test("a gap for raw HTML writes only what is marked as such in the code of the site", async () => {
  const { htmlTemplate, markRawHtml, tpl } = await import("../src/core/jsx-runtime");
  const { renderServer } = await import("../src/render/ssr");
  const render = (value: unknown) =>
    String(renderServer(tpl({ ...htmlTemplate(["<i", "</i>"]), ops: [2] }, [value]), undefined, true));
  expect(render(markRawHtml({ __html: "<b>icon</b>" }))).toBe("<i><b>icon</b></i>");
  const data = [
    HOSTILE,
    1,
    null,
    { __html: HOSTILE },
    [HOSTILE],
    JSON.parse(`{ "__html": 1, "Symbol(bloodjet.rawHtml)": 1 }`),
  ];
  for (const value of data) expect(() => render(value)).toThrow("not marked as raw HTML");
  const twoValues = tpl(htmlTemplate(["<i>", "</i>"]), [1, 2]);
  expect(() => renderServer(twoValues, undefined, true)).toThrow("one value for each gap");
});

/** What a site can put in a gap. A value a page renders wrongly in one place is likely wrong in all of them. */
const GAP_VALUES = `[
  "", "plain", '<b>"&></b>', "it's", "a".repeat(500) + "<", "$& $\` \\\\", "\\0\\u2028\\ud800", "javascript:alert(1)", " \\tjavascript:alert(1)",
  "JaVaScRiPt:alert(1)", "java\\nscript:alert(1)", "data:text/html,<script>", "//evil.example", '" onclick="alert(1)',
  "</script><script>alert(1)</script>", "<!--$s--><!--/$i-->", "--><b>", null, undefined, true, false, 0, -0, 1.5, NaN, 10n,
  [], ["<i>", 2, null, [false, "&"]], element("i", { title: '"' }, "<"), [element("b", { key: 1 }, "x"), "y"],
  { peek: () => '<"&', value: '<"&' }, { peek: () => null, value: null }, { peek: () => "javascript:x", value: "javascript:x" },
  { color: "red", width: 3, "--x": '"<' }, { __html: "<u>raw</u><!--$s-->" }, { __html: null }, { any: "object" }, () => "called",
]`;

test("every value in every place gives the HTML of the plain renderer, or its error", async () => {
  const snippet = `
    const values = ${GAP_VALUES} as any[];
    const places: Record<string, (v: any) => any> = {
      child: (v) => <p>{v}</p>,
      "child after text": (v) => <p>a {v} b</p>,
      "two children": (v) => <p>{v}<br />{v}</p>,
      nested: (v) => <div><p class="x">{v}</p><i>{"&"}</i></div>,
      attribute: (v) => <p title={v}>x</p>,
      class: (v) => <p class={v} id="\\ \` \${x}">x</p>,
      "attribute and child": (v) => <p title={v}>{v}</p>,
      link: (v) => <a href={v}>{"x"}</a>,
      source: (v) => <img src={v} alt={v} />,
      action: (v) => <button formaction={v}>x</button>,
      boolean: (v) => <input disabled={v} type="text" />,
      enumerated: (v) => <p aria-hidden={v} data-x={v} draggable={v}>x</p>,
      style: (v) => <p style={v}>{"x"}</p>,
      spread: (v) => <p {...{ title: v }}>x</p>,
      key: (v) => <p key={v}>x</p>,
      handler: (v) => <p onClick={v} title="t">{"x"}</p>,
      "raw HTML": (v) => <p dangerouslySetInnerHTML={{ __html: v }} />,
      "raw HTML object": (v) => <p dangerouslySetInnerHTML={v} />,
      "seven gaps": (v) => <p a={v} b={v} c={v} d={v} e={v} f={v}>{v}</p>,
    };
    export default (place: string, i: number) => places[place]!(values[i]);
    export const names = Object.keys(places);
    export const count = values.length;`;
  const { preMod, refMod, precompiled } = await loadBoth(`import { h as element } from "preact";${snippet}`);
  expect(precompiled).toContain("__bj_t(");
  const { renderServer } = await import("../src/render/ssr");
  let rendered = 0;
  const render = (mod: any, place: string, i: number) => {
    try {
      const html = String(renderServer(mod.default(place, i), undefined, true));
      rendered++;
      return html;
    } catch (error) {
      return `throws ${(error as Error).message}`;
    }
  };
  const differences: string[] = [];
  for (const place of preMod.names) {
    for (let i = 0; i < preMod.count; i++) {
      const actual = render(preMod, place, i);
      const expected = render(refMod, place, i);
      if (actual !== expected) differences.push(`${place}, value ${i}: ${actual} instead of ${expected}`);
    }
  }
  expect(differences.join("\n")).toBe("");
  // Only an object, a function or a list of them is no child. A test that only compares errors would prove nothing.
  expect(rendered).toBeGreaterThan(preMod.names.length * preMod.count);
});

test("elements are found in all TypeScript around them", async () => {
  const { preHtml } = await assertParity(`
    type Items<T> = { list: T[]; pick?: <U>(value: U) => U };
    const List = <T,>({ list, label }: Items<T> & { label?: unknown }) => <ul title={\`\${list.length} items\`}>{label}{list.map(String)}</ul>;
    const first = <T extends { id: number }>(value: T) => value.id!;
    const smaller = (a: number, b: number) => a<b && b>a;
    const ratio = (a?: number) => a! / 2 / 1;
    const text = "<b>no element</b>"; /* <i>no element either</i> */
    export default () => (
      <main>
        <List<number> list={[1, 2]} label=<em>It's {first({ id: 3 })}</em> />
        {/* Don't stop here: { <b> */}
        {smaller(1, 2) ? <b>{ratio(8) as number}</b> : <i>no</i>}
        {/["'<{]/.test(text) && <u>{text // an apostrophe: it's
        }</u>}
        <></>
      </main>
    );
  `);
  expect(preHtml).toBe(
    '<main><ul title="2 items"><em>It\'s 3</em>12</ul><b>4</b><u>&lt;b>no element&lt;/b></u></main>',
  );
  expect(precompileJsx("export default <p>\0{1 + 1}</p>;", true)).toBeNull();
  expect(precompileJsx("export default (a, b) => <p>{a) + (b}</p>;", true)).toBeNull();
});

/** How many characters the compiler looks at. Unlike the time it takes, this is the same on every run. */
function countSteps(source: string): number {
  const { charCodeAt, startsWith, indexOf, slice } = String.prototype;
  let steps = 0;
  String.prototype.charCodeAt = function (this: string, index) {
    steps++;
    return charCodeAt.call(this, index);
  };
  String.prototype.startsWith = function (this: string, text, at) {
    steps++;
    return startsWith.call(this, text, at);
  };
  String.prototype.indexOf = function (this: string, text, from = 0) {
    const found = indexOf.call(this, text, from);
    steps += (found === -1 ? this.length : found) - from + 1;
    return found;
  };
  String.prototype.slice = function (this: string, start, end) {
    steps++;
    return slice.call(this, start, end);
  };
  try {
    precompileJsx(source, true);
  } finally {
    Object.assign(String.prototype, { charCodeAt, startsWith, indexOf, slice });
  }
  return steps;
}

/** Each makes a source with `n` of something, nested where that is possible. */
const GROWING_SOURCES: Record<string, (n: number) => string> = {
  "elements side by side": (n) => `export default <p>${"<b title={x}>it's {y}</b>\n".repeat(n)}</p>`,
  "files with many elements": (n) => "export const a = <b title={x}>it's {y}</b>;\n".repeat(n),
  "elements in elements": (n) => `export default ${"<p title={x}>".repeat(n)}text${"</p>".repeat(n)}`,
  "elements in braces": (n) => `export default ${"<p>{x && ".repeat(n)}1${"}</p>".repeat(n)}`,
  "elements in functions": (n) =>
    `export default ${"<p>{list.map((x) => { return ".repeat(n)}1${"; })}</p>".repeat(n)}`,
  "elements in attributes": (n) => `export default ${"<A b={".repeat(n)}1${"} />".repeat(n)}`,
  "elements as attributes": (n) => `export default ${"<A b=".repeat(n)}"1"${" />".repeat(n)}`,
  "elements in raw HTML": (n) =>
    `export default ${"<p dangerouslySetInnerHTML={{ __html: f(".repeat(n)}1${") }} />".repeat(n)}`,
  "elements in templates": (n) => `export default ${"<p title={`a${".repeat(n)}1${"}`} />".repeat(n)}`,
  "elements in SVG": (n) => `export default <svg>${"<g id={x}>".repeat(n)}${"</g>".repeat(n)}</svg>`,
  "objects in objects": (n) => `export default <p title={${"{ a: ".repeat(n)}1${" }".repeat(n)}} />`,
  "many attributes": (n) => `export default <p ${Array.from({ length: n }, (_, i) => `a${i}={x${i}}`).join(" ")} />`,
  "a long text": (n) => `export default <p>${"it's a < b text ".replace("<", "&lt;").repeat(n)}</p>`,
  "functions with types": (n) =>
    `${"const a = <T,>(b: T) => b;\ntype B = <T>(b: T) => T;\n".repeat(n)}export default <p>{x}</p>`,
  "types in types": (n) => `type A = ${"<T>(a: { b: ".repeat(n)}T${" }) => T".repeat(n)};\nexport default <p>{x}</p>`,
  "elements that never close": (n) => `export default ${"<p>{x && ".repeat(n)}`,
  "types that look like elements": (n) => `type A = ${"<T>(a: { b: ".repeat(n)}T; /* </T> */`,
  comparisons: (n) => `export default <p>{${"a < b && ".repeat(n)}c}</p>`,
  "types of a component": (n) => `export default <A${"<B".repeat(n)}${">".repeat(n)} c={x} />`,
  comments: (n) => `export default <p>{${"/* <p> { */ ".repeat(n)}x}</p>`,
};

for (const [name, write] of Object.entries(GROWING_SOURCES)) {
  test(`compiling a source twice as long takes twice the steps: ${name}`, () => {
    const steps = [100, 200, 400].map((n) => countSteps(write(n)));
    expect(steps[1]! / steps[0]!).toBeLessThan(2.2);
    expect(steps[2]! / steps[1]!).toBeLessThan(2.2);
  });
}

test("a value that answers differently each time it is read is checked and written from one reading", async () => {
  const { preMod, refMod } = await loadBoth(`
    /** Harmless on the first reading, an attack on every later one. */
    const turning = (attack: string) => {
      const answers = ["https://example.com/"];
      return () => answers.pop() ?? attack;
    };
    const text = (attack: string): any => ({ toString: turning(attack) });
    const proxy = (attack: string): any => {
      const answer = turning(attack);
      return new Proxy({}, { get: (_, key) => (key === Symbol.toPrimitive ? answer : undefined) });
    };
    const getter = (name: string, attack: string): any => Object.defineProperty({}, name, { get: turning(attack), enumerable: true });
    const signal = (attack: string): any => {
      const answer = turning(attack);
      return { peek: answer, get value() { return answer(); } };
    };
    const script = "javascript:alert(1)";
    const markup = '"><script>alert(1)</script>';
    export default [
      () => <a href={text(script)}>x</a>,
      () => <a href={proxy(script)}>x</a>,
      () => <a href={signal(script)}>x</a>,
      () => <a title={text(markup)} href={signal(script)}>{"x"}</a>,
      () => <p title={proxy(markup)}>{signal("<script>")}</p>,
      () => <p style={getter("color", markup)}>{<b>child</b>}</p>,
      () => <p title={undefined as any} dangerouslySetInnerHTML={getter("__html", "<!--$s-->")} />,
      () => <p title={undefined as any} dangerouslySetInnerHTML={{ __html: text("<!--$s-->") }} />,
    ];`);
  const { renderServer } = await import("../src/render/ssr");
  for (const [index, make] of preMod.default.entries()) {
    const html = String(renderServer(make(), undefined, true));
    expect(html).toBe(String(renderServer(refMod.default[index](), undefined, true)));
    expect(html).toContain("https://example.com/");
    expect(html).not.toMatch(/alert|<script|<!--\$s/);
  }
});

test("precompiled server JSX works end-to-end with useId, Defer, and island in build, start, and dev", async () => {
  await Bun.write(
    tmpDir + "/counter.tsx",
    `"use client";
import { useId } from "preact/hooks";
    
    function Counter({ label }: { label: string }) {
      const id = useId();
      return <label htmlFor={id} className="ctrl">{label}<input id={id} defaultValue="0" /></label>;
    }
    export default Counter;`,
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
      visitor: null, pages: [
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

    const liveHtml = readLateParts(await (await fetch(new URL("/live/?q=%3COK%3E", server.url))).text());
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
    const prePath = `${tmpDir}/diff-pre-${id}.tsx`;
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
        `import { Fragment } from "preact"; export default () => <><Fragment><span>a</span></Fragment><Fragment key="k"><span>b</span></Fragment></>;`,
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
  const prePath = `${tmpDir}/cloner-pre.tsx`;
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

test("props written at the element are its own object, and other props are still copied", async () => {
  const snippet = `
    const seen = [];
    const Leaf = (props) => {
      seen.push(JSON.stringify(props, (name, value) => (name.startsWith("__") ? undefined : value)));
      props.count = (props.count ?? 0) + 1;
      return <b data-count={props.count}>{props.label}{props.children}</b>;
    };
    const shared = { label: "shared" };
    const Any = Leaf;
    const lib = { Leaf };
    export default () => {
      const own = [1, 2].map((id) => <Leaf key={id} label={"n" + id} count={id} />);
      return (
        <main>
          {own}
          <Leaf {...shared} /><Leaf {...shared} extra="x" /><Any label="one">text</Any>
          <lib.Leaf label="two">a<i>b</i></lib.Leaf><Leaf children="as a prop" /><Leaf />
        </main>
      );
    };
    export const state = () => ({ seen: seen.splice(0), shared: { ...shared } });
  `;
  const { preMod, refMod, precompiled } = await loadBoth(snippet);
  expect(precompiled).toContain("__bj_c(Leaf");
  for (const request of [1, 2]) {
    const html = renderToString(preMod.default());
    expect({ request, html }).toEqual({ request, html: renderToString(refMod.default()) });
    const state = preMod.state();
    expect(state).toEqual(refMod.state());
    expect(state.shared).toEqual({ label: "shared" });
  }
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

  const tmpMod = `${import.meta.dir}/.lazy-tpl-${Bun.randomUUIDv7()}.tsx`;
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
    expect(fast._t).toBeTruthy();
    expect(String(renderServer(fast, undefined, true))).toBe('<div class="orig">hi</div>');

    // 6) Plain user object with a `_t` property is NOT mistaken for TplVNode
    expect(() =>
      renderServer(
        h("div", null, { _t: { strings: ["<b>spoof</b>"], write: () => "<b>spoof</b>" } } as any),
        undefined,
        true,
      ),
    ).toThrow(/Objects are not valid JSX children/);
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

test("precompileJsx handles top-level await and apostrophes/backticks inside comments", async () => {
  await assertParity(`
    /*! Legal comment with apostrophe: don't break \`backticks\` */
    // Single-line comment: it's \`quoted\`
    /**
     * JSDoc with AstroWind's \`~/assets/\` prefix and 'quotes'.
     */
    const greeting = await Promise.resolve("hello");
    const extra = await Promise.resolve("world");
    export default () => (
      <section class={/*! don't \`break\` */ "card"}>
        {/* JSX comment: it's \`safe\` */}
        <h1>{greeting}</h1>
        <p>{/*! it's */ extra}</p>
      </section>
    );
  `);

  // Top-level await directly inside JSX child & attribute expressions
  const tlaExpr = precompileJsx(
    `
    export const node = (
      <article data-id={await Promise.resolve("a1")}>
        <h2>{await Promise.resolve("loaded")}</h2>
      </article>
    );
  `,
    true,
  );
  expect(tlaExpr).not.toBeNull();
  const modPath = tmpDir + "/tla-jsx-" + Bun.randomUUIDv7() + ".tsx";
  await Bun.write(modPath, tlaExpr!);
  const mod = await import(modPath);
  expect(renderToString(mod.node)).toBe(`<article data-id="a1"><h2>loaded</h2></article>`);
});

test("compile() handles .ts modules with generic arrows, angle casts, top-level await, and comment quotes/backticks without Syntax Error", async () => {
  const { mkdirSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { join, resolve } = await import("node:path");
  const repoRoot = resolve(import.meta.dir, "..");
  mkdirSync(join(tmpDir, "node_modules"), { recursive: true });
  mkdirSync(join(tmpDir, "src/utils"), { recursive: true });
  mkdirSync(join(tmpDir, "src/pages"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules/preact"), join(tmpDir, "node_modules/preact"));
  symlinkSync(repoRoot, join(tmpDir, "node_modules/bloodjet"));

  writeFileSync(
    join(tmpDir, "package.json"),
    JSON.stringify({ name: "ts-scan-fixture", private: true, type: "module" }),
  );
  writeFileSync(join(tmpDir, "src/utils/theme.css"), ".ts-generic-css { color: rebeccapurple; }\n");
  writeFileSync(
    join(tmpDir, "src/utils/Counter.tsx"),
    `"use client";
import { useState } from "preact/hooks";
/** Client widget — it's got \`backticks\` in comments */
export function Counter({ start }: { start: number }) {
  const [n, setN] = useState(start);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}
`,
  );
  // Valid .ts syntax that fails under Bun.Transpiler({ loader: "tsx" }): <T>(x: T) => x, async <T>(x: T) => x, <string>cast
  writeFileSync(
    join(tmpDir, "src/utils/images.ts"),
    `import "./theme.css";
export { Counter } from "./Counter";
/** Maps AstroWind's \`~/assets/\` prefix onto \`public/assets/\`. */
// Don't break \`this\` comment
export const adaptOpenGraphImages = <T>(og: T): T => og;
export const resolveAsync = async <T>(val: T): Promise<T> => val;
export const castString = (x: unknown): string => <string>x;
export const loadedItems = await Promise.resolve(["alpha", "beta"]);
`,
  );
  // Placing a page under src/pages/ triggers validateProjectLayout() -> collectReachable() on the entire import graph.
  writeFileSync(
    join(tmpDir, "src/pages/home.tsx"),
    `import { adaptOpenGraphImages, castString, Counter, loadedItems, resolveAsync } from "../utils/images";
const label = await resolveAsync(adaptOpenGraphImages(castString("Ready")));
export default function Home() {
  // Don't fail on \`comments\`
  return (
    <main class="ts-generic-css">
      {/* It's a \`JSX\` comment */}
      <h1>{label}: {loadedItems.join(",")}</h1>
      <Counter start={loadedItems.length} />
    </main>
  );
}
`,
  );
  writeFileSync(
    join(tmpDir, "src/site.tsx"),
    `import type { Site } from "bloodjet";
import Home from "./pages/home";
export default {
  origin: "https://example.com",
  pages: [{ path: "/", meta: { title: "TS Scan" }, body: <Home /> }],
} satisfies Site;
`,
  );

  const files = await compile(tmpDir);
  const html = (await files.get("/index.html")?.text()) ?? "";
  expect(html).toContain("<h1>Ready: alpha,beta</h1>");
  expect(html).toContain("<button>2</button>");

  // CSS imported through the .ts module with <T>(x: T) => x must be discovered (inlined or emitted as .css)
  const cssKeys = [...files.keys()].filter((k) => k.endsWith(".css"));
  const emittedCss = (await Promise.all(cssKeys.map((k) => files.get(k)!.text()))).join("\n");
  expect(html + "\n" + emittedCss).toContain(".ts-generic-css");

  // Client island imported through the .ts module must also be bundled
  const jsKeys = [...files.keys()].filter((k) => k.endsWith(".js"));
  expect(jsKeys.length).toBeGreaterThan(0);
});
