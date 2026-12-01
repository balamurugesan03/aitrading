// Futures Grid "Bot Preview" chart: candles with BOLL (20, 2) and SUPERTREND (10, 3), the grid levels as price lines,
// and the bot's own buys / sells as markers. Timeframes are Binance USD-M intervals (futures has no 1s candles).
import { useEffect, useRef, useState } from 'react';
import { createChart, CrosshairMode, LineStyle } from 'lightweight-charts';
import { api } from '../lib/api.js';
import { Seg, Spinner } from './ui.jsx';

export const CHART_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d', '1w', '1M'];
const MAX_LINES = 80; // more levels than this are thinned out on the chart (every k-th line), the grid itself is unchanged

export function bollinger(candles, n = 20, k = 2) {
  const up = []; const mb = []; const dn = [];
  for (let i = 0; i < candles.length; i++) {
    if (i < n - 1) { up.push(null); mb.push(null); dn.push(null); continue; }
    const w = candles.slice(i - n + 1, i + 1).map((c) => c.close);
    const m = w.reduce((s, v) => s + v, 0) / n;
    const sd = Math.sqrt(w.reduce((s, v) => s + (v - m) ** 2, 0) / n);
    mb.push(m); up.push(m + k * sd); dn.push(m - k * sd);
  }
  return { up, mb, dn };
}

// Supertrend with Wilder ATR: returns the line value and the trend (1 up, -1 down) per candle.
export function supertrend(candles, n = 10, mult = 3) {
  const out = [];
  let atr = null; let fu = null; let fl = null; let trend = 1;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const pc = i ? candles[i - 1].close : c.close;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    atr = i < n ? (atr === null ? tr : atr + (tr - atr) / (i + 1)) : atr + (tr - atr) / n;
    const hl2 = (c.high + c.low) / 2;
    const bu = hl2 + mult * atr; const bl = hl2 - mult * atr;
    fu = fu === null || bu < fu || pc > fu ? bu : fu;
    fl = fl === null || bl > fl || pc < fl ? bl : fl;
    if (trend === 1 && c.close < fl) trend = -1;
    else if (trend === -1 && c.close > fu) trend = 1;
    out.push(i < n ? null : { value: trend === 1 ? fl : fu, trend });
  }
  return out;
}

