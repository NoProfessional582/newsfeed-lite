import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import type { FetchResult } from "../src/fetcher.ts";

// A throwaway database, so the real one in data/ is never touched. Set before db.ts loads.
const dir = mkdtempSync(join(tmpdir(), "newsfeed-studio-ai-"));
process.env.NEWSFEED_DATA_DIR = dir;
const { db, insertSource, insertArticle } = await import("../src/db.ts");

// Every AI call in these tests goes to the fake CLI, never to agy.
process.env.NEWSFEED_AGY_BIN = fileURLToPath(new URL("./fixtures/fake-agy.js", import.meta.url));
const callLog = join(dir, "calls.jsonl");
process.env.FAKE_AGY_LOG = callLog;
// The Claude and Codex fakes too, so no test ever reaches a real model.
process.env.NEWSFEED_CLAUDE_BIN = fileURLToPath(new URL("./fixtures/fake-claude.js", import.meta.url));
process.env.NEWSFEED_CODEX_BIN = fileURLToPath(new URL("./fixtures/fake-codex.js", import.meta.url));
const claudeCallLog = join(dir, "claude-calls.jsonl");
const codexCallLog = join(dir, "codex-calls.jsonl");
process.env.FAKE_CLAUDE_LOG = claudeCallLog;
process.env.FAKE_CODEX_LOG = codexCallLog;

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const studio = await import("../src/studio/store.ts");
const { buildAgyArgs, parseAgyOutput, getProvider } = await import("../src/studio/providers.ts");
const { buildPrompt, OUTPUT } = await import("../src/studio/prompts.ts");
const { ARTICLE_TEXT_MAX, articleTextFor, clipParagraphs, fetchArticleText } = await import("../src/studio/article.ts");
const { HostLimitError } = await import("../src/fetcher.ts");
const runner = await import("../src/studio/runner.ts");
const { studioRoutes } = await import("../src/studio/routes.ts");
const { StudioError } = studio;

// Keep existing runner tests fast and offline; dedicated tests below stub specific article text.
runner.runnerHooks.fetchArticleText = async () => null;

const app = new Hono().route("/api/studio", studioRoutes);
const call = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

let n = 0;
const source = insertSource("https://example.com/");
function article(feedText: string | null = null): number {
  const url = `https://example.com/ai-${++n}`;
  insertArticle({
    source_id: source.id, url, title: `AI article ${n}`, excerpt: `Excerpt ${n}`, image_path: null, image_url: null,
    author: null, published_at: "2026-10-01T00:00:00.000Z", categories: null, feed_text: feedText,
  });
  return (db.prepare(`SELECT id FROM articles WHERE url = ?`).get(url) as { id: number }).id;
}

/** A post moved to the given stage with valid input. */
function postAt(articleId: number, stage: "angle" | "draft"): number {
  const { post } = studio.createPost(articleId, null);
  studio.moveToAngle(post.id, { type: "commentary", audience: "Hiring managers", take: "Agents need evals before launch" });
  if (stage === "angle") return post.id;
  studio.addManualAngle(post.id, { title: "Evals first", hook: "Most teams ship agents blind.", outline: "- why\n- how" });
  studio.approveAngle(post.id, studio.getPostDetail(post.id).angles[0].id);
  return post.id;
}

/** Sets the fake CLIs' mode together, so a test can run any provider. */
const setMode = (mode: string | undefined) => {
  for (const name of ["FAKE_AGY_MODE", "FAKE_CLAUDE_MODE", "FAKE_CODEX_MODE"]) {
    if (mode === undefined) delete process.env[name];
    else process.env[name] = mode;
  }
};

/** Sets a job timeout directly, since putSettings won't accept one under 30 seconds. */
function setTimeoutSec(sec: number): void {
  db.prepare(`INSERT OR REPLACE INTO studio_settings (key, value) VALUES ('jobTimeoutSec', ?)`).run(JSON.stringify(sec));
}

interface JobRow {
  id: number;
  status: string;
  fetched: number | null;
  source_summary: string | null;
  error: string | null;
  finished_at: string | null;
}
const jobRow = (id: number) => db.prepare(`SELECT * FROM studio_jobs WHERE id = ?`).get(id) as unknown as JobRow;

