'use strict';

const FEATURE_NAMES = Object.freeze([
  'remainingFraction', 'gapBps', 'gapInVols', 'return1mBps',
  'return3mBps', 'return5mBps', 'return10mBps', 'volatility5mBps',
]);
const EPS = 1e-8;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const sigmoid = x => x >= 0 ? 1 / (1 + Math.exp(-Math.min(x, 40)))
  : Math.exp(Math.max(x, -40)) / (1 + Math.exp(Math.max(x, -40)));
const logit = p => Math.log(clamp(p, 1e-6, 1 - 1e-6) / (1 - clamp(p, 1e-6, 1 - 1e-6)));

function pointAt(points, at, maxAgeMs = 3000) {
  let lo = 0, hi = (points || []).length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].at <= at) { found = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (found < 0 || at - points[found].at > maxAgeMs) return null;
  return points[found];
}

function extractFeatures({ now, end, beatPrice, binance, maxAgeMs = 3000 }) {
  if (!Number.isFinite(now) || !Number.isFinite(end) || end <= now
    || !Number.isFinite(beatPrice) || beatPrice <= 0 || !Array.isArray(binance)) return null;
  const spot = pointAt(binance, now, maxAgeMs);
  if (!spot || !(spot.price > 0)) return null;
  const atMinutes = minutes => pointAt(binance, now - minutes * 60000, maxAgeMs);
  const returns = {};
  for (const minutes of [1, 3, 5, 10]) {
    const old = atMinutes(minutes);
    if (!old || !(old.price > 0)) return null;
    returns[minutes] = Math.log(spot.price / old.price) * 10000;
  }
  const minuteMoves = [];
  for (let i = 0; i < 5; i++) {
    const recent = atMinutes(i), older = atMinutes(i + 1);
    if (!recent || !older || !(recent.price > 0) || !(older.price > 0)) return null;
    minuteMoves.push(Math.log(recent.price / older.price));
  }
  const volatility5mBps = Math.sqrt(minuteMoves.reduce((sum, x) => sum + x * x, 0)
    / minuteMoves.length) * 10000;
  const gapBps = Math.log(spot.price / beatPrice) * 10000;
  const values = {
    remainingFraction: clamp((end - now) / 300000, 0, 1),
    gapBps,
    gapInVols: gapBps / Math.max(volatility5mBps * Math.sqrt(2), 1),
    return1mBps: returns[1],
    return3mBps: returns[3],
    return5mBps: returns[5],
    return10mBps: returns[10],
    volatility5mBps,
  };
  return Object.values(values).every(Number.isFinite) ? values : null;
}

function usable(samples) {
  return (samples || []).filter(row => row && Number.isFinite(row.label)
    && (row.label === 0 || row.label === 1) && row.features
    && FEATURE_NAMES.every(name => Number.isFinite(row.features[name])));
}

