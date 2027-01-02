import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { rename, rm, stat, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createTempTracker,
  mulberry32,
  pick,
  shorterLists,
  smallestCase,
  testSeeds,
  validPngBytes,
  writeProject,
  type ProjectFiles,
} from "./security/helpers";
import { scanFiles } from "./_platform";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const EDITS_PER_SEED = Number(Bun.env.BLOODJET_EDITS ?? 10);
const { mkTmp, cleanup } = createTempTracker();

type State = { files: ProjectFiles; target: string | null };

/** Words like T100 and colours are the parts an edit may change, so a change never alters a file's size. */
const PROJECT: ProjectFiles = {
  "config.json": JSON.stringify({ origin: "https://own.example", csp: false }),
  ".env": "PUBLIC_LABEL=T100\nSITE_NAME=T101\n",
  "site.tsx": `import { defineEnv, e } from "bloodjet/env";
    import config from "./config.json";
    import Counter from "./src/Counter";
    import Plain from "./src/Plain";
    import hero from "./hero.png";
    const env = defineEnv({ public: { PUBLIC_LABEL: e.string() }, server: { SITE_NAME: e.string() } });
    const { guarded, ...options } = config;
    const guard = { match: "/members", handle: () => new Response("Members only", { status: 401 }) };
    export default {
      ...options,
      ...(guarded && { middleware: guard }),
      env,
      style: "./style.css",
      visitor: null, pages: [
        { path: "/", meta: { title: "Home T102" }, body: <main class="card text-brand">{env.SITE_NAME}<Counter /><img src={hero} alt="" /></main> },
        { path: "/members/", meta: { title: "Members" }, body: <main class="p-4">T103<Plain /></main> },
        { path: "/live/", meta: { title: "Live" }, render: () => <main>T104<Counter /></main> },
      ],
    };`,
  "style.css": `@import "./theme.css";\nbody { background: url("./bg.png"); color: #101010; }\n`,
  "theme.css": ":root { --brand: #202020; }\n",
  "src/Counter.tsx": `"use client";
    import { useState } from "preact/hooks";
    import { label } from "./label";
    import "./counter.css";
    export const hydrate = "load";
    export default function Counter() {
      const [count, setCount] = useState(0);
      return <button class="counter m-2" onClick={() => setCount(count + 1)}>{label} T105 {count}</button>;
    }`,
  "src/Plain.tsx": `"use client";
    import { useState } from "preact/hooks";
    export const hydrate = "visible";
    export default function Plain() {
      const [isOpen, setIsOpen] = useState(false);
      return <button onClick={() => setIsOpen(!isOpen)}>T106 {String(isOpen)}</button>;
    }`,
  "src/label.js": `export const label = "T107";`,
  "src/counter.css": `@import "./counter-part.css";\n.counter { color: #303030; }\n`,
  "src/counter-part.css": ".counter { border-color: #404040; }\n",
  "bg.png": validPngBytes(1),
  "hero.png": validPngBytes(2),
  "public/hello.txt": "T108",
  "routes/docs/page.md": "---\ntitle: Docs T109\n---\n# Docs\n\nT110 [home](/)",
};

