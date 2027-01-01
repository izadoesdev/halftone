import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { hashContent, RECENT_NS } from "./cache";
import { assetPrefix } from "./constants";

/**
 * A file of the project that a page can show has one public address: its name and a hash of its bytes. An import gives
 * it, and so does content, so it works as it is in code, props, styles and feeds. The build publishes the files whose
 * address is somewhere in its output. A visitor may write any address, but whoever knows the hash has the file already.
 */
const HASH_LENGTH = 20;
const NAME = `[\\w-]+-[0-9a-f]{${HASH_LENGTH}}\\.[a-z0-9]+`;
const ADDRESS_RE = new RegExp(`^${assetPrefix}${NAME}$`);

// Bun runs the plugin that loads pictures outside of any build, and the dev server loads Bloodjet again with the site.
type SiteFile = { file: string; hash: string };
const files = ((globalThis as { [key: symbol]: Map<string, SiteFile> | undefined })[
  Symbol.for("bloodjet.siteFiles")
] ??= new Map());

// A page rendered per request asks for the addresses of its pictures again each time. The key is all that changes when
// the file does, and what is kept is only a hash of a file of the project, so nothing of a visitor can get in here.
const fileHashes = new Map<string, { version: string; hash: string }>();

function hashFile(file: string): string {
  const { ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  const version = [ino, size, mtimeNs, ctimeNs].join(":");
  const known = fileHashes.get(file);
  if (known?.version === version) return known.hash;
  const current = hashContent(readFileSync(file));
  // Another change within the same clock tick would keep the version.
  const settledBefore = BigInt(Date.now()) * 1_000_000n - RECENT_NS;
  if (ctimeNs < settledBefore) fileHashes.set(file, { version, hash: current });
  return current;
}

/** The public address of a file. The caller has decided that it may be published. */
export function addressOf(file: string): string {
  const extension = extname(file);
  const name = basename(file, extension).replace(/[^\w-]+/g, "-");
  const hash = hashFile(file);
  const address = `${assetPrefix}${name}-${hash.slice(0, HASH_LENGTH)}${extension.toLowerCase()}`;
  const other = files.get(address);
  if (other && other.hash !== hash)
    throw new Error(`"${file}" and "${other.file}" have the same address, but not the same content. Rename one.`);
  files.set(address, { file, hash });
  return address;
}

export const isFileAddress = (address: string): boolean => ADDRESS_RE.test(address);

/** Where the file with this address is, or undefined when there is none, or none with these bytes any more. */
export function fileAt(address: string): string | undefined {
  const file = files.get(address)?.file;
  try {
    return file && addressOf(file) === address ? file : undefined;
  } catch {
    return undefined;
  }
}

/** What may be addresses in a text of a site that has its assets at `prefix`. */
export const findAddresses = (text: string, prefix: string): string[] =>
  Array.from(text.matchAll(new RegExp(RegExp.escape(prefix) + `(${NAME})`, "g")), ([, name]) => assetPrefix + name);

/** A whole address, maybe with the origin of a site. Right after a `<` its slash could end a tag. */
const IN_TEXT = new RegExp(`(?<![\\w.~%/<-])(https?://[^/\\s"'<>]+)?${assetPrefix}(${NAME})`, "g");

/** Whether `moveAddresses` has something to do. */
export const hasAddressesToMove = (text: string, prefix: string): boolean =>
  prefix !== assetPrefix && text.search(IN_TEXT) !== -1;

/**
 * Moves the addresses in a text to where the site has its assets. The code of a site is loaded before its settings, so
 * an import can't know them. Only plain characters change, into others that mean the same to every parser.
 */
export function moveAddresses(text: string, prefix: string, origin?: string): string {
  if (prefix === assetPrefix || !text.includes(assetPrefix)) return text;
  return text.replace(IN_TEXT, (whole, site: string | undefined, name: string) => {
    if (!site) return prefix + name;
    return site === origin ? new URL(prefix + name, site).href : whole;
  });
}
