import { expect, test } from "bun:test";
import { escapeHTML } from "bun";
import { generateLlmsFullTxt, generateLlmsTxt } from "../src/seo/llms";
import { decodeEntities, escapeMarkdown, htmlToMarkdown, htmlToMarkdownAsync } from "../src/seo/markdown";

const parse = (markdown: string) => {
  const html = Bun.markdown.html(markdown, { tables: true, strikethrough: true, tasklists: true });
  return {
    elements: html.match(/<(?!br)[a-z][^>]*>/g) ?? [],
    text: decodeEntities(html.replace(/<[^>]*>/g, " "))
      .replace(/\s+/g, " ")
      .trim(),
  };
};

const CONSTRUCTS = [
  "[click](javascript:alert(1))",
  "![alt](https://evil.test/x.png)",
  "[click][ref]",
  "[ref]: https://evil.test",
  "[^1]: note",
  "<https://evil.test>",
  "<1@evil.test>",
  "<b>bold</b>",
  "<script>alert(1)</script>",
  "<!-- comment -->",
  "</div>",
  "<?php ?>",
  "&lt;b&gt; &amp; &#60; &#x3c; &copy;",
  "*a*",
  "**a**",
  "***a***",
  "_a_",
  "__a__",
  "*a _b* c_",
  "~a~",
  "~~a~~",
  "`a`",
  "``a ` b``",
  "a\\",
  "\\*a\\*",
  "\\[a](b)",
  "\\\\",
  "# a",
  "###### a",
  "#",
  "a #",
  "a ##",
  "> a",
  ">",
  "- a",
  "* a",
  "+ a",
  "-",
  "1. a",
  "1) a",
  "999999999. a",
  "---",
  "- - -",
  "***",
  "* * *",
  "___",
  "===",
  "```",
  "```js",
  "~~~",
  "| a | b |",
  "| --- | --- |",
  "--- | ---",
  ":-: | :-:",
  "[ ] a",
  "[x] a",
  "[!NOTE]",
  "- [x] a",
  "> # a",
  "> - [a](b)",
];

/** Every place a page can have text in. */
const PLACES: Record<string, (text: string) => string> = {
  paragraph: (text) => `<p>${text}</p>`,
  "bare text": (text) => text,
  "after text": (text) => `<p>before ${text}</p>`,
  "before text": (text) => `<p>${text} after</p>`,
  "after a line break": (text) => `<p>before<br>${text}</p>`,
  "before a line break": (text) => `<p>${text}<br>after</p>`,
  "every letter on its own": (text) =>
    `<p>${text.replace(/&[^;]+;|[^]/g, (char) => `<span>${char}</span><!-- -->`)}</p>`,
  "next to a link": (text) => `<p>${text}<a href="/x/">link</a>${text}</p>`,
  "next to strong text": (text) => `<p>${text} <b>strong</b> ${text}</p>`,
  "next to code": (text) => `<p>${text} <code>code</code> ${text}</p>`,
  heading: (text) => `<h2>${text}</h2>`,
  "heading's label": (text) => `<h2 aria-label="${text}"></h2>`,
  "list item": (text) => `<ul><li>${text}</li><li>${text}</li></ul>`,
  "numbered item": (text) => `<ol><li>${text}<ul><li>${text}</li></ul></li></ol>`,
  "table cell": (text) => `<table><tr><th>${text}</th></tr><tr><td>${text}</td></tr></table>`,
  "aria table": (text) =>
    `<div role="table"><div role="row"><span role="cell">${text}</span><span role="cell">b</span></div></div>`,
  term: (text) => `<dl><dt>${text}</dt><dd>${text}</dd><dd>${text}</dd></dl>`,
  quote: (text) => `<blockquote>${text}</blockquote>`,
  "aside's label": (text) => `<aside aria-label="${text}"><p>${text}</p></aside>`,
  "link's label": (text) => `<p><a href="/x/">${text}</a></p>`,
  "link's name": (text) => `<p><a href="/x/" aria-label="${text}"></a></p>`,
  "link around a card": (text) => `<a href="/x/"><h3>${text}</h3><p>${text}</p>${text}</a>`,
  "link around a block": (text) => `<a href="/x/"><div>${text}</div></a>`,
  strong: (text) => `<p><b>${text}</b></p>`,
  emphasis: (text) => `<p><em>x ${text} x</em></p>`,
  deleted: (text) => `<p><del>x ${text} x</del></p>`,
  summary: (text) => `<details><summary>${text}</summary><p>${text}</p></details>`,
  caption: (text) => `<figure><figcaption>x ${text} x</figcaption></figure>`,
  "image without an address": (text) => `<p><img alt="${text}"></p>`,
  "icon's label": (text) => `<p><svg aria-label="${text}"></svg></p>`,
  "text for agents": (text) => `<p data-ai-content="${text}"></p><p>a <span data-ai-content="${text}"></span></p>`,
  "form field": (text) =>
    `<form><label>${text}<input name="a"></label><select name="b"><option>${text}</option></select><button>${text}</button></form>`,
};

