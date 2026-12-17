'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fit, predict, summary } = require('../autonomous-learning-model');

function downOnlySamples(count) {
  return Array.from({ length: count }, (_, index) => ({
    windowStart: index,
    learningFeatures: [1.0986122887, 0, 0],
    winner: 'DOWN',
    rawProbabilityUpAtCapture: 0.75,
    learnedProbabilityUpAtCapture: 0.75,
  }));
}

test('online learner remains on the baseline during warm-up, then blends in settled outcomes', () => {
  const rawModel = {
    status: 'READY',
    up: 0.75,
    down: 0.25,
    lowerUp: 0.68,
    lowerDown: 0.18,
    uncertaintyMargin: 0.07,
    expectedRemainingMoveUsd: 40,
    sigmaPerRootSecond: 2,
    distanceUsd: 12,
    momentumUsdPerSecond: 0.2,
  };
  const warm = fit(downOnlySamples(20));
  const warmPrediction = predict(rawModel, warm);
  assert.equal(warm.status, 'WARMING_UP');
  assert.equal(warmPrediction.learnerConfidence, 0);
  assert.equal(warmPrediction.up, 0.75);

  const trained = fit(downOnlySamples(80));
  const learnedPrediction = predict(rawModel, trained);
  assert.equal(trained.status, 'LEARNING');
  assert.equal(trained.sampleCount, 80);
  assert.ok(learnedPrediction.learnerConfidence > 0);
  assert.ok(learnedPrediction.up < rawModel.up, 'settled DOWN outcomes should reduce the learned UP probability');
  assert.ok(learnedPrediction.lowerUp < learnedPrediction.up);
});

test('training accepts only official UP/DOWN outcomes with a finite three-feature vector', () => {
  const learner = fit([
    ...downOnlySamples(30),
    { windowStart: 100, learningFeatures: [0, NaN, 1], winner: 'UP' },
    { windowStart: 101, learningFeatures: [0, 0, 0], winner: null },
  ]);
  assert.equal(learner.sampleCount, 30);
  assert.equal(learner.status, 'LEARNING');
  assert.ok(learner.weights.every(Number.isFinite));
});

test('recent candidate calibration cannot influence trades unless it beats the raw baseline', () => {
  const samples = downOnlySamples(80).map((sample) => ({
    ...sample,
    rawProbabilityUpAtCapture: 0.75,
    candidateProbabilityUpAtCapture: 0.75,
    learnedProbabilityUpAtCapture: 0.75,
  }));
  const rawModel = {
    status: 'READY',
    up: 0.75,
    down: 0.25,
    lowerUp: 0.68,
    lowerDown: 0.18,
    uncertaintyMargin: 0.07,
    expectedRemainingMoveUsd: 40,
    sigmaPerRootSecond: 2,
    distanceUsd: 12,
    momentumUsdPerSecond: 0.2,
  };
  const result = predict(rawModel, fit(samples), samples);
  assert.equal(result.learnerStatus, 'VALIDATION_HOLD');
  assert.equal(result.learnerConfidence, 0);
  assert.equal(result.up, rawModel.up);
  assert.ok(result.candidateUp < result.up, 'the candidate can keep learning while live decisions stay on the baseline');
});

test('validation summary scores predictions as recorded before outcomes and explains limitations', () => {
  const samples = [
    { winner: 'UP', learningFeatures: [0, 0, 0], rawProbabilityUpAtCapture: 0.8, candidateProbabilityUpAtCapture: 0.75, learnedProbabilityUpAtCapture: 0.7 },
    { winner: 'DOWN', learningFeatures: [0, 0, 0], rawProbabilityUpAtCapture: 0.2, candidateProbabilityUpAtCapture: 0.25, learnedProbabilityUpAtCapture: 0.3 },
    { winner: null },
  ];
  const result = summary(samples, { status: 'LEARNING', sampleCount: 2, confidence: 0.1 });
  assert.equal(result.settledWindows, 2);
  assert.equal(result.pendingWindows, 1);
  assert.ok(Math.abs(result.rawBrierScore - 0.04) < 1e-8);
  assert.ok(Math.abs(result.learnedBrierScore - 0.09) < 1e-8);
  assert.ok(Math.abs(result.candidateBrierScore - 0.0625) < 1e-8);
  assert.match(result.calibrationNote, /not proof of a causal trading edge/i);
});
