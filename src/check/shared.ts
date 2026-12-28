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
  moved?: { from: [number, number, number, number]; to: [number, number, number, number] };
  shot?: string;
  repro?: string[];
  pages?: string[];
}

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

const ERROR_FILES = new Set(["401.html", "403.html", "404.html", "500.html"]);

export function pagePathOf(rawRel: string, trailingSlash = true): string {
  const rel = rawRel.replaceAll("\\", "/");
  if (ERROR_FILES.has(rel)) return "/" + rel.slice(0, -5);
  if (rel === "index.html") return "/";
  if (rel.endsWith("/index.html"))
    return "/" + rel.slice(0, trailingSlash ? -"index.html".length : -"/index.html".length);
  return "/" + rel;
}

const dynImport = <T>(p: string): Promise<T> => import(p);
const isProjectDir = (dir: string) =>
  ["site.tsx", "src/site.tsx", "routes", "src/routes"].some((f) => existsSync(join(dir, f)));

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
