import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, expect, type Browser, type Locator } from "playwright/test";

const results = new URL("../../test-results/", import.meta.url);
const stages = ["Idea", "Angle", "Draft", "Approved", "Posted"] as const;
const viewports = [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 390, height: 844 },
];
const stageTitle = (stage: string) => `Layout fixture: ${stage}`;

async function seed(dataDir: string) {
  process.env.NEWSFEED_DATA_DIR = dataDir;
  const { db, insertArticle, insertSource, updateSource } = await import("../../src/db.ts");
  try {
    const studio = await import("../../src/studio/store.ts");
    const { archivePosted } = await import("../../src/studio/archive.ts");
    const source = insertSource("https://layout.example.test/");
    updateSource(source.id, { title: "Layout fixtures", enabled: 0 });
    for (const stage of [...stages, "Archived"]) {
      const title = stageTitle(stage);
      const url = new URL(stage.toLowerCase(), source.url).href;
      insertArticle({
        source_id: source.id, url, title, excerpt: "An excerpt from the layout fixture.", image_path: null,
        image_url: null, author: null, published_at: null, categories: null,
      });
      const article = db.prepare("SELECT id FROM articles WHERE url = ?").get(url) as { id: number };
      const { post } = studio.createPost(article.id, "A note worth discussing when we draft this post.");
      if (stage === "Idea") continue;
      studio.moveToAngle(post.id, {
        type: "commentary", audience: studio.getSettings().audiences[0].name, take: "Small experiments make change easier to evaluate.",
      });
      studio.addManualAngle(post.id, {
        title: "Start with a clear hypothesis", hook: "What can a small experiment tell us?", outline: "Start small. Measure and share what changed.",
      });
      studio.addManualAngle(post.id, {
        title: "Make adoption measurable", hook: "Which outcome would make the change worth keeping?", outline: "Choose a measure before making a change.",
      });
      db.prepare("UPDATE studio_angles SET provider = 'claude' WHERE post_id = ?").run(post.id);
      db.prepare(`INSERT INTO studio_jobs (post_id, kind, provider, status, fetched, source_summary)
        VALUES (?, 'angles', 'claude', 'done', 0, 'Based on the available excerpt.')`).run(post.id);
      if (stage === "Angle") continue;
      studio.approveAngle(post.id, studio.getPostDetail(post.id).angles[0].id);
      const opening = "A small experiment can tell us whether a new practice actually helps. ";
      studio.saveDraft(post.id, opening + "Start by agreeing on the problem.");
      db.prepare("UPDATE studio_versions SET author = 'claude' WHERE post_id = ?").run(post.id);
      studio.saveDraft(post.id, opening + [
        "Choose a measurable outcome before you change how the team works.",
        "Run the experiment for a short, fixed period and compare the result with your baseline.",
        "Share what improved, what stayed the same, and what you would try next.",
      ].join("\n\n"));
      studio.updatePost(post.id, { hashtags: ["Engineering", "Teams"], first_comment: `Read the article at ${url}.` });
      db.prepare(`INSERT INTO studio_jobs (post_id, kind, provider, status, fetched)
        VALUES (?, 'draft', 'claude', 'done', 0)`).run(post.id);
      if (stage === "Draft") continue;
      studio.approveDraft(post.id);
      studio.setSuggestions(post.id, ["I prefer small experiments with measurable outcomes."]);
      if (stage === "Approved") continue;
      studio.markPosted(post.id, new URL("live-post", url + "/").href);
      if (stage === "Archived") {
        db.prepare("UPDATE studio_posts SET posted_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", post.id);
        archivePosted(studio.getSettings().archiveDays);
      }
    }
  } finally {
    db.close();
  }
  // The server does an embedding backfill at startup. An isolated local model directory disables
  // remote model downloads in src/embed.ts. Layout checks do not use embeddings.
  await mkdir(join(dataDir, "models", "Xenova", "all-MiniLM-L6-v2", "onnx"), { recursive: true });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function assertInViewport(locator: Locator, { width, height }: { width: number; height: number }) {
  const box = await locator.boundingBox();
  assert.ok(box, "Expected a visible element with a bounding box");
  expect(box.width).toBeGreaterThan(0);
  expect(box.height).toBeGreaterThan(0);
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.y).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(height + 1);
  return box;
}