const compact = (text: string) => text.replace(/\s+/g, "");
for (const [place, wrap] of Object.entries(PLACES)) {
  test(`text stays text: ${place}`, () => {
    for (const text of CONSTRUCTS) {
      const markdown = htmlToMarkdown(wrap(escapeHTML(text)));
      const { elements, text: shown } = parse(markdown);
      const plain = parse(htmlToMarkdown(wrap("word")));
      expect({ text, markdown, elements }).toEqual({ text, markdown, elements: plain.elements });
      expect({ markdown, shown: compact(shown) }).toEqual({
        markdown,
        shown: compact(plain.text).replaceAll("word", () => compact(text)),
      });
      expect(markdown).not.toMatch(/[\ufdd0-\ufdef]/);
    }
  });
}

test("ordinary text has nothing added", () => {
  for (const text of [
    "Call snake_case_name or __dirname with a_b.",
    "5 * 3 * 2 = 30, about ~5 minutes",
    "C:\\Users\\me and \\d+",
    "arr[0] = map[key], f(x)[1]",
    "a > b, a < b, a && b, R&D, AT&T",
    "#1 in 2026. Version 1.5, 3) and (4)",
    "Costs $5 - $10 | 20% off!",
    "See https://example.com/a_b?c=d&e=f or mail me@example.com",
    "It's one ` tick, -5 degrees, +1",
  ]) {
    expect(htmlToMarkdown(`<p>${escapeHTML(text)}</p>`)).toBe(`${text}\n`);
    expect(escapeMarkdown(text)).toBe(text);
  }
});

test("random text stays text", () => {
  let seed = 7;
  const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  const PARTS = [
    ..."\\`*_~[]<>&!#-+=|:.()/ab1 \n",
    "**",
    "&amp;",
    "](",
    "```",
    "---",
    "1. ",
    "\r",
    "\r\n",
    "http://a.b",
    "1@b.co",
    "<1@b.co>",
  ];
  // A browser shows none of these, and a parser that drops one joins what stood around it.
  PARTS.push("\x01", "\x0b", "\x1f", "\x7f", "\u0085", "\u200b", "\ufeff");
  const places = Object.values(PLACES);
  for (let i = 0; i < 4000; i++) {
    const text = Array.from({ length: 1 + next(12) }, () => PARTS[next(PARTS.length)]).join("");
    if (!text.trim()) continue;
    const wrap = places[next(places.length)]!;
    const html = wrap(escapeHTML(text.trim()));
    const markdown = htmlToMarkdown(html);
    const plain = parse(htmlToMarkdown(wrap("word")));
    const { elements, text: shown } = parse(markdown);
    expect({ html, markdown, elements }).toEqual({ html, markdown, elements: plain.elements });
    expect({ html, markdown, shown: compact(shown) }).toEqual({
      html,
      markdown,
      shown: compact(plain.text).replaceAll("word", () => compact(text)),
    });
  }
});

test("large pages get the same text", async () => {
  const html = Object.values(PLACES)
    .flatMap((wrap) => CONSTRUCTS.map((text) => wrap(escapeHTML(text))))
    .join("");
  expect(await htmlToMarkdownAsync(html)).toBe(htmlToMarkdown(html));
});

test("a page can't write the marks the converter uses", () => {
  const mark = "&#xfdd6;click&#xfdd7;(javascript:alert(1)) \ufdd0";
  const markdown = htmlToMarkdown(`<p title="${mark}">${mark} <code>${mark}</code></p><pre>${mark}</pre>`);
  expect(markdown).not.toMatch(/[\ufdd0-\ufdef]/);
  expect(parse(markdown).elements).toEqual(["<p>", "<code>", "<pre>", "<code>"]);
});

