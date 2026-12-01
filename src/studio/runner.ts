import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../db.ts";
import { fetchArticleText } from "./article.ts";
import { getProvider, type Provider } from "./providers.ts";
import { buildPrompt, OUTPUT, type JobKind } from "./prompts.ts";
import * as studio from "./store.ts";
import { getSettings, inTx, NOW, StudioError, type Post, type Provider as ProviderName } from "./store.ts";

// Runs one AI job: a row in studio_jobs, a temp folder, the provider's CLI, then the result saved.
// startJob returns at once; the work continues in the background and reports through the row.

/** Overridden in tests so runner tests stay fast and offline. */
export const runnerHooks: {
  fetchArticleText: (url: string) => Promise<string | null>;
} = { fetchArticleText };

const MAX_RUNNING = 4;
const ERROR_CHARS = 2048;

/** Temp folders live under the OS temp folder, never in the project. */
export const TEMP_ROOT = join(tmpdir(), "newsfeed-studio");

export interface JobInput {
  /** The angle a refine job works from. */
  angleId?: number;
  instruction?: string;
}

/** A job still marked running has no process behind it after a restart, so it's failed. */
export function markOrphanedJobs(): number {
  return Number(
    db.prepare(`UPDATE studio_jobs SET status = 'failed', error = 'Server restarted', finished_at = ${NOW} WHERE status = 'running'`).run()
      .changes,
  );
}
markOrphanedJobs();

/** The most providers one compare request may start at once. */
export const MAX_COMPARE = 3;

const PROVIDER_LABEL: Record<ProviderName, string> = { agy: "Gemini", claude: "Claude", codex: "Codex" };

/** The reasons jobs can't start on a post, checked before anything changes. Routes call it first when
 *  a later step (like approving an angle) must not happen if the job would be refused.
 *  Several angles jobs may run together on one post, one per provider. Any other job waits until no
 *  job runs on the post, and nothing else starts while angles jobs run. */
export function checkStart(postId: number, kind: JobKind, providers: ProviderName[]): void {
  for (const p of providers) getProvider(p);
  const running = db.prepare(`SELECT kind, provider FROM studio_jobs WHERE post_id = ? AND status = 'running'`).all(postId) as {
    kind: string;
    provider: string;
  }[];
  if (kind === "angles") {
    if (running.some((j) => j.kind !== "angles")) throw new StudioError(409, "This post already has a job running");
    const again = providers.find((p) => running.some((j) => j.provider === p));
    if (again) throw new StudioError(409, `${PROVIDER_LABEL[again]} is already finding angles for this post`);
  } else if (running.length > 0) {
    throw new StudioError(409, "This post already has a job running");
  }
  const { n } = db.prepare(`SELECT count(*) AS n FROM studio_jobs WHERE status = 'running'`).get() as { n: number };
  if (n + providers.length > MAX_RUNNING) {
    throw new StudioError(409, `Studio is busy: ${MAX_RUNNING} AI jobs are already running`);
  }
}

/** Starts one job per provider on the post and returns their ids. All the checks run before any row is
 *  written, so a refused batch starts nothing. Throws StudioError when the stage or the limits refuse it. */
export function startJobs(postId: number, kind: JobKind, providers: ProviderName[], input: JobInput = {}): number[] {
  if (providers.length < 1 || providers.length > MAX_COMPARE || new Set(providers).size !== providers.length) {
    throw new StudioError(400, `Choose one to ${MAX_COMPARE} different providers`);
  }
  const settings = getSettings();
  const post = studio.getPost(postId);
  if (post.archived_at) throw new StudioError(409, "This post is archived; unarchive it first");
  checkStage(post, kind);
  checkStart(postId, kind, providers);
  const angle = input.angleId !== undefined ? studio.findAngle(input.angleId) : undefined;
  if (angle && angle.post_id !== postId) throw new StudioError(404, "No such angle on this post");
  const promptInput = { post, settings, angle, instruction: input.instruction };
  const needsArticle = kind === "angles" || kind === "draft";
  // Non-article jobs build synchronously so missing fields fail before any row is written.
  const staticPrompt = needsArticle ? null : buildPrompt(kind, promptInput);

  const jobIds = inTx(() => {
    // Revise works from the current draft, so an unsaved edit is kept in history first.
    if (kind === "revise") studio.snapshotDraft(postId);
    // New suggestions replace the old ones once the job finishes; until then the list is empty.
    if (kind === "positions") studio.setSuggestions(postId, null);
    const insert = db.prepare(
      `INSERT INTO studio_jobs (post_id, kind, provider, status, instruction, angle_id) VALUES (?, ?, ?, 'running', ?, ?)`,
    );
    return providers.map((provider) =>
      Number(insert.run(postId, kind, provider, input.instruction ?? null, input.angleId ?? null).lastInsertRowid),
    );
  });

  // For angles and draft, fetch the article once and share the same prompt across every provider in the batch.
  const prompt: Promise<string> = staticPrompt !== null
    ? Promise.resolve(staticPrompt)
    : runnerHooks
        .fetchArticleText(post.article_url)
        .catch(() => null)
        .then((articleText) => buildPrompt(kind, { ...promptInput, articleText }));

  providers.forEach((provider, i) => {
    void execute({
      jobId: jobIds[i],
      postId,
      kind,
      adapter: getProvider(provider),
      prompt,
      model: settings.models[provider],
      timeoutMs: settings.jobTimeoutSec * 1000,
      // The result is only saved if the draft is still what this job was given.
      draftAtStart: post.draft,
      input,
    }).catch((e) => finishFailed(jobIds[i], e));
  });

  return jobIds;
}

