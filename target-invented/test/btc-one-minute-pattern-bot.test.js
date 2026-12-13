'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BtcOneMinutePatternBot = require('../btc-one-minute-pattern-bot');

const WINDOW_MS = 300_000;
const MINUTE_MS = 60_000;
const start = Date.parse('2027-01-18T00:00:00Z'); // Monday 10:00 Brisbane
const sundayStart = Date.parse('2027-01-17T00:00:00Z'); // Sunday 10:00 Brisbane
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

test('green previous 5m candle buys the opposite 1m side with UP 200 and DOWN 100 sizing', () => {
  const f = makeBot({ previousColor: 'GREEN', askUp: 0.62, askDown: 0.39 });
  const sequence = [
    { colors: ['GREEN'], side: 'DOWN', shares: 100 },
    { colors: ['GREEN', 'RED'], side: 'UP', shares: 200 },
    { colors: ['GREEN', 'RED', 'GREEN'], side: 'DOWN', shares: 100 },
    { colors: ['GREEN', 'RED', 'GREEN', 'RED'], side: 'UP', shares: 200 },
  ];
  for (let index = 0; index < sequence.length; index += 1) {
    const minute = index + 1;
    const now = start + minute * MINUTE_MS + 1000;
    f.setNow(now);
    f.setCandles(sequence[index].colors.map((color, i) => candle(i + 1, color)));
    f.bot.consider('5m', now);
    const position = f.bot.accounts['5m'].positions[0];
    assert.equal(position.side, sequence[index].side);
    assert.equal(position.initialShares, sequence[index].shares);
  }
  assert.equal(f.bot.accounts['5m'].positions.length, 4);
  assert.equal(f.bot.accounts['5m'].positions.reduce((sum, position) => sum + position.initialShares, 0), 600);
  assert.equal(f.bot.snapshot().strategy.maxBuysPerWindow, 4);
  assert.equal(f.bot.snapshot().strategy.maxSharesPerWindow, 800);
});

test('red previous 5m candle buys green minutes DOWN 200 and red minutes UP 100', () => {
  const f = makeBot({ previousColor: 'RED', askUp: 0.39, askDown: 0.62 });
  f.setCandles([candle(1, 'RED')]);
  f.bot.consider('5m', start + 61_000);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 100);

  f.setNow(start + 121_000);
  f.setCandles([candle(1, 'RED'), candle(2, 'GREEN')]);
  f.bot.consider('5m', start + 121_000);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 200);
  assert.equal(f.bot.accounts['5m'].positions[1].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[1].initialShares, 100);
});

test('doji inherits previous effective color and applies that candle size', () => {
  const f = makeBot({ previousColor: 'GREEN' });
  f.setCandles([candle(1, 'RED')]);
  f.bot.consider('5m', start + 61_000);
  f.setNow(start + 121_000);
  f.setCandles([candle(1, 'RED'), candle(2, 'DOJI')]);
  f.bot.consider('5m', start + 121_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 200);
  assert.deepEqual(f.bot.accounts['5m'].positions[0].minutePattern, ['RED']);
});

test('insufficient depth waits and a later fresh book fills the full stage once', () => {
  const f = makeBot({ previousColor: 'GREEN' });
  f.setCandles([candle(1, 'RED')]);
  f.bot.records['5m'].quotes.UP.asks[0].size = 100;
  f.bot.consider('5m', start + 61_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  f.setNow(start + 62_000);
  f.bot.records['5m'].quotes.UP.asks[0].size = 200;
  f.bot.consider('5m', start + 62_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 200);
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

test('the same strategy and all four entry stages remain active on a Sunday window', () => {
  const f = makeBot({ windowStart: sundayStart, previousColor: 'GREEN', askDown: 0.60 });
  f.setCandles([candle(1, 'GREEN', sundayStart)]);
  f.setNow(sundayStart + 61_000);
  f.bot.consider('5m', sundayStart + 61_000);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 100);
  assert.equal(f.bot.snapshot().currentWindow.tradingMode.mode, 'WEEKDAY_PATTERN');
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
