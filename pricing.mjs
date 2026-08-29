// pricing — per-agent credit attribution, without inventing numbers.
//
// What the live session actually gives us (measured, not assumed):
//
//   * `session.usage_checkpoint` fires ONCE, at shutdown. In a 46-second real
//     run it was event 114 of 115. It is a durable checkpoint for resume
//     accounting, not a live meter, so it cannot move a progress bar.
//   * `session.shutdown` carries the same authoritative `totalNanoAiu`
//     top-level (1970266000 = 1.97 credits, matching the CLI footer) even
//     though the documented schema omits it.
//   * `assistant.usage` IS emitted live, tagged with `agentId`, and does not
//     appear in events.jsonl at all — it is ephemeral, SDK-only. In that same
//     run the main agent produced 11 records and the sub-agent 1, correctly
//     separated.
//   * There is no per-sub-agent credit field anywhere.
//
// So: token counts are known live and per-agent; absolute prices are not.
// Rather than ship a fabricated rate card and present its output as money,
// this module works in SHARES. Relative weights between token classes are far
// more stable than absolute prices, so an agent's share of weighted tokens is
// a defensible attribution. Multiply that share by the authoritative session
// total — once it arrives — to get per-agent credits.
//
// Absolute live numbers are available only if the user supplies real rates via
// setRates(); until then the UI shows shares and token counts, and says so.

import { NANO_AIU_PER_CREDIT } from "./board-core.mjs";

// Relative cost weights, not prices. Cached reads are far cheaper than fresh
// input; output and reasoning cost several times input. These ratios hold
// across the model families Copilot exposes even as absolute prices change.
export const WEIGHTS = {
  input: 1,
  cacheWrite: 1.25,
  cacheRead: 0.1,
  output: 8,
  reasoning: 8,
};

// Optional absolute rate card: nanoAIU per 1M tokens, per model. Empty by
// default — an empty table is the honest state, not a broken one.
const RATES = new Map();

export function setRates(table = {}) {
  for (const [model, rate] of Object.entries(table)) RATES.set(model, rate);
}
export const hasRates = () => RATES.size > 0;

function rateFor(model) {
  if (!model) return null;
  if (RATES.has(model)) return RATES.get(model);
  for (const [key, rate] of RATES) if (model.startsWith(key)) return rate;
  return null;
}

/** Weighted token count for one assistant.usage record. Unitless. */
export function weigh(record) {
  if (!record) return 0;
  return (
    (record.inputTokens || 0) * WEIGHTS.input +
    (record.cacheWriteTokens || 0) * WEIGHTS.cacheWrite +
    (record.cacheReadTokens || 0) * WEIGHTS.cacheRead +
    (record.outputTokens || 0) * WEIGHTS.output +
    (record.reasoningTokens || 0) * WEIGHTS.reasoning
  );
}

export function weighAll(records) {
  return Array.isArray(records) ? records.reduce((sum, r) => sum + weigh(r), 0) : 0;
}

export function tokenTotals(records) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  for (const r of records || []) {
    totals.input += r.inputTokens || 0;
    totals.output += r.outputTokens || 0;
    totals.cacheRead += r.cacheReadTokens || 0;
    totals.cacheWrite += r.cacheWriteTokens || 0;
    totals.reasoning += r.reasoningTokens || 0;
  }
  totals.all = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
  return totals;
}

/**
 * Absolute cost, ONLY when a real rate card is configured. Returns null when
 * prices are unknown, so callers cannot accidentally render a guess as money.
 */
export function priceRecords(records) {
  if (!hasRates()) return null;
  let total = 0;
  for (const r of records || []) {
    const rate = rateFor(r.model);
    if (!rate) return null;
    total +=
      ((r.inputTokens || 0) / 1e6) * (rate.input ?? 0) +
      ((r.outputTokens || 0) / 1e6) * (rate.output ?? 0) +
      ((r.cacheReadTokens || 0) / 1e6) * (rate.cacheRead ?? 0) +
      ((r.cacheWriteTokens || 0) / 1e6) * (rate.cacheWrite ?? 0) +
      ((r.reasoningTokens || 0) / 1e6) * (rate.reasoning ?? rate.output ?? 0);
  }
  return total;
}

/**
 * Split an authoritative session total across agents by weighted-token share.
 *
 * @param agents  [{ key, usage: [] }]
 * @param sessionNanoAiu  authoritative total, or 0/null if not yet known
 * @returns [{ key, weight, share, nanoAiu|null, credits|null, tokens, basis }]
 *          basis: "measured"  — a real rate card priced it
 *                 "allocated" — share of the authoritative session total
 *                 "share"     — only a proportion is known, no credits yet
 */
export function attribute(agents = [], sessionNanoAiu = 0) {
  const rows = agents.map((a) => ({
    key: a.key,
    kind: a.kind,
    name: a.name,
    weight: weighAll(a.usage),
    tokens: tokenTotals(a.usage),
    priced: priceRecords(a.usage),
  }));
  const totalWeight = rows.reduce((n, r) => n + r.weight, 0);

  return rows.map((r) => {
    const share = totalWeight > 0 ? r.weight / totalWeight : 0;
    if (r.priced != null) {
      return { ...r, share, nanoAiu: r.priced, credits: r.priced / NANO_AIU_PER_CREDIT, basis: "measured" };
    }
    if (sessionNanoAiu > 0) {
      const nanoAiu = share * sessionNanoAiu;
      return { ...r, share, nanoAiu, credits: nanoAiu / NANO_AIU_PER_CREDIT, basis: "allocated" };
    }
    return { ...r, share, nanoAiu: null, credits: null, basis: "share" };
  });
}

/**
 * Live spend estimate for a card, in nanoAIU, or null when unknowable.
 *
 * Used for the progress bar between the start of an attempt and the single
 * shutdown-time checkpoint, when the authoritative meter still reads zero.
 */
export function estimateNanoAiu(agents = [], sessionNanoAiu = 0) {
  const priced = priceRecords(agents.flatMap((a) => a.usage || []));
  if (priced != null) return priced;
  if (sessionNanoAiu > 0) {
    return attribute(agents, sessionNanoAiu).reduce((n, r) => n + (r.nanoAiu || 0), 0);
  }
  return null;
}

/** Does the estimate look anything like the authoritative figure? */
export function calibration(estimateNanoAiu, sessionTotalNanoAiu) {
  if (!sessionTotalNanoAiu || estimateNanoAiu == null) return { ratio: null, trustworthy: true };
  const ratio = estimateNanoAiu / sessionTotalNanoAiu;
  return { ratio, trustworthy: ratio > 0.25 && ratio < 4 };
}
