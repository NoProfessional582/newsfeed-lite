import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { requestSecurity } from "../src/request-security.ts";

// A throwaway database, so the real one in data/ is never touched. Set before db.ts loads.
const dir = mkdtempSync(join(tmpdir(), "newsfeed-studio-"));
process.env.NEWSFEED_DATA_DIR = dir;
const { db, insertSource, insertArticle, recordFeedback } = await import("../src/db.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
const source = insertSource("https://example.com/");
function article(sourceId = source.id): number {
  const url = `https://example.com/studio-${++n}`;
  insertArticle({
    source_id: sourceId, url, title: `Studio ${n}`, excerpt: `Excerpt ${n}`, image_path: null, image_url: null,
    author: null, published_at: "2026-10-01T00:00:00.000Z", categories: null,
  });
  return (db.prepare(`SELECT id FROM articles WHERE url = ?`).get(url) as { id: number }).id;
}
const urlOf = (id: number) => (db.prepare(`SELECT url FROM articles WHERE id = ?`).get(id) as { url: string }).url;

// Ideas flagged before Studio existed. They're written before studio/store.ts loads, so the
// migration has something to copy.
const legacyWithNote = article();
const legacyPlain = article();
recordFeedback(legacyWithNote, { idea: { note: "Three parts on agent evals" } });
recordFeedback(legacyPlain, { idea: { note: null } });
db.prepare(`UPDATE feedback SET idea_at = '2026-09-01T10:00:00.000Z' WHERE url = ?`).run(urlOf(legacyWithNote));

const studio = await import("../src/studio/store.ts");
const { archivePosted } = await import("../src/studio/archive.ts");
const { studioRoutes } = await import("../src/studio/routes.ts");

const app = new Hono().route("/api/studio", studioRoutes);
const secureApp = new Hono()
  .use("*", requestSecurity(new Set(["localhost:3000"])))
  .route("/api/studio", studioRoutes);
const call = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** Moves an article's post through the stages with valid input, to the given stage. */
function postAt(articleId: number, stage: "angle" | "draft" | "approved" | "posted"): number {
  const { post } = studio.createPost(articleId, null);
  studio.moveToAngle(post.id, { type: "commentary", audience: "Hiring managers", take: "Agents need evals" });
  if (stage === "angle") return post.id;
  studio.addManualAngle(post.id, { title: "Evals first", hook: "Most teams ship agents blind.", outline: "- why\n- how" });
  const angle = studio.getPostDetail(post.id).angles[0];
  studio.approveAngle(post.id, angle.id);
  if (stage === "draft") return post.id;
  studio.saveDraft(post.id, "Draft text about evals");
  studio.approveDraft(post.id);
  if (stage === "approved") return post.id;
  studio.markPosted(post.id, null);
  return post.id;
}

test("migration copies flagged ideas once", () => {
  const rows = studio.listIdeas();
  const withNote = rows.find((r) => r.article_id === legacyWithNote);
  assert.ok(withNote, "the flagged article became an idea");
  assert.equal(withNote.note, "Three parts on agent evals");
  assert.equal(withNote.title, "Studio 1");
  assert.equal(withNote.source_title, "https://example.com/");
  assert.equal(withNote.flagged_at, "2026-09-01T10:00:00.000Z");
  assert.ok(rows.some((r) => r.article_id === legacyPlain));

  const posts = db.prepare(`SELECT status FROM studio_posts WHERE article_url IN (?, ?)`).all(urlOf(legacyWithNote), urlOf(legacyPlain));
  assert.deepEqual(posts.map((p) => (p as { status: string }).status), ["idea", "idea"]);

  // Running it again does nothing, even once the copies are gone.
  db.prepare(`DELETE FROM studio_posts WHERE article_url IN (?, ?)`).run(urlOf(legacyWithNote), urlOf(legacyPlain));
  assert.equal(studio.migrateIdeas(), 0);
  assert.equal(studio.listIdeas().filter((r) => r.article_id === legacyPlain).length, 0);
});

test("the lightbulb makes one active post per article, and a deleted idea clears the flag", () => {
  const id = article();
  const first = studio.createPost(id, "a note");
  const again = studio.createPost(id, null);
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.post.id, first.post.id);
  assert.equal(first.post.status, "idea");

  studio.deletePost(first.post.id);
  assert.equal(studio.listPosts(false).some((p) => p.id === first.post.id), false);
  const flag = db.prepare(`SELECT idea FROM feedback WHERE url = ?`).get(urlOf(id)) as { idea: number };
  assert.equal(flag.idea, 0);
});

