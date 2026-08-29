// Static fixture harness: serves the real board UI against a synthetic board
// (or a replayed session), with no Copilot process involved. This is how the
// rendering gets verified before extension.mjs exists.
//
//   node test/fixture-server.mjs               # synthetic board, all states
//   node test/fixture-server.mjs <events.jsonl> # replay a real session
//
// Then open the printed URL. Ctrl+C to stop.

import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import {
  createState, reduce, upsertIssues, claim, restart, cardView, cardWeight, creditsOf, NANO_AIU_PER_CREDIT,
} from "../board-core.mjs";
import { weighAll } from "../pricing.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(__dirname, "..", "assets");

const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };

const CONFIG = {
  lanes: [
    { id: "open", title: "Open" },
    { id: "in-progress", title: "In Progress" },
    { id: "done", title: "Done" },
  ],
  blockedLane: false,
  issueTypes: { bug: { glyph: "🐛" }, feature: { glyph: "✦" }, chore: { glyph: "•" } },
  theme: { shapes: { main: "5px", sub: "50%" } },
  provider: { id: "github", repo: "owner/repo", available: true },
};

// --------------------------------------------------------------- fixtures

let t = 0;
const BASE = Date.now() - 6 * 60 * 1000;   // recent, so live timers read plausibly
const T = () => new Date(BASE + (t++) * 1000).toISOString();
const ev = (type, data, extra = {}) => ({ type, data, id: `e${t}`, timestamp: T(), ...extra });

function syntheticBoard() {
  const s = createState();
  upsertIssues(s, [
    { provider: "github", providerRef: 12, title: "Add retry with backoff to the fetch client", type: "bug", labels: ["IA-Ready", "bug"], url: "https://github.com/owner/repo/issues/12" },
    { provider: "github", providerRef: 13, title: "Document the canvas install path", type: "chore", labels: ["IA-Ready"] },
    { provider: "github", providerRef: 14, title: "Extract the pricing table into config", type: "feature", labels: ["IA-Ready"] },
    { provider: "github", providerRef: 15, title: "Flaky test in session-store", type: "bug", labels: ["IA-Ready", "bug"] },
    { provider: "github", providerRef: 16, title: "Upgrade the SSE client", type: "chore", labels: ["IA-Ready"] },
  ], T());

  // --- 12: running, main + two sub-agents, real diff stats ---------------
  claim(s, "github-12", T(), { budgetCredits: 40 });
  reduce(s, ev("assistant.message", { content: "Taking issue #12. I'll split this: one agent on the retry policy, one on the tests." }));
  reduce(s, ev("tool.execution_start", { toolCallId: "i1", toolName: "report_intent", arguments: { intent: "Reading the fetch client" } }));
  reduce(s, ev("subagent.started", { toolCallId: "a1", agentName: "general-purpose", agentDisplayName: "General Purpose Agent" }, { agentId: "a1" }));
  reduce(s, ev("subagent.started", { toolCallId: "a2", agentName: "test-writer", agentDisplayName: "Test Writer" }, { agentId: "a2" }));
  reduce(s, ev("assistant.message", { content: "Found three call sites without any retry handling." }, { agentId: "a1" }));
  reduce(s, ev("tool.execution_start", { toolCallId: "t1", toolName: "edit", arguments: { path: "src/fetch.ts" } }, { agentId: "a1" }));
  reduce(s, ev("tool.execution_complete", { toolCallId: "t1", success: true, toolTelemetry: { metrics: { linesAdded: 104, linesRemoved: 20 } } }, { agentId: "a1" }));
  reduce(s, ev("tool.execution_start", { toolCallId: "t2", toolName: "create", arguments: { path: "src/fetch.test.ts" } }, { agentId: "a2" }));
  reduce(s, ev("tool.execution_complete", { toolCallId: "t2", success: true, toolTelemetry: { metrics: { linesAdded: 93, linesRemoved: 0 } } }, { agentId: "a2" }));
  reduce(s, ev("assistant.usage", { model: "gpt-5.4", inputTokens: 21000, outputTokens: 1400 }, { agentId: "a1" }));
  reduce(s, ev("assistant.usage", { model: "gpt-5.4", inputTokens: 9000, outputTokens: 700 }, { agentId: "a2" }));
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 18.6 * NANO_AIU_PER_CREDIT }));
  // ...and one of them is blocked on a shell permission.
  reduce(s, ev("permission.requested", {
    requestId: "r1",
    permissionRequest: { kind: "shell", intention: "Install test dependencies", fullCommandText: "npm install --save-dev vitest" },
  }, { agentId: "a2" }));

  // --- 15: interrupted mid-flight ---------------------------------------
  claim(s, "github-15", T(), { budgetCredits: 25 });
  reduce(s, ev("subagent.started", { toolCallId: "b1", agentName: "debugger", agentDisplayName: "Debugger" }, { agentId: "b1" }));
  reduce(s, ev("abort", { reason: "user initiated" }));

  // --- 13: done, over budget across two attempts -------------------------
  claim(s, "github-13", T(), { budgetCredits: 20 });
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 30 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.task_complete", { summary: "First pass missed the plugin path.", success: false }));
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 44.3 * NANO_AIU_PER_CREDIT }));
  restart(s, "github-13", T());   // attempt 2 takes a fresh baseline
  reduce(s, ev("subagent.started", { toolCallId: "c1", agentName: "doc-writer", agentDisplayName: "Doc Writer" }, { agentId: "c1" }));
  reduce(s, ev("subagent.completed", { toolCallId: "c1", agentName: "doc-writer", durationMs: 98000 }, { agentId: "c1" }));
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 62.3 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.task_complete", { summary: "Documented the user-scope install path and the experimental flag.", success: true }));

  // --- 14: done, comfortably inside budget -------------------------------
  claim(s, "github-14", T(), { budgetCredits: 60 });
  reduce(s, ev("assistant.message", { content: "Pulling the rate card into config/pricing.json." }));
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 71.9 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.task_complete", { summary: "Rate card extracted.", success: true }));

  return s;
}

