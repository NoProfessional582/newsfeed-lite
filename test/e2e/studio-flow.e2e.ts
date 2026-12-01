import { chromium, expect } from 'playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';

const shots = resolve(process.env.E2E_SHOTS_DIR || 'test-results/e2e');
const port = process.env.E2E_PORT || '4621';
const baseURL = process.env.E2E_BASE_URL || `http://localhost:${port}`;
let temporaryDir: string | undefined;
let server: ChildProcess | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

async function prepareDatabase(dataDir: string) {
  if (existsSync('data/newsfeed.db')) {
    const db = new DatabaseSync('data/newsfeed.db', { readOnly: true });
    let hasArticles = false;
    try {
      const hasArticlesTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'articles'").get();
      hasArticles = !!hasArticlesTable && Number((db.prepare('SELECT COUNT(*) AS count FROM articles').get() as { count: number }).count) > 0;
      if (hasArticles) {
        db.exec(`VACUUM INTO '${join(dataDir, 'newsfeed.db').replaceAll("'", "''")}'`);
      }
    } finally {
      db.close();
    }
    if (hasArticles) {
      for (const name of ['models', 'images']) {
        const original = resolve('data', name);
        if (existsSync(original)) await symlink(original, join(dataDir, name), 'dir');
      }
      return;
    }
  }

  process.env.NEWSFEED_DATA_DIR = dataDir;
  const { db, insertArticle, insertSource, updateSource } = await import('../../src/db.ts');
  try {
    // Initialize the Studio schema, then leave the article unflagged for the feed walkthrough.
    await import('../../src/studio/store.ts');
    const source = insertSource('https://en.wikipedia.org/');
    updateSource(source.id, { title: 'Wikipedia', enabled: 0 });
    insertArticle({
      source_id: source.id,
      url: 'https://en.wikipedia.org/wiki/Raft_(algorithm)',
      title: 'Raft (algorithm)',
      excerpt: 'Raft is a consensus algorithm for distributed systems.',
      image_path: null,
      image_url: null,
      author: null,
      published_at: null,
      categories: null,
    });
  } finally {
    db.close();
  }
}

