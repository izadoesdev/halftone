/** Anything shorter, such as `production` or a port, is as likely to be in the props by chance. */
const MIN_LENGTH = 16;
type EnvValue = { name: string; value: string };

// On globalThis, because a project's own code can load a second copy of this module.
const G = globalThis as Record<symbol, EnvValue[] | undefined>;
const WATCHED = Symbol.for("bloodjet.envValues");

/**
 * From now on no prop of a browser component may be a value of the environment. For `dev` and `check`, which have an
 * author who reads it. Some names aren't theirs to choose, such as `GITHUB_SHA`, so a copy with a public name is enough.
 */
export function watchEnvValues(): void {
  const all = Object.entries(process.env).map(([name, value = ""]) => ({ name, value }));
  const isPublic = ({ name }: EnvValue) => name.startsWith("PUBLIC_");
  const published = new Set(all.filter(isPublic).map(({ value }) => value));
  G[WATCHED] = all.filter(({ value }) => value.length >= MIN_LENGTH && !published.has(value));
}
export const unwatchEnvValues = (): void => void delete G[WATCHED];

/** Which of these props is a value of the environment, or holds one, and which variable that is. */
export function findEnvValue(props: object): { prop: string; name: string } | undefined {
  if (!G[WATCHED]) return undefined;
  for (const [prop, value] of Object.entries(props)) {
    const json = JSON.stringify(value) ?? "";
    const found = G[WATCHED].find((variable) => json.includes(JSON.stringify(variable.value)));
    if (found) return { prop, name: found.name };
  }
  return undefined;
}
