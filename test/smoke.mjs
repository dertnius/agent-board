// End-to-end smoke test of the real extension.mjs against a stubbed SDK.
//
// This exercises the parts unit tests cannot reach: the canvas contract, token
// auth, the SSE stream, the POST routes, and the agent-callable actions. No
// Copilot process is involved.
//
//   node --import ./test/stub/register.mjs test/smoke.mjs

import assert from "node:assert/strict";
import { captured } from "./stub/sdk-fake.mjs";

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(["ok", name]); }
  catch (error) { results.push(["FAIL", `${name} — ${error.message}`]); }
};

// Loading the module runs joinSession and registers the canvas.
await import("../extension.mjs");
const { canvas, session } = captured;

check("canvas registered with the expected identity", () => {
  assert.equal(canvas.id, "agent-board");
  assert.equal(canvas.displayName, "Agent Board");
  assert.equal(typeof canvas.open, "function");
  assert.equal(typeof canvas.onClose, "function");
});

check("no action name squats the reserved canvas.* namespace", () => {
  for (const action of canvas.actions) {
    assert.ok(!action.name.startsWith("canvas."), `${action.name} uses the reserved prefix`);
    assert.equal(typeof action.handler, "function");
  }
});

check("the same operations are registered as session tools (dual registration)", () => {
  const actionNames = canvas.actions.map((a) => a.name).sort();
  const toolNames = (captured.config.tools || []).map((t) => t.name).sort();
  assert.deepEqual(toolNames, actionNames);
});

// -- open() ----------------------------------------------------------------
const ctx = {
  instanceId: "smoke-instance",
  sessionId: "smoke-session",
  extensionId: "agent-board",
  canvasId: "agent-board",
  session: { workingDirectory: process.cwd() },
  host: { capabilities: { canvases: true } },
  input: { title: "Smoke Board" },
};

const opened = await canvas.open(ctx);
check("open() returns a loopback url in the reserved port range", () => {
  const url = new URL(opened.url);
  assert.equal(url.hostname, "127.0.0.1");
  const port = Number(url.port);
  assert.ok(port >= 21800 && port < 21840, `port ${port} outside 21800-21839`);
  assert.equal(url.searchParams.get("instance"), "smoke-instance");
  assert.ok(url.searchParams.get("token"));
});

const degraded = await canvas.open({ ...ctx, instanceId: "no-canvas-host", host: { capabilities: { canvases: false } } });
check("host without canvas support returns guidance, not a url", () => {
  assert.equal(degraded.url, undefined);
  assert.match(degraded.status, /board_status/);
});

const base = new URL(opened.url);
const api = (p) => `${base.origin}${p}${base.search}`;

// -- auth ------------------------------------------------------------------
const pageRes = await fetch(api("/"));
const badToken = await fetch(`${base.origin}/?instance=smoke-instance&token=wrong`);
const badInstance = await fetch(`${base.origin}/?instance=other&token=${base.searchParams.get("token")}`);

check("the page is served to a valid token", () => assert.equal(pageRes.status, 200));
check("a wrong token is refused", () => assert.equal(badToken.status, 403));
check("a token for another instance is refused", () => assert.equal(badInstance.status, 403));

const html = await pageRes.text();
check("the served page is the board", () => {
  assert.match(html, /<title>Agent Board<\/title>/);
  assert.match(html, /board\.js/);
});

for (const asset of ["/board.css", "/board.js"]) {
  const res = await fetch(api(asset));
  check(`asset ${asset} is served`, () => assert.equal(res.status, 200));
}

// -- SSE -------------------------------------------------------------------
const sse = await fetch(api("/events"));
check("SSE stream opens with the right content type", () => {
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get("content-type"), /text\/event-stream/);
});

const reader = sse.body.getReader();
const decoder = new TextDecoder();
let buffered = "";

async function nextEvent(timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const idx = buffered.indexOf("\n\n");
    if (idx !== -1) {
      const raw = buffered.slice(0, idx);
      buffered = buffered.slice(idx + 2);
      const type = (raw.match(/^event: (.+)$/m) || [])[1];
      const data = (raw.match(/^data: (.+)$/m) || [])[1];
      return { type, data: JSON.parse(data) };
    }
    const { value, done } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
  }
  throw new Error("timed out waiting for an SSE event");
}

const init = await nextEvent();
check("init carries cards, feed, session and config", () => {
  assert.equal(init.type, "init");
  assert.ok(Array.isArray(init.data.cards));
  assert.ok(Array.isArray(init.data.feed));
  assert.ok(init.data.session);
  assert.ok(init.data.config);
  assert.equal(init.data.config.title, "Agent Board");
});

// -- drive the board through its agent-callable actions --------------------
const action = (name) => canvas.actions.find((a) => a.name === name);

const noted = await action("board_note").handler({ ...ctx, input: { text: "smoke test speaking" } });
check("board_note succeeds", () => assert.equal(noted.ok, true));
const notePatch = await nextEvent();
check("board_note reaches the browser over SSE", () => {
  assert.equal(notePatch.type, "patch");
  assert.match(notePatch.data.feed.at(-1).text, /smoke test speaking/);
});

