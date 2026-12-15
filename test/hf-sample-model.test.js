'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FEATURE_COLUMNS,
  modelArtifact,
  predictProbability,
  vectorize,
} = require('../hf-sample-lgbm');
const { buildSampleFeatures } = require('../hf-sample-features');

test('JavaScript LightGBM evaluator matches Python-generated golden predictions', () => {
  const cases = modelArtifact.custom_metadata.goldenCases;
  assert.equal(cases.length, 3);
  for (const item of cases) {
    assert.ok(Math.abs(predictProbability(item.features) - item.probability) < 1e-12);
  }
});

test('model file records the small sample and the zero-signal holdout result', () => {
  const metadata = modelArtifact.custom_metadata;
  assert.equal(metadata.sampleMarkets, 266);
  assert.equal(metadata.entrySnapshots, 205);
  assert.equal(metadata.outOfTimeValidation.markets, 41);
  assert.equal(metadata.outOfTimeValidation.signalsAtThreshold, 0);
  assert.equal(modelArtifact.signal_threshold, 0.63);
  assert.equal(FEATURE_COLUMNS.length, 32);
});

test('live feature adapter builds side-aware features and fills unavailable values safely', () => {
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
  const now = 100_000;
  const quote = {
    bestBid: 0.2,
    bestAsk: 0.3,
    bids: [{ price: 0.2, size: 10 }, { price: 0.19, size: 20 }],
    asks: [{ price: 0.3, size: 30 }, { price: 0.31, size: 40 }],
  };
  const features = buildSampleFeatures({
    side: 'DOWN',
    market: { start: 0, end: 300_000 },
    quote,
    points: [
      { at: now - 31_000, mid: 0.1 },
      { at: now - 6_000, mid: 0.2 },
    ],
    trades: [
      { at: now - 2_000, action: 'BUY', shares: 20 },
      { at: now - 1_000, action: 'SELL', shares: 5 },
      { at: now - 7_000, action: 'BUY', shares: 10 },
      { at: now - 6_000, action: 'SELL', shares: 10 },
    ],
    btcPoints: [
      { at: now - 31_000, price: 100 },
      { at: now, price: 110 },
    ],
    btcOpen: 100,
    openMid: 0.45,
    previousOpenMid: null,
    now,
  });
  assert.ok(features);
  assert.equal(features.mid, 0.25);
  near(features.spread, 0.1);
  near(features.secs_norm, 2 / 3);
  near(features.mom_5s, 0.25);
  near(features.mom_30s, 1.5);
  near(features.btc_delta_norm, -0.1);
  near(features.btc_mom_30s, -0.1);
  assert.equal(features.btc_aligned, -1);
  near(features.vol_imbalance, 0.6);
  assert.equal(features.vol_delta_rate, 3);
  assert.equal(features.vol_acceleration, 1);
  assert.equal(features.prev_open_mid_delta, 0);
  assert.equal(vectorize(features).length, FEATURE_COLUMNS.length);
});
