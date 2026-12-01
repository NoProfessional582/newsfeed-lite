import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";

// Studio phase 4: positions, post embeddings, search, the posted-before check, the fetch warning and
// stored job instructions. Every AI call goes to the fake CLIs, and no test loads the embedding model:
// vectors are hand-made, and the embedder hook is left unset.
const dir = mkdtempSync(join(tmpdir(), "newsfeed-studio-memory-"));
process.env.NEWSFEED_DATA_DIR = dir;
// Job temp folders are named by job id, and ids restart in every test file, so this file gets its own
// temp root. Otherwise a parallel test file could see this file's folders as its own leftovers.
process.env.TMPDIR = dir;
process.env.TEMP = dir;
process.env.TMP = dir;
const { db, insertSource, insertArticle } = await import("../src/db.ts");

process.env.NEWSFEED_AGY_BIN = fileURLToPath(new URL("./fixtures/fake-agy.js", import.meta.url));
process.env.FAKE_AGY_LOG = join(dir, "calls.jsonl");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const studio = await import("../src/studio/store.ts");
const { studioRoutes } = await import("../src/studio/routes.ts");
const runner = await import("../src/studio/runner.ts");
const { rankPosts } = await import("../src/studio/search.ts");
const { findSimilarPost, DUPLICATE_SIMILARITY } = await import("../src/studio/similar.ts");
const { pendingEmbeddings, saveEmbedding } = await import("../src/db.ts");
const { RELATED_FLOOR, scoreMatch } = await import("../src/relevance.ts");

const app = new Hono().route("/api/studio", studioRoutes);
const call = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

let n = 0;
const source = insertSource("https://example.com/");
function article(): number {
  const url = `https://example.com/memory-${++n}`;
  insertArticle({
    source_id: source.id, url, title: `Memory article ${n}`, excerpt: `Excerpt ${n}`, image_path: null, image_url: null,
    author: null, published_at: "2026-10-01T00:00:00.000Z", categories: null,
  });
  return (db.prepare(`SELECT id FROM articles WHERE url = ?`).get(url) as { id: number }).id;
}

/** A post moved to the given stage with valid input. Only the test that needs a job starts one. */
function postAt(articleId: number, stage: "angle" | "draft" | "approved", take = "Agents need evals before launch"): number {
  const { post } = studio.createPost(articleId, null);
  studio.moveToAngle(post.id, { type: "commentary", audience: "Hiring managers", take });
  if (stage === "angle") return post.id;
  studio.addManualAngle(post.id, { title: "Evals first", hook: "Most teams ship agents blind.", outline: "- why\n- how" });
  studio.approveAngle(post.id, studio.getPostDetail(post.id).angles[0].id);
  if (stage === "draft") return post.id;
  studio.saveDraft(post.id, "Draft text about evals");
  return post.id;
}

/** Sets the fake CLIs' mode together. */
function setAgyMode(mode: string | undefined) {
  if (mode === undefined) delete process.env.FAKE_AGY_MODE;
  else process.env.FAKE_AGY_MODE = mode;
}

interface JobRow {
  id: number;
  status: string;
  kind: string;
  instruction: string | null;
  angle_id: number | null;
}
const jobRow = (id: number) => db.prepare(`SELECT * FROM studio_jobs WHERE id = ?`).get(id) as unknown as JobRow;

