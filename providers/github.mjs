// GitHub issue provider, via the `gh` CLI.
//
// Everything shells out with execFile and an argument array — never a string
// interpolated into a shell — so an issue title can never become a command.

import { run, ok } from "./index.mjs";

// Deliberately NOT using `--search`. Search routes to GitHub's Search API,
// which has its own 30 requests/minute bucket, separate from the 5,000/hour
// core bucket. A board that polls would burn through it; plain --label/--state
// filtering stays off that path entirely.
const FIELDS = "number,title,body,labels,assignees,url,updatedAt,state";

export const id = "github";
export const cli = "gh";

export async function probe() {
  const version = await run("gh", ["--version"]);
  if (!version.ok) {
    return { available: false, reason: "gh is not installed (winget install GitHub.cli)" };
  }
  const auth = await run("gh", ["auth", "status"]);
  if (!auth.ok) return { available: false, reason: "gh is not authenticated — run: gh auth login" };
  return { available: true, version: version.stdout.split("\n")[0].trim() };
}

function repoArgs(config) {
  return config.repo ? ["--repo", config.repo] : [];
}

export async function list(config) {
  const args = [
    "issue", "list",
    ...repoArgs(config),
    "--state", config.state || "open",
    "--limit", String(config.limit || 100),
    "--json", FIELDS,
  ];
  if (config.label) args.push("--label", config.label);

  const res = await run("gh", args);
  if (!res.ok) throw new Error(gherror(res));

  let issues;
  try { issues = JSON.parse(res.stdout || "[]"); }
  catch { throw new Error("gh returned output that was not JSON"); }

  return issues.map((issue) => ({
    provider: id,
    providerRef: issue.number,
    title: issue.title,
    body: issue.body || "",
    url: issue.url,
    // gh returns label objects; glab returns bare strings. Normalise here so
    // board-core only ever sees an array of strings.
    labels: (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name)),
    assignees: (issue.assignees || []).map((a) => a.login),
    updatedAt: issue.updatedAt,
    state: issue.state,
  }));
}

export async function create(config, { title, body, labels = [] }) {
  const args = ["issue", "create", ...repoArgs(config), "--title", title, "--body", body || ""];
  for (const label of labels) args.push("--label", label);
  const res = await run("gh", args);
  if (!res.ok) throw new Error(gherror(res));
  const url = (res.stdout.match(/https?:\/\/\S+/) || [])[0] || null;
  const number = url ? Number(url.split("/").pop()) : null;
  return { url, providerRef: number };
}

export async function comment(config, ref, body) {
  const res = await run("gh", ["issue", "comment", String(ref), ...repoArgs(config), "--body", body]);
  if (!res.ok) throw new Error(gherror(res));
  return ok();
}

export async function setLabels(config, ref, { add = [], remove = [] }) {
  const args = ["issue", "edit", String(ref), ...repoArgs(config)];
  for (const label of add) args.push("--add-label", label);
  for (const label of remove) args.push("--remove-label", label);
  const res = await run("gh", args);
  if (!res.ok) throw new Error(gherror(res));
  return ok();
}

/** Resolve the repo from the working directory when config leaves it blank. */
export async function detectRepo(cwd) {
  const res = await run("gh", ["repo", "view", "--json", "nameWithOwner"], { cwd });
  if (!res.ok) return null;
  try { return JSON.parse(res.stdout).nameWithOwner || null; } catch { return null; }
}

function gherror(res) {
  const text = (res.stderr || res.stdout || "").trim().split("\n")[0] || `gh exited ${res.code}`;
  if (/could not determine|not a git repository/i.test(text)) {
    return `${text} — set provider.repo in config/board.json`;
  }
  return text;
}
