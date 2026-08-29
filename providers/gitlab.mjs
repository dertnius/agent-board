// GitLab issue provider, via the `glab` CLI.
//
// glab is NOT structurally the same as gh, and pretending otherwise is how
// this breaks. Confirmed differences, all handled below:
//
//   * output flag is `-O json` / `--output json`, not gh's `--json <fields>`
//   * fields are snake_case (created_at, web_url) not camelCase
//   * `labels` is an array of plain STRINGS, not objects
//   * assignees use `username`, not `login`
//   * there is no `--state` enum — it uses `--closed` / `--all` switches
//
// And the one that actually bites: gitlab-org/cli#7884. The GitLab API
// silently ignores a label write when the token lacks permission for that
// label (commonly group-scoped labels), returns success, and glab prints
// "added labels" having changed nothing. That issue was closed as "upstream"
// and never fixed in glab. So setLabels() reads the issue back and diffs.

import { run, ok } from "./index.mjs";

export const id = "gitlab";
export const cli = "glab";

export async function probe() {
  const version = await run("glab", ["--version"]);
  if (!version.ok) {
    return { available: false, reason: "glab is not installed (winget install glab.glab)" };
  }
  const auth = await run("glab", ["auth", "status"]);
  if (!auth.ok) return { available: false, reason: "glab is not authenticated — run: glab auth login" };
  return { available: true, version: version.stdout.split("\n")[0].trim() };
}

function repoArgs(config) {
  return config.repo ? ["--repo", config.repo] : [];
}

function normalise(issue) {
  return {
    provider: id,
    providerRef: issue.iid ?? issue.id,
    title: issue.title,
    body: issue.description || "",
    url: issue.web_url || issue.webUrl || null,
    // Already strings on GitLab, but tolerate the detail-object shape that
    // `with_labels_details=true` would produce.
    labels: (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name)),
    assignees: (issue.assignees || []).map((a) => a.username),
    updatedAt: issue.updated_at || issue.updatedAt,
    state: issue.state,
  };
}

export async function list(config) {
  const args = ["issue", "list", ...repoArgs(config), "--output", "json",
    "--per-page", String(config.limit || 100)];
  if (config.label) args.push("--label", config.label);
  // No --state enum on glab: open is the default, and these are the switches.
  if (config.state === "closed") args.push("--closed");
  else if (config.state === "all") args.push("--all");

  const res = await run("glab", args);
  if (!res.ok) throw new Error(glaberror(res));

  let issues;
  try { issues = JSON.parse(res.stdout || "[]"); }
  catch { throw new Error("glab returned output that was not JSON"); }
  if (!Array.isArray(issues)) issues = issues.issues || [];

  return issues.map(normalise);
}

export async function create(config, { title, body, labels = [] }) {
  const args = ["issue", "create", ...repoArgs(config), "--title", title, "--description", body || ""];
  if (labels.length) args.push("--label", labels.join(","));
  args.push("--yes");
  const res = await run("glab", args);
  if (!res.ok) throw new Error(glaberror(res));
  const url = (res.stdout.match(/https?:\/\/\S+/) || [])[0] || null;
  const number = url ? Number(url.split("/").pop()) : null;
  return { url, providerRef: number };
}

export async function comment(config, ref, body) {
  const res = await run("glab", ["issue", "note", String(ref), ...repoArgs(config), "--message", body]);
  if (!res.ok) throw new Error(glaberror(res));
  return ok();
}

export async function setLabels(config, ref, { add = [], remove = [] }) {
  const args = ["issue", "update", String(ref), ...repoArgs(config)];
  if (add.length) args.push("--label", add.join(","));
  if (remove.length) args.push("--unlabel", remove.join(","));
  const res = await run("glab", args);
  if (!res.ok) throw new Error(glaberror(res));

  // gitlab-org/cli#7884: a zero exit code is not proof the label landed.
  // Read the issue back and diff before reporting success.
  const after = await get(config, ref);
  if (!after) return { ...ok(), verified: false, note: "could not read the issue back to verify labels" };

  const have = new Set(after.labels.map((l) => l.toLowerCase()));
  const missing = add.filter((l) => !have.has(l.toLowerCase()));
  const lingering = remove.filter((l) => have.has(l.toLowerCase()));
  if (missing.length || lingering.length) {
    throw new Error(
      `GitLab reported success but the labels did not change` +
      `${missing.length ? ` (not added: ${missing.join(", ")})` : ""}` +
      `${lingering.length ? ` (not removed: ${lingering.join(", ")})` : ""}` +
      ` — this is gitlab-org/cli#7884; the token usually lacks permission for a group-scoped label.`,
    );
  }
  return { ...ok(), verified: true };
}

export async function get(config, ref) {
  const res = await run("glab", ["issue", "view", String(ref), ...repoArgs(config), "--output", "json"]);
  if (!res.ok) return null;
  try { return normalise(JSON.parse(res.stdout)); } catch { return null; }
}

export async function detectRepo() {
  return null;   // glab infers from the git remote; nothing to resolve here
}

function glaberror(res) {
  return (res.stderr || res.stdout || "").trim().split("\n")[0] || `glab exited ${res.code}`;
}
