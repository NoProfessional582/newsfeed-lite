import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A throwaway database, so the real one in data/ is never touched. Set before db.ts loads.
const dir = mkdtempSync(join(tmpdir(), "newsfeed-ideas-"));
process.env.NEWSFEED_DATA_DIR = dir;
const store = await import("../src/db.ts");
const studio = await import("../src/studio/store.ts");
after(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const source = store.insertSource("https://example.com/");
let n = 0;
function article(): number {
  const url = `https://example.com/post-${++n}`;
  store.insertArticle({
    source_id: source.id, url, title: `Post ${n}`, excerpt: `Excerpt ${n}`, image_path: null, image_url: null,
    author: null, published_at: "2026-10-01T00:00:00.000Z", categories: null,
  });
  return (store.db.prepare(`SELECT id FROM articles WHERE url = ?`).get(url) as { id: number }).id;
}
const row = (id: number) => store.getArticle(id)!;

test("flagging an idea stores the note, and editing keeps when it was first flagged", async () => {
  const id = article();
  store.recordFeedback(id, { idea: { note: "Three parts on agent evals" } });
  const first = row(id);
  assert.equal(first.idea, 1);
  assert.equal(first.idea_note, "Three parts on agent evals");
  assert.ok(first.idea_at);

  await new Promise((r) => setTimeout(r, 5));
  store.recordFeedback(id, { idea: { note: null } });
  const edited = row(id);
  assert.equal(edited.idea_note, null);
  assert.equal(edited.idea_at, first.idea_at);

  // Other reactions leave the idea alone.
  store.recordFeedback(id, { rating: 1, saved: true });
  assert.equal(row(id).idea, 1);

  store.recordFeedback(id, { idea: false });
  const cleared = row(id);
  assert.deepEqual([cleared.idea, cleared.idea_at, cleared.idea_note], [0, null, null]);
});

test("the Ideas view and /api/ideas list flagged articles, newest first", async () => {
  const a = article();
  const b = article();
  article(); // never flagged
  studio.createPost(a, null);
  await new Promise((r) => setTimeout(r, 5));
  studio.createPost(b, "My take");

  const view = store.listArticles({ ideas: true, limit: 50 });
  assert.deepEqual(view.rows.map((r) => r.id), [b, a]);

  const ideas = studio.listIdeas();
  assert.deepEqual(ideas.map((i) => i.article_id), [b, a]);
  assert.equal(ideas[0].note, "My take");
  assert.equal(ideas[0].source_title, "https://example.com/");

  // `since` returns only ideas flagged after it.
  assert.deepEqual(studio.listIdeas(ideas[1].flagged_at).map((i) => i.article_id), [b]);
  assert.deepEqual(studio.listIdeas(ideas[0].flagged_at), []);
});

test("ideas survive pruning and a profile reset", () => {
  const kept = article();
  const gone = article();
  studio.createPost(kept, "keep me");
  store.recordFeedback(gone, { rating: 1 });
  store.db.prepare(`UPDATE articles SET fetched_at = '2000-01-01T00:00:00.000Z' WHERE id IN (?, ?)`).run(kept, gone);

  store.pruneArticles(30);
  assert.ok(store.getArticle(kept));
  assert.equal(store.getArticle(gone), undefined);

  store.resetProfile();
  const idea = studio.listIdeas().find((i) => i.article_id === kept);
  assert.equal(idea?.note, "keep me");
  assert.ok(store.listFeedback().some((f) => f.idea === 1));
});

test("an idea outlives its article", () => {
  const id = article();
  const url = row(id).url;
  studio.createPost(id, null);
  store.db.prepare(`DELETE FROM articles WHERE id = ?`).run(id);
  const idea = studio.listIdeas().find((i) => i.url === url);
  assert.equal(idea?.article_id, null);
  assert.equal(idea?.title, `Post ${n}`);
});
