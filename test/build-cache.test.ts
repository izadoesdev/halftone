import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { publish } from "../src/build/build";
import { frameworkStamp, removeUnusedFiles } from "../src/build/disk-cache";
import { linkDirSync, rmSafe } from "./_platform";

let root: string;
const nm = resolve(import.meta.dir, "../node_modules");

function setupSiteDir(): string {
  const dir = join(import.meta.dir, `.build-cache-${Bun.randomUUIDv7()}`);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  linkDirSync(resolve(import.meta.dir, ".."), join(dir, "node_modules/bloodjet"));
  linkDirSync(resolve(nm, "preact"), join(dir, "node_modules/preact"));
  writeFileSync(join(dir, "package.json"), `{"type":"module"}`);
  writeFileSync(join(dir, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
  return dir;
}

beforeEach(() => {
  root = setupSiteDir();
});

afterEach(async () => {
  await rmSafe(root);
});

test("rebuilds when content returned from a node_modules package changes between builds", async () => {
  const pkgDir = join(root, "node_modules/local-cms");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), `{"name":"local-cms","type":"module","exports":"./index.js"}`);
  writeFileSync(join(pkgDir, "index.js"), `export const getHeadline = () => "CMS Headline One";\n`);
  writeFileSync(
    join(root, "site.tsx"),
    `import { getHeadline } from "local-cms";
export default {
  origin: "https://cms-test.example",
  pages: [{ path: "/", meta: { title: "CMS" }, body: <h1>{getHeadline()}</h1> }],
};\n`,
  );

  await publish(root);
  expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("CMS Headline One");

  writeFileSync(join(pkgDir, "index.js"), `export const getHeadline = () => "CMS Headline Two";\n`);
  await publish(root);
  expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("CMS Headline Two");
});

test("rebuilds when content from SQLite changes between builds", async () => {
  const extDir = mkdtempSync(join(tmpdir(), "bj-cache-sqlite-"));
  const dbPath = join(extDir, "content.sqlite");
  try {
    const db = new Database(dbPath);
    db.run("CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
    db.run("INSERT INTO posts (id, title) VALUES (1, 'SQLite Title Alpha')");
    db.close();

    writeFileSync(
      join(root, "site.tsx"),
      `import { Database } from "bun:sqlite";
const db = new Database(${JSON.stringify(dbPath)}, { readonly: true });
const row = db.query("SELECT title FROM posts WHERE id = 1").get() as { title: string };
db.close();
export default {
  pages: [{ path: "/", meta: { title: "DB" }, body: <h1>{row.title}</h1> }],
};\n`,
    );

    await publish(root);
    expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("SQLite Title Alpha");

    const db2 = new Database(dbPath);
    db2.run("UPDATE posts SET title = 'SQLite Title Bravo' WHERE id = 1");
    db2.close();

    await publish(root);
    expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("SQLite Title Bravo");
  } finally {
    await rmSafe(extDir);
  }
});

test("rebuilds when content from an aliased fetch changes between builds", async () => {
  let payload = "Remote Value First";
  const upstream = Bun.serve({
    port: 0,
    fetch() {
      return new Response(payload);
    },
  });
  try {
    writeFileSync(
      join(root, "site.tsx"),
      `const loadRemote = globalThis["fet" + "ch"] as typeof fetch;
const text = await (await loadRemote(${JSON.stringify(upstream.url.href)})).text();
export default {
  pages: [{ path: "/", meta: { title: "Remote" }, body: <p>{text}</p> }],
};\n`,
    );

    await publish(root);
    expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("Remote Value First");

    payload = "Remote Value Second";
    await publish(root);
    expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("Remote Value Second");
  } finally {
    upstream.stop(true);
  }
});

test("rebuilds when content from a file outside the project root changes between builds", async () => {
  const outsideDir = mkdtempSync(join(tmpdir(), "bj-cache-outside-"));
  const outsideFile = join(outsideDir, "shared-copy.txt");
  try {
    writeFileSync(outsideFile, "Outside Copy V1");
    writeFileSync(
      join(root, "site.tsx"),
      `const copy = await Bun.file(${JSON.stringify(outsideFile)}).text();
export default {
  pages: [{ path: "/", meta: { title: "Outside" }, body: <p>{copy}</p> }],
};\n`,
    );

    await publish(root);
    expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("Outside Copy V1");

    writeFileSync(outsideFile, "Outside Copy V2");
    await publish(root);
    expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("Outside Copy V2");
  } finally {
    await rmSafe(outsideDir);
  }
});

test("rebuilds when clock output changes between builds", async () => {
  writeFileSync(
    join(root, "site.tsx"),
    `const stamped = String(Date.now());
export default {
  pages: [{ path: "/", meta: { title: "Clock" }, body: <time data-ts={stamped}>{stamped}</time> }],
};\n`,
  );

  await publish(root);
  const firstHtml = await Bun.file(join(root, "dist/index.html")).text();
  const firstTs = Number(firstHtml.match(/data-ts="(\d+)"/)?.[1]);
  expect(Number.isFinite(firstTs)).toBe(true);

  await Bun.sleep(5);
  await publish(root);
  const secondHtml = await Bun.file(join(root, "dist/index.html")).text();
  const secondTs = Number(secondHtml.match(/data-ts="(\d+)"/)?.[1]);
  expect(secondTs).toBeGreaterThan(firstTs);
});

test("rebuilds when an environment variable changes between builds", async () => {
  const prevBanner = Bun.env.BLOODJET_TEST_BANNER;
  const prevOrigin = Bun.env.BLOODJET_ORIGIN;
  writeFileSync(
    join(root, "site.tsx"),
    `export default {
  pages: [{ path: "/", meta: { title: "Env" }, body: <p>{Bun.env.BLOODJET_TEST_BANNER ?? "unset"}</p> }],
};\n`,
  );

  try {
    Bun.env.BLOODJET_TEST_BANNER = "Banner One";
    Bun.env.BLOODJET_ORIGIN = "https://env-one.example";
    await publish(root);
    expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("Banner One");
    expect(await Bun.file(join(root, "dist/sitemap.xml")).text()).toContain("https://env-one.example");

    Bun.env.BLOODJET_TEST_BANNER = "Banner Two";
    Bun.env.BLOODJET_ORIGIN = "https://env-two.example";
    await publish(root);
    expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("Banner Two");
    expect(await Bun.file(join(root, "dist/sitemap.xml")).text()).toContain("https://env-two.example");
  } finally {
    if (prevBanner === undefined) delete Bun.env.BLOODJET_TEST_BANNER;
    else Bun.env.BLOODJET_TEST_BANNER = prevBanner;
    if (prevOrigin === undefined) delete Bun.env.BLOODJET_ORIGIN;
    else Bun.env.BLOODJET_ORIGIN = prevOrigin;
  }
});

test("rebuilds client bundle when a node_modules dependency changes without a lockfile change", async () => {
  const depDir = join(root, "node_modules/client-widget-lib");
  mkdirSync(depDir, { recursive: true });
  writeFileSync(join(depDir, "package.json"), `{"name":"client-widget-lib","type":"module","exports":"./index.js"}`);
  writeFileSync(join(depDir, "index.js"), `export const WIDGET_LABEL = "dep-token-alpha";\n`);
  writeFileSync(join(root, "bun.lock"), `{"lockfileVersion":1}\n`);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src/Widget.tsx"),
    `"use client";
import { useState } from "preact/hooks";
import { WIDGET_LABEL } from "client-widget-lib";
function Widget() {
  const [n, setN] = useState(0);
  return <button type="button" onClick={() => setN((v) => v + 1)}>{WIDGET_LABEL}:{n}</button>;
}
export const hydrate = "load";
export default Widget;\n`,
  );
  writeFileSync(
    join(root, "site.tsx"),
    `import Widget from "./src/Widget";
export default {
  origin: "https://dep-cache.example",
  pages: [{ path: "/", meta: { title: "Home" }, body: <Widget /> }],
};\n`,
  );

  await publish(root);
  const html1 = await Bun.file(join(root, "dist/index.html")).text();
  const js1 = html1.match(/src="(\/_bloodjet\/[^"]+\.js)"/)?.[1];
  expect(js1).toBeDefined();
  expect(await Bun.file(join(root, "dist", js1!.slice(1))).text()).toContain("dep-token-alpha");

  // Mutate the dependency inside node_modules directly (same byte length, zero lockfile or package.json change).
  writeFileSync(join(depDir, "index.js"), `export const WIDGET_LABEL = "dep-token-bravo";\n`);
  await publish(root);
  const html2 = await Bun.file(join(root, "dist/index.html")).text();
  const js2 = html2.match(/src="(\/_bloodjet\/[^"]+\.js)"/)?.[1];
  expect(js2).toBeDefined();
  expect(js2).not.toBe(js1);
  expect(await Bun.file(join(root, "dist", js2!.slice(1))).text()).toContain("dep-token-bravo");
});

