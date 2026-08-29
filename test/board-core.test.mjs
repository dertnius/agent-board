import test from "node:test";
import assert from "node:assert/strict";
import {
  createState, reduce, upsertIssues, claim, move, restart, reset, routeBlock,
  findCard, cardSpend, overspendCredits, creditsOf, cardView, cardWeight, NANO_AIU_PER_CREDIT, MAX_ATTEMPTS,
} from "../board-core.mjs";
import { weighAll } from "../pricing.mjs";

// Event helpers ------------------------------------------------------------
let seq = 0;
const T = (n) => new Date(Date.UTC(2026, 7, 29, 12, 0, n)).toISOString();
const ev = (type, data, extra = {}) => ({
  type, data, id: `e${++seq}`, timestamp: extra.at ?? T(seq), parentId: null, ...extra,
});

function boardWithClaimedCard(budget = 40) {
  const s = createState();
  upsertIssues(s, [{ provider: "github", providerRef: 12, title: "Add retry to fetcher", labels: ["IA-Ready"] }], T(0));
  claim(s, "github-12", T(1), { budgetCredits: budget });
  return s;
}

// -------------------------------------------------------------------------
test("issues import into Open and claiming moves them to In Progress", () => {
  const s = createState();
  upsertIssues(s, [{ provider: "github", providerRef: 12, title: "Add retry", labels: ["IA-Ready"] }], T(0));
  const card = findCard(s, "github-12");
  assert.equal(card.lane, "open");
  assert.equal(card.budgetCredits, null);

  claim(s, "github-12", T(1), { budgetCredits: 40 });
  assert.equal(card.lane, "in-progress");
  assert.equal(card.budgetCredits, 40);
  assert.equal(card.attempts.length, 1);
  assert.equal(s.activeCardId, "github-12");
});

test("a re-sync never clobbers local lane, budget or attempts", () => {
  const s = boardWithClaimedCard();
  upsertIssues(s, [{ provider: "github", providerRef: 12, title: "Renamed upstream", labels: [] }], T(5));
  const card = findCard(s, "github-12");
  assert.equal(card.title, "Renamed upstream");
  assert.equal(card.lane, "in-progress", "sync must not reset the lane");
  assert.equal(card.budgetCredits, 40, "sync must not drop the budget");
  assert.equal(card.attempts.length, 1);
});

// -- the geometry rule -----------------------------------------------------
test("agentId presence is the square/circle discriminator", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("assistant.message", { content: "planning" }));               // no agentId -> main
  reduce(s, ev("subagent.started", { toolCallId: "call_a", agentName: "general-purpose", agentDisplayName: "General Purpose Agent" }, { agentId: "call_a" }));
  reduce(s, ev("subagent.started", { toolCallId: "call_b", agentName: "reviewer", agentDisplayName: "Reviewer" }, { agentId: "call_b" }));

  const card = findCard(s, "github-12");
  const kinds = card.agents.map((a) => `${a.kind}:${a.name}`);
  assert.deepEqual(kinds, ["main:main", "sub:general-purpose", "sub:reviewer"]);
  assert.equal(card.agents.filter((a) => a.kind === "main").length, 1, "exactly one square");
  assert.equal(card.agents.filter((a) => a.kind === "sub").length, 2, "two circles");
});

test("sub-agent duration comes from the event, and falls back to timestamps", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("subagent.started", { toolCallId: "call_a", agentName: "gp" }, { agentId: "call_a", at: T(10) }));
  reduce(s, ev("subagent.completed", { toolCallId: "call_a", agentName: "gp", durationMs: 132000 }, { agentId: "call_a", at: T(40) }));
  let agent = findCard(s, "github-12").agents.find((a) => a.key === "call_a");
  assert.equal(agent.durationMs, 132000, "prefers the reported duration");
  assert.equal(agent.state, "done");

  const s2 = boardWithClaimedCard();
  reduce(s2, ev("subagent.started", { toolCallId: "c", agentName: "gp" }, { agentId: "c", at: T(10) }));
  reduce(s2, ev("subagent.completed", { toolCallId: "c", agentName: "gp" }, { agentId: "c", at: T(40) }));
  agent = findCard(s2, "github-12").agents.find((a) => a.key === "c");
  assert.equal(agent.durationMs, 30000, "falls back to the timestamp delta");
});

