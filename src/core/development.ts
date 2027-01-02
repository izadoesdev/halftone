const DEV_SERVERS = Symbol.for("bloodjet.devServers");
const BUILD_RENDERS = Symbol.for("bloodjet.sharedRenderStorage");
// On `globalThis`, because the dev server loads the site's code, and Bloodjet with it, again after each change.
const G = globalThis as { [DEV_SERVERS]?: number; [BUILD_RENDERS]?: { getStore(): unknown } };
const isBrowser = typeof window !== "undefined";

/**
 * Only our dev server says that this is development. Everything else is production, also when nobody says anything:
 * what is shown to an author must not depend on a setting that a server can lack. In a browser the bundle says it.
 */
export const isDevelopment = (): boolean =>
  isBrowser ? process.env.NODE_ENV === "development" : Boolean(G[DEV_SERVERS]);

/** Whether a mistake of the author stops the page: in development, and while the build makes it. A visitor gets it. */
export const stopsAtMistakes = (): boolean => isDevelopment() || Boolean(!isBrowser && G[BUILD_RENDERS]?.getStore());

/** For the dev server alone. The result takes it back. */
export function startDevelopment(): () => void {
  G[DEV_SERVERS] = (G[DEV_SERVERS] ?? 0) + 1;
  let runs = true;
  return () => {
    if (runs) G[DEV_SERVERS]! -= 1;
    runs = false;
  };
}
