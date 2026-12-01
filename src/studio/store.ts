import { addColumns, db, recordFeedback } from "../db.ts";

// Studio tables. Each post snapshots its article, so it outlives pruning and removing its source.
db.exec(`
  CREATE TABLE IF NOT EXISTS studio_posts (
    id               INTEGER PRIMARY KEY,
    status           TEXT NOT NULL CHECK (status IN ('idea','angle','draft','approved','posted')),
    archived_at      TEXT,
    type             TEXT CHECK (type IN ('commentary','experience')),
    audience         TEXT,
    note             TEXT,
    take             TEXT,
    article_url      TEXT NOT NULL,
    article_title    TEXT NOT NULL,
    article_excerpt  TEXT,
    source_title     TEXT,
    angle            TEXT,
    angle_approved_at TEXT,
    draft            TEXT,
    hashtags         TEXT,
    first_comment    TEXT,
    draft_approved_at TEXT,
    posted_at        TEXT,
    posted_url       TEXT,
    embedding        BLOB,
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  -- One active post per article; an archived post doesn't block flagging the article again.
  CREATE UNIQUE INDEX IF NOT EXISTS studio_posts_article ON studio_posts (article_url) WHERE archived_at IS NULL;

  CREATE TABLE IF NOT EXISTS studio_angles (
    id          INTEGER PRIMARY KEY,
    post_id     INTEGER NOT NULL REFERENCES studio_posts(id) ON DELETE CASCADE,
    parent_id   INTEGER REFERENCES studio_angles(id),
    provider    TEXT NOT NULL,
    model       TEXT,
    title       TEXT NOT NULL,
    hook        TEXT NOT NULL,
    outline     TEXT NOT NULL,
    pillar      TEXT,
    instruction TEXT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE IF NOT EXISTS studio_versions (
    id          INTEGER PRIMARY KEY,
    post_id     INTEGER NOT NULL REFERENCES studio_posts(id) ON DELETE CASCADE,
    author      TEXT NOT NULL,
    instruction TEXT,
    text        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE IF NOT EXISTS studio_jobs (
    id          INTEGER PRIMARY KEY,
    post_id     INTEGER NOT NULL REFERENCES studio_posts(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('angles','refine','draft','revise','positions')),
    provider    TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('running','done','failed')),
    fetched     INTEGER,
    source_summary TEXT,
    error       TEXT,
    started_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS studio_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
// Columns added after the first Studio release. Databases made before them get them on start.
addColumns("studio_posts", { position_suggestions: "TEXT" }); // JSON array of strings
addColumns("studio_jobs", { instruction: "TEXT", angle_id: "INTEGER" }); // what a refine or revise asked

/** SQL for "now" in the same format as every other timestamp in the database. */
export const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

export const STATUSES = ["idea", "angle", "draft", "approved", "posted"] as const;
export type Status = (typeof STATUSES)[number];
export const POST_TYPES = ["commentary", "experience"] as const;
export type PostType = (typeof POST_TYPES)[number];
export const PROVIDERS = ["agy", "claude", "codex"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** A rule the request broke. The routes turn it into the HTTP status and message. */
export class StudioError extends Error {
  status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}
const bad = (message: string) => new StudioError(400, message);
const conflict = (message: string) => new StudioError(409, message);

function isOneOf<T extends string>(v: unknown, list: readonly T[]): v is T {
  return typeof v === "string" && (list as readonly string[]).includes(v);
}
function isInt(v: unknown, min: number, max: number): v is number {
  return Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
}

/** Runs the writes as one unit, so a failure part way leaves nothing half-saved. */
export function inTx<T>(work: () => T): T {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ─── Settings ───────────────────────────────────────────────────────────────

export interface Pillar {
  name: string;
  description: string;
}

export interface Settings {
  aboutMe: string;
  voiceRules: string;
  pillars: Pillar[];
  audiences: Pillar[];
  lengthTarget: { min: number; max: number };
  archiveDays: number;
  provider: Provider;
  /** null means the CLI's own default model. */
  models: Record<Provider, string | null>;
  compareProviders: Provider[];
  jobTimeoutSec: number;
}

const DEFAULTS: Settings = {
  aboutMe: "",
  voiceRules: "",
  pillars: [
    {
      name: "AI best practices",
      description: "How to build, evaluate and run AI systems that work in production, from classic ML to LLM chat, RAG and agents.",
    },
    {
      name: "AI in business",
      description: "What AI changes in products, operations and decisions, and what it actually costs and returns.",
    },
  ],
  audiences: [
    { name: "Hiring managers", description: "Engineering and product leaders hiring at tech companies" },
    { name: "Potential customers", description: "Business leaders weighing up AI tools or services to buy" },
  ],
  lengthTarget: { min: 1000, max: 1400 },
  archiveDays: 14,
  provider: "agy",
  models: { agy: null, claude: null, codex: null },
  compareProviders: ["agy", "claude", "codex"],
  jobTimeoutSec: 300,
};

const SETTING_KEYS = Object.keys(DEFAULTS) as (keyof Settings)[];
const PROFILE_TEXT_MAX = 5000;

export function getSettings(): Settings {
  const stored = new Map(
    (db.prepare(`SELECT key, value FROM studio_settings`).all() as { key: string; value: string }[]).map((r) => [r.key, r.value]),
  );
  const out = structuredClone(DEFAULTS) as unknown as Record<string, unknown>;
  for (const key of SETTING_KEYS) {
    const raw = stored.get(key);
    if (raw === undefined) continue;
    try {
      const value = JSON.parse(raw);
      // Models merge key by key, so a provider that was never set still has its default.
      out[key] = key === "models" ? { ...DEFAULTS.models, ...value } : value;
    } catch {
      // A value that doesn't parse keeps its default.
    }
  }
  return out as unknown as Settings;
}

function checkNamed(key: string, value: unknown): Pillar[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) throw bad(`${key} needs 1 to 20 entries`);
  const seen = new Set<string>();
  return value.map((item) => {
    const { name, description } = (item ?? {}) as { name?: unknown; description?: unknown };
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
      throw bad(`${key} names must be text up to 100 characters`);
    }
    if (typeof description !== "string" || description.length > 500) {
      throw bad(`${key} descriptions must be text up to 500 characters`);
    }
    const trimmed = name.trim();
    if (seen.has(trimmed)) throw bad(`${key} names must be unique`);
    seen.add(trimmed);
    return { name: trimmed, description: description.trim() };
  });
}

function checkSetting(key: keyof Settings, value: unknown, current: Settings): unknown {
  switch (key) {
    case "aboutMe":
    case "voiceRules":
      if (typeof value !== "string") throw bad(`${key} must be text`);
      if (value.length > PROFILE_TEXT_MAX) throw bad(`${key} is limited to ${PROFILE_TEXT_MAX} characters`);
      return value;
    case "pillars":
    case "audiences":
      return checkNamed(key, value);
    case "lengthTarget": {
      const { min, max } = (value ?? {}) as { min?: unknown; max?: unknown };
      // LinkedIn caps a post at 3,000 characters.
      if (!isInt(min, 1, 3000) || !isInt(max, 1, 3000) || min > max) {
        throw bad("lengthTarget needs whole-number min and max from 1 to 3000, with min not above max");
      }
      return { min, max };
    }
    case "archiveDays":
      if (!isInt(value, 1, 365)) throw bad("archiveDays must be a whole number of days from 1 to 365");
      return value;
    case "provider":
      if (!isOneOf(value, PROVIDERS)) throw bad(`provider must be one of ${PROVIDERS.join(", ")}`);
      return value;
    case "models": {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("models must be an object");
      const out = { ...current.models };
      for (const [name, model] of Object.entries(value)) {
        if (!isOneOf(name, PROVIDERS)) throw bad(`models has an unknown provider: ${name}`);
        if (model !== null && (typeof model !== "string" || model.length > 100)) {
          throw bad(`models.${name} must be text up to 100 characters, or null`);
        }
        out[name] = typeof model === "string" ? model.trim() || null : null;
      }
      return out;
    }
    case "compareProviders":
      if (
        !Array.isArray(value) ||
        value.length < 1 ||
        value.length > PROVIDERS.length ||
        new Set(value).size !== value.length ||
        !value.every((p) => isOneOf(p, PROVIDERS))
      ) {
        throw bad("compareProviders must list one to three different providers");
      }
      return value;
    case "jobTimeoutSec":
      if (!isInt(value, 30, 3600)) throw bad("jobTimeoutSec must be a whole number of seconds from 30 to 3600");
      return value;
  }
}

/** Saves the keys sent, after checking every one. Keys not sent keep their values. */
export function putSettings(input: unknown): Settings {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("Settings must be a JSON object");
  const current = getSettings();
  const changes: [string, string][] = [];
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(DEFAULTS, key)) throw bad(`Unknown setting: ${key}`);
    changes.push([key, JSON.stringify(checkSetting(key as keyof Settings, value, current))]);
  }
  inTx(() => {
    const upsert = db.prepare(
      `INSERT INTO studio_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    for (const [key, value] of changes) upsert.run(key, value);
  });
  return getSettings();
}

