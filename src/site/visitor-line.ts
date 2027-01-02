import type { Manifest } from "../core/constants";
import { logError } from "../core/log-error";
import { sessionReaders } from "../core/request-scope";
import { writeWarn } from "../core/terminal";
import type { Page, Site } from "../index";
import { filename } from "../routing/route-match";
import { publicPageTest } from "../routing/rules";

const LINES = {
  sessions: "visitor: sessions, // what your createSession() returned",
  library:
    "visitor: async ({ headers }) => (await auth.api.getSession({ headers }))?.user.id ?? null, // with Better Auth",
  nobody: "visitor: null, // nobody signs in here",
};

/** What a site does that needs to know one visitor from the next, or undefined when it does nothing like that. */
function reasonToAsk(site: Partial<Site>, routes: Manifest["routes"]): string | undefined {
  const isForOne = (page: Page) => (page.render && !page.revalidate) || routes[filename(page.path)]?.personal;
  const page = site.pages?.find(isForOne);
  if (page) return `makes ${page.path} for each visitor`;
  const form = sessionReaders.size ? site.pages?.find(({ action }) => action) : undefined;
  if (form) return `takes a form on ${form.path} and has sessions`;
  // Without soft navigation each of them is a document of its own anyway.
  const isPublic = publicPageTest(site);
  const guarded = site.navigation && site.pages?.find(({ path }) => !isPublic(path));
  if (guarded) return `lets \`middleware\` decide who sees ${guarded.path}`;
  return site.realtime?.asksWho ? "lets only some visitors join its live channels" : undefined;
}

const shown = new Set<string>();
function sayOnce(text: string, say: (text: string) => void): void {
  if (shown.has(text)) return;
  shown.add(text);
  say(text);
}

/** Fails with the line to add. A dev server only says it, and every visitor is unknown until the line is there. */
export function demandVisitor(site: Partial<Site>, routes: Manifest["routes"] = {}, isDev = false): void {
  const { visitor, realtime } = site;
  // A page elsewhere belongs to whoever its own host knows by their cookies there.
  if (visitor && realtime?.asksWho && (site.allowedOrigins ?? realtime.allowedOrigins)?.length)
    sayOnce(
      "Note: allowedOrigins doesn't let every page of another host connect to Site.realtime. A page that Bloodjet made there for one visitor gets no live connection here (it is closed with 4102), because Site.visitor can't tell whether it is the same person. Let such a page connect to its own host.",
      writeWarn,
    );
  const reason = visitor === undefined && reasonToAsk(site, routes);
  if (!reason) return;
  const [best, ...others] = sessionReaders.size
    ? [LINES.sessions, LINES.library, LINES.nobody]
    : [LINES.nobody, LINES.sessions, LINES.library];
  const text = `This site ${reason}, but nothing says who a visitor is. Add this line to the site that site.tsx exports (make the file if there is none):

  ${best}

or, if that isn't how people sign in:

  ${others.join("\n  ")}

It keeps what one person sees or types away from the next one at the same browser. Until then nobody is recognized: every move is a full load, and no form of an open page is taken.`;
  if (!isDev) throw new Error(text);
  sayOnce(text, logError);
}
