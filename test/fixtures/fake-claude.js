// Stands in for claude in the tests. It takes claude's arguments, reads the prompt from stdin, and
// prints one JSON object shaped like `claude -p --output-format json` does. It never calls a model.
//
// Environment:
//   FAKE_CLAUDE_MODE     ok (default) | error | nostructured | badjson | hang
//   FAKE_CLAUDE_LOG      a file that gets one JSON line per call: argv, cwd and the prompt from stdin
//   FAKE_CLAUDE_PIDFILE  where a hanging run writes its pid, so a test can check it was killed
import { appendFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf("--json-schema") + 1]);
const mode = process.env.FAKE_CLAUDE_MODE ?? "ok";

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (prompt += d));
process.stdin.on("end", () => {
  if (process.env.FAKE_CLAUDE_LOG) {
    appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd(), prompt }) + "\n");
  }
  run();
});

function canned() {
  const props = Object.keys(schema.properties);
  const angle = (n) => ({
    title: `Claude angle ${n}`,
    hook: `Hook ${n}: teams need evals before they ship.`,
    outline: "- why evals matter\n- how to start",
    pillar: "AI best practices",
  });
  if (props.includes("positions")) return { positions: ["I treat evals as the release gate."] };
  if (props.includes("angles")) {
    return { fetched: true, source_summary: "Claude read the article about evals.", angles: [angle(1), angle(2), angle(3)] };
  }
  if (props.includes("angle")) return { angle: { ...angle("refined"), title: "Refined Claude angle" } };
  if (props.includes("fetched")) {
    return {
      fetched: true,
      source_summary: "Claude read the article about evals.",
      text: "Teams need evals before they ship.\n\nHere is why.",
      hashtags: ["evals"],
      first_comment: "The article: https://example.com/article",
    };
  }
  return { text: "Claude revised text.", hashtags: ["evals"], first_comment: "The article: https://example.com/article" };
}

function run() {
  if (mode === "hang") {
    if (process.env.FAKE_CLAUDE_PIDFILE) writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, String(process.pid));
    setInterval(() => {}, 1000);
  } else if (mode === "error") {
    console.log(JSON.stringify({ type: "result", is_error: true, result: "Not logged in · Please run /login" }));
    process.exit(1);
  } else if (mode === "nostructured") {
    console.log(JSON.stringify({ type: "result", is_error: false, result: "Here are some angles in prose." }));
  } else if (mode === "badjson") {
    console.log("this is not json");
  } else {
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: canned() }));
  }
}
