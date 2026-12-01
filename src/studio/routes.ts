import { Hono, type Context } from "hono";
import * as studio from "./store.ts";
import { getSettings, POST_TYPES, PROVIDERS, putSettings, StudioError, type PostType, type Provider } from "./store.ts";
import { checkStart, startJob, startJobs, MAX_COMPARE } from "./runner.ts";
import { searchPosts } from "./search.ts";
import { findSimilarPost, type SimilarPost } from "./similar.ts";

/** Hooks server.ts sets: the query and angle embedder, and the pass that embeds changed posts. Left
 *  unset in tests, so no test loads the embedding model. Without an embedder, search falls back to
 *  keyword matching and the "posted about this" check is skipped. */
export const studioHooks: {
  embedText: ((text: string) => Promise<Float32Array>) | null;
  onPostsChanged: () => void;
} = { embedText: null, onPostsChanged: () => {} };

// Limits follow the plan. The angle and first-comment caps are our own, sized to the other fields.
const NOTE_MAX = 2000;
const INSTRUCTION_MAX = 1000;
const TAKE_MAX = 2000;
const DRAFT_MAX = 6000;
const URL_MAX = 2000;
const FIRST_COMMENT_MAX = 2000;
const ANGLE_TITLE_MAX = 300;
const ANGLE_HOOK_MAX = 1000;
const ANGLE_OUTLINE_MAX = 2000;
const ANGLE_TEXT_MAX = 4000;
const POSITION_MAX = 300;
const SEARCH_MAX = 200;

const PATCH_FIELDS = ["note", "type", "audience", "take", "draft", "hashtags", "first_comment"];

const bad = (message: string) => new StudioError(400, message);

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

/** Trimmed text, or null when the value is absent or blank. */
function textOf(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(`${field} must be text`);
  if (v.length > max) throw bad(`${field} is limited to ${max} characters`);
  return v.trim() || null;
}

function requiredText(v: unknown, field: string, max: number): string {
  const text = textOf(v, field, max);
  if (text === null) throw bad(`${field} is required`);
  return text;
}

function positiveInt(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) > 0;
}

function numberParam(c: Context, name: string, notFound: string): number {
  const n = Number(c.req.param(name));
  if (!Number.isInteger(n) || n < 1) throw new StudioError(404, notFound);
  return n;
}

