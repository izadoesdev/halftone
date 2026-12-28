import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { devSite } from "../src/dev/site";
import { createFileWatch } from "../src/dev/file-watch";
import { linkDirSync, rmSafe } from "./_platform";

const rootModules = resolve(import.meta.dir, "../node_modules");

function makeSite(extraSite = "", extraPages = "") {
  const dir = mkdtempSync(resolve(tmpdir(), "bloodjet-stale-slow-"));
  linkDirSync(rootModules, resolve(dir, "node_modules"));
  mkdirSync(resolve(dir, "content"), { recursive: true });
  writeFileSync(resolve(dir, "content/data.ts"), "export const ver = 36;\nexport const failHidden = false;\n");
  writeFileSync(resolve(dir, "content/other.ts"), "export const tag = 'a';\n");
  writeFileSync(
    resolve(dir, "site.tsx"),
    `import type { Site } from "bloodjet";
import { ver } from "./content/data";
import { tag } from "./content/other";
${extraSite}
export default {
  origin: "https://example.com",
  meta: { openGraph: false },
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home v{ver} {tag}</h1></main> },
    { path: "/p4/", meta: { title: "P4" }, body: <main><h1>Page 4 v{ver} {tag}</h1></main> },
    { path: "/p37/", meta: { title: "P37" }, body: <main><h1>Page 37 v{ver} {tag}</h1></main> },
    { path: "/p39/", meta: { title: "P39" }, body: <main><h1>Page 39 v{ver} {tag}</h1></main> },
    ${extraPages}
  ],
} as Site;
`,
  );
  return dir;
}

test("win32 sweep() + fastHinted() never drops a content-hash-detected edit", async () => {
  const origDesc = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const dir = makeSite();
  try {
    const site = devSite(dir);
    try {
      const s36 = await site.load(new Set(["/"]));
      await s36.ensure?.("/p37/");
      expect(await s36.files.get("/p37/index.html")?.text()).toContain("Page 37 v36");

      // Write v37 (same byte length as v36), sweep() detects it before check() & load()
      writeFileSync(resolve(dir, "content/data.ts"), "export const ver = 37;\nexport const failHidden = false;\n");
      expect(site.sweep()).toBe(true);
      await site.check(new Set(["/"]));
      const s37 = await site.load(new Set(["/p37/"]));
      await s37.ensure?.("/p37/");
      expect(await s37.files.get("/p37/index.html")?.text()).toContain("Page 37 v37");

      // Simultaneous sweep() + fs.watch touch() must still rebuild via fastHinted()
      writeFileSync(resolve(dir, "content/data.ts"), "export const ver = 38;\nexport const failHidden = false;\n");
      expect(site.sweep()).toBe(true);
      site.touch("content/data.ts");
      await site.check(new Set(["/"]));
      const s38 = await site.load(new Set(["/p37/"]));
      await s38.ensure?.("/p37/");
      expect(await s38.files.get("/p37/index.html")?.text()).toContain("Page 37 v38");
    } finally {
      site.close();
    }
  } finally {
    Object.defineProperty(process, "platform", origDesc);
    rmSafe(dir);
  }
});

test("load() drains a queued check() before running its own fresh poll", async () => {
  const dir = makeSite("await Bun.sleep(25);");
  try {
    const site = devSite(dir);
    try {
      await site.load(new Set(["/"]));

      // c1 compiles data.ts=55; when c1 finishes, a queued check() c2 immediately starts on data.ts=56 (fastHinted)
      writeFileSync(resolve(dir, "content/data.ts"), "export const ver = 55;\nexport const failHidden = false;\n");
      site.touch("content/data.ts");
      const c1 = site.check(new Set(["/"]));
      const c2 = c1.then(() => {
        writeFileSync(resolve(dir, "content/data.ts"), "export const ver = 56;\nexport const failHidden = false;\n");
        site.touch("content/data.ts");
        const p = site.check(new Set(["/"]));
        // While c2 compiles (having already read other.ts='a'), other.ts='b' is written with a delayed watcher
        setTimeout(() => {
          writeFileSync(resolve(dir, "content/other.ts"), "export const tag = 'b';\n");
        }, 10);
        return p;
      });

      // load() started while c1 was running must wait past c2 and re-poll to see other.ts='b'
      const snap = await site.load(new Set(["/p39/"]));
      await snap.ensure?.("/p39/");
      expect(await snap.files.get("/p39/index.html")?.text()).toContain("Page 39 v56 b");
      await c2;
    } finally {
      site.close();
    }
  } finally {
    rmSafe(dir);
  }
});

test("snapshot.ensure() returns false when superseded by a concurrent build", async () => {
  const dir = makeSite();
  try {
    const site = devSite(dir);
    try {
      await site.load(new Set(["/"]));
      writeFileSync(resolve(dir, "content/data.ts"), "export const ver = 1;\nexport const failHidden = false;\n");
      site.touch("content/data.ts");
      await site.check(new Set(["/"]));

      const snap = await site.load(new Set(["/p4/", "/"]));
      writeFileSync(resolve(dir, "content/data.ts"), "export const ver = 2;\nexport const failHidden = false;\n");
      site.touch("content/data.ts");
      const c2 = site.check(new Set(["/"]));
      const ensured = await snap.ensure?.("/p4/");
      await c2;
      expect(ensured).toBe(false);
    } finally {
      site.close();
    }
  } finally {
    rmSafe(dir);
  }
});

test("createFileWatch detects same-size same-second overwrites and keeps sweep changes pending", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bloodjet-input-changes-"));
  try {
    const file = resolve(dir, "data.ts");
    const wholeSec = new Date(Math.floor(Date.now() / 1000) * 1000);
    writeFileSync(file, "export const ver = 55;\n");
    utimesSync(file, wholeSec, wholeSec);

    const watch = createFileWatch(dir);
    expect(watch.changes().size).toBeGreaterThan(0);
    expect(watch.changes().size).toBe(0);

    // Overwrite with exact same byte length and same 1-second timestamp
    writeFileSync(file, "export const ver = 56;\n");
    utimesSync(file, wholeSec, wholeSec);
    expect(watch.changes().size).toBeGreaterThan(0);

    // sweep() keeps missed changes pending until the next changes(), even if hint() also fires
    writeFileSync(file, "export const ver = 57;\n");
    utimesSync(file, wholeSec, wholeSec);
    expect(watch.sweep()).toBe(true);
    expect(watch.hasPending).toBe(true);
    watch.hint(file);
    expect(watch.changes().size).toBeGreaterThan(0);
  } finally {
    rmSafe(dir);
  }
});
