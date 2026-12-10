'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { STRATEGY, RUNGS, WINDOW_MS } = require('../price-recovery-strategy');

test('strategy exposes 200-share first triggers, 400-share add-ons, and a first-triggered-side lock', () => {
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(WINDOW_MS, 300_000);
  assert.equal(STRATEGY.entryCutoffSeconds, undefined);
  assert.equal(STRATEGY.entryCutoffMs, undefined);
  assert.equal(STRATEGY.dipDetectionWindowMs, 30_000);
  assert.match(STRATEGY.dipDetectionRule, /strictly before window start \+ 30,000 ms/);
  assert.deepEqual(RUNGS.map(({ dipBelow, triggerAtOrAbove, shares }) => ({
    dipBelow, triggerAtOrAbove, shares,
  })), [
    { dipBelow: 0.40, triggerAtOrAbove: 0.55, shares: 200 },
    { dipBelow: 0.30, triggerAtOrAbove: 0.55, shares: 200 },
    { dipBelow: 0.20, triggerAtOrAbove: 0.55, shares: 200 },
    { dipBelow: 0.40, triggerAtOrAbove: 0.70, shares: 400 },
    { dipBelow: 0.30, triggerAtOrAbove: 0.70, shares: 400 },
    { dipBelow: 0.20, triggerAtOrAbove: 0.70, shares: 400 },
  ]);
  assert.deepEqual(RUNGS.map(({ stage }) => stage), [
    'FIRST', 'FIRST', 'FIRST', 'ADD_ON', 'ADD_ON', 'ADD_ON',
  ]);
  assert.equal(STRATEGY.id, 'invented-btc5m-independent-price-recovery-ladder-v4');
  assert.equal(STRATEGY.version, 4);
  assert.equal(STRATEGY.firstTriggerShares, 200);
  assert.equal(STRATEGY.addOnSharesPerRung, 400);
  assert.equal(STRATEGY.maxSharesPerWindow, 1800);
  assert.equal(STRATEGY.maxEntriesPerSidePerWindow, 6);
  assert.equal(STRATEGY.maxEntriesPerWindow, 6);
  assert.equal(STRATEGY.oneSidePerWindow, true);
  assert.match(STRATEGY.sideLockRule, /first UP or DOWN recovery trigger locks that side/i);
  assert.match(STRATEGY.entryRule, /first trigger locks the window/i);
  assert.match(STRATEGY.entryRule, /blocks opposite-side entries/i);
  assert.match(STRATEGY.entryRule, /up to six entries totaling 1,800 shares/i);
  assert.match(STRATEGY.entryRule, /add-on at or above \$0\.70/i);
  assert.equal(STRATEGY.candleGate, undefined);
  assert.doesNotMatch(STRATEGY.entryRule, /candle|Binance/i);
  assert.match(STRATEGY.entryRule, /Pending 500 ms book checks reserve slots/i);
  assert.equal(STRATEGY.maxEntryPrice, 0.99);
  assert.equal(STRATEGY.fillPolicy, 'ALL_OR_NONE');
  assert.match(STRATEGY.executionRule, /fill-or-kill/i);
  assert.match(STRATEGY.executionRule, /full 200-share first trigger or 400-share add-on/i);
  assert.match(STRATEGY.executionRule, /capped at \$0\.99 per share/i);
  assert.match(STRATEGY.entryRule, /strictly below/);
  assert.match(STRATEGY.entryRule, /at or above/);
  assert.match(STRATEGY.entryRule, /up to and including \$0\.99/i);
  assert.match(STRATEGY.entryRule, /until the 5-minute market window ends/);
  assert.match(STRATEGY.warning, /maximum entry price is \$0\.99/i);
});
