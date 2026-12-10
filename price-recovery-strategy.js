'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const DIP_DETECTION_WINDOW_MS = null;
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
  dipDetectionRule: 'There is no separate 30-second dip cutoff. A rung may arm on any qualifying ask dip before the +210,000 ms (+3:30) entry cutoff.',
  entryCutoffRule: 'At or after window start + 210,000 ms (+3:30), no new entry is allowed and all pending 500 ms entry checks are cancelled. Filled paper positions remain open for official market resolution unless the second-dip exit rule triggers first.',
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
  exits: 'After the $0.40 first rung fills, a later same-side ask below $0.30 ends the window and triggers a fee-aware sale against fresh visible bids; any unsold remainder stays open for retries on later books and settles officially at market resolution.',
  secondDipExitRule: 'After the $0.40 first rung has filled, if that side’s ask is strictly below $0.30 on a later fresh quote, block all remaining entries for the window, cancel pending entry checks, and sell every open position on the locked side after the 500 ms fresh-book delay using available visible bids and the official market fee schedule. Retry any unsold shares only on later fresh books until the market closes; any remainder then settles at official resolution.',
  entryRule: 'Both UP and DOWN sides monitor independently; each dip level may arm whenever its ask is strictly below $0.40, $0.30, or $0.20 before the +3:30 entry cutoff. Each armed level has a 200-share first trigger at or above $0.50 and a 400-share add-on at or above $0.65. All eligible levels may trigger together; the first trigger locks the window to that side and blocks opposite-side entries. Up to six entries totaling 1,800 shares may fill per window. After the $0.40 first rung fills, a later same-side ask below $0.30 ends the window and starts a fee-aware exit of all open positions. Sweep visible asks up to $0.99, all-or-none, with fee-inclusive cash and visible depth covering the full size. No new entry may trigger at or after +3:30; pending 500 ms checks are cancelled at the cutoff. Filled positions otherwise remain open through official resolution.',
  executionRule: 'Paper taker fill-or-kill sweep across fresh visible ask depth after 500 ms, capped at $0.99 per share. Use exact micro-share accounting, charge the market fee schedule, and record a position only when its full 200-share first trigger or 400-share add-on is affordable and remaining visible depth covers it; otherwise zero shares fill with exact depth/cash diagnostics.',
  warning: 'Unproven paper-only strategy; it never submits live orders. First triggers request 200 shares, add-ons request 400 shares, the absolute maximum entry price is $0.99 per share, and the second-dip emergency exit can realize a loss before official resolution.',
});

module.exports = { STRATEGY, RUNGS, WINDOW_MS, DIP_DETECTION_WINDOW_MS, ENTRY_CUTOFF_MS };