/** Starts one job and returns its id. */
export function startJob(postId: number, kind: JobKind, provider: ProviderName, input: JobInput = {}): number {
  return startJobs(postId, kind, [provider], input)[0];
}

/** Each kind runs at one stage; the gates before it mean a job never runs on the wrong post state. */
function checkStage(post: Post, kind: JobKind): void {
  const need = (ok: boolean, message: string) => {
    if (!ok) throw new StudioError(409, message);
  };
  switch (kind) {
    case "angles":
      return need(post.status === "angle", "Angles are generated at the Angle stage");
    case "refine":
      return need(post.status === "angle", "Angles are refined at the Angle stage");
    case "draft":
      return need(post.status === "draft", "Drafts are written at the Draft stage");
    case "revise":
      need(post.status === "draft", "Drafts are revised at the Draft stage");
      return need(Boolean(post.draft), "Write or generate a draft before revising it");
    case "positions":
      return need(post.status === "approved" || post.status === "posted", "Positions are checked after the draft is approved");
  }
}

interface Execution {
  jobId: number;
  postId: number;
  kind: JobKind;
  adapter: Provider;
  prompt: Promise<string>;
  model: string | null;
  timeoutMs: number;
  draftAtStart: string | null;
  input: JobInput;
}

async function execute(job: Execution): Promise<void> {
  let dir: string | null = null;
  try {
    const prompt = await job.prompt;
    mkdirSync(TEMP_ROOT, { recursive: true });
    dir = mkdtempSync(join(TEMP_ROOT, `job-${job.jobId}-`));
    const raw = await job.adapter.run({
      cwd: dir,
      prompt,
      schema: OUTPUT[job.kind].json,
      model: job.model,
      timeoutMs: job.timeoutMs,
    });
    const checked = OUTPUT[job.kind].zod.safeParse(raw);
    if (!checked.success) {
      const problems = checked.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
      throw new Error(`The output didn't match the expected shape. ${problems.join("; ")}`);
    }
    apply(job, checked.data as Checked);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

function finishFailed(jobId: number, error: unknown): void {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, ERROR_CHARS);
  db.prepare(`UPDATE studio_jobs SET status = 'failed', error = ?, finished_at = ${NOW} WHERE id = ?`).run(message, jobId);
}

type Checked = {
  positions?: string[];
  fetched?: boolean;
  source_summary?: string;
  angles?: { title: string; hook: string; outline: string; pillar: string }[];
  angle?: { title: string; hook: string; outline: string; pillar: string };
  text?: string;
  hashtags?: string[];
  first_comment?: string;
};

/** Writes a job's result and marks the job done, in one transaction. Throws if the post moved on
 *  while the CLI ran, so a stale result never overwrites newer work. */
function apply(job: Execution, data: Checked): void {
  const { postId, kind, jobId } = job;
  const { status, draft } = db.prepare(`SELECT status, draft FROM studio_posts WHERE id = ?`).get(postId) as {
    status: string;
    draft: string | null;
  };
  const stageNow = (expected: string) => {
    if (status !== expected) throw new Error("The post moved on while this job ran, so the result was not saved");
  };
  const insertAngle = db.prepare(
    `INSERT INTO studio_angles (post_id, parent_id, provider, model, title, hook, outline, pillar, instruction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertVersion = db.prepare(`INSERT INTO studio_versions (post_id, author, instruction, text) VALUES (?, ?, ?, ?)`);
  const writeDraft = (text: string, hashtags: string[], firstComment: string) => {
    db.prepare(`UPDATE studio_posts SET draft = ?, hashtags = ?, first_comment = ?, updated_at = ${NOW} WHERE id = ?`).run(
      text,
      JSON.stringify(hashtags),
      firstComment,
      postId,
    );
    insertVersion.run(postId, job.adapter.id, job.input.instruction ?? null, text);
  };
  const draftUnchanged = () => {
    if (draft !== job.draftAtStart) throw new Error("The draft changed while this job ran, so the result was not saved");
  };

  inTx(() => {
    switch (kind) {
      case "positions": {
        // The approved post must still be the one the job read; a later change discards the result.
        if (status !== "approved" && status !== "posted") throw new Error("The post moved on while this job ran, so the result was not saved");
        draftUnchanged();
        studio.setSuggestions(postId, data.positions ?? []);
        break;
      }
      case "angles":
        stageNow("angle");
        for (const a of data.angles ?? []) {
          insertAngle.run(postId, null, job.adapter.id, job.model, a.title, a.hook, a.outline, a.pillar || null, null);
        }
        break;
      case "refine": {
        stageNow("angle");
        const a = data.angle!;
        insertAngle.run(postId, job.input.angleId ?? null, job.adapter.id, job.model, a.title, a.hook, a.outline, a.pillar || null, job.input.instruction ?? null);
        break;
      }
      case "draft":
        stageNow("draft");
        draftUnchanged();
        writeDraft(data.text!, data.hashtags ?? [], data.first_comment ?? "");
        break;
      case "revise":
        stageNow("draft");
        draftUnchanged();
        writeDraft(data.text!, data.hashtags ?? [], data.first_comment ?? "");
        break;
    }
    const fetched = data.fetched === undefined ? null : data.fetched ? 1 : 0;
    db.prepare(`UPDATE studio_jobs SET status = 'done', fetched = ?, source_summary = ?, finished_at = ${NOW} WHERE id = ?`).run(
      fetched,
      data.source_summary ?? null,
      jobId,
    );
  });
}
