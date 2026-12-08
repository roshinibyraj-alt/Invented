'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { STRATEGY, RUNGS, WINDOW_MS } = require('../price-recovery-strategy');

test('strategy exposes three 200-share recovery levels with a first-triggered-side lock', () => {
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(WINDOW_MS, 300_000);
  assert.equal(STRATEGY.entryCutoffSeconds, undefined);
  assert.equal(STRATEGY.entryCutoffMs, undefined);
  assert.deepEqual(RUNGS.map(({ dipBelow, triggerAtOrAbove, shares }) => ({
    dipBelow, triggerAtOrAbove, shares,
  })), [
    { dipBelow: 0.40, triggerAtOrAbove: 0.48, shares: 200 },
    { dipBelow: 0.30, triggerAtOrAbove: 0.40, shares: 200 },
    { dipBelow: 0.20, triggerAtOrAbove: 0.35, shares: 200 },
  ]);
  assert.equal(STRATEGY.maxEntriesPerSidePerWindow, 3);
  assert.equal(STRATEGY.maxEntriesPerWindow, 3);
  assert.equal(STRATEGY.oneSidePerWindow, true);
  assert.match(STRATEGY.sideLockRule, /first UP or DOWN recovery trigger locks that side/i);
  assert.match(STRATEGY.entryRule, /first recovery trigger/i);
  assert.match(STRATEGY.entryRule, /blocks opposite-side entries/i);
  assert.match(STRATEGY.entryRule, /up to three rungs may fill per window/i);
  assert.match(STRATEGY.candleGate, /UP.*green.*DOWN.*red/i);
  assert.match(STRATEGY.candleGate, /doji/i);
  assert.match(STRATEGY.entryRule, /Pending 500 ms book checks reserve a slot/i);
  assert.equal(STRATEGY.maxEntryPrice, 0.99);
  assert.equal(STRATEGY.fillPolicy, 'ALL_OR_NONE');
  assert.match(STRATEGY.executionRule, /fill-or-kill/i);
  assert.match(STRATEGY.executionRule, /all 200 shares/i);
  assert.match(STRATEGY.executionRule, /capped at \$0\.99 per share/i);
  assert.match(STRATEGY.entryRule, /strictly below/);
  assert.match(STRATEGY.entryRule, /at or above/);
  assert.match(STRATEGY.entryRule, /up to and including \$0\.99/i);
  assert.match(STRATEGY.entryRule, /until the 5-minute market window ends/);
  assert.match(STRATEGY.warning, /maximum entry price is \$0\.99/i);
});