test("a build has what its packages and paths lead to now, also when the old files are still there", async () => {
  const workspace = join(root, "workspace");
  const site = join(workspace, "apps/site");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), text);
  };
  const link = (target: string, path: string) => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    rmSync(join(workspace, path), { force: true, recursive: true });
    linkDirSync(join(workspace, target), join(workspace, path));
  };
  for (const version of ["1", "2"]) {
    put(
      `store/direct@${version}/index.js`,
      `export { inner } from "inner"; export const direct = "direct-${version}";`,
    );
    put(`store/inner@${version}/index.js`, `export const inner = "inner-${version}";`);
    put(`store/look@${version}/look.css`, `.look{--look:"look-${version}"}`);
    put(`shared/${version}/words.ts`, `export const words = "words-${version}";`);
    for (const name of ["direct", "inner", "look"])
      put(`store/${name}@${version}/package.json`, `{"name":"${name}","type":"module","main":"./index.js"}`);
    link("store/inner@1", `store/direct@${version}/node_modules/inner`);
  }
  link("store/direct@1", "apps/site/node_modules/direct");
  link("store/look@1", "apps/site/node_modules/@acme/look");
  linkDirSync(resolve(import.meta.dir, ".."), join(site, "node_modules/bloodjet"));
  linkDirSync(resolve(nm, "preact"), join(site, "node_modules/preact"));
  const base = (version: string) => `{"compilerOptions":{"paths":{"#shared/*":["${workspace}/shared/${version}/*"]}}}`;
  put("base.json", base("1"));
  put("middle.json", `{"extends":"./base.json"}`);
  put("bun.lock", `{"packages":{}}`);
  put("apps/site/package.json", `{"type":"module"}`);
  put("apps/site/tsconfig.json", `{"extends":"../../middle.json"}`);
  put("apps/site/style.css", `@import "@acme/look/look.css";`);
  put(
    "apps/site/words.tsx",
    `"use client";
import { direct, inner } from "direct";
import { words } from "#shared/words";
export default function Words() { return <button onClick={() => {}}>{direct} {inner} {words}</button>; }`,
  );
  put(
    "apps/site/site.tsx",
    `import Words from "./words";
export default { navigation: true, style: "./style.css", pages: [{ path: "/", body: <Words /> }] };`,
  );
  const shipped = async () => {
    const built = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "build", site], {
      cwd: site,
    });
    expect(built.exitCode, built.stderr.toString()).toBe(0);
    const names = [...new Bun.Glob("dist/**/*.{js,css,html}").scanSync({ cwd: site })];
    const text = names.map((name) => readFileSync(join(site, name), "utf8")).join("\n");
    return [...new Set(text.match(/\b(?:direct|inner|look|words)-[12]/g))].sort();
  };

  expect(await shipped()).toEqual(["direct-1", "inner-1", "look-1", "words-1"]);
  link("store/direct@2", "apps/site/node_modules/direct");
  expect(await shipped()).toEqual(["direct-2", "inner-1", "look-1", "words-1"]);
  link("store/look@2", "apps/site/node_modules/@acme/look");
  expect(await shipped()).toEqual(["direct-2", "inner-1", "look-2", "words-1"]);
  link("store/inner@2", "store/direct@2/node_modules/inner");
  put("bun.lock", `{"packages":{"inner":["inner@2"]}}`);
  expect(await shipped()).toEqual(["direct-2", "inner-2", "look-2", "words-1"]);
  put("base.json", base("2"));
  expect(await shipped()).toEqual(["direct-2", "inner-2", "look-2", "words-2"]);
}, 60_000);

