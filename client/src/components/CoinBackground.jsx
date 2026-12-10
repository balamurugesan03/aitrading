import { memo } from 'react';

// Floating, spinning 3D crypto coins behind the app (signed-in screens only).
// Pure CSS transforms: no canvas, no per-frame JS. Hidden for "reduce motion" users.
const COINS = [
  { sym: '₿', c1: '#FFB347', c2: '#F7931A', c3: '#B35C00' }, // BTC
  { sym: 'Ξ', c1: '#C9D2FF', c2: '#8C9EFF', c3: '#4A55A8' }, // ETH
  { sym: 'Ł', c1: '#F2F2F2', c2: '#BFBBBB', c3: '#6E6A6A' }, // LTC
  { sym: 'Ð', c1: '#F4DC8A', c2: '#C2A633', c3: '#7A6512' }, // DOGE
  { sym: 'B', c1: '#FFE07A', c2: '#F3BA2F', c3: '#9A6F05' }, // BNB
  { sym: '◎', c1: '#9CFFD9', c2: '#14F195', c3: '#0A7D57' }, // SOL
  { sym: '₮', c1: '#7FE3C0', c2: '#26A17B', c3: '#0F5C44' }, // USDT
  { sym: '✕', c1: '#D9DEE8', c2: '#9AA5BD', c3: '#4F5870' }, // XRP
];

// Fixed layout (no randomness) so it never jumps between renders.
const SPOTS = [
  { x: 6, y: 12, s: 64, d: 0, t: 19 }, { x: 84, y: 8, s: 46, d: 3, t: 23 },
  { x: 70, y: 38, s: 82, d: 1.5, t: 26 }, { x: 18, y: 52, s: 40, d: 5, t: 21 },
  { x: 92, y: 66, s: 58, d: 2, t: 24 }, { x: 40, y: 80, s: 50, d: 6, t: 20 },
  { x: 55, y: 15, s: 34, d: 4, t: 18 }, { x: 4, y: 86, s: 72, d: 7, t: 27 },
  { x: 30, y: 28, s: 30, d: 8, t: 17 }, { x: 76, y: 88, s: 38, d: 9, t: 22 },
  { x: 48, y: 52, s: 44, d: 10, t: 25 }, { x: 96, y: 34, s: 32, d: 11, t: 19 },
];

// Fewer coins on low-power devices (4 cores or less) and on phones.
const LOW_POWER = typeof navigator !== 'undefined' && ((navigator.hardwareConcurrency || 8) <= 4 || window.innerWidth < 900);
const ACTIVE = LOW_POWER ? SPOTS.slice(0, 6) : SPOTS;

function CoinBackground() {
  return (
    <div className="coin-bg" aria-hidden="true">
      {ACTIVE.map((p, i) => {
        const c = COINS[i % COINS.length];
        return (
          <div
            key={i}
            className={`cb-float ${i >= 8 ? 'cb-extra' : ''}`}
            style={{ left: `${p.x}%`, top: `${p.y}%`, '--s': `${p.s}px`, '--d': `-${p.d}s`, '--t': `${p.t}s`, '--c1': c.c1, '--c2': c.c2, '--c3': c.c3 }}
          >
            <div className="cb-coin">
              <span className="cb-face cb-front">{c.sym}</span>
              <span className="cb-face cb-back">{c.sym}</span>
            </div>
            <span className="cb-glow" />
          </div>
        );
      })}
    </div>
  );
}

export default memo(CoinBackground);
