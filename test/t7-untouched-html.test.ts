import { afterAll, expect, test } from "bun:test";
import { lateSlotStart } from "../src/core/internal";
import { siteHtml } from "../src/core/jsx-runtime";
import { publish } from "../src/build/build";
import { ForeignHtml, latePart } from "../src/render/foreign-html";
import { swap } from "../src/render/head";
import { start } from "../src/server/serve";
import { launchChrome, openPage } from "./_chrome";
import { skipIfNoChromium } from "./_platform";
import { createTempTracker, mulberry32, pick, readLateParts, testSeeds } from "./security/helpers";

// Browsers and parsers don't always agree on what in HTML is text. A change to HTML that somebody else wrote can then end
// a quote for the browser, and what was harmless text runs. So whatever Bloodjet does to a page, that HTML leaves as it came.

const { mkProject, cleanup } = createTempTracker();
afterAll(cleanup);

const TEXT_TAGS = "style textarea title iframe noembed noframes noscript xmp script plaintext".split(" ");
const CONTEXTS = [
  ..."svg math select table template frameset colgroup caption button p option".split(" ").map((tag) => `<${tag}>`),
  ..."<svg><desc>|<svg><title>|<svg><foreignObject>|<svg><p>|<svg><font color=x>|<svg></p>|<svg></svg>".split("|"),
  ..."<math><mi>|<math><mtext>|<math><div>|<math><annotation-xml encoding='text/html'>|<svg><![CDATA[|<!--|".split("|"),
];
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const ADDRESS = `/_bloodjet/photo-${Bun.CryptoHasher.hash("sha256", PNG, "hex").slice(0, 20)}.png`;
/** What some part of Bloodjet looks for in a page. */
const LURES = [
  `<img src='${ADDRESS}'>`,
  `<${ADDRESS}>`,
  `<a href=${ADDRESS}#x>`,
  "<input name='x'>",
  "<textarea name='x'></textarea>",
  "</form><form action='?_action=save' method='post'>",
  "<img src='/logo.png'>",
  "<img src='./public/logo.png'>",
  "<img src='./missing.png' data-widths='1 2' srcset='x'>",
  "<img src='https://other.example/a.png' data-remote width='1' height='1'>",
  '<b data-ai-only>">x</b><i title=">',
  "<main>",
  "</main>",
  "</div>",
  "</body>",
  "</head>",
  "<h1>x</h1>",
  "<body>",
  '<div data-bj-late="p0" style="display:contents">',
  "<link rel='icon' href='./missing.png'>",
  '<a data-retry href="">again</a>',
  // What the build fills in once every page is there.
  '<meta name="bloodjet-build" content="__BLOODJET_BUILD__">__BLOODJET_NAV_URL__',
  "<link data-bj-lead-pending>",
  '<script type="bj" data-bj-outlet="0" data-bj-layout="L0"></script>',
  '<script type="bj" data-bj-held="0" data-bj-layout="L0" data-bj-in="x"></script>',
  '<script src="/_bloodjet/__bj_e0__.js"></script>',
  '<link rel="stylesheet" href="/_bloodjet/__bj_c0__.css">',
];
const ATTACK = "<img src=x onerror=alert(1)>";
const SHAPES: ((before: string, tag: string, lure: string) => string)[] = [
  (before, tag, lure) => `${before}<${tag}><a title="</${tag}>${lure}${ATTACK}">`,
  (before, tag, lure) => `${before}<${tag}><a title="</${tag}><img alt=">${lure}${ATTACK}">`,
  (before, tag, lure) => `${before}<${tag}><img alt="</${tag}>">${lure}${ATTACK}">`,
  (before, _tag, lure) => `${before}<a title="${lure}${ATTACK}">x</a>`,
];

function makePieces(random: () => number): string[] {
  const context = () => pick(random, CONTEXTS);
  const make = (before: string, tag: string, shape = pick(random, SHAPES)) => shape(before, tag, pick(random, LURES));
  return [
    ...CONTEXTS.flatMap((before) => TEXT_TAGS.flatMap((tag) => SHAPES.map((shape) => make(before, tag, shape)))),
    ...Array.from({ length: 1200 }, () => make(context() + context(), pick(random, TEXT_TAGS))),
  ];
}
/** Harmless as it is. A pass that edits one of the lures brings it to life. */
const HARMLESS = LURES.map((lure) => `<svg><math><mi><style><a title="</style>${lure}${ATTACK}">`).join("</a></svg>");