test("restores deleted or hand-edited files in dist/ and removes stray files on rebuild", async () => {
  writeFileSync(join(root, "style.css"), "body{color:#123456}");
  writeFileSync(
    join(root, "site.tsx"),
    `export default {
  origin: "https://repair.example",
  style: "./style.css",
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Clean Home</h1></main> },
    { path: "/about", meta: { title: "About" }, body: <main><h1>Clean About</h1></main> },
  ],
};\n`,
  );

  await publish(root);
  const cleanHome = await Bun.file(join(root, "dist/index.html")).text();
  const cleanAboutMd = await Bun.file(join(root, "dist/about.md")).text();

  // Delete one output file, hand-edit another with the exact same byte length, and drop a stray file in dist/.
  rmSync(join(root, "dist/index.html"));
  const tampered = cleanAboutMd.replace("Clean About", "DIRTY About");
  expect(tampered.length).toBe(cleanAboutMd.length);
  writeFileSync(join(root, "dist/about.md"), tampered);
  writeFileSync(join(root, "dist/stray.txt"), "should be pruned");

  await publish(root);
  expect(await Bun.file(join(root, "dist/index.html")).text()).toBe(cleanHome);
  expect(await Bun.file(join(root, "dist/about.md")).text()).toBe(cleanAboutMd);
  expect(await Bun.file(join(root, "dist/stray.txt")).exists()).toBe(false);
});