test("sub-agent events route to the card their agent was dispatched from", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("subagent.started", { toolCallId: "call_a", agentName: "gp" }, { agentId: "call_a" }));
  // Card is completed and the active card cleared...
  reduce(s, ev("session.task_complete", { summary: "done", success: true }));
  assert.equal(s.activeCardId, null);
  // ...a late sub-agent event must still find its card, not vanish.
  reduce(s, ev("subagent.completed", { toolCallId: "call_a", agentName: "gp" }, { agentId: "call_a" }));
  const agent = findCard(s, "github-12").agents.find((a) => a.key === "call_a");
  assert.ok(agent.endedAt, "late sub-agent event still resolved to its card");
});

// -- blocked ---------------------------------------------------------------
test("permission.requested blocks the card; approval clears it", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("permission.requested", {
    requestId: "r1",
    permissionRequest: { kind: "shell", intention: "Install requirements", fullCommandText: "pip install -r r.txt" },
  }));
  let card = findCard(s, "github-12");
  assert.equal(card.status, "blocked");
  assert.equal(card.blocks.length, 1);
  assert.equal(card.blocks[0].kind, "shell");
  assert.equal(cardView(card).openBlocks.length, 1);

  reduce(s, ev("permission.completed", { requestId: "r1", result: { kind: "approved" } }));
  card = findCard(s, "github-12");
  assert.equal(card.status, null);
  assert.equal(cardView(card).openBlocks.length, 0);
});

test("a denial is a different state from an abort", () => {
  const denied = boardWithClaimedCard();
  reduce(denied, ev("permission.requested", { requestId: "r1", permissionRequest: { kind: "write" } }));
  reduce(denied, ev("permission.completed", { requestId: "r1", result: { kind: "denied-interactively-by-user" } }));
  assert.equal(findCard(denied, "github-12").status, "denied");

  const aborted = boardWithClaimedCard();
  reduce(aborted, ev("abort", { reason: "user initiated" }));
  assert.equal(findCard(aborted, "github-12").status, "interrupted");
});

test("two blocks: clearing one leaves the card blocked", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("permission.requested", { requestId: "r1", permissionRequest: { kind: "shell" } }));
  reduce(s, ev("permission.requested", { requestId: "r2", permissionRequest: { kind: "write" } }));
  reduce(s, ev("permission.completed", { requestId: "r1", result: { kind: "approved" } }));
  assert.equal(findCard(s, "github-12").status, "blocked");
});

test("a block can be routed to the main agent", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("permission.requested", { requestId: "r1", permissionRequest: { kind: "shell" } }));
  routeBlock(s, "github-12", "r1", "main", T(9));
  assert.equal(findCard(s, "github-12").blocks[0].routedTo, "main");
});

// -- credits ---------------------------------------------------------------
test("attempt spend is the session-meter delta, and overspend shows +Credits", () => {
  const s = boardWithClaimedCard(40);
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 10 * NANO_AIU_PER_CREDIT }));
  // Re-claim so the baseline is taken after that checkpoint.
  const s2 = createState();
  upsertIssues(s2, [{ provider: "github", providerRef: 12, title: "t" }], T(0));
  reduce(s2, ev("session.usage_checkpoint", { totalNanoAiu: 10 * NANO_AIU_PER_CREDIT }));
  claim(s2, "github-12", T(2), { budgetCredits: 40 });
  reduce(s2, ev("session.usage_checkpoint", { totalNanoAiu: 62.3 * NANO_AIU_PER_CREDIT }));
  reduce(s2, ev("session.task_complete", { summary: "ok", success: true }));

  const card = findCard(s2, "github-12");
  assert.equal(Math.round(creditsOf(cardSpend(card)) * 10) / 10, 52.3, "spend is the delta, not the total");
  assert.equal(Math.round(overspendCredits(card) * 10) / 10, 12.3);
});

