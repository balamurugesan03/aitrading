// Unit tests: regime detection, trade quality filter, configuration validation, tick rounding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockF, setBar } from './helpers.js';
import { smartConfig, validateSmartConfig, roundTripCost } from '../src/smart/config.js';
import { classifyBar, detectRegime } from '../src/smart/regime.js';
import { qualityCheck, netRewardRisk } from '../src/smart/qualityFilter.js';
import { roundToTick } from '../src/smart/selector.js';

const cfg = smartConfig({ minQuoteVolume24h: 0 });

function bullF() {
  const f = mockF(300, { price: 110, atr: 1 });
  for (let j = 0; j < 300; j++) {
    f.ema20[j] = 108; f.ema50[j] = 105 + j * 0.001; f.ema200[j] = 100; f.adx[j] = 30; f.rsi[j] = 62; f.macd.hist[j] = 0.3;
  }
  return f;
}
const bearF = () => {
  const f = mockF(300, { price: 90, atr: 1 });
  for (let j = 0; j < 300; j++) { f.ema20[j] = 92; f.ema50[j] = 95 - j * 0.001; f.ema200[j] = 100; f.adx[j] = 30; f.rsi[j] = 38; f.macd.hist[j] = -0.3; }
  return f;
};

test('Regime: EMA stack + ADX + momentum = Strong Bullish Trend', () => {
  const r = classifyBar(bullF(), 299, cfg);
  assert.equal(r.regime, 'STRONG_BULL');
  assert.ok(r.confidence > 0.5);
});

test('Regime: mirrored = Strong Bearish Trend', () => {
  assert.equal(classifyBar(bearF(), 299, cfg).regime, 'STRONG_BEAR');
});

test('Regime: moderate ADX gives a weak trend', () => {
  const f = bullF();
  for (let j = 0; j < 300; j++) f.adx[j] = 22;
  assert.equal(classifyBar(f, 299, cfg).regime, 'WEAK_BULL');
});

test('Regime: extreme ATR percentile = High Volatility', () => {
  const f = bullF();
  f.atrPctile[299] = 95;
  assert.equal(classifyBar(f, 299, cfg).regime, 'HIGH_VOL');
});

test('Regime: channel break on volume with ATR expanding = Breakout', () => {
  const f = mockF(300, { atr: 1 });
  f.atr[294] = 1; f.atr[299] = 1.3;
  setBar(f, 299, { open: 100.4, close: 101.5, high: 101.6, low: 100.3, volume: 2500 });
  const r = classifyBar(f, 299, cfg);
  assert.equal(r.regime, 'BREAKOUT');
  assert.equal(r.breakoutDir, 1);
});

test('Regime: low ADX inside a bounded box = Range', () => {
  const f = mockF(300, { atr: 1 });
  for (let k = 0; k < 40; k++) { const c = k % 2 ? 97 : 103; setBar(f, 259 + k, { open: c, close: c, high: c + 0.5, low: c - 0.5 }); }
  assert.equal(classifyBar(f, 299, cfg).regime, 'RANGE');
});

test('Regime: squeeze = Low Volatility', () => {
  const f = mockF(300, { atr: 1 });
  f.bbPctile[299] = 5;
  assert.equal(classifyBar(f, 299, cfg).regime, 'LOW_VOL');
});

test('Regime: conflicting indicators = Uncertain / No Trade', () => {
  const f = mockF(300, { atr: 1 });
  for (let j = 0; j < 300; j++) { f.adx[j] = 30; f.ema20[j] = 101; f.ema50[j] = 100; f.rsi[j] = 40; f.macd.hist[j] = -0.2; }
  assert.equal(classifyBar(f, 299, cfg).regime, 'UNCERTAIN');
});

test('Regime: higher timeframes against a strong trend downgrade it', () => {
  const r = detectRegime([{ interval: '15m', f: bullF(), i: 299 }, { interval: '1h', f: bearF(), i: 299 }, { interval: '4h', f: bearF(), i: 299 }], cfg);
  assert.equal(r.name, 'WEAK_BULL');
  assert.ok(r.reasons.some((x) => /Downgraded/.test(x)));
});

test('Regime: higher timeframes against a weak trend make it Uncertain', () => {
  const f = bullF();
  for (let j = 0; j < 300; j++) f.adx[j] = 22;
  const r = detectRegime([{ interval: '15m', f, i: 299 }, { interval: '4h', f: bearF(), i: 299 }], cfg);
  assert.equal(r.name, 'UNCERTAIN');
  assert.equal(r.status, 'NO TRADE');
});

test('Regime: agreeing higher timeframes raise confidence', () => {
  const alone = detectRegime([{ interval: '15m', f: bullF(), i: 299 }], cfg);
  const confirmed = detectRegime([{ interval: '15m', f: bullF(), i: 299 }, { interval: '1h', f: bullF(), i: 299 }], cfg);
  assert.ok(confirmed.confidence > alone.confidence);
});

// ---------- Quality filter ----------
const qf = () => {
  const f = mockF(300, { price: 100, atr: 1 });
  for (let j = 0; j < 300; j++) f.atrPct[j] = 1;
  return f;
};

