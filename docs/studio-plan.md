# Studio: LinkedIn post workflow — implementation plan

Status: built. Written 2026-11-26; the build followed this plan except for the differences below.

## Differences from the plan

- **Compare mode** starts one angles job per provider at once, so a post can have up to three angles
  jobs running together. The global cap on running AI jobs is 4, not 3.
- **Retrying a failed first draft:** `POST /api/studio/posts/:id/draft` starts the draft job again. It
  works only at Draft with no draft yet; once a draft exists, revise it instead.
- **"Posted about this before" check:** it's a `GET /api/studio/posts/:id/similar?text=` endpoint, called
  when an angle is picked, rather than a step inside approve-angle.
- **`studio_jobs`** gained `instruction` and `angle_id` columns, which hold what a refine or revise asked.
- **`studio_posts`** gained `position_suggestions`, a JSON array of suggested About me views.
- **Dismissed position suggestions** are removed from the post but not remembered, so a later
  positions job may suggest them again.

Studio replaces the **Ideas** tab. It turns a flagged article into a LinkedIn post through a
kanban board, **Idea → Angle → Draft → Approved → Posted**, with two human gates: you approve the
angle, and you approve the draft. The local AI CLIs (`agy`, `claude`, `codex`) do the writing.
Nothing from content-studio is reused.

## Decisions already made

| Topic | Decision |
|---|---|
| Post types | **Commentary** or **Experience**, chosen when an idea moves to Angle. Commentary asks *"What did you think of the article?"* Experience asks *"What experience would you like to discuss?"* |
| AI's role | AI does most of the writing. Gate 1: you approve the angle (AI can help refine it). Gate 2: you approve the draft (edit by hand, ask AI for revisions, or both). |
| Audience | Hiring managers at tech companies and potential customers. Chosen per post from a dropdown; the list is managed in settings. |
| Pillars | AI best practices and AI in business. AI covers classic AI/ML, LLM chat, RAG and agentic work. |
| Profile | **Voice**: global style rules you write. **About me**: global, grows over time from approved posts. **Audiences**, **Pillars**, **Length target** (default 1,000–1,400 characters), **Archive after** (default 14 days). |
| Models | Gemini via `agy` by default. Optional comparison mode generates angles from all three CLIs side by side. |
| Article access | Only the URL is passed; the agent fetches it with its own web tools. |
| Security | Each CLI call runs in an empty temporary folder. No other sandboxing. |
| Results tracking | None. |
| Posted column | Archives after 14 days (configurable). Archived posts are never deleted and stay searchable. |
| Ideas without an article | Deferred. |

## Verified CLI invocations

All three were tested on this machine, headless, fetching a live page and returning JSON that
matches a schema.

| Provider | Command | Prompt in | Result in | Time in test |
|---|---|---|---|---|
| Gemini | `agy --output-format json --json-schema <schema> [--model m] -p=<prompt>` | Argument only: `-p` needs a value and doesn't read stdin | stdout JSON, `.structured_output` | ~35 s |
| Claude | `claude -p --output-format json --json-schema <schema> --tools WebFetch,WebSearch --allowedTools WebFetch,WebSearch --no-session-persistence [--model m]` | stdin | stdout JSON, `.structured_output` (`.is_error` to check) | ~9 s |
| Codex | `codex --search exec --skip-git-repo-check --ephemeral -s read-only --output-schema schema.json -o last.json [-m m] -` | stdin (the trailing `-`) | the `-o` file | ~14 s |

Notes found while testing:

- `agy` web fetch worked in print mode with no permission flag. It also needs no
  `--dangerously-skip-permissions`.
- `agy` takes the prompt only as an argument, and Windows caps a command line at about 32,000
  characters. To stay safe, the runner writes the full prompt to `prompt.md` in the job's temp
  folder and passes `-p="Read prompt.md in this folder and follow it exactly."` Its default tools
  can read the file.
- `--search` is a **top-level** Codex flag; it goes before `exec`.
- `agy` saves each call as a conversation (it has no ephemeral flag). Harmless, but it fills its
  history.
