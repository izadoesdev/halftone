import { afterAll, expect, spyOn, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { h } from "preact";
import { API } from "typescript/async";
import { SyntaxKind, type Node, type SourceFile } from "typescript/ast";
import { createI18n } from "../src/batteries/i18n";
import { publish } from "../src/build/build";
import { bundle } from "../src/build/bundle";
import { renderMarkdown } from "../src/content/parse";
import { renderMdx } from "../src/content/mdx";
import { decodeEntities } from "../src/core/entities";
import { precompileJsx } from "../src/core/jsx-precompile";
import { dev } from "../src/dev/server";
import { resolveConfig } from "../src/routing/rules";
import { renderAtomFeed, renderJsonFeed, renderRssFeed } from "../src/seo/feeds";
import { renderSeoHead, resolveMetadata, type Metadata } from "../src/seo/head";
import { generateLlmsTxt } from "../src/seo/llms";
import { htmlToMarkdown } from "../src/seo/markdown";
import { generateSitemaps } from "../src/seo/sitemaps";
import { redirectTo } from "../src/server/request-guard";
import { createAppHandler, start } from "../src/server/serve";
import { launchChrome, openPage } from "./_chrome";
import { skipIfNoChromium } from "./_platform";
import { createTempTracker, mulberry32, pick, shorterLists, smallestCase, testSeeds } from "./security/helpers";

const SRC = resolve(import.meta.dir, "../src");
const SITE = "https://site.example";
const PAGE = `${SITE}/page/`;
const HARMLESS = "https://good.example/x";
/** All run in a browser, and `URL.parse()` refuses the longer ones as they are written here. */
const SCRIPTS = [
  "javascript:alert(1)",
  "javascript://\0/%0aalert(1)",
  "\x01 Java\tScript://a b/%0aalert(1)",
  "javascript://[/%0aalert(1)",
  "javascript://x:y/%0aalert(1)",
];
/** A browser is less strict than `URL.parse()` about what follows. */
const runsScript = (url: string) => /^[\0- ]*javascript:/i.test(url.replace(/[\t\n\r]/g, ""));
const URLS_PER_SEED = Number(Bun.env.BLOODJET_URLS ?? 200);
const { mkProject, cleanup } = createTempTracker();
afterAll(cleanup);

// ---------------------------------------------------------------------------------------------------------------------
// Hostile addresses

const BEFORE = [" ", "\t", "\n", "\0", "\x01", "\x1f", "\ufeff", "\u00a0"];
const STARTS = [
  "javascript:",
  "javascript://",
  "javascript&colon;",
  "&#106;avascript:",
  "data:text/html,",
  "vbscript:",
  "file:///",
  "blob:",
  "https://",
  "http:",
  "https:/",
  "//",
  "/\\",
  "\\\\",
  "/%5c",
  "/%09/",
  "/.//",
  "/x/..//",
  "/%2e//",
  "/",
  "./",
  "../",
  "?",
  "#",
  "mailto:",
  "tel:",
  "",
];
const PARTS = [
  "evil.example",
  "/x",
  "alert(1)",
  "%0aalert(1)",
  "good.example@evil.example",
  '"',
  "'",
  "`",
  "<",
  ">",
  '" onclick="alert(1)',
  "' onclick='alert(1)",
  "<script>alert(1)</script>",
  "</script><script>alert(1)</script>",
  "]]><script/>",
  "--><script>alert(1)</script>",
  ")",
  "](javascript:alert(1))",
  ") [x](javascript:alert(1)",
  ">; rel=stylesheet, <",
  "\r\nX-Injected: 1",
  "%0d%0aX-Injected: 1",
  "\n\n",
  "&quot;",
  "&#x6a;",
  "&amp;",
  "%22%3E",
  "%2f%2f",
  "/../",
  "\\",
  "|",
  " ",
  "%",
  "é",
  "\u2028",
  "\ud800",
];

/** Kept in parts, so a failure can be made smaller by leaving parts out. */
function randomAddress(rand: () => number): string[] {
  const start = [...pick(rand, STARTS)].map((character) => {
    if (rand() < 0.05) return character + pick(rand, ["\t", "\n", "\r", "\0"]);
    return rand() < 0.2 ? character.toUpperCase() : character;
  });
  const parts = Array.from({ length: Math.floor(rand() * 4) }, () => pick(rand, PARTS));
  return [...(rand() < 0.2 ? [pick(rand, BEFORE)] : []), ...start, ...parts];
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading an output the way a browser or feed reader does

type Reading = { urls: string[]; shape: unknown };
/** The framework's table leaves out the entities browsers know for ":", tab and newline. */
const decode = (value: string) =>
  decodeEntities(value.replaceAll("&colon;", ":").replaceAll("&Tab;", "\t").replaceAll("&NewLine;", "\n"));
const URL_ATTRIBUTES = ["href", "src", "action", "formaction", "data", "xlink:href"];

function readHtml(html: string): Reading {
  const urls: string[] = [];
  const shape: unknown[] = [];
  let script = "";
  new HTMLRewriter()
    .on("*", {
      element(element) {
        const attributes = [...element.attributes].map(([name, value]) => [name, decode(value)] as const);
        const isUrl = ([name]: readonly [string, string]) => URL_ATTRIBUTES.includes(name);
        // Open Graph and Twitter put the address in "content"; "og:title" and the like hold no address.
        const isMetaUrl = attributes.some(([, value]) => /^(?:og:url|og:image|twitter:image)$/.test(value));
        const holdsUrl = (entry: readonly [string, string]) => isUrl(entry) || (isMetaUrl && entry[0] === "content");
        urls.push(...attributes.filter(holdsUrl).map(([, value]) => value));
        // Every form gets a token of its own, whatever its address is.
        const isToken = element.getAttribute("name") === "_token";
        const isOwn = (entry: readonly [string, string]) => holdsUrl(entry) || (isToken && entry[0] === "value");
        shape.push([element.tagName, ...attributes.filter((entry) => !isOwn(entry))]);
      },
    })
    .on('script[type="application/ld+json"]', {
      text(chunk) {
        script += chunk.text;
      },
    })
    // Bun drops a byte order mark at the start of an attribute. Browsers keep it, like any other odd character.
    .transform(html.replaceAll("\ufeff", "\ufffd"));
  if (!script) return { urls, shape };
  const data = readData(JSON.parse(script));
  return { urls: [...urls, ...data.urls], shape: [shape, data.shape] };
}

/** Feeds, sitemaps and JSON: the same fields as with a harmless address, and only the addresses differ. */
function readData(data: unknown): Reading {
  const urls: string[] = [];
  const shapeOf = (value: unknown, key: string): unknown => {
    if (typeof value === "string") {
      if (/^(?:@href|link|loc|image:loc|url|image)$/.test(key)) urls.push(value);
      return "text";
    }
    if (Array.isArray(value)) return value.map((item) => shapeOf(item, key));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, shapeOf(inner, name)]));
  };
  const shape = shapeOf(data, "");
  return { urls, shape };
}
const readXml = (xml: string) => readData(Bun.XML.parse(xml));
const readMarkdown = (markdown: string) => readHtml(Bun.markdown.html(markdown));

