// Stands in for agy in the tests. It takes the same arguments, reads prompt.md from its folder,
// and prints canned JSON chosen from the schema. It never calls a model.
//
// Environment:
//   FAKE_AGY_MODE       ok (default) | fail | badjson | hang
//   FAKE_AGY_FETCHED    "0" makes the canned result say the article wasn't read
//   FAKE_AGY_LOG        a file that gets one JSON line per call: argv, cwd and the prompt
//   FAKE_AGY_PIDFILE    where a hanging run writes its pid, so a test can check it was killed
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf("--json-schema") + 1]);
const mode = process.env.FAKE_AGY_MODE ?? "ok";

if (process.env.FAKE_AGY_LOG) {
  const prompt = readFileSync(join(process.cwd(), "prompt.md"), "utf8");
  appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, cwd: process.cwd(), prompt }) + "\n");
}

if (mode === "hang") {
  if (process.env.FAKE_AGY_PIDFILE) writeFileSync(process.env.FAKE_AGY_PIDFILE, String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === "fail") {
  console.log(JSON.stringify({ status: "ERROR", result: "", error: "auth expired" }));
  console.error("Sign-in expired. Run agy once in a terminal to sign in again.");
  process.exit(1);
} else if (mode === "badjson") {
  console.log("this is not json");
  process.exit(1);
} else {
  const props = Object.keys(schema.properties);
  const fetched = process.env.FAKE_AGY_FETCHED !== "0";
  const angle = (n) => ({
    title: `Evals angle ${n}`,
    hook: `Hook ${n}: most teams ship agents blind.`,
    outline: "- why evals matter\n- how to start",
    pillar: "AI best practices",
  });
  let structured;
  if (props.includes("positions")) {
    structured = { positions: ["I treat evals as the release gate."] };
  } else if (props.includes("angles")) {
    structured = { fetched, source_summary: "The article argues for evals.", angles: [angle(1), angle(2), angle(3)] };
  } else if (props.includes("angle")) {
    structured = { angle: { ...angle("refined"), title: "Refined evals angle" } };
  } else if (props.includes("fetched")) {
    structured = {
      fetched,
      source_summary: "The article argues for evals.",
      text: "Most teams ship agents blind.\n\nHere is why evals come first.",
      hashtags: ["#AIagents", "evals"],
      first_comment: "The article: https://example.com/article",
    };
  } else {
    structured = {
      text: "Revised: most teams ship agents blind.",
      hashtags: ["evals"],
      first_comment: "The article: https://example.com/article",
    };
  }
  console.log(JSON.stringify({ status: "SUCCESS", result: "", structured_output: structured }));
}
