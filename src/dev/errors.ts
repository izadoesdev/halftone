import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const FRAMEWORK_DIR = resolve(import.meta.dir, "..").replaceAll("\\", "/") + "/";
const FRAME_RE =
  /(?:at\s+(?:([^\n(]+?)\s+\()?|^\s+)((?:[a-zA-Z]:)?[^\s():]+\.(?:[cm]?[jt]sx?|css)):(\d+)(?::(\d+))?\)?/gm;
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
type Frame = { fn?: string; file: string; line: number; col: number };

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
    /\b(?:window|document|localStorage|sessionStorage|navigator)\b.*is not defined/i,
    'Move browser-only code into useEffect() in an island, or use island(import.meta, Component, "only").',
    [/\b(?:window|document|localStorage|sessionStorage|navigator)\b/],
  ],
  [
    /Invalid (?:redirect|rewrite|header) rule/i,
    "Check redirects/rewrites ({ from, to }) and headers ({ match, set }) in site.tsx.",
    ["source", "destination", "redirects", "rewrites", "headers"],
  ],
  [
    /Cannot use use\w+ in server/i,
    "Move interactive code into an island(import.meta, Component) file.",
    [/\buse[A-Z]\w*\s*\(/],
  ],
  [
    /default export|Site\.pages must be an array/i,
    "Export `{ pages: [...] } satisfies Site` as default.",
    [/export\s+default/, /export\s+/],
  ],
  [/Found both site\.tsx/, "Delete site.tsx or src/site.tsx to keep one entry."],
  [/Duplicate route:|match the same addresses/, "Make every route pattern in Site.pages unique."],
  [/needs a home page/, 'Add `{ path: "/", body: <h1>Home</h1> }` to Site.pages.', ["pages:"]],
  [/needs render/, "Add render(ctx) (and positive revalidate if set).", ["revalidate", "render"]],
  [/HTTP\(S\) origin|Invalid URL/, 'Set Site.origin to a full origin like "https://example.com".', ["origin:"]],
  [
    /Unable to connect|ConnectionRefused|ECONNREFUSED|fetch failed|FailedToOpenSocket/i,
    "Check the fetch URL/server or catch fetch errors.",
    ["fetch("],
  ],
  [/Build the site first/, 'Run "bloodjet build" before "bloodjet start".'],
  [/Build directory .* does not exist/, 'Run "bloodjet build" first.'],
  [/Bloodjet requires Bun 1\.5/, 'Run "bun upgrade" for Bun 1.5.0+.'],
];

export function checkBunVersion(ver = Bun.env.BLOODJET_BUN_VERSION ?? Bun.version) {
  const [major = 0, minor = 0] = ver.split(".").map(Number);
  if (major < 1 || (major === 1 && minor < 5)) {
    throw new Error(`Bloodjet requires Bun 1.5.0+ (found ${ver}).`);
  }
}

const isRegularFile = (path: string) => existsSync(path) && statSync(path).isFile();

function readSourceLines(file: string): string[] | null {
  try {
    return readFileSync(file, "utf8").split("\n");
  } catch {
    return null;
  }
}

function defaultEntryFile(root?: string): string | undefined {
  if (!root) return undefined;
  return ENTRIES.map((name) => resolve(root, name)).find(isRegularFile) ?? resolve(root, "site.tsx");
}

function findUserFrame(text: string, root?: string): Frame | undefined {
  const normRoot = root?.replaceAll("\\", "/");
  const prefix = normRoot ? (normRoot.endsWith("/") ? normRoot : normRoot + "/") : undefined;
  FRAME_RE.lastIndex = 0;
  let fallback: Frame | undefined;
  for (let match: RegExpExecArray | null; (match = FRAME_RE.exec(text)); ) {
    const file = match[2];
    const norm = file.replaceAll("\\", "/");
    if (norm.includes("/node_modules/") || norm.startsWith(FRAMEWORK_DIR) || /^(?:node|bun):/.test(norm)) {
      continue;
    }
    const frame: Frame = { fn: match[1]?.trim(), file, line: Number(match[3]), col: Number(match[4] ?? 1) };
    if (prefix && norm.startsWith(prefix)) return frame;
    fallback ??= frame;
  }
  return fallback;
}

function findNeedle(lines: string[], needles: (string | RegExp)[]) {
  for (const needle of needles) {
    for (let i = 0; i < lines.length; i++) {
      if (typeof needle === "string") {
        const col = lines[i].indexOf(needle);
        if (col !== -1) return { line: i + 1, col: col + 1, len: needle.length };
      } else {
        const match = needle.exec(lines[i]);
        if (match) return { line: i + 1, col: match.index + 1, len: match[0].length };
      }
    }
  }
}

function formatSnippet(lines: string[], line: number, col: number, len: number): string {
  const index = Math.max(0, Math.min(lines.length - 1, line - 1));
  const source = lines[index] ?? "";
  const first = Math.max(0, index - 3);
  const end = Math.min(lines.length, index + 4);
  const digits = String(end).length;
  const start = Math.max(0, Math.min(source.length, col - 1));
  const width = Math.max(1, Math.min(len, source.length - start));
  const rows = [];
  for (let i = first; i < end; i++) {
    const prefix = (i === index ? "> " : "  ") + String(i + 1).padStart(digits) + " | ";
    rows.push(prefix + lines[i]);
    if (i === index)
      rows.push(" ".repeat(prefix.length) + source.slice(0, start).replace(/[^\t]/g, " ") + "^".repeat(width));
  }
  return rows.join("\n");
}

