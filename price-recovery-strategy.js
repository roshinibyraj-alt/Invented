'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const ENTRY_CUTOFF_MS = 150 * 1000;

const RUNGS = Object.freeze([
  Object.freeze({ key: 'dip-040-recover-048', dipBelow: 0.40, triggerAtOrAbove: 0.48, shares: 200 }),
  Object.freeze({ key: 'dip-030-recover-040', dipBelow: 0.30, triggerAtOrAbove: 0.40, shares: 200 }),
  Object.freeze({ key: 'dip-020-recover-035', dipBelow: 0.20, triggerAtOrAbove: 0.35, shares: 200 }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-independent-price-recovery-ladder-v1',
  version: 1,
  name: 'BTC 5m · Independent UP/DOWN recovery ladder',
  mode: 'PAPER',
  timeframes: ['5m'],
  source: 'Polymarket BTC 5-minute UP/DOWN CLOB best asks',
  priceSource: 'Fresh executable best ask; WebSocket updates with REST book fallback',
  windowMs: WINDOW_MS,
  entryCutoffSeconds: ENTRY_CUTOFF_MS / 1000,
  entryCutoffMs: ENTRY_CUTOFF_MS,
  submissionLatencyMs: 500,
  sharesPerEntry: 200,
  fillPolicy: 'ALL_OR_NONE',
  rungs: RUNGS,
  maxEntriesPerSidePerWindow: RUNGS.length,
  maxEntriesPerWindow: RUNGS.length * 2,
  exits: 'Each paper position is held independently to official Polymarket market resolution.',
  entryRule: 'Track UP and DOWN independently. For each side, arm a rung only after its best ask is strictly below the rung dip level; buy 200 shares when that side’s ask recovers to at or above the rung trigger. Sweep visible asks across all valid prices with no price cap. Fill all 200 shares or none; fee-inclusive cash and visible depth must cover the full size. Each rung can fire once per side per 5-minute window. No new fills at or after 150 seconds.',
  executionRule: 'Paper taker fill-or-kill sweep across fresh visible ask depth after 500 ms. Sweep asks at any valid price, charge the market fee schedule, and record a position only when all 200 shares are affordable and visible; otherwise zero shares fill.',
  warning: 'Unproven paper-only strategy; it never submits live orders. There is no maximum entry-price cap beyond the market’s valid price range, so a qualifying recovery can buy at a high ask. Open positions settle only when the official market resolves.',
});

module.exports = { STRATEGY, RUNGS, WINDOW_MS, ENTRY_CUTOFF_MS };