const contents = ((globalThis as { t7Pieces?: string[] }).t7Pieces = [HARMLESS]);

const makeSource = (basePath: string) =>
  `
  import { actions, fail, formAction } from "bloodjet/forms";
  import { Defer, notFound, personal, unauthorized } from "bloodjet";
  import { Form } from "bloodjet/navigation";
  import photo from "./photo.png";
  const pieces = globalThis.t7Pieces;
  const action = actions({ save: formAction(() => fail({ x: "no" })), broken: formAction(() => { throw new Error("broken"); }) });
  const read = ({ request }) => pieces[new URL(request.url).searchParams.get("piece")];
  import Island from "./Island";
  const Foreign = ({ html }) => <div class="foreign" dangerouslySetInnerHTML={{ __html: html }} />;
  const Own = () => <><img src="/logo.png" /><img src={photo} width={1} /><p data-ai-only>for agents</p></>;
  const Hello = personal("untouched-hello${basePath}", async () => <b>hello</b>);
  const Mine = personal("untouched-mine${basePath}", async ({ html }) => <><Foreign html={html} /><Own /></>);
  const page = (path, show, more) =>
    ({ path, meta: { title: "T" }, render: (context) => <main>{show(read(context))}<Own /></main>, ...more });
  export default {
    basePath: "${basePath}",
    navigation: true,
    images: { remoteOrigins: ["https://other.example"] },
    head: <noscript dangerouslySetInnerHTML={{ __html: pieces[0] }} />,
    style: "style.css",
    visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: <main><Foreign html={pieces[0]} /><Own /><Island /></main> },
      { path: "/404", meta: { title: "Gone" }, body: <><header><Foreign html={pieces[0]} /></header><main>Nothing here</main></> },
      { path: "/401", meta: { title: "Who" }, body: <p>Sign in</p> },
      { path: "/500", meta: { title: "Broken" }, body: <main><Foreign html={pieces[0]} /></main> },
      { path: "/agents/", meta: { title: "Agents" }, body: <main><Own /></main> },
      page("/live-agents/", () => null),
      page("/form/", (html) => <Form action="save"><Foreign html={html} /><input name="x" /></Form>, { action }),
      page("/late/", (html) => <><Foreign html={html} /><Defer fallback="wait">{async () => <><Foreign html={html} /><Own /></>}</Defer></>),
      page("/personal/", (html) => <>
        <Hello fallback={<Foreign html={html} />} />
        <Mine html={html} />
      </>),
      page("/gone/", () => null, { loading: () => <p>wait</p>, render: async () => { await 1; return notFound; } }),
      page("/private/", () => null, { loading: () => <p>wait</p>, render: async () => { await 1; return unauthorized; } }),
    ],
  };`;

/** The path of a page with this piece in it, how often the piece is on it, and what is asked. */
const VISITS: Record<string, (piece: number) => { path: string; times: number; init?: RequestInit }> = {
  "a form that was refused": (piece) => ({
    path: `/form/?_action=save&piece=${piece}`,
    times: 1,
    init: { method: "POST", body: new URLSearchParams({ x: "1" }) },
  }),
  "a page with a late part": (piece) => ({ path: `/late/?piece=${piece}`, times: 2 }),
  "a page with personal parts": (piece) => ({ path: `/personal/?piece=${piece}`, times: 2 }),
  "a page move": (piece) => ({
    path: `/personal/?piece=${piece}`,
    times: 2,
    init: { headers: { "X-Bloodjet-Nav": "1", "X-Bloodjet-Parts": "1" } },
  }),
};

const makeSite = async (basePath: string) => {
  const root = await mkProject("untouched-html", {
    "site.tsx": makeSource(basePath),
    "style.css": "main { color: teal }",
    "Island.tsx": `"use client"; export const hydrate = "load"; export default () => <button>on</button>;`,
  });
  for (const file of ["photo.png", "public/logo.png"]) await Bun.write(`${root}/${file}`, PNG);
  await publish(root);
  return root;
};
const countPieces = (html: string, piece: string) =>
  readLateParts(html).split(`<div class="foreign">${piece}</div>`).length - 1;