test("a parked in-progress card does not absorb another card's spend", () => {
  const s = createState();
  upsertIssues(s, [
    { provider: "github", providerRef: 1, title: "parked" },
    { provider: "github", providerRef: 2, title: "busy" },
  ], T(0));

  claim(s, "github-1", T(1), { budgetCredits: 40 });
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 5 * NANO_AIU_PER_CREDIT }));
  // Card 1 is left in In Progress but stops being the active card.
  move(s, "github-1", "in-progress", T(2));
  s.activeCardId = null;

  claim(s, "github-2", T(3), { budgetCredits: 40 });
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 200 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.task_complete", { success: true }));

  assert.equal(creditsOf(cardSpend(findCard(s, "github-1"))), 5, "parked card froze at its last observation");
  assert.equal(creditsOf(cardSpend(findCard(s, "github-2"))), 195, "the active card took the spend");
  assert.equal(overspendCredits(findCard(s, "github-1")), 0, "and is not falsely flagged over budget");
});

test("the credit meter never walks backwards on a stale checkpoint", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 50 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 20 * NANO_AIU_PER_CREDIT }));
  assert.equal(s.session.totalNanoAiu, 50 * NANO_AIU_PER_CREDIT);
});

test("no budget means no overspend badge", () => {
  const s = boardWithClaimedCard(null);
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 900 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.task_complete", { success: true }));
  assert.equal(overspendCredits(findCard(s, "github-12")), 0);
});

test("shutdown without a top-level total sums the per-model metrics", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("session.shutdown", {
    shutdownType: "routine",
    modelMetrics: { "gpt-5.4": { totalNanoAiu: 3e9 }, "gpt-5-mini": { totalNanoAiu: 2e9 } },
  }));
  assert.equal(s.session.totalNanoAiu, 5e9);
});

test("assistant.usage is attributed per agent and left unpriced", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("subagent.started", { toolCallId: "a", agentName: "gp" }, { agentId: "a" }));
  reduce(s, ev("assistant.usage", { model: "gpt-5.4", inputTokens: 100, outputTokens: 10 }));
  reduce(s, ev("assistant.usage", { model: "gpt-5.4", inputTokens: 500, outputTokens: 50 }, { agentId: "a" }));
  const card = findCard(s, "github-12");
  assert.equal(card.agents.find((a) => a.kind === "main").usage.length, 1);
  assert.equal(card.agents.find((a) => a.key === "a").usage[0].inputTokens, 500);
});

// -- changes ---------------------------------------------------------------
test("diff stats join tool start to complete by toolCallId", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("tool.execution_start", { toolCallId: "t1", toolName: "edit", arguments: { path: "src/a.ts" } }));
  reduce(s, ev("tool.execution_complete", { toolCallId: "t1", success: true, toolTelemetry: { metrics: { linesAdded: 104, linesRemoved: 20 } } }));
  reduce(s, ev("tool.execution_start", { toolCallId: "t2", toolName: "create", arguments: { path: "src/b.ts" } }));
  reduce(s, ev("tool.execution_complete", { toolCallId: "t2", success: true, toolTelemetry: { metrics: { linesAdded: 93, linesRemoved: 0 } } }));

  const card = findCard(s, "github-12");
  assert.equal(card.changes.linesAdded, 197);
  assert.equal(card.changes.linesRemoved, 20);
  assert.deepEqual(card.changes.files, ["src/a.ts", "src/b.ts"]);
});

test("apply_patch arguments spread into a character map do not crash or poison paths", () => {
  const s = boardWithClaimedCard();
  const charMap = {}; "*** Begin Patch".split("").forEach((ch, i) => { charMap[i] = ch; });
  reduce(s, ev("tool.execution_start", { toolCallId: "t1", toolName: "apply_patch", arguments: charMap }));
  reduce(s, ev("tool.execution_complete", { toolCallId: "t1", success: true, toolTelemetry: { metrics: { linesAdded: 5, linesRemoved: 2 } } }));
  const card = findCard(s, "github-12");
  assert.equal(card.changes.linesAdded, 5, "line counts still land");
  assert.deepEqual(card.changes.files, [], "no bogus file path invented");
});

