import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../src/build/build";
import { checkSecretLeaks } from "../src/build/manifest";
import { taint } from "../src/site/env";
import { rmSafe } from "./_platform";
import { mulberry32, pick, testSeeds } from "./security/helpers";

const root = mkdtempSync(join(tmpdir(), "bj-secret-forms-"));
afterAll(() => rmSafe(root));

/** Where a page or a site can write a value. Each gets one of its own, so that no place answers for another. */
const PLACES = [
  "title",
  "description",
  "text",
  "heading",
  "cell",
  "code",
  "attribute",
  "style",
  "query",
  "props",
  "jsonLd",
  "feedTitle",
  "feedDescription",
  "feedContent",
  "feedAuthor",
  "feedCategory",
  "feedId",
  "sitemapImage",
  "llmsLink",
] as const;
type Values = Record<(typeof PLACES)[number], string>;

const CARD = `export default ({ note }) => <button title={note}>Card</button>;`;
const SITE = `/** @jsxImportSource preact */
  import Card from "./card.tsx" with { type: "client" };
  import v from "./values.json";
  const address = (value) => "https://cdn.example/a?" + new URLSearchParams({ key: value });
  const feed = { title: "News", description: "All of it" };
  export default {
    origin: "https://example.com", visitor: null, markdown: true, feeds: { rss: feed, atom: feed, json: feed },
    llms: { full: true, links: { More: [{ title: v.llmsLink, url: "https://example.com/more/" }] } },
    pages: [
      { path: "/", meta: { title: v.title, description: v.description, jsonLd: { "@type": "Thing", name: v.jsonLd } },
        sitemap: { images: ["https://cdn.example/a?key=" + encodeURIComponent(v.sitemapImage)] },
        body: <main><h2>{v.heading}</h2><p>{v.text}</p><pre><code>{v.code}</code></pre><table><thead><tr><th>A</th></tr></thead><tbody><tr><td>{v.cell}</td></tr></tbody></table>
          <i title={v.attribute} style={{ "--note": v.style }}>i</i><a href={address(v.query)}>link</a><Card note={v.props} /></main> },
      { path: "/news/", meta: { title: "News" }, body: <p>news</p>,
        feed: { title: v.feedTitle, date: "2026-01-01", description: v.feedDescription, content: v.feedContent, author: v.feedAuthor, categories: [v.feedCategory], id: v.feedId } },
    ],
  };`;

let builds = 0;
/** In a folder of its own, because a module that was imported once stays as it was. */
async function build(values: Values) {
  const site = join(root, String(builds++));
  await Promise.all([
    Bun.write(join(site, "card.tsx"), CARD),
    Bun.write(join(site, "site.tsx"), SITE),
    Bun.write(join(site, "values.json"), JSON.stringify(values)),
  ]);
  return compile(site);
}

const ODD = [..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~ \n", "é", "日", "🔐", "%41", "&lt;", "\\n", "\\u0041", "]]>", "  "];
/** Between letters, so that no two of them are the same, and with an odd character at its ends too. */
function drawSecret(rand: () => number, at: number): string {
  const word = () => Math.floor(rand() * 36 ** 5).toString(36);
  const odd = () => Array.from({ length: Math.floor(rand() * 3) }, () => pick(rand, ODD)).join("");
  return `${odd()}k${at}${word()}${odd()}${word()}${odd()}${word()}${odd()}`.trim();
}

const GUARD = Symbol.for("bloodjet.secrets");
/** What the build says when `secret` is one and `blob` is all it made. */
async function verdict(secret: string, file: string, blob: Blob): Promise<string> {
  delete (globalThis as Record<symbol, unknown>)[GUARD];
  taint(secret, "KEY");
  try {
    await checkSecretLeaks(new Map([[file, blob]]), false);
    return "published";
  } catch (error) {
    return (error as Error).message.includes(`"${file}" contains server secret "KEY"`) ? "stopped" : String(error);
  } finally {
    delete (globalThis as Record<symbol, unknown>)[GUARD];
  }
}