test("two concurrent builds on the same project both succeed with intact output", async () => {
  writeFileSync(join(root, "style.css"), "body{margin:0;color:#222}");
  writeFileSync(
    join(root, "site.tsx"),
    `export default {
  origin: "https://concurrent.example",
  style: "./style.css",
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Concurrent Home</h1></main> },
    { path: "/docs", meta: { title: "Docs" }, body: <main><h1>Concurrent Docs</h1></main> },
  ],
};\n`,
  );

  // Concurrent cold builds in-process
  await Promise.all([publish(root, { json: true }), publish(root, { json: true })]);
  expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("Concurrent Home");
  expect(await Bun.file(join(root, "dist/docs/index.html")).text()).toContain("Concurrent Docs");

  // Concurrent warm builds across two separate CLI processes
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const p1 = Bun.spawn([process.execPath, cli, "build", ".", "--json"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const p2 = Bun.spawn([process.execPath, cli, "build", ".", "--json"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [c1, c2] = await Promise.all([p1.exited, p2.exited]);
  expect(c1, await new Response(p1.stderr).text()).toBe(0);
  expect(c2, await new Response(p2.stderr).text()).toBe(0);
  expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("Concurrent Home");
  expect(await Bun.file(join(root, "dist/docs/index.html")).text()).toContain("Concurrent Docs");
  expect(await Bun.file(join(root, "dist/sitemap.xml")).text()).toContain("https://concurrent.example/docs/");
});

test("a finished build exits with the right code and all of its output, even when the site keeps a timer running", async () => {
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const paths = ["/", ...Array.from({ length: 2999 }, (_, i) => `/a-page-with-a-long-name-${i}/`)];
  const run = async (body: string) => {
    writeFileSync(
      join(root, "site.tsx"),
      `setInterval(() => {}, 1000);
export default { pages: ${JSON.stringify(paths)}.map((path) => ({ path, meta: { title: "T" }, body: ${body} })) };\n`,
    );
    const proc = Bun.spawn([process.execPath, cli, "build", "."], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, output: stdout + stderr };
  };
  const good = await run("<p>ok</p>");
  expect(good.code, good.output.slice(-2000)).toBe(0);
  expect(good.output).toContain("a-page-with-a-long-name-2998/");
  expect(good.output).toContain("Bloodjet built 3000 pages");

  const bad = await run('(() => { throw new Error("broken page"); })()');
  expect(bad.code).toBe(1);
  expect(bad.output).toContain("broken page");
}, 30_000);

test("the first rebuild reuses the bundles of the build before it, and a new file that changes an import still rebuilds", async () => {
  writeFileSync(join(root, "style.css"), "body{color:#333}");
  mkdirSync(join(root, "label"));
  writeFileSync(join(root, "label/index.ts"), 'export const label = "FROM_FOLDER";\n');
  writeFileSync(
    join(root, "Widget.tsx"),
    '"use client";\nimport { label } from "./label";\nexport default function Widget() { return <button>{label}</button>; }\n',
  );
  writeFileSync(
    join(root, "site.tsx"),
    `import Widget from "./Widget";
export default { style: "./style.css", pages: [{ path: "/", meta: { title: "Reuse" }, body: <main><Widget /></main> }] };\n`,
  );
  const cacheDir = join(root, ".bloodjet-cache/build");
  const bundleRecords = () =>
    readdirSync(cacheDir)
      .filter((name) => /^(?:js|css)-/.test(name))
      .map((name) => [name, readFileSync(join(cacheDir, name), "utf8")]);
  const distFiles = () =>
    [...new Bun.Glob("**/*").scanSync({ cwd: join(root, "dist"), dot: true })]
      .sort()
      .map((name) => [name, readFileSync(join(root, "dist", name), "base64")]);

  // A process each, like the real command: Bun remembers resolved imports for as long as a process lives.
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const build = async () => {
    const proc = Bun.spawn([process.execPath, cli, "build", ".", "--json"], {
      cwd: root,
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited, stderr).toBe(0);
  };

  await build();
  const [coldRecords, coldDist] = [bundleRecords(), distFiles()];
  expect(coldRecords).not.toHaveLength(0);
  await build();
  expect(bundleRecords()).toEqual(coldRecords);
  expect(distFiles()).toEqual(coldDist);

  writeFileSync(join(root, "label.ts"), 'export const label = "FROM_FILE";\n');
  await build();
  expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("FROM_FILE");
  const scripts = distFiles().filter(([name]) => name!.endsWith(".js"));
  expect(scripts.some(([, body]) => Buffer.from(body!, "base64").includes("FROM_FILE"))).toBe(true);
});

test("an unchanged Tailwind project is not scanned for words again, and each stylesheet's own files still count", async () => {
  const write = (name: string, text: string) => Bun.write(join(root, name), text);
  linkDirSync(resolve(nm, "tailwindcss"), join(root, "node_modules/tailwindcss"));
  await write("style.css", '@import "./one.css";\n@import "./two.css";\n');
  await write("one.css", '@import "tailwindcss" source(none);\n@source "./one";\n');
  await write("two.css", '@import "tailwindcss" source(none);\n@source "./two";\n');
  await write("one/words.html", "p-[11px]");
  await write("two/words.html", "p-[22px]");
  await write(
    "site.tsx",
    'export default { style: "./style.css", inlineStyles: false, pages: [{ path: "/", meta: { title: "Words" }, body: <main>x</main> }] };\n',
  );
  const build = async () => {
    await publish(root, { json: true });
    const sheets = [...new Bun.Glob("**/*.css").scanSync({ cwd: join(root, "dist") })].sort();
    const css = (await Promise.all(sheets.map((name) => Bun.file(join(root, "dist", name)).text()))).join("\n");
    return ["11px", "22px", "33px", "44px"].filter((size) => css.includes(size)).join();
  };
  const words = join(root, ".bloodjet-cache/build/tw-tokens.json");

  expect(await build()).toBe("11px,22px");
  expect(existsSync(words)).toBe(true);

  // With the saved words gone, a build that reads the files for words would write them again.
  rmSync(words);
  expect(await build()).toBe("11px,22px");
  expect(existsSync(words)).toBe(false);

  await write("one/words.html", "p-[33px]");
  expect(await build()).toBe("22px,33px");
  await write("two/words.html", "p-[44px]");
  expect(await build()).toBe("33px,44px");

  // The same words in a rewritten file need one more read, not one in every build after it.
  await write("two/words.html", " p-[44px] ");
  expect(await build()).toBe("33px,44px");
  rmSync(words);
  expect(await build()).toBe("33px,44px");
  expect(existsSync(words)).toBe(false);
});

test("@source with a plain folder finds the classes in it", async () => {
  linkDirSync(resolve(nm, "tailwindcss"), join(root, "node_modules/tailwindcss"));
  await Bun.write(join(root, "style.css"), '@import "tailwindcss" source(none);\n@source "./shared/ui";\n');
  await Bun.write(join(root, "shared/ui/deep/words.html"), "p-[11px]");
  await Bun.write(join(root, "shared/other/words.html"), "p-[22px]");
  await Bun.write(
    join(root, "site.tsx"),
    'export default { style: "./style.css", pages: [{ path: "/", meta: { title: "Folder" }, body: <main>x</main> }] };\n',
  );
  await publish(root, { json: true });
  const html = await Bun.file(join(root, "dist/index.html")).text();
  const sheets = [...new Bun.Glob("**/*.css").scanSync({ cwd: join(root, "dist") })];
  const css = html + (await Promise.all(sheets.map((name) => Bun.file(join(root, "dist", name)).text()))).join("");
  expect(["11px", "22px"].filter((size) => css.includes(size))).toEqual(["11px"]);
});

test("corrupted or same-length-tampered disk cache files recover cleanly without breaking the build", async () => {
  writeFileSync(join(root, "style.css"), "body{color:#333}");
  writeFileSync(
    join(root, "Widget.tsx"),
    '"use client";\nexport default function Widget() { return <button id="w">CLEAN_WIDGET_TOKEN</button>; }\n',
  );
  writeFileSync(
    join(root, "site.tsx"),
    `import Widget from "./Widget";
export default {
  style: "./style.css",
  pages: [{ path: "/", meta: { title: "Pure" }, body: <main><p>recovered-ok</p><Widget /></main> }],
};\n`,
  );
  await publish(root, { json: true });

  // 1. Corrupt JSON records & same-length-corrupt every cached blob in .bloodjet-cache/build/blobs/
  writeFileSync(join(root, ".bloodjet-cache/build/md-cache.json"), "{corrupt json");
  const blobsDir = join(root, ".bloodjet-cache/build/blobs");
  for (const name of readdirSync(blobsDir)) {
    const p = join(blobsDir, name);
    const bytes = readFileSync(p);
    writeFileSync(p, Buffer.alloc(bytes.length, 0x58));
  }
  await publish(root, { json: true });
  const html = await Bun.file(join(root, "dist/index.html")).text();
  expect(html).toContain("recovered-ok");
  expect(html).toContain("CLEAN_WIDGET_TOKEN");
  const jsFiles = readdirSync(join(root, "dist/_bloodjet")).filter((f) => f.endsWith(".js"));
  expect(jsFiles.length).toBeGreaterThan(0);
  const allJs = jsFiles.map((f) => readFileSync(join(root, "dist/_bloodjet", f), "utf8")).join("\n");
  expect(allJs).toContain("CLEAN_WIDGET_TOKEN");
});

test("security checks (server-only, secret-leak, CSS asset rules) still enforce when disk cache is warm", async () => {
  const outsideDir = mkdtempSync(join(tmpdir(), "bj-cache-css-out-"));
  writeFileSync(join(outsideDir, "leak.css"), 'body{--x:"OUTSIDE"}');
  try {
    writeFileSync(join(root, "style.css"), "body{color:#111}");
    writeFileSync(
      join(root, "Widget.tsx"),
      '"use client";\nexport default function Widget() { return <button>SUPER_SECRET_VALUE_999</button>; }\n',
    );
    writeFileSync(
      join(root, "site.tsx"),
      `import Widget from "./Widget";
export default {
  style: "./style.css",
  pages: [{ path: "/", meta: { title: "Sec" }, body: <main><Widget /></main> }],
};\n`,
    );
    await publish(root, { json: true });

    // a) Secret-leak guard catches a secret now declared via defineEnv even when the JS bundle hits disk cache
    writeFileSync(
      join(root, "site.tsx"),
      `import { defineEnv, e } from "bloodjet/env";
import Widget from "./Widget";
const env = defineEnv({
  server: { API_TOKEN: e.secret() },
  source: { API_TOKEN: "SUPER_SECRET_VALUE_999" },
});
export default {
  env,
  style: "./style.css",
  pages: [{ path: "/", meta: { title: "Sec" }, body: <main><Widget /></main> }],
};\n`,
    );
    await expect(publish(root, { json: true })).rejects.toThrow(/secret/i);

    // Restore clean island/site without the tainted secret string and warm cache again
    writeFileSync(
      join(root, "Widget.tsx"),
      '"use client";\nexport default function Widget() { return <button>clean-widget</button>; }\n',
    );
    writeFileSync(
      join(root, "site.tsx"),
      `import Widget from "./Widget";
export default {
  style: "./style.css",
  pages: [{ path: "/", meta: { title: "Sec" }, body: <main><Widget /></main> }],
};\n`,
    );
    await publish(root, { json: true });

    // b) Adding server-only import to cached island fails closed
    writeFileSync(
      join(root, "Widget.tsx"),
      '"use client";\nimport "bloodjet/server-only";\nexport default function Widget() { return <button>bad</button>; }\n',
    );
    await expect(publish(root, { json: true })).rejects.toThrow(/server-only/i);

    // Restore valid island and test CSS @import outside root fails closed
    writeFileSync(
      join(root, "Widget.tsx"),
      '"use client";\nexport default function Widget() { return <button>ok</button>; }\n',
    );
    await publish(root, { json: true });
    writeFileSync(join(root, "style.css"), `@import ${JSON.stringify(join(outsideDir, "leak.css"))};\n`);
    await expect(publish(root, { json: true })).rejects.toThrow(/Disallowed CSS asset/);
  } finally {
    rmSafe(outsideDir);
  }
});

test("changed PUBLIC_ env value and changed basePath, assetPrefix, and csp invalidate cached bundles", async () => {
  writeFileSync(
    join(root, "EnvWidget.tsx"),
    '"use client";\nexport default function EnvWidget() { return <div id="e">{process.env.PUBLIC_TAG}</div>; }\n',
  );
  const writeSite = (opts: { tag: string; basePath?: string; assetPrefix?: string; csp?: boolean }) => {
    writeFileSync(
      join(root, "site.tsx"),
      `import { defineEnv, e } from "bloodjet/env";
import EnvWidget from "./EnvWidget";
const env = defineEnv({ public: { PUBLIC_TAG: e.string() }, source: { PUBLIC_TAG: ${JSON.stringify(opts.tag)} } });
export default {
  env,
  ${opts.basePath ? `basePath: ${JSON.stringify(opts.basePath)},` : ""}
  ${opts.assetPrefix ? `assetPrefix: ${JSON.stringify(opts.assetPrefix)},` : ""}
  ${opts.csp ? "csp: true," : ""}
  navigation: true,
  style: "./style.css",
  pages: [{ path: "/", meta: { title: "Cfg" }, body: <main><EnvWidget /></main> }],
};\n`,
    );
  };
  writeFileSync(join(root, "style.css"), "body{color:#123}");

  writeSite({ tag: "TAG_ALPHA" });
  await publish(root, { json: true });
  const js1 = readdirSync(join(root, "dist/_bloodjet"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => readFileSync(join(root, "dist/_bloodjet", f), "utf8"))
    .join("\n");
  expect(js1).toContain("TAG_ALPHA");

  // 1. Changed PUBLIC_ env value produces new bundle
  writeSite({ tag: "TAG_BETA" });
  await publish(root, { json: true });
  const js2 = readdirSync(join(root, "dist/_bloodjet"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => readFileSync(join(root, "dist/_bloodjet", f), "utf8"))
    .join("\n");
  expect(js2).toContain("TAG_BETA");
  expect(js2).not.toContain("TAG_ALPHA");

  // 2. Changed basePath updates nav/script paths
  writeSite({ tag: "TAG_BETA", basePath: "/portal" });
  await publish(root, { json: true });
  expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("/portal/_bloodjet/");

  // 3. Changed assetPrefix updates emitted asset prefix
  writeSite({ tag: "TAG_BETA", assetPrefix: "/_static/" });
  await publish(root, { json: true });
  expect(await Bun.file(join(root, "dist/index.html")).text()).toContain("/_static/");

  // 4. Enabling Site.csp keeps external CSS asset on disk and records cspHashes in manifest
  writeSite({ tag: "TAG_BETA", csp: true });
  await publish(root, { json: true });
  const cspManifest = JSON.parse(await Bun.file(join(root, "dist/.bloodjet")).text()) as {
    cspHashes?: Record<string, unknown>;
  };
  expect(cspManifest.cspHashes?.["/index.html"]).toBeDefined();
  expect(readdirSync(join(root, "dist/_bloodjet")).some((f) => f.endsWith(".css"))).toBe(true);
});

test("resolution-changing new files (sibling counter.ts, new tsconfig path, package.json exports) invalidate cache", async () => {
  // 1. Sibling counter.ts added beside counter/index.ts
  mkdirSync(join(root, "counter"), { recursive: true });
  writeFileSync(join(root, "counter/index.ts"), 'export const LABEL = "FROM_DIR_INDEX";\n');
  mkdirSync(join(root, "node_modules/exp-pkg"), { recursive: true });
  writeFileSync(join(root, "node_modules/exp-pkg/a.js"), 'export const EXP = "EXPORT_A";\n');
  writeFileSync(join(root, "node_modules/exp-pkg/b.js"), 'export const EXP = "EXPORT_B";\n');
  writeFileSync(
    join(root, "node_modules/exp-pkg/package.json"),
    JSON.stringify({ name: "exp-pkg", type: "module", exports: { ".": "./a.js" } }),
  );
  mkdirSync(join(root, "aliases"), { recursive: true });
  writeFileSync(join(root, "aliases/v1.ts"), 'export const ALIAS = "ALIAS_V1";\n');
  writeFileSync(join(root, "aliases/v2.ts"), 'export const ALIAS = "ALIAS_V2";\n');
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        jsxImportSource: "preact",
        paths: { "@alias": ["./aliases/v1.ts"] },
      },
    }),
  );
  writeFileSync(
    join(root, "ResWidget.tsx"),
    `"use client";
import { LABEL } from "./counter";
import { EXP } from "exp-pkg";
import { ALIAS } from "@alias";
export default function ResWidget() { return <div>{LABEL}|{EXP}|{ALIAS}</div>; }
`,
  );
  writeFileSync(
    join(root, "site.tsx"),
    'import ResWidget from "./ResWidget";\nexport default { pages: [{ path: "/", meta: { title: "Res" }, body: <ResWidget /> }] };\n',
  );

  const readBundleJs = () =>
    readdirSync(join(root, "dist/_bloodjet"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => readFileSync(join(root, "dist/_bloodjet", f), "utf8"))
      .join("\n");

  await publish(root, { json: true });
  expect(readBundleJs()).toContain("FROM_DIR_INDEX");
  expect(readBundleJs()).toContain("EXPORT_A");
  expect(readBundleJs()).toContain("ALIAS_V1");

  // Add new sibling counter.ts beside counter/index.ts -> Bun resolves counter.ts first!
  writeFileSync(join(root, "counter.ts"), 'export const LABEL = "FROM_SIBLING_FILE";\n');
  await publish(root, { json: true });
  expect(readBundleJs()).toContain("FROM_SIBLING_FILE");

  // Change tsconfig.json paths alias
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        jsxImportSource: "preact",
        paths: { "@alias": ["./aliases/v2.ts"] },
      },
    }),
  );
  await publish(root, { json: true });
  expect(readBundleJs()).toContain("ALIAS_V2");

  // Change package.json exports target in node_modules (run in a fresh CLI build process against the warm disk cache)
  writeFileSync(
    join(root, "node_modules/exp-pkg/package.json"),
    JSON.stringify({ name: "exp-pkg", type: "module", exports: { ".": "./b.js" } }),
  );
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const proc = Bun.spawnSync([process.execPath, cli, "build", ".", "--json"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  expect(readBundleJs()).toContain("EXPORT_B");
});

test("frameworkStamp hashes all framework source files when running from checkout", () => {
  const stamp = frameworkStamp();
  expect(stamp.length).toBeGreaterThan(4);
  const srcRoot = resolve(import.meta.dir, "../src");
  const allSrc = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: srcRoot, onlyFiles: true })];
  expect(allSrc.length).toBeGreaterThan(80);
});