- `codex` is an npm `.cmd` shim. Since Node 20, `spawn` refuses `.cmd` files without
  `shell: true`, so the runner resolves the shim to `node <codex.js>` (or passes args through a
  quoted shell call). `claude.exe` and `agy.exe` spawn directly.
- Codex's `--output-schema` needs `"additionalProperties": false` on every object.

## Data model (SQLite, in `src/db.ts`)

Studio settings live in the database rather than `config.json`, because they're edited in the UI.

```sql
CREATE TABLE studio_posts (
  id               INTEGER PRIMARY KEY,
  status           TEXT NOT NULL CHECK (status IN ('idea','angle','draft','approved','posted')),
  archived_at      TEXT,                         -- set 14 days after posted_at; never deleted
  type             TEXT CHECK (type IN ('commentary','experience')),
  audience         TEXT,                         -- audience name, copied so later edits don't rewrite history
  note             TEXT,                         -- the lightbulb note
  take             TEXT,                         -- your answer to the type's question
  -- Snapshot of the article, so the post outlives pruning and source removal.
  article_url      TEXT NOT NULL,
  article_title    TEXT NOT NULL,
  article_excerpt  TEXT,
  source_title     TEXT,
  angle            TEXT,                         -- the approved angle (gate 1)
  angle_approved_at TEXT,
  draft            TEXT,                         -- current draft text
  hashtags         TEXT,                         -- JSON array
  first_comment    TEXT,                         -- suggested first comment (where the link goes)
  draft_approved_at TEXT,
  posted_at        TEXT,
  posted_url       TEXT,                         -- optional link to the live LinkedIn post
  embedding        BLOB,                         -- for Studio search and "you've posted about this"
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- One active post per article; archived ones don't block flagging the article again.
CREATE UNIQUE INDEX studio_posts_article ON studio_posts (article_url) WHERE archived_at IS NULL;

CREATE TABLE studio_angles (                     -- every angle proposed or refined, by any model
  id         INTEGER PRIMARY KEY,
  post_id    INTEGER NOT NULL REFERENCES studio_posts(id) ON DELETE CASCADE,
  parent_id  INTEGER REFERENCES studio_angles(id),  -- set when refined from another angle
  provider   TEXT NOT NULL,                      -- agy | claude | codex | manual
  model      TEXT,
  title      TEXT NOT NULL,
  hook       TEXT NOT NULL,                      -- the opening line(s)
  outline    TEXT NOT NULL,                      -- the argument in 2–4 bullets
  pillar     TEXT,
  instruction TEXT,                              -- your refine request, if any
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE studio_versions (                   -- draft history; restore any version
  id          INTEGER PRIMARY KEY,
  post_id     INTEGER NOT NULL REFERENCES studio_posts(id) ON DELETE CASCADE,
  author      TEXT NOT NULL,                     -- agy | claude | codex | you
  instruction TEXT,                              -- the revision request that produced it
  text        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE studio_jobs (                       -- one AI call; persisted so a restart shows it failed
  id          INTEGER PRIMARY KEY,
  post_id     INTEGER NOT NULL REFERENCES studio_posts(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('angles','refine','draft','revise','positions')),
  provider    TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running','done','failed')),
  fetched     INTEGER,                           -- did the agent manage to read the article?
  source_summary TEXT,                           -- its 2–3 sentence summary, shown so you can check
  error       TEXT,
  started_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);

CREATE TABLE studio_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);  -- JSON values
```

Settings keys and defaults:

