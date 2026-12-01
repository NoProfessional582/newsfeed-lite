import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

// A throwaway database, so the real one in data/ is never touched. Set before db.ts loads.
const dir = mkdtempSync(join(tmpdir(), "newsfeed-studio-providers-"));
process.env.NEWSFEED_DATA_DIR = dir;
const { db } = await import("../src/db.ts");

// Every CLI call in these tests goes to a fake, never to a model.
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
process.env.NEWSFEED_CLAUDE_BIN = fixture("fake-claude.js");
process.env.NEWSFEED_CODEX_BIN = fixture("fake-codex.js");
const claudeLog = join(dir, "claude-calls.jsonl");
const codexLog = join(dir, "codex-calls.jsonl");
process.env.FAKE_CLAUDE_LOG = claudeLog;
process.env.FAKE_CODEX_LOG = codexLog;

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const {
  buildClaudeArgs,
  parseClaudeOutput,
  buildCodexArgs,
  parseCodexOutput,
  codexShimTarget,
  resolveCodex,
  findOnPath,
  getProvider,
  CODEX_SCHEMA_FILE,
  CODEX_RESULT_FILE,
} = await import("../src/studio/providers.ts");
const { StudioError } = await import("../src/studio/store.ts");

const SCHEMA = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };

const lastLogged = (path: string) => {
  const lines = readFileSync(path, "utf8").trim().split("\n");
  return JSON.parse(lines[lines.length - 1]) as { args: string[]; cwd: string; prompt: string };
};

const env = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

// ─── Claude: argv and output ───────────────────────────────────────────────

test("claude argv: print mode, JSON output, schema, web tools only, no session, optional model", () => {
  const args = buildClaudeArgs(SCHEMA, null);
  assert.equal(args[0], "-p");
  assert.deepEqual(args.slice(1, 5), ["--output-format", "json", "--json-schema", JSON.stringify(SCHEMA)]);
  const tools = args.indexOf("--tools");
  assert.equal(args[tools + 1], "WebFetch,WebSearch");
  const allowed = args.indexOf("--allowedTools");
  assert.equal(args[allowed + 1], "WebFetch,WebSearch");
  assert.ok(args.includes("--no-session-persistence"));
  assert.equal(args.includes("--model"), false);
  // The prompt never goes in the arguments; it's written to stdin.
  assert.equal(args.some((a) => a.includes("ghostwriting")), false);

  const withModel = buildClaudeArgs(SCHEMA, "claude-test");
  const at = withModel.indexOf("--model");
  assert.equal(withModel[at + 1], "claude-test");
});

test("claude output: a success returns structured_output; errors and missing output throw with the tail", () => {
  assert.deepEqual(
    parseClaudeOutput(JSON.stringify({ is_error: false, structured_output: { a: "yes" } }), ""),
    { a: "yes" },
  );
  assert.throws(
    () => parseClaudeOutput(JSON.stringify({ is_error: true, result: "Not logged in" }), "stderr line"),
    /reported an error.*Not logged in/s,
  );
  assert.throws(
    () => parseClaudeOutput(JSON.stringify({ is_error: false, result: "prose" }), ""),
    /no structured output.*prose/s,
  );
  assert.throws(() => parseClaudeOutput("null", ""), /no structured output/);
  assert.throws(() => parseClaudeOutput("plain text", "x".repeat(5000)), (e: Error) => /printed no JSON/.test(e.message) && e.message.length < 2200);
});

// ─── Codex: argv, result file and exit code ────────────────────────────────

test("codex argv: --search comes before exec, schema and result files are named, prompt is read from stdin", () => {
  const args = buildCodexArgs(null);
  assert.equal(args[0], "--search");
  assert.equal(args[1], "exec");
  assert.equal(args.at(-1), "-", "the trailing dash reads the prompt from stdin");
  assert.equal(args[args.indexOf("--output-schema") + 1], CODEX_SCHEMA_FILE);
  assert.equal(args[args.indexOf("-o") + 1], CODEX_RESULT_FILE);
  assert.equal(args[args.indexOf("-s") + 1], "read-only");
  assert.ok(args.includes("--ephemeral"));
  assert.equal(args.includes("-m"), false);

  const withModel = buildCodexArgs("gpt-test");
  assert.equal(withModel[withModel.indexOf("-m") + 1], "gpt-test");
  assert.equal(withModel.at(-1), "-");
  assert.equal(withModel[0], "--search", "still first with a model");
});

