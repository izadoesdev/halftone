import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "../src/core/paths";
import { createUploader } from "../src/batteries/uploads";
import { localStorage } from "../src/batteries/uploads-storage";
import { publish } from "../src/build/build";
import { runDeployTarget } from "../src/build/deploy";
import { defineCollection } from "../src/content/collection";
import { auditSite } from "../src/check/check";
import { auditSiteBrowser } from "../src/check/check-browser";
import { sqliteAtomicStore } from "../src/core/atomic-store";
import { start } from "../src/server/serve";
import { loadSite } from "../src/site/load";
import { rmSafe, scanFiles, IS_WIN } from "./_platform";
import { mulberry32, pick, testSeeds } from "./security/helpers";

let root: string;
const write = (path: string, body: string) => Bun.write(join(root, path), body);
const site = (more: string) =>
  write("site.tsx", `export default { ${more} pages: [{ path: "/", meta: { title: "Home" }, body: "Secret" }] };`);

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "bj-folders-")));
});
afterEach(() => rmSafe(root));

test("no output of a build can be where the next one reads", async () => {
  await site("");
  const outfile = (path: string) => publish(root, { target: "binary", outfile: path, json: true });
  await expect(outfile("public/app")).rejects.toThrow("Invalid --outfile");
  await expect(outfile("dist/app")).rejects.toThrow("Invalid --outfile");
  await publish(root, { json: true });
  const { site: loaded, config } = await loadSite(root);
  const options = { root, distDir: join(root, "dist"), site: loaded, config, outfile: "public/app" };
  await expect(runDeployTarget({ ...options, target: "binary" })).rejects.toThrow("Invalid --outfile");
  expect(existsSync(join(root, "public"))).toBe(false);
  await expect(auditSiteBrowser(root, { shotsDir: join(root, "public/shots") })).rejects.toThrow("Invalid --shots-dir");
});

