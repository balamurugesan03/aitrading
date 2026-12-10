import { memo, useEffect, useRef } from 'react';

// Full-screen 3D "candlestick city": a grid of 3D candles that rise and fall in waves,
// seen from a slowly orbiting camera that also follows the mouse.
// Pure canvas 2D with a tiny perspective projection, no libraries.
// Tuned for 60fps: no per-frame allocations in the hot loop, cached colour strings,
// frame-rate independent easing, and an automatic resolution drop on slow machines.
// Listens to window events:
//   'l3d-key'     -> a ripple runs out from the centre (fired on every keystroke)
//   'l3d-granted' -> the whole city surges green
//   'l3d-denied'  -> a red shock ripple
const N = 13; // grid is N x N candles
const GAP = 1.15;
const W = 0.36; // half width of a candle body
const FOG_STEPS = 12;

// Side faces as [normalX, normalZ, x0, z0, x1, z1] (corners in the candle's local space)
const SIDES = [
  [0, 1, -W, W, W, W],
  [0, -1, W, -W, -W, -W],
  [1, 0, W, W, W, -W],
  [-1, 0, -W, -W, -W, W],
];

// colour cache: [up|down][shade 0 side-dark,1 side,2 top,3 stroke][fog step]
function buildPalette() {
  const cols = [[47, 213, 155], [242, 84, 109]];
  const shades = [[0.38, 0.55], [0.55, 0.55], [1, 0.55], [1, 0.75]];
  return cols.map((c) => shades.map(([k, a]) => Array.from({ length: FOG_STEPS + 1 }, (_, f) => {
    const fog = 0.15 + (0.85 * f) / FOG_STEPS;
    return `rgba(${(c[0] * k) | 0},${(c[1] * k) | 0},${(c[2] * k) | 0},${(a * fog).toFixed(3)})`;
  })));
}

