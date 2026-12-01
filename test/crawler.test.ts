import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent } from "undici";

const dir = mkdtempSync(join(tmpdir(), "newsfeed-crawler-"));
process.env.NEWSFEED_DATA_DIR = dir;
const { db, getSource, insertSource, updateSource } = await import("../src/db.ts");
const { crawlSource } = await import("../src/crawler.ts");
const { ARTICLE_TEXT_MAX } = await import("../src/extract.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const origin = "https://example.com";
const feedUrl = origin + "/feed";
const sentence = "The publisher provides the full article through its RSS feed.";
const longContent = "<p>First &amp; foremost.</p><p>" + (sentence + " ").repeat(250) + "</p>";
const backfillContent = (sentence + " ").repeat(12) + "A final paragraph.";

function item(path: string, content?: string): string {
  return `<item><title>${path}</title><link>${origin}${path}</link>
    <description>A one-line summary.</description>
    ${content ? `<content:encoded><![CDATA[${content}]]></content:encoded>` : ""}
  </item>`;
}

function rss(...items: string[]): string {
  return `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
    <channel><title>Fixture</title>${items.join("")}</channel>
  </rss>`;
}

function feedText(path: string): string | null {
  const row = db.prepare("SELECT feed_text FROM articles WHERE url = ?").get(origin + path);
  assert.ok(row, `stored article ${path}`);
  return row.feed_text as string | null;
}

test("crawl stores substantial feed text and backfills known links on recrawl", async (t) => {
  const agent = new Agent();
  // Keep the mock's internal agent on its original dispatch method.
  agent.dispatch = agent.dispatch.bind(agent);
  const mock = new MockAgent({ agent });
  mock.disableNetConnect();
  t.after(() => mock.close());
  t.mock.method(Agent.prototype, "dispatch", mock.dispatch.bind(mock));
  const site = mock.get(origin);
  site.intercept({ path: "/robots.txt" }).reply(404, "");
  site.intercept({ path: "/feed" }).reply(200, rss(
    item("/full", longContent),
    item("/summary"),
    item("/short", "<p>Only a short teaser.</p>"),
    item("/legacy-link"),
  ), { headers: { etag: '"first"' } });
  for (const path of ["/full", "/summary", "/short"]) site.intercept({ path }).reply(403, "");
  site.intercept({ path: "/legacy-link" }).reply(
    200,
    '<html><head><link rel="canonical" href="/legacy-article"></head><body><h1>Legacy article</h1></body></html>',
    { headers: { "content-type": "text/html" } },
  );

  const { id } = insertSource(origin);
  updateSource(id, { mode: "feed", feed_url: feedUrl });
  assert.equal(await crawlSource(getSource(id)!), 4);
  const saved = feedText("/full");
  assert.ok(saved);
  assert.match(saved, /^First & foremost\. The publisher/);
  assert.ok(saved.length <= ARTICLE_TEXT_MAX);
  assert.equal(feedText("/summary"), null);
  assert.equal(feedText("/short"), null);
  assert.equal(feedText("/legacy-article"), null);

  site.intercept({ path: "/feed", headers: { "if-none-match": '"first"' } }).reply(200, rss(
    item("/full", `<p>${backfillContent}</p>`),
    item("/legacy-link", `<p>${backfillContent}</p><p>The post Legacy article appeared first on Example.</p>`),
  ));

  assert.equal(await crawlSource(getSource(id)!), 0);
  assert.equal(getSource(id)!.last_error, null);
  assert.equal(feedText("/legacy-article"), backfillContent);
  assert.equal(feedText("/full"), saved);
  mock.assertNoPendingInterceptors();
});
