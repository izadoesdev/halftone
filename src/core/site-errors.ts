import { existsSync, readFileSync, statSync } from "node:fs";
import { trimEndSlashes } from "./slashes";
import { showOwnFiles } from "./constants";
import type { DevProblem, MarkedCode } from "./dev-error";
import { PKG_ROOT } from "./fw-path";
import { realPath } from "./local-file";
import { basename, relative, resolve, slash } from "./paths";

const isFrameworkFile = (f: string) => {
  const file = slash(f);
  return file.startsWith(`${PKG_ROOT}/src/`) || file.startsWith(`${PKG_ROOT}/dist/`);
};
const ENTRIES = [
  "site.tsx",
  "src/site.tsx",
  "bloodjet.config.ts",
  "index.tsx",
  "app.tsx",
  "src/index.tsx",
  "src/app.tsx",
];

type Hint = { message?: string; fix?: string; file?: string; needles?: (string | RegExp)[] };
type Place = { file: string; line?: number; column?: number; length?: number };
type CallSite = { getFileName(): string | null; getLineNumber(): number | null; getColumnNumber(): number | null };
type StackWriter = (error: Error, frames: CallSite[]) => unknown;

const PKG_HINTS: [RegExp, string][] = [
  [/^next\/link$/, 'Use <a href="..."> or Link from "bloodjet/navigation".'],
  [/^next\/image$/, 'Use <Image> from "bloodjet".'],
  [/^next\/(?:navigation|router)$/, 'Use redirect() from "bloodjet" or "bloodjet/navigation".'],
  [/^next\/headers$/, "Use request.headers and cookies from the page object ({ request, cookies })."],
  [/^next\/font/, 'Use localFont()/googleFont() from "bloodjet/fonts".'],
  [/^next(?:\/|$)/, 'Use Bloodjet built-ins (meta, <Image>, redirect(), "bloodjet/navigation") instead of next/*.'],
  [/^astro:content$/, 'Use defineCollection() from "bloodjet/content".'],
  [/^astro:transitions$/, "View transitions are built in via Site.viewTransitions."],
  [/^astro:/, "Use Bloodjet built-in APIs instead of astro:*."],
  [/^(?:react-router(?:-dom)?|@remix-run\/)/, 'Use Bloodjet routes/, <a href>, redirect(), and "bloodjet/navigation".'],
];
const packageFix = (spec: string) => PKG_HINTS.find(([r]) => r.test(spec))?.[1] ?? `Run "bun add ${spec}".`;

