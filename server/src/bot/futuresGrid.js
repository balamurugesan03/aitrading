// Futures Grid (Binance-style): a fixed price range split into N grids on a USD-M perpetual, Long or Short,
// Arithmetic (equal USDT steps) or Geometric (equal % steps), with optional Trailing Up (long) / Trailing Down (short).
//
// The range [lower, upper] has N+1 price levels L0 < L1 < ... < LN and N cells; cell i spans Li..Li+1 and trades a
// fixed base quantity (qtyPerGrid, as on Binance).
//   Long : an empty cell BUYS (opens long) when price falls through Li; a filled cell SELLS (closes) at Li+1.
//          At start every cell entirely above the price is bought at market (it already "holds" its sell order),
//          like Binance's initial position.
//   Short: an empty cell SELLS (opens short) when price rises through Li+1; a filled cell BUYS back at Li.
//          At start every cell entirely below the price is sold at market.
// One buy + one sell of the same cell = one matched trade (grid profit = qty x step - fees).
// Trailing Up (long): when price goes above the upper bound, the lowest cell is dropped and a new cell is added one
// step above the old upper bound (bought at market), so the grid follows an uptrend. Trailing Down mirrors it for
// shorts. An optional limit stops the trailing.
//
// Everything here is pure (no I/O): the engine (engine.js) executes the actions, the backtest replays candles.

export const FG_LIMITS = { minGrids: 2, maxGrids: 300, maxLeverage: 5 };
export const FG_DIRECTIONS = ['long', 'short'];
export const FG_MODES = ['arithmetic', 'geometric'];

const r8 = (v) => +(+v).toPrecision(10);

// N+1 levels from lower to upper.
export function buildLevels(lower, upper, grids, mode = 'arithmetic') {
  if (mode === 'geometric') {
    const ratio = (upper / lower) ** (1 / grids);
    return Array.from({ length: grids + 1 }, (_, k) => r8(k === grids ? upper : lower * ratio ** k));
  }
  const step = (upper - lower) / grids;
  return Array.from({ length: grids + 1 }, (_, k) => r8(k === grids ? upper : lower + step * k));
}

// Next level above `top` / below `bottom` with the same spacing rule (used by trailing).
const nextUp = (levels, mode) => {
  const n = levels.length;
  return r8(mode === 'geometric' ? levels[n - 1] * (levels[n - 1] / levels[n - 2]) : levels[n - 1] + (levels[n - 1] - levels[n - 2]));
};
const nextDown = (levels, mode) => r8(mode === 'geometric' ? levels[0] * (levels[0] / levels[1]) : levels[0] - (levels[1] - levels[0]));

// Cells that hold a position at start (bought / sold at market at the start price).
export const startsFilled = (levels, i, price, direction) => (direction === 'short' ? levels[i + 1] <= price : levels[i] >= price);

// Entry price a cell gets when it fills: the start price for an initial-position cell, else its own level.
const cellEntry = (levels, i, price, direction) => {
  if (startsFilled(levels, i, price, direction)) return price;
  return direction === 'short' ? levels[i + 1] : levels[i];
};

// Isolated liquidation price of a position with average entry `entry` at leverage `lev` (same model as the
// paper broker: wallet margin = notional / lev, liquidation when equity falls to maintenance margin).
export function liqPrice(entry, lev, direction, mmr = 0.01) {
  return direction === 'short' ? (entry * (1 + 1 / lev)) / (1 + mmr) : (entry * (1 - 1 / lev)) / (1 - mmr);
}

