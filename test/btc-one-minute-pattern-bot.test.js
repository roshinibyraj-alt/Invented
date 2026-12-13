'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BtcOneMinutePatternBot = require('../btc-one-minute-pattern-bot');

const WINDOW_MS = 300_000;
const MINUTE_MS = 60_000;
const start = Date.parse('2027-01-18T00:00:00Z'); // Monday 10:00 Brisbane
const weekendStart = Date.parse('2027-01-17T00:00:00Z'); // Sunday 10:00 Brisbane
const market = {
  id: 'btc-5m-pattern',
  slug: 'btc-updown-5m-test',
  title: 'BTC Up or Down · pattern test',
  start,
  end: start + WINDOW_MS,
  tokens: { UP: 'up-token', DOWN: 'down-token' },
  feesEnabled: false,
  feeSchedule: { rate: 0, exponent: 1 },
  raw: { closed: false, acceptingOrders: true },
};

function candle(minute, color, windowStart = start) {
  const open = 100;
  return {
    minute,
    start: windowStart + (minute - 1) * MINUTE_MS,
    end: windowStart + minute * MINUTE_MS,
    open,
    high: Math.max(open, color === 'GREEN' ? 101 : 100),
    low: Math.min(open, color === 'RED' ? 99 : 100),
    close: color === 'GREEN' ? 101 : color === 'RED' ? 99 : 100,
    color,
    status: 'CLOSED',
  };
}

function makeBot({ previousColor = 'GREEN', askUp = 0.62, askDown = 0.39, windowStart = start } = {}) {
  const testMarket = { ...market, start: windowStart, end: windowStart + WINDOW_MS };
  let now = windowStart + 61_000;
  let minuteCandles = [candle(1, 'RED', windowStart)];
  const directionFeed = {
    candles: [{
      start: windowStart - WINDOW_MS,
      end: windowStart,
      open: 100,
      close: previousColor === 'GREEN' ? 101 : 99,
    }],
    start: async () => ({}),
    stop() {},
    snapshot: () => ({ status: 'CONNECTED', historyStatus: 'READY' }),
  };
  const minuteFeed = {
    start: async () => ({}),
    stop() {},
    snapshot: () => ({ status: 'CONNECTED', historyStatus: 'READY' }),
    candlesForWindow: () => Array.from({ length: 5 }, (_, index) => minuteCandles[index] || ({
      minute: index + 1,
      start: windowStart + index * MINUTE_MS,
      end: windowStart + (index + 1) * MINUTE_MS,
      status: 'WAITING',
      color: null,
    })),
  };
  const bot = new BtcOneMinutePatternBot({
    now: () => now,
    marketData: {},
    directionFeed,
    minuteFeed,
  });
  bot.records['5m'].market = testMarket;
  bot.records['5m'].quotes = {
    UP: {
      tokenId: 'up-token', updatedAt: now, exchangeAt: now,
      bestAsk: askUp, bestBid: askUp - 0.01,
      asks: [{ price: askUp, size: 2000 }], bids: [{ price: askUp - 0.01, size: 2000 }],
    },
    DOWN: {
      tokenId: 'down-token', updatedAt: now, exchangeAt: now,
      bestAsk: askDown, bestBid: askDown - 0.01,
      asks: [{ price: askDown, size: 2000 }], bids: [{ price: askDown - 0.01, size: 2000 }],
    },
  };
  return {
    bot,
    setNow(value) {
      now = value;
      for (const quote of Object.values(bot.records['5m'].quotes)) {
        quote.updatedAt = now;
        quote.exchangeAt = now;
      }
    },
    setCandles(value) { minuteCandles = value; },
    setAsk(side, price, size = 2000) {
      const quote = bot.records['5m'].quotes[side];
      quote.bestAsk = price;
      quote.bestBid = Math.max(0.01, price - 0.01);
      quote.asks = [{ price, size }];
      quote.bids = [{ price: quote.bestBid, size }];
    },
    market: testMarket,
  };
}

test('each matching red/red/red-green stage adds the requested UP shares without old price/model gates', () => {
  const f = makeBot({ previousColor: 'GREEN', askUp: 0.62 });
  f.bot.consider('5m', start + 61_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 100);

  f.setNow(start + 121_000);
  f.setCandles([candle(1, 'RED'), candle(2, 'RED')]);
  f.bot.consider('5m', start + 121_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[1].initialShares, 100);

  f.setNow(start + 181_000);
  f.setCandles([candle(1, 'RED'), candle(2, 'RED'), candle(3, 'GREEN')]);
  f.bot.consider('5m', start + 181_000);
  assert.deepEqual(f.bot.accounts['5m'].positions.map(position => position.initialShares), [300, 100, 100]);
  assert.equal(f.bot.accounts['5m'].positions.reduce((sum, position) => sum + position.initialShares, 0), 500);
  assert.equal(f.bot.snapshot().strategy.maxSharesPerWindow, 500);
});

test('red previous candle buys the opposite green/green/green-red pattern on DOWN', () => {
  const f = makeBot({ previousColor: 'RED', askDown: 0.63 });
  f.setCandles([candle(1, 'GREEN')]);
  f.bot.consider('5m', start + 61_000);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 100);
  f.setNow(start + 121_000);
  f.setCandles([candle(1, 'GREEN'), candle(2, 'GREEN')]);
  f.bot.consider('5m', start + 121_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
});

