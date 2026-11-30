// Smart Strategy Selection Engine (pure and deterministic - no I/O, no AI).
// For one pair: detect the regime -> find eligible strategies -> evaluate each independently -> confidence ->
// reward:risk after fees and slippage -> reject invalid setups -> pick the best -> structured decision.
// HOLD is a valid outcome: a trade is never forced.
import { detectRegime } from './regime.js';
import { supportResistance, snapshotAt } from './features.js';
import { qualityCheck } from './qualityFilter.js';
import { SMART_STRATEGIES } from './strategies/index.js';

// Rounds to the exchange tick so the stop never ends up farther from entry than planned (and the target never
// farther than the strategy aimed): long stop rounds up, long target rounds down; mirrored for shorts.
export function roundToTick(price, tick, dir, kind) {
  if (!(tick > 0) || !Number.isFinite(price)) return price;
  const towardEntryUp = (kind === 'stop' && dir > 0) || (kind === 'target' && dir < 0);
  const steps = price / tick;
  const r = towardEntryUp ? Math.ceil(steps - 1e-9) : Math.floor(steps + 1e-9);
  const decimals = Math.max(0, Math.min(12, Math.ceil(-Math.log10(tick))));
  return +(r * tick).toFixed(decimals);
}

/**
 * @param input {
 *   symbol, interval, tfs: [{ interval, f, i }] (primary first), cfg,
 *   canShort, position: { side } | null, strategyStatus: { [id]: 'ACTIVE' | 'UNDERPERFORMING' | 'DISABLED' | ... },
 *   allowedStatuses (default: everything but UNDERPERFORMING / DISABLED), tickSize, intervalSec, quoteVolume24h
 * }
 */