export default function GridChart({ symbol, levels = [], trades = [], range, height = 380, defaultInterval = '15m' }) {
  const box = useRef(null);
  const chart = useRef(null);
  const s = useRef({});
  const lines = useRef([]);
  const [interval, setIv] = useState(defaultInterval);
  const [candles, setCandles] = useState(null);
  const [err, setErr] = useState(null);
  const [legend, setLegend] = useState(null);

  useEffect(() => {
    const c = createChart(box.current, {
      autoSize: true, height,
      layout: { background: { color: 'transparent' }, textColor: '#9a8fae', fontSize: 11 },
      grid: { vertLines: { color: 'rgba(148,163,199,0.06)' }, horzLines: { color: 'rgba(148,163,199,0.06)' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: 'rgba(148,163,199,0.15)' },
      timeScale: { borderColor: 'rgba(148,163,199,0.15)', timeVisible: true, secondsVisible: false },
    });
    chart.current = c;
    s.current.candles = c.addCandlestickSeries({ upColor: '#16c784', downColor: '#ea3943', borderVisible: false, wickUpColor: '#16c784', wickDownColor: '#ea3943' });
    const opt = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    s.current.up = c.addLineSeries({ ...opt, color: 'rgba(110,168,255,0.7)', lineWidth: 1 });
    s.current.mb = c.addLineSeries({ ...opt, color: 'rgba(232,200,114,0.7)', lineWidth: 1 });
    s.current.dn = c.addLineSeries({ ...opt, color: 'rgba(110,168,255,0.7)', lineWidth: 1 });
    s.current.st = c.addLineSeries({ ...opt, lineWidth: 2 });
    c.subscribeCrosshairMove((p) => {
      if (!p?.time) { setLegend(null); return; }
      const g = (k) => p.seriesData.get(s.current[k])?.value;
      setLegend({ up: g('up'), mb: g('mb'), dn: g('dn'), st: g('st') });
    });
    return () => c.remove();
  }, [height]);

  useEffect(() => {
    if (!symbol) return undefined;
    let dead = false;
    const load = () => api.get(`/fgrid/candles?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=500`)
      .then((d) => { if (!dead) { setCandles(d); setErr(null); } })
      .catch((e) => !dead && setErr(e.message));
    setCandles(null);
    load();
    const id = setInterval(load, 15000);
    return () => { dead = true; clearInterval(id); };
  }, [symbol, interval]);

  useEffect(() => {
    if (!candles?.length || !s.current.candles) return;
    s.current.candles.setData(candles);
    const bb = bollinger(candles);
    const line = (arr) => candles.map((c, i) => (arr[i] == null ? null : { time: c.time, value: arr[i] })).filter(Boolean);
    s.current.up.setData(line(bb.up)); s.current.mb.setData(line(bb.mb)); s.current.dn.setData(line(bb.dn));
    const st = supertrend(candles);
    s.current.st.setData(candles.map((c, i) => (st[i] ? { time: c.time, value: st[i].value, color: st[i].trend === 1 ? '#16c784' : '#ea3943' } : null)).filter(Boolean));
    // Bot fills as markers, snapped to the candle they happened in.
    const t0 = candles[0].time;
    const step = candles.length > 1 ? candles[1].time - candles[0].time : 60;
    const marks = trades
      .map((t) => ({ ...t, sec: Math.floor(t.time / 1000) }))
      .filter((t) => t.sec >= t0)
      .map((t) => {
        const time = candles[Math.min(candles.length - 1, Math.floor((t.sec - t0) / step))]?.time;
        const buy = t.side === 'BUY';
        return { time, position: buy ? 'belowBar' : 'aboveBar', color: t.liquidation ? '#ff5fa2' : buy ? '#16c784' : '#ea3943', shape: buy ? 'arrowUp' : 'arrowDown', text: t.liquidation ? 'LIQ' : buy ? 'B' : 'S' };
      })
      .filter((m) => m.time)
      .sort((a, b) => a.time - b.time);
    s.current.candles.setMarkers(marks);
  }, [candles, trades]);

  useEffect(() => {
    const cs = s.current.candles;
    if (!cs) return;
    lines.current.forEach((l) => cs.removePriceLine(l));
    lines.current = [];
    const k = Math.max(1, Math.ceil(levels.length / MAX_LINES));
    levels.forEach((p, i) => {
      if (i % k && i !== levels.length - 1) return;
      const edge = i === 0 || i === levels.length - 1;
      lines.current.push(cs.createPriceLine({ price: p, color: edge ? 'rgba(232,200,114,0.9)' : 'rgba(148,163,199,0.25)', lineWidth: 1, lineStyle: edge ? LineStyle.Solid : LineStyle.Dotted, axisLabelVisible: edge, title: edge ? (i === 0 ? 'Lower' : 'Upper') : '' }));
    });
    (range || []).forEach((r) => r?.price > 0 && lines.current.push(cs.createPriceLine({ price: r.price, color: r.color, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: r.title })));
  }, [levels, range, candles]);

  const fmt = (v) => (v == null ? '—' : (+v).toPrecision(6));
  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div style={{ overflowX: 'auto', maxWidth: '100%' }}><Seg value={interval} onChange={setIv} options={CHART_INTERVALS} /></div>
        {!candles && !err && <Spinner />}
      </div>
      <div className="tiny mono" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <span>BOLL(20, 2)</span>
        <span>UP <b style={{ color: 'rgba(110,168,255,1)' }}>●</b> {fmt(legend?.up)}</span>
        <span>MB <b style={{ color: 'rgba(232,200,114,1)' }}>●</b> {fmt(legend?.mb)}</span>
        <span>DN <b style={{ color: 'rgba(110,168,255,1)' }}>●</b> {fmt(legend?.dn)}</span>
        <span>SUPERTREND(10, 3) <b style={{ color: '#16c784' }}>●</b>/<b style={{ color: '#ea3943' }}>●</b> {fmt(legend?.st)}</span>
        <span className="dim">B / S = this bot's buys / sells · dotted = grid levels</span>
      </div>
      {err && <div className="alert small">{err}</div>}
      <div ref={box} style={{ width: '100%', height }} />
    </div>
  );
}
