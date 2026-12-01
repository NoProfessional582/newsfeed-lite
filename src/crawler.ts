import { config } from "./config.ts";
import * as store from "./db.ts";
import type { Source } from "./db.ts";
import { discover, scrapeArticleLinks } from "./discover.ts";
import { parseFeed, type FeedItem } from "./feed.ts";
import { get, startRun, FetchError, LIMITS } from "./fetcher.ts";
import { ARTICLE_TEXT_MAX, clip, extractPreview, htmlToText } from "./extract.ts";
import { saveThumbnail, deleteImages } from "./images.ts";
import { embedPending } from "./embed.ts";

export const status = {
  running: false,
  startedAt: null as string | null,
  lastRunAt: null as string | null,
  lastRunNew: 0,
  sourcesDone: 0,
  sourcesTotal: 0,
};

const now = () => new Date().toISOString();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const MIN_FEED_TEXT = 500;

/** Runs discovery for a source and stores the result. */
export async function discoverSource(source: Source): Promise<Source> {
  const d = await discover(source.url);
  store.updateSource(source.id, {
    mode: d.mode,
    feed_url: d.feedUrl,
    title: source.title ?? d.title,
    last_error: null,
    etag: null, // validators belong to the old feed URL
    last_modified: null,
  });
  return store.getSource(source.id)!;
}

/** True for an absolute http(s) URL, the only kind an article may link to. */
const isWebUrl = (u: string) => /^https?:\/\//i.test(u);

/** `new`: stored now. `linked`: stored earlier from another source, now filed under this one too.
 *  `skipped`: nothing changed. */
type Ingested = "new" | "linked" | "skipped";

/** Files an article stored earlier under this source too and fills in any missing feed text. */
function link(source: Source, url: string, feedText: string | null): Ingested {
  if (feedText !== null) store.backfillFeedText(url, feedText);
  return store.linkArticle(url, source.id) ? "linked" : "skipped";
}

async function ingest(source: Source, url: string, item?: FeedItem): Promise<Ingested> {
  if (!isWebUrl(url)) return "skipped";
  const content = clip(htmlToText(item?.contentHtml ?? null), ARTICLE_TEXT_MAX);
  const feedText = content.length >= MIN_FEED_TEXT ? content : null;
  if (store.touchSeen(url)) return link(source, url, feedText);
  const preview = await extractPreview(url, item);
  if (!preview || !isWebUrl(preview.url)) return "skipped";
  if (preview.url !== url && store.touchSeen(preview.url)) {
    store.markSeen([url], source.id, preview.url); // so the next run skips this link without fetching it
    return link(source, preview.url, feedText);
  }

  const image = preview.imageUrl ? await saveThumbnail(preview.imageUrl, preview.url) : null;
  const added = store.insertArticle({
    source_id: source.id,
    url: preview.url,
    title: preview.title.slice(0, 500),
    excerpt: preview.excerpt,
    image_path: image,
    image_url: preview.imageUrl,
    author: preview.author,
    published_at: preview.publishedAt,
    categories: preview.categories.length ? JSON.stringify(preview.categories) : null,
    feed_text: feedText,
  });
  store.markSeen([url, preview.url], source.id, preview.url);
  // Not added means another source stored it while this one was fetching.
  return added ? "new" : link(source, preview.url, feedText);
}

/** Logs one source's run to the crawl log, its health and the console. */
function finish(source: Source, started: number, run: Omit<store.CrawlRun, "duration_ms">): void {
  const duration_ms = performance.now() - started;
  store.recordSourceRun(source.id, { ...run, duration_ms });
  const name = source.title ?? source.url;
  const secs = `${(duration_ms / 1000).toFixed(1)}s`;
  if (run.outcome === "failed") {
    console.warn(`[crawl] FAIL ${name}: ${run.error} (${secs})`);
  } else if (run.outcome === "unchanged") {
    console.log(`[crawl] ok   ${name}: feed unchanged (${secs})`);
  } else {
    const linked = run.linked_articles ? `, ${run.linked_articles} from other sources` : "";
    const failed = run.failed_articles ? `, ${run.failed_articles} failed` : "";
    console.log(`[crawl] ok   ${name}: ${run.new_articles} new of ${run.items}${linked}${failed} (${secs})`);
  }
}

