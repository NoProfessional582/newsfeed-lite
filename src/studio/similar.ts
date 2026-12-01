import { dot } from "../relevance.ts";
import type { EmbeddedPost } from "./store.ts";

// "You've posted about this before": an angle is compared with the posts that went as far as Approved
// (plus Posted and archived ones). A match is a warning only; it never blocks approval.

/**
 * Cosine similarity at or above which an angle counts as close to a post already approved or posted.
 * A starting point chosen by eye, not measured: it needs tuning on real posts, so raise it if the
 * warning fires on posts that only share a topic, and lower it if near-repeats slip by.
 */
export const DUPLICATE_SIMILARITY = 0.75;

export interface SimilarPost {
  id: number;
  title: string;
  status: string;
  /** When it was posted, or when its draft was approved if it hasn't been posted yet. */
  posted_at: string | null;
  similarity: number;
}

/** The closest approved, posted or archived post to a vector, excluding the post being checked. Null when
 *  none reaches the threshold. Takes the candidates as data, so tests can pass hand-made vectors. */
export function findSimilarPost(
  vector: Float32Array,
  candidates: EmbeddedPost[],
  excludeId: number,
  threshold: number = DUPLICATE_SIMILARITY,
): SimilarPost | null {
  let best: SimilarPost | null = null;
  for (const p of candidates) {
    if (p.id === excludeId || !p.embedding) continue;
    if (p.status !== "approved" && p.status !== "posted" && !p.archived_at) continue;
    const similarity = dot(vector, p.embedding);
    if (similarity < threshold) continue;
    if (!best || similarity > best.similarity) {
      best = {
        id: p.id,
        title: p.article_title,
        status: p.status,
        posted_at: p.posted_at ?? p.draft_approved_at,
        similarity,
      };
    }
  }
  return best;
}
