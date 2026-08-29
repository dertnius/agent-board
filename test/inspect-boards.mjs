// Dump the persisted board files. Diagnostic: shows what actually survived to
// disk, including the credit accounting fields the UI derives from.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { BOARDS_DIR } from "../store.mjs";

if (!existsSync(BOARDS_DIR)) {
  console.log(`no boards at ${BOARDS_DIR}`);
  process.exit(0);
}

for (const name of readdirSync(BOARDS_DIR)) {
  if (!name.endsWith(".json")) continue;
  let b;
  try { b = JSON.parse(readFileSync(path.join(BOARDS_DIR, name), "utf8")); } catch { continue; }
  if (!b.cards?.length) continue;

  console.log(`\nboard ${b.instanceId}  session=${String(b.sessionId).slice(0, 8)}  owner=${JSON.stringify(b.owner)}`);
  console.log(`  session meter: totalNanoAiu=${b.session?.totalNanoAiu} premium=${b.session?.totalPremiumRequests} lastCheckpoint=${b.session?.lastCheckpointAt} endedCleanly=${b.session?.endedCleanly}`);
  console.log(`  feed lines: ${b.feed?.length ?? 0}`);

  for (const c of b.cards) {
    console.log(`  card ${c.id}  lane=${c.lane} status=${c.status} budget=${c.budgetCredits}`);
    for (const a of c.attempts ?? []) {
      console.log(`    attempt ${a.n}: endedAt=${a.endedAt} outcome=${a.outcome} baseline=${a.baselineNanoAiu} observed=${a.observedNanoAiu} end=${a.endNanoAiu}`);
    }
    for (const a of c.agents ?? []) {
      console.log(`    agent ${String(a.kind).padEnd(4)} ${String(a.name).padEnd(18)} state=${String(a.state).padEnd(11)} dur=${a.durationMs} tools=${a.toolCalls} usageRecords=${a.usage?.length ?? 0}`);
    }
    if (c.blocks?.length) for (const bl of c.blocks) console.log(`    block ${bl.kind} ${bl.resolution ?? "OPEN"} ${bl.intention}`);
  }
}
