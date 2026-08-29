// Agent Board — a GitHub Copilot canvas extension.
//
// What this file does: joins the running session, folds its events into the
// pure reducer in board-core.mjs, and serves the board over a loopback HTTP
// server with SSE so the canvas panel (and any local browser) sees it live.
//
// The server, token and shutdown patterns are taken from the shipping
// `chat-cards` extension rather than invented: one page server per open panel,
// started by open() and stopped by onClose(), nothing ref'ing the event loop,
// and the host's stdio pipe as the single source of truth for "still alive".
//
// Install user-scoped. Project-scoped canvases under .github/extensions are
// declared but not routable by open_canvas (copilot-cli#4056).

import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { readFileSync, existsSync, watch } from "node:fs";
import { fileURLToPath } from "node:url";
import { joinSession, createCanvas } from "@github/copilot-sdk/extension";

import * as board from "./board-core.mjs";
import { cardView, cardWeight, createState, reduce, creditsOf } from "./board-core.mjs";
import { createPersister, loadPersistedBoards, takePersistedBoard, archiveSync, readArchive, ownedFileName } from "./store.mjs";
import { createJournal, writeDigest } from "./journal.mjs";
import { weighAll, attribute, calibration, setRates, hasRates } from "./pricing.mjs";
import { forConfig, classify } from "./providers/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = path.join(__dirname, "assets");
const CONFIG_DIR = path.join(__dirname, "config");

const MAX_BODY_BYTES = 512 * 1024;
const MAX_PROMPT_CHARS = 16_000;

// Bind outside the OS dynamic range, and clear of chat-cards' 21750-21789.
const PORT_RANGE_START = 21800;
const PORT_RANGE_SIZE = 40;

let session = null;

// instanceId -> board state + token + journal
const instances = new Map();
const sseClients = new Map();
const canvasServers = new Map();

// ---------------------------------------------------------------------------
// Config — reloaded at runtime, never requiring a restart
// ---------------------------------------------------------------------------

const CONFIG_FILES = ["board", "issue-types", "theme", "notifications"];
let config = {};
let configError = null;

function loadConfig() {
  const next = {};
  const problems = [];
  for (const name of CONFIG_FILES) {
    const file = path.join(CONFIG_DIR, `${name}.json`);
    try {
      next[name] = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      problems.push(`${name}.json: ${error.message}`);
    }
  }
  if (problems.length && Object.keys(config).length) {
    // Keep the last good config; a typo mid-session must not blank the board.
    configError = problems.join("; ");
    return false;
  }
  config = { ...config, ...next };
  configError = problems.length ? problems.join("; ") : null;
  return true;
}
loadConfig();

// An optional absolute rate card (nanoAIU per 1M tokens, per model). Absent by
// default: without it the board reports credits by share of the authoritative
// session total rather than inventing prices.
try {
  const file = path.join(CONFIG_DIR, "pricing.json");
  if (existsSync(file)) setRates(JSON.parse(readFileSync(file, "utf8")));
} catch { /* an unreadable rate card just means share-based attribution */ }

async function clientConfig() {
  const providerCfg = config.board?.provider ?? {};
  let provider = { id: providerCfg.id, repo: providerCfg.repo || null, available: false, reason: "not probed" };
  try { provider = await forConfig(providerCfg).describe(); } catch (error) { provider.reason = error.message; }
  return {
    title: config.board?.title ?? "Agent Board",
    lanes: config.board?.lanes ?? [],
    blockedLane: Boolean(config.board?.blockedLane),
    issueTypes: config["issue-types"] ?? {},
    theme: config.theme ?? {},
    credits: config.board?.credits ?? {},
    provider,
    error: configError,
  };
}

// Debounced so an editor writing a file in two syscalls reloads once.
let configTimer = null;
try {
  watch(CONFIG_DIR, () => {
    clearTimeout(configTimer);
    configTimer = setTimeout(async () => {
      loadConfig();
      const payload = await clientConfig();
      for (const instanceId of instances.keys()) broadcast(instanceId, "config", payload);
    }, 150);
    configTimer.unref?.();
  }).unref?.();
} catch {
  // Config hot-reload is a convenience; losing the watcher must not be fatal.
}

// ---------------------------------------------------------------------------
// Instances
// ---------------------------------------------------------------------------