await mkdir(results, { recursive: true });
const dataDir = await mkdtemp(fileURLToPath(new URL("studio-layout-", results)));
let browser: Browser | undefined;
let server: ChildProcess | undefined;
let serverClosed: Promise<void> | undefined;
try {
  await seed(dataDir);
  const port = await freePort();
  const baseURL = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["src/server.ts"], {
    env: { ...process.env, NEWSFEED_DATA_DIR: dataDir, NEWSFEED_PORT: String(port) },
    stdio: "inherit",
  });
  let spawnError: Error | undefined;
  server.on("error", error => { spawnError = error; });
  serverClosed = new Promise(resolve => server!.once("close", () => resolve()));
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (spawnError) throw spawnError;
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(`Layout server exited (${server.exitCode ?? server.signalCode})`);
    }
    try {
      const response = await fetch(`${baseURL}/api/studio/posts`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok && (await response.json()).length === stages.length) break;
    } catch {
      // The server is still starting.
    }
    if (Date.now() >= deadline) throw new Error(`Layout server did not start at ${baseURL}`);
    await delay(100);
  }

  browser = await chromium.launch({ headless: true });
  for (const viewport of viewports) {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport, colorScheme });
      try {
        // Keep fallback font metrics stable and prevent network requests to third parties.
        await context.route(/^https?:\/\//, route =>
          new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
        const page = await context.newPage();
        await page.goto(baseURL);
        await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
        await page.getByRole("button", { name: "Studio", exact: true }).click();
        const board = page.locator("#studioBoard");
        const phone = viewport.width <= 767;
        await expect(board.getByRole("region")).toHaveCount(phone ? 1 : stages.length);

        const modal = page.locator("dialog#studioModal");
        for (const stage of [...stages, "Archived"]) {
          if (stage === "Archived") {
            await page.getByRole("button", { name: "Archive", exact: true }).click();
          } else if (phone) {
            await page.locator("#studioTabs").getByRole("tab", { name: new RegExp(`^${stage}\\b`) }).click();
          }
          const list = stage === "Archived" ? page.locator("#studioArchive") : board.getByRole("region", { name: stage, exact: true });
          const card = list.getByRole("button", { name: new RegExp(stageTitle(stage)) });
          await expect(card).toBeVisible();
          await assertInViewport(card, viewport);
          await card.click();
          await expect(modal).toBeVisible();
          await expect(modal.getByRole("heading", { name: stageTitle(stage), exact: true })).toBeVisible();
          if (stage === "Archived") {
            await expect(modal.getByRole("tablist")).toBeHidden();
          } else {
            await expect(modal.getByRole("tab", { name: stage, exact: true })).toHaveAttribute("aria-selected", "true");
          }

          const box = await assertInViewport(modal, viewport);
          if (phone) {
            expect(box.width).toBeGreaterThanOrEqual(viewport.width - 1);
            expect(box.height).toBeGreaterThanOrEqual(viewport.height - 1);
          } else {
            expect(box.width).toBeLessThan(viewport.width);
            expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThanOrEqual(1);
            expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThanOrEqual(1);
          }
          const close = modal.getByRole("button", { name: "Close", exact: true });
          await assertInViewport(close, viewport);
          await close.click();
          await expect(modal).toBeHidden();
          await expect(card).toBeVisible();
        }
        console.log(`PASS: Studio layout at ${viewport.width}×${viewport.height} (${colorScheme})`);
      } catch (error) {
        throw new Error(`Studio layout failed at ${viewport.width}×${viewport.height} (${colorScheme})`, { cause: error });
      } finally {
        await context.close();
      }
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    server?.kill("SIGTERM");
    await serverClosed;
    await rm(dataDir, { recursive: true, force: true });
  }
}
