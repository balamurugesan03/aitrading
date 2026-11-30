// Feature pack for the Smart Strategy Selector: every indicator is computed ONCE per candle set and shared by
// the regime detector, the four strategies and the quality filter (no duplicate indicator calculations).
import { computeAll } from '../ai/indicators.js';
import { rollingPercentile } from '../ai/regime.js';

const cache = new Map(); // key -> { lastTime, length, f }
const MAX_CACHE = 300;

export function buildFeatures(candles, ind = null) {
  const n = candles.length;
  const I = ind || computeAll(candles);
  const atrPct = candles.map((c, i) => (I.atr[i] ? (I.atr[i] / c.close) * 100 : null));
  const bbWidth = candles.map((c, i) => (I.bb.upper[i] !== null ? (I.bb.upper[i] - I.bb.lower[i]) / I.bb.mid[i] : null));
  const f = {
    candles, n, ind: I,
    ema20: I.ema20 || I.ema21, ema50: I.ema50, ema200: I.ema200,
    rsi: I.rsi, adx: I.adx, atr: I.atr, macd: I.macd, bb: I.bb, volSma: I.volSma,
    atrPct, bbWidth,
    atrPctile: rollingPercentile(atrPct),
    bbPctile: rollingPercentile(bbWidth),
  };
  return f;
}

// Cached by (key, last candle time, length): repeated scans of the same closed candle reuse the pack.
export function featuresFor(key, candles, ind = null) {
  if (!key) return buildFeatures(candles, ind);
  const lastTime = candles[candles.length - 1]?.time;
  const hit = cache.get(key);
  if (hit && hit.lastTime === lastTime && hit.length === candles.length) return hit.f;
  const f = buildFeatures(candles, ind);
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, { lastTime, length: candles.length, f });
  return f;
}

// ---- Per-bar helpers (all use only data up to and including bar i: no look-ahead) ----

export const volRatio = (f, i) => (f.volSma[i] ? f.candles[i].volume / f.volSma[i] : 1);

export function highLow(f, from, to) {
  let hi = -Infinity;
  let lo = Infinity;
  for (let j = Math.max(0, from); j <= to; j++) {
    if (f.candles[j].high > hi) hi = f.candles[j].high;
    if (f.candles[j].low < lo) lo = f.candles[j].low;
  }
  return { hi, lo };
}

// Swing pivots within the last `lookback` bars before i (a pivot needs `wing` bars on both sides, so the most
// recent `wing` bars can never be a pivot - that keeps it free of look-ahead).
export function swings(f, i, lookback = 120, wing = 3) {
  const highs = [];
  const lows = [];
  const start = Math.max(wing, i - lookback);
  for (let j = start; j <= i - wing; j++) {
    const c = f.candles[j];
    let isHi = true;
    let isLo = true;
    for (let k = j - wing; k <= j + wing; k++) {
      if (k === j) continue;
      if (f.candles[k].high > c.high) isHi = false;
      if (f.candles[k].low < c.low) isLo = false;
    }
    if (isHi) highs.push({ i: j, price: c.high });
    if (isLo) lows.push({ i: j, price: c.low });
  }
  return { highs, lows };
}

// Nearest support below / resistance above the price, clustered from swing pivots (tolerance in ATR).
export function supportResistance(f, i, lookback = 150) {
  const price = f.candles[i].close;
  const atr = f.atr[i] || price * 0.01;
  const { highs, lows } = swings(f, i, lookback);
  const clusters = [];
  for (const p of [...highs, ...lows]) {
    const cl = clusters.find((c) => Math.abs(c.price - p.price) <= 0.5 * atr);
    if (cl) { cl.price = (cl.price * cl.touches + p.price) / (cl.touches + 1); cl.touches++; } else clusters.push({ price: p.price, touches: 1 });
  }
  // A level needs at least two touches; a single swing pivot is just a wiggle, not support / resistance
  // (same rule as ai/patterns.js).
  const strong = clusters.filter((c) => c.touches >= 2);
  const supports = strong.filter((c) => c.price < price).sort((a, b) => b.price - a.price);
  const resistances = strong.filter((c) => c.price > price).sort((a, b) => a.price - b.price);
  return { support: supports[0] || null, resistance: resistances[0] || null, supports: supports.slice(0, 3), resistances: resistances.slice(0, 3) };
}

// EMA alignment: +1 bullish stack, -1 bearish stack, 0 mixed. `full` = includes EMA 200.
export function emaStack(f, i) {
  const c = f.candles[i].close;
  const e20 = f.ema20[i];
  const e50 = f.ema50[i];
  const e200 = f.ema200[i];
  if (e20 === null || e50 === null) return { dir: 0, full: false, partial: 0 };
  const bull = c > e20 && e20 > e50;
  const bear = c < e20 && e20 < e50;
  const has200 = e200 !== null;
  const bullFull = bull && has200 && e50 > e200;
  const bearFull = bear && has200 && e50 < e200;
  const partial = e20 > e50 ? 1 : e20 < e50 ? -1 : 0;
  return { dir: bull ? 1 : bear ? -1 : 0, full: bullFull || bearFull, partial, has200 };
}

export const slope = (arr, i, bars = 10) => (arr[i] !== null && arr[i - bars] !== null && arr[i - bars] !== undefined ? (arr[i] - arr[i - bars]) / arr[i - bars] : 0);

// 24h traded value (quote currency) from the candles themselves.
export function quoteVolume24h(f, i, intervalSec) {
  const bars = Math.max(1, Math.round(86400 / (intervalSec || 3600)));
  let s = 0;
  for (let j = Math.max(0, i - bars + 1); j <= i; j++) s += f.candles[j].close * f.candles[j].volume;
  return s;
}

// Indicator snapshot used in decisions and the dashboard.
export function snapshotAt(f, i) {
  const r = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : +v.toFixed(d));
  const vr = volRatio(f, i);
  return {
    price: f.candles[i].close,
    ema20: r(f.ema20[i], 8), ema50: r(f.ema50[i], 8), ema200: r(f.ema200[i], 8),
    rsi: r(f.rsi[i], 1), adx: r(f.adx[i], 1), atr: r(f.atr[i], 8), atrPct: r(f.atrPct[i], 3),
    atrPercentile: f.atrPctile[i] === null ? null : Math.round(f.atrPctile[i]),
    bbWidthPercentile: f.bbPctile[i] === null ? null : Math.round(f.bbPctile[i]),
    macdHist: r(f.macd.hist[i], 8),
    volumeRatio: r(vr, 2),
    volumeStatus: vr >= 1.5 ? 'HIGH' : vr >= 0.7 ? 'NORMAL' : 'LOW',
  };
}
