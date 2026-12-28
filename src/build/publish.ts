import { readdirSync } from "node:fs";
import { cp, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { errorOutputs, errorPages, manifestPath, type Files, type Manifest } from "../core/constants";
import { filename } from "../routing/route-match";
import { isPublicMiddleware } from "../routing/rules";
import type { loadSite } from "../site/load";

const STATIC_HOSTS = [
  ["BLOODJET_STATIC_HOST", "1"],
  ["VERCEL", "1"],
  ["CF_PAGES", "1"],
  ["NETLIFY", "true"],
] as const;

/** Best-effort directory removal for temporary publish folders (ENOENT/EBUSY must not hide real outcomes). */
async function removeQuietly(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    // Cleanup is best-effort after atomic swap or failure rollback.
  }
}

async function preservePrevAssets(root: string, prevDist: string, nextFiles: Files, prefix: string) {
  try {
    const sub = prefix.replace(/^\/+|\/+$/g, "");
    const prevDir = sub ? resolve(prevDist, sub) : "";
    if (
      !prevDir ||
      !(await stat(prevDir).then(
        (x) => x.isDirectory(),
        () => false,
      ))
    ) {
      return;
    }
    const store = resolve(root, Bun.env.PREVIOUS_ASSETS_DIR || ".bloodjet-cache/prev-assets");
    const writes: Promise<unknown>[] = [];
    for (const n of new Bun.Glob("**/*").scanSync({ cwd: prevDir })) {
      const r = n.replaceAll("\\", "/");
      if (!nextFiles.has(prefix + r)) writes.push(Bun.write(resolve(store, r), Bun.file(resolve(prevDir, n))));
    }
    await Promise.all(writes);
    const ttlMs = Math.max(0, Number(Bun.env.PREV_ASSETS_TTL_HOURS ?? 24)) * 3600_000;
    const cutoff = Date.now() - ttlMs;
    const kept: [string, number][] = [];
    for (const n of new Bun.Glob("**/*").scanSync({ cwd: store })) {
      const f = resolve(store, n);
      const st = await stat(f).catch(() => null);
      if (!st || nextFiles.has(prefix + n.replaceAll("\\", "/")) || (ttlMs > 0 && st.mtimeMs < cutoff)) {
        await rm(f, { force: true });
      } else kept.push([f, st.mtimeMs]);
    }
    if (kept.length > 500) {
      kept.sort((a, b) => a[1] - b[1]);
      await Promise.all(kept.slice(0, kept.length - 500).map(([f]) => rm(f, { force: true })));
    }
  } catch {
    // Previous-asset preservation is best-effort for deploy skew; never fail a completed build.
  }
}

const SQLITE_FILE_RE = /\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?$/i;

function listSqliteFiles(root: string): Set<string> {
  const out = new Set<string>();
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && SQLITE_FILE_RE.test(entry.name)) out.add(entry.name);
      else if (entry.isDirectory() && entry.name === "data") {
        for (const sub of readdirSync(resolve(root, "data"), { withFileTypes: true })) {
          if (sub.isFile() && SQLITE_FILE_RE.test(sub.name)) out.add("data/" + sub.name);
        }
      }
    }
  } catch {
    // Directory may not exist yet; ignore.
  }
  return out;
}

