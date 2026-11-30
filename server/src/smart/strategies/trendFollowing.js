// Strategy A - Trend Following.
// EMA 20 / 50 crossover in the trend's direction, EMA 200 confirmation, ADX strength, RSI and MACD momentum.
// Long in bullish trends (spot buy); short in bearish trends where the exchange / bot supports it.
import { check, result, none, extreme } from './common.js';
import { volRatio } from '../features.js';

export const meta = {
  id: 'smart_trend', name: 'Trend Following',
  regimes: ['STRONG_BULL', 'WEAK_BULL', 'STRONG_BEAR', 'WEAK_BEAR', 'BREAKOUT'],
};

// Bars since EMA 20 crossed EMA 50 in direction `dir` (within `lookback`), or null.
export function barsSinceCross(f, i, dir, lookback) {
  for (let k = 0; k < lookback && i - k - 1 >= 0; k++) {
    const j = i - k;
    const now = f.ema20[j] - f.ema50[j];
    const before = f.ema20[j - 1] - f.ema50[j - 1];
    if (!Number.isFinite(now) || !Number.isFinite(before)) return null;
    if (dir > 0 ? now > 0 && before <= 0 : now < 0 && before >= 0) return k;
  }
  return null;
}

export function evaluate(ctx) {
  const { f, i, cfg, regime, sr } = ctx;
  const dir = regime.direction;
  if (!meta.regimes.includes(regime.name) || !dir) return none(meta, `Not a trending market (${regime.label})`, 'Wait for EMA alignment with ADX above ' + cfg.adxTrend);
  const c = f.candles[i];
  const atr = f.atr[i];
  const side = dir > 0 ? 'LONG' : 'SHORT';
  const word = dir > 0 ? 'above' : 'below';
  const rsi = f.rsi[i] ?? 50;
  const adx = f.adx[i] ?? 0;
  const hist = f.macd.hist[i];
  const histPrev = f.macd.hist[i - 1];
  const cross = barsSinceCross(f, i, dir, cfg.crossoverLookback);
  const has200 = f.ema200[i] !== null;
  const ext = Math.abs(c.close - f.ema20[i]) / atr;

  const checks = [
    check('EMA 20/50 crossover', cross !== null, cross !== null ? `EMA 20 crossed ${word} EMA 50 ${cross} bar(s) ago` : `No EMA 20/50 cross ${word} in the last ${cfg.crossoverLookback} bars`, { required: true }),
    check('EMA 200 trend', has200 ? (dir > 0 ? c.close > f.ema200[i] : c.close < f.ema200[i]) : regime.htfDirection === dir,
      has200 ? `Price ${dir > 0 ? (c.close > f.ema200[i] ? 'above' : 'below') : (c.close < f.ema200[i] ? 'below' : 'above')} EMA 200` : `EMA 200 not available; higher timeframe direction ${regime.htfDirection}`, { required: true }),
    check('ADX strength', adx >= cfg.adxTrend, `ADX ${adx.toFixed(1)} (min ${cfg.adxTrend})`, { required: true }),
    check('Not overextended', ext <= 2.5, `Price ${ext.toFixed(1)} ATR from EMA 20 (max 2.5)`, { required: true }),
    check('RSI not exhausted', dir > 0 ? rsi < 75 : rsi > 25, `RSI ${rsi.toFixed(1)}`, { required: true }),
    check('RSI confirmation', dir > 0 ? rsi > 50 && rsi < 70 : rsi < 50 && rsi > 30, `RSI ${rsi.toFixed(1)} on the ${dir > 0 ? 'bullish' : 'bearish'} side`, { weight: 1 }),
    check('MACD momentum', hist !== null && histPrev !== null && Math.sign(hist) === dir && (hist - histPrev) * dir > 0, `MACD histogram ${hist === null ? 'n/a' : hist > 0 ? 'positive' : 'negative'} and ${hist !== null && histPrev !== null && (hist - histPrev) * dir > 0 ? 'building' : 'fading'}`, { weight: 1.5 }),
    check('Strong ADX', adx >= cfg.adxStrong, `ADX ${adx.toFixed(1)} ${adx >= cfg.adxStrong ? '>=' : '<'} ${cfg.adxStrong}`, { weight: 1 }),
    check('Higher timeframe', regime.htfDirection === dir, `Higher timeframes ${regime.htfDirection === dir ? 'agree' : regime.htfDirection === 0 ? 'are neutral' : 'disagree'}`, { weight: 1.5 }),
    check('Volume', volRatio(f, i) >= 1, `Volume ${volRatio(f, i).toFixed(2)}x average`, { weight: 0.5 }),
  ];

  // Stop below the recent swing (above for shorts), at least 1 ATR away.
  const structure = extreme(f.candles, i - 10, i, dir);
  let stopLoss = structure - dir * 0.25 * atr;
  if (Math.abs(c.close - stopLoss) < atr) stopLoss = c.close - dir * atr;
  const risk = Math.abs(c.close - stopLoss);
  const takeProfit = c.close + dir * cfg.targetRR * risk;
  // A nearby opposing level would cap the move before the minimum reward.
  const level = dir > 0 ? sr.resistance : sr.support;
  const room = level ? Math.abs(level.price - c.close) / risk : Infinity;
  checks.push(check('Room to next level', room >= cfg.minRR, level ? `${dir > 0 ? 'Resistance' : 'Support'} ${level.price.toPrecision(6)} is ${room.toFixed(2)}R away` : `No ${dir > 0 ? 'resistance' : 'support'} level in the way`, { required: true }));

  return result(meta, side, checks, {
    entry: c.close, stopLoss, takeProfit, exitMode: cfg.trendExitMode, // takeProfit = nominal target (quality filter) when runner
    nextAction: cross === null ? `Wait for a fresh EMA 20/50 cross ${word} - or a pullback setup` : 'Wait for every trend condition to line up',
  });
}