test("codex result: the -o file is parsed; a non-zero exit, a missing file or bad JSON throw", () => {
  assert.deepEqual(parseCodexOutput(JSON.stringify({ a: "yes" }), 0, "", ""), { a: "yes" });
  assert.throws(() => parseCodexOutput(null, 1, "", "Error: not signed in"), /exited with code 1.*not signed in/s);
  // A non-zero exit fails even when a file was written.
  assert.throws(() => parseCodexOutput(JSON.stringify({ a: 1 }), 2, "", "boom"), /exited with code 2/);
  assert.throws(() => parseCodexOutput(null, 0, "done", ""), /wrote no result/);
  assert.throws(() => parseCodexOutput("not json", 0, "", ""), /wasn't JSON/);
});

// ─── Codex: resolving the npm shim on Windows ──────────────────────────────

function shimFolder(name: string, opts: { pkgBin?: unknown; withScript?: boolean; withShim?: boolean } = {}): string {
  const root = mkdtempSync(join(dir, `${name}-`));
  if (opts.withShim !== false) writeFileSync(join(root, "codex.cmd"), "@echo off\r\n");
  if (opts.pkgBin !== undefined) {
    const pkgDir = join(root, "node_modules", "@openai", "codex");
    mkdirSync(join(pkgDir, "bin"), { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@openai/codex", bin: opts.pkgBin }));
    if (opts.withScript !== false) writeFileSync(join(pkgDir, "bin", "codex.js"), "");
  }
  return root;
}

test("codex shim: the .cmd is replaced by node plus the package's bin script (object or string bin)", () => {
  const objectBin = shimFolder("obj", { pkgBin: { codex: "bin/codex.js" } });
  const script = join(objectBin, "node_modules", "@openai", "codex", "bin", "codex.js");
  assert.deepEqual(codexShimTarget(join(objectBin, "codex.cmd")), [process.execPath, script]);
  assert.deepEqual(resolveCodex(objectBin, "win32"), { argv: [process.execPath, script], shell: false });

  const stringBin = shimFolder("str", { pkgBin: "bin/codex.js" });
  const scriptStr = join(stringBin, "node_modules", "@openai", "codex", "bin", "codex.js");
  assert.deepEqual(resolveCodex(stringBin, "win32"), { argv: [process.execPath, scriptStr], shell: false });
});

test("codex shim: falls back to the shell when the layout isn't the usual one", () => {
  const noPackage = shimFolder("nopkg");
  assert.equal(codexShimTarget(join(noPackage, "codex.cmd")), null);
  assert.deepEqual(resolveCodex(noPackage, "win32"), { argv: ["codex"], shell: true });

  const noScript = shimFolder("noscript", { pkgBin: { codex: "bin/codex.js" }, withScript: false });
  assert.deepEqual(resolveCodex(noScript, "win32"), { argv: ["codex"], shell: true });

  const empty = mkdtempSync(join(dir, "empty-"));
  assert.deepEqual(resolveCodex(empty, "win32"), { argv: ["codex"], shell: true }, "not on PATH at all");
});

test("codex shim: a native codex.exe on the PATH runs directly, and other platforms use codex as is", () => {
  const exeFolder = mkdtempSync(join(dir, "exe-"));
  writeFileSync(join(exeFolder, "codex.exe"), "");
  assert.deepEqual(resolveCodex(exeFolder, "win32"), { argv: [join(exeFolder, "codex.exe")], shell: false });

  // The first folder on PATH that has codex wins, whichever folder that is.
  const shim = shimFolder("second", { pkgBin: { codex: "bin/codex.js" } });
  const pathValue = [mkdtempSync(join(dir, "first-")), shim].join(delimiter);
  assert.equal(findOnPath("codex", pathValue, [".exe", ".cmd"]), join(shim, "codex.cmd"));
  assert.deepEqual(resolveCodex("/usr/bin", "linux"), { argv: ["codex"], shell: false });
});

// ─── The adapters, through the fake CLIs ───────────────────────────────────

test("getProvider returns an adapter for every provider, and refuses unknown ones with 400", () => {
  for (const id of ["agy", "claude", "codex"] as const) assert.equal(getProvider(id).id, id);
  assert.throws(() => getProvider("gpt" as never), (e: unknown) => e instanceof StudioError && e.status === 400);
});

test("claude runs through its fake: the prompt arrives on stdin and the model is passed", async () => {
  env("FAKE_CLAUDE_MODE", "ok");
  const cwd = mkdtempSync(join(dir, "claude-job-"));
  const out = await getProvider("claude").run({
    cwd,
    prompt: "Read the article and answer.",
    schema: SCHEMA,
    model: "claude-test",
    timeoutMs: 10_000,
  });
  assert.ok(out && typeof out === "object", "the structured output came back");
  const logged = lastLogged(claudeLog);
  assert.equal(logged.prompt, "Read the article and answer.");
  assert.equal(logged.args[logged.args.indexOf("--model") + 1], "claude-test");
  assert.equal(logged.cwd, cwd);
});

test("claude failures reject: is_error, missing structured output, and bad JSON", async () => {
  const cwd = mkdtempSync(join(dir, "claude-fail-"));
  const opts = { cwd, prompt: "x", schema: SCHEMA, model: null, timeoutMs: 10_000 };
  env("FAKE_CLAUDE_MODE", "error");
  await assert.rejects(getProvider("claude").run(opts), /reported an error.*Not logged in/s);
  env("FAKE_CLAUDE_MODE", "nostructured");
  await assert.rejects(getProvider("claude").run(opts), /no structured output/);
  env("FAKE_CLAUDE_MODE", "badjson");
  await assert.rejects(getProvider("claude").run(opts), /printed no JSON/);
  env("FAKE_CLAUDE_MODE", undefined);
});

test("codex runs through its fake: schema file written, prompt on stdin, -o result read back", async () => {
  env("FAKE_CODEX_MODE", "ok");
  const cwd = mkdtempSync(join(dir, "codex-job-"));
  const out = await getProvider("codex").run({ cwd, prompt: "Write the post.", schema: SCHEMA, model: "gpt-test", timeoutMs: 10_000 });
  assert.equal(typeof out, "object");
  const logged = lastLogged(codexLog);
  assert.equal(logged.args[0], "--search");
  assert.equal(logged.args[1], "exec");
  assert.equal(logged.args[logged.args.indexOf("-m") + 1], "gpt-test");
  assert.equal(logged.prompt, "Write the post.");
  // The schema file was in the job folder, and the job folder is gone once the run's caller removes it.
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, CODEX_SCHEMA_FILE), "utf8")), SCHEMA);
});