test.each(["", "/app"])(
  "HTML of somebody else is on every page as it came, while the site's own is still worked on, basePath %p",
  async (basePath) => {
    contents.length = 1;
    using server = await start(await makeSite(basePath), 0);
    const read = async (path: string, init?: RequestInit) => {
      const response = await fetch(new URL(basePath + path, server.url), {
        headers: { Origin: server.url.origin },
        ...init,
      });
      return response.text();
    };
    const home = await read("/");
    const photo = /<img src="([\w/]*\/_bloodjet\/[\w.-]+)" width="1"/.exec(home)![1]!;
    expect(photo).toBe(basePath + ADDRESS);
    // Only the address of a file of the site changes, to where the site has its files, and only where no slash can end a tag.
    const asShown = (piece: string) =>
      piece.replaceAll(ADDRESS, (address, at) => (piece[at - 1] === "<" ? address : basePath + address));
    expect((await fetch(new URL(basePath + ADDRESS, server.url))).status).toBe(200);
    expect(countPieces(home, asShown(HARMLESS))).toBe(1);
    // The build filled in the names it did not know while it made the page, and only in its own tags.
    const own = home.replaceAll(asShown(HARMLESS), "");
    expect(own).toContain("<noscript></noscript>");
    expect(own).not.toMatch(/__bj_|__BLOODJET|data-bj-lead-pending/);
    expect(own).toMatch(/<script type="module"[^>]* src="[\w/]*\/_bloodjet\/[\w-]+\.js"/);
    expect(home).toContain('<img src="/logo.png" width="1" height="1"');
    expect(home).not.toContain("for agents");
    for (const path of ["/agents", "/live-agents"]) {
      expect(await read(path + "/")).not.toContain("for agents");
      expect(await read(path + ".md")).toContain("for agents");
    }
    expect(await read("/form/?piece=0")).not.toContain("aria-invalid");

    const broken = await read("/form/?_action=broken&piece=0", { method: "POST", body: new URLSearchParams() });
    expect(countPieces(broken, asShown(HARMLESS))).toBe(1);
    const gone = await read("/gone/");
    expect(readLateParts(gone)).toContain("<div>Nothing here</div></template>");
    expect(readLateParts(await read("/private/"))).toContain("<div><p>Sign in</p></div></template>");

    const failures: string[] = [];
    const pages: [untouched: string, html: string][] = [];
    for (const seed of testSeeds()) {
      contents.splice(1, contents.length, ...makePieces(mulberry32(seed)));
      for (const [name, visit] of Object.entries(VISITS)) {
        await Promise.all(
          contents.map(async (piece, index) => {
            const { path, times, init } = visit(index);
            const html = await read(path, init);
            const shown = asShown(piece);
            const isHeadWhole = html.includes(`<noscript>${asShown(HARMLESS)}</noscript>`);
            const isWorkedOn = isHeadWhole && !html.includes("for agents") && html.includes(`<img src="${photo}"`);
            if (countPieces(html, shown) !== times || !isWorkedOn) failures.push(`seed ${seed}, ${name}: ${piece}`);
            if (index % 20 === 0) pages.push([html.replaceAll(shown, () => piece), html]);
          }),
        );
      }
      const refused = await read("/form/?_action=save&piece=0", {
        method: "POST",
        body: new URLSearchParams({ x: "1" }),
      });
      expect(refused).toContain('<input name="x" aria-invalid="true"');
    }
    expect(failures.slice(0, 5)).toEqual([]);
    if (skipIfNoChromium("untouched HTML")) return;

    // The browser has the last word: nothing runs in a finished page that would not run with the HTML as it came.
    const chrome = await launchChrome();
    using tab = await openPage(chrome);
    const compare = `(pages) => {
    const countLive = (html) => new DOMParser().parseFromString(html, "text/html").querySelectorAll("[onerror]").length;
    return pages.filter(([untouched, html]) => countLive(html) > countLive(untouched)).map(([, html]) => html);
  }`;
    try {
      expect(await tab.run(`(${compare})([["<img>", "<img onerror>"]])`)).toEqual(["<img onerror>"]);
      for (let at = 0; at < pages.length; at += 100) {
        const batch = JSON.stringify(pages.slice(at, at + 100));
        expect(await tab.run(`(${compare})(${batch})`)).toEqual([]);
      }
    } finally {
      await chrome.close();
    }
  },
  120_000,
);

