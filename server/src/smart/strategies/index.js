// The four independent Smart strategies, in evaluation order.
import * as trend from './trendFollowing.js';
import * as range from './rangeTrading.js';
import * as breakout from './breakout.js';
import * as pullback from './pullback.js';

export const SMART_STRATEGIES = [trend, range, breakout, pullback];
export const SMART_STRATEGY_META = Object.fromEntries(SMART_STRATEGIES.map((s) => [s.meta.id, s.meta]));
export const strategyName = (id) => SMART_STRATEGY_META[id]?.name || id;
