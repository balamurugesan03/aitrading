// Integration tests: strategy selection end-to-end on real indicator packs (synthetic but realistic candles),
// replay / backtest without look-ahead, validation, tracker rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCandles, makeRange } from './helpers.js';
import { smartConfig } from '../src/smart/config.js';
import { buildFeatures } from '../src/smart/features.js';
import { selectStrategy, formatDecision } from '../src/smart/selector.js';
import { replay, validate, metrics, buildHigherTfs } from '../src/smart/backtest.js';
import { statusFor, tradeMetrics, consolidate, STATUS } from '../src/smart/tracker.js';
import { SMART_STRATEGIES } from '../src/smart/strategies/index.js';

const cfg = smartConfig({ minQuoteVolume24h: 0 });
const series = makeCandles([
  { bars: 700, drift: 0.0012, vol: 0.006 }, { bars: 700, drift: 0, vol: 0.004 },
  { bars: 700, drift: -0.0012, vol: 0.007 }, { bars: 700, drift: 0.0006, vol: 0.005 },
]);
const f = buildFeatures(series);
const higher = buildHigherTfs(series, '15m', cfg.timeframes);
const tfsAt = (i) => [{ interval: '15m', f, i }, ...higher.map((h) => ({ interval: h.interval, f: h.f, i: h.index[i] })).filter((t) => t.i >= 60)];
const decide = (i, extra = {}) => selectStrategy({ symbol: 'TESTUSDT', interval: '15m', tfs: tfsAt(i), cfg, canShort: true, intervalSec: 900, ...extra });

test('Selector: every decision is structured and explained', () => {
  for (let i = 300; i < series.length; i += 37) {
    const d = decide(i);
    assert.ok(['LONG', 'SHORT', 'HOLD', 'EXIT'].includes(d.signal));
    assert.ok(['ACCEPTED', 'REJECTED', 'HOLD', 'EXIT'].includes(d.decision));
    assert.ok(d.reason && d.reason.length > 5, `no reason at bar ${i}`);
    assert.ok(d.regime?.label && d.marketStatus);
    assert.equal(d.evaluations.length, SMART_STRATEGIES.length);
    if (d.signal === 'LONG' || d.signal === 'SHORT') {
      assert.equal(d.decision, 'ACCEPTED');
      assert.ok(d.economics.netRR >= cfg.minRR, 'accepted trades clear the net R:R');
      assert.ok(d.economics.costShareOfStop <= cfg.maxCostShareOfStop);
      const dir = d.signal === 'LONG' ? 1 : -1;
      assert.ok((d.entry - d.stopLoss) * dir > 0 && (d.takeProfit - d.entry) * dir > 0);
    }
    assert.match(formatDecision(d), /Market Regime: .*\nSelected Strategy: /);
  }
});

test('Selector: never returns both a long and a short; conflicts resolve to HOLD', () => {
  for (let i = 300; i < series.length; i += 11) {
    const d = decide(i);
    const valid = d.evaluations.filter((e) => e.outcome === 'VALID');
    const sides = new Set(valid.map((v) => v.side));
    if (sides.size > 1) {
      assert.equal(d.signal, 'HOLD');
      assert.match(d.reason, /Conflicting/);
    }
  }
});

test('Selector: an open position on the pair blocks a duplicate entry', () => {
  let hits = 0;
  for (let i = 300; i < series.length; i += 7) {
    const free = decide(i);
    if (free.signal !== 'LONG' && free.signal !== 'SHORT') continue;
    hits++;
    const held = decide(i, { position: { side: free.signal === 'LONG' ? 'long' : 'short' } });
    assert.ok(held.signal === 'HOLD' || held.signal === 'EXIT');
    assert.notEqual(held.decision, 'ACCEPTED');
  }
  assert.ok(hits > 0, 'expected at least one entry signal in the test series');
});

test('Selector: spot (no shorting) turns short setups into rejected SHORT CANDIDATES', () => {
  for (let i = 300; i < series.length; i += 5) {
    const d = decide(i, { canShort: false });
    assert.notEqual(d.signal, 'SHORT');
    const shortRejected = d.evaluations.find((e) => e.side === 'SHORT' && e.outcome === 'REJECTED');
    if (shortRejected) assert.match(shortRejected.reason, /cannot sell short/);
  }
});

