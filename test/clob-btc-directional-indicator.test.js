'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  COMPONENT_WEIGHTS,
  averageTrueRange,
  calculateEma,
  calculateRsi,
  evaluateDirectionalIndicator,
} = require('../clob-btc-directional-indicator');

const START = Math.floor(1_750_000_000_000 / 300_000) * 300_000;
const NOW = START + 20_000;
const SPOT = 100_060.3;

function candleHistory(now = NOW) {
  const lastClosedStart = Math.floor(now / 60_000) * 60_000 - 60_000;
  return Array.from({ length: 32 }, (_, index) => {
    const start = lastClosedStart - (31 - index) * 60_000;
    const close = 100_020 + index * 1.2 + Math.sin(index * 1.7) * 2;
    return {
      start,
      open: close - 0.4,
      high: close + 3,
      low: close - 3,
      close,
      closeAt: start + 60_000,
    };
  });
}

function feedFixture({ price = SPOT, status = 'CONNECTED', tickAge = 0 } = {}) {
  const history = [
    { at: START, price: SPOT - 0.3 },
    { at: START + 5_000, price: SPOT - 0.2 },
    { at: START + 10_000, price: SPOT - 0.1 },
    { at: START + 15_000, price: SPOT },
    { at: NOW, price },
  ];
  return {
    status,
    price,
    tickAt: NOW - tickAge,
    currentCandle: { start: START, open: SPOT, openSource: 'BINANCE_KLINE' },
    currentMinuteCandle: {
      start: Math.floor(NOW / 60_000) * 60_000,
      open: SPOT - 0.3,
      high: SPOT,
      low: SPOT - 0.3,
      close: price,
      volume: 2,
      updatedAt: NOW - tickAge,
    },
    priceHistory: history,
    tradeFlow: () => ({ imbalance: 0.9, tradeCount: 20 }),
  };
}

function evaluate(overrides = {}) {
  return evaluateDirectionalIndicator({
    market: { start: START, end: START + 300_000 },
    feed: feedFixture(),
    minuteCandles: candleHistory(),
    now: NOW,
    previousProbabilities: [{ at: NOW - 10_000, upProbability: 0.45 }],
    ...overrides,
  });
}

test('published indicator component weights add up to 100 points', () => {
  assert.equal(Object.values(COMPONENT_WEIGHTS).reduce((sum, weight) => sum + weight, 0), 100);
  assert.deepEqual(COMPONENT_WEIGHTS, {
    intrabarMomentum: 25,
    probabilityAcceleration: 25,
    volumePressure: 20,
    trendAlignment: 15,
    rsiMomentum: 10,
    breakoutConfirmation: 5,
  });
});

test('technical helper calculations return finite EMA, RSI, and ATR values', () => {
  const candles = candleHistory();
  const closes = candles.map(candle => candle.close);
  assert.ok(calculateEma(closes, 9) > 0);
  assert.ok(calculateRsi(closes, 14) >= 0);
  assert.ok(averageTrueRange(candles, 14) > 0);
});

test('a strong weighted UP setup produces a signal but labels probability as a model estimate', () => {
  const result = evaluate();
  assert.equal(result.status, 'SIGNAL');
  assert.equal(result.side, 'UP');
  assert.ok(result.confidence >= 70);
  assert.ok(result.sideProbability >= 0.4 && result.sideProbability <= 0.55);
  assert.equal(result.priceSource, 'BINANCE_BTCUSDT_SPOT_PROXY');
  assert.match(result.warning, /not a measured win probability/i);
  assert.ok(result.components.volumePressure.upSupport > 0.9);
});

test('opening delay, stale ticks, missing window open, and late windows block signals', () => {
  assert.equal(evaluate({ now: START + 10_000 }).status, 'OPEN_WAIT');
  assert.equal(evaluate({ feed: feedFixture({ tickAge: 4_000 }) }).status, 'WAITING_FOR_BTC');
  assert.equal(evaluate({
    market: { start: START, end: START + 300_000 },
    feed: { ...feedFixture(), currentCandle: { start: START - 300_000, open: SPOT } },
  }).status, 'WAITING_FOR_WINDOW_OPEN');
  assert.equal(evaluate({ now: START + 220_000 }).status, 'TIME_CUTOFF');
});

test('excessive first-15-second movement triggers the ATR opening guard', () => {
  const feed = feedFixture();
  feed.priceHistory = [
    { at: START, price: SPOT - 100 },
    { at: START + 5_000, price: SPOT + 100 },
    { at: START + 10_000, price: SPOT },
    { at: START + 15_000, price: SPOT },
    { at: NOW, price: SPOT },
  ];
  const result = evaluate({ feed });
  assert.equal(result.status, 'OPENING_VOLATILITY_WAIT');
  assert.ok(result.openingRangeUsd > result.openingRangeLimitUsd);
});

