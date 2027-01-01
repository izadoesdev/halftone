import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { rmSafe } from "./_platform";

const REPO = resolve(import.meta.dir, "..");

/**
 * The most each folder of src/ may weigh, minified: 2% more than when this was set. Look for something to delete first. If
 * a feature is worth its size, raise the limit in the same commit and say why there. All were set again for 0.0.2, when many
 * guesses about HTML, addresses and visitors became one owner each.
 */
const LIMITS: Record<string, number> = {
  src: 24_400,
  // With what live connections take of the memory, so that nobody can use up a server below the limit, with loops in which one failing connection stops no other, with upload
  // addresses that work once on all servers together, with a tag cleared in every worker although one hangs, and with
  // whose message waits for a live connection, and with one form for the path of a socket and of a page for agents. With one
  // order of messages for all servers, and with who sends a form again.
  "src/batteries": 251_500,
  "src/blood": 28_400,
  // With the refusal of a page at the path of Site.realtime, the style hashes of pages that dev builds on demand, and
  // no download of a missing package in a command that runs the site.
  "src/build": 202_600,
  "src/check": 99_000,
  // With the check that nobody signed out while the first script of a page was on its way, also with Clear-Site-Data, and that
  // no HTML of a writer passes for the place of the next page.
  // With hiding what was made for the visitor before, and a note beside each entry of the history that leaves the site's own
  // state alone. With 600 bytes that keep a click on a slow page when somebody signs out meanwhile.
  "src/client": 164_500,
  // With the refusal of a picture that text without a file of its own names by its path, and what to write instead.
  // With names for the places of components in MDX that no writer can know.
  // With the refusal of a field that is there twice or that nobody can see, and of files in another encoding.
  "src/content": 60_500,
  // With the refusal of a body by its length before any of it arrives, with what a page compares with its cookies, and with
  // the search for secrets, which came from src/batteries because all that is printed goes through it. With one after() for
  // a request, all parts of its page and work for everybody, and with the headers a repeated form gets again.
  // With who the visitor is, for every kind of answer, which came from src/render, src/server and src/client.
  // With the sessions that a request has read, and the order in which its cookies were written.
  // With the restart of a command, which came from src/cli.ts so that it can run before anything else is loaded.
  // With the look at every file that a browser bundle would publish, and with who gets the late parts of a page.
  // With answers that say when they make their sender somebody else, and one reader for queries.
  "src/core": 208_500,
  // With what the dev server keeps from coding agents because another device or website sent it.
  "src/dev": 87_400,
  // With a finished page that keeps a place for whose it is, so that it need not be packed again for each visitor.
  "src/http": 15_100,
  // With addresses that stay one in srcset, and the refusal of AVIF from other servers.
  "src/images": 37_300,
  // With the names of layouts that hold elements from enhance(), the wrong fields of a form in a personal part, and names of
  // the places of late parts that no writer can know, and the scripts of a page without a nonce under 'strict-dynamic'.
  // With late parts that travel as text in the answer to a form too, and the check of pictures written into a card.
  // With only the places that everybody may see in what the browser fetches ahead.
  "src/render": 139_600,
  // With one form for every host, and the refusal of a query that a rule can read in two ways. With the order of cookies from
  // several middlewares, and all addresses that a page's own rewrites lead to.
  // With the short check of a request for a public file, which looks only at its host and address.
  "src/routing": 109_300,
  "src/seo": 69_800,
  // With the styles of the next page as files for every kind of page, because Site.csp stops inline ones, and with one
  // answer for every error, which has the headers of the site, and a page for everybody that stays so after a form.
  // With the refusal of what a browser fetches ahead for whoever is there at the click.
  // With answers that go out without a wait where nothing has to be waited for: a file, an unknown address, a small body.
  // With the build that made a page in its key, so that no other build sends it.
  "src/server": 151_700,
  // With the line that says who the visitor is, for a site that needs it and has none, and with the note that a page of
  // another host gets no live connection. With the pages that middleware covered at the build, and with every way to import
  // the file behind "bloodjet" into a browser. With reading the output back before the search for declared secrets in it.
  // With one more file of Bloodjet that a browser may have, islands.ts.
  // With a declared secret found in base64 of both alphabets and in hex too.
  "src/site": 49_700,
  "src/styles": 101_500,
};

