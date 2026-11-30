// Unit tests: each of the four strategies on hand-built, fully controlled indicator scenarios.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockF, setBar } from './helpers.js';
import { smartConfig } from '../src/smart/config.js';
import { supportResistance } from '../src/smart/features.js';
import * as trend from '../src/smart/strategies/trendFollowing.js';
import * as range from '../src/smart/strategies/rangeTrading.js';
import * as breakout from '../src/smart/strategies/breakout.js';
import * as pullback from '../src/smart/strategies/pullback.js';

const cfg = smartConfig();
const regime = (name, direction = 0, htfDirection = 0) => ({ name, label: name, direction, htfDirection });
const ctxOf = (f, reg) => ({ f, i: f.n - 1, cfg, regime: reg, sr: supportResistance(f, f.n - 1) });

// ---------- Strategy A: Trend Following ----------
function trendScenario({ cross = true, rsi = 60, adx = 28 } = {}) {
  const f = mockF(300, { atr: 2 });
  const i = 299;
  for (let k = 0; k < 10; k++) {
    const c = 100.5 + 0.5 * k;
    setBar(f, i - 9 + k, { open: c - 0.3, close: c, high: c + 0.3, low: c - 0.4 });
  }
  for (let j = 250; j <= i; j++) { f.ema200[j] = 95; f.adx[j] = adx; f.rsi[j] = rsi; }
  if (cross) {
    for (let j = i - 4; j <= i; j++) { f.ema20[j] = 104; f.ema50[j] = 103; }
    f.ema20[i - 3] = 102.9;
  } else {
    for (let j = 250; j <= i; j++) { f.ema20[j] = 104; f.ema50[j] = 103; }
  }
  f.macd.hist[i - 1] = 0.1;
  f.macd.hist[i] = 0.2;
  return f;
}

test('Trend Following: valid long on a fresh EMA 20/50 cross in a strong bull trend', () => {
  const c = trend.evaluate(ctxOf(trendScenario(), regime('STRONG_BULL', 1, 1)));
  assert.equal(c.side, 'LONG', c.reason);
  assert.ok(c.stopLoss < c.entry && c.takeProfit > c.entry);
  assert.ok(c.entry - c.stopLoss >= 2 - 1e-9, 'stop at least 1 ATR away');
  assert.ok(Math.abs((c.takeProfit - c.entry) / (c.entry - c.stopLoss) - cfg.targetRR) < 1e-9);
  assert.ok(c.confidence >= 50 && c.confidence <= 100);
  assert.ok(c.checks.filter((x) => x.required).every((x) => x.pass));
});

test('Trend Following: no crossover in the lookback -> no setup', () => {
  const c = trend.evaluate(ctxOf(trendScenario({ cross: false }), regime('STRONG_BULL', 1, 1)));
  assert.equal(c.side, null);
  assert.match(c.reason, /No EMA 20\/50 cross/);
});

test('Trend Following: weak ADX blocks the trade', () => {
  const c = trend.evaluate(ctxOf(trendScenario({ adx: 15 }), regime('WEAK_BULL', 1, 1)));
  assert.equal(c.side, null);
  assert.match(c.reason, /ADX/);
});

test('Trend Following: not eligible in a range market', () => {
  const c = trend.evaluate(ctxOf(trendScenario(), regime('RANGE')));
  assert.equal(c.side, null);
  assert.match(c.reason, /Not a trending market/);
});

test('Trend Following: overbought RSI (>= 75) is rejected', () => {
  const c = trend.evaluate(ctxOf(trendScenario({ rsi: 80 }), regime('STRONG_BULL', 1, 1)));
  assert.equal(c.side, null);
});

// ---------- Strategy B: Range Trading ----------
// Triangle wave between 95 and 105 over 40 bars (2 full cycles); the last two bars are placed by the test.
function rangeScenario(lastClose, { bullish = true } = {}) {
  const f = mockF(300, { atr: 1 });
  const i = 299;
  for (let k = 0; k < 40; k++) {
    const phase = (k % 20) / 20;
    const c = phase < 0.5 ? 95 + 20 * phase : 105 - 20 * (phase - 0.5);
    setBar(f, i - 40 + k, { open: c, close: c, high: Math.min(105, c + 0.3), low: Math.max(95, c - 0.3) });
  }
  setBar(f, i - 1, { open: 95.6, close: 95.4, high: 95.7, low: 95.0 });
  setBar(f, i, bullish ? { open: 95.3, close: lastClose, high: lastClose + 0.1, low: 95.05 } : { open: lastClose + 0.3, close: lastClose, high: lastClose + 0.4, low: lastClose - 0.1 });
  for (let j = 250; j <= i; j++) f.adx[j] = 14;
  f.rsi[i - 1] = 34;
  f.rsi[i] = 38;
  return f;
}

test('Range Trading: buys near support after a confirmation candle', () => {
  const c = range.evaluate(ctxOf(rangeScenario(95.8), regime('RANGE')));
  assert.equal(c.side, 'LONG', c.reason);
  assert.ok(c.stopLoss < 95 && c.takeProfit > 104, `stop ${c.stopLoss} target ${c.takeProfit}`);
});

test('Range Trading: refuses to enter in the middle of the range', () => {
  const f = rangeScenario(100);
  setBar(f, 299, { open: 99.8, close: 100, high: 100.2, low: 99.7 });
  const c = range.evaluate(ctxOf(f, regime('RANGE')));
  assert.equal(c.side, null);
  assert.match(c.reason, /middle of the range/);
  assert.match(c.nextAction, /support or resistance confirmation/);
});

