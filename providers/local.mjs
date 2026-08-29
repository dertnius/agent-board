// Local issue provider — a JSON file instead of a tracker.
//
// Exists for two reasons. First, the board is otherwise dead until `gh` or
// `glab` is installed, authenticated and pointed at a repo, which is a poor
// first run. Second, it makes the test suite hermetic: no network, no auth,
// no rate limits.
//
// Set provider.id to "local" and provider.file to a JSON path (relative paths
// resolve against the extension directory). The file is a plain array:
//
//   [{ "id": 1, "title": "…", "body": "…", "labels": ["IA-Ready"] }]

import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const EXT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const id = "local";
export const cli = "(none)";

function resolve(config) {
  const file = config.file || "config/issues.json";
  return path.isAbsolute(file) ? file : path.join(EXT_DIR, file);
}

function read(config) {
  const file = resolve(config);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(parsed) ? parsed : parsed.issues ?? [];
}

function write(config, issues) {
  const file = resolve(config);
  mkdirSync(path.dirname(file), { recursive: true });
  // Same atomic-rename discipline as the board store: never leave a
  // half-written issue list behind.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(issues, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export async function probe(config = {}) {
  const file = resolve(config);
  if (!existsSync(file)) {
    return { available: true, version: `will create ${path.relative(EXT_DIR, file)} on first write` };
  }
  try {
    read(config);
    return { available: true, version: path.relative(EXT_DIR, file) };
  } catch (error) {
    return { available: false, reason: `${path.basename(file)} is not valid JSON: ${error.message}` };
  }
}

function normalise(issue) {
  return {
    provider: id,
    providerRef: issue.id ?? issue.number,
    title: issue.title ?? "(untitled)",
    body: issue.body ?? issue.description ?? "",
    url: issue.url ?? null,
    labels: (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)),
    assignees: issue.assignees ?? [],
    updatedAt: issue.updatedAt ?? null,
    state: issue.state ?? "open",
  };
}

export async function list(config) {
  const wanted = config.label ? String(config.label).toLowerCase() : null;
  return read(config)
    .filter((i) => (i.state ?? "open") === (config.state === "all" ? i.state ?? "open" : config.state || "open"))
    .filter((i) => !wanted || (i.labels ?? []).some((l) => String(typeof l === "string" ? l : l.name).toLowerCase() === wanted))
    .slice(0, config.limit || 100)
    .map(normalise);
}

export async function create(config, { title, body, labels = [] }) {
  const issues = read(config);
  const providerRef = issues.reduce((max, i) => Math.max(max, Number(i.id ?? i.number) || 0), 0) + 1;
  issues.push({ id: providerRef, title, body: body || "", labels, state: "open", updatedAt: new Date().toISOString() });
  write(config, issues);
  return { url: null, providerRef };
}

export async function comment(config, ref, body) {
  const issues = read(config);
  const issue = issues.find((i) => String(i.id ?? i.number) === String(ref));
  if (!issue) throw new Error(`No local issue ${ref}`);
  issue.comments = [...(issue.comments ?? []), { at: new Date().toISOString(), body }];
  write(config, issues);
  return { ok: true };
}

export async function setLabels(config, ref, { add = [], remove = [] }) {
  const issues = read(config);
  const issue = issues.find((i) => String(i.id ?? i.number) === String(ref));
  if (!issue) throw new Error(`No local issue ${ref}`);
  const lower = remove.map((l) => l.toLowerCase());
  const kept = (issue.labels ?? []).filter((l) => !lower.includes(String(l).toLowerCase()));
  issue.labels = [...new Set([...kept, ...add])];
  write(config, issues);
  return { ok: true, verified: true };
}

export async function detectRepo() {
  return null;
}
