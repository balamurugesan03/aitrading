// Futures Grid (Binance-style): Long / Short grid on a USD-M perpetual with a fixed range, N grids,
// Arithmetic / Geometric spacing, leverage and Trailing Up. Live preview, AI-suggested settings, backtest, and
// the running grids with ROI / PNL / matched trades.
import { useEffect, useMemo, useState } from 'react';
import { Grid3x3, Sparkles, FlaskConical, Play, Square, X, Trash2, AlertTriangle, Copy, ChevronDown, ChevronUp, Share2 } from 'lucide-react';
import GridChart from '../components/GridChart.jsx';
import { api } from '../lib/api.js';
import { useApp } from '../lib/AppContext.jsx';
import { usePoll } from '../lib/hooks.js';
import { Seg, Switch, Field, Spinner, Empty, CoinIcon } from '../components/ui.jsx';
import { fmtPrice, fmtPct, fmtQty, tone, baseOf, fmtTime } from '../lib/format.js';

const INIT = { symbol: 'BTCUSDT', direction: 'long', lower: '', upper: '', grids: 30, gridMode: 'geometric', leverage: 1, investment: 100, trailing: true, trailLimit: '', stopLossPrice: '', takeProfitPrice: '', name: '' };
const usd = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(+v) ? '—' : `${+v >= 0 ? '' : '-'}$${Math.abs(+v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
const signedUsd = (v) => `${v >= 0 ? '+' : '-'}$${Math.abs(v || 0).toFixed(2)}`;
const runtime = (t) => {
  if (!t) return '—';
  const m = Math.floor((Date.now() - t) / 60000);
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h ${m % 60}m`;
};

