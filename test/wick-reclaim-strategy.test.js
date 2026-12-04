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
    currentCandle: { start: WINDOW, open: 1200, high: 1220, low: 1160, close: 1175 },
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
  assert.ok(signal.setup.wick > 0);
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