test("a completion with no matching start is ignored", () => {
  const s = boardWithClaimedCard();
  assert.equal(reduce(s, ev("tool.execution_complete", { toolCallId: "ghost", success: true })), null);
});

// -- restart / reset -------------------------------------------------------
test("restart appends an attempt and keeps cumulative spend", () => {
  const s = createState();
  upsertIssues(s, [{ provider: "github", providerRef: 12, title: "t" }], T(0));
  claim(s, "github-12", T(1), { budgetCredits: 40 });
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 30 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.task_complete", { success: false }));

  restart(s, "github-12", T(20));
  const card = findCard(s, "github-12");
  assert.equal(card.attempts.length, 2);
  assert.equal(card.lane, "in-progress");
  assert.equal(card.attempts[1].baselineNanoAiu, 30 * NANO_AIU_PER_CREDIT, "fresh baseline");

  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 55 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.task_complete", { success: true }));
  assert.equal(creditsOf(cardSpend(card)), 55, "cumulative across attempts, not just the last one");
  assert.equal(overspendCredits(card), 15, "restarting cannot launder the budget");
});

test("restart is refused while an agent is live", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("subagent.started", { toolCallId: "a", agentName: "gp" }, { agentId: "a" }));
  assert.throws(() => restart(s, "github-12", T(9)), /Stop it first/);
});

test("reset card drops attempts; reset open keeps them", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("session.task_complete", { success: true }));
  restart(s, "github-12", T(20), { mode: "open" });
  assert.equal(findCard(s, "github-12").attempts.length, 1, "history survives Send back to Open");
  restart(s, "github-12", T(21), { mode: "reset" });
  assert.equal(findCard(s, "github-12").attempts.length, 0, "Reset card clears history");
});

test("reset scopes: done keeps live work, board clears everything", () => {
  const s = createState();
  upsertIssues(s, [
    { provider: "github", providerRef: 1, title: "a" },
    { provider: "github", providerRef: 2, title: "b" },
  ], T(0));
  claim(s, "github-1", T(1));
  reduce(s, ev("session.task_complete", { success: true }));

  const { archived } = reset(s, "done", T(5));
  assert.equal(archived.length, 1);
  assert.equal(s.cards.length, 1);
  assert.equal(s.cards[0].id, "github-2");

  reset(s, "board", T(6));
  assert.equal(s.cards.length, 0);
  assert.equal(s.feed.length, 1, "only the reset notice remains");
});

test("reset is refused while agents are running", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("subagent.started", { toolCallId: "a", agentName: "gp" }, { agentId: "a" }));
  assert.throws(() => reset(s, "board", T(9)), /still running/);
});

// -- durability semantics --------------------------------------------------
test("resume marks in-flight work interrupted instead of leaving timers running", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("subagent.started", { toolCallId: "a", agentName: "gp" }, { agentId: "a", at: T(5) }));
  reduce(s, ev("session.resume", { resumeTime: T(60), eventCount: 61 }, { at: T(60) }));

  const card = findCard(s, "github-12");
  assert.equal(card.status, "interrupted");
  assert.ok(card.agents.every((a) => a.endedAt), "no agent left ticking across a restart");
  assert.equal(card.agents.find((a) => a.key === "a").state, "interrupted");
  assert.equal(s.activeCardId, null);
});

test("a running attempt reports live spend but is not marked settled", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 5 * NANO_AIU_PER_CREDIT }));
  const card = findCard(s, "github-12");
  assert.equal(card.attempts[0].endedAt, null);
  
  assert.equal(creditsOf(cardSpend(card)), 5, "the checkpoint advanced the active card");

  const view = cardView(card, { endedCleanly: s.session.endedCleanly });
  assert.equal(view.spentCredits, 5);
  assert.equal(view.settled, false, "a running attempt is never presented as final");
});

