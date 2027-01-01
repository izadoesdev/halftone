import { readFileSync } from "node:fs";
import { projectState } from "../core/project-state";
import { relPath } from "../routing/route-scan";
import type { loadSite } from "../site/load";
import { extractCandidates, listTailwindFiles, processCssFile, type TailwindCompilerEntry } from "../styles";
import type { PageScan } from "./html";
import type { CheckFinding } from "./shared";

/** The classes among `names` that get no CSS because Tailwind only met them in a file that isn't code. */
async function findUnreadClasses(
  root: string,
  distDir: string,
  names: ReadonlySet<string>,
): Promise<{ sheet: string; file: string; names: string[] }[]> {
  const code = await listTailwindFiles(root, distDir, undefined);
  const sheets: { path: string; entry: TailwindCompilerEntry }[] = [];
  for (const path of code) {
    if (!path.endsWith(".css")) continue;
    const source = await Bun.file(path).text();
    if (!/@import\s+(?:url\()?["']tailwindcss|@tailwind\b/.test(source)) continue;
    const compilers = new Map<string, TailwindCompilerEntry>();
    const cache = { tokens: new Map(), compilers };
    const usedTailwind = { value: false, deps: new Set<string>() };
    try {
      await processCssFile(path, source, { root, distDir, assets: {}, getCache: async () => cache, usedTailwind });
    } catch {
      continue; // The site was built, so it doesn't use this stylesheet.
    }
    sheets.push({ path, entry: compilers.get(path)! });
  }
  const unread = [...names].filter((name) => !sheets.some(({ entry }) => entry.candidates!.has(name)));
  if (!sheets.length || !unread.length) return [];

  const { path: sheet, entry } = sheets[0]!;
  const probe = await entry.compileAgain();
  const lost = new Set<string>();
  let css = probe.build([]);
  for (const name of unread) {
    const before = css;
    css = probe.build([name]);
    if (css !== before) lost.add(name);
  }
  if (!lost.size) return [];
  const read = new Set(code);
  const content = [...projectState().collections.values()].flatMap(({ listFiles }) => listFiles());
  const others = await listTailwindFiles(root, distDir, "none", [{ base: root, pattern: "**/*", negated: false }]);
  return [...new Set([...content, ...others])]
    .sort()
    .filter((file) => !read.has(file))
    .map((file) => ({
      sheet,
      file,
      names: extractCandidates(readFileSync(file, "utf8")).filter((word) => lost.has(word)),
    }))
    .filter((found) => found.names.length);
}

/** Says which files hold Tailwind classes that a page shows without a style. */
export async function findUnstyledContent(
  { root, config }: Awaited<ReturnType<typeof loadSite>>,
  pages: PageScan[],
): Promise<CheckFinding[]> {
  const shown = new Set(pages.flatMap((page) => [...page.classes]));
  const byFolder = Map.groupBy(await findUnreadClasses(root, config.distDir, shown), ({ file }) => {
    // One line for all posts in "content" or "src/content".
    const [folder] = /^(?:src\/)?[^/]+/.exec(relPath(root, file))!;
    return folder;
  });
  return [...byFolder].map(([folder, found]) => {
    const [{ sheet, file, names }] = found as [(typeof found)[number]];
    const name = names[0]!;
    const lines = readFileSync(file, "utf8").split("\n");
    const others = found.length > 1 ? ` (and ${found.length - 1} more in ${folder})` : "";
    const all = new Set(found.flatMap((one) => one.names));
    return {
      kind: "unread-class",
      severity: "warning",
      page: pages.find((page) => page.classes.has(name))!.page,
      file: relPath(root, file),
      sourceFile: relPath(root, file),
      line: lines.findIndex((line) => line.includes(name)) + 1,
      detail: `Tailwind class "${name}" has no style: Tailwind reads code, and ${relPath(root, file)}${others} is content.`,
      fix: `Add \`@source inline("${[...all].join(" ")}");\` to ${relPath(root, sheet)}, or use the class in a component.`,
    };
  });
}
