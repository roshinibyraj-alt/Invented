'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BtcOneMinutePatternBot = require('../btc-one-minute-pattern-bot');

const WINDOW_MS = 300_000;
const start = Date.parse('2027-01-18T00:00:00Z'); // Monday 10:00 Brisbane
const sundayStart = Date.parse('2027-01-17T00:00:00Z'); // Sunday 10:00 Brisbane
const market = {
  id: 'btc-5m-timed-entry',
  slug: 'btc-updown-5m-test',
  title: 'BTC Up or Down · timed entry test',
  start,
  end: start + WINDOW_MS,
  tokens: { UP: 'up-token', DOWN: 'down-token' },
  feesEnabled: false,
  feeSchedule: { rate: 0, exponent: 1 },
  raw: { closed: false, acceptingOrders: true },
};

function makeBot({ previousColor = 'GREEN', askUp = 0.39, askDown = 0.62, windowStart = start } = {}) {
  const testMarket = { ...market, start: windowStart, end: windowStart + WINDOW_MS };
  let now = windowStart + 1_000;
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
    snapshot: () => ({ status: 'NOT_USED', historyStatus: 'NOT_USED' }),
    candlesForWindow: () => [],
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
      bestAsk: askUp, bestBid: Math.max(0.01, askUp - 0.01),
      asks: [{ price: askUp, size: 2_000 }], bids: [{ price: Math.max(0.01, askUp - 0.01), size: 2_000 }],
    },
    DOWN: {
      tokenId: 'down-token', updatedAt: now, exchangeAt: now,
      bestAsk: askDown, bestBid: Math.max(0.01, askDown - 0.01),
      asks: [{ price: askDown, size: 2_000 }], bids: [{ price: Math.max(0.01, askDown - 0.01), size: 2_000 }],
    },
  };
  return {
    bot,
    directionFeed,
    setNow(value) {
      now = value;
      for (const quote of Object.values(bot.records['5m'].quotes)) {
        quote.updatedAt = now;
        quote.exchangeAt = now;
      }
    },
    setQuote(side, ask, bid = Math.max(0.01, ask - 0.01), size = 2_000) {
      const quote = bot.records['5m'].quotes[side];
      quote.bestAsk = ask;
      quote.bestBid = bid;
      quote.asks = [{ price: ask, size }];
      quote.bids = [{ price: bid, size }];
    },
    market: testMarket,
  };
}

function buys(f) {
  return f.bot.accounts['5m'].positions.filter(position => !position.isRecovery);
}

function setTimeAndConsider(f, seconds) {
  const now = f.market.start + seconds * 1_000;
  f.setNow(now);
  f.bot.consider('5m', now);
}

test('green prior 5m selects UP; first 200-share buy waits until 30 seconds', () => {
  const f = makeBot({ previousColor: 'GREEN' });
  setTimeAndConsider(f, 29);
  assert.equal(buys(f).length, 0);
  setTimeAndConsider(f, 30);
  assert.equal(buys(f).length, 1);
  assert.equal(buys(f)[0].side, 'UP');
  assert.equal(buys(f)[0].initialShares, 200);
  assert.equal(buys(f)[0].signalStage, 'entry-1');
  assert.equal(buys(f)[0].openedAt, start + 30_000);
});

test('red prior 5m selects DOWN for the timed buys', () => {
  const f = makeBot({ previousColor: 'RED', askUp: 0.62, askDown: 0.39 });
  setTimeAndConsider(f, 30);
  assert.equal(buys(f).length, 1);
  assert.equal(buys(f)[0].side, 'DOWN');
  assert.equal(buys(f)[0].initialShares, 200);
});

test('all three 200-share checks occur 30 seconds apart and cap base entries at 600 shares', () => {
  const f = makeBot();
  for (const seconds of [31, 61, 91]) setTimeAndConsider(f, seconds);
  assert.deepEqual(buys(f).map(position => position.signalStage), ['entry-3', 'entry-2', 'entry-1']);
  assert.ok(buys(f).every(position => position.initialShares === 200 && position.side === 'UP'));
  assert.equal(buys(f).reduce((sum, position) => sum + position.initialShares, 0), 600);
  assert.equal(f.bot.snapshot().strategy.maxBuysPerWindow, 3);
  assert.equal(f.bot.snapshot().strategy.maxBaseSharesPerWindow, 600);
  setTimeAndConsider(f, 121);
  assert.equal(buys(f).length, 3);
});

test('each scheduled buy requires a best ask strictly below 0.40', () => {
  const f = makeBot({ askUp: 0.40 });
  setTimeAndConsider(f, 30);
  assert.equal(buys(f).length, 0);
  f.setQuote('UP', 0.399, 0.39);
  setTimeAndConsider(f, 45);
  assert.equal(buys(f).length, 1);
  assert.ok(Math.abs(buys(f)[0].entryPrice - 0.399) < 1e-9);
});

