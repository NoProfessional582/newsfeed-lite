// Stands in for codex in the tests. It checks the argument order the real CLI needs (--search before
// exec), reads the schema file and the prompt from stdin, and writes its answer to the -o file.
// It never calls a model.
//
// Environment:
//   FAKE_CODEX_MODE     ok (default) | fail | nolast | badlast | hang
//   FAKE_CODEX_LOG      a file that gets one JSON line per call: argv, cwd and the prompt from stdin
//   FAKE_CODEX_PIDFILE  where a hanging run writes its pid, so a test can check it was killed
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE ?? "ok";

if (args[0] !== "--search" || args[1] !== "exec") {
  console.error("error: --search is a top-level flag and must come before exec");
  process.exit(2);
}

const valueOf = (flag) => args[args.indexOf(flag) + 1];
const cwd = process.cwd();

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (prompt += d));
process.stdin.on("end", () => {
  if (process.env.FAKE_CODEX_LOG) {
    appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ args, cwd, prompt }) + "\n");
  }
  run();
});

function canned(schema) {
  const props = Object.keys(schema.properties);
  const angle = (n) => ({
    title: `Codex angle ${n}`,
    hook: `Hook ${n}: teams need evals before they ship.`,
    outline: "- why evals matter\n- how to start",
    pillar: "AI in business",
  });
  if (props.includes("positions")) return { positions: ["I treat evals as the release gate."] };
  if (props.includes("angles")) {
    return { fetched: true, source_summary: "Codex read the article about evals.", angles: [angle(1), angle(2), angle(3)] };
  }
  if (props.includes("angle")) return { angle: { ...angle("refined"), title: "Refined Codex angle" } };
  if (props.includes("fetched")) {
    return {
      fetched: true,
      source_summary: "Codex read the article about evals.",
      text: "Teams need evals before they ship.\n\nHere is why.",
      hashtags: ["evals"],
      first_comment: "The article: https://example.com/article",
    };
  }
  return { text: "Codex revised text.", hashtags: ["evals"], first_comment: "The article: https://example.com/article" };
}

function run() {
  const schemaPath = join(cwd, valueOf("--output-schema"));
  const resultPath = join(cwd, valueOf("-o"));
  if (mode === "hang") {
    if (process.env.FAKE_CODEX_PIDFILE) writeFileSync(process.env.FAKE_CODEX_PIDFILE, String(process.pid));
    setInterval(() => {}, 1000);
  } else if (mode === "fail") {
    console.error("Error: not signed in. Run codex login in a terminal.");
    process.exit(1);
  } else if (mode === "nolast") {
    process.exit(0);
  } else if (mode === "badlast") {
    writeFileSync(resultPath, "not json", "utf8");
    process.exit(0);
  } else {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    writeFileSync(resultPath, JSON.stringify(canned(schema)), "utf8");
    process.exit(0);
  }
}
