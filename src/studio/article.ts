import { getFeedText } from "../db.ts";
import { ARTICLE_TEXT_MAX, clip, extractMainText } from "../extract.ts";
import { tryGet, type FetchResult, type GetOptions } from "../fetcher.ts";
import type { Post } from "./store.ts";

export { ARTICLE_TEXT_MAX };

export type ArticleFetcher = (url: string, opts?: GetOptions) => Promise<FetchResult | null>;

/** Clips multi-paragraph text to at most `max` characters, ending on a paragraph boundary when possible. */
export function clipParagraphs(text: string, max = ARTICLE_TEXT_MAX): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const paras = trimmed.split(/\n\n+/);
  const kept: string[] = [];
  let total = 0;
  for (const p of paras) {
    const added = kept.length ? p.length + 2 : p.length;
    if (total + added > max) break;
    kept.push(p);
    total += added;
  }
  if (kept.length > 0) return kept.join("\n\n");
  return clip(paras[0], max);
}

/**
 * Fetches an article page with newsfeed-lite's own fetcher and returns its readable main text
 * clipped at a paragraph boundary, or null when fetching or extraction fails.
 */
export async function fetchArticleText(
  url: string,
  fetcher: ArticleFetcher = tryGet,
  maxChars = ARTICLE_TEXT_MAX,
): Promise<string | null> {
  let res: FetchResult | null;
  try {
    res = await fetcher(url);
  } catch {
    // HostLimitError or any unexpected fetch failure lets the caller use a fallback.
    return null;
  }
  if (!res || !/html/i.test(res.contentType)) return null;
  const text = extractMainText(res.text());
  return text ? clipParagraphs(text, maxChars) : null;
}

/** Prefer fresh page text, then the full text the crawler saved from the feed. */
export async function articleTextFor(
  post: Pick<Post, "article_url" | "article_id">,
  fetchPage = fetchArticleText,
): Promise<string | null> {
  const pageText = await fetchPage(post.article_url).catch(() => null);
  return pageText ?? (post.article_id === null ? null : getFeedText(post.article_id));
}
