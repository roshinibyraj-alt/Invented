'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { STRATEGY, RUNGS, WINDOW_MS, DIP_DETECTION_WINDOW_MS, ENTRY_CUTOFF_MS } = require('../price-recovery-strategy');

test('strategy exposes 200-share first triggers, 400-share add-ons, and a first-triggered-side lock', () => {
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(WINDOW_MS, 300_000);
  assert.equal(STRATEGY.entryCutoffSeconds, 210);
  assert.equal(STRATEGY.entryCutoffMs, ENTRY_CUTOFF_MS);
  assert.equal(ENTRY_CUTOFF_MS, 210_000);
  assert.equal(DIP_DETECTION_WINDOW_MS, null);
  assert.equal(STRATEGY.dipDetectionWindowMs, null);
  assert.match(STRATEGY.dipDetectionRule, /no separate 30-second dip cutoff/i);
  assert.deepEqual(RUNGS.map(({ dipBelow, triggerAtOrAbove, shares }) => ({
    dipBelow, triggerAtOrAbove, shares,
  })), [
    { dipBelow: 0.40, triggerAtOrAbove: 0.50, shares: 200 },
    { dipBelow: 0.30, triggerAtOrAbove: 0.50, shares: 200 },
    { dipBelow: 0.20, triggerAtOrAbove: 0.50, shares: 200 },
    { dipBelow: 0.40, triggerAtOrAbove: 0.65, shares: 400 },
    { dipBelow: 0.30, triggerAtOrAbove: 0.65, shares: 400 },
    { dipBelow: 0.20, triggerAtOrAbove: 0.65, shares: 400 },
  ]);
  assert.deepEqual(RUNGS.map(({ stage }) => stage), [
    'FIRST', 'FIRST', 'FIRST', 'ADD_ON', 'ADD_ON', 'ADD_ON',
  ]);
  assert.equal(STRATEGY.id, 'invented-btc5m-independent-price-recovery-ladder-v5');
  assert.equal(STRATEGY.version, 5);
  assert.equal(STRATEGY.firstTriggerShares, 200);
  assert.equal(STRATEGY.addOnSharesPerRung, 400);
  assert.equal(STRATEGY.maxSharesPerWindow, 1800);
  assert.equal(STRATEGY.maxEntriesPerSidePerWindow, 6);
  assert.equal(STRATEGY.maxEntriesPerWindow, 6);
  assert.equal(STRATEGY.oneSidePerWindow, true);
  assert.match(STRATEGY.sideLockRule, /first UP or DOWN recovery trigger locks that side/i);
  assert.match(STRATEGY.secondDipExitRule, /after the \$0\.40 first rung has filled/i);
  assert.match(STRATEGY.secondDipExitRule, /strictly below \$0\.30/i);
  assert.match(STRATEGY.secondDipExitRule, /cancel pending entry checks/i);
  assert.match(STRATEGY.secondDipExitRule, /official market fee schedule/i);
  assert.match(STRATEGY.secondDipExitRule, /retry any unsold shares/i);
  assert.match(STRATEGY.entryRule, /first trigger locks the window/i);
  assert.match(STRATEGY.entryRule, /blocks opposite-side entries/i);
  assert.match(STRATEGY.entryRule, /may arm whenever.*before the \+3:30 entry cutoff/i);
  assert.doesNotMatch(STRATEGY.entryRule, /first 30 seconds|30-second cutoff/i);
  assert.match(STRATEGY.entryRule, /no new entry may trigger at or after \+3:30/i);
  assert.match(STRATEGY.entryRule, /pending 500 ms checks are cancelled/i);
  assert.match(STRATEGY.entryRule, /up to six entries totaling 1,800 shares/i);
  assert.match(STRATEGY.entryRule, /add-on at or above \$0\.65/i);
  assert.equal(STRATEGY.candleGate, undefined);
  assert.doesNotMatch(STRATEGY.entryRule, /candle|Binance/i);
  assert.equal(STRATEGY.maxEntryPrice, 0.99);
  assert.equal(STRATEGY.fillPolicy, 'ALL_OR_NONE');
  assert.match(STRATEGY.executionRule, /fill-or-kill/i);
  assert.match(STRATEGY.executionRule, /full 200-share first trigger or 400-share add-on/i);
  assert.match(STRATEGY.executionRule, /capped at \$0\.99 per share/i);
  assert.match(STRATEGY.entryRule, /strictly below/);
  assert.match(STRATEGY.entryRule, /at or above/);
  assert.match(STRATEGY.entryRule, /no new entry may trigger at or after \+3:30/i);
  assert.match(STRATEGY.entryCutoffRule, /pending 500 ms entry checks are cancelled/i);
  assert.match(STRATEGY.entryCutoffRule, /filled paper positions remain open/i);
  assert.match(STRATEGY.warning, /maximum entry price is \$0\.99/i);
});
