// Replay a real Copilot events.jsonl through the board reducer.
//
// The point is to prove the schema assumptions against data we did not write
// before any of this is wired to a live session. Run it against your own
// history:
//
//   node test/replay.mjs ~/.copilot/session-state/<id>/events.jsonl
//   node test/replay.mjs --all          # every local session, summarised
//
// It asserts nothing; it reports. A session that produces zero sub-agents or
// zero diff stats is not a failure, it just had none.

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createState, reduce, upsertIssues, claim, creditsOf, cardView } from "../board-core.mjs";

const SESSIONS = path.join(homedir(), ".copilot", "session-state");

function replay(file) {
  const state = createState();
  // The board normally gets its card from an issue; here we synthesise one and
  // claim it so every event in the log has somewhere to land.
  upsertIssues(state, [{ provider: "local", providerRef: path.basename(path.dirname(file)).slice(0, 8), title: "replayed session" }], null);
  claim(state, `local-${path.basename(path.dirname(file)).slice(0, 8)}`, null, { budgetCredits: 40 });

  let lines = 0, applied = 0, skipped = 0, malformed = 0;
  const types = new Map();

  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    lines++;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      // Raw U+2028/U+2029 in events.jsonl is a known corruption mode.
      malformed++;
      continue;
    }
    types.set(event.type, (types.get(event.type) || 0) + 1);
    try {
      if (reduce(state, event)) applied++; else skipped++;
    } catch (error) {
      console.error(`  ✗ reducer threw on ${event.type}: ${error.message}`);
      throw error;
    }
  }
  return { state, lines, applied, skipped, malformed, types };
}

function summarise(file, r) {
  const card = r.state.cards[0];
  const view = cardView(card);
  const subs = card.agents.filter((a) => a.kind === "sub");
  const timed = subs.filter((a) => a.durationMs != null);
  return {
    session: path.basename(path.dirname(file)).slice(0, 8),
    lines: r.lines,
    applied: r.applied,
    malformed: r.malformed,
    squares: card.agents.filter((a) => a.kind === "main").length,
    circles: subs.length,
    timedCircles: timed.length,
    blocks: card.blocks.length,
    openBlocks: view.openBlocks.length,
    feed: r.state.feed.length,
    credits: creditsOf(r.state.session.totalNanoAiu),
    linesAdded: card.changes.linesAdded,
    linesRemoved: card.changes.linesRemoved,
    files: card.changes.files.length,
    lane: card.lane,
    status: card.status,
  };
}

const args = process.argv.slice(2);

if (args[0] === "--all") {
  if (!existsSync(SESSIONS)) {
    console.error(`No session directory at ${SESSIONS}`);
    process.exit(1);
  }
  const rows = [];
  let failures = 0;
  for (const dir of readdirSync(SESSIONS)) {
    const file = path.join(SESSIONS, dir, "events.jsonl");
    if (!existsSync(file)) continue;
    try {
      rows.push(summarise(file, replay(file)));
    } catch {
      failures++;
    }
  }
  rows.sort((a, b) => b.circles - a.circles || b.lines - a.lines);
  console.table(rows.slice(0, 25));
  const total = (k) => rows.reduce((n, r) => n + r[k], 0);
  console.log(
    `\n${rows.length} sessions replayed, ${failures} threw.\n` +
    `  events: ${total("lines")}  applied: ${total("applied")}  malformed: ${total("malformed")}\n` +
    `  circles: ${total("circles")} (${total("timedCircles")} timed)  blocks: ${total("blocks")}\n` +
    `  changes: +${total("linesAdded")} -${total("linesRemoved")} across ${total("files")} files\n` +
    `  sessions with sub-agents: ${rows.filter((r) => r.circles > 0).length}\n` +
    `  sessions with diff stats: ${rows.filter((r) => r.linesAdded > 0).length}`,
  );
  process.exit(failures ? 1 : 0);
}

const file = args[0]?.replace(/^~/, homedir());
if (!file) {
  console.error("usage: node test/replay.mjs <events.jsonl> | --all");
  process.exit(1);
}
if (!existsSync(file)) {
  console.error(`No such file: ${file}`);
  process.exit(1);
}

const r = replay(file);
const card = r.state.cards[0];
const view = cardView(card);

console.log(`\n${file}`);
console.log(`  ${r.lines} events — ${r.applied} applied, ${r.skipped} ignored, ${r.malformed} malformed\n`);

console.log("  event types");
for (const [t, n] of [...r.types].sort((a, b) => b[1] - a[1])) {
  console.log(`    ${String(n).padStart(5)}  ${t}`);
}

console.log("\n  agents");
for (const a of card.agents) {
  const glyph = a.kind === "main" ? "■" : "●";
  const secs = a.durationMs != null ? `${(a.durationMs / 1000).toFixed(1)}s` : "—";
  console.log(`    ${glyph} ${a.name.padEnd(24)} ${String(a.toolCalls).padStart(4)} tools  ${secs.padStart(9)}  ${a.state}`);
}

if (card.blocks.length) {
  console.log("\n  blocks");
  for (const b of card.blocks) {
    console.log(`    ${b.resolvedAt ? "✓" : "⚠"} ${b.kind.padEnd(8)} ${b.resolution ?? "OPEN"}  ${b.intention || b.command}`.slice(0, 120));
  }
}

console.log(`\n  changes    +${card.changes.linesAdded} -${card.changes.linesRemoved} across ${card.changes.files.length} file(s)`);
console.log(`  credits    ${creditsOf(r.state.session.totalNanoAiu).toFixed(3)} (session total)`);
console.log(`  spend      ${view.spentCredits.toFixed(3)} attributed to this card`);
console.log(`  lane       ${card.lane}${card.status ? ` (${card.status})` : ""}`);
console.log(`  feed       ${r.state.feed.length} lines\n`);

console.log("  feed tail");
for (const line of r.state.feed.slice(-12)) {
  console.log(`    ${line.ts?.slice(11, 19) ?? "--:--:--"} ${line.glyph} ${String(line.actorName).padEnd(18)} ${line.text}`.slice(0, 140));
}
console.log();
