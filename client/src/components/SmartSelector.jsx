// SMART STRATEGY SELECTOR dashboard section: current regime + decision for a pair, the four strategies'
// performance and status, out-of-sample validation and the live decision log (WebSocket 'smart' events).
import { useState } from 'react';
import { Brain, Play, ShieldCheck, ListChecks, Sparkles, Rocket } from 'lucide-react';
import { api } from '../lib/api.js';
import { usePoll, useServerEvents } from '../lib/hooks.js';
import { useApp } from '../lib/AppContext.jsx';
import { Seg, Switch, Spinner, Empty } from './ui.jsx';
import { fmtPrice, fmtMoney, ago, tone, quoteOf } from '../lib/format.js';

const STATUS_STYLE = {
  TRENDING: 'up', SIDEWAYS: 'flat', BREAKOUT: 'accent', 'HIGH VOLATILITY': 'warn', 'NO TRADE': 'down',
};
const STRATEGY_STATUS = {
  PAPER: { cls: 'accent', label: 'Paper' },
  VALIDATED: { cls: 'up', label: 'Validated' },
  UNDERPERFORMING: { cls: 'down', label: 'Underperforming' },
  DISABLED: { cls: 'flat', label: 'Disabled' },
};
const DECISION_CLS = { ACCEPTED: 'approved', REJECTED: 'rejected', HOLD: 'wait', EXIT: 'exit' };

export function MarketStatusLabel({ status }) {
  return status ? <span className={`badge ${STATUS_STYLE[status] || 'flat'}`}>{status}</span> : null;
}

const num = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(+v) ? '—' : (+v).toFixed(d));

