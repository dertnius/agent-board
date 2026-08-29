// Agent Board client. Vanilla, no framework, no build step.
//
// Two rules keep it honest:
//   1. Timers tick locally from a server-supplied startedAt. One interval for
//      the whole board, never a network round trip per second.
//   2. Every credit figure states which meter it came from. The session total
//      is authoritative; per-agent numbers are estimates and are prefixed "≈".

const qs = new URLSearchParams(location.search);
const API = (path) => `${path}?instance=${encodeURIComponent(qs.get("instance") || "")}&token=${encodeURIComponent(qs.get("token") || "")}`;

const $ = (id) => document.getElementById(id);

const state = {
  cards: new Map(),
  feed: [],
  session: { totalNanoAiu: 0, endedCleanly: null },
  config: { lanes: [], theme: {}, issueTypes: {}, provider: null },
  filters: new Set(),          // actor keys to hide
  follow: true,
  connected: false,
};

const NANO_PER_CREDIT = 1e9;
const credits = (nano) => (nano || 0) / NANO_PER_CREDIT;
const fmt = (n, d = 2) => Number(n).toFixed(d);

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtDuration(msTotal) {
  const s = Math.max(0, Math.floor(msTotal / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

function elapsed(fromISO, toISO) {
  const from = Date.parse(fromISO || "");
  if (!from) return "—";
  return fmtDuration((toISO ? Date.parse(toISO) : Date.now()) - from);
}

// A finished sub-agent reports its own durationMs; trust that over the
// timestamp delta, which can differ when events are batched or replayed.
function agentTime(agent) {
  if (agent.durationMs != null) return fmtDuration(agent.durationMs);
  return elapsed(agent.startedAt, agent.endedAt);
}

// ---------------------------------------------------------------- rendering

function laneList() {
  const lanes = state.config.lanes?.length
    ? state.config.lanes
    : [{ id: "open", title: "Open" }, { id: "in-progress", title: "In Progress" }, { id: "done", title: "Done" }];
  if (state.config.blockedLane) {
    const i = lanes.findIndex((l) => l.id === "in-progress");
    if (!lanes.some((l) => l.id === "blocked")) {
      lanes.splice(i + 1, 0, { id: "blocked", title: "Blocked", virtual: true });
    }
  }
  return lanes;
}

function cardsIn(lane) {
  const all = [...state.cards.values()];
  const list = lane.virtual
    ? all.filter((c) => c.status === "blocked")
    : all.filter((c) => c.lane === lane.id && !(state.config.blockedLane && c.status === "blocked"));
  // Blocked first, then live work, then most recently touched.
  return list.sort((a, b) => {
    const rank = (c) => (c.status === "blocked" ? 0 : c.live ? 1 : 2);
    return rank(a) - rank(b) || String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });
}

function agentToken(agent) {
  const running = !agent.endedAt;
  const state_ = agent.state || (running ? "running" : "done");
  const time = agentTime(agent);
  const shape = agent.kind === "main" ? "square" : "circle";
  return `<span class="tok tok--${agent.kind}" data-state="${esc(state_)}"
      ${running ? `data-live="1" data-start="${esc(agent.startedAt)}"` : ""}
      title="${esc(agent.displayName || agent.name)} — ${esc(state_)}, ${agent.toolCalls || 0} tool calls"
      aria-label="${shape}: ${esc(agent.kind === "main" ? "main agent" : "sub-agent")} ${esc(agent.name)}, ${esc(state_)}, running ${time}">
    <span class="glyph" aria-hidden="true"></span>
    <span class="name">${esc(agent.name)}</span>
    <span class="time">${time}</span>
  </span>`;
}

// How a card's credit figure was arrived at. Copilot only publishes an
// authoritative total once, at shutdown, so "pending" is the normal state
// while work is running — and the UI says so instead of showing a made-up
// number that would later jump.
const BASIS = {
  measured: {
    prefix: "",
    title: "Measured: the authoritative session meter moved across this attempt.",
  },
  allocated: {
    prefix: "≈",
    title: "This card's share of the authoritative session total, apportioned by weighted token usage. "
         + "Copilot publishes no per-agent credit figure, so this is an attribution, not a billed amount.",
  },
  pending: {
    prefix: "",
    title: "Copilot publishes its credit total once, at session shutdown. Token usage is being tracked; "
         + "the credit figure lands when that checkpoint arrives.",
  },
};

function weightBar(card) {
  const basis = BASIS[card.spentBasis] || BASIS.pending;
  const pendingCredits = card.spentBasis === "pending";
  const spent = card.spentCredits || 0;
  const over = card.overspendCredits || 0;
  const sharePct = (card.tokenShare || 0) * 100;

  const value = pendingCredits
    ? `<span title="${esc(basis.title)}">tokens ${sharePct.toFixed(0)}% of session</span>`
    : `<span title="${esc(basis.title)}">${basis.prefix}${fmt(spent)}${card.budgetCredits != null ? ` / ${card.budgetCredits}` : ""} cr</span>`;

  if (card.budgetCredits == null) {
    return `<div class="weight"><div class="legend">
      <span class="est">no budget set</span>${value}
    </div></div>`;
  }

  // Nothing to fill until credits are actually knowable.
  const pct = pendingCredits ? 0 : Math.min(100, (spent / card.budgetCredits) * 100);
  return `<div class="weight ${over > 0 ? "over" : ""}">
    <div class="bar"><div class="fill" style="width:${pct.toFixed(1)}%"></div></div>
    <div class="legend">
      ${value}${card.attemptCount > 1 ? ` <span class="est">· ${card.attemptCount} attempts</span>` : ""}
      ${over > 0 ? `<span class="over-badge" title="Cumulative across every attempt">+${fmt(over)} Credits</span>`
        : !card.settled && !pendingCredits ? `<span class="est" title="Provisional until the session settles.">provisional</span>` : ""}
    </div>
  </div>`;
}

function blockNote(card) {
  const open = card.openBlocks || [];
  if (!open.length) return "";
  const b = open[0];
  return `<div class="block-note">
    <div><strong>Blocked</strong> (${esc(b.kind)})${b.agentName ? ` · ${esc(b.agentName)}` : ""} — ${esc(b.intention || "permission required")}</div>
    ${b.command ? `<code>${esc(b.command.slice(0, 180))}</code>` : ""}
    ${b.routedTo ? `<div>routed to ${esc(b.routedTo)}</div>` : ""}
    <div class="actions">
      <button data-act="route-main"  data-card="${esc(card.id)}" data-req="${esc(b.requestId)}">Send to main agent</button>
      <button data-act="route-human" data-card="${esc(card.id)}" data-req="${esc(b.requestId)}">Escalate to human</button>
    </div>
  </div>`;
}

function cardActions(card) {
  const live = card.live;
  const b = [];
  if (card.lane === "open") b.push(`<button class="primary" data-act="claim" data-card="${esc(card.id)}">Run</button>`);
  if (live) b.push(`<button data-act="stop" data-card="${esc(card.id)}">Stop turn</button>`);
  if (!live && card.attempts?.length) b.push(`<button data-act="retry" data-card="${esc(card.id)}">Retry</button>`);
  if (!live && card.lane !== "open") b.push(`<button data-act="open" data-card="${esc(card.id)}">To Open</button>`);
  if (!live) b.push(`<button data-act="budget" data-card="${esc(card.id)}">Budget</button>`);
  if (card.url) b.push(`<a href="${esc(card.url)}" target="_blank" rel="noreferrer"><button>Issue</button></a>`);
  return `<div class="actions">${b.join("")}</div>`;
}

function renderCard(card) {
  const ch = card.changes || { linesAdded: 0, linesRemoved: 0, files: [] };
  const typeCfg = state.config.issueTypes?.[card.type];
  return `<article class="card" data-status="${esc(card.status || "")}" data-id="${esc(card.id)}">
    <div class="top">
      <div class="title">${typeCfg?.glyph ? `${esc(typeCfg.glyph)} ` : ""}${esc(card.title)}</div>
      ${card.providerRef ? `<div class="ref">#${esc(card.providerRef)}</div>` : ""}
    </div>
    ${card.labels?.length ? `<div class="row">${card.labels.map((l) =>
      `<span class="tag ${/^ia-ready$/i.test(l) ? "ready" : ""}">${esc(l)}</span>`).join("")}</div>` : ""}
    ${card.agents?.length ? `<div class="row">${card.agents.map(agentToken).join("")}</div>` : ""}
    ${blockNote(card)}
    ${weightBar(card)}
    ${(ch.linesAdded || ch.linesRemoved) ? `<div class="changes">
      <span class="add">+${ch.linesAdded}</span> <span class="del">-${ch.linesRemoved}</span>
      ${ch.files.length ? ` · ${ch.files.length} file${ch.files.length > 1 ? "s" : ""}` : ""}
      <span title="apply_patch does not report file paths, so the file count can trail the line counts.">ⓘ</span>
    </div>` : ""}
    ${card.status === "interrupted" && state.session.endedCleanly === false
      ? `<div class="changes" title="The session ended without a final usage checkpoint, so the credit figure is the last known value, not a settled total.">ended without final checkpoint</div>` : ""}
    ${cardActions(card)}
  </article>`;
}

function renderLanes() {
  const lanes = laneList();
  const root = $("lanes");
  root.style.setProperty("--lane-count", lanes.length);
  root.innerHTML = lanes.map((lane) => {
    const cards = cardsIn(lane);
    return `<section class="lane" aria-label="${esc(lane.title)}">
      <h2>${esc(lane.title)} <span class="count">${cards.length}</span></h2>
      <div class="cards">
        ${cards.length ? cards.map(renderCard).join("") : `<div class="empty">nothing here</div>`}
      </div>
    </section>`;
  }).join("");

  $("lane-summary").textContent = lanes.map((l) => `${l.title.toLowerCase()} ${cardsIn(l).length}`).join(" · ");
  tickTimers();
}

function renderFeed(onlyNew) {
  const box = $("feed-lines");
  const lines = onlyNew || state.feed;
  const html = lines
    .filter((l) => !state.filters.has(l.actor))
    .map((l) => `<div class="line" data-kind="${esc(l.kind)}">
      <span class="t">${esc((l.ts || "").slice(11, 19))}</span>
      <span class="g">${esc(l.glyph)}</span>
      <span class="a">${esc(l.actorName)}</span>
      <span class="m">${esc(l.text)}</span>
    </div>`).join("");
  if (onlyNew) box.insertAdjacentHTML("beforeend", html); else box.innerHTML = html;
  while (box.childElementCount > 400) box.firstElementChild.remove();
  if (state.follow) box.scrollTop = box.scrollHeight;
  renderFilters();
}

function renderFilters() {
  const actors = new Map();
  for (const l of state.feed) if (!actors.has(l.actor)) actors.set(l.actor, l.actorName);
  $("feed-filters").innerHTML = [...actors].map(([key, name]) =>
    `<button class="chip" data-actor="${esc(key)}" aria-pressed="${!state.filters.has(key)}">${esc(name)}</button>`).join("");
}

function renderMeter() {
  const c = credits(state.session.totalNanoAiu);
  $("credit-value").textContent = fmt(c);
  $("credit-meter").classList.toggle("warn", state.session.endedCleanly === false);
}

function banner(text, kind = "warn") {
  $("banner-slot").innerHTML = text ? `<div class="banner">${esc(text)}</div>` : "";
}

function toast(text, cls = "") {
  const el = document.createElement("div");
  el.className = `toast ${cls}`;
  el.textContent = text;
  $("toasts").append(el);
  setTimeout(() => el.remove(), 7000);
}

// Single interval for every live timer on the board.
function tickTimers() {
  for (const el of document.querySelectorAll(".tok[data-live]")) {
    const t = el.querySelector(".time");
    if (t) t.textContent = elapsed(el.dataset.start, null);
  }
}
setInterval(tickTimers, 1000);

// -------------------------------------------------------------------- data

function applyPatch(patch) {
  if (patch.replaced) state.cards.clear();
  for (const card of patch.cards || []) state.cards.set(card.id, card);
  for (const id of patch.removed || []) state.cards.delete(id);
  if (patch.session) { state.session = patch.session; renderMeter(); }
  if (patch.config) { applyConfig(patch.config); }
  if (patch.feed?.length) {
    state.feed.push(...patch.feed);
    while (state.feed.length > 400) state.feed.shift();
    renderFeed(patch.feed);
    for (const line of patch.feed) {
      if (line.kind === "block") toast(line.text, "blocked");
    }
  }
  if (patch.cards?.length || patch.removed?.length || patch.replaced || patch.config) renderLanes();
  for (const card of patch.cards || []) {
    if ((card.overspendCredits || 0) > 0 && !card.live) {
      toast(`${card.title}: +${fmt(card.overspendCredits)} credits over budget`, "over");
    }
  }
}

function applyConfig(config) {
  state.config = { ...state.config, ...config };
  const theme = config.theme || {};
  const root = document.documentElement;
  for (const [key, value] of Object.entries(theme.colors || {})) {
    root.style.setProperty(`--${key}`, value);
  }
  if (theme.shapes?.main) root.style.setProperty("--shape-main", theme.shapes.main);
  if (theme.shapes?.sub) root.style.setProperty("--shape-sub", theme.shapes.sub);
  if (theme.feedHeight) root.style.setProperty("--feed-h", theme.feedHeight);
  if (theme.mode === "dark" || theme.mode === "light") root.dataset.theme = theme.mode;
  $("new-target").textContent = `Creating on: ${config.provider?.repo || "—"} (${config.provider?.id || "no provider"})`;
  if (config.provider && config.provider.available === false) {
    banner(`Issue provider unavailable: ${config.provider.reason || config.provider.id}`);
  } else if (config.error) {
    banner(config.error);
  } else {
    banner("");
  }
}

async function post(path, body) {
  const res = await fetch(API(path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function connect() {
  const src = new EventSource(API("/events"));
  src.addEventListener("init", (e) => {
    const data = JSON.parse(e.data);
    state.cards = new Map((data.cards || []).map((c) => [c.id, c]));
    state.feed = data.feed || [];
    state.session = data.session || state.session;
    if (data.config) applyConfig(data.config);
    state.connected = true;
    renderLanes(); renderFeed(); renderMeter();
  });
  src.addEventListener("patch", (e) => applyPatch(JSON.parse(e.data)));
  src.addEventListener("config", (e) => { applyConfig(JSON.parse(e.data)); renderLanes(); });
  src.onerror = () => {
    if (state.connected) banner("Lost the connection to the extension. Retrying…");
    state.connected = false;
  };
  src.onopen = () => { if (!state.connected) banner(""); state.connected = true; };
}

// ---------------------------------------------------------------- controls

document.addEventListener("click", async (e) => {
  const chip = e.target.closest(".chip[data-actor]");
  if (chip) {
    const key = chip.dataset.actor;
    if (state.filters.has(key)) state.filters.delete(key); else state.filters.add(key);
    renderFeed();
    return;
  }

  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const { act, card: cardId, req } = btn.dataset;
  const card = state.cards.get(cardId);
  try {
    switch (act) {
      case "claim":
      case "budget":
      case "retry": {
        const budget = await askBudget(card, act);
        if (budget === null) return;
        if (act === "budget") await post("/api/budget", { cardId, budgetCredits: budget.credits });
        else if (act === "claim") await post("/api/claim", { cardId, ...budget });
        else await post("/api/restart", { cardId, mode: "retry", ...budget });
        break;
      }
      case "open":  await post("/api/restart", { cardId, mode: "open" }); break;
      case "stop":  await post("/api/stop", { cardId }); break;
      case "route-main":  await post("/api/route-block", { cardId, requestId: req, target: "main" }); break;
      case "route-human": await post("/api/route-block", { cardId, requestId: req, target: "human" }); break;
    }
  } catch (error) {
    toast(error.message, "over");
  }
});

function askBudget(card, act) {
  return new Promise((resolve) => {
    const dlg = $("dlg-assign");
    $("assign-title").textContent = act === "budget" ? "Set budget" : act === "retry" ? "Retry task" : "Assign task";
    $("assign-ok").textContent = act === "budget" ? "Save" : "Run";
    $("assign-budget").value = card?.budgetCredits ?? 40;
    $("assign-notes").value = "";
    $("assign-notes").closest("label").style.display = act === "budget" ? "none" : "";
    dlg.returnValue = "";
    dlg.showModal();
    dlg.addEventListener("close", () => {
      if (dlg.returnValue !== "ok") return resolve(null);
      resolve({
        credits: Number($("assign-budget").value) || null,
        budgetCredits: Number($("assign-budget").value) || null,
        notes: $("assign-notes").value.trim() || undefined,
      });
    }, { once: true });
  });
}

$("btn-sync").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try { const r = await post("/api/sync"); toast(`Synced ${r.count} issue(s)`); }
  catch (error) { toast(error.message, "over"); }
  finally { e.target.disabled = false; }
});

$("btn-new").addEventListener("click", () => {
  const dlg = $("dlg-new");
  dlg.returnValue = "";
  dlg.showModal();
  dlg.addEventListener("close", async () => {
    if (dlg.returnValue !== "ok") return;
    try {
      await post("/api/create-issue", {
        title: $("new-title").value.trim(),
        body: $("new-body").value,
        labels: $("new-labels").value.split(",").map((s) => s.trim()).filter(Boolean),
      });
      $("new-title").value = ""; $("new-body").value = "";
      toast("Issue created");
    } catch (error) { toast(error.message, "over"); }
  }, { once: true });
});

function confirmReset(scope) {
  const dlg = $("dlg-reset");
  $("reset-title").textContent = scope === "done" ? "Clear Done" : "Reset board";
  $("reset-body").textContent = scope === "done"
    ? "Archives every card in Done. Open and In Progress are untouched."
    : "Archives every card and clears the feed. The journal is kept, and Undo restores the board while it stays open.";
  dlg.returnValue = "";
  dlg.showModal();
  dlg.addEventListener("close", async () => {
    if (dlg.returnValue !== "ok") return;
    try {
      const r = await post("/api/reset", { scope });
      toast(`${r.archived} card(s) archived`, "");
      const el = document.createElement("button");
      el.textContent = "Undo reset";
      el.className = "chip";
      el.onclick = async () => { await post("/api/undo-reset", {}); el.remove(); };
      $("toasts").lastElementChild?.append(" ", el);
    } catch (error) { toast(error.message, "over"); }
  }, { once: true });
}

$("btn-clear-done").addEventListener("click", () => confirmReset("done"));
$("btn-reset").addEventListener("click", () => confirmReset("board"));

$("btn-follow").addEventListener("click", (e) => {
  state.follow = !state.follow;
  e.target.setAttribute("aria-pressed", String(state.follow));
  if (state.follow) $("feed-lines").scrollTop = $("feed-lines").scrollHeight;
});

// Scrolling up pauses follow; returning to the bottom resumes it.
$("feed-lines").addEventListener("scroll", () => {
  const box = $("feed-lines");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  if (state.follow !== atBottom) {
    state.follow = atBottom;
    $("btn-follow").setAttribute("aria-pressed", String(atBottom));
  }
});

renderLanes();
connect();