// Equity / PNL curve: one series, 2px line, investment baseline, crosshair + tooltip on hover.
function EquityChart({ points, base, label = 'Equity' }) {
  const [hover, setHover] = useState(null);
  if (!points?.length) return null;
  const W = 640; const H = 180; const P = { l: 56, r: 12, t: 10, b: 22 };
  const ys = points.map((p) => p.equity).concat(base);
  const min = Math.min(...ys); const max = Math.max(...ys);
  const x = (i) => P.l + (i / Math.max(1, points.length - 1)) * (W - P.l - P.r);
  const y = (v) => P.t + (1 - (v - min) / (max - min || 1)) * (H - P.t - P.b);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`).join('');
  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    setHover(Math.max(0, Math.min(points.length - 1, Math.round(((px - P.l) / (W - P.l - P.r)) * (points.length - 1)))));
  };
  const h = hover !== null ? points[hover] : null;
  return (
    <div style={{ position: 'relative' }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`${label} over time`} onMouseMove={onMove} onMouseLeave={() => setHover(null)} style={{ display: 'block' }}>
        {[min, base, max].map((v, k) => (
          <g key={k}>
            <line x1={P.l} x2={W - P.r} y1={y(v)} y2={y(v)} stroke="var(--line)" strokeDasharray={v === base ? '4 4' : undefined} strokeWidth="1" />
            <text x={P.l - 6} y={y(v) + 4} textAnchor="end" fontSize="10" fill="var(--text-3)">{usd(v, 0)}</text>
          </g>
        ))}
        <text x={P.l} y={H - 6} fontSize="10" fill="var(--text-3)">{fmtTime(points[0].time * 1000)}</text>
        <text x={W - P.r} y={H - 6} fontSize="10" fill="var(--text-3)" textAnchor="end">{fmtTime(points.at(-1).time * 1000)}</text>
        <path d={d} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinejoin="round" />
        {h && <>
          <line x1={x(hover)} x2={x(hover)} y1={P.t} y2={H - P.b} stroke="var(--text-3)" strokeWidth="1" />
          <circle cx={x(hover)} cy={y(h.equity)} r="4" fill="var(--accent)" stroke="var(--panel-solid)" strokeWidth="2" />
        </>}
      </svg>
      {h && (
        <div className="card" style={{ position: 'absolute', top: 4, left: `${Math.min(70, (hover / points.length) * 100)}%`, padding: '6px 10px', pointerEvents: 'none', fontSize: 12 }}>
          <div className="dim tiny">{fmtTime(h.time * 1000)}</div>
          {label === 'Equity' && <div className="mono">Equity {usd(h.equity)}</div>}
          <div className={`mono ${tone(h.equity - base)}`}>{signedUsd(h.equity - base)}</div>
        </div>
      )}
    </div>
  );
}

// Copies a grid's settings into the create form (Binance "copy bot": same range, grids, mode, direction, leverage).
const copyParams = (g) => ({
  symbol: g.symbol, direction: g.direction, lower: g.lower, upper: g.upper, grids: g.grids, gridMode: g.gridType || 'arithmetic', leverage: g.leverage,
  trailing: Boolean(g.trailing), trailLimit: g.trailLimit || '', stopLossPrice: g.stopLossPrice || '', takeProfitPrice: g.takeProfitPrice || '',
});

function GridDetail({ id }) {
  const [d] = usePoll(`/fgrid/bots/${id}`, 15000);
  if (!d) return <Spinner />;
  const pnl = (d.pnlHistory || []).map((p) => ({ time: Math.floor(p.t / 1000), equity: p.pnl }));
  return (
    <div className="col" style={{ gap: 12 }}>
      <div className="card-title small">Bot Preview</div>
      <GridChart symbol={d.symbol} levels={d.levels} trades={d.trades} height={340}
        range={[d.stopLossPrice > 0 && { price: d.stopLossPrice, color: '#ea3943', title: 'SL' }, d.takeProfitPrice > 0 && { price: d.takeProfitPrice, color: '#16c784', title: 'TP' }, d.position?.liqPrice && { price: d.position.liqPrice, color: '#ff5fa2', title: 'Liq' }].filter(Boolean)} />
      <div className="card-title small">PNL (USDT) over time</div>
      {pnl.length > 1 ? <EquityChart points={pnl} base={0} label="PNL" /> : <div className="small dim">The PNL chart fills in every 5 minutes while the grid runs.</div>}
    </div>
  );
}

function GridCard({ g, reload, toast, onCopy }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const act = async (fn, ok) => {
    setBusy(true);
    try { await fn(); if (ok) toast(ok); await reload(); } catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  };
  const running = g.status === 'running';
  return (
    <div className="card col" style={{ gap: 12 }}>
      <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <CoinIcon symbol={g.symbol} />
          <b>{g.symbol} Perp</b>
          <span className="badge flat">Futures Grid</span>
          <span className={`badge ${g.direction === 'short' ? 'short' : 'long'}`}>{g.direction === 'short' ? 'Short' : 'Long'}</span>
          {g.trailing && <span className="badge accent">Trailing {g.direction === 'short' ? 'Down' : 'Up'}</span>}
          <span className={`badge ${g.mode === 'live' ? 'warn' : 'flat'}`}>{g.mode === 'live' ? 'LIVE' : 'Paper'}</span>
          <span className={`badge ${running ? 'up' : 'flat'}`}>{g.status}{g.pausedReason && !running ? ` · ${g.pausedReason}` : ''}</span>
        </div>
        <span className="mono">{fmtPrice(g.price)}</span>
      </div>
      <div className="grid g-3" style={{ gap: 12 }}>
        <div className="stat"><span className="stat-label">ROI</span><span className={`stat-value ${tone(g.roiPct)}`}>{fmtPct(g.roiPct)}</span></div>
        <div className="stat"><span className="stat-label">PNL (USDT)</span><span className={`stat-value ${tone(g.totalPnl)}`}>{signedUsd(g.totalPnl)}</span><span className="stat-sub muted">grid profit {signedUsd(g.gridProfit)} · unrealized {signedUsd(g.unrealized)}</span></div>
        <div className="stat"><span className="stat-label">24H / Total matched trades</span><span className="stat-value">{g.matched24h ?? 0}/{g.matched}</span><span className="stat-sub muted">{g.openCells} grid{g.openCells === 1 ? '' : 's'} holding a position</span></div>
      </div>
      <div className="kv">
        <span>Runtime</span><span>{runtime(g.startedAt)}</span>
        <span>Funding fees (overnight, every 8h)</span><span className={`mono ${tone(g.funding)}`}>{signedUsd(g.funding || 0)} <span className="dim tiny">({g.funding < 0 ? 'paid' : g.funding > 0 ? 'received' : 'none yet'}, included in PNL)</span></span>
        <span>Price range</span><span className="mono">{fmtPrice(g.lower)} - {fmtPrice(g.upper)}{g.shifts ? ` (trailed ${g.shifts}x)` : ''}</span>
        <span>Number of grids</span><span>{g.grids} · {g.gridType === 'geometric' ? 'Geometric' : 'Arithmetic'}</span>
        <span>Grid density</span><span>{g.density ? `${g.density.toFixed(2)} grids/%` : '—'}</span>
        <span>Investment · leverage</span><span>{usd(g.investment)} · {g.leverage}x</span>
        <span>Position</span><span className="mono">{g.position ? `${fmtQty(g.position.qty)} @ ${fmtPrice(g.position.entry)} · liq ${fmtPrice(g.position.liqPrice)}` : 'none'}</span>
        {(g.stopLossPrice > 0 || g.takeProfitPrice > 0) && <><span>SL / TP</span><span className="mono">{g.stopLossPrice ? fmtPrice(g.stopLossPrice) : '—'} / {g.takeProfitPrice ? fmtPrice(g.takeProfitPrice) : '—'}</span></>}
      </div>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {running
          ? <button className="btn ghost" disabled={busy} onClick={() => act(() => api.post(`/bots/${g._id}/stop`), 'Grid paused (position kept)')}><Square size={14} /> Pause</button>
          : <button className="btn ghost" disabled={busy} onClick={() => act(() => api.post(`/bots/${g._id}/start`), 'Grid running')}><Play size={14} /> Resume</button>}
        {g.position && <button className="btn danger" disabled={busy} onClick={() => confirm('Close the whole grid position at market and stop this grid?') && act(() => api.post(`/bots/${g._id}/close`), 'Grid closed')}><X size={14} /> Stop &amp; close position</button>}
        {!g.position && !running && <button className="btn ghost" disabled={busy} onClick={() => confirm('Delete this grid bot?') && act(() => api.del(`/bots/${g._id}`), 'Deleted')}><Trash2 size={14} /> Delete</button>}
        <button className="btn ghost" onClick={() => onCopy(copyParams(g))}><Copy size={14} /> Copy settings</button>
        <button className="btn ghost" onClick={() => setOpen((o) => !o)}>{open ? <ChevronUp size={14} /> : <ChevronDown size={14} />} Chart &amp; PNL</button>
        <label className="row small" style={{ gap: 6 }} title="Lets other users of this app see this grid's settings and results (not your name or balance) and copy it">
          <Switch checked={g.shared} onChange={(v) => act(() => api.post(`/fgrid/bots/${g._id}/share`, { shared: v }), v ? 'Shared for copying' : 'No longer shared')} /> <Share2 size={13} /> Share
        </label>
      </div>
      {open && <GridDetail id={g._id} />}
    </div>
  );
}

// Copy-bot listing: grids other users shared (and your own shared ones), best ROI first.
function PublicGrids({ onCopy }) {
  const [rows] = usePoll('/fgrid/public', 30000);
  return (
    <div className="card col" style={{ gap: 12 }}>
      <div className="card-head"><span className="card-title"><Copy size={14} /> Copy a grid</span><span className="tiny dim">Shared grids, best ROI first. Past results do not guarantee future returns.</span></div>
      {!rows && <Spinner />}
      {rows && !rows.length && <div className="small dim">No shared grids yet. Turn on "Share" on one of your grids to list it here.</div>}
      {rows?.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Pair</th><th>Direction</th><th className="num">Range</th><th className="num">Grids</th><th className="num">Lev.</th><th className="num">ROI</th><th className="num">PNL</th><th className="num">24H/Total</th><th className="num">Runtime</th><th /></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r._id}>
                  <td><div className="coin"><CoinIcon symbol={r.symbol} />{r.symbol}{r.mine && <span className="badge flat" style={{ marginLeft: 6 }}>yours</span>}</div></td>
                  <td><span className={`badge ${r.direction === 'short' ? 'short' : 'long'}`}>{r.direction === 'short' ? 'Short' : 'Long'}</span>{r.trailing && <span className="tiny dim"> · trailing</span>}</td>
                  <td className="num mono">{fmtPrice(r.lower)} - {fmtPrice(r.upper)}</td>
                  <td className="num">{r.grids} <span className="tiny dim">{r.gridType === 'geometric' ? 'geo' : 'arith'}</span></td>
                  <td className="num">{r.leverage}x</td>
                  <td className={`num ${tone(r.roiPct)}`}>{fmtPct(r.roiPct)}</td>
                  <td className={`num ${tone(r.totalPnl)}`}>{signedUsd(r.totalPnl)}</td>
                  <td className="num">{r.matched24h}/{r.matched}</td>
                  <td className="num muted">{runtime(r.startedAt)}</td>
                  <td><button className="btn ghost" onClick={() => onCopy(copyParams(r))}><Copy size={13} /> Copy</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// Client-side grid levels for the preview chart (same rule as the server).
function previewLevels(f) {
  const lo = +f.lower; const hi = +f.upper; const n = Math.round(+f.grids);
  if (!(lo > 0 && hi > lo && n >= 2 && n <= 300)) return [];
  if (f.gridMode === 'geometric') { const r = (hi / lo) ** (1 / n); return Array.from({ length: n + 1 }, (_, k) => lo * r ** k); }
  return Array.from({ length: n + 1 }, (_, k) => lo + ((hi - lo) / n) * k);
}

export default function FuturesGrid() {
  const { mode, toast } = useApp();
  const [f, setF] = useState(INIT);
  const [plan, setPlan] = useState(null);
  const [planErr, setPlanErr] = useState(null);
  const [bt, setBt] = useState(null);
  const [btCfg, setBtCfg] = useState({ interval: '15m', days: 30 });
  const [busy, setBusy] = useState('');
  const [acceptRisk, setAcceptRisk] = useState(false);
  const [grids, , reload] = usePoll('/fgrid/bots', 5000);
  const set = (k) => (v) => setF((s) => ({ ...s, [k]: v?.target ? (v.target.type === 'checkbox' ? v.target.checked : v.target.value) : v }));
  const body = useMemo(() => ({ ...f, symbol: f.symbol.toUpperCase().trim() }), [f]);

  // Live preview, debounced.
  useEffect(() => {
    if (!(+f.lower > 0 && +f.upper > 0)) { setPlan(null); return undefined; }
    const id = setTimeout(async () => {
      try { setPlan(await api.post('/fgrid/plan', body)); setPlanErr(null); } catch (e) { setPlan(null); setPlanErr(e.message); }
    }, 400);
    return () => clearTimeout(id);
  }, [body, f.lower, f.upper]);

  const suggest = async () => {
    setBusy('suggest');
    try {
      const s = await api.post('/fgrid/suggest', { symbol: body.symbol, direction: f.direction, investment: +f.investment || 100 });
      setF((x) => ({ ...x, lower: s.lower, upper: s.upper, grids: s.grids, gridMode: s.gridMode, leverage: s.leverage, trailing: s.trailing }));
      toast(`Suggested from ${s.basis}`);
    } catch (e) { toast(e.message, 'err'); } finally { setBusy(''); }
  };
  const backtest = async () => {
    setBusy('bt');
    try { setBt(await api.post('/fgrid/backtest', { ...body, ...btCfg })); } catch (e) { toast(e.message, 'err'); setBt(null); } finally { setBusy(''); }
  };
  const create = async () => {
    if (mode === 'live' && !confirm(`Create a LIVE futures grid on Binance with ${f.investment} USDT margin at ${f.leverage}x? Real orders will be placed.`)) return;
    setBusy('create');
    try {
      await api.post('/fgrid/bots', { ...body, mode, acceptLiquidationRisk: acceptRisk });
      toast('Futures grid created and running');
      reload();
    } catch (e) { toast(e.message, 'err'); } finally { setBusy(''); }
  };
  const s = bt?.summary;
  const levels = useMemo(() => previewLevels(f), [f.lower, f.upper, f.grids, f.gridMode]); // eslint-disable-line react-hooks/exhaustive-deps
  const copyInto = (p) => {
    setF((x) => ({ ...x, ...p }));
    setBt(null);
    setAcceptRisk(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    toast(`Copied ${p.symbol} grid settings - set your investment and create`);
  };

  return (
    <div className="col" style={{ gap: 18 }}>
      <div className="grid g-2" style={{ gap: 18, alignItems: 'start' }}>
        <div className="card col" style={{ gap: 12 }}>
          <div className="card-head">
            <span className="card-title"><Grid3x3 size={14} /> Create Futures Grid · Binance USD-M · {mode === 'live' ? 'LIVE' : 'Paper'}</span>
            <button className="btn ghost" onClick={suggest} disabled={busy === 'suggest'}>{busy === 'suggest' ? <Spinner /> : <Sparkles size={14} />} AI suggest</button>
          </div>
          <div className="grid g-2" style={{ gap: 12 }}>
            <Field label="Perpetual"><input className="input mono" value={f.symbol} onChange={set('symbol')} placeholder="BTCUSDT" /></Field>
            <Field label="Direction"><Seg value={f.direction} onChange={set('direction')} options={[{ value: 'long', label: 'Long' }, { value: 'short', label: 'Short' }]} /></Field>
            <Field label="Lower price"><input className="input mono" type="number" value={f.lower} onChange={set('lower')} /></Field>
            <Field label="Upper price"><input className="input mono" type="number" value={f.upper} onChange={set('upper')} /></Field>
            <Field label="Number of grids" hint="2-300"><input className="input mono" type="number" min="2" max="300" value={f.grids} onChange={set('grids')} /></Field>
            <Field label="Mode" hint="Arithmetic = equal USDT step · Geometric = equal % step"><Seg value={f.gridMode} onChange={set('gridMode')} options={[{ value: 'arithmetic', label: 'Arithmetic' }, { value: 'geometric', label: 'Geometric' }]} /></Field>
            <Field label="Investment (USDT margin)"><input className="input mono" type="number" min="1" value={f.investment} onChange={set('investment')} /></Field>
            <Field label="Leverage" hint="1-5x, isolated"><Seg value={+f.leverage} onChange={set('leverage')} options={[1, 2, 3, 4, 5].map((v) => ({ value: v, label: `${v}x` }))} /></Field>
          </div>
          <Field label={`Trailing ${f.direction === 'short' ? 'Down' : 'Up'}`} hint={`Moves the range ${f.direction === 'short' ? 'down when price falls below the lower' : 'up when price rises above the upper'} price, one grid at a time`}>
            <div className="row" style={{ gap: 10 }}>
              <Switch checked={f.trailing} onChange={set('trailing')} />
              {f.trailing && <input className="input mono" type="number" placeholder={`Trailing limit price (optional)`} value={f.trailLimit} onChange={set('trailLimit')} />}
            </div>
          </Field>
          <div className="grid g-2" style={{ gap: 12 }}>
            <Field label="Stop-loss price (optional)" hint="Closes everything and stops the grid"><input className="input mono" type="number" value={f.stopLossPrice} onChange={set('stopLossPrice')} /></Field>
            <Field label="Take-profit price (optional)"><input className="input mono" type="number" value={f.takeProfitPrice} onChange={set('takeProfitPrice')} /></Field>
          </div>

          {planErr && <div className="alert small">{planErr}</div>}
          {plan && (
            <div className="col" style={{ gap: 8 }}>
              <div className="kv">
                <span>Current price</span><span className="mono">{fmtPrice(plan.price)}</span>
                <span>Grid step</span><span className="mono">{plan.step ? `${fmtPrice(plan.step)} USDT` : ''} ({plan.stepPct.min.toFixed(3)}%{plan.mode === 'arithmetic' ? ` - ${plan.stepPct.max.toFixed(3)}%` : ''})</span>
                <span>Profit per grid (after fees)</span><span className="mono">{plan.profitPerGridPct.min.toFixed(3)}% - {plan.profitPerGridPct.max.toFixed(3)}% · on margin {plan.profitPerGridRoiPct.min.toFixed(2)}% - {plan.profitPerGridRoiPct.max.toFixed(2)}%</span>
                <span>Grid density</span><span>{plan.density.toFixed(2)} grids/% · {plan.densityLabel}</span>
                <span>Quantity per grid</span><span className="mono">{fmtQty(plan.qtyPerGrid)} {baseOf(body.symbol)}</span>
                <span>Initial position</span><span className="mono">{plan.initialCells} grids · {usd(plan.initialNotional)} notional</span>
                <span>Liquidation if fully filled</span><span className={`mono ${plan.liqInsideRange ? 'down' : ''}`}>{fmtPrice(plan.liqPriceFull)} · safe leverage ≤ {Math.max(1, Math.floor(plan.maxSafeLeverage))}x</span>
              </div>
              {plan.errors.map((e) => <div key={e} className="alert small">{e}</div>)}
              {plan.warnings.map((w) => <div key={w} className="alert small"><AlertTriangle size={13} /> {w}</div>)}
              {plan.liqInsideRange && <label className="row small" style={{ gap: 8 }}><input type="checkbox" checked={acceptRisk} onChange={(e) => setAcceptRisk(e.target.checked)} /> I accept the liquidation risk</label>}
            </div>
          )}
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn primary" onClick={create} disabled={!plan?.ok || busy === 'create' || (plan.liqInsideRange && !acceptRisk)}>{busy === 'create' ? <Spinner /> : <Play size={14} />} Create grid ({mode === 'live' ? 'LIVE' : 'Paper'})</button>
          </div>
          <div className="tiny dim">The bot sends a market order when price crosses a grid level (taker fee 0.05% + slippage per fill). Funding fees apply every 8h on Binance. One bot per perpetual (one-way mode). Try Paper first.</div>
        </div>

        <div className="card col" style={{ gap: 12 }}>
          <div className="card-head">
            <span className="card-title"><FlaskConical size={14} /> Backtest this grid</span>
            <div className="row" style={{ gap: 8 }}>
              <Seg value={btCfg.interval} onChange={(v) => setBtCfg((c) => ({ ...c, interval: v }))} options={['5m', '15m', '1h']} />
              <Seg value={btCfg.days} onChange={(v) => setBtCfg((c) => ({ ...c, days: v }))} options={[7, 30, 90].map((d) => ({ value: d, label: `${d}d` }))} />
              <button className="btn ghost" onClick={backtest} disabled={!plan?.ok || busy === 'bt'}>{busy === 'bt' ? <Spinner /> : 'Run'}</button>
            </div>
          </div>
          {!s && <div className="small dim">Runs the same range (same % distance from price, anchored to the first candle) on past Binance futures candles: fees, slippage, trailing and liquidation included; funding not included.</div>}
          {s && (
            <>
              <div className="grid g-3" style={{ gap: 12 }}>
                <div className="stat"><span className="stat-label">ROI</span><span className={`stat-value ${tone(s.roiPct)}`}>{fmtPct(s.roiPct)}</span><span className="stat-sub muted">{bt.days}d on {bt.interval}</span></div>
                <div className="stat"><span className="stat-label">PNL</span><span className={`stat-value ${tone(s.totalPnl)}`}>{signedUsd(s.totalPnl)}</span><span className="stat-sub muted">grid {signedUsd(s.gridProfit)} · unrealized {signedUsd(s.unrealized)}</span></div>
                <div className="stat"><span className="stat-label">Matched trades</span><span className="stat-value">{s.matchedTrades}</span><span className="stat-sub muted">{s.matchedPerDay.toFixed(1)} / day</span></div>
              </div>
              <div className="card-title small">Equity (USDT)</div>
              <EquityChart points={bt.equity} base={s.investment} />
              <div className="kv">
                <span>Max drawdown</span><span className="down">{s.maxDrawdownPct.toFixed(2)}%</span>
                <span>Just holding ({f.direction}, {f.leverage}x)</span><span className={tone(s.holdLeveragedPct)}>{fmtPct(s.holdLeveragedPct)}</span>
                <span>Fees paid</span><span className="mono">{usd(s.fees)}</span>
                <span>Trailing shifts</span><span>{s.trailingShifts}</span>
                <span>Ended</span><span className={s.stopped?.reason === 'liquidated' ? 'down' : ''}>{s.stopped ? `${s.stopped.reason} at ${fmtPrice(s.stopped.price)}` : `still running, ${s.openCells} grids holding`}</span>
              </div>
              <div className="tiny dim">{bt.note}</div>
            </>
          )}
        </div>
      </div>

      {levels.length > 0 && (
        <div className="card col" style={{ gap: 8 }}>
          <div className="card-head"><span className="card-title"><Grid3x3 size={14} /> Bot Preview · {body.symbol} Perp · {f.grids} grids</span></div>
          <GridChart symbol={body.symbol} levels={levels} height={400}
            range={[+f.stopLossPrice > 0 && { price: +f.stopLossPrice, color: '#ea3943', title: 'SL' }, +f.takeProfitPrice > 0 && { price: +f.takeProfitPrice, color: '#16c784', title: 'TP' }, plan?.liqPriceFull && { price: plan.liqPriceFull, color: '#ff5fa2', title: 'Liq (full)' }].filter(Boolean)} />
        </div>
      )}

      <div className="card col" style={{ gap: 12 }}>
        <div className="card-head"><span className="card-title"><Grid3x3 size={14} /> My futures grids</span></div>
        {!grids && <Spinner />}
        {grids && !grids.length && <Empty icon={Grid3x3} title="No futures grids yet">Set a range above, check the preview and backtest, then create one on Paper.</Empty>}
        <div className="grid g-2" style={{ gap: 14 }}>
          {(grids || []).map((g) => <GridCard key={g._id} g={g} reload={reload} toast={toast} onCopy={copyInto} />)}
        </div>
      </div>

      <PublicGrids onCopy={copyInto} />
    </div>
  );
}