const persistedPool = loadPersistedBoards();

function getInstance(instanceId, sessionId) {
  let instance = instances.get(instanceId);
  if (instance) {
    if (sessionId && !instance.state.sessionId) instance.state.sessionId = sessionId;
    return instance;
  }

  const restored = takePersistedBoard(persistedPool, instanceId, sessionId, new Set(instances.keys()));
  const state = createState();
  if (restored) {
    Object.assign(state, {
      sessionId: restored.sessionId ?? sessionId ?? null,
      cards: restored.cards ?? [],
      feed: restored.feed ?? [],
      feedSeq: restored.feedSeq ?? 0,
      session: restored.session ?? state.session,
      agentCard: restored.agentCard ?? {},
      // Deliberately NOT restoring activeCardId: the process that owned that
      // work is gone. reconcile() marks it interrupted instead.
      activeCardId: null,
    });
    reconcile(state);
  } else if (sessionId) {
    state.sessionId = sessionId;
  }

  instance = {
    token: crypto.randomBytes(16).toString("hex"),
    state,
    journal: createJournal(state.sessionId || instanceId),
    lastArchive: null,
    // cardId -> the credit figure last written to the journal, so the settle
    // pass can tell a genuinely new number from a repeat.
    settled: new Map(),
  };
  instances.set(instanceId, instance);
  if (restored) persister.schedule();
  return instance;
}

/**
 * A board recalled from disk was left by a process that no longer exists.
 * Anything still "running" is interrupted, never left ticking — a timer that
 * survived a restart would be a lie.
 */
function reconcile(state) {
  for (const card of state.cards) {
    const live = (card.agents || []).filter((a) => !a.endedAt);
    if (!live.length && card.lane !== "in-progress") continue;
    for (const agent of live) {
      agent.endedAt = agent.endedAt || new Date().toISOString();
      agent.state = "interrupted";
    }
    if (card.lane === "in-progress") card.status = "interrupted";
    const attempt = card.attempts?.[card.attempts.length - 1];
    if (attempt && !attempt.endedAt) {
      attempt.endedAt = new Date().toISOString();
      attempt.outcome = "interrupted";
      attempt.endNanoAiu = attempt.observedNanoAiu ?? attempt.baselineNanoAiu;
    }
  }
}

const persister = createPersister(function* () {
  for (const [instanceId, instance] of instances) {
    yield [instanceId, { ...instance.state, updatedAt: new Date().toISOString() }];
  }
});

// ---------------------------------------------------------------------------
// Wire format
// ---------------------------------------------------------------------------

function viewContext(state) {
  return {
    weigh: weighAll,
    sessionNanoAiu: state.session.totalNanoAiu,
    // Denominator for share-based attribution: every agent on every card.
    totalWeight: state.cards.reduce((n, c) => n + cardWeight(c, weighAll), 0),
    endedCleanly: state.session.endedCleanly,
  };
}

function viewOf(state, card, ctx) {
  return cardView(card, ctx || viewContext(state));
}

async function snapshot(instance) {
  const { state } = instance;
  const ctx = viewContext(state);
  return {
    cards: state.cards.map((c) => viewOf(state, c, ctx)),
    feed: state.feed,
    session: { ...state.session, hasRates: hasRates() },
    config: await clientConfig(),
  };
}

function broadcast(instanceId, event, data) {
  const clients = sseClients.get(instanceId);
  if (!clients?.size) return;
  const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(message); } catch { clients.delete(res); }
  }
}

function push(instanceId, instance, patch) {
  if (!patch) return;
  const { state } = instance;
  const ctx = viewContext(state);
  broadcast(instanceId, "patch", {
    cards: (patch.cards || []).map((c) => viewOf(state, c, ctx)),
    feed: patch.feed || [],
    session: patch.session ?? null,
    replaced: Boolean(patch.replaced),
    removed: patch.removed || [],
  });
  persister.schedule();
}

function pushAll(patch) {
  for (const [instanceId, instance] of instances) push(instanceId, instance, patch);
}

// ---------------------------------------------------------------------------
// Talking back to the agent
// ---------------------------------------------------------------------------

function template(name, vars) {
  const raw = config.notifications?.promptTemplates?.[name] ?? "";
  return raw.replace(/\{\{(\w+)\}\}/g, (_, key) => String(vars[key] ?? "")).trim();
}

