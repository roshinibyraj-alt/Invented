'use strict';

const WINDOW_MS = 5 * 60 * 1000;

const RUNGS = Object.freeze([
  Object.freeze({ key: 'dip-040-first-055', dipBelow: 0.40, triggerAtOrAbove: 0.55, shares: 200, stage: 'FIRST' }),
  Object.freeze({ key: 'dip-030-first-055', dipBelow: 0.30, triggerAtOrAbove: 0.55, shares: 200, stage: 'FIRST' }),
  Object.freeze({ key: 'dip-020-first-055', dipBelow: 0.20, triggerAtOrAbove: 0.55, shares: 200, stage: 'FIRST' }),
  Object.freeze({ key: 'dip-040-add-070', dipBelow: 0.40, triggerAtOrAbove: 0.70, shares: 200, stage: 'ADD_ON' }),
  Object.freeze({ key: 'dip-030-add-070', dipBelow: 0.30, triggerAtOrAbove: 0.70, shares: 200, stage: 'ADD_ON' }),
  Object.freeze({ key: 'dip-020-add-070', dipBelow: 0.20, triggerAtOrAbove: 0.70, shares: 200, stage: 'ADD_ON' }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-independent-price-recovery-ladder-v2',
  version: 2,
  name: 'BTC 5m · Two-step first-triggered-side recovery ladder',
  mode: 'PAPER',
  timeframes: ['5m'],
  source: 'Binance BTCUSDT 5-minute spot candle direction plus Polymarket UP/DOWN CLOB best asks',
  priceSource: 'Binance closed 5-minute kline for the direction gate; fresh Polymarket executable best ask for rung triggers',
  windowMs: WINDOW_MS,
  submissionLatencyMs: 500,
  maxEntryPrice: 0.99,
  sharesPerEntry: 200,
  fillPolicy: 'ALL_OR_NONE',
  rungs: RUNGS,
  maxEntriesPerSidePerWindow: RUNGS.length,
  maxEntriesPerWindow: RUNGS.length,
  oneSidePerWindow: true,
  candleGate: 'Only UP may arm after a green previous closed BTC 5-minute candle; only DOWN after red. For a doji, invert the immediately preceding candle color; two consecutive dojis block both sides.',
  sideLockRule: 'The first UP or DOWN recovery trigger locks that side for the rest of the 5-minute window; opposite-side entries are blocked.',
  exits: 'Each paper position is held independently to official Polymarket market resolution.',
  entryRule: 'First gate eligible sides from the exact previous closed Binance BTCUSDT 5-minute candle: green allows UP only, red allows DOWN only; a doji inverts the immediately preceding candle direction, and two dojis allow neither side. The gate is fixed for that Polymarket window. On the allowed side, each dip level arms only after its ask is strictly below $0.40, $0.30, or $0.20. Each armed level has two separate 200-share triggers: the first at or above $0.55 and an add-on at or above $0.70. All eligible levels may trigger together; the first trigger locks the window to that side and blocks opposite-side entries. Up to six 200-share entries may fill per window. Sweep visible asks at prices up to and including $0.99. Fill each 200 shares or none; fee-inclusive cash and remaining visible depth must cover the full size. Pending 500 ms book checks reserve slots. Entries remain eligible until the 5-minute market window ends.',
  executionRule: 'Paper taker fill-or-kill sweep across fresh visible ask depth after 500 ms, capped at $0.99 per share. Use exact micro-share accounting, charge the market fee schedule, and record a position only when all 200 shares are affordable and remaining visible depth covers them; otherwise zero shares fill with exact depth/cash diagnostics.',
  warning: 'Unproven paper-only strategy; it never submits live orders. Each trigger requests exactly 200 shares, the absolute maximum entry price is $0.99 per share, and open positions settle only when the official market resolves.',
});

module.exports = { STRATEGY, RUNGS, WINDOW_MS };
