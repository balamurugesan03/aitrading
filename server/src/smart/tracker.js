// Strategy Performance Tracker + strategy status + decision log for the Smart Selector.
// Collections (same schema-less convention as the rest of the app, see db/index.js):
//   smartDecisions  - every scan decision (accepted, rejected, hold) per user
//   smartStrategies - per user and strategy: manual disable, last validation result, evaluation reset time
// Closed trades carry `smart: { strategy, regime, ... }` (set by the bot engine), so performance is computed from
// the real trade history - nothing is double-booked.
import { db } from '../db/index.js';
import { SMART_STRATEGIES, strategyName } from './strategies/index.js';
import { smartConfig } from './config.js';

export const STATUS = {
  PAPER: 'PAPER', // active in paper trading, collecting evidence
  VALIDATED: 'VALIDATED', // passed out-of-sample + walk-forward AND enough profitable paper trades: may be recommended for live
  UNDERPERFORMING: 'UNDERPERFORMING', // excluded from selection until re-validated
  DISABLED: 'DISABLED', // switched off by the user
};

const statusCache = new Map(); // userId -> { at, map }
const STATUS_TTL_MS = 60000;

export function profitFactor(pnls) {
  const w = pnls.filter((p) => p > 0).reduce((s, p) => s + p, 0);
  const l = Math.abs(pnls.filter((p) => p <= 0).reduce((s, p) => s + p, 0));
  return l ? w / l : w ? 99 : null;
}

// Metrics of a list of closed trades (pnl in quote currency).
export function tradeMetrics(trades) {
  const n = trades.length;
  const pnls = trades.map((t) => t.pnl || 0);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p <= 0);
  let eq = 0;
  let peak = 0;
  let maxDD = 0;
  for (const t of [...trades].sort((a, b) => a.time - b.time)) { eq += t.pnl || 0; peak = Math.max(peak, eq); maxDD = Math.max(maxDD, peak - eq); }
  const rr = trades.map((t) => t.smart?.plannedRR).filter(Number.isFinite);
  const pf = profitFactor(pnls);
  return {
    trades: n, wins: wins.length, losses: losses.length,
    winRate: n ? +((wins.length / n) * 100).toFixed(1) : null,
    profitFactor: pf === null ? null : +pf.toFixed(2),
    netPnl: +pnls.reduce((s, p) => s + p, 0).toFixed(4),
    avgProfit: wins.length ? +(wins.reduce((s, p) => s + p, 0) / wins.length).toFixed(4) : null,
    avgLoss: losses.length ? +(losses.reduce((s, p) => s + p, 0) / losses.length).toFixed(4) : null,
    maxDrawdown: +maxDD.toFixed(4),
    avgRewardRisk: rr.length ? +(rr.reduce((s, v) => s + v, 0) / rr.length).toFixed(2) : null,
    feesPaid: +trades.reduce((s, t) => s + (t.fee || 0), 0).toFixed(4), // consolidated rows: entry + all exit fees
    avgSlippageBps: (() => {
      const s = trades.flatMap((t) => t.slips || []).filter(Number.isFinite);
      return s.length ? +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2) : null;
    })(),
  };
}

// One row per position: a partial exit and the final exit of the same position count as ONE trade.
export function consolidate(fills) {
  const byPos = new Map();
  for (const t of fills) {
    const key = t.smart.openedAt ? `${t.botId}:${t.smart.openedAt}` : t._id;
    const cur = byPos.get(key);
    if (!cur) {
      byPos.set(key, { ...t, pnl: t.pnl || 0, fee: (t.fee || 0) + (t.smart.entryFee || 0), slips: [t.sim?.slippageBps, t.smart.entrySlippageBps] });
    } else {
      cur.pnl += t.pnl || 0;
      cur.fee += t.fee || 0;
      cur.slips.push(t.sim?.slippageBps);
      if (t.time > cur.time) Object.assign(cur, { time: t.time, smart: { ...cur.smart, ...t.smart, partialExit: false } });
    }
  }
  return [...byPos.values()];
}