// ─── Migration ──────────────────────────────────────────────────────────────

/** Ideas flagged before Studio existed become Idea posts. Runs once, guarded by a settings key. */
export function migrateIdeas(): number {
  if (db.prepare(`SELECT 1 FROM studio_settings WHERE key = 'migratedIdeas'`).get()) return 0;
  return inTx(() => {
    const { changes } = db
      .prepare(
        `INSERT INTO studio_posts (status, note, article_url, article_title, article_excerpt, source_title, created_at, updated_at)
         SELECT 'idea', f.idea_note, f.url, f.title, f.excerpt, coalesce(s.title, s.url),
                coalesce(f.idea_at, ${NOW}), coalesce(f.idea_at, ${NOW})
         FROM feedback f LEFT JOIN sources s ON s.id = f.source_id
         WHERE f.idea = 1
           AND NOT EXISTS (SELECT 1 FROM studio_posts p WHERE p.article_url = f.url AND p.archived_at IS NULL)`,
      )
      .run();
    db.exec(`INSERT INTO studio_settings (key, value) VALUES ('migratedIdeas', 'true')`);
    return Number(changes);
  });
}
migrateIdeas();

// ─── Posts ──────────────────────────────────────────────────────────────────

const POST_COLUMNS = [
  "id", "status", "archived_at", "type", "audience", "note", "take", "article_url", "article_title",
  "article_excerpt", "source_title", "angle", "angle_approved_at", "draft", "hashtags", "first_comment",
  "draft_approved_at", "posted_at", "posted_url", "position_suggestions", "created_at", "updated_at",
].map((c) => `p.${c}`).join(", ");
const POST_FROM = `FROM studio_posts p LEFT JOIN articles a ON a.url = p.article_url`;