async function sendPrompt(prompt, { immediate = false } = {}) {
  if (!session || !prompt) return false;
  try {
    // "immediate" steers the current turn; the default enqueues for the next.
    await Promise.resolve(session.send({ prompt: prompt.slice(0, MAX_PROMPT_CHARS), ...(immediate ? { mode: "immediate" } : {}) }));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Board operations shared by the HTTP API and the agent-callable actions
// ---------------------------------------------------------------------------

const now = () => new Date().toISOString();

const ops = {
  async sync(instance) {
    const providerCfg = { ...(config.board?.provider ?? {}) };
    const provider = forConfig(providerCfg);
    if (!providerCfg.repo) {
      const detected = await provider.detectRepo(instance.state.cwd || process.cwd());
      if (detected) providerCfg.repo = detected;
    }
    const issues = await forConfig(providerCfg).list();
    const typed = issues.map((i) => ({ ...i, type: classify(i, config["issue-types"] ?? {}) }));
    const patch = board.upsertIssues(instance.state, typed, now());
    return {
      patch,
      count: typed.length,
      cards: patch.cards.map((c) => ({ id: c.id, title: c.title, lane: c.lane, type: c.type })),
    };
  },

  claim(instance, { cardId, budgetCredits, notes }) {
    const card = board.findCard(instance.state, cardId);
    if (!card) throw new Error(`No card "${cardId}"`);
    const budget = budgetCredits ?? card.budgetCredits ?? config.board?.credits?.defaultBudget ?? null;
    const patch = board.claim(instance.state, cardId, now(), { budgetCredits: budget });
    instance.journal.lane(card, "open", "in-progress", "human");
    sendPrompt(template("claim", {
      card: card.title,
      ref: card.providerRef ? ` (${card.provider}#${card.providerRef})` : "",
      body: (card.body || "").slice(0, 4000),
      budget: budget ?? "unset",
      notes: notes ? `\n\nExtra instructions: ${notes}` : "",
    }));
    return { patch };
  },

  move(instance, { cardId, lane }) {
    const card = board.findCard(instance.state, cardId);
    const from = card?.lane;
    const patch = board.move(instance.state, cardId, lane, now());
    if (card) {
      instance.journal.lane(card, from, lane, "human");
      if (lane === "done") instance.journal.done(viewOf(instance.state, card));
    }
    return { patch };
  },

  restart(instance, { cardId, mode = "retry", budgetCredits }) {
    const card = board.findCard(instance.state, cardId);
    if (!card) throw new Error(`No card "${cardId}"`);
    const patch = board.restart(instance.state, cardId, now(), { mode, budgetCredits });
    instance.journal.restart(card, card.attempts.length, mode);
    if (mode === "retry") {
      sendPrompt(template("claim", {
        card: card.title,
        ref: card.providerRef ? ` (${card.provider}#${card.providerRef})` : "",
        body: (card.body || "").slice(0, 4000),
        budget: card.budgetCredits ?? "unset",
        notes: "\n\nThis is a retry — a previous attempt did not finish.",
      }));
    }
    return { patch };
  },

  budget(instance, { cardId, budgetCredits }) {
    const patch = board.setBudget(instance.state, cardId, budgetCredits, now());
    const card = board.findCard(instance.state, cardId);
    if (card) instance.journal.budget(card);
    return { patch };
  },

  async stop(instance, { cardId }) {
    // session.abort() is genuinely available to a joined extension: joinSession
    // returns the same CopilotSession class as createSession.
    let aborted = false;
    try { await session?.abort(); aborted = true; } catch {}
    const card = board.findCard(instance.state, cardId);
    const patch = reduce(instance.state, {
      type: "abort", timestamp: now(),
      data: { reason: aborted ? "stopped from the board" : "stop requested (abort unavailable)" },
    });
    if (card) instance.journal.append({ card: card.id, event: "stop", aborted });
    return { patch, aborted };
  },

  routeBlock(instance, { cardId, requestId, target }) {
    const card = board.findCard(instance.state, cardId);
    if (!card) throw new Error(`No card "${cardId}"`);
    const blockEntry = card.blocks.find((b) => b.requestId === requestId);
    if (!blockEntry) throw new Error(`No block "${requestId}"`);
    const patch = board.routeBlock(instance.state, cardId, requestId, target, now());
    instance.journal.block(card, { ...blockEntry, routedTo: target }, "routed");

    const vars = {
      agent: blockEntry.agentName || "a sub-agent",
      kind: blockEntry.kind,
      card: card.title,
      intention: blockEntry.intention || "(no stated intention)",
      command: blockEntry.command || "(none)",
    };
    // The main agent needs to hear about a block now, not next turn.
    sendPrompt(template(target === "main" ? "routeBlockToMain" : "escalateToHuman", vars), { immediate: target === "main" });
    return { patch };
  },

  note(instance, { text, cardId }) {
    const patch = { cards: [], feed: [], session: null };
    const card = cardId ? board.findCard(instance.state, cardId) : null;
    const entry = {
      id: ++instance.state.feedSeq,
      ts: now(), actor: "__main__", actorName: "main", kind: "msg", glyph: "■",
      text: String(text).slice(0, 600), cardId: card?.id ?? null,
    };
    instance.state.feed.push(entry);
    while (instance.state.feed.length > 400) instance.state.feed.shift();
    patch.feed.push(entry);
    return { patch };
  },

  reset(instance, { scope }) {
    if (scope === "hard") {
      // Never reachable from an agent action; see the action handler below.
      throw new Error("Hard reset is UI-only and cannot be performed here.");
    }
    const archivePath = archiveSync(instance.state.sessionId || "board", instance.state, now());
    const { patch, archived } = board.reset(instance.state, scope, now());
    instance.lastArchive = archivePath;
    instance.journal.reset(scope, archived.length, archivePath);
    writeDigest(instance.state.sessionId || "board", config.board?.title);
    return { patch, archived: archived.length, archivePath };
  },

  undoReset(instance) {
    const restored = readArchive(instance.lastArchive);
    if (!restored) throw new Error("Nothing to undo.");
    Object.assign(instance.state, {
      cards: restored.cards ?? [],
      feed: restored.feed ?? [],
      feedSeq: restored.feedSeq ?? 0,
      activeCardId: null,
      agentCard: restored.agentCard ?? {},
    });
    reconcile(instance.state);
    instance.lastArchive = null;
    return { patch: { cards: instance.state.cards, feed: [], session: null, replaced: true } };
  },

  async createIssue(instance, { title, body, labels }) {
    const providerCfg = { ...(config.board?.provider ?? {}) };
    if (!providerCfg.repo) {
      const detected = await forConfig(providerCfg).detectRepo(instance.state.cwd || process.cwd());
      if (detected) providerCfg.repo = detected;
    }
    const wanted = labels?.length ? labels : [providerCfg.label].filter(Boolean);
    const created = await forConfig(providerCfg).create({ title, body, labels: wanted });
    const patch = board.upsertIssues(instance.state, [{
      provider: providerCfg.id, providerRef: created.providerRef, title,
      body: body || "", labels: wanted, url: created.url,
      type: classify({ labels: wanted }, config["issue-types"] ?? {}),
    }], now());
    return { patch, created };
  },
};

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

// Every action name is deliberately free of a "canvas." prefix; that namespace
// is reserved for host lifecycle verbs.
const ACTIONS = [
  {
    name: "board_sync",
    description: "Pull issues carrying the configured label (default IA-Ready) from GitHub or GitLab into the Open lane.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (instance) => ops.sync(instance),
  },
  {
    name: "board_status",
    description: "Read the board: lanes, cards, which agents are running, open blocks, credit budgets and spend. Use before deciding what to work on.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async (instance) => ({
      result: {
        cards: instance.state.cards.map((c) => {
          const v = viewOf(instance.state, c);
          return {
            id: v.id, title: v.title, lane: v.lane, status: v.status,
            budgetCredits: v.budgetCredits, spentCredits: round(v.spentCredits),
            overspendCredits: round(v.overspendCredits), settled: v.settled,
            attempts: v.attemptCount,
            agents: v.agents.map((a) => ({ shape: a.kind === "main" ? "square" : "circle", name: a.name, state: a.state })),
            openBlocks: v.openBlocks.map((b) => ({ requestId: b.requestId, kind: b.kind, intention: b.intention })),
          };
        }),
        sessionCredits: round(instance.state.session.totalNanoAiu / 1e9),
      },
    }),
  },
  {
    name: "board_claim",
    description: "Claim a card: move it to In Progress, start its timer and take a credit baseline.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string", description: "Card id, e.g. github-12" },
        budgetCredits: { type: "number", description: "Optional budget in AI credits" },
      },
      required: ["cardId"],
    },
    run: (instance, input) => ops.claim(instance, input),
  },
  {
    name: "board_move",
    description: "Move a card between lanes (open, in-progress, done).",
    inputSchema: {
      type: "object",
      properties: { cardId: { type: "string" }, lane: { type: "string", enum: board.LANES } },
      required: ["cardId", "lane"],
    },
    run: (instance, input) => ops.move(instance, input),
  },
  {
    name: "board_note",
    description: "Post a line into the board's feed so the human can follow what you are doing.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" }, cardId: { type: "string" } },
      required: ["text"],
    },
    run: (instance, input) => ops.note(instance, input),
  },
  {
    name: "board_resolve_block",
    description: "Record your decision about a blocked operation and route it to the human if you cannot proceed.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string" },
        requestId: { type: "string" },
        target: { type: "string", enum: ["main", "human"] },
      },
      required: ["cardId", "requestId", "target"],
    },
    run: (instance, input) => ops.routeBlock(instance, input),
  },
  {
    name: "board_restart_card",
    description: "Start a fresh attempt on a card. Appends an attempt; never erases the previous one.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string" },
        mode: { type: "string", enum: ["retry", "open"], description: "retry runs it again; open parks it back in Open" },
        budgetCredits: { type: "number" },
      },
      required: ["cardId"],
    },
    run: (instance, input) => ops.restart(instance, input),
  },
  {
    name: "board_reset",
    description: "Archive cards and start clean. scope 'done' archives finished cards; 'board' archives everything. The journal is always kept.",
    inputSchema: {
      type: "object",
      properties: { scope: { type: "string", enum: ["done", "board"] } },
      required: ["scope"],
    },
    run: (instance, input) => {
      // Belt and braces: the schema excludes "hard", and so does this.
      if (input?.scope !== "done" && input?.scope !== "board") {
        throw new Error('scope must be "done" or "board". A hard reset is UI-only and cannot be triggered by an agent.');
      }
      return ops.reset(instance, input);
    },
  },
];

