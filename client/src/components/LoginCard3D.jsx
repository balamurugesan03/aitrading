import { useEffect, useMemo, useRef, useState } from 'react';
import { Cpu, Fingerprint, ShieldCheck } from 'lucide-react';

// A per-device "Trader ID" shown on the login card, e.g. VX-7F3A-92C1.
// Generated once and kept in localStorage; purely cosmetic, never sent to the server.
function useTraderId() {
  return useMemo(() => {
    const KEY = 'vx_trader_id';
    try {
      const saved = localStorage.getItem(KEY);
      if (saved) return saved;
    } catch { /* storage blocked */ }
    const hex = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    const id = `VX-${hex.slice(0, 4)}-${hex.slice(4)}`;
    try { localStorage.setItem(KEY, id); } catch { /* ignore */ }
    return id;
  }, []);
}

// Text that "decrypts" from random glyphs into the real value.
function Scramble({ text, className }) {
  const [out, setOut] = useState(text);
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setOut(text); return undefined; }
    const glyphs = 'ABCDEF0123456789#$%&@';
    let frame = 0;
    const t = setInterval(() => {
      frame++;
      setOut(text.split('').map((ch, i) => (ch === '-' || i < frame / 2 ? ch : glyphs[(Math.random() * glyphs.length) | 0])).join(''));
      if (frame / 2 > text.length) clearInterval(t);
    }, 45);
    return () => clearInterval(t);
  }, [text]);
  return <span className={className}>{out}</span>;
}

