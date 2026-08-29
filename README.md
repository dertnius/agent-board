# Agent Board

A live **Open / In Progress / Done** board for GitHub Copilot, rendered as a
Copilot **canvas extension**. The main agent is drawn as a **square**, every
sub-agent it dispatches as a **circle**, each labelled with the agent's name and
a running timer. Underneath sits an IRC-style feed of the conversation between
them. Cards carry an AI-credit budget and report actual spend against it.
Blocked operations are surfaced and can be pushed back to the main agent for a
decision.

Zero dependencies to install. Vanilla HTML/CSS/JS, no build step. The Copilot
CLI injects `@github/copilot-sdk` into extension processes itself.

```
■ main             02:14      ● general-purpose   01:38      ● test-writer  00:41
```

## Install

```bash
node install.mjs
```

Installs to `~/.copilot/extensions/agent-board`. Then:

```bash
copilot --experimental
```

Extensions are an experimental CLI feature, so `--experimental` (or
`/experimental on` then `/clear`) is required, and `/extensions mode` must not
be `Disabled`. Ask Copilot to open the Agent Board canvas, or call
`board_status`.

`node install.mjs --link` symlinks instead of copying, so edits apply after a
`/clear`. `--status` and `--uninstall` do what they say.

**User scope only.** Project-scoped canvases under `.github/extensions/` are
declared but not routable by `open_canvas`
([copilot-cli#4056](https://github.com/github/copilot-cli/issues/4056)); the
same code works user-scoped.

## Where it renders

`open()` returns a loopback URL, so the board shows up in:

- the **Copilot CLI**, which opens it in its own canvas window
- the **Copilot desktop app**, in the right side panel
- **any local browser** — paste the `http://127.0.0.1:218xx/?instance=…&token=…`
  URL straight in
- **VS Code**, via *Simple Browser: Show* with that URL

There is no native canvas surface in VS Code. The Simple Browser route is the
honest answer, not a workaround being sold as integration.

## Issues

Three providers, selected at runtime in `config/board.json`:

```jsonc
"provider": {
  "id": "local",                 // "github" | "gitlab" | "local"
  "file": "config/issues.json",  // local only
  "repo": "owner/repo",          // github / gitlab
  "label": "IA-Ready",
  "limit": 100
}
```

`local` is the default so the board works on a first run with nothing
configured. Switch to `github` (needs `gh` authenticated) or `gitlab` (needs
`glab`) and set `repo`. An unavailable provider shows a banner; it never throws.

Humans create issues from the board's **New issue** button — that writes to the
real tracker, so it asks first.

Two provider quirks worth knowing, both handled:

- **`gh --search` is avoided.** Search routes to a separate 30 requests/minute
  bucket; plain `--label`/`--state` stays on the 5,000/hour path.
- **GitLab label writes are verified by reading back.** The API silently ignores
  a label it lacks permission for and still returns success
  ([gitlab-org/cli#7884](https://gitlab.com/gitlab-org/cli/-/issues/7884), closed
  as upstream and never fixed), so a zero exit code is not proof.

`IA-Ready` is this board's own convention, not a GitHub one — GitHub's own
mechanism is assigning an issue to `@copilot`.

## Credits — how the numbers are arrived at

This is the part most likely to be quietly wrong, so the board states its
source rather than blending them. Measured on a real session:

- `session.usage_checkpoint` fires **once, at shutdown** (event 114 of 115 in a
  46-second run). It is a durable checkpoint for resume accounting, **not a live
  meter**, so it cannot move a progress bar.
- `session.shutdown` carries the same authoritative `totalNanoAiu` top-level,
  even though the documented schema omits it.
- `assistant.usage` **is** live and tagged per `agentId`, but never appears in
  `events.jsonl` — it is ephemeral, SDK-only.
- There is no per-sub-agent credit field anywhere.

So each card shows a **basis**:

| basis | meaning |
|---|---|
| `measured` | the authoritative meter moved across this attempt |
| `allocated` | the session total is known in aggregate; this card's share of it, by weighted tokens (shown with `≈`) |
| `pending` | no authoritative total yet — token usage is shown, credits are not invented |

1 credit = $0.01. Overspend is judged on **cumulative** spend across attempts,
so restarting cannot launder the budget; the card shows `+N Credits`. When the
shutdown total finally lands, finished cards are re-journaled with the settled
figure.

The budget is a **display target**. Copilot's own `--max-ai-credits` is a soft
cap that does not survive resume, so the board does not claim to enforce one.

Supply real prices in `config/pricing.json` (nanoAIU per 1M tokens, per model)
to get absolute live figures instead of shares.

## Blocked work

`permission.requested` marks the card blocked (pulsing diamond, sorted to the
top of its lane). Two buttons: **Send to main agent**, which calls
`session.send({ mode: "immediate" })` so the agent hears about it mid-turn, and
**Escalate to human**.

The board surfaces and routes blocks; it cannot approve them. `onPermissionRequest`
belongs to whoever created the session, so the CLI prompt still executes the
decision.

## Restart, stop, reset

- **Stop turn** calls `session.abort()` — real, not advisory.
- **Retry** appends an attempt; it never overwrites the last one. Refused while
  an agent is live, offering *Stop then restart* so no orphan is left attached.
- Attempts are capped at 20. A real session looped claim → move → claim **67
  times** before this existed; with the cap the agent hits the limit and stops.
- **Clear Done** archives finished cards. **Reset board** archives everything
  and keeps the journal, with **Undo reset**. **Hard reset** also deletes
  journals — UI-only, and `board_reset` rejects it, so no prompt can destroy the
  audit trail.

## Durability

State lives outside the extension folder, so reinstalling never loses a board:

| path | purpose |
|---|---|
| `<state>/boards/<hash>.json` | snapshot: lanes, cards, agents, budgets, blocks |
| `<state>/journal/<sessionId>.jsonl` | append-only audit trail, flushed per transition |
| `<state>/journal/<sessionId>.md` | readable digest |

`<state>` is `%LOCALAPPDATA%\agent-board` on Windows.

Snapshots are written to a pid-scoped temp name then renamed, with an owner
stamp checked via `process.kill(pid, 0)`, so parallel Copilot sessions cannot
clobber each other. Boards are recalled by instance id, then by session id —
the host mints a new instance id after a restart while the conversation is the
same.

On resume, anything left running is marked **Interrupted** rather than left
ticking. A timer that survived a restart would be a lie.

## Configuration, all hot-reloaded

`config/*.json` is watched; edits apply without restarting Copilot or reloading
the page. A malformed file keeps the last good config and shows a banner.

| file | controls |
|---|---|
| `board.json` | provider, lanes, `blockedLane`, credit defaults, feed size |
| `issue-types.json` | type glyphs, default budgets, label matching |
| `theme.json` | agent shapes, colours, feed height, light/dark |
| `notifications.json` | which events raise a toast or prompt the agent |
| `pricing.json` | optional absolute rate card |
| `issues.json` | the local provider's issues |

Swapping `theme.json`'s `shapes.sub` from `50%` to `5px` turns every circle into
a square, live.

## Agent-callable actions

Registered both as canvas actions and as plain session tools, so the agent can
drive the board with no panel open: `board_sync`, `board_status`, `board_claim`,
`board_move`, `board_note`, `board_resolve_block`, `board_restart_card`,
`board_reset`.

## Tests

```bash
npm test          # 37 unit tests, pure reducer, no SDK
npm run smoke     # 27 integration checks against a stubbed SDK
npm run replay    # replay your own Copilot sessions through the reducer
```

`node test/replay.mjs --all` folds every session in `~/.copilot/session-state`
through the reducer. On this machine that is 58 sessions and 7,238 events with
zero throws — which is how the event-schema assumptions were checked against
data nobody wrote for the test.

`node test/fixture-server.mjs` serves the real UI against a synthetic board
covering every state (running, blocked, interrupted, over budget) at
<http://127.0.0.1:21799/?instance=fixture&token=fixture>.

## Layout

```
extension.mjs      canvas, actions, HTTP + SSE, event bridge, lifecycle
board-core.mjs     pure reducer — no SDK, no fs, no clock
store.mjs          atomic snapshots, owner stamps, recall, prune
journal.mjs        append-only log + markdown digest
pricing.mjs        weighted-token attribution
providers/         github (gh) · gitlab (glab) · local (json)
assets/            canvas.html · board.css · board.js
config/            hot-reloaded json
```

The canvas API is annotated `@experimental` upstream: *"Canvas types are part of
an experimental wire-protocol surface and may change or be removed."* Budget for
breakage.
