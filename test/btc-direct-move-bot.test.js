'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BtcDirectMoveBot = require('../btc-direct-move-bot');

test('configured direction and Bollinger thresholds use the requested relaxed values', () => {
  assert.equal(BtcDirectMoveBot.STRATEGY.config.upBoundaryMovePct, 0.015);
  assert.equal(BtcDirectMoveBot.STRATEGY.config.downBoundaryMovePct, 0.015);
  assert.equal(BtcDirectMoveBot.STRATEGY.config.minimumDirectBollingerPosition, 0.75);
});

test('configured BTC-move filters create one fee-aware paper entry from visible asks', async () => {
  const windowStart = 1_800_000_000_000;
  let now = windowStart;
  const feed = {
    price: 100000,
    tickAt: windowStart,
    currentCandle: { start: windowStart, open: 100000 },
    priceHistory: [],
    async start() {},
    stop() {},
  };
  for (let second = 0; second <= 120; second += 1) {
    feed.priceHistory.push({
      at: windowStart + second * 1000,
      price: 100000 + second * 1.8 + Math.max(0, second - 80) ** 2 * 0.12,
    });
  }
  feed.price = feed.priceHistory.at(-1).price;
  feed.tickAt = windowStart + 120_000;
  const market = {
    id: 'market-1', slug: 'btc-updown-5m-test', title: 'BTC Up or Down',
    start: windowStart, end: windowStart + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: true, feeSchedule: { rate: 0.05, exponent: 1 },
    raw: { acceptingOrders: true },
  };
  const data = {
    async getBtcMarket() { return market; },
    async getBook(tokenId) {
      return {
        asset_id: tokenId, timestamp: now,
        bids: [{ price: tokenId === 'up-token' ? '0.43' : '0.55', size: '200' }],
        asks: [{ price: tokenId === 'up-token' ? '0.44' : '0.56', size: '200' }],
      };
    },
    async getMarket() { return { ...market, closed: true, outcomes: ['Up', 'Down'], outcomePrices: ['1', '0'] }; },
    resolvedWinner(m) { return m.outcomePrices[0] === '1' ? 'UP' : 'DOWN'; },
  };
  const bot = new BtcDirectMoveBot({ marketData: data, btcFeed: feed, now: () => now });
  for (let second = 0; second <= 120; second += 2) {
    now = windowStart + second * 1000;
    await bot.refresh('5m', now);
  }
  const account = bot.accounts['5m'];
  assert.equal(account.positions.length, 1);
  const position = account.positions[0];
  assert.equal(position.side, 'UP');
  assert.ok(position.shares > 0);
  assert.ok(position.cost <= 10.000001);
  assert.ok(position.entryFees > 0);
  assert.equal(position.fills[0].price, 0.44);
  assert.equal(bot.records['5m'].model.direction, 'UP');
  assert.equal(bot.windowState[String(windowStart)].decision.status, 'FILLED');

  await bot.refresh('5m', now + 1000);
  assert.equal(account.positions.length, 1, 'must not enter twice in one window');
  bot.stop();
});

test('ledger reset starts a clean $5,000 account and records archive metadata', () => {
  const bot = new BtcDirectMoveBot({ btcFeed: { async start() {}, stop() {} } });
  bot.accounts['5m'].history.push({ pnl: -10 });
  bot.resetPaperHistory({
    strategyId: 'prior-strategy',
    accounts: { '5m': { history: [{}, {}], positions: [{}], cash: 1 } },
  }, '/data/paper-ledger.archive-prior.json');
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.ledgerReset.archivedClosed, 2);
  assert.equal(bot.ledgerReset.archivedOpen, 1);
  assert.equal(bot.ledgerReset.archiveFile, 'paper-ledger.archive-prior.json');
  assert.equal(bot.historyResetRequestId, BtcDirectMoveBot.RESET_REQUEST_ID);
});
