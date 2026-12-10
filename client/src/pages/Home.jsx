import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Eye, EyeOff, Power, Bitcoin, ArrowDown, ArrowUp, Lock, ChevronRight,
  Bot, CandlestickChart, Wallet, LayoutDashboard, ShieldCheck, UserCircle,
} from 'lucide-react';
import { useApp } from '../lib/AppContext.jsx';
import { usePoll, useBinanceStream, useLocalState } from '../lib/hooks.js';
import { api } from '../lib/api.js';
import { CoinIcon } from '../components/ui.jsx';
import { fmtPrice, fmtPct, baseOf, isCryptoSymbol } from '../lib/format.js';

// Coins in the horizontal selector. `tag` is the subtitle under the ticker.
const COINS = [
  { s: 'BTCUSDT', name: 'Bitcoin', tag: 'SHA-256' },
  { s: 'ETHUSDT', name: 'Ethereum', tag: 'PoS' },
  { s: 'LTCUSDT', name: 'Litecoin', tag: 'Scrypt' },
  { s: 'DOGEUSDT', name: 'Dogecoin', tag: 'Scrypt' },
  { s: 'BNBUSDT', name: 'BNB', tag: 'BEP-20' },
  { s: 'SOLUSDT', name: 'Solana', tag: 'PoH' },
  { s: 'XRPUSDT', name: 'XRP', tag: 'XRPL' },
  { s: 'ADAUSDT', name: 'Cardano', tag: 'PoS' },
];

const RANGES = [
  { id: '24H', interval: '15m', limit: 96 },
  { id: '7D', interval: '1h', limit: 168 },
  { id: '30D', interval: '4h', limit: 180 },
];

const TILES = [
  { to: '/bots', icon: Bot, title: 'My Bots', text: 'Start / stop your trading robots' },
  { to: '/terminal', icon: CandlestickChart, title: 'Buy / Sell', text: 'Chart and manual trading' },
  { to: '/history', icon: Wallet, title: 'Profit / Loss', text: 'What you gained or lost' },
  { to: '/dashboard', icon: LayoutDashboard, title: 'Dashboard', text: 'Money, bots, trades' },
  { to: '/risk', icon: ShieldCheck, title: 'Safety', text: 'Limits that stop big losses' },
  { to: '/account', icon: UserCircle, title: 'Connect Exchange', text: 'API keys, password, alerts' },
];

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good Morning' : h < 17 ? 'Good Afternoon' : 'Good Evening';
}