const HINTS: [RegExp, string, (string | RegExp)[]?][] = [
  [
    /named 'Form' not found in module '.*forms\.[jt]s'|export in ".*forms\.[jt]s" for import "Form"/,
    'Write `import { Form } from "bloodjet/navigation";`. What handles the form on the server stays in "bloodjet/forms".',
    [/\bForm\b.*\bfrom\b/],
  ],
  [
    /\b(?:window|document|localStorage|sessionStorage|navigator)\b.*is not defined/i,
    'Move browser-only code into useEffect() in a "use client" file, or add export const hydrate = "only".',
    [/\b(?:window|document|localStorage|sessionStorage|navigator)\b/],
  ],
  [
    /Invalid (?:redirect|rewrite|header) rule/i,
    "Check redirects/rewrites ({ from, to }) and headers ({ match, set }) in site.tsx.",
    ["source", "destination", "redirects", "rewrites", "headers"],
  ],
  [
    /Invalid Site\.middleware/i,
    'Pass a function, { match, handle }, or composeMiddleware(...) from "bloodjet/server" to Site.middleware.',
    ["middleware:"],
  ],
  [
    /Cannot use use\w+ in server/i,
    'Move interactive code into a file with "use client" at the top.',
    [/\buse[A-Z]\w*\s*\(/],
  ],
  [
    /default export|Site\.pages must be an array/i,
    "Export `{ pages: [...] } satisfies Site` as default.",
    [/export\s+default/, /export\s+/],
  ],
  [/Found both site\.tsx/, "Delete site.tsx or src/site.tsx to keep one entry."],
  [/Duplicate route:|match the same addresses/, "Make every route pattern in Site.pages unique."],
  [/^Clashing routes/, "Move or rename one of them, so that each address has one file."],
  [/needs a home page/, 'Add `{ path: "/", body: <h1>Home</h1> }` to Site.pages.', ["pages:"]],
  [/needs render/, "Add render(ctx) (and positive revalidate if set).", ["revalidate", "render"]],
  [/HTTP\(S\) origin|Invalid URL/, 'Set Site.origin to a full origin like "https://example.com".', ["origin:"]],
  [
    /Unable to connect|ConnectionRefused|ECONNREFUSED|fetch failed|FailedToOpenSocket/i,
    "Check the fetch URL/server or catch fetch errors.",
    ["fetch("],
  ],
  [
    /failed at build:/,
    "The page would show this until the next build. To publish it without the data, catch the error where the data is loaded.",
  ],
  [/Build the site first/, 'Run "bloodjet build" before "bloodjet start".'],
  [/Build directory .* does not exist/, 'Run "bloodjet build" first.'],
  [
    /Bloodjet requires Bun 1\.5/,
    'Run "bun upgrade". On a build machine that brings its own Bun, such as Vercel: "bun add -d bun@1.5".',
  ],
];

export function checkBunVersion(ver = Bun.env.BLOODJET_BUN_VERSION ?? Bun.version) {
  const [major = 0, minor = 0] = ver.split(".").map(Number);
  if (major < 1 || (major === 1 && minor < 5)) {
    throw new Error(`Bloodjet requires Bun 1.5.0+ (found ${ver}).`);
  }
}

const isRegularFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** Whether a file is the site's own source, and really in its folder: a link can lead out of it. */
function isProjectSource(file: string, root?: string): boolean {
  if (!root || !/\.(?:[cm]?[jt]sx?|css|mdx?)$/.test(file) || !isRegularFile(file)) return false;
  if (/[\\/]node_modules[\\/]/.test(file) || isFrameworkFile(file)) return false;
  return realPath(file).startsWith(realPath(root) + "/");
}

const errors = Error as unknown as { prepareStackTrace?: StackWriter };
const writeStack = errors.prepareStackTrace!;
const stackFrames = new WeakMap<Error, Place[]>();
let noteFrames: StackWriter | undefined;

/**
 * Keeps the frames Bun hands over when a stack is first read, by anyone. The text of a stack can't be trusted: the message
 * in it, and the name of a function, can hold a line of a request that looks like a frame.
 */
export function noteStackFrames(): void {
  if (noteFrames && errors.prepareStackTrace === noteFrames) return;
  // A package may have set it back to undefined, as it is in Node.
  const write = errors.prepareStackTrace ?? writeStack;
  noteFrames = errors.prepareStackTrace = (error, frames) => {
    stackFrames.set(
      error,
      frames.map((frame) => ({
        file: frame.getFileName() ?? "",
        line: frame.getLineNumber() ?? undefined,
        column: frame.getColumnNumber() ?? undefined,
      })),
    );
    return write(error, frames);
  };
}

/**
 * Has Bun write the stacks before anything else happens to an error. If memory is freed first, Bun writes them without
 * naming the files to `noteStackFrames`, and the error can't show its code.
 */
export function readStacks(error: unknown, seen = new Set<unknown>()): void {
  try {
    if (!(error instanceof Error) || seen.has(error)) return;
    seen.add(error);
    void error.stack;
    readStacks(error.cause, seen);
    if (error instanceof AggregateError) for (const inner of error.errors) readStacks(inner, seen);
  } catch {
    // Code of the site can run when a property is read. The error is reported all the same.
  }
}

/** Where in the site it went wrong, as Bun or its compiler knows it, and then the code that led there. */
function findPlaces(error: unknown, root?: string): Place[] {
  const seen = new Set<unknown>();
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = (cause as Error).cause) {
    seen.add(cause);
    let places: Place[];
    if (cause instanceof BuildMessage) places = cause.position ? [cause.position] : [];
    else if (cause instanceof ResolveMessage) places = [cause.position ?? { file: cause.referrer }];
    else {
      void cause.stack;
      places = stackFrames.get(cause) ?? [];
    }
    const own = places
      .map(({ file, line, column, length }) => ({ file: showOwnFiles(file), line, column, length }))
      .filter(({ file }) => isProjectSource(file, root));
    if (own.length) return own;
  }
  return [];
}

