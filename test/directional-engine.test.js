'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Engine = require('../directional-engine');
const { DirectionalDatasetStore, readResolvedSamples } = require('../directional-dataset');
const { ProbabilityBot } = require('../probability-bot');

function sample(windowStart, label, gap) {
  return { windowStart, at: windowStart + 240000, label, features: {
    remainingFraction: .2, gapBps: gap, gapInVols: gap / 10,
    return1mBps: gap, return3mBps: gap, return5mBps: gap,
    return10mBps: gap, volatility5mBps: 10,
  } };
}

test('feature extraction uses only past BTC closes and requires a complete history', () => {
  const now = 1800000600000;
  const binance = Array.from({ length: 11 }, (_, i) => ({
    at: now - (10 - i) * 60000 - 1, price: 60000 + i * 10,
  }));
  const features = Engine.extractFeatures({ now, end: now + 60000, beatPrice: 60050, binance, maxAgeMs: 61000 });
  assert.ok(features); assert.ok(features.gapBps > 0); assert.ok(features.return1mBps > 0);
  const future = Engine.extractFeatures({ now, end: now + 60000, beatPrice: 60050,
    binance: [...binance, { at: now + 1, price: 1e9 }], maxAgeMs: 61000 });
  assert.deepEqual(future, features);
  assert.equal(Engine.extractFeatures({ now, end: now + 60000, beatPrice: 60050,
    binance: binance.slice(-4), maxAgeMs: 61000 }), null);
});

test('walk-forward logistic model predicts both directions and calibrates probabilities', () => {
  const rows = Array.from({ length: 160 }, (_, i) => {
    const label = i % 2, gap = label ? 30 + (i % 7) : -30 - (i % 7);
    return sample(i * 300000, label, gap);
  });
  const train = rows.slice(0, 100), calibration = rows.slice(100, 130), testRows = rows.slice(130);
  const model = Engine.trainDirectionalModel(train, calibration);
  const up = Engine.predictUp(model, sample(99999999, 1, 35).features);
  const down = Engine.predictUp(model, sample(99999999, 0, -35).features);
  assert.ok(up > .5); assert.ok(down < .5);
  const metrics = Engine.evaluateModel(model, testRows);
  assert.ok(metrics.model); assert.ok(metrics.model.brier < metrics.coinFlip.brier);
});

test('side chooser can select UP, DOWN, or abstain using fees and edge', () => {
  const fees = { rate: .05, exponent: 1 };
  const up = Engine.chooseSide({ probabilityUp: .82, fees, minEdge: .03,
    asks: { UP: { bestAsk: .6, asks: [{ size: 50 }] }, DOWN: { bestAsk: .2, asks: [{ size: 50 }] } } });
  assert.equal(up.action, 'BUY'); assert.equal(up.side, 'UP');
  const down = Engine.chooseSide({ probabilityUp: .2, fees, minEdge: .03,
    asks: { UP: { bestAsk: .7, asks: [{ size: 50 }] }, DOWN: { bestAsk: .4, asks: [{ size: 50 }] } } });
  assert.equal(down.action, 'BUY'); assert.equal(down.side, 'DOWN');
  const wait = Engine.chooseSide({ probabilityUp: .5, fees, minEdge: .03,
    asks: { UP: { bestAsk: .49, asks: [{ size: 50 }] }, DOWN: { bestAsk: .49, asks: [{ size: 50 }] } } });
  assert.equal(wait.action, 'WAIT');
});

test('walk-forward folds keep all snapshots from a market in one time split', () => {
  const rows = [];
  for (let window = 0; window < 60; window++) {
    const label = window % 2, gap = label ? 20 : -20;
    for (let snapshot = 0; snapshot < 3; snapshot++)
      rows.push({ ...sample(window * 300000, label, gap), at: window * 300000 + snapshot * 60000 });
  }
  const result = Engine.walkForwardBacktest(rows, {
    minTrainWindows: 20, calibrationWindows: 10, testWindows: 10, stepWindows: 10, maxFolds: 2,
  });
  assert.equal(result.status, 'EVALUATED');
  assert.equal(result.folds.length, 2);
  assert.ok(result.outOfSample.model.brier < result.outOfSample.coinFlip.brier);
  assert.equal(result.outOfSample.gapSignBaseline.accuracy, 1);
  assert.match(result.note, /does not establish net trading profitability/);
});

test('directional dataset stores snapshots and joins labels only after settlement', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'directional-samples-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'samples.jsonl'), store = new DirectionalDatasetStore(file);
  await store.ready;
  const row = { marketId: 'm1', windowStart: 300000, windowEnd: 600000,
    at: 330000, features: sample(300000, 1, 20).features };
  assert.equal(await store.recordSnapshot(row), true);
  assert.equal(await store.recordSnapshot(row), false);
  assert.equal((await readResolvedSamples(file)).samples.length, 0);
  assert.equal((await store.pendingMarkets(700000)).length, 1);
  await store.recordOutcome({ marketId: 'm1', windowStart: 300000, label: 1, winner: 'UP', at: 610000 });
  const data = await readResolvedSamples(file);
  assert.equal(data.resolvedWindows, 1); assert.equal(data.samples.length, 1);
  assert.equal(data.samples[0].label, 1);
});

test('live candidate logs aligned features and stays shadow-only', async () => {
  const now = 1800000120000, start = now - 120000, recorded = [];
  const binance = Array.from({ length: 601 }, (_, i) => ({
    at: now - 600000 + i * 1000, price: 60000 + i * .1,
  }));
  const feed = {
    binance, reference: { start, price: 60000 },
    start() {}, stop() {}, snapshot: () => ({}), refreshHistory: async () => {},
    refreshReference: async () => {},
    evaluate: () => ({ status: 'READY', up: .6, down: .4, lowerUp: .55, lowerDown: .35,
      uncertaintyMargin: .05 }),
  };
  const directionalModel = {
    schema: 'btc5m-direction-v1', featureNames: [...Engine.FEATURE_NAMES],
    means: Object.fromEntries(Engine.FEATURE_NAMES.map(name => [name, 0])),
    scales: Object.fromEntries(Engine.FEATURE_NAMES.map(name => [name, 1])),
    weights: Engine.FEATURE_NAMES.map(() => 0), bias: 0, calibrator: { slope: 1, bias: 0 },
  };
  const bot = new ProbabilityBot({ now: () => now, feed, directionalModel,
    marketData: {}, directionalDataset: { recordSnapshot: async row => { recorded.push(row); } } });
  const r = bot.records['5m'];
  r.market = { id: 'paper-window', start, end: start + 300000,
    tokens: { UP: 'up-token', DOWN: 'down-token' }, feesEnabled: false };
  bot.consider('5m', now);
  await Promise.resolve();
  assert.equal(r.ai.status, 'SHADOW');
  assert.equal(r.ai.probabilityUp, .5);
  assert.equal(r.ai.action, 'WAIT');
  assert.equal(r.ai.activeStrategyUnchanged, true);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].windowStart, start);
  assert.equal(bot.accounts['5m'].positions.length, 0);
});
