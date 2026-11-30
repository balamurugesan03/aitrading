// Integration test: a Smart signal goes through the central risk engine (balance, position size, exposure,
// kill switch...) exactly like every other strategy. Uses a throw-away JSON store in a temp folder - never the
// real database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-risk-'));
process.env.MONGO_URI = ''; // force the file store
process.env.DATA_DIR = dir;

let db; let evaluateRisk; let updateSettings; let performance; let recordDecision; let recentDecisions; let setDisabled; let saveValidation;
const user = { _id: 'test-user-smart' };

before(async () => {
  ({ db } = await import('../src/db/index.js'));
  await (await import('../src/db/index.js')).initDb();
  ({ evaluateRisk } = await import('../src/bot/riskEngine.js'));
  ({ updateSettings } = await import('../src/bot/safety.js'));
  ({ performance, recordDecision, recentDecisions, setDisabled, saveValidation } = await import('../src/smart/tracker.js'));
  await db.wallet.insert({ kind: 'paper', userId: user._id, balances: { USDT: 10000 } });
});

after(async () => {
  const { closeDb } = await import('../src/db/index.js');
  await closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

// The shape smart/engine.js produces for an accepted long.
const smartSignal = (o = {}) => ({
  symbol: 'BTCUSDT', price: 100, signal: 'LONG', strategy: 'smart_selector', strategyUsed: 'smart_trend', strategyName: 'Smart: Trend Following',
  probability: 0.45, expectedReturnPct: 0.4, expectedRiskPct: 1.82, rr: 1.9, edgeR: 0.25, quality: 'B',
  stopLoss: 98.5, takeProfit: 104, regime: { name: 'BULL_TREND', smart: 'STRONG_BULL', label: 'Strong Bullish Trend', metrics: { atrPercentile: 50 } },
  ...o,
});

test('Risk engine approves a qualified smart signal and sizes it from the stop + costs', { timeout: 60000 }, async () => {
  const r = await evaluateRisk(smartSignal(), { user, mode: 'paper', exchange: 'binance' });
  const failed = r.gates.filter((g) => !g.pass).map((g) => `${g.name}: ${g.note}`);
  // Position-size gate depends on the exchange minimum (network); everything else must pass.
  assert.deepEqual(failed.filter((x) => !x.startsWith('Position size')), []);
  if (r.approved) {
    // 1% of 10,000 = 100 at risk; 1.82% risk distance -> ~5,494 notional, capped at 25% of equity = 2,500.
    assert.ok(r.position.notional <= 2500 + 1e-6);
  }
});

test('Risk engine still rejects when the kill switch is off - the smart layer cannot bypass it', { timeout: 60000 }, async () => {
  await updateSettings(user._id, { tradingEnabled: false });
  const r = await evaluateRisk(smartSignal(), { user, mode: 'paper', exchange: 'binance' });
  assert.equal(r.approved, false);
  assert.ok(r.rejectedBy.includes('Kill switch'));
  await updateSettings(user._id, { tradingEnabled: true });
});

test('Risk engine rejects a grade-D smart signal (strategy with a proven negative record)', { timeout: 60000 }, async () => {
  const r = await evaluateRisk(smartSignal({ quality: 'D', expectedReturnPct: -0.1 }), { user, mode: 'paper', exchange: 'binance' });
  assert.equal(r.approved, false);
  assert.ok(r.rejectedBy.includes('Quality') || r.rejectedBy.includes('Expected return'));
});

test('Decision log + performance tracker on the real store', async () => {
  const decision = {
    symbol: 'ETHUSDT', interval: '15m', time: 1, regime: { name: 'STRONG_BEAR', label: 'Strong Bearish Trend' }, marketStatus: 'TRENDING',
    selected: { strategy: 'smart_trend', name: 'Trend Following' }, signal: 'HOLD', candidate: 'SHORT CANDIDATE', decision: 'REJECTED',
    reason: 'Reward : risk after costs: 1.21 after costs (gross 1.4, min 1.5)', nextAction: 'Wait', confidence: 70, evaluations: [],
  };
  await recordDecision(user._id, decision, { source: 'scan' });
  const log = await recentDecisions(user._id, { symbol: 'ETHUSDT' });
  assert.equal(log.length, 1);
  assert.equal(log[0].decision, 'REJECTED');

  // Two closed paper trades of the trend strategy.
  await db.trades.insert({ userId: user._id, botId: 'b', mode: 'paper', symbol: 'BTCUSDT', side: 'SELL', pnl: 20, fee: 1, time: 10, smart: { strategy: 'smart_trend', regime: 'STRONG_BULL', openedAt: 1, entryFee: 1, plannedRR: 2 } });
  await db.trades.insert({ userId: user._id, botId: 'b', mode: 'paper', symbol: 'BTCUSDT', side: 'SELL', pnl: -10, fee: 1, time: 20, smart: { strategy: 'smart_trend', regime: 'RANGE', openedAt: 2, entryFee: 1, plannedRR: 1.6 } });
  const perf = await performance(user._id);
  const t = perf.find((s) => s.strategy === 'smart_trend');
  assert.equal(t.signals, 1);
  assert.equal(t.rejected, 1);
  assert.equal(t.paper.trades, 2);
  assert.equal(t.paper.netPnl, 10);
  assert.equal(t.paper.feesPaid, 4);
  assert.equal(t.status, 'PAPER');
  assert.deepEqual(Object.keys(t.byRegime).sort(), ['RANGE', 'STRONG_BULL']);

  await setDisabled(user._id, 'smart_range', true);
  assert.equal((await performance(user._id)).find((s) => s.strategy === 'smart_range').status, 'DISABLED');

  await saveValidation(user._id, { perStrategy: { smart_pullback: { passed: true, reasons: [], outOfSample: { trades: 12 } } } }, { symbols: ['BTCUSDT'], interval: '1h' });
  const pb = (await performance(user._id)).find((s) => s.strategy === 'smart_pullback');
  assert.equal(pb.validation.passed, true);
  assert.equal(pb.status, 'PAPER', 'validated but no paper trades yet -> still paper only');
});
