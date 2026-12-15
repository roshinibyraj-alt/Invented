'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const HfSampleSwingBot = require('../hf-sample-swing-bot');
const BtcDirectMoveBot = require('../btc-direct-move-bot');
const { restoreOrResetLedger } = require('../index');

function makeBot({ now, prediction = 0.9, ledgerStore } = {}) {
  const start = now - 60_000;
  const market = {
    id: 'test-market',
    slug: 'btc-updown-5m-test',
    title: 'BTC Up or Down',
    start,
    end: start + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    raw: {},
  };
  const feed = {
    start() {},
    stop() {},
    priceHistory: [
      { at: start + 1000, price: 100 },
      { at: now - 31_000, price: 100 },
      { at: now, price: 101 },
    ],
    price: 101,
    tickAt: now,
    currentCandle: { start, open: 100 },
  };
  const marketData = {
    async getMarket() { return { ...market, closed: true, outcomes: ['Up', 'Down'], outcomePrices: ['1', '0'] }; },
    resolvedWinner(m) { return m.closed ? 'UP' : null; },
  };
  const bot = new HfSampleSwingBot({
    now: () => now,
    marketData,
    btcFeed: feed,
    ledgerStore,
    predictProbability: () => prediction,
  });
  bot.records['5m'].market = market;
  bot.records['5m'].quotes = {
    UP: {
      tokenId: 'token-up', updatedAt: now, exchangeAt: now,
      bestBid: 0.29, bestAsk: 0.31,
      bids: [{ price: 0.29, size: 100 }], asks: [{ price: 0.31, size: 100 }],
    },
    DOWN: {
      tokenId: 'token-down', updatedAt: now, exchangeAt: now,
      bestBid: 0.29, bestAsk: 0.31,
      bids: [{ price: 0.29, size: 100 }], asks: [{ price: 0.31, size: 100 }],
    },
  };
  bot.bookSnapshotTokens.add('token-up');
  bot.bookSnapshotTokens.add('token-down');
  const state = bot.stateFor(start);
  state.startedWithMarketOpen = true;
  for (const side of ['UP', 'DOWN']) {
    state.sides[side].openMid = 0.5;
    state.sides[side].points.push({ at: start + 500, mid: 0.5 });
    state.sides[side].lastSampleBucket = Math.floor((now - 1000) / 1000);
  }
  return { bot, state, start, market };
}

test('scores each side independently and buys both qualifying sides as paper takers', () => {
  const now = 1_800_000_060_000;
  const { bot, state } = makeBot({ now, prediction: 0.9 });
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 2);
  assert.deepEqual(bot.accounts['5m'].positions.map((position) => position.side).sort(), ['DOWN', 'UP']);
  assert.equal(bot.accounts['5m'].positions[0].signalThreshold, 0.63);
  assert.ok(bot.accounts['5m'].positions.every((position) => position.entryPrice === 0.31));
  assert.ok(bot.accounts['5m'].positions.every((position) => position.entryFees === 0));
  assert.equal(bot.accounts['5m'].cash, 4980);
  assert.equal(state.lastSignalSide, 'BOTH');
});

test('first cheap touch below threshold is recorded once and never buys', () => {
  const now = 1_800_000_060_000;
  const { bot, state } = makeBot({ now, prediction: 0.62 });
  bot.consider('5m', now);
  bot.consider('5m', now + 1000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(state.sides.UP.attempted, true);
  assert.equal(state.sides.UP.status, 'NO_SIGNAL');
  assert.equal(state.sides.DOWN.status, 'NO_SIGNAL');
});

test('ledger migration archives the previous strategy and resets only once to $5,000', async () => {
  let archived = 0;
  let persisted = null;
  const ledgerStore = {
    async archive() { archived += 1; return '/paper/archive.json'; },
    async save(value) { persisted = value; },
  };
  const oldLedger = {
    strategyId: BtcDirectMoveBot.STRATEGY.id,
    accounts: { '5m': { cash: 5007.79, positions: [], history: [], equityCurve: [] } },
  };
  const bot = new HfSampleSwingBot({ ledgerStore, now: () => 1_800_000_060_000 });
  const result = await restoreOrResetLedger(bot, oldLedger, HfSampleSwingBot.STRATEGY.id);
  assert.equal(result, 'reset');
  assert.equal(archived, 1);
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(persisted.historyResetRequestId, HfSampleSwingBot.RESET_REQUEST_ID);

  const restored = new HfSampleSwingBot({ ledgerStore, now: () => 1_800_000_070_000 });
  assert.equal(await restoreOrResetLedger(restored, persisted, HfSampleSwingBot.STRATEGY.id), 'restored');
  assert.equal(archived, 1);
  assert.equal(restored.accounts['5m'].cash, 5000);
});
