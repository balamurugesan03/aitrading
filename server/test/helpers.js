// Deterministic synthetic candles for tests (seeded random walk with optional drift / regimes).
export function rng(seed = 1) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

// segments: [{ bars, drift (fraction per bar), vol (fraction), volume }]
export function makeCandles(segments, { start = 100, seed = 7, intervalSec = 900, t0 = 1700000000 } = {}) {
  const r = rng(seed);
  const out = [];
  let price = start;
  let t = Math.floor(t0 / intervalSec) * intervalSec;
  for (const seg of segments) {
    for (let k = 0; k < seg.bars; k++) {
      const open = price;
      const move = seg.drift + (r() - 0.5) * 2 * seg.vol;
      const close = Math.max(0.01, open * (1 + move));
      const high = Math.max(open, close) * (1 + r() * seg.vol * 0.6);
      const low = Math.min(open, close) * (1 - r() * seg.vol * 0.6);
      const volume = (seg.volume ?? 1000) * (0.7 + r() * 0.6);
      out.push({ time: t, open, high, low, close, volume, takerBuy: volume / 2 });
      price = close;
      t += intervalSec;
    }
  }
  return out;
}

// Range-bound series oscillating between lo and hi.
export function makeRange(bars, { lo = 95, hi = 105, period = 30, seed = 3, intervalSec = 900 } = {}) {
  const r = rng(seed);
  const out = [];
  let t = 1700000000;
  let prev = (lo + hi) / 2;
  for (let k = 0; k < bars; k++) {
    const mid = (lo + hi) / 2;
    const amp = (hi - lo) / 2;
    const close = mid + amp * 0.92 * Math.sin((2 * Math.PI * k) / period) + (r() - 0.5) * amp * 0.08;
    const open = prev;
    const high = Math.max(open, close) + r() * amp * 0.05;
    const low = Math.min(open, close) - r() * amp * 0.05;
    out.push({ time: t, open, high, low, close, volume: 1000 * (0.8 + r() * 0.4), takerBuy: 500 });
    prev = close;
    t += intervalSec;
  }
  return out;
}

// Hand-built feature pack (same shape as smart/features.js buildFeatures) for precise strategy unit tests.
export function mockF(n = 300, { price = 100, atr = 1 } = {}) {
  const arr = (v) => new Array(n).fill(v);
  const candles = Array.from({ length: n }, (_, i) => ({ time: 1700000000 + i * 900, open: price, high: price + 0.5, low: price - 0.5, close: price, volume: 1000 }));
  return {
    candles, n,
    ema20: arr(price), ema50: arr(price), ema200: arr(price),
    rsi: arr(50), adx: arr(15), atr: arr(atr), atrPct: arr((atr / price) * 100),
    macd: { hist: arr(0), line: arr(0), signal: arr(0) },
    volSma: arr(1000), bbPctile: arr(50), atrPctile: arr(50), bbWidth: arr(0.02),
  };
}

export const setBar = (f, i, o) => Object.assign(f.candles[i], o);