/** Crawls one source. Returns the number of new articles. Errors are recorded on the source. */
export async function crawlSource(source: Source): Promise<number> {
  const started = performance.now();
  try {
    if (!source.mode) source = await discoverSource(source);
    const max = config.maxArticlesPerSource;
    const cutoff = Date.now() - config.retentionDays * 86_400_000;

    let jobs: Promise<Ingested>[];
    let validators: Pick<Source, "etag" | "last_modified"> = { etag: null, last_modified: null };
    if (source.mode === "feed" && source.feed_url) {
      // A conditional GET: an unchanged feed answers 304 with no body.
      const headers: Record<string, string> = {};
      if (source.etag) headers["If-None-Match"] = source.etag;
      if (source.last_modified) headers["If-Modified-Since"] = source.last_modified;
      const res = await get(source.feed_url, { maxBytes: LIMITS.feedBytes, headers });
      if (res.status === 304) {
        store.updateSource(source.id, { last_crawled_at: now(), last_error: null });
        finish(source, started, { outcome: "unchanged", items: 0, new_articles: 0, linked_articles: 0, failed_articles: 0, error: null });
        return 0;
      }
      validators = { etag: res.header("etag"), last_modified: res.header("last-modified") };
      const feed = parseFeed(res.text(), res.url);
      const items = feed.items
        .slice(0, max)
        // Old posts would be pruned right after insert and refetched next run.
        .filter((i) => !i.publishedAt || Date.parse(i.publishedAt) >= cutoff);
      jobs = items.map((i) => ingest(source, i.url, i));
    } else {
      const links = await scrapeArticleLinks(source.url, max);
      jobs = links.map((u) => ingest(source, u));
    }

    // One failed article costs that article, not the source.
    const results = await Promise.allSettled(jobs);
    const count = (v: Ingested) => results.filter((r) => r.status === "fulfilled" && r.value === v).length;
    const added = count("new");
    const linked = count("linked");
    const rejected = results.filter((r) => r.status === "rejected");
    const failed = rejected.length;
    const allFailed = failed > 0 && !added && failed === results.length;
    const error = allFailed ? `all ${failed} articles failed: ${message(rejected[0].reason)}` : null;
    store.updateSource(source.id, {
      last_crawled_at: now(),
      last_error: error,
      // Keep the validators only if every item was dealt with. Items skipped over a request budget
      // or rate limit must be retried next run, and a 304 would hide them.
      ...(failed ? { etag: null, last_modified: null } : validators),
    });
    finish(source, started, {
      outcome: allFailed ? "failed" : "ok",
      items: results.length,
      new_articles: added,
      linked_articles: linked,
      failed_articles: failed,
      // A partly failed run still says why, without marking the source unhealthy.
      error: error ?? (failed ? `${failed} of ${results.length} articles failed: ${message(rejected[0].reason)}` : null),
    });
    return added;
  } catch (e) {
    // A rate limit, outage or timeout says nothing about the feed, so keep it. Anything else
    // forgets the cached discovery so the next run re-detects (feeds move, sites redesign).
    const keep = e instanceof FetchError && e.temporary;
    store.updateSource(source.id, {
      last_crawled_at: now(),
      last_error: message(e),
      ...(keep ? {} : { mode: null, feed_url: null, etag: null, last_modified: null }),
    });
    finish(source, started, { outcome: "failed", items: 0, new_articles: 0, linked_articles: 0, failed_articles: 0, error: message(e) });
    return 0;
  }
}

/** Crawls every enabled source, then prunes old articles. No-op if a run is in progress. */
export async function crawlAll(): Promise<boolean> {
  if (status.running) return false;
  const sources = store.listSources().filter((s) => s.enabled);
  startRun();
  Object.assign(status, { running: true, startedAt: now(), sourcesDone: 0, sourcesTotal: sources.length });
  let added = 0;
  try {
    await Promise.all(
      sources.map(async (s) => {
        const n = await crawlSource(s); // not `added += await …`, which reads `added` before awaiting
        added += n;
        status.sourcesDone++;
      }),
    );
    await deleteImages(store.pruneArticles(config.retentionDays));
    // Ranking just skips unembedded articles, so a model failure shouldn't fail the crawl.
    await embedPending().catch((e) => console.error("[embed] failed:", message(e)));
  } finally {
    Object.assign(status, { running: false, lastRunAt: now(), lastRunNew: added });
    console.log(`[crawl] ${sources.length} sources, ${added} new articles`);
  }
  return true;
}