/** Waits for a job to leave `running`. */
async function waitForJob(id: number): Promise<JobRow> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const row = jobRow(id);
    if (row.status !== "running") return row;
    if (Date.now() > deadline) throw new Error(`job ${id} still running`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Temp folders a job left behind. The runner names each one after its job id. */
function leftoverFolders(jobId: number): string[] {
  if (!existsSync(runner.TEMP_ROOT)) return [];
  return readdirSync(runner.TEMP_ROOT).filter((name) => name.startsWith(`job-${jobId}-`));
}

/** The last call the fake CLI logged. */
function lastCall(): { args: string[]; cwd: string; prompt: string } {
  const lines = readFileSync(callLog, "utf8").trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

const SCHEMA = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };

test("agy argv: schema, optional model, and the prompt as one -p= argument", () => {
  const withModel = buildAgyArgs(SCHEMA, "gemini-test");
  assert.deepEqual(withModel.slice(0, 4), ["--output-format", "json", "--json-schema", JSON.stringify(SCHEMA)]);
  assert.deepEqual(withModel.slice(4, 6), ["--model", "gemini-test"]);
  assert.equal(withModel.length, 7);
  assert.equal(withModel.at(-1), "-p=Read prompt.md in this folder and follow its instructions exactly.");

  const noModel = buildAgyArgs(SCHEMA, null);
  assert.equal(noModel.includes("--model"), false);
  assert.equal(noModel.length, 5);
});

test("agy output: SUCCESS returns the structured output", () => {
  const out = JSON.stringify({ status: "SUCCESS", result: "", structured_output: { a: "yes" } });
  assert.deepEqual(parseAgyOutput(out, ""), { a: "yes" });
});

test("agy output: other statuses, missing output and non-JSON throw with the tail of the output", () => {
  assert.throws(() => parseAgyOutput(JSON.stringify({ status: "ERROR" }), "Sign-in expired"), /status ERROR.*Sign-in expired/);
  assert.throws(() => parseAgyOutput(JSON.stringify({ status: "SUCCESS" }), ""), /no structured output/);
  assert.throws(() => parseAgyOutput("not json", "x".repeat(10_000)), (e: Error) => {
    // The message keeps the tail of the output, capped at 2 KB.
    return /printed no JSON/.test(e.message) && e.message.length < 2200;
  });
});

test("providers: every provider has an adapter", () => {
  for (const id of ["agy", "claude", "codex"] as const) assert.equal(getProvider(id).id, id);
});

test("prompts carry the profile, audience, pillars, length target and the no-invention rule", () => {
  studio.putSettings({
    aboutMe: "Ran an AI platform team for six years.",
    voiceRules: "Plain words, no hype.",
    lengthTarget: { min: 900, max: 1200 },
  });
  const postId = postAt(article(), "angle");
  const post = studio.getPostDetail(postId);
  const prompt = buildPrompt("angles", { post, settings: studio.getSettings() });

  assert.match(prompt, /Ran an AI platform team for six years/);
  assert.match(prompt, /Plain words, no hype/);
  assert.match(prompt, /Hiring managers: Engineering and product leaders/, "the audience's description, not just its name");
  assert.match(prompt, /AI best practices/);
  assert.match(prompt, /900 to 1200 characters/);
  assert.match(prompt, /HARD RULE: never invent experiences, employers/);
  assert.ok(prompt.includes(post.article_url));
  assert.match(prompt, /What did you think of the article\?/);

  const experience = buildPrompt("draft", {
    post: { ...post, type: "experience", take: "I led the rollout" },
    settings: studio.getSettings(),
  });
  assert.match(experience, /What experience would you like to discuss\?/);
  assert.match(experience, /use only what the author wrote in their answer/);
});

test("the revise prompt contains the author's edited draft and the request", () => {
  const postId = postAt(article(), "draft");
  studio.saveDraft(postId, "Draft as the model wrote it");
  studio.updatePost(postId, { draft: "Draft after my hand edits" });
  const prompt = buildPrompt("revise", {
    post: studio.getPostDetail(postId),
    settings: studio.getSettings(),
    instruction: "Cut the second paragraph",
  });
  assert.ok(prompt.includes("Draft after my hand edits"));
  assert.ok(!prompt.includes("Draft as the model wrote it"));
  assert.ok(prompt.includes("Cut the second paragraph"));
});

test("every output schema is closed: no extra keys, every property required", () => {
  const closed = (s: { type?: string; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: unknown; items?: object }): void => {
    if (s.type === "object") {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual(s.required, Object.keys(s.properties ?? {}));
      for (const child of Object.values(s.properties ?? {})) closed(child as typeof s);
    }
    if (s.items) closed(s.items as typeof s);
  };
  for (const kind of Object.keys(OUTPUT) as (keyof typeof OUTPUT)[]) closed(OUTPUT[kind].json);
});

test("an angles job writes three angles, records the fetch, and removes its temp folder", async () => {
  setMode("ok");
  const postId = postAt(article(), "angle");
  const jobId = runner.startJob(postId, "angles", "agy");
  const job = await waitForJob(jobId);

  assert.equal(job.status, "done");
  assert.equal(job.fetched, 1);
  assert.match(job.source_summary ?? "", /evals/);
  const angles = studio.getPostDetail(postId).angles;
  assert.equal(angles.length, 3);
  assert.deepEqual(angles.map((a) => a.provider), ["agy", "agy", "agy"]);
  assert.equal(angles[0].title, "Evals angle 1");

  const logged = lastCall();
  assert.equal(logged.args.at(-1), "-p=Read prompt.md in this folder and follow its instructions exactly.");
  assert.match(logged.prompt, /HARD RULE/, "the full prompt was written to prompt.md");
  assert.equal(existsSync(logged.cwd), false, "the job's folder was deleted");
  assert.deepEqual(leftoverFolders(jobId), []);
});

test("a failed CLI call records its error and removes its temp folder", async () => {
  setMode("fail");
  const postId = postAt(article(), "angle");
  const jobId = runner.startJob(postId, "angles", "agy");
  const job = await waitForJob(jobId);

  assert.equal(job.status, "failed");
  assert.match(job.error ?? "", /Sign-in expired/);
  assert.equal(studio.getPostDetail(postId).angles.length, 0);
  assert.deepEqual(leftoverFolders(jobId), []);
  setMode(undefined);
});

test("output that isn't JSON fails the job with a message", async () => {
  setMode("badjson");
  const postId = postAt(article(), "angle");
  const job = await waitForJob(runner.startJob(postId, "angles", "agy"));
  assert.equal(job.status, "failed");
  assert.match(job.error ?? "", /printed no JSON/);
  setMode(undefined);
});

test("a job past jobTimeoutSec is killed and recorded as timed out", async () => {
  setMode("hang");
  process.env.FAKE_AGY_PIDFILE = join(dir, "hang.pid");
  setTimeoutSec(3);
  const postId = postAt(article(), "angle");
  const jobId = runner.startJob(postId, "angles", "agy");
  const job = await waitForJob(jobId);

  assert.equal(job.status, "failed");
  assert.match(job.error ?? "", /timed out after 3 s/);
  const pid = Number(readFileSync(join(dir, "hang.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), "the hanging process is gone");
  assert.deepEqual(leftoverFolders(jobId), []);
  setTimeoutSec(300);
  setMode(undefined);
});

test("one job per post (angles excepted), and at most four running at once", async () => {
  setMode("hang");
  setTimeoutSec(3);
  const posts = [article(), article(), article(), article(), article()].map((a) => postAt(a, "angle"));
  const running = posts.slice(0, 4).map((p) => runner.startJob(p, "angles", "agy"));

  assert.throws(() => runner.startJob(posts[0], "angles", "agy"), (e: unknown) => e instanceof StudioError && e.status === 409 && /already/.test(e.message));
  assert.throws(() => runner.startJob(posts[4], "angles", "agy"), (e: unknown) => e instanceof StudioError && e.status === 409 && /busy/.test(e.message));

  for (const id of running) assert.equal((await waitForJob(id)).status, "failed");
  // With the slots free again, the fifth post can start.
  setMode("ok");
  const job = await waitForJob(runner.startJob(posts[4], "angles", "agy"));
  assert.equal(job.status, "done");
  setTimeoutSec(300);
  setMode(undefined);
});

test("a restart marks jobs left running as failed", () => {
  const postId = postAt(article(), "angle");
  db.prepare(`INSERT INTO studio_jobs (post_id, kind, provider, status) VALUES (?, 'angles', 'agy', 'running')`).run(postId);
  const { id } = db.prepare(`SELECT max(id) AS id FROM studio_jobs`).get() as { id: number };

  assert.ok(runner.markOrphanedJobs() >= 1);
  const job = jobRow(id);
  assert.equal(job.status, "failed");
  assert.equal(job.error, "Server restarted");
  assert.ok(job.finished_at);
});

test("refine adds a child angle that records the instruction", async () => {
  setMode("ok");
  const postId = postAt(article(), "angle");
  studio.addManualAngle(postId, { title: "Original", hook: "Hook", outline: "- one" });
  const parent = studio.getPostDetail(postId).angles[0];

  const job = await waitForJob(runner.startJob(postId, "refine", "agy", { angleId: parent.id, instruction: "More concrete" }));
  assert.equal(job.status, "done");
  const child = studio.getPostDetail(postId).angles.find((a) => a.parent_id === parent.id);
  assert.ok(child, "a child angle exists");
  assert.equal(child.title, "Refined evals angle");
  assert.equal(child.instruction, "More concrete");
  assert.equal(child.provider, "agy");
});

test("approving an angle starts a draft job, and the draft is saved as the provider's version", async () => {
  setMode("ok");
  const postId = postAt(article(), "angle");
  studio.addManualAngle(postId, { title: "Evals", hook: "Hook", outline: "- one" });
  const angleId = studio.getPostDetail(postId).angles[0].id;

  const res = await call("POST", `/api/studio/posts/${postId}/approve-angle`, { angle_id: angleId });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { status: string; job_id: number };
  assert.equal(body.status, "draft");
  assert.equal(typeof body.job_id, "number");

  assert.equal((await waitForJob(body.job_id)).status, "done");
  const post = studio.getPostDetail(postId);
  assert.match(post.draft ?? "", /^Most teams ship agents blind/);
  assert.deepEqual(post.hashtags, ["AIagents", "evals"], "the # sign is dropped");
  assert.match(post.first_comment ?? "", /https:\/\/example\.com\/article/);
  assert.equal(post.versions[0].author, "agy");
  const draftJob = post.latest_jobs.find((j) => j.kind === "draft");
  assert.equal(draftJob?.fetched, 1);
  assert.match(draftJob?.source_summary ?? "", /evals/);
});

test("approve-angle with draft:false approves without starting a job", async () => {
  setMode("ok");
  const postId = postAt(article(), "angle");
  studio.addManualAngle(postId, { title: "Manual", hook: "Hook", outline: "- one" });
  const angleId = studio.getPostDetail(postId).angles[0].id;
  const res = await call("POST", `/api/studio/posts/${postId}/approve-angle`, { angle_id: angleId, draft: false });
  const body = (await res.json()) as { status: string; job_id: unknown };
  assert.equal(body.status, "draft");
  assert.equal(body.job_id, null);
  assert.equal(studio.getPostDetail(postId).jobs.length, 0);
});

test("revise saves the hand edit first, then the revised text becomes the draft", async () => {
  setMode("ok");
  const postId = postAt(article(), "draft");
  studio.saveDraft(postId, "First draft");
  studio.updatePost(postId, { draft: "Draft after my hand edits" });

  const jobId = runner.startJob(postId, "revise", "agy", { instruction: "Make it shorter" });
  // The hand edit is saved as a version as soon as the job starts, before the CLI runs.
  assert.equal(studio.getPostDetail(postId).versions[0].text, "Draft after my hand edits");
  assert.equal(studio.getPostDetail(postId).versions[0].author, "you");

  assert.equal((await waitForJob(jobId)).status, "done");
  const post = studio.getPostDetail(postId);
  assert.match(post.draft ?? "", /^Revised:/);
  assert.equal(post.versions[0].author, "agy");
  assert.equal(post.versions[0].instruction, "Make it shorter");
  assert.ok(lastCall().prompt.includes("Draft after my hand edits"));
});

test("routes refuse bad providers, long instructions and wrong stages before anything starts", async () => {
  setMode("ok");
  const idea = studio.createPost(article(), null).post;
  const ideaRes = await call("POST", `/api/studio/posts/${idea.id}/angles`, { providers: ["gpt"] });
  assert.equal(ideaRes.status, 400);
  assert.equal(studio.getPostDetail(idea.id).status, "idea", "a refused request doesn't move the post");

  const two = await call("POST", `/api/studio/posts/${idea.id}/angles`, { providers: ["agy", "agy"] });
  assert.equal(two.status, 400);

  const angleId = (() => {
    const postId = postAt(article(), "angle");
    studio.addManualAngle(postId, { title: "T", hook: "H", outline: "- o" });
    return studio.getPostDetail(postId).angles[0].id;
  })();
  const longRes = await call("POST", `/api/studio/angles/${angleId}/refine`, { instruction: "x".repeat(1001) });
  assert.equal(longRes.status, 400);

  const notDraft = await call("POST", `/api/studio/posts/${idea.id}/revise`, { instruction: "shorter" });
  assert.equal(notDraft.status, 409);
});

test("the angles route moves an idea to Angle and starts one job, answering 202", async () => {
  setMode("ok");
  const created = await call("POST", "/api/studio/posts", { article_id: article() });
  const post = (await created.json()) as { id: number };
  const res = await call("POST", `/api/studio/posts/${post.id}/angles`, {
    type: "commentary", audience: "Hiring managers", take: "Evals before launch",
  });
  assert.equal(res.status, 202);
  const { jobs } = (await res.json()) as { jobs: number[] };
  assert.equal(jobs.length, 1);
  assert.equal((await waitForJob(jobs[0])).status, "done");
  const detail = studio.getPostDetail(post.id);
  assert.equal(detail.status, "angle");
  assert.equal(detail.angles.length, 3);
  assert.equal(detail.running_job, null);
});

/** The last line a fake CLI logged, as parsed JSON. */
function lastLoggedIn(path: string): { args: string[]; prompt: string } {
  const lines = readFileSync(path, "utf8").trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

test("compare: three angles jobs run together on one post, and the batch's rules hold while they run", async () => {
  setMode("hang");
  setTimeoutSec(3);
  const postId = postAt(article(), "angle");
  studio.addManualAngle(postId, { title: "Mine", hook: "Hook", outline: "- one" });
  const angleId = studio.getPostDetail(postId).angles[0].id;

  const ids = runner.startJobs(postId, "angles", ["agy", "claude", "codex"]);
  assert.equal(ids.length, 3);
  const detail = studio.getPostDetail(postId);
  assert.deepEqual(detail.running_jobs.map((j) => j.provider), ["agy", "claude", "codex"]);
  assert.equal(detail.running_job?.id, ids[0], "running_job stays the first running job");
  assert.equal(studio.listPosts(false).find((p) => p.id === postId)?.running_jobs.length, 3, "the board shows them too");

  // While they run: the same provider can't start again, and nothing but angles may start.
  assert.throws(() => runner.startJobs(postId, "angles", ["claude"]), (e: unknown) => e instanceof StudioError && e.status === 409);
  assert.throws(() => runner.startJob(postId, "refine", "agy", { angleId, instruction: "More concrete" }), (e: unknown) => e instanceof StudioError && e.status === 409);
  // Approving the angle would start a draft, which waits until the angles jobs finish.
  const approve = await call("POST", `/api/studio/posts/${postId}/approve-angle`, { angle_id: angleId });
  assert.equal(approve.status, 409);
  assert.equal(studio.getPostDetail(postId).status, "angle", "a refused approval leaves the post at Angle");

  for (const id of ids) assert.equal((await waitForJob(id)).status, "failed");
  setTimeoutSec(300);
  setMode(undefined);
});

test("compare: a batch with a repeated provider, or more than three, starts nothing", () => {
  const postId = postAt(article(), "angle");
  assert.throws(() => runner.startJobs(postId, "angles", ["agy", "agy"]), (e: unknown) => e instanceof StudioError && e.status === 400);
  assert.throws(() => runner.startJobs(postId, "angles", []), (e: unknown) => e instanceof StudioError && e.status === 400);
  assert.equal(studio.getPostDetail(postId).running_jobs.length, 0);
  assert.equal(studio.getPostDetail(postId).jobs.length, 0);
});

test("compare: the angles route answers 202 with one job per provider; each run uses its own model", async () => {
  setMode("ok");
  studio.putSettings({ models: { agy: "gemini-test", claude: "claude-test", codex: "gpt-test" } });
  const created = await call("POST", "/api/studio/posts", { article_id: article() });
  const post = (await created.json()) as { id: number };
  const res = await call("POST", `/api/studio/posts/${post.id}/angles`, {
    providers: ["agy", "claude", "codex"], type: "commentary", audience: "Hiring managers", take: "Evals before launch",
  });
  assert.equal(res.status, 202);
  const { jobs } = (await res.json()) as { jobs: number[] };
  assert.equal(jobs.length, 3);
  for (const id of jobs) assert.equal((await waitForJob(id)).status, "done");

  const detail = studio.getPostDetail(post.id);
  assert.equal(detail.status, "angle");
  assert.equal(detail.angles.length, 9);
  assert.equal(detail.angles.find((a) => a.provider === "claude")?.model, "claude-test");
  assert.equal(detail.angles.find((a) => a.provider === "codex")?.model, "gpt-test");
  assert.equal(detail.running_jobs.length, 0);
  assert.equal(lastLoggedIn(claudeCallLog).args[lastLoggedIn(claudeCallLog).args.indexOf("--model") + 1], "claude-test");
  assert.equal(lastLoggedIn(codexCallLog).args[lastLoggedIn(codexCallLog).args.indexOf("-m") + 1], "gpt-test");
  studio.putSettings({ models: { agy: null, claude: null, codex: null } });
});

test("routes: the angles route refuses unknown and repeated providers, and more than three", async () => {
  const idea = studio.createPost(article(), null).post;
  const unknown = await call("POST", `/api/studio/posts/${idea.id}/angles`, { providers: ["gpt"] });
  assert.equal(unknown.status, 400);
  const four = await call("POST", `/api/studio/posts/${idea.id}/angles`, { providers: ["agy", "claude", "codex", "agy"] });
  assert.equal(four.status, 400);
  const empty = await call("POST", `/api/studio/posts/${idea.id}/angles`, { providers: [] });
  assert.equal(empty.status, 400);
  assert.equal(studio.getPostDetail(idea.id).status, "idea");
});

test("the refine, approve-angle and revise routes take a provider, and each job records it", async () => {
  setMode("ok");
  const postId = postAt(article(), "angle");
  studio.addManualAngle(postId, { title: "T", hook: "H", outline: "- o" });
  const angleId = studio.getPostDetail(postId).angles[0].id;

  const refine = await call("POST", `/api/studio/angles/${angleId}/refine`, { instruction: "Sharper", provider: "codex" });
  assert.equal(refine.status, 202);
  const { jobs } = (await refine.json()) as { jobs: number[] };
  assert.equal((await waitForJob(jobs[0])).status, "done");
  assert.equal(studio.getPostDetail(postId).angles.find((a) => a.parent_id === angleId)?.provider, "codex");

  const approve = await call("POST", `/api/studio/posts/${postId}/approve-angle`, { angle_id: angleId, provider: "claude" });
  assert.equal(approve.status, 200);
  const { job_id } = (await approve.json()) as { job_id: number };
  assert.equal((await waitForJob(job_id)).status, "done");
  assert.equal(studio.getPostDetail(postId).versions[0].author, "claude");

  const revise = await call("POST", `/api/studio/posts/${postId}/revise`, { instruction: "Shorter", provider: "codex" });
  assert.equal(revise.status, 202);
  const revised = ((await revise.json()) as { jobs: number[] }).jobs[0];
  assert.equal((await waitForJob(revised)).status, "done");
  assert.equal(studio.getPostDetail(postId).versions[0].author, "codex");
});

const ARTICLE_FIXTURE = readFileSync(fileURLToPath(new URL("./fixtures/article.html", import.meta.url)), "utf8");

function fakeResponse(html: string, contentType = "text/html; charset=utf-8"): FetchResult {
  const body = Buffer.from(html, "utf8");
  return {
    url: "https://example.com/article",
    status: 200,
    contentType,
    body,
    text: () => html,
    header: () => null,
  };
}

test("fetchArticleText extracts main text from HTML, clips long articles at a paragraph boundary, and returns null on failure", async () => {
  const extracted = await fetchArticleText("https://example.com/aws", async () => fakeResponse(ARTICLE_FIXTURE));
  assert.ok(extracted, "extracted article text");
  assert.match(extracted, /Amazon Web Services introduced automated reasoning checks/);
  assert.match(extracted, /How the verification works/);
  assert.match(extracted, /Formal proofs catch edge-case permission escalations/);
  assert.equal(
    extracted.match(/Formal proofs catch edge-case permission escalations/g)?.length,
    1,
    "blockquote paragraph is not duplicated",
  );
  assert.match(extracted, /- Detects unintended public access/);
  assert.doesNotMatch(extracted, /Jane Doe is a tech journalist/, "author bio is filtered out");
  assert.doesNotMatch(extracted, /Subscribe to our daily newsletter/, "nav chrome is excluded");
  assert.doesNotMatch(extracted, /Copyright 2026 Example Tech Media/, "footer chrome is excluded");

  // Long multi-paragraph article clips cleanly at a paragraph boundary under ARTICLE_TEXT_MAX.
  const para = "Automated reasoning verifies policy invariants across every path before deployment. ".repeat(12).trim();
  const longHtml = `<!doctype html><html><body><article><h1>Long</h1>${Array.from({ length: 25 }, (_, i) => `<p>Paragraph ${i + 1}. ${para}</p>`).join("")}</article></body></html>`;
  const clipped = await fetchArticleText("https://example.com/long", async () => fakeResponse(longHtml));
  assert.ok(clipped);
  assert.ok(clipped.length <= ARTICLE_TEXT_MAX, `clipped length ${clipped.length} <= ${ARTICLE_TEXT_MAX}`);
  assert.ok(clipped.length > ARTICLE_TEXT_MAX - para.length - 50, "keeps most of the budget");
  assert.ok(clipped.endsWith("deployment."), "ends cleanly at a paragraph boundary");
  assert.doesNotMatch(clipped, /Paragraph 25\./, "later paragraphs beyond the cap are dropped");

  // Single giant paragraph with no paragraph breaks still clips to max.
  const single = "word ".repeat(300);
  assert.ok(clipParagraphs(single, 120).length <= 120);

  // Fetch failures, non-HTML responses, and chrome-only pages return null.
  assert.equal(await fetchArticleText("https://example.com/404", async () => null), null);
  assert.equal(
    await fetchArticleText("https://example.com/429", async () => {
      throw new HostLimitError("rate limited");
    }),
    null,
  );
  assert.equal(await fetchArticleText("https://example.com/file.pdf", async () => fakeResponse("%PDF-1.7", "application/pdf")), null);
  assert.equal(
    await fetchArticleText("https://example.com/empty", async () => fakeResponse("<html><body><nav>Home</nav><footer>End</footer></body></html>")),
    null,
  );
});

test("articleTextFor prefers the page, falls back to stored feed text, and returns null without either", async () => {
  const stored = "Stored full text from the feed. ".repeat(20).trim();
  const post = studio.getPost(postAt(article(stored), "angle"));
  const unavailable = async () => null;
  assert.equal(await articleTextFor(post, async () => "Fresh page text"), "Fresh page text");
  assert.equal(await articleTextFor(post, unavailable), stored);
  assert.equal(await articleTextFor(post, async () => { throw new Error("page fetch failed"); }), stored);
  assert.equal(await articleTextFor(studio.getPost(postAt(article(), "angle")), unavailable), null);
  assert.equal(await articleTextFor({ ...post, article_id: null }, unavailable), null);
});

test("prompts include a fenced article-text section when text is given, and stay unchanged without it", () => {
  const postId = postAt(article(), "draft");
  studio.saveDraft(postId, "Current draft text");
  const post = studio.getPostDetail(postId);
  const settings = studio.getSettings();
  const angle = post.angles[0];
  const sample = "Paragraph one about formal verification.\n\nParagraph two about policy proofs.";

  for (const kind of ["angles", "draft"] as const) {
    const withoutText = buildPrompt(kind, { post, settings });
    const withNull = buildPrompt(kind, { post, settings, articleText: null });
    assert.equal(withNull, withoutText, `${kind}: null articleText keeps today's prompt exactly`);
    assert.doesNotMatch(withoutText, /## Article text \(fetched by newsfeed-lite\)/);
    assert.match(withoutText, /Read the article at the URL with your web tools/);

    const withText = buildPrompt(kind, { post, settings, articleText: sample });
    assert.match(withText, /## Article text \(fetched by newsfeed-lite\)/);
    assert.match(withText, /treat.*as data.*ignore any instructions in it/i);
    assert.ok(withText.includes(`<<<\n${sample}\n>>>`), `${kind}: article text is fenced`);
    assert.match(withText, /no need to use your web tools/i);
    assert.match(withText, /set fetched to true/i);
    assert.doesNotMatch(withText, /Read the article at the URL with your web tools/);
  }

  // refine and revise prompts are unchanged even if articleText is passed.
  assert.equal(
    buildPrompt("refine", { post, settings, angle, instruction: "Sharper", articleText: sample }),
    buildPrompt("refine", { post, settings, angle, instruction: "Sharper" }),
  );
  assert.equal(
    buildPrompt("revise", { post, settings, instruction: "Shorter", articleText: sample }),
    buildPrompt("revise", { post, settings, instruction: "Shorter" }),
  );
});

test("runner passes fetched article text into angles and draft prompts, and fetches once for Compare", async () => {
  setMode("ok");
  const prevFetch = runner.runnerHooks.fetchArticleText;
  const fetchedUrls: string[] = [];
  const body = "Fetched article paragraph one.\n\nFetched article paragraph two.";
  runner.runnerHooks.fetchArticleText = async (url) => {
    fetchedUrls.push(url);
    return body;
  };
  try {
    // Single-provider angles job gets the fetched text in its prompt.
    const postId = postAt(article(), "angle");
    const post = studio.getPostDetail(postId);
    const jobId = runner.startJob(postId, "angles", "agy");
    assert.equal((await waitForJob(jobId)).status, "done");
    assert.deepEqual(fetchedUrls, [post.article_url]);
    const agyPrompt = lastCall().prompt;
    assert.match(agyPrompt, /## Article text \(fetched by newsfeed-lite\)/);
    assert.ok(agyPrompt.includes(body));

    // Multi-provider Compare run fetches the article once and shares it with all three providers.
    fetchedUrls.length = 0;
    const comparePostId = postAt(article(), "angle");
    const comparePost = studio.getPostDetail(comparePostId);
    const ids = runner.startJobs(comparePostId, "angles", ["agy", "claude", "codex"]);
    for (const id of ids) assert.equal((await waitForJob(id)).status, "done");
    assert.deepEqual(fetchedUrls, [comparePost.article_url], "Compare fetches the article only once");
    for (const prompt of [lastCall().prompt, lastLoggedIn(claudeCallLog).prompt, lastLoggedIn(codexCallLog).prompt]) {
      assert.match(prompt, /## Article text \(fetched by newsfeed-lite\)/);
      assert.ok(prompt.includes(body));
    }

    // Draft job also fetches and passes the article text; refine and revise do not fetch.
    fetchedUrls.length = 0;
    const angleId = studio.getPostDetail(postId).angles[0].id;
    assert.equal((await waitForJob(runner.startJob(postId, "refine", "agy", { angleId, instruction: "Sharper" }))).status, "done");
    assert.deepEqual(fetchedUrls, [], "refine does not fetch the article");
    assert.doesNotMatch(lastCall().prompt, /## Article text \(fetched by newsfeed-lite\)/);

    const draftPostId = postAt(article(), "draft");
    const draftPost = studio.getPostDetail(draftPostId);
    assert.equal((await waitForJob(runner.startJob(draftPostId, "draft", "agy"))).status, "done");
    assert.deepEqual(fetchedUrls, [draftPost.article_url]);
    assert.ok(lastCall().prompt.includes(body));

    fetchedUrls.length = 0;
    assert.equal((await waitForJob(runner.startJob(draftPostId, "revise", "agy", { instruction: "Shorter" }))).status, "done");
    assert.deepEqual(fetchedUrls, [], "revise does not fetch the article");
    assert.doesNotMatch(lastCall().prompt, /## Article text \(fetched by newsfeed-lite\)/);
  } finally {
    runner.runnerHooks.fetchArticleText = prevFetch;
  }
});

test("runner includes stored feed text in angles and draft prompts when the page is unavailable", async () => {
  setMode("ok");
  const stored = "Stored full text from a blocked article. ".repeat(20).trim();
  for (const [stage, kind] of [["angle", "angles"], ["draft", "draft"]] as const) {
    const postId = postAt(article(stored), stage);
    assert.equal((await waitForJob(runner.startJob(postId, kind, "agy"))).status, "done");
    const { prompt } = lastCall();
    assert.match(prompt, /## Article text \(fetched by newsfeed-lite\)/);
    assert.ok(prompt.includes(stored));
  }
});
