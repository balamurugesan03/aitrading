// Smart Adaptive Strategy Selector - configuration.
// Every threshold lives here; a user's overrides (settings.smart) are merged on top and validated.

export const SMART_STRATEGY_ID = 'smart_selector';

export const SMART_DEFAULTS = {
  // ---- Timeframes ----
  timeframes: ['5m', '15m', '1h', '4h'], // analysed for regime confirmation (only those at or above the bot's own)

  // ---- Regime detection ----
  adxTrend: 20, // ADX at/above this = a directional market
  adxStrong: 25, // ADX at/above this (+ full EMA stack) = a strong trend
  adxRange: 20, // ADX below this allows a range classification
  highVolPercentile: 90, // ATR% percentile at/above this = high volatility
  lowVolPercentile: 15, // Bollinger-width percentile at/below this = low volatility (squeeze)
  breakoutVolumeRatio: 1.5, // breakout bar volume / 20-bar average

  // ---- Strategy parameters ----
  targetRR: 2, // gross reward : risk the trend / pullback strategies aim for
  crossoverLookback: 10, // trend following: EMA 20/50 cross must be this recent
  rangeLookback: 40, // range trading: bars that define the range
  rangeMinWidthAtr: 3, // a range narrower than this many ATR is noise
  rangeMaxWidthAtr: 14, // wider than this is not a range
  rangeEdgePct: 0.2, // "near support/resistance" = inside the outer 20% of the range
  rangeStopAtr: 0.75, // stop beyond the range boundary
  consolidationBars: 20, // breakout: bars of the consolidation box
  consolidationMaxWidthAtr: 6, // box must be tighter than this many ATR
  breakoutRecentBars: 3, // the breakout must have happened within this many bars
  requireRetest: true, // breakout: wait for a retest unless the breakout bar is exceptionally strong
  strongBreakoutVolumeRatio: 2.5, // ...this strong (volume) skips the retest
  pullbackLookback: 6, // pullback: bars in which price must have touched EMA 20 / 50
  minConfidence: 55, // a strategy's setup confidence must reach this

  // ---- Trade quality filter ----
  minRR: 1.5, // minimum reward : risk AFTER fees and slippage
  maxCostShareOfStop: 0.25, // reject when round-trip costs exceed 25% of the stop distance
  feeRate: 0.001, // per side (Binance spot taker 0.1%)
  slippageBps: 5, // per side
  spreadBps: 2, // round trip
  minStopAtr: 0.5, // stop closer than this many ATR = inside the noise
  maxStopAtr: 4, // stop wider than this many ATR = setup too loose
  minVolumeRatio: 0.7, // last bar volume / 20-bar average (non-breakout strategies)
  minQuoteVolume24h: 2e6, // minimum 24h traded value in quote currency (liquidity)
  minAtrPct: 0.08, // ATR as % of price: below this the market is too dead to cover costs
  maxAtrPct: 8, // above this the market is too wild
  maxAtrPercentile: 97, // extreme volatility: stand aside

  // ---- Position management ----
  breakEvenAtR: 1, // move the stop to break-even (+ costs) after +1R; 0 = off
  partialEnabled: false, // optional partial profit booking (paper mode)
  partialAtR: 1.5, // book part of the position at +1.5R
  partialPct: 50, // ...this % of it
  trailAtr: 2.5, // ATR trailing stop width (only ever tightens the stop)
  // Trend strategies (Trend Following, Pullback): 'runner' = no fixed target; a wide ATR trailing stop and the end of
  // the trend (EMA 20 crossing back through EMA 50) close the trade, so the rare large trend moves are kept.
  // 'target' = fixed take-profit at targetRR like the other strategies. Validation (2018-2026, 13 pairs, 1d): runner's
  // extra profit came from 3 trades in the 2021 bull run, so 'target' is the default and 'runner' is opt-in.
  trendExitMode: 'target',
  // Off by default (the user can switch them on): Range Trading lost money on 1h, 4h and 1d, on both the
  // development pairs and 10 unseen pairs.
  disabledStrategies: ['smart_range'],
  // Recommended bot timeframe: 1d was the only timeframe with a positive out-of-sample result on unseen pairs;
  // 1h was negative on 9 of 10 of them. Shorter timeframes pay proportionally more in fees.
  recommendedInterval: '1d',
  runnerTrailAtr: 3.5,
  runnerBreakEvenAtR: 0, // 0 = off: a break-even stop at +1R cuts trend trades on normal pullbacks

  // ---- Validation / promotion ----
  minSamplesForProbability: 15, // historical setups needed before the empirical win rate is trusted
  explorationPriorPct: 3, // unproven strategy: assumed win probability = break-even + this many points (paper only)
  minPaperTrades: 30, // paper trades a strategy needs before it can be recommended for live
  minProfitFactor: 1.2, // paper + out-of-sample profit factor needed for promotion
  underperformAfterTrades: 15, // judge a strategy as underperforming only after this many trades
  underperformProfitFactor: 0.9, // profit factor below this = underperforming -> excluded from selection

  // ---- AI layer ----
  aiTtlMin: 30, // cached Claude explanation lifetime per (pair, timeframe, regime, decision)
};