test('doji inherits previous minute color and continues the pattern', () => {
  const f = makeBot({ previousColor: 'GREEN' });
  f.bot.consider('5m', start + 61_000);
  f.setCandles([candle(1, 'RED'), candle(2, 'DOJI')]);
  f.setNow(start + 121_000);
  f.bot.consider('5m', start + 121_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.deepEqual(f.bot.accounts['5m'].positions[0].minutePattern, ['RED', 'RED']);
});

test('a mismatched third candle does not place the 300-share stage', () => {
  const f = makeBot({ previousColor: 'GREEN' });
  f.bot.consider('5m', start + 61_000);
  f.setNow(start + 121_000);
  f.setCandles([candle(1, 'RED'), candle(2, 'RED')]);
  f.bot.consider('5m', start + 121_000);
  f.setNow(start + 181_000);
  f.setCandles([candle(1, 'RED'), candle(2, 'RED'), candle(3, 'RED')]);
  f.bot.consider('5m', start + 181_000);
  assert.deepEqual(f.bot.accounts['5m'].positions.map(position => position.initialShares), [100, 100]);
});

test('insufficient depth waits and a later fresh book fills the full stage once', () => {
  const f = makeBot({ previousColor: 'GREEN' });
  f.bot.records['5m'].quotes.UP.asks[0].size = 50;
  f.bot.consider('5m', start + 61_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  f.setNow(start + 62_000);
  f.bot.records['5m'].quotes.UP.asks[0].size = 100;
  f.bot.consider('5m', start + 62_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.setNow(start + 63_000);
  f.bot.consider('5m', start + 63_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
});

test('a previous 5m doji inherits the last earlier directional candle', () => {
  const f = makeBot({ previousColor: 'GREEN' });
  f.bot.directionFeed.candles[0].close = 100;
  f.bot.directionFeed.candles.unshift({
    start: start - 2 * WINDOW_MS,
    end: start - WINDOW_MS,
    open: 99,
    close: 100,
  });
  f.bot.consider('5m', start + 61_000);
  assert.equal(f.bot.snapshot().currentWindow.previousCandleColor, 'GREEN');
  assert.equal(f.bot.snapshot().currentWindow.previousCandleUsedFallback, true);
});

test('weekend pattern signal places an opposite-side $0.40 limit and prices an immediate fill at the observed ask', () => {
  const f = makeBot({ windowStart: weekendStart, previousColor: 'GREEN', askDown: 0.35 });
  f.bot.records['5m'].market.feesEnabled = true;
  f.bot.records['5m'].market.feeSchedule = { rate: 0.05, exponent: 1 };
  f.setCandles([candle(1, 'RED', weekendStart)]);
  f.setNow(weekendStart + 61_000);
  f.bot.consider('5m', weekendStart + 61_000);

  const order = f.bot.orders[0];
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(order.side, 'DOWN');
  assert.equal(order.signalSide, 'UP');
  assert.equal(order.limitPrice, 0.40);
  assert.equal(order.status, 'FILLED');
  assert.equal(order.averageFillPrice, 0.35);
  assert.equal(position.side, 'DOWN');
  assert.equal(position.entryPrice, 0.35);
  assert.equal(position.initialShares, 100);
  assert.ok(position.entryFees > 1);
  assert.equal(order.fills[0].liquidity, 'TAKER');
});

test('weekend resting order stays open above the limit and later fills at the observed price below $0.40', () => {
  const f = makeBot({ windowStart: weekendStart, previousColor: 'GREEN', askDown: 0.55 });
  f.setCandles([candle(1, 'RED', weekendStart)]);
  f.setNow(weekendStart + 61_000);
  f.bot.consider('5m', weekendStart + 61_000);
  assert.equal(f.bot.orders[0].status, 'RESTING');
  assert.equal(f.bot.accounts['5m'].positions.length, 0);

  f.setNow(weekendStart + 75_000);
  f.setAsk('DOWN', 0.37);
  f.bot.consider('5m', weekendStart + 75_000);
  assert.equal(f.bot.orders[0].status, 'FILLED');
  assert.equal(f.bot.orders[0].averageFillPrice, 0.37);
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.37);
  assert.equal(f.bot.orders[0].fills[0].liquidity, 'MAKER');
  assert.equal(f.bot.orders[0].fees, 0);
});

test('unfilled weekend limit expires at the 5-minute window end and releases its reserve', () => {
  const f = makeBot({ windowStart: weekendStart, previousColor: 'GREEN', askDown: 0.55 });
  f.setCandles([candle(1, 'RED', weekendStart)]);
  f.setNow(weekendStart + 61_000);
  f.bot.consider('5m', weekendStart + 61_000);
  assert.ok(f.bot.reservedCash() > 0);

  f.setNow(weekendStart + WINDOW_MS);
  f.bot.consider('5m', weekendStart + WINDOW_MS);
  assert.equal(f.bot.orders[0].status, 'EXPIRED');
  assert.equal(f.bot.orders[0].reservedCash, 0);
  assert.equal(f.bot.reservedCash(), 0);
});

test('new account history resets cleanly and its reset marker survives restoration', async () => {
  const bot = new BtcOneMinutePatternBot({ now: () => start, marketData: {} });
  bot.resetPaperHistory({
    strategyId: 'old-id',
    accounts: { '5m': { cash: 4100, history: [{ id: 'old' }], positions: [{ id: 'open' }] } },
  }, '/data/paper-ledger-archive-old.json');
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.ledgerReset.archivedClosed, 1);
  assert.equal(bot.ledgerReset.archivedOpen, 1);
  let saved;
  bot.ledgerStore = { save: async payload => { saved = payload; } };
  await bot.flushLedger();
  const restored = new BtcOneMinutePatternBot({ now: () => start + 1, marketData: {} });
  restored.restoreLedger(saved);
  assert.equal(restored.accounts['5m'].cash, 5000);
  assert.equal(restored.historyResetRequestId, BtcOneMinutePatternBot.RESET_REQUEST_ID);
});