test("adding middleware between two builds removes protected text from every page-listing output", async () => {
  const pagesBlock = `
  origin: "https://secure.example",
  navigation: true,
  llms: { full: true },
  feeds: {
    rss: { title: "RSS", description: "Feed" },
    atom: { title: "Atom", description: "Feed" },
    json: { title: "JSON", description: "Feed" },
  },
  visitor: null,
  pages: [
    { path: "/", meta: { title: "Public Home", description: "Public" }, feed: { title: "Pub", date: "2026-12-28" }, body: <main><h1>Public</h1></main> },
    { path: "/admin/", meta: { title: "Admin Secret", description: "Top secret" }, feed: { title: "AdminFeed", date: "2026-12-28" }, body: <main><h1>SECRET_ADMIN_PAYLOAD_42</h1></main> },
  ],`;

  writeFileSync(join(root, "site.tsx"), `export default {${pagesBlock}\n};\n`);
  await publish(root, { json: true });
  expect(await Bun.file(join(root, "dist/sitemap.xml")).text()).toContain("/admin/");
  expect(await Bun.file(join(root, "dist/llms-full.txt")).text()).toContain("SECRET_ADMIN_PAYLOAD_42");
  expect(await Bun.file(join(root, "dist/rss.xml")).text()).toContain("AdminFeed");

  // Second build adds scoped middleware protecting /admin -> ZERO protected text in ANY listing output
  writeFileSync(
    join(root, "site.tsx"),
    `export default {
  middleware: { match: "/admin", handle: async (_req: Request, _ctx: any, next: any) => next() },${pagesBlock}
};\n`,
  );
  await publish(root, { json: true });
  for (const rel of [
    "dist/sitemap.xml",
    "dist/llms.txt",
    "dist/llms-full.txt",
    "dist/rss.xml",
    "dist/atom.xml",
    "dist/feed.json",
  ]) {
    const f = Bun.file(join(root, rel));
    if (await f.exists()) {
      const txt = await f.text();
      expect(txt, `${rel} must not contain /admin/`).not.toContain("/admin/");
      expect(txt, `${rel} must not contain SECRET_ADMIN_PAYLOAD_42`).not.toContain("SECRET_ADMIN_PAYLOAD_42");
      expect(txt, `${rel} must not contain AdminFeed`).not.toContain("AdminFeed");
    }
  }
  const mf = JSON.parse(await Bun.file(join(root, "dist/.bloodjet")).text()) as { navUrl?: string };
  if (mf.navUrl) {
    const navJs = await Bun.file(join(root, "dist", mf.navUrl.slice(1))).text();
    expect(navJs).not.toContain("/admin/");
  }
});