// Allowed ranges for user overrides. [min, max]
const RANGES = {
  adxTrend: [10, 40], adxStrong: [15, 50], adxRange: [10, 35], highVolPercentile: [60, 99], lowVolPercentile: [1, 40],
  breakoutVolumeRatio: [1, 5], targetRR: [1, 6], crossoverLookback: [1, 50], rangeLookback: [20, 200], rangeMinWidthAtr: [1, 20],
  rangeMaxWidthAtr: [3, 50], rangeEdgePct: [0.05, 0.4], rangeStopAtr: [0.1, 3], consolidationBars: [8, 100],
  consolidationMaxWidthAtr: [1, 20], breakoutRecentBars: [1, 10], strongBreakoutVolumeRatio: [1.5, 10], pullbackLookback: [2, 20],
  minConfidence: [30, 95], minRR: [1, 10], maxCostShareOfStop: [0.01, 0.5], feeRate: [0, 0.01], slippageBps: [0, 100],
  spreadBps: [0, 100], minStopAtr: [0.1, 3], maxStopAtr: [1, 10], minVolumeRatio: [0, 5], minQuoteVolume24h: [0, 1e11],
  minAtrPct: [0, 5], maxAtrPct: [0.5, 50], maxAtrPercentile: [50, 100], breakEvenAtR: [0, 5], partialAtR: [0.5, 10],
  partialPct: [10, 90], trailAtr: [0.5, 10], runnerTrailAtr: [1, 10], runnerBreakEvenAtR: [0, 10], minSamplesForProbability: [5, 500], explorationPriorPct: [0, 10],
  minPaperTrades: [10, 1000], minProfitFactor: [1, 5], underperformAfterTrades: [5, 500], underperformProfitFactor: [0.1, 2], aiTtlMin: [1, 1440],
};
const BOOLEANS = ['requireRetest', 'partialEnabled'];
const TIMEFRAMES = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'];

// Validates a user's overrides; throws on an out-of-range value (never silently weakens a filter).
export function validateSmartConfig(patch = {}) {
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (RANGES[k]) {
      const n = Number(v);
      const [lo, hi] = RANGES[k];
      if (!Number.isFinite(n) || n < lo || n > hi) throw Object.assign(new Error(`${k} must be between ${lo} and ${hi}`), { status: 400 });
      out[k] = n;
    } else if (BOOLEANS.includes(k)) out[k] = Boolean(v);
    else if (k === 'timeframes') {
      if (!Array.isArray(v) || !v.length || v.some((t) => !TIMEFRAMES.includes(t))) throw Object.assign(new Error(`timeframes must be a list of ${TIMEFRAMES.join(', ')}`), { status: 400 });
      out.timeframes = [...new Set(v)];
    }
  }
  if (patch.disabledStrategies !== undefined) {
    const ids = ['smart_trend', 'smart_range', 'smart_breakout', 'smart_pullback'];
    if (!Array.isArray(patch.disabledStrategies) || patch.disabledStrategies.some((x) => !ids.includes(x))) throw Object.assign(new Error(`disabledStrategies must list only ${ids.join(', ')}`), { status: 400 });
    out.disabledStrategies = [...new Set(patch.disabledStrategies)];
  }
  if (patch.trendExitMode !== undefined) {
    if (!['runner', 'target'].includes(patch.trendExitMode)) throw Object.assign(new Error('trendExitMode must be runner or target'), { status: 400 });
    out.trendExitMode = patch.trendExitMode;
  }
  const merged = { ...SMART_DEFAULTS, ...out };
  if (merged.adxStrong < merged.adxTrend) throw Object.assign(new Error('adxStrong must be at least adxTrend'), { status: 400 });
  if (merged.rangeMaxWidthAtr <= merged.rangeMinWidthAtr) throw Object.assign(new Error('rangeMaxWidthAtr must exceed rangeMinWidthAtr'), { status: 400 });
  if (merged.maxStopAtr <= merged.minStopAtr) throw Object.assign(new Error('maxStopAtr must exceed minStopAtr'), { status: 400 });
  return out;
}

export const smartConfig = (overrides = {}) => ({ ...SMART_DEFAULTS, ...(overrides || {}) });

// Round-trip trading cost as a fraction of price: fee both ways + slippage both ways + spread.
export const roundTripCost = (cfg) => 2 * cfg.feeRate + (2 * cfg.slippageBps + cfg.spreadBps) / 10000;