function isHttpUrl(url: string): boolean {
  try {
    return /^https?:$/.test(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Audience names come from settings, so a post can only pick one that exists there. */
function audienceName(v: unknown): string {
  const name = requiredText(v, "audience", 100);
  if (!getSettings().audiences.some((a) => a.name === name)) throw bad("audience must be one of the audiences in settings");
  return name;
}

function postType(v: unknown): PostType {
  if (typeof v !== "string" || !(POST_TYPES as readonly string[]).includes(v)) {
    throw bad(`type must be one of ${POST_TYPES.join(", ")}`);
  }
  return v as PostType;
}

/** The provider named in a request, or the fallback. Names outside the list are a 400. */
function providerOf(v: unknown, fallback: Provider): Provider {
  if (v === undefined || v === null) return fallback;
  if (!(PROVIDERS as readonly unknown[]).includes(v)) throw bad(`provider must be one of ${PROVIDERS.join(", ")}`);
  return v as Provider;
}

function hashtags(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 10) throw bad("hashtags must be a list of up to 10 tags");
  return v.map((tag) => requiredText(tag, "hashtag", 100));
}

export const studioRoutes = new Hono();

studioRoutes.onError((e, c) => {
  if (e instanceof StudioError) return c.json({ error: e.message }, e.status);
  console.error("[studio] failed:", e);
  return c.json({ error: "Studio failed" }, 500);
});

/** Compares a text with the approved, posted and archived posts. Null without an embedder or a match. */
async function similarPostFor(postId: number, text: string): Promise<SimilarPost | null> {
  if (!studioHooks.embedText) return null;
  let vector: Float32Array;
  try {
    vector = await studioHooks.embedText(text);
  } catch (e) {
    console.error("[studio] posted-before check skipped:", e instanceof Error ? e.message : e);
    return null;
  }
  return findSimilarPost(vector, studio.embeddedPosts(), postId);
}

/** Starts the positions job after an approval. It runs in the background and can fail quietly, so a
 *  refusal here never undoes the approval. */
function startPositions(postId: number): void {
  try {
    startJob(postId, "positions", getSettings().provider);
  } catch (e) {
    console.error("[studio] positions job not started:", e instanceof Error ? e.message : e);
  }
}

// Without `q` this is the board or the archive. With `q` it searches both and flags each result.
studioRoutes.get("/posts", async (c) => {
  const q = c.req.query("q")?.trim();
  if (q) {
    if (q.length > SEARCH_MAX) throw bad(`Search is limited to ${SEARCH_MAX} characters`);
    return c.json({ query: q, ...(await searchPosts(q, studioHooks.embedText)) });
  }
  return c.json(studio.listPosts(c.req.query("archived") === "1"));
});

// The posted-before check for an angle's text: the closest approved or posted post, if any is close.
studioRoutes.get("/posts/:id/similar", async (c) => {
  const id = numberParam(c, "id", "No such post");
  studio.getPost(id);
  const text = requiredText(c.req.query("text"), "text", ANGLE_TEXT_MAX);
  return c.json({ similar_post: await similarPostFor(id, text) });
});

// Accepts a suggested position: it's added to About me and leaves this post's suggestions.
studioRoutes.post("/positions/accept", async (c) => {
  const b = await readBody(c);
  if (!positiveInt(b.post_id)) throw bad("post_id is required");
  const text = requiredText(b.text, "text", POSITION_MAX);
  studio.acceptPosition(b.post_id, text);
  return c.json(studio.getPostDetail(b.post_id));
});

studioRoutes.post("/posts/:id/positions/dismiss", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  studio.dismissPosition(id, requiredText(b.text, "text", POSITION_MAX));
  return c.json(studio.getPostDetail(id));
});

studioRoutes.post("/posts", async (c) => {
  const b = await readBody(c);
  if (!positiveInt(b.article_id)) throw bad("article_id is required");
  const { post, created } = studio.createPost(b.article_id, textOf(b.note, "note", NOTE_MAX));
  return c.json(studio.getPostDetail(post.id), created ? 201 : 200);
});

studioRoutes.get("/posts/:id", (c) => c.json(studio.getPostDetail(numberParam(c, "id", "No such post"))));

studioRoutes.patch("/posts/:id", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  const unknown = Object.keys(b).find((k) => !PATCH_FIELDS.includes(k));
  if (unknown) throw bad(`Unknown field: ${unknown}`);
  const fields: studio.PostFields = {};
  if (b.note !== undefined) fields.note = textOf(b.note, "note", NOTE_MAX);
  if (b.type !== undefined) fields.type = postType(b.type);
  if (b.audience !== undefined) fields.audience = audienceName(b.audience);
  if (b.take !== undefined) fields.take = requiredText(b.take, "take", TAKE_MAX);
  if (b.draft !== undefined) fields.draft = textOf(b.draft, "draft", DRAFT_MAX);
  if (b.hashtags !== undefined) fields.hashtags = hashtags(b.hashtags);
  if (b.first_comment !== undefined) fields.first_comment = textOf(b.first_comment, "first_comment", FIRST_COMMENT_MAX);
  studio.updatePost(id, fields);
  if (fields.take !== undefined) studioHooks.onPostsChanged();
  return c.json(studio.getPostDetail(id));
});

studioRoutes.delete("/posts/:id", (c) => {
  studio.deletePost(numberParam(c, "id", "No such post"));
  return c.body(null, 204);
});

// Idea to Angle. Any of type, audience and take may come in this request or already be on the post.
studioRoutes.post("/posts/:id/to-angle", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  const fields: { type?: PostType; audience?: string; take?: string } = {};
  if (b.type !== undefined && b.type !== null) fields.type = postType(b.type);
  if (b.audience !== undefined && b.audience !== null) fields.audience = audienceName(b.audience);
  if (b.take !== undefined && b.take !== null) fields.take = requiredText(b.take, "take", TAKE_MAX);
  studio.moveToAngle(id, fields);
  studioHooks.onPostsChanged();
  return c.json(studio.getPostDetail(id));
});

// One angles job per provider. Several providers at once is compare mode; the batch starts together
// or not at all.
studioRoutes.post("/posts/:id/angles", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  const settings = getSettings();
  const requested = b.providers ?? [settings.provider];
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > MAX_COMPARE) {
    throw bad(`providers must list one to ${MAX_COMPARE} providers`);
  }
  const providers = requested.map((p) => {
    if (!(PROVIDERS as readonly unknown[]).includes(p)) throw bad(`provider must be one of ${PROVIDERS.join(", ")}`);
    return p as Provider;
  });
  if (new Set(providers).size !== providers.length) throw bad("Each provider can be chosen once");
  // Checked before the post moves, so a refused job leaves the post where it was.
  checkStart(id, "angles", providers);
  const post = studio.getPostDetail(id);
  if (post.status === "idea") {
    // The type, audience and take may come with this request or already be on the post.
    const fields: { type?: PostType; audience?: string; take?: string } = {};
    if (b.type !== undefined && b.type !== null) fields.type = postType(b.type);
    if (b.audience !== undefined && b.audience !== null) fields.audience = audienceName(b.audience);
    if (b.take !== undefined && b.take !== null) fields.take = requiredText(b.take, "take", TAKE_MAX);
    studio.moveToAngle(id, fields);
  }
  const jobs = startJobs(id, "angles", providers);
  return c.json({ jobs }, 202);
});

