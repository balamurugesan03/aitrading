// Smart Strategy Selector API. Every route is scoped to the signed-in user.
//   GET  /smart/config                 thresholds (defaults + your overrides)
//   PUT  /smart/config                 change thresholds (validated ranges; filters can't be silently disabled)
//   POST /smart/scan                   decide for up to 10 pairs now (+ central risk check, optional AI explanation)
//   GET  /smart/decisions              decision log (accepted, rejected and hold)
//   GET  /smart/performance            per-strategy performance + status
//   POST /smart/validate               out-of-sample + walk-forward validation per strategy (stored)
//   POST /smart/strategies/:id/status  switch a strategy off / back on (back on = paper again, never straight to live)
import { Router } from 'express';
import { db } from '../db/index.js';
import { EXCHANGES, ex } from '../exchange/index.js';
import { getKlinesDeep } from '../exchange/binance.js';
import { fetchCandles } from '../exchange/index.js'; // eslint-disable-line import/no-duplicates
import { getSettings, updateSettings } from '../bot/safety.js';
import { evaluateRisk } from '../bot/riskEngine.js';
import { SMART_DEFAULTS, SMART_STRATEGY_ID, validateSmartConfig } from '../smart/config.js';
import { smartAnalyze, configFor } from '../smart/engine.js';
import { performance, recentDecisions, recordDecision, saveValidation, setDisabled, STATUS } from '../smart/tracker.js';
import { validate } from '../smart/backtest.js';
import { SMART_STRATEGY_META } from '../smart/strategies/index.js';
import { getTickers } from '../exchange/binance.js';
import { STABLES, baseAsset } from '../ai/util.js';
import { BOT_DEFAULTS, startBot } from '../bot/engine.js';
import { assertBotSlot } from '../billing/plans.js';
import { audit } from '../notify.js';

const EXCLUDE = /(UP|DOWN|BULL|BEAR)USDT$/; // leveraged tokens (same filter as the market scanner)