interface PostRow {
  id: number;
  status: Status;
  archived_at: string | null;
  type: PostType | null;
  audience: string | null;
  note: string | null;
  take: string | null;
  article_url: string;
  article_title: string;
  article_excerpt: string | null;
  source_title: string | null;
  angle: string | null;
  angle_approved_at: string | null;
  draft: string | null;
  hashtags: string | null;
  first_comment: string | null;
  draft_approved_at: string | null;
  posted_at: string | null;
  posted_url: string | null;
  position_suggestions: string | null;
  created_at: string;
  updated_at: string;
  /** Null once the article itself has been pruned or its source removed. */
  article_id: number | null;
}

export interface Post extends Omit<PostRow, "hashtags" | "position_suggestions"> {
  hashtags: string[];
  /** Views the post takes that About me doesn't state yet, from the positions job. */
  position_suggestions: string[];
}

export interface Job {
  id: number;
  post_id: number;
  kind: string;
  provider: string;
  status: "running" | "done" | "failed";
  fetched: number | null;
  source_summary: string | null;
  error: string | null;
  /** What a refine or revise asked for, so Retry can repeat it after a reload. */
  instruction: string | null;
  /** The angle a refine works on. */
  angle_id: number | null;
  started_at: string;
  finished_at: string | null;
}
const JOB_COLUMNS =
  "id, post_id, kind, provider, status, fetched, source_summary, error, instruction, angle_id, started_at, finished_at";

