import { decodeEntities } from "./parse";
import type { ContentEntry } from "./collection";

export type SearchDoc = {
  url: string;
  title: string;
  description?: string;
  headings: { id: string; text: string }[];
  text: string;
  tags?: string[];
};

export type SearchHit = {
  doc: SearchDoc;
  url: string;
  score: number;
  snippet: string;
};

export function buildSearchIndex(
  entries: readonly ContentEntry<any>[],
  options?: { extraFields?: readonly string[] },
): SearchDoc[] {
  const docs: SearchDoc[] = [];
  for (const entry of entries) {
    const data = entry.data as Record<string, unknown>;
    if (entry.draft || data.noindex || data.searchable === false) continue;
    const title = typeof data.title === "string" ? data.title : entry.slug;
    const description =
      typeof data.description === "string"
        ? data.description
        : typeof data.summary === "string"
          ? data.summary
          : undefined;
    const tags = Array.isArray(data.tags) ? data.tags.map(String) : undefined;
    const extras = (options?.extraFields ?? [])
      .flatMap((field) => data[field])
      .filter(Boolean)
      .map(String);
    const plainText = decodeEntities(entry.html.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    const doc: SearchDoc = {
      url: entry.url,
      title,
      headings: entry.toc.map(({ id, text }) => ({ id, text })),
      text: extras.length ? `${plainText} ${extras.join(" ")}` : plainText,
    };
    if (description) doc.description = description;
    if (tags) doc.tags = tags;
    docs.push(doc);
  }
  return docs;
}

function tokenize(text: string): string[] {
  return (
    text
      .toLowerCase()
      .normalize("NFKC")
      .replace(/\p{M}+/gu, "")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function scoreTokens(bag: string[], term: string, weight: number): number {
  if (bag.some((token) => token === term)) return weight * 2;
  if (bag.some((token) => token.startsWith(term))) return weight;
  return 0;
}

export function searchContent(docs: readonly SearchDoc[], query: string, options?: { limit?: number }): SearchHit[] {
  const terms = tokenize(query);
  if (!terms.length) return [];

  const hits: SearchHit[] = [];
  for (const doc of docs) {
    const titleTokens = tokenize(doc.title);
    const tagTokens = (doc.tags ?? []).flatMap(tokenize);
    const bodyTokens = tokenize(`${doc.description ?? ""} ${doc.text}`);
    const headingBags = doc.headings.map((heading) => ({
      id: heading.id,
      tokens: tokenize(heading.text),
    }));

    let score = 0;
    let matched = 0;
    let bestAnchor: string | undefined;
    let bestHeadingScore = 0;

    for (const term of terms) {
      let headingScore = 0;
      for (const hb of headingBags) {
        const s = scoreTokens(hb.tokens, term, 5);
        if (s > headingScore) {
          headingScore = s;
          if (s > bestHeadingScore) {
            bestHeadingScore = s;
            bestAnchor = hb.id;
          }
        }
      }
      const termScore =
        scoreTokens(titleTokens, term, 8) +
        headingScore +
        scoreTokens(tagTokens, term, 4) +
        scoreTokens(bodyTokens, term, 1);
      if (termScore > 0) {
        score += termScore;
        matched++;
      }
    }

    if (matched < terms.length) continue;
    const matchIdx = doc.text.toLowerCase().indexOf(terms[0]!);
    const start = Math.max(0, matchIdx - 40);
    const slice = doc.text.slice(start, start + 140).trim();
    const snippet = `${start > 0 ? "…" : ""}${slice}${start + 140 < doc.text.length ? "…" : ""}`;
    hits.push({
      doc,
      url: bestAnchor ? `${doc.url}#${bestAnchor}` : doc.url,
      score,
      snippet,
    });
  }

  return hits
    .sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title))
    .slice(0, options?.limit ?? 10);
}