function resolveHint(msg: string, root?: string): Hint {
  let match: RegExpExecArray | null;
  if (/\b__H\b/.test(msg)) {
    return {
      message: "Hook called outside a component or island",
      fix: "Move hooks into an island(import.meta, Component) file.",
      needles: [/\buse[A-Z]\w*\s*\(/],
    };
  }
  if ((match = /Could not find site\.tsx or src\/site\.tsx in (.+)/.exec(msg))) {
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
    const base = match[1].split("/").pop()!;
    return { fix: `Create "${base}" or update "style" in site.tsx.`, needles: [base, "style:"] };
  }
  if ((match = /Cannot find (?:module|package) ['"]([^'"]+)['"] (?:imported )?from ['"]?([^\s'"]+)['"]?/.exec(msg))) {
    const [, spec, from] = match;
    const fix = /^[./]/.test(spec) ? `Add "${spec}" or check path and casing.` : packageFix(spec);
    return { file: isRegularFile(from) ? from : defaultEntryFile(root), needles: [spec], fix };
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
    return { file: apiFile && isRegularFile(apiFile) ? apiFile : undefined, needles: [route], fix };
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

function formatOne(item: unknown, root?: string): string {
  const inspected = Bun.inspect(item);
  const raw =
    item instanceof Error
      ? `${item.name}: ${item.message}`
      : (inspected.split("\n").find((row) => /error:/i.test(row)) ?? inspected.split("\n")[0] ?? String(item));
  const clean = item instanceof Error ? item.message : raw.replace(/^\s*error:\s*/i, "");
  const hint = resolveHint(clean, root);
  const display = hint.message ?? raw;
  const heading = /^\s*(?:\w*Error|error):/i.test(display) ? display : `Error: ${display}`;
  const frame = findUserFrame(inspected, root);

  const normR = root?.replaceAll("\\", "/");
  const rootPrefix = normR ? (normR.endsWith("/") ? normR : normR + "/") : undefined;
  const userFrame =
    frame && (!rootPrefix || frame.file.replaceAll("\\", "/").startsWith(rootPrefix)) ? frame : undefined;
  let msgFile: string | undefined;
  let msgLine: number | undefined;
  if (!userFrame && !hint.file && root) {
    for (const m of clean.matchAll(
      /(?:^|[\s"'(])((?:\/|src\/|routes\/|api\/)?[^\s"'():]+\.(?:[cm]?[jt]sx?|css))(?::(\d+))?/g,
    )) {
      const cand = m[1].startsWith("/") ? m[1] : resolve(root, m[1]);
      if (
        isRegularFile(cand) &&
        !cand.includes("/node_modules/") &&
        !cand.replaceAll("\\", "/").startsWith(FRAMEWORK_DIR)
      ) {
        msgFile = cand;
        if (m[2]) msgLine = Number(m[2]);
        break;
      }
    }
  }
  const file = userFrame?.file ?? hint.file ?? msgFile ?? defaultEntryFile(root) ?? frame?.file;
  const fileLines = file ? readSourceLines(file) : null;
  let line = userFrame?.line ?? msgLine ?? (file === frame?.file ? frame?.line : undefined) ?? 1;
  let col = userFrame?.col ?? (file === frame?.file ? frame?.col : undefined) ?? 1;
  let len = 1;

  if (fileLines) {
    // JSX lowering can move a throw. A unique literal in the original source is more precise.
    if (userFrame && clean && !fileLines[line - 1]?.includes(clean)) {
      const matches = fileLines.filter((row) => /\bthrow\s/.test(row) && row.includes(clean));
      if (matches.length === 1) {
        line = fileLines.indexOf(matches[0]) + 1;
        col = matches[0].indexOf("throw") + 1;
        len = 5;
      }
    }
    const routeToken = /(?:^|\s)(\/[^\s"']+)/.exec(clean)?.[1];
    const needles: (string | RegExp)[] = [
      ...(hint.needles ?? []),
      ...(routeToken && routeToken !== "/" ? [routeToken] : []),
    ];
    const needsLookup =
      (!userFrame && !msgLine) || needles.length > 0 || line > fileLines.length || !fileLines[line - 1]?.trim();
    if (needsLookup && !msgLine) {
      const quoted = /'([^']{2,40})'|"([^"]{2,40})"/.exec(clean);
      if (quoted) needles.push(quoted[1] ?? quoted[2]);
      if (frame) {
        if (clean.length >= 3 && clean.length <= 60) needles.push(clean);
        if (frame.fn && frame.fn !== "anonymous") needles.push(frame.fn);
      }
    }
    const found = needsLookup && needles.length > 0 ? findNeedle(fileLines, needles) : undefined;
    if (found) {
      line = found.line;
      col = found.col;
      len = found.len;
    } else if (line > fileLines.length) {
      line = Math.max(1, fileLines.length);
      col = 1;
    }
  }

  const out = [heading];
  if (file) {
    out.push(`    at ${file.replaceAll("\\", "/")}:${line}:${col}`);
    if (fileLines) out.push(formatSnippet(fileLines, line, col, len));
  }
  if (hint.fix) out.push(`Fix: ${hint.fix}`);
  const text = out.join("\n");
  return rootPrefix ? text.replaceAll(rootPrefix, "") : text;
}

export function formatDevError(error: unknown, root?: string): string {
  const items = error instanceof AggregateError && error.errors.length ? error.errors : [error];
  return items.map((item) => formatOne(item, root)).join("\n\n");
}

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
