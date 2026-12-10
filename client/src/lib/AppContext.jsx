import { createContext, useContext, useState, useCallback, useEffect } from 'react';
import { CheckCircle2, AlertTriangle } from 'lucide-react';
import { api, authEvents, clearUserData, getToken, setToken } from './api.js';
import { fmtMoney, FX_PAIRS, INDEX_FUTURES, isCryptoSymbol } from './format.js';
import { useLocalState, useServerEvents } from './hooks.js';

const Ctx = createContext(null);

const DEFAULT_BRANDING = { appName: 'VelocityX', tagline: 'Crypto Trading', logoText: 'VX', primary: '#F7931A', accent: '#D9A52E', poweredBy: true };
// The original stock colours (blue/orange) predate the orange-gold theme: treat them as "use the theme".
const LEGACY_COLORS = { '#2f8cff': '#F7931A', '#ff9a3c': '#D9A52E' };

function applyBranding(raw) {
  const b = { ...raw, primary: LEGACY_COLORS[raw.primary?.toLowerCase()] || raw.primary, accent: LEGACY_COLORS[raw.accent?.toLowerCase()] || raw.accent };
  const root = document.documentElement;
  root.style.setProperty('--accent', b.primary);
  root.style.setProperty('--accent-2', b.accent);
  const hex = b.primary.replace('#', '');
  const [r, g, bl] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  root.style.setProperty('--accent-glow', `rgba(${r},${g},${bl},0.25)`);
  document.title = `${b.appName}${b.tagline ? ` · ${b.tagline}` : ''}`;
}

export function AppProvider({ children }) {
  const [authed, setAuthed] = useState(Boolean(getToken()));
  const [me, setMe] = useState(null);
  const [status, setStatus] = useState(null);
  const [branding, setBranding] = useState(DEFAULT_BRANDING);
  const [mode, setMode] = useLocalState('nexus.mode', 'paper');
  const [exchange, setExchange] = useLocalState('nexus.exchange', 'binance');
  const [symbol, setSymbol] = useLocalState('nexus.symbol', 'BTCUSDT');
  const [interval, setInterval_] = useLocalState('nexus.interval', '1h');
  const [toasts, setToasts] = useState([]);

  const toast = useCallback((msg, kind = 'ok') => {
    const id = Math.random();
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4800);
  }, []);

  const refreshMe = useCallback(() => api.get('/auth/me').then(setMe).catch(() => {}), []);
  const refreshStatus = useCallback(() => api.get('/status').then(setStatus).catch((e) => e.status !== 401 && setStatus({ offline: true })), []);
  // What live trading needs: exchange connections, the plan's live-trading feature and the daily Zerodha (Kite) login.
  const [access, setAccess] = useState(null);
  const refreshAccess = useCallback(async () => {
    try {
      const [connections, sub] = await Promise.all([api.get('/account/connections'), api.get('/account/subscription').catch(() => null)]);
      const kite = connections.some((c) => c.exchange === 'zerodha' && c.active) ? await api.get('/brokers/zerodha/status').catch(() => null) : null;
      setAccess({ connections, plan: sub?.plan || null, kiteLoggedIn: Boolean(kite?.loggedIn) });
    } catch { /* keep the last known state */ }
  }, []);

  useEffect(() => {
    fetch('/api/branding').then((r) => r.json()).then((b) => { setBranding(b); applyBranding(b); }).catch(() => applyBranding(DEFAULT_BRANDING));
    const onChange = () => setAuthed(Boolean(getToken()));
    authEvents.addEventListener('change', onChange);
    return () => authEvents.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (!authed) { setMe(null); setStatus(null); setAccess(null); return undefined; }
    refreshMe();
    refreshStatus();
    refreshAccess();
    const id = setInterval(() => { refreshStatus(); refreshMe(); refreshAccess(); }, 30000);
    return () => clearInterval(id);
  }, [authed, refreshMe, refreshStatus, refreshAccess]);

  useServerEvents((type, p) => {
    if (type === 'settings' || type === 'killswitch' || type === 'platform') refreshStatus();
    if (type === 'platform' && p.branding) { setBranding(p.branding); applyBranding(p.branding); }
    if (type === 'health') setStatus((s) => (s ? { ...s, health: p } : s));
    if (type === 'killswitch') toast(`Kill switch: ${p.stopped} bots stopped, ${p.closed.length} positions closed`, 'err');
    if (type === 'notification') {
      setMe((m) => (m ? { ...m, unread: (m.unread || 0) + 1 } : m));
      toast(p.title, p.type === 'loss' || p.type === 'warn' ? 'err' : 'ok');
      try {
        if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification(p.title, { body: p.body, icon: '/icon-192.png' });
      } catch { /* notifications unavailable */ }
    }
  });

  // The top-bar exchange decides the market and account: crypto (USDT), NSE forex or NSE stocks (INR, via Zerodha).
  const exInfo = status?.exchanges?.find((e) => e.id === exchange) || null;
  const market = exInfo?.market || 'crypto';
  const currency = exInfo?.currency || 'USDT';
  useEffect(() => {
    if (!exInfo) return;
    if (market === 'forex' && !FX_PAIRS.includes(symbol)) setSymbol('USDINR');
    if (market === 'stocks' && (FX_PAIRS.includes(symbol) || INDEX_FUTURES.includes(symbol) || isCryptoSymbol(symbol))) setSymbol('RELIANCE');
    if (market === 'futures' && (FX_PAIRS.includes(symbol) || isCryptoSymbol(symbol))) setSymbol('NIFTY');
    if ((market === 'crypto' || market === 'perps') && !isCryptoSymbol(symbol)) setSymbol('BTCUSDT');
    if (!exInfo.intervals.includes(interval)) setInterval_(exInfo.intervals.includes('15m') ? '15m' : exInfo.intervals[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exInfo?.id]);
  const money = useCallback((v, d) => fmtMoney(v, currency, d), [currency]);

  // Sign-in and sign-out reload the page: every page, hook, poll and socket starts fresh for the new account,
  // so nothing from the previous account (bots, status, chat, mode) can stay in memory.
  const login = (session) => { clearUserData(); setToken(session.token); window.location.replace('/'); };
  const logout = () => { setToken(null); window.location.replace('/'); };
  const user = me?.user;

  return (
    <Ctx.Provider value={{
      authed, me, user, refreshMe, login, logout, branding, setBranding,
      status, refreshStatus, access, refreshAccess, mode, setMode, exchange, setExchange, exInfo, market, currency, money, symbol, setSymbol, interval, setInterval: setInterval_, toast,
    }}>
      {children}
      <div className="toast-wrap">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.kind === 'ok' ? <CheckCircle2 size={16} className="up" /> : <AlertTriangle size={16} className="down" />}
            {t.msg}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export const useApp = () => useContext(Ctx);
