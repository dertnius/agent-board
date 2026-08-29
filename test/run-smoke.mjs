// Wrapper so the smoke test is hermetic: the extension persists boards and
// journals outside the repo, and a leftover board from a previous run carries
// its old credit meter into the next one.
import { rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stateDirectory } from "../store.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
for (const sub of ["boards", "journal"]) {
  try { rmSync(path.join(stateDirectory(), sub), { recursive: true, force: true }); } catch {}
}

const r = spawnSync(process.execPath,
  ["--import", pathToFileURL(path.join(dir, "stub", "register.mjs")).href, path.join(dir, "smoke.mjs")],
  { stdio: "inherit" });
process.exit(r.status ?? 1);
