// board-core — the pure state machine behind the Agent Board.
//
// Deliberately imports nothing: no SDK, no fs, no clock of its own. Every
// event carries its own timestamp and every mutation goes through reduce(),
// so the whole board can be driven from a synthetic sequence in a unit test
// or replayed from a real events.jsonl without a Copilot process anywhere.
//
// The one rule that makes the geometry work: Copilot stamps `agentId` on
// every event that came from a sub-agent, and leaves it absent for the
// root agent ("Absent for events from the root/main agent and session-level
// events"). That single field is the square/circle discriminator, so it is
// read here and nowhere else.

export const LANES = ["open", "in-progress", "done"];

// 1e9 nanoAIU = 1 AIU = 1 AI Credit = $0.01. GitHub's own SDK docs hedge
// this divisor ("confirm this matches current billing before relying on
// it"), so it lives here as a named constant rather than inline arithmetic.
export const NANO_AIU_PER_CREDIT = 1e9;
export const USD_PER_CREDIT = 0.01;

export const creditsOf = (nanoAiu) => (nanoAiu || 0) / NANO_AIU_PER_CREDIT;

const MAX_FEED = 400;
const MAIN = "__main__";

// A runaway agent can loop claim -> move -> claim indefinitely. Attempts are
// capped so a stuck loop fails loudly with something the agent can read,
// instead of silently growing the board file and the journal forever.
export const MAX_ATTEMPTS = 20;

