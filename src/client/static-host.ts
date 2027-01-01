import type { RouteScriptsManifest } from "./navigation.client";

/**
 * A host that only serves files can't mark the pages Bloodjet rendered, so there the build's own list says which ones
 * they are. Only a build for such a host contains this. Its site has no endpoints, middleware or rewrites, so no
 * address on the list can answer with HTML from somebody else.
 */
export function pagesOfBuild({ r: listed, p: listUrl }: RouteScriptsManifest) {
  let all: Promise<Set<string>> | undefined;
  const load = async () => new Set([...Object.keys(listed), ...(listUrl ? await (await fetch(listUrl)).json() : [])]);
  return async (res: Response): Promise<boolean> => {
    if (!res.ok) return false;
    const { pathname } = new URL(res.url);
    const pages = await (all ??= load());
    return pages.has(pathname) || pages.has(pathname.endsWith("/") ? pathname.slice(0, -1) : `${pathname}/`);
  };
}
