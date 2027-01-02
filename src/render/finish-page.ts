import type { CspHashes } from "../core/constants";
import { pageOwner } from "../core/request-scope";
import { markSentForm, type Refused } from "./field-errors";
import type { HtmlSection } from "../seo/markdown";
import type { ForeignHtml } from "./foreign-html";
import { sealScripts } from "./head";

export type { Refused };
export type FinishedPage = {
  html: string;
  /** The page with what only agents see, for its Markdown. */
  forAgents: () => HtmlSection[];
};
/** `scriptHash` belongs into the policy of the page. */
type RestoredPage = FinishedPage & { scriptHash?: string };

/** A page of a build that is still worked on, so `html` has the stand-ins of `foreign`. */
export type BuiltPage = { html: string; foreign: ForeignHtml; written?: WrittenPage };
/** The file of a page. The dev server keeps it for as long as the page and its `nav` stay the same. */
export type WrittenPage = Omit<RestoredPage, "html"> & { nav: string; file: Blob };

// `siteHtml` keeps these out of HTML that the site did not write.
const MAIN_START = "<!--$m-->";
const MAIN_END = "<!--/$m-->";
const AGENT_ONLY = "data-ai-only";

/** Without what only agents see. */
export const withoutAgentOnly = (html: string): string =>
  html.includes(AGENT_ONLY)
    ? new HTMLRewriter().on(`[${AGENT_ONLY}]`, { element: (element) => void element.remove() }).transform(html)
    : html;

/** Marks what a status page shows without its layouts: its `<main>`, or else all of its body. */
function markMain(page: string): string {
  let isFound = false;
  const markIn = (selector: string, html: string) =>
    new HTMLRewriter()
      .on(selector, {
        element(element) {
          if (isFound) return;
          isFound = true;
          element.prepend(MAIN_START, { html: true });
          element.append(MAIN_END, { html: true });
        },
      })
      .transform(html);
  const marked = markIn("main", page);
  return isFound ? marked : markIn("body", page);
}

type PageState = { refused?: Refused; isStatusPage: boolean };

/** The edits that need the whole page. It must still have the stand-ins of what the site did not write. */
export function editPage(page: string, { refused, isStatusPage }: PageState): string {
  const marked = refused ? markSentForm(page, refused, pageOwner()?.formTokens) : page;
  return isStatusPage ? markMain(marked) : marked;
}

export const withScriptHash = (hashes: CspHashes | undefined, hash: string): CspHashes => ({
  ...hashes,
  script: [...(hashes?.script ?? []), hash],
});

/** The page as visitors get it, still with the stand-ins. */
export const sealPage = (page: string) => sealScripts(withoutAgentOnly(page));

/** Puts back what the site did not write. Nothing may search or change the page after this. */
export function restorePage(page: string, foreign: ForeignHtml): RestoredPage {
  const { html, scriptHash } = sealPage(page);
  return { html: foreign.restore(html), scriptHash, forAgents: () => [...foreign.sections(page)] };
}

export function finishPage(
  page: string,
  foreign: ForeignHtml,
  state: PageState,
  hashes?: CspHashes,
): FinishedPage & { cspHashes?: CspHashes } {
  const { html, forAgents, scriptHash } = restorePage(editPage(page, state), foreign);
  return { html, forAgents, cspHashes: scriptHash ? withScriptHash(hashes, scriptHash) : hashes };
}

/** What a status page shows without its layouts, to go into a page that is already open. */
export function mainOfStatusPage(html: string): string {
  const start = html.indexOf(MAIN_START);
  const end = html.lastIndexOf(MAIN_END);
  return start === -1 ? html : html.slice(start + MAIN_START.length, end);
}
