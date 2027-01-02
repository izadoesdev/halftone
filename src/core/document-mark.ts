import { ownGlobal, ownOfDocument } from "./own-global";
import { NOBODY, UNKNOWN, VISITOR_COMMENT, VISITOR_COOKIE } from "./visitor-names";

/** The scripts of a page can come from several files, and all of them have to know the same. */
const shared = globalThis as { $bjVisitor?: string };

/** Who the browser is now. Undefined where a page may not read cookies, and on a site where nobody signs in. */
export function visitorInCookie(): string | undefined {
  try {
    if (process.env.BLOODJET_VISITORS === "off") return undefined;
    // It reads as empty then, which would say that nobody is signed in.
    if (navigator.cookieEnabled === false) return undefined;
    const cookies = `; ${ownOfDocument<string>("cookie")}`;
    const valueOf = (name: string) => cookies.split(`; ${name}=`)[1]?.split(";")[0];
    const isInsecureDev = process.env.BLOODJET_DEV === "true" && location.protocol === "http:";
    const value = (isInsecureDev && valueOf(VISITOR_COOKIE)) || valueOf(`__Host-${VISITOR_COOKIE}`) || NOBODY;
    return value === encodeURIComponent(UNKNOWN) ? UNKNOWN : value;
  } catch {}
}

/** Whom a page was made for, or undefined for bytes that everybody gets. Only our server writes before the doctype. */
export function visitorOfHtml(html: string): string | undefined {
  const start = `<!--${VISITOR_COMMENT}`;
  return html.startsWith(start) ? html.slice(start.length, html.indexOf("-->")).trim() : undefined;
}

/** The same for the page that this document began with. */
export function visitorAtLoad(): string | undefined {
  // `callAction()` also works where there is no page, such as in a test.
  if (typeof document === "undefined") return undefined;
  const first: Node | null = Reflect.get(Node.prototype, "firstChild", document);
  return first?.nodeType === 8 ? visitorOfHtml(`<!--${(first as Comment).data}-->`) : undefined;
}

function visitorAtStart(): string {
  const inCookie = visitorInCookie() ?? NOBODY;
  return visitorAtLoad() || (inCookie === NOBODY || inCookie === UNKNOWN ? "" : inCookie);
}

/**
 * Whom this document belongs to, until the next full load. Undefined as long as it has shown nothing but what everybody
 * gets.
 */
export const documentMark = (): string | undefined =>
  (ownGlobal<string>("$bjVisitor") ?? (shared.$bjVisitor = visitorAtStart())) || undefined;
export const setDocumentMark = (mark: string): void => void (shared.$bjVisitor = mark);
