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
  { width: 360, height: 800 },
];
// The forward action each active stage shows in the modal footer (Posted is the last stage).
const footerAction: Record<string, string | undefined> = {
  Idea: "generate", Angle: "approve-angle", Draft: "approve-draft", Approved: "mark-posted",
};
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

// The hue of a #rrggbb color, in degrees.
function hue(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.trim().slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  if (!d) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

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
        const [danger, terracotta] = await page.evaluate(() => {
          const style = getComputedStyle(document.documentElement);
          return [style.getPropertyValue("--danger"), style.getPropertyValue("--terracotta")];
        });
        const hueGap = Math.abs(hue(danger) - hue(terracotta));
        expect(Math.min(hueGap, 360 - hueGap)).toBeGreaterThanOrEqual(10);
        await page.getByRole("button", { name: "Studio", exact: true }).click();
        const board = page.locator("#studioBoard");
        const phone = viewport.width <= 767;
        await expect(board.getByRole("region")).toHaveCount(phone ? 1 : stages.length);
        for (const selector of ["#status", "#refresh", "#profileBtn", "#sourcesBtn"]) {
          await expect(page.locator(selector)).toBeHidden();
        }
        if (!phone) {
          const heights = await board.locator(".st-col").evaluateAll(columns => columns.map(column => column.getBoundingClientRect().height));
          expect(Math.min(...heights)).toBeGreaterThanOrEqual(360);
          expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
        }
        await expect(page.locator("#studioSettingsBtn")).toContainText("Settings");
        await page.locator("#studioSettingsBtn").click();
        const settings = page.locator("#studioSettingsDlg");
        await expect(settings).toBeVisible();
        await expect(settings.locator('[data-list="pillars"] textarea[data-desc]').first()).toBeVisible();
        await expect(settings.locator('[data-list="audiences"] textarea[data-desc]').first()).toBeVisible();
        if (!phone) expect(await settings.evaluate(dialog => dialog.getBoundingClientRect().width)).toBeGreaterThan(640);
        if (viewport.width === 390) {
          const overflow = await settings.evaluate(dialog => dialog.scrollWidth - dialog.clientWidth);
          expect(overflow).toBeLessThanOrEqual(1);
        }
        await settings.locator("#studioSettingsClose").click();
        await page.getByRole("button", { name: "Latest", exact: true }).click();
        for (const selector of ["#status", "#refresh", "#profileBtn", "#sourcesBtn"]) {
          await expect(page.locator(selector)).toBeVisible();
        }
        await page.getByRole("button", { name: "Studio", exact: true }).click();

        const modal = page.locator("dialog#studioModal");
        const modalBody = modal.locator("#studioModalBody");
        const foot = modal.locator("#studioModalFoot");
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
            await expect(modal.getByRole("tab", { name: new RegExp(`^${stage}(?:•)?$`) })).toHaveAttribute("aria-selected", "true");
          }

          // Each post opens at the top, even after the previous one was scrolled to its end.
          expect(await modalBody.evaluate(node => node.scrollTop)).toBe(0);
          if (stage !== "Archived") await checkFooter(stage);
          if (stage === "Idea") await checkToast();
          if (stage === "Angle") await checkFieldWidths();
          if (stage === "Posted") await checkReadonlyTabs();

          const box = await assertInViewport(modal, viewport);
          if (phone) {
            expect(box.width).toBeGreaterThanOrEqual(viewport.width - 1);
            expect(box.height).toBeGreaterThanOrEqual(viewport.height - 1);
          } else {
            expect(box.width).toBeLessThan(viewport.width);
            expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThanOrEqual(1);
            expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThanOrEqual(1);
          }
          await modalBody.evaluate(node => { node.scrollTop = node.scrollHeight; });
          const close = modal.getByRole("button", { name: "Close", exact: true });
          await assertInViewport(close, viewport);
          await close.click();
          await expect(modal).toBeHidden();
          await expect(card).toBeVisible();
        }

        // Delete is quiet; the stage's forward action is in the footer, once, above the fold.
        async function checkFooter(stage: string) {
          const del = foot.locator('.st-foot-left [data-action="delete"]');
          await expect(del).toHaveClass(/\bbtn danger\b/);
          await assertInViewport(del, viewport);
          const action = footerAction[stage];
          if (!action) return expect(foot.locator(".st-foot-right")).toHaveCount(0);
          await expect(modal.locator(`[data-action="${action}"]`)).toHaveCount(1);
          await assertInViewport(foot.locator(`.st-foot-right [data-action="${action}"]`), viewport);
          expect(await foot.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
          const tabs = modal.locator("#studioModalTabs");
          expect(await tabs.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
          const last = await assertInViewport(tabs.getByRole("tab").last(), viewport);
          const strip = await tabs.boundingBox();
          expect(last.x + last.width).toBeLessThanOrEqual(strip!.x + strip!.width + 1);
          if (phone) expect(await tabs.getByRole("tab").last().evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        }

        // A toast sits above the footer and lets clicks through, except on its own button.
        async function checkToast() {
          await foot.getByRole("button", { name: "Save", exact: true }).click();
          const toast = page.locator("#toast");
          await expect(toast).toBeVisible();
          const toastBox = await toast.boundingBox();
          const footBox = await foot.boundingBox();
          expect(overlaps(toastBox!, footBox!)).toBe(false);
          expect(toastBox!.y + toastBox!.height).toBeLessThanOrEqual(footBox!.y + 1);
          expect(await toast.evaluate(node => getComputedStyle(node).pointerEvents)).toBe("none");
        }

        // Provider pickers shrink to their content; the audience select stays wide, up to 360px.
        async function checkFieldWidths() {
          const provider = await foot.locator("#approveProvider").boundingBox();
          expect(provider!.width).toBeLessThan(200);
          const audience = await modal.locator("#studioAudience").boundingBox();
          expect(audience!.width).toBeGreaterThan(280);
          expect(audience!.width).toBeLessThanOrEqual(361);
        }

        // Earlier tabs show only Delete and Back, and nothing in the dialog can be edited.
        async function checkReadonlyTabs() {
          for (const earlier of stages.slice(0, -1)) {
            await modal.getByRole("tab", { name: earlier, exact: true }).click();
            await expect(modal.getByRole("tab", { name: earlier, exact: true })).toHaveAttribute("aria-selected", "true");
            await expect(foot.locator(".st-foot-right")).toHaveCount(0);
            await expect(foot.locator("[data-action]")).toHaveCount(2);
            await expect(modal.locator("input:enabled:not([readonly]), textarea:enabled:not([readonly]), select:enabled")).toHaveCount(0);
          }
          await modal.getByRole("tab", { name: /^Posted/ }).click();
          await expect(modal.getByRole("tab", { name: /^Posted/ })).toHaveAttribute("aria-selected", "true");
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