await mkdir(shots, { recursive: true });
try {
  if (!process.env.E2E_BASE_URL) {
    await mkdir('test-results', { recursive: true });
    temporaryDir = await mkdtemp(resolve('test-results/studio-data-'));
    await prepareDatabase(temporaryDir);
    // Avoid driving an unrelated server if the requested port is already in use.
    await new Promise<void>((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(Number(port), () => probe.close(error => error ? reject(error) : resolve()));
    });
    server = spawn('node', ['src/server.ts'], {
      env: { ...process.env, NEWSFEED_DATA_DIR: temporaryDir, NEWSFEED_PORT: port },
      stdio: 'inherit',
    });
    const deadline = Date.now() + 30000;
    while (true) {
      if (server.exitCode !== null) throw new Error(`Server exited with code ${server.exitCode}`);
      try {
        if ((await fetch(baseURL)).ok) break;
      } catch { /* Server is still starting. */ }
      if (Date.now() > deadline) throw new Error(`Server did not start at ${baseURL}`);
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  page.on('console', message => { if (message.type() === 'error') console.error('CONSOLE:', message.text()); });
  page.on('pageerror', error => console.error('PAGE ERROR:', error.message));
  page.on('requestfailed', request => console.error('REQUEST FAILED:', request.method(), request.url(), request.failure()?.errorText));
  page.on('response', response => { if (response.status() >= 400) console.error('HTTP ERROR:', response.status(), response.url()); });
  const shot = async (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
  try {
    await page.goto(baseURL);
    const unflagged = page.locator('button[data-idea][aria-pressed="false"]').first();
    await expect(unflagged).toBeVisible();
    const title = await unflagged.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " card ")]').locator('h2, h3').first().innerText();
    console.log('Article:', title);
    await shot('01-feed');
    await unflagged.click();
    await page.getByLabel('Notes').fill('A useful topic for a practical discussion.');
    await shot('02-flag-dialog');
    await page.getByRole('dialog').getByRole('button', { name: 'Send to Studio' }).click();
    await page.getByRole('button', { name: 'Studio', exact: true }).click();
    await page.getByRole('button', { name: title }).click();
    const modal = page.getByRole('dialog');
    const waitForJob = async (name: string, done: () => Promise<boolean>) => {
      let retries = 0;
      const deadline = Date.now() + 360000;
      while (Date.now() < deadline) {
        const alert = modal.getByRole('alert').filter({ has: page.getByRole('button', { name: 'Retry' }) });
        if (await alert.isVisible()) {
          console.error(`${name.toUpperCase()} ERROR:`, await alert.innerText());
          await shot(`problem-${name}${retries ? '-retry' : ''}`);
          if (retries++) throw new Error(`${name} failed after retry`);
          await alert.getByRole('button', { name: 'Retry' }).click();
        } else if (await done()) {
          return;
        }
        await page.waitForTimeout(500);
      }
      throw new Error(`Timed out waiting for ${name}`);
    };
    await expect(modal.getByLabel('Note', { exact: false })).toBeVisible();
    await modal.getByRole('button', { name: 'Commentary' }).click();
    await modal.getByLabel('What did you think of the article?').fill('The practical implications deserve careful attention, especially for teams adopting this technology.');
    const audience = modal.getByLabel('Audience');
    if (await audience.locator('option').count() < 2) throw new Error('No configured audience available in Studio settings');
    await audience.selectOption({ index: 1 });
    await shot('03-idea');
    await modal.getByRole('button', { name: /^Generate angles with/ }).click();
    await waitForJob('angles', () => modal.getByRole('button', { name: 'Use this' }).first().isVisible());
    await shot('04-angles');
    await modal.getByRole('button', { name: 'Use this' }).first().click();
    await modal.getByRole('button', { name: /^Approve and draft with/ }).click();
    const draft = modal.getByRole('textbox', { name: 'Draft', exact: true });
    await expect(draft).toBeVisible({ timeout: 30000 });
    await waitForJob('draft', async () => await draft.isEditable() && !!(await draft.inputValue()));
    await shot('05-draft-ai');
    await draft.fill((await draft.inputValue()) + '\n\nA practical takeaway: start small and measure the results.');
    await expect(modal.getByText('Saved', { exact: true })).toBeVisible({ timeout: 15000 });
    const revise = modal.locator('.st-draft-grid .st-revise');
    await revise.getByLabel('What should change?').fill('Make the opening more concise while keeping the practical takeaway.');
    await revise.getByRole('button', { name: /^Revise with/ }).click();
    await expect(modal.getByRole('button', { name: 'Save version' })).toBeDisabled({ timeout: 15000 });
    await expect(modal.getByRole('button', { name: 'Save version' })).toBeEnabled({ timeout: 180000 });
    await expect(draft).toBeEditable({ timeout: 180000 });
    if (await modal.getByRole('alert').count()) {
      console.error('REVISION ERROR:', await modal.getByRole('alert').allTextContents());
      await shot('problem-revision');
      throw new Error('Revision failed');
    }
    await shot('06-revised');
    const firstComment = 'Continue reading at the source article.';
    await modal.getByLabel(/^First comment/).fill(firstComment);
    await modal.getByRole('button', { name: 'Save version' }).click();
    await expect(page.getByText('Version saved.')).toBeVisible();
    await expect(modal.locator('.st-versions-panel summary')).toHaveText(/^Version history \(\d+\)$/);
    await shot('07-version');
    await modal.getByRole('button', { name: 'Approve draft' }).click();
    await expect(modal.getByRole('button', { name: 'Mark as posted' })).toBeVisible();
    const published = modal.locator('.st-split');
    await expect(published.getByText(firstComment, { exact: true })).toBeVisible();
    await shot('08-approved');
    const copy = published.locator('.st-copy-row');
    await copy.getByRole('button', { name: 'Copy post', exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe('');
    await copy.getByRole('button', { name: 'Copy first comment', exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(firstComment);
    const liveUrl = 'https://www.linkedin.com/posts/layout-walkthrough';
    await published.getByLabel(/^LinkedIn link/).fill(liveUrl);
    await modal.getByRole('button', { name: 'Mark as posted' }).click();
    const posted = modal.locator('.st-post-meta');
    await expect(posted).toHaveText(/^Posted /);
    await expect(posted.getByRole('link', { name: 'Open the live post' })).toHaveAttribute('href', liveUrl);
    await shot('09-posted');
    for (const stage of ['Idea', 'Angle', 'Draft', 'Approved']) {
      await modal.getByRole('tab', { name: stage, exact: true }).click();
      await expect(modal.locator('.st-readonly-hint')).toBeVisible();
      await expect(modal.locator('.st-split')).toHaveCount(1);
      await expect(modal.locator('input:enabled, textarea:enabled, select:enabled')).toHaveCount(0);
      await shot(`10-summary-${stage.toLowerCase()}`);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await shot('11-phone-modal');
    await page.setViewportSize({ width: 1440, height: 900 });
    await modal.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('region', { name: 'Posted' }).getByRole('button', { name: title })).toBeVisible();
    await shot('12-posted-board');
    console.log('PASS: walkthrough completed');
  } catch (error) {
    const alerts = await page.getByRole('alert').allTextContents();
    if (alerts.length) console.error('ALERTS:', alerts);
    await shot('failure');
    throw error;
  }
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise<void>(resolve => server!.once('exit', () => resolve()));
  }
  if (temporaryDir) await rm(temporaryDir, { recursive: true, force: true });
}