test("Idea to Angle needs a type, an audience and a take", () => {
  const id = article();
  const { post } = studio.createPost(id, null);
  assert.throws(() => studio.moveToAngle(post.id, { type: "commentary", audience: "Hiring managers" }), /take/);
  assert.equal(studio.getPostDetail(post.id).status, "idea");

  studio.updatePost(post.id, { take: "Evals matter more than prompts" });
  // The type and audience still aren't set, so the move fails until they are.
  assert.throws(() => studio.moveToAngle(post.id, { type: "experience" }), /audience/);
  assert.equal(studio.getPostDetail(post.id).status, "idea");

  studio.moveToAngle(post.id, { type: "experience", audience: "Potential customers" });
  assert.equal(studio.getPostDetail(post.id).status, "angle");
});

test("approve-angle needs a real angle and moves to Draft", () => {
  const id = article();
  const postId = postAt(id, "angle");
  assert.throws(() => studio.approveAngle(postId, 99999), (e: Error) => /No such angle/.test(e.message));
  assert.equal(studio.getPostDetail(postId).status, "angle");

  studio.addManualAngle(postId, { title: "Evals", hook: "Hook line", outline: "- one" });
  const angle = studio.getPostDetail(postId).angles[0];
  studio.approveAngle(postId, angle.id, "Edited angle text");
  const detail = studio.getPostDetail(postId);
  assert.equal(detail.status, "draft");
  assert.equal(detail.angle, "Edited angle text");
  assert.ok(detail.angle_approved_at);
});

test("approve-draft needs a draft; back clears the gate it undoes and keeps the data", () => {
  const id = article();
  const postId = postAt(id, "draft");
  assert.throws(() => studio.approveDraft(postId), /draft/i);

  studio.saveDraft(postId, "The draft");
  studio.approveDraft(postId);
  let post = studio.getPostDetail(postId);
  assert.equal(post.status, "approved");
  assert.ok(post.draft_approved_at);

  studio.backOne(postId);
  post = studio.getPostDetail(postId);
  assert.equal(post.status, "draft");
  assert.equal(post.draft_approved_at, null);
  assert.equal(post.draft, "The draft");
  assert.ok(post.angle_approved_at, "the angle gate stays passed");

  studio.backOne(postId);
  post = studio.getPostDetail(postId);
  assert.equal(post.status, "angle");
  assert.equal(post.angle_approved_at, null);
  assert.ok(post.angle, "the angle text is kept");

  studio.backOne(postId);
  assert.equal(studio.getPostDetail(postId).status, "idea");
  assert.throws(() => studio.backOne(postId), /Idea/);
});

test("the request guard rejects body-less writes and accepts JSON for approve-draft", async () => {
  const postId = postAt(article(), "draft");
  studio.saveDraft(postId, "Ready to approve");
  const path = `/api/studio/posts/${postId}/approve-draft`;
  const secureCall = (body?: string, contentType?: string) => secureApp.request(path, {
    method: "POST",
    headers: { host: "localhost:3000", ...(contentType ? { "content-type": contentType } : {}) },
    body,
  });

  assert.equal((await secureCall()).status, 415);
  const accepted = await secureCall("{}", "application/json");
  assert.equal(accepted.status, 200);
  const jobId = (db.prepare(`SELECT id FROM studio_jobs WHERE post_id = ? ORDER BY id DESC LIMIT 1`).get(postId) as { id: number }).id;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const job = db.prepare(`SELECT status FROM studio_jobs WHERE id = ?`).get(jobId) as { status: string };
    if (job.status !== "running") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.notEqual((db.prepare(`SELECT status FROM studio_jobs WHERE id = ?`).get(jobId) as { status: string }).status, "running");
});

test("approving keeps the approved text in history", () => {
  const id = article();
  const postId = postAt(id, "draft");
  studio.saveDraft(postId, "First");
  studio.updatePost(postId, { draft: "Hand edited after saving" });
  studio.approveDraft(postId);
  const versions = studio.getPostDetail(postId).versions;
  assert.equal(versions[0].text, "Hand edited after saving");
  assert.equal(versions[0].author, "you");
});