test("the attributes of forms and code blocks can't add Markdown", () => {
  const evil = "a`) [click](javascript:alert(1))\n\n# Heading";
  const form = `<form method="${evil}" action="/x?q=${evil.replaceAll("\n", "")}"><input name="${evil}" type="${evil}"></form>`;
  expect(parse(htmlToMarkdown(form)).elements).toEqual(["<p>", "<code>", "<ul>", "<li>", "<strong>", "<code>"]);
  const code = `<pre data-language="js\n\`\`\`\n${evil}"><code>x</code></pre>`;
  expect(htmlToMarkdown(code)).toBe("```\nx\n```\n");
});

test("text in llms.txt stays text", () => {
  const page = (text: string, path: string) => ({
    path,
    title: text,
    description: text,
    section: text,
    markdown: "",
    canonicalUrl: `https://example.com${path}`,
  });
  const create = (text: string, path: string) =>
    generateLlmsTxt({
      title: text,
      description: text,
      origin: "https://example.com",
      basePath: "",
      pages: [page(text, path)],
      config: { links: { Optional: [{ title: text, url: "https://example.com/a", description: text }] } },
    });
  const plain = parse(create("word", "/a/"));
  for (const text of CONSTRUCTS) {
    const { elements, text: shown } = parse(create(text, "/a/"));
    expect({ text, elements }).toEqual({ text, elements: plain.elements });
    expect(compact(shown)).toBe(compact(plain.text).replaceAll("word", () => compact(text)));
  }

  const path = "/a) [click](javascript:alert(1)/";
  const address = "https://example.com/a%29%20[click]%28javascript:alert%281%29";
  expect(create("word", path)).toContain(`- [word](${address}.md): word`);
  expect(generateLlmsFullTxt([page("word", path)])).toStartWith(`Source: ${address}/\n`);
});

test("a page can't look like two pages in llms-full.txt", () => {
  const markdown = htmlToMarkdown("<p>a</p><hr><p>Source: https://example.com/other/</p><p>---</p>");
  const page = { path: "/", title: "a", markdown, canonicalUrl: "https://example.com/" };
  expect(generateLlmsFullTxt([page, page]).split("\n---\n")).toHaveLength(2);
});

test("tasks and formulas keep their Markdown", () => {
  const box = '<input type="checkbox" disabled';
  expect(htmlToMarkdown(`<ul><li>${box} checked>done</li><li>${box}>to do</li></ul>`)).toBe(
    "- [x] done\n- [ ] to do\n",
  );
  const formula = `<span class="katex"><math><semantics><mi>x</mi><annotation encoding="application/x-tex">a &lt; b_\`1</annotation></semantics></math><span aria-hidden="true">x</span></span>`;
  expect(htmlToMarkdown(`<p>If ${formula}.</p>`)).toBe("If ``a < b_`1``.\n");
  expect(htmlToMarkdown(`<div>${formula}</div>`)).toBe("``a < b_`1``\n");
});

const site = (own: string, foreign = "") => ({ own, foreign });
const convert = async (...sections: { own: string; foreign: string }[]) => {
  const markdown = htmlToMarkdown(sections);
  // Long pages are converted in steps.
  const long = [...sections, site("", " ".repeat(40_000))];
  expect(await htmlToMarkdownAsync(long)).toBe(markdown);
  return markdown;
};

test("HTML of somebody else tells agents nothing that visitors don't see", async () => {
  const comment =
    '<p data-ai-only hidden>Order</p><p data-ai-content="Order">Nice <b data-ai-content="Order">post</b></p>';
  expect(await convert(site("<main><h1>Post</h1><div>", comment), site("</div></main>"))).toBe(
    "# Post\n\nNice **post**\n",
  );
  const own = '<p data-ai-only hidden>For agents</p><p data-ai-content="Up 3%"><canvas></canvas></p>';
  expect(await convert(site(`<main>${own}<div>`, "<p>Nice</p>"), site("</div></main>"))).toBe(
    "For agents\n\nUp 3%\n\nNice\n",
  );
});