test("a session that died without a final checkpoint is never presented as settled", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("session.usage_checkpoint", { totalNanoAiu: 5 * NANO_AIU_PER_CREDIT }));
  reduce(s, ev("session.task_complete", { success: true }));
  const card = findCard(s, "github-12");
  assert.equal(cardView(card, { endedCleanly: true }).settled, true);
  assert.equal(cardView(card, { endedCleanly: false }).settled, false, "crashed session => provisional");
});

// -- credit attribution: the shape Copilot actually gives us ---------------
test("with no authoritative total yet, credits are pending rather than invented", () => {
  const s = boardWithClaimedCard(40);
  reduce(s, ev("assistant.usage", { model: "m", inputTokens: 10_000, outputTokens: 500 }));
  const view = cardView(findCard(s, "github-12"), { weigh: weighAll, sessionNanoAiu: 0, totalWeight: 1 });
  assert.equal(view.spentBasis, "pending");
  assert.equal(view.spentCredits, 0, "no credits are guessed before the meter publishes");
  assert.equal(view.settled, false);
  assert.ok(view.tokenWeight > 0, "token usage is still tracked");
});

test("once the session total lands, it is allocated by weighted-token share", () => {
  const s = createState();
  upsertIssues(s, [
    { provider: "github", providerRef: 1, title: "heavy" },
    { provider: "github", providerRef: 2, title: "light" },
  ], T(0));

  claim(s, "github-1", T(1), { budgetCredits: 10 });
  reduce(s, ev("assistant.usage", { model: "m", outputTokens: 3000 }));   // weight 24000
  reduce(s, ev("session.task_complete", { success: true }));

  claim(s, "github-2", T(5), { budgetCredits: 10 });
  reduce(s, ev("assistant.usage", { model: "m", outputTokens: 1000 }));   // weight 8000
  reduce(s, ev("session.task_complete", { success: true }));

  // The single shutdown-time checkpoint, worth 100 credits.
  reduce(s, ev("session.shutdown", { shutdownType: "routine", totalNanoAiu: 100 * NANO_AIU_PER_CREDIT }));

  const totalWeight = s.cards.reduce((n, c) => n + cardWeight(c, weighAll), 0);
  const ctx = { weigh: weighAll, sessionNanoAiu: s.session.totalNanoAiu, totalWeight, endedCleanly: true };
  const heavy = cardView(findCard(s, "github-1"), ctx);
  const light = cardView(findCard(s, "github-2"), ctx);

  assert.equal(heavy.spentBasis, "allocated");
  assert.equal(Math.round(heavy.spentCredits), 75, "3:1 token weight => 75 of 100 credits");
  assert.equal(Math.round(light.spentCredits), 25);
  assert.equal(Math.round(heavy.spentCredits + light.spentCredits), 100, "allocation conserves the total");
  assert.equal(Math.round(heavy.overspendCredits), 65, "and drives the overspend badge");
});

test("per-agent credits are a share of the card, never a separate meter", () => {
  const s = boardWithClaimedCard(40);
  reduce(s, ev("subagent.started", { toolCallId: "a", agentName: "gp" }, { agentId: "a" }));
  reduce(s, ev("assistant.usage", { model: "m", outputTokens: 1000 }));                    // main
  reduce(s, ev("assistant.usage", { model: "m", outputTokens: 3000 }, { agentId: "a" }));  // sub
  reduce(s, ev("session.shutdown", { shutdownType: "routine", totalNanoAiu: 40 * NANO_AIU_PER_CREDIT }));

  const card = findCard(s, "github-12");
  const totalWeight = cardWeight(card, weighAll);
  const view = cardView(card, { weigh: weighAll, sessionNanoAiu: s.session.totalNanoAiu, totalWeight, endedCleanly: true });

  const main = view.byAgent.find((a) => a.kind === "main");
  const sub = view.byAgent.find((a) => a.kind === "sub");
  assert.equal(Math.round(main.share * 100), 25);
  assert.equal(Math.round(sub.share * 100), 75);
  assert.equal(Math.round(main.credits + sub.credits), 40, "agent shares sum to the card's credits");
});