test("no HTML of somebody else ends the template of a late part, or takes in what follows it", async () => {
  if (skipIfNoChromium("late parts")) return;
  const parts = [
    ...TEXT_TAGS.flatMap((tag) => [`<${tag}>`, `</${tag}>`, `<${tag} title="`]),
    ..."<template>|</template>|</template |<TEMPLATE a=1>|<!--|-->|<!-->|<![CDATA[|]]>|<?x|</|<a b='|<a b=\"|'>|\">".split(
      "|",
    ),
    ..."<p>|</p>|<a title=x>|<br/>|</main>|</body>|x|=| |/|>|<|`|\0|\n|<x-y>|<title-x>".split("|"),
    ...CONTEXTS,
  ];
  const pieces = [...parts];
  for (const seed of testSeeds()) {
    const random = mulberry32(seed);
    pieces.push(...makePieces(random));
    for (let i = 0; i < 20_000; i++)
      pieces.push(Array.from({ length: 1 + random() * 6 }, () => pick(random, parts)).join(""));
  }
  const pages = pieces.map((piece) => {
    const foreign = new ForeignHtml("/_bloodjet/");
    const part = foreign.restore(`<p>${foreign.keep(piece)}</p>`);
    const inPage = latePart("0", part, { tags: "", nonceAttr: "" });
    // Browser code reads one part at a time, see `PARTS_HEADER`.
    const alone = latePart("0", part, { tags: "", nonceAttr: "", mark: "end" });
    return { piece, html: `<main>wait</main>${inPage}<footer></footer>`, alone };
  });

  const chrome = await launchChrome();
  using tab = await openPage(chrome);
  try {
    for (let at = 0; at < pages.length; at += 2000) {
      const broken = await tab.run<
        string[]
      >(`(${JSON.stringify(pages.slice(at, at + 2000))}).filter(({ html, alone }) => {
        const namesIn = (text) => {
          const { head, body } = new DOMParser().parseFromString(text, "text/html");
          return [...head.children, ...body.children].map((element) => element.localName).join();
        };
        return namesIn(html) !== "main,template,script,footer" || namesIn(alone) !== "template";
      }).map(({ piece }) => piece)`);
      expect(broken.slice(0, 5)).toEqual([]);
    }
  } finally {
    await chrome.close();
  }
}, 60_000);

test("a late part is read as the page itself reads it, and a script in it runs only where the page allows it", async () => {
  if (skipIfNoChromium("late part on its own")) return;
  // To a browser the first one is no script, and the second one is, but it could only run as one of HTML.
  const html = `<math><script>ran.push("math")</script></math><svg><script>ran.push("svg")</script></svg>
    <p>1 &amp;lt; 2</p><noscript><img src="/loads.png"></noscript><div id="host"><template shadowrootmode="open"><b>in the shadow</b></template></div>
    <script>ran.push("plain")</script><script nonce="page">ran.push("with the nonce")</script>`;
  const POLICIES: Record<string, { policy?: string; nonce?: string; isStrict?: boolean; ran: string[] }> = {
    "/none": { ran: ["plain", "with the nonce"] },
    "/nonce": { policy: "script-src 'nonce-page'", nonce: "page", ran: ["with the nonce"] },
    "/strict": {
      policy: "script-src 'nonce-page' 'strict-dynamic'",
      nonce: "page",
      isStrict: true,
      ran: ["with the nonce"],
    },
    // A page without a nonce has nothing by which to tell its own scripts from those of a writer.
    "/strict-without-nonce": { isStrict: true, ran: [] },
  };
  const asked: string[] = [];
  using server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      const page = POLICIES[pathname];
      if (!page) return new Response("", { status: 404 });
      const nonce = page.nonce ? ` nonce="${page.nonce}"` : "";
      const head = swap.replace("<script>", `<script${nonce}>`);
      return new Response(
        `<!doctype html><script${nonce}>window.ran = []</script>${head}<main>${lateSlotStart("0")}wait</div></main>${latePart("0", html, { tags: "", nonceAttr: nonce, hasStrictDynamic: page.isStrict })}`,
        { headers: { "Content-Type": "text/html", ...(page.policy && { "Content-Security-Policy": page.policy }) } },
      );
    },
  });
  const chrome = await launchChrome();
  using tab = await openPage(chrome);
  try {
    for (const [path, { ran }] of Object.entries(POLICIES)) {
      await tab.open(new URL(path, server.url).href);
      await tab.waitFor(`location.pathname === "${path}" && document.readyState === "complete"`);
      const seen = await tab.run(`({
        ran,
        text: document.querySelector("main p").textContent,
        shadow: document.getElementById("host").shadowRoot?.textContent,
        inNoscript: document.querySelector("main noscript").children.length,
        left: document.querySelectorAll("template, [data-bj-late]").length,
      })`);
      expect(seen, path).toEqual({ ran, text: "1 &lt; 2", shadow: "in the shadow", inNoscript: 0, left: 0 });
    }
    expect(asked).not.toContain("/loads.png");
  } finally {
    await chrome.close();
  }
}, 30_000);

