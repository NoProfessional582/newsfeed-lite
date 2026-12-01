import { containsAll, dot, queryTerms, scoreMatch } from "../relevance.ts";
import { embeddedPosts, type EmbeddedPost, type Status } from "./store.ts";

// Studio search covers the board and the archive. It ranks the same way as feed search (relevance.ts):
// meaning first, exact words as a boost. Without the embedding model it's keyword matching only.

export interface PostHit {
  id: number;
  article_title: string;
  status: Status;
  archived: boolean;
  score: number;
  /** Why the post matched only by meaning; null when its words match. */
  reason: string | null;
  /** About 160 characters around the first matching word, from the draft, else the angle, else the take. */
  snippet: string;
}

const SNIPPET_CHARS = 160;

function snippetOf(p: EmbeddedPost, terms: string[]): string {
  const text = p.draft || p.angle || p.take || "";
  if (!text) return "";
  const lower = text.toLowerCase();
  const hit = terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0);
  const start = hit.length ? Math.max(0, Math.min(...hit) - 40) : 0;
  const cut = text.slice(start, start + SNIPPET_CHARS).trim();
  return `${start > 0 ? "…" : ""}${cut}${start + SNIPPET_CHARS < text.length ? "…" : ""}`;
}

/** Ranks posts for a query. `qv` is the query's embedding, or null for keyword matching only. Takes the
 *  rows as data, so tests can pass hand-made vectors. */
export function rankPosts(rows: EmbeddedPost[], q: string, qv: Float32Array | null): PostHit[] {
  const terms = queryTerms(q);
  const hits: PostHit[] = [];
  for (const p of rows) {
    const title = p.article_title.toLowerCase();
    const inTitle = containsAll(title, terms);
    const inText = inTitle || containsAll(`${title}\n${p.angle ?? ""}\n${p.draft ?? ""}`.toLowerCase(), terms);
    const sim = qv && p.embedding ? dot(qv, p.embedding) : 0;
    const match = scoreMatch(sim, inTitle, inText);
    if (!match) continue;
    hits.push({
      id: p.id,
      article_title: p.article_title,
      status: p.status,
      archived: p.archived_at !== null,
      score: match.score,
      reason: match.reason,
      snippet: snippetOf(p, terms),
    });
  }
  return hits.sort((a, b) => b.score - a.score);
}

/** Searches every post. `embed` turns the query into a vector; if it throws, or is missing, the search
 *  falls back to keyword matching and says so. */
export async function searchPosts(
  q: string,
  embed: ((text: string) => Promise<Float32Array>) | null,
): Promise<{ semantic: boolean; results: PostHit[] }> {
  let qv: Float32Array | null = null;
  if (embed) {
    try {
      qv = await embed(q);
    } catch (e) {
      console.error("[studio] search embedding failed, using keyword search:", e instanceof Error ? e.message : e);
    }
  }
  return { semantic: qv !== null, results: rankPosts(embeddedPosts(), q, qv) };
}
