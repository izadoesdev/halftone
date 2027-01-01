import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isProjectDir, realPathOf, refuseReadFolder } from "./project-folders";
import { projectState } from "./project-state";

export type StoreKind = "cache" | "limits" | "sessions" | "uploads";

/** A build writes this into its server, which has no package.json. */
type BuiltSite = { folder: string; name?: string };
const builtSite = () => (globalThis as Record<symbol, BuiltSite | undefined>)[Symbol.for("bloodjet.builtSite")];

/** Whether a build made this server, so that it has no node_modules. */
export const isBuiltServer = () => builtSite() !== undefined;

/** The folder of the project from anywhere inside it. A binary has none, so it is the folder of the binary. */
function projectFolder(): string {
  if (Bun.isStandaloneExecutable) return dirname(process.execPath);
  const built = builtSite();
  if (built) return built.folder;
  const start = process.cwd();
  for (let dir = start; ; dir = dirname(dir)) {
    if (isProjectDir(dir) || existsSync(join(dir, "package.json"))) return dir;
    if (dir === dirname(dir)) return start;
  }
}

const nameOf = (root: string) => builtSite()?.name ?? siteNameOf(root);

/** Two sites in one folder would share their sessions, so the first one that keeps something writes its name there. */
const ownerFile = (folder: string) => join(folder, "site");
const ownerOf = (folder: string) => {
  const file = ownerFile(folder);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
};

/** Where a site keeps what has to be there after a restart. No build reads, publishes or packs this folder. */
export function dataFolder(root = projectFolder()): string {
  const moved = Bun.env.BLOODJET_DATA_DIR;
  if (moved && !isAbsolute(moved)) {
    throw new Error(`BLOODJET_DATA_DIR is "${moved}". Write the whole path, such as "/data".`);
  }
  const folder = moved || join(root, ".data");
  refuseReadFolder("BLOODJET_DATA_DIR", folder, root);
  for (const name of dataFoldersIn(root, folder).flatMap((path) => path.split("/"))) {
    if (!/[*?[\]{}()!#\\\p{Cc}\uFEFF]|^\s|\s$/u.test(name)) continue;
    throw new Error(
      `BLOODJET_DATA_DIR is ${JSON.stringify(folder)}. An ignore file reads ${JSON.stringify(name)} as something else than a ` +
        `name, so the sessions and uploads there could get into an image. Use letters, digits, "-", "_" and "." for a folder inside the project.`,
    );
  }
  const owner = ownerOf(folder);
  const name = nameOf(root);
  if (owner && name && owner !== name) {
    throw new Error(
      `"${folder}" has the data of the site "${owner}", and this one is "${name}". Give this one a folder of its own ` +
        `with BLOODJET_DATA_DIR. If it is the same site with a new name, write that name into ${ownerFile(folder)}.`,
    );
  }
  return folder;
}

/** The folders inside the project that hold such data, relative to it, wherever a link leads. A copy of the project must leave them out. */
export function dataFoldersIn(root: string, folder = dataFolder(root)): string[] {
  const now = relative(realPathOf(root), realPathOf(folder)).replaceAll(sep, "/");
  return [...new Set([".data", ...(isAbsolute(now) || /^\.\.(?:\/|$)/.test(now) ? [] : [now])])];
}

/** For a Docker build that copies the project. */
export const dockerIgnore = (root: string, distDir: string): string =>
  ["node_modules", ".git", ".DS_Store", "**/.env", "**/.env.*", "*.log", ".bloodjet*", ...dataFoldersIn(root)]
    .concat(".vercel", "dist-binary", "test", distDir, "")
    .join("\n");

/**
 * The hashed assets of the builds before, under their whole address. The server gives them to everybody, so only a build
 * writes here, and only what the build before listed as such. What an old version left in "assets" came from anywhere.
 */
export const replacedAssetsFolder = (root: string) => join(dataFolder(root), "replaced-assets");

/** The same folder, made and marked as the one of this site. */
export function openDataFolder(root = projectFolder()): string {
  const folder = dataFolder(root);
  const name = nameOf(root);
  mkdirSync(folder, { recursive: true });
  if (name && !ownerOf(folder)) writeFileSync(ownerFile(folder), `${name}\n`);
  return folder;
}

/** The path of a store without an ending. The kind is part of it, or a cache and the sessions could be one file. */
export function storePath(caller: string, kind: StoreKind, name: string): string {
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    const root = projectFolder();
    // Asked here, so that the build stops and not the first sign-in.
    if (!nameOf(root)) {
      throw new Error(
        `Write a "name" into ${join(root, "package.json")}. It marks the folder of the stores as this site's.`,
      );
    }
    projectState().diskStores.add(`.data/${kind}/${name}`);
    return join(dataFolder(root), kind, name);
  }
  const words = basename(name.replaceAll("\\", "/"))
    .replace(/^\.+/, "")
    .replace(/\.\w+$/, "")
    .toLowerCase();
  const suggestion = words.match(/[a-z0-9]+/g)?.join("-") ?? "main";
  throw new Error(
    `${caller} takes a name of lower case letters, digits and dashes, not "${name}". Write "${suggestion}": it is then ` +
      `kept in .data/${kind}/, and BLOODJET_DATA_DIR moves .data/ to another place.`,
  );
}

export function siteNameOf(root: string): string | undefined {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name;
  } catch {
    return undefined;
  }
}

/** For a Dockerfile: `bun install` needs the local packages that package.json names with "file:". */
export async function localFileDepCopies(root: string): Promise<string[]> {
  const pkgFile = Bun.file(resolve(root, "package.json"));
  if (!(await pkgFile.exists())) return [];
  let pkg: Record<string, unknown>;
  try {
    pkg = (await pkgFile.json()) as Record<string, unknown>;
  } catch {
    return [];
  }
  const realRoot = realPathOf(root);
  const seen = new Set<string>();
  const copies: string[] = [];
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
    const deps = pkg[field];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, raw] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof raw !== "string" || !raw.startsWith("file:")) continue;
      const spec = raw.slice(5);
      const abs = resolve(root, spec);
      const realAbs = realPathOf(abs);
      if (realAbs !== realRoot && !realAbs.startsWith(realRoot + sep)) {
        throw new Error(
          `docker target: local dependency "${name}" (${raw}) points outside the project root and cannot be copied into Docker build context.`,
        );
      }
      const rel = relative(realRoot, realAbs).replaceAll("\\", "/");
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      copies.push(`COPY ${rel} ./${rel}`);
    }
  }
  return copies;
}