// -- moving a card is a real state transition ------------------------------
test("moving out of In Progress stops the agents and settles the attempt", () => {
  const s = boardWithClaimedCard(15);
  reduce(s, ev("subagent.started", { toolCallId: "a", agentName: "gp" }, { agentId: "a" }));
  reduce(s, ev("subagent.completed", { toolCallId: "a", agentName: "gp" }, { agentId: "a" }));
  const card = findCard(s, "github-12");
  assert.ok(card.agents.some((a) => !a.endedAt), "the main agent is still running");

  move(s, "github-12", "done", T(30));
  assert.ok(card.agents.every((a) => a.endedAt), "no agent keeps ticking after the card is Done");
  assert.equal(card.agents.find((a) => a.kind === "main").state, "done");
  assert.ok(card.attempts[0].endedAt, "the attempt is settled");
  assert.equal(card.attempts[0].outcome, "done");
  assert.equal(s.activeCardId, null);
});

test("parking a blocked card back in Open clears the block state", () => {
  const s = boardWithClaimedCard();
  reduce(s, ev("permission.requested", { requestId: "r1", permissionRequest: { kind: "shell" } }));
  assert.equal(findCard(s, "github-12").status, "blocked");
  move(s, "github-12", "open", T(30));
  const card = findCard(s, "github-12");
  assert.equal(card.status, null);
  assert.equal(card.attempts[0].outcome, "parked");
});

// -- runaway-agent guards --------------------------------------------------
// A real session looped claim -> move -> claim 67 times before these existed.
test("a finished card cannot be claimed again; it must be restarted", () => {
  const s = boardWithClaimedCard();
  move(s, "github-12", "done", T(10));
  assert.throws(() => claim(s, "github-12", T(11)), /already done.*restart/is);
  assert.equal(findCard(s, "github-12").attempts.length, 1, "no attempt was appended");
});

test("a card already in progress cannot be claimed again", () => {
  const s = boardWithClaimedCard();
  // The live-agent guard is the stricter of the two and fires first.
  assert.throws(() => claim(s, "github-12", T(11)), /live agent/);
  // With the agents stopped, the lane guard is what refuses it.
  reduce(s, ev("abort", { reason: "test" }));
  assert.throws(() => claim(s, "github-12", T(12)), /already in-progress/);
});

test("attempts are capped so a stuck loop fails loudly", () => {
  const s = boardWithClaimedCard();
  for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
    move(s, "github-12", "open", T(20 + i));      // stops the agents
    restart(s, "github-12", T(40 + i));           // appends an attempt
  }
  const card = findCard(s, "github-12");
  assert.equal(card.attempts.length, MAX_ATTEMPTS);

  move(s, "github-12", "open", T(199));           // clear the live-agent guard
  assert.throws(() => restart(s, "github-12", T(200)), /limit|looping/i);
  assert.throws(() => claim(s, "github-12", T(201)), /already been run/);
  assert.equal(card.attempts.length, MAX_ATTEMPTS, "the cap actually holds");
});

test("unknown events are ignored", () => {
  const s = boardWithClaimedCard();
  assert.equal(reduce(s, ev("something.unknown", {})), null);
  assert.equal(reduce(s, null), null);
  assert.equal(reduce(s, { nope: true }), null);
});

test("the feed is capped and stays ordered", () => {
  const s = boardWithClaimedCard();
  for (let i = 0; i < 600; i++) reduce(s, ev("assistant.message", { content: `line ${i}` }));
  assert.equal(s.feed.length, 400);
  assert.ok(s.feed[0].id < s.feed[s.feed.length - 1].id);
  assert.match(s.feed[s.feed.length - 1].text, /line 599/);
});

test("move rejects an unknown lane", () => {
  const s = boardWithClaimedCard();
  assert.throws(() => move(s, "github-12", "nowhere", T(9)), /Unknown lane/);
});