// Line chart with a soft gradient fill. Scales to its box (vector-effect keeps the stroke crisp).
function PriceLine({ candles, up }) {
  const id = up ? 'gl-up' : 'gl-down';
  const { line, area } = useMemo(() => {
    if (!candles?.length) return {};
    const vals = candles.map((c) => c.close);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const span = hi - lo || 1;
    const pts = vals.map((v, i) => [(i / (vals.length - 1)) * 100, 6 + (1 - (v - lo) / span) * 88]);
    const l = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
    return { line: l, area: `${l} L100,100 L0,100 Z` };
  }, [candles]);
  if (!line) return <div className="g-chart skeleton" />;
  return (
    <svg className="g-chart" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Price chart">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={up ? '#22C55E' : '#E74C3C'} stopOpacity="0.32" />
          <stop offset="100%" stopColor="#F7931A" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${id}-s`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#F7931A" />
          <stop offset="100%" stopColor={up ? '#22C55E' : '#E74C3C'} />
        </linearGradient>
      </defs>
      {[25, 50, 75].map((y) => <line key={y} x1="0" x2="100" y1={y} y2={y} className="g-grid" vectorEffect="non-scaling-stroke" />)}
      <path d={area} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke={`url(#${id}-s)`} strokeWidth="2.2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export default function Home() {
  const { user, mode, setMode, exchange, market, currency, money, symbol, setSymbol, access, toast } = useApp();
  const nav = useNavigate();
  const crypto = market === 'crypto' || market === 'perps';
  const [hidden, setHidden] = useLocalState('giga.hideBalance', false);
  const [range, setRange] = useLocalState('giga.range', '24H');
  const [portfolio] = usePoll(`/portfolio?mode=${mode}&exchange=${exchange}`, 15000, [mode, exchange]);
  const [bots] = usePoll('/bots', 15000);

  // Live prices for the selector, the balance card and the chart header.
  const [live, setLive] = useState({});
  useBinanceStream(crypto ? COINS.map((c) => `${c.s.toLowerCase()}@miniTicker`) : [], (d) =>
    setLive((p) => ({ ...p, [d.s]: { price: +d.c, change: ((+d.c - +d.o) / +d.o) * 100 } })),
  );

  const coins = crypto
    ? (COINS.some((c) => c.s === symbol) || !isCryptoSymbol(symbol) ? COINS : [{ s: symbol, name: baseOf(symbol), tag: 'Spot' }, ...COINS])
    : [{ s: symbol, name: baseOf(symbol), tag: market.toUpperCase() }];
  const selected = coins.find((c) => c.s === symbol) || coins[0];

  const r = RANGES.find((x) => x.id === range) || RANGES[0];
  const [candles, setCandles] = useState(null);
  useEffect(() => {
    let off = false;
    setCandles(null);
    const load = () => api.get(`/market/klines?symbol=${encodeURIComponent(selected.s)}&interval=${r.interval}&limit=${r.limit}&exchange=${exchange}`)
      .then((d) => !off && setCandles(d.candles || []))
      .catch(() => !off && setCandles([]));
    load();
    const id = setInterval(load, 60000);
    return () => { off = true; clearInterval(id); };
  }, [selected.s, r.interval, r.limit, exchange]);

  const lastClose = candles?.at(-1)?.close;
  const price = live[selected.s]?.price ?? lastClose;
  const firstClose = candles?.[0]?.close;
  const rangeChange = firstClose && price ? ((price - firstClose) / firstClose) * 100 : null;
  const up = (rangeChange ?? 0) >= 0;

  const btc = live.BTCUSDT;
  const total = portfolio?.total ?? 0;
  const btcEq = crypto && currency === 'USDT' && btc?.price ? total / btc.price : null;
  const mask = (s) => (hidden ? '••••••' : s);

  const running = bots?.filter((b) => b.status === 'running') || [];
  const active = running.length > 0;
  const hasLiveKeys = access?.connections?.some((c) => c.active);

  const goLive = () => {
    if (!hasLiveKeys) { toast('Connect an exchange first to trade live.'); nav('/account'); return; }
    if (confirm('Switch to LIVE mode?\n\nNew orders will use your connected exchange keys. Live connections trade REAL money.')) setMode('live');
  };

  return (
    <div className="giga-home">
      {/* ---- Total balance ---- */}
      <section className="g-card g-balance">
        <Bitcoin className="g-watermark" strokeWidth={1.2} aria-hidden="true" />
        <div className="g-bal-top">
          <div className="g-greet">
            <span>{greeting()}{user?.name ? `, ${user.name.split(' ')[0]}` : ''}</span>
            <button className="g-eye" onClick={() => setHidden(!hidden)} aria-label={hidden ? 'Show balance' : 'Hide balance'}>
              {hidden ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <span className="g-pill">TOTAL BALANCE</span>
        </div>
        <div className="g-bal-main">
          {btcEq !== null
            ? <div className="g-btc mono">{mask(btcEq.toFixed(8))} <small>BTC</small></div>
            : <div className="g-btc mono">{mask(portfolio ? money(total) : '…')}</div>}
        </div>
        <div className="g-bal-foot">
          <div>
            <div className="g-label">{crypto ? 'USD VALUE' : `${currency} VALUE`} · {mode.toUpperCase()}</div>
            <div className="g-usd mono">{mask(portfolio ? money(total) : '…')}</div>
          </div>
          {crypto && (
            <div className="g-mkt">
              <div className="g-label">BTC PRICE</div>
              <div className="mono g-mkt-price">${btc ? fmtPrice(btc.price) : '…'}</div>
              {btc && <span className={`g-chg ${btc.change >= 0 ? 'up' : 'down'}`}>{fmtPct(btc.change)}</span>}
            </div>
          )}
        </div>
      </section>

      {/* ---- Bot engine status ---- */}
      <section className={`g-card g-status ${active ? 'on' : ''}`}>
        <button className="g-power" onClick={() => nav('/bots')} aria-label={active ? 'Manage running bots' : 'Start a bot'}>
          <Power size={22} />
        </button>
        <div className="g-status-text">
          <b>AI Bots {active ? 'Running' : 'Idle'}</b>
          <span>{running.length} of {bots?.length || 0} bots active · {mode === 'paper' ? 'Paper' : 'Live'}</span>
        </div>
        <div className="g-status-side">
          <span className="g-label">REALIZED</span>
          <span className={`mono ${(portfolio?.realizedPnl || 0) >= 0 ? 'up' : 'down'}`}>{portfolio ? mask(money(portfolio.realizedPnl)) : '…'}</span>
        </div>
      </section>

      {/* ---- Coin selector ---- */}
      <section className="g-coins" aria-label="Choose a coin">
        {coins.map((c) => {
          const t = live[c.s];
          return (
            <button key={c.s} className={`g-coin ${c.s === selected.s ? 'on' : ''}`} onClick={() => setSymbol(c.s)}>
              <CoinIcon symbol={c.s} size={34} />
              <span className="g-coin-sym">{baseOf(c.s)}</span>
              <span className="g-coin-tag">{c.tag}</span>
              {t && <span className={`g-coin-chg ${t.change >= 0 ? 'up' : 'down'}`}>{fmtPct(t.change)}</span>}
            </button>
          );
        })}
      </section>

      {/* ---- Price chart ---- */}
      <section className="g-card g-price">
        <div className="g-price-head">
          <div>
            <div className="g-label">{baseOf(selected.s)} Price</div>
            <div className="g-price-val mono">{price ? `${crypto ? '$' : ''}${fmtPrice(price)}` : '…'}</div>
            {rangeChange !== null && (
              <span className={`g-chg ${up ? 'up' : 'down'}`}>{up ? <ArrowUp size={12} /> : <ArrowDown size={12} />} {Math.abs(rangeChange).toFixed(2)}% · {range}</span>
            )}
          </div>
          <div className="g-ranges">
            {RANGES.map((x) => <button key={x.id} className={x.id === range ? 'on' : ''} onClick={() => setRange(x.id)}>{x.id}</button>)}
          </div>
        </div>
        <PriceLine candles={candles} up={up} />
        <Link to="/terminal" className="g-trade-link">Open in AI Terminal <ChevronRight size={14} /></Link>
      </section>

      {/* ---- Shortcuts ---- */}
      <section className="g-tiles">
        {TILES.map((t) => (
          <Link key={t.to} to={t.to} className="g-tile">
            <span className="g-tile-ico"><t.icon size={22} /></span>
            <span className="g-tile-title">{t.title}</span>
            <span className="g-tile-text">{t.text}</span>
          </Link>
        ))}
      </section>

      {/* ---- Paper-mode banner ---- */}
      {mode === 'paper' && (
        <div className="g-demo">
          <span className="g-demo-ico"><Lock size={18} /></span>
          <div className="g-demo-text">
            <b>You're in Paper Mode</b>
            <span>{hasLiveKeys ? 'Practice money. Switch to live when ready.' : 'Connect an exchange to unlock live trading.'}</span>
          </div>
          <button className="g-demo-btn" onClick={goLive}>{hasLiveKeys ? 'Go Live' : 'Connect'}</button>
        </div>
      )}
    </div>
  );
}