test("a site built again after Bloodjet was upgraded gets the Markdown of the new version", async () => {
  const framework = join(root, "node_modules/bloodjet");
  rmSync(framework);
  for (const part of ["src", "package.json"])
    cpSync(resolve(import.meta.dir, "..", part), join(framework, part), { recursive: true });
  mkdirSync(join(root, "routes"));
  writeFileSync(
    join(root, "routes/page.tsx"),
    'export const meta = { title: "Home" };\nexport default () => <main><h1>Home</h1><ul><li>One</li></ul></main>;\n',
  );
  const build = async () => {
    const run = Bun.spawnSync([process.execPath, join(framework, "src/cli.ts"), "build", root]);
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    return Bun.file(join(root, "dist/index.md")).text();
  };
  expect(await build()).toContain("- One");

  const converter = join(framework, "src/seo/markdown.ts");
  writeFileSync(converter, readFileSync(converter, "utf8").replaceAll('"- "', '"+ "'));
  expect(await build()).toContain("+ One");
});

const COUNTER = `"use client";
import { useState } from "preact/hooks";
export const Counter = () => {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
};
`;
const cacheFolder = () => join(root, ".bloodjet-cache/build");
const cachedFiles = () => [...new Bun.Glob("**/*").scanSync({ cwd: cacheFolder() })].sort();
const setUnusedDays = (path: string, days: number) => {
  const date = new Date(Date.now() - days * 24 * 3600_000);
  utimesSync(path, date, date);
};

