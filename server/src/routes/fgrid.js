// Futures Grid API (Binance-style grid on USD-M perpetuals). Every route is scoped to the signed-in user.
//   POST /fgrid/plan      preview: levels, step, profit per grid, density, quantity per grid, liquidation check
//   POST /fgrid/suggest   suggested range / grids / leverage from recent volatility
//   POST /fgrid/backtest  replay the grid on past candles (fees, slippage, trailing, liquidation; no funding)
//   POST /fgrid/bots      create (and by default start) a Futures Grid bot, paper or live
//   GET  /fgrid/bots      your Futures Grid bots with their grid state
import { Router } from 'express';
import { db } from '../db/index.js';
import { ex } from '../exchange/index.js';
import { TAKER_FEE, mmrOf, symbolOf } from '../exchange/bperp.js';
import { planGrid, initGridState, backtestFuturesGrid, FG_LIMITS } from '../bot/futuresGrid.js';
import { startBot } from '../bot/engine.js';
import { getSettings } from '../bot/safety.js';
import { assertFeature, assertBotSlot } from '../billing/plans.js';
import { audit } from '../notify.js';
import { baseAsset } from '../ai/util.js';

const r = Router();
const EXCHANGE = 'bperp';
const wrap = (fn) => (req, res) => fn(req, res).catch((err) => res.status(err.status && err.status < 600 && err.status !== 401 ? err.status : 500).json({ error: err.message }));
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const uid = (req) => req.user._id;
const sym = (s) => {
  const v = String(s || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{2,20}$/.test(v)) throw bad(`Invalid symbol: ${s}`);
  return v;
};
r.use('/fgrid', (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please sign in' })));

async function market(symbol) {
  const info = await symbolOf(symbol);
  if (!info) throw bad(`${symbol} is not a Binance USD-M perpetual`);
  const price = await ex(EXCHANGE).getPrice(symbol);
  return { info, price };
}

const paramsOf = (b) => ({
  lower: Number(b.lower), upper: Number(b.upper), grids: Number(b.grids), mode: b.gridMode || 'arithmetic', direction: b.direction || 'long',
  leverage: Number(b.leverage) || 1, investment: Number(b.investment),
});
const optsOf = (b) => ({
  trailing: Boolean(b.trailing), trailLimit: Number(b.trailLimit) || 0, stopLossPrice: Number(b.stopLossPrice) || 0, takeProfitPrice: Number(b.takeProfitPrice) || 0,
});
function checkOpts(o, plan) {
  const short = plan.direction === 'short';
  if (o.stopLossPrice && (short ? o.stopLossPrice <= plan.price : o.stopLossPrice >= plan.price)) throw bad(`Stop-loss must be ${short ? 'above' : 'below'} the current price`);
  if (o.takeProfitPrice && (short ? o.takeProfitPrice >= plan.price : o.takeProfitPrice <= plan.price)) throw bad(`Take-profit must be ${short ? 'below' : 'above'} the current price`);
  if (o.trailLimit && (short ? o.trailLimit >= plan.lower : o.trailLimit <= plan.upper)) throw bad(`Trailing limit must be ${short ? 'below the lower' : 'above the upper'} price`);
}

async function planFor(body) {
  const symbol = sym(body.symbol || 'BTCUSDT');
  const { info, price } = await market(symbol);
  const plan = planGrid({ ...paramsOf(body), price, feeRate: TAKER_FEE, mmr: mmrOf(symbol), minNotional: info.minNotional });
  return { symbol, info, plan };
}

r.post('/fgrid/plan', wrap(async (req, res) => {
  const { symbol, plan } = await planFor(req.body || {});
  res.json({ symbol, ...plan, levels: plan.levels?.length > 120 ? undefined : plan.levels });
}));

// Suggestion from the last 30 days of 4h candles: range = 5th..95th percentile of closes widened to include the
// current price, grids so one step earns about 0.8% before fees, leverage at most 2x and inside the safe limit.
r.post('/fgrid/suggest', wrap(async (req, res) => {
  const b = req.body || {};
  const symbol = sym(b.symbol || 'BTCUSDT');
  const { info, price } = await market(symbol);
  const candles = await ex(EXCHANGE).getKlinesDeep(symbol, '4h', 180);
  const closes = candles.map((c) => c.close).sort((x, y) => x - y);
  const q = (p) => closes[Math.floor(p * (closes.length - 1))];
  const round = (v) => +(Math.round(v / info.tickSize) * info.tickSize).toFixed(Math.max(0, Math.round(-Math.log10(info.tickSize))));
  const lower = round(Math.min(q(0.05), price * 0.97));
  const upper = round(Math.max(q(0.95), price * 1.03));
  const stepPct = 0.8;
  const grids = Math.max(FG_LIMITS.minGrids, Math.min(150, Math.floor(Math.log(upper / lower) / Math.log(1 + stepPct / 100))));
  const direction = b.direction === 'short' ? 'short' : 'long';
  const investment = Number(b.investment) || 100;
  const probe = planGrid({ lower, upper, grids, mode: 'geometric', direction, leverage: 1, investment, price, feeRate: TAKER_FEE, mmr: mmrOf(symbol) });
  const leverage = Math.max(1, Math.min(2, Math.floor(probe.maxSafeLeverage || 1)));
  // Every grid order must clear the exchange minimum notional (with 10% headroom): fewer grids if needed.
  const maxGrids = Math.floor((investment * leverage) / (info.minNotional * 1.1));
  if (maxGrids < FG_LIMITS.minGrids) throw bad(`Investment too small for ${symbol}: at ${leverage}x it needs at least ${Math.ceil((FG_LIMITS.minGrids * info.minNotional * 1.1) / leverage)} USDT (Binance minimum order ${info.minNotional} USDT)`);
  const fitGrids = Math.min(grids, maxGrids);
  res.json({ symbol, price, lower, upper, grids: fitGrids, gridMode: 'geometric', direction, leverage, investment, trailing: direction === 'long', basis: `30 days of 4h candles: 5th-95th percentile range, ~${(((upper / lower) ** (1 / fitGrids) - 1) * 100).toFixed(2)}% per grid, leverage inside the safe limit (max 2x)${fitGrids < grids ? ', grids reduced to fit the exchange minimum order' : ''}` });
}));

// Backtest. By default the range is anchored to the first candle (same lower/upper distance from price as now),
// so a range set around today's price can be tested on the past period.
r.post('/fgrid/backtest', wrap(async (req, res) => {
  const b = req.body || {};
  const symbol = sym(b.symbol || 'BTCUSDT');
  const interval = ['1m', '5m', '15m', '1h', '4h'].includes(b.interval) ? b.interval : '15m';
  const days = Math.min(365, Math.max(1, Number(b.days) || 30));
  const perDay = { '1m': 1440, '5m': 288, '15m': 96, '1h': 24, '4h': 6 }[interval];
  const n = Math.min(20000, days * perDay);
  const { info, price } = await market(symbol);
  const candles = await ex(EXCHANGE).getKlinesDeep(symbol, interval, n);
  if (candles.length < 20) throw bad('Not enough history for this symbol');
  const p = { ...paramsOf(b), ...optsOf(b) };
  const anchor = b.anchor !== 'absolute';
  const k = anchor ? candles[0].open / price : 1;
  if (anchor) {
    p.lower *= k;
    p.upper *= k;
    for (const key of ['stopLossPrice', 'takeProfitPrice', 'trailLimit']) if (p[key]) p[key] *= k;
  }
  const result = backtestFuturesGrid(candles, { ...p, feeRate: TAKER_FEE, slippageBps: 2, mmr: mmrOf(symbol), minNotional: info.minNotional });
  if (!result.ok) throw bad(result.errors.join('; '));
  const step = Math.max(1, Math.floor(result.equity.length / 300));
  res.json({
    symbol, interval, days, candles: candles.length, anchored: anchor, scale: k,
    from: candles[0].time, to: candles.at(-1).time,
    summary: result.summary,
    plan: { ...result.plan, levels: undefined },
    equity: result.equity.filter((_, i) => i % step === 0 || i === result.equity.length - 1),
    trades: result.trades.slice(-100),
    note: 'Fees 0.05% taker + 2 bps slippage per fill; funding payments are not included. Past results do not guarantee future returns.',
  });
}));

r.post('/fgrid/bots', wrap(async (req, res) => {
  const b = req.body || {};
  const mode = b.mode === 'live' ? 'live' : 'paper';
  const { symbol, plan } = await planFor(b);
  if (!plan.ok) throw bad(plan.errors.join('; '));
  if (plan.liqInsideRange && !b.acceptLiquidationRisk) throw bad(`${plan.warnings.find((w) => /Liquidation/.test(w))} Tick "I accept the liquidation risk" to create it anyway.`);
  const opts = optsOf(b);
  checkOpts(opts, plan);
  await assertBotSlot(req.user);
  if (mode === 'live') await assertFeature(req.user, 'liveTrading');
  // One-way position mode: two bots on the same perpetual would net each other's position.
  const clash = (await db.bots.find({ userId: uid(req), exchange: EXCHANGE, symbol, mode })).find((x) => x.status === 'running' || x.position);
  if (clash) throw bad(`"${clash.name}" already trades ${symbol} futures (${mode}). Stop it and close its position first - one bot per perpetual.`);
  const fgrid = initGridState(plan, opts);
  const name = String(b.name || `${baseAsset(symbol)} Futures Grid ${plan.direction === 'short' ? 'Short' : 'Long'}`).slice(0, 60);
  const bot = await db.bots.insert({
    name, exchange: EXCHANGE, symbol, interval: '1m', strategy: 'futures_grid', mode, leverage: plan.leverage, fgrid,
    userId: uid(req), status: 'stopped', position: null, stats: { trades: 0, wins: 0, pnl: 0 },
  });
  await audit(uid(req), 'bot.create', { name: bot.name, mode, exchange: EXCHANGE, strategy: 'futures_grid' }, req);
  if (b.autoStart !== false && (await getSettings(uid(req))).tradingEnabled) {
    const started = await db.bots.update(bot._id, { status: 'running', pausedReason: null });
    startBot(bot._id);
    await audit(uid(req), 'bot.start', { name: bot.name, mode }, req);
    return res.json(started);
  }
  res.json(bot);
}));

// Card data for one grid bot: ROI / PNL (realized + unrealized + funding), matched trades (24h / total), runtime.
async function gridSummary(x, px, { owner = true } = {}) {
  const g = x.fgrid || {};
  const unrealized = px && x.position ? (g.direction === 'short' ? x.position.qty * (x.position.entry - px) : x.position.qty * (px - x.position.entry)) : 0;
  const funding = g.funding || 0;
  const totalPnl = (x.stats?.pnl || 0) + unrealized + funding;
  const since = Date.now() - 24 * 3600 * 1000;
  const recent = await db.trades.find({ botId: x._id }, { sort: { time: -1 }, limit: 2000 });
  const matched24h = recent.filter((t) => t.time >= since).reduce((s, t) => s + (Number(t.matched) || 0), 0);
  const out = {
    _id: x._id, name: x.name, symbol: x.symbol, mode: x.mode, status: x.status, pausedReason: x.pausedReason, createdAt: x.createdAt, price: px,
    direction: g.direction, lower: g.lower, upper: g.upper, grids: g.grids, gridType: g.mode, leverage: g.leverage, investment: g.investment,
    trailing: g.trailing, trailLimit: g.trailLimit, stopLossPrice: g.stopLossPrice, takeProfitPrice: g.takeProfitPrice, startedAt: g.startedAt,
    matched: g.matched || 0, matched24h, gridProfit: g.gridProfit || 0, shifts: g.shifts || 0, openCells: (g.cells || []).filter((c) => c.filled).length,
    position: x.position, realized: x.stats?.pnl || 0, unrealized, funding, totalPnl, roiPct: g.investment ? (totalPnl / g.investment) * 100 : 0,
    density: g.grids && g.lower ? g.grids / (((g.upper - g.lower) / g.lower) * 100) : null, shared: Boolean(g.shared),
  };
  if (!owner) {
    // Shared listing: no account data, no bot id of someone else's account beyond the listing id, no live/paper amounts.
    delete out.name; delete out.position; delete out.pausedReason;
  }
  return out;
}
async function pricesOf(bots) {
  const prices = {};
  for (const s of new Set(bots.map((x) => x.symbol))) prices[s] = await ex(EXCHANGE).getPrice(s).catch(() => null);
  return prices;
}

r.get('/fgrid/bots', wrap(async (req, res) => {
  const bots = await db.bots.find({ userId: uid(req), strategy: 'futures_grid' }, { sort: { createdAt: -1 } });
  const prices = await pricesOf(bots);
  res.json(await Promise.all(bots.map((x) => gridSummary(x, prices[x.symbol]))));
}));

async function ownGrid(req) {
  const bot = await db.bots.findOne({ _id: req.params.id });
  if (!bot || bot.userId !== uid(req) || bot.strategy !== 'futures_grid') throw bad('Grid bot not found', 404);
  return bot;
}

// Detail for the Bot Preview chart: grid levels, the bot's fills (chart markers) and the PNL-over-time series.
r.get('/fgrid/bots/:id', wrap(async (req, res) => {
  const bot = await ownGrid(req);
  const g = bot.fgrid || {};
  const px = await ex(EXCHANGE).getPrice(bot.symbol).catch(() => null);
  const trades = await db.trades.find({ botId: bot._id }, { sort: { time: -1 }, limit: 1000 });
  res.json({
    ...(await gridSummary(bot, px)),
    levels: g.levels || [],
    cells: (g.cells || []).map((c) => ({ filled: c.filled, entry: c.entry })),
    trades: trades.reverse().map((t) => ({ time: t.time, side: t.side, price: t.price, qty: t.qty, pnl: t.pnl, reason: t.reason, matched: t.matched || 0, liquidation: Boolean(t.liquidation) })),
    pnlHistory: g.pnlHistory || [],
  });
}));

// Share a grid's settings and results (no amounts of your account) so others can copy it.
r.post('/fgrid/bots/:id/share', wrap(async (req, res) => {
  const bot = await ownGrid(req);
  const shared = Boolean(req.body?.shared);
  await db.bots.update(bot._id, { fgrid: { ...bot.fgrid, shared } });
  await audit(uid(req), shared ? 'fgrid.share' : 'fgrid.unshare', { name: bot.name }, req);
  res.json({ shared });
}));

// Copy-bot listing: shared grids of every user, best ROI first (results, not a promise of future returns).
r.get('/fgrid/public', wrap(async (req, res) => {
  const bots = (await db.bots.find({ strategy: 'futures_grid' })).filter((x) => x.fgrid?.shared && x.fgrid?.started);
  const prices = await pricesOf(bots);
  const rows = await Promise.all(bots.map((x) => gridSummary(x, prices[x.symbol], { owner: x.userId === uid(req) })));
  res.json(rows.map((r0) => ({ ...r0, mine: bots.find((b) => b._id === r0._id)?.userId === uid(req) })).sort((a, b) => b.roiPct - a.roiPct).slice(0, 100));
}));

// Candles for the Bot Preview chart (Binance USD-M intervals; Binance futures has no 1s candles).
const CHART_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d', '1w', '1M'];
r.get('/fgrid/candles', wrap(async (req, res) => {
  const symbol = sym(req.query.symbol);
  const interval = CHART_INTERVALS.includes(req.query.interval) ? req.query.interval : '15m';
  const limit = Math.min(1500, Math.max(50, Number(req.query.limit) || 500));
  res.json(await ex(EXCHANGE).getKlines(symbol, interval, limit));
}));

export default r;