const groupBy = (rows, fn) => rows.reduce((m, r) => ((m[fn(r)] ||= []).push(r), m), {});

async function strategyDocs(userId) {
  const docs = await db.smartStrategies.find({ userId });
  return Object.fromEntries(docs.map((d) => [d.strategy, d]));
}

// Pure status rule (exported for tests).
export function statusFor({ doc, paper, cfg, id }) {
  if (doc?.disabled) return { status: STATUS.DISABLED, note: 'Switched off by you' };
  // Off by default (config) until the user explicitly switches it on (doc.disabled === false).
  if (doc?.disabled !== false && id && cfg.disabledStrategies?.includes(id)) return { status: STATUS.DISABLED, note: 'Off by default: lost money in historical validation (1h, 4h and 1d, development and unseen pairs). Switch on to paper-test it.' };
  const recent = paper.trades;
  if (recent >= cfg.underperformAfterTrades && ((paper.profitFactor ?? 0) < cfg.underperformProfitFactor || paper.netPnl < 0)) {
    return { status: STATUS.UNDERPERFORMING, note: `Profit factor ${paper.profitFactor} / net ${paper.netPnl} over ${recent} paper trades - excluded until re-validated` };
  }
  const v = doc?.validation;
  if (v?.passed && recent >= cfg.minPaperTrades && (paper.profitFactor ?? 0) >= cfg.minProfitFactor && paper.netPnl > 0) {
    return { status: STATUS.VALIDATED, note: `Out-of-sample validated and ${recent} profitable paper trades (PF ${paper.profitFactor}) - eligible to be considered for live` };
  }
  const missing = [];
  if (!v?.passed) missing.push(v ? `validation failed (${(v.reasons || []).join('; ') || 'see report'})` : 'not validated out-of-sample yet');
  if (recent < cfg.minPaperTrades) missing.push(`${recent}/${cfg.minPaperTrades} paper trades`);
  else if ((paper.profitFactor ?? 0) < cfg.minProfitFactor) missing.push(`paper profit factor ${paper.profitFactor} below ${cfg.minProfitFactor}`);
  return { status: STATUS.PAPER, note: `Paper trading only: ${missing.join(', ')}` };
}

// Full performance report per strategy (paper and live tracked separately; status is decided on paper).
export async function performance(userId, cfgOverrides = {}) {
  const cfg = smartConfig(cfgOverrides);
  const docs = await strategyDocs(userId);
  const closed = consolidate((await db.trades.find({ userId })).filter((t) => t.smart?.strategy && t.pnl !== undefined));
  const decisions = await db.smartDecisions.find({ userId });
  const out = [];
  for (const S of SMART_STRATEGIES) {
    const id = S.meta.id;
    const doc = docs[id];
    const resetAt = doc?.resetAt || 0;
    const mine = closed.filter((t) => t.smart.strategy === id);
    const paperTrades = mine.filter((t) => t.mode === 'paper' && t.time >= resetAt);
    const paper = tradeMetrics(paperTrades);
    const live = tradeMetrics(mine.filter((t) => t.mode === 'live'));
    const sig = decisions.filter((d) => d.selected?.strategy === id && (d.decision === 'ACCEPTED' || d.decision === 'REJECTED'));
    const st = statusFor({ doc, paper, cfg, id });
    out.push({
      strategy: id, name: strategyName(id), ...st,
      signals: sig.length, accepted: sig.filter((d) => d.decision === 'ACCEPTED').length, rejected: sig.filter((d) => d.decision === 'REJECTED').length,
      paper, live,
      byRegime: Object.fromEntries(Object.entries(groupBy(mine, (t) => t.smart.regime || 'UNKNOWN')).map(([k, v]) => [k, tradeMetrics(v)])),
      byPair: Object.fromEntries(Object.entries(groupBy(mine, (t) => t.symbol)).map(([k, v]) => [k, tradeMetrics(v)])),
      validation: doc?.validation ? { at: doc.validation.at, passed: doc.validation.passed, reasons: doc.validation.reasons, outOfSample: doc.validation.outOfSample, symbols: doc.validation.symbols, interval: doc.validation.interval } : null,
    });
  }
  statusCache.set(userId, { at: Date.now(), map: Object.fromEntries(out.map((s) => [s.strategy, s.status])) });
  return out;
}

