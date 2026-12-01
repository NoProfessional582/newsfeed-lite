import { chromium, expect } from 'playwright/test';
import { mkdir } from 'node:fs/promises';

const baseURL = process.env.E2E_BASE_URL || 'http://localhost:4621';
const shots = process.env.E2E_SHOTS_DIR || '/home/nicho/.claude/jobs/d9672a77/tmp/e2e-run/shots';
await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
page.on('console', message => { if (message.type() === 'error') console.error('CONSOLE:', message.text()); });
page.on('pageerror', error => console.error('PAGE ERROR:', error.message));
page.on('requestfailed', request => console.error('REQUEST FAILED:', request.method(), request.url(), request.failure()?.errorText));
page.on('response', response => { if (response.status() >= 400) console.error('HTTP ERROR:', response.status(), response.url()); });
const shot = async (name: string) => page.screenshot({ path: `${shots}/${name}.png` });
try {
  await page.goto(baseURL);
  // The pressed state is on the button itself.
  let title = process.env.E2E_RESUME_TITLE;
  if (!title) {
  const unflagged = page.locator('button[data-idea][aria-pressed="false"]').first();
  await expect(unflagged).toBeVisible();
  title = await unflagged.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " card ")]').locator('h2, h3').first().innerText();
  console.log('Article:', title);
  await shot('01-feed');
  await unflagged.click();
  await page.getByLabel('Notes').fill('A useful topic for a practical discussion.');
  await shot('02-flag-dialog');
  await page.getByRole('dialog').getByRole('button', { name: 'Send to Studio' }).click();
  }
  await page.getByRole('button', { name: 'Studio', exact: true }).click();
  await page.getByRole('button', { name: title }).click();
  const modal = page.getByRole('dialog');
  if (!process.env.E2E_RESUME_TITLE) {
  await expect(modal.getByLabel('Note', { exact: false })).toBeVisible();
  await modal.getByRole('button', { name: 'Commentary' }).click();
  await modal.getByLabel('What did you think of the article?').fill('The practical implications deserve careful attention, especially for teams adopting this technology.');
  const audience = modal.getByLabel('Audience');
  const options = await audience.locator('option').count();
  if (options < 2) throw new Error('No configured audience available in Studio settings');
  await audience.selectOption({ index: 1 });
  await shot('03-idea');
  await modal.getByRole('button', { name: /^Generate angles with/ }).click();
  await expect(modal.getByRole('button', { name: 'Use this' }).first()).toBeVisible({ timeout: 180000 });
  await shot('04-angles');
  await modal.getByRole('button', { name: 'Use this' }).first().click();
  await modal.getByRole('button', { name: /^Approve and draft with/ }).click();
  }
  const draft = modal.getByRole('textbox', { name: 'Draft', exact: true });
  await expect(draft).toBeVisible({ timeout: 30000 });
  if (process.env.E2E_RETRY_DRAFT) {
    await shot('problem-draft-failed');
    console.error('DRAFT ERROR:', await modal.getByRole('alert').innerText());
    await modal.getByRole('alert').getByRole('button', { name: 'Retry' }).click();
  }
  await expect(draft).not.toHaveValue('', { timeout: 180000 });
  await expect(draft).toBeEditable({ timeout: 180000 });
  await shot('05-draft-ai');
  if (!process.env.E2E_RESUME_AFTER_REVISE) {
  await draft.fill((await draft.inputValue()) + '\n\nA practical takeaway: start small and measure the results.');
  await expect(modal.getByText('Saved', { exact: true })).toBeVisible({ timeout: 15000 });
  await modal.getByLabel('What should change?').fill('Make the opening more concise while keeping the practical takeaway.');
  await modal.getByRole('button', { name: /^Revise with/ }).click();
  await expect(modal.getByRole('button', { name: 'Save version' })).toBeDisabled({ timeout: 15000 });
  }
  await expect(modal.getByRole('button', { name: 'Save version' })).toBeEnabled({ timeout: 180000 });
  await expect(draft).toBeEditable({ timeout: 180000 });
  if (await modal.getByRole('alert').count()) {
    console.error('AI JOB ERROR:', await modal.getByRole('alert').allTextContents());
    await shot('problem-ai-job');
    throw new Error('AI job failed; see problem-ai-job.png');
  }
  await shot('06-revised');
  await modal.getByRole('button', { name: 'Save version' }).click();
  await expect(page.getByText('Version saved.')).toBeVisible();
  await shot('07-version');
  await modal.getByRole('button', { name: 'Approve draft' }).click();
  await expect(modal.getByRole('button', { name: 'Mark as posted' })).toBeVisible();
  await shot('08-approved');
  await modal.getByRole('button', { name: 'Copy post' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe('');
  const copyFirst = modal.getByRole('button', { name: 'Copy first comment' });
  if (await copyFirst.isEnabled()) {
    await copyFirst.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe('');
  }
  await modal.getByRole('button', { name: 'Mark as posted' }).click();
  await expect(modal.getByText(/^Posted /).first()).toBeVisible();
  await shot('09-posted');
  for (const stage of ['Idea', 'Angle', 'Draft', 'Approved']) {
    await modal.getByRole('tab', { name: stage, exact: true }).click();
    await shot(`10-summary-${stage.toLowerCase()}`);
    await expect(modal.locator('input:not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled]), select:not([disabled])')).toHaveCount(0);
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
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
}
