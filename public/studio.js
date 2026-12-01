// Studio: flagged articles become LinkedIn posts, moving across a board (Idea, Angle, Draft, Approved,
// Posted). This file is the board, the post modal, the archive, the AI jobs (angles, refine, draft,
// revise) and settings. It uses app.js's esc, href, host, toast and ask.
(() => {
  const DAY = 86400e3;
  const FADE_AFTER = 14 * DAY;   // idea and angle cards older than this are faded
  const PREVIEW_CHARS = 210;     // LinkedIn shows this much before "…see more"
  const STAGES = [["idea", "Idea"], ["angle", "Angle"], ["draft", "Draft"], ["approved", "Approved"], ["posted", "Posted"]];
  const STAGE_KEYS = STAGES.map(([key]) => key);
  const STAGE_TITLE = { idea: "Idea", angle: "Angle", draft: "Draft", approved: "Approved", posted: "Posted" };
  const TYPE_LABEL = { commentary: "Commentary", experience: "Experience" };
  const QUESTION = {
    commentary: "What did you think of the article?",
    experience: "What experience would you like to discuss?",
  };
  const FORM_IDS = ["studioNote", "studioTake", "studioAudience"];
  const PROVIDER_NAME = { agy: "Gemini", claude: "Claude", codex: "Codex" };
  const PROVIDER_IDS = ["agy", "claude", "codex"];
  const KIND_DOING = { angles: "is finding angles", refine: "is refining the angle", draft: "is drafting", revise: "is revising", positions: "is checking About me" };
  const KIND_FAILED = { angles: "find angles", refine: "refine the angle", draft: "write the draft", revise: "revise the draft", positions: "check About me" };
  // The job kinds a stage shows failures for.
  const STAGE_KINDS = { angle: ["angles", "refine"], draft: ["draft", "revise"] };
  const MODAL_POLL_MS = 2000;
  const BOARD_POLL_MS = 5000;

  const el = (id) => document.getElementById(id);
  const stageIndex = (status) => STAGE_KEYS.indexOf(status);
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const dateLabel = (iso, { omitCurrentYear = false } = {}) => {
    const date = new Date(iso);
    const options = { month: "short", day: "numeric" };
    if (!omitCurrentYear || date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";
    return date.toLocaleDateString(undefined, options);
  };
  const providerName = (p) => PROVIDER_NAME[p] ?? p;
  // "Claude · claude-sonnet" when the model is set, else just the name.
  const providerLabel = (p, model) => (model ? `${providerName(p)} · ${model}` : providerName(p));
  const viewOn = () => document.body.classList.contains("studio-on");
  // Positions run quietly after approval, so they don't stop the buttons.
  const busy = () => (current?.running_jobs ?? []).some((j) => j.kind !== "positions");
  // Disables a control when asked to, or while any AI job runs on the open post.
  const off = (cond) => (cond || busy() ? " disabled" : "");

  // ─── State ────────────────────────────────────────────────────────────────
  let settings = null;   // GET /api/studio/settings
  let posts = [];        // what the board or the archive shows, as last loaded
  let mode = "board";    // "board" or "archive"
  let column = "idea";   // the tab showing on phones
  let current = null;    // the post open in the modal (full detail)
  let activeTab = "idea"; // the stage tab currently shown in the modal
  let lastModalView = null; // "<post id>:<tab or archived>" last drawn; a change scrolls the body back to the top
  let formType = null;   // Commentary or Experience on the form, until saved
  let picked = null;     // the angle chosen with "Use this"
  let pick = { provider: "agy", compare: false }; // the provider and Compare choice for generating angles
  let pending = null;    // draft fields typed but not yet saved: { id, body }
  let saveTimer = null;
  let query = "";        // the Studio search box, trimmed; while it has text, results replace the board
  let results = null;    // { semantic, results } from the last search
  let searchSeq = 0;     // numbers searches, so a slow answer never replaces a newer one
  let searchTimer = null;
  let similar = null;    // { angleId, post } when the picked angle is close to a post posted about before
  let modalPoll = null;  // timers for the modal's job poll, the board's poll and the elapsed clock
  let boardPoll = null;
  let clock = null;

  // ─── API ──────────────────────────────────────────────────────────────────
  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  async function api(path, { method = "GET", body } = {}) {
    const init = { method, headers: {} };
    if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body ?? {});
    }
    const r = await fetch(`/api/studio${path}`, init);
    if (r.status === 204) return null;
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(data.error || `Request failed (${r.status})`, r.status);
    return data;
  }

  // Server errors (JSON { error }) are written for the user, so they're shown as they are.
  function failed(e) {
    toast(e instanceof ApiError ? e.message : "Something went wrong. Try again.", null, "err");
  }

  async function ensureSettings() {
    if (!settings) settings = await api("/settings");
  }

  // ─── Text helpers ─────────────────────────────────────────────────────────
  function flaggedLine(p) {
    const days = Math.floor((Date.now() - Date.parse(p.created_at)) / DAY);
    return days < 1 ? "flagged today" : `flagged ${plural(days, "day")} ago`;
  }

  const isFaded = (p) => (p.status === "idea" || p.status === "angle") && Date.now() - Date.parse(p.created_at) > FADE_AFTER;

  const parseTags = (raw) =>
    [...new Set(raw.split(",").map((t) => t.trim().replace(/^#+/, "").trim().slice(0, 100)).filter(Boolean))].slice(0, 10);

  const postTags = (p) => p.hashtags.map((t) => `#${t}`).join(" ");
  const postText = (p) => [p.draft ?? "", postTags(p)].filter(Boolean).join("\n\n");
  const angleText = (a) => `${a.title}\n\n${a.hook}\n\n${a.outline}`;
  function readableError(text) {
    const raw = String(text ?? "").trim();
    const shortError = raw.match(/"short_error"\s*:\s*("(?:\\.|[^"\\])*")/);
    let line = raw;
    if (shortError) {
      try { line = JSON.parse(shortError[1]); } catch { /* Fall back to the raw error. */ }
    }
    line = line.split(/\r?\n/)[0].match(/^.*?[.!?](?=\s|$)/)?.[0] ?? line.split(/\r?\n/)[0];
    line = line.trim().slice(0, 200) || "No details were given.";
    const configurationIssue = /configuration|api[ -]?key|credential|unauthori[sz]ed/i.test(line);
    return { line, hint: configurationIssue ? "" : "This is usually temporary; try Retry." };
  }

  function elapsedSince(iso) {
    const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function archiveLine(p) {
    const left = Math.ceil((Date.parse(p.posted_at) + settings.archiveDays * DAY - Date.now()) / DAY);
    return left > 0 ? `Archives in ${plural(left, "day")}` : "Archives at the next check";
  }

  // ─── Board and archive ────────────────────────────────────────────────────
  function cardHtml(p) {
    const chips = [p.type && TYPE_LABEL[p.type], p.audience]
      .filter(Boolean)
      .map((c) => `<span class="st-chip">${esc(c)}</span>`)
      .join("");
    const running = (p.running_jobs ?? [])
      .map((job) => `<span class="st-running" aria-label="${esc(providerName(job.provider))} is working"><span class="st-spin" aria-hidden="true"></span>${esc(providerName(job.provider))}</span>`)
      .join("");
    return `<button type="button" class="st-card${isFaded(p) ? " is-faded" : ""}" data-id="${p.id}">
      <span class="st-card-title">${esc(p.article_title)}</span>
      <span class="st-card-meta">${esc(p.source_title || host(p.article_url))}</span>
      ${chips ? `<span class="st-chips">${chips}</span>` : ""}
      <span class="st-card-age">${p.fetch_warning ? warnDot : ""}${p.status === "posted" && p.posted_at ? `posted ${dateLabel(p.posted_at, { omitCurrentYear: true })}` : flaggedLine(p)}</span>
      ${running}
    </button>`;
  }

  // The amber marker on a board card whose article the agent couldn't read.
  const warnDot = `<span class="st-dot" title="Couldn't read the article" aria-label="Couldn't read the article"></span>`;

  function renderBoard() {
    const counts = Object.fromEntries(STAGES.map(([key]) => [key, 0]));
    for (const p of posts) if (p.status in counts) counts[p.status]++;
    el("studioTabs").innerHTML = STAGES.map(([key, label]) =>
      `<button type="button" role="tab" data-tab="${key}" aria-selected="${key === column}">${label} <span class="st-count">${counts[key]}</span></button>`,
    ).join("");
    el("studioBoard").innerHTML = STAGES.map(([key, label]) => {
      const cards = posts.filter((p) => p.status === key).map(cardHtml).join("");
      return `<section class="st-col${key === column ? " is-active" : ""}" aria-label="${label}">
        <h3 class="st-col-head">${label} <span class="st-count">${counts[key]}</span></h3>
        <div class="st-col-cards">${cards || `<p class="st-empty">Nothing here yet</p>`}</div>
      </section>`;
    }).join("");
  }

  function renderArchive() {
    el("studioArchive").innerHTML = posts.length
      ? posts.map(cardHtml).join("")
      : `<p class="st-empty">Nothing archived yet. Posts move here ${settings.archiveDays} days after they're posted.</p>`;
  }

  function renderList() {
    const archive = mode === "archive";
    const searching = query !== "";
    el("studioTabs").hidden = archive || searching;
    el("studioBoard").hidden = archive || searching;
    el("studioArchive").hidden = !archive || searching;
    el("studioResults").hidden = !searching;
    for (const b of el("studio").querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
    if (searching) renderResults();
    else if (archive) renderArchive();
    else renderBoard();
    syncPolling();
  }

  async function loadBoard() {
    if (query) return runSearch();
    try {
      posts = await api(mode === "archive" ? "/posts?archived=1" : "/posts");
    } catch (e) {
      return failed(e);
    }
    renderList();
  }

  // ─── Search: board and archive together, each result flagged as archived ───
  const resultHtml = (r) => `<button type="button" class="st-card st-result" data-id="${r.id}">
      <span class="st-card-title">${esc(r.article_title)}</span>
      <span class="st-chips"><span class="st-chip">${esc(STAGE_TITLE[r.status] ?? r.status)}</span>${r.archived ? `<span class="st-chip">archived</span>` : ""}</span>
      ${r.snippet ? `<span class="st-snippet">${esc(r.snippet)}</span>` : ""}
    </button>`;

  function renderResults() {
    const data = results ?? { results: [], semantic: true };
    const note = data.semantic ? "" : `<p class="st-hint">Keyword search only: the embedding model isn't available.</p>`;
    el("studioResults").innerHTML = note + (data.results.length
      ? data.results.map(resultHtml).join("")
      : `<p class="st-empty">Nothing in the board or the archive matches “${esc(query)}”.</p>`);
  }

  async function runSearch() {
    const seq = ++searchSeq;
    if (!query) {
      results = null;
      return renderList();
    }
    let data;
    try {
      data = await api(`/posts?q=${encodeURIComponent(query)}`);
    } catch (e) {
      if (seq === searchSeq) failed(e);
      return;
    }
    if (seq !== searchSeq) return; // a newer search has been asked for since
    results = data;
    renderList();
  }

  async function openStudio() {
    try {
      await ensureSettings();
    } catch (e) {
      return failed(e);
    }
    await loadBoard();
  }

  // ─── Post modal: shared parts ─────────────────────────────────────────────
  const articleHead = (p) => `
    <h2 id="studioModalTitle" class="st-article"><a href="${href(p.article_url)}" target="_blank" rel="noopener noreferrer">${esc(p.article_title)}<span class="st-ext" aria-hidden="true"> ↗</span></a></h2>
    <p class="st-source">${esc(p.source_title || host(p.article_url))} · ${flaggedLine(p)}</p>`;

  const postedLink = (p) =>
    p.posted_url ? ` · <a href="${href(p.posted_url)}" target="_blank" rel="noopener noreferrer">Open the live post<span class="st-ext" aria-hidden="true"> ↗</span></a>` : "";

  const copyButtons = (p) => `<button type="button" class="btn" data-action="copy-post">Copy post</button>
    <button type="button" class="btn" data-action="copy-first" ${p.first_comment ? "" : "disabled"}>Copy first comment</button>`;

  // The bar fixed at the bottom of the modal: Delete and Back (after Idea) on the left, and on the
  // post's current stage that stage's forward actions on the right. Each action exists only here.
  function footerHtml(p) {
    const left = `<button type="button" class="btn danger" data-action="delete">Delete</button>
      ${p.status === "idea" ? "" : `<button type="button" class="btn" data-action="back">Back</button>`}`;
    const right = activeTab === p.status ? FOOT_ACTIONS[p.status](p) : "";
    return `<div class="st-foot-left">${left}</div>${right ? `<div class="st-foot-right">${right}</div>` : ""}`;
  }

  const READONLY_HINT = `<p class="st-hint st-readonly-hint">To change this, go Back to this stage.</p>`;

  // A job's spinner line, with an elapsed timer counted from its start.
  function spinnerLine(job) {
    return `<div class="st-running st-job" role="status"><span class="st-spin" aria-hidden="true"></span>
      <span>${esc(providerName(job.provider))} ${KIND_DOING[job.kind] ?? "is working"}… <span data-since="${esc(job.started_at)}">${elapsedSince(job.started_at)}</span></span>
    </div>`;
  }

  // Failed jobs of this stage's kinds, with Retry where the action can be repeated.
  function failureHtml(p) {
    const kinds = STAGE_KINDS[p.status] ?? [];
    const jobs = p.latest_jobs ?? [];
    return jobs
      .filter((j) => j.status === "failed" && kinds.includes(j.kind) && !supersededFailure(j, jobs))
      .map((j) => {
        const error = j.error || "No details were given.";
        const readable = readableError(error);
        return `<div class="st-error" role="alert">
        <p><strong>${esc(providerName(j.provider))} couldn't ${KIND_FAILED[j.kind] ?? "finish"}.</strong></p>
        <p>${esc(readable.line)}</p>${readable.hint ? `<p class="st-hint">${esc(readable.hint)}</p>` : ""}
        <details><summary>Show details</summary><pre class="st-error-text">${esc(error)}</pre></details>
        ${retryable(p, j) ? `<div class="st-actions"><button type="button" class="btn" data-action="retry" data-job="${j.id}"${off(false)}>Retry</button></div>` : ""}
      </div>`;
      })
      .join("");
  }

  // A draft or revision that failed is history once a later one of its kind succeeded. Angles keep
  // each provider's failure, since the other providers' results don't replace it.
  const supersededFailure = (j, jobs) =>
    (j.kind === "draft" || j.kind === "revise") && jobs.some((o) => o.kind === j.kind && o.status === "done" && o.id > j.id);

  // Whether Retry can repeat a failed job. Each job row keeps what it asked for (its instruction and
  // angle), so this holds after a reload too.
  function retryable(p, j) {
    if (j.kind === "angles") return p.status === "angle";
    if (j.kind === "draft") return p.status === "draft" && !p.draft;
    if (j.kind === "refine") return p.status === "angle" && !!j.instruction && j.angle_id != null;
    if (j.kind === "revise") return p.status === "draft" && !!p.draft && !!j.instruction;
    return false;
  }

  // What the agent read: the fetch warning (amber, with Retry at the Angle stage) and its summary.
  // One block per provider that finished a job of this kind (a compare run has one each), limited to
  // `provider` when given.
  function sourceJobs(p, kind, provider = null) {
    return (p.latest_jobs ?? [])
      .filter((j) => j.kind === kind && j.status === "done" && (!provider || j.provider === provider));
  }

  function fetchWarningHtml(p, kind, retry) {
    return sourceJobs(p, kind)
      .map((job) => {
        if (job.fetched !== 0) return "";
        const name = esc(providerName(job.provider));
        return `<div class="st-warn" role="note"><p>${name} couldn't read the article — ${kind === "angles"
          ? "its angles are based on the title and excerpt only"
          : "the draft is based on the title and excerpt only"}.</p>${retry
          ? `<button type="button" class="btn" data-action="retry" data-job="${job.id}"${off(false)}>Retry</button>`
          : ""}</div>`;
      })
      .join("");
  }

  function readSummaryHtml(p, kind, provider = null) {
    return sourceJobs(p, kind, provider)
      .map((job) => {
        if (!job.source_summary) return "";
        const name = esc(providerName(job.provider));
        return `<div class="st-summary"><div class="st-label">What ${name} read</div><p>${esc(job.source_summary)}</p></div>`;
      })
      .join("");
  }

  function sourceHtml(p, kind, retry) {
    return fetchWarningHtml(p, kind, retry) + readSummaryHtml(p, kind);
  }

  // ─── Idea and Angle: the note, post type, take and audience form ──────────
  function formHtml(p, setupHtml = "") {
    const names = settings.audiences.map((a) => a.name);
    if (p.audience && !names.includes(p.audience)) names.push(p.audience);
    const options = names.map((n) => `<option value="${esc(n)}"${n === p.audience ? " selected" : ""}>${esc(n)}</option>`).join("");
    const types = Object.entries(TYPE_LABEL)
      .map(([t, label]) => `<button type="button" data-type="${t}" aria-pressed="${t === formType}">${label}</button>`)
      .join("");
    return `<div class="st-split st-form">
      <div>
        <label class="st-label" id="studioQuestion" for="studioTake">${QUESTION[formType]}</label>
        <textarea id="studioTake" class="st-field" rows="${setupHtml ? 6 : 3}" maxlength="2000">${esc(p.take ?? "")}</textarea>
        <label class="st-label" for="studioNote">Note <span>(optional)</span></label>
        <textarea id="studioNote" class="st-field" rows="${setupHtml ? 3 : 2}" maxlength="2000" placeholder="What caught your eye, or the point you'd want to make">${esc(p.note ?? "")}</textarea>
      </div>
      <div${setupHtml ? ' class="st-setup-card"' : ""}>
        <div class="st-label">Post type</div>
        <div class="seg" role="group" aria-label="Post type">${types}</div>
        <label class="st-label" for="studioAudience">Audience</label>
        <select id="studioAudience" class="st-field"><option value="">Choose an audience</option>${options}</select>
        ${names.length ? "" : `<p class="st-hint">No audiences yet. Add some in Studio settings.</p>`}
        ${setupHtml || `<div class="st-actions"><button type="button" class="btn" data-action="save-form">Save</button></div>`}
      </div>
    </div>`;
  }

  function readForm() {
    return {
      note: el("studioNote").value,
      type: formType,
      take: el("studioTake").value.trim(),
      audience: el("studioAudience").value,
    };
  }

  // Only the fields that have a value go out: the server refuses a blank take or audience.
  function formFields(f) {
    const fields = { note: f.note, type: f.type };
    if (f.take) fields.take = f.take;
    if (f.audience) fields.audience = f.audience;
    return fields;
  }

  function chooseType(t) {
    formType = t;
    for (const b of el("studioModalBody").querySelectorAll("[data-type]")) b.setAttribute("aria-pressed", String(b.dataset.type === t));
    el("studioQuestion").textContent = QUESTION[t];
  }

  function saveForm() {
    return act(`/posts/${current.id}`, { method: "PATCH", body: formFields(readForm()) }, "Saved.");
  }

  async function moveToAngle() {
    const f = readForm();
    if (!f.audience) return toast("Choose an audience first.", null, "err");
    if (!f.take) return toast("Write your take first.", null, "err");
    // The note, type, take and audience are saved before the post moves on.
    if (!(await act(`/posts/${current.id}`, { method: "PATCH", body: formFields(f) }))) return;
    return act(`/posts/${current.id}/to-angle`, { method: "POST", body: { type: f.type, audience: f.audience, take: f.take } },
      "Moved to Angle. Pick or write an angle next.");
  }

  // Idea: the form saves first, then the angles jobs move the post to Angle. The route answers
  // with job ids, so the detail is fetched again afterwards (see startAi).
  // The provider picker: one provider, or every compared provider when Compare is ticked.
  const joinNames = (ids) => {
    const names = ids.map(providerName);
    return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  };
  const providerOptions = (selected) =>
    PROVIDER_IDS.map((id) => `<option value="${id}"${id === selected ? " selected" : ""}>${esc(PROVIDER_NAME[id])}</option>`).join("");
  const chosenProviders = () => (pick.compare ? [...settings.compareProviders] : [pick.provider]);

  // The provider select and the Compare checkbox beside the Generate button.
  const generatePickHtml = () => `<select id="studioProvider" class="st-field" aria-label="Provider"${pick.compare ? " disabled" : ""}>${providerOptions(pick.provider)}</select>
      <label class="st-check"><input type="checkbox" id="studioCompare"${pick.compare ? " checked" : ""}> Compare (${esc(joinNames(settings.compareProviders))})</label>`;

  function generateText() {
    if (pick.compare) return `Compare with ${joinNames(settings.compareProviders)}`;
    return `Generate ${current?.angles?.length ? "more " : ""}angles with ${providerName(pick.provider)}`;
  }

  // Keeps the Generate button's words and the provider select in step with the picker.
  function syncGenerate() {
    const btn = el("studioModal").querySelector('[data-action="generate"]');
    if (btn) btn.textContent = generateText();
    const select = el("studioProvider");
    if (select) select.disabled = pick.compare;
  }

  // Starts the angles jobs for the chosen providers. The form saves first when it's the Idea stage.
  // The route answers with job ids, so the detail is fetched again afterwards (see startAi).
  async function generateAngles({ withForm = false, providers = null } = {}) {
    const body = { providers: providers ?? chosenProviders() };
    if (withForm) {
      const f = readForm();
      if (!f.audience) return toast("Choose an audience first.", null, "err");
      if (!f.take) return toast("Write your take first.", null, "err");
      try {
        await api(`/posts/${current.id}`, { method: "PATCH", body: formFields(f) });
      } catch (e) {
        return failed(e);
      }
      Object.assign(body, { type: f.type, audience: f.audience, take: f.take });
    }
    return startAi(`/posts/${current.id}/angles`, body);
  }

  const ideaStage = (p) => formHtml(p, `<div class="st-label">AI generation</div>
      <div class="st-generate-controls">${generatePickHtml()}</div>`);

  const ideaActions = () => `<button type="button" class="btn" data-action="save-form">Save</button>
      <button type="button" class="btn" data-action="to-angle">Move to Angle</button>
      <button type="button" class="btn primary" data-action="generate"${off(false)}>${esc(generateText())}</button>`;

  // ─── Angle ────────────────────────────────────────────────────────────────
  // Refined angles sit under their parent (parent_id), indented, with the instruction shown.
  // Compare mode lists the default provider first, then the compared ones in their order.
  function angleGroups(p) {
    const roots = p.angles.filter((a) => (a.parent_id ?? null) === null);
    const order = [settings.provider, ...settings.compareProviders];
    const rank = (provider) => (order.indexOf(provider) < 0 ? order.length : order.indexOf(provider));
    return [...new Set(roots.map((a) => a.provider))]
      .sort((x, y) => rank(x) - rank(y))
      .map((provider) => ({ provider, roots: roots.filter((a) => a.provider === provider) }));
  }

  function angleTree(p, parentId, depth, cardFn = angleCardHtml) {
    return p.angles
      .filter((a) => (a.parent_id ?? null) === parentId)
      .map((a) => cardFn(a, depth) + angleTree(p, a.id, depth + 1, cardFn))
      .join("");
  }

  // The cards for one provider's top-level angles in a multi-column grid, each root grouped with its refinements.
  const angleCardsHtml = (p, roots, cardFn = angleCardHtml) => `<div class="st-angle-grid">${roots
    .map((a) => `<div class="st-angle-branch">${cardFn(a, 0) + angleTree(p, a.id, 1, cardFn)}</div>`)
    .join("")}</div>`;

  function angleCardHtml(a, depth) {
    const on = a.id === picked;
    const from = a.provider === "manual" ? "Written by you" : providerLabel(a.provider, a.model);
    const indent = depth > 0 ? ` st-depth-${Math.min(depth, 3)}` : "";
    return `<div class="st-angle-card${on ? " is-picked" : ""}${indent}" data-angle-card="${a.id}">
      <div class="st-angle-head">
        <div><strong>${esc(a.title)}</strong> <span class="st-card-age">${esc(from)}</span></div>
        <button type="button" class="btn" data-action="use-angle" data-angle="${a.id}" aria-pressed="${on}">${on ? "Selected" : "Use this"}</button>
      </div>
      ${a.instruction ? `<p class="st-refined">Refined: “${esc(a.instruction)}”</p>` : ""}
      <p class="st-angle-hook">${esc(a.hook)}</p>
      <p class="st-angle-outline">${esc(a.outline)}</p>
      <details class="st-refine">
        <summary>Refine this angle</summary>
        <div class="st-refine-form">
          <textarea id="refine-${a.id}" class="st-field" rows="2" maxlength="1000" data-refine="${a.id}" aria-label="Refinement instructions" placeholder="e.g. make the hook a question"${off(false)}></textarea>
          <div class="st-actions">
            <select class="st-field" data-refine-provider="${a.id}" aria-label="Provider for this refinement"${off(false)}>${providerOptions(settings.provider)}</select>
            <button type="button" class="btn" data-action="refine" data-angle="${a.id}"${off(false)}>Refine</button>
          </div>
        </div>
      </details>
    </div>`;
  }

  function angleStage(p) {
    const chosen = p.angles.find((a) => a.id === picked);
    const groups = angleGroups(p);
    const chips = [TYPE_LABEL[p.type], p.audience]
      .filter(Boolean)
      .map((c) => `<span class="st-chip">${esc(c)}</span>`)
      .join("");
    let list;
    if (!groups.length) {
      list = sourceHtml(p, "angles", true) + `<p class="st-hint">No angles yet. Generate some, or write your own below.</p>`;
    } else if (groups.length > 1) {
      // Compare mode: a heading per provider, with what it read and the angles it wrote.
      list = fetchWarningHtml(p, "angles", true) + groups
        .map((g) => {
          const title = g.provider === "manual" ? "Written by you" : providerLabel(g.provider, g.roots[0].model);
          return `<section class="st-group"><h4 class="st-group-title">${esc(title)}</h4>${readSummaryHtml(p, "angles", g.provider)}${angleCardsHtml(p, g.roots)}</section>`;
        })
        .join("");
    } else {
      list = sourceHtml(p, "angles", true) + angleCardsHtml(p, groups[0].roots);
    }
    return `<details class="st-idea-brief">
        <summary>
          <span class="st-brief-summary">
            <strong>Brief</strong>${chips}
            ${p.take ? `<span class="st-brief-take">${esc(p.take)}</span>` : ""}
            <span class="st-brief-edit">Edit brief</span>
          </span>
        </summary>
        ${formHtml(p)}
      </details>
      <div class="st-angles-bar">
        <h3 class="st-section-title">Angles</h3>
        <div class="st-generate-controls">${generatePickHtml()}
          <button type="button" class="btn${p.angles.length ? "" : " primary"}" data-action="generate"${off(false)}>${esc(generateText())}</button>
        </div>
      </div>
      ${list}
      <div class="st-split st-angle-work">
        <div class="st-approve-angle">
          <label class="st-label" for="approveText">Approve angle</label>
          <textarea id="approveText" class="st-field" rows="5" placeholder="Pick an angle above, then edit it here">${esc(chosen ? angleText(chosen) : "")}</textarea>
          <div id="studioSimilar" class="st-similar-slot">${similarHtml()}</div>
          <p class="st-hint">Approving locks the angle and moves the post to Draft.</p>
        </div>
        <details class="st-manual-angle"${p.angles.length ? "" : " open"}>
          <summary>Write my own angle</summary>
          <label class="st-label" for="manualTitle">Title</label>
          <input id="manualTitle" class="st-field" type="text" maxlength="300">
          <label class="st-label" for="manualHook">Hook <span>(the opening line or two)</span></label>
          <textarea id="manualHook" class="st-field" rows="2" maxlength="1000"></textarea>
          <label class="st-label" for="manualOutline">Outline <span>(two to four points)</span></label>
          <textarea id="manualOutline" class="st-field" rows="4" maxlength="2000"></textarea>
          <div class="st-actions"><button type="button" class="btn" data-action="add-angle">Add angle</button></div>
        </details>
      </div>`;
  }

  function angleActions(p) {
    const chosen = p.angles.some((a) => a.id === picked);
    return `<button type="button" class="btn" data-action="approve-manual" data-needs-angle${off(!chosen)}>Approve, I'll write it</button>
      <select id="approveProvider" class="st-field" aria-label="Provider for the draft"${off(false)}>${providerOptions(settings.provider)}</select>
      <button type="button" id="approveAngleBtn" class="btn primary" data-action="approve-angle" data-needs-angle${off(!chosen)}>Approve and draft with ${esc(providerName(settings.provider))}</button>`;
  }

  // The warning for the picked angle: a close approved or posted post. It never blocks approval.
  function similarHtml() {
    if (!similar || similar.angleId !== picked) return "";
    const s = similar.post;
    const verb = s.status === "approved" ? "approved" : "posted";
    const when = s.posted_at ? ` on ${dateLabel(s.posted_at)}` : "";
    return `<div class="st-warn st-similar" role="note">
      <p>Close to <button type="button" class="st-link" data-action="open-post" data-id="${s.id}">${esc(s.title)}</button> you ${verb}${esc(when)}.</p>
      <p class="st-hint">A warning only. You can still approve.</p>
    </div>`;
  }

  // Asks the server whether the picked angle is close to earlier work. Quiet when it can't say.
  async function checkSimilar(angleId) {
    const a = current.angles.find((x) => x.id === angleId);
    const postId = current.id;
    if (!a) return;
    let found;
    try {
      found = (await api(`/posts/${postId}/similar?text=${encodeURIComponent(angleText(a))}`)).similar_post;
    } catch {
      return;
    }
    if (current?.id !== postId || picked !== angleId) return;
    similar = found ? { angleId, post: found } : null;
    const slot = el("studioSimilar");
    if (slot) slot.innerHTML = similarHtml();
  }

  function pickAngle(id) {
    picked = id;
    similar = null;
    const a = current.angles.find((x) => x.id === id);
    el("approveText").value = a ? angleText(a) : "";
    if (el("studioSimilar")) el("studioSimilar").innerHTML = "";
    checkSimilar(id);
    for (const card of el("studioModal").querySelectorAll("[data-angle-card]")) {
      const on = Number(card.dataset.angleCard) === id;
      card.classList.toggle("is-picked", on);
      const button = card.querySelector("[data-action='use-angle']");
      button.setAttribute("aria-pressed", String(on));
      button.textContent = on ? "Selected" : "Use this";
    }
    for (const b of el("studioModal").querySelectorAll("[data-needs-angle]")) b.disabled = !a || busy();
  }

  function addManual() {
    const title = el("manualTitle").value.trim();
    const hook = el("manualHook").value.trim();
    const outline = el("manualOutline").value.trim();
    if (!title || !hook || !outline) return toast("Give the angle a title, a hook and an outline.", null, "err");
    return act(`/posts/${current.id}/angles/manual`, { method: "POST", body: { title, hook, outline } },
      "Angle added. It's selected below.", {
        keep: true,
        onDone: (detail) => { picked = detail.angles.at(-1)?.id ?? null; },
      });
  }

  function startRefine(angleId, instruction, provider) {
    return startAi(`/angles/${angleId}/refine`, { instruction, provider });
  }

  function refineAngle(angleId) {
    const box = el("studioModalBody").querySelector(`[data-refine="${angleId}"]`);
    const instruction = box?.value.trim() ?? "";
    if (!instruction) return toast("Say what to change first.", null, "err");
    const provider = el("studioModalBody").querySelector(`[data-refine-provider="${angleId}"]`)?.value ?? settings.provider;
    return startRefine(angleId, instruction, provider);
  }

  // draft: true writes the draft with the chosen provider straight away; false only approves the angle.
  function approveAngle(draft) {
    if (!picked) return;
    const body = { angle_id: picked, edits: el("approveText").value, draft };
    if (draft) body.provider = el("approveProvider").value;
    return act(`/posts/${current.id}/approve-angle`, { method: "POST", body }, "Angle approved.");
  }

  // ─── Draft: editor, LinkedIn preview, autosave and versions ───────────────
  function previewHtml(text, tags) {
    if (!text.trim()) return `<span class="st-preview-empty">Your post will appear here.</span>`;
    let cut = PREVIEW_CHARS;
    if (text.length > PREVIEW_CHARS) {
      for (let i = PREVIEW_CHARS; i >= 0; i--) {
        if (/\s/.test(text[i])) {
          cut = i;
          break;
        }
      }
    }
    const shown = esc(text.slice(0, cut));
    const rest = text.slice(cut);
    const body = rest ? `${shown}<span class="st-fold">…see more</span><span class="st-rest">${esc(rest)}</span>` : shown;
    return tags.length ? `${body}\n\n<span class="st-preview-tags">${esc(tags.map((t) => `#${t}`).join(" "))}</span>` : body;
  }

  // Length meter, hashtag chips, preview and the approve button, all from what's in the editor now.
  // The meter only informs: it never blocks saving or approving.
  function refreshDraftView() {
    const text = el("studioDraft").value;
    const tags = parseTags(el("studioHashtags").value);
    const { min, max } = settings.lengthTarget;
    const inside = text.length >= min && text.length <= max;
    const meter = el("studioMeter");
    meter.className = `st-meter ${inside ? "ok" : "warn"}`;
    meter.textContent = `${text.length.toLocaleString()} characters · aim for ${min.toLocaleString()} to ${max.toLocaleString()}`;
    el("studioTags").innerHTML = tags.map((t) => `<span class="st-chip">#${esc(t)}</span>`).join("");
    el("studioPreview").innerHTML = previewHtml(text, tags);
    el("approveDraftBtn").disabled = !text.trim() || busy();
  }

  function versionHtml(v, readonly = false) {
    const when = new Date(v.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const snippet = v.text.length > 160 ? `${v.text.slice(0, 160)}…` : v.text;
    return `<li class="st-version">
      <div class="st-version-head">
        <span>${esc(v.author === "you" ? "You" : providerName(v.author))} · ${esc(when)}</span>
        ${readonly ? "" : `<button type="button" class="btn" data-action="restore" data-vid="${v.id}"${off(false)}>Restore</button>`}
      </div>
      <p>${esc(snippet)}</p>
    </li>`;
  }

  const readonlyVersionHtml = (v) => versionHtml(v, true);

  function versionHistoryHtml(versions, renderVersion = versionHtml) {
    return `<details class="st-versions-panel"${versions.length ? " open" : ""}>
      <summary>Version history (${versions.length})</summary>
      ${versions.length ? `<ul class="st-versions">${versions.map((v) => renderVersion(v)).join("")}</ul>` : `<p class="st-hint">No versions saved yet.</p>`}
    </details>`;
  }

  // While the draft or a revision is being written, the editor is read-only: an edit would
  // make the job fail on purpose.
  const isWriting = (p) => p.running_job?.kind === "draft" || p.running_job?.kind === "revise";

  function draftStage(p) {
    const writing = isWriting(p);
    const ro = writing ? " readonly" : "";
    return `${fetchWarningHtml(p, "draft", false)}<div class="st-split st-draft-grid">
        <div>
          ${writing ? `<p class="st-hint st-busy" role="status">${esc(providerName(p.running_job.provider))} is writing… editing now would cancel it</p>` : ""}
          <label class="st-label" for="studioDraft">Draft</label>
          <textarea id="studioDraft" class="st-field" rows="8" maxlength="6000"${ro} placeholder="Write the post, or edit it here">${esc(p.draft ?? "")}</textarea>
          <div class="st-draft-meta">
            <div class="st-meter" id="studioMeter" aria-live="polite"></div>
            <p class="st-save-state" id="saveState" aria-live="polite"></p>
          </div>
          <label class="st-label" for="studioHashtags">Hashtags <span>(comma separated)</span></label>
          <input id="studioHashtags" class="st-field" type="text" value="${esc(p.hashtags.map((t) => `#${t}`).join(", "))}"${ro}>
          <div class="st-chips" id="studioTags"></div>
          <label class="st-label" for="studioFirst">First comment <span>(where the link goes)</span></label>
          <textarea id="studioFirst" class="st-field" rows="2" maxlength="2000"${ro}>${esc(p.first_comment ?? "")}</textarea>
        </div>
        <div>
          <div class="st-label">LinkedIn preview</div>
          <div class="st-preview" id="studioPreview"></div>
          <div class="st-revise">
            <label class="st-label" for="reviseText">What should change?</label>
            <textarea id="reviseText" class="st-field" rows="2" maxlength="1000" placeholder="e.g. a shorter hook, or cut the second paragraph"${off(false)}></textarea>
            <div class="st-actions">
              <select id="reviseProvider" class="st-field" aria-label="Provider for the revision"${off(false)}>${providerOptions(settings.provider)}</select>
              <button type="button" id="reviseBtn" class="btn" data-action="revise"${off(false)}>Revise with ${esc(providerName(settings.provider))}</button>
            </div>
          </div>
          <details class="st-approved-angle">
            <summary>Approved angle</summary>
            <div class="st-box st-angle">${esc(p.angle ?? "")}</div>
            ${readSummaryHtml(p, "draft")}
          </details>
          ${versionHistoryHtml(p.versions)}
        </div>
      </div>`;
  }

  const draftActions = (p) => `<button type="button" class="btn" data-action="save-version"${off(isWriting(p))}>Save version</button>
      <button type="button" class="btn primary" id="approveDraftBtn" data-action="approve-draft"${off(isWriting(p))}>Approve draft</button>`;

  function startRevise(instruction, provider) {
    return startAi(`/posts/${current.id}/revise`, { instruction, provider });
  }

  function reviseDraft() {
    const instruction = el("reviseText").value.trim();
    if (!instruction) return toast("Say what to change first.", null, "err");
    return startRevise(instruction, el("reviseProvider").value);
  }

  function setSaveState(text, isErr) {
    const s = el("saveState");
    if (!s) return;
    s.textContent = text;
    s.classList.toggle("err", !!isErr);
  }

  // Each edit replaces the pending save, so one PATCH always carries the latest draft, hashtags and comment.
  function queueDraftSave() {
    pending = {
      id: current.id,
      body: {
        draft: el("studioDraft").value,
        hashtags: parseTags(el("studioHashtags").value),
        first_comment: el("studioFirst").value,
      },
    };
    setSaveState("Editing…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushDraft, 1000);
  }

  // Saves the pending draft fields now. Resolves true when nothing is left unsaved; false keeps the
  // edits pending so the next save or close tries again.
  async function flushDraft() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!pending) return true;
    const { id, body } = pending;
    pending = null;
    try {
      const saved = await api(`/posts/${id}`, { method: "PATCH", body });
      if (current?.id === id) Object.assign(current, saved);
      if (!pending) setSaveState("Saved");
      return true;
    } catch (e) {
      if (!pending) pending = { id, body };
      setSaveState("Not saved yet. Try again.", true);
      failed(e);
      return false;
    }
  }

  function saveVersion() {
    return act(`/posts/${current.id}/versions`, { method: "POST", body: { text: el("studioDraft").value } }, "Version saved.");
  }

  // ─── Approved and Posted ──────────────────────────────────────────────────
  const firstCommentHtml = (p) => p.first_comment
    ? `<div class="st-label">First comment</div><div class="st-box st-post">${esc(p.first_comment)}</div>`
    : "";

  const postBodyHtml = (p) => `<div class="st-label">The post</div>
    <div class="st-box st-post">${esc(postText(p))}</div>`;

  function publishedSplitHtml(p, controls = "") {
    return `<div class="st-split">
      <div>${postBodyHtml(p)}${firstCommentHtml(p)}</div>
      <div>
        <div class="st-copy-row">${copyButtons(p)}</div>
        ${controls}
        ${positionsHtml(p)}
      </div>
    </div>`;
  }

  function approvedStage(p) {
    return publishedSplitHtml(p, `<label class="st-label" for="postedUrl">LinkedIn link <span>(optional, once it's live)</span></label>
      <input id="postedUrl" class="st-field" type="url" placeholder="https://www.linkedin.com/posts/...">`);
  }

  const postedMetaHtml = (p, status) =>
    `<p class="st-source st-post-meta">Posted ${dateLabel(p.posted_at)} · ${status}${postedLink(p)}</p>`;

  function postedStage(p) {
    return postedMetaHtml(p, archiveLine(p)) + publishedSplitHtml(p);
  }

  // Views the post takes that About me doesn't state. Add appends one to About me; Dismiss drops it.
  function positionsHtml(p) {
    const items = p.position_suggestions ?? [];
    if (!items.length) return "";
    return `<section class="st-positions" aria-label="Add to About me">
      <h3 class="st-section-title">Add to About me?</h3>
      <ul class="st-pos-list">${items.map((t, i) => `<li class="st-pos">
        <span class="st-pos-text">${esc(t)}</span>
        <span class="st-actions">
          <button type="button" class="btn" data-action="pos-add" data-pos="${i}"${off(false)}>Add</button>
          <button type="button" class="btn" data-action="pos-dismiss" data-pos="${i}"${off(false)}>Dismiss</button>
        </span>
      </li>`).join("")}</ul>
    </section>`;
  }

  // Adds the suggestion at index i to About me. Settings are fetched again so the form has the new line.
  async function acceptPosition(i) {
    const text = current.position_suggestions?.[i];
    if (text === undefined) return;
    const ok = await act("/positions/accept", { method: "POST", body: { post_id: current.id, text } }, "Added to About me.");
    if (ok) settings = await api("/settings").catch(() => settings);
  }

  function dismissPosition(i) {
    const text = current.position_suggestions?.[i];
    if (text === undefined) return;
    return act(`/posts/${current.id}/positions/dismiss`, { method: "POST", body: { text } });
  }

  function archivedHtml(p) {
    return postedMetaHtml(p, `archived ${dateLabel(p.archived_at)}`) + publishedSplitHtml(p, `<div class="st-copy-row">
        <button type="button" class="btn primary" data-action="unarchive">Unarchive</button>
      </div>`);
  }

  const STAGE_HTML = { idea: ideaStage, angle: angleStage, draft: draftStage, approved: approvedStage, posted: postedStage };
  // Posted is the last stage, so it has no forward action.
  const FOOT_ACTIONS = {
    idea: ideaActions,
    angle: angleActions,
    draft: draftActions,
    approved: () => `<button type="button" class="btn primary" data-action="mark-posted">Mark as posted</button>`,
    posted: () => "",
  };

  // ─── Earlier stages: read-only summaries (no inputs or action buttons) ────
  function ideaReadonly(p) {
    const chips = [p.type && TYPE_LABEL[p.type], p.audience]
      .filter(Boolean)
      .map((c) => `<span class="st-chip">${esc(c)}</span>`)
      .join("");
    return `${READONLY_HINT}
      <div class="st-split">
        <div>
          <div class="st-label">${esc(QUESTION[p.type] ?? "Take")}</div>
          ${p.take ? `<div class="st-box st-post">${esc(p.take)}</div>` : `<p class="st-hint">No take written.</p>`}
          <div class="st-label">Note</div>
          ${p.note ? `<div class="st-box st-post">${esc(p.note)}</div>` : `<p class="st-hint">No note.</p>`}
        </div>
        <div>${chips ? `<div class="st-label">Post type &amp; audience</div><div class="st-chips">${chips}</div>` : ""}</div>
      </div>`;
  }

  function readonlyAngleCardHtml(a, depth, approved) {
    const from = a.provider === "manual" ? "Written by you" : providerLabel(a.provider, a.model);
    const indent = depth > 0 ? ` st-depth-${Math.min(depth, 3)}` : "";
    return `<div class="st-angle-card is-muted${indent}">
      <div class="st-angle-head">
        <div><strong>${esc(a.title)}</strong> <span class="st-card-age">${esc(from)}</span></div>
        ${approved ? '<span class="st-chip">Approved</span>' : ""}
      </div>
      ${a.instruction ? `<p class="st-refined">Refined: “${esc(a.instruction)}”</p>` : ""}
      <p class="st-angle-hook">${esc(a.hook)}</p>
      <p class="st-angle-outline">${esc(a.outline)}</p>
    </div>`;
  }

  function angleReadonly(p) {
    const card = (a, depth) => readonlyAngleCardHtml(a, depth, angleText(a).trim() === p.angle);
    const groups = angleGroups(p);
    const cards = groups.length > 1
      ? groups.map((g) => {
        const title = g.provider === "manual" ? "Written by you" : providerLabel(g.provider, g.roots[0].model);
        return `<section class="st-group"><h4 class="st-group-title">${esc(title)}</h4>${angleCardsHtml(p, g.roots, card)}</section>`;
      }).join("")
      : groups.length ? angleCardsHtml(p, groups[0].roots, card) : "";
    return `${READONLY_HINT}
      <div class="st-split">
        <div>
          <div class="st-label">Approved angle</div>
          ${p.angle ? `<div class="st-box st-angle">${esc(p.angle)}</div>` : `<p class="st-hint">No approved angle.</p>`}
        </div>
        <div>
          <h3 class="st-label">All generated angles (${p.angles.length})</h3>
          ${cards || '<p class="st-hint">No angles generated.</p>'}
        </div>
      </div>`;
  }

  function draftReadonly(p) {
    const tags = p.hashtags?.length
      ? `<div class="st-label">Hashtags</div><div class="st-chips">${p.hashtags.map((t) => `<span class="st-chip">#${esc(t)}</span>`).join("")}</div>`
      : "";
    return `${READONLY_HINT}
      <div class="st-split">
        <div>
          <div class="st-label">Draft</div>
          ${p.draft ? `<div class="st-box st-post">${esc(p.draft)}</div>` : `<p class="st-hint">No draft text.</p>`}
          ${tags}
          ${firstCommentHtml(p)}
        </div>
        <div>${versionHistoryHtml(p.versions, readonlyVersionHtml)}</div>
      </div>`;
  }

  function approvedReadonly(p) {
    return `${READONLY_HINT}
      <div class="st-split">
        <div>${postBodyHtml(p)}</div>
        <div>
          ${firstCommentHtml(p)}
          ${p.draft_approved_at ? `<p class="st-source st-approved-meta">Approved ${dateLabel(p.draft_approved_at)}</p>` : ""}
        </div>
      </div>`;
  }

  const READONLY_HTML = { idea: ideaReadonly, angle: angleReadonly, draft: draftReadonly, approved: approvedReadonly };

  // ─── AI jobs: start, poll, finish ─────────────────────────────────────────
  // Starts a job on the open post. The routes answer with job ids, not the post, so the detail is
  // fetched again. A 409 (a job already running, or the post moved) shows the server's message, and
  // the modal reloads so it matches the server.
  async function startAi(path, body) {
    if (!(await flushDraft())) return false;
    try {
      await api(path, { method: "POST", body });
    } catch (e) {
      failed(e);
      if (e instanceof ApiError && e.status === 409) await reloadCurrent();
      return false;
    }
    await reloadCurrent();
    await loadBoard();
    return true;
  }

  // Retry repeats a failed job from what the server stored for it, so it also works after a reload.
  // An angles retry runs again for the one provider that failed.
  function retryJob(jobId) {
    if (!current) return;
    const job = [...(current.latest_jobs ?? []), ...(current.jobs ?? [])].find((j) => j.id === jobId);
    if (!job) return;
    switch (job.kind) {
      case "angles": return generateAngles({ providers: [job.provider] });
      case "draft": return startAi(`/posts/${current.id}/draft`, { provider: job.provider });
      case "refine": return startRefine(job.angle_id, job.instruction, job.provider);
      case "revise": return startRevise(job.instruction, job.provider);
    }
  }

  // Shows a finished job's failure as a toast, with Retry. The inline block in the modal stays.
  // Positions fail quietly: their suggestions just don't appear.
  function announceFinish(job, detail) {
    if (job.kind === "positions") return;
    const latest = (detail.latest_jobs ?? []).find((j) => j.id === job.id);
    if (latest?.status !== "failed") return;
    toast(`${providerName(job.provider)} couldn't ${KIND_FAILED[job.kind] ?? "finish"}. ${readableError(latest.error).line}`,
      () => retryJob(job.id), "err", "Retry");
  }

  // Fetches the open post again and redraws the modal on its current stage.
  async function reloadCurrent() {
    const id = current?.id;
    if (!id) return;
    try {
      const fresh = await api(`/posts/${id}`);
      if (current?.id === id) {
        current = fresh;
        activeTab = fresh.status;
        renderModal();
      }
    } catch {
      // The next poll or action tries again.
    }
  }

  // Polling: the modal every 2 s while its post has a job, the board every 5 s while any card does,
  // and a one-second clock for the elapsed timers. Each piece starts and stops from this one place.
  function syncPolling() {
    const modalRunning = !!current?.running_job && el("studioModal").open;
    const boardRunning = viewOn() && mode === "board" && posts.some((p) => p.running_job);
    if (modalRunning && !modalPoll) modalPoll = setTimeout(pollModal, MODAL_POLL_MS);
    if (!modalRunning && modalPoll) { clearTimeout(modalPoll); modalPoll = null; }
    if (boardRunning && !boardPoll) boardPoll = setTimeout(pollBoard, BOARD_POLL_MS);
    if (!boardRunning && boardPoll) { clearTimeout(boardPoll); boardPoll = null; }
    if ((modalRunning || boardRunning) && !clock) clock = setInterval(tickClock, 1000);
    if (!modalRunning && !boardRunning && clock) { clearInterval(clock); clock = null; }
  }

  function stopPolling() {
    clearTimeout(modalPoll);
    clearTimeout(boardPoll);
    clearInterval(clock);
    modalPoll = null;
    boardPoll = null;
    clock = null;
  }

  function tickClock() {
    for (const n of document.querySelectorAll("[data-since]")) n.textContent = elapsedSince(n.dataset.since);
  }

  async function pollModal() {
    modalPoll = null;
    const id = current?.id;
    if (!id || !el("studioModal").open) return syncPolling();
    let fresh;
    try {
      fresh = await api(`/posts/${id}`);
    } catch {
      return syncPolling();   // tries again on the next tick
    }
    if (current?.id !== id) return syncPolling();
    const was = current.running_jobs ?? [];
    current = fresh;
    const now = fresh.running_jobs ?? [];
    const finished = was.filter((j) => !now.some((r) => r.id === j.id));
    if (finished.length) {
      // Jobs finished: redraw with their results, say so if one failed, and refresh the board.
      activeTab = fresh.status;
      renderModal();
      for (const job of finished) announceFinish(job, fresh);
      loadBoard();
      return;
    }
    syncPolling();
  }

  async function pollBoard() {
    boardPoll = null;
    if (!viewOn() || mode !== "board" || query) return syncPolling();
    try {
      posts = await api("/posts");
    } catch {
      return syncPolling();
    }
    renderList();
  }

  // ─── Modal: render, tabs, act, close ──────────────────────────────────────
  function renderModalTabs(p) {
    const curIdx = stageIndex(p.status);
    el("studioModalTabs").innerHTML = STAGES.map(([key, label], i) => {
      const selected = key === activeTab;
      const disabled = i > curIdx;
      const past = i < curIdx;
      const isCurrent = i === curIdx;
      return `<button type="button" role="tab" id="st-tab-${key}" class="st-modal-tab${past ? " is-past" : ""}${isCurrent ? " is-current" : ""}" data-stage-tab="${key}" aria-selected="${selected}" aria-controls="studioModalBody" tabindex="${selected ? "0" : "-1"}"${disabled ? " disabled" : ""}>${label}</button>`;
    }).join("");
  }

  async function switchTab(nextTab, { focus = false } = {}) {
    if (!current || current.archived_at) return;
    if (nextTab === activeTab) return;
    const idx = stageIndex(nextTab);
    if (idx < 0 || idx > stageIndex(current.status)) return;
    if (!(await flushDraft())) return;
    activeTab = nextTab;
    renderModal();
    if (focus) el(`st-tab-${activeTab}`)?.focus();
  }

  function renderModal() {
    const p = current;
    const tabsEl = el("studioModalTabs");
    const bodyEl = el("studioModalBody");
    const footEl = el("studioModalFoot");
    el("studioModalHead").innerHTML = articleHead(p);
    if (p.archived_at) {
      tabsEl.hidden = true;
      footEl.hidden = true;
      bodyEl.removeAttribute("role");
      bodyEl.removeAttribute("aria-labelledby");
      bodyEl.innerHTML = archivedHtml(p);
    } else {
      const curIdx = stageIndex(p.status);
      if (stageIndex(activeTab) < 0 || stageIndex(activeTab) > curIdx) activeTab = p.status;
      tabsEl.hidden = false;
      footEl.hidden = false;
      renderModalTabs(p);
      footEl.innerHTML = footerHtml(p);
      bodyEl.setAttribute("role", "tabpanel");
      bodyEl.setAttribute("aria-labelledby", `st-tab-${activeTab}`);
      if (activeTab === p.status) {
        const running = p.running_jobs ?? [];
        bodyEl.innerHTML = `${running.map(spinnerLine).join("")}${failureHtml(p)}${STAGE_HTML[p.status](p)}`;
        if (p.status === "draft") refreshDraftView();
      } else {
        bodyEl.innerHTML = READONLY_HTML[activeTab](p);
      }
    }
    // A new post or stage starts at the top; redraws of the same stage keep the scroll position.
    const view = `${p.id}:${p.archived_at ? "archived" : activeTab}`;
    if (view !== lastModalView) {
      lastModalView = view;
      bodyEl.scrollTop = 0;
    }
    syncPolling();
  }

  async function openPost(id) {
    if (!(await flushDraft())) return;
    try {
      await ensureSettings();
      current = await api(`/posts/${id}`);
    } catch (e) {
      return failed(e);
    }
    activeTab = current.status;
    formType = current.type ?? "commentary";
    picked = null;
    similar = null;
    pick = { provider: settings.provider, compare: false };
    renderModal();
    if (!el("studioModal").open) el("studioModal").showModal();
    // A closed dialog has no layout, so the reset in renderModal() may not stick until it's shown.
    el("studioModalBody").scrollTop = 0;
    syncPolling();
  }

  // Runs a change on the open post, then redraws the modal and the board from what the server returned.
  // Flushes unsaved draft edits first, so no change lands on a stale draft. `keep` holds the form's
  // typed values across the redraw; `onDone` sees the new detail before it's drawn.
  async function act(path, opts, message, { keep = false, onDone } = {}) {
    if (!(await flushDraft())) return false;
    const typed = keep ? FORM_IDS.map((id) => [id, el(id)?.value]) : [];
    let detail;
    try {
      detail = await api(path, opts);
    } catch (e) {
      failed(e);
      if (e instanceof ApiError && e.status === 409) await reloadCurrent();
      return false;
    }
    if (el("studioModal").open) {
      current = detail;
      activeTab = detail.status;
      onDone?.(detail);
      renderModal();
      for (const [id, value] of typed) if (value !== undefined && el(id)) el(id).value = value;
    }
    if (message) toast(message);
    await loadBoard();
    return true;
  }

  async function deleteCurrent() {
    const p = current;
    const ok = await ask({
      title: "Delete this post?",
      body: `Its angles, drafts and versions go too, and this can't be undone.${p.status === "idea" ? " The article's lightbulb flag goes with it." : ""}`,
      ok: "Delete",
    });
    if (!ok) return;
    pending = null;
    clearTimeout(saveTimer);
    try {
      await api(`/posts/${p.id}`, { method: "DELETE" });
    } catch (e) {
      return failed(e);
    }
    closeModal();
    toast("Post deleted.");
    await loadBoard();
  }

  async function copy(text, what) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied the ${what}.`);
    } catch {
      toast("Couldn't copy. Select the text and copy it by hand.", null, "err");
    }
  }

  // The dialog's own close event arrives a task later, so it's ignored if the modal was reopened since.
  function onModalClose() {
    if (el("studioModal").open) return;
    flushDraft();
    current = null;
    lastModalView = null;
    syncPolling();
  }

  function closeModal() {
    const d = el("studioModal");
    if (d.open) d.close();
    onModalClose();
  }

  // ─── Settings ─────────────────────────────────────────────────────────────
  const LIST_LABEL = { pillars: "pillar", audiences: "audience" };

  function rowHtml(list, item = { name: "", description: "" }) {
    const what = LIST_LABEL[list];
    return `<div class="st-row" data-row>
      <input class="st-field" data-name maxlength="100" placeholder="Name" aria-label="${what} name" value="${esc(item.name)}">
      <textarea class="st-field st-desc" rows="2" data-desc maxlength="500" placeholder="What it covers" aria-label="${what} description">${esc(item.description)}</textarea>
      <button type="button" class="btn" data-remove aria-label="Remove ${what}">Remove</button>
    </div>`;
  }

  function renderSettingsForm() {
    const s = settings;
    el("studioSettingsForm").innerHTML = `
      <h3>About me</h3>
      <p class="st-hint">Who you are and what you've built. It grows as you approve posts.</p>
      <textarea id="setAbout" class="st-field" rows="4" maxlength="5000">${esc(s.aboutMe)}</textarea>
      <h3>Voice rules</h3>
      <p class="st-hint">How posts should sound. Applied to every draft.</p>
      <textarea id="setVoice" class="st-field" rows="4" maxlength="5000">${esc(s.voiceRules)}</textarea>
      <h3>Pillars</h3>
      <p class="st-hint">The subjects you write about.</p>
      <div class="st-rows" data-list="pillars">${s.pillars.map((x) => rowHtml("pillars", x)).join("")}</div>
      <div class="st-add"><button type="button" class="btn" data-add="pillars">Add pillar</button></div>
      <h3>Audiences</h3>
      <p class="st-hint">Who a post is for. Each post picks one.</p>
      <div class="st-rows" data-list="audiences">${s.audiences.map((x) => rowHtml("audiences", x)).join("")}</div>
      <div class="st-add"><button type="button" class="btn" data-add="audiences">Add audience</button></div>
      <h3>Length and archiving</h3>
      <div class="st-grid3">
        <div><label class="st-label" for="setMin">Length, minimum</label>
          <input id="setMin" class="st-field" type="number" min="1" max="3000" value="${s.lengthTarget.min}"></div>
        <div><label class="st-label" for="setMax">Length, maximum</label>
          <input id="setMax" class="st-field" type="number" min="1" max="3000" value="${s.lengthTarget.max}"></div>
        <div><label class="st-label" for="setDays">Archive after (days)</label>
          <input id="setDays" class="st-field" type="number" min="1" max="365" value="${s.archiveDays}"></div>
      </div>
      <p class="st-hint">Length is in characters. Posts over the target are flagged in amber, never blocked.</p>
      <h3>Model</h3>
      <p class="st-hint">The CLIs that write angles, drafts and revisions. Each one runs on your own sign-in.</p>
      <div class="st-grid3">
        <div><label class="st-label" for="setProvider">Default provider</label>
          <select id="setProvider" class="st-field">${providerOptions(s.provider)}</select></div>
        <div><label class="st-label" for="setTimeout">Job timeout (seconds)</label>
          <input id="setTimeout" class="st-field" type="number" min="30" max="3600" value="${s.jobTimeoutSec}"></div>
      </div>
      <div class="st-grid3">
        ${PROVIDER_IDS.map((id) => `<div><label class="st-label" for="setModel-${id}">${esc(PROVIDER_NAME[id])} model</label>
          <input id="setModel-${id}" class="st-field" type="text" maxlength="100" placeholder="CLI default" value="${esc(s.models?.[id] ?? "")}"></div>`).join("")}
      </div>
      <p class="st-hint">A blank model uses the CLI's own default. A job still running at the timeout is stopped.</p>
      <h3>Compare angles with</h3>
      <p class="st-hint">Tick two or three. Compare starts an angles job with each, so you can pick from all of them.</p>
      <div class="st-checks">${PROVIDER_IDS.map((id) => `<label class="st-check"><input type="checkbox" data-compare value="${id}"${s.compareProviders.includes(id) ? " checked" : ""}> ${esc(PROVIDER_NAME[id])}</label>`).join("")}</div>
      <div class="st-settings-foot">
        <p class="st-hint" id="setHint" aria-live="polite"></p>
        <button type="button" class="btn" id="setCancel">Cancel</button>
        <button type="submit" class="btn primary">Save settings</button>
      </div>`;
  }

  async function openSettings() {
    try {
      settings = await api("/settings");
    } catch (e) {
      return failed(e);
    }
    renderSettingsForm();
    el("studioSettingsDlg").showModal();
  }

  async function saveSettings(e) {
    e.preventDefault();
    const rows = (list) =>
      [...el("studioSettingsForm").querySelectorAll(`[data-list="${list}"] [data-row]`)]
        .map((r) => ({ name: r.querySelector("[data-name]").value, description: r.querySelector("[data-desc]").value }))
        .filter((r) => r.name.trim() || r.description.trim());
    const body = {
      aboutMe: el("setAbout").value,
      voiceRules: el("setVoice").value,
      pillars: rows("pillars"),
      audiences: rows("audiences"),
      lengthTarget: { min: Number(el("setMin").value), max: Number(el("setMax").value) },
      archiveDays: Number(el("setDays").value),
      provider: el("setProvider").value,
      models: Object.fromEntries(PROVIDER_IDS.map((id) => [id, el(`setModel-${id}`).value.trim() || null])),
      compareProviders: [...el("studioSettingsForm").querySelectorAll("[data-compare]:checked")].map((c) => c.value),
      jobTimeoutSec: Number(el("setTimeout").value),
    };
    try {
      settings = await api("/settings", { method: "PUT", body });
    } catch (err) {
      const hint = el("setHint");
      hint.textContent = err instanceof ApiError ? err.message : "Couldn't save the settings. Try again.";
      hint.classList.add("err");
      return;
    }
    el("studioSettingsDlg").close();
    toast("Settings saved.");
  }

  // ─── Wiring ───────────────────────────────────────────────────────────────
  // Typing searches after a short pause; clearing the box goes straight back to the board.
  el("studioSearch").addEventListener("input", (e) => {
    query = e.target.value.trim();
    clearTimeout(searchTimer);
    if (!query) {
      searchSeq++;
      results = null;
      return renderList();
    }
    searchTimer = setTimeout(runSearch, 250);
  });

  el("studio").addEventListener("click", (e) => {
    const modeBtn = e.target.closest("[data-mode]");
    if (modeBtn) {
      mode = modeBtn.dataset.mode;
      loadBoard();
      return;
    }
    const tab = e.target.closest("[data-tab]");
    if (tab) {
      column = tab.dataset.tab;
      renderBoard();
      return;
    }
    const card = e.target.closest(".st-card");
    if (card) openPost(Number(card.dataset.id));
  });

  function onModalClick(e) {
    const b = e.target.closest("button");
    if (!b || !current) return;
    if (b.dataset.type) return chooseType(b.dataset.type);
    switch (b.dataset.action) {
      case "save-form": return saveForm();
      case "to-angle": return moveToAngle();
      case "generate": return generateAngles({ withForm: current.status === "idea" });
      case "refine": return refineAngle(Number(b.dataset.angle));
      case "use-angle": return pickAngle(Number(b.dataset.angle));
      case "add-angle": return addManual();
      case "approve-angle": return approveAngle(true);
      case "approve-manual": return approveAngle(false);
      case "revise": return reviseDraft();
      case "retry": return retryJob(Number(b.dataset.job));
      case "pos-add": return acceptPosition(Number(b.dataset.pos));
      case "pos-dismiss": return dismissPosition(Number(b.dataset.pos));
      case "open-post": return openPost(Number(b.dataset.id));
      case "save-version": return saveVersion();
      case "restore": return act(`/posts/${current.id}/versions/${b.dataset.vid}/restore`, { method: "POST" }, "Version restored.");
      case "approve-draft": return act(`/posts/${current.id}/approve-draft`, { method: "POST" }, "Draft approved. Copy it when you're ready to post.");
      case "copy-post": return copy(postText(current), "post");
      case "copy-first": return copy(current.first_comment ?? "", "first comment");
      case "mark-posted": return act(`/posts/${current.id}/posted`, { method: "POST", body: { posted_url: el("postedUrl").value.trim() || null } },
        "Marked as posted.");
      case "back": return act(`/posts/${current.id}/back`, { method: "POST" }, "Moved back one stage.");
      case "unarchive": return act(`/posts/${current.id}/unarchive`, { method: "POST" }, "Back on the board as Posted.");
      case "delete": return deleteCurrent();
    }
  }

  el("studioModalBody").addEventListener("click", onModalClick);
  el("studioModalFoot").addEventListener("click", onModalClick);

  el("studioModalTabs").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-stage-tab]");
    if (tab && !tab.disabled) switchTab(tab.dataset.stageTab);
  });

  el("studioModalTabs").addEventListener("keydown", (e) => {
    const enabled = [...el("studioModalTabs").querySelectorAll('[role="tab"]:not(:disabled)')];
    if (!enabled.length) return;
    const i = enabled.indexOf(document.activeElement);
    if (i < 0) return;
    let next = null;
    if (e.key === "ArrowRight") next = enabled[(i + 1) % enabled.length];
    else if (e.key === "ArrowLeft") next = enabled[(i - 1 + enabled.length) % enabled.length];
    else if (e.key === "Home") next = enabled[0];
    else if (e.key === "End") next = enabled.at(-1);
    if (!next) return;
    e.preventDefault();
    switchTab(next.dataset.stageTab, { focus: true });
  });

  el("studioModalBody").addEventListener("input", (e) => {
    if (!current || !el("studioDraft")) return;
    const id = e.target.id;
    if (id === "studioDraft" || id === "studioHashtags") refreshDraftView();
    if (id === "studioDraft" || id === "studioHashtags" || id === "studioFirst") queueDraftSave();
  });

  // The pickers: the provider and Compare for generating angles, and the approve and revise providers,
  // whose buttons say which provider they'll use.
  el("studioModal").addEventListener("change", (e) => {
    const id = e.target.id;
    if (id === "studioProvider") pick.provider = e.target.value;
    else if (id === "studioCompare") pick.compare = e.target.checked;
    else if (id === "approveProvider") el("approveAngleBtn").textContent = `Approve and draft with ${providerName(e.target.value)}`;
    else if (id === "reviseProvider") el("reviseBtn").textContent = `Revise with ${providerName(e.target.value)}`;
    else return;
    if (id === "studioProvider" || id === "studioCompare") syncGenerate();
  });

  el("studioModalClose").addEventListener("click", closeModal);
  el("studioModal").addEventListener("close", onModalClose);

  el("studioSettingsBtn").addEventListener("click", openSettings);
  el("studioSettingsClose").addEventListener("click", () => el("studioSettingsDlg").close());
  el("studioSettingsForm").addEventListener("submit", saveSettings);
  el("studioSettingsForm").addEventListener("click", (e) => {
    if (e.target.id === "setCancel") return el("studioSettingsDlg").close();
    const add = e.target.closest("[data-add]");
    if (add) {
      const list = add.dataset.add;
      const box = el("studioSettingsForm").querySelector(`[data-list="${list}"]`);
      box.insertAdjacentHTML("beforeend", rowHtml(list));
      box.lastElementChild.querySelector("[data-name]").focus();
      return;
    }
    const remove = e.target.closest("[data-remove]");
    if (remove) remove.closest("[data-row]").remove();
  });

  // app.js switches views and tells us; Studio loads its data when shown and closes its modal and
  // stops its polling when hidden.
  document.addEventListener("viewchange", (e) => {
    if (e.detail === "studio") openStudio();
    else {
      closeModal();
      stopPolling();
    }
  });
  if (viewOn()) openStudio();
})();
