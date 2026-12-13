'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateStages, patternForPriorColor } = require('../btc-one-minute-pattern-strategy');

function candle(minute, color, status = 'CLOSED') {
  const open = 100;
  return {
    minute,
    status,
    open,
    close: color === 'GREEN' ? 101 : color === 'RED' ? 99 : 100,
    color,
  };
}

test('green previous 5m candle sizes each of the first four 1m closes', () => {
  const pattern = patternForPriorColor('GREEN');
  assert.equal(pattern.sameColorSide, 'UP');
  const result = evaluateStages('GREEN', [
    candle(1, 'GREEN'), candle(2, 'RED'), candle(3, 'GREEN'),
    candle(4, 'RED'), candle(5, 'GREEN'),
  ]);
  assert.deepEqual(result.stages.map(stage => stage.matches), [true, true, true, true]);
  assert.equal(result.stages.length, 4);
  assert.deepEqual(result.stages.map(stage => stage.side), ['UP', 'DOWN', 'UP', 'DOWN']);
  assert.deepEqual(result.stages.map(stage => stage.shares), [200, 100, 200, 100]);
});

test('red previous 5m candle sizes matching red closes at 200 and green at 100', () => {
  const pattern = patternForPriorColor('RED');
  assert.equal(pattern.sameColorSide, 'DOWN');
  const result = evaluateStages('RED', [
    candle(1, 'RED'), candle(2, 'GREEN'), candle(3, 'RED'), candle(4, 'GREEN'),
  ]);
  assert.deepEqual(result.stages.map(stage => stage.side), ['DOWN', 'UP', 'DOWN', 'UP']);
  assert.deepEqual(result.stages.map(stage => stage.shares), [200, 100, 200, 100]);
});

test('minute dojis inherit the previous effective 1m candle color', () => {
  const result = evaluateStages('GREEN', [
    candle(1, 'RED'), candle(2, 'DOJI'), candle(3, 'GREEN'), candle(4, 'DOJI'),
  ]);
  assert.deepEqual(result.minutes.slice(0, 4).map(item => item.effectiveColor), ['RED', 'RED', 'GREEN', 'GREEN']);
  assert.deepEqual(result.stages.map(stage => stage.side), ['DOWN', 'DOWN', 'UP', 'UP']);
  assert.deepEqual(result.stages.map(stage => stage.shares), [100, 100, 200, 200]);
});

test('first-minute doji inherits the previous 5m candle color', () => {
  const result = evaluateStages('GREEN', [
    candle(1, 'DOJI'), candle(2, 'RED'), candle(3, 'GREEN'), candle(4, 'RED'),
  ]);
  assert.deepEqual(result.minutes.slice(0, 4).map(item => item.effectiveColor), ['GREEN', 'RED', 'GREEN', 'RED']);
  assert.equal(result.stages[0].side, 'UP');
  assert.equal(result.stages[0].shares, 200);
});

test('unclosed minute candles cannot trigger their stage', () => {
  const result = evaluateStages('GREEN', [
    candle(1, 'RED', 'FORMING'), candle(2, 'RED', 'WAITING'),
  ]);
  assert.deepEqual(result.stages.map(stage => stage.ready), [false, false, false, false]);
});