test('Range Trading: no confirmation candle -> no trade', () => {
  const c = range.evaluate(ctxOf(rangeScenario(95.6, { bullish: false }), regime('RANGE')));
  assert.equal(c.side, null);
  assert.match(c.reason, /confirmation/);
});

test('Range Trading: RSI not oversold -> no trade', () => {
  const f = rangeScenario(95.8);
  f.rsi[297] = 50; f.rsi[298] = 50; f.rsi[299] = 52;
  const c = range.evaluate(ctxOf(f, regime('RANGE')));
  assert.equal(c.side, null);
  assert.match(c.reason, /RSI/);
});

test('Range Trading: not eligible in a trend', () => {
  const c = range.evaluate(ctxOf(rangeScenario(95.8), regime('STRONG_BULL', 1)));
  assert.equal(c.side, null);
});

// ---------- Strategy C: Breakout ----------
function breakoutScenario({ vol = 3000, closeBack = false } = {}) {
  const f = mockF(300, { atr: 1 });
  const i = 299;
  for (let j = i - 25; j < i; j++) setBar(f, j, { open: 100, close: 100, high: 101, low: 99 });
  f.bbPctile[i - 1] = 10;
  f.macd.hist[i] = 0.2;
  f.rsi[i] = 64;
  if (closeBack) {
    // Broke out on the previous bar, closed back inside the box on this one.
    setBar(f, i - 1, { open: 100.8, close: 101.6, high: 101.7, low: 100.7, volume: vol });
    f.atr[i - 1] = 1.2;
    setBar(f, i, { open: 101.2, close: 100.5, high: 101.3, low: 100.4 });
  } else {
    setBar(f, i, { open: 100.9, close: 101.8, high: 101.85, low: 100.9, volume: vol });
    f.atr[i] = 1.2;
  }
  return f;
}

test('Breakout: exceptional volume breakout from a tight box is taken', () => {
  const c = breakout.evaluate(ctxOf(breakoutScenario(), regime('BREAKOUT', 0, 1)));
  assert.equal(c.side, 'LONG', c.reason);
  assert.ok(c.stopLoss < 101, 'stop back inside the box');
  assert.ok(Math.abs(c.takeProfit - 103) < 1e-9, 'measured move = box height from the edge');
});

test('Breakout: ordinary volume waits for a retest', () => {
  const c = breakout.evaluate(ctxOf(breakoutScenario({ vol: 1800 }), regime('BREAKOUT')));
  assert.equal(c.side, null);
  assert.match(c.reason, /waiting for a retest/);
});

test('Breakout: low volume breakout is rejected', () => {
  const f = breakoutScenario({ vol: 1200 });
  const c = breakout.evaluate(ctxOf(f, { ...regime('BREAKOUT') }));
  // Either it waits for a retest or fails volume - it must never be taken.
  assert.equal(c.side, null);
});

test('Breakout: close back inside the box = false breakout', () => {
  const c = breakout.evaluate(ctxOf(breakoutScenario({ closeBack: true }), regime('BREAKOUT')));
  assert.equal(c.side, null);
  assert.match(c.reason, /false breakout|No breakout/);
});

// ---------- Strategy D: Pullback ----------
function pullbackScenario({ cont = true, broken = false } = {}) {
  const f = mockF(300, { atr: 1 });
  const i = 299;
  for (let j = 270; j <= i; j++) { f.ema20[j] = 104; f.ema50[j] = 102; f.ema200[j] = 95; f.adx[j] = 28; f.rsi[j] = 58; }
  const bars = [[104.6, 105.0, 104.4], [104.8, 104.9, 104.3], [104.5, 104.7, 103.9], [104.3, 104.6, 104.0], [104.4, 104.8, 104.1], [104.6, 105.0, 104.3]];
  bars.forEach(([c, h, l], k) => setBar(f, i - 6 + k, { open: c, close: c, high: h, low: l }));
  f.rsi[i - 4] = 48;
  f.rsi[i - 1] = 50;
  f.rsi[i] = 56;
  f.macd.hist[i - 1] = -0.05;
  f.macd.hist[i] = 0.02;
  if (broken) setBar(f, i - 3, { close: 101 });
  setBar(f, i, cont ? { open: 104.5, close: 105.5, high: 105.6, low: 104.4, volume: 1200 } : { open: 104.5, close: 104.8, high: 104.9, low: 104.4 });
  return f;
}

test('Pullback: continuation after a pullback to EMA 20 in a strong trend', () => {
  const c = pullback.evaluate(ctxOf(pullbackScenario(), regime('STRONG_BULL', 1, 1)));
  assert.equal(c.side, 'LONG', c.reason);
  assert.ok(c.stopLoss <= 103.9 - 0.25 + 1e-9);
  assert.ok(c.takeProfit > c.entry);
});

test('Pullback: no continuation candle -> wait', () => {
  const c = pullback.evaluate(ctxOf(pullbackScenario({ cont: false }), regime('STRONG_BULL', 1, 1)));
  assert.equal(c.side, null);
  assert.match(c.reason, /continuation/i);
});

test('Pullback: a close through EMA 50 means the trend may be failing', () => {
  const c = pullback.evaluate(ctxOf(pullbackScenario({ broken: true }), regime('STRONG_BULL', 1, 1)));
  assert.equal(c.side, null);
  assert.match(c.reason, /EMA 50/);
});

test('Pullback: only inside trends', () => {
  const c = pullback.evaluate(ctxOf(pullbackScenario(), regime('RANGE')));
  assert.equal(c.side, null);
});
