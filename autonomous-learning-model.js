'use strict';

const MIN_TRAINING_SAMPLES = 30;
const MIN_ENTRY_VALIDATION_SAMPLES = 40;
const MAX_ENTRY_BRIER_SCORE = 0.30;
const VALIDATED_ENTRY_BRIER_SCORE = 0.25;
const MAX_TRAINING_SAMPLES = 1200;
const FEATURE_COUNT = 3;
const PRIOR_WEIGHTS = Object.freeze([1, 0, 0]);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function sigmoid(value) {
  if (value >= 0) {
    const exp = Math.exp(-value);
    return 1 / (1 + exp);
  }
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

function logit(probability) {
  const p = clamp(Number(probability), 0.02, 0.98);
  return Math.log(p / (1 - p));
}

function featuresFromForecast(model) {
  const expectedMove = Math.max(1, Number(model?.expectedRemainingMoveUsd) || 0);
  const sigma = Math.max(0.01, Number(model?.sigmaPerRootSecond) || 0);
  return [
    logit(model?.up),
    clamp((Number(model?.distanceUsd) || 0) / expectedMove, -4, 4),
    clamp((Number(model?.momentumUsdPerSecond) || 0) * 30 / sigma, -4, 4),
  ];
}

function validSamples(samples) {
  return (Array.isArray(samples) ? samples : [])
    .filter((sample) => (sample.winner === 'UP' || sample.winner === 'DOWN')
      && Array.isArray(sample.learningFeatures)
      && sample.learningFeatures.length === FEATURE_COUNT
      && sample.learningFeatures.every(Number.isFinite))
    .slice(0, MAX_TRAINING_SAMPLES);
}

function fit(samples) {
  const rows = validSamples(samples);
  const count = rows.length;
  const weights = [...PRIOR_WEIGHTS];
  let bias = 0;
  if (count >= MIN_TRAINING_SAMPLES) {
    const epochs = 350;
    const learningRate = 0.035;
    const ridge = 0.08;
    for (let epoch = 0; epoch < epochs; epoch += 1) {
      let biasGradient = 0;
      const gradients = new Array(FEATURE_COUNT).fill(0);
      for (const sample of rows) {
        const features = sample.learningFeatures;
        const label = sample.winner === 'UP' ? 1 : 0;
        const predicted = sigmoid(bias + weights.reduce(
          (sum, weight, index) => sum + weight * features[index], 0,
        ));
        const error = predicted - label;
        biasGradient += error;
        for (let index = 0; index < FEATURE_COUNT; index += 1) {
          gradients[index] += error * features[index]
            + ridge * (weights[index] - PRIOR_WEIGHTS[index]);
        }
      }
      const rate = learningRate / Math.sqrt(1 + epoch / 80);
      bias = clamp(bias - rate * biasGradient / count, -2.5, 2.5);
      for (let index = 0; index < FEATURE_COUNT; index += 1) {
        weights[index] = clamp(weights[index] - rate * gradients[index] / count, -4, 4);
      }
    }
  }
  return {
    status: count < MIN_TRAINING_SAMPLES ? 'WARMING_UP' : 'LEARNING',
    sampleCount: count,
    minimumSamples: MIN_TRAINING_SAMPLES,
    confidence: count < MIN_TRAINING_SAMPLES
      ? 0 : Math.min(0.85, (count - MIN_TRAINING_SAMPLES + 1) / 120 * 0.85),
    weights,
    bias,
    trainedAt: Date.now(),
  };
}

function scoredSamples(samples, probabilityField, limit = Infinity) {
  return validSamples(samples)
    .filter((sample) => Number.isFinite(sample[probabilityField]))
    .slice(0, limit);
}

function brierScore(samples, probabilityField) {
  if (!samples.length) return null;
  return samples.reduce((sum, sample) => sum
    + (Number(sample[probabilityField]) - (sample.winner === 'UP' ? 1 : 0)) ** 2, 0) / samples.length;
}

function predict(model, learner, samples = []) {
  if (!model || model.status !== 'READY') {
    return { ...model, learnerStatus: learner?.status || 'WARMING_UP' };
  }
  const features = featuresFromForecast(model);
  const count = Number(learner?.sampleCount) || 0;
  const confidence = count < MIN_TRAINING_SAMPLES
    ? 0 : Math.min(0.85, (count - MIN_TRAINING_SAMPLES + 1) / 120 * 0.85);
  const weights = Array.isArray(learner?.weights) && learner.weights.length === FEATURE_COUNT
    ? learner.weights : PRIOR_WEIGHTS;
  const fittedUp = sigmoid((Number(learner?.bias) || 0) + weights.reduce(
    (sum, weight, index) => sum + Number(weight) * features[index], 0,
  ));
  const rawUp = clamp(Number(model.up), 0.02, 0.98);
  const candidateUp = clamp(rawUp + confidence * (fittedUp - rawUp), 0.02, 0.98);
  const recent = (Array.isArray(samples) ? samples : []).slice(0, 100);
  const candidateRows = scoredSamples(recent, 'candidateProbabilityUpAtCapture', 100);
  const comparisonRows = candidateRows.filter((sample) =>
    Number.isFinite(sample.rawProbabilityUpAtCapture));
  const rawBrier = brierScore(comparisonRows, 'rawProbabilityUpAtCapture');
  const candidateBrier = brierScore(comparisonRows, 'candidateProbabilityUpAtCapture');
  const validationReady = comparisonRows.length >= MIN_ENTRY_VALIDATION_SAMPLES;
  const validationHold = validationReady
    && !(candidateBrier <= rawBrier - 0.003);
  const candidateWithinProvisionalCap = Number.isFinite(candidateBrier)
    && candidateBrier < MAX_ENTRY_BRIER_SCORE;
  const tradeEligible = validationReady && !validationHold && candidateWithinProvisionalCap;
  const entryMode = !tradeEligible ? 'BLOCKED'
    : candidateBrier < VALIDATED_ENTRY_BRIER_SCORE ? 'VALIDATED' : 'PROVISIONAL';
  const appliedConfidence = validationHold ? 0 : confidence;
  const up = clamp(rawUp + appliedConfidence * (fittedUp - rawUp), 0.02, 0.98);
  const rawMargin = Math.max(0, Number(model.uncertaintyMargin) || 0);
  const warmupPenalty = 0.02 * (1 - appliedConfidence);
  const lowerUp = clamp(Math.min(up - rawMargin - warmupPenalty,
    Number(model.lowerUp) + appliedConfidence * (fittedUp - rawUp)), 0.01, 0.99);
  const lowerDown = clamp(Math.min((1 - up) - rawMargin - warmupPenalty,
    Number(model.lowerDown) - appliedConfidence * (fittedUp - rawUp)), 0.01, 0.99);
  return {
    ...model,
    rawUp,
    rawDown: 1 - rawUp,
    fittedUp,
    up,
    down: 1 - up,
    lowerUp,
    lowerDown,
    candidateUp,
    candidateDown: 1 - candidateUp,
    candidateConfidence: confidence,
    learnerConfidence: appliedConfidence,
    learnerStatus: validationHold ? 'VALIDATION_HOLD'
      : count < MIN_TRAINING_SAMPLES ? 'WARMING_UP' : 'LEARNING',
    tradeEligible,
    entryMode,
    entryValidationSamples: comparisonRows.length,
    minimumEntryValidationSamples: MIN_ENTRY_VALIDATION_SAMPLES,
    entryBrierThreshold: MAX_ENTRY_BRIER_SCORE,
    validatedEntryBrierThreshold: VALIDATED_ENTRY_BRIER_SCORE,
    learningGuard: validationHold
      ? `Entries blocked: candidate Brier ${candidateBrier.toFixed(3)} did not beat raw Brier ${rawBrier.toFixed(3)} by at least 0.003.`
      : !validationReady
        ? `Entries blocked: collecting ${MIN_ENTRY_VALIDATION_SAMPLES - comparisonRows.length} more paired resolved forecasts before validation.`
        : !candidateWithinProvisionalCap
          ? `Entries blocked: candidate Brier ${candidateBrier.toFixed(3)} is not below the 0.300 provisional ceiling.`
          : entryMode === 'PROVISIONAL'
            ? `Provisional entries enabled: candidate Brier ${candidateBrier.toFixed(3)} is below the 0.300 ceiling and beats raw Brier by ${(rawBrier - candidateBrier).toFixed(3)}.`
            : 'Candidate calibration passed the 40-window validation, beat raw Brier by 0.003, and is below the 0.250 50/50 baseline.',
    candidateBrierScore: candidateBrier,
    comparisonRawBrierScore: rawBrier,
    learnerSamples: count,
  };
}

function summary(samples, learner) {
  const rows = validSamples(samples);
  const scored = rows.filter((sample) =>
    Number.isFinite(sample.rawProbabilityUpAtCapture)
    && Number.isFinite(sample.learnedProbabilityUpAtCapture));
  const paired = rows.filter((sample) =>
    Number.isFinite(sample.rawProbabilityUpAtCapture)
    && Number.isFinite(sample.candidateProbabilityUpAtCapture)).slice(0, 100);
  const rawComparisonBrier = brierScore(paired, 'rawProbabilityUpAtCapture');
  const candidateComparisonBrier = brierScore(paired, 'candidateProbabilityUpAtCapture');
  const entryValidationReady = paired.length >= MIN_ENTRY_VALIDATION_SAMPLES;
  const tradeEligible = entryValidationReady
    && candidateComparisonBrier <= rawComparisonBrier - 0.003
    && candidateComparisonBrier < MAX_ENTRY_BRIER_SCORE;
  const entryMode = !tradeEligible ? 'BLOCKED'
    : candidateComparisonBrier < VALIDATED_ENTRY_BRIER_SCORE ? 'VALIDATED' : 'PROVISIONAL';
  return {
    status: learner?.status || (rows.length < MIN_TRAINING_SAMPLES ? 'WARMING_UP' : 'LEARNING'),
    settledWindows: rows.length,
    pendingWindows: (Array.isArray(samples) ? samples : []).filter((sample) =>
      sample.winner !== 'UP' && sample.winner !== 'DOWN').length,
    minimumSamples: MIN_TRAINING_SAMPLES,
    learnerConfidence: Number(learner?.confidence) || 0,
    rawBrierScore: rawComparisonBrier,
    learnedBrierScore: brierScore(scored, 'learnedProbabilityUpAtCapture'),
    candidateBrierScore: candidateComparisonBrier,
    entryValidationSamples: paired.length,
    minimumEntryValidationSamples: MIN_ENTRY_VALIDATION_SAMPLES,
    entryBrierThreshold: MAX_ENTRY_BRIER_SCORE,
    validatedEntryBrierThreshold: VALIDATED_ENTRY_BRIER_SCORE,
    tradeEligible,
    entryMode,
    recentRawBrierScore: rawComparisonBrier,
    recentLearnedBrierScore: brierScore(scored.slice(0, 100), 'learnedProbabilityUpAtCapture'),
    recentCandidateBrierScore: candidateComparisonBrier,
    latestResolvedAt: rows[0]?.confirmedAt || rows[0]?.resolvedAt || null,
    calibrationNote: 'Chronological, one forecast per window. Scores measure prediction error, not proof of a causal trading edge.',
  };
}

module.exports = {
  FEATURE_COUNT,
  MAX_ENTRY_BRIER_SCORE,
  MAX_TRAINING_SAMPLES,
  MIN_ENTRY_VALIDATION_SAMPLES,
  MIN_TRAINING_SAMPLES,
  VALIDATED_ENTRY_BRIER_SCORE,
  featuresFromForecast,
  fit,
  predict,
  summary,
};
