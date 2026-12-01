// The scoring shared by feed search (search.ts) and Studio search (studio/search.ts): meaning first,
// with exact words as a boost. Results are ordered by score, so a keyword match in the headline
// outranks a vaguely related one.

/** Below this similarity, a match without the query's words is noise. */
export const RELATED_FLOOR = 0.4;
export const TITLE_BOOST = 0.3;
export const TEXT_BOOST = 0.15;

/** The dot product of two normalised vectors, which is their cosine similarity. */
export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** The words of a query that are worth matching: two characters or more. */
export function queryTerms(q: string): string[] {
  return q.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
}

/** True when every term appears in the text (case already folded by the caller). */
export function containsAll(text: string, terms: string[]): boolean {
  return terms.length > 0 && terms.every((t) => text.includes(t));
}

export interface Match {
  score: number;
  /** Why an item matched only by meaning; null when its words match. */
  reason: string | null;
}

/**
 * Scores one item. `inTitle` means every query word is in the title; `inText` means every word is
 * somewhere in the searchable text (and `inText` implies the item counts even at low similarity).
 * Returns null when the item isn't a match at all.
 */
export function scoreMatch(similarity: number, inTitle: boolean, inText: boolean): Match | null {
  if (!inText && similarity < RELATED_FLOOR) return null;
  const boost = inTitle ? TITLE_BOOST : inText ? TEXT_BOOST : 0;
  return { score: similarity + boost, reason: inText ? null : "Related to your search" };
}
