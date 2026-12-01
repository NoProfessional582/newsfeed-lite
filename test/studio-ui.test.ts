import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import { after, test } from "node:test";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import { parseHTML } from "linkedom";

const results = new URL("../test-results/", import.meta.url);
mkdirSync(results, { recursive: true });
const dataDir = mkdtempSync(fileURLToPath(new URL("studio-ui-", results)));
process.env.NEWSFEED_DATA_DIR = dataDir;
const database = await import("../src/db.ts");
after(() => {
  database.db.close();
  rmSync(dataDir, { recursive: true, force: true });
});
const studio = await import("../src/studio/store.ts");
const { studioRoutes } = await import("../src/studio/routes.ts");
const app = new Hono().route("/api/studio", studioRoutes);
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("../public/studio.js", import.meta.url), "utf8");
const source = database.insertSource("https://example.test/");
const editable = "input:not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled]), select:not([disabled])";

function seedPost(title: string, stage: "idea" | "angle" | "draft") {
  const url = new URL(encodeURIComponent(title), source.url).href;
  database.insertArticle({
    source_id: source.id, url, title, excerpt: "Fixture excerpt", image_path: null, image_url: null,
    author: null, published_at: null, categories: null,
  });
  const article = database.db.prepare("SELECT id FROM articles WHERE url = ?").get(url) as { id: number };
  const { post } = studio.createPost(article.id, "Fixture note");
  if (stage === "idea") return post.id;
  studio.moveToAngle(post.id, { type: "commentary", audience: studio.getSettings().audiences[0].name, take: "Fixture take" });
  if (stage === "draft") {
    studio.addManualAngle(post.id, { title: "Fixture angle", hook: "A hook", outline: "An outline" });
    studio.approveAngle(post.id, studio.getPostDetail(post.id).angles[0].id);
    studio.saveDraft(post.id, "Original draft");
  }
  return post.id;
}

function boot(fetchStudio: typeof app.request = app.request.bind(app)) {
  const { document, Event, CustomEvent } = parseHTML(html);
  const find = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document): T => {
    const element = root.querySelector<T>(selector);
    assert.ok(element, `Missing ${selector}`);
    return element;
  };

  const modal = find<HTMLDialogElement>("dialog#studioModal");
  const settings = find<HTMLDialogElement>("dialog#studioSettingsDlg");
  for (const dialog of [modal, settings]) {
    Object.defineProperties(dialog, {
      open: { get: () => dialog.hasAttribute("open") },
      showModal: { value: () => dialog.setAttribute("open", "") },
      close: {
        value: () => {
          if (!dialog.open) return;
          dialog.removeAttribute("open");
          queueMicrotask(() => dialog.dispatchEvent(new Event("close")));
        },
      },
    });
  }

  const messages: string[] = [];
  const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]!);
  runInNewContext(script, {
    document, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStudio,
    esc,
    href: (url: string) => /^https?:\/\//i.test(url) ? esc(url) : "#",
    host: (url: string) => new URL(url).hostname,
    toast: (message: string) => messages.push(message),
    ask: async () => true,
  }, { filename: "public/studio.js" });

  const click = (selector: string, root?: ParentNode) => find(selector, root).click();
  const tab = (stage: string) => find<HTMLButtonElement>(`[role="tab"][data-stage-tab="${stage}"]`, modal);
  return {
    document, modal, settings, find, click, tab, messages,
    async showBoard() {
      document.body.classList.add("studio-on");
      document.dispatchEvent(new CustomEvent("viewchange", { detail: "studio" }));
      await setImmediate();
    },
    async openPost(id: number) {
      click(`#studioBoard button[data-id="${id}"]`);
      await setImmediate();
      assert.ok(modal.open);
    },
    press(key: string, stage: string) {
      const target = tab(stage);
      target.focus();
      const event = new Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "key", { value: key });
      assert.equal(target.dispatchEvent(event), false, `${key} should be handled`);
    },
    edit(selector: string, value: string) {
      const field = find<HTMLInputElement | HTMLTextAreaElement>(selector, modal);
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    },
    submitSettings() {
      find("form", settings).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    },
  };
}

test("loads the board and opens and closes a post with the current and future tabs marked", async () => {
  const id = seedPost("An idea from the feed", "idea");
  const ui = boot();
  await ui.showBoard();
  const column = ui.find('#studioBoard section[aria-label="Idea"]');
  assert.match(ui.find(`button[data-id="${id}"]`, column).textContent!, /An idea from the feed/);
  assert.equal(ui.modal.open, false);
  await ui.openPost(id);
  assert.equal(ui.find("#studioModalTitle a", ui.modal).textContent, "An idea from the feed");
  assert.equal(ui.tab("idea").getAttribute("aria-selected"), "true");
  assert.equal(ui.tab("idea").disabled, false);
  assert.ok(ui.find("#studioNote", ui.modal));
  for (const stage of ["angle", "draft", "approved", "posted"]) assert.ok(ui.tab(stage).disabled);
  ui.click("#studioModalClose", ui.modal);
  assert.equal(ui.modal.open, false);
});