test("archiving: old posts archive, new ones don't, and unarchive restarts the clock", () => {
  const oldPost = postAt(article(), "posted");
  const newPost = postAt(article(), "posted");
  db.prepare(`UPDATE studio_posts SET posted_at = ? WHERE id = ?`).run(new Date(Date.now() - 20 * 86_400_000).toISOString(), oldPost);

  assert.equal(archivePosted(14), 1);
  assert.ok(studio.getPostDetail(oldPost).archived_at);
  assert.equal(studio.getPostDetail(newPost).archived_at, null);
  assert.ok(studio.listPosts(true).some((p) => p.id === oldPost));
  assert.ok(!studio.listPosts(false).some((p) => p.id === oldPost));

  studio.unarchive(oldPost);
  const back = studio.getPostDetail(oldPost);
  assert.equal(back.archived_at, null);
  assert.equal(back.status, "posted");
  assert.equal(archivePosted(14), 0, "the reset posted_at keeps it on the board");
  assert.throws(() => studio.unarchive(oldPost), /isn't archived/);
});

test("an archived post is read-only until it's unarchived, and flagging again makes a new post", () => {
  const id = article();
  const postId = postAt(id, "posted");
  db.prepare(`UPDATE studio_posts SET posted_at = ? WHERE id = ?`).run("2000-01-01T00:00:00.000Z", postId);
  archivePosted(14);
  assert.throws(() => studio.updatePost(postId, { note: "x" }), /unarchive/);
  assert.throws(() => studio.backOne(postId), /unarchive/);

  const fresh = studio.createPost(id, null);
  assert.equal(fresh.created, true);
  assert.notEqual(fresh.post.id, postId);
});

test("settings are checked, stored, and merged over the defaults", () => {
  const defaults = studio.getSettings();
  assert.equal(defaults.archiveDays, 14);
  assert.deepEqual(defaults.lengthTarget, { min: 1000, max: 1400 });
  assert.deepEqual(defaults.audiences.map((a) => a.name), ["Hiring managers", "Potential customers"]);

  assert.throws(() => studio.putSettings({ archiveDays: 0 }), /archiveDays/);
  assert.throws(() => studio.putSettings({ provider: "gpt" }), /provider/);
  assert.throws(() => studio.putSettings({ nope: 1 }), /Unknown setting/);
  assert.throws(() => studio.putSettings({ lengthTarget: { min: 1400, max: 1000 } }), /lengthTarget/);

  const saved = studio.putSettings({ aboutMe: "I build things", models: { claude: "sonnet" } });
  assert.equal(saved.aboutMe, "I build things");
  assert.equal(saved.models.claude, "sonnet");
  assert.equal(saved.models.agy, null, "unsent models keep their defaults");
  assert.equal(studio.getSettings().aboutMe, "I build things");
});

test("routes map rule breaks to HTTP status codes", async () => {
  const id = article();
  const created = await call("POST", "/api/studio/posts", { article_id: id });
  assert.equal(created.status, 201);
  const post = (await created.json()) as { id: number; status: string };
  assert.equal(post.status, "idea");
  assert.equal((await call("POST", "/api/studio/posts", { article_id: id })).status, 200);

  assert.equal((await call("POST", "/api/studio/posts", { article_id: "x" })).status, 400);
  assert.equal((await call("POST", "/api/studio/posts", { article_id: 999999 })).status, 404);
  assert.equal((await call("GET", "/api/studio/posts/999999")).status, 404);
  assert.equal((await call("POST", `/api/studio/posts/${post.id}/approve-draft`, {})).status, 409);
  assert.equal((await call("POST", `/api/studio/posts/${post.id}/angles/manual`, { title: "", hook: "h", outline: "o" })).status, 400);
  assert.equal((await call("POST", `/api/studio/posts/${post.id}/to-angle`, { type: "commentary", audience: "Nobody" })).status, 400);

  const moved = await call("POST", `/api/studio/posts/${post.id}/to-angle`, {
    type: "commentary", audience: "Hiring managers", take: "Take",
  });
  assert.equal(moved.status, 200);
  assert.equal(((await moved.json()) as { status: string }).status, "angle");

  const tooLong = await call("PATCH", `/api/studio/posts/${post.id}`, { note: "x".repeat(2001) });
  assert.equal(tooLong.status, 400);
  assert.equal((await call("PATCH", `/api/studio/posts/${post.id}`, { draft: "text" })).status, 409);
  assert.equal((await call("PATCH", `/api/studio/posts/${post.id}`, { bogus: 1 })).status, 400);

  const settings = await call("GET", "/api/studio/settings");
  assert.equal(((await settings.json()) as { provider: string }).provider, "agy");
  assert.equal((await call("PUT", "/api/studio/settings", { archiveDays: 400 })).status, 400);
});

test("the draft retry route refuses before Draft, and once a draft exists", async () => {
  // No job is started here: these calls are all refused before a CLI would run.
  const id = article();
  const { post } = studio.createPost(id, null);
  studio.moveToAngle(post.id, { type: "commentary", audience: "Hiring managers", take: "Take" });
  assert.equal((await call("POST", `/api/studio/posts/${post.id}/draft`, {})).status, 409);
  studio.addManualAngle(post.id, { title: "Retry", hook: "Hook.", outline: "- one" });
  studio.approveAngle(post.id, studio.getPostDetail(post.id).angles[0].id);
  studio.saveDraft(post.id, "Some draft");
  const refused = await call("POST", `/api/studio/posts/${post.id}/draft`, {});
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /revise/);
  assert.equal((await call("POST", "/api/studio/posts/999999/draft", {})).status, 404);
});
