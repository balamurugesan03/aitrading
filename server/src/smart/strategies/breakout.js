// Strategy C - Breakout Trading.
// Detects a consolidation box, a close beyond it on volume with ATR expansion, rejects false breakouts (price back
// inside the box) and waits for a retest unless the breakout bar itself is exceptionally strong.
import { check, result, none, extreme } from './common.js';
import { highLow, volRatio } from '../features.js';

export const meta = { id: 'smart_breakout', name: 'Breakout', regimes: ['BREAKOUT', 'LOW_VOL', 'RANGE'] };

// Most recent breakout bar within `recent` bars: { b, dir, box } or null.
export function findBreakout(f, i, cfg) {
  for (let b = i; b > i - cfg.breakoutRecentBars && b > cfg.consolidationBars + 1; b--) {
    const box = highLow(f, b - cfg.consolidationBars, b - 1);
    const atr = f.atr[b - 1] || f.atr[b];
    if (!atr) continue;
    const c = f.candles[b];
    if (c.close > box.hi + 0.1 * atr) return { b, dir: 1, box, atr };
    if (c.close < box.lo - 0.1 * atr) return { b, dir: -1, box, atr };
  }
  return null;
}

export function evaluate(ctx) {
  const { f, i, cfg, regime } = ctx;
  if (!meta.regimes.includes(regime.name)) return none(meta, `No consolidation or breakout (${regime.label})`, 'Wait for a squeeze or a range');
  const bo = findBreakout(f, i, cfg);
  if (!bo) {
    const box = highLow(f, i - cfg.consolidationBars + 1, i);
    return { ...none(meta, 'No breakout from the consolidation zone yet', `Wait for a close above ${box.hi.toPrecision(6)} or below ${box.lo.toPrecision(6)} on volume`), levels: { support: box.lo, resistance: box.hi } };
  }
  const { b, dir, box, atr: boxAtr } = bo;
  const c = f.candles[i];
  const atr = f.atr[i];
  const bar = f.candles[b];
  const side = dir > 0 ? 'LONG' : 'SHORT';
  const edge = dir > 0 ? box.hi : box.lo;
  const widthAtr = (box.hi - box.lo) / boxAtr;
  const vr = volRatio(f, b);
  const atrExp = f.atr[b - 5] ? f.atr[b] / f.atr[b - 5] : 1;
  // False breakout: any close back inside the box since the breakout.
  let backInside = false;
  for (let j = b + 1; j <= i; j++) if (dir > 0 ? f.candles[j].close < box.hi : f.candles[j].close > box.lo) backInside = true;
  const held = dir > 0 ? c.close > box.hi : c.close < box.lo;
  // Retest: price came back to the broken edge (within 0.5 ATR) and closed beyond it in the breakout direction.
  let retest = false;
  for (let j = b + 1; j <= i; j++) if (dir > 0 ? f.candles[j].low <= box.hi + 0.5 * atr : f.candles[j].high >= box.lo - 0.5 * atr) retest = true;
  const retestHeld = retest && held && (dir > 0 ? c.close > c.open : c.close < c.open);
  const barRange = bar.high - bar.low || 1e-12;
  const closeLoc = dir > 0 ? (bar.close - bar.low) / barRange : (bar.high - bar.close) / barRange;
  const strongBar = b === i && vr >= cfg.strongBreakoutVolumeRatio && closeLoc >= 0.75;
  const levels = { support: box.lo, resistance: box.hi };

  if (cfg.requireRetest && !retestHeld && !strongBar && !backInside && held) {
    return { ...none(meta, `Breakout ${dir > 0 ? 'above' : 'below'} ${edge.toPrecision(6)} on ${vr.toFixed(2)}x volume - waiting for a retest`, `Wait for a retest of ${edge.toPrecision(6)} that holds`), candidateSide: side, levels };
  }
  const hist = f.macd.hist[i];
  const rsi = f.rsi[i] ?? 50;
  const checks = [
    check('Consolidation', widthAtr <= cfg.consolidationMaxWidthAtr, `${cfg.consolidationBars}-bar box ${widthAtr.toFixed(1)} ATR wide (max ${cfg.consolidationMaxWidthAtr})`, { required: true }),
    check('Volume confirmation', vr >= cfg.breakoutVolumeRatio, `Breakout bar volume ${vr.toFixed(2)}x average (min ${cfg.breakoutVolumeRatio})`, { required: true }),
    check('ATR expansion', atrExp >= 1.05, `ATR ${((atrExp - 1) * 100).toFixed(0)}% higher than 5 bars before the breakout`, { required: true }),
    check('No false breakout', !backInside && held, backInside || !held ? 'Price closed back inside the box - false breakout' : 'Price holds beyond the broken level', { required: true }),
    check(cfg.requireRetest ? 'Retest held' : 'Retest', retestHeld || strongBar || !cfg.requireRetest, retestHeld ? 'Retest of the broken level held' : strongBar ? `Exceptional breakout bar (${vr.toFixed(2)}x volume, close in the top quarter)` : 'No retest', { required: cfg.requireRetest }),
    check('Momentum', hist !== null && Math.sign(hist) === dir, `MACD histogram ${hist === null ? 'n/a' : hist > 0 ? 'positive' : 'negative'}`, { weight: 1 }),
    check('RSI not exhausted', dir > 0 ? rsi < 78 : rsi > 22, `RSI ${rsi.toFixed(1)}`, { weight: 1 }),
    check('Higher timeframe', regime.htfDirection === dir, `Higher timeframes ${regime.htfDirection === dir ? 'agree' : regime.htfDirection === 0 ? 'neutral' : 'disagree'}`, { weight: 1.5 }),
    check('Squeeze before breakout', (f.bbPctile[b - 1] ?? 100) <= 40, `Bollinger width ${Math.round(f.bbPctile[b - 1] ?? 0)}th percentile before the break`, { weight: 1 }),
  ];
  // Stop back inside the box beyond the retest extreme; target = measured move (box height) from the edge.
  const retestExtreme = extreme(f.candles, b, i, dir);
  const stopBase = dir > 0 ? Math.min(retestExtreme, box.hi) : Math.max(retestExtreme, box.lo);
  const stopLoss = stopBase - dir * 0.5 * atr;
  const takeProfit = edge + dir * (box.hi - box.lo);
  return result(meta, side, checks, { entry: c.close, stopLoss, takeProfit, levels, nextAction: 'Wait for a confirmed, volume-backed breakout' });
}
