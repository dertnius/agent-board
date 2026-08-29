// Exercise the issue providers against the real CLIs. Read-only: it probes,
// lists, and classifies. It never creates, comments, or relabels anything.
//
//   node test/check-provider.mjs                 # probe both, list from a public repo
//   node test/check-provider.mjs owner/repo      # list from a specific repo

import { forConfig, probe, providerIds, classify } from "../providers/index.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const issueTypes = JSON.parse(readFileSync(path.join(__dirname, "..", "config", "issue-types.json"), "utf8"));

console.log("probing providers\n");
for (const id of providerIds()) {
  const status = await probe(id, { force: true });
  console.log(`  ${status.available ? "up  " : "down"}  ${id.padEnd(8)} ${status.available ? status.version : status.reason}`);
}

const repo = process.argv[2] || "cli/cli";
console.log(`\nlisting from ${repo} (read-only)\n`);

const provider = forConfig({ id: "github", repo, state: "open", limit: 8 });
let issues;
try {
  issues = await provider.list();
} catch (error) {
  console.error(`  list failed: ${error.message}`);
  process.exit(1);
}

const problems = [];
for (const issue of issues) {
  const type = classify(issue, issueTypes);
  console.log(`  #${String(issue.providerRef).padEnd(6)} ${type.padEnd(8)} ${issue.title.slice(0, 58)}`);
  if (issue.labels.length) console.log(`          labels: ${issue.labels.join(", ")}`);

  // The shape board-core depends on. Getting any of this wrong is silent
  // corruption on the board, so assert it against real output.
  if (typeof issue.providerRef !== "number") problems.push(`#${issue.providerRef}: providerRef is not a number`);
  if (typeof issue.title !== "string") problems.push(`#${issue.providerRef}: title is not a string`);
  if (!Array.isArray(issue.labels)) problems.push(`#${issue.providerRef}: labels is not an array`);
  if (issue.labels.some((l) => typeof l !== "string")) {
    problems.push(`#${issue.providerRef}: labels must be normalised to strings, got ${JSON.stringify(issue.labels[0])}`);
  }
  if (issue.assignees.some((a) => typeof a !== "string")) problems.push(`#${issue.providerRef}: assignees not normalised`);
  if (!issue.url?.startsWith("http")) problems.push(`#${issue.providerRef}: missing url`);
}

console.log(`\n${issues.length} issue(s) parsed`);
if (problems.length) {
  console.log(`\nFAIL\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log("OK: every issue normalised to the shape board-core expects");
