import { writeWarn } from "./terminal";

const warnedKeys = new Set<string>();
const MAX_WARNED_KEYS = 512;

function rememberWarning(dedupeKey: string): boolean {
  if (warnedKeys.has(dedupeKey)) return false;
  if (warnedKeys.size >= MAX_WARNED_KEYS) warnedKeys.delete(warnedKeys.values().next().value!);
  warnedKeys.add(dedupeKey);
  return true;
}

function warnUnlistedParam(route: string, name: string): void {
  if (!rememberWarning(`${route}|${name}`)) return;
  writeWarn(
    `[bloodjet] ${route} ignored unlisted query param(s) [${name}] because revalidate caches one copy across queries. Add cacheQuery: ${JSON.stringify([name])} to vary by them.`,
  );
}

/** In dev a page hears that it reads a query parameter which was left out. */
export const warnOnUnlisted = <T extends object>(query: T, route: string, unlisted: readonly string[]): T =>
  new Proxy(query, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && unlisted.includes(prop) && !(prop in target)) warnUnlistedParam(route, prop);
      return Reflect.get(target, prop, receiver);
    },
  });