// Validates the user's settings and computes everything the Binance "create grid" panel shows:
// step, profit per grid (after fees), grid density, quantity per grid, margin, and the liquidation price once the
// whole grid is filled (the worst case inside the range) with a warning when it is inside the range.
export function planGrid(p) {
  const lower = r8(Number(p.lower));
  const upper = r8(Number(p.upper));
  const grids = Math.round(Number(p.grids));
  const mode = p.mode || 'arithmetic';
  const direction = p.direction || 'long';
  const leverage = Math.round(Number(p.leverage) || 1);
  const investment = Number(p.investment);
  const price = Number(p.price);
  const feeRate = Number(p.feeRate ?? 0.0005);
  const mmr = Number(p.mmr ?? 0.01);
  const errors = [];
  if (!(lower > 0 && upper > lower)) errors.push('Upper price must be above lower price (both > 0)');
  if (!(grids >= FG_LIMITS.minGrids && grids <= FG_LIMITS.maxGrids)) errors.push(`Number of grids must be ${FG_LIMITS.minGrids}-${FG_LIMITS.maxGrids}`);
  if (!FG_MODES.includes(mode)) errors.push('Mode must be arithmetic or geometric');
  if (!FG_DIRECTIONS.includes(direction)) errors.push('Direction must be long or short (neutral is not supported in one-way position mode)');
  if (!(leverage >= 1 && leverage <= FG_LIMITS.maxLeverage)) errors.push(`Leverage must be 1-${FG_LIMITS.maxLeverage}x`);
  if (!(investment > 0)) errors.push('Investment (margin) must be more than 0');
  if (!(price > 0)) errors.push('No current price');
  if (errors.length) return { ok: false, errors };
  if (price <= lower || price >= upper) errors.push(`Current price ${price} must be inside the range ${lower} - ${upper}`);

  const levels = buildLevels(lower, upper, grids, mode);
  const entries = Array.from({ length: grids }, (_, i) => cellEntry(levels, i, price, direction));
  // Fixed base quantity per grid so that the fully filled grid uses the whole investment as margin.
  const qtyPerGrid = (investment * leverage) / entries.reduce((s, e) => s + e, 0);
  const steps = levels.slice(1).map((l, i) => l - levels[i]);
  const stepPcts = steps.map((s, i) => (s / levels[i]) * 100);
  // Net profit of one matched trade, as % of the cell's notional: step% minus a buy and a sell fee.
  const netPcts = stepPcts.map((s) => s - 2 * feeRate * 100);
  const rangePct = ((upper - lower) / lower) * 100;
  const avgEntry = entries.reduce((s, e) => s + e, 0) / grids;
  const liqFull = liqPrice(avgEntry, leverage, direction, mmr);
  const initialCells = entries.filter((_, i) => startsFilled(levels, i, price, direction)).length;
  // Highest leverage whose fully-filled liquidation price stays at least 5% beyond the range edge.
  const edge = direction === 'short' ? upper * 1.05 : lower * 0.95;
  const safeLev = direction === 'short' ? 1 / ((edge * (1 + mmr)) / avgEntry - 1) : 1 / (1 - (edge * (1 - mmr)) / avgEntry);
  const maxSafeLeverage = Number.isFinite(safeLev) && safeLev > 0 ? Math.max(0, Math.floor(safeLev * 100) / 100) : FG_LIMITS.maxLeverage;
  const warnings = [];
  if (Math.min(...netPcts) <= 0) errors.push(`Grid step too small: ${Math.min(...stepPcts).toFixed(3)}% does not cover 2 x ${(feeRate * 100).toFixed(3)}% fees. Use fewer grids or a wider range.`);
  else if (Math.min(...netPcts) < 0.15) warnings.push(`Thin grid: the smallest step earns only ${Math.min(...netPcts).toFixed(3)}% after fees - slippage can eat it`);
  const liqInside = direction === 'short' ? liqFull < upper : liqFull > lower;
  if (liqInside) warnings.push(`Liquidation risk: if price ${direction === 'short' ? 'rises to the upper' : 'falls to the lower'} bound, the full grid is liquidated around ${liqFull.toFixed(4)} - inside your range. Use leverage <= ${Math.max(1, Math.floor(maxSafeLeverage))}x or a narrower range.`);
  if (p.minNotional && qtyPerGrid * levels[0] < p.minNotional) errors.push(`Each grid order is ${(qtyPerGrid * levels[0]).toFixed(2)} USDT notional, below the ${p.minNotional} USDT exchange minimum. Add investment or use fewer grids.`);
  return {
    ok: errors.length === 0, errors, warnings,
    lower, upper, grids, mode, direction, leverage, investment, price, feeRate,
    levels, qtyPerGrid,
    step: mode === 'arithmetic' ? steps[0] : null,
    stepPct: { min: Math.min(...stepPcts), max: Math.max(...stepPcts) },
    profitPerGridPct: { min: Math.min(...netPcts), max: Math.max(...netPcts) }, // after fees, on notional
    profitPerGridRoiPct: { min: Math.min(...netPcts) * leverage, max: Math.max(...netPcts) * leverage }, // on margin
    density: grids / rangePct, // grids per 1% of price (Binance "grid density")
    densityLabel: grids / rangePct < 0.5 ? 'Low, fewer fills' : grids / rangePct < 2 ? 'Medium' : 'High, more fills',
    initialCells, initialNotional: initialCells * qtyPerGrid * price,
    avgEntryFull: avgEntry, liqPriceFull: liqFull, liqInsideRange: liqInside, maxSafeLeverage,
  };
}