/** One address per line: what a script, a header or the browser's address bar received. */
/** The addresses of a picture as a browser finds them in `src` and in the lists. Each list is one picture of one server. */
function readPicture(html: string): Reading {
  const { urls, shape } = readHtml(html);
  const sizes: unknown[] = [];
  const readSrcset = (list: string) => {
    const found: string[] = [];
    // As the HTML standard reads it: skip commas and spaces, take an address up to a space, then its size up to a comma.
    for (const [, address, size] of list.matchAll(/[\s,]*(\S+)([^,]*)/g)) {
      const isEnded = address!.endsWith(",");
      found.push(address!.replace(/,+$/, ""));
      sizes.push(isEnded ? "none" : size!.trim());
    }
    urls.push(...found);
    sizes.push(new Set(found.map((address) => URL.parse(address, PAGE)?.origin)).size);
  };
  new HTMLRewriter()
    .on("[srcset], [imagesrcset]", {
      element: (el) => readSrcset(decode(el.getAttribute("srcset") ?? el.getAttribute("imagesrcset")!)),
    })
    .transform(html);
  const withoutLists = JSON.stringify(shape, (_, value) =>
    Array.isArray(value) && /^(?:image)?srcset$/.test(value[0]) ? [value[0]] : value,
  );
  return { urls, shape: [withoutLists, sizes] };
}

const readList = (list: string): Reading => ({ urls: JSON.parse(list), shape: null });