test('base buys remain at least 30 seconds apart when a trigger fills late in its interval', () => {
  const f = makeBot();
  setTimeAndConsider(f, 59);
  assert.equal(buys(f).length, 1);
  setTimeAndConsider(f, 60);
  assert.equal(buys(f).length, 1);
  setTimeAndConsider(f, 89);
  assert.equal(buys(f).length, 2);
  assert.equal(buys(f)[0].openedAt - buys(f)[1].openedAt, 30_000);
});

test('a trigger is skipped when its full 30-second interval has no qualifying price', () => {
  const f = makeBot({ askUp: 0.41 });
  setTimeAndConsider(f, 30);
  setTimeAndConsider(f, 59);
  setTimeAndConsider(f, 60);
  assert.equal(buys(f).length, 0);
  assert.equal(f.bot.snapshot().currentWindow.entryAttempts[0].status, 'MISSED');
});

test('all remaining timed entries force-buy at 2:30 regardless of the price filter', () => {
  const f = makeBot({ askUp: 0.41 });
  for (const seconds of [30, 60, 90, 120]) setTimeAndConsider(f, seconds);
  assert.equal(buys(f).length, 0);
  assert.ok(f.bot.snapshot().currentWindow.entryAttempts.every(attempt => attempt.status === 'MISSED'));

  f.setQuote('UP', 0.75, 0.74);
  setTimeAndConsider(f, 150);

  assert.equal(buys(f).length, 3);
  assert.ok(buys(f).every(position => position.initialShares === 200
    && position.entryPrice === 0.75
    && position.entryReason.includes('2:30 timeout')));
  assert.ok(f.bot.snapshot().currentWindow.entryAttempts.every(attempt =>
    attempt.status === 'FILLED' && attempt.forcedByTimeout
      && attempt.executionType === 'TIMEOUT_TAKER'));
  assert.equal(f.bot.snapshot().currentWindow.recoveryAttempt.status, 'MONITORING');
});

test('recovery stays active and waits for every forced base entry before sizing', () => {
  const f = makeBot({ askUp: 0.41, askDown: 0.61 });
  for (const seconds of [30, 60, 90, 120]) setTimeAndConsider(f, seconds);

  f.setQuote('UP', 0.80, 0.39, 400);
  f.setQuote('DOWN', 0.20, 0.19, 2_000);
  setTimeAndConsider(f, 150);

  assert.equal(buys(f).length, 2);
  assert.equal(f.bot.snapshot().currentWindow.recoveryAttempt.status, 'TRIGGERED_WAITING_FOR_BASE_ENTRIES');
  assert.equal(f.bot.accounts['5m'].positions.some(position => position.isRecovery), false);

  f.setQuote('UP', 0.80, 0.39, 1_000);
  setTimeAndConsider(f, 151);

  const baseCost = buys(f).reduce((sum, position) => sum + position.cost + position.entryFees, 0);
  const recovery = f.bot.accounts['5m'].positions.find(position => position.isRecovery);
  assert.equal(buys(f).length, 3);
  assert.ok(recovery);
  assert.ok(recovery.initialShares - recovery.cost - recovery.entryFees - baseCost >= 10 - 0.0001);
});

test('recovery starts at 2:30, monitors until close, and fires once on a held-side bid below 0.40', () => {
  const f = makeBot({ askUp: 0.39, askDown: 0.61 });
  setTimeAndConsider(f, 30);
  f.setQuote('UP', 0.41, 0.40);
  setTimeAndConsider(f, 150);
  assert.equal(f.bot.snapshot().currentWindow.recoveryAttempt.status, 'MONITORING');
  assert.equal(f.bot.accounts['5m'].positions.some(position => position.isRecovery), false);

  f.setQuote('UP', 0.41, 0.39);
  setTimeAndConsider(f, 210);
  const recovery = f.bot.accounts['5m'].positions.find(position => position.isRecovery);
  assert.ok(recovery);
  assert.equal(recovery.side, 'DOWN');
  const baseCost = buys(f).reduce((sum, position) => sum + position.cost + position.entryFees, 0);
  assert.ok(recovery.initialShares - recovery.cost - recovery.entryFees - baseCost >= 10 - 0.0001);
  setTimeAndConsider(f, 240);
  assert.equal(f.bot.accounts['5m'].positions.filter(position => position.isRecovery).length, 1);
});

test('recovery threshold is strict and does not fire on a held-side bid exactly at 0.40', () => {
  const f = makeBot({ askUp: 0.39, askDown: 0.61 });
  setTimeAndConsider(f, 30);
  f.setQuote('UP', 0.41, 0.40);
  setTimeAndConsider(f, 150);
  assert.equal(f.bot.accounts['5m'].positions.some(position => position.isRecovery), false);
  assert.equal(f.bot.snapshot().currentWindow.recoveryAttempt.status, 'MONITORING');
});

test('same timed rules remain active on a Sunday window', () => {
  const f = makeBot({ windowStart: sundayStart, previousColor: 'GREEN' });
  setTimeAndConsider(f, 30);
  assert.equal(buys(f).length, 1);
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