const r = Router();
const wrap = (fn) => (req, res) => fn(req, res).catch((err) => res.status(err.status && err.status < 600 && err.status !== 401 ? err.status : 500).json({ error: err.message }));
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const SYMBOL_RE = /^[A-Z0-9][A-Z0-9&-]{0,19}$/;
const INTERVALS = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'];
const sym = (s) => {
  const v = String(s || '').toUpperCase().trim();
  if (!SYMBOL_RE.test(v)) throw bad(`Invalid symbol: ${s}`);
  return v;
};
const intv = (s) => (INTERVALS.includes(s) ? s : '15m');
const exOf = (e) => (EXCHANGES[e] ? e : 'binance');
const uid = (req) => req.user._id;
r.use('/smart', (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please sign in' })));

// Live use of the Smart Selector needs at least one strategy validated out-of-sample AND on paper.
// (Even then the selector only lets VALIDATED strategies trade live - see smart/engine.js.)
export async function assertSmartLiveAllowed(user, bot) {
  if (bot.strategy !== SMART_STRATEGY_ID || bot.mode !== 'live') return;
  const perf = await performance(user._id, (await getSettings(user._id)).smart);
  const ok = perf.filter((s) => s.status === STATUS.VALIDATED);
  if (!ok.length) {
    throw bad(`Smart Strategy Selector runs on Paper first. Live needs a strategy that passed out-of-sample validation and has enough profitable paper trades: ${perf.map((s) => `${s.name}: ${s.note}`).join(' | ')}`);
  }
}

r.get('/smart/config', wrap(async (req, res) => {
  const s = await getSettings(uid(req));
  res.json({ defaults: SMART_DEFAULTS, overrides: s.smart || {}, effective: { ...SMART_DEFAULTS, ...(s.smart || {}) } });
}));

r.put('/smart/config', wrap(async (req, res) => {
  const body = req.body || {};
  const reset = body.reset === true;
  const patch = reset ? {} : validateSmartConfig({ ...((await getSettings(uid(req))).smart || {}), ...body });
  // updateSettings merges objects only for `risk`; `smart` is replaced as a whole on purpose.
  const saved = await updateSettings(uid(req), { smart: patch });
  res.json({ overrides: saved.smart || {}, effective: { ...SMART_DEFAULTS, ...(saved.smart || {}) } });
}));

r.post('/smart/scan', wrap(async (req, res) => {
  const b = req.body || {};
  const exchange = exOf(b.exchange);
  const interval = intv(b.interval);
  const symbols = [...new Set((Array.isArray(b.symbols) && b.symbols.length ? b.symbols : [b.symbol || 'BTCUSDT']).map(sym))].slice(0, 10);
  const mode = b.mode === 'live' ? 'live' : 'paper';
  const bots = await db.bots.find({ userId: uid(req) });
  const out = [];
  for (const symbol of symbols) {
    try {
      // An open bot position on this pair counts: the selector never proposes a duplicate entry.
      const held = (bots || []).find((x) => x.symbol === symbol && x.exchange === exchange && x.position);
      const signal = await smartAnalyze(symbol, interval, {
        exchange, userId: uid(req), mode, allowShort: Boolean(b.allowShort), explain: Boolean(b.explain),
        position: held ? { side: held.position.side || 'long' } : null,
      });
      let risk = null;
      if (signal.signal === 'LONG' || signal.signal === 'SHORT') {
        risk = await evaluateRisk(signal, { user: req.user, mode, exchange }).catch((err) => ({ decision: 'ERROR', error: err.message, rejectedBy: [err.message], gates: [] }));
      }
      await recordDecision(uid(req), signal.smart, { exchange, mode, risk, source: 'scan' }).catch(() => null);
      out.push({ symbol, signal: signal.signal, quality: signal.quality, probability: signal.probability, expectedReturnPct: signal.expectedReturnPct, smart: signal.smart, risk: risk && { decision: risk.decision, rejectedBy: risk.rejectedBy, gates: risk.gates, position: risk.position }, claude: signal.claude });
    } catch (err) {
      out.push({ symbol, error: err.message });
    }
  }
  res.json({ exchange, interval, mode, results: out });
}));

r.get('/smart/decisions', wrap(async (req, res) => {
  const symbol = req.query.symbol ? sym(req.query.symbol) : undefined;
  res.json(await recentDecisions(uid(req), { symbol, limit: Number(req.query.limit) || 50 }));
}));

r.get('/smart/performance', wrap(async (req, res) => {
  const s = await getSettings(uid(req));
  res.json(await performance(uid(req), s.smart));
}));

r.post('/smart/validate', wrap(async (req, res) => {
  const b = req.body || {};
  const exchange = exOf(b.exchange);
  const interval = intv(b.interval);
  const symbols = [...new Set((Array.isArray(b.symbols) && b.symbols.length ? b.symbols : ['BTCUSDT', 'ETHUSDT']).map(sym))].slice(0, 5);
  const count = Math.min(20000, Math.max(1500, Number(b.candles) || 5000));
  const cfg = { ...(await configFor(uid(req), exchange)), minQuoteVolume24h: 0 }; // history has no ticker; liquidity is checked live
  const canShort = Boolean(b.allowShort && ex(exchange).canShort);
  const reports = [];
  for (const symbol of symbols) {
    try {
      const raw = exchange === 'binance' ? await getKlinesDeep(symbol, interval, count) : await fetchCandles(exchange, symbol, interval, count);
      const candles = raw.slice(0, -1);
      if (candles.length < 1000) throw new Error(`Not enough history (${candles.length} candles)`);
      reports.push({ symbol, ...validate(candles, { symbol, interval, cfg, canShort, oosPct: 30, folds: 4 }) });
    } catch (err) {
      reports.push({ symbol, error: err.message });
    }
  }
  const ok = reports.filter((x) => !x.error);
  if (!ok.length) throw bad(`Validation failed: ${reports.map((x) => `${x.symbol}: ${x.error}`).join('; ')}`);
  // A strategy passes only if it passes on EVERY validated pair (pooled per-pair, never cherry-picked).
  const perStrategy = {};
  for (const id of Object.keys(SMART_STRATEGY_META)) {
    const rows = ok.map((x) => x.perStrategy[id]);
    const oos = rows.map((x) => x.outOfSample);
    const trades = oos.reduce((s, m) => s + m.trades, 0);
    const netR = oos.reduce((s, m) => s + m.netR, 0);
    perStrategy[id] = {
      passed: rows.every((x) => x.passed),
      reasons: rows.flatMap((x, k) => x.reasons.map((m) => `${ok[k].symbol}: ${m}`)),
      outOfSample: { trades, netR: +netR.toFixed(2), expectancyR: trades ? +(netR / trades).toFixed(3) : null, perPair: Object.fromEntries(ok.map((x, k) => [x.symbol, oos[k]])) },
      inSample: Object.fromEntries(ok.map((x) => [x.symbol, x.perStrategy[id].inSample])),
      walkForward: Object.fromEntries(ok.map((x) => [x.symbol, x.perStrategy[id].walkForward])),
    };
  }
  await saveValidation(uid(req), { perStrategy }, { symbols: ok.map((x) => x.symbol), interval, exchange, candles: count });
  res.json({ exchange, interval, candles: count, perStrategy, reports: reports.map((x) => (x.error ? x : { symbol: x.symbol, candles: x.candles, split: x.split, overall: x.overall, signals: x.signals, perStrategy: x.perStrategy })), note: 'Fees and slippage included; next-bar fills; higher timeframes use only completed bars. Past results do not guarantee future performance.' });
}));

// One click: a PAPER Smart Selector bot on each of the most liquid pairs (or the pairs given). On 1d a single pair
// trades about once a year, so the opportunities come from breadth - not from looser filters. The central risk
// engine still caps open positions, exposure and correlation across all of them. Never creates live bots.
r.post('/smart/deploy', wrap(async (req, res) => {
  const b = req.body || {};
  const exchange = exOf(b.exchange || 'binance');
  if (exchange !== 'binance') throw bad('One-click deploy is available for Binance spot');
  const interval = INTERVALS.includes(b.interval) ? b.interval : SMART_DEFAULTS.recommendedInterval;
  // Strategies with evidence on daily candles (2018-2026 backtests, 10 pairs): ema_trend was profitable on 10/10,
  // trend on 8/10; the Smart Selector is offered too so it can collect paper evidence.
  const DEPLOYABLE = ['ema_trend', 'trend', SMART_STRATEGY_ID];
  const strategy = DEPLOYABLE.includes(b.strategy) ? b.strategy : 'ema_trend';
  const count = Math.min(50, Math.max(1, Number(b.top) || 20));
  let symbols;
  if (Array.isArray(b.symbols) && b.symbols.length) symbols = [...new Set(b.symbols.map(sym))].slice(0, 50);
  else {
    const all = await getTickers();
    symbols = all
      .filter((t) => t.symbol.endsWith('USDT') && !EXCLUDE.test(t.symbol) && !STABLES.has(t.symbol.slice(0, -4)) && t.volume >= SMART_DEFAULTS.minQuoteVolume24h * 10)
      .sort((x, y) => y.volume - x.volume)
      .slice(0, count)
      .map((t) => t.symbol);
  }
  const existing = await db.bots.find({ userId: uid(req) });
  const settings = await getSettings(uid(req));
  const created = [];
  const skipped = [];
  for (const symbol of symbols) {
    if (existing.some((x) => x.symbol === symbol && x.strategy === strategy && x.exchange === exchange)) { skipped.push({ symbol, reason: `already has a ${strategy} bot` }); continue; }
    try {
      await assertBotSlot(req.user);
    } catch (err) {
      skipped.push({ symbol, reason: err.message });
      break; // plan limit reached: the rest would fail the same way
    }
    const bot = await db.bots.insert({
      ...BOT_DEFAULTS, exchange, symbol, interval, strategy, mode: 'paper',
      riskPct: Math.min(1, Number(b.riskPct) || 0.5), // many bots share one account: smaller risk per trade
      name: `${baseAsset(symbol)} ${strategy === SMART_STRATEGY_ID ? 'Smart' : strategy === 'ema_trend' ? 'EMA Trend' : 'AI Trend'} ${interval}`,
      userId: uid(req), status: 'stopped', position: null, stats: { trades: 0, wins: 0, pnl: 0 },
    });
    if (b.start !== false && settings.tradingEnabled) {
      await db.bots.update(bot._id, { status: 'running', lastCandleTime: null, pausedReason: null, reenter: false });
      startBot(bot._id);
    }
    created.push({ _id: bot._id, symbol, interval });
  }
  await audit(uid(req), 'smart.deploy', { exchange, interval, strategy, created: created.length }, req);
  res.json({ mode: 'paper', interval, strategy, created, skipped, started: b.start !== false && settings.tradingEnabled });
}));

r.post('/smart/strategies/:id/status', wrap(async (req, res) => {
  const id = req.params.id;
  if (!SMART_STRATEGY_META[id]) throw bad('Unknown smart strategy', 404);
  await setDisabled(uid(req), id, req.body?.enabled === false);
  const s = await getSettings(uid(req));
  res.json((await performance(uid(req), s.smart)).find((x) => x.strategy === id));
}));

export default r;
