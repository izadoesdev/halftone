import { rm, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { errorOutputs, errorPages, manifestPath, mapPool, type Files, type Manifest } from "../core/constants";
import { fwPath, projectRoot } from "../core/fw-path";
import { dataFolder, openDataFolder, replacedAssetsFolder } from "../core/data-folder";
import { getProjectRuntime } from "../core/project-state";
import { countOf, writeJson, writeOut, writeWarn } from "../core/terminal";
import { filename } from "../routing/route-match";
import { publicPageTest, type ResolvedConfig } from "../routing/rules";
import { diffCreatedSqliteFiles, listSqliteFiles, type loadSite } from "../site/load";
import type { DeployResult } from "./deploy";
import { syncDistFiles, withPublishLock, writeFreshDist } from "./dist-sync";

const STATIC_HOSTS = [
  ["BLOODJET_STATIC_HOST", "1"],
  ["VERCEL", "1"],
  ["CF_PAGES", "1"],
  ["NETLIFY", "true"],
] as const;

async function removeQuietly(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    // Cleanup is best-effort after atomic swap or failure rollback.
  }
}

/** A tab that is open during a deploy still asks for the assets of its own build. */
async function keepReplacedAssets(root: string, dist: string, stale: readonly string[]) {
  try {
    const { hashedAssets = [] } = (await Bun.file(dist + manifestPath).json()) as Manifest;
    const replaced = new Set(hashedAssets).intersection(new Set(stale));
    if (!replaced.size) return;
    openDataFolder(root);
    const store = replacedAssetsFolder(root);
    await mapPool([...replaced], 64, (path) => Bun.write(join(store, path), Bun.file(join(dist, path))));
  } catch {
    // Only for such tabs, so it never fails a completed build.
  }
}

async function pruneReplacedAssets(store: string, nextFiles: Files): Promise<void> {
  try {
    const ttlMs = Math.max(0, Number(Bun.env.PREV_ASSETS_TTL_HOURS ?? 24)) * 3600_000;
    const cutoff = Date.now() - ttlMs;
    const kept: [string, number][] = [];
    for (const n of new Bun.Glob("**/*").scanSync({ cwd: store, dot: true })) {
      const f = resolve(store, n);
      const st = await stat(f).catch(() => null);
      if (!st || nextFiles.has(`/${n.replaceAll("\\", "/")}`) || (ttlMs > 0 && st.mtimeMs < cutoff)) {
        await rm(f, { force: true });
      } else kept.push([f, st.mtimeMs]);
    }
    if (kept.length > 500) {
      kept.sort((a, b) => a[1] - b[1]);
      await Promise.all(kept.slice(0, kept.length - 500).map(([f]) => rm(f, { force: true })));
    }
  } catch {
    // Nothing is kept yet, or it can't be cleaned up: neither may fail a completed build.
  }
}