const toPost = (r: PostRow): Post => ({
  ...r,
  hashtags: r.hashtags ? JSON.parse(r.hashtags) : [],
  position_suggestions: r.position_suggestions ? JSON.parse(r.position_suggestions) : [],
});

/** Posts whose latest angles or draft job read the article as "not fetched": the card's amber dot.
 *  Only finished jobs count, and each kind is judged by its latest one, so a later job that did read
 *  the article clears the warning. */
export function fetchWarningIds(): Set<number> {
  const rows = db
    .prepare(
      `SELECT post_id FROM studio_jobs j
       WHERE status = 'done' AND fetched = 0 AND kind IN ('angles', 'draft')
         AND id = (SELECT max(id) FROM studio_jobs k
                   WHERE k.post_id = j.post_id AND k.kind = j.kind AND k.status = 'done' AND k.fetched IS NOT NULL)`,
    )
    .all() as { post_id: number }[];
  return new Set(rows.map((r) => r.post_id));
}

function findPost(id: number): Post | undefined {
  const row = db.prepare(`SELECT ${POST_COLUMNS}, a.id AS article_id ${POST_FROM} WHERE p.id = ?`).get(id) as
    | PostRow
    | undefined;
  return row ? toPost(row) : undefined;
}

export function getPost(id: number): Post {
  const post = findPost(id);
  if (!post) throw new StudioError(404, "No such post");
  return post;
}

/** Every job running on a post, oldest first. running_job is the first of them, for older clients. */
function runningJobs(postId: number): Job[] {
  return db
    .prepare(`SELECT ${JOB_COLUMNS} FROM studio_jobs WHERE post_id = ? AND status = 'running' ORDER BY id`)
    .all(postId) as unknown as Job[];
}

const withJobs = (postId: number) => {
  const running_jobs = runningJobs(postId);
  return { running_job: running_jobs[0] ?? null, running_jobs };
};

/** The board (not archived, newest edit first) or the archive (newest archived first). */
export function listPosts(archived: boolean): (Post & { running_job: Job | null; running_jobs: Job[]; fetch_warning: boolean })[] {
  const rows = db
    .prepare(
      `SELECT ${POST_COLUMNS}, a.id AS article_id ${POST_FROM}
       WHERE p.archived_at IS ${archived ? "NOT" : ""} NULL
       ORDER BY ${archived ? "p.archived_at" : "p.updated_at"} DESC`,
    )
    .all() as unknown as PostRow[];
  const warned = fetchWarningIds();
  return rows.map((r) => ({ ...toPost(r), ...withJobs(r.id), fetch_warning: warned.has(r.id) }));
}

export interface Angle {
  id: number;
  post_id: number;
  parent_id: number | null;
  provider: string;
  model: string | null;
  title: string;
  hook: string;
  outline: string;
  pillar: string | null;
  instruction: string | null;
  created_at: string;
}

/** One angle, for a job that refines it. Throws 404 when there's no such angle. */
export function findAngle(id: number): Angle {
  const angle = db
    .prepare(
      `SELECT id, post_id, parent_id, provider, model, title, hook, outline, pillar, instruction, created_at
       FROM studio_angles WHERE id = ?`,
    )
    .get(id) as unknown as Angle | undefined;
  if (!angle) throw new StudioError(404, "No such angle");
  return angle;
}