// Tools that report linesAdded/linesRemoved, confirmed across 77 local
// sessions. The file path lives in different argument keys per tool, and
// apply_patch carries no usable path at all.
const EDIT_TOOLS = new Set(["edit", "create", "apply_patch"]);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export function createState(overrides = {}) {
  return {
    version: 1,
    sessionId: null,
    cwd: null,
    cards: [],
    feed: [],
    feedSeq: 0,
    // Session-wide credit accounting. `totalNanoAiu` is the authoritative
    // figure from usage_checkpoint; it aggregates main agent, sub-agents and
    // background work like compaction, so it is never attributed to one agent.
    session: {
      totalNanoAiu: 0,
      totalPremiumRequests: 0,
      lastCheckpointAt: null,
      // Segments accumulate across resumes: a resumed session writes another
      // shutdown for its own segment and the values are additive.
      segments: [],
      endedCleanly: null,
      model: null,
      codeChanges: null,
    },
    // toolCallId -> { toolName, arguments, cardId, agentKey, startedAt }
    tools: {},
    // agentId -> cardId, so an event tagged with a sub-agent can find its card
    agentCard: {},
    activeCardId: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const ts = (e) => e?.timestamp || new Date(0).toISOString();
const ms = (t) => (t ? Date.parse(t) || 0 : 0);

export function findCard(state, cardId) {
  return state.cards.find((c) => c.id === cardId) || null;
}

function activeCard(state) {
  return findCard(state, state.activeCardId);
}

// Which card does this event belong to? A sub-agent event routes to whatever
// card its agent was dispatched from; everything else lands on the active card.
function cardForEvent(state, event) {
  const agentId = event.agentId;
  if (agentId && state.agentCard[agentId]) return findCard(state, state.agentCard[agentId]);
  return activeCard(state);
}

function currentAttempt(card) {
  return card.attempts.length ? card.attempts[card.attempts.length - 1] : null;
}

export function makeCard(input = {}) {
  return {
    id: input.id,
    provider: input.provider ?? null,
    providerRef: input.providerRef ?? null,
    url: input.url ?? null,
    title: input.title ?? "(untitled)",
    body: input.body ?? "",
    type: input.type ?? "task",
    labels: input.labels ?? [],
    lane: input.lane ?? "open",
    // null until a human assigns one in the board UI
    budgetCredits: input.budgetCredits ?? null,
    attempts: [],
    agents: [],
    blocks: [],
    changes: { linesAdded: 0, linesRemoved: 0, files: [] },
    // Extra state layered on top of the lane: blocked | interrupted |
    // incomplete | denied. Kept separate so lanes stay configurable.
    status: null,
    createdAt: input.createdAt ?? null,
    updatedAt: input.updatedAt ?? null,
  };
}

function agentKeyOf(event) {
  return event.agentId || MAIN;
}

function ensureAgent(card, key, at, info = {}) {
  let agent = card.agents.find((a) => a.key === key);
  if (!agent) {
    agent = {
      key,
      kind: key === MAIN ? "main" : "sub",
      agentId: key === MAIN ? null : key,
      name: info.name ?? (key === MAIN ? "main" : "sub-agent"),
      displayName: info.displayName ?? (key === MAIN ? "Main agent" : "Sub-agent"),
      model: info.model ?? null,
      startedAt: at,
      endedAt: null,
      durationMs: null,
      state: "running",
      toolCalls: 0,
      // Raw token usage, kept unpriced here so this module stays pure.
      // pricing.mjs turns it into an estimated credit figure.
      usage: [],
    };
    card.agents.push(agent);
  }
  if (info.name) agent.name = info.name;
  if (info.displayName) agent.displayName = info.displayName;
  if (info.model) agent.model = info.model;
  return agent;
}

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

const GLYPH = { main: "■", sub: "●", system: "·", block: "⚠", done: "✓" };

function say(state, patch, { at, actor = MAIN, actorName, kind = "msg", text, cardId = null }) {
  if (!text) return;
  const entry = {
    id: ++state.feedSeq,
    ts: at,
    actor,
    actorName: actorName || (actor === MAIN ? "main" : actor),
    kind,
    glyph: kind === "block" ? GLYPH.block : kind === "done" ? GLYPH.done
      : kind === "system" ? GLYPH.system : actor === MAIN ? GLYPH.main : GLYPH.sub,
    text: String(text).replace(/\s+/g, " ").trim().slice(0, 600),
    cardId,
  };
  state.feed.push(entry);
  while (state.feed.length > MAX_FEED) state.feed.shift();
  patch.feed.push(entry);
}

// ---------------------------------------------------------------------------
// Attempts, budgets, credits
// ---------------------------------------------------------------------------

export function startAttempt(state, card, at) {
  const attempt = {
    n: card.attempts.length + 1,
    startedAt: at,
    endedAt: null,
    outcome: null,
    // Snapshot of the session-wide meter, so this attempt's share is a delta.
    baselineNanoAiu: state.session.totalNanoAiu,
    // Advanced by checkpoints only while this card is active (see below).
    observedNanoAiu: state.session.totalNanoAiu,
    endNanoAiu: null,
    changes: { linesAdded: 0, linesRemoved: 0, files: [] },
  };
  card.attempts.push(attempt);
  return attempt;
}

function settleAttempt(state, card, at, outcome) {
  const attempt = currentAttempt(card);
  if (!attempt || attempt.endedAt) return attempt;
  attempt.endedAt = at;
  attempt.outcome = outcome;
  attempt.endNanoAiu = state.session.totalNanoAiu;
  return attempt;
}

// Session-wide delta for one attempt. Honest name: this is everything the
// session spent while the attempt was open, not just this card's agents.
//
// `observedNanoAiu` is advanced by usage checkpoints only while the card is
// the active one, so a running card's bar moves, while a card parked in
// In Progress stops accruing instead of quietly absorbing whatever the rest
// of the session went on to spend.
export function attemptSpend(attempt) {
  if (!attempt) return 0;
  const base = attempt.baselineNanoAiu || 0;
  const end = attempt.endNanoAiu ?? attempt.observedNanoAiu ?? base;
  return Math.max(0, end - base);
}

export function cardSpend(card) {
  return card.attempts.reduce((sum, a) => sum + attemptSpend(a), 0);
}

export function overspendCredits(card) {
  if (card.budgetCredits == null) return 0;
  return Math.max(0, creditsOf(cardSpend(card)) - card.budgetCredits);
}

function stopAgents(card, at, state) {
  for (const agent of card.agents) {
    if (agent.endedAt) continue;
    agent.endedAt = at;
    agent.durationMs = Math.max(0, ms(at) - ms(agent.startedAt));
    if (agent.state === "running") agent.state = state;
  }
}

function addChanges(target, linesAdded, linesRemoved, file) {
  target.linesAdded += linesAdded || 0;
  target.linesRemoved += linesRemoved || 0;
  if (file && !target.files.includes(file)) target.files.push(file);
}

// apply_patch has been observed with its `arguments` spread into an indexed
// character map ({"0":"*","1":" ",...}) instead of an object. Never index into
// arguments without checking the shape first.
function argPath(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  if (typeof args["0"] === "string" && !("path" in args)) return null; // char-map
  const p = args.path ?? args.file ?? args.filePath ?? args.file_path;
  return typeof p === "string" ? p : null;
}

// ---------------------------------------------------------------------------
// reduce
// ---------------------------------------------------------------------------

/**
 * Fold one session event into the board.
 * Mutates `state` and returns a patch { cards, feed, session } of what changed,
 * or null when the event was irrelevant. Cards in the patch are whole objects;
 * the client merges them by id.
 */
export function reduce(state, event) {
  if (!event || typeof event.type !== "string") return null;
  const patch = { cards: [], feed: [], session: null };
  const at = ts(event);
  const data = event.data || {};
  const touched = new Set();
  const touch = (card) => { if (card) { card.updatedAt = at; touched.add(card); } };

  switch (event.type) {
    // -- lifecycle ---------------------------------------------------------
    case "session.start": {
      state.sessionId = data.sessionId ?? state.sessionId;
      state.cwd = data.context?.cwd ?? state.cwd;
      say(state, patch, { at, kind: "system", text: `session started (${data.copilotVersion || "?"})` });
      break;
    }

    case "session.resume": {
      // A resumed session continues the same conversation but its accounting
      // arrives as a fresh segment. Anything still "running" belongs to a
      // process that is gone, so it is marked interrupted rather than left
      // ticking — a timer that survived a restart would be a lie.
      say(state, patch, { at, kind: "system", text: `— resumed — (${data.eventCount ?? 0} prior events)` });
      for (const card of state.cards) {
        if (card.lane !== "in-progress") continue;
        stopAgents(card, at, "interrupted");
        card.status = "interrupted";
        settleAttempt(state, card, at, "interrupted");
        touch(card);
      }
      state.activeCardId = null;
      break;
    }

    case "session.shutdown": {
      state.session.endedCleanly = data.shutdownType === "routine";
      state.session.codeChanges = data.codeChanges ?? null;
      state.session.totalPremiumRequests = data.totalPremiumRequests ?? state.session.totalPremiumRequests;
      // The documented schema has no top-level totalNanoAiu, but real payloads
      // sometimes carry one. Prefer it, else sum the per-model metrics.
      const summed = Object.values(data.modelMetrics || {})
        .reduce((n, m) => n + (m?.totalNanoAiu || 0), 0);
      const total = data.totalNanoAiu ?? (summed || null);
      if (total != null) {
        state.session.segments.push(total);
        state.session.totalNanoAiu = Math.max(state.session.totalNanoAiu, total);
      }
      for (const card of state.cards) {
        if (card.lane === "in-progress") {
          stopAgents(card, at, "interrupted");
          card.status = "interrupted";
          settleAttempt(state, card, at, "interrupted");
          touch(card);
        }
      }
      say(state, patch, { at, kind: "system", text: `session ended (${data.shutdownType || "?"})` });
      patch.session = { ...state.session };
      break;
    }

    // -- credits -----------------------------------------------------------
    case "session.usage_checkpoint": {
      if (typeof data.totalNanoAiu === "number") {
        // Monotonic within a session; guard anyway so a stale checkpoint can
        // never walk the meter backwards and make a delta negative.
        state.session.totalNanoAiu = Math.max(state.session.totalNanoAiu, data.totalNanoAiu);
      }
      if (typeof data.totalPremiumRequests === "number") {
        state.session.totalPremiumRequests = data.totalPremiumRequests;
      }
      state.session.lastCheckpointAt = at;
      // Only the active card is accruing right now. A card parked in
      // In Progress must not absorb spend it had nothing to do with.
      const live = activeCard(state);
      const open = live && currentAttempt(live);
      if (open && !open.endedAt) {
        open.observedNanoAiu = state.session.totalNanoAiu;
        touch(live);
      }
      patch.session = { ...state.session };
      break;
    }

    case "assistant.usage": {
      // Per-turn usage, tagged by agentId. Kept raw here; pricing.mjs turns it
      // into the "≈" per-agent estimate the UI shows.
      const card = cardForEvent(state, event);
      if (!card) break;
      const agent = ensureAgent(card, agentKeyOf(event), at, { model: data.model });
      agent.usage.push({
        at,
        model: data.model ?? null,
        inputTokens: data.inputTokens ?? 0,
        outputTokens: data.outputTokens ?? 0,
        cacheReadTokens: data.cacheReadTokens ?? 0,
        cacheWriteTokens: data.cacheWriteTokens ?? 0,
        reasoningTokens: data.reasoningTokens ?? 0,
      });
      touch(card);
      break;
    }

    // -- conversation ------------------------------------------------------
    case "user.message": {
      say(state, patch, { at, kind: "system", actorName: "human", text: data.content });
      break;
    }

    case "assistant.message": {
      const card = cardForEvent(state, event);
      const key = agentKeyOf(event);
      if (card) { ensureAgent(card, key, at, { model: data.model }); touch(card); }
      const agent = card?.agents.find((a) => a.key === key);
      say(state, patch, {
        at, actor: key, actorName: agent?.name, kind: "msg",
        text: data.content, cardId: card?.id ?? null,
      });
      break;
    }

    case "assistant.turn_start": {
      const card = activeCard(state);
      if (card) { ensureAgent(card, MAIN, at); touch(card); }
      break;
    }

    // -- tools -------------------------------------------------------------
    case "tool.execution_start": {
      const card = cardForEvent(state, event);
      const key = agentKeyOf(event);
      if (card) {
        const agent = ensureAgent(card, key, at);
        agent.toolCalls += 1;
        touch(card);
      }
      // The completion event carries no toolName, so the start must be
      // remembered and joined by toolCallId.
      state.tools[data.toolCallId] = {
        toolName: data.toolName,
        arguments: data.arguments,
        cardId: card?.id ?? null,
        agentKey: key,
        startedAt: at,
      };
      // report_intent is the agent narrating itself — the best feed source there is.
      if (data.toolName === "report_intent" && data.arguments?.intent) {
        const agent = card?.agents.find((a) => a.key === key);
        say(state, patch, {
          at, actor: key, actorName: agent?.name, kind: "intent",
          text: data.arguments.intent, cardId: card?.id ?? null,
        });
      }
      break;
    }

    case "tool.execution_complete": {
      const started = state.tools[data.toolCallId];
      if (!started) break;
      delete state.tools[data.toolCallId];
      const card = findCard(state, started.cardId);
      if (!card) break;
      const metrics = data.toolTelemetry?.metrics;
      if (EDIT_TOOLS.has(started.toolName) && metrics && "linesAdded" in metrics) {
        const file = argPath(started.arguments);
        addChanges(card.changes, metrics.linesAdded, metrics.linesRemoved, file);
        const attempt = currentAttempt(card);
        if (attempt && !attempt.endedAt) {
          addChanges(attempt.changes, metrics.linesAdded, metrics.linesRemoved, file);
        }
        touch(card);
      }
      if (data.success === false) {
        const agent = card.agents.find((a) => a.key === started.agentKey);
        say(state, patch, {
          at, actor: started.agentKey, actorName: agent?.name, kind: "error",
          text: `${started.toolName} failed: ${data.error?.message || data.result?.content || "unknown error"}`,
          cardId: card.id,
        });
        touch(card);
      }
      break;
    }

    // -- sub-agents --------------------------------------------------------
    case "subagent.started": {
      const card = activeCard(state);
      if (!card) break;
      const id = event.agentId || data.toolCallId;
      state.agentCard[id] = card.id;
      const agent = ensureAgent(card, id, at, {
        name: data.agentName,
        displayName: data.agentDisplayName,
        model: data.model,
      });
      agent.state = "running";
      say(state, patch, {
        at, actor: id, actorName: agent.name, kind: "system",
        text: `dispatched — ${data.agentDisplayName || data.agentName}`, cardId: card.id,
      });
      touch(card);
      break;
    }

    case "subagent.completed":
    case "subagent.failed": {
      const id = event.agentId || data.toolCallId;
      const card = findCard(state, state.agentCard[id]) || activeCard(state);
      if (!card) break;
      const agent = card.agents.find((a) => a.key === id);
      if (agent) {
        agent.endedAt = at;
        agent.durationMs = data.durationMs ?? Math.max(0, ms(at) - ms(agent.startedAt));
        agent.state = event.type === "subagent.failed" ? "failed" : "done";
        if (typeof data.totalTokens === "number") agent.totalTokens = data.totalTokens;
        if (typeof data.totalToolCalls === "number") agent.toolCalls = data.totalToolCalls;
      }
      say(state, patch, {
        at, actor: id, actorName: agent?.name || data.agentName, kind: "system",
        text: event.type === "subagent.failed" ? "failed" : "finished", cardId: card.id,
      });
      touch(card);
      break;
    }

    // -- blocked -----------------------------------------------------------
    case "permission.requested": {
      const card = cardForEvent(state, event);
      if (!card) break;
      const req = data.permissionRequest || {};
      const key = agentKeyOf(event);
      const agent = card.agents.find((a) => a.key === key);
      card.blocks.push({
        requestId: data.requestId,
        toolCallId: req.toolCallId ?? null,
        kind: req.kind ?? "unknown",
        intention: req.intention ?? "",
        command: req.fullCommandText ?? "",
        agentKey: key,
        agentName: agent?.name ?? null,
        raisedAt: at,
        resolvedAt: null,
        resolution: null,
        routedTo: null,
      });
      card.status = "blocked";
      if (agent) agent.state = "blocked";
      say(state, patch, {
        at, actor: key, actorName: agent?.name, kind: "block",
        text: `blocked (${req.kind || "?"}): ${req.intention || req.fullCommandText || "permission required"}`,
        cardId: card.id,
      });
      touch(card);
      break;
    }

    case "permission.completed": {
      const card = state.cards.find((c) => c.blocks.some((b) => b.requestId === data.requestId));
      if (!card) break;
      const block = card.blocks.find((b) => b.requestId === data.requestId);
      const kind = data.result?.kind ?? "unknown";
      block.resolvedAt = at;
      block.resolution = kind;
      const stillBlocked = card.blocks.some((b) => !b.resolvedAt);
      const agent = card.agents.find((a) => a.key === block.agentKey);
      if (kind === "approved") {
        if (agent && agent.state === "blocked") agent.state = "running";
        card.status = stillBlocked ? "blocked" : null;
      } else {
        // denied-by-rules / denied-interactively-by-user: a refusal, which is
        // a different state (and colour) from an abort.
        if (agent) agent.state = "denied";
        card.status = stillBlocked ? "blocked" : "denied";
      }
      say(state, patch, {
        at, actor: block.agentKey, actorName: agent?.name,
        kind: kind === "approved" ? "system" : "block",
        text: `permission ${kind}`, cardId: card.id,
      });
      touch(card);
      break;
    }

    // -- completion / cancellation ----------------------------------------
    case "session.task_complete": {
      const card = activeCard(state);
      if (!card) break;
      stopAgents(card, at, "done");
      settleAttempt(state, card, at, data.success === false ? "failed" : "done");
      card.lane = "done";
      card.status = data.success === false ? "failed" : null;
      state.activeCardId = null;
      say(state, patch, { at, kind: "done", text: data.summary || "task complete", cardId: card.id });
      touch(card);
      break;
    }

    case "abort": {
      const card = activeCard(state);
      if (!card) break;
      stopAgents(card, at, "aborted");
      settleAttempt(state, card, at, "aborted");
      card.status = "interrupted";
      state.activeCardId = null;
      say(state, patch, { at, kind: "system", text: `aborted (${data.reason || "unknown"})`, cardId: card.id });
      touch(card);
      break;
    }

    default:
      return null;
  }

  for (const card of touched) patch.cards.push(card);
  if (!patch.cards.length && !patch.feed.length && !patch.session) return null;
  return patch;
}

// ---------------------------------------------------------------------------
// Board commands — human/agent driven, not event driven
// ---------------------------------------------------------------------------

export function upsertIssues(state, issues, at) {
  const patch = { cards: [], feed: [], session: null };
  for (const issue of issues) {
    let card = state.cards.find(
      (c) => c.provider === issue.provider && String(c.providerRef) === String(issue.providerRef),
    );
    if (card) {
      // Never clobber local working state (lane, attempts, budget) with a sync.
      Object.assign(card, { title: issue.title, body: issue.body, labels: issue.labels, url: issue.url });
      card.updatedAt = at;
    } else {
      card = makeCard({ ...issue, id: `${issue.provider}-${issue.providerRef}`, createdAt: at, updatedAt: at });
      state.cards.push(card);
      say(state, patch, { at, kind: "system", text: `imported ${issue.provider}#${issue.providerRef} — ${issue.title}`, cardId: card.id });
    }
    patch.cards.push(card);
  }
  return patch;
}

export function claim(state, cardId, at, { budgetCredits } = {}) {
  const card = findCard(state, cardId);
  // Point the caller at the list rather than leaving it to guess again.
  if (!card) {
    const known = state.cards.map((c) => c.id).slice(0, 8).join(", ");
    throw new Error(`No card "${cardId}". ${known ? `Known cards: ${known}` : "The board is empty — run board_sync first."}`);
  }
  if (card.agents.some((a) => !a.endedAt)) throw new Error("Card already has a live agent; stop it first.");
  // Claim is for picking work up off the Open lane. Re-running finished work
  // goes through restart(), which counts attempts and is capped. Without this
  // an agent that loops claim -> move -> claim grows attempts[] without bound;
  // observed 67 times in a real session before this guard existed.
  if (card.lane !== "open") {
    throw new Error(
      `Card "${cardId}" is already ${card.lane}, so there is nothing to claim. ` +
      `Use board_restart_card to run it again, or leave it alone.`,
    );
  }
  if (card.attempts.length >= MAX_ATTEMPTS) {
    throw new Error(`Card "${cardId}" has already been run ${card.attempts.length} times. Stop and ask the human.`);
  }
  if (budgetCredits != null) card.budgetCredits = budgetCredits;
  card.lane = "in-progress";
  card.status = null;
  card.updatedAt = at;
  state.activeCardId = card.id;
  startAttempt(state, card, at);
  ensureAgent(card, MAIN, at);
  const patch = { cards: [card], feed: [], session: null };
  say(state, patch, { at, kind: "system", text: `claimed — ${card.title}`, cardId: card.id });
  return patch;
}

export function move(state, cardId, lane, at) {
  const card = findCard(state, cardId);
  if (!card) throw new Error(`No card "${cardId}"`);
  if (!LANES.includes(lane)) throw new Error(`Unknown lane "${lane}"`);
  const from = card.lane;
  card.lane = lane;
  card.updatedAt = at;
  // Leaving In Progress ends the work, however it was moved. Without this a
  // card dragged straight to Done keeps a "running" main agent and an
  // unsettled attempt, so its timer never stops and its spend never lands.
  if (from === "in-progress" && lane !== "in-progress") {
    stopAgents(card, at, lane === "done" ? "done" : "interrupted");
    settleAttempt(state, card, at, lane === "done" ? "done" : "parked");
    if (card.status === "blocked" || card.status === "denied") card.status = null;
  }
  if (lane !== "in-progress" && state.activeCardId === card.id) state.activeCardId = null;
  const patch = { cards: [card], feed: [], session: null };
  say(state, patch, { at, kind: "system", text: `${from} → ${lane}`, cardId: card.id });
  return patch;
}

// Restart appends an attempt; it never overwrites the last one. Credits spent
// on a failed attempt were really spent, so history has to survive.
export function restart(state, cardId, at, { mode = "retry", budgetCredits } = {}) {
  const card = findCard(state, cardId);
  if (!card) throw new Error(`No card "${cardId}"`);
  if (card.agents.some((a) => !a.endedAt)) {
    throw new Error("Card has a live agent. Stop it first, then restart.");
  }
  if (mode === "retry" && card.attempts.length >= MAX_ATTEMPTS) {
    throw new Error(
      `Card "${cardId}" has already been attempted ${card.attempts.length} times, which is the limit. ` +
      `Something is looping — stop and tell the human what is going wrong.`,
    );
  }
  if (mode === "reset") {
    card.attempts = [];
    card.agents = [];
    card.blocks = [];
    card.changes = { linesAdded: 0, linesRemoved: 0, files: [] };
    card.lane = "open";
    card.status = null;
    card.updatedAt = at;
    const p = { cards: [card], feed: [], session: null };
    say(state, p, { at, kind: "system", text: "card reset", cardId: card.id });
    return p;
  }
  if (mode === "open") {
    card.agents = [];
    card.blocks = [];
    card.lane = "open";
    card.status = null;
    card.updatedAt = at;
    const p = { cards: [card], feed: [], session: null };
    say(state, p, { at, kind: "system", text: "sent back to Open", cardId: card.id });
    return p;
  }
  if (budgetCredits != null) card.budgetCredits = budgetCredits;
  card.agents = [];
  card.blocks = [];
  card.lane = "in-progress";
  card.status = null;
  card.updatedAt = at;
  state.activeCardId = card.id;
  const attempt = startAttempt(state, card, at);
  ensureAgent(card, MAIN, at);
  const patch = { cards: [card], feed: [], session: null };
  say(state, patch, { at, kind: "system", text: `↻ restarting (attempt ${attempt.n})`, cardId: card.id });
  return patch;
}

export function setBudget(state, cardId, budgetCredits, at) {
  const card = findCard(state, cardId);
  if (!card) throw new Error(`No card "${cardId}"`);
  card.budgetCredits = budgetCredits;
  card.updatedAt = at;
  return { cards: [card], feed: [], session: null };
}

export function routeBlock(state, cardId, requestId, target, at) {
  const card = findCard(state, cardId);
  if (!card) throw new Error(`No card "${cardId}"`);
  const block = card.blocks.find((b) => b.requestId === requestId);
  if (!block) throw new Error(`No block "${requestId}"`);
  block.routedTo = target;
  card.updatedAt = at;
  const patch = { cards: [card], feed: [], session: null };
  say(state, patch, {
    at, kind: "block",
    text: target === "main" ? "block routed to main agent for a decision" : "block escalated to human",
    cardId: card.id,
  });
  return patch;
}

// scope: "done" archives finished cards; "board" archives everything.
// A hard reset (deleting journals) is deliberately not implementable here —
// it is UI-only, so no prompt can reach it.
export function reset(state, scope, at) {
  if (state.cards.some((c) => c.agents.some((a) => !a.endedAt))) {
    throw new Error("Agents are still running. Stop them before resetting.");
  }
  const keep = scope === "done" ? state.cards.filter((c) => c.lane !== "done") : [];
  const archived = state.cards.filter((c) => !keep.includes(c));
  state.cards = keep;
  if (scope !== "done") {
    state.feed = [];
    state.activeCardId = null;
    state.agentCard = {};
    state.tools = {};
  }
  const patch = { cards: [], feed: [], session: null, replaced: true };
  say(state, patch, { at, kind: "system", text: `reset (${scope}) — ${archived.length} card(s) archived` });
  return { patch, archived };
}

// ---------------------------------------------------------------------------
// View model — everything the client needs, derived rather than stored
// ---------------------------------------------------------------------------

/** Total weighted tokens across every agent on a card. `weigh` is injected so
 *  this module stays free of pricing policy. */
export function cardWeight(card, weigh) {
  if (!weigh) return 0;
  return card.agents.reduce((sum, a) => sum + weigh(a.usage), 0);
}

/**
 * Everything the client renders, derived rather than stored.
 *
 * Credit accounting has two possible sources, and the view says which one it
 * used rather than blending them:
 *
 *   "measured"  — the authoritative session meter moved across this attempt.
 *   "allocated" — the session total is known, but only in aggregate, so this
 *                 card's share is its weighted-token share of it. In practice
 *                 this is the normal case, because usage_checkpoint fires once
 *                 at shutdown rather than continuously.
 *   "pending"   — no authoritative total has arrived yet. Tokens are known,
 *                 credits are not, and the UI must not invent them.
 */
export function cardView(card, { weigh, sessionNanoAiu = 0, totalWeight = 0, endedCleanly = null } = {}) {
  const attempt = currentAttempt(card);
  const weight = cardWeight(card, weigh);
  const share = totalWeight > 0 ? weight / totalWeight : 0;

  const measured = cardSpend(card);
  const allocated = sessionNanoAiu > 0 ? share * sessionNanoAiu : 0;
  const spendNano = measured > 0 ? measured : allocated;
  const basis = measured > 0 ? "measured" : sessionNanoAiu > 0 ? "allocated" : "pending";

  const spentCredits = creditsOf(spendNano);
  const overspend = card.budgetCredits == null ? 0 : Math.max(0, spentCredits - card.budgetCredits);

  return {
    ...card,
    live: card.agents.some((a) => !a.endedAt),
    attemptCount: card.attempts.length,
    attemptN: attempt?.n ?? 0,
    spentCredits,
    spentBasis: basis,
    overspendCredits: overspend,
    tokenShare: share,
    tokenWeight: weight,
    // False while an attempt is open, and when the session died without a
    // final checkpoint — in both cases the figure is provisional.
    settled: Boolean(attempt?.endedAt) && endedCleanly !== false && basis !== "pending",
    byAgent: card.agents.map((a) => {
      const w = weigh ? weigh(a.usage) : 0;
      const s = totalWeight > 0 ? w / totalWeight : 0;
      return {
        key: a.key, kind: a.kind, name: a.name,
        share: weight > 0 ? w / weight : 0,
        credits: sessionNanoAiu > 0 ? creditsOf(s * sessionNanoAiu) : null,
        records: a.usage?.length ?? 0,
      };
    }),
    openBlocks: card.blocks.filter((b) => !b.resolvedAt),
  };
}