function DecisionCard({ r }) {
  const d = r.smart;
  if (!d) return <div className="alert small">{r.symbol}: {r.error || 'no decision'}</div>;
  const ind = d.indicators || {};
  const eco = d.economics;
  const finalDecision = r.risk && d.decision === 'ACCEPTED' ? r.risk.decision : d.decision;
  const ccy = quoteOf(d.symbol);
  return (
    <div className="col" style={{ gap: 12 }}>
      <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <b>{d.symbol}</b>
          <MarketStatusLabel status={d.marketStatus} />
          <span className="badge flat">{d.regime?.label}</span>
          <span className="tiny dim">regime confidence {Math.round((d.regime?.confidence || 0) * 100)}%</span>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <span className={`badge ${d.signal === 'LONG' ? 'long' : d.signal === 'SHORT' ? 'short' : d.signal === 'EXIT' ? 'exit' : 'wait'}`}>{d.signal === 'HOLD' && d.candidate ? d.candidate : d.signal}</span>
          <span className={`badge ${DECISION_CLS[finalDecision] || (finalDecision === 'APPROVED' ? 'approved' : 'rejected')}`}>{finalDecision}</span>
        </div>
      </div>
      <div className="grid g-2" style={{ gap: 16 }}>
        <div className="kv">
          <span>Selected strategy</span><span>{d.selected?.name || 'None'}</span>
          <span>Strategy confidence</span><span>{d.confidence ? `${d.confidence}%` : '—'}</span>
          <span>Timeframe</span><span>{d.interval}{d.regime?.timeframes?.length > 1 ? ` (+${d.regime.timeframes.slice(1).map((t) => t.interval).join(', ')})` : ''}</span>
          <span>Trend direction</span><span className={d.trendDirection?.startsWith('UP') ? 'up' : d.trendDirection?.startsWith('DOWN') ? 'down' : ''}>{d.trendDirection}</span>
          <span>ADX</span><span>{num(ind.adx, 1)}</span>
          <span>RSI</span><span>{num(ind.rsi, 1)}</span>
          <span>ATR</span><span>{fmtPrice(ind.atr)} ({num(ind.atrPct, 2)}%)</span>
          <span>Volume status</span><span>{ind.volumeStatus} ({num(ind.volumeRatio)}x)</span>
        </div>
        <div className="kv">
          <span>Entry price</span><span>{d.entry ? fmtPrice(d.entry) : '—'}</span>
          <span>Stop loss</span><span className="down">{d.stopLoss ? fmtPrice(d.stopLoss) : '—'}</span>
          <span>Take profit</span><span className="up">{d.takeProfit ? fmtPrice(d.takeProfit) : '—'}</span>
          <span>Estimated fees + slippage</span><span>{eco ? `${num(eco.costPct, 3)}% (${num(eco.costShareOfStop * 100, 0)}% of stop)` : '—'}</span>
          <span>Reward : risk (after costs)</span><span className={eco ? (eco.netRR >= 1.5 ? 'up' : 'down') : ''}>{eco ? `${num(eco.netRR)} (gross ${num(eco.grossRR)})` : '—'}</span>
          <span>Win probability (history)</span><span>{r.probability ? `${Math.round(r.probability * 100)}% · ${d.history?.trades ?? 0} replayed` : '—'}</span>
          <span>Quality grade</span><span>{r.quality || '—'}</span>
          <span>Risk engine</span><span>{r.risk ? `${r.risk.decision}${r.risk.rejectedBy?.length ? ` (${r.risk.rejectedBy.join(', ')})` : ''}` : 'not needed'}</span>
        </div>
      </div>
      <div className="small">
        <div><b>{d.decision === 'ACCEPTED' ? 'Reason' : 'Rejection / hold reason'}:</b> {d.reason}</div>
        {d.nextAction && d.decision !== 'ACCEPTED' && <div className="muted"><b>Next action:</b> {d.nextAction}</div>}
      </div>
      <details className="small">
        <summary className="muted" style={{ cursor: 'pointer' }}>Strategy evaluations</summary>
        <div className="table-wrap" style={{ marginTop: 6 }}>
          <table>
            <thead><tr><th>Strategy</th><th>Outcome</th><th className="num">Confidence</th><th>Reason</th></tr></thead>
            <tbody>
              {(d.evaluations || []).map((e) => (
                <tr key={e.strategy}>
                  <td>{e.name}</td>
                  <td><span className={`badge ${e.outcome === 'VALID' ? 'up' : e.outcome === 'REJECTED' ? 'down' : 'flat'}`}>{e.outcome.replace('_', ' ')}{e.side ? ` ${e.side}` : ''}</span></td>
                  <td className="num">{e.confidence || '—'}</td>
                  <td className="tiny muted">{e.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {(d.regime?.reasons || []).length > 0 && <div className="tiny dim" style={{ marginTop: 6 }}>Regime: {d.regime.reasons.join(' · ')}</div>}
      </details>
      {r.claude?.explanation && (
        <div className="alert small" style={{ display: 'block' }}><span className="badge ai" style={{ marginRight: 6 }}><Sparkles size={11} /> Claude</span>{r.claude.explanation}
          <div className="tiny dim" style={{ marginTop: 4 }}>Explanation only - Claude cannot change the decision or bypass risk rules.</div>
        </div>
      )}
      {r.claude?.error && <div className="tiny dim">AI analysis unavailable ({r.claude.error}) - the decision above is unaffected.</div>}
    </div>
  );
}

export default function SmartSelector() {
  const { symbol, exchange, mode, toast } = useApp();
  const [interval, setTf] = useState('1d'); // 1d: the only timeframe that held up on unseen pairs
  const [explain, setExplain] = useState(false);
  const [scan, setScan] = useState(null);
  const [busy, setBusy] = useState(false);
  const [valBusy, setValBusy] = useState(false);
  const [deployBusy, setDeployBusy] = useState(false);
  const [deployStrategy, setDeployStrategy] = useState('ema_trend');
  const [validation, setValidation] = useState(null);
  const [perf, , reloadPerf] = usePoll('/smart/performance', 60000);
  const [decisions, , reloadDecisions] = usePoll('/smart/decisions?limit=15', 0);
  const [live, setLive] = useState([]);

  useServerEvents((type, p) => {
    if (type === 'smart') setLive((l) => [p, ...l.filter((x) => x._id !== p._id)].slice(0, 15));
    if (type === 'trade') reloadPerf();
  });

  const run = async () => {
    setBusy(true);
    try {
      setScan(await api.post('/smart/scan', { symbols: [symbol], interval, exchange, mode, explain }));
      reloadDecisions();
      reloadPerf();
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setBusy(false);
    }
  };
  const runValidation = async () => {
    setValBusy(true);
    try {
      const v = await api.post('/smart/validate', { symbols: [symbol], interval, exchange, candles: 5000 });
      setValidation(v);
      reloadPerf();
      toast('Validation finished');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setValBusy(false);
    }
  };
  const deploy = async () => {
    if (!window.confirm(`Create PAPER ${deployStrategy} bots (${interval}) on the 20 most liquid Binance pairs? No real money is used.`)) return;
    setDeployBusy(true);
    try {
      const d = await api.post('/smart/deploy', { top: 20, interval, strategy: deployStrategy });
      toast(`${d.created.length} paper bots created${d.started ? ' and started' : ''}${d.skipped.length ? ` (${d.skipped.length} skipped: ${d.skipped[0].reason})` : ''}`);
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setDeployBusy(false);
    }
  };
  const toggle = async (s, enabled) => {
    try {
      await api.post(`/smart/strategies/${s.strategy}/status`, { enabled });
      reloadPerf();
    } catch (e) {
      toast(e.message, 'err');
    }
  };

  const log = [...live, ...(decisions || []).filter((d) => !live.some((l) => l._id === d._id))].slice(0, 15);
  const r = scan?.results?.[0];

  return (
    <div className="card">
      <div className="card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
        <span className="card-title"><Brain size={14} /> SMART STRATEGY SELECTOR</span>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="badge accent">Paper trading first</span>
          <Seg value={interval} onChange={setTf} options={['15m', '1h', '4h', '1d'].map((v) => ({ value: v, label: v }))} />
          <span className="row tiny muted" style={{ gap: 6 }} title="Optional Claude explanation (cached). Never changes the decision.">AI explain <Switch checked={explain} onChange={setExplain} /></span>
          <select className="select" value={deployStrategy} onChange={(e) => setDeployStrategy(e.target.value)} title="Daily-candle backtests 2018-2026: EMA Trend profitable on 10/10 pairs, AI Trend on 8/10">
            <option value="ema_trend">EMA Trend (best tested)</option>
            <option value="trend">AI Trend</option>
            <option value="smart_selector">Smart Selector</option>
          </select>
          <button className="btn sm" onClick={deploy} disabled={deployBusy} type="button" title="Paper bots on the 20 most liquid pairs - daily setups are rare per pair, so breadth brings the opportunities">{deployBusy ? <Spinner size={12} /> : <Rocket size={12} />} Deploy paper bots (top 20)</button>
          <button className="btn sm primary" onClick={run} disabled={busy} type="button">{busy ? <Spinner size={12} /> : <Play size={12} />} Scan {symbol}</button>
        </div>
      </div>

      {r ? <DecisionCard r={r} /> : <Empty icon={Brain} title="No scan yet">Scan a pair to see its market regime, the selected strategy and the trade decision. Bots using the Smart Strategy Selector stream their decisions below.</Empty>}

      <div className="card-head" style={{ marginTop: 18 }}>
        <span className="card-title"><ShieldCheck size={14} /> Strategy performance</span>
        <button className="btn sm ghost" onClick={runValidation} disabled={valBusy} type="button" title="Out-of-sample (30%) + 4-fold walk-forward on ~5,000 candles, fees and slippage included">
          {valBusy ? <Spinner size={12} /> : <ListChecks size={12} />} Run validation ({symbol} {interval})
        </button>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Strategy</th><th className="num">Signals</th><th className="num">Trades</th><th className="num">Win Rate</th><th className="num">Net PnL</th><th className="num">Profit factor</th><th>Status</th><th>On</th></tr></thead>
          <tbody>
            {(perf || []).map((s) => {
              const st = STRATEGY_STATUS[s.status] || { cls: 'flat', label: s.status };
              const p = s.paper;
              return (
                <tr key={s.strategy}>
                  <td>{s.name}</td>
                  <td className="num">{s.signals}</td>
                  <td className="num">{p.trades}{s.live.trades ? <span className="tiny dim"> +{s.live.trades} live</span> : null}</td>
                  <td className="num">{p.winRate === null ? '—' : `${p.winRate}%`}</td>
                  <td className={`num ${tone(p.netPnl)}`}>{p.trades ? fmtMoney(p.netPnl, 'USDT') : '—'}</td>
                  <td className="num">{p.profitFactor ?? '—'}</td>
                  <td><span className={`badge ${st.cls}`} title={s.note}>{st.label}</span></td>
                  <td><Switch checked={s.status !== 'DISABLED'} onChange={(v) => toggle(s, v)} /></td>
                </tr>
              );
            })}
            {!perf && <tr><td colSpan={8}><div className="skeleton" style={{ height: 22 }} /></td></tr>}
          </tbody>
        </table>
      </div>
      <div className="tiny dim" style={{ marginTop: 6 }}>
        Paper results only decide the status. A strategy becomes <b>Validated</b> after passing out-of-sample + walk-forward validation AND enough profitable paper trades - live trading is never switched on automatically. Underperforming strategies are excluded until re-validated.
      </div>

      {validation && (
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead><tr><th>Strategy</th><th className="num">OOS trades</th><th className="num">OOS net R</th><th className="num">OOS R / trade</th><th>Result</th></tr></thead>
            <tbody>
              {Object.entries(validation.perStrategy).map(([id, v]) => (
                <tr key={id}>
                  <td>{perf?.find((s) => s.strategy === id)?.name || id}</td>
                  <td className="num">{v.outOfSample.trades}</td>
                  <td className={`num ${tone(v.outOfSample.netR)}`}>{v.outOfSample.netR}</td>
                  <td className="num">{v.outOfSample.expectancyR ?? '—'}</td>
                  <td>{v.passed ? <span className="badge up">Passed</span> : <span className="badge down" title={v.reasons.join('\n')}>Not passed</span>}<span className="tiny dim"> {v.reasons.slice(0, 2).join('; ')}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="tiny dim" style={{ marginTop: 4 }}>{validation.note}</div>
        </div>
      )}

      <div className="card-head" style={{ marginTop: 18 }}>
        <span className="card-title"><ListChecks size={14} /> Decision log</span>
        <span className="row tiny muted" style={{ gap: 6 }}><span className="dot live" /> live</span>
      </div>
      {log.length ? (
        <div className="log-feed">
          {log.map((d) => (
            <div key={d._id} className="log-line">
              <span className="dim">{ago(d.time)}</span>
              <span className={`badge ${DECISION_CLS[d.decision] || 'flat'}`}>{d.decision}</span>
              <span>
                <b>{d.symbol}</b> {d.interval} · <MarketStatusLabel status={d.marketStatus} /> {d.regimeLabel} → {d.selected?.name || 'no strategy'}
                {d.candidate ? ` · ${d.candidate}` : ''}{d.riskDecision ? ` · risk ${d.riskDecision}` : ''} — {d.reason}
                {d.nextAction && d.decision !== 'ACCEPTED' ? <span className="muted"> Next: {d.nextAction}</span> : null}
              </span>
            </div>
          ))}
        </div>
      ) : <div className="tiny dim">Every scan is recorded here - accepted, rejected and hold.</div>}
    </div>
  );
}
