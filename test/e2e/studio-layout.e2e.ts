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
      if (stage === "Angle") {
        studio.addManualAngle(post.id, {
          title: "Share results early", hook: "How soon can a team learn from an experiment?",
          outline: "Share early results and invite feedback. Use it to adjust the next experiment and agree on what to measure before you scale.",
        });
      }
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
        await assertNoHorizontalOverflow(board);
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
        await assertInViewport(settings, viewport);
        await assertInViewport(settings.locator("#studioSettingsClose"), viewport);
        await expect(settings.locator('[data-list="pillars"] textarea[data-desc]').first()).toBeVisible();
        await expect(settings.locator('[data-list="audiences"] textarea[data-desc]').first()).toBeVisible();
        if (!phone) expect(await settings.evaluate(dialog => dialog.getBoundingClientRect().width)).toBeGreaterThan(640);
        await assertNoHorizontalOverflow(settings);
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
            await expect(modal.getByRole("tab", { name: stage, exact: true })).toHaveAttribute("aria-selected", "true");
          }

          // Each post opens at the top, even after the previous one was scrolled to its end.
          expect(await modalBody.evaluate(node => node.scrollTop)).toBe(0);
          if (stage !== "Archived") await checkFooter(stage);
          if (stage === "Idea") {
            await checkIdeaWorkspace();
            await checkToast();
          }
          if (stage === "Angle") await checkAngleWorkspace();
          if (stage === "Draft") await checkDraftWorkspace();
          if (["Approved", "Posted", "Archived"].includes(stage)) await checkPublishingWorkspace(stage);
          if (stage === "Posted") await checkReadonlyTabs();
          await assertNoHorizontalOverflow(modal);
          await assertNoHorizontalOverflow(modalBody);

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
          if (action) {
            await expect(modal.locator(`[data-action="${action}"]`)).toHaveCount(1);
            await assertInViewport(foot.locator(`.st-foot-right [data-action="${action}"]`), viewport);
          } else {
            await expect(foot.locator(".st-foot-right")).toHaveCount(0);
          }
          await assertNoHorizontalOverflow(foot);
          const tabs = modal.locator("#studioModalTabs");
          await assertNoHorizontalOverflow(tabs);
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

        async function checkSplit(left: Locator, right: Locator) {
          const first = await left.boundingBox(), second = await right.boundingBox();
          assert.ok(first && second);
          if (phone) {
            expect(Math.abs(first.x - second.x)).toBeLessThanOrEqual(1);
            expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
          } else {
            expect(second.x).toBeGreaterThanOrEqual(first.x + first.width);
            expect(Math.abs(first.y - second.y)).toBeLessThanOrEqual(1);
          }
        }

        async function assertNoHorizontalOverflow(item: Locator) {
          expect(await item.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        }

        async function checkWorkspaceSplit(selector = ".st-split") {
          const split = modalBody.locator(selector);
          const columns = split.locator(":scope > div");
          await expect(columns).toHaveCount(2);
          const left = columns.first(), right = columns.last();
          await checkSplit(left, right);
          await assertNoHorizontalOverflow(split);
          return { left, right };
        }

        async function assertAboveBodyFold(item: Locator) {
          const bodyBox = await modalBody.boundingBox();
          assert.ok(bodyBox);
          const box = await assertInViewport(item, viewport);
          expect(box.y).toBeGreaterThanOrEqual(bodyBox.y - 1);
          expect(box.y + box.height).toBeLessThanOrEqual(bodyBox.y + bodyBox.height + 1);
          return box;
        }

        async function checkIdeaWorkspace() {
          const form = modalBody.locator(".st-split.st-form");
          const setup = form.locator(".st-setup-card");
          await checkSplit(form.locator(":scope > div").first(), setup);
          expect(await modalBody.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
          if (phone) return;
          expect(await modalBody.evaluate(node => node.scrollHeight <= node.clientHeight)).toBe(true);
          for (const selector of ["#studioQuestion", "#studioTake", "#studioNote", '[aria-label="Post type"]', "#studioAudience", "#studioProvider", "#studioCompare"]) {
            await assertAboveBodyFold(form.locator(selector));
          }
          for (const button of await foot.getByRole("button").all()) {
            const box = await assertInViewport(button, viewport);
            const footer = await foot.boundingBox();
            assert.ok(footer);
            expect(box.y).toBeGreaterThanOrEqual(footer.y - 1);
            expect(box.y + box.height).toBeLessThanOrEqual(footer.y + footer.height + 1);
          }
        }

        async function checkAngleWorkspace() {
          const brief = modalBody.locator("details.st-idea-brief");
          const toolbar = modalBody.locator(".st-angles-bar");
          const warning = modalBody.locator(".st-warn", { hasText: "couldn't read the article" });
          const cards = modalBody.locator(".st-angle-grid > .st-angle-branch > .st-angle-card:first-child");
          const approval = modalBody.locator(".st-approve-angle");
          const manual = modalBody.locator("details.st-manual-angle");
          await expect(cards).toHaveCount(3);
          await expect(brief.locator(".st-chip")).toHaveCount(2);
          await expect(brief.locator("#studioTake")).toBeHidden();
          await expect(manual.locator("#manualTitle")).toBeHidden();
          await expect(cards.locator("details.st-refine:not([open])")).toHaveCount(3);
          await expect(cards.locator("[data-refine]").first()).toBeHidden();
          await checkSplit(approval, manual);
          expect(await modalBody.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
          const cardBoxes = [];
          for (const card of await cards.all()) {
            const box = phone ? await card.boundingBox() : await assertAboveBodyFold(card);
            assert.ok(box);
            cardBoxes.push(box);
          }
          const approvalBox = await approval.boundingBox();
          assert.ok(approvalBox);
          expect(approvalBox.y).toBeGreaterThanOrEqual(Math.max(...cardBoxes.map(box => box.y + box.height)));
          if (phone) {
            expect(cardBoxes[1].y).toBeGreaterThanOrEqual(cardBoxes[0].y + cardBoxes[0].height);
            expect(Math.abs(cardBoxes[1].x - cardBoxes[0].x)).toBeLessThanOrEqual(1);
          } else {
            for (const item of [brief, toolbar, warning]) await assertAboveBodyFold(item);
            expect(cardBoxes[1].x).toBeGreaterThanOrEqual(cardBoxes[0].x + cardBoxes[0].width);
            expect(Math.abs(cardBoxes[2].y - cardBoxes[0].y)).toBeLessThanOrEqual(1);
            expect(Math.max(...cardBoxes.map(box => box.height)) - Math.min(...cardBoxes.map(box => box.height))).toBeLessThanOrEqual(1);
          }

          const provider = await foot.locator("#approveProvider").boundingBox();
          assert.ok(provider);
          expect(provider.width).toBeLessThan(200);
          const summary = brief.locator("summary");
          await summary.click();
          const audience = await assertInViewport(brief.locator("#studioAudience"), viewport);
          expect(audience.width).toBeGreaterThan(280);
          expect(audience.width).toBeLessThanOrEqual(361);
          await summary.click();
          await expect(brief.locator("#studioAudience")).toBeHidden();

          await cards.first().getByRole("button", { name: "Use this" }).click();
          await expect(cards.first()).toHaveClass(/\bis-picked\b/);
          await expect(cards.first().getByRole("button", { name: "Selected" })).toHaveAttribute("aria-pressed", "true");
          await expect(approval.locator("#approveText")).toHaveValue(/Start with a clear hypothesis/);
          await expect(foot.locator("[data-needs-angle]:enabled")).toHaveCount(2);
          await cards.nth(1).getByRole("button", { name: "Use this" }).click();
          await expect(cards.first().getByRole("button", { name: "Use this" })).toHaveAttribute("aria-pressed", "false");
          await expect(cards.nth(1).getByRole("button", { name: "Selected" })).toHaveAttribute("aria-pressed", "true");
        }

        async function checkDraftWorkspace() {
          const { left, right } = await checkWorkspaceSplit(".st-draft-grid");
          const preview = right.locator("#studioPreview");
          await expect(preview.locator(".st-fold")).toHaveText("…see more");
          await expect(preview.locator(".st-fold")).toHaveCSS("display", "inline-block");
          await expect(preview.locator(".st-rest")).toHaveCSS("opacity", "0.65");
          await expect(preview).toHaveCSS("overflow-y", "auto");
          await expect(right.locator(".st-versions-panel")).toHaveAttribute("open", "");
          await expect(right.locator(".st-versions")).toHaveCSS("max-height", "180px");
          await expect(right.locator(".st-versions")).toContainText("Claude");
          await expect(right.locator(".st-approved-angle")).not.toHaveAttribute("open");
          await assertInViewport(foot.getByRole("button", { name: "Save version", exact: true }), viewport);
          if (phone) return;
          await assertAboveBodyFold(modalBody.locator(".st-warn"));
          for (const selector of ["#studioDraft", "#studioMeter", "#saveState"]) {
            await assertAboveBodyFold(left.locator(selector));
          }
          for (const selector of ["#studioPreview", "#reviseText", "#reviseProvider", "#reviseBtn"]) {
            await assertAboveBodyFold(right.locator(selector));
          }
        }

        async function checkPublishingWorkspace(stage: string) {
          const { left, right } = await checkWorkspaceSplit();
          await expect(left.getByText("First comment", { exact: true })).toBeVisible();
          const copyPost = right.getByRole("button", { name: "Copy post", exact: true });
          const copyComment = right.getByRole("button", { name: "Copy first comment", exact: true });
          const positions = right.getByRole("heading", { name: "Add to About me?" });
          const row = right.locator(".st-pos");
          const text = await row.locator(".st-pos-text").boundingBox();
          const actions = await row.locator(".st-actions").boundingBox();
          assert.ok(text && actions);
          expect(actions.x).toBeGreaterThan(text.x + text.width);
          expect(Math.abs(actions.y - text.y)).toBeLessThanOrEqual(1);
          const controls = [copyPost, copyComment, positions];
          if (stage === "Approved") {
            controls.push(right.locator("#postedUrl"));
          } else {
            const meta = modalBody.locator(".st-post-meta");
            await expect(meta).toHaveText(stage === "Archived" ? /^Posted .* · archived / : /^Posted .* · Archives /);
            await assertAboveBodyFold(meta.getByRole("link", { name: "Open the live post" }));
            if (stage === "Archived") controls.push(right.getByRole("button", { name: "Unarchive" }));
          }
          if (phone) return;
          for (const control of controls) await assertAboveBodyFold(control);
          const postBox = await copyPost.boundingBox(), commentBox = await copyComment.boundingBox();
          assert.ok(postBox && commentBox);
          expect(commentBox.x).toBeGreaterThanOrEqual(postBox.x + postBox.width);
          expect(Math.abs(commentBox.y - postBox.y)).toBeLessThanOrEqual(1);
        }

        // Earlier tabs show only Delete and Back, and nothing in the dialog can be edited.
        async function checkReadonlyTabs() {
          for (const earlier of stages.slice(0, -1)) {
            await modal.getByRole("tab", { name: earlier, exact: true }).click();
            await expect(modal.getByRole("tab", { name: earlier, exact: true })).toHaveAttribute("aria-selected", "true");
            await expect(foot.locator(".st-foot-right")).toHaveCount(0);
            await expect(foot.locator("[data-action]")).toHaveCount(2);
            await expect(modal.locator("input:enabled, textarea:enabled, select:enabled")).toHaveCount(0);
            const hint = modalBody.locator(".st-readonly-hint");
            await assertAboveBodyFold(hint);
            await expect(hint).toHaveCSS("border-radius", "99px");
            const { left, right } = await checkWorkspaceSplit();
            await assertNoHorizontalOverflow(modalBody);
            if (!phone) {
              await assertAboveBodyFold(left.locator(".st-label").first());
              await assertAboveBodyFold(right.locator(".st-label, summary").first());
            }
            if (earlier === "Angle") {
              await expect(right.getByRole("heading", { name: "All generated angles (2)" })).toBeVisible();
              const badge = right.locator(".st-angle-card .st-chip");
              await expect(badge).toHaveText("Approved");
              await expect(right.locator(".st-angle-card").filter({
                has: page.locator(".st-chip", { hasText: "Approved" }),
              })).toContainText("Start with a clear hypothesis");
            }
            if (earlier === "Draft") await expect(right.locator(".st-versions")).toContainText("Claude");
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
