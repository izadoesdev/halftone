import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface BrowserPageCoverage {
  cls: number;
  unexpectedMoves: number;
  visited: string[];
  unreached: { state: string; reason: string }[];
}

export interface BrowserCheckSummary {
  pages: Record<string, BrowserPageCoverage>;
  shotsDir?: string;
}

export type CheckSeverity = "error" | "warning";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CheckFinding {
  kind: string;
  severity: CheckSeverity;
  page: string;
  file: string;
  sourceFile: string;
  line: number;
  detail: string;
  fix: string;
  width?: number;
  state?: string;
  element?: string;
  pages?: string[];
  moved?: { from: Rect; to: Rect };
  shot?: string;
}

export interface IssueInput {
  kind: string;
  severity: CheckSeverity;
  page: string;
  file: string;
  line: number;
  detail: string;
  fix: string;
}

export type IssuePush = (issue: IssueInput) => void;

export interface CheckOptions {
  maxHtmlBytes?: number;
  maxAssetBytes?: number;
  maxTransferBytes?: number;
  failOn?: "error" | "warning" | "none";
  distDir?: string;
  files?: Map<string, Blob>;
  browser?: boolean;
  pages?: string[];
  shotsDir?: string;
  sqliteBefore?: ReadonlySet<string>;
}

export interface CheckReport {
  schema: 1;
  tool: "bloodjet-check";
  root: string;
  pages: number;
  files: number;
  errors: number;
  warnings: number;
  issues_count: number;
  elapsed_ms: number;
  issues: CheckFinding[];
  hints?: string[];
  browser?: BrowserCheckSummary;
}

export interface BuildReportInput {
  root: string;
  pages: number;
  files: number;
  issues: CheckFinding[];
  started: number;
  hints?: string[];
  browser?: BrowserCheckSummary;
}

export const ERROR_FILES = new Set(["401.html", "403.html", "404.html", "500.html"]);
export const BCP47_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;

export const dynImport = <T>(specifier: string): Promise<T> => import(specifier);

export const isProjectDir = (dir: string) =>
  ["site.tsx", "src/site.tsx", "routes", "src/routes"].some((entry) => existsSync(join(dir, entry)));

export function safeDecode(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    // Malformed percent-encoding in an href; leave the raw value so broken-link checks still run.
    return value;
  }
}

export function buildReport(input: BuildReportInput): CheckReport {
  const { root, pages, files, issues, started, hints, browser } = input;
  const errors = issues.filter((item) => item.severity === "error").length;
  return {
    schema: 1,
    tool: "bloodjet-check",
    root,
    pages,
    files,
    errors,
    warnings: issues.length - errors,
    issues_count: issues.length,
    elapsed_ms: Number((performance.now() - started).toFixed(2)),
    issues,
    ...(hints ? { hints } : {}),
    ...(browser ? { browser } : {}),
  };
}

export function pagePathOf(rawRel: string, trailingSlash = true): string {
  const rel = rawRel.replaceAll("\\", "/");
  if (ERROR_FILES.has(rel)) return "/" + rel.slice(0, -5);
  if (rel === "index.html") return "/";
  if (rel.endsWith("/index.html"))
    return "/" + rel.slice(0, trailingSlash ? -"index.html".length : -"/index.html".length);
  return "/" + rel;
}

export async function compileToTempDist(
  root: string,
): Promise<{ distDir: string; files: Map<string, Blob>; cleanup: () => void }> {
  const files = await (await dynImport<typeof import("../build/build")>("../build/build")).compile(root);
  const tmp = mkdtempSync(join(tmpdir(), "bj-check-"));
  await Promise.all(
    [...files.entries()].map(async ([rel, blob]) => {
      const out = join(tmp, rel);
      await mkdir(dirname(out), { recursive: true });
      await Bun.write(out, blob);
    }),
  );
  return { distDir: tmp, files, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}