test("a build removes what no build used for a month, and keeps what is used", async () => {
  writeFileSync(join(root, "counter.tsx"), COUNTER);
  const write = (color: string) => {
    writeFileSync(join(root, "style.css"), `body{color:${color}}`);
    writeFileSync(
      join(root, "site.tsx"),
      `import { Counter } from "./counter";
const page = (path) => ({ path, meta: { title: "Home" }, body: <main>${color}<Counter /></main> });
export default { navigation: true, style: "./style.css", pages: [page("/"), page("/about/")] };\n`,
    );
  };
  write("#111111");
  await publish(root, { json: true });
  const first = cachedFiles();
  const markdownOf = () => readFileSync(join(cacheFolder(), "md-cache.json"), "utf8");
  expect(markdownOf()).toContain("#111111");

  for (const name of first) setUnusedDays(join(cacheFolder(), name), 40);
  write("#222222");
  await publish(root, { json: true });
  const second = cachedFiles();
  const isCss = (name: string) => name.endsWith(".css");
  expect(first.filter(isCss)).toHaveLength(1);
  expect(second.filter(isCss)).toHaveLength(1);
  expect(second.filter(isCss)).not.toEqual(first.filter(isCss));
  // The code of the island is the same, so its files were used again.
  const scripts = first.filter((name) => name.endsWith(".js"));
  expect(scripts.length).toBeGreaterThan(0);
  expect(second.filter((name) => name.endsWith(".js"))).toEqual(scripts);
  expect(markdownOf()).toContain("#222222");
  expect(markdownOf()).not.toContain("#111111");
});