// Mini price line that scrolls on its own and jumps up on every keystroke.
function TickerLine() {
  const [pts, setPts] = useState(() => {
    let v = 50;
    return Array.from({ length: 48 }, () => (v = Math.max(10, Math.min(90, v + (Math.random() - 0.48) * 10))));
  });
  useEffect(() => {
    const push = (bias) => setPts((p) => [...p.slice(1), Math.max(8, Math.min(92, p[p.length - 1] + (Math.random() - 0.5 + bias) * 12))]);
    const onKey = () => push(0.6);
    window.addEventListener('l3d-key', onKey);
    let t;
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) t = setInterval(() => push(0.03), 600);
    return () => { clearInterval(t); window.removeEventListener('l3d-key', onKey); };
  }, []);
  const d = pts.map((y, i) => `${i ? 'L' : 'M'}${((i / (pts.length - 1)) * 200).toFixed(1)},${(100 - y).toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1];
  const up = last >= pts[0];
  const pct = (((last - pts[0]) / pts[0]) * 100).toFixed(2);
  return (
    <>
      <svg className={`l3d-ticker ${up ? 'up' : 'down'}`} viewBox="0 0 200 100" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="l3dFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.4" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={`${d} L200,100 L0,100 Z`} fill="url(#l3dFill)" />
        <path d={d} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        <circle cx="200" cy={100 - last} r="3" fill="currentColor" className="l3d-dot" />
      </svg>
      <span className={`l3d-pct mono ${up ? 'up' : 'down'}`}>{up ? '▲' : '▼'} {Math.abs(pct)}%</span>
    </>
  );
}

// Coins that orbit around the card in 3D (they pass behind it).
const ORBIT = [
  { s: '₿', n: 'BTC', c: '#F7931A' }, { s: 'Ξ', n: 'ETH', c: '#8C9EFF' }, { s: '◎', n: 'SOL', c: '#14F195' },
  { s: 'B', n: 'BNB', c: '#F3BA2F' }, { s: '✕', n: 'XRP', c: '#9AA5BD' }, { s: 'Ð', n: 'DOGE', c: '#C2A633' },
  { s: '₮', n: 'USDT', c: '#26A17B' }, { s: 'Ł', n: 'LTC', c: '#BFBBBB' },
];

/**
 * 3D card shell.
 * status: 'idle' | 'busy' (scan laser) | 'error' (shake + red) | 'granted' (stamp + fly-in)
 * flipKey: change it to spin the card 360° (sign in <-> create account).
 */
export default function LoginCard3D({ title, subtitle, flipKey, status = 'idle', children }) {
  const ref = useRef(null);
  const traderId = useTraderId();
  const [flip, setFlip] = useState(false);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) { first.current = false; return undefined; }
    setFlip(true);
    const t = setTimeout(() => setFlip(false), 900);
    return () => clearTimeout(t);
  }, [flipKey]);

  // Tilt: pointer events only set a target; one rAF loop eases toward it and writes
  // transforms directly (no CSS variables, so no style recalculation of the subtree).
  const sheenRef = useRef(null);
  const holoRef = useRef(null);
  const motion = useRef({ tx: 0.5, ty: 0.5, x: 0.5, y: 0.5, raf: 0, rect: null });
  useEffect(() => () => cancelAnimationFrame(motion.current.raf), []);
  const step = () => {
    const m = motion.current;
    m.x += (m.tx - m.x) * 0.14;
    m.y += (m.ty - m.y) * 0.14;
    const el = ref.current;
    if (el) el.style.transform = `rotateX(${((0.5 - m.y) * 14).toFixed(2)}deg) rotateY(${((m.x - 0.5) * 18).toFixed(2)}deg)`;
    if (sheenRef.current) sheenRef.current.style.transform = `translate3d(${((m.x - 0.5) * 50).toFixed(2)}%, ${((m.y - 0.5) * 50).toFixed(2)}%, 0)`;
    if (holoRef.current) holoRef.current.style.transform = `translate3d(${((0.5 - m.x) * 25).toFixed(2)}%, ${((0.5 - m.y) * 25).toFixed(2)}%, 0)`;
    m.raf = Math.abs(m.tx - m.x) + Math.abs(m.ty - m.y) > 0.001 ? requestAnimationFrame(step) : 0;
  };
  const kick = () => { if (!motion.current.raf) motion.current.raf = requestAnimationFrame(step); };
  const onEnter = () => { if (ref.current) motion.current.rect = ref.current.getBoundingClientRect(); };
  const onMove = (e) => {
    if (e.pointerType === 'touch' || !ref.current) return;
    const m = motion.current;
    const r = m.rect || (m.rect = ref.current.getBoundingClientRect());
    m.tx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    m.ty = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    kick();
  };
  const onLeave = () => { const m = motion.current; m.tx = 0.5; m.ty = 0.5; m.rect = null; kick(); };
  // the flip / fly-in animations own the transform while they run
  useEffect(() => { if (flip || status === 'granted') { const el = ref.current; if (el) el.style.transform = ''; } }, [flip, status]);

  return (
    <div className={`l3d-stage st-${status}`} onPointerEnter={onEnter} onPointerMove={onMove} onPointerLeave={onLeave}>
      <div className="l3d-orbit" aria-hidden="true">
        {ORBIT.map((o, i) => (
          <div key={o.n} className="l3d-orb" style={{ '--i': i, '--c': o.c }}>
            <span className="l3d-orb-coin">{o.s}</span>
            <span className="l3d-orb-name">{o.n}</span>
          </div>
        ))}
      </div>
      <div ref={ref} className={`l3d-card ${flip ? 'is-flipping' : ''}`}>
        <div className="l3d-edge e1" aria-hidden="true" />
        <div className="l3d-edge e2" aria-hidden="true" />
        <div className="l3d-edge e3" aria-hidden="true" />
        <div className="l3d-border" aria-hidden="true" />
        <div className="l3d-body">
          <div className="l3d-fx" aria-hidden="true">
            <div ref={holoRef} className="l3d-holo" />
            <div ref={sheenRef} className="l3d-sheen" />
          </div>
          <div className="l3d-head">
            <div className="l3d-chip" aria-hidden="true"><Cpu size={18} /></div>
            <div className="l3d-idblock">
              <span className="l3d-idlabel">{status === 'busy' ? 'AUTHENTICATING…' : status === 'error' ? 'ACCESS DENIED' : 'TRADER ID'}</span>
              <Scramble className="l3d-id mono" text={traderId} />
            </div>
            <div className="l3d-bio" aria-hidden="true"><Fingerprint size={22} /><i /><i /></div>
          </div>
          <div className="l3d-chart">
            <TickerLine />
            <span className="l3d-live"><i />LIVE · AI FEED</span>
          </div>
          <div className="l3d-title">{title}</div>
          {subtitle && <div className="l3d-sub">{subtitle}</div>}
          <div className="l3d-content">{children}</div>
          <div className="l3d-fx l3d-fx-top" aria-hidden="true"><div className="l3d-scan" /></div>
          <div className="l3d-granted" aria-hidden={status !== 'granted'}>
            <ShieldCheck size={46} />
            <span>ACCESS GRANTED</span>
            <small className="mono">{traderId} · desk unlocked</small>
          </div>
        </div>
      </div>
      <div className="l3d-shadow" aria-hidden="true" />
    </div>
  );
}