function windowWeights(samples) {
  const counts = new Map();
  for (const row of samples) {
    const key = String(row.windowStart ?? row.at ?? '');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return samples.map(row => 1 / counts.get(String(row.windowStart ?? row.at ?? '')));
}

function fitLogistic(samples, { iterations = 450, learningRate = 0.12, l2 = 0.02 } = {}) {
  const rows = usable(samples);
  const windows = new Set(rows.map(row => String(row.windowStart ?? row.at ?? '')));
  if (rows.length < 20 || windows.size < 10 || new Set(rows.map(row => row.label)).size < 2) {
    throw new Error('Not enough resolved, varied windows to train the direction model.');
  }
  const sampleWeights = windowWeights(rows), totalWeight = sampleWeights.reduce((a, b) => a + b, 0);
  const means = {}, scales = {};
  for (const name of FEATURE_NAMES) {
    means[name] = rows.reduce((sum, row, i) => sum + row.features[name] * sampleWeights[i], 0) / totalWeight;
    const variance = rows.reduce((sum, row, i) =>
      sum + ((row.features[name] - means[name]) ** 2) * sampleWeights[i], 0) / totalWeight;
    scales[name] = Math.max(Math.sqrt(variance), 1e-6);
  }
  const x = rows.map(row => FEATURE_NAMES.map(name => (row.features[name] - means[name]) / scales[name]));
  const prior = clamp(rows.reduce((sum, row, i) => sum + row.label * sampleWeights[i], 0) / totalWeight, .01, .99);
  const weights = new Array(FEATURE_NAMES.length).fill(0);
  let bias = logit(prior);
  for (let iter = 0; iter < iterations; iter++) {
    const grad = new Array(weights.length).fill(0);
    let gradBias = 0;
    for (let i = 0; i < rows.length; i++) {
      const p = sigmoid(bias + x[i].reduce((sum, value, j) => sum + value * weights[j], 0));
      const error = (p - rows[i].label) * sampleWeights[i];
      gradBias += error;
      for (let j = 0; j < weights.length; j++) grad[j] += error * x[i][j];
    }
    bias -= learningRate * gradBias / totalWeight;
    for (let j = 0; j < weights.length; j++) {
      weights[j] -= learningRate * (grad[j] / totalWeight + l2 * weights[j]);
      weights[j] = clamp(weights[j], -12, 12);
    }
  }
  return {
    schema: 'btc5m-direction-v1',
    featureNames: [...FEATURE_NAMES],
    means, scales, weights, bias,
    trainingWindows: windows.size,
    trainingSamples: rows.length,
  };
}

function rawProbability(model, features) {
  if (!model || model.schema !== 'btc5m-direction-v1' || !features
    || !Array.isArray(model.featureNames) || !Array.isArray(model.weights)
    || model.weights.length !== model.featureNames.length) return null;
  let z = Number(model.bias);
  for (let i = 0; i < model.featureNames.length; i++) {
    const name = model.featureNames[i], value = features[name];
    const mean = model.means?.[name], scale = model.scales?.[name];
    if (!Number.isFinite(value) || !Number.isFinite(mean) || !(scale > 0)) return null;
    z += ((value - mean) / scale) * model.weights[i];
  }
  return Number.isFinite(z) ? sigmoid(z) : null;
}

function fitCalibrator(probabilities, labels, weights = null, { iterations = 500, learningRate = .025, l2 = .005 } = {}) {
  if (probabilities.length !== labels.length || probabilities.length < 20
    || new Set(labels).size < 2) throw new Error('Not enough varied calibration observations.');
  const xs = probabilities.map(logit);
  const ws = weights || new Array(xs.length).fill(1);
  const totalWeight = ws.reduce((a, b) => a + b, 0);
  let slope = 1, bias = 0;
  for (let iter = 0; iter < iterations; iter++) {
    let ga = 0, gb = 0;
    for (let i = 0; i < xs.length; i++) {
      const error = (sigmoid(slope * xs[i] + bias) - labels[i]) * ws[i];
      ga += error * xs[i]; gb += error;
    }
    slope -= learningRate * (ga / totalWeight + l2 * (slope - 1));
    bias -= learningRate * gb / totalWeight;
    slope = clamp(slope, -8, 8); bias = clamp(bias, -8, 8);
  }
  return { slope, bias, sampleCount: xs.length };
}

function trainDirectionalModel(trainSamples, calibrationSamples) {
  const model = fitLogistic(trainSamples);
  const calibration = usable(calibrationSamples);
  const weights = windowWeights(calibration);
  const raw = calibration.map(row => rawProbability(model, row.features));
  model.calibrator = fitCalibrator(raw, calibration.map(row => row.label), weights);
  model.calibrationWindows = new Set(calibration.map(row => String(row.windowStart))).size;
  model.calibrationSamples = calibration.length;
  return model;
}

function predictUp(model, features) {
  const p = rawProbability(model, features);
  if (p == null) return null;
  const c = model.calibrator;
  return c ? sigmoid(c.slope * logit(p) + c.bias) : p;
}

function metricRows(samples, predictions = null) {
  const rows = usable(samples);
  if (!rows.length) return null;
  const weights = windowWeights(rows), totalWeight = weights.reduce((a, b) => a + b, 0);
  let brier = 0, logloss = 0, correct = 0, meanPrediction = 0, positives = 0;
  const bins = Array.from({ length: 10 }, () => ({ weight: 0, p: 0, y: 0 }));
  for (let i = 0; i < rows.length; i++) {
    const p = clamp(predictions ? predictions[i] : .5, 1e-6, 1 - 1e-6), y = rows[i].label, w = weights[i];
    brier += w * (p - y) ** 2;
    logloss -= w * (y * Math.log(p) + (1 - y) * Math.log(1 - p));
    correct += w * ((p >= .5 ? 1 : 0) === y ? 1 : 0);
    meanPrediction += w * p; positives += w * y;
    const bin = bins[Math.min(9, Math.floor(p * 10))];
    bin.weight += w; bin.p += w * p; bin.y += w * y;
  }
  const ece = bins.reduce((sum, bin) => bin.weight
    ? sum + bin.weight / totalWeight * Math.abs(bin.p / bin.weight - bin.y / bin.weight) : sum, 0);
  return {
    markets: new Set(rows.map(row => String(row.windowStart ?? row.at ?? ''))).size,
    samples: rows.length,
    brier: brier / totalWeight,
    logloss: logloss / totalWeight,
    accuracy: correct / totalWeight,
    meanPrediction: meanPrediction / totalWeight,
    observedUpRate: positives / totalWeight,
    calibrationError: ece,
  };
}

function evaluateModel(model, samples) {
  const rows = usable(samples), predictions = rows.map(row => predictUp(model, row.features));
  return {
    model: metricRows(rows, predictions),
    coinFlip: metricRows(rows),
  };
}

function gapSignAccuracy(samples) {
  const rows = usable(samples);
  if (!rows.length) return null;
  const weights = windowWeights(rows);
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const correct = rows.reduce((sum, row, i) =>
    sum + (Number(row.features.gapBps >= 0) === row.label ? weights[i] : 0), 0);
  return { markets: new Set(rows.map(row => String(row.windowStart ?? row.at ?? ''))).size,
    samples: rows.length, accuracy: correct / totalWeight };
}

function walkForwardBacktest(samples, {
  minTrainWindows = 1000, calibrationWindows = 288,
  testWindows = 288, stepWindows = 288, maxFolds = 40,
} = {}) {
  const rows = usable(samples);
  const byWindow = new Map();
  for (const row of rows) {
    const key = String(row.windowStart ?? row.at ?? '');
    if (!byWindow.has(key)) byWindow.set(key, []);
    byWindow.get(key).push(row);
  }
  const windows = [...byWindow.keys()].sort((a, b) => Number(a) - Number(b));
  const folds = [];
  const oos = [];
  let start = minTrainWindows + calibrationWindows;
  while (start + testWindows <= windows.length && folds.length < maxFolds) {
    const trainKeys = new Set(windows.slice(0, start - calibrationWindows));
    const calibrationKeys = new Set(windows.slice(start - calibrationWindows, start));
    const testKeys = new Set(windows.slice(start, start + testWindows));
    const train = rows.filter(row => trainKeys.has(String(row.windowStart ?? row.at ?? '')));
    const calibration = rows.filter(row => calibrationKeys.has(String(row.windowStart ?? row.at ?? '')));
    const test = rows.filter(row => testKeys.has(String(row.windowStart ?? row.at ?? '')));
    try {
      const model = trainDirectionalModel(train, calibration);
      const predictions = test.map(row => predictUp(model, row.features));
      folds.push({
        trainThroughWindow: windows[start - 1],
        testStartWindow: windows[start],
        testEndWindow: windows[Math.min(start + testWindows - 1, windows.length - 1)],
        trainMarkets: trainKeys.size,
        calibrationMarkets: calibrationKeys.size,
        model: metricRows(test, predictions),
        coinFlip: metricRows(test),
        gapSignBaseline: gapSignAccuracy(test),
      });
      for (let i = 0; i < test.length; i++) oos.push({ row: test[i], predictedUp: predictions[i] });
    } catch (error) {
      folds.push({ testStartWindow: windows[start], error: error.message });
    }
    start += stepWindows;
  }
  const oosSamples = oos.map(item => item.row);
  const oosMetrics = oos.length ? {
    model: metricRows(oosSamples, oos.map(item => item.predictedUp)),
    coinFlip: metricRows(oosSamples),
    gapSignBaseline: gapSignAccuracy(oosSamples),
  } : null;
  return {
    status: oos.length ? 'EVALUATED' : 'INSUFFICIENT_HISTORY',
    windows: windows.length,
    samples: rows.length,
    folds,
    outOfSample: oosMetrics,
    note: 'Directional prediction metrics only. No historical executable asks/depth are present, so this does not establish net trading profitability.',
  };
}

function chooseSide({ probabilityUp, asks, fees, minEdge = .03 }) {
  if (!Number.isFinite(probabilityUp) || probabilityUp < 0 || probabilityUp > 1
    || !Number.isFinite(fees?.rate) || fees.rate < 0
    || !Number.isFinite(fees?.exponent) || fees.exponent < 0) {
    return { action: 'WAIT', reason: 'Missing model probability, valid asks, or fee schedule.' };
  }
  const candidates = [];
  for (const side of ['UP', 'DOWN']) {
    const q = asks?.[side];
    const ask = Number(q?.bestAsk ?? q?.ask);
    const size = Number(q?.asks?.[0]?.size ?? q?.size ?? 0);
    if (!Number.isFinite(ask) || ask <= 0 || ask >= 1 || size < 5) continue;
    const probability = side === 'UP' ? probabilityUp : 1 - probabilityUp;
    const fee = fees.rate * ((ask * (1 - ask)) ** fees.exponent);
    const edge = probability - ask - fee;
    if (edge >= minEdge - EPS) candidates.push({ side, probability, ask, fee, edge });
  }
  candidates.sort((a, b) => b.edge - a.edge);
  return candidates.length
    ? { action: 'BUY', ...candidates[0], reason: 'Highest fee-adjusted edge above the minimum.' }
    : { action: 'WAIT', reason: 'Neither side clears the fee-adjusted minimum edge.' };
}

module.exports = {
  FEATURE_NAMES, extractFeatures, fitLogistic, trainDirectionalModel,
  rawProbability, predictUp, evaluateModel, walkForwardBacktest, chooseSide,
};
