// Advanced Trade Quality Filter for Smart candidates.
// Validates stop distance, ATR, fees + slippage, reward:risk AFTER costs, cost share of the stop, volume,
// liquidity and volatility. Balance, position size and exposure are validated afterwards by the central risk
// engine (bot/riskEngine.js) - the same hard gates every other strategy goes through.
import { roundTripCost } from './config.js';
import { volRatio, quoteVolume24h } from './features.js';

// Reward / risk after costs for one candidate (prices; costs as a fraction of entry).
export function netRewardRisk({ entry, stopLoss, takeProfit }, costFrac) {
  const risk = Math.abs(entry - stopLoss);
  const reward = Math.abs(takeProfit - entry);
  const cost = entry * costFrac;
  return {
    risk, reward, cost,
    grossRR: risk ? reward / risk : 0,
    netRR: risk + cost > 0 ? (reward - cost) / (risk + cost) : 0,
    costShareOfStop: risk ? cost / risk : Infinity,
    riskPct: (risk / entry) * 100,
    rewardPct: (reward / entry) * 100,
    costPct: costFrac * 100,
  };
}

/**
 * @param cand  strategy candidate (side, entry, stopLoss, takeProfit, strategy)
 * @param ctx   { f, i, cfg, intervalSec, quoteVolume24h (optional, from the exchange ticker) }
 * @returns { pass, checks, rejections, economics }
 */
export function qualityCheck(cand, ctx) {
  const { f, i, cfg } = ctx;
  const checks = [];
  const add = (name, pass, note) => checks.push({ name, pass: Boolean(pass), note });
  const dir = cand.side === 'SHORT' ? -1 : 1;
  const atr = f.atr[i];
  const eco = netRewardRisk(cand, roundTripCost(cfg));

  add('Stop on the correct side', (cand.entry - cand.stopLoss) * dir > 0 && (cand.takeProfit - cand.entry) * dir > 0, `Entry ${fmt(cand.entry)}, stop ${fmt(cand.stopLoss)}, target ${fmt(cand.takeProfit)}`);
  const stopAtr = eco.risk / atr;
  add('Stop distance', stopAtr >= cfg.minStopAtr && stopAtr <= cfg.maxStopAtr, `Stop ${stopAtr.toFixed(2)} ATR away (allowed ${cfg.minStopAtr}-${cfg.maxStopAtr})`);
  add('Costs vs stop', eco.costShareOfStop <= cfg.maxCostShareOfStop, `Fees + slippage ${(eco.costShareOfStop * 100).toFixed(1)}% of the stop distance (max ${(cfg.maxCostShareOfStop * 100).toFixed(0)}%)`);
  add('Reward : risk after costs', eco.netRR >= cfg.minRR, `${eco.netRR.toFixed(2)} after costs (gross ${eco.grossRR.toFixed(2)}, min ${cfg.minRR})`);
  const atrPct = f.atrPct[i];
  add('Volatility', atrPct >= cfg.minAtrPct && atrPct <= cfg.maxAtrPct && (f.atrPctile[i] ?? 0) <= cfg.maxAtrPercentile,
    `ATR ${atrPct.toFixed(3)}% of price, ${Math.round(f.atrPctile[i] ?? 0)}th percentile (allowed ${cfg.minAtrPct}-${cfg.maxAtrPct}%, <= ${cfg.maxAtrPercentile}th)`);
  // Breakouts carry their own (stricter) breakout-bar volume check; others need normal participation.
  if (cand.strategy !== 'smart_breakout') {
    const vr = volRatio(f, i);
    add('Volume', vr >= cfg.minVolumeRatio, `Volume ${vr.toFixed(2)}x the 20-bar average (min ${cfg.minVolumeRatio})`);
  }
  const qv = ctx.quoteVolume24h ?? quoteVolume24h(f, i, ctx.intervalSec);
  add('Liquidity', qv >= cfg.minQuoteVolume24h, `24h traded value ${compact(qv)} (min ${compact(cfg.minQuoteVolume24h)})`);

  const rejections = checks.filter((c) => !c.pass);
  return {
    pass: rejections.length === 0,
    checks,
    rejections,
    economics: {
      riskPct: +eco.riskPct.toFixed(3), rewardPct: +eco.rewardPct.toFixed(3), costPct: +eco.costPct.toFixed(3),
      grossRR: +eco.grossRR.toFixed(2), netRR: +eco.netRR.toFixed(2), costShareOfStop: +eco.costShareOfStop.toFixed(3),
      stopAtr: +stopAtr.toFixed(2),
    },
  };
}

const fmt = (v) => (Number.isFinite(v) ? (+v).toPrecision(6) : '—');
const compact = (v) => (v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : `${Math.round(v)}`);