describe("the folder of the stores", () => {
  const before = Bun.env.BLOODJET_DATA_DIR;
  const moveTo = (folder: string) => {
    Bun.env.BLOODJET_DATA_DIR = folder;
  };
  const startedIn = process.cwd();
  beforeEach(async () => {
    delete Bun.env.BLOODJET_DATA_DIR;
    await write("package.json", '{ "name": "shop" }');
    await site("");
    process.chdir(root);
  });
  afterEach(() => {
    process.chdir(startedIn);
    if (before === undefined) delete Bun.env.BLOODJET_DATA_DIR;
    else Bun.env.BLOODJET_DATA_DIR = before;
  });

  const upload = (name: string) => localStorage(name).create("a.txt", Buffer.from("a"), { contentType: "text/plain" });
  const count = (name: string) => void sqliteAtomicStore(name).reset("visits");

  test("is .data/ beside the site, wherever in it the server is started", async () => {
    mkdirSync(join(root, "routes/deep"), { recursive: true });
    process.chdir(join(root, "routes/deep"));
    await upload("files");
    count("visits");
    expect(existsSync(join(root, ".data/uploads/files/a.txt"))).toBe(true);
    expect(existsSync(join(root, ".data/limits/visits.sqlite"))).toBe(true);
    expect(await readdir(join(root, "routes/deep"))).toEqual([]);
  });

  test("whatever the name of a store is, it stays in there", async () => {
    const pieces = [
      "a",
      "B",
      "ſ",
      "ß",
      "0",
      "-",
      "_",
      ".",
      "..",
      "/",
      "\\",
      ":",
      "file:",
      ":memory:",
      "public",
      " ",
      "%2e",
      "\0",
      "\n",
      "~",
      "C:",
    ];
    for (const seed of testSeeds()) {
      const random = mulberry32(seed);
      for (let round = 0; round < 500; round++) {
        const name = Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(random, pieces)).join("");
        for (const open of [
          (name: string) => void localStorage(name),
          (name: string) => void sqliteAtomicStore(name),
        ]) {
          let problem = "";
          try {
            open(name);
          } catch (error) {
            problem = (error as Error).message;
          }
          const isName =
            /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || (name === ":memory:" && open.toString().includes("sqlite"));
          expect(problem, JSON.stringify([seed, name])).toMatch(isName ? /^$/ : /takes a name of lower case letters/);
          // What the message says to write works.
          if (problem) open(/Write "([^"]+)"/.exec(problem)![1]!);
        }
      }
    }
  });

  test("the error for a path of before says which name to write", () => {
    expect(() => localStorage("./data/Site Uploads")).toThrow(
      'Write "site-uploads": it is then kept in .data/uploads/',
    );
    expect(() => sqliteAtomicStore("/var/lib/limits.db")).toThrow('Write "limits": it is then kept in .data/limits/');
  });

  test("moves with one variable, but not to where a build reads, publishes or replaces files", async () => {
    const volume = join(root, "volume");
    moveTo(volume);
    await upload("files");
    expect(existsSync(join(volume, "uploads/files/a.txt"))).toBe(true);
    expect(existsSync(join(root, ".data"))).toBe(false);

    mkdirSync(join(root, "public"));
    symlinkSync(join(root, "public"), join(root, "linked"));
    const places = ["public", "PUBLIC/data", "dist/data", "linked/data", "api", "src/api/data", "routes/data", "."];
    for (const folder of places.map((path) => join(root, path))) {
      moveTo(folder);
      expect(() => localStorage("files"), folder).toThrow("Invalid BLOODJET_DATA_DIR");
      await expect(publish(root), folder).rejects.toThrow("Invalid BLOODJET_DATA_DIR");
    }
    moveTo("data");
    expect(() => localStorage("files")).toThrow('Write the whole path, such as "/data"');
  });

  test("is never where a command empties a folder", async () => {
    const places = [".vercel", ".vercel/output", ".vercel/output/data", ".bloodjet", ".bloodjet/_content"];
    places.push(".bloodjet/docker", ".bloodjet/docker/_content/data", ".bloodjet/data", ".bloodjet-cache/data");
    places.push("dist-binary", "dist-binary/data", "distant");
    const kept: string[] = [];
    for (const place of places) {
      moveTo(join(root, place));
      try {
        await upload("files");
        kept.push(place);
      } catch (error) {
        expect((error as Error).message, place).toStartWith("Invalid BLOODJET_DATA_DIR");
      }
    }
    expect(kept).toEqual([".bloodjet/data", ".bloodjet-cache/data", "dist-binary", "dist-binary/data", "distant"]);
    // A page for each visitor, so that each target makes a server with a folder of its own.
    await write("site.tsx", `export default { visitor: null, pages: [{ path: "/", render: () => "Hi" }] };`);
    moveTo(join(root, "distant"));
    for (const target of ["vercel", "docker", "binary", "static", undefined].flatMap((one) => [one, one])) {
      if (target === "static") await site("");
      await publish(root, { target, json: true });
      for (const place of kept)
        expect(existsSync(join(root, place, "uploads/files/a.txt")), `${target} ${place}`).toBe(true);
    }
  }, 60_000);

  test("belongs to one site", async () => {
    moveTo(join(root, "volume"));
    await upload("files");
    expect(await Bun.file(join(root, "volume/site")).text()).toBe("shop\n");
    const open = (dir: string) =>
      Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `import { sqliteAtomicStore } from ${JSON.stringify(join(import.meta.dir, "../src/core/atomic-store"))};
          sqliteAtomicStore("visits").reset("a");`,
        ],
        { cwd: dir, env: { ...process.env, BLOODJET_DATA_DIR: join(root, "volume") } },
      );
    expect(open(root).exitCode).toBe(0);
    await write("other/package.json", '{ "name": "blog" }');
    expect(open(join(root, "other")).stderr.toString()).toContain(
      'has the data of the site "shop", and this one is "blog"',
    );
    moveTo(join(root, "volume"));
    await write("other/site.tsx", "export default { pages: [{ path: '/', body: 'Hi' }] };");
    await expect(publish(join(root, "other"), { json: true })).rejects.toThrow('has the data of the site "shop"');
    await write("nameless/package.json", "{}");
    expect(open(join(root, "nameless")).stderr.toString()).toContain(
      `Write a "name" into ${join(root, "nameless/package.json")}`,
    );
  });

  test("is no content", () => {
    for (const dir of [".data", ".data/uploads/files"])
      expect(() => defineCollection({ root, dir }), dir).toThrow("where the site keeps what visitors send");
    moveTo(join(root, "posts/data"));
    expect(() => defineCollection({ root, dir: "posts" })).toThrow("where the site keeps what visitors send");
    delete Bun.env.BLOODJET_DATA_DIR;
    expect(() => defineCollection({ root, dir: "posts" })).not.toThrow();
  });

  test("no build reads it, packs it or needs it, and `check` says when it would go along with the code", async () => {
    await write(".data/uploads/files/a.txt", "the file of a visitor");
    await publish(root, { target: "docker", json: true });
    const built = scanFiles("{dist,.bloodjet}/**/*", { cwd: root, dot: true });
    expect(built).toContain(".bloodjet/docker/server.js");
    for (const file of built)
      expect(await Bun.file(join(root, file)).text(), file).not.toContain("the file of a visitor");
    const findings = async () => (await auditSite(root)).issues.filter(({ kind }) => kind === "data-not-ignored");
    expect(await findings()).toEqual([]);
    for (const [ignored, isFound] of [
      ["dist\n", true],
      ["dist\n/.data/\n", false],
      [".database\n", true],
    ] as const) {
      await write(".gitignore", ignored);
      expect(
        (await findings()).map(({ file }) => file),
        ignored,
      ).toEqual(isFound ? [".gitignore"] : []);
    }
    // Without a file that leaves it out, COPY takes all of the project.
    await rm(join(root, ".gitignore"));
    await write("Dockerfile", "FROM oven/bun:1.5-slim\nCOPY . .\n");
    expect((await findings()).map(({ file }) => file)).toEqual([".dockerignore"]);
    await write(".dockerignore", ".data\n");
    expect(await findings()).toEqual([]);
    await write("Dockerfile.dockerignore", "dist\n");
    expect((await findings()).map(({ file }) => file)).toEqual(["Dockerfile.dockerignore"]);
  });

  const data = ["store/keep/sessions/a.sqlite", ".data/uploads/a.txt", ".data/own.sqlite"];
  const unignored = async () =>
    (await auditSite(root)).issues.filter(({ kind }) => kind === "data-not-ignored").map(({ file, fix }) => file + fix);

  test("a Docker build leaves out the folder that is in use, and `check` reads the lines as Docker does", async () => {
    // What counts is the folder that a link leads to, because that one is copied.
    const link = `${root}-link`;
    symlinkSync(join(root, "store"), link);
    using _ = { [Symbol.dispose]: () => rmSync(link) };
    moveTo(join(link, "keep"));
    for (const file of data) await write(file, "x");
    await publish(root, { target: "docker", json: true });
    const ours = await Bun.file(join(root, ".bloodjet/docker/Dockerfile.dockerignore")).text();
    expect(ours.split("\n")).toContain("store/keep");
    await write("Dockerfile", "FROM oven/bun:1.5-slim\nCOPY . .\n");
    for (const [lines, taken] of [
      [ours, []],
      ["*\n!src", []],
      ["**/.data\nstore", []],
      ["/.data/\r\n./store/keep/", []],
      [".data", ["store/keep"]],
      // Docker looks for a name without a slash only at the top.
      [".data\nkeep", ["store/keep"]],
      [".data\n**/keep\n!.data", [".data"]],
      ["*\n!.data/uploads", [".data"]],
      ["# .data\n.data/uploads\nstore", [".data"]],
      // Docker knows no braces, and what is in brackets is not read here, so the answer is to write the plain line.
      ["{plain,.data}\nstore", [".data"]],
      ["[.]data\nstore", [".data"]],
      ["\\.data\nstore", [".data"]],
      [".//.data//\nstore//keep", []],
      // A file deep inside comes back too, wherever the line says it is.
      [".data\nstore\n!**/*.pdf", [".data", "store/keep"]],
      // Docker doesn't leave out again what came back, not even with the folder as the last line.
      [".data\nstore\n!.data/uploads\n.data", [".data"]],
      [".data\nstore\n!docs/**/*.pdf", []],
      [".data\nstore\n!store/keep/sessions/old/*", ["store/keep"]],
      ["*\n![s]tore", [".data", "store/keep"]],
    ] as const) {
      await write(".dockerignore", lines);
      const found = await unignored();
      expect([lines, found]).toEqual([
        lines,
        taken.map(
          (folder) =>
            `.dockerignoreAdd the line "${folder}" at the end of .dockerignore.` +
            (/^!/m.test(lines) ? ` Take out each line with "!" that can name a file in there.` : ""),
        ),
      ]);
    }
  });

  test("a folder that an ignore file can't name is refused before anything is kept there", async () => {
    const names = ["#hash", "!bang", "[abc]", "{a,b}", " first", "last ", "two\nlines", "star*", "a/#b"];
    // On Windows this is a folder in another one, which an ignore file can name.
    if (!IS_WIN) names.push("back\\slash");
    await publish(root, { json: true });
    for (const name of names) {
      moveTo(join(root, name));
      await expect(publish(root, { target: "docker", json: true }), name).rejects.toThrow("An ignore file reads");
      await expect(start(root, 0), name).rejects.toThrow("An ignore file reads");
      expect(existsSync(join(root, name)), name).toBeFalse();
      expect(existsSync(join(root, ".bloodjet/docker/Dockerfile.dockerignore")), name).toBeFalse();
    }
    // A link with a plain name leads there just the same.
    mkdirSync(join(root, "#real"));
    symlinkSync(join(root, "#real"), join(root, "plain"));
    moveTo(join(root, "plain"));
    await expect(start(root, 0)).rejects.toThrow("An ignore file reads");
    // Outside of the project no build sees it.
    moveTo(`${root} #outside/[data]`);
    await publish(root, { target: "docker", json: true });
  });

  test.each(testSeeds())("`check` never misses data that git would take, BLOODJET_SEED=%d", async (seed) => {
    const rand = mulberry32(seed);
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root });
    git("init", "-q");
    moveTo(join(root, "store/keep"));
    await publish(root, { json: true });
    for (const file of data) await write(file, "x");
    const names = [".data", "/.data", ".data/", ".data/*", "**/.data", ".*", "*", ".data/uploads", "*.sqlite", "own.*"];
    names.push(
      "store",
      "keep/",
      "/keep",
      "//keep",
      "./store",
      " .data",
      "store/*",
      "store/keep",
      "**/keep/**",
      "data",
      "a.txt",
      "# .data",
      "",
    );
    names.push(
      "{x,.data}",
      "[.]data",
      "\\.data",
      ".data//",
      ".data/*/",
      "own.sqlite/",
      ".data/**",
      "f*",
      "k??p",
      "!.data",
    );
    for (let i = 0; i < 25; i++) {
      const lines = Array.from(
        { length: 1 + Math.floor(rand() * 5) },
        () => (rand() < 0.3 ? "!" : "") + pick(rand, names),
      );
      const text = lines.join(pick(rand, ["\n", "\r\n"]));
      for (const file of [".gitignore", ".vercelignore"]) await write(file, text);
      const taken = git("ls-files", "--others", "--exclude-standard", "--", ".data", "store").stdout.toString();
      const found = await unignored();
      for (const folder of [".data", "store/keep"]) {
        const isTaken = taken.includes(`${folder}/`);
        const says = (file: string) => found.some((one) => one.startsWith(`${file}Add the line "${folder}"`));
        expect([text, folder, says(".gitignore")]).toEqual([text, folder, isTaken]);
        // Vercel reads its file as git does. Ours may ask for a line too many there, but never for one too few.
        if (isTaken) expect([text, folder, says(".vercelignore")]).toEqual([text, folder, true]);
      }
    }
    // An ignored file that git already has still goes along.
    await write(".gitignore", ".data\nstore\n");
    await write(".vercelignore", ".data\nstore\n");
    expect(await unignored()).toEqual([]);
    git("add", "-f", ".data/own.sqlite");
    expect(await unignored()).toEqual([
      '.gitignoreAdd the line ".data" at the end of .gitignore. If git has the folder already, also run "git rm -r --cached .data".',
    ]);
  });
});

