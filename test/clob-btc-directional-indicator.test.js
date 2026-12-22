'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  COMPONENT_WEIGHTS,
  averageAbsoluteMovement,
  averageTrueRange,
  calculateEma,
  calculateRsi,
  evaluateDirectionalIndicator,
  medianOfThree,
  pointAtOrBefore,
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

function feedFixture({ now = NOW, price = SPOT, status = 'CONNECTED', tickAge = 0 } = {}) {
  const history = Array.from({ length: 16 }, (_, index) => ({
    at: now - (15 - index) * 1000,
    price: SPOT + (price - SPOT) * Math.max(0, index - 10) / 5,
  }));
  return {
    status,
    price,
    tickAt: now - tickAge,
    currentCandle: { start: START, open: SPOT - 2, openSource: 'BINANCE_KLINE' },
    currentMinuteCandle: {
      start: Math.floor(now / 60_000) * 60_000,
      open: SPOT - 0.3,
      high: SPOT,
      low: SPOT - 0.3,
      close: price,
      volume: 2,
      updatedAt: now - tickAge,
    },
    priceHistory: history,
    tradeFlow: () => ({ imbalance: 0.9, tradeCount: 20 }),
  };
}

function evaluate(overrides = {}) {
  const now = overrides.now ?? NOW;
  return evaluateDirectionalIndicator({
    market: overrides.market || { start: START, end: START + 300_000 },
    feed: overrides.feed || feedFixture({ now }),
    minuteCandles: overrides.minuteCandles || candleHistory(now),
    now,
    previousProbabilities: overrides.previousProbabilities || [{ at: now - 10_000, upProbability: 0.45 }],
    openingReference: Object.hasOwn(overrides, 'openingReference')
      ? overrides.openingReference
      : {
        start: START,
        price: SPOT - 2,
        source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
      },
    ...overrides,
  });
}

test('median-of-three returns the same middle value without sorting or allocating', () => {
  const samples = [
    [-4, 2, 9],
    [9, -4, 2],
    [2, 9, -4],
    [3.5, 3.5, -1],
    [-0.25, 0.75, 0.1],
  ];
  for (const values of samples) {
    const expected = [...values].sort((a, b) => a - b)[1];
    assert.equal(medianOfThree(...values), expected);
  }
});

test('binary history lookup matches the previous backward scan, including equal timestamps', () => {
  const points = Array.from({ length: 2_000 }, (_, index) => ({
    at: Math.floor(index / 2) * 10,
    price: 100_000 + index,
  }));
  for (let targetAt = -20; targetAt <= 10_020; targetAt += 17) {
    for (const maxAgeMs of [0, 15, 2_500]) {
      let expected = null;
      for (let index = points.length - 1; index >= 0; index -= 1) {
        const point = points[index];
        if (Number(point.at) <= targetAt) {
          expected = targetAt - Number(point.at) <= maxAgeMs ? point : null;
          break;
        }
      }
      assert.equal(pointAtOrBefore(points, targetAt, maxAgeMs), expected);
    }
  }
});

test('adaptive beat buffer is the mean absolute movement across trailing one-second samples', () => {
  const now = START + 40_000;
  const history = Array.from({ length: 16 }, (_, index) => ({
    at: now - (15 - index) * 1000,
    price: 100_000 + index * 2,
  }));
  assert.equal(averageAbsoluteMovement(history, now, 100_030), 2);
  assert.equal(averageAbsoluteMovement(history.slice(5), now, 100_030), null);
});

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

test('a strong positive five-second move produces an UP signal only above the 65% floor', () => {
  const now = START + 60_000;
  const feed = feedFixture({ now, price: SPOT + 80 });
  const result = evaluate({ now, feed });
  assert.equal(result.status, 'SIGNAL');
  assert.equal(result.side, 'UP');
  assert.ok(result.conservativeSideProbability >= 0.65);
  assert.ok(result.confidence >= 0);
  assert.equal(result.priceSource, 'BINANCE_BTCUSDT_SPOT_PROXY');
  assert.equal(result.openingReferenceSource, 'POLYMARKET_CHAINLINK_OPEN_REFERENCE');
  assert.match(result.warning, /not empirically calibrated/i);
  assert.ok(result.momentumDriftUsd > 0);
  assert.ok(result.components.volumePressure.upSupport > 0.9);
});

