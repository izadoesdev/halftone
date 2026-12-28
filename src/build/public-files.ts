import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { assetPrefix, errorOutputs, type Files } from "../core/constants";
import type { Page } from "../index";
import { filename } from "../routing/route-match";

export type ValidatedPage = { page: Page; output: string };

export function collectPublicFiles(
  root: string,
  localAssetPrefix: string,
  cachedPublic?: Files,
): { files: Files; publicHtml: string[] } {
  const files: Files = new Map(cachedPublic);
  if (!cachedPublic) {
    const realRoot = realpathSync(root);
    const locLow = localAssetPrefix.toLowerCase();
    const scanned = [
      ...new Bun.Glob("public/**/*").scanSync({ cwd: root }),
      ...new Bun.Glob("public/.well-known/**/*").scanSync({ cwd: root }),
    ];
    for (const raw of scanned) {
      const name = raw.replaceAll("\\", "/");
      const p = name.slice(6);
      const low = p.toLowerCase();
      const allowed =
        p === "/_headers" ||
        p === "/_redirects" ||
        /^\/\.well-known(?:\/[\w-][\w.-]*)+$/.test(p) ||
        /^\/(?:[\w-]+\/)*[\w-][\w.-]*\.\w+$/.test(p);
      if (
        !allowed ||
        low.startsWith(assetPrefix) ||
        low.startsWith(locLow) ||
        /^\/api\//i.test(p) ||
        Bun.resolveSync("./" + name, realRoot) !== resolve(realRoot, name)
      ) {
        throw new Error(`Invalid public asset path: ${p}`);
      }
      files.set(p, Bun.file(resolve(root, name)));
    }
  }
  const publicHtml = [...files.keys()].filter((k) => /\.html$/i.test(k));
  return { files, publicHtml };
}

export function collectGeneratedAssets(
  root: string,
  srcDir: string,
  rawAssets?: Record<string, string>,
): Record<string, string> {
  const assets: Record<string, string> = {};
  for (const [name, data] of Object.entries(rawAssets ?? {})) {
    if (!/^(?:[\w-]+\/)*[\w-][\w.-]*\.\w+$/.test(name) || typeof data !== "string") {
      throw new Error("Invalid generated asset: " + name);
    }
    assets[root + "/" + name] = data;
    if (srcDir !== root) assets[srcDir + "/" + name] = data;
  }
  return assets;
}

export function checkPublicHtmlCollisions(
  publicHtml: readonly string[],
  validatedPages: readonly ValidatedPage[],
  discoveredPaths: readonly string[] | undefined,
  endpointPaths: readonly string[],
): void {
  if (!publicHtml.length) return;
  const owned = new Map(
    validatedPages.filter((v) => !v.output.includes("[")).map((v) => [v.output.toLowerCase(), v.page.path]),
  );
  for (const p of discoveredPaths ?? []) {
    if (!p.includes("[")) {
      try {
        owned.set(filename(p).toLowerCase(), p);
      } catch {
        // Ignore non-routable discovered paths; real route validation rejects invalid pages later.
      }
    }
  }
  for (const ep of endpointPaths) if (!/[[:*]/.test(ep)) owned.set(ep.toLowerCase(), ep);
  for (const p of publicHtml) {
    const low = p.toLowerCase();
    const hit = errorOutputs.has(low) ? low : owned.get(low);
    if (hit) throw new Error(`Public file "${p}" collides with "${hit}". Remove it or use meta.verification.`);
  }
}
