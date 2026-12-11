'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Binance15mCandleFeed, candleColor, parseHistoryRow, CANDLE_MS,
} = require('../binance-15m-candle-feed');

test('Binance 15-minute history rows parse as closed candles', () => {
  const receivedAt = 2 * CANDLE_MS;
  const candle = parseHistoryRow([0, '100', '105', '99', '104', '1', CANDLE_MS - 1], receivedAt);
  assert.equal(candle.start, 0);
  assert.equal(candle.end, CANDLE_MS);
  assert.equal(candle.open, 100);
  assert.equal(candle.close, 104);
  assert.equal(candle.receivedAt, receivedAt);
  assert.equal(candleColor(candle), 'GREEN');
});

test('a green 15-minute candle selects DOWN, UP, UP over its next three 5-minute windows', () => {
  const feed = new Binance15mCandleFeed({ now: () => 3 * CANDLE_MS });
  feed.mergeClosedCandle({ start: 0, open: 100, close: 99 });
  feed.mergeClosedCandle({ start: CANDLE_MS, open: 99, close: 101 });

  const signal = feed.signalForWindow(2 * CANDLE_MS);
  assert.equal(signal.side, 'DOWN');
  assert.equal(signal.color, 'GREEN');
  assert.equal(signal.candle.start, CANDLE_MS);
  assert.equal(signal.status, 'GREEN_15M_CANDLE_SLOT_1');
  assert.equal(signal.windowNumber, 1);
  assert.equal(signal.shares, 100);
  assert.equal(feed.signalForWindow(2 * CANDLE_MS + 5 * 60 * 1000).side, 'UP');
  const third = feed.signalForWindow(2 * CANDLE_MS + 10 * 60 * 1000);
  assert.equal(third.side, 'UP');
  assert.equal(third.shares, 200);
});

test('a red 15-minute candle selects UP, DOWN, DOWN over its next three 5-minute windows', () => {
  const feed = new Binance15mCandleFeed({ now: () => 3 * CANDLE_MS });
  feed.mergeClosedCandle({ start: CANDLE_MS, open: 101, close: 100 });
  const first = feed.signalForWindow(2 * CANDLE_MS);
  assert.equal(first.side, 'UP');
  assert.equal(first.shares, 100);
  assert.equal(feed.signalForWindow(2 * CANDLE_MS + 5 * 60 * 1000).side, 'DOWN');
  const third = feed.signalForWindow(2 * CANDLE_MS + 10 * 60 * 1000);
  assert.equal(third.side, 'DOWN');
  assert.equal(third.shares, 200);
});

test('a doji blocks entries instead of reusing an older candle direction', () => {
  const feed = new Binance15mCandleFeed({ now: () => 2 * CANDLE_MS });
  feed.mergeClosedCandle({ start: 0, open: 100, close: 99 });
  feed.mergeClosedCandle({ start: CANDLE_MS, open: 101, close: 101 });

  const signal = feed.signalForWindow(2 * CANDLE_MS);
  assert.equal(signal.color, 'DOJI');
  assert.equal(signal.side, null);
  assert.equal(signal.status, 'DOJI_NO_DIRECTION');
});

test('a partial stream candle does not enter the closed-candle history', () => {
  const now = 2 * CANDLE_MS;
  const feed = new Binance15mCandleFeed({ now: () => now });
  feed.handleMessage(JSON.stringify({ k: {
    i: '15m', x: false, t: 0, T: CANDLE_MS - 1, o: '100', c: '105',
  } }));
  assert.equal(feed.candles.length, 0);

  feed.handleMessage(JSON.stringify({ k: {
    i: '15m', x: true, t: 0, T: CANDLE_MS - 1, o: '100', c: '105',
  } }));
  assert.equal(feed.candles.length, 1);
  assert.equal(feed.candles[0].close, 105);
});

test('missing and stale closed candles fail closed', () => {
  const feed = new Binance15mCandleFeed({ now: () => 4 * CANDLE_MS });
  assert.equal(feed.signalForWindow(3 * CANDLE_MS).status, 'WAITING_FOR_CLOSED_15M_CANDLE');
  feed.mergeClosedCandle({ start: 0, open: 100, close: 101 });
  assert.equal(feed.signalForWindow(3 * CANDLE_MS).status, 'STALE_15M_CANDLE');
});

test('a candle from before the three-window sequence cannot set another slot', () => {
  const feed = new Binance15mCandleFeed({ now: () => 4 * CANDLE_MS });
  feed.mergeClosedCandle({ start: CANDLE_MS, open: 100, close: 101 });
  const signal = feed.signalForWindow(3 * CANDLE_MS);
  assert.equal(signal.side, null);
  assert.equal(signal.status, 'STALE_15M_CANDLE');
});