test("a cache over its size loses the longest unused files first, and nothing used today", async () => {
  const folder = join(root, "cache");
  const unusedDays = { "today.js": 0, "yesterday.js": 2, "last-week.js": 7 };
  for (const [name, days] of Object.entries(unusedDays)) {
    await Bun.write(join(folder, name), "x".repeat(100));
    setUnusedDays(join(folder, name), days);
  }
  await removeUnusedFiles([folder], 250);
  expect(readdirSync(folder).sort()).toEqual(["today.js", "yesterday.js"]);
  await removeUnusedFiles([folder], 50);
  expect(readdirSync(folder)).toEqual(["today.js"]);
});

test("a build that already read its cached files doesn't need them when another build removes them", async () => {
  writeFileSync(join(root, "style.css"), "body{color:#333}");
  writeFileSync(join(root, "counter.tsx"), COUNTER);
  // A page's Markdown is made after the bundles are read and before dist/ is written.
  writeFileSync(
    join(root, "site.tsx"),
    `import { rmSync } from "node:fs";
import { Counter } from "./counter";
const markdown = () => {
  if (process.env.REMOVE_CACHE) rmSync(process.env.REMOVE_CACHE, { recursive: true, force: true });
  return "Home";
};
const page = (path) => ({ path, meta: { title: "Home" }, markdown, body: <main><Counter /></main> });
export default { navigation: true, style: "./style.css", pages: [page("/"), page("/about/")] };\n`,
  );
  const readDist = () => {
    const names = [...new Bun.Glob("**/*").scanSync({ cwd: join(root, "dist"), dot: true })].sort();
    return names.map((name) => [name, readFileSync(join(root, "dist", name), "utf8")]);
  };
  await publish(root, { json: true });
  const expected = readDist();
  process.env.REMOVE_CACHE = join(cacheFolder(), "blobs");
  try {
    await publish(root, { json: true });
    expect(existsSync(process.env.REMOVE_CACHE)).toBe(false);
  } finally {
    delete process.env.REMOVE_CACHE;
  }
  expect(readDist()).toEqual(expected);
});

test("a site of files only has no key in its build, which it may publish as a whole", async () => {
  writeFileSync(
    join(root, "site.tsx"),
    `export default { navigation: true, pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }] };`,
  );
  await publish(root);
  expect(JSON.parse(readFileSync(join(root, "dist/.bloodjet"), "utf8"))).not.toHaveProperty("buildKey");
});

test("a site that hasn't changed builds to the same files again, also when a page has a form", async () => {
  const site = (title: string) => `export default {
    visitor: null, pages: [
      { path: "/", meta: { title: "${title}" }, body: <h1>Home</h1> },
      { path: "/send/", meta: { title: "Send" }, action: () => ({ ok: true }), render: () => <p>Send</p> },
    ],
  };`;
  const build = async (title: string) => {
    writeFileSync(join(root, "site.tsx"), site(title));
    await publish(root);
    const names = [...new Bun.Glob("**/*").scanSync({ cwd: join(root, "dist"), dot: true })].sort();
    return Object.fromEntries(names.map((name) => [name, readFileSync(join(root, "dist", name), "utf8")]));
  };
  const buildKey = (files: Record<string, string>) => JSON.parse(files[".bloodjet"]!).buildKey as string;

  const first = await build("One");
  expect(buildKey(first).length).toBeGreaterThan(20);
  expect(await build("One")).toEqual(first);

  try {
    setSystemTime(new Date(Date.now() + 15 * 86_400_000));
    expect(buildKey(await build("One"))).not.toBe(buildKey(first));
  } finally {
    setSystemTime();
  }
});

test("a fresh checkout of a large site uses what an earlier build cached", async () => {
  const names = Array.from({ length: 300 }, (_, i) => `words/${i}.css`);
  const checkOut = () => {
    rmSync(join(root, "words"), { recursive: true, force: true });
    mkdirSync(join(root, "words"));
    names.forEach((name, i) => writeFileSync(join(root, name), `.word-${i}{color:rgb(0 0 ${i % 255})}`));
    for (const name of names) setUnusedDays(join(root, name), Math.random());
  };
  writeFileSync(join(root, "style.css"), names.map((name) => `@import "./${name}";`).join("\n"));
  writeFileSync(
    join(root, "site.tsx"),
    `export default { style: "./style.css", pages: [{ path: "/", body: "Words" }] };\n`,
  );
  checkOut();
  await publish(root, { json: true });
  const record = join(cacheFolder(), cachedFiles().find((name) => /^css-.*\.json$/.test(name))!);
  // Only a build that can't use the record writes it again.
  const marked = { ...JSON.parse(readFileSync(record, "utf8")), mark: true };
  writeFileSync(record, JSON.stringify(marked));

  checkOut();
  await publish(root, { json: true });
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual(marked);

  writeFileSync(join(root, names[7]!), ".word-7{color:red}");
  await publish(root, { json: true });
  expect(JSON.parse(readFileSync(record, "utf8")).mark).toBeUndefined();
});
