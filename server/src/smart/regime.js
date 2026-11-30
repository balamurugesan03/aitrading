// Smart Market Regime Detection.
// Classifies a pair into one of nine regimes from EMA 20/50/200, RSI, ADX, ATR, MACD, Bollinger width, volume,
// support/resistance and price action on the primary timeframe, then confirms it against the higher timeframes.
// No single indicator decides: each regime needs several independent conditions.
import { volRatio, highLow, emaStack, slope, snapshotAt } from './features.js';

export const SMART_REGIMES = {
  STRONG_BULL: { label: 'Strong Bullish Trend', status: 'TRENDING', dir: 1, legacy: 'BULL_TREND' },
  WEAK_BULL: { label: 'Weak Bullish Trend', status: 'TRENDING', dir: 1, legacy: 'BULL_TREND' },
  STRONG_BEAR: { label: 'Strong Bearish Trend', status: 'TRENDING', dir: -1, legacy: 'BEAR_TREND' },
  WEAK_BEAR: { label: 'Weak Bearish Trend', status: 'TRENDING', dir: -1, legacy: 'BEAR_TREND' },
  RANGE: { label: 'Sideways / Range', status: 'SIDEWAYS', dir: 0, legacy: 'SIDEWAYS' },
  BREAKOUT: { label: 'Breakout', status: 'BREAKOUT', dir: 0, legacy: 'BREAKOUT' },
  HIGH_VOL: { label: 'High Volatility', status: 'HIGH VOLATILITY', dir: 0, legacy: 'HIGH_VOLATILITY' },
  LOW_VOL: { label: 'Low Volatility', status: 'SIDEWAYS', dir: 0, legacy: 'LOW_VOLATILITY' },
  UNCERTAIN: { label: 'Uncertain / No Trade', status: 'NO TRADE', dir: 0, legacy: 'SIDEWAYS' },
};

// Trend direction and strength of one timeframe at bar i: -2 strong bear .. +2 strong bull.
export function trendBias(f, i, cfg) {
  const st = emaStack(f, i);
  const adx = f.adx[i] ?? 0;
  const hist = f.macd.hist[i];
  const rsi = f.rsi[i] ?? 50;
  let votes = 0;
  votes += st.dir; // price / EMA 20 / EMA 50 alignment
  if (st.has200) votes += f.candles[i].close > f.ema200[i] ? 1 : -1; // long-term side
  if (hist !== null) votes += hist > 0 ? 1 : -1; // momentum
  votes += rsi > 55 ? 1 : rsi < 45 ? -1 : 0;
  votes += Math.sign(slope(f.ema50, i, 10));
  const dir = votes >= 3 ? 1 : votes <= -3 ? -1 : 0;
  const strong = dir !== 0 && adx >= cfg.adxStrong && st.dir === dir;
  return { dir, strength: dir * (strong ? 2 : 1), votes, adx };
}