| Key | Default |
|---|---|
| `aboutMe` | `""` |
| `voiceRules` | `""` |
| `pillars` | `[{name:"AI best practices", description:"…"}, {name:"AI in business", description:"…"}]` |
| `audiences` | `[{name:"Hiring managers", description:"Engineering and product leaders hiring at tech companies"}, {name:"Potential customers", description:"…"}]` |
| `lengthTarget` | `{min:1000, max:1400}` |
| `archiveDays` | `14` |
| `provider` | `"agy"` |
| `models` | `{agy:null, claude:null, codex:null}` (null = the CLI's default) |
| `compareProviders` | `["agy","claude","codex"]` |
| `jobTimeoutSec` | `300` |

### Migration of existing ideas

On first start, each `feedback` row with `idea = 1` becomes a `studio_posts` row with status
`idea`. The note becomes `note` and the article fields are copied from the feedback snapshot.
`created_at` is `idea_at`. It runs once, guarded by a `studio_settings` key `migratedIdeas`.

The `feedback.idea` flag stays. It still exempts the article from pruning and still counts +1 in
For you. Flagging from a feed card sets the flag and creates the post. Deleting a post while it's
still an idea clears the flag; later stages leave it alone.

## Server

New folder `src/studio/`, so `server.ts` and `db.ts` only gain a mount line and the schema.

| File | Job |
|---|---|
| `studio/store.ts` | Queries for the tables above. |
| `studio/routes.ts` | A Hono sub-app mounted at `/api/studio`. The existing host, origin and JSON checks already cover it. |
| `studio/providers.ts` | One adapter per CLI: build argv, write `prompt.md`/`schema.json` into the temp folder, parse output. |
| `studio/runner.ts` | Runs a job: temp folder under `os.tmpdir()/newsfeed-studio/<job id>`, spawn, timeout, kill the process tree (`taskkill /T /F` on Windows), parse, validate with zod, save, delete the folder. |
| `studio/prompts.ts` | Builds each prompt from the profile and post. |
| `studio/archive.ts` | Archives posted cards older than `archiveDays`. Runs at startup and on the existing scheduler tick. |

### Jobs

- A job starts with HTTP 202 and the job id. The UI polls `GET /api/studio/posts/:id` every 2 s
  while the post has a running job. That's the same pattern as the crawl status poll, so no SSE.
- One running job per post (409 otherwise), and at most 3 at a time globally. Compare mode
  starts three jobs together, one per provider.
- On startup, any job still marked `running` is marked `failed` with "Server restarted".
- A failure keeps stderr's last 2 KB in `error`. Expired CLI sign-ins show up there, with a hint
  to run the CLI once in a terminal.

### Prompts and output schemas

Every prompt starts with the same context block:

- **About me**, **Voice rules**, **Pillars**, and the chosen **Audience** with its description.
- **Length target.**
- LinkedIn conventions: the hook must land in the first ~210 characters (before "…see more"),
  short paragraphs, the link goes in the first comment rather than the body, 3–5 hashtags.
- **Hard rule:** never invent experiences, employers, numbers or quotes about the author. For
  Experience posts, use only what the author wrote in their take, and say less rather than
  embellish.

| Job | Input | Output schema |
|---|---|---|
| `angles` | URL, title, type, take, note | `{fetched, source_summary, angles: [{title, hook, outline, pillar}] ×3}` |
| `refine` | URL, take, the angle, your instruction | `{angle: {title, hook, outline, pillar}}` |
| `draft` | URL, take, the approved angle | `{fetched, source_summary, text, hashtags[], first_comment}` |
| `revise` | the **current** draft (including your manual edits), the approved angle, your instruction | `{text, hashtags[], first_comment}` |
| `positions` | the approved post, About me | `{positions: [string]}`: views the post takes that About me doesn't already state |

Each call is stateless: it sends the full context every time, which works the same for all three
CLIs. `revise` doesn't refetch the article.

**If the fetch fails** (`fetched: false`), the card shows a warning with the agent's summary.
You can retry, retry with another provider, or go ahead anyway.

### Routes

| Method | Path | Does |
|---|---|---|
| GET | `/api/studio/posts` | The board: every unarchived post, plus `running_job` if any. `archived=1` lists the archive; `q` searches (below). |
| GET | `/api/studio/posts/:id` | One post with its angles, versions and latest jobs. |
| POST | `/api/studio/posts` | `{article_id, note?}`: the lightbulb. Returns the existing active post if the article already has one. |
| PATCH | `/api/studio/posts/:id` | Edits fields allowed at the post's stage: `note`, `type`, `audience`, `take`, `draft` (manual edit), `hashtags`, `first_comment`. |
| POST | `/api/studio/posts/:id/angles` | `{providers?}` → one `angles` job per provider (default: the settings provider). Moves Idea → Angle. Needs `type`, `audience` and `take`. |
| POST | `/api/studio/angles/:id/refine` | `{instruction, provider?}` → `refine` job. |
| POST | `/api/studio/posts/:id/approve-angle` | `{angle_id, edits?}`: **gate 1**. Stores the angle text (with any hand edits) and starts the `draft` job. Moves to Draft. |
| POST | `/api/studio/posts/:id/revise` | `{instruction, provider?}` → `revise` job. Saves the current text as a `you` version first if you've edited it. |
| POST | `/api/studio/posts/:id/versions/:vid/restore` | Makes an old version current. |
| POST | `/api/studio/posts/:id/approve-draft` | **Gate 2**. Moves to Approved and starts a `positions` job in the background. |
| POST | `/api/studio/posts/:id/posted` | `{posted_url?}` → Posted. |
| POST | `/api/studio/posts/:id/back` | Moves back one stage and keeps everything. Clears that stage's approval. |
| POST | `/api/studio/posts/:id/unarchive` | Back onto the board as Posted, with `posted_at` reset so it doesn't archive straight away. |
| DELETE | `/api/studio/posts/:id` | Removes a post (asks first in the UI). |
| GET / PUT | `/api/studio/settings` | The profile and settings. |
| POST | `/api/studio/positions/accept` | `{text}` appends a suggested position to About me. |

Validation follows the existing style: zod or hand checks, HTTP 400 with a message. Length caps:
take and note 2,000 characters, draft 6,000, instruction 1,000.

### Search and "you've posted about this"

- When a post is approved, its embedding is the approved draft text. Before that, it's the
  article title plus angle. `embedPending` gains `studio_posts` as a third table.
- Studio search covers the board and the archive. It reuses the scoring in `search.ts`
  (similarity plus a keyword boost, `RELATED_FLOOR` 0.4), pulled into a shared helper.
- When you approve an angle, the app compares it with Approved, Posted and archived posts. Above
  about 0.75 similarity (to be tuned), it warns: "Close to *‹title›* you posted on ‹date›". It's a
  warning only and blocks nothing.

## UI

`app.js` is already 660 lines, so Studio gets its own `public/studio.js`, loaded only by the
Studio view, plus a styles block in `index.html` using the existing tokens (`--panel`, `--terracotta`
and so on).

- **Header:** the Ideas button becomes **Studio**. In Studio the feed filters row (source, days,
  unread, layout) is hidden. The search box stays and searches Studio. A **Studio settings**
  button (gear) appears.
- **Feed cards:** the lightbulb tooltip becomes "Send to Studio". Its note dialog stays. A card
  already in Studio shows the lit bulb, and clicking it opens the post in Studio.
- **Board:** five columns with counts. Each card shows the article title, source, type and
  audience chips, age ("flagged 9 days ago", fading after 14 days for commentary since news goes
  stale), a spinner with the provider name while a job runs, and an amber marker if the last
  fetch failed. Forward moves only happen through buttons in the post modal, so a gate can't be
  skipped. There's no drag and drop in the first version.
- **On phones** (under 768 px), the columns become a tab strip showing one column at a time.
- **Post modal** (a large centred tabbed modal on desktop, full screen on phones), with one tab per
  stage (Idea, Angle, Draft, Approved, Posted). Opens on the current stage; earlier stages are
  read-only summaries and later stages are disabled. By stage:
  - **Idea:** note; Commentary / Experience toggle, which changes the question; audience
    dropdown; the question's text box; provider (default Gemini) with a "Compare all three"
    checkbox; **Generate angles**.
  - **Angle:** the agent's article summary, so you can check it read the article. Angle cards,
    grouped by model in compare mode. Each card has **Use this**, **Refine** (an instruction box)
    and an editable text. Refined angles appear under their parent. **Approve angle** is gate 1,
    and shows the "posted about this before" warning if there is one. There's also "Write my own
    angle" (`provider: manual`).
  - **Draft:** a text editor beside a **LinkedIn preview**. The preview has real line breaks, a
    "…see more" fold at ~210 characters, a character meter coloured against the length target
    (green inside it, amber outside, never blocking), and hashtag chips. Below that: a suggested
    first comment with the article link, a revision instruction box with a provider choice,
    **version history** with restore, and **Approve draft** (gate 2). Hand edits autosave after
    1 s; a revise or approve saves them as a `you` version first.
  - **Approved:** **Copy post** (text plus hashtags), **Copy first comment**, **Mark as posted**
    (optional LinkedIn URL). Suggested positions show as "Add to About me?" chips here.
  - **Posted:** posted date, "archives in N days", copy buttons.
  - Every stage after Idea has **Back** and **Delete**.
- **Archive:** a toggle above the board shows archived posts as a list, newest first. Each one
  can be opened (read-only) or unarchived.
- **Studio settings page:** About me (text), Voice rules (text), Pillars (name plus description
  list), Audiences (name plus description list), Length target (min/max), Archive after (days),
  Default provider, a model per provider (free text for now), compare set, job timeout.

## MCP and API compatibility

- `GET /api/ideas` and `news_list_ideas` keep their response shape, read from `studio_posts` with
  `status = 'idea'`, so existing agents keep working.
- `GET /api/articles?view=ideas` keeps working for the API, though the UI no longer uses it.
- New MCP tools can come later (for example `news_list_posts`), but aren't part of this plan.

## Tests

- **Migration:** flagged ideas become Idea posts once; running it again does nothing; notes and
  dates carry over.
- **Stage rules:** approve-angle needs an angle; approve-draft needs a draft; back clears the
  right approval; there's one active post per article.
- **Archiving:** posts older than `archiveDays` are archived, newer ones aren't; unarchive resets
  the clock; archived posts appear in search.
- **Providers:** the argv for each CLI (including `--search` before `exec`, and the `prompt.md`
  approach for `agy`), output parsing for all three formats, and schema validation failures.
  Uses a fake CLI script: a small Node file that echoes canned JSON, so tests never call a model.
- **Runner:** timeout kills the process; only one job per post; a restart marks running jobs
  failed; the temp folder is deleted.
- **Prompts:** the profile, audience, length target and the no-invention rule are present; the
  revise prompt contains your edited text.
- Update `test/ideas.test.ts` for the new source of `/api/ideas`.

## Build order

Each phase leaves the app working.

1. **Studio without AI.** Tables, migration, settings page, Studio tab, board, post modal with
   manual angle and draft editing, LinkedIn preview and meter, copy buttons, posted, archive, back.
   Usable on its own as a manual pipeline.
2. **Gemini.** Runner, `agy` adapter, prompts, the angles/refine/draft/revise jobs, polling UI,
   fetch-failure warning. This is the core of the feature.
3. **Claude and Codex.** The other two adapters (including resolving the Codex `.cmd` shim), the
   provider picker and compare mode.
4. **Memory.** Positions suggestions into About me, Studio search and archive search, and the
   "posted about this before" warning.
5. **Docs.** README section and API tables, and MCP description updates.

## Risks and open points

- **Latency.** `agy` took ~35 s for a simple fetch. A full angles job will take longer. The UI
  has to make waiting obvious, and you can keep working on other cards meanwhile.
- **Subscription quotas.** Each call uses your CLI plan's quota. Compare mode costs three calls.
- **CLI changes.** These flags have changed between versions before (`agy -p` taking a value,
  Codex's top-level `--search`). The adapters live in one file and get covered by the argv tests.
  A "Test providers" button in settings runs a tiny call against each CLI and reports which work.
- **Model output quality.** The voice rules are the biggest lever. They'll need a few rounds of
  tuning once real drafts come back.
- **Similarity threshold** for "posted about this before" will need tuning on real posts.
