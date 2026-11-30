// Smart Strategy Selector - live entry point.
// Fetches the primary + higher timeframes (cached), runs the deterministic selector, attaches an honest probability
// from this pair's own replayed history, and returns a signal in the SAME shape analyze() returns, so the existing
// bot engine, central risk engine, signal store, journal and UI work unchanged.
import { fetchCandles, ex, symbolInfo } from '../exchange/index.js';
import { getKlinesDeep } from '../exchange/binance.js';
import { TF_SEC } from '../ai/models.js';
import { getSettings } from '../bot/safety.js';
import { smartConfig, SMART_STRATEGY_ID } from './config.js';
import { featuresFor, quoteVolume24h } from './features.js';
import { selectStrategy, formatDecision } from './selector.js';
import { replay } from './backtest.js';
import { strategyStatuses, STATUS } from './tracker.js';
import { explain } from './ai.js';
import { SMART_REGIMES } from './regime.js';

const candleCache = new Map(); // `${exchange}:${symbol}:${tf}` -> { at, candles }
const CANDLE_TTL_MS = 60000;
const historyCache = new Map(); // `${exchange}:${symbol}:${interval}:${cfgKey}` -> { at, stats }
const HISTORY_TTL_MS = 6 * 3600e3;
const HISTORY_BARS = 2000;

async function closedCandles(exchange, symbol, tf, n = 500) {
  const key = `${exchange}:${symbol}:${tf}`;
  const hit = candleCache.get(key);
  if (hit && Date.now() - hit.at < CANDLE_TTL_MS) return hit.candles;
  const raw = await fetchCandles(exchange, symbol, tf, n);
  const candles = raw.slice(0, -1); // completed candles only
  candleCache.set(key, { at: Date.now(), candles });
  return candles;
}

// User overrides + the exchange's own cost model (NSE etc. bring fees / slippage / spread).
export async function configFor(userId, exchange = 'binance') {
  const settings = userId ? await getSettings(userId).catch(() => null) : null;
  const cfg = smartConfig(settings?.smart);
  const costs = ex(exchange).costs;
  if (costs) Object.assign(cfg, { feeRate: costs.feeRate ?? cfg.feeRate, slippageBps: costs.slippageBps ?? cfg.slippageBps, spreadBps: costs.spreadBps ?? cfg.spreadBps });
  return cfg;
}

// Empirical record of each (strategy, side) on this pair, from replaying the selector over its history.
async function historyStats(exchange, symbol, interval, candles, cfg, canShort) {
  const cfgKey = JSON.stringify([cfg.minRR, cfg.maxCostShareOfStop, cfg.targetRR, cfg.requireRetest, cfg.breakEvenAtR, cfg.trailAtr, cfg.partialEnabled, cfg.feeRate, cfg.slippageBps, canShort]);
  const key = `${exchange}:${symbol}:${interval}:${cfgKey}`;
  const hit = historyCache.get(key);
  if (hit && Date.now() - hit.at < HISTORY_TTL_MS) return hit.stats;
  let hist = candles;
  if (exchange === 'binance') {
    const deep = await getKlinesDeep(symbol, interval, HISTORY_BARS).catch(() => null);
    if (deep && deep.length > candles.length) hist = deep.slice(0, -1);
  }
  const { trades } = replay(hist, { symbol, interval, cfg: { ...cfg, minQuoteVolume24h: 0 }, canShort });
  const stats = {};
  for (const t of trades) {
    const s = (stats[`${t.strategy}:${t.side}`] ||= { trades: 0, wins: 0, netR: 0 });
    s.trades++;
    if (t.netR > 0) s.wins++;
    s.netR += t.netR;
  }
  for (const s of Object.values(stats)) s.expectancyR = s.netR / s.trades;
  historyCache.set(key, { at: Date.now(), stats, bars: hist.length });
  return stats;
}

function grade(edgeR, samples, provenNegative) {
  if (provenNegative) return 'D';
  if (edgeR >= 0.35 && samples >= 20) return 'A';
  if (edgeR >= 0.15 && samples >= 10) return 'B';
  if (edgeR > 0) return 'C';
  return 'D';
}

/**
 * Same contract as analyze(symbol, interval, opts). Extra opts: userId, mode ('paper' | 'live'), explain (await AI).
 */