// Fresh grid state for the engine / backtest from a valid plan.
export function initGridState(plan, opts = {}) {
  return {
    lower: plan.lower, upper: plan.upper, grids: plan.grids, mode: plan.mode, direction: plan.direction, leverage: plan.leverage,
    investment: plan.investment, qtyPerGrid: plan.qtyPerGrid, levels: [...plan.levels],
    cells: plan.levels.slice(0, -1).map(() => ({ filled: false, qty: 0, cost: 0, entry: 0, at: 0 })),
    trailing: Boolean(opts.trailing), trailLimit: Number(opts.trailLimit) || 0,
    stopLossPrice: Number(opts.stopLossPrice) || 0, takeProfitPrice: Number(opts.takeProfitPrice) || 0,
    startPrice: plan.price, started: false, matched: 0, gridProfit: 0, fees: 0, shifts: 0, startedAt: opts.now || Date.now(),
  };
}

// Cells to fill at start (initial position, bought / sold at market).
export const initialCells = (g, price) => g.cells.map((_, i) => i).filter((i) => !g.cells[i].filled && startsFilled(g.levels, i, price, g.direction));

// Which cells open and which close for a move from prevPrice to price (a monotonic move; replay a candle as
// open -> low -> high -> close or open -> high -> low -> close).
export function gridMoves(g, prevPrice, price) {
  const L = g.levels;
  const open = [];
  const close = [];
  g.cells.forEach((c, i) => {
    if (g.direction === 'short') {
      if (c.filled && price <= L[i]) close.push(i);
      else if (!c.filled && prevPrice < L[i + 1] && price >= L[i + 1]) open.push(i);
    } else if (c.filled && price >= L[i + 1]) close.push(i);
    else if (!c.filled && prevPrice > L[i] && price <= L[i]) open.push(i);
  });
  return { open, close };
}

// Price a cell's order is meant to fill at (its grid level).
export const openLevel = (g, i) => (g.direction === 'short' ? g.levels[i + 1] : g.levels[i]);
export const closeLevel = (g, i) => (g.direction === 'short' ? g.levels[i] : g.levels[i + 1]);

