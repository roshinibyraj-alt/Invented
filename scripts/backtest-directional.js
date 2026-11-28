'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { readResolvedSamples } = require('../directional-dataset');
const { walkForwardBacktest, trainDirectionalModel } = require('../directional-engine');

function argument(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
}

async function main() {
  const input = path.resolve(argument('in', 'data/directional-history.jsonl'));
  const data = await readResolvedSamples(input);
  const calibrationWindows = Number(argument('calibration-windows', '288'));
  const report = walkForwardBacktest(data.samples, {
    minTrainWindows: Number(argument('train-windows', '1000')),
    calibrationWindows,
    testWindows: Number(argument('test-windows', '288')),
    stepWindows: Number(argument('step-windows', '288')),
    maxFolds: Number(argument('max-folds', '40')),
  });
  let trainedModel = null;
  const modelOut = argument('model-out', null);
  if (modelOut) {
    const windows = [...new Set(data.samples.map(row => String(row.windowStart)))].sort((a, b) => Number(a) - Number(b));
    if (windows.length <= calibrationWindows) throw new Error('Not enough resolved windows for final model training.');
    const calibrationStart = Number(windows[windows.length - calibrationWindows]);
    const train = data.samples.filter(row => Number(row.windowStart) < calibrationStart);
    const calibration = data.samples.filter(row => Number(row.windowStart) >= calibrationStart);
    const model = trainDirectionalModel(train, calibration);
    const destination = path.resolve(modelOut);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, `${JSON.stringify(model, null, 2)}\n`, { mode: 0o600 });
    trainedModel = { output: destination, trainingWindows: model.trainingWindows,
      calibrationWindows: model.calibrationWindows, schema: model.schema };
  }
  console.log(JSON.stringify({ input, resolvedWindows: data.resolvedWindows,
    snapshots: data.snapshotCount, labeledSnapshots: data.samples.length, ...report, trainedModel }, null, 2));
  if (report.status !== 'EVALUATED') process.exitCode = 2;
}

main().catch(error => { console.error(`Backtest failed: ${error.message}`); process.exitCode = 1; });
