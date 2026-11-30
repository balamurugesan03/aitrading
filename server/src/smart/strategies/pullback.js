// Strategy D - Pullback Trading.
// In an established trend, waits for price to pull back into the EMA 20 / EMA 50 zone with cooling RSI, then
// enters only when a continuation candle confirms the trend has resumed.
import { check, result, none, extreme } from './common.js';
import { volRatio } from '../features.js';

export const meta = { id: 'smart_pullback', name: 'Pullback', regimes: ['STRONG_BULL', 'WEAK_BULL', 'STRONG_BEAR', 'WEAK_BEAR'] };

export function evaluate(ctx) {
  const { f, i, cfg, regime, sr } = ctx;
  const dir = regime.direction;
  if (!meta.regimes.includes(regime.name) || !dir) return none(meta, `No established trend (${regime.label})`, 'Pullbacks are traded only inside a trend');
  const c = f.candles[i];
  const p = f.candles[i - 1];
  const atr = f.atr[i];
  const side = dir > 0 ? 'LONG' : 'SHORT';
  const L = cfg.pullbackLookback;

  // Established: EMA 20 on the trend side of EMA 50 for at least 15 of the last 20 bars.
  let aligned = 0;
  for (let j = i - 19; j <= i; j++) if (f.ema20[j] !== null && f.ema50[j] !== null && (f.ema20[j] - f.ema50[j]) * dir > 0) aligned++;
  const has200 = f.ema200[i] !== null;
  const longTerm = !has200 || (f.ema50[i] - f.ema200[i]) * dir > 0;
  // Pullback: a bar in the last L touched the EMA 20 zone, but no close broke through EMA 50 by more than 0.5 ATR.
  let touched = false;
  let broken = false;
  let rsiExtreme = dir > 0 ? 100 : 0;
  for (let j = i - L; j < i; j++) {
    const bar = f.candles[j];
    if (dir > 0 ? bar.low <= f.ema20[j] + 0.25 * f.atr[j] : bar.high >= f.ema20[j] - 0.25 * f.atr[j]) touched = true;
    if (dir > 0 ? bar.close < f.ema50[j] - 0.5 * f.atr[j] : bar.close > f.ema50[j] + 0.5 * f.atr[j]) broken = true;
    const r = f.rsi[j] ?? 50;
    rsiExtreme = dir > 0 ? Math.min(rsiExtreme, r) : Math.max(rsiExtreme, r);
  }
  const rsi = f.rsi[i] ?? 50;
  const cont = dir > 0 ? c.close > p.high && c.close > c.open && c.close > f.ema20[i] : c.close < p.low && c.close < c.open && c.close < f.ema20[i];
  const hist = f.macd.hist[i];
  const histPrev = f.macd.hist[i - 1];

  const checks = [
    check('Established trend', aligned >= 15 && longTerm, `EMA 20 ${dir > 0 ? 'above' : 'below'} EMA 50 on ${aligned}/20 bars${has200 ? `, EMA 50 ${longTerm ? 'on the trend side of' : 'against'} EMA 200` : ''}`, { required: true }),
    check('ADX', (f.adx[i] ?? 0) >= cfg.adxTrend, `ADX ${(f.adx[i] ?? 0).toFixed(1)}`, { required: true }),
    check('Pullback to EMA zone', touched, touched ? `Price pulled back to the EMA 20 / 50 zone in the last ${L} bars` : `No pullback to EMA 20 in the last ${L} bars`, { required: true }),
    check('Trend intact', !broken, broken ? 'A close broke through EMA 50 - the trend may be failing' : 'No close through EMA 50', { required: true }),
    check('RSI cooled', dir > 0 ? rsiExtreme <= 52 : rsiExtreme >= 48, `RSI dipped to ${rsiExtreme.toFixed(1)} during the pullback`, { required: true }),
    check('Continuation candle', cont, cont ? `Close ${dir > 0 ? 'above the previous high' : 'below the previous low'} and back ${dir > 0 ? 'above' : 'below'} EMA 20` : 'Waiting for a continuation candle', { required: true }),
    check('RSI turning', dir > 0 ? rsi > (f.rsi[i - 1] ?? 50) : rsi < (f.rsi[i - 1] ?? 50), `RSI ${(f.rsi[i - 1] ?? 50).toFixed(1)} -> ${rsi.toFixed(1)}`, { weight: 1 }),
    check('MACD turning', hist !== null && histPrev !== null && (hist - histPrev) * dir > 0, 'MACD histogram turning with the trend', { weight: 1 }),
    check('Volume', volRatio(f, i) >= 1, `Volume ${volRatio(f, i).toFixed(2)}x average`, { weight: 1 }),
    check('Higher timeframe', regime.htfDirection === dir, `Higher timeframes ${regime.htfDirection === dir ? 'agree' : regime.htfDirection === 0 ? 'neutral' : 'disagree'}`, { weight: 1.5 }),
    check('Strong trend', (f.adx[i] ?? 0) >= cfg.adxStrong, `ADX ${(f.adx[i] ?? 0).toFixed(1)}`, { weight: 1 }),
  ];
  const structure = extreme(f.candles, i - L, i, dir);
  let stopLoss = structure - dir * 0.25 * atr;
  if (Math.abs(c.close - stopLoss) < atr) stopLoss = c.close - dir * atr;
  const risk = Math.abs(c.close - stopLoss);
  const takeProfit = c.close + dir * cfg.targetRR * risk;
  const level = dir > 0 ? sr.resistance : sr.support;
  const room = level ? Math.abs(level.price - c.close) / risk : Infinity;
  checks.push(check('Room to next level', room >= cfg.minRR, level ? `${dir > 0 ? 'Resistance' : 'Support'} ${level.price.toPrecision(6)} is ${room.toFixed(2)}R away` : 'No opposing level in the way', { required: true }));

  return result(meta, side, checks, {
    entry: c.close, stopLoss, takeProfit, exitMode: cfg.trendExitMode, // takeProfit = nominal target (quality filter) when runner
    nextAction: !touched ? `Wait for a pullback to EMA 20 (${f.ema20[i].toPrecision(6)})` : 'Wait for a continuation candle that confirms the trend',
  });
}
