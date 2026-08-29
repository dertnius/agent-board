// Install the Agent Board into ~/.copilot/extensions/agent-board.
//
// User scope only, on purpose: project-scoped canvases under .github/extensions
// are declared but not routable by open_canvas (copilot-cli#4056). The same
// code works user-scoped, so that is where it goes.
//
//   node install.mjs            copy the extension into place
//   node install.mjs --link     symlink instead (developing: edits apply live)
//   node install.mjs --status   report what is installed
//   node install.mjs --pack     build a shareable zip of the runtime payload
//   node install.mjs --uninstall

import os from "node:os";
import path from "node:path";
import {
  cpSync, existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync, readFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const SOURCE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.join(os.homedir(), ".copilot", "extensions", "agent-board");

// Everything the extension needs at runtime, and nothing else — no tests, no
// node_modules, no research cache. The installer itself is deliberately not
// copied into ~/.copilot/extensions: the Copilot CLI loads that folder, and it
// has no business finding an installer there.
const PAYLOAD = ["extension.mjs", "board-core.mjs", "store.mjs", "journal.mjs", "pricing.mjs", "package.json", "README.md", "assets", "config", "providers"];

// A shared zip is different: whoever receives it needs the installer, or they
// are left placing folders by hand.
const PACK_PAYLOAD = [...PAYLOAD, "install.mjs", "copilot-extension.json", "LICENSE"];

const args = new Set(process.argv.slice(2));

function status() {
  if (!existsSync(TARGET)) return { installed: false };
  const stat = lstatSync(TARGET);
  const linked = stat.isSymbolicLink();
  return {
    installed: true,
    linked,
    target: TARGET,
    resolves: linked ? readlinkSync(TARGET) : null,
    entry: existsSync(path.join(TARGET, "extension.mjs")),
  };
}

function copilotVersion() {
  try {
    return execFileSync("copilot", ["--version"], { encoding: "utf8", windowsHide: true }).trim();
  } catch {
    return null;
  }
}

function uninstall() {
  if (!existsSync(TARGET)) return console.log("Nothing installed.");
  // A symlink must be removed as a link, never followed — rmSync on a link
  // with recursive:true would otherwise be a very bad day for the source tree.
  const stat = lstatSync(TARGET);
  if (stat.isSymbolicLink()) rmSync(TARGET);
  else rmSync(TARGET, { recursive: true, force: true });
  console.log(`Removed ${TARGET}`);
}

function install({ link }) {
  const existing = status();
  if (existing.installed) {
    const stat = lstatSync(TARGET);
    if (stat.isSymbolicLink()) rmSync(TARGET);
    else rmSync(TARGET, { recursive: true, force: true });
  }
  mkdirSync(path.dirname(TARGET), { recursive: true });

  if (link) {
    try {
      symlinkSync(SOURCE, TARGET, "junction");   // "junction" is what works unprivileged on Windows
      console.log(`Linked ${TARGET}\n   -> ${SOURCE}`);
      return;
    } catch (error) {
      console.warn(`Symlink failed (${error.code}); falling back to a copy.`);
    }
  }

  mkdirSync(TARGET, { recursive: true });
  for (const entry of PAYLOAD) {
    const from = path.join(SOURCE, entry);
    if (!existsSync(from)) continue;
    cpSync(from, path.join(TARGET, entry), { recursive: true });
  }
  console.log(`Installed to ${TARGET}`);
}

if (args.has("--pack")) {
  // A zip anyone can unpack straight into ~/.copilot/extensions/. Contains the
  // runtime payload only — no tests, no git history, no local board state.
  const version = JSON.parse(readFileSync(path.join(SOURCE, "package.json"), "utf8")).version;
  const out = path.join(SOURCE, `agent-board-${version}.zip`);
  const staging = path.join(SOURCE, ".pack", "agent-board");
  rmSync(path.join(SOURCE, ".pack"), { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const entry of PACK_PAYLOAD) {
    const from = path.join(SOURCE, entry);
    if (existsSync(from)) cpSync(from, path.join(staging, entry), { recursive: true });
  }
  rmSync(out, { force: true });
  try {
    // Compress-Archive ships with Windows PowerShell; zip elsewhere.
    if (process.platform === "win32") {
      execFileSync("powershell", ["-NoProfile", "-Command",
        `Compress-Archive -Path '${staging}' -DestinationPath '${out}' -Force`], { stdio: "inherit" });
    } else {
      execFileSync("zip", ["-qr", out, "agent-board"], { cwd: path.join(SOURCE, ".pack"), stdio: "inherit" });
    }
    console.log(`\nPacked ${path.basename(out)}`);
    console.log("\nRecipients: unzip anywhere, then");
    console.log("    cd agent-board && node install.mjs && copilot --experimental");
    console.log("\nOr unzip straight into ~/.copilot/extensions/ and skip the installer.");
  } catch (error) {
    console.error(`Could not build the zip: ${error.message}`);
    console.error(`The staged folder is ready at ${staging} — zip it by hand.`);
    process.exit(1);
  }
  rmSync(path.join(SOURCE, ".pack"), { recursive: true, force: true });
  process.exit(0);
}

if (args.has("--status")) {
  const s = status();
  console.log(JSON.stringify(s, null, 2));
  process.exit(s.installed && s.entry ? 0 : 1);
}

if (args.has("--uninstall")) {
  uninstall();
  process.exit(0);
}

install({ link: args.has("--link") });

const version = copilotVersion();
const repo = (() => {
  try { return JSON.parse(readFileSync(path.join(SOURCE, "config", "board.json"), "utf8")).provider?.repo; }
  catch { return null; }
})();

console.log(`
Next steps
  1. Extensions are an experimental CLI feature. Start Copilot with:
       copilot --experimental
     (or run /experimental on inside a session, then /clear to reload extensions)

  2. Check /extensions mode is not "Disabled".

  3. Ask Copilot to open the Agent Board canvas, or call board_status.
${repo ? "" : `
  4. Set provider.repo in config/board.json — this working directory is not a
     git repo, so the board cannot infer one.
`}
Copilot CLI: ${version || "not found on PATH"}
Board state lives outside this folder, so reinstalling never loses a board.
`);