const round = (n) => Math.round((n || 0) * 100) / 100;

// One instance is "current" for agent-invoked actions: the canvas the agent
// most recently opened, else the only one, else a lazily created default.
let currentInstanceId = null;

function agentInstance() {
  if (currentInstanceId && instances.has(currentInstanceId)) return [currentInstanceId, instances.get(currentInstanceId)];
  if (instances.size === 1) return [...instances.entries()][0];
  const id = currentInstanceId || "agent-board-default";
  return [id, getInstance(id, session?.sessionId)];
}

async function invoke(action, instanceId, instance, input) {
  const out = await action.run(instance, input ?? {});
  if (out?.patch) push(instanceId, instance, out.patch);
  const { patch, ...rest } = out || {};
  return { ok: true, ...rest };
}

const canvas = createCanvas({
  id: "agent-board",
  displayName: "Agent Board",
  description:
    "A live Open/In-Progress/Done board for this session's work. The main agent is drawn as a square and each " +
    "sub-agent as a circle, both labelled with the agent name and a running timer; an IRC-style feed underneath " +
    "shows the conversation between them. Cards carry an AI-credit budget and show actual spend against it. " +
    "Blocked operations are surfaced and can be routed back to you for a decision. Use board_status to read it, " +
    "board_note to narrate progress, and board_move when work changes state.",
  inputSchema: {
    type: "object",
    properties: { title: { type: "string", description: "Optional panel title" } },
  },
  actions: ACTIONS.map((action) => ({
    name: action.name,
    description: action.description,
    inputSchema: action.inputSchema,
    handler: async (ctx) => {
      try {
        currentInstanceId = ctx.instanceId;
        const instance = getInstance(ctx.instanceId, ctx.sessionId);
        return await invoke(action, ctx.instanceId, instance, ctx.input);
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  })),

  open: async (ctx) => {
    currentInstanceId = ctx.instanceId;
    const instance = getInstance(ctx.instanceId, ctx.sessionId);
    // The session's working directory is the repo checkout. session.workspacePath
    // is NOT — it points at ~/.copilot/session-state/<id>, which is not a git
    // repo, and using it for repo detection is a documented way to break this.
    instance.state.cwd = ctx.session?.workingDirectory || instance.state.cwd || process.cwd();

    if (ctx.host?.capabilities?.canvases === false) {
      return { title: "Agent Board", status: "This host cannot render canvases — use board_status instead." };
    }

    const { port } = await startCanvasServer(ctx.instanceId);
    const counts = instance.state.cards.reduce((acc, c) => {
      acc[c.lane] = (acc[c.lane] || 0) + 1;
      return acc;
    }, {});
    return {
      url: `http://127.0.0.1:${port}/?instance=${encodeURIComponent(ctx.instanceId)}&token=${instance.token}`,
      title: ctx.input?.title || config.board?.title || "Agent Board",
      status: instance.state.cards.length
        ? `${counts.open || 0} open · ${counts["in-progress"] || 0} running · ${counts.done || 0} done`
        : "Empty — run board_sync",
    };
  },

  onClose: (ctx) => {
    // Closing the panel must not discard the board: it can be reopened and the
    // cards are expected to still be there. Only the live SSE connections and
    // this panel's page server go.
    const clients = sseClients.get(ctx.instanceId);
    if (clients) {
      for (const res of clients) { try { res.end(); } catch {} }
      sseClients.delete(ctx.instanceId);
    }
    stopCanvasServer(ctx.instanceId);
    if (instances.has(ctx.instanceId)) persister.flushNow();
  },
});

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };

function json(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    req.on("data", (chunk) => {
      received += chunk.length;
      if (received > MAX_BODY_BYTES) { req.destroy(); reject(new Error("Request body too large.")); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (!body.trim()) return resolve({});
      try { resolve(JSON.parse(body)); } catch { reject(new Error("Request body must be valid JSON.")); }
    });
    req.on("error", reject);
  });
}

