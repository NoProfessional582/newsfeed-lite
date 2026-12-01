import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { accessSync, constants as fsConstants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "../../src/studio/store.ts";

// Opt-in live test suite exercising the real agy, claude, and codex CLIs through Studio's
// full code path (store + article fetcher + runner + real CLI). Named *.live.ts so `npm test`
// ("test/**/*.test.ts") never picks it up; run explicitly with `npm run test:live`.

// Throwaway database in a temp dir so the real data/ database is never touched. Set before db.ts loads.
const dir = mkdtempSync(join(tmpdir(), "newsfeed-studio-live-"));
process.env.NEWSFEED_DATA_DIR = dir;
const { db, insertSource, insertArticle } = await import("../../src/db.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const studio = await import("../../src/studio/store.ts");
const { findOnPath } = await import("../../src/studio/providers.ts");
const runner = await import("../../src/studio/runner.ts");

const PROVIDERS: readonly Provider[] = ["agy", "claude", "codex"];

// Stable, public article that newsfeed-lite's own fetcher can read cleanly.
// "consensus" is central to the article body and cannot be guessed from the title alone.
const LIVE_ARTICLE = {
  sourceUrl: "https://en.wikipedia.org/",
  url: "https://en.wikipedia.org/wiki/Raft_(algorithm)",
  title: "Raft (algorithm)",
  excerpt: null,
  expectedTerm: "consensus",
} as const;

// Real CLI runs typically take 30-180 s; give each job 4 minutes.
const JOB_TIMEOUT_SEC = 240;
const WAIT_TIMEOUT_MS = (JOB_TIMEOUT_SEC + 15) * 1000;
const PROVIDER_TEST_TIMEOUT_MS = WAIT_TIMEOUT_MS * 2 + 15_000;

studio.putSettings({ jobTimeoutSec: JOB_TIMEOUT_SEC });

const source = insertSource(LIVE_ARTICLE.sourceUrl);
insertArticle({
  source_id: source.id,
  url: LIVE_ARTICLE.url,
  title: LIVE_ARTICLE.title,
  excerpt: LIVE_ARTICLE.excerpt,
  image_path: null,
  image_url: null,
  author: null,
  published_at: "2026-01-01T00:00:00.000Z",
  categories: null,
});
const articleId = (db.prepare(`SELECT id FROM articles WHERE url = ?`).get(LIVE_ARTICLE.url) as { id: number }).id;

interface JobRow {
  id: number;
  status: string;
  fetched: number | null;
  source_summary: string | null;
  error: string | null;
  finished_at: string | null;
}

const jobRow = (id: number): JobRow =>
  db.prepare(`SELECT id, status, fetched, source_summary, error, finished_at FROM studio_jobs WHERE id = ?`).get(id) as unknown as JobRow;

async function waitForJob(id: number): Promise<JobRow> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    const row = jobRow(id);
    if (row.status !== "running") return row;
    if (Date.now() > deadline) throw new Error(`job ${id} still running after ${Math.round(WAIT_TIMEOUT_MS / 1000)}s`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

function isCliOnPath(provider: Provider): boolean {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const found = findOnPath(provider, process.env.PATH ?? "", exts);
  if (!found) return false;
  if (process.platform === "win32") return true;
  try {
    accessSync(found, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function formatSeconds(startMs: number): string {
  return `${((Date.now() - startMs) / 1000).toFixed(1)}s`;
}

describe("live Studio provider tests", { concurrency: false }, () => {
  for (const provider of PROVIDERS) {
    test(`${provider}: angles and draft end to end`, { timeout: PROVIDER_TEST_TIMEOUT_MS }, async (t) => {
      if (!isCliOnPath(provider)) {
        t.skip(`${provider} CLI not found on PATH`);
        return;
      }

      const { post } = studio.createPost(articleId, null);
      studio.moveToAngle(post.id, {
        type: "commentary",
        audience: "Hiring managers",
        take: "Understandability in distributed systems design matters as much as formal proofs.",
      });

      let firstAngleId: number | null = null;
      try {
        await t.test("angles job", { timeout: WAIT_TIMEOUT_MS }, async () => {
          const startedAt = Date.now();
          const jobId = runner.startJob(post.id, "angles", provider);
          const job = await waitForJob(jobId);

          console.log(
            `[live:${provider}] angles: ${job.status} in ${formatSeconds(startedAt)} | fetched=${job.fetched === 1} | source_summary=${JSON.stringify(job.source_summary)}`,
          );

          assert.equal(job.status, "done", `${provider} angles job failed: ${job.error ?? "(no error)"}`);
          assert.equal(job.fetched, 1, `${provider} angles job expected fetched=true`);
          assert.match(
            job.source_summary ?? "",
            new RegExp(LIVE_ARTICLE.expectedTerm, "i"),
            `${provider} angles source_summary should mention "${LIVE_ARTICLE.expectedTerm}"`,
          );

          const angles = studio.getPostDetail(post.id).angles;
          assert.equal(angles.length, 3, `${provider} expected 3 angles, got ${angles.length}`);
          for (const angle of angles) {
            assert.equal(angle.provider, provider);
            assert.ok(angle.title.trim().length > 0, "angle title must be non-empty");
            assert.ok(angle.hook.trim().length > 0, "angle hook must be non-empty");
            assert.ok(angle.outline.trim().length > 0, "angle outline must be non-empty");
            assert.ok((angle.pillar ?? "").trim().length > 0, "angle pillar must be non-empty");
          }
          firstAngleId = angles[0].id;
        });

        await t.test("draft job", { timeout: WAIT_TIMEOUT_MS }, async (st) => {
          if (firstAngleId === null) {
            st.skip("angles job did not produce an angle to approve");
            return;
          }

          studio.approveAngle(post.id, firstAngleId);
          const startedAt = Date.now();
          const jobId = runner.startJob(post.id, "draft", provider);
          const job = await waitForJob(jobId);

          console.log(
            `[live:${provider}] draft: ${job.status} in ${formatSeconds(startedAt)} | fetched=${job.fetched === 1} | source_summary=${JSON.stringify(job.source_summary)}`,
          );

          assert.equal(job.status, "done", `${provider} draft job failed: ${job.error ?? "(no error)"}`);
          assert.equal(job.fetched, 1, `${provider} draft job expected fetched=true`);

          const detail = studio.getPostDetail(post.id);
          assert.ok((detail.draft ?? "").trim().length > 0, `${provider} draft text must be non-empty`);
          assert.ok(detail.versions.length >= 1, `${provider} draft must be saved as a version`);
        });
      } finally {
        try {
          studio.deletePost(post.id);
        } catch {
          // Best-effort cleanup so the next provider can create a fresh post for LIVE_ARTICLE.
        }
      }
    });
  }
});