export interface Version {
  id: number;
  post_id: number;
  author: string;
  instruction: string | null;
  text: string;
  created_at: string;
}

/** One post with its angles, its draft history (newest first) and its latest jobs. */
export function getPostDetail(id: number) {
  const post = getPost(id);
  return {
    ...post,
    ...withJobs(id),
    fetch_warning: fetchWarningIds().has(id),
    angles: db
      .prepare(
        `SELECT id, post_id, parent_id, provider, model, title, hook, outline, pillar, instruction, created_at
         FROM studio_angles WHERE post_id = ? ORDER BY id`,
      )
      .all(id) as unknown as Angle[],
    versions: db
      .prepare(
        `SELECT id, post_id, author, instruction, text, created_at FROM studio_versions WHERE post_id = ? ORDER BY id DESC`,
      )
      .all(id) as unknown as Version[],
    jobs: db.prepare(`SELECT ${JOB_COLUMNS} FROM studio_jobs WHERE post_id = ? ORDER BY id DESC LIMIT 10`).all(id) as unknown as Job[],
    // The newest job of each kind and provider, so the UI can show each model's fetch warning and error.
    latest_jobs: db
      .prepare(`SELECT ${JOB_COLUMNS} FROM studio_jobs WHERE id IN (SELECT max(id) FROM studio_jobs WHERE post_id = ? GROUP BY kind, provider) ORDER BY id`)
      .all(id) as unknown as Job[],
  };
}

/** Stage rules shared by every action: an archived post is read-only until it's unarchived. */
function atStage(post: Post, stages: readonly Status[], message: string): void {
  if (post.archived_at) throw conflict("This post is archived; unarchive it first");
  if (!stages.includes(post.status)) throw conflict(message);
}

interface ArticleSnapshot {
  url: string;
  title: string;
  excerpt: string | null;
  source_title: string | null;
}

/** The lightbulb. Returns the article's active post, creating an Idea if it has none. A note sent
 *  with an existing post replaces its note. */