const status0 = await action("board_status").handler({ ...ctx, input: {} });
check("board_status returns a structured board", () => {
  assert.ok(Array.isArray(status0.result.cards));
  assert.equal(typeof status0.result.sessionCredits, "number");
});

// The rest goes through the HTTP API, which is what the browser actually does.
const claimNoCard = await fetch(api("/api/claim"), {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ cardId: "nope" }),
});
check("claiming a card that does not exist is a clean 400, not a crash", () => assert.equal(claimNoCard.status, 400));
const claimErr = await claimNoCard.json();
check("the error body names the missing card", () => assert.match(claimErr.error, /No card/));

const resetHard = await fetch(api("/api/reset"), {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ scope: "hard" }),
});
const resetHardBody = await resetHard.json();
check("a hard reset is refused over the API", () => {
  assert.equal(resetHard.status, 400);
  assert.match(resetHardBody.error, /UI-only/);
});

const agentHard = await action("board_reset").handler({ ...ctx, input: { scope: "hard" } });
check("a hard reset is refused to the agent too", () => {
  assert.match(agentHard.error, /UI-only|scope must be/);
});

// -- credits settle at shutdown, not before --------------------------------
const t = () => new Date().toISOString();
// Copilot publishes its authoritative total once, at session end, which is
// after the work finished. Cards must pick up the real figure then.
const { readJournal, journalFile } = await import("../journal.mjs");
const { existsSync: fileExists } = await import("node:fs");

await fetch(api("/api/sync"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  .catch(() => {});

// Seed a finished card through the public API surface.
const seeded = await action("board_status").handler({ ...ctx, input: {} });
const seededId = seeded.result.cards[0]?.id;

if (seededId) {
  await fetch(api("/api/claim"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: seededId, budgetCredits: 1 }),
  });
  session.emit({ type: "assistant.usage", timestamp: t(), data: { model: "m", outputTokens: 2000 } });
  await fetch(api("/api/move"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: seededId, lane: "done" }),
  });

  const before = readJournal("smoke-session").filter((e) => e.event === "done");
  check("a card finished before the total arrives is journaled with 0 credits", () => {
    assert.ok(before.length >= 1, "a done entry was written");
    assert.equal(before.at(-1).spentCredits, 0);
    assert.equal(before.at(-1).settled, false);
  });

  // The single shutdown-time checkpoint — the first and only one this session.
  session.emit({ type: "session.usage_checkpoint", timestamp: t(), data: { totalNanoAiu: 8e9 } });
  // A checkpoint produces several patches (session meter, then any card the
  // settle pass touched). Don't assume which arrives first.
  let creditPatch = null;
  for (let i = 0; i < 6 && !creditPatch; i++) {
    const e = await nextEvent().catch(() => null);
    if (!e) break;
    if (e.data?.session?.totalNanoAiu) creditPatch = e;
  }
  check("the checkpoint reaches the browser", () => {
    assert.equal(creditPatch?.data.session.totalNanoAiu, 8e9);
  });

  const after = readJournal("smoke-session").filter((e) => e.event === "done");
  check("the settle pass re-journals it once the figure exists", () => {
    assert.ok(after.length > before.length, "a settled entry was appended");
    assert.equal(after.at(-1).spentCredits, 8, "the authoritative 8 credits landed");
    assert.equal(after.at(-1).over, 7, "and drove the overspend against a budget of 1");
  });

  session.emit({ type: "session.usage_checkpoint", timestamp: t(), data: { totalNanoAiu: 8e9 } });
  check("an unchanged figure is not re-journaled", () => {
    assert.equal(readJournal("smoke-session").filter((e) => e.event === "done").length, after.length);
  });

  check("a human-readable digest is written", () => {
    assert.ok(fileExists(journalFile("smoke-session").replace(/\.jsonl$/, ".md")));
  });
} else {
  check("seed a card for the settle test", () => assert.fail("no card available to seed"));
}

// -- stop ------------------------------------------------------------------
const stopRes = await fetch(api("/api/stop"), {
  method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
});
const stopBody = await stopRes.json();
check("Stop calls session.abort()", () => {
  assert.equal(stopBody.aborted, true);
  assert.equal(captured.aborts, 1);
});

// -- onClose ---------------------------------------------------------------
canvas.onClose({ instanceId: "smoke-instance" });
let closedOk = false;
try {
  await fetch(api("/api/state"), { signal: AbortSignal.timeout(1200) });
} catch {
  closedOk = true;
}
check("onClose stops the page server", () => assert.ok(closedOk, "server still answering after onClose"));

// -- report ----------------------------------------------------------------
const failures = results.filter(([s]) => s === "FAIL");
for (const [status, name] of results) {
  console.log(`${status === "ok" ? "  ok  " : "  FAIL"} ${name}`);
}
console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
console.log(`prompts sent to the agent: ${captured.sent.length}`);
process.exit(failures.length ? 1 : 0);
