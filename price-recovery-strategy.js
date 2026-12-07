'use strict';

const WINDOW_MS = 5 * 60 * 1000;

const RUNGS = Object.freeze([
  Object.freeze({ key: 'dip-040-recover-048', dipBelow: 0.40, triggerAtOrAbove: 0.48, shares: 200 }),
  Object.freeze({ key: 'dip-030-recover-040', dipBelow: 0.30, triggerAtOrAbove: 0.40, shares: 200 }),
  Object.freeze({ key: 'dip-020-recover-035', dipBelow: 0.20, triggerAtOrAbove: 0.35, shares: 200 }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-independent-price-recovery-ladder-v1',
  version: 1,
  name: 'BTC 5m · First-triggered-side recovery ladder',
  mode: 'PAPER',
  timeframes: ['5m'],
  source: 'Polymarket BTC 5-minute UP/DOWN CLOB best asks',
  priceSource: 'Fresh executable best ask; WebSocket updates with REST book fallback',
  windowMs: WINDOW_MS,
  submissionLatencyMs: 500,
  maxEntryPrice: 0.99,
  sharesPerEntry: 200,
  fillPolicy: 'ALL_OR_NONE',
  rungs: RUNGS,
  maxEntriesPerSidePerWindow: RUNGS.length,
  maxEntriesPerWindow: 3,
  oneSidePerWindow: true,
  sideLockRule: 'The first UP or DOWN recovery trigger locks that side for the rest of the 5-minute window; opposite-side entries are blocked.',
  exits: 'Each paper position is held independently to official Polymarket market resolution.',
  entryRule: 'Track UP and DOWN until the first recovery trigger; that side locks the window and all opposite-side entries are blocked through market close. Arm a rung only after its side ask is strictly below the rung dip level; buy 200 shares when that ask recovers to at or above the rung trigger. The locked side may fill up to three rungs per 5-minute window. If both sides are observed at the same quote timestamp, UP is the deterministic tie-break. Sweep visible asks at prices up to and including $0.99. Fill all 200 shares or none; fee-inclusive cash and visible depth must cover the full size. Pending 500 ms book checks reserve a slot to enforce the cap. Entries remain eligible until the 5-minute market window ends.',
  executionRule: 'Paper taker fill-or-kill sweep across fresh visible ask depth after 500 ms, capped at $0.99 per share. Use exact micro-share accounting, charge the market fee schedule, and record a position only when all 200 shares are affordable and visible; otherwise zero shares fill with exact depth/cash diagnostics.',
  warning: 'Unproven paper-only strategy; it never submits live orders. The absolute maximum entry price is $0.99 per share. Open positions settle only when the official market resolves.',
});

module.exports = { STRATEGY, RUNGS, WINDOW_MS };