test("keyboard navigation wraps between enabled tabs and earlier stages are read-only", async t => {
  const ui = boot();
  // linkedom does not track focus. Stub it across modal tab rerenders in this test.
  let focused: Element = ui.document.body;
  Object.defineProperty(ui.document, "activeElement", { get: () => focused });
  t.mock.method(Object.getPrototypeOf(ui.document.createElement("button")), "focus", function (this: HTMLButtonElement) {
    focused = this;
  });
  const id = seedPost("Keyboard navigation", "draft");
  await ui.showBoard();
  await ui.openPost(id);
  assert.equal(ui.tab("draft").getAttribute("aria-selected"), "true");
  assert.ok(ui.find("#studioDraft", ui.modal));

  for (const [key, from, to] of [
    ["ArrowRight", "draft", "idea"],
    ["ArrowLeft", "idea", "draft"],
    ["Home", "draft", "idea"],
    ["ArrowRight", "idea", "angle"],
    ["End", "angle", "draft"],
  ]) {
    ui.press(key, from);
    await setImmediate();
    assert.equal(ui.tab(to).getAttribute("aria-selected"), "true");
    assert.equal(ui.tab(to).getAttribute("tabindex"), "0");
    assert.equal(ui.tab(from).getAttribute("aria-selected"), "false");
    assert.equal(ui.tab(from).getAttribute("tabindex"), "-1");
    assert.equal(ui.document.activeElement, ui.tab(to));
    if (to !== "draft") {
      assert.equal(ui.tab(to).disabled, false);
      assert.equal(ui.modal.querySelectorAll(editable).length, 0);
    }
  }
});

test("debounces draft edits and flushes pending edits on tab switch and dialog close", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ui = boot();
  const id = seedPost("Draft autosave", "draft");
  await ui.showBoard();
  await ui.openPost(id);
  ui.edit("#studioDraft", "Intermediate edit");
  t.mock.timers.tick(500);
  ui.edit("#studioDraft", "Edited in Studio");
  ui.edit("#studioHashtags", "#SQLite, #Chromium");
  ui.edit("#studioFirst", "A link belongs in the first comment.");
  t.mock.timers.tick(999);
  await setImmediate();
  assert.equal(studio.getPost(id).draft, "Original draft");
  t.mock.timers.tick(1);
  await setImmediate();
  const saved = studio.getPost(id);
  assert.equal(saved.draft, "Edited in Studio");
  assert.deepEqual(saved.hashtags, ["SQLite", "Chromium"]);
  assert.equal(saved.first_comment, "A link belongs in the first comment.");
  assert.equal(ui.find("#saveState", ui.modal).textContent, "Saved");

  ui.edit("#studioDraft", "Flushed before leaving Draft");
  ui.tab("angle").click();
  await setImmediate();
  assert.equal(ui.tab("angle").getAttribute("aria-selected"), "true");
  assert.equal(studio.getPost(id).draft, "Flushed before leaving Draft");
  ui.tab("draft").click();
  await setImmediate();
  ui.edit("#studioDraft", "Flushed when the dialog closed");
  ui.modal.close();
  await setImmediate();
  assert.equal(studio.getPost(id).draft, "Flushed when the dialog closed");
});

test("Retry uses the provider from the failed job", async () => {
  const id = seedPost("Failed angles job", "angle");
  const job = database.db.prepare(`INSERT INTO studio_jobs (post_id, kind, provider, status, error)
    VALUES (?, 'angles', 'claude', 'failed', 'Fixture provider error')`).run(id);
  const retries: unknown[] = [];
  const ui = boot(async (path, init) => {
    if (path === `/api/studio/posts/${id}/angles` && init?.method === "POST") {
      // Simulate the provider finishing so this test never launches an AI CLI.
      retries.push(JSON.parse(String(init.body)));
      database.db.prepare("UPDATE studio_jobs SET status = 'done' WHERE id = ?").run(job.lastInsertRowid);
      return Response.json({ job_ids: [Number(job.lastInsertRowid)] }, { status: 202 });
    }
    return app.request(path, init);
  });
  await ui.showBoard();
  await ui.openPost(id);
  const alert = ui.find('[role="alert"]', ui.modal);
  assert.match(alert.textContent!, /Fixture provider error/);
  const retry = ui.find<HTMLButtonElement>('button[data-action="retry"]', alert);
  assert.equal(retry.textContent, "Retry");
  assert.equal(retry.disabled, false);
  retry.click();
  await setImmediate();
  assert.deepEqual(retries, [{ providers: ["claude"] }]);
  assert.equal(ui.modal.querySelector('[role="alert"]'), null);
});

test("saves settings through Studio and reloads the persisted values", async () => {
  const ui = boot();
  ui.click("#studioSettingsBtn");
  await setImmediate();
  assert.ok(ui.settings.open);
  ui.find<HTMLTextAreaElement>("#setAbout", ui.settings).value = "I build tools for careful readers.";
  ui.find<HTMLInputElement>("#setDays", ui.settings).value = "42";
  ui.submitSettings();
  await setImmediate();
  assert.equal(ui.settings.open, false, ui.settings.querySelector("#setHint")?.textContent ?? "");
  assert.deepEqual(ui.messages, ["Settings saved."]);
  assert.equal(studio.getSettings().archiveDays, 42);

  ui.click("#studioSettingsBtn");
  await setImmediate();
  assert.ok(ui.settings.open);
  assert.equal(ui.find<HTMLTextAreaElement>("#setAbout", ui.settings).value, "I build tools for careful readers.");
  assert.equal(ui.find<HTMLInputElement>("#setDays", ui.settings).value, "42");
});
