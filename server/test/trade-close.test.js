// Do open trades close automatically? Tests the bot engine's exit logic (the position guard runs exactly these two
// functions every ~2 s on the live price): take-profit, stop-loss, break-even, trailing stop, max hold time -
// for Smart Selector positions AND ordinary bot positions (nothing the Smart layer added may break them).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { positionPatch, exitDue } from '../src/bot/engine.js';
import { selectStrategy } from '../src/smart/selector.js';
import { buildFeatures } from '../src/smart/features.js';
import { smartConfig } from '../src/smart/config.js';
import { makeCandles } from './helpers.js';

const bot = (position, o = {}) => ({ _id: 'b1', exchange: 'binance', symbol: 'BTCUSDT', strategy: 'smart_selector', mode: 'paper', trailingStop: true, trailAtr: 2.5, position, ...o });
// Long: entry 100, stop 98, target 104, 1 unit (cost incl. entry fee).
const longPos = (o = {}) => ({ side: 'long', qty: 1, entry: 100, cost: 100.1, stopLoss: 98, initialStop: 98, takeProfit: 104, highest: 100, lowest: 100, openedAt: Date.now(), ...o });
const smart = (o = {}) => ({ strategy: 'smart_trend', regime: 'STRONG_BULL', initialRisk: 2, costFrac: 0.0032, breakEvenAtR: 1, trailAtr: 2.5, breakEvenDone: false, partial: null, ...o });
// Applies one guard pass: bookkeeping patch, then the exit decision.
const guard = (b, price, atr = 1) => {
  const patch = positionPatch(b, price, atr);
  const next = patch ? { ...b, position: { ...b.position, ...patch } } : b;
  return { bot: next, exit: exitDue(next, price) };
};

test('Take-profit closes the trade automatically', () => {
  assert.equal(guard(bot(longPos({ smart: smart() })), 104.2).exit, 'Take-profit hit');
});

test('Stop-loss closes the trade automatically', () => {
  assert.equal(guard(bot(longPos({ smart: smart() })), 97.9).exit, 'Stop-loss hit');
});

test('Price between stop and target: the trade stays open', () => {
  assert.equal(guard(bot(longPos({ smart: smart() })), 101).exit, null);
});

test('Break-even: after +1R the stop moves to entry + costs, then closes there - not at the original stop', () => {
  let b = bot(longPos({ smart: smart() }));
  ({ bot: b } = guard(b, 102.1)); // +1.05R
  assert.ok(b.position.smart.breakEvenDone);
  assert.ok(b.position.stopLoss >= 100 * 1.0032 - 1e-9, `stop ${b.position.stopLoss}`);
  const { exit } = guard(b, 100.2); // falls back to break-even
  assert.ok(exit, 'closed at break-even');
});

test('Trailing stop follows price up and closes on the pullback', () => {
  let b = bot(longPos({ smart: smart({ breakEvenAtR: 0 }), takeProfit: 200 }));
  ({ bot: b } = guard(b, 110, 1)); // new high 110 -> trail 107.5
  assert.equal(b.position.stopLoss, 107.5);
  assert.equal(guard(b, 108).exit, null);
  assert.equal(guard(b, 107.4).exit, 'Stop-loss hit');
});

test('The stop never moves farther away (never loosens)', () => {
  let b = bot(longPos({ smart: smart() }));
  ({ bot: b } = guard(b, 103, 1));
  const tightened = b.position.stopLoss;
  ({ bot: b } = guard(b, 101, 5)); // much wider ATR would put the trail lower
  assert.ok(b.position.stopLoss >= tightened);
});

test('Short positions close on take-profit and stop-loss too', () => {
  const s = { side: 'short', qty: 1, entry: 100, cost: 99.9, stopLoss: 102, initialStop: 102, takeProfit: 96, highest: 100, lowest: 100, openedAt: Date.now(), smart: smart() };
  assert.equal(guard(bot(s), 95.8).exit, 'Take-profit hit');
  assert.equal(guard(bot(s), 102.1).exit, 'Stop-loss hit');
});

test('Max hold time closes the trade automatically', () => {
  const b = bot(longPos({ smart: smart(), openedAt: Date.now() - 61 * 60000 }), { maxHoldMin: 60 });
  assert.match(guard(b, 101).exit, /Trade duration/);
});

test('Ordinary (non-smart) bots still close exactly as before', () => {
  const b = bot(longPos(), { strategy: 'adaptive' });
  assert.equal(guard(b, 104.5).exit, 'Take-profit hit');
  assert.equal(guard(b, 97.5).exit, 'Stop-loss hit');
  assert.equal(guard(b, 101).exit, null);
});

test('Selector gives EXIT when a strong trend turns against the open position', () => {
  const c = makeCandles([{ bars: 500, drift: 0.002, vol: 0.004 }, { bars: 400, drift: -0.004, vol: 0.004 }]);
  const f = buildFeatures(c);
  const cfg = smartConfig({ minQuoteVolume24h: 0 });
  let exits = 0;
  for (let i = 600; i < c.length; i++) {
    const d = selectStrategy({ symbol: 'T', interval: '15m', tfs: [{ interval: '15m', f, i }], cfg, position: { side: 'long' }, intervalSec: 900 });
    if (d.signal === 'EXIT') { exits++; assert.equal(d.regime.name, 'STRONG_BEAR'); }
  }
  assert.ok(exits > 0, 'a long is told to exit in a strong downtrend');
});