function replayFile(file) {
  const s = createState();
  const ref = path.basename(path.dirname(file)).slice(0, 8);
  upsertIssues(s, [{ provider: "local", providerRef: ref, title: `replay ${ref}`, labels: ["replay"] }], null);
  claim(s, `local-${ref}`, null, { budgetCredits: 40 });
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { reduce(s, JSON.parse(line)); } catch {}
  }
  return s;
}

// ----------------------------------------------------------------- server

const arg = process.argv[2]?.replace(/^~/, homedir());
const state = arg && existsSync(arg) ? replayFile(arg) : syntheticBoard();

const snapshot = () => {
  const ctx = {
    weigh: weighAll,
    sessionNanoAiu: state.session.totalNanoAiu,
    totalWeight: state.cards.reduce((n, c) => n + cardWeight(c, weighAll), 0),
    endedCleanly: state.session.endedCleanly,
  };
  return {
    cards: state.cards.map((c) => cardView(c, ctx)),
    feed: state.feed,
    session: state.session,
    config: CONFIG,
  };
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: init\ndata: ${JSON.stringify(snapshot())}\n\n`);
    return;
  }
  if (url.pathname === "/api/state") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(snapshot()));
  }
  if (req.method === "POST") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, note: "fixture server: no-op" }));
  }
  const name = url.pathname === "/" ? "canvas.html" : path.basename(url.pathname);
  const file = path.join(ASSETS, name);
  if (!existsSync(file)) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(name)] || "application/octet-stream" });
  res.end(readFileSync(file));
});

server.listen(21799, "127.0.0.1", () => {
  console.log(`fixture board  →  http://127.0.0.1:21799/?instance=fixture&token=fixture`);
  console.log(`  ${state.cards.length} cards, ${state.feed.length} feed lines`);
  console.log(`  session credits: ${creditsOf(state.session.totalNanoAiu).toFixed(2)}`);
});