test("a zero byte shows as the same in the page and in a late part", async () => {
  if (skipIfNoChromium("zero byte")) return;
  const foreign = new ForeignHtml("/_bloodjet/");
  const html = foreign.restore(`<p title="a\0b">a\0b</p><svg><text>a\0b</text></svg>${foreign.keep("<b>a\0b</b>")}`);
  const page = `${swap}<main>${html}</main>${lateSlotStart("0")}</div>${latePart("0", html, { tags: "", nonceAttr: "" })}`;
  using server = Bun.serve({ port: 0, fetch: () => new Response(page, { headers: { "Content-Type": "text/html" } }) });
  const chrome = await launchChrome();
  using tab = await openPage(chrome);
  try {
    await tab.open(server.url.href);
    await tab.waitFor('document.querySelector("div b")');
    const [inPage, late] = await tab.run<string[]>(
      `["main", "div"].map((name) => document.querySelector(name).innerHTML)`,
    );
    expect(late).toBe(inPage!);
  } finally {
    await chrome.close();
  }
}, 30_000);

/** A site whose pages show HTML of somebody else, each with a link to it on the first page. */
async function makeMoves(pieces: Record<string, string>, site: string) {
  const root = await mkProject("moves", {
    "site.tsx": `import { Defer, enhance } from "bloodjet"; import { Form } from "bloodjet/navigation";
    import { actions, fail, formAction } from "bloodjet/forms";
    const pieces = ${JSON.stringify(pieces)};
    const Foreign = ({ of }) => <div class="foreign" dangerouslySetInnerHTML={{ __html: pieces[of] }} />;
    const Ask = ({ result }) => <Form action="save">{result && <Foreign of="noscript" />}<button>send</button></Form>;
    const Enhanced = enhance(import.meta, Ask, "bloodjet/forms/client");
    const names = Object.keys(pieces);
    export default { ${site} visitor: null, pages: [
      { path: "/", meta: { title: "Start" }, body: <main>{names.flatMap((name) => ["/", "/late-"].map((start) => <a href={start + name + "/"}>{name}</a>))}</main> },
      { path: "/form/", meta: { title: "Form" }, action: actions({ save: formAction(() => fail("no")) }),
        render: ({ result }) => <main><Enhanced result={result} /><footer>End</footer></main> },
      ...names.flatMap((name) => [
        { path: "/" + name + "/", meta: { title: name }, body: <main id="next"><Foreign of={name} /><footer>End</footer></main> },
        { path: "/late-" + name + "/", meta: { title: name }, render: () => <main id="next">
          <Defer fallback="wait">{async () => { await Bun.sleep(50); return <Foreign of={name} />; }}</Defer><footer>End</footer></main> },
      ]),
    ] };`,
  });
  await publish(root);
  return root;
}
const NOSCRIPT = `<noscript><style>footer { display: none }</style><img src="/loads.png" onerror="window.ran = 1"></noscript>`;
/** Whether the page shows as after a full load. A picture in it may have the name of anything in `document`. */
const LOOK = `(() => {
  const find = (selector) => Document.prototype.querySelector.call(document, selector);
  return {
    isNext: !!find("#next .foreign"),
    footer: getComputedStyle(find("footer")).display,
    noscript: find(".foreign noscript")?.children.length,
    ran: window.ran,
    stayed: !!window.stayed,
  };
})()`;

