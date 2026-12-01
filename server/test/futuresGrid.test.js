import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLevels, planGrid, initGridState, initialCells, gridMoves, trailShift, exitTrigger, backtestFuturesGrid, liqPrice } from '../src/bot/futuresGrid.js';
import { makeCandles, makeRange } from './helpers.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('arithmetic levels: Binance screenshot setup 58-188, 88 grids = 1.477 USDT step, density 0.39', () => {
  const lv = buildLevels(58, 188, 88, 'arithmetic');
  assert.equal(lv.length, 89);
  near(lv[1] - lv[0], 130 / 88, 1e-6);
  assert.equal(lv.at(-1), 188);
  const p = planGrid({ lower: 58, upper: 188, grids: 88, mode: 'arithmetic', direction: 'long', leverage: 1, investment: 1000, price: 103 });
  assert.ok(p.ok, p.errors.join());
  near(p.step, 1.4772727, 1e-6);
  near(+p.density.toFixed(2), 0.39, 1e-9);
  assert.equal(p.densityLabel, 'Low, fewer fills');
});

test('geometric levels have equal ratios', () => {
  const lv = buildLevels(100, 200, 10, 'geometric');
  const r0 = lv[1] / lv[0];
  for (let i = 1; i < lv.length; i++) near(lv[i] / lv[i - 1], r0, 1e-8);
});

test('plan: fully filled grid uses the whole investment as margin; liquidation warning when inside range', () => {
  const p = planGrid({ lower: 58, upper: 188, grids: 88, direction: 'long', leverage: 5, investment: 1000, price: 103 });
  assert.ok(p.ok);
  assert.ok(p.liqInsideRange, 'at 5x a 58-188 long grid liquidates inside the range');
  assert.ok(p.warnings.some((w) => /Liquidation risk/.test(w)));
  assert.ok(p.maxSafeLeverage < 5);
  const safe = planGrid({ lower: 58, upper: 188, grids: 88, direction: 'long', leverage: 1, investment: 1000, price: 103 });
  assert.equal(safe.liqInsideRange, false);
});

test('plan rejects a step that does not cover fees and a price outside the range', () => {
  assert.equal(planGrid({ lower: 100, upper: 101, grids: 50, leverage: 1, investment: 100, price: 100.5 }).ok, false);
  assert.equal(planGrid({ lower: 100, upper: 120, grids: 10, leverage: 1, investment: 100, price: 130 }).ok, false);
});

test('long: cells above price start filled; buy on the way down, sell one level up', () => {
  const p = planGrid({ lower: 90, upper: 110, grids: 4, direction: 'long', leverage: 1, investment: 100, price: 101 });
  const g = initGridState(p);
  // levels 90 95 100 105 110; price 101 is inside cell 2 (100-105), which waits for a dip; only 105-110 is above
  assert.deepEqual(initialCells(g, 101), [3]);
  g.cells[3] = { filled: true, qty: 1, entry: 101, cost: 101 };
  let m = gridMoves(g, 101, 99.5);
  assert.deepEqual(m.open, [2]); // crossed 100 -> cell 100-105 buys
  g.cells[2] = { filled: true, qty: 1, entry: 100, cost: 100 };
  m = gridMoves(g, 99.5, 94.5);
  assert.deepEqual(m.open, [1]); // crossed 95 -> cell 95-100 buys
  g.cells[1] = { filled: true, qty: 1, entry: 95, cost: 95 };
  m = gridMoves(g, 94.5, 105.2);
  assert.deepEqual(m.close, [1, 2]); // 95-100 sells at 100, 100-105 sells at 105; 105-110 still waits for 110
});

test('short mirrors long', () => {
  const p = planGrid({ lower: 90, upper: 110, grids: 4, direction: 'short', leverage: 1, investment: 100, price: 101 });
  const g = initGridState(p);
  assert.deepEqual(initialCells(g, 101), [0, 1]); // 90-95 and 95-100 are below price
  const m = gridMoves(g, 101, 105.5);
  assert.deepEqual(m.open, [2]); // crossed 105 = top of cell 2
});

test('trailing up shifts the grid until price is inside the top cell, then opens it', () => {
  const p = planGrid({ lower: 90, upper: 110, grids: 4, direction: 'long', leverage: 1, investment: 100, price: 101 });
  const g = initGridState(p, { trailing: true });
  const i = trailShift(g, 117);
  assert.equal(i, 3);
  assert.deepEqual(g.levels, [100, 105, 110, 115, 120]);
  assert.equal(g.shifts, 2);
  assert.equal(trailShift(initGridState(p, { trailing: true, trailLimit: 112 }), 117), -1, 'limit stops trailing');
});

test('stop-loss / take-profit triggers', () => {
  const p = planGrid({ lower: 90, upper: 110, grids: 4, direction: 'long', leverage: 1, investment: 100, price: 101 });
  const g = initGridState(p, { stopLossPrice: 85, takeProfitPrice: 120 });
  assert.equal(exitTrigger(g, 84), 'stop-loss');
  assert.equal(exitTrigger(g, 121), 'take-profit');
  assert.equal(exitTrigger(g, 100), null);
});

test('backtest: a ranging market makes grid profit with matched trades', () => {
  const candles = makeRange(600, { lo: 95, hi: 105, period: 40 });
  const r = backtestFuturesGrid(candles, { lower: 92, upper: 108, grids: 16, direction: 'long', leverage: 2, investment: 1000, feeRate: 0.0005, slippageBps: 2 });
  assert.ok(r.ok, r.errors?.join());
  assert.ok(r.summary.matchedTrades > 50, `matched ${r.summary.matchedTrades}`);
  assert.ok(r.summary.gridProfit > 0);
  assert.equal(r.summary.stopped, null);
});

test('backtest: a crash at high leverage liquidates a long grid', () => {
  const candles = makeCandles([{ bars: 20, drift: 0, vol: 0.002 }, { bars: 200, drift: -0.004, vol: 0.004 }], { start: 100 });
  const r = backtestFuturesGrid(candles, { lower: 50, upper: 120, grids: 20, direction: 'long', leverage: 5, investment: 1000 });
  assert.ok(r.ok);
  assert.equal(r.summary.stopped?.reason, 'liquidated');
  assert.ok(r.summary.totalPnl < 0);
});

test('backtest: trailing up follows an uptrend', () => {
  const candles = makeCandles([{ bars: 300, drift: 0.003, vol: 0.004 }], { start: 100 });
  const r = backtestFuturesGrid(candles, { lower: 90, upper: 110, grids: 10, direction: 'long', leverage: 1, investment: 1000, trailing: true });
  assert.ok(r.summary.trailingShifts > 0);
  assert.ok(r.summary.finalRange[1] > 110);
});

test('liquidation price model matches the paper broker formula', () => {
  near(liqPrice(100, 2, 'long', 0.01), (100 * 0.5) / 0.99);
  near(liqPrice(100, 2, 'short', 0.01), (100 * 1.5) / 1.01);
});