/** Files an edit may add, remove or move. Some of them clash on purpose: then both builds must refuse. */
const OPTIONAL_FILES: ProjectFiles = {
  "public/hello.txt": "T200",
  "public/nested/deep.json": `{"a":"T201"}`,
  "public/.well-known/security.txt": "Contact: mailto:T202@own.example",
  "public/icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"><title>T203</title></svg>`,
  "public/robots.txt": "User-agent: *\n# T204",
  "public/docs/index.html": "T205",
  "public/favicon.ico": validPngBytes(3),
  "routes/docs/page.md": "---\ntitle: Docs T206\n---\n# Docs",
  "routes/docs/page.tsx": `export const meta = { title: "Docs" }; export default () => <main class="p-8">T207</main>;`,
  "routes/news/[id]/page.tsx": `export const meta = { title: "News" }; export const render = ({ params }) => <main>T208 {params.id}</main>;`,
  "routes/note/page.md": "---\ntitle: Note\n---\nT209 ![](./note.png)",
  "routes/note/note.png": validPngBytes(4),
  "api/ping.ts": `export const GET = () => new Response("T210");`,
  // Found before label.js, although no import changes.
  "src/label.ts": `export const label = "T211" as string;`,
  "src/label.tsx": `export const label = "T212" as string;`,
};

const TAILWIND_FILES: ProjectFiles = {
  "style.css": `@import "tailwindcss";\n@config "./tailwind.config.ts";\n@plugin "./plugin.ts";\n@import "./theme.css";\nbody { background: url("./bg.png"); }\n`,
  "src/counter.css": `@reference "../style.css";\n@import "./counter-part.css";\n.counter { @apply p-2; color: #303030; }\n`,
  "tailwind.config.ts": `import { brand } from "./src/brand"; export default { theme: { extend: { colors: { brand } } } };`,
  "src/brand.ts": `export const brand = "#505050";`,
  "plugin.ts": `import plugin from "tailwindcss/plugin"; import { ring } from "./src/ring";
    export default plugin(({ addUtilities }) => addUtilities({ ".card": { outlineColor: ring } }));`,
  "src/ring.ts": `export const ring = "#606060";`,
};

const CONFIG_CHANGES: [string, unknown][] = [
  ["basePath", "/app"],
  ["trailingSlash", false],
  ["csp", true],
  ["navigation", true],
  ["guarded", true],
  ["inlineStyles", false],
  ["markdown", false],
  ["origin", "https://other.example"],
];
const TARGETS = [null, null, "docker", "vercel"];
const UTILITIES = ["p-4", "p-8", "m-2", "underline", "text-brand", "card", "font-bold"];

const without = <T>(record: Record<string, T>, name: string): Record<string, T> => {
  const { [name]: _, ...rest } = record;
  return rest;
};

type Edit = (state: State, rand: () => number, earlier: State[]) => State;
const editFiles =
  (change: (files: ProjectFiles, rand: () => number) => ProjectFiles): Edit =>
  (state, rand) => ({ ...state, files: change(state.files, rand) });

const optionalIn = (files: ProjectFiles) => Object.keys(files).filter((name) => name in OPTIONAL_FILES);
const freeNames = (files: ProjectFiles) => Object.keys(OPTIONAL_FILES).filter((name) => !(name in files));

const EDITS: Record<string, Edit> = {
  "change a word or colour": editFiles((files, rand) => {
    const changeable = /\bT\d{3}\b|#[0-9a-f]{6}\b/g;
    const names = Object.keys(files).filter((name) => String(files[name]).search(changeable) >= 0);
    const name = pick(rand, names);
    const text = String(files[name]);
    const found = pick(rand, [...text.matchAll(changeable)]);
    const digits = String(Math.floor(rand() * 1e6)).padStart(6, "0");
    const replacement = found[0].startsWith("T") ? `T${digits.slice(3)}` : `#${digits}`;
    return { ...files, [name]: text.slice(0, found.index) + replacement + text.slice(found.index + found[0].length) };
  }),
  "change a class": editFiles((files, rand) => {
    const used = UTILITIES.filter((utility) => String(files["site.tsx"]).includes(utility));
    const site = String(files["site.tsx"]).replace(pick(rand, used), pick(rand, UTILITIES));
    return { ...files, "site.tsx": site };
  }),
  "change an image": editFiles((files, rand) => ({
    ...files,
    [pick(rand, ["bg.png", "hero.png"])]: validPngBytes(10 + Math.floor(rand() * 200)),
  })),
  "add a file": editFiles((files, rand) => {
    const name = pick(rand, freeNames(files));
    return name ? { ...files, [name]: OPTIONAL_FILES[name]! } : files;
  }),
  "delete a file": editFiles((files, rand) => {
    const names = optionalIn(files);
    return names.length ? without(files, pick(rand, names)) : files;
  }),
  "rename a file": editFiles((files, rand) => {
    const names = optionalIn(files).filter((name) => name.startsWith("public/"));
    const free = freeNames(files).filter((name) => name.startsWith("public/"));
    if (!names.length || !free.length) return files;
    const from = pick(rand, names);
    return { ...without(files, from), [pick(rand, free)]: files[from]! };
  }),
  "move a stylesheet": editFiles((files) => {
    const [from, to] = "theme.css" in files ? ["theme.css", "look.css"] : ["look.css", "theme.css"];
    const style = String(files["style.css"]).replace(from, to);
    return { ...without(files, from), [to]: files[from]!, "style.css": style };
  }),
  "swap two images": editFiles((files) => ({ ...files, "bg.png": files["hero.png"]!, "hero.png": files["bg.png"]! })),
  "break a file": editFiles((files, rand) => {
    const name = pick(rand, ["site.tsx", "src/label.js", "src/counter.css", "config.json"]);
    return { ...files, [name]: `${files[name]} }}} @import "./missing.css` };
  }),
  "change an option": editFiles((files, rand) => {
    const config = JSON.parse(String(files["config.json"])) as Record<string, unknown>;
    const [name, value] = pick(rand, CONFIG_CHANGES);
    const changed = config[name] === value ? without(config, name) : { ...config, [name]: value };
    return { ...files, "config.json": JSON.stringify({ csp: false, ...changed }) };
  }),
  "change the target": (state, rand) => ({ ...state, target: pick(rand, TARGETS) }),
  "go back": (_state, rand, earlier) => pick(rand, earlier),
};

type PlannedEdit = { name: string; seed: number };

async function build(root: string, target: string | null): Promise<string | null> {
  const child = Bun.spawn([process.execPath, CLI, "build", ".", ...(target ? ["--target", target] : [])], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production" },
    stdout: "ignore",
    stderr: "pipe",
  });
  const errors = await Bun.readableStreamToText(child.stderr);
  return (await child.exited) === 0 ? null : errors;
}