// The process knows one site, so other tests don't use this domain.
describe("files from visitors on the site's own domain", () => {
  const library = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
  const uploader = (publicUrl: string) => `
    import { createUploader, localStorage } from ${library("batteries/uploads")};
    export const uploads = createUploader({
      storage: localStorage("files", { publicUrl: "${publicUrl}" }),
      maxBytes: 9,
      accept: [".pdf"],
    });`;
  const page =
    'export default { origin: "https://own.example", pages: [{ path: "/", meta: { title: "Home" }, body: "Hi" }] };';

  const refusal = "Invalid publicUrl of a storage";

  test.each(["https://own.example/files", "http://OWN.example/files", "/files"])(
    "%s stops the build, the start and the check",
    async (publicUrl) => {
      await write("site.tsx", page);
      await publish(root);
      await write("site.tsx", uploader(publicUrl) + page);
      await expect(publish(root)).rejects.toThrow(refusal);
      await expect(start(root, 0)).rejects.toThrow(refusal);
      await expect(auditSite(root)).rejects.toThrow(refusal);
    },
  );

  test("the start also finds it in api/, which a build doesn't run", async () => {
    await write("site.tsx", page);
    await write("api/up.ts", `${uploader("https://own.example/files")}\nexport const GET = () => new Response("up");`);
    await publish(root);
    await expect(start(root, 0)).rejects.toThrow(refusal);
  });

  test("an uploader made once the site runs is refused too", async () => {
    await write("site.tsx", page.replace("own", "late"));
    await publish(root);
    const server = await start(root, 0);
    const storage = localStorage("files", { publicUrl: "https://late.example/files" });
    expect(() => createUploader({ storage, maxBytes: 9, accept: [".pdf"] })).toThrow(refusal);
    await server.stop(true);
  });

  test("a domain of their own is fine", async () => {
    await write("site.tsx", uploader("https://files.own.example") + page);
    await publish(root);
  });
});
