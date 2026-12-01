import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { StudioError, type Provider as ProviderName } from "./store.ts";

// One adapter per CLI. The runner only calls Provider.run. Each adapter has a pure argv builder and
// output parser, so the tests can cover them without starting a CLI.

export interface RunOptions {
  /** The empty temporary folder the CLI runs in. */
  cwd: string;
  prompt: string;
  /** JSON Schema for the structured output. */
  schema: object;
  model: string | null;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface Provider {
  id: ProviderName;
  /** Resolves with the parsed structured output. Rejects with a message that includes the CLI's own output. */
  run(opts: RunOptions): Promise<unknown>;
}

/** Output text kept in an error message, from the end, so the useful part (the last lines) survives. */
const TAIL_CHARS = 2048;

function outputTail(stdout: string, stderr: string): string {
  return `Output: ${(stderr + "\n" + stdout).trim().slice(-TAIL_CHARS) || "(empty)"}`;
}

/** How a CLI starts: the program and its leading arguments, or a whole command line for the shell. */
export interface Launch {
  argv: string[];
  shell: boolean;
}

// ─── Gemini (agy) ───────────────────────────────────────────────────────────

/** agy takes its prompt only as an argument, and Windows caps a command line near 32,000 characters.
 *  So the full prompt goes in this file, and the argument just tells agy to read it. */
export const AGY_PROMPT_FILE = "prompt.md";
const AGY_PROMPT_ARG = "-p=Read prompt.md in this folder and follow its instructions exactly.";

/** The argv after `agy`. The -p value must be one element with `=`, so it is never split. */
export function buildAgyArgs(schema: object, model: string | null): string[] {
  const args = ["--output-format", "json", "--json-schema", JSON.stringify(schema)];
  if (model) args.push("--model", model);
  args.push(AGY_PROMPT_ARG);
  return args;
}

/** Reads agy's JSON result. Anything other than SUCCESS with structured output is an error. */
export function parseAgyOutput(stdout: string, stderr: string): unknown {
  let parsed: { status?: unknown; structured_output?: unknown } | null;
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    throw new Error(`agy printed no JSON. ${outputTail(stdout, stderr)}`);
  }
  const out = parsed?.structured_output;
  if (parsed?.status !== "SUCCESS" || out == null) {
    throw new Error(`agy finished with status ${String(parsed?.status)} and no structured output. ${outputTail(stdout, stderr)}`);
  }
  return out;
}

// ─── Claude ─────────────────────────────────────────────────────────────────

/** The only tools Claude gets: it may read the article and search, nothing else. */
export const CLAUDE_TOOLS = "WebFetch,WebSearch";

/** The argv for `claude`. The prompt goes on stdin, not in the arguments. */
export function buildClaudeArgs(schema: object, model: string | null): string[] {
  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(schema),
    "--tools", CLAUDE_TOOLS,
    "--allowedTools", CLAUDE_TOOLS,
    "--no-session-persistence",
  ];
  if (model) args.push("--model", model);
  return args;
}

/** Reads claude's one JSON object. An error flag or missing structured output is a failure. */
export function parseClaudeOutput(stdout: string, stderr: string): unknown {
  let parsed: { is_error?: unknown; structured_output?: unknown } | null;
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    throw new Error(`claude printed no JSON. ${outputTail(stdout, stderr)}`);
  }
  if (parsed?.is_error === true) throw new Error(`claude reported an error. ${outputTail(stdout, stderr)}`);
  const out = parsed?.structured_output;
  if (out == null) throw new Error(`claude gave no structured output. ${outputTail(stdout, stderr)}`);
  return out;
}

// ─── Codex ──────────────────────────────────────────────────────────────────

/** Names of the files the Codex call reads and writes, relative to the job's folder. */
export const CODEX_SCHEMA_FILE = "schema.json";
export const CODEX_RESULT_FILE = "last.json";

/** The argv for `codex`. `--search` is a top-level flag, so it must come before `exec`. The trailing
 *  dash makes Codex read the prompt from stdin. */
export function buildCodexArgs(model: string | null): string[] {
  const args = [
    "--search",
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "-s", "read-only",
    "--output-schema", CODEX_SCHEMA_FILE,
    "-o", CODEX_RESULT_FILE,
  ];
  if (model) args.push("-m", model);
  args.push("-");
  return args;
}

/** Codex's result is the file given to -o. A non-zero exit fails first, whatever the file holds. */
export function parseCodexOutput(last: string | null, exitCode: number | null, stdout: string, stderr: string): unknown {
  if (exitCode !== 0) throw new Error(`codex exited with code ${exitCode}. ${outputTail(stdout, stderr)}`);
  if (last === null) throw new Error(`codex wrote no result. ${outputTail(stdout, stderr)}`);
  try {
    return JSON.parse(last) as unknown;
  } catch {
    throw new Error(`codex's result wasn't JSON. ${outputTail(stdout, stderr)}`);
  }
}

/** Finds the JS entry point of an npm-installed CLI from its .cmd shim. Node can't spawn a .cmd
 *  without a shell, so the runner runs `node <entry>` instead. Returns null when the layout isn't
 *  the usual one. */