/** Writes only what differs. An edit that keeps the old time is what a checkout, a copy or a fast editor leaves behind. */
async function applyChanges(root: string, before: ProjectFiles, after: ProjectFiles, keepTimes: boolean) {
  for (const name of Object.keys(before)) if (!(name in after)) await rm(join(root, name));
  for (const [name, content] of Object.entries(after)) {
    if (before[name] === content) continue;
    const path = join(root, name);
    const old = name in before && keepTimes ? await stat(path) : null;
    await Bun.write(path, content);
    if (old) await utimes(path, old.atime, old.mtime);
  }
}

/** What this build wrote. Another target's folder stays, as building for Docker does not undo a Vercel build. */
function readOutput(root: string, target: string | null): Map<string, string> {
  const targetFiles = { docker: [".bloodjet/docker/**"], vercel: [".vercel/output/**"] }[target ?? ""] ?? [];
  // One pattern at a time: a scan finds nothing for alternatives that contain a slash.
  const paths = ["dist/**", ".bloodjet/*.d.ts", ...targetFiles].flatMap((pattern) => [
    ...scanFiles(pattern, { cwd: root, dot: true }),
  ]);
  // The key of the build is random, so a clean build has another one.
  const withoutKey = (text: string) => text.replace(/"buildKey":"[^"]+"/, "");
  return new Map(paths.sort().map((path) => [path, withoutKey(readFileSync(join(root, path), "latin1"))]));
}

function firstDifferences(warm: Map<string, string>, clean: Map<string, string>): string {
  const lines: string[] = [];
  for (const path of new Set([...clean.keys(), ...warm.keys()])) {
    const [left, right] = [warm.get(path), clean.get(path)];
    if (left === right) continue;
    if (left === undefined || right === undefined) {
      lines.push(`${path} is ${left === undefined ? "missing from" : "left over in"} the warm build`);
      continue;
    }
    let at = 0;
    while (left[at] === right[at]) at++;
    const around = (text: string) => JSON.stringify(text.slice(Math.max(0, at - 60), at + 60));
    lines.push(`${path} at ${at}:\n    warm  ${around(left)}\n    clean ${around(right)}`);
  }
  return lines.slice(0, 6).join("\n  ");
}

/** Replays the edits with a build after each one. Returns what is wrong after the first edit that goes wrong. */
async function replay(
  start: ProjectFiles,
  edits: PlannedEdit[],
): Promise<{ problem: string | null; compared: number }> {
  const root = mkTmp("t2");
  await writeProject(root, start);
  let state: State = { files: start, target: null };
  const earlier = [state];
  let compared = 0;
  const startError = await build(root, null);
  if (startError) throw new Error(startError);
  for (const { name, seed } of edits) {
    const rand = mulberry32(seed);
    const next = EDITS[name]!(state, rand, earlier);
    await applyChanges(root, state.files, next.files, rand() < 0.3);
    const warmError = await build(root, next.target);
    const warm = readOutput(root, next.target);

    // Same path, because file names of bundles depend on it.
    await rename(root, `${root}-warm`);
    await writeProject(root, next.files);
    const cleanError = await build(root, next.target);
    const clean = readOutput(root, next.target);
    await rm(root, { recursive: true });
    await rename(`${root}-warm`, root);

    if ((warmError === null) !== (cleanError === null)) {
      return {
        compared,
        problem: `after "${name}" only one build failed:\n  warm: ${warmError}\n  clean: ${cleanError}`,
      };
    }
    if (cleanError !== null) {
      await applyChanges(root, next.files, state.files, false);
      continue;
    }
    if (!clean.size) throw new Error("A clean build left no files to compare");
    compared++;
    const differences = firstDifferences(warm, clean);
    if (differences) return { compared, problem: `after "${name}":\n  ${differences}` };
    state = next;
    earlier.push(state);
  }
  await rm(root, { recursive: true });
  return { compared, problem: null };
}

async function checkSeed(start: ProjectFiles, seed: number): Promise<void> {
  const rand = mulberry32(seed);
  const edits = Array.from({ length: EDITS_PER_SEED }, () => ({
    name: pick(rand, Object.keys(EDITS)),
    seed: Math.floor(rand() * 2 ** 32),
  }));
  const { problem, compared } = await replay(start, edits);
  if (!problem) return void expect(compared).toBeGreaterThan(EDITS_PER_SEED / 3);
  const smallest = await smallestCase(
    edits,
    shorterLists,
    async (fewer) => (await replay(start, fewer)).problem !== null,
  );
  const names = smallest.map(({ name }) => name).join(", ");
  throw new Error(`BLOODJET_SEED=${seed}: ${names}\n  ${(await replay(start, smallest)).problem ?? problem}`);
}

test.concurrent.each(testSeeds())(
  "a warm build leaves the same files as a clean build after every edit, BLOODJET_SEED=%d",
  (seed) => checkSeed(PROJECT, seed),
  240_000,
);

// The build with another option leaves a script in .data/ for open tabs, and Tailwind took its words for classes.
test.concurrent.each(testSeeds([3583678841]))(
  "the same with Tailwind, a config and a plugin, BLOODJET_SEED=%d",
  (seed) => checkSeed({ ...PROJECT, ...TAILWIND_FILES }, seed),
  240_000,
);

afterAll(cleanup);