// Trailing: when price has left the range on the trend side, shift the grid one step at a time until price is back
// inside the edge cell; that cell is then opened at market (its close order sits at the new edge, as on Binance).
// Returns the index of the cell to open, or -1 when nothing should be opened. The dropped cells are always empty:
// when price is beyond the far edge every filled cell on that side has already closed.
export function trailShift(g, price) {
  if (!g.trailing) return -1;
  const long = g.direction !== 'short';
  let moved = 0;
  for (let k = 0; k < 10 * g.grids; k++) {
    const n = g.levels.length;
    if (long ? price < g.levels[n - 1] || g.cells[0].filled : price > g.levels[0] || g.cells[g.cells.length - 1].filled) break;
    const next = long ? nextUp(g.levels, g.mode) : nextDown(g.levels, g.mode);
    if (g.trailLimit && (long ? next > g.trailLimit : next < g.trailLimit)) break;
    const empty = { filled: false, qty: 0, cost: 0, entry: 0, at: 0 };
    g.levels = long ? [...g.levels.slice(1), next] : [next, ...g.levels.slice(0, -1)];
    g.cells = long ? [...g.cells.slice(1), empty] : [empty, ...g.cells.slice(0, -1)];
    moved++;
  }
  if (!moved) return -1;
  g.lower = g.levels[0];
  g.upper = g.levels[g.levels.length - 1];
  g.shifts += moved;
  const i = long ? g.cells.length - 1 : 0;
  // Open the edge cell only when price is inside it (a trailing limit may have stopped the shift early).
  return (long ? price < g.levels[i + 1] : price > g.levels[i]) && !g.cells[i].filled ? i : -1;
}

// Stop-loss / take-profit trigger prices (0 = off).
export function exitTrigger(g, price) {
  const short = g.direction === 'short';
  if (g.stopLossPrice > 0 && (short ? price >= g.stopLossPrice : price <= g.stopLossPrice)) return 'stop-loss';
  if (g.takeProfitPrice > 0 && (short ? price <= g.takeProfitPrice : price >= g.takeProfitPrice)) return 'take-profit';
  return null;
}

// Aggregate open position of the grid: { qty, cost, entry } (cost = notional at entry incl. fees).
export function gridPositionOf(g) {
  const lots = g.cells.filter((c) => c.filled);
  if (!lots.length) return null;
  const qty = lots.reduce((s, c) => s + c.qty, 0);
  const notional = lots.reduce((s, c) => s + c.qty * c.entry, 0);
  const cost = lots.reduce((s, c) => s + c.cost, 0);
  return { qty, cost, entry: notional / qty, side: g.direction, cells: lots.length };
}

// Profit of closing a filled cell at `px` with fee `fee` (positive = profit).
export const cellPnl = (g, c, px, fee) => (g.direction === 'short' ? c.qty * (c.entry - px) : c.qty * (px - c.entry)) - fee - (c.cost - c.qty * c.entry);