export function codexShimTarget(shimPath: string): string[] | null {
  const pkg = join(dirname(shimPath), "node_modules", "@openai", "codex", "package.json");
  if (!existsSync(pkg)) return null;
  let bin: unknown;
  try {
    bin = (JSON.parse(readFileSync(pkg, "utf8")) as { bin?: unknown }).bin;
  } catch {
    return null;
  }
  const rel = typeof bin === "string" ? bin : (bin as { codex?: unknown } | undefined)?.codex;
  if (typeof rel !== "string") return null;
  const script = join(dirname(pkg), rel);
  return existsSync(script) ? [process.execPath, script] : null;
}

/** The first file called `name` plus one of `exts` on the PATH, or null. */
export function findOnPath(name: string, pathValue: string, exts: string[]): string | null {
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = join(dir, name + ext);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

/** How to start codex. On Windows a native codex.exe runs directly; the npm shim is replaced by
 *  node plus its script; if neither can be found, the command goes through the shell. */
export function resolveCodex(pathValue = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform): Launch {
  if (platform !== "win32") return { argv: ["codex"], shell: false };
  const found = findOnPath("codex", pathValue, [".exe", ".cmd"]);
  if (found?.endsWith(".exe")) return { argv: [found], shell: false };
  const target = found ? codexShimTarget(found) : null;
  if (target) return { argv: target, shell: false };
  return { argv: ["codex"], shell: true };
}

// ─── Running a CLI ─────────────────────────────────────────────────────────

/** NEWSFEED_<ID>_BIN overrides a provider's program. A .js file runs under this Node, which is how
 *  the tests substitute fake CLIs. */
function launchFor(id: ProviderName): Launch {
  const override = process.env[`NEWSFEED_${id.toUpperCase()}_BIN`];
  if (override) return { argv: override.endsWith(".js") ? [process.execPath, override] : [override], shell: false };
  return id === "codex" ? resolveCodex() : { argv: [id], shell: false };
}

/** Kills a CLI and anything it started. Windows needs taskkill's tree mode; elsewhere the child
 *  runs in its own process group, so the group is signalled. */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** Quotes one argument for cmd.exe. Only the shell fallback uses it, so an argument that would need
 *  escaping is refused rather than risked. */
function shellArg(arg: string): string {
  if (/["%&|<>^\r\n]/.test(arg)) throw new Error(`This argument can't be passed through the shell: ${arg}`);
  return `"${arg}"`;
}

interface Captured {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runProcess(
  launch: Launch,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; label: string; input?: string },
): Promise<Captured> {
  return new Promise((resolve, reject) => {
    // Arguments go straight to the program, so the JSON schema and the model reach it exactly as built.
    // Only the Codex fallback uses a shell, and it checks its arguments first.
    const options = {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    };
    const child = launch.shell
      ? spawn([...launch.argv, ...args.map(shellArg)].join(" "), { ...options, shell: true })
      : spawn(launch.argv[0], [...launch.argv.slice(1), ...args], options);
    // A CLI may exit before reading its input, which is fine.
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));

    let stopped: string | null = null;
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = reason;
      killTree(child.pid);
    };
    const timer = setTimeout(() => stop(`timed out after ${Math.round(opts.timeoutMs / 1000)} s`), opts.timeoutMs);
    const onAbort = () => stop("was cancelled");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      cleanup();
      if (stopped) reject(new Error(`${opts.label} ${stopped}`));
      else resolve({ stdout, stderr, code });
    });
  });
}

export const agy: Provider = {
  id: "agy",
  async run({ cwd, prompt, schema, model, timeoutMs, signal }) {
    writeFileSync(join(cwd, AGY_PROMPT_FILE), prompt, "utf8");
    const r = await runProcess(launchFor("agy"), buildAgyArgs(schema, model), { cwd, timeoutMs, signal, label: "agy" });
    return parseAgyOutput(r.stdout, r.stderr);
  },
};

export const claude: Provider = {
  id: "claude",
  async run({ cwd, prompt, schema, model, timeoutMs, signal }) {
    const r = await runProcess(launchFor("claude"), buildClaudeArgs(schema, model), {
      cwd,
      timeoutMs,
      signal,
      label: "claude",
      input: prompt,
    });
    return parseClaudeOutput(r.stdout, r.stderr);
  },
};

export const codex: Provider = {
  id: "codex",
  async run({ cwd, prompt, schema, model, timeoutMs, signal }) {
    writeFileSync(join(cwd, CODEX_SCHEMA_FILE), JSON.stringify(schema), "utf8");
    const r = await runProcess(launchFor("codex"), buildCodexArgs(model), {
      cwd,
      timeoutMs,
      signal,
      label: "codex",
      input: prompt,
    });
    const resultPath = join(cwd, CODEX_RESULT_FILE);
    const last = existsSync(resultPath) ? readFileSync(resultPath, "utf8") : null;
    return parseCodexOutput(last, r.code, r.stdout, r.stderr);
  },
};

/** Every provider has an adapter. */
const ADAPTERS: Record<ProviderName, Provider> = { agy, claude, codex };

export function getProvider(id: ProviderName): Provider {
  if (!Object.hasOwn(ADAPTERS, id)) throw new StudioError(400, `${id} isn't a known provider`);
  return ADAPTERS[id];
}