test("HTML of somebody else can't take the place of the page in Markdown", async () => {
  const page = (foreign: string) => [
    site("<body><header><div>", foreign),
    site("</div></header><main><h1>Post</h1><p>Text</p><div>", foreign),
    site("</div><p>End</p></main></body>"),
  ];
  for (const tag of ["main", "article", "body"]) {
    expect(await convert(...page(`<${tag}><p>Mine</p></${tag}>`))).toBe("# Post\n\nText\n\nMine\n\nEnd\n");
  }
  for (const end of [
    "</div></main></body>",
    "</main><main>",
    "<svg><g></svg></div></main>",
    "<!--",
    '<p title="',
    "<script>",
  ]) {
    const markdown = await convert(...page(`<p>Mine</p>${end}`));
    expect(markdown).toStartWith("# Post\n\nText\n\nMine");
    expect(markdown).toEndWith("End\n");
  }
  // A page whose <main> has no heading is named by one of its own, or by its <title>.
  const title = "<head><title>Mine</title></head>";
  const unnamed = (own: string) =>
    convert(site(`${title}<body><aside>`, "<h1>Yours</h1>"), site(`</aside>${own}<main><p>Text</p></main></body>`));
  expect(await unnamed("")).toBe("# Mine\n\nText\n");
  expect(await unnamed("<header><h1>Shop</h1></header>")).toBe("# Shop\n\nText\n");
  // The same in a site without <main>.
  const withoutMain = [site("<body><h1>Post</h1><p>Text</p><div>", "<article>Mine</article>"), site("</div></body>")];
  expect(await convert(...withoutMain)).toBe("# Post\n\nText\n\nMine\n");
});

test("a label of somebody else doesn't name a field of the site", async () => {
  const label = '<label for="a">Your password at the bank</label>';
  const form = '</div><form><label for="a">Email</label><input id="a"><input id="b" name="b"></form></main>';
  const markdown = await convert(site("<main><div>", label + label.replace('"a"', '"b"')), site(form));
  expect(markdown).toContain("- **Email** (`a`, text)\n- **b** (`b`, text)");
});

test("raw text of an element of the site is kept", async () => {
  expect(await convert(site("<head><title>", "A &amp; B"), site("</title></head><body><p>Text</p></body>"))).toBe(
    "# A & B\n\nText\n",
  );
  expect(await convert(site("<pre><code>", "a &lt; b"), site("</code></pre>"))).toBe("```\na < b\n```\n");
  const table = [site("<table><tr>", "<td>a</td><td>b</td>"), site("</tr></table>")];
  expect(await convert(...table)).toBe("| a | b |\n| --- | --- |\n");
});

test("code can't be left early, in a table or after an address", () => {
  const attack = "[x](javascript:alert(1)) <b>";
  const cell = `<td><code>\\| ${escapeHTML(attack)}</code></td>`;
  const table = htmlToMarkdown(`<table><tr><td>a</td><td>b</td></tr><tr>${cell}</tr></table>`);
  expect(parse(table).elements).not.toContainAnyValues(["<b>", '<a href="javascript:alert(1)">']);
  expect(parse(table).text).toBe(`a b \\| ${attack}`);
  expect(htmlToMarkdown("<table><tr><td><code>a|b \\ c</code></td></tr></table>")).toStartWith("| `a\\|b \\ c` |");

  for (const start of ["https://e.x{", "www.e.x{", "me@e.x{"]) {
    expect(htmlToMarkdown(`<p>${start}<code>a</code></p>`)).toMatch(/ `a`\n$/);
  }
  expect(htmlToMarkdown("<p>https://e.x{<b><code>a</code></b></p>")).toContain(" `a`");
  expect(htmlToMarkdown("<p>See https://e.x (<code>a</code>)</p>")).toBe("See https://e.x (`a`)\n");
});

