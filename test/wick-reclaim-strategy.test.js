'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate } = require('../wick-reclaim-strategy');

const WINDOW = 1_800_000_000_000;
const prior = (start, open, high, low, close) => ({ start, open, high, low, close });
const baseCandles = () => [
  prior(WINDOW - 900_000, 900, 950, 850, 900),
  prior(WINDOW - 600_000, 900, 1010, 900, 1000),
  prior(WINDOW - 300_000, 1000, 1130, 1000, 1120),
];
function spot(overrides = {}) {
  return {
    status: 'CONNECTED', historyStatus: 'READY',
    tickAt: WINDOW + 60_000, price: 1175,
     currentCandle: { start: WINDOW, open: 1200, high: 1220, low: 1080, close: 1175 },
    candles: baseCandles(),
    ...overrides,
  };
}

test('measured bottom wick can signal UP before the live candle closes green', () => {
  const signal = evaluate({ spot: spot(), windowStart: WINDOW, now: WINDOW + 60_000 });
  assert.equal(signal.ready, true);
  assert.equal(signal.side, 'UP');
  assert.equal(signal.currentCandle.color, 'RED');
  assert.equal(signal.bias, 'UP');
  assert.equal(signal.setup.wick, 95);
});

test('optional threshold profile changes only the wick minimum while the default stays fixed', () => {
  const input = {
    spot: spot({
      price: 1175,
      currentCandle: { start: WINDOW, open: 1200, high: 1220, low: 1150, close: 1175 },
    }),
    windowStart: WINDOW,
    now: WINDOW + 60_000,
  };
  const baseline = evaluate(input);
  const looser = evaluate({
    ...input,
    thresholds: { alignedWickR: 0.20, countertrendWickR: 0.25 },
  });

  assert.equal(baseline.ready, false);
  assert.equal(baseline.candidateChecks.UP.wickPass, false);
  assert.equal(looser.ready, true);
  assert.equal(looser.side, 'UP');
  assert.equal(looser.candidateChecks.UP.wickPass, true);
  assert.equal(looser.candidateChecks.UP.score, baseline.candidateChecks.UP.score);
  assert.equal(looser.setup.minReclaim, baseline.candidateChecks.UP.minReclaim);
});

test('measures upper and lower wicks from the candle body edges, not the open', () => {
  const current = {
    start: WINDOW, open: 1200, high: 1300, low: 1190, close: 1270,
  };
  const signal = evaluate({
    spot: spot({ price: 1270, currentCandle: current }),
    windowStart: WINDOW, now: WINDOW + 60_000,
  });
  assert.equal(signal.up.wick, 10);
  assert.equal(signal.down.wick, 30);
});

test('a candle-body move with no wick cannot create a reversal signal', () => {
  const current = {
    start: WINDOW, open: 1200, high: 1200, low: 1100, close: 1100,
  };
  const signal = evaluate({
    spot: spot({ price: 1100, currentCandle: current }),
    windowStart: WINDOW, now: WINDOW + 60_000,
  });
  assert.equal(signal.up.wick, 0);
  assert.equal(signal.down.wick, 0);
  assert.equal(signal.ready, false);
});

test('countertrend wick requires a sweep and stronger reclaim', () => {
  const candles = [
    prior(WINDOW - 900_000, 1100, 1150, 1050, 1100),
    prior(WINDOW - 600_000, 1100, 1110, 1000, 1030),
    prior(WINDOW - 300_000, 1030, 1050, 950, 980),
  ];
  const swept = spot({
    candles, price: 970,
    currentCandle: { start: WINDOW, open: 980, high: 1000, low: 900, close: 970 },
  });
  assert.equal(evaluate({ spot: swept, windowStart: WINDOW, now: WINDOW + 60_000 }).side, 'UP');

  const noSweep = spot({
    candles, price: 970,
    currentCandle: { start: WINDOW, open: 980, high: 1000, low: 960, close: 970 },
  });
  const result = evaluate({ spot: noSweep, windowStart: WINDOW, now: WINDOW + 60_000 });
  assert.equal(result.ready, false);
});

test('stale, misaligned or incomplete spot data never creates a signal', () => {
  const now = WINDOW + 60_000;
  assert.equal(evaluate({ spot: spot({ tickAt: now - 6000 }), windowStart: WINDOW, now }).ready, false);
  assert.equal(evaluate({
    spot: spot({ currentCandle: { ...spot().currentCandle, start: WINDOW - 300_000 } }),
    windowStart: WINDOW, now,
  }).ready, false);
  assert.equal(evaluate({ spot: spot({ candles: baseCandles().slice(1) }), windowStart: WINDOW, now }).ready, false);
});
