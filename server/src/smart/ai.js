// Optional AI analysis for Smart decisions: cached per (pair, timeframe, candle, regime, strategy, decision) so the
// same decision is never paid for twice. Failures are cached briefly and never block or alter trading.
import { explainSmartDecision } from '../ai/claude.js';
import { hasClaude } from '../config.js';

const cache = new Map(); // key -> { at, ttl, value | promise }
const MAX = 500;
const FAIL_TTL_MS = 5 * 60000;

export const aiKey = (d) => [d.symbol, d.interval, d.time, d.regime?.name, d.selected?.strategy || '-', d.signal, d.decision].join('|');

// Compact summary: only what the explanation needs (keeps tokens - and cost - low).
export function summarize(d) {
  return {
    symbol: d.symbol, timeframe: d.interval, price: d.price,
    regime: { name: d.regime?.label, confidence: d.regime?.confidence, reasons: d.regime?.reasons, timeframes: d.regime?.timeframes },
    indicators: d.indicators, trendDirection: d.trendDirection,
    selected: d.selected?.name || null, signal: d.signal, candidate: d.candidate, decision: d.decision,
    reason: d.reason, nextAction: d.nextAction, entry: d.entry, stopLoss: d.stopLoss, takeProfit: d.takeProfit,
    economics: d.economics,
    strategies: (d.evaluations || []).map((e) => ({ name: e.name, outcome: e.outcome, side: e.side || null, confidence: e.confidence || 0, reason: e.reason })),
  };
}

/**
 * Returns the cached explanation, or starts one.
 * @param wait  true: await the answer (manual scan); false: return what is cached now (bot loop) and fill it in the background
 */
export async function explain(decision, { ttlMin = 30, wait = false } = {}) {
  if (!hasClaude()) return { available: false, error: 'AI analysis unavailable (no API key) - decisions are unaffected' };
  const key = aiKey(decision);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) {
    if (hit.value) return { ...hit.value, cached: true };
    return wait ? hit.promise : { pending: true };
  }
  const promise = explainSmartDecision(summarize(decision))
    .catch((err) => ({ available: true, error: err.message }))
    .then((value) => {
      cache.set(key, { at: Date.now(), ttl: value.error ? FAIL_TTL_MS : ttlMin * 60000, value });
      return value;
    });
  if (cache.size >= MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), ttl: ttlMin * 60000, promise });
  return wait ? promise : { pending: true };
}

export const _aiCache = cache; // tests