// { strategyId: status } - cached for the bot loop.
export async function strategyStatuses(userId, cfgOverrides) {
  const hit = statusCache.get(userId);
  if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.map;
  await performance(userId, cfgOverrides);
  return statusCache.get(userId).map;
}
export const invalidateStatus = (userId) => statusCache.delete(userId);

async function upsertDoc(userId, strategy, patch) {
  const doc = await db.smartStrategies.findOne({ userId, strategy });
  const saved = doc ? await db.smartStrategies.update(doc._id, patch) : await db.smartStrategies.insert({ userId, strategy, ...patch });
  invalidateStatus(userId);
  return saved;
}

// Manual on / off. Turning a strategy back on never skips validation: it returns to PAPER (or stays excluded if
// its paper record is still underperforming).
export const setDisabled = (userId, strategy, disabled) => upsertDoc(userId, strategy, { disabled: Boolean(disabled) });

// Stores a validation run. A strategy that passes out-of-sample + walk-forward gets a fresh paper evaluation
// window (resetAt): an UNDERPERFORMING strategy can only come back this way.
export async function saveValidation(userId, report, meta) {
  const docs = await strategyDocs(userId);
  for (const [id, r] of Object.entries(report.perStrategy)) {
    const validation = { at: Date.now(), passed: r.passed, reasons: r.reasons, outOfSample: r.outOfSample, inSample: r.inSample, walkForward: r.walkForward, ...meta };
    const patch = { validation };
    if (r.passed && docs[id]?.validation?.passed !== true) patch.resetAt = Date.now();
    await upsertDoc(userId, id, patch);
  }
}

// ---- Decision log ----
let inserts = 0;
const KEEP_PER_USER = 3000;

export async function recordDecision(userId, decision, extra = {}) {
  const d = decision;
  const row = await db.smartDecisions.insert({
    userId, time: Date.now(), candleTime: d.time, symbol: d.symbol, interval: d.interval, exchange: extra.exchange,
    botId: extra.botId || null, mode: extra.mode || 'paper', source: extra.source || 'bot',
    regime: d.regime?.name, regimeLabel: d.regime?.label, marketStatus: d.marketStatus,
    selected: d.selected, signal: d.signal, candidate: d.candidate, decision: d.decision,
    riskDecision: extra.risk?.decision || null, rejectedBy: extra.risk?.rejectedBy || [],
    reason: d.reason, nextAction: d.nextAction, confidence: d.confidence,
    entry: d.entry, stopLoss: d.stopLoss, takeProfit: d.takeProfit, economics: d.economics,
    indicators: d.indicators, trendDirection: d.trendDirection,
    evaluations: (d.evaluations || []).map((e) => ({ strategy: e.strategy, outcome: e.outcome, side: e.side || null, confidence: e.confidence || 0, reason: e.reason })),
  });
  if (++inserts % 200 === 0) pruneDecisions(userId).catch(() => {});
  return row;
}

async function pruneDecisions(userId) {
  const rows = await db.smartDecisions.find({ userId }, { sort: { time: -1 } });
  for (const r of rows.slice(KEEP_PER_USER)) await db.smartDecisions.remove(r._id);
}

export async function recentDecisions(userId, { symbol, limit = 50 } = {}) {
  const filter = { userId };
  if (symbol) filter.symbol = symbol;
  return db.smartDecisions.find(filter, { sort: { time: -1 }, limit: Math.min(500, limit) });
}