test('Quality: costs math (round trip = 2 fees + 2 slippage + spread)', () => {
  assert.ok(Math.abs(roundTripCost(cfg) - (0.002 + 0.0012)) < 1e-12);
  const e = netRewardRisk({ entry: 100, stopLoss: 98, takeProfit: 104 }, 0.0032);
  assert.ok(Math.abs(e.netRR - (4 - 0.32) / (2 + 0.32)) < 1e-9);
});

test('Quality: a clean 2R setup passes', () => {
  const r = qualityCheck({ side: 'LONG', strategy: 'smart_trend', entry: 100, stopLoss: 98.5, takeProfit: 104 }, { f: qf(), i: 299, cfg, intervalSec: 900 });
  assert.equal(r.pass, true, JSON.stringify(r.rejections));
});

test('Quality: reward:risk below 1.5 after costs is rejected (gross 1.6 is not enough)', () => {
  const r = qualityCheck({ side: 'LONG', strategy: 'smart_trend', entry: 100, stopLoss: 99, takeProfit: 101.6 }, { f: qf(), i: 299, cfg, intervalSec: 900 });
  assert.equal(r.pass, false);
  assert.ok(r.rejections.some((x) => x.name === 'Reward : risk after costs'));
});

test('Quality: costs above 25% of the stop distance are rejected', () => {
  const f = qf();
  for (let j = 0; j < 300; j++) f.atr[j] = 1;
  const cand = { side: 'LONG', strategy: 'smart_trend', entry: 100, stopLoss: 99.0, takeProfit: 110 };
  const tight = qualityCheck({ ...cand, stopLoss: 99.0 }, { f, i: 299, cfg: { ...cfg, slippageBps: 50 }, intervalSec: 900 });
  assert.ok(tight.rejections.some((x) => x.name === 'Costs vs stop'), JSON.stringify(tight.economics));
});

test('Quality: stop inside the noise (< 0.5 ATR) or too wide (> 4 ATR) is rejected', () => {
  const near = qualityCheck({ side: 'LONG', strategy: 'smart_trend', entry: 100, stopLoss: 99.7, takeProfit: 102 }, { f: qf(), i: 299, cfg, intervalSec: 900 });
  assert.ok(near.rejections.some((x) => x.name === 'Stop distance'));
  const far = qualityCheck({ side: 'LONG', strategy: 'smart_trend', entry: 100, stopLoss: 95, takeProfit: 115 }, { f: qf(), i: 299, cfg, intervalSec: 900 });
  assert.ok(far.rejections.some((x) => x.name === 'Stop distance'));
});

test('Quality: stop on the wrong side is rejected', () => {
  const r = qualityCheck({ side: 'SHORT', strategy: 'smart_trend', entry: 100, stopLoss: 98, takeProfit: 96 }, { f: qf(), i: 299, cfg, intervalSec: 900 });
  assert.ok(r.rejections.some((x) => x.name === 'Stop on the correct side'));
});

test('Quality: thin liquidity and dead volume are rejected', () => {
  const f = qf();
  f.candles[299].volume = 100;
  const r = qualityCheck({ side: 'LONG', strategy: 'smart_trend', entry: 100, stopLoss: 98.5, takeProfit: 104 }, { f, i: 299, cfg: { ...cfg, minQuoteVolume24h: 1e9 }, intervalSec: 900 });
  assert.ok(r.rejections.some((x) => x.name === 'Liquidity'));
  assert.ok(r.rejections.some((x) => x.name === 'Volume'));
});

// ---------- Config ----------
test('Config: valid overrides accepted, out-of-range values refused', () => {
  assert.deepEqual(validateSmartConfig({ minRR: 2, partialEnabled: 1 }), { minRR: 2, partialEnabled: true });
  assert.throws(() => validateSmartConfig({ minRR: 0.5 }), /minRR/);
  assert.throws(() => validateSmartConfig({ maxCostShareOfStop: 0.9 }), /maxCostShareOfStop/);
  assert.throws(() => validateSmartConfig({ timeframes: ['7m'] }), /timeframes/);
  assert.throws(() => validateSmartConfig({ adxTrend: 30, adxStrong: 20 }), /adxStrong/);
});

// ---------- Tick rounding ----------
test('Tick rounding never widens the stop or stretches the target', () => {
  assert.equal(roundToTick(98.567, 0.01, 1, 'stop'), 98.57); // long stop rounds UP (closer to entry)
  assert.equal(roundToTick(104.567, 0.01, 1, 'target'), 104.56); // long target rounds DOWN
  assert.equal(roundToTick(101.433, 0.01, -1, 'stop'), 101.43); // short stop rounds DOWN
  assert.equal(roundToTick(95.433, 0.01, -1, 'target'), 95.44); // short target rounds UP
  assert.equal(roundToTick(98.5, 0.5, 1, 'stop'), 98.5); // already on tick
  assert.equal(roundToTick(98.567, 0, 1, 'stop'), 98.567); // unknown tick: unchanged
});

test('Config: disabledStrategies and trendExitMode are validated', () => {
  assert.deepEqual(validateSmartConfig({ disabledStrategies: ['smart_range', 'smart_range'] }), { disabledStrategies: ['smart_range'] });
  assert.throws(() => validateSmartConfig({ disabledStrategies: ['nope'] }), /disabledStrategies/);
  assert.equal(validateSmartConfig({ trendExitMode: 'runner' }).trendExitMode, 'runner');
  assert.throws(() => validateSmartConfig({ trendExitMode: 'moon' }), /trendExitMode/);
});