/**
 * The most a small page may send, compressed with Brotli as a browser gets it: 2% more than when this was set. The names of
 * the files depend on the folder of the checkout, which moves the size by about 20 bytes.
 */
const MAX_HTML_BYTES = 250;
const PAGES = [
  { hasIsland: false, navigation: false, maxScripts: 0 },
  // With what tells its islands from HTML that a script of the site writes, before any such script runs.
  { hasIsland: true, navigation: false, maxScripts: 8_300 },
  // With a form that is sent once, and stays as it was when the answer can't be shown in place.
  { hasIsland: false, navigation: true, maxScripts: 15_350 },
  { hasIsland: true, navigation: true, maxScripts: 24_250 },
];

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts", minifyWhitespace: true }),
  tsx: new Bun.Transpiler({ loader: "tsx", minifyWhitespace: true }),
};
const minifiedBytes = (file: string, source: string) =>
  Buffer.byteLength(transpilers[file.endsWith("x") ? "tsx" : "ts"].transformSync(source));

/** What the files of a folder gained since the limits were set, as far as Git knows. */
function gains(sizes: Map<string, number>): string {
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: REPO, stderr: "ignore" });
  const commit = git("log", "-1", "--format=%H", "--", "test/size.test.ts").stdout.toString().trim();
  if (!commit) return "";
  const gained = [...sizes].map(([file, bytes]) => {
    const before = git("show", `${commit}:${file}`);
    return { file, bytes: bytes - (before.exitCode ? 0 : minifiedBytes(file, before.stdout.toString())) };
  });
  return gained
    .filter(({ bytes }) => bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5)
    .map(({ file, bytes }) => `\n  ${file} +${bytes}`)
    .join("");
}

test("no folder of src/ grows without somebody deciding it", async () => {
  const folders: Record<string, Map<string, number>> = {};
  for (const file of new Bun.Glob("src/**/*.{ts,tsx}").scanSync(REPO)) {
    if (file.endsWith(".d.ts")) continue;
    const parts = file.replaceAll("\\", "/").split("/");
    const sizes = (folders[parts.length > 2 ? `src/${parts[1]}` : "src"] ??= new Map());
    sizes.set(parts.join("/"), minifiedBytes(file, await Bun.file(resolve(REPO, file)).text()));
  }
  const problems = Object.entries(folders).flatMap(([folder, sizes]) => {
    const bytes = sizes.values().reduce((sum, size) => sum + size, 0);
    const limit = LIMITS[folder] ?? 0;
    return bytes > limit ? [`${folder} has ${bytes} bytes, ${bytes - limit} more than its limit${gains(sizes)}`] : [];
  });
  if (problems.length) throw new Error(problems.join("\n"));
});

test("a small page sends little HTML and JavaScript", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".size-"));
  const compressed = async (site: string, files: string) => {
    let bytes = 0;
    for (const name of new Bun.Glob(files).scanSync(site))
      bytes += brotliCompressSync(await Bun.file(join(site, name)).bytes()).byteLength;
    return bytes;
  };
  try {
    await Bun.write(
      join(dir, "counter.tsx"),
      `"use client";
import { useState } from "preact/hooks";
export default function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}`,
    );
    for (const [index, { hasIsland, navigation, maxScripts }] of PAGES.entries()) {
      const name = `island: ${hasIsland}, navigation: ${navigation}`;
      const site = join(dir, `${index}`);
      await Bun.write(
        join(site, "site.tsx"),
        `import Counter from "../counter";
export default {
  navigation: ${navigation},
  pages: [{ path: "/", meta: { title: "Counter" }, body: <main>${hasIsland ? "<Counter />" : "Hello"}</main> }],
};`,
      );
      // As its own process: two builds in one don't give files the same names, and so not the same size either.
      const build = Bun.spawnSync([process.execPath, join(REPO, "src/cli.ts"), "build", site]);
      expect(build.exitCode, build.stderr.toString()).toBe(0);
      const scripts = await compressed(site, "dist/_bloodjet/*.js");
      expect(scripts > 0, name).toBe(maxScripts > 0);
      expect(scripts, name).toBeLessThanOrEqual(maxScripts);
      if (!maxScripts) expect(await compressed(site, "dist/index.html"), name).toBeLessThanOrEqual(MAX_HTML_BYTES);
    }
  } finally {
    await rmSafe(dir);
  }
});
