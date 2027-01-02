import { existsSync } from "node:fs";
import { posix } from "node:path";
import { basename, dirname, join } from "../core/paths";
import { addressOf } from "../core/site-files";
import { readPicture } from "../images/optimize";

const PICTURE = /\.(?:png|jpe?g|webp|avif|gif|svg|ico)$/i;
/** Types that a browser shows or saves. None of them can run as a page of the site, or is a source file of it. */
const DOWNLOAD =
  /\.(?:pdf|png|jpe?g|webp|avif|gif|mp3|m4a|ogg|opus|wav|flac|mp4|webm|mov|zip|tar|gz|tgz|csv|tsv|txt)$/i;
const ENTRY = /\.mdx?$/i;

export type ContentFile = { address: string; width?: number; height?: number };
/** By path in the project. A built server has this in place of the files. */
export type ContentFileTable = Record<string, ContentFile>;
/** The files that the Markdown in one folder may name. What is wrong is an error for its author. */
export type EntryFiles = {
  picture(written: string): ContentFile;
  /** Undefined for a link to another page, which can have a dot in its name too. */
  download(written: string): ContentFile | undefined;
};

/** By address, which holds a hash of the file, so what is known of it is never old. */
const pictures = new Map<string, ReturnType<typeof readPicture>>();

function readFile(file: string): ContentFile {
  const address = addressOf(file);
  if (!PICTURE.test(file)) return { address };
  const picture = pictures.getOrInsertComputed(address, () => readPicture(file));
  if (!picture) throw new Error(`"${basename(file)}" has the name of a picture, but what is in it is none.`);
  return { address, ...picture };
}

/** "Read%20me.pdf" in Markdown and "Read me.pdf" in frontmatter are one name, and some disks write "é" as two signs. */
function normalName(name: string): string {
  try {
    return decodeURIComponent(name).replaceAll("\\", "/").normalize("NFC");
  } catch {
    return name.replaceAll("\\", "/").normalize("NFC");
  }
}

/**
 * The files beside the Markdown in `dir`, which is called `place` in the project. As with the page bundles of Hugo, what
 * Markdown names is looked up in this list and nowhere else, so no text can reach another file. Hidden files and links
 * aren't in it. A folder with an index.md belongs to that entry, with its files.
 */
export function createContentFiles(dir: string, place: string, built?: ContentFileTable) {
  const used: ContentFileTable = {};
  let list: Map<string, string> | undefined;
  const readList = () => {
    const names = existsSync(dir) ? [...new Bun.Glob("**/*").scanSync({ cwd: dir })] : [];
    const known = names.filter((name) => [PICTURE, DOWNLOAD, ENTRY].some((type) => type.test(name)));
    list = new Map(known.map((name) => [name.replaceAll("\\", "/").normalize("NFC"), join(dir, name)]));
    return list;
  };
  const hasPage = (path: string) => [".md", ".mdx"].some((ending) => (list ?? readList()).has(path + ending));
  /** The nearest folder of an entry, which has an index.md. */
  const ownerOf = (folder: string): string =>
    folder === "." || hasPage(`${folder}/index`) ? folder : ownerOf(dirname(folder));

  function find(path: string): ContentFile | undefined {
    if (built) return built[`${place}/${path}`];
    const present = (names: Map<string, string>) => {
      const file = names.get(path);
      return file && existsSync(file) ? file : undefined;
    };
    // The file can have come since the list was made.
    const file = present(list ?? readList()) ?? present(readList());
    return file ? (used[`${place}/${path}`] = readFile(file)) : undefined;
  }

  function look(folder: string, written: string, type: RegExp, what: string): ContentFile {
    const path = posix.join(folder, normalName(written));
    const usePublic = `or in public/, and write its path there with a "/" at the start`;
    if (path.startsWith("../"))
      throw new Error(
        `"${written}" is outside ${place}/, where the files of this Markdown are. Put it there, ${usePublic}.`,
      );
    if (!type.test(path)) throw new Error(`"${written}" has a type that Markdown can't publish as ${what}.`);
    const file = find(path);
    if (!file) throw new Error(`"${written}" names no ${what}. Put it at ${place}/${path}, ${usePublic}.`);
    const owner = built ? "." : ownerOf(dirname(path));
    if (owner !== "." && !`${folder}/`.startsWith(`${owner}/`))
      throw new Error(
        `"${written}" belongs to another entry, ${place}/${owner}/. Put it beside this one, ${usePublic}.`,
      );
    return file;
  }

  /** For Markdown in `folder`, a path in `dir`. */
  const filesFor = (folder: string): EntryFiles => ({
    picture: (written) => look(folder, written.split(/[?#]/, 1)[0]!, PICTURE, "picture"),
    download(written) {
      const name = written.split(/[?#]/, 1)[0]!;
      if (!/\.[a-z][a-z0-9]*$/i.test(name) || ENTRY.test(name)) return undefined;
      const path = posix.join(folder, normalName(name));
      if (built) return built[`${place}/${path}`];
      return hasPage(path) || hasPage(`${path}/index`) ? undefined : look(folder, name, DOWNLOAD, "file");
    },
  });
  return { filesFor, used };
}
