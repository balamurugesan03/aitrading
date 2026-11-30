// Shared plumbing for the four Smart strategies.
// A strategy returns a candidate:
//   { strategy, name, side: 'LONG' | 'SHORT' | null, confidence 0-100, entry, stopLoss, takeProfit,
//     checks: [{ name, pass, required, weight, note }], reason, nextAction, levels }
// `side` is null when the required conditions are not met; `reason` then says why and `nextAction` what to wait for.

// Evaluates a checklist. Required checks gate the setup; optional ones (with weights) build confidence.
export function scoreChecks(checks) {
  const failedRequired = checks.filter((c) => c.required && !c.pass);
  const optional = checks.filter((c) => !c.required);
  const total = optional.reduce((s, c) => s + (c.weight || 1), 0);
  const got = optional.filter((c) => c.pass).reduce((s, c) => s + (c.weight || 1), 0);
  // Required conditions met = 50 baseline; confirmations add up to 50 more.
  const confidence = failedRequired.length ? 0 : Math.round(50 + (total ? (got / total) * 50 : 50));
  return { failedRequired, confidence };
}

export const check = (name, pass, note, { required = false, weight = 1 } = {}) => ({ name, pass: Boolean(pass), required, weight, note });

export function result(meta, side, checks, extra = {}) {
  const { failedRequired, confidence } = scoreChecks(checks);
  const ok = side && !failedRequired.length;
  return {
    ...extra,
    strategy: meta.id, name: meta.name,
    side: ok ? side : null,
    candidateSide: side || null, // direction the setup was examined in (for "SHORT CANDIDATE" style reporting)
    confidence: ok ? confidence : 0,
    checks,
    reason: ok ? checks.filter((c) => c.pass).map((c) => c.note).slice(0, 4).join('; ') : extra.reason || failedRequired.map((c) => c.note).join('; ') || 'No setup',
    nextAction: ok ? null : extra.nextAction || null,
  };
}

export const none = (meta, reason, nextAction) => ({ strategy: meta.id, name: meta.name, side: null, candidateSide: null, confidence: 0, checks: [], reason, nextAction });

// Lowest low / highest high of bars (from, to].
export function extreme(candles, from, to, dir) {
  let v = dir > 0 ? Infinity : -Infinity;
  for (let j = Math.max(0, from); j <= to; j++) v = dir > 0 ? Math.min(v, candles[j].low) : Math.max(v, candles[j].high);
  return v;
}