export async function publish(
  root: string,
  options?: {
    fast?: boolean;
    json?: boolean;
    target?: string;
    outfile?: string;
    cross?: string;
    allowStaticFallback?: boolean;
  },
) {
  const start = performance.now();
  const sqliteBefore = listSqliteFiles(root);
  let files: Files;
  let site: Awaited<ReturnType<typeof loadSite>>["site"];
  let config: Awaited<ReturnType<typeof loadSite>>["config"];
  let protectedStatic: string[];
  let personalStatic: string[] = [];
  {
    using graph = new Bun.ModuleGraph();
    const { compile: runCompile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
    const { loadSite: runLoadSite } = await graph.import<typeof import("../site/load")>(
      resolve(import.meta.dir, "../site/load.ts"),
    );
    const loaded = await graph.run(runLoadSite, root);
    ({ site, config } = loaded);
    protectedStatic =
      loaded.mwMatches && !isPublicMiddleware(site.middleware)
        ? site.pages.filter((p) => !p.render && !errorPages.has(p.path) && loaded.mwMatches!(p.path)).map((p) => p.path)
        : [];
    const hit = !options?.target ? STATIC_HOSTS.find(([k, v]) => Bun.env[k] === v) : undefined;
    if (protectedStatic.length && hit) {
      throw new Error(
        `Site.middleware covers static page(s) (${protectedStatic.join(", ")}), which static hosting (${hit[0]}=${hit[1]}) cannot protect. Serve with "bloodjet start", add render() to those pages, or scope Site.middleware with { match, handle }.`,
      );
    }
    files = await graph.run(runCompile, root, { report: !options?.json, fast: options?.fast });
    const manifestBlob = files.get(manifestPath);
    if (manifestBlob && manifestBlob.size > 0) {
      const builtManifest = JSON.parse(await manifestBlob.text()) as Manifest;
      personalStatic = loaded.site.pages
        .filter((p) => !p.render && !errorPages.has(p.path) && builtManifest.routes[filename(p.path)]?.personal)
        .map((p) => p.path);
      if (personalStatic.length && hit) {
        throw new Error(
          `Static page(s) (${personalStatic.join(", ")}) use <Personal>, ` +
            `which static hosting (${hit[0]}=${hit[1]}) cannot render per visitor. ` +
            `Serve with "bloodjet start", or add render() to those pages.`,
        );
      }
    }
  }
  const dist = resolve(root, config.distDir);
  const temp = root + "/.bloodjet-" + Bun.randomUUIDv7();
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
  try {
    await Promise.all([...files].map(([name, data]) => Bun.write(temp + name, data)));
    if (!files.has(manifestPath)) await Bun.write(temp + manifestPath, "");
    await mkdir(dirname(dist), { recursive: true });
    if (replace) {
      let moved = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await rename(dist, temp + "-previous");
          moved = true;
          break;
        } catch (err) {
          const code = (err as Bun.SystemError)?.code;
          if (code === "EXDEV") break;
          if ((code === "EPERM" || code === "EBUSY") && process.platform === "win32" && attempt < 4) {
            await Bun.sleep(25 * (attempt + 1));
            continue;
          }
          if ((code === "EPERM" || code === "EBUSY") && process.platform === "win32") break;
          throw err;
        }
      }
      if (!moved) {
        await cp(dist, temp + "-previous", { recursive: true, force: true });
        if (process.platform !== "win32") await removeQuietly(dist);
      }
    }
    try {
      await rename(temp, dist);
    } catch (error) {
      const code = (error as Bun.SystemError)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY") && process.platform === "win32") {
        await Promise.all(
          [...files].map(([name, data]) =>
            Bun.write(dist + name, data).catch(async (e) => {
              if (name.startsWith(config.localAssetPrefix) && (await Bun.file(dist + name).exists())) return;
              throw e;
            }),
          ),
        );
        if (!files.has(manifestPath)) await Bun.write(dist + manifestPath, "");
      } else {
        if (replace) await rename(temp + "-previous", dist);
        throw error;
      }
    }
    if (replace) {
      await preservePrevAssets(root, temp + "-previous", files, config.localAssetPrefix);
      await removeQuietly(temp + "-previous");
    }
  } finally {
    await removeQuietly(temp);
  }
  const deploy = options?.target
    ? await (await import("./deploy")).runDeployTarget({
        ...options,
        target: options.target,
        root,
        distDir: dist,
        site,
        config,
        quiet: !!options.json,
      })
    : undefined;
  const pages = [...files.keys()].filter((p) => p.endsWith(".html") && !errorOutputs.has(p)).length;
  const assets = [...files.keys()].filter((p) => !p.endsWith(".html") && p !== manifestPath).length;
  const durationMs = Math.round(performance.now() - start);
  if (options?.json) {
    console.log(
      JSON.stringify({
        ok: true,
        root,
        distDir: dist,
        pages,
        assets,
        durationMs,
        ...(protectedStatic.length ? { protectedStatic } : {}),
        ...(personalStatic.length ? { personalStatic } : {}),
        ...(deploy ? { deploy } : {}),
      }),
    );
  } else {
    console.log(`Bloodjet built ${pages} pages and ${assets} assets in ${durationMs} ms`);
    if (deploy) {
      const shown = relative(root, deploy.files?.[0] ?? deploy.outDir).replaceAll("\\", "/") || ".";
      console.log(`  Deploy target ${deploy.target} -> ${shown}`);
    }
    const createdSqlite = [...listSqliteFiles(root)].filter(
      (f) => !sqliteBefore.has(f) && !/-(?:wal|shm|journal)$/i.test(f),
    );
    if (createdSqlite.length) {
      console.warn(
        `Note: Created SQLite file (${createdSqlite.join(", ")}) during build. Open databases lazily inside handlers so read-only builds succeed.`,
      );
    }
    if (!site.origin && site.sitemap !== false && !files.has("/sitemap.xml")) {
      console.log("Set Site.origin to your public URL to generate sitemap.xml and link it from robots.txt.");
    }
    if (protectedStatic.length) {
      console.log(
        `Note: Site.middleware protects static page(s) in dist/ (${protectedStatic.join(", ")}); ` +
          `serve with "bloodjet start", not a static host.`,
      );
    }
    if (personalStatic.length) {
      console.log(
        `Note: Static page(s) in dist/ (${personalStatic.join(", ")}) use <Personal>; ` +
          `serve with "bloodjet start", not a static host.`,
      );
    }
  }
}