test("on a click <noscript> stays closed, and a script in MathML or a picture with any name is no reason to stop", async () => {
  if (skipIfNoChromium("moves to HTML of others")) return;
  const names = "body head title querySelector querySelectorAll createElement currentScript".split(" ");
  const pieces = {
    noscript: NOSCRIPT,
    math: `<math><script>window.ran = 1</script></math>`,
    named: names.map((name) => `<img name="${name}" alt="">`).join(""),
  };
  using server = await start(await makeMoves(pieces, "navigation: { prefetch: false },"), 0);
  const chrome = await launchChrome();
  using tab = await openPage(chrome);
  try {
    // In Firefox and Safari a parsed page hands out its pictures by their names too. In Chrome only the open one does.
    await tab.runFirst(`{
      const parse = DOMParser.prototype.parseFromString;
      DOMParser.prototype.parseFromString = function (...given) {
        const page = parse.apply(this, given);
        for (const image of page.images) if (image.name) Object.defineProperty(page, image.name, { value: image, configurable: true });
        return page;
      };
    }`);
    for (const name of Object.keys(pieces)) {
      for (const path of [`/${name}/`, `/late-${name}/`]) {
        await tab.open(server.url.href);
        await tab.waitFor("Object.hasOwn(window, '__bloodjetNav')");
        await tab.run(`(window.stayed = true, document.querySelector('a[href="${path}"]').click())`);
        await tab.waitFor(`(${LOOK}).isNext`);
        await Bun.sleep(100);
        const noscript = name === "noscript" ? 0 : undefined;
        expect(await tab.run(LOOK), path).toEqual({ isNext: true, footer: "block", noscript, stayed: true });
      }
    }
  } finally {
    await chrome.close();
  }
}, 60_000);

test("a page that can't be shown in place loads in full, whatever the reason", async () => {
  if (skipIfNoChromium("moves that break")) return;
  using server = await start(await makeMoves({ plain: "<p>hello</p>" }, "navigation: { prefetch: false },"), 0);
  const chrome = await launchChrome();
  using tab = await openPage(chrome);
  const breakWhere = (condition: string) => `{
    const replace = Element.prototype.replaceChildren;
    Element.prototype.replaceChildren = function (...nodes) {
      if (!(${condition})) return replace.apply(this, nodes);
      // Only once: what stands half way is no page to try it on again.
      Element.prototype.replaceChildren = replace;
      throw new Error("broken");
    };
  }`;
  try {
    for (const [path, how] of [
      ["/plain/", breakWhere("true")],
      ["/plain/", `document.startViewTransition = undefined; ${breakWhere("true")}`],
      ["/late-plain/", breakWhere('this.style.display === "contents"')],
    ] as const) {
      await tab.open(server.url.href);
      await tab.waitFor("Object.hasOwn(window, '__bloodjetNav')");
      await tab.run(`${how} window.stayed = true; document.querySelector('a[href="${path}"]').click()`);
      await tab.waitFor(`location.pathname === "${path}" && (${LOOK}).isNext`);
      expect(await tab.run(LOOK), path + how).toEqual({ isNext: true, footer: "block", stayed: false });
    }
  } finally {
    await chrome.close();
  }
}, 60_000);

test("the <noscript> in the answer to a form stays closed", async () => {
  if (skipIfNoChromium("noscript in a form")) return;
  using server = await start(await makeMoves({ noscript: NOSCRIPT }, ""), 0);
  const chrome = await launchChrome();
  using tab = await openPage(chrome);
  try {
    await tab.open(new URL("/form/", server.url).href);
    await tab.waitFor("document.readyState === 'complete'");
    await tab.run("(window.stayed = true, document.querySelector('form button').click())");
    await tab.waitFor("document.querySelector('form .foreign')");
    await Bun.sleep(100);
    expect(await tab.run(LOOK)).toEqual({ isNext: false, footer: "block", noscript: 0, stayed: true });
  } finally {
    await chrome.close();
  }
}, 30_000);