const POST_ROUTES = {
  "/api/sync": (i, b) => ops.sync(i, b),
  "/api/claim": (i, b) => ops.claim(i, b),
  "/api/move": (i, b) => ops.move(i, b),
  "/api/restart": (i, b) => ops.restart(i, b),
  "/api/budget": (i, b) => ops.budget(i, b),
  "/api/stop": (i, b) => ops.stop(i, b),
  "/api/route-block": (i, b) => ops.routeBlock(i, b),
  "/api/note": (i, b) => ops.note(i, b),
  "/api/reset": (i, b) => ops.reset(i, b),
  "/api/undo-reset": (i, b) => ops.undoReset(i, b),
  "/api/create-issue": (i, b) => ops.createIssue(i, b),
};

// A panel's server answers for exactly one canvas instance: the id is bound
// when the server is created rather than taken from the request. Ports are
// recycled as panels close and reopen, so a page orphaned by an earlier panel
// could otherwise reach a later panel's server with a token still in memory.
async function handle(req, res, servedInstanceId) {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host ?? "127.0.0.1"}`); }
  catch { res.writeHead(400); return res.end("Bad request"); }

  const instanceId = url.searchParams.get("instance");
  const token = url.searchParams.get("token");
  const instance = instances.get(instanceId);
  if (instanceId !== servedInstanceId || !instance || !token || instance.token !== token) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  try {
    if (req.method === "GET" && (url.pathname === "/" || MIME[path.extname(url.pathname)])) {
      const name = url.pathname === "/" ? "canvas.html" : path.basename(url.pathname);
      const file = path.join(ASSET_DIR, name);
      if (!existsSync(file)) { res.writeHead(404); return res.end("Not found"); }
      res.writeHead(200, { "Content-Type": MIME[path.extname(name)] || "application/octet-stream", "Referrer-Policy": "no-referrer" });
      return res.end(readFileSync(file));
    }

    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      if (!sseClients.has(instanceId)) sseClients.set(instanceId, new Set());
      sseClients.get(instanceId).add(res);
      req.on("close", () => sseClients.get(instanceId)?.delete(res));
      res.write(`event: init\ndata: ${JSON.stringify(await snapshot(instance))}\n\n`);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      return json(res, 200, await snapshot(instance));
    }

    if (req.method === "POST" && POST_ROUTES[url.pathname]) {
      const body = await readJsonBody(req);
      const out = await POST_ROUTES[url.pathname](instance, body);
      if (out?.patch) push(instanceId, instance, out.patch);
      const { patch, ...rest } = out || {};
      return json(res, 200, { ok: true, ...rest });
    }

    res.writeHead(404);
    res.end("Not found");
  } catch (error) {
    json(res, 400, { error: error instanceof Error ? error.message : "Bad request" });
  }
}

function tryListen(server, target) {
  return new Promise((resolve, reject) => {
    const onError = (e) => { server.off("listening", onListening); reject(e); };
    const onListening = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(target, "127.0.0.1");
  });
}

async function startCanvasServer(instanceId) {
  const existing = canvasServers.get(instanceId);
  if (existing) return existing;

  const server = http.createServer((req, res) => handle(req, res, instanceId));
  const sockets = new Set();
  // Unref'd on arrival so an open keep-alive or SSE socket can never be the
  // thing keeping this process alive.
  server.on("connection", (socket) => {
    socket.unref();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const entry = { server, sockets, port: 0 };
  const offset = crypto.randomInt(PORT_RANGE_SIZE);
  for (let i = 0; i < PORT_RANGE_SIZE && entry.port === 0; i++) {
    const candidate = PORT_RANGE_START + ((offset + i) % PORT_RANGE_SIZE);
    try { await tryListen(server, candidate); entry.port = candidate; } catch { /* next slot */ }
  }
  if (entry.port === 0) {
    await tryListen(server, 0);
    entry.port = server.address().port;
  }
  server.unref();
  canvasServers.set(instanceId, entry);
  return entry;
}

function stopCanvasServer(instanceId) {
  const entry = canvasServers.get(instanceId);
  if (!entry) return;
  canvasServers.delete(instanceId);
  try { entry.server.close(); } catch {}
  for (const socket of entry.sockets) { try { socket.destroy(); } catch {} }
}

// ---------------------------------------------------------------------------
// Session event bridge
// ---------------------------------------------------------------------------

const BRIDGED = [
  "session.start", "session.resume",
  "user.message", "assistant.message", "assistant.turn_start", "assistant.usage",
  "tool.execution_start", "tool.execution_complete",
  "subagent.started", "subagent.completed", "subagent.failed",
  "permission.requested", "permission.completed",
  "session.usage_checkpoint", "session.task_complete",
  "abort", "session.shutdown",
];

// usage_checkpoint fires ONCE, at shutdown, and session.shutdown carries the
// same authoritative total. Both land microseconds before the host tears this
// process down, so a debounced write loses them — verified in a real run where
// the board persisted totalNanoAiu=0 against an actual spend of 1.97 credits.
const TERMINAL = new Set(["session.usage_checkpoint", "session.shutdown", "session.task_complete"]);

function bridge(event) {
  for (const [instanceId, instance] of instances) {
    const patch = reduce(instance.state, event);
    if (!patch) continue;
    journalise(instance, event);
    push(instanceId, instance, patch);
  }
  if (TERMINAL.has(event.type)) {
    for (const instance of instances.values()) settleCredits(instance);
    try { persister.flushNow(); } catch {}
  }
}

/**
 * Credits only become knowable when the authoritative total arrives, which in
 * practice is at shutdown — after the work itself finished. A card journaled
 * as done at 15:07:43 was therefore recorded with 0 credits while the real
 * figure landed at 15:07:50. This re-journals finished cards once the number
 * exists, so the record ends up with the settled spend rather than a zero.
 */
function settleCredits(instance) {
  const ctx = viewContext(instance.state);
  if (!ctx.sessionNanoAiu) return;
  let changed = false;
  for (const card of instance.state.cards) {
    if (!card.attempts.length) continue;
    const view = viewOf(instance.state, card, ctx);
    if (view.spentBasis === "pending") continue;
    const previous = instance.settled.get(card.id);
    if (previous != null && Math.abs(previous - view.spentCredits) < 1e-6) continue;
    instance.settled.set(card.id, view.spentCredits);
    instance.journal.done(view);
    changed = true;
    if (view.overspendCredits > 0) {
      notify("onOverspend", instance, `${card.title}: +${round(view.overspendCredits)} credits over budget`);
    }
  }
  if (changed) writeDigest(instance.state.sessionId || "board", config.board?.title);
}

function journalise(instance, event) {
  const j = instance.journal;
  const data = event.data || {};
  switch (event.type) {
    case "subagent.started": {
      const card = instance.state.cards.find((c) => c.agents.some((a) => a.key === (event.agentId || data.toolCallId)));
      const agent = card?.agents.find((a) => a.key === (event.agentId || data.toolCallId));
      if (card && agent) j.agent(card, agent, "start");
      break;
    }
    case "subagent.completed":
    case "subagent.failed": {
      const key = event.agentId || data.toolCallId;
      const card = instance.state.cards.find((c) => c.agents.some((a) => a.key === key));
      const agent = card?.agents.find((a) => a.key === key);
      if (card && agent) j.agent(card, agent, event.type === "subagent.failed" ? "failed" : "end");
      break;
    }
    case "permission.requested": {
      const card = instance.state.cards.find((c) => c.blocks.some((b) => b.requestId === data.requestId));
      const blockEntry = card?.blocks.find((b) => b.requestId === data.requestId);
      if (card && blockEntry) {
        j.block(card, blockEntry, "raised");
        notify("onBlocked", instance, `Blocked: ${blockEntry.intention || blockEntry.kind}`);
      }
      break;
    }
    case "permission.completed": {
      const card = instance.state.cards.find((c) => c.blocks.some((b) => b.requestId === data.requestId));
      const blockEntry = card?.blocks.find((b) => b.requestId === data.requestId);
      if (card && blockEntry) j.block(card, blockEntry, "resolved");
      break;
    }
    case "session.task_complete": {
      const card = instance.state.cards.find((c) => c.lane === "done" && c.attempts.length);
      if (card) {
        const view = viewOf(instance.state, card);
        // Credits usually only become knowable at shutdown, so a card finished
        // mid-session is journaled again then, with the settled figure.
        j.done(view);
        if (view.overspendCredits > 0) {
          notify("onOverspend", instance, `${card.title}: +${round(view.overspendCredits)} credits over budget`);
        }
        writeDigest(instance.state.sessionId || "board", config.board?.title);
      }
      break;
    }
    case "session.resume":
      j.session("resume", { eventCount: data.eventCount ?? null });
      break;
    case "session.shutdown":
      j.session("shutdown", { type: data.shutdownType ?? null });
      writeDigest(instance.state.sessionId || "board", config.board?.title);
      break;
  }
}

function notify(rule, instance, text) {
  const sinks = config.notifications?.[rule]?.sinks ?? [];
  if (sinks.includes("prompt")) sendPrompt(text);
  // "feed" and "toast" are already satisfied: the reducer wrote the feed line
  // and the client raises a toast off the same patch.
}

// ---------------------------------------------------------------------------
// Lifecycle — this process must never outlive the host
// ---------------------------------------------------------------------------

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    for (const instance of instances.values()) {
      writeDigest(instance.state.sessionId || "board", config.board?.title);
    }
    persister.release();
  } catch {}
  for (const clients of sseClients.values()) {
    for (const res of clients) { try { res.end(); } catch {} }
  }
  sseClients.clear();
  for (const instanceId of [...canvasServers.keys()]) stopCanvasServer(instanceId);
  // Deliberately kept referenced: exit is guaranteed even if a handle the SDK
  // or a dependency owns refuses to close.
  setTimeout(() => process.exit(0), 150);
}

process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("disconnect", shutdown);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) {
  try { process.on(signal, shutdown); } catch {}
}
process.on("exit", () => { try { persister.release(); } catch {} });

// Nothing refs the event loop until the join wires up stdio, so hold it open
// across the join and then hand that job to the stdio pipe.
const bootKeepalive = setInterval(() => {}, 60_000);
session = await joinSession({
  canvases: [canvas],
  // Dual registration: the same operations as plain session tools, so the
  // agent can drive the board even when no canvas panel is open.
  tools: ACTIONS.map((action) => ({
    name: action.name,
    description: action.description,
    parameters: action.inputSchema,
    handler: async (input) => {
      try {
        const [instanceId, instance] = agentInstance();
        return await invoke(action, instanceId, instance, input);
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  })),
});
clearInterval(bootKeepalive);

for (const type of BRIDGED) {
  try { session.on(type, bridge); } catch { /* an SDK build without this event still works */ }
}
try { session.on("session.shutdown", shutdown); } catch {}