export function createPost(articleId: number, note: string | null): { post: Post; created: boolean } {
  const article = db
    .prepare(
      `SELECT a.url, a.title, a.excerpt, coalesce(s.title, s.url) AS source_title
       FROM articles a LEFT JOIN sources s ON s.id = a.source_id WHERE a.id = ?`,
    )
    .get(articleId) as ArticleSnapshot | undefined;
  if (!article) throw new StudioError(404, "No such article");
  return inTx(() => {
    const active = db
      .prepare(`SELECT id FROM studio_posts WHERE article_url = ? AND archived_at IS NULL`)
      .get(article.url) as { id: number } | undefined;
    if (active) {
      if (note !== null) {
        db.prepare(`UPDATE studio_posts SET note = ?, updated_at = ${NOW} WHERE id = ?`).run(note, active.id);
        recordFeedback(articleId, { idea: { note } });
      }
      return { post: getPost(active.id), created: false };
    }
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO studio_posts (status, note, article_url, article_title, article_excerpt, source_title)
         VALUES ('idea', ?, ?, ?, ?, ?)`,
      )
      .run(note, article.url, article.title, article.excerpt, article.source_title);
    // Keeps the feed's flag and the Ideas view in step with the post.
    recordFeedback(articleId, { idea: { note } });
    return { post: getPost(Number(lastInsertRowid)), created: true };
  });
}

/** The lightbulb turned off. Only an Idea can be unflagged; past that, the post is deleted in Studio first. */
export function unflagIdea(articleId: number): void {
  const article = db.prepare(`SELECT url FROM articles WHERE id = ?`).get(articleId) as { url: string } | undefined;
  if (!article) return; // the feedback route reports the missing article
  const active = db
    .prepare(`SELECT id, status FROM studio_posts WHERE article_url = ? AND archived_at IS NULL`)
    .get(article.url) as { id: number; status: Status } | undefined;
  if (!active) return;
  if (active.status !== "idea") throw conflict("This post is past Idea; delete it in Studio first");
  deletePost(active.id);
}

export interface PostFields {
  note?: string | null;
  type?: PostType;
  audience?: string;
  take?: string;
  draft?: string | null;
  hashtags?: string[];
  first_comment?: string | null;
}

/** The stages where each field can be edited. */
const EDITABLE: Record<keyof PostFields, readonly Status[]> = {
  note: STATUSES,
  type: ["idea", "angle"],
  audience: ["idea", "angle"],
  take: ["idea", "angle"],
  draft: ["draft"],
  hashtags: ["draft"],
  first_comment: ["draft"],
};

/** Drops a post's stored vector, so the next embedPending pass embeds its current text. */
export function clearPostEmbedding(id: number): void {
  db.prepare(`UPDATE studio_posts SET embedding = NULL WHERE id = ?`).run(id);
}

export function updatePost(id: number, fields: PostFields): void {
  const post = getPost(id);
  if (post.archived_at) throw conflict("This post is archived; unarchive it first");
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined) as [keyof PostFields, unknown][];
  for (const [key] of entries) {
    if (!Object.hasOwn(EDITABLE, key)) throw bad(`Unknown field: ${key}`);
    if (!EDITABLE[key].includes(post.status)) throw conflict(`${key} can't be edited at the ${post.status} stage`);
  }
  if (!entries.length) return;
  inTx(() => {
    const values = entries.map(([key, v]) => (key === "hashtags" ? JSON.stringify(v) : v) as string | null);
    db.prepare(`UPDATE studio_posts SET ${entries.map(([key]) => `${key} = ?`).join(", ")}, updated_at = ${NOW} WHERE id = ?`).run(
      ...values,
      id,
    );
    // The take is part of the embedding text until the angle is approved.
    if (fields.take !== undefined) clearPostEmbedding(id);
    // The feed card's note dialog reads the feedback copy, so keep it in step while this is an Idea.
    if (fields.note !== undefined && post.status === "idea") {
      db.prepare(`UPDATE feedback SET idea_note = ? WHERE url = ?`).run(fields.note, post.article_url);
    }
  });
}

/** Idea to Angle. The type, audience and take must all be set, either already or in this request. */
export function moveToAngle(id: number, fields: { type?: PostType; audience?: string; take?: string }): void {
  const post = getPost(id);
  atStage(post, ["idea"], "Only an idea can move to Angle");
  const type = fields.type ?? post.type;
  const audience = fields.audience ?? post.audience;
  const take = fields.take ?? post.take;
  if (!type || !audience || !take) throw bad("Choose a type and an audience, and write your take, before moving to Angle");
  db.prepare(`UPDATE studio_posts SET status = 'angle', type = ?, audience = ?, take = ?, updated_at = ${NOW} WHERE id = ?`).run(
    type,
    audience,
    take,
    id,
  );
  clearPostEmbedding(id);
}

export function addManualAngle(id: number, angle: { title: string; hook: string; outline: string }): void {
  atStage(getPost(id), ["angle"], "Angles are written at the Angle stage");
  inTx(() => {
    db.prepare(`INSERT INTO studio_angles (post_id, provider, title, hook, outline) VALUES (?, 'manual', ?, ?, ?)`).run(
      id,
      angle.title,
      angle.hook,
      angle.outline,
    );
    db.prepare(`UPDATE studio_posts SET updated_at = ${NOW} WHERE id = ?`).run(id);
  });
}

/** Gate 1. Without `edits` the angle is its title, hook and outline joined. Returns the approved text. */
export function approveAngle(id: number, angleId: number, edits?: string): string {
  atStage(getPost(id), ["angle"], "The angle is approved at the Angle stage");
  const angle = db.prepare(`SELECT title, hook, outline FROM studio_angles WHERE id = ? AND post_id = ?`).get(angleId, id) as
    | { title: string; hook: string; outline: string }
    | undefined;
  if (!angle) throw new StudioError(404, "No such angle on this post");
  const text = (edits ?? `${angle.title}\n\n${angle.hook}\n\n${angle.outline}`).trim();
  if (!text) throw bad("The angle is empty");
  db.prepare(
    `UPDATE studio_posts SET status = 'draft', angle = ?, angle_approved_at = ${NOW}, updated_at = ${NOW} WHERE id = ?`,
  ).run(text, id);
  clearPostEmbedding(id);
  return text;
}

/** Saves hand edits as a version by you and makes them the current draft. */
export function saveDraft(id: number, text: string): void {
  atStage(getPost(id), ["draft"], "Drafts are saved at the Draft stage");
  inTx(() => {
    db.prepare(`INSERT INTO studio_versions (post_id, author, text) VALUES (?, 'you', ?)`).run(id, text);
    db.prepare(`UPDATE studio_posts SET draft = ?, updated_at = ${NOW} WHERE id = ?`).run(text, id);
  });
}

export function restoreVersion(id: number, versionId: number): void {
  atStage(getPost(id), ["draft"], "Versions are restored at the Draft stage");
  const version = db.prepare(`SELECT text FROM studio_versions WHERE id = ? AND post_id = ?`).get(versionId, id) as
    | { text: string }
    | undefined;
  if (!version) throw new StudioError(404, "No such version on this post");
  db.prepare(`UPDATE studio_posts SET draft = ?, updated_at = ${NOW} WHERE id = ?`).run(version.text, id);
}

/** Saves the current draft as a `you` version, unless the newest version already holds that text. */
export function snapshotDraft(id: number): void {
  const draft = getPost(id).draft;
  if (!draft) return;
  const latest = db.prepare(`SELECT text FROM studio_versions WHERE post_id = ? ORDER BY id DESC LIMIT 1`).get(id) as
    | { text: string }
    | undefined;
  if (latest?.text !== draft) {
    db.prepare(`INSERT INTO studio_versions (post_id, author, text) VALUES (?, 'you', ?)`).run(id, draft);
  }
}

/** Gate 2. If the draft was edited since the last saved version, that text is saved first so the approved copy is in history. */
export function approveDraft(id: number): void {
  const post = getPost(id);
  atStage(post, ["draft"], "The draft is approved at the Draft stage");
  if (!post.draft) throw bad("Write or generate a draft before approving it");
  inTx(() => {
    snapshotDraft(id);
    db.prepare(`UPDATE studio_posts SET status = 'approved', draft_approved_at = ${NOW}, updated_at = ${NOW} WHERE id = ?`).run(id);
    clearPostEmbedding(id);
  });
}

export function markPosted(id: number, postedUrl: string | null): void {
  atStage(getPost(id), ["approved"], "Only an approved draft can be marked as posted");
  db.prepare(`UPDATE studio_posts SET status = 'posted', posted_at = ${NOW}, posted_url = ?, updated_at = ${NOW} WHERE id = ?`).run(
    postedUrl,
    id,
  );
}

/** One stage back. The gate that was passed is cleared; everything written so far is kept. */
export function backOne(id: number): void {
  const post = getPost(id);
  if (post.archived_at) throw conflict("This post is archived; unarchive it first");
  const previous: Partial<Record<Status, { status: Status; clear: string | null }>> = {
    angle: { status: "idea", clear: null },
    draft: { status: "angle", clear: "angle_approved_at" },
    approved: { status: "draft", clear: "draft_approved_at" },
    posted: { status: "approved", clear: "posted_at" },
  };
  const step = previous[post.status];
  if (!step) throw conflict("Already at Idea");
  db.prepare(
    `UPDATE studio_posts SET status = ?, ${step.clear ? `${step.clear} = NULL,` : ""} updated_at = ${NOW} WHERE id = ?`,
  ).run(step.status, id);
  clearPostEmbedding(id);
}

/** Back onto the board as Posted. posted_at restarts, so the post isn't archived straight away. */
export function unarchive(id: number): void {
  const post = getPost(id);
  if (!post.archived_at) throw conflict("This post isn't archived");
  db.prepare(`UPDATE studio_posts SET archived_at = NULL, posted_at = ${NOW}, updated_at = ${NOW} WHERE id = ?`).run(id);
}

/** Removes the post. If it was still an Idea, the article's flag goes too. */
export function deletePost(id: number): void {
  const post = getPost(id);
  inTx(() => {
    if (post.status === "idea") {
      if (post.article_id !== null) recordFeedback(post.article_id, { idea: false });
      else db.prepare(`UPDATE feedback SET idea = 0, idea_at = NULL, idea_note = NULL WHERE url = ?`).run(post.article_url);
    }
    db.prepare(`DELETE FROM studio_posts WHERE id = ?`).run(id);
  });
}

// ─── Positions: suggestions for About me ─────────────────────────────────────

/** Adds a suggested position to About me as a new "- " line, and removes it from the post. The About me
 *  save runs first, so a refusal (About me too long) leaves the suggestion where it was. */
export function acceptPosition(postId: number, text: string): void {
  const post = getPost(postId);
  if (!post.position_suggestions.includes(text)) throw new StudioError(404, "No such suggestion on this post");
  const aboutMe = getSettings().aboutMe.trimEnd();
  const next = aboutMe ? `${aboutMe}\n- ${text}` : `- ${text}`;
  putSettings({ aboutMe: next });
  setSuggestions(postId, post.position_suggestions.filter((t) => t !== text));
}

/** Removes a suggestion without adding it. Asking again for one already gone changes nothing. */
export function dismissPosition(postId: number, text: string): void {
  const post = getPost(postId);
  if (!post.position_suggestions.includes(text)) return;
  setSuggestions(postId, post.position_suggestions.filter((t) => t !== text));
}

/** Stores the list as given. Doesn't touch updated_at, so the board order stays put. */
export function setSuggestions(postId: number, texts: string[] | null): void {
  db.prepare(`UPDATE studio_posts SET position_suggestions = ? WHERE id = ?`).run(
    texts === null ? null : JSON.stringify(texts),
    postId,
  );
}

// ─── Search and similarity rows ─────────────────────────────────────────────

export interface EmbeddedPost {
  id: number;
  article_title: string;
  take: string | null;
  angle: string | null;
  draft: string | null;
  status: Status;
  archived_at: string | null;
  posted_at: string | null;
  draft_approved_at: string | null;
  embedding: Float32Array | null;
}

/** Every post with what Studio search reads, and its stored vector. */
export function embeddedPosts(): EmbeddedPost[] {
  return (
    db
      .prepare(
        `SELECT id, article_title, take, angle, draft, status, archived_at, posted_at, draft_approved_at, embedding
         FROM studio_posts`,
      )
      .all() as unknown as (Omit<EmbeddedPost, "embedding"> & { embedding: Uint8Array | null })[]
  ).map((r) => ({ ...r, embedding: r.embedding ? new Float32Array(r.embedding.slice().buffer) : null }));
}

// ─── Ideas (the /api/ideas shape) ──────────────────────────────────────────

export interface Idea {
  url: string;
  title: string;
  excerpt: string | null;
  note: string | null;
  flagged_at: string;
  source_title: string | null;
  /** Null once the article is gone (its source was removed); the idea lives on. */
  article_id: number | null;
}

/** Idea posts, newest first. `since` (ISO) keeps only ideas flagged after it. */
export function listIdeas(since?: string): Idea[] {
  return db
    .prepare(
      `SELECT p.article_url AS url, p.article_title AS title, p.article_excerpt AS excerpt, p.note,
              p.created_at AS flagged_at, p.source_title, a.id AS article_id
       FROM studio_posts p LEFT JOIN articles a ON a.url = p.article_url
       WHERE p.status = 'idea' AND p.created_at > ?
       ORDER BY p.created_at DESC`,
    )
    .all(since ?? "") as unknown as Idea[];
}
