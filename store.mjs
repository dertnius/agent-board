// store — durable board snapshots.
//
// The multi-process rules here are lifted from the shipping `chat-cards`
// canvas extension, because it already solves the hard part: several Copilot
// sessions run this extension at once, each knowing only about the boards it
// holds open plus whatever it read at startup. A process that rewrote a single
// shared document would flush its stale snapshot over boards another process
// had since changed, and the two would race on one temp path.
//
// So: one file per board, replaced atomically through a pid-scoped temp name,
// and every file records which process currently has it open.

import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, existsSync,
} from "node:fs";

export const STATE_VERSION = 1;
const MAX_PERSISTED_BOARDS = 12;
const PERSIST_DEBOUNCE_MS = 300;

export function stateDirectory() {
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "agent-board");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "agent-board");
  }
  return path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state"), "agent-board");
}

export const BOARDS_DIR = path.join(stateDirectory(), "boards");
export const ARCHIVE_DIR = path.join(BOARDS_DIR, "archive");

// The host name travels with the pid because a home directory can be shared
// between machines, where a pid from one says nothing about another.
const OWNER = { host: os.hostname(), pid: process.pid };

// Canvas instance ids come from the host, so hash rather than trust one as a
// path segment. The id itself is stored inside the file.
function boardFile(instanceId) {
  const name = crypto.createHash("sha256").update(String(instanceId)).digest("hex").slice(0, 32);
  return path.join(BOARDS_DIR, `${name}.json`);
}

// Signal 0 asks the OS whether a pid exists without touching the process.
// An owner recorded on another machine cannot be checked at all, so it counts
// as running: holding a board longer than the cap only costs disk, while
// deleting a live one costs the user a board that is still on screen.
function ownerIsRunning(owner) {
  if (!owner || typeof owner !== "object") return false;
  if (owner.host !== OWNER.host) return true;
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    // ESRCH: the process is gone. EPERM: it is there, under another user.
    return error?.code === "EPERM";
  }
}

function readOwner(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))?.owner ?? null;
  } catch {
    return null;
  }
}

function writeJsonSync(target, payload) {
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tmp, target);   // atomic; two processes can never half-write each other
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
    return false;   // persistence is best effort; the live board is unaffected
  }
}

export function writeBoardSync(instanceId, board, owner = OWNER) {
  return writeJsonSync(boardFile(instanceId), {
    version: STATE_VERSION,
    instanceId,
    owner: owner ?? null,
    sessionId: board.sessionId ?? null,
    cards: board.cards ?? [],
    feed: board.feed ?? [],
    feedSeq: board.feedSeq ?? 0,
    session: board.session ?? null,
    activeCardId: board.activeCardId ?? null,
    agentCard: board.agentCard ?? {},
    updatedAt: board.updatedAt ?? new Date().toISOString(),
  });
}

export function removeBoardSync(instanceId) {
  try { rmSync(boardFile(instanceId), { force: true }); } catch {}
}

/** Boards left behind by earlier runs or exited processes. */
export function loadPersistedBoards() {
  const boards = {};
  let names;
  try { names = readdirSync(BOARDS_DIR); } catch { return boards; }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(path.join(BOARDS_DIR, name), "utf8"));
      if (parsed?.version !== STATE_VERSION || typeof parsed.instanceId !== "string") continue;
      // A board another running process has open belongs to that process:
      // recalling it here would put the same cards in two canvases.
      if (ownerIsRunning(parsed.owner)) continue;
      boards[parsed.instanceId] = parsed;
    } catch {
      // One unreadable file must not cost the user the other boards.
    }
  }
  return boards;
}

/**
 * Recall a board for a canvas instance: an exact instance match first, else
 * the newest board from the same session. The host mints a new canvas
 * instance id after a restart while the conversation — and so the board the
 * user expects to see again — is the same.
 */
export function takePersistedBoard(pool, instanceId, sessionId, liveInstances = new Set()) {
  let key = Object.prototype.hasOwnProperty.call(pool, instanceId) ? instanceId : null;
  if (!key && sessionId) {
    let newest = -1;
    for (const [candidate, board] of Object.entries(pool)) {
      if (board?.sessionId !== sessionId || liveInstances.has(candidate)) continue;
      const at = Date.parse(board.updatedAt ?? "") || 0;
      if (at > newest) { newest = at; key = candidate; }
    }
  }
  if (!key) return null;
  const board = pool[key];
  delete pool[key];
  // A board recalled under a different instance id is written back out under
  // that id, so drop the file it came from; leaving it would let the same
  // board be recalled twice.
  if (key !== instanceId) removeBoardSync(key);
  return board;
}

// Hold the directory to MAX_PERSISTED_BOARDS, newest first. Files are ranked
// by mtime rather than the updatedAt inside them: a board's file is rewritten
// whenever it changes, so mtime gives the same order without reading every
// file, and it stays right for boards other processes own.
export function pruneBoardFiles(ownedNames) {
  let names;
  try { names = readdirSync(BOARDS_DIR).filter((n) => n.endsWith(".json")); } catch { return; }
  if (names.length <= MAX_PERSISTED_BOARDS) return;
  const ranked = names.map((name) => {
    let mtimeMs = 0;
    try { mtimeMs = statSync(path.join(BOARDS_DIR, name)).mtimeMs; } catch {}
    return { name, mtimeMs };
  }).sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const { name } of ranked.slice(MAX_PERSISTED_BOARDS)) {
    if (ownedNames.has(name)) continue;
    const file = path.join(BOARDS_DIR, name);
    if (ownerIsRunning(readOwner(file))) continue;
    try { rmSync(file, { force: true }); } catch {}
  }
}

export const ownedFileName = (instanceId) => path.basename(boardFile(instanceId));

/** Archive a board snapshot before a reset. Returns the archive path. */
export function archiveSync(instanceId, board, stamp) {
  const file = path.join(ARCHIVE_DIR, `${String(stamp).replace(/[:.]/g, "-")}-${String(instanceId).slice(0, 8)}.json`);
  return writeJsonSync(file, { version: STATE_VERSION, instanceId, archivedAt: stamp, ...board }) ? file : null;
}

export function readArchive(file) {
  if (!file || !existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

/**
 * Debounced flush. The timer is unref'd so it can never be the thing keeping
 * this process alive, and flushNow() is synchronous so the exit path can use it.
 */
export function createPersister(collect) {
  let timer = null;
  const flushNow = (owner = OWNER) => {
    if (timer) { clearTimeout(timer); timer = null; }
    const owned = new Set();
    for (const [instanceId, board] of collect()) {
      writeBoardSync(instanceId, board, owner);
      owned.add(ownedFileName(instanceId));
    }
    pruneBoardFiles(owned);
  };
  return {
    schedule() {
      if (timer) return;
      timer = setTimeout(() => { timer = null; flushNow(); }, PERSIST_DEBOUNCE_MS);
      timer.unref?.();
    },
    flushNow,
    // The last write of a run: same state, no owner stamp, so the next run can
    // recall these boards and prune them normally.
    release() { flushNow(null); },
  };
}