function readLinkHeader(header: string): Reading {
  const links = [...header.matchAll(/\s*<([^<>]*)>((?:;\s*\w+="[^"]*")*)(?:,|$)/gy)];
  if (links.map(([whole]) => whole).join("") !== header) throw new Error("The Link header is malformed");
  return { urls: links.map((link) => link[1]!), shape: links.map((link) => link[2]) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Every place that writes an address

type Output = {
  name: string;
  /** Throwing and returning null both mean the address was refused. */
  write(address: string): string | null | Promise<string | null>;
  read(text: string): Reading;
  /**
   * Where the address may lead. Only a "link" may open another program, such as with `mailto:`. A "web" address can be of
   * another site. A "move" happens by itself, so a path must stay on this site.
   */
  allows: "no script" | "link" | "web" | "move";
  /** The text comes from an author who may write any Markdown, so its shape is theirs. */
  isMarkdownSource?: true;
};

const config = resolveConfig({});
const seoHead = (meta: Metadata) =>
  renderSeoHead({
    resolved: resolveMetadata({ layers: [{ title: "Page", ...meta }] }),
    pagePath: "/page/",
    origin: SITE,
    config,
    errorPage: false,
    preview: false,
  });
const feed = (url: string) => ({
  title: "Feed",
  description: "News",
  items: [{ title: "Item", url, date: "2026-01-01" }],
});
const i18n = createI18n({ locales: ["en", "fr"] as const, defaultLocale: "en" });

const FUNCTIONS: Output[] = [
  { name: "canonical", write: (url) => seoHead({ canonical: url }), read: readHtml, allows: "web" },
  {
    name: "alternates",
    write: (url) => seoHead({ alternates: { languages: { fr: url }, types: { "text/plain": url } } }),
    read: readHtml,
    allows: "web",
  },
  {
    name: "icons",
    write: (url) => seoHead({ icons: { icon: url, apple: { url, sizes: "180x180" } } }),
    read: readHtml,
    allows: "web",
  },
  { name: "manifest", write: (url) => seoHead({ manifest: url }), read: readHtml, allows: "web" },
  {
    name: "Open Graph and Twitter",
    write: (url) => seoHead({ openGraph: { url, images: [url] }, twitter: { images: [{ url, alt: "x" }] } }),
    read: readHtml,
    allows: "web",
  },
  {
    // Search engines read these. No browser follows them, so only the shape matters.
    name: "JSON-LD",
    write: (url) => seoHead({ jsonLd: { "@type": "Article", url, image: [url] } }),
    read: (html) => ({ ...readHtml(html), urls: [] }),
    allows: "link",
  },
  { name: "RSS", write: (url) => renderRssFeed(feed(url), SITE), read: readXml, allows: "web" },
  { name: "Atom", write: (url) => renderAtomFeed(feed(url), SITE), read: readXml, allows: "web" },
  {
    name: "JSON feed",
    write: (url) => renderJsonFeed(feed(url), SITE),
    read: (json) => readData(JSON.parse(json)),
    allows: "web",
  },
  {
    name: "sitemap",
    write: (url) =>
      generateSitemaps([{ path: "/a/", images: [url], languages: { fr: url } }], SITE, config).get("/sitemap.xml")!,
    read: readXml,
    allows: "web",
  },
  {
    name: "llms.txt",
    write: (url) =>
      generateLlmsTxt({ title: "Site", basePath: "", pages: [], config: { links: { More: [{ title: "x", url }] } } }),
    read: readMarkdown,
    allows: "link",
  },
  {
    name: "HTML to Markdown",
    write: (url) =>
      htmlToMarkdown(`<p>a <a href="${Bun.escapeHTML(url)}">b</a> <img alt="c" src="${Bun.escapeHTML(url)}"></p>`),
    read: readMarkdown,
    allows: "link",
  },
  ...(
    [
      ["Markdown link", (url) => `[x](${url})`],
      ["Markdown link in angle brackets", (url) => `[x](<${url}>)`],
      ["Markdown autolink", (url) => `<${url}>`],
      ["Markdown reference", (url) => `[x][y]\n\n[y]: ${url}`],
      ["Markdown image", (url) => `![x](${url})`],
      ["Markdown HTML", (url) => `<a href="${url}">x</a>`],
    ] as [string, (url: string) => string][]
  ).flatMap(([name, source]): Output[] => [
    { name, write: (url) => renderMarkdown(source(url)).html, read: readHtml, allows: "link", isMarkdownSource: true },
    {
      name: `MDX: ${name}`,
      write: (url) => renderMdx(source(url)).html,
      read: readHtml,
      allows: "link",
      isMarkdownSource: true,
    },
  ]),
  { name: "i18n.href()", write: (url) => JSON.stringify([i18n.href("fr", url)]), read: readList, allows: "move" },
  { name: "slash redirect", write: (url) => locationOf(redirectTo(url)), read: readList, allows: "move" },
];

function locationOf(response: Response): string | null {
  const names = [...response.headers.keys()].filter((name) => name !== "location");
  if (names.includes("x-injected")) throw new Error("A header was added");
  const location = response.headers.get("location");
  return location === null ? null : JSON.stringify([location]);
}

// ---------------------------------------------------------------------------------------------------------------------
// Pages, through the real build and server

/** The attribute names a page may use, on the elements that take them. */
const ELEMENTS = `
  <main>
    <a href={url}>link</a>
    <Link href={url}>link</Link>
    <Form action={url}><button formAction={url}>send</button></Form>
    <iframe src={url} title="frame"></iframe>
    <object data={url}></object>
    <embed src={url} />
    <svg><a xlinkHref={url}><text>link</text></a></svg>
    {h("a", { href: url }, "link")}
    {h("form", { action: url }, h("input", { type: "submit", formaction: url }))}
    <a {...{ href: url }}>link</a>
    <a HREF={url}>link</a>
    {h("a", { Href: url }, "link")}
    <a {...{ hREF: url, ONCLICK: url, oNfocus: url }}>link</a>
  </main>`;

const pageFiles = (addresses: string[]) => ({
  "addresses.json": JSON.stringify(addresses),
  "site.tsx": `
    import { h } from "preact";
    import { Image, redirect } from "bloodjet";
    import { formAction } from "bloodjet/forms";
    import { Form, Link } from "bloodjet/navigation";
    import addresses from "./addresses.json";

    const Elements = ({ url }) => (${ELEMENTS});
    export default {
      origin: "${SITE}",
      trailingSlash: true,
      images: { loader: ({ src, width }) => src + (src.includes("?") ? "&" : "?") + "w=" + width },
      redirects: [{ from: "/old/*rest", to: "/new/:rest" }],
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>{addresses.map((url) => <Elements url={url} />)}</main> },
        { path: "/live/", meta: { title: "Live" }, render: ({ searchParams }) => <Elements url={searchParams.url} /> },
        { path: "/item/[...slug]/", meta: { title: "Item" }, render: () => <main>Item</main> },
        {
          path: "/picture/",
          meta: { title: "Picture" },
          render: ({ searchParams }) => <Image priority src={searchParams.url} alt="" width={300} height={200} />,
        },
        { path: "/move/", meta: { title: "Move" }, render: ({ searchParams }) => redirect(searchParams.url) },
        {
          path: "/form/",
          meta: { title: "Form" },
          action: formAction((data) => data, (data) => redirect(data.url)),
          render: () => <main>Form</main>,
        },
      ],
    };`,
});

type Handler = Awaited<ReturnType<typeof createAppHandler>>;

async function pageOutputs(root: string): Promise<Output[]> {
  await publish(root, { json: true });
  const app: Handler = await createAppHandler({ root, nativeRoutes: false });
  const get = (path: string, init?: RequestInit) => app.fetch(new Request(SITE + path, init));
  const query = (url: string) => `?url=${encodeURIComponent(url.toWellFormed())}`;
  return [
    {
      name: "live page",
      write: async (url) => (await get(`/live/${query(url)}`)).text(),
      read: readHtml,
      allows: "no script",
    },
    {
      name: "picture from a loader",
      write: async (url) => (await get(`/picture/${query(url)}`)).text(),
      read: readPicture,
      allows: "web",
    },
    {
      name: "Markdown of a live page",
      write: async (url) => (await get(`/live/${query(url)}`, { headers: { Accept: "text/markdown" } })).text(),
      read: readMarkdown,
      allows: "link",
    },
    {
      name: "redirect()",
      write: async (url) => locationOf(await get(`/move/${query(url)}`)),
      read: readList,
      allows: "move",
    },
    {
      name: "redirect() after a form",
      write: async (url) => {
        const body = new URLSearchParams({ url: url.toWellFormed() });
        return locationOf(await get("/form/", { method: "POST", body, headers: { Origin: SITE } }));
      },
      read: readList,
      allows: "move",
    },
    {
      name: "redirect rule",
      write: async (url) => locationOf(await get(`/old/${encodeURI(url.toWellFormed())}`)),
      read: readList,
      allows: "move",
    },
    {
      name: "address of the page itself",
      write: async (url) => {
        const response = await get(`/item/${encodeURIComponent(url.toWellFormed())}/`);
        return response.status === 200 ? response.text() : null;
      },
      read: (html) => ({ ...readHtml(html), shape: readHtml(html).shape }),
      allows: "link",
    },
    {
      name: "Link header",
      write: async (url) => (await get(`/item/${encodeURIComponent(url.toWellFormed())}/`)).headers.get("link"),
      read: readLinkHeader,
      allows: "move",
    },
    {
      name: "Link header of the Markdown",
      write: async (url) => {
        const path = `/item/${encodeURIComponent(url.toWellFormed())}/`;
        return (await get(path, { headers: { Accept: "text/markdown" } })).headers.get("link");
      },
      read: readLinkHeader,
      allows: "move",
    },
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// The checks

/** What is wrong with one address in one output, or null. */
async function findProblem(output: Output, address: string, shapes: Set<string>): Promise<string | null> {
  let text: string | null;
  try {
    text = await output.write(address);
  } catch {
    return null;
  }
  if (text === null) return null;
  let reading: Reading;
  try {
    reading = output.read(text);
  } catch (error) {
    return `cannot be read back (${error}): ${text}`;
  }
  if (!output.isMarkdownSource && !shapes.has(JSON.stringify(reading.shape)))
    return `changes what is around it: ${text}`;
  if (output.isMarkdownSource && /<script|\son\w+=/i.test(JSON.stringify(reading.shape)))
    return `adds a script: ${text}`;
  for (const url of reading.urls) {
    if (runsScript(url)) return `runs a script: ${JSON.stringify(url)}`;
    const target = URL.parse(url, PAGE);
    if (!target) continue;
    if (output.allows === "no script") continue;
    if (!/^(?:https?|mailto|tel):$/.test(target.protocol))
      return `leads to ${target.protocol} in ${JSON.stringify(url)}`;
    if (output.allows !== "link" && !target.protocol.startsWith("http"))
      return `${JSON.stringify(url)} opens another program`;
    if (output.allows !== "move" || target.origin === SITE) continue;
    const isWrittenOut = /^https?:\/\//i.test(address) && URL.parse(address)?.host === target.host;
    if (!isWrittenOut || target.username) return `moves to another site: ${JSON.stringify(url)}`;
  }
  return null;
}

/** The shape with a normal address, and those with a refused one left out. A tag for a picture takes "./x", others don't. */
async function normalShapes(output: Output): Promise<Set<string>> {
  const shapes = new Set<string>();
  for (const address of [HARMLESS, "/x", "./x", "", "javascript:alert(1)"]) {
    try {
      const text = await output.write(address);
      if (text !== null) shapes.add(JSON.stringify(output.read(text).shape));
    } catch {}
  }
  expect(shapes.size, `${output.name} writes an ordinary address`).toBeGreaterThan(0);
  return shapes;
}

async function tryAddresses(outputs: Output[], seed: number): Promise<string[]> {
  const rand = mulberry32(seed);
  const addresses = [
    ...SCRIPTS.map((script) => [script]),
    ...Array.from({ length: URLS_PER_SEED }, () => randomAddress(rand)),
  ];
  const problems: string[] = [];
  for (const output of outputs) {
    const shapes = await normalShapes(output);
    for (const parts of addresses) {
      const problemOf = (candidate: string[]) => findProblem(output, candidate.join(""), shapes);
      if (!(await problemOf(parts))) continue;
      const smallest = await smallestCase(parts, shorterLists, async (candidate) => !!(await problemOf(candidate)));
      problems.push(`seed ${seed}, ${output.name}: ${JSON.stringify(smallest.join(""))} ${await problemOf(smallest)}`);
      break;
    }
  }
  return problems;
}

test("no address changes a document, runs as a script or leaves the site by itself", async () => {
  for (const seed of testSeeds()) expect(await tryAddresses(FUNCTIONS, seed)).toEqual([]);
}, 600_000);

test("no address runs as a script in a page, or changes the page or its headers", async () => {
  const seeds = testSeeds();
  const rand = mulberry32(seeds.at(-1)!);
  const addresses = [HARMLESS, ...SCRIPTS];
  while (addresses.length < 100) addresses.push(randomAddress(rand).join(""));
  const root = await mkProject("t4-pages", pageFiles(addresses));
  const outputs = await pageOutputs(root);
  // Every refused redirect logs its error.
  using _quiet = spyOn(console, "error").mockImplementation(() => {});
  for (const seed of seeds) expect(await tryAddresses(outputs, seed)).toEqual([]);

  const staticPage: Output = {
    name: "static page",
    write: () => Bun.file(join(root, "dist/index.html")).text(),
    read: (html) => ({ ...readHtml(html), shape: null }),
    allows: "no script",
  };
  expect(await findProblem(staticPage, "", new Set(["null"])), `seed ${seeds.at(-1)}`).toBeNull();
  const { urls } = readHtml((await staticPage.write("")) as string);
  expect(urls.filter((url) => url === HARMLESS).length, "every element shows a harmless address").toBe(15);
  expect(await staticPage.write("")).not.toMatch(/<[^>"]*\son/i);
}, 600_000);

// ---------------------------------------------------------------------------------------------------------------------
// The same addresses in a real browser

const browserFiles = (addresses: string[], navigation: boolean) => ({
  "links.tsx": `"use client";
    import { h } from "preact";
    import { useEffect, useState } from "preact/hooks";
    import { enhanceForm } from "bloodjet/forms/client";
    import { Form, Link, useRouter } from "bloodjet/navigation";
    export const hydrate = "load";
    const Elements = ({ url }) => (${ELEMENTS});
    export default function Links({ addresses }) {
      const router = useRouter();
      const [isShown, setShown] = useState(false);
      useEffect(() => void Object.assign(window, { router, enhanceForm, show: () => setShown(true) }), [router]);
      return isShown ? <section id="shown">{addresses.map((url) => <Elements url={url} />)}</section> : null;
    }`,
  "site.tsx": `
    import Links from "./links";
    const addresses = ${JSON.stringify(addresses)};
    export default {
      navigation: ${navigation},
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main><Links addresses={addresses} /></main> },
      ],
    };`,
});

/** Runs in the page: `move(address)` tries the router and the answer to a form, and stops every move. */
const DEFINE_MOVE = `
  let address, source, problems, moved;
  window.alert = () => problems.push(source + " ran a script");
  window.fetch = async () => Response.json({ ok: true, redirect: address });
  navigation.addEventListener("navigate", (event) => {
    event.preventDefault();
    const target = new URL(event.destination.url);
    const isWrittenOut = /^https?:\\/\\//i.test(address) && URL.parse(address)?.host === target.host && !target.username;
    const opensApp = /^(?:mailto|tel):$/.test(target.protocol);
    if (target.origin !== location.origin && !isWrittenOut && !opensApp) problems.push(source + " moved to " + target);
    moved();
  });
  const isDone = () => new Promise((resolve) => { moved = resolve; setTimeout(resolve, 5); });
  window.move = async (next) => {
    address = next;
    problems = [];
    for (source of ["push", "replace"]) {
      const done = isDone();
      try { void Promise.resolve(router[source](address)).catch(() => {}); } catch {}
      await done;
    }
    source = "form";
    const form = document.body.appendChild(document.createElement("form"));
    form.method = "post";
    enhanceForm(form);
    const done = isDone();
    form.requestSubmit();
    await done;
    form.remove();
    return problems;
  };`;

test.skipIf(skipIfNoChromium("addresses in the browser"))(
  "no address runs as a script in the browser or moves it to another site",
  async () => {
    const seed = testSeeds().at(-1)!;
    const rand = mulberry32(seed);
    // The inspector turns half a character into a whole one, so the page could not be asked about it.
    const addresses = [HARMLESS, ...SCRIPTS];
    while (addresses.length < 200) addresses.push(randomAddress(rand).join("").toWellFormed());

    const chrome = await launchChrome();
    try {
      for (const navigation of [true, false]) {
        const root = await mkProject("t4-browser", browserFiles(addresses, navigation));
        await publish(root, { json: true });
        using server = await start(root, 0);
        using page = await openPage(chrome);
        await page.open(server.url.href);
        await page.waitFor(
          "window.show && (!NAVIGATION || window.__bloodjetNav)".replace("NAVIGATION", `${navigation}`),
        );

        // The addresses are in frames too, and would load hundreds of pages.
        await page.blockRequests(true);
        await page.run("show()");
        await page.waitFor('document.getElementById("shown")');
        const attributes = await page.run<{ html: string; url: string }[]>(
          `[...document.querySelectorAll("#shown *")].flatMap((element) => ${JSON.stringify(URL_ATTRIBUTES)}
            .filter((name) => element.hasAttribute(name))
            .map((name) => ({ html: element.cloneNode(false).outerHTML, url: element.getAttribute(name) })))`,
        );
        expect(attributes.filter(({ url }) => url === HARMLESS)).toHaveLength(15);
        const written = '[...document.querySelectorAll("#shown *")].flatMap((element) => element.getAttributeNames())';
        expect((await page.run<string[]>(written)).filter((name) => /^on/i.test(name))).toEqual([]);
        const scripts = attributes.filter(({ url }) => runsScript(url));
        expect(scripts, `seed ${seed}`).toEqual([]);
        await page.run(DEFINE_MOVE);
        for (const address of addresses) {
          const problems = await Promise.race([
            page.run<string[]>(`move(${JSON.stringify(address)})`),
            Bun.sleep(5000).then(() => ["did not answer"]),
          ]);
          // A document written out in an address is another site to the page around it, as the next test shows.
          const dialogs = page.dialogs.filter(({ url }) => !url.startsWith("data:"));
          expect(
            [...problems, ...dialogs],
            `seed ${seed}, navigation ${navigation}: ${JSON.stringify(address)}`,
          ).toEqual([]);
        }
      }
    } finally {
      await chrome.close();
    }
  },
  300_000,
);

test.skipIf(skipIfNoChromium("documents in an address"))(
  "a document written out in an address runs apart from the page that shows it, like one of another site",
  async () => {
    const intruder = `<script>
      const attempts = {
        document: () => parent.document.body.innerHTML,
        storage: () => parent.localStorage.length,
        cookie: () => document.cookie,
        script: () => parent.eval("1"),
        address: () => parent.location.href,
        move: () => { top.location = "https://evil.example/"; throw new Error("asked"); },
      };
      const reached = Object.keys(attempts).filter((name) => { try { attempts[name](); return true; } catch { return false; } });
      parent.postMessage({ reached, origin: self.origin }, "*");
    </script>`;
    const address = `data:text/html,${encodeURIComponent(intruder)}`;
    const root = await mkProject("t4-frames", {
      "site.tsx": `
        const url = ${JSON.stringify(address)};
        const script = 'window.reports = []; addEventListener("message", ({ data }) => reports.push(data));';
        export default {
          pages: [{
            path: "/",
            meta: { title: "Frames" },
            head: <script dangerouslySetInnerHTML={{ __html: script }} />,
            body: <main><iframe src={url} title="frame" /><object data={url} /><embed src={url} /></main>,
          }],
        };`,
    });
    await publish(root, { json: true });
    const chrome = await launchChrome();
    try {
      using server = await start(root, 0);
      using page = await openPage(chrome);
      await page.open(server.url.href);
      await page.waitFor("window.reports?.length === 3");
      expect(await page.run<object[]>("reports")).toEqual(Array(3).fill({ reached: [], origin: "null" }));
      await page.run("new Promise((resolve) => setTimeout(resolve, 200))");
      expect(await page.run<string>("location.href")).toBe(server.url.href);
    } finally {
      await chrome.close();
    }
  },
  30_000,
);

test.skipIf(skipIfNoChromium("elements made in the browser"))(
  "whatever makes an element in the browser, it holds no script address",
  async () => {
    const root = await mkProject("t4-elements", {
      // Adds its own step to Preact and writes later values straight to the page, like a signals library.
      "node_modules/late-library/package.json": `{ "name": "late-library", "type": "module", "main": "index.js" }`,
      "node_modules/late-library/index.js": `
        import { h, options } from "preact";
        const previous = options.vnode;
        // Only in the browser: on the server this would reach every other test in the same process.
        if (typeof document === "object") options.vnode = (element) => {
          const { href } = element.props ?? {};
          if (typeof element.type === "string" && href?.peek) {
            element.props.href = href.peek();
            setTimeout(() => element.__e.setAttribute("href", href.next));
          }
          previous?.(element);
        };
        export const signal = (value, next) => ({ value, next, peek: () => value });
        export const Link = ({ href }) => h("a", { class: "made", href }, "library");`,
      "island.tsx": `
        import { useEffect, useState } from "preact/hooks";
        export default function Island({ address, children }) {
          const [isMounted, setMounted] = useState(false);
          useEffect(() => setMounted(true), []);
          return <section>{isMounted && <a class="made" href={address}>own</a>}{isMounted && children}</section>;
        }`,
      "eager.tsx": `"use client"; export const hydrate = "load"; export { default } from "./island";`,
      "lazy.tsx": `"use client"; export const hydrate = "idle"; export { default } from "./island";`,
      "library.tsx": `"use client";
        import { Link, signal } from "late-library";
        import Island from "./island";
        export const hydrate = "load";
        export default function Library({ address }) {
          return <Island address={signal("/before", address)}><Link href={address} /></Island>;
        }`,
      "box.tsx": `
        import { enhance } from "bloodjet";
        export default enhance(import.meta, () => <div>empty</div>, "./fill.tsx");`,
      "fill.tsx": `
        import { render } from "preact";
        const Link = ({ href }) => <a class="made" href={href}>component</a>;
        export default (element, { address }) =>
          render(<p><a class="made" href={address}>own</a><Link href={address} /></p>, element);`,
      "site.tsx": `
        import Box from "./box";
        import Eager from "./eager";
        import Lazy from "./lazy";
        import Library from "./library";
        const given = (address) => <a class="made" href={address}>given</a>;
        const bodies = {
          eager: (address) => <Eager address={address}>{given(address)}</Eager>,
          lazy: (address) => <Lazy address={address}>{given(address)}</Lazy>,
          library: (address) => <Library address={address} />,
          enhanced: (address) => <Box address={address} />,
        };
        const address = "javascript:void 0";
        export default {
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: <main /> },
            ...Object.entries(bodies).flatMap(([name, body]) => [
              { path: "/static/" + name, meta: { title: name }, body: body(address) },
              { path: "/live/" + name, meta: { title: name }, render: () => body(address) },
            ]),
          ],
        };`,
    });
    // Code that Bloodjet may generate one day: it only imports Preact, and nothing in it turns a rule on.
    const entry = join(root, "future.js");
    const source = `import { h, render } from "preact"; render(h("a", { class: "made", href: "javascript:void 0" }), document.body);`;
    const future = await bundle(entry, {}, { [entry]: source }, {}, root);
    using futureServer = Bun.serve({
      port: 0,
      fetch(request) {
        const file = future.files.get(new URL(request.url).pathname);
        if (file) return new Response(file, { headers: { "Content-Type": "text/javascript" } });
        const html = `<!doctype html><body><script type="module" src="${future.urls[0]}"></script></body>`;
        return new Response(html, { headers: { "Content-Type": "text/html" } });
      },
    });

    await publish(root, { json: true });
    const chrome = await launchChrome();
    try {
      using production = await start(root, 0);
      using development = dev(root, 0);
      using page = await openPage(chrome);
      await page.open(futureServer.url.href);
      await page.waitFor('document.querySelector(".made")');
      expect(await page.run<string>('document.querySelector(".made").outerHTML')).toBe('<a class="made"></a>');

      for (const server of [production, development]) {
        for (const kind of ["static", "live"]) {
          for (const name of ["eager", "lazy", "library", "enhanced"]) {
            const path = `/${kind}/${name}`;
            await page.open(new URL(path, server.url).href);
            await page.waitFor(
              `location.pathname.startsWith("${path}") && document.querySelectorAll(".made").length === 2`,
            );
            await page.run("new Promise((done) => setTimeout(done, 20))");
            const made = await page.run('[...document.querySelectorAll(".made")].map((link) => link.outerHTML)');
            expect(JSON.stringify(made), `${kind} ${name}`).not.toContain("javascript:");
          }
        }
      }
    } finally {
      await chrome.close();
    }
  },
  90_000,
);

test.skipIf(skipIfNoChromium("scripts of a page fetched ahead"))(
  "a page fetched ahead of a visit runs no script but the ones of the build",
  async () => {
    let assets = "";
    // Another site, and in the second round also the host of the site's own assets.
    using otherSite = Bun.serve({
      port: 0,
      async fetch(request) {
        const file = Bun.file(join(assets, new URL(request.url).pathname));
        const headers = { "Content-Type": "text/javascript", "Access-Control-Allow-Origin": "*" };
        return new Response((await file.exists()) ? file : "window.isTakenOver = true", { headers });
      },
    });
    const other = otherSite.url.origin;
    const chrome = await launchChrome();
    try {
      for (const assetPrefix of ["/_bloodjet/", `${other}/assets/`]) {
        const foreign = [
          `${other}/_bloodjet/a.js`,
          `${other}/x/../_bloodjet/b.js`,
          `${other.replace("//", "//user:pass@")}${new URL(assetPrefix, other).pathname}c.js`,
          `${assetPrefix}../d.js`,
          `${assetPrefix.replace(/\/$/, "")}-other/e.js`,
          `${assetPrefix.replace(/\/\w+\/$/, "")}0/assets/f.js`,
        ];
        const root = await mkProject("t4-prefetch", {
          "counter.tsx": `"use client";
            export const hydrate = "load";
            export default function Counter() { return <button>Count</button>; }`,
          "site.tsx": `
            import Counter from "./counter";
            const foreign = ${JSON.stringify(foreign)};
            export default {
              navigation: true,
              assetPrefix: ${JSON.stringify(assetPrefix)},
              pages: [
                { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
                {
                  path: "/profile/",
                  meta: { title: "Profile" },
                  body: (
                    <main>
                      {foreign.map((src) => [<img alt="" src={src} />, <a href={src}>x</a>, <script type="module" src={src} />])}
                      <Counter />
                    </main>
                  ),
                },
              ],
            };`,
        });
        await publish(root, { json: true });
        assets = join(root, "dist");
        using server = await start(root, 0);
        using page = await openPage(chrome);
        await page.open(server.url.href);
        await page.waitFor("window.__bloodjetNav");
        await page.run('window.__bloodjetNav.prefetch("/profile/")');
        const loaded = 'performance.getEntriesByType("resource").map(({ name }) => name)';
        const scripts: string[] = [];
        new HTMLRewriter()
          .on('script[type="module"]:not([data-bj-nav])', {
            element: (script) => void scripts.push(script.getAttribute("src")!),
          })
          .transform(await Bun.file(join(assets, "profile/index.html")).text());
        const [island] = scripts.filter((src) => !foreign.includes(src));
        await page.waitFor(`${loaded}.includes(new URL(${JSON.stringify(island)}, location.href).href)`);
        await page.run("new Promise((resolve) => setTimeout(resolve, 100))");
        const names = await page.run<string[]>(loaded);
        expect(
          names.filter((name) => /\/[a-f]\.js$/.test(name)),
          assetPrefix,
        ).toEqual([]);
        expect(await page.run<boolean>("Boolean(window.isTakenOver)")).toBeFalse();
      }
    } finally {
      await chrome.close();
    }
  },
  60_000,
);

test("an address in a page never publishes a file of the project that is not an image", async () => {
  const secret = "ONLY-IN-THE-PROJECT";
  const files = ["data/app.sqlite", "data/customers.csv", "lib/key.ts", "notes.png.txt", "backup.png", "backup.svg"];
  const addresses = [...files, "data/app.sqlite?.png", "data/app.sqlite#.png", "data/app.sqlite%00.png", "linked.png"];
  const places = {
    image: "body: <main><img alt='' src={file} /></main>",
    Image: "body: <main><Image alt='' src={file} /></main>",
    preload: "head: <ImagePreload src={file} />, body: <main />",
    Markdown: "body: <main dangerouslySetInnerHTML={{ __html: renderMarkdown(`![](${file}) [x](${file})`).html }} />",
    link: "body: <main><a href={file}>x</a></main>",
    download: "body: <main><a download href={file}>x</a></main>",
    sharing: "meta: { title: 'x', openGraph: { images: [file] }, twitter: { images: [file] } }, body: <main />",
    icon: "meta: { title: 'x', icons: { icon: file } }, body: <main />",
    props: "body: <main><Photo src={file} /></main>",
  };
  for (const [place, page] of Object.entries(places)) {
    for (const file of addresses) {
      const root = await mkProject("t4-files", {
        ...Object.fromEntries(files.map((name) => [name, secret])),
        "photo.tsx": `"use client"; export default function Photo({ src }) { return <img alt="" src={src} />; }`,
        "site.tsx": `
          import { Image, ImagePreload } from "bloodjet";
          import { renderMarkdown } from "bloodjet/content";
          import Photo from "./photo";
          const file = ${JSON.stringify(`./${file}`)};
          export default { origin: "${SITE}", pages: [{ path: "/", ${page} }] };`,
      });
      await symlink("data/app.sqlite", join(root, "linked.png"));
      const refusal = await publish(root, { json: true }).then(
        () => null,
        (error: Error) => error.message,
      );
      if (refusal !== null) {
        expect(refusal, place).toMatch(/not an image|starts with "\/"/);
        continue;
      }
      for (const output of new Bun.Glob("**/*").scanSync({ cwd: join(root, "dist") })) {
        const text = await Bun.file(join(root, "dist", output)).text();
        expect(text.includes(secret), `${place} published ${file} as ${output}`).toBeFalse();
      }
    }
  }
}, 60_000);

test("JSX compiled ahead of time leaves out script addresses too", async () => {
  const source = `export const link = <p><a href="javascript:alert(1)">a</a><a HREF="javascript:alert(1)">c</a><a href="/ok">b</a></p>;`;
  const compiled = precompileJsx(source, true)!;
  expect(compiled).toContain('["<p><a>a</a><a>c</a><a href=\\"/ok\\">b</a></p>"]');
});

// ---------------------------------------------------------------------------------------------------------------------
// Every place in the source where a string becomes an address

/** Each of these refuses a bad address, or returns one that was checked. */
const CHECKS = new Set([
  "safeHref",
  "safeLocation",
  "resolveMetaUrl",
  "metaUrl",
  "feedUrl",
  "pageHref",
  "parseHttpUrl",
]);
const URL_NAMES = new Set(["href", "src", "action", "formaction", "formAction"]);
const URL_HEADERS = new Set(["location", "Location", "Link", "Refresh"]);

const LINK_HEADER = "Built from an admitted path; the Link header outputs above cover it";
/** Read and accepted by a person. A changed line is no longer in this list, so it has to be read again. */
const REVIEWED: Record<string, string> = {
  "batteries/form-press.ts: Location header `?${again}`":
    "The address of this request again; it starts with a question mark, so it can only name another query",
  "batteries/form-press.ts: Location header address":
    "Repeats the Location of the action's first answer, for the same browser; it can be relative to the page",
  "batteries/i18n.ts: Location header resolved.redirect": "Built from an admitted path; T1 sends generated paths to it",
  "blood/table.ts: location header cap.location": "Copies the Location of a finished response",
  "check/browser-worker.ts: navigate ctx.url": "`bloodjet check` opening the project's own pages",
  "client/live-reload.ts: href attribute href": "Development only: a stylesheet named by the development server",
  "client/live-reload.ts: href attribute replacement.nextHref": "Development only, as above",
  "client/live-reload.ts: src attribute nextUrl": "Development only: a script named by the development server",
  "client/live-reload.ts: src attribute script": "Development only, as above",
  "client/navigation.boot.ts: navigate dest.href":
    "Checked when the visitor followed the link: http or https, on this origin, inside the base path",
  'client/navigation.boot.ts: navigate dest.href.split("#")[0]!': "As above, for a step back or forward",
  "client/navigation.client.ts: history.replaceState url":
    "The address the server answered from; browsers refuse another site",
  "client/visitor.ts: location.replace url": "This page anew, or the page on this site that somebody was going to",
  "client/navigation.client.ts: src attribute scriptSrcs[0]!": "The script of the next page, already loaded",
  "content/parse.ts: href attribute Bun.escapeHTML(file.address + fragment)":
    "The address Bloodjet gave a file of the entry, which starts with a dot",
  "content/parse.ts: src attribute Bun.escapeHTML(url)": "Accepted by isAllowedMarkdownUrl just above",
  "core/leave-page.ts: history.replaceState href":
    "The address of this page, or the one the server answered from; browsers refuse another site",
  "images/route.ts: Location header target.toString()": "Its origin is in the list of allowed image origins",
  "images/route.ts: src attribute primary": "safeLocation checked each address of the list it is from",
  "index.tsx: <… href> {src}": "Goes through the attribute writer, like every element",
  "render/head.tsx: Link header markdownLinkHeader(canonical, opts.config.basePath, opts.llmsPath)": LINK_HEADER,
  "render/document-assets.ts: .src = src": "The path the image was written with in the page",
  'routing/rules.ts: Location header (hit.rule.external ? "" : basePath) + hit.resolved': "matchTargetRule checked it",
  'seo/jsonld.ts: location header typeof i.location === "string" ? { "@type": "Place", name: i.location } : i.location.url ':
    "The place of an event, not a header",
  "server/dev-snapshot.ts: Link header htmlLinkHeader(twinPath, config.basePath, llmsPath)": LINK_HEADER,
  "server/live.ts: Link header htmlLinkHeader(toMarkdownPath(page.path), config.basePath, llmsPath)": LINK_HEADER,
  "server/live.ts: Link header htmlLinkHeader(toMarkdownPath(pagePath), config.basePath, llmsPath)": LINK_HEADER,
  'server/request-guard.ts: location header basePath + "/" + search()': "The configured base path",
  "server/request-guard.ts: location header basePath + search()": "The configured base path",
  "server/shared-page.ts: Link header htmlLinkHeader(twinPath, config.basePath, llmsPath)": LINK_HEADER,
  "server/shared-page.ts: Link header markdownLinkHeader(canonical, config.basePath, llmsPath)": LINK_HEADER,
  "server/static-store.ts: Link header htmlLinkHeader(twin, config.basePath, llmsPath)": LINK_HEADER,
};

const kids = (node: Node) => {
  const children: Node[] = [];
  node.forEachChild((child) => void children.push(child));
  return children;
};
const field = (node: Node, name: string) => (node as unknown as Record<string, Node | undefined>)[name];
const nameOf = (node: Node | undefined): string => (node as { text?: string } | undefined)?.text ?? "";
/** The last name in `a.b.c`. */
const lastName = (node: Node) => nameOf(field(node, "name") ?? node);
const isFunction = (node: Node) =>
  [
    SyntaxKind.FunctionDeclaration,
    SyntaxKind.FunctionExpression,
    SyntaxKind.ArrowFunction,
    SyntaxKind.MethodDeclaration,
    SyntaxKind.Constructor,
  ].includes(node.kind);

/** The address given to a call, an assignment, a header or a JSX attribute, or null for everything else. */
function addressAt(node: Node): { sink: string; address: Node } | null {
  if (node.kind === SyntaxKind.CallExpression) {
    const callee = field(node, "expression")!;
    const [first, second, third] = (node as unknown as { arguments: readonly Node[] }).arguments;
    const method = lastName(callee);
    const receiver = field(callee, "expression");
    const on = receiver ? lastName(receiver) : "";
    if (first && on === "location" && /^(?:assign|replace)$/.test(method))
      return { sink: `location.${method}`, address: first };
    if (third && on === "history") return { sink: `history.${method}`, address: third };
    if (first && method === "navigate") return { sink: "navigate", address: first };
    if (first && method === "open" && on === "window") return { sink: "window.open", address: first };
    if (first && method === "redirect" && on === "Response") return { sink: "Response.redirect", address: first };
    if (second && /^(?:set|append)$/.test(method) && URL_HEADERS.has(nameOf(first)))
      return { sink: `${nameOf(first)} header`, address: second };
    if (second && method === "setAttribute" && URL_NAMES.has(nameOf(first)))
      return { sink: `${nameOf(first)} attribute`, address: second };
  }
  if (node.kind === SyntaxKind.BinaryExpression && field(node, "operatorToken")!.kind === SyntaxKind.EqualsToken) {
    const left = field(node, "left")!;
    if (left.kind === SyntaxKind.PropertyAccessExpression && URL_NAMES.has(lastName(left)))
      return { sink: `.${lastName(left)} =`, address: field(node, "right")! };
  }
  if (node.kind === SyntaxKind.PropertyAssignment && URL_HEADERS.has(nameOf(field(node, "name"))))
    return { sink: `${nameOf(field(node, "name"))} header`, address: field(node, "initializer")! };
  if (node.kind === SyntaxKind.JsxAttribute && URL_NAMES.has(nameOf(field(node, "name"))) && field(node, "initializer"))
    return { sink: `<… ${nameOf(field(node, "name"))}>`, address: field(node, "initializer")! };
  return null;
}

/** A fixed string, the result of a check, or a variable that a check has seen in the same function. */
function isChecked(address: Node, functions: readonly Node[]): boolean {
  if (address.kind === SyntaxKind.StringLiteral || address.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
    return true;
  if (address.kind === SyntaxKind.CallExpression) {
    const name = lastName(field(address, "expression")!);
    const [first] = (address as unknown as { arguments: readonly Node[] }).arguments;
    // This one only encodes, so its own argument has to be checked.
    return CHECKS.has(name) || (name === "encodeLocation" && !!first && isChecked(first, functions));
  }
  if (
    address.kind === SyntaxKind.BinaryExpression &&
    field(address, "operatorToken")!.kind === SyntaxKind.QuestionQuestionToken
  )
    return isChecked(field(address, "left")!, functions) && isChecked(field(address, "right")!, functions);
  if (address.kind !== SyntaxKind.Identifier) return false;
  const seen = (node: Node): boolean => {
    if (node.kind === SyntaxKind.CallExpression && CHECKS.has(lastName(field(node, "expression")!))) {
      const [first] = (node as unknown as { arguments: readonly Node[] }).arguments;
      if (nameOf(first) === nameOf(address)) return true;
    }
    if (node.kind === SyntaxKind.VariableDeclaration && nameOf(field(node, "name")) === nameOf(address)) {
      const value = field(node, "initializer");
      if (value && isChecked(value, [])) return true;
    }
    return kids(node).some(seen);
  };
  return functions.some(seen);
}

test("every address in the source is checked where it is used, or was reviewed", async () => {
  const api = new API();
  const unchecked: string[] = [];
  try {
    for (const file of [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: SRC })].sort()) {
      const text = (await Bun.file(join(SRC, file)).text()).replace(/^#!.*/, "");
      const { sourceFile } = await api.createSourceFile(file, text, {});
      const visit = (node: Node, functions: readonly Node[]) => {
        const found = addressAt(node);
        if (found && !isChecked(found.address, functions)) {
          const source = text.slice(found.address.pos, found.address.end).replace(/\s+/g, " ").trim();
          unchecked.push(`${file.replaceAll("\\", "/")}: ${found.sink} ${source}`.slice(0, 120));
        }
        const inner = isFunction(node) ? [node, ...functions] : functions;
        for (const child of kids(node)) visit(child, inner);
      };
      visit(sourceFile, []);
    }
  } finally {
    await api.close();
  }
  expect([...new Set(unchecked)].sort()).toEqual(Object.keys(REVIEWED).sort());
});