function TradingScene3D() {
  const ref = useRef(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas.getContext('2d', { alpha: true, desynchronized: true });
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const palette = buildPalette();
    let w = 0, h = 0, scale = Math.min(window.devicePixelRatio || 1, 1), raf = 0, running = true;
    const mouse = { x: 0, y: 0, tx: 0, ty: 0 };
    const ripples = []; // { t0, down, strength }
    let surgeT = -1;
    let last = performance.now();
    let slowFrames = 0;

    const cells = [];
    const half = ((N - 1) * GAP) / 2;
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        cells.push({ x: i * GAP - half, z: j * GAP - half, r: Math.hypot(i * GAP - half, j * GAP - half), seed: Math.random() * 10, amp: 0.6 + Math.random() * 1.4, hh: 0.3, up: true, depth: 0 });
      }
    }
    const dust = Array.from({ length: 60 }, () => ({ x: (Math.random() - 0.5) * 18, y: Math.random() * 6, z: (Math.random() - 0.5) * 18, v: 0.25 + Math.random() * 0.6 }));

    // camera basis (updated each frame, reused objects)
    const cam = [0, 0, 0], fwd = [0, 0, 0], right = [0, 0, 0], upv = [0, 0, 0];
    const P = [0, 0, 0]; // projection output
    let f = 1, cx = 0, cy = 0;
    const proj = (x, y, z) => {
      const dx = x - cam[0], dy = y - cam[1], dz = z - cam[2];
      const zc = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
      if (zc < 0.5) return false;
      P[0] = cx + ((dx * right[0] + dy * right[1] + dz * right[2]) * f) / zc;
      P[1] = cy - ((dx * upv[0] + dy * upv[1] + dz * upv[2]) * f) / zc;
      P[2] = zc;
      return true;
    };

    const resize = () => {
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.lineWidth = 1;
    };
    resize();
    window.addEventListener('resize', resize);
    const onMove = (e) => { mouse.tx = e.clientX / window.innerWidth - 0.5; mouse.ty = e.clientY / window.innerHeight - 0.5; };
    window.addEventListener('pointermove', onMove, { passive: true });
    const now = () => performance.now() / 1000;
    const onKey = () => { if (ripples.length < 8) ripples.push({ t0: now(), down: false, strength: 0.9 }); };
    const onGranted = () => { surgeT = now(); ripples.push({ t0: now(), down: false, strength: 2.2 }); };
    const onDenied = () => ripples.push({ t0: now(), down: true, strength: 1.8 });
    window.addEventListener('l3d-key', onKey);
    window.addEventListener('l3d-granted', onGranted);
    window.addEventListener('l3d-denied', onDenied);
    const onVis = () => {
      running = !document.hidden;
      cancelAnimationFrame(raf);
      if (running && !reduce) { last = performance.now(); raf = requestAnimationFrame(frame); }
    };
    document.addEventListener('visibilitychange', onVis);

    function frame(ts) {
      const nowMs = ts || performance.now();
      const dt = Math.min(0.05, (nowMs - last) / 1000); // seconds, clamped after tab switches
      last = nowMs;
      // adaptive quality: if frames keep taking > 20ms, render the city at lower resolution
      if (dt > 0.02) slowFrames++; else if (slowFrames > 0) slowFrames--;
      if (slowFrames > 40 && scale > 0.6) { scale = Math.max(0.6, scale - 0.2); slowFrames = 0; resize(); }

      const t = nowMs / 1000;
      const ease = 1 - Math.exp(-dt * 7); // same feel at 60/120/144 Hz
      mouse.x += (mouse.tx - mouse.x) * (1 - Math.exp(-dt * 3));
      mouse.y += (mouse.ty - mouse.y) * (1 - Math.exp(-dt * 3));
      const surge = surgeT > 0 ? Math.max(0, 1 - (t - surgeT) / 2.5) : 0;

      // camera
      const yaw = t * 0.06 + mouse.x * 0.9;
      const pitch = 0.42 + mouse.y * 0.25;
      const dist = 13.5;
      cam[0] = Math.sin(yaw) * Math.cos(pitch) * dist;
      cam[1] = Math.sin(pitch) * dist + 0.6;
      cam[2] = Math.cos(yaw) * Math.cos(pitch) * dist;
      fwd[0] = -cam[0]; fwd[1] = 0.6 - cam[1]; fwd[2] = -cam[2];
      let l = Math.hypot(fwd[0], fwd[1], fwd[2]); fwd[0] /= l; fwd[1] /= l; fwd[2] /= l;
      right[0] = -fwd[2]; right[1] = 0; right[2] = fwd[0]; // cross(fwd, up)
      l = Math.hypot(right[0], right[2]); right[0] /= l; right[2] /= l;
      upv[0] = right[1] * fwd[2] - right[2] * fwd[1];
      upv[1] = right[2] * fwd[0] - right[0] * fwd[2];
      upv[2] = right[0] * fwd[1] - right[1] * fwd[0];
      f = Math.min(w, h) * 1.25; cx = w * 0.5; cy = h * 0.58;

      ctx.clearRect(0, 0, w, h);

      // floor grid (two batched paths)
      ctx.beginPath();
      for (let k = -9; k <= 9; k++) {
        if (proj(k * GAP, 0, -10)) { const ax = P[0], ay = P[1]; if (proj(k * GAP, 0, 10)) { ctx.moveTo(ax, ay); ctx.lineTo(P[0], P[1]); } }
      }
      ctx.strokeStyle = 'rgba(139, 92, 246, 0.10)'; ctx.stroke();
      ctx.beginPath();
      for (let k = -9; k <= 9; k++) {
        if (proj(-10, 0, k * GAP)) { const ax = P[0], ay = P[1]; if (proj(10, 0, k * GAP)) { ctx.moveTo(ax, ay); ctx.lineTo(P[0], P[1]); } }
      }
      ctx.strokeStyle = 'rgba(217, 182, 92, 0.08)'; ctx.stroke();

      // update candles
      for (let i = ripples.length - 1; i >= 0; i--) if (t - ripples[i].t0 > 3) ripples.splice(i, 1);
      for (let n = 0; n < cells.length; n++) {
        const c = cells[n];
        const phase = t * 0.7 + c.x * 0.45 + c.z * 0.3 + c.seed;
        let target = 0.25 + c.amp * (0.5 + 0.5 * Math.sin(phase));
        let rip = 0, ripDown = false;
        for (let q = 0; q < ripples.length; q++) {
          const rp = ripples[q];
          const age = t - rp.t0;
          const d = c.r - age * 6;
          const k = Math.exp(-d * d * 1.2) * rp.strength * (1 - age / 3);
          if (k > rip) { rip = k; ripDown = rp.down; }
        }
        target += rip * 1.6 + surge * 2.2;
        c.up = surge > 0.05 ? true : rip > 0.25 ? !ripDown : Math.cos(phase) > 0;
        c.hh += (target - c.hh) * ease;
        const dx = c.x - cam[0], dy = c.hh / 2 - cam[1], dz = c.z - cam[2];
        c.depth = dx * dx + dy * dy + dz * dz;
      }
      cells.sort((a, b) => b.depth - a.depth);

      // draw candles back to front
      for (let n = 0; n < cells.length; n++) {
        const c = cells[n];
        const y1 = c.hh, y0 = 0.02;
        const fogIdx = Math.max(0, Math.min(FOG_STEPS, Math.round(((1.6 - Math.sqrt(c.depth) / 14 - 0.15) / 0.85) * FOG_STEPS)));
        const pal = palette[c.up ? 0 : 1];
        for (let s = 0; s < 4; s++) {
          const S = SIDES[s];
          // visible when the face normal points toward the camera
          const fx = c.x + (S[0] ? S[2] : 0), fz = c.z + (S[1] ? S[3] : 0);
          if (S[0] * (cam[0] - fx) + S[1] * (cam[2] - fz) <= 0) continue;
          if (!proj(c.x + S[2], y0, c.z + S[3])) continue; const ax = P[0], ay = P[1];
          if (!proj(c.x + S[4], y0, c.z + S[5])) continue; const bx = P[0], by = P[1];
          if (!proj(c.x + S[4], y1, c.z + S[5])) continue; const ex = P[0], ey = P[1];
          if (!proj(c.x + S[2], y1, c.z + S[3])) continue;
          ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.lineTo(ex, ey); ctx.lineTo(P[0], P[1]); ctx.closePath();
          ctx.fillStyle = pal[S[0] ? 0 : 1][fogIdx];
          ctx.fill();
        }
        // top face (always visible from above)
        if (cam[1] > y1 && proj(c.x - W, y1, c.z + W)) {
          const ax = P[0], ay = P[1];
          if (proj(c.x + W, y1, c.z + W)) {
            const bx = P[0], by = P[1];
            if (proj(c.x + W, y1, c.z - W)) {
              const ex = P[0], ey = P[1];
              if (proj(c.x - W, y1, c.z - W)) {
                ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.lineTo(ex, ey); ctx.lineTo(P[0], P[1]); ctx.closePath();
                ctx.fillStyle = pal[2][fogIdx]; ctx.fill();
                ctx.strokeStyle = pal[3][fogIdx]; ctx.stroke();
              }
            }
          }
        }
        // wick
        if (proj(c.x, y1, c.z)) {
          const ax = P[0], ay = P[1];
          if (proj(c.x, y1 + 0.35 + c.amp * 0.15, c.z)) {
            ctx.strokeStyle = pal[3][fogIdx];
            ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(P[0], P[1]); ctx.stroke();
          }
        }
      }

      // rising data dust (one fillStyle per frame)
      ctx.fillStyle = surge > 0.05 ? 'rgba(47, 213, 155, 0.6)' : 'rgba(247, 231, 180, 0.45)';
      for (let n = 0; n < dust.length; n++) {
        const d = dust[n];
        d.y += d.v * dt * (1 + surge * 6);
        if (d.y > 7) { d.y = 0; d.x = (Math.random() - 0.5) * 18; d.z = (Math.random() - 0.5) * 18; }
        if (proj(d.x, d.y, d.z)) ctx.fillRect(P[0], P[1], 2, 2);
      }

      if (running && !reduce) raf = requestAnimationFrame(frame);
    }
    frame(performance.now());

    return () => {
      running = false;
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('l3d-key', onKey);
      window.removeEventListener('l3d-granted', onGranted);
      window.removeEventListener('l3d-denied', onDenied);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  return <canvas ref={ref} className="l3d-scene" aria-hidden="true" />;
}

export default memo(TradingScene3D);