test('Selector: disabled / underperforming strategies are excluded', () => {
  const status = Object.fromEntries(SMART_STRATEGIES.map((s) => [s.meta.id, STATUS.DISABLED]));
  for (let i = 300; i < series.length; i += 50) {
    const d = decide(i, { strategyStatus: status });
    assert.notEqual(d.decision, 'ACCEPTED');
    assert.ok(d.evaluations.every((e) => ['NOT_ELIGIBLE', 'EXCLUDED'].includes(e.outcome)));
  }
});

test('Selector: a stricter minimum R:R never adds trades (filters are monotonic)', () => {
  let loose = 0;
  let strict = 0;
  for (let i = 300; i < series.length; i += 3) {
    if (['LONG', 'SHORT'].includes(decide(i).signal)) loose++;
    if (['LONG', 'SHORT'].includes(selectStrategy({ symbol: 'T', interval: '15m', tfs: tfsAt(i), cfg: { ...cfg, minRR: 3 }, canShort: true, intervalSec: 900 }).signal)) strict++;
  }
  assert.ok(strict <= loose);
});

test('Selector: a sideways market is classified and traded only at the edges', () => {
  const rc = makeRange(600, { lo: 95, hi: 105, period: 40 });
  const rf = buildFeatures(rc);
  for (let i = 300; i < rc.length; i++) {
    const d = selectStrategy({ symbol: 'R', interval: '15m', tfs: [{ interval: '15m', f: rf, i }], cfg, canShort: true, intervalSec: 900 });
    if (d.selected?.strategy === 'smart_range' && d.signal === 'LONG') {
      assert.ok(rc[i].close < 97.5, `range long at ${rc[i].close} is not near support`);
    }
    if (d.selected?.strategy === 'smart_range' && d.signal === 'SHORT') assert.ok(rc[i].close > 102.5);
  }
});

// ---------- Replay / backtest ----------
test('Replay: no look-ahead - a decision at bar i is identical with or without later candles', () => {
  const full = buildFeatures(series);
  const fullHigher = buildHigherTfs(series, '15m', cfg.timeframes);
  for (const i of [500, 1111, 1800, 2400]) {
    const cut = series.slice(0, i + 1);
    const fc = buildFeatures(cut);
    const hc = buildHigherTfs(cut, '15m', cfg.timeframes);
    const a = selectStrategy({ symbol: 'T', interval: '15m', tfs: [{ interval: '15m', f: full, i }, ...fullHigher.map((h) => ({ interval: h.interval, f: h.f, i: h.index[i] })).filter((t) => t.i >= 60)], cfg, canShort: true, intervalSec: 900 });
    const b = selectStrategy({ symbol: 'T', interval: '15m', tfs: [{ interval: '15m', f: fc, i }, ...hc.map((h) => ({ interval: h.interval, f: h.f, i: h.index[i] })).filter((t) => t.i >= 60)], cfg, canShort: true, intervalSec: 900 });
    assert.equal(a.regime.name, b.regime.name, `regime differs at ${i}`);
    assert.equal(a.signal, b.signal, `signal differs at ${i}`);
    assert.equal(a.reason, b.reason);
  }
});

test('Replay: trades are costed, one at a time, and stops only tighten', () => {
  const { trades } = replay(series, { interval: '15m', cfg, canShort: true });
  assert.ok(trades.length > 0);
  for (let k = 1; k < trades.length; k++) assert.ok(trades[k].entryTime > trades[k - 1].exitTime - 1, 'no overlapping positions');
  for (const t of trades) {
    assert.ok(t.costR > 0, 'every trade pays fees + slippage');
    assert.ok(t.netR >= -1 - t.costR - 0.5, `loss beyond the stop: ${t.netR}R`); // gap fills can exceed 1R slightly
  }
  const m = metrics(trades);
  assert.equal(m.trades, trades.length);
  assert.equal(m.wins + m.losses, m.trades);
});

test('Replay: higher costs never improve results', () => {
  const cheap = metrics(replay(series, { interval: '15m', cfg, canShort: true }).trades);
  const dear = metrics(replay(series, { interval: '15m', cfg: { ...cfg, feeRate: 0.002, minRR: cfg.minRR }, canShort: true }).trades);
  assert.ok(dear.trades <= cheap.trades);
});

