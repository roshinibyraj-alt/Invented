'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const DIP_DETECTION_WINDOW_MS = 30_000;
const ENTRY_CUTOFF_MS = 210_000;

const RUNGS = Object.freeze([
  Object.freeze({ key: 'dip-040-first-050', dipBelow: 0.40, triggerAtOrAbove: 0.50, shares: 200, stage: 'FIRST' }),
  Object.freeze({ key: 'dip-030-first-050', dipBelow: 0.30, triggerAtOrAbove: 0.50, shares: 200, stage: 'FIRST' }),
  Object.freeze({ key: 'dip-020-first-050', dipBelow: 0.20, triggerAtOrAbove: 0.50, shares: 200, stage: 'FIRST' }),
  Object.freeze({ key: 'dip-040-add-065-400', dipBelow: 0.40, triggerAtOrAbove: 0.65, shares: 400, stage: 'ADD_ON' }),
  Object.freeze({ key: 'dip-030-add-065-400', dipBelow: 0.30, triggerAtOrAbove: 0.65, shares: 400, stage: 'ADD_ON' }),
  Object.freeze({ key: 'dip-020-add-065-400', dipBelow: 0.20, triggerAtOrAbove: 0.65, shares: 400, stage: 'ADD_ON' }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-independent-price-recovery-ladder-v5',
  version: 5,
  name: 'BTC 5m · Unfiltered two-step first-triggered-side recovery ladder',
  mode: 'PAPER',
  timeframes: ['5m'],
  source: 'Polymarket UP/DOWN CLOB best asks',
  priceSource: 'Fresh Polymarket executable best asks; no BTC candle filter',
  windowMs: WINDOW_MS,
  dipDetectionWindowMs: DIP_DETECTION_WINDOW_MS,
  entryCutoffMs: ENTRY_CUTOFF_MS,
  entryCutoffSeconds: ENTRY_CUTOFF_MS / 1000,
  dipDetectionRule: 'A rung arms only if its qualifying ask dip event time is strictly before window start + 30,000 ms. At or after +30,000 ms an unarmed rung cannot arm. An armed rung may trigger only before the +210,000 ms entry cutoff.',
  entryCutoffRule: 'At or after window start + 210,000 ms (+3:30), no new entry is allowed and all pending 500 ms entry checks are cancelled. Filled paper positions remain open for official market resolution.',
  submissionLatencyMs: 500,
  maxEntryPrice: 0.99,
  firstTriggerShares: 200,
  addOnSharesPerRung: 400,
  maxSharesPerWindow: RUNGS.reduce((sum, rung) => sum + rung.shares, 0),
  fillPolicy: 'ALL_OR_NONE',
  rungs: RUNGS,
  maxEntriesPerSidePerWindow: RUNGS.length,
  maxEntriesPerWindow: RUNGS.length,
  oneSidePerWindow: true,
  sideLockRule: 'The first UP or DOWN recovery trigger locks that side for the rest of the 5-minute window; opposite-side entries are blocked.',
  exits: 'Each paper position is held independently to official Polymarket market resolution.',
  entryRule: 'Both UP and DOWN sides monitor independently; each dip level arms only if its ask is strictly below $0.40, $0.30, or $0.20 at an event time strictly before window start + 30 seconds. Each armed level has a 200-share first trigger at or above $0.50 and a 400-share add-on at or above $0.65. All eligible levels may trigger together; the first trigger locks the window to that side and blocks opposite-side entries. Up to six entries totaling 1,800 shares may fill per window. Sweep visible asks up to $0.99, all-or-none, with fee-inclusive cash and visible depth covering the full size. No new entry may trigger at or after +3:30; pending 500 ms checks are cancelled at the cutoff. Filled positions remain open through official resolution.',
  executionRule: 'Paper taker fill-or-kill sweep across fresh visible ask depth after 500 ms, capped at $0.99 per share. Use exact micro-share accounting, charge the market fee schedule, and record a position only when its full 200-share first trigger or 400-share add-on is affordable and remaining visible depth covers it; otherwise zero shares fill with exact depth/cash diagnostics.',
  warning: 'Unproven paper-only strategy; it never submits live orders. First triggers request 200 shares, add-ons request 400 shares, the absolute maximum entry price is $0.99 per share, and open positions settle only when the official market resolves.',
});

module.exports = { STRATEGY, RUNGS, WINDOW_MS, DIP_DETECTION_WINDOW_MS, ENTRY_CUTOFF_MS };
