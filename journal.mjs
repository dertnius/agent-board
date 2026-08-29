// journal — append-only progress log.
//
// The snapshot in store.mjs is debounced, so a hard kill can lose the last few
// hundred milliseconds. The journal is not: every transition is appended and
// flushed immediately, which makes it the thing that survives `taskkill /F`.
// Because board-core's reducer is pure, replaying a journal reconstructs board
// state if a snapshot is ever corrupt.
//
// It is also the audit trail a reset must never destroy. Only the UI-only
// "hard reset" path deletes journals; no agent-callable action can reach it.

import path from "node:path";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { stateDirectory } from "./store.mjs";

export const JOURNAL_DIR = path.join(stateDirectory(), "journal");

const safe = (id) => String(id || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);

export const journalFile = (sessionId) => path.join(JOURNAL_DIR, `${safe(sessionId)}.jsonl`);
export const digestFile = (sessionId) => path.join(JOURNAL_DIR, `${safe(sessionId)}.md`);

export function createJournal(sessionId) {
  const file = journalFile(sessionId);
  let broken = false;

  function append(entry) {
    if (broken) return false;
    try {
      mkdirSync(JOURNAL_DIR, { recursive: true, mode: 0o700 });
      // Flushed per transition, not debounced: this is the record that has to
      // outlive an abrupt kill.
      appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
      return true;
    } catch {
      // A journal that cannot be written must never take the board down with
      // it; note it once and carry on.
      broken = true;
      return false;
    }
  }

  return {
    file,
    get broken() { return broken; },
    append,

    lane(card, from, to, actor) {
      return append({ card: card.id, title: card.title, event: "lane", from, to, actor });
    },
    agent(card, agent, phase) {
      return append({
        card: card.id, event: `agent.${phase}`, kind: agent.kind,
        name: agent.name, durationMs: agent.durationMs ?? null,
      });
    },
    block(card, block, phase) {
      return append({
        card: card.id, event: `block.${phase}`, kind: block.kind,
        intention: block.intention, resolution: block.resolution ?? null, routedTo: block.routedTo ?? null,
      });
    },
    restart(card, attemptN, mode) {
      return append({ card: card.id, event: "restart", attempt: attemptN, mode });
    },
    budget(card) {
      return append({ card: card.id, event: "budget", credits: card.budgetCredits });
    },
    done(cardView) {
      return append({
        card: cardView.id, event: "done", title: cardView.title,
        outcome: cardView.status ?? "done",
        attempts: cardView.attemptCount,
        spentCredits: round(cardView.spentCredits),
        budget: cardView.budgetCredits,
        over: round(cardView.overspendCredits),
        settled: cardView.settled,
        changes: {
          linesAdded: cardView.changes?.linesAdded ?? 0,
          linesRemoved: cardView.changes?.linesRemoved ?? 0,
          files: cardView.changes?.files?.length ?? 0,
        },
      });
    },
    reset(scope, archived, archivePath) {
      return append({ event: "reset", scope, archived, archivePath: archivePath ?? null });
    },
    session(event, detail) {
      return append({ event: `session.${event}`, ...detail });
    },
  };
}

const round = (n) => Math.round((n || 0) * 100) / 100;

export function readJournal(sessionId) {
  const file = journalFile(sessionId);
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    // A hard kill can truncate the final line; drop it rather than throwing.
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

/**
 * Human-readable digest, regenerated from the journal. This is what the board
 * offers as Export, so progress is readable without any tooling.
 */
export function writeDigest(sessionId, boardTitle = "Agent Board") {
  const entries = readJournal(sessionId);
  if (!entries.length) return null;

  const cards = new Map();
  const sessionLines = [];
  for (const e of entries) {
    if (!e.card) { sessionLines.push(e); continue; }
    if (!cards.has(e.card)) cards.set(e.card, { id: e.card, title: e.title || e.card, events: [] });
    const c = cards.get(e.card);
    if (e.title) c.title = e.title;
    c.events.push(e);
  }

  const lines = [
    `# ${boardTitle} — session ${sessionId}`,
    "",
    `Generated ${new Date().toISOString()} from ${entries.length} journal entries.`,
    "",
  ];

  for (const card of cards.values()) {
    const done = [...card.events].reverse().find((e) => e.event === "done");
    lines.push(`## ${card.title}`, "");
    if (done) {
      const over = done.over > 0 ? `  **+${done.over} Credits over**` : "";
      lines.push(
        `- Outcome: ${done.outcome}${done.settled ? "" : " (provisional — no final checkpoint)"}`,
        `- Attempts: ${done.attempts}`,
        `- Credits: ${done.spentCredits} / ${done.budget ?? "no budget"}${over}`,
        `- Changes: +${done.changes.linesAdded} -${done.changes.linesRemoved} across ${done.changes.files} file(s)`,
        "",
      );
    }
    const notable = card.events.filter((e) => e.event !== "done");
    if (notable.length) {
      lines.push("| time | event | detail |", "| --- | --- | --- |");
      for (const e of notable) {
        const detail = e.event === "lane" ? `${e.from} → ${e.to}`
          : e.event.startsWith("block") ? `${e.kind}: ${e.intention || ""}${e.resolution ? ` (${e.resolution})` : ""}`
          : e.event.startsWith("agent") ? `${e.kind === "main" ? "square" : "circle"} ${e.name}${e.durationMs ? ` — ${(e.durationMs / 1000).toFixed(0)}s` : ""}`
          : e.event === "restart" ? `attempt ${e.attempt} (${e.mode})`
          : e.event === "budget" ? `${e.credits} credits`
          : "";
        lines.push(`| ${String(e.ts).slice(11, 19)} | ${e.event} | ${detail.replace(/\|/g, "\\|")} |`);
      }
      lines.push("");
    }
  }

  if (sessionLines.length) {
    lines.push("## Session", "");
    for (const e of sessionLines) {
      lines.push(`- ${String(e.ts).slice(11, 19)} — ${e.event}${e.scope ? ` (${e.scope}, ${e.archived} archived)` : ""}`);
    }
    lines.push("");
  }

  const file = digestFile(sessionId);
  try {
    mkdirSync(JOURNAL_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(file, lines.join("\n"), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** UI-only hard reset. Never reachable from an agent-callable action. */
export function destroyJournal(sessionId) {
  const removed = [];
  for (const file of [journalFile(sessionId), digestFile(sessionId)]) {
    if (!existsSync(file)) continue;
    try { rmSync(file, { force: true }); removed.push(file); } catch {}
  }
  return removed;
}