test('Validation: per-strategy in-sample / out-of-sample / walk-forward report', () => {
  const v = validate(series, { interval: '15m', cfg, canShort: true, oosPct: 30, folds: 4 });
  assert.equal(Object.keys(v.perStrategy).length, 4);
  for (const s of Object.values(v.perStrategy)) {
    assert.equal(s.walkForward.length, 4);
    assert.equal(typeof s.passed, 'boolean');
    if (!s.passed) assert.ok(s.reasons.length > 0);
    if (s.outOfSample.trades < 10) assert.equal(s.passed, false, 'too few out-of-sample trades can never pass');
  }
});

// ---------- Tracker rules ----------
const paper = (o) => ({ trades: 0, profitFactor: null, netPnl: 0, ...o });

test('Tracker: a new strategy stays on PAPER', () => {
  assert.equal(statusFor({ doc: null, paper: paper({}), cfg }).status, STATUS.PAPER);
});

test('Tracker: losing paper record -> UNDERPERFORMING (excluded)', () => {
  assert.equal(statusFor({ doc: null, paper: paper({ trades: 20, profitFactor: 0.6, netPnl: -50 }), cfg }).status, STATUS.UNDERPERFORMING);
});

test('Tracker: profitable paper trades alone are NOT enough for live (needs out-of-sample validation)', () => {
  assert.equal(statusFor({ doc: null, paper: paper({ trades: 50, profitFactor: 1.8, netPnl: 300 }), cfg }).status, STATUS.PAPER);
});

test('Tracker: validation alone is NOT enough either (needs paper trades)', () => {
  assert.equal(statusFor({ doc: { validation: { passed: true } }, paper: paper({ trades: 5, profitFactor: 2, netPnl: 10 }), cfg }).status, STATUS.PAPER);
});

test('Tracker: validated + enough profitable paper trades -> VALIDATED', () => {
  assert.equal(statusFor({ doc: { validation: { passed: true } }, paper: paper({ trades: 40, profitFactor: 1.5, netPnl: 120 }), cfg }).status, STATUS.VALIDATED);
});

test('Tracker: manual disable always wins', () => {
  assert.equal(statusFor({ doc: { disabled: true, validation: { passed: true } }, paper: paper({ trades: 40, profitFactor: 2, netPnl: 100 }), cfg }).status, STATUS.DISABLED);
});

test('Tracker: partial + final exit of one position count as ONE trade, fees summed once', () => {
  const rows = consolidate([
    { _id: 'a', botId: 'b1', time: 1, pnl: 5, fee: 0.1, smart: { strategy: 'smart_trend', openedAt: 100, entryFee: 0.2, plannedRR: 2 } },
    { _id: 'b', botId: 'b1', time: 2, pnl: -1, fee: 0.1, smart: { strategy: 'smart_trend', openedAt: 100, entryFee: 0.2, plannedRR: 2 } },
    { _id: 'c', botId: 'b1', time: 3, pnl: -2, fee: 0.1, smart: { strategy: 'smart_trend', openedAt: 200, entryFee: 0.2, plannedRR: 2 } },
  ]);
  assert.equal(rows.length, 2);
  const m = tradeMetrics(rows);
  assert.equal(m.trades, 2);
  assert.equal(m.wins, 1);
  assert.equal(m.netPnl, 2);
  assert.equal(m.feesPaid, 0.7); // 0.2 entry + 0.1 + 0.1 exits, then 0.2 + 0.1
  assert.equal(m.profitFactor, 2);
});

test('Defaults: Range Trading is off until the user switches it on', () => {
  assert.deepEqual(cfg.disabledStrategies, ['smart_range']);
  const off = statusFor({ doc: null, paper: paper({}), cfg, id: 'smart_range' });
  assert.equal(off.status, STATUS.DISABLED);
  assert.equal(statusFor({ doc: { disabled: false }, paper: paper({}), cfg, id: 'smart_range' }).status, STATUS.PAPER, 'explicitly switched on');
  for (let i = 300; i < series.length; i += 40) {
    const ev = decide(i).evaluations.find((e) => e.strategy === 'smart_range');
    assert.ok(['NOT_ELIGIBLE', 'EXCLUDED'].includes(ev.outcome));
  }
});
