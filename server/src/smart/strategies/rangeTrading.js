// Strategy B - Range Trading.
// In a sideways market: buy near support / sell near resistance after a confirmation candle, with RSI
// oversold / overbought confirmation. Never enters in the middle of the range. ATR stop beyond the boundary.
import { check, result, none } from './common.js';
import { highLow, volRatio } from '../features.js';

export const meta = { id: 'smart_range', name: 'Range Trading', regimes: ['RANGE', 'LOW_VOL'] };

// Distinct touches of a boundary (bars within `tol` of it, separated by at least 3 bars).
export function touches(f, from, to, level, tol, side) {
  let n = 0;
  let lastJ = -10;
  for (let j = from; j <= to; j++) {
    const v = side > 0 ? f.candles[j].high : f.candles[j].low;
    if (Math.abs(v - level) <= tol && j - lastJ >= 3) { n++; lastJ = j; }
  }
  return n;
}

export function evaluate(ctx) {
  const { f, i, cfg, regime } = ctx;
  if (!meta.regimes.includes(regime.name)) return none(meta, `Not a sideways market (${regime.label})`, 'Range trading waits for ADX below ' + cfg.adxRange);
  const c = f.candles[i];
  const p = f.candles[i - 1];
  const atr = f.atr[i];
  const from = i - cfg.rangeLookback;
  const box = highLow(f, from, i - 1);
  const width = box.hi - box.lo;
  const widthAtr = width / atr;
  const levels = { support: box.lo, resistance: box.hi };
  if (widthAtr < cfg.rangeMinWidthAtr || widthAtr > cfg.rangeMaxWidthAtr) {
    return none(meta, `Range is ${widthAtr.toFixed(1)} ATR wide (needs ${cfg.rangeMinWidthAtr}-${cfg.rangeMaxWidthAtr})`, 'Wait for a well-defined range');
  }
  if (c.close > box.hi + 0.25 * atr || c.close < box.lo - 0.25 * atr) {
    return none(meta, 'Price has left the range', 'Breakout strategy takes over if the move is confirmed');
  }
  const pos = (c.close - box.lo) / width;
  if (pos > cfg.rangeEdgePct && pos < 1 - cfg.rangeEdgePct) {
    return { ...none(meta, `Price is in the middle of the range (${Math.round(pos * 100)}% of the way from support to resistance)`, 'Wait for support or resistance confirmation'), levels };
  }
  const dir = pos <= cfg.rangeEdgePct ? 1 : -1;
  const side = dir > 0 ? 'LONG' : 'SHORT';
  const rsi = f.rsi[i] ?? 50;
  const rsiPrev = f.rsi[i - 1] ?? 50;
  const minRsi = Math.min(rsi, rsiPrev, f.rsi[i - 2] ?? 50);
  const maxRsi = Math.max(rsi, rsiPrev, f.rsi[i - 2] ?? 50);
  const tol = 0.5 * atr;
  const supTouches = touches(f, from, i - 1, box.lo, tol, -1);
  const resTouches = touches(f, from, i - 1, box.hi, tol, 1);
  const barRange = c.high - c.low || 1e-12;
  const wick = dir > 0 ? (Math.min(c.open, c.close) - c.low) / barRange : (c.high - Math.max(c.open, c.close)) / barRange;
  const confirm = dir > 0 ? c.close > c.open && c.close > p.close : c.close < c.open && c.close < p.close;

  const checks = [
    check('Range established', supTouches >= 2 && resTouches >= 2, `Support touched ${supTouches}x, resistance ${resTouches}x`, { required: true }),
    check('No trend', (f.adx[i] ?? 99) < cfg.adxRange + 5, `ADX ${(f.adx[i] ?? 0).toFixed(1)}`, { required: true }),
    check(dir > 0 ? 'RSI oversold' : 'RSI overbought', dir > 0 ? minRsi <= 40 : maxRsi >= 60, `RSI reached ${(dir > 0 ? minRsi : maxRsi).toFixed(1)} (needs ${dir > 0 ? '<= 40' : '>= 60'})`, { required: true }),
    check('Confirmation candle', confirm, confirm ? `${dir > 0 ? 'Bullish' : 'Bearish'} close away from ${dir > 0 ? 'support' : 'resistance'}` : `No ${dir > 0 ? 'bullish' : 'bearish'} confirmation candle yet`, { required: true }),
    check('Rejection wick', wick >= 0.35, `${dir > 0 ? 'Lower' : 'Upper'} wick ${(wick * 100).toFixed(0)}% of the bar`, { weight: 1 }),
    check('RSI turning', dir > 0 ? rsi > rsiPrev : rsi < rsiPrev, `RSI ${rsiPrev.toFixed(1)} -> ${rsi.toFixed(1)}`, { weight: 1 }),
    check('Calm volume', volRatio(f, i) <= 1.5, `Volume ${volRatio(f, i).toFixed(2)}x average (high volume at a boundary hints at a breakout)`, { weight: 1 }),
    check('Higher timeframe', regime.htfDirection !== -dir, `Higher timeframes ${regime.htfDirection === dir ? 'agree' : regime.htfDirection === 0 ? 'neutral' : 'disagree'}`, { weight: 1 }),
  ];

  const stopLoss = dir > 0 ? box.lo - cfg.rangeStopAtr * atr : box.hi + cfg.rangeStopAtr * atr;
  const takeProfit = dir > 0 ? box.hi - 0.25 * atr : box.lo + 0.25 * atr;
  return result(meta, side, checks, {
    entry: c.close, stopLoss, takeProfit, levels,
    nextAction: `Wait for a confirmed rejection at ${dir > 0 ? 'support' : 'resistance'} ${(dir > 0 ? box.lo : box.hi).toPrecision(6)}`,
  });
}