export async function smartAnalyze(symbol, interval, opts = {}) {
  const { exchange = 'binance', userId = null, mode = 'paper', position = null, useClaude = false } = opts;
  const canShort = Boolean(opts.allowShort && ex(exchange).canShort);
  const cfg = await configFor(userId, exchange);
  const candles = opts.candles || (await closedCandles(exchange, symbol, interval, 500));
  const price = opts.price ?? candles[candles.length - 1].close;
  const i = candles.length - 1;
  const f = featuresFor(`${exchange}:${symbol}:${interval}`, candles, opts.ind);

  // Higher timeframes: the exchange's own candles; if one cannot be fetched, the selector simply has one fewer
  // confirmation (noted in the decision) - it never blocks the scan.
  const baseSec = TF_SEC[interval];
  const intervals = ex(exchange).intervals || [];
  const higher = cfg.timeframes.filter((tf) => TF_SEC[tf] > baseSec && intervals.includes(tf));
  const notes = [];
  const tfs = [{ interval, f, i }];
  await Promise.all(higher.map(async (tf) => {
    try {
      const c = await closedCandles(exchange, symbol, tf, 300);
      if (c.length >= 80) tfs.push({ interval: tf, f: featuresFor(`${exchange}:${symbol}:${tf}`, c), i: c.length - 1 });
    } catch (err) {
      notes.push(`${tf} data unavailable (${err.message})`);
    }
  }));
  const rest = tfs.slice(1).sort((a, b) => TF_SEC[a.interval] - TF_SEC[b.interval]); // primary stays first
  tfs.splice(1, rest.length, ...rest);

  const info = await symbolInfo(exchange, symbol).catch(() => null);
  const statuses = userId ? await strategyStatuses(userId, cfg).catch(() => ({})) : {};
  // Paper: everything but underperforming / disabled strategies. Live: ONLY strategies validated out-of-sample
  // AND on paper - a new or unproven strategy can never trade real money automatically.
  const blockedStatuses = mode === 'live' ? [STATUS.PAPER, STATUS.UNDERPERFORMING, STATUS.DISABLED] : [STATUS.UNDERPERFORMING, STATUS.DISABLED];
  const decision = selectStrategy({
    symbol, interval, tfs, cfg, canShort, position, strategyStatus: statuses, blockedStatuses,
    tickSize: info?.tickSize || 0, intervalSec: baseSec, quoteVolume24h: quoteVolume24h(f, i, baseSec),
  });
  if (notes.length) decision.notes = notes;

  // ---- Probability: shrunk empirical win rate of this strategy + side on this pair ----
  let probability = null;
  let samples = 0;
  let expectedReturnPct = 0;
  let edgeR = 0;
  let quality = 'D';
  let baseRate = null;
  let hist = null;
  const eco = decision.economics;
  if (decision.selected && eco && decision.candidate) {
    const side = decision.candidate.split(' ')[0];
    const stats = await historyStats(exchange, symbol, interval, candles, cfg, canShort).catch(() => ({}));
    hist = stats[`${decision.selected.strategy}:${side}`] || { trades: 0, wins: 0, expectancyR: 0 };
    samples = hist.trades;
    const riskNet = eco.riskPct + eco.costPct;
    const rewardNet = eco.rewardPct - eco.costPct;
    const pBreakEven = riskNet / (riskNet + rewardNet);
    // Prior = break-even + a small exploration margin, weighted like 10 trades; real history takes over as it grows.
    const prior = Math.min(0.95, pBreakEven + cfg.explorationPriorPct / 100);
    const K = 10;
    probability = (hist.wins + K * prior) / (samples + K);
    baseRate = samples ? hist.wins / samples : null;
    expectedReturnPct = probability * rewardNet - (1 - probability) * riskNet;
    edgeR = expectedReturnPct / eco.riskPct;
    const provenNegative = samples >= cfg.minSamplesForProbability && hist.expectancyR <= 0;
    quality = grade(edgeR, samples, provenNegative);
    if (provenNegative && decision.decision === 'ACCEPTED') {
      decision.decision = 'REJECTED';
      decision.signal = 'HOLD';
      decision.reason = `${decision.selected.name} has lost money on ${symbol} ${interval} historically (${samples} replayed trades, ${hist.expectancyR.toFixed(2)}R per trade)`;
      decision.nextAction = 'Wait for a setup from a strategy with a positive record on this pair';
    }
  }

  // ---- Optional AI layer: explanation only, cached; the bot never waits for it ----
  let ai = null;
  if (useClaude || opts.explain) ai = await explain(decision, { ttlMin: cfg.aiTtlMin, wait: Boolean(opts.explain) }).catch(() => null);

  const meta = SMART_REGIMES[decision.regime.name];
  const sig = decision.signal === 'LONG' || decision.signal === 'SHORT' ? decision.signal : decision.signal === 'EXIT' ? 'EXIT' : 'WAIT';
  const dir = sig === 'SHORT' ? -1 : 1;
  const ind = decision.indicators;
  const score = sig === 'LONG' ? decision.confidence : sig === 'SHORT' ? -decision.confidence : sig === 'EXIT' ? (position?.side === 'short' ? 50 : -50) : 0;
  const reasons = [decision.reason, ...(decision.nextAction && sig === 'WAIT' ? [`Next: ${decision.nextAction}`] : []), ...(decision.notes || [])];
  const strategyUsed = decision.selected?.strategy || SMART_STRATEGY_ID;

  return {
    symbol, interval, exchange, time: Date.now(), price,
    strategy: SMART_STRATEGY_ID, strategyUsed, strategyName: decision.selected ? `Smart: ${decision.selected.name}` : 'Smart: stand aside',
    signal: sig, side: sig === 'SHORT' ? 'short' : 'long',
    action: sig === 'LONG' ? 'BUY' : sig === 'SHORT' ? 'SELL' : sig === 'EXIT' ? (position?.side === 'short' ? 'BUY' : 'SELL') : 'HOLD',
    score, confidence: decision.confidence,
    probability: probability === null ? 0.5 : +probability.toFixed(4),
    probabilitySamples: samples, baseRate: baseRate === null ? null : +baseRate.toFixed(4),
    expectedReturnPct: +expectedReturnPct.toFixed(3),
    // Sizing uses the stop distance PLUS costs, so a stopped-out trade loses no more than the planned risk.
    expectedRiskPct: eco ? +(eco.riskPct + eco.costPct).toFixed(3) : 0,
    rewardPct: eco ? eco.rewardPct : 0,
    rr: eco ? eco.netRR : 0,
    edgeR: +edgeR.toFixed(3),
    quality,
    stopLoss: decision.stopLoss ?? +(price - dir * 2 * (ind.atr || price * 0.01)).toFixed(8),
    takeProfit: decision.takeProfit ?? +(price + dir * 3 * (ind.atr || price * 0.01)).toFixed(8),
    atr: ind.atr,
    regime: {
      name: meta.legacy, // the platform's regime vocabulary (risk engine, auto mode, grid) keeps working
      smart: decision.regime.name, label: decision.regime.label, status: decision.marketStatus,
      confidence: decision.regime.confidence,
      metrics: { adx: ind.adx, atrPct: ind.atrPct, atrPercentile: ind.atrPercentile, bbWidthPercentile: ind.bbWidthPercentile, volRatio: ind.volumeRatio },
      description: decision.regime.reasons.join('. '), recommended: decision.selected?.name || 'Stand aside',
    },
    models: {}, components: {}, weights: {},
    drivers: [], reasons,
    indicators: { ...ind },
    levels: null, patterns: [], orderFlow: null, futures: null, news: null, sentiment: null,
    claude: ai?.text ? { available: true, explanation: ai.text, cached: Boolean(ai.cached) } : ai,
    smart: { ...decision, mode, history: hist && { trades: hist.trades, wins: hist.wins, expectancyR: +(hist.expectancyR || 0).toFixed(3) }, text: formatDecision(decision), ai: ai?.text || null, feeRate: cfg.feeRate, slippageBps: cfg.slippageBps,
      management: { breakEvenAtR: cfg.breakEvenAtR, trailAtr: cfg.trailAtr, partialEnabled: cfg.partialEnabled, partialAtR: cfg.partialAtR, partialPct: cfg.partialPct } },
  };
}