// Classifies bar i of one timeframe.
export function classifyBar(f, i, cfg) {
  const c = f.candles[i];
  const atr = f.atr[i];
  if (!atr || f.ema50[i] === null || f.adx[i] === null || f.atrPctile[i] === null || i < 60) {
    return { regime: 'UNCERTAIN', confidence: 0, reasons: ['Not enough history to classify the market'], breakoutDir: 0 };
  }
  const reasons = [];
  const adx = f.adx[i];
  const atrP = f.atrPctile[i];
  const bbP = f.bbPctile[i] ?? 50;
  const vr = volRatio(f, i);
  const st = emaStack(f, i);
  const bias = trendBias(f, i, cfg);
  const prev = highLow(f, i - 20, i - 1); // Donchian channel of the previous 20 bars
  const atrExpanding = f.atr[i - 5] ? atr > f.atr[i - 5] * 1.05 : false;

  // 1. Breakout: close beyond the 20-bar channel, on volume, with expanding volatility.
  const upBreak = c.close > prev.hi + 0.1 * atr;
  const downBreak = c.close < prev.lo - 0.1 * atr;
  if ((upBreak || downBreak) && vr >= cfg.breakoutVolumeRatio && atrExpanding) {
    reasons.push(`Close ${upBreak ? 'above the 20-bar high' : 'below the 20-bar low'} on ${vr.toFixed(2)}x volume with ATR expanding`);
    return { regime: 'BREAKOUT', confidence: Math.min(0.95, 0.55 + (vr - cfg.breakoutVolumeRatio) / 4), reasons, breakoutDir: upBreak ? 1 : -1, bias };
  }
  // 2. High volatility (no clean breakout): too wild for normal setups.
  if (atrP >= cfg.highVolPercentile) {
    reasons.push(`ATR is in the ${Math.round(atrP)}th percentile of recent bars`);
    return { regime: 'HIGH_VOL', confidence: Math.min(0.95, 0.5 + (atrP - cfg.highVolPercentile) / 20), reasons, breakoutDir: 0, bias };
  }
  // 3. Trends: EMA alignment + ADX + momentum votes must agree.
  if (bias.dir !== 0 && adx >= cfg.adxTrend && st.partial === bias.dir) {
    const strong = bias.strength === 2 * bias.dir && st.full;
    const side = bias.dir > 0 ? 'BULL' : 'BEAR';
    reasons.push(`EMA 20 ${bias.dir > 0 ? 'above' : 'below'} EMA 50${st.full ? ` and EMA 50 ${bias.dir > 0 ? 'above' : 'below'} EMA 200` : ''}, ADX ${adx.toFixed(1)}, ${Math.abs(bias.votes)}/5 trend votes`);
    return { regime: `${strong ? 'STRONG' : 'WEAK'}_${side}`, confidence: Math.min(0.95, 0.5 + (adx - cfg.adxTrend) / 40 + Math.abs(bias.votes) * 0.05), reasons, breakoutDir: 0, bias };
  }
  // 4. Low volatility squeeze.
  if (bbP <= cfg.lowVolPercentile && adx < cfg.adxRange) {
    reasons.push(`Bollinger width in the ${Math.round(bbP)}th percentile with ADX ${adx.toFixed(1)} (squeeze)`);
    return { regime: 'LOW_VOL', confidence: Math.min(0.9, 0.55 + (cfg.lowVolPercentile - bbP) / 40), reasons, breakoutDir: 0, bias };
  }
  // 5. Range: weak ADX and price oscillating inside a bounded box.
  if (adx < cfg.adxRange) {
    const box = highLow(f, i - cfg.rangeLookback, i - 1);
    const widthAtr = (box.hi - box.lo) / atr;
    if (widthAtr >= cfg.rangeMinWidthAtr && widthAtr <= cfg.rangeMaxWidthAtr) {
      reasons.push(`ADX ${adx.toFixed(1)} (no trend), price inside a ${widthAtr.toFixed(1)} ATR range over ${cfg.rangeLookback} bars`);
      return { regime: 'RANGE', confidence: Math.min(0.9, 0.5 + (cfg.adxRange - adx) / 30), reasons, breakoutDir: 0, bias };
    }
    reasons.push(`ADX ${adx.toFixed(1)} is weak but the ${cfg.rangeLookback}-bar range is ${widthAtr.toFixed(1)} ATR wide (not a tradeable range)`);
  } else {
    reasons.push(`ADX ${adx.toFixed(1)} but EMAs, MACD and RSI disagree on direction (${bias.votes} net trend votes)`);
  }
  return { regime: 'UNCERTAIN', confidence: 0.5, reasons, breakoutDir: 0, bias };
}

// Combines the primary timeframe with higher timeframes. `tfs` = [{ interval, f, i }], primary first, then higher.
export function detectRegime(tfs, cfg) {
  const [primary, ...higher] = tfs;
  const base = classifyBar(primary.f, primary.i, cfg);
  const perTf = tfs.map((t) => {
    const b = t === primary ? base : classifyBar(t.f, t.i, cfg);
    const tb = b.bias || trendBias(t.f, t.i, cfg);
    return { interval: t.interval, regime: b.regime, label: SMART_REGIMES[b.regime].label, trend: tb.dir, adx: t.f.adx[t.i] === null ? null : +t.f.adx[t.i].toFixed(1) };
  });
  let regime = base.regime;
  let confidence = base.confidence;
  const reasons = [...base.reasons];
  const htf = perTf.slice(1);
  const htfDirs = htf.map((h) => h.trend).filter((d) => d !== 0);
  const htfDir = htfDirs.length ? Math.sign(htfDirs.reduce((s, d) => s + d, 0)) : 0;
  const dir = SMART_REGIMES[regime].dir || (regime === 'BREAKOUT' ? base.breakoutDir : 0);

  if (dir !== 0 && htf.length) {
    const opposing = htf.filter((h) => h.trend === -dir).length;
    const agreeing = htf.filter((h) => h.trend === dir).length;
    if (opposing && opposing >= agreeing) {
      // Higher timeframes disagree: downgrade.
      if (regime.startsWith('STRONG_')) { regime = regime.replace('STRONG_', 'WEAK_'); reasons.push(`Downgraded: ${opposing} higher timeframe(s) trend the other way`); }
      else if (regime.startsWith('WEAK_')) { regime = 'UNCERTAIN'; reasons.push(`Higher timeframes (${htf.map((h) => `${h.interval} ${h.trend > 0 ? 'up' : h.trend < 0 ? 'down' : 'flat'}`).join(', ')}) contradict the weak trend`); }
      confidence *= 0.75;
    } else if (agreeing) {
      confidence = Math.min(0.97, confidence + 0.05 * agreeing);
      reasons.push(`Confirmed by ${agreeing} higher timeframe(s)`);
    }
  }
  const meta = SMART_REGIMES[regime];
  return {
    name: regime, label: meta.label, status: meta.status, legacy: meta.legacy,
    direction: meta.dir || (regime === 'BREAKOUT' ? base.breakoutDir : 0),
    confidence: +confidence.toFixed(2), reasons, timeframes: perTf, htfDirection: htfDir,
    breakoutDir: base.breakoutDir, primary: snapshotAt(primary.f, primary.i),
  };
}