test('waits for the exact Polymarket beat reference instead of falling back to Binance open', () => {
  const result = evaluate({ openingReference: null });
  assert.equal(result.status, 'WAITING_FOR_REFERENCE');
  assert.equal(result.side, undefined);
  assert.match(result.reason, /official price-to-beat/i);
});

test('blocks a technical-score side when beat-adjusted probability favors the opposite side', () => {
  const now = START + 30_000;
  const feed = feedFixture({ now, price: SPOT - 20 });
  feed.currentCandle.open = SPOT;
  feed.priceHistory = Array.from({ length: 16 }, (_, index) => ({
    at: now - (15 - index) * 1000,
    price: SPOT - 21.5 + index * 0.1,
  }));
  const result = evaluate({
    now,
    feed,
    previousProbabilities: [{ at: now - 10_000, upProbability: 0.48 }],
  });
  assert.equal(result.candidateSide, 'UP');
  assert.ok(result.sideProbability < 0.5);
  assert.equal(result.status, 'NO_SIGNAL');
  assert.equal(result.side, null);
});

test('flat beat-adjusted price blocks an unconfirmed technical-score direction', () => {
  const now = START + 60_000;
  const flatPrice = 100_000;
  const feed = feedFixture({ now, price: flatPrice });
  feed.currentCandle.open = flatPrice;
  feed.currentMinuteCandle = {
    start: Math.floor(now / 60_000) * 60_000,
    open: flatPrice,
    high: flatPrice,
    low: flatPrice,
    close: flatPrice,
    volume: 0,
    updatedAt: now,
  };
  feed.priceHistory = Array.from({ length: 16 }, (_, index) => ({
    at: now - (15 - index) * 1000,
    price: flatPrice,
  }));
  feed.tradeFlow = () => ({ imbalance: 0, tradeCount: 0 });
  const flatCandles = candleHistory(now).map(candle => ({
    ...candle,
    open: flatPrice,
    high: flatPrice + 1,
    low: flatPrice - 1,
    close: flatPrice,
  }));
  const result = evaluate({
    now,
    feed,
    minuteCandles: flatCandles,
    previousProbabilities: [{ at: now - 10_000, upProbability: 0.5 }],
  });
  assert.equal(result.status, 'NO_SIGNAL');
  assert.ok(result.confidence < 70);
  assert.equal(result.side, null);
  assert.equal(result.sideProbability, 0.5);
});

test('fresh data can produce signals early and late in a market window', () => {
  const early = START + 1_000;
  const late = START + 270_000;
  assert.notEqual(evaluate({ now: early }).status, 'OPEN_WAIT');
  assert.notEqual(evaluate({ now: late }).status, 'TIME_CUTOFF');
});

test('stale ticks and a missing matching window open block signals', () => {
  assert.equal(evaluate({ feed: feedFixture({ tickAge: 4_000 }) }).status, 'WAITING_FOR_BTC');
  assert.equal(evaluate({
    market: { start: START, end: START + 300_000 },
    feed: { ...feedFixture(), currentCandle: { start: START - 300_000, open: SPOT } },
  }).status, 'WAITING_FOR_WINDOW_OPEN');
});

test('the approximate signal is not blocked by a fixed opening-range ATR gate', () => {
  const feed = feedFixture();
  feed.priceHistory = [
    { at: START, price: SPOT - 100 },
    { at: START + 5_000, price: SPOT + 100 },
    { at: START + 10_000, price: SPOT },
    { at: START + 15_000, price: SPOT },
    { at: NOW, price: SPOT },
  ];
  const result = evaluate({ feed });
  assert.notEqual(result.status, 'OPENING_VOLATILITY_WAIT');
});