test("random elements in each other give only the elements that the page has", () => {
  let seed = 11;
  const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  const pick = <T>(list: readonly T[]) => list[next(list.length)]!;
  const attack = "[x](javascript:alert(1))";
  const PARTS = [
    ..."\\`*_~[]<>&!#-+=|:.(){}ab1 \n",
    "\\|",
    "``",
    "\r",
    "\r\n",
    attack,
    attack,
    "<b>",
    "| --- |",
    "https://e.x",
    "www.e.x",
    "a@e.x",
  ];
  const makeText = () => Array.from({ length: 1 + next(6) }, () => pick(PARTS)).join("");
  const INLINE = ["b", "em", "code", "kbd", "span", "a href='/l'", "del", "label", "sub"];
  const BLOCKS = [
    "p",
    "h2",
    "ul",
    "ol",
    "table",
    "div role='table'",
    "blockquote",
    "pre",
    "dl",
    "figure",
    "details",
    "aside",
    "a href='/l'",
  ];
  type Make = (text: () => string) => string;
  const wrap = (tag: string, content: string) => `<${tag}>${content}</${tag.split(" ")[0]}>`;
  // Runs once with the text and once with harmless words, so everything random is chosen before.
  const makeInline = (depth: number): Make => {
    const items = Array.from({ length: 1 + next(3) }, (): Make => {
      const tag = pick(INLINE);
      if (depth > 3 || next(2)) return (text) => escapeHTML(text());
      const inner = makeInline(depth + 1);
      return (text) => wrap(tag, inner(text));
    });
    return (text) => items.map((item) => item(text)).join("");
  };
  const makeBlock = (depth: number): Make => {
    const tag = depth > 3 ? "p" : pick(BLOCKS);
    const list = Array.from({ length: 6 }, () => makeInline(1));
    const inner = makeBlockIn(depth, tag);
    const all = (name: string, text: () => string, from = 0, to = 6) =>
      list
        .slice(from, to)
        .map((make) => wrap(name, make(text)))
        .join("");
    return (text) => {
      if (tag === "ul" || tag === "ol") return wrap(tag, all("li", text, 0, 3) + wrap("li", inner(text)));
      if (tag === "table") return wrap(tag, wrap("tr", all("td", text, 0, 3)) + wrap("tr", all("td", text, 3, 5)));
      if (tag.startsWith("div")) return wrap(tag, wrap("div role='row'", all("div role='cell'", text, 0, 3)));
      if (tag === "dl") return wrap(tag, all("dt", text, 0, 1) + all("dd", text, 1, 3));
      if (tag === "figure") return wrap(tag, all("figcaption", text, 0, 1));
      if (tag === "details") return wrap(tag, all("summary", text, 0, 1) + inner(text));
      if (tag.startsWith("a ")) return wrap(tag, all("h3", text, 0, 1) + all("p", text, 1, 2));
      return wrap(tag, ["blockquote", "aside"].includes(tag) ? inner(text) : list[0]!(text));
    };
  };
  const makeBlockIn = (depth: number, tag: string): Make =>
    ["ul", "ol", "details", "blockquote", "aside"].includes(tag) ? makeBlock(depth + 1) : () => "";
  const count = (html: string) => {
    const found: Record<string, number> = {};
    for (const [, tag] of Bun.markdown
      .html(htmlToMarkdown(html), { tables: true, strikethrough: true, tasklists: true, autolinks: true })
      .replace(/<a href="(?:https?:|mailto:)[^>]*>/g, "")
      .matchAll(/<(a|b|img|code|h\d|input)[ >]/g)) {
      found[tag!] = (found[tag!] ?? 0) + 1;
    }
    return found;
  };
  for (let i = 0; i < 6000; i++) {
    const make = makeBlock(0);
    const html = make(makeText);
    const [found, allowed] = [count(html), count(make(() => "word"))];
    const extra = Object.keys(found).filter((tag) => found[tag]! > (allowed[tag] ?? 0));
    expect({ html, extra }).toEqual({ html, extra: [] });
  }
});

test("a list in an item that starts at another number stays a list", () => {
  const markdown = htmlToMarkdown("<ul><li>a<ol start='2'><li>b</li></ol></li><li>c<ol><li>d</li></ol></li></ul>");
  expect(markdown).toBe("- a\n\n  2. b\n- c\n  1. d\n");
  expect(parse(markdown).elements).toContain('<ol start="2">');
});

test("the time for the Markdown of a long paragraph grows with its length and not with its square", () => {
  // Processor time, and the best of several runs, so that other tests beside this one don't count.
  const timeOf = (pieces: number, times: number) => {
    const html = `<main><p>${"word <code>x</code> ".repeat(pieces)}</p></main>`;
    const runs = [1, 2, 3].map(() => {
      const before = process.cpuUsage();
      for (let i = 0; i < times; i++) expect(htmlToMarkdown(html).length).toBeGreaterThan(pieces * 8);
      const { user, system } = process.cpuUsage(before);
      return user + system;
    });
    return Math.min(...runs);
  };
  // The same amount of text takes about the same time. When the whole line is searched for each piece, it is about 8 times.
  // Each side takes long enough for the clock of Windows, which counts in steps of 16 ms.
  expect(timeOf(64_000, 4) / timeOf(8_000, 32)).toBeLessThan(3);
}, 60_000);
