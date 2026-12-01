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

const STAGE_ORDER = ["idea", "angle", "draft", "approved", "posted"] as const;
type Stage = typeof STAGE_ORDER[number];

function seedPost(title: string, stage: Stage) {
  const url = new URL(encodeURIComponent(title), source.url).href;
  database.insertArticle({
    source_id: source.id, url, title, excerpt: "Fixture excerpt", image_path: null, image_url: null,
    author: null, published_at: null, categories: null,
  });
  const article = database.db.prepare("SELECT id FROM articles WHERE url = ?").get(url) as { id: number };
  const { post } = studio.createPost(article.id, "Fixture note");
  if (stage === "idea") return post.id;
  studio.moveToAngle(post.id, { type: "commentary", audience: studio.getSettings().audiences[0].name, take: "Fixture take" });
  if (stage === "angle") return post.id;
  studio.addManualAngle(post.id, { title: "Fixture angle", hook: "A hook", outline: "An outline" });
  studio.approveAngle(post.id, studio.getPostDetail(post.id).angles[0].id);
  studio.saveDraft(post.id, "Original draft");
  if (stage === "draft") return post.id;
  studio.approveDraft(post.id);
  if (stage === "approved") return post.id;
  studio.markPosted(post.id, null);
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
  const body = find("#studioModalBody", modal);
  const foot = find("#studioModalFoot", modal);
  // The data-action values in a footer group, in order.
  const actions = (group: string) =>
    [...foot.querySelectorAll<HTMLElement>(`${group} [data-action]`)].map(b => b.dataset.action);
  const tab = (stage: string) => find<HTMLButtonElement>(`[role="tab"][data-stage-tab="${stage}"]`, modal);
  return {
    document, modal, settings, body, foot, actions, find, click, tab, messages,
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
    change(selector: string, value: string) {
      const field = find<HTMLSelectElement>(selector, modal);
      // linkedom's select.value is read-only, so the option is selected directly.
      for (const option of field.querySelectorAll("option")) option.toggleAttribute("selected", option.value === value);
      field.dispatchEvent(new Event("change", { bubbles: true }));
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
  assert.match(ui.find(`button[data-id="${id}"] .st-card-age`, column).textContent!, /flagged/);
  assert.equal(ui.modal.open, false);
  await ui.openPost(id);
  assert.equal(ui.find("#studioModalTitle a", ui.modal).textContent, "An idea from the feed ↗");
  assert.equal(ui.find("#studioModalTitle .st-ext", ui.modal).getAttribute("aria-hidden"), "true");
  assert.equal(ui.tab("idea").getAttribute("aria-selected"), "true");
  assert.equal(ui.tab("idea").disabled, false);
  const form = ui.find(".st-split", ui.body);
  const take = ui.find("#studioTake", form);
  assert.equal(ui.find('#studioQuestion[for="studioTake"]', form).nextElementSibling, take);
  assert.equal(take.getAttribute("rows"), "6");
  assert.equal(ui.find("#studioNote", take.parentElement!).getAttribute("rows"), "3");
  const setup = ui.find(".st-setup-card", form);
  for (const selector of ['[aria-label="Post type"]', 'label[for="studioAudience"]', "#studioAudience", "#studioProvider", "#studioCompare"]) {
    assert.ok(ui.find(selector, setup));
  }
  for (const stage of ["angle", "draft", "approved", "posted"]) assert.ok(ui.tab(stage).disabled);
  ui.click("#studioModalClose", ui.modal);
  assert.equal(ui.modal.open, false);
});

test("Posted cards show their post date and keep the unreadable article marker", async () => {
  const id = seedPost("A published post", "posted");
  database.db.prepare("INSERT INTO studio_jobs (post_id, kind, provider, status, fetched) VALUES (?, 'angles', 'openai', 'done', 0)").run(id);
  const ui = boot();
  await ui.showBoard();
  const age = ui.find(`#studioBoard button[data-id="${id}"] .st-card-age`);
  assert.match(age.textContent!, /^posted /);
  assert.ok(age.querySelector('[aria-label="Couldn\'t read the article"]'));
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

test("Draft preview folds at whitespace, preserving the full draft text", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ui = boot();
  const id = seedPost("Draft preview fold", "draft");
  await ui.showBoard();
  await ui.openPost(id);
  const preview = ui.find("#studioPreview", ui.body);
  const prefix = "<&> " + "word ".repeat(39) + "last";
  for (const [before, after] of [
    [prefix, "\ncomplete the sentence."],
    ["x".repeat(210), " rest"],
    ["Word " + "x".repeat(205), "\nrest"],
    ["x".repeat(210), "xyz"],
  ]) {
    ui.edit("#studioDraft", before + after);
    const fold = ui.find(".st-fold", preview);
    const contents = [...preview.childNodes];
    assert.equal(contents.slice(0, contents.indexOf(fold)).map(node => node.textContent).join(""), before);
    assert.equal(ui.find(".st-rest", preview).textContent, after);
  }
  const atLimit = "x".repeat(210);
  ui.edit("#studioDraft", atLimit);
  assert.equal(preview.textContent, atLimit);
  assert.equal(preview.querySelector(".st-fold"), null);
  ui.edit("#studioDraft", "   ");
  assert.ok(preview.querySelector(".st-preview-empty"));
  ui.modal.close();
  await setImmediate();
});

test("Draft version history uses display names in both workspaces", async () => {
  const ui = boot();
  const id = seedPost("Version authors", "draft");
  for (const author of ["agy", "claude", "codex"]) {
    database.db.prepare("INSERT INTO studio_versions (post_id, author, text) VALUES (?, ?, ?)").run(id, author, "Original draft");
  }
  const names = ["Codex", "Claude", "Gemini", "You"];
  const checkVersions = (restoreCount: number) => {
    const panel = ui.find("details.st-versions-panel[open]", ui.body);
    assert.equal(ui.find("summary", panel).textContent, "Version history (4)");
    assert.deepEqual([...panel.querySelectorAll(".st-version-head span")].map(span => span.textContent?.split(" · ")[0]), names);
    assert.equal(panel.querySelectorAll('[data-action="restore"]').length, restoreCount);
  };
  await ui.showBoard();
  await ui.openPost(id);
  checkVersions(4);
  ui.modal.close();
  await setImmediate();
  studio.approveDraft(id);
  await ui.showBoard();
  await ui.openPost(id);
  ui.tab("draft").click();
  await setImmediate();
  checkVersions(0);
});

test("publishing views show the post, first comment, and controls in their columns", async () => {
  const ui = boot();
  const id = seedPost("Publishing layout", "draft");
  studio.updatePost(id, { first_comment: "Read the source article." });
  studio.approveDraft(id);
  studio.setSuggestions(id, ["I prefer measurable outcomes."]);
  await ui.showBoard();
  await ui.openPost(id);
  const checkSplit = () => {
    const split = ui.find(".st-split", ui.body);
    const [left, right] = [...split.children];
    assert.deepEqual([...left.querySelectorAll(".st-post")].map(box => box.textContent), ["Original draft", "Read the source article."]);
    assert.equal(right.querySelectorAll(".st-copy-row [data-action^='copy-']:not([disabled])").length, 2);
    assert.equal(ui.find(".st-pos .st-actions", right).querySelectorAll("button").length, 2);
    return right;
  };

  const live = "https://www.linkedin.com/posts/example";
  ui.find<HTMLInputElement>("#postedUrl", checkSplit()).value = live;
  ui.click('[data-action="mark-posted"]', ui.foot);
  await setImmediate();
  assert.equal(studio.getPost(id).posted_url, live);
  assert.equal(checkSplit().querySelector("#postedUrl"), null);
  const posted = ui.find(".st-post-meta", ui.body);
  assert.match(posted.textContent!, /^Posted .+ · Archives in /);
  assert.equal(ui.find("a", posted).getAttribute("href"), live);

  ui.modal.close();
  await setImmediate();
  database.db.prepare("UPDATE studio_posts SET archived_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", id);
  ui.click('[data-mode="archive"]');
  await setImmediate();
  ui.click(`#studioArchive button[data-id="${id}"]`);
  await setImmediate();
  assert.match(ui.find(".st-post-meta", ui.body).textContent!, /^Posted .+ · archived /);
  assert.ok(ui.find('[data-action="unarchive"]', checkSplit()));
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
  const pillarDescription = ui.find<HTMLTextAreaElement>('[data-list="pillars"] [data-desc]', ui.settings);
  assert.equal(pillarDescription.tagName, "TEXTAREA");
  pillarDescription.value = "Longer description that wraps across multiple lines.";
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
  assert.equal(ui.find<HTMLTextAreaElement>('[data-list="pillars"] [data-desc]', ui.settings).value, "Longer description that wraps across multiple lines.");
});

test("Studio header and board/settings layout rules match the responsive design", () => {
  const { document } = parseHTML(html);
  const css = [...document.querySelectorAll("style")].map(style => style.textContent).join("\n");
  assert.match(css, /body\.studio-on #status, body\.studio-on #refresh, body\.studio-on #profileBtn, body\.studio-on #sourcesBtn \{ display: none !important; \}/);
  assert.equal(document.querySelector("#studioSettingsBtn span")?.textContent, "Settings");
  assert.equal(document.querySelector("#studioSettingsBtn")?.getAttribute("aria-label"), "Studio settings");
  assert.match(css, /\.st-board \{[^}]*align-items: stretch/);
  assert.match(css, /\.st-col \{[^}]*min-height: clamp\(360px, calc\(100vh - 210px\), 680px\)/);
  assert.match(css, /dialog\.st-settings-dlg \{ width: min\(860px, 92vw\); \}/);
  assert.match(css, /@media \(max-width: 767px\) \{\s*\.st-row \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});

test("each active stage puts its forward actions in the footer once, after Delete and Back", async () => {
  const expected: Record<Stage, string[]> = {
    idea: ["save-form", "to-angle", "generate"],
    angle: ["approve-manual", "approve-angle"],
    draft: ["save-version", "approve-draft"],
    approved: ["mark-posted"],
    posted: [],
  };
  const ui = boot();
  const ids = Object.fromEntries(STAGE_ORDER.map(stage => [stage, seedPost(`Footer at ${stage}`, stage)]));
  await ui.showBoard();
  for (const stage of STAGE_ORDER) {
    await ui.openPost(ids[stage]);
    assert.deepEqual(ui.actions(".st-foot-left"), stage === "idea" ? ["delete"] : ["delete", "back"], stage);
    assert.deepEqual(ui.actions(".st-foot-right"), expected[stage], stage);
    assert.ok(ui.find('.st-foot-left button.btn.danger[data-action="delete"]', ui.foot));
    assert.equal(ui.modal.querySelector(".destructive"), null);
    for (const action of [...expected[stage], "delete", "back"]) {
      assert.ok(ui.modal.querySelectorAll(`[data-action="${action}"]`).length <= 1, `${action} is duplicated at ${stage}`);
    }
    ui.click("#studioModalClose", ui.modal);
    await setImmediate();
  }
  // The Angle footer keeps its provider picker beside the approve button; only the form's Save stays in the body.
  await ui.openPost(ids.angle);
  assert.ok(ui.find("#approveProvider", ui.foot));
  assert.ok(ui.find('[data-action="save-form"]', ui.body));
  assert.equal(ui.body.querySelector('[data-action="approve-angle"]'), null);
});

test("earlier tabs show only Delete and Back in the footer and nothing editable", async () => {
  const ui = boot();
  const id = seedPost("Read-only tabs", "posted");
  database.db.prepare(`INSERT INTO studio_angles (post_id, provider, title, hook, outline)
    VALUES (?, 'claude', 'Another angle', 'Another hook', 'Another outline')`).run(id);
  await ui.showBoard();
  await ui.openPost(id);
  for (const stage of ["idea", "angle", "draft", "approved"]) {
    ui.tab(stage).click();
    await setImmediate();
    assert.deepEqual(ui.actions(".st-foot-left"), ["delete", "back"], stage);
    assert.equal(ui.foot.querySelector(".st-foot-right"), null, stage);
    assert.equal(ui.modal.querySelectorAll("input:not([disabled]), textarea:not([disabled]), select:not([disabled])").length, 0, stage);
    assert.ok(ui.find(".st-readonly-hint", ui.body));
    const split = ui.find(".st-split", ui.body);
    assert.equal(split.children.length, 2, stage);
    if (stage === "angle") {
      assert.equal(ui.find("h3", split).textContent, "All generated angles (2)");
      const badges = split.querySelectorAll(".st-angle-card .st-chip");
      assert.equal(badges.length, 1);
      assert.equal(badges[0].textContent, "Approved");
      assert.equal(badges[0].closest(".st-angle-card")?.querySelector("strong")?.textContent, "Fixture angle");
    }
  }
});

test("selecting an angle updates the cards, approval text and footer controls", async () => {
  const ui = boot();
  const angleId = seedPost("Footer sync at Angle", "angle");
  studio.addManualAngle(angleId, { title: "Picked angle", hook: "A hook", outline: "An outline" });
  studio.addManualAngle(angleId, { title: "Another angle", hook: "A second hook", outline: "Another outline" });
  studio.addManualAngle(angleId, { title: "One more angle", hook: "A third hook", outline: "One more outline" });
  database.db.prepare("UPDATE studio_angles SET provider = 'claude' WHERE post_id = ?").run(angleId);
  database.db.prepare("INSERT INTO studio_jobs (post_id, kind, provider, status, fetched) VALUES (?, 'angles', 'claude', 'done', 0)").run(angleId);
  const ideaId = seedPost("Footer sync at Idea", "idea");
  await ui.showBoard();

  await ui.openPost(angleId);
  const brief = ui.find("details.st-idea-brief", ui.body);
  assert.equal(brief.hasAttribute("open"), false);
  assert.match(ui.find("summary", brief).textContent!, /Brief.*Commentary.*Fixture take\s*Edit brief/s);
  assert.equal(brief.querySelectorAll("summary .st-chip").length, 2);
  const toolbar = ui.find(".st-angles-bar", ui.body);
  assert.equal(brief.nextElementSibling, toolbar);
  assert.equal(ui.find("h3", toolbar).textContent, "Angles");
  assert.equal(ui.find('[data-action="generate"]', toolbar).classList.contains("primary"), false);
  const warning = ui.find(".st-warn", ui.body);
  assert.equal(toolbar.nextElementSibling, warning);
  assert.match(warning.textContent!, /couldn't read the article/);
  const grid = ui.find(".st-angle-grid", ui.body);
  const cards = [...grid.querySelectorAll(".st-angle-card")];
  assert.equal(cards.length, 3);
  for (const card of cards) {
    const refine = ui.find("details.st-refine", card);
    assert.equal(refine.hasAttribute("open"), false);
    assert.equal(ui.find("summary", refine).textContent, "Refine this angle");
    assert.ok(ui.find('[data-action="refine"]', refine));
  }
  const split = ui.find(".st-split.st-angle-work", ui.body);
  assert.equal(grid.nextElementSibling, split);
  assert.equal(split.firstElementChild?.className, "st-approve-angle");
  assert.equal(ui.find("details.st-manual-angle", split).hasAttribute("open"), false);
  const approvalText = ui.find<HTMLTextAreaElement>("#approveText", split);
  assert.equal(approvalText.getAttribute("rows"), "5");
  const approve = ui.find<HTMLButtonElement>("#approveAngleBtn", ui.foot);
  assert.equal(approve.disabled, true);
  const buttons = cards.map(card => ui.find<HTMLButtonElement>('[data-action="use-angle"]', card));
  buttons[0].click();
  assert.equal(approve.disabled, false);
  assert.equal(ui.find<HTMLButtonElement>('[data-action="approve-manual"]', ui.foot).disabled, false);
  assert.match(approvalText.value, /Picked angle/);
  assert.equal(buttons[0].textContent, "Selected");
  buttons[1].click();
  assert.match(approvalText.value, /Another angle/);
  for (const [index, button] of buttons.entries()) {
    const selected = index === 1;
    assert.equal(button.textContent, selected ? "Selected" : "Use this");
    assert.equal(button.getAttribute("aria-pressed"), String(selected));
    assert.equal(cards[index].classList.contains("is-picked"), selected);
  }
  ui.change("#approveProvider", "codex");
  assert.equal(approve.textContent, "Approve and draft with Codex");
  ui.click("#studioModalClose", ui.modal);
  await setImmediate();

  await ui.openPost(ideaId);
  ui.change("#studioProvider", "claude");
  assert.equal(ui.find('[data-action="generate"]', ui.foot).textContent, "Generate angles with Claude");
});

test("an empty Angle stage opens the manual form and keeps the collapsed brief editable", async () => {
  const id = seedPost("Write my own angle", "angle");
  const ui = boot();
  await ui.showBoard();
  await ui.openPost(id);
  const brief = ui.find("details.st-idea-brief", ui.body);
  assert.equal(brief.hasAttribute("open"), false);
  assert.equal(ui.find("details.st-manual-angle", ui.body).hasAttribute("open"), true);
  assert.ok(ui.find('.st-angles-bar .btn.primary[data-action="generate"]', ui.body));

  brief.setAttribute("open", "");
  ui.edit("#studioNote", "Updated brief note");
  ui.edit("#studioTake", "Updated brief take");
  ui.click('[data-type="experience"]', brief);
  assert.equal(ui.find('[data-type="experience"]', brief).getAttribute("aria-pressed"), "true");
  ui.click('[data-action="save-form"]', brief);
  await setImmediate();
  assert.equal(studio.getPost(id).note, "Updated brief note");
  assert.equal(studio.getPost(id).take, "Updated brief take");
  assert.equal(studio.getPost(id).type, "experience");
  assert.match(ui.find(".st-brief-summary", ui.body).textContent!, /Updated brief take/);

  ui.edit("#manualTitle", "A manual title");
  ui.edit("#manualHook", "A manual hook");
  ui.edit("#manualOutline", "A manual outline");
  ui.click('[data-action="add-angle"]', ui.body);
  await setImmediate();
  assert.equal(ui.find("details.st-manual-angle", ui.body).hasAttribute("open"), false);
  assert.equal(ui.find('.is-picked [data-action="use-angle"][aria-pressed="true"]', ui.body).textContent, "Selected");
});

test("the modal body scrolls to the top for a new post or stage, and keeps its place on the same stage", async () => {
  const ui = boot();
  const first = seedPost("Scroll first", "angle");
  const second = seedPost("Scroll second", "draft");
  await ui.showBoard();

  await ui.openPost(first);
  ui.find("details.st-idea-brief", ui.body).setAttribute("open", "");
  ui.body.scrollTop = 400;
  ui.click('[data-action="save-form"]', ui.body);   // an in-place action on the same stage
  await setImmediate();
  assert.equal(ui.messages.at(-1), "Saved.");
  assert.equal(ui.body.scrollTop, 400);

  ui.tab("idea").click();
  await setImmediate();
  assert.equal(ui.body.scrollTop, 0);

  ui.body.scrollTop = 300;
  ui.click("#studioModalClose", ui.modal);
  await setImmediate();
  await ui.openPost(first);
  assert.equal(ui.body.scrollTop, 0, "reopening the same post starts at the top");

  ui.body.scrollTop = 250;
  ui.click('[data-action="back"]', ui.foot);   // moves the post back to Idea through act()
  await setImmediate();
  assert.equal(ui.tab("idea").getAttribute("aria-selected"), "true");
  assert.equal(ui.body.scrollTop, 0);
  ui.click("#studioModalClose", ui.modal);
  await setImmediate();

  ui.body.scrollTop = 500;
  await ui.openPost(second);
  assert.equal(ui.body.scrollTop, 0);
});