test.each(testSeeds())(
  "the build finds a secret wherever and however it writes text, and takes no other text for one, BLOODJET_SEED=%d",
  async (seed) => {
    const rand = mulberry32(seed);
    const valuesOf = (draw: (at: number) => string) =>
      Object.fromEntries(PLACES.map((place, at) => [place, draw(at)])) as Values;
    // Nothing escapes a letter, so these say where each place ends up.
    const plain = valuesOf((at) => `plain${at}value`);
    const usual = await build(plain);
    const filesOf = new Map<string, string[]>();
    for (const [file, blob] of usual) {
      const text = await blob.text();
      for (const place of PLACES)
        if (text.includes(plain[place])) filesOf.set(place, [...(filesOf.get(place) ?? []), file]);
    }
    expect([...filesOf.keys()].sort()).toEqual([...PLACES].sort());

    for (let round = 0; round < 12; round++) {
      const values = valuesOf((at) => drawSecret(rand, at));
      const files = await build(values);
      for (const place of PLACES)
        for (const file of filesOf.get(place)!) {
          const secret = values[place];
          const about = [place, file, secret];
          expect([...about, await verdict(secret, file, files.get(file)!)]).toEqual([...about, "stopped"]);
          const other = secret.replace(/[a-z\d](?=[^a-z\d]*$)/, (last) => (last === "q" ? "r" : "q"));
          expect([...about, await verdict(other, file, files.get(file)!)]).toEqual([...about, "published"]);
        }
    }
  },
  60_000,
);

test("the build finds a secret in files that are no text, wherever it is in them", async () => {
  const secret = "sk_live/Ab12+Cd34==";
  const noise = (length: number) => new Uint8Array(length).map((_, at) => (at * 7919) % 256);
  // A piece of a large file ends after 32 MB, so this is before, across and after it.
  for (const before of [0, 9000, 2 ** 25 - 9, 2 ** 25 + 5])
    for (const file of ["/a.png", "/a.mp4", "/a.woff2", "/a.mp3", "/a.zip", "/a.pdf", "/a.sqlite"].slice(
      0,
      before > 9000 ? 1 : 7,
    ))
      for (const [written, expected] of [
        [secret, "stopped"],
        [Buffer.from(`user:${secret}`).toString("base64"), "stopped"],
        [secret.replace("A", "B"), "published"],
      ] as const)
        expect([
          file,
          before,
          written,
          await verdict(secret, file, new Blob([noise(before), written, noise(99)])),
        ]).toEqual([...[file, before, written], expected]);
});

test.each(testSeeds())(
  "the build finds a secret in what somebody encoded with other text around it, BLOODJET_SEED=%d",
  async (seed) => {
    const rand = mulberry32(seed);
    const around = () => "user:token".slice(0, Math.floor(rand() * 6));
    for (let round = 0; round < 60; round++) {
      const secret = drawSecret(rand, round);
      // In the middle, because the letters of base64 at both ends also hold a part of what is around the secret.
      const other = secret.replace(/(?<=k\d+)./, (letter) => (letter === "Q" ? "R" : "Q"));
      for (const encoding of ["base64", "base64url", "hex"] as const) {
        const text = Buffer.from(around() + secret + around()).toString(encoding);
        const all = [text, encodeURIComponent(text), ...(encoding === "hex" ? [text.toUpperCase()] : [])];
        for (const written of all) {
          const page = new Blob([`<a href="data:;base64,${written}">Read</a>`]);
          const about = [encoding, secret, written];
          expect([...about, await verdict(secret, "/index.html", page)]).toEqual([...about, "stopped"]);
          expect([...about, await verdict(other, "/index.html", page)]).toEqual([...about, "published"]);
        }
      }
    }
  },
);

test("the build finds a secret that btoa() encoded", async () => {
  const secret = "clé-Ünder-9f3a7";
  for (const [written, expected] of [
    [btoa(`user:${secret}`), "stopped"],
    [btoa(`user:${secret.replace("9", "8")}`), "published"],
  ] as const)
    expect([written, await verdict(secret, "/index.html", new Blob([written]))]).toEqual([written, expected]);
});

test("the build finds a secret that a file holds as UTF-16", async () => {
  const secret = "sk_live/Ab12+Cd34==";
  const little = (text: string) => Buffer.from(`\ufeff${text}`, "utf16le");
  for (const [file, encode] of [
    ["/note.txt", little],
    ["/note.txt", (text: string) => little(text).swap16()],
    ["/song.mp3", (text: string) => Buffer.concat([Buffer.from("ID3\x03\0\0TIT2\x01"), little(text)])],
  ] as const)
    for (const [text, expected] of [
      [`The key is ${secret} for now`, "stopped"],
      [`The key is ${secret.replace("A", "B")} for now`, "published"],
    ] as const)
      expect([file, text, await verdict(secret, file, new Blob([encode(text)]))]).toEqual([file, text, expected]);
});
