'use strict';

const path = require('node:path');
const modelArtifact = require('./models/hf-sample-trained-lgbm.json');

const FEATURE_COLUMNS = Object.freeze([...modelArtifact.feature_cols]);

function sigmoid(value) {
  if (value >= 0) {
    const exp = Math.exp(-value);
    return 1 / (1 + exp);
  }
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

function scoreTree(node, values) {
  if (Number.isFinite(Number(node.leaf_value))) return Number(node.leaf_value);
  const featureIndex = Number(node.split_feature);
  const value = values[featureIndex];
  const missing = !Number.isFinite(value);
  const goesLeft = missing
    ? node.default_left === true
    : node.decision_type === '<=' ? value <= Number(node.threshold)
      : value < Number(node.threshold);
  return scoreTree(goesLeft ? node.left_child : node.right_child, values);
}

function vectorize(features) {
  return FEATURE_COLUMNS.map((name) => {
    const value = Number(features?.[name]);
    return Number.isFinite(value) ? value : 0;
  });
}

function predictProbability(features) {
  const values = vectorize(features);
  const rawScore = modelArtifact.tree_info.reduce(
    (sum, tree) => sum + scoreTree(tree.tree_structure, values),
    0,
  );
  const match = /sigmoid:([0-9.]+)/.exec(modelArtifact.objective || '');
  const sigmoidScale = match ? Number(match[1]) : 1;
  const probability = sigmoid(rawScore * sigmoidScale);
  return Math.max(0, Math.min(1, probability));
}

module.exports = {
  FEATURE_COLUMNS,
  MODEL_ARTIFACT_PATH: path.join(__dirname, 'models', 'hf-sample-trained-lgbm.json'),
  modelArtifact,
  predictProbability,
  vectorize,
};
