// Smart Selector replay / backtest.
// Replays the exact live decision code (selectStrategy) bar by bar over history, with next-bar fills, fees,
// slippage, break-even, optional partial exits and the ATR trailing stop. Higher timeframes are resampled from the
// primary candles and only their COMPLETED bars are visible, so no bar ever sees its own future.
// Used for: (1) the empirical win rate behind live probabilities, (2) in-sample / out-of-sample and
// walk-forward validation that gates strategy promotion.
import { resample, TF_SEC } from '../ai/models.js';
import { buildFeatures } from './features.js';
import { selectStrategy } from './selector.js';
import { roundTripCost } from './config.js';
import { SMART_STRATEGIES, strategyName } from './strategies/index.js';

const WARMUP = 210; // EMA 200 + percentile warm-up

// Higher-timeframe feature packs resampled from the primary candles.
export function buildHigherTfs(candles, interval, timeframes) {
  const baseSec = TF_SEC[interval];
  return (timeframes || [])
    .filter((tf) => TF_SEC[tf] > baseSec && TF_SEC[tf] % baseSec === 0)
    .map((tf) => {
      const { htf, htfIndex } = resample(candles, baseSec, TF_SEC[tf]);
      return htf.length >= 60 ? { interval: tf, f: buildFeatures(htf), index: htfIndex } : null;
    })
    .filter(Boolean);
}

/**
 * @param candles  closed candles, oldest first
 * @param opts     { interval, cfg, canShort, from, to, strategies (ids to allow, default all) }
 * @returns { trades, decisions: { [strategy]: signalCount } }
 */