test('a momentum-based conservative probability above 65% qualifies', () => {
  const now = START + 60_000;
  const feed = feedFixture({ now, price: SPOT + 10 });
  const result = evaluate({
    now,
    feed,
    minuteCandles: candleHistory(now),
    previousProbabilities: [{ at: now - 10_000, upProbability: 0.5 }],
  });
  assert.ok(result.conservativeSideProbability >= 0.65,
    `expected >=65%, received ${result.conservativeSideProbability}`);
  assert.equal(result.status, 'SIGNAL');
});

test('uses five-second velocity and a dynamic plus-buffer beat for UP projections', () => {
  const now = START + 40_000;
  const feed = feedFixture({ now, price: SPOT });
  feed.currentCandle.open = SPOT + 50;
  feed.priceHistory = Array.from({ length: 16 }, (_, index) => ({
    at: now - (15 - index) * 1000,
    price: SPOT - 25 + Math.max(0, index - 10) * 5,
  }));
  const result = evaluate({
    now,
    feed,
    openingReference: {
      start: START,
      price: SPOT + 50,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    },
  });
  assert.ok(Math.abs(result.momentumProjection.velocityUsdPerSecond - 5) < 0.001);
  assert.deepEqual(Object.keys(result.momentumProjection.horizonVelocities), ['5s']);
  assert.ok(Math.abs(result.momentumProjection.beatBufferUsd - 25 / 15) < 0.001);
  assert.ok(Math.abs(result.momentumProjection.adjustedUpBeatPrice - (SPOT + 50 + 25 / 15)) < 0.001);
  assert.equal(result.momentumProjection.momentumForecastSeconds, 5);
  assert.ok(Math.abs(result.momentumProjection.momentumDriftUsd - 25) < 0.001);
  assert.equal(result.momentumProjection.upCanReachBeat, true);
  assert.ok(Math.abs(result.momentumProjection.upSecondsToBeat - (50 + 25 / 15) / 5) < 0.01);
});

test('uses five-second velocity and a dynamic minus-buffer beat for DOWN projections', () => {
  const now = START + 40_000;
  const feed = feedFixture({ now, price: SPOT });
  feed.currentCandle.open = SPOT - 50;
  feed.priceHistory = Array.from({ length: 16 }, (_, index) => ({
    at: now - (15 - index) * 1000,
    price: SPOT + 25 - Math.max(0, index - 10) * 5,
  }));
  const result = evaluate({
    now,
    feed,
    openingReference: {
      start: START,
      price: SPOT - 50,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    },
  });
  assert.ok(Math.abs(result.momentumProjection.velocityUsdPerSecond + 5) < 0.001);
  assert.deepEqual(Object.keys(result.momentumProjection.horizonVelocities), ['5s']);
  assert.ok(Math.abs(result.momentumProjection.beatBufferUsd - 25 / 15) < 0.001);
  assert.ok(Math.abs(result.momentumProjection.adjustedDownBeatPrice - (SPOT - 50 - 25 / 15)) < 0.001);
  assert.equal(result.momentumProjection.downCanReachBeat, true);
  assert.ok(Math.abs(result.momentumProjection.downSecondsToBeat - (50 + 25 / 15) / 5) < 0.01);
});

test('keeps the momentum projection available even when legacy indicator history is warming up', () => {
  const now = START + 40_000;
  const feed = feedFixture({ now, price: SPOT });
  feed.currentCandle.open = SPOT + 50;
  feed.priceHistory = Array.from({ length: 16 }, (_, index) => ({
    at: now - (15 - index) * 1000,
    price: SPOT - 25 + Math.max(0, index - 10) * 5,
  }));
  const result = evaluate({
    now,
    feed,
    minuteCandles: [],
    openingReference: {
      start: START,
      price: SPOT + 50,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    },
  });
  assert.equal(result.status, 'WARMUP');
  assert.equal(result.momentumProjection.upCanReachBeat, true);
});