// ---- Backtest on candles ----
// Grid orders fill at their level (limit-order behaviour) with `feeRate` + `slippageBps`; the initial position,
// trailing buys and stop exits fill at market. The position is liquidated (losing its margin) if the candle
// crosses its isolated liquidation price. Funding is not included.
export function backtestFuturesGrid(candles, params) {
  const feeRate = params.feeRate ?? 0.0005;
  const slip = (params.slippageBps ?? 2) / 10000;
  const mmr = params.mmr ?? 0.01;
  const first = candles[0];
  const plan = planGrid({ ...params, price: params.price ?? first.open, feeRate });
  if (!plan.ok) return { ok: false, errors: plan.errors };
  const g = initGridState(plan, { ...params, now: first.time * 1000 });
  const trades = [];
  const equity = [];
  let realized = 0;
  let fees = 0;
  let stopped = null;
  const fillAt = (px, opening) => {
    const buy = g.direction === 'short' ? !opening : opening;
    return px * (1 + (buy ? slip : -slip));
  };
  const openCell = (i, px, time, why) => {
    const fill = fillAt(px, true);
    const fee = g.qtyPerGrid * fill * feeRate;
    fees += fee;
    g.cells[i] = { filled: true, qty: g.qtyPerGrid, entry: fill, cost: g.qtyPerGrid * fill + fee, at: time };
    trades.push({ time, side: g.direction === 'short' ? 'SELL' : 'BUY', price: fill, cell: i, reason: why });
  };
  const closeCell = (i, px, time, why) => {
    const c = g.cells[i];
    const fill = fillAt(px, false);
    const fee = c.qty * fill * feeRate;
    fees += fee;
    const pnl = cellPnl(g, c, fill, fee);
    realized += pnl;
    if (why === 'grid') { g.matched++; g.gridProfit += pnl; }
    g.cells[i] = { filled: false, qty: 0, cost: 0, entry: 0, at: 0 };
    trades.push({ time, side: g.direction === 'short' ? 'BUY' : 'SELL', price: fill, cell: i, pnl, reason: why });
  };
  const unrealized = (px) => g.cells.reduce((s, c) => s + (c.filled ? (g.direction === 'short' ? c.qty * (c.entry - px) : c.qty * (px - c.entry)) : 0), 0);
  const liqOf = () => {
    const pos = gridPositionOf(g);
    return pos ? liqPrice(pos.entry, g.leverage, g.direction, mmr) : null;
  };
  initialCells(g, first.open).forEach((i) => openCell(i, first.open, first.time, 'initial'));
  let prev = first.open;
  let peak = g.investment;
  let maxDd = 0;
  for (const c of candles) {
    const path = c.close >= c.open ? [c.open, c.low, c.high, c.close] : [c.open, c.high, c.low, c.close];
    for (const px of path) {
      if (stopped) break;
      // Liquidation (worst point of the move) before anything else.
      const lq = liqOf();
      if (lq && (g.direction === 'short' ? px >= lq : px <= lq)) {
        const pos = gridPositionOf(g);
        const loss = -(pos.qty * pos.entry) / g.leverage; // isolated margin of the open position is lost
        realized += loss;
        g.cells = g.cells.map(() => ({ filled: false, qty: 0, cost: 0, entry: 0, at: 0 }));
        trades.push({ time: c.time, side: 'LIQUIDATION', price: lq, pnl: loss, reason: 'liquidation' });
        stopped = { reason: 'liquidated', time: c.time, price: lq };
        break;
      }
      const ex = exitTrigger(g, px);
      if (ex) {
        const trig = ex === 'stop-loss' ? g.stopLossPrice : g.takeProfitPrice;
        g.cells.forEach((cell, i) => cell.filled && closeCell(i, trig, c.time, ex));
        stopped = { reason: ex, time: c.time, price: trig };
        break;
      }
      const { open, close } = gridMoves(g, prev, px);
      close.forEach((i) => closeCell(i, closeLevel(g, i), c.time, 'grid'));
      open.forEach((i) => openCell(i, openLevel(g, i), c.time, 'grid'));
      const ni = trailShift(g, px);
      if (ni >= 0) openCell(ni, px, c.time, 'trailing');
      prev = px;
    }
    const eq = g.investment + realized + unrealized(c.close);
    equity.push({ time: c.time, equity: eq });
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, peak > 0 ? ((peak - eq) / peak) * 100 : 0);
    if (stopped) break;
  }
  const lastPx = stopped ? stopped.price : candles.at(-1).close;
  const unreal = unrealized(lastPx);
  const total = realized + unreal;
  const days = Math.max(1 / 24, (candles.at(-1).time - first.time) / 86400);
  const hold = ((candles.at(-1).close - first.open) / first.open) * 100 * (g.direction === 'short' ? -1 : 1);
  return {
    ok: true, plan,
    summary: {
      investment: g.investment, gridProfit: g.gridProfit, realized, unrealized: unreal, totalPnl: total,
      roiPct: (total / g.investment) * 100, matchedTrades: g.matched, fills: trades.length, fees,
      maxDrawdownPct: maxDd, trailingShifts: g.shifts, finalRange: [g.lower, g.upper], days,
      matchedPerDay: g.matched / days, holdPct: hold, holdLeveragedPct: hold * g.leverage, stopped,
      openCells: g.cells.filter((x) => x.filled).length,
    },
    equity, trades: trades.slice(-500),
  };
}