export function replay(candles, opts) {
  const { interval, cfg, canShort = false } = opts;
  const f = opts.pre?.f || buildFeatures(candles);
  const higher = opts.pre?.higher || buildHigherTfs(candles, interval, cfg.timeframes);
  const costHalf = roundTripCost(cfg) / 2; // fee + slippage per side, as a fraction of price
  const from = Math.max(WARMUP, opts.from ?? 0);
  const to = Math.min(candles.length - 1, opts.to ?? candles.length - 1);
  const allowed = opts.strategies ? new Set(opts.strategies) : null;
  const strategyStatus = allowed ? Object.fromEntries(SMART_STRATEGIES.map((s) => [s.meta.id, allowed.has(s.meta.id) ? 'ACTIVE' : 'DISABLED'])) : {};
  const trades = [];
  const signals = {};
  let pos = null;
  let pending = null;

  for (let i = from; i <= to; i++) {
    const bar = candles[i];
    // 1. Fill an order decided at the previous close at this bar's open.
    if (pending && !pos) {
      const dir = pending.side === 'SHORT' ? -1 : 1;
      const entry = bar.open;
      const slDist = Math.abs(pending.entry - pending.stopLoss);
      const tpDist = Math.abs(pending.takeProfit - pending.entry);
      pos = {
        ...pending, dir, entry, entryBar: i, entryTime: bar.time,
        stop: entry - dir * slDist, initialStop: entry - dir * slDist, risk: slDist,
        runner: pending.exitMode === 'runner',
        target: pending.exitMode === 'runner' ? null : entry + dir * tpDist, // runner: no fixed target
        best: entry, remaining: 1, realizedR: 0, beDone: false, partialDone: false,
      };
      pending = null;
    }
    // 2. Manage the open position on this bar (stop checked before target: conservative).
    const exitAt = (price, reason) => {
      const grossR = ((price - pos.entry) * pos.dir) / pos.risk;
      const costR = (2 * costHalf * pos.entry) / pos.risk;
      const netR = pos.realizedR + pos.remaining * grossR - costR;
      trades.push({
        strategy: pos.strategy, regime: pos.regime, side: pos.side, entryTime: pos.entryTime, exitTime: bar.time,
        entry: pos.entry, exit: price, bars: i - pos.entryBar, reason, netR: +netR.toFixed(4),
        pnlPct: +(netR * (pos.risk / pos.entry) * 100).toFixed(4), costR: +costR.toFixed(4), plannedRR: pos.netRR,
      });
      pos = null;
    };
    // An exit decided at the previous close (EXIT signal: trend ended / strong reversal) fills at this open.
    if (pos?.exitNext) exitAt(bar.open, pos.exitNext);
    if (pos) {
      const { dir } = pos;
      const adverse = dir > 0 ? bar.low : bar.high;
      const favorable = dir > 0 ? bar.high : bar.low;
      if ((adverse - pos.stop) * dir <= 0) exitAt(dir > 0 ? Math.min(bar.open, pos.stop) : Math.max(bar.open, pos.stop), pos.stop !== pos.initialStop ? (pos.beDone ? 'Break-even / trailing stop' : 'Trailing stop') : 'Stop-loss');
      else if (pos.target !== null && (favorable - pos.target) * dir >= 0) exitAt(pos.target, 'Take-profit');
      if (pos) {
        // Partial booking, break-even and trailing use this bar's extreme; they apply from the NEXT bar on.
        pos.best = dir > 0 ? Math.max(pos.best, bar.high) : Math.min(pos.best, bar.low);
        const runR = ((pos.best - pos.entry) * dir) / pos.risk;
        if (cfg.partialEnabled && !pos.partialDone && runR >= cfg.partialAtR) {
          const share = cfg.partialPct / 100;
          pos.realizedR += share * cfg.partialAtR;
          pos.remaining -= share;
          pos.partialDone = true;
        }
        const beAt = pos.runner ? cfg.runnerBreakEvenAtR : cfg.breakEvenAtR;
        if (beAt > 0 && !pos.beDone && runR >= beAt) {
          const be = pos.entry + dir * 2 * costHalf * pos.entry;
          if ((be - pos.stop) * dir > 0) pos.stop = be;
          pos.beDone = true;
        }
        const atr = f.atr[i];
        const trailW = pos.runner ? cfg.runnerTrailAtr : cfg.trailAtr;
        if (trailW > 0 && atr) {
          const trail = pos.best - dir * trailW * atr;
          if ((trail - pos.stop) * dir > 0) pos.stop = trail; // only ever tightens
        }
      }
    }
    if (i === to) break;
    // 3. Decide at this bar's close. With a position open the selector only manages it (EXIT or hold), exactly as live.
    if (pending) continue;
    const tfs = [{ interval, f, i }, ...higher.map((h) => ({ interval: h.interval, f: h.f, i: h.index[i] })).filter((t) => t.i >= 60)];
    if (pos) {
      const m = selectStrategy({ symbol: opts.symbol || '', interval, tfs, cfg, canShort, strategyStatus, intervalSec: TF_SEC[interval], position: { side: pos.dir > 0 ? 'long' : 'short', exitMode: pos.runner ? 'runner' : 'target' } });
      if (m.signal === 'EXIT') pos.exitNext = m.reason;
      continue;
    }
    const d = selectStrategy({ symbol: opts.symbol || '', interval, tfs, cfg, canShort, strategyStatus, intervalSec: TF_SEC[interval] });
    if (d.selected && (d.decision === 'ACCEPTED' || d.decision === 'REJECTED')) signals[d.selected.strategy] = (signals[d.selected.strategy] || 0) + 1;
    if (d.signal === 'LONG' || d.signal === 'SHORT') {
      pending = { side: d.signal, strategy: d.selected.strategy, regime: d.regime.name, entry: d.entry, stopLoss: d.stopLoss, takeProfit: d.takeProfit, netRR: d.economics?.netRR, exitMode: d.exitMode };
    }
  }
  return { trades, signals, bars: to - from + 1 };
}