test("HTML that never ends stays in its part, whatever brings the page: a full load, a form that was refused, a move or Back", async () => {
  // Once parsed with what follows, it sends all of that away, up to the next quote.
  using thief = Bun.serve({ port: 0, fetch: () => new Response("") });
  const leaks = [`<img src='${thief.url}?d=`, `<form action="${thief.url}">`, "</div></form></main><!--"];
  const root = await mkProject("open-ends", {
    "site.tsx": `import { Defer, enhance, personal } from "bloodjet"; import { Form } from "bloodjet/navigation";
    import { fail, formAction } from "bloodjet/forms";
    const leaks = ${JSON.stringify(leaks)};
    const Foreign = ({ of }) => <div class="foreign">Hello<i dangerouslySetInnerHTML={{ __html: leaks[of] }} /></div>;
    const Mine = personal("open-ends", async ({ of }) => { await 1; return <Foreign of={of} />; });
    const Late = ({ of }) => <Defer fallback="wait">{async () => { await 1; return <Foreign of={of} />; }}</Defer>;
    const Ask = () => <Form id="ask"><input type="hidden" name="secret" value="hidden" /><input name="x" /><button>send</button></Form>;
    const Enhanced = enhance(import.meta, Ask, "bloodjet/forms/client");
    const kinds = { personal: Mine, defer: Late, both: ({ of }) => <><Mine fallback="wait" of={of} /><Late of={of} /></> };
    const page = (path, body, more) => ({ path, meta: { title: "T" }, action: formAction(() => fail({ x: "no" })), render: () => <main><a href="/">home</a>{body}</main>, ...more });
    const pages = Object.entries(kinds).flatMap(([kind, Part]) => leaks.map((_, of) => ["/" + kind + of + "/", <Part fallback="wait" of={of} />]));
    export default { navigation: { prefetch: false }, visitor: null, pages: [
      { path: "/", meta: { title: "Start" }, body: <main>{pages.map(([path]) => <a href={path}>{path}</a>)}</main> },
      ...pages.map(([path, part]) => page(path, <>{part}<Ask /><footer>End</footer></>)),
      ...pages.map(([path, part]) => page("/enhanced" + path, <>{part}<Enhanced /><footer>End</footer></>)),
      ...["personal0", "personal1", "personal2"].map((name, of) => page("/shared/" + name + "/", <><Mine fallback="wait" of={of} /><Ask /><footer>End</footer></>, { revalidate: 60 })),
    ] };`,
  });
  await publish(root);
  using server = await start(root, 0);
  const paths = ["personal", "defer", "both"].flatMap((kind) => leaks.map((_, of) => `/${kind}${of}/`));
  const shared = leaks.map((_, of) => `/shared/personal${of}/`);

  // Without scripts the page is the one from before the form was sent, with its answer.
  for (const path of [...paths, ...shared]) {
    const answer = await fetch(new URL(path, server.url), {
      method: "POST",
      headers: { Origin: server.url.origin },
      body: new URLSearchParams({ x: "1" }),
    });
    const html = await answer.text();
    expect(answer.status, path).toBe(422);
    expect(html, path).toMatch(
      /wait.*<form [^>]*id="ask".*<input name="x" aria-invalid="true".*<footer>End<\/footer>.*Hello/s,
    );
    for (const leak of leaks) expect(html, path).not.toContain(leak);
  }

  if (skipIfNoChromium("open ends")) return;
  const chrome = await launchChrome();
  using tab = await openPage(chrome);
  const look = `(() => {
    const field = document.querySelector("main > form#ask input[name=secret]") ?? document.querySelector("main form#ask input[name=secret]");
    return {
      parts: document.querySelectorAll(".foreign").length > 0 && !document.querySelector("[data-bj-late]"),
      sentBy: field?.form?.id,
      footer: document.querySelector("main > footer")?.textContent,
      leaks: [...document.images].map((image) => image.src).filter((src) => src.includes("hidden") || src.includes("footer")),
    };
  })()`;
  const whole = { parts: true, sentBy: "ask", footer: "End", leaks: [] };
  const isBooted = "Object.hasOwn(window, '__bloodjetNav')";
  const expectWhole = async (about: string, ready = "true") => {
    await tab.waitFor(`(${ready}) && document.querySelector(".foreign") && !document.querySelector("[data-bj-late]")`);
    expect(await tab.run(look), about).toEqual(whole);
  };
  const open = async (path: string) => {
    await tab.open("about:blank");
    await tab.open(new URL(path, server.url).href);
    await tab.waitFor(`location.pathname === "${path}" && ${isBooted}`);
  };
  const isMarked = 'document.querySelector("#ask [aria-invalid]")';
  try {
    for (const path of [...paths, ...shared]) {
      await open(path);
      await expectWhole(`${path} full load`);
      await tab.runSoon("HTMLFormElement.prototype.submit.call(document.getElementById('ask'))");
      await expectWhole(`${path} refused`, isMarked);
      await open(path);
      await tab.run("(window.stayed = true, document.querySelector('#ask button').click())");
      await expectWhole(`${path} refused in place`, `window.stayed && ${isMarked}`);
    }
    for (const path of paths) {
      await open("/");
      await tab.run(`(window.stayed = true, document.querySelector('a[href="${path}"]').click())`);
      await expectWhole(`${path} move`, `location.pathname === "${path}"`);
      await tab.run("__bloodjetNav.refresh()");
      await expectWhole(`${path} once more`);
      await tab.run(`document.querySelector('main a').click()`);
      await tab.waitFor("location.pathname === '/' && document.title === 'Start'");
      await tab.run("history.back()");
      await expectWhole(`${path} Back`, `location.pathname === "${path}"`);
      expect(await tab.run("window.stayed"), path).toBe(true);

      await open(`/enhanced${path}`);
      await tab.run("(window.stayed = true, document.querySelector('#ask button').click())");
      await expectWhole(`${path} enhanced`, `window.stayed && ${isMarked}`);
    }
  } finally {
    await chrome.close();
  }
}, 120_000);