export async function publish(
  directory: string,
  options?: {
    fast?: boolean;
    json?: boolean;
    target?: string;
    outfile?: string;
    cross?: string;
    freshProcess?: boolean;
    afterBuild?: (ctx: { root: string; distDir: string; config: ResolvedConfig }) => Promise<DeployResult | undefined>;
  },
) {
  const start = performance.now();
  const root = projectRoot(directory);
  const sqliteBefore = listSqliteFiles(root);
  const runBuild = async (
    runCompile: typeof import("./build").compile,
    runLoadSite: typeof import("../site/load").loadSite,
    exec: <T>(fn: () => Promise<T>) => Promise<T>,
  ) => {
    const loaded = await exec(() => runLoadSite(root));
    const { site, config } = loaded;
    // Refuses a folder that the build would publish or pack.
    dataFolder(root);
    const isPublic = publicPageTest(site);
    const protectedStatic = site.pages
      .filter((p) => !p.render && !errorPages.has(p.path) && !isPublic(p.path))
      .map((p) => p.path);
    const hit = !options?.target ? STATIC_HOSTS.find(([k, v]) => Bun.env[k] === v) : undefined;
    if (protectedStatic.length && hit) {
      throw new Error(
        `Site.middleware covers static page(s) (${protectedStatic.join(", ")}), which static hosting (${hit[0]}=${hit[1]}) cannot protect. Serve with "bloodjet start", add render() to those pages, or scope Site.middleware with { match, handle }.`,
      );
    }
    const files = await exec(() =>
      runCompile(root, {
        report: !options?.json,
        fast: options?.fast,
        preloaded: loaded,
        // Only this target proves that the site is nothing but files. A variable of the build machine proves nothing.
        forStaticHost: options?.target === "static",
        outfile: options?.outfile,
      }),
    );
    const isBundled = ["docker", "binary", "vercel"].includes(options?.target ?? "");
    const content = isBundled ? await exec(loaded.listServerContent) : undefined;
    let personalStatic: string[] = [];
    const manifestBlob = files.get(manifestPath);
    if (manifestBlob && manifestBlob.size > 0) {
      const builtManifest = JSON.parse(await manifestBlob.text()) as Manifest;
      personalStatic = loaded.site.pages
        .filter((p) => !p.render && !errorPages.has(p.path) && builtManifest.routes[filename(p.path)]?.personal)
        .map((p) => p.path);
      if (personalStatic.length && hit) {
        throw new Error(
          `Static page(s) (${personalStatic.join(", ")}) use personal(), ` +
            `which static hosting (${hit[0]}=${hit[1]}) cannot render per visitor. ` +
            `Serve with "bloodjet start", or add render() to those pages.`,
        );
      }
    }
    return { files, content, site, config, protectedStatic, personalStatic, staticHost: hit?.[0] };
  };
  let built: Awaited<ReturnType<typeof runBuild>>;
  if (options?.freshProcess) {
    const [{ compile: runCompile }, { loadSite: runLoadSite }] = await Promise.all([
      import("./build.tsx"),
      import("../site/load.ts"),
    ]);
    built = await runBuild(runCompile, runLoadSite, (fn) => fn());
  } else {
    using graph = new Bun.ModuleGraph();
    const shared = getProjectRuntime() !== undefined;
    const { compile: runCompile } = shared
      ? await import("./build")
      : await graph.import<typeof import("./build")>(fwPath(import.meta.dir, "./build.tsx"));
    const { loadSite: runLoadSite } = shared
      ? await import("../site/load")
      : await graph.import<typeof import("../site/load")>(fwPath(import.meta.dir, "../site/load.ts"));
    built = await runBuild(runCompile, runLoadSite, (fn) => graph.run(fn));
  }
  const { files, content, site, config, protectedStatic, personalStatic, staticHost } = built;
  const dist = resolve(root, config.distDir);
  const deployTarget = options?.target
    ? await (await import("./deploy")).__prepareDeploy(
        { ...options, target: options.target, root, distDir: dist, site, config, content, quiet: !!options.json },
        files,
      )
    : undefined;
  await withPublishLock(root, async () => {
    const replace = await Bun.file(dist + manifestPath).exists();
    if (
      !replace &&
      (await stat(dist).then(
        () => true,
        () => false,
      ))
    ) {
      throw new Error("Refusing to overwrite a non-Bloodjet dist directory");
    }
    if (replace) {
      await syncDistFiles(dist, files, (stale) => keepReplacedAssets(root, dist, stale));
      await pruneReplacedAssets(replacedAssetsFolder(root), files);
      return;
    }
    const temp = root + "/.bloodjet-" + Bun.randomUUIDv7();
    try {
      await writeFreshDist(dist, temp, files);
    } finally {
      await removeQuietly(temp);
    }
  });
  const deploy = options?.afterBuild
    ? await options.afterBuild({ root, distDir: dist, config })
    : await deployTarget?.();
  const pages = [...files.keys()].filter((p) => p.endsWith(".html") && !errorOutputs.has(p)).length;
  const assets = [...files.keys()].filter((p) => !p.endsWith(".html") && p !== manifestPath).length;
  const createdSqlite = diffCreatedSqliteFiles(root, sqliteBefore);
  const missingOriginNote = !site.origin && site.sitemap !== false && !files.has("/sitemap.xml");
  const durationMs = Math.round(performance.now() - start);
  if (options?.json) {
    writeJson({
      ok: true,
      root,
      distDir: dist,
      pages,
      assets,
      durationMs,
      ...(protectedStatic.length ? { protectedStatic } : {}),
      ...(personalStatic.length ? { personalStatic } : {}),
      ...(deploy ? { deploy } : {}),
    });
  } else {
    writeOut(`Bloodjet built ${countOf(pages, "page")} and ${countOf(assets, "asset")} in ${durationMs} ms`);
    if (deploy) {
      const shown = relative(root, deploy.files?.[0] ?? deploy.outDir).replaceAll("\\", "/") || ".";
      writeOut(`  Deploy target ${deploy.target} -> ${shown}`);
    }
    if (createdSqlite.length) {
      writeWarn(
        `Note: Created SQLite file (${createdSqlite.join(", ")}) during build. Open databases lazily inside handlers so read-only builds succeed.`,
      );
    }
    if (missingOriginNote) {
      writeOut("Set Site.origin to your public URL to generate sitemap.xml and link it from robots.txt.");
    }
    if (staticHost && site.navigation) {
      const target = staticHost === "VERCEL" ? "vercel" : "static";
      writeOut(
        `Note: This build is for a Bun server. On a host that only serves files, each link reloads the whole page; ` +
          `build with --target ${target} and Site.navigation works there too.`,
      );
    }
    if (protectedStatic.length) {
      writeOut(
        `Note: Site.middleware protects static page(s) in dist/ (${protectedStatic.join(", ")}); ` +
          `serve with "bloodjet start", not a static host.`,
      );
    }
    if (personalStatic.length) {
      writeOut(
        `Note: Static page(s) in dist/ (${personalStatic.join(", ")}) use personal(); ` +
          `serve with "bloodjet start", not a static host.`,
      );
    }
  }
}