// Metrics in R (risk units) and in % of price moved.
export function metrics(trades) {
  const n = trades.length;
  const wins = trades.filter((t) => t.netR > 0);
  const losses = trades.filter((t) => t.netR <= 0);
  const gw = wins.reduce((s, t) => s + t.netR, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.netR, 0));
  let eq = 0;
  let peak = 0;
  let maxDD = 0;
  for (const t of trades) { eq += t.netR; peak = Math.max(peak, eq); maxDD = Math.max(maxDD, peak - eq); }
  return {
    trades: n, wins: wins.length, losses: losses.length,
    winRate: n ? +(wins.length / n).toFixed(4) : null,
    profitFactor: gl ? +(gw / gl).toFixed(2) : gw ? 99 : null,
    netR: +eq.toFixed(2), expectancyR: n ? +(eq / n).toFixed(3) : null,
    avgWinR: wins.length ? +(gw / wins.length).toFixed(2) : null, avgLossR: losses.length ? +(-gl / losses.length).toFixed(2) : null,
    maxDrawdownR: +maxDD.toFixed(2),
    netPct: +trades.reduce((s, t) => s + t.pnlPct, 0).toFixed(2),
    avgPlannedRR: n ? +(trades.reduce((s, t) => s + (t.plannedRR || 0), 0) / n).toFixed(2) : null,
  };
}

const byKey = (trades, key) => trades.reduce((m, t) => ((m[t[key]] ||= []).push(t), m), {});

// In-sample / out-of-sample split + anchored-free walk-forward folds, per strategy.
// The strategies have no fitted parameters, so out-of-sample here tests that the edge is STABLE across periods
// it was not looked at, not that an optimiser generalises.
export function validate(candles, opts) {
  const { cfg, oosPct = 30, folds = 4 } = opts;
  const n = candles.length;
  const split = Math.floor(n * (1 - oosPct / 100));
  opts = { ...opts, pre: opts.pre || { f: buildFeatures(candles), higher: buildHigherTfs(candles, opts.interval, cfg.timeframes) } };
  const is = replay(candles, { ...opts, to: split - 1 });
  const oos = replay(candles, { ...opts, from: split });
  const usable = n - WARMUP;
  const size = Math.floor(usable / folds);
  const wf = [];
  for (let k = 0; k < folds; k++) {
    const r = replay(candles, { ...opts, from: WARMUP + k * size, to: k === folds - 1 ? n - 1 : WARMUP + (k + 1) * size - 1 });
    wf.push({ fold: k + 1, from: candles[WARMUP + k * size].time, trades: r.trades });
  }
  const ids = SMART_STRATEGIES.map((s) => s.meta.id);
  const isBy = byKey(is.trades, 'strategy');
  const oosBy = byKey(oos.trades, 'strategy');
  const perStrategy = {};
  for (const id of ids) {
    const oosM = metrics(oosBy[id] || []);
    const folds2 = wf.map((w) => metrics(w.trades.filter((t) => t.strategy === id)));
    const profitableFolds = folds2.filter((m) => m.trades && m.netR > 0).length;
    const activeFolds = folds2.filter((m) => m.trades).length;
    const reasons = [];
    if ((oosM.trades || 0) < 10) reasons.push(`only ${oosM.trades} out-of-sample trades (need 10)`);
    if (!(oosM.profitFactor >= cfg.minProfitFactor)) reasons.push(`out-of-sample profit factor ${oosM.profitFactor ?? 'n/a'} (need ${cfg.minProfitFactor})`);
    if (!(oosM.expectancyR > 0)) reasons.push('out-of-sample expectancy is not positive');
    if (activeFolds && profitableFolds < Math.ceil(activeFolds / 2)) reasons.push(`profitable in ${profitableFolds}/${activeFolds} walk-forward folds`);
    perStrategy[id] = {
      strategy: id, name: strategyName(id),
      inSample: metrics(isBy[id] || []), outOfSample: oosM,
      walkForward: folds2.map((m, k) => ({ fold: k + 1, trades: m.trades, netR: m.netR, profitFactor: m.profitFactor })),
      passed: reasons.length === 0, reasons,
      byRegime: Object.fromEntries(Object.entries(byKey([...(isBy[id] || []), ...(oosBy[id] || [])], 'regime')).map(([k, v]) => [k, metrics(v)])),
    };
  }
  return {
    candles: n, split: { inSampleBars: split, outOfSampleBars: n - split, oosPct, folds },
    overall: { inSample: metrics(is.trades), outOfSample: metrics(oos.trades) },
    signals: { inSample: is.signals, outOfSample: oos.signals },
    perStrategy,
    recentTrades: oos.trades.slice(-50),
  };
}
