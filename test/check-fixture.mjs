// Sanity-check the fixture server's wire payload: the exact JSON the browser
// receives. Run the fixture server first.
const res = await fetch("http://127.0.0.1:21799/api/state");
const s = await res.json();

console.log(`cards: ${s.cards.length}   feed: ${s.feed.length}   session: ${(s.session.totalNanoAiu / 1e9).toFixed(2)} cr\n`);

const pad = (v, n) => String(v).padEnd(n);
console.log(pad("lane", 13) + pad("status", 13) + pad("title", 44) + pad("spent", 8) + pad("basis", 11) + pad("budget", 8) + pad("over", 8) + "blocks");
console.log("-".repeat(112));
for (const c of s.cards) {
  console.log(
    pad(c.lane, 13) + pad(c.status ?? "-", 13) + pad(c.title.slice(0, 42), 44) +
    pad(c.spentCredits.toFixed(1), 8) + pad(c.spentBasis, 11) +
    pad(c.budgetCredits ?? "-", 8) + pad(c.overspendCredits.toFixed(1), 8) + c.openBlocks.length,
  );
  for (const a of c.agents) {
    const glyph = a.kind === "main" ? "SQUARE" : "circle";
    const dur = a.durationMs != null ? `${(a.durationMs / 1000).toFixed(0)}s` : a.endedAt ? "-" : "live";
    console.log(`      ${glyph}  ${pad(a.name, 20)} ${pad(a.state, 12)} ${dur}`);
  }
  for (const b of c.openBlocks) console.log(`      BLOCK ${b.kind}: ${b.intention}`);
}

console.log("\nfeed tail:");
for (const l of s.feed.slice(-8)) {
  console.log(`  ${l.ts.slice(11, 19)} ${l.glyph} ${pad(l.actorName, 18)} ${l.text.slice(0, 70)}`);
}

// Assertions that would be embarrassing to get wrong.
const problems = [];
const running = s.cards.find((c) => c.id === "github-12");
if (running?.agents.filter((a) => a.kind === "main").length !== 1) problems.push("expected exactly one square on github-12");
if (running?.agents.filter((a) => a.kind === "sub").length !== 2) problems.push("expected two circles on github-12");
if (!running?.openBlocks.length) problems.push("expected github-12 to be blocked");
if (running?.status !== "blocked") problems.push("expected github-12 status=blocked");
const over = s.cards.find((c) => c.id === "github-13");
if (!(over?.overspendCredits > 0)) problems.push("expected github-13 to be over budget");
if (over?.attemptCount !== 2) problems.push("expected github-13 to have 2 attempts");
const stopped = s.cards.find((c) => c.id === "github-15");
if (stopped?.status !== "interrupted") problems.push("expected github-15 interrupted");
if (stopped?.agents.some((a) => !a.endedAt)) problems.push("github-15 must have no live agents after abort");

console.log(problems.length ? `\nFAIL:\n  ${problems.join("\n  ")}` : "\nOK: all fixture invariants hold");
process.exit(problems.length ? 1 : 0);