studioRoutes.post("/angles/:id/refine", async (c) => {
  const angleId = numberParam(c, "id", "No such angle");
  const b = await readBody(c);
  const instruction = requiredText(b.instruction, "instruction", INSTRUCTION_MAX);
  const angle = studio.findAngle(angleId);
  const provider = providerOf(b.provider, getSettings().provider);
  const jobId = startJob(angle.post_id, "refine", provider, { angleId, instruction });
  return c.json({ jobs: [jobId] }, 202);
});

studioRoutes.post("/posts/:id/revise", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  const instruction = requiredText(b.instruction, "instruction", INSTRUCTION_MAX);
  const provider = providerOf(b.provider, getSettings().provider);
  const jobId = startJob(id, "revise", provider, { instruction });
  return c.json({ jobs: [jobId] }, 202);
});

studioRoutes.post("/posts/:id/angles/manual", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  studio.addManualAngle(id, {
    title: requiredText(b.title, "title", ANGLE_TITLE_MAX),
    hook: requiredText(b.hook, "hook", ANGLE_HOOK_MAX),
    outline: requiredText(b.outline, "outline", ANGLE_OUTLINE_MAX),
  });
  return c.json(studio.getPostDetail(id), 201);
});

studioRoutes.post("/posts/:id/approve-angle", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  if (!positiveInt(b.angle_id)) throw bad("angle_id is required");
  const edits = textOf(b.edits, "edits", ANGLE_TEXT_MAX) ?? undefined;
  // {draft: false} approves the angle without writing a draft, which keeps the manual path working.
  const wantsDraft = b.draft !== false;
  const provider = providerOf(b.provider, getSettings().provider);
  if (wantsDraft) checkStart(id, "draft", [provider]);
  studio.approveAngle(id, b.angle_id, edits);
  studioHooks.onPostsChanged();
  const jobId = wantsDraft ? startJob(id, "draft", provider) : null;
  return c.json({ ...studio.getPostDetail(id), job_id: jobId });
});

// Starts the draft job again after its first try failed. Only for a post at Draft with no draft yet;
// once a draft exists, revise it instead.
studioRoutes.post("/posts/:id/draft", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  const post = studio.getPost(id);
  if (post.draft) throw new StudioError(409, "The draft is already written; revise it instead");
  const jobId = startJob(id, "draft", providerOf(b.provider, getSettings().provider));
  return c.json({ jobs: [jobId] }, 202);
});

studioRoutes.post("/posts/:id/versions", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  studio.saveDraft(id, requiredText(b.text, "text", DRAFT_MAX));
  return c.json(studio.getPostDetail(id), 201);
});

studioRoutes.post("/posts/:id/versions/:vid/restore", (c) => {
  const id = numberParam(c, "id", "No such post");
  studio.restoreVersion(id, numberParam(c, "vid", "No such version"));
  return c.json(studio.getPostDetail(id));
});

studioRoutes.post("/posts/:id/approve-draft", (c) => {
  const id = numberParam(c, "id", "No such post");
  studio.approveDraft(id);
  studioHooks.onPostsChanged();
  startPositions(id);
  return c.json(studio.getPostDetail(id));
});

studioRoutes.post("/posts/:id/posted", async (c) => {
  const id = numberParam(c, "id", "No such post");
  const b = await readBody(c);
  const url = textOf(b.posted_url, "posted_url", URL_MAX);
  if (url !== null && !isHttpUrl(url)) throw bad("posted_url must be a full http(s) link");
  studio.markPosted(id, url);
  return c.json(studio.getPostDetail(id));
});

studioRoutes.post("/posts/:id/back", (c) => {
  const id = numberParam(c, "id", "No such post");
  studio.backOne(id);
  studioHooks.onPostsChanged();
  return c.json(studio.getPostDetail(id));
});

studioRoutes.post("/posts/:id/unarchive", (c) => {
  const id = numberParam(c, "id", "No such post");
  studio.unarchive(id);
  return c.json(studio.getPostDetail(id));
});

studioRoutes.get("/settings", (c) => c.json(getSettings()));

studioRoutes.put("/settings", async (c) => c.json(putSettings(await c.req.json().catch(() => undefined))));