test("codex failures reject: a non-zero exit with stderr, and a run that wrote no result", async () => {
  const cwd = mkdtempSync(join(dir, "codex-fail-"));
  const opts = { cwd, prompt: "x", schema: SCHEMA, model: null, timeoutMs: 10_000 };
  env("FAKE_CODEX_MODE", "fail");
  await assert.rejects(getProvider("codex").run(opts), /exited with code 1.*not signed in/s);
  env("FAKE_CODEX_MODE", "nolast");
  await assert.rejects(getProvider("codex").run(opts), /wrote no result/);
  env("FAKE_CODEX_MODE", "badlast");
  await assert.rejects(getProvider("codex").run(opts), /wasn't JSON/);
  env("FAKE_CODEX_MODE", undefined);
});

test("a hanging codex is killed at the timeout", async () => {
  env("FAKE_CODEX_MODE", "hang");
  const pidFile = join(dir, "codex-hang.pid");
  env("FAKE_CODEX_PIDFILE", pidFile);
  const cwd = mkdtempSync(join(dir, "codex-hang-"));
  await assert.rejects(
    getProvider("codex").run({ cwd, prompt: "x", schema: SCHEMA, model: null, timeoutMs: 1000 }),
    /codex timed out after 1 s/,
  );
  assert.equal(existsSync(pidFile), true);
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(pid, 0), "the hanging process is gone");
  env("FAKE_CODEX_MODE", undefined);
  env("FAKE_CODEX_PIDFILE", undefined);
});