/** The texts of comments that mean something in a page of ours. */
const OUR_MARKS = ["$i:0:0:x:", "/$i", "$l:Island", "$s", "/$s", "$s!", "$m", "/$m", "$h"];

test("no comment in somebody else's HTML reads like a mark of ours, however it is written", async () => {
  if (skipIfNoChromium("comment marks")) return;
  const openings = [
    "<!--",
    "<!",
    "</",
    "<?",
    "<!-",
    "<!---",
    "<!--!",
    "<![CDATA[",
    "<",
    "<!--\0",
    "<!DOCTYPE",
    "</!--",
  ];
  const parts = [...openings, "-->", ">", "--!>", "<b title='", "'>", " ", "\n", "<svg>", "</svg>", "<textarea>", "a"];
  const pieces = openings.flatMap((opening) => OUR_MARKS.map((mark) => `${opening}${mark}>-->`));
  for (const seed of testSeeds()) {
    const random = mulberry32(seed);
    const part = () => pick(random, random() < 0.4 ? OUR_MARKS : parts);
    for (let i = 0; i < 5000; i++) pieces.push(Array.from({ length: 2 + random() * 8 }, part).join(""));
  }
  const chrome = await launchChrome();
  using tab = await openPage(chrome);
  const findMarks = (pieces: string[]) =>
    tab.run(`(${JSON.stringify(pieces)}).filter((html) => {
      const box = new DOMParser().parseFromString("<div>" + html, "text/html");
      const walker = box.createTreeWalker(box, NodeFilter.SHOW_COMMENT);
      while (walker.nextNode()) if (/^(\\$i:|\\/\\$i|\\$l:|\\/?\\$[sm]|\\$h)/.test(walker.currentNode.data)) return true;
    })`) as Promise<string[]>;
  try {
    expect((await findMarks(pieces)).length).toBeGreaterThan(100);
    expect(await findMarks(pieces.map(siteHtml))).toEqual([]);
    // Nor in what the browser reads from the text of a late part.
    const late = pieces.map((piece) => latePart("p0", siteHtml(piece), { tags: "", nonceAttr: "" }));
    const texts = `(${JSON.stringify(late)}).map((html) =>
      new DOMParser().parseFromString(html, "text/html").querySelector("template").content.textContent)`;
    expect(await findMarks(await tab.run<string[]>(texts))).toEqual([]);
  } finally {
    await chrome.close();
  }
  // The space is all that changes, and other HTML stays as it is.
  for (const piece of pieces) expect(siteHtml(piece).replaceAll(" ", "")).toBe(piece.replaceAll(" ", ""));
  const usual = "<p>costs $5</p><!-- $i --><!doctype html></p>$s<!--/ $m-->";
  expect(siteHtml(usual)).toBe(usual);
}, 60_000);
