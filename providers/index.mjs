// Provider registry. GitHub and GitLab expose one shape; an unavailable
// provider surfaces a banner rather than throwing, so a board still works
// (locally) when the CLI is missing or unauthenticated.

import { execFile } from "node:child_process";
import * as github from "./github.mjs";
import * as gitlab from "./gitlab.mjs";
import * as local from "./local.mjs";

const TIMEOUT_MS = 20_000;
const MAX_BUFFER = 8 * 1024 * 1024;

/**
 * Run a CLI with an ARGUMENT ARRAY. Never build a shell string — issue titles
 * and bodies are attacker-controlled text as far as this process is concerned.
 */
export function run(file, args, { cwd } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, {
      cwd,
      timeout: TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
      shell: false,
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error?.code ?? 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || error?.message || ""),
      });
    });
  });
}

export const ok = () => ({ ok: true });

const REGISTRY = new Map([[github.id, github], [gitlab.id, gitlab], [local.id, local]]);

export const providerIds = () => [...REGISTRY.keys()];

// Probes are cached: `gh auth status` is a network call, and the board asks
// about availability on every config reload.
const probeCache = new Map();
const PROBE_TTL_MS = 60_000;

export async function probe(id, { force = false, config } = {}) {
  const mod = REGISTRY.get(id);
  if (!mod) return { id, available: false, reason: `unknown provider "${id}"` };
  // The local provider answers from its configured file, so it is cheap and
  // config-dependent: never serve it from the cache.
  const cacheable = id !== local.id;
  const cached = probeCache.get(id);
  if (cacheable && !force && cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.value;
  let value;
  try {
    value = { id, cli: mod.cli, ...(await mod.probe(config)) };
  } catch (error) {
    value = { id, cli: mod.cli, available: false, reason: error.message };
  }
  if (cacheable) probeCache.set(id, { at: Date.now(), value });
  return value;
}

/**
 * Bind a provider to its config. Every method throws a plain Error with a
 * human-readable message; callers surface that on the board.
 */
export function forConfig(config = {}) {
  const id = config.id || "github";
  const mod = REGISTRY.get(id);

  const guard = async () => {
    if (!mod) throw new Error(`Unknown provider "${id}". Known: ${providerIds().join(", ")}`);
    const status = await probe(id, { config });
    if (!status.available) throw new Error(status.reason || `${id} is unavailable`);
    return status;
  };

  return {
    id,
    cli: mod?.cli ?? id,
    status: () => probe(id, { config }),
    async describe() {
      const status = await probe(id, { config });
      return { ...status, repo: config.repo || config.file || null, label: config.label || null };
    },
    async list() { await guard(); return mod.list(config); },
    async create(input) {
      await guard();
      if (!input?.title?.trim()) throw new Error("An issue needs a title.");
      return mod.create(config, input);
    },
    async comment(ref, body) { await guard(); return mod.comment(config, ref, body); },
    async setLabels(ref, change) { await guard(); return mod.setLabels(config, ref, change); },
    async detectRepo(cwd) { return mod?.detectRepo ? mod.detectRepo(cwd) : null; },
  };
}

/**
 * Classify an issue into one of the configured types by matching its labels.
 * Falls back to "task".
 */
export function classify(issue, issueTypes = {}) {
  const labels = (issue.labels || []).map((l) => String(l).toLowerCase());
  for (const [type, cfg] of Object.entries(issueTypes)) {
    if ((cfg.match || []).some((m) => labels.includes(String(m).toLowerCase()))) return type;
  }
  return "task";
}
