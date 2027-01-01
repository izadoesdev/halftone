import { posix } from "node:path";
import type { ContentCollection } from "./collection";
import { trimEndSlashes, trimSlashes } from "../core/slashes";
import { normalizeNfc } from "../routing/route-match";

export type LinkIssue = {
  filePath: string;
  slug: string;
  href: string;
  reason: "broken-link" | "broken-anchor";
};

function normalizeRoute(path: string): string {
  const page = path.replace(/(?:^|\/)index\.(?:md|mdx)$/i, "").replace(/\.(?:md|mdx)$/i, "");
  return trimEndSlashes(page) || "/";
}

export async function checkLinks(
  collections: readonly ContentCollection<any>[],
  extraRoutes: readonly string[] = [],
): Promise<LinkIssue[]> {
  const entries = (await Promise.all(collections.map((c) => c.all({ includeDrafts: false })))).flat();
  const routes = new Map<string, Set<string>>(
    extraRoutes.map((route) => [normalizeRoute(normalizeNfc(route)), new Set()]),
  );
  for (const entry of entries) {
    routes.set(normalizeRoute(entry.url), new Set(entry.toc.map((heading) => heading.id)));
  }

  const issues: LinkIssue[] = [];
  for (const entry of entries) {
    const cleanSlug = trimSlashes(entry.slug);
    const isIndex =
      !cleanSlug ||
      cleanSlug === "index" ||
      cleanSlug.endsWith("/index") ||
      /(?:^|[/\\])index\.(?:md|mdx)$/i.test(entry.filePath);
    const route = normalizeRoute(entry.url);
    const baseDir = isIndex ? route : posix.dirname(route);
    for (const href of entry.links) {
      const [pathPart, rawHash] = href.split("#", 2);
      const cleanPath = pathPart.split("?", 1)[0];
      const target = !cleanPath
        ? normalizeRoute(entry.url)
        : normalizeRoute(cleanPath.startsWith("/") ? cleanPath : posix.resolve(baseDir, cleanPath));
      const ids = routes.get(target);
      let hash = rawHash;
      if (hash) {
        try {
          hash = decodeURIComponent(hash);
        } catch {
          // Malformed percent-encoding in URL fragment: compare raw hash.
        }
      }
      if (!ids) {
        issues.push({ filePath: entry.filePath, slug: entry.slug, href, reason: "broken-link" });
      } else if (hash && !ids.has(hash)) {
        issues.push({ filePath: entry.filePath, slug: entry.slug, href, reason: "broken-anchor" });
      }
    }
  }
  return issues;
}
