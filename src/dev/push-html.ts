import { errorOutputs } from "../core/constants";
import type { ResolvedConfig } from "../routing/rules";
import { match } from "../server/live";
import type { Snapshot } from "./snapshot";

// Cap inline WS HTML push at 256 KiB; larger pages stay on HTTP so JSON serialization does not stall the socket.
const PUSH_HTML_MAX_BYTES = 256 * 1024;

/** Resolve a normalized request pathname to its static output file key in snapshot.files. */
export function resolveStaticKey(
  normalizedPath: string,
  config: ResolvedConfig,
  files: Snapshot["files"],
): string | undefined {
  if (normalizedPath.endsWith("/index.html") || errorOutputs.has(normalizedPath)) return undefined;
  if (normalizedPath === "/") return "/index.html";
  if (config.trailingSlash) return normalizedPath.endsWith("/") ? normalizedPath + "index.html" : normalizedPath;
  if (normalizedPath.endsWith("/")) return undefined;
  if (files.has(normalizedPath + "/index.html")) return normalizedPath + "/index.html";
  return files.has(normalizedPath) ? normalizedPath : undefined;
}

/** Return the static HTML file eligible for direct WS push to a tab, or undefined to fall back to HTTP fetch. */
export function resolvePushableHtml(
  snapshot: Snapshot,
  tabPath: string | undefined,
): { key: string; blob: Blob } | undefined {
  if (
    !tabPath ||
    snapshot.htmlStale ||
    snapshot.css?.length ||
    snapshot.hmr?.length ||
    snapshot.middleware ||
    snapshot.rules.redirects.length ||
    snapshot.rules.rewrites.length
  ) {
    return undefined;
  }
  const basePath = snapshot.config.basePath;
  if (basePath && tabPath !== basePath && !tabPath.startsWith(basePath + "/")) return undefined;
  const effectivePath = basePath ? tabPath.slice(basePath.length) || "/" : tabPath;
  if (match(snapshot.routes, effectivePath)) return undefined;
  const key = resolveStaticKey(effectivePath, snapshot.config, snapshot.files);
  if (!key?.endsWith(".html") || errorOutputs.has(key)) return undefined;
  const blob = snapshot.files.get(key);
  return blob && blob.size <= PUSH_HTML_MAX_BYTES ? { key, blob } : undefined;
}