/** The same places as text, such as `src/prices.ts:3`. */
export function findSourcePlaces(error: unknown, root: string): string[] {
  noteStackFrames();
  return findPlaces(error, root).map(({ file, line = 1 }) => `${relative(realPath(root), realPath(file))}:${line}`);
}

/** The site's files a build error names. Never for a request's error, whose message can hold text from the request. */
function findNamedFiles(message: string, hint: Hint, root: string): Place[] {
  if (hint.file && isProjectSource(hint.file, root)) return [{ file: hint.file }];
  const names = message.matchAll(/(?:^|[\s"'(])((?:[A-Za-z]:)?[^\s"':]+\.(?:[cm]?[jt]sx?|css))(?::(\d+))?/g);
  return [...names]
    .map(([, name, line]) => ({ file: resolve(root, name!), line: line ? Number(line) : undefined }))
    .filter(({ file }) => isProjectSource(file, root));
}

function defaultEntryFile(root?: string): string | undefined {
  if (!root) return undefined;
  return ENTRIES.map((name) => resolve(root, name)).find(isRegularFile) ?? resolve(root, "site.tsx");
}

/**
 * Leaves the folder of the project out of a message. On Windows a path in it has "\\", or "\\\\" where it is quoted as in
 * JSON.
 */
function shortenPaths(text: string, root?: string): string {
  if (!root) return text;
  const folders = new Set([root]);
  try {
    folders.add(realPath(root));
  } catch {
    // The folder is gone, and the message may say so.
  }
  const toSource = (folder: string) => folder.split("/").map(RegExp.escape).join("[\\\\/]+");
  return [...folders]
    .sort((a, b) => b.length - a.length)
    .map((folder) => new RegExp(`${toSource(trimEndSlashes(folder))}[\\\\/]+([^\\s"'\`:]*)`, "g"))
    .reduce((shorter, path) => shorter.replace(path, (_, rest: string) => slash(rest).replace(/\/{2,}/g, "/")), text);
}

function findNeedle(lines: string[], needles: (string | RegExp)[]): Omit<Place, "file"> | undefined {
  for (const needle of needles) {
    for (let i = 0; i < lines.length; i++) {
      if (typeof needle === "string") {
        const col = lines[i].indexOf(needle);
        if (col !== -1) return { line: i + 1, column: col + 1, length: needle.length };
      } else {
        const match = needle.exec(lines[i]);
        if (match) return { line: i + 1, column: match.index + 1, length: match[0].length };
      }
    }
  }
}

/** The numbered lines around a place, with a caret line under the marked one. */
function printCode({ code, firstLine, line, column, length }: MarkedCode): string {
  const lines = code.split("\n");
  const digits = String(firstLine + lines.length - 1).length;
  return lines
    .flatMap((source, i) => {
      const isMarked = firstLine + i === line;
      const prefix = `${isMarked ? ">" : " "} ${String(firstLine + i).padStart(digits)} | `;
      if (!isMarked) return [prefix + source];
      const indent = source.slice(0, column - 1).replace(/[^\t]/g, " ");
      return [prefix + source, " ".repeat(prefix.length) + indent + "^".repeat(length)];
    })
    .join("\n");
}

function resolveHint(msg: string, root?: string, kind: "build" | "runtime" = "build"): Hint {
  let match: RegExpExecArray | null;
  if (/\b__H\b/.test(msg)) {
    return {
      message: "Hook called outside a component or island",
      fix: 'Move hooks into a file with "use client" at the top.',
      needles: [/\buse[A-Z]\w*\s*\(/],
    };
  }
  // It looks for files in the folder the message names, which only the build may choose.
  if (kind === "build" && (match = /Could not find site\.tsx or src\/site\.tsx in (.+)/.exec(msg))) {
    const dir = match[1].trim();
    const wrong = ENTRIES.slice(2).find((name) => existsSync(resolve(dir, name)));
    const target = wrong?.startsWith("src/") ? "src/site.tsx" : "site.tsx";
    return {
      message: wrong ? `Found ${wrong} instead of site.tsx in ${dir}` : msg,
      file: resolve(dir, wrong ?? "site.tsx"),
      fix: wrong ? `Rename "${wrong}" to "${target}".` : "Create site.tsx exporting `{ pages: [...] } satisfies Site`.",
    };
  }
  if ((match = /Could not find the entry point "([^"]+)"/.exec(msg))) {
    const base = basename(match[1]);
    return { fix: `Create "${base}" or update "style" in site.tsx.`, needles: [base, "style:"] };
  }
  if ((match = /Cannot find (?:module|package) ['"]([^'"]+)['"] (?:imported )?from ['"]?([^\s'"]+)['"]?/.exec(msg))) {
    const [, spec, from] = match;
    const fix = /^[./]/.test(spec) ? `Add "${spec}" or check path and casing.` : packageFix(spec);
    return { file: from, needles: [spec], fix };
  }
  if ((match = /Could not resolve:\s*["']([^"']+)["']/.exec(msg))) {
    const spec = match[1];
    const fix =
      spec === "react/jsx-runtime"
        ? 'Set "jsxImportSource": "preact" in tsconfig.json.'
        : spec.startsWith(".")
          ? `Create "${spec}" or fix the import path.`
          : packageFix(spec);
    return { needles: [spec], fix };
  }
  if ((match = /Invalid route: (.+)/.exec(msg))) {
    const route = match[1].trim();
    const apiFile = root && route.startsWith("/api/") ? resolve(root, route.slice(1) + ".ts") : undefined;
    const fix = route.startsWith("/api/")
      ? "Use unique segments and [param] names in api/*.ts."
      : /\/:[a-zA-Z_]\w*/.test(route)
        ? `Use [param] instead of :param (e.g. "${route.replace(/\/:([a-zA-Z_]\w*)/g, "/[$1]")}").`
        : route.includes("*")
          ? 'Use [...slug] instead of "*" for catch-all routes.'
          : "Use valid path segments and [param] / [...slug] dynamic segments.";
    return { file: apiFile, needles: [route], fix };
  }
  if ((match = /EADDRINUSE|Is port (\d+) in use/i.exec(msg))) {
    const port = Number(match[1] ?? 4381);
    return { fix: `Stop the process on port ${port} or run "PORT=${port + 1} bun run dev".` };
  }
  for (const [pattern, fix, needles] of HINTS) {
    if (pattern.test(msg)) return { fix, needles };
  }
  return {};
}

/** What to look for in the file a build error names without a line. */
function findInBuild(message: string, hint: Hint, lines: string[]) {
  const route = /(?:^|\s)(\/[^\s"']+)/.exec(message)?.[1];
  const quoted = /'([^']{2,40})'|"([^"]{2,40})"/.exec(message);
  const texts = [route, quoted?.[1] ?? quoted?.[2]].filter((text) => text !== undefined);
  return findNeedle(lines, [...(hint.needles ?? []), ...texts]);
}

function markCode(lines: string[], { line = 1, column = 1, length = 1 }: Omit<Place, "file">): MarkedCode {
  const source = lines[line - 1]!;
  const first = Math.max(0, line - 4);
  const at = Math.max(1, Math.min(source.length + 1, column));
  return {
    code: lines.slice(first, line + 3).join("\n"),
    firstLine: first + 1,
    line,
    column: at,
    length: Math.max(1, Math.min(length, source.length - at + 1)),
  };
}

const readSource = (file: string): string[] => readFileSync(file, "utf8").split("\n");

function describeProblem(item: unknown, root: string | undefined, kind: "build" | "runtime"): DevProblem {
  const inspected = item instanceof Error ? "" : Bun.inspect(item);
  const raw = showOwnFiles(
    item instanceof Error
      ? `${item.name}: ${item.message}`
      : (inspected.split("\n").find((row) => /error:/i.test(row)) ?? inspected.split("\n")[0] ?? String(item)),
  );
  const message = item instanceof Error ? showOwnFiles(item.message) : raw.replace(/^\s*error:\s*/i, "");
  const hint = resolveHint(message, root, kind);
  const display = hint.message ?? raw;
  const heading = (/^\s*(?:\w*Error|error):/i.test(display) ? display : `Error: ${display}`).replace(
    /^(?:Error: )?(?:Build|Resolve)Message: /,
    "Error: ",
  );

  const [known] = findPlaces(item, root);
  const named = !known && kind === "build" && root ? findNamedFiles(message, hint, root) : [];
  const { file = defaultEntryFile(root), ...place } = known ?? named[0] ?? {};
  const lines = file && isProjectSource(file, root) ? readSource(file) : [];
  // Bun reports line -1 when it only knows the file.
  const marked =
    place.line && place.line > 0 ? place : kind === "build" ? findInBuild(message, hint, lines) : undefined;

  const shorten = (text: string) => shortenPaths(text, root);
  const files = [...new Set([file, ...named.map((other) => other.file)])].filter((name) => name !== undefined);
  return {
    title: shorten(heading),
    files: files.map((name) => shorten(slash(name))),
    ...(marked && marked.line! <= lines.length && { source: markCode(lines, marked) }),
    ...(hint.fix && { fix: shorten(hint.fix) }),
  };
}

export function describeDevError(error: unknown, root: string | undefined, kind: "build" | "runtime"): DevProblem[] {
  noteStackFrames();
  const items = error instanceof AggregateError && error.errors.length ? error.errors : [error];
  return items.map((item) => describeProblem(item, root, kind));
}

export function printDevProblem({ title, files: [file, ...others], source, fix }: DevProblem): string {
  const rows = [title];
  // Editors and terminals open a file from this form, so it always has a line.
  if (file) rows.push(`    at ${file}:${source?.line ?? 1}:${source?.column ?? 1}`);
  rows.push(...others.map((other) => `    and ${other}`));
  if (source) rows.push(printCode(source));
  if (fix) rows.push(`Fix: ${fix}`);
  return rows.join("\n");
}

export const formatDevError = (error: unknown, root?: string): string =>
  describeDevError(error, root, "build").map(printDevProblem).join("\n\n");

export function cliFixFor(error: unknown, command?: string, port?: number): string | undefined {
  const msg = error instanceof Error ? error.message : String(error);
  if (/EADDRINUSE|Is port \d+ in use/i.test(msg)) {
    const used = port ?? Number(/port (\d+)/i.exec(msg)?.[1] ?? 4381);
    return `Stop the process on port ${used} or run "PORT=${used + 1} bun run ${command || "dev"}".`;
  }
  if (/Refusing to initialize non-empty directory/i.test(msg)) {
    return 'Pass an empty directory, or run "bloodjet init --agents" to add agent files without overwriting.';
  }
  if (/Unknown check option/i.test(msg)) {
    return 'Run "bloodjet check --help" to see supported options.';
  }
  return resolveHint(msg).fix;
}