export function selectStrategy(input) {
  const { symbol, interval, tfs, cfg, canShort = false, position = null, strategyStatus = {}, tickSize = 0, intervalSec, quoteVolume24h } = input;
  const blockedStatuses = input.blockedStatuses || ['UNDERPERFORMING', 'DISABLED'];
  const { f, i } = tfs[0];
  const regime = detectRegime(tfs, cfg);
  const sr = supportResistance(f, i);
  const ctx = { f, i, cfg, regime, sr, intervalSec, quoteVolume24h };
  const evaluations = [];

  for (const S of SMART_STRATEGIES) {
    const { id, name } = S.meta;
    // The tracker's status (per user) wins; without one, the config's default-off list applies.
    const status = strategyStatus[id] || (cfg.disabledStrategies?.includes(id) ? 'DISABLED' : 'ACTIVE');
    const ev = { strategy: id, name, eligible: S.meta.regimes.includes(regime.name), status };
    if (!ev.eligible) { evaluations.push({ ...ev, outcome: 'NOT_ELIGIBLE', reason: `${name} does not trade a ${regime.label} market` }); continue; }
    if (blockedStatuses.includes(status)) { evaluations.push({ ...ev, outcome: 'EXCLUDED', reason: `${name} is ${status.toLowerCase()} - excluded until it is re-validated` }); continue; }
    let cand;
    try {
      cand = S.evaluate(ctx);
    } catch (err) {
      evaluations.push({ ...ev, outcome: 'ERROR', reason: `${name} failed: ${err.message}` });
      continue;
    }
    const base = { ...ev, candidateSide: cand.candidateSide || cand.side, confidence: cand.confidence, checks: cand.checks, levels: cand.levels, nextAction: cand.nextAction };
    if (!cand.side) { evaluations.push({ ...base, outcome: 'NO_SETUP', reason: cand.reason }); continue; }
    const dir = cand.side === 'SHORT' ? -1 : 1;
    const priced = {
      ...cand,
      stopLoss: roundToTick(cand.stopLoss, tickSize, dir, 'stop'),
      takeProfit: roundToTick(cand.takeProfit, tickSize, dir, 'target'),
    };
    const quality = qualityCheck(priced, ctx);
    const out = { ...base, side: cand.side, exitMode: cand.exitMode || 'target', entry: priced.entry, stopLoss: priced.stopLoss, takeProfit: priced.takeProfit, quality: quality.checks, economics: quality.economics };
    if (cand.side === 'SHORT' && !canShort) { evaluations.push({ ...out, outcome: 'REJECTED', reason: 'Short setup, but this exchange / bot cannot sell short (spot)' }); continue; }
    if (!quality.pass) { evaluations.push({ ...out, outcome: 'REJECTED', reason: quality.rejections.map((r) => `${r.name}: ${r.note}`).join('; ') }); continue; }
    if (cand.confidence < cfg.minConfidence) { evaluations.push({ ...out, outcome: 'REJECTED', reason: `Confidence ${cand.confidence} below the minimum ${cfg.minConfidence}` }); continue; }
    // Rank: confidence, nudged by how comfortably the net reward:risk clears the minimum (capped).
    const score = cand.confidence * Math.min(1.25, 0.85 + 0.15 * (quality.economics.netRR / cfg.minRR));
    evaluations.push({ ...out, outcome: 'VALID', reason: cand.reason, score: +score.toFixed(1) });
  }

  const valid = evaluations.filter((e) => e.outcome === 'VALID').sort((a, b) => b.score - a.score);
  const rejected = evaluations.filter((e) => e.outcome === 'REJECTED').sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
  const eligible = evaluations.filter((e) => e.eligible);
  const indicators = snapshotAt(f, i);
  const decision = {
    symbol, interval, time: f.candles[i].time, price: f.candles[i].close,
    regime: { ...regime, primary: undefined }, marketStatus: regime.status, indicators,
    trendDirection: regime.direction > 0 ? 'UP' : regime.direction < 0 ? 'DOWN' : regime.htfDirection > 0 ? 'UP (higher TF)' : regime.htfDirection < 0 ? 'DOWN (higher TF)' : 'FLAT',
    eligible: eligible.map((e) => e.strategy), evaluations,
    selected: null, signal: 'HOLD', candidate: null, decision: 'HOLD', reason: '', nextAction: null,
    entry: null, stopLoss: null, takeProfit: null, confidence: 0, economics: null,
  };
  const focus = (e) => Object.assign(decision, {
    selected: { strategy: e.strategy, name: e.name },
    candidate: e.side ? `${e.side} CANDIDATE` : null,
    entry: e.entry ?? null, stopLoss: e.stopLoss ?? null, takeProfit: e.takeProfit ?? null,
    confidence: e.confidence || 0, economics: e.economics || null, nextAction: e.nextAction || null, exitMode: e.exitMode || 'target',
  });

  // Open position on this pair: never stack a duplicate; exit when the market turns strongly against it.
  if (position) {
    const posDir = position.side === 'short' ? -1 : 1;
    // Runner trades end with the trend: EMA 20 back through EMA 50 against the position.
    if (position.exitMode === 'runner' && f.ema20[i] !== null && f.ema50[i] !== null && (f.ema20[i] - f.ema50[i]) * posDir < 0) {
      return Object.assign(decision, { signal: 'EXIT', decision: 'EXIT', reason: 'Trend ended: EMA 20 crossed back through EMA 50' });
    }
    if (regime.direction === -posDir && regime.name.startsWith('STRONG_')) {
      return Object.assign(decision, { signal: 'EXIT', decision: 'EXIT', reason: `Market turned to a ${regime.label} against the open ${position.side || 'long'} position` });
    }
    if (valid[0]) focus(valid[0]);
    return Object.assign(decision, { signal: 'HOLD', decision: 'HOLD', reason: 'A position is already open on this pair - no duplicate entry', nextAction: 'Manage the open position (stop, break-even, trailing stop)' });
  }

  if (regime.name === 'UNCERTAIN') {
    return Object.assign(decision, { reason: `Market regime is uncertain: ${regime.reasons.slice(-1)[0] || 'signals conflict'}`, nextAction: 'Wait for a clear trend, range or breakout' });
  }
  if (!eligible.length) {
    return Object.assign(decision, { reason: `No strategy trades a ${regime.label} market`, nextAction: regime.name === 'HIGH_VOL' ? 'Wait for volatility to settle' : 'Wait for the regime to change' });
  }
  const sides = new Set(valid.map((v) => v.side));
  if (sides.size > 1) {
    focus(valid[0]);
    return Object.assign(decision, { signal: 'HOLD', decision: 'HOLD', reason: `Conflicting signals: ${valid.map((v) => `${v.name} ${v.side}`).join(' vs ')} - standing aside`, nextAction: 'Wait for the strategies to agree' });
  }
  if (valid.length) {
    const best = valid[0];
    focus(best);
    return Object.assign(decision, {
      signal: best.side, decision: 'ACCEPTED',
      reason: `${best.name}: ${best.reason}`,
      alternatives: valid.slice(1).map((v) => ({ strategy: v.strategy, name: v.name, score: v.score })),
    });
  }
  if (rejected.length) {
    const r = rejected[0];
    focus(r);
    return Object.assign(decision, { signal: 'HOLD', decision: 'REJECTED', reason: r.reason, nextAction: r.nextAction || 'Wait for a setup that passes every quality check' });
  }
  // Eligible strategies, but none found a setup: report the most relevant one.
  const nearest = eligible.find((e) => e.outcome === 'NO_SETUP') || eligible[0];
  focus(nearest);
  return Object.assign(decision, { signal: 'HOLD', decision: 'HOLD', reason: nearest.reason, nextAction: nearest.nextAction || 'Wait for a qualified setup' });
}

// Plain-text explanation in the format of the scan log.
export function formatDecision(d) {
  const lines = [
    d.symbol,
    `Market Regime: ${d.regime.label.toUpperCase()}`,
    `Selected Strategy: ${d.selected ? d.selected.name.toUpperCase() : 'NONE'}`,
    `Signal: ${d.signal === 'HOLD' && d.candidate ? d.candidate : d.signal}`,
  ];
  if (d.decision === 'REJECTED' || d.decision === 'ACCEPTED') lines.push(`Decision: ${d.decision}`);
  lines.push(`Reason: ${d.reason}`);
  if (d.nextAction && d.decision !== 'ACCEPTED') lines.push(`Next Action: ${d.nextAction}`);
  return lines.join('\n');
}