/** Waits until a job leaves `running`. */
async function waitForJob(id: number): Promise<JobRow> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const row = jobRow(id);
    if (row.status !== "running") return row;
    if (Date.now() > deadline) throw new Error(`job ${id} still running`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Waits until no job runs on a post, so the next step starts from a settled post. */
async function settle(postId: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (studio.getPostDetail(postId).running_jobs.length) {
    if (Date.now() > deadline) throw new Error("jobs still running");
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A fixed vector, normalised, so dot products are easy to reason about. */
function vec(...values: number[]): Float32Array {
  const norm = Math.hypot(...values);
  return new Float32Array(values.map((v) => v / norm));
}

// ─── Positions ──────────────────────────────────────────────────────────────

test("approving a draft starts a positions job; its suggestions are kept, and accepting one adds it to About me", async () => {
  studio.putSettings({ aboutMe: "Ran an AI platform team for six years." });
  setAgyMode("ok");
  const postId = postAt(article(), "draft");
  studio.saveDraft(postId, "Draft text for the approval");
  const res = await call("POST", `/api/studio/posts/${postId}/approve-draft`);
  assert.equal(res.status, 200);
  const started = ((await res.json()) as { running_jobs: { kind: string }[] }).running_jobs;
  assert.deepEqual(started.map((j) => j.kind), ["positions"], "the positions job starts with the approval");

  await settle(postId);
  const detail = studio.getPostDetail(postId);
  assert.equal(detail.status, "approved");
  assert.deepEqual(detail.position_suggestions, ["I treat evals as the release gate."]);
  const job = detail.latest_jobs.find((j) => j.kind === "positions");
  assert.equal(job?.status, "done");

  const accepted = await call("POST", "/api/studio/positions/accept", { post_id: postId, text: "I treat evals as the release gate." });
  assert.equal(accepted.status, 200);
  assert.deepEqual(((await accepted.json()) as { position_suggestions: string[] }).position_suggestions, []);
  assert.equal(studio.getSettings().aboutMe, "Ran an AI platform team for six years.\n- I treat evals as the release gate.");
});

test("dismissing a suggestion removes it without touching About me", async () => {
  studio.putSettings({ aboutMe: "Before" });
  const postId = postAt(article(), "approved");
  studio.setSuggestions(postId, ["First view", "Second view"]);

  const res = await call("POST", `/api/studio/posts/${postId}/positions/dismiss`, { text: "First view" });
  assert.equal(res.status, 200);
  assert.deepEqual(studio.getPostDetail(postId).position_suggestions, ["Second view"]);
  assert.equal(studio.getSettings().aboutMe, "Before");

  // Dismissing again is harmless.
  assert.equal((await call("POST", `/api/studio/posts/${postId}/positions/dismiss`, { text: "First view" })).status, 200);
  assert.equal((await call("POST", `/api/studio/posts/${postId}/positions/dismiss`, { text: "" })).status, 400);
});

test("accepting a suggestion the post doesn't have is refused, and About me is left alone", async () => {
  studio.putSettings({ aboutMe: "Stays put" });
  const postId = postAt(article(), "approved");
  studio.setSuggestions(postId, ["Only one"]);
  const res = await call("POST", "/api/studio/positions/accept", { post_id: postId, text: "Not on this post" });
  assert.equal(res.status, 404);
  assert.equal(studio.getSettings().aboutMe, "Stays put");
  assert.deepEqual(studio.getPostDetail(postId).position_suggestions, ["Only one"]);
});

test("a failed positions job leaves the post's stage alone and shows no suggestions", async () => {
  setAgyMode("fail");
  try {
    const postId = postAt(article(), "draft");
    studio.saveDraft(postId, "A draft that is approved though the job fails");
    studio.approveDraft(postId);
    const { startJob } = runner;
    const jobId = startJob(postId, "positions", "agy");
    const row = await waitForJob(jobId);
    assert.equal(row.status, "failed");
    const detail = studio.getPostDetail(postId);
    assert.equal(detail.status, "approved", "the stage is unchanged");
    assert.ok(detail.draft_approved_at);
    assert.deepEqual(detail.position_suggestions, []);
    assert.equal(detail.draft, "A draft that is approved though the job fails");
  } finally {
    setAgyMode(undefined);
  }
});

// ─── Embeddings for posts ───────────────────────────────────────────────────

const pendingText = (postId: number) => {
  const job = pendingEmbeddings(100_000).find((j) => j.table === "studio_posts" && j.key === postId);
  return job?.text ?? null;
};

test("a post is embedded by its approved draft, else its title with the angle, else its title with the take", () => {
  const id = article();
  const postId = postAt(id, "angle", "Evals are the real product");
  assert.equal(pendingText(postId), `Memory article ${n}\nEvals are the real product`, "no angle yet: title and take");

  // Approving the angle clears the vector, so the post is pending with the angle text.
  studio.addManualAngle(postId, { title: "Evals", hook: "Hook line", outline: "- one" });
  studio.approveAngle(postId, studio.getPostDetail(postId).angles.at(-1)!.id, "The approved angle text");
  assert.equal(pendingText(postId), `Memory article ${n}\nThe approved angle text`);

  // Approving the draft switches the text to the draft.
  studio.saveDraft(postId, "The approved draft");
  studio.approveDraft(postId);
  assert.equal(pendingText(postId), "The approved draft");
});

test("a stored vector is cleared when the angle or draft is approved, so the new text is embedded", () => {
  const postId = postAt(article(), "angle", "Take one");
  saveEmbedding({ table: "studio_posts", key: postId, title: "", excerpt: null, categories: null, text: null }, vec(1, 0, 0));
  assert.equal(pendingText(postId), null, "a post with a vector isn't pending");

  studio.addManualAngle(postId, { title: "T", hook: "H", outline: "- o" });
  studio.approveAngle(postId, studio.getPostDetail(postId).angles.at(-1)!.id);
  assert.notEqual(pendingText(postId), null, "approving the angle invalidated the vector");

  saveEmbedding({ table: "studio_posts", key: postId, title: "", excerpt: null, categories: null, text: null }, vec(0, 1, 0));
  studio.saveDraft(postId, "Draft to approve");
  studio.approveDraft(postId);
  assert.equal(pendingText(postId), "Draft to approve", "approving the draft invalidated it again");
});

test("editing the take before an angle is approved invalidates the stored vector", () => {
  const postId = postAt(article(), "angle", "First take");
  saveEmbedding({ table: "studio_posts", key: postId, title: "", excerpt: null, categories: null, text: null }, vec(1, 1, 0));
  assert.equal(pendingText(postId), null);
  studio.updatePost(postId, { take: "A changed take" });
  assert.equal(pendingText(postId), `Memory article ${n}\nA changed take`);
});

// ─── Studio search: shared scoring with hand-made vectors ───────────────────

type Row = Parameters<typeof rankPosts>[0][number];
const row = (id: number, title: string, embedding: Float32Array | null, extra: Partial<Row> = {}): Row => ({
  id,
  article_title: title,
  take: null,
  angle: null,
  draft: null,
  status: "approved",
  archived_at: null,
  posted_at: null,
  draft_approved_at: null,
  embedding,
  ...extra,
});

test("search scores a keyword match in the title above an equal meaning match, and keeps archived posts flagged", () => {
  const q = "graphics cards";
  const qv = vec(1, 0);
  const rows = [
    row(1, "Quiet ordinary headline", vec(1, 0.5)),                  // sim ~0.894
    row(2, "Graphics cards get dearer", vec(1, 0.5)),                 // same vector, title words
    row(3, "Old news about Graphics cards", vec(1, 0.5), { archived_at: "2026-01-01T00:00:00.000Z", status: "posted" }),
  ];
  const hits = rankPosts(rows, q, qv);
  // Both title matches (2 and 3) beat the meaning-only post (1), which has no boost.
  assert.deepEqual(hits.slice(0, 2).map((h) => h.id).sort(), [2, 3]);
  assert.equal(hits[2].id, 1);
  const top = hits.find((h) => h.id === 2)!;
  assert.ok(Math.abs(top.score - (vec(1, 0.5)[0] * qv[0] + vec(1, 0.5)[1] * qv[1] + 0.3)) < 1e-6, "title boost is 0.3");
  assert.equal(top.reason, null, "its words match, so there's no 'related' reason");
  assert.equal(hits.find((h) => h.id === 3)?.archived, true, "archived posts are flagged");
  assert.equal(hits.find((h) => h.id === 1)?.archived, false);
});

test("search keeps meaning-only matches only above the floor, and marks them as related", () => {
  const qv = vec(1, 0);
  const weak = row(1, "Unrelated title", vec(0.3, 1));          // sim ~0.287: below the floor
  const related = row(2, "Unrelated title too", vec(0.45, 0.9)); // sim ~0.447: above the floor
  const hits = rankPosts([weak, related], "gpu", qv);
  assert.deepEqual(hits.map((h) => h.id), [2]);
  assert.equal(hits[0].reason, "Related to your search");
  assert.ok(RELATED_FLOOR === 0.4);
});

test("a keyword match in the draft or angle counts without the model, and the fallback ignores meaning", () => {
  const rows = [
    row(1, "Title one", null, { draft: "Long draft mentioning the Vector database" }),
    row(2, "Title two", vec(1, 0)),                // only meaning, and no model here
  ];
  const hits = rankPosts(rows, "vector database", null);
  assert.deepEqual(hits.map((h) => h.id), [1]);
  assert.equal(hits[0].reason, null);
  assert.ok(hits[0].snippet.includes("Vector database"));
});

test("scoreMatch: a match needs words or similarity above the floor, and the boosts stack by place", () => {
  assert.equal(scoreMatch(0.39, false, false), null);
  assert.equal(scoreMatch(0.4, false, false)?.reason, "Related to your search");
  assert.equal(scoreMatch(0, false, true)?.score, 0.15);
  assert.equal(scoreMatch(0.2, true, true)?.score, 0.5);
});

test("GET /posts?q searches the board and the archive, and works without the model", async () => {
  const id = article();
  const postId = postAt(id, "angle");
  studio.updatePost(postId, { take: "zebra-token in the take" });
  const res = await call("GET", "/api/studio/posts?q=zebra-token");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { semantic: boolean; results: { id: number; archived: boolean }[] };
  assert.equal(body.semantic, false, "no embedder is set in tests, so this is keyword search");
  // The take isn't in the searched text, so nothing matches; the title is searched instead.
  assert.deepEqual(body.results.map((r) => r.id), []);

  const titled = article();
  const titledPost = postAt(titled, "angle");
  const titleWord = (db.prepare(`SELECT article_title FROM studio_posts WHERE id = ?`).get(titledPost) as { article_title: string })
    .article_title;
  const hit = (await (await call("GET", `/api/studio/posts?q=${encodeURIComponent(titleWord)}`)).json()) as {
    results: { id: number }[];
  };
  assert.ok(hit.results.some((r) => r.id === titledPost));
});

// ─── Posted-before check ────────────────────────────────────────────────────

test("the closest approved or posted post at or above the threshold is returned, excluding the post itself", () => {
  assert.equal(DUPLICATE_SIMILARITY, 0.75);
  const base = { take: null, angle: null, draft: null, archived_at: null, posted_at: null, draft_approved_at: null } as const;
  const candidates = [
    { ...base, id: 1, article_title: "Self", status: "approved" as const, embedding: vec(1, 0) },          // excluded
    { ...base, id: 2, article_title: "Idea only", status: "idea" as const, embedding: vec(1, 0) },         // idea: never
    { ...base, id: 3, article_title: "Close enough", status: "approved" as const, embedding: vec(0.8, 0.6) }, // 0.8
    { ...base, id: 4, article_title: "Too far", status: "posted" as const, embedding: vec(0.7, 0.71) },   // ~0.70
    { ...base, id: 5, article_title: "Archived one", status: "posted" as const, archived_at: "2026-01-01T00:00:00.000Z",
      posted_at: "2026-01-01T00:00:00.000Z", embedding: vec(0.9, 0.44) },                                   // ~0.9
  ];
  const hit = findSimilarPost(vec(1, 0), candidates, 1);
  assert.ok(hit);
  assert.equal(hit.id, 5, "the best of the close ones wins");
  assert.equal(hit.posted_at, "2026-01-01T00:00:00.000Z");

  // Only the far and idea posts remain: nothing reaches the threshold.
  assert.equal(findSimilarPost(vec(1, 0), candidates.filter((c) => c.id === 2 || c.id === 4), 1), null);
  // A post exactly at the threshold counts (an identical vector gives exactly 1, so no rounding).
  const exact = [{ ...base, id: 9, article_title: "At", status: "approved" as const, embedding: vec(1, 0) }];
  assert.equal(findSimilarPost(vec(1, 0), exact, 1, 1)?.id, 9);
  assert.equal(findSimilarPost(vec(1, 0), exact, 1, 1.01), null);
});

test("the posted-before route answers null when no embedder is set, and checks the post exists", async () => {
  const postId = postAt(article(), "angle");
  const res = await call("GET", `/api/studio/posts/${postId}/similar?text=${encodeURIComponent("Some angle")}`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { similar_post: null });
  assert.equal((await call("GET", "/api/studio/posts/999999/similar?text=x")).status, 404);
  assert.equal((await call("GET", `/api/studio/posts/${postId}/similar`)).status, 400);
});

// ─── Board fetch warning ────────────────────────────────────────────────────

/** Inserts a finished job directly, so the warning logic can be tested without a CLI. */
function addJob(postId: number, kind: string, provider: string, status: string, fetched: number | null) {
  db.prepare(`INSERT INTO studio_jobs (post_id, kind, provider, status, fetched) VALUES (?, ?, ?, ?, ?)`).run(
    postId,
    kind,
    provider,
    status,
    fetched,
  );
}

test("fetch_warning: a latest angles or draft read that failed shows on the board, and a later good read clears it", () => {
  const failedRead = postAt(article(), "angle");
  addJob(failedRead, "angles", "agy", "done", 0);

  const laterGood = postAt(article(), "angle");
  addJob(laterGood, "angles", "agy", "done", 0);
  addJob(laterGood, "angles", "claude", "done", 1);

  const failedJob = postAt(article(), "angle");
  addJob(failedJob, "angles", "agy", "failed", null); // a crash says nothing about the article

  const draftRead = postAt(article(), "angle");
  addJob(draftRead, "draft", "codex", "done", 0);

  const board = new Map(studio.listPosts(false).map((p) => [p.id, p.fetch_warning]));
  assert.equal(board.get(failedRead), true);
  assert.equal(board.get(laterGood), false);
  assert.equal(board.get(failedJob), false);
  assert.equal(board.get(draftRead), true);
  assert.equal(studio.getPostDetail(failedRead).fetch_warning, true);
});

// ─── Job instructions ───────────────────────────────────────────────────────

test("a refine and a revise store their instruction on the job, with the angle a refine works on", async () => {
  setAgyMode("ok");
  const postId = postAt(article(), "angle");
  studio.addManualAngle(postId, { title: "Evals", hook: "Hook line", outline: "- one" });
  const angleId = studio.getPostDetail(postId).angles[0].id;

  const refine = await call("POST", `/api/studio/angles/${angleId}/refine`, { instruction: "make the hook a question", provider: "agy" });
  assert.equal(refine.status, 202);
  const refineJob = ((await refine.json()) as { jobs: number[] }).jobs[0];
  const refined = await waitForJob(refineJob);
  assert.equal(refined.status, "done");
  assert.equal(refined.instruction, "make the hook a question");
  assert.equal(refined.angle_id, angleId);

  await settle(postId);
  studio.approveAngle(postId, angleId);
  studio.saveDraft(postId, "Draft to revise");
  const revise = await call("POST", `/api/studio/posts/${postId}/revise`, { instruction: "cut the second paragraph", provider: "agy" });
  assert.equal(revise.status, 202);
  const reviseJob = await waitForJob(((await revise.json()) as { jobs: number[] }).jobs[0]);
  assert.equal(reviseJob.instruction, "cut the second paragraph");
  assert.equal(reviseJob.angle_id, null);
});
