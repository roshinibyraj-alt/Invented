'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const FifteenMinuteValueBot = require('../fifteen-minute-value-bot');

const duration = 5 * 60 * 1000;
const market = {
  id: 'market-1',
  slug: 'btc-updown-5m-test',
  title: 'BTC up or down',
  start: 1_800_000,
  end: 1_800_000 + duration,
  tokens: { UP: 'token-up', DOWN: 'token-down' },
  feesEnabled: true,
  feeSchedule: { rate: 0.02, exponent: 1 },
  raw: { closed: false, acceptingOrders: true },
};

function makeBot({ signalSide = 'UP', modelStatus = 'WAITING', lowerUp = null, lowerDown = null,
  askUp = 0.40, askDown = 0.60, now = market.start + 20_000 } = {}) {
  const model = {
    status: modelStatus,
    reason: modelStatus === 'READY' ? 'test model ready' : 'test reference waiting',
    up: modelStatus === 'READY' ? lowerUp : null,
    down: modelStatus === 'READY' ? lowerDown : null,
    lowerUp,
    lowerDown,
  };
  const feed = {
    evaluate: () => model,
    refreshHistory: async () => {},
    refreshReference: async () => {},
    start: () => {},
    stop: () => {},
    snapshot: () => ({ status: 'READY' }),
  };
  const directionFeed = {
    start: async () => ({}),
    stop: () => {},
    snapshot: () => ({ status: 'CONNECTED', historyStatus: 'READY' }),
    signalForWindow: () => ({
      status: signalSide === 'UP' ? 'GREEN_15M_CANDLE' : 'RED_15M_CANDLE',
      side: signalSide,
      color: signalSide === 'UP' ? 'GREEN' : 'RED',
      reason: `Test candle allows ${signalSide}.`,
      candle: { start: market.start - 900_000, end: market.start, open: 100, close: signalSide === 'UP' ? 101 : 99 },
    }),
  };
  const bot = new FifteenMinuteValueBot({
    now: () => now,
    marketData: {},
    feed,
    directionFeed,
  });
  bot.records['5m'].market = { ...market, tokens: { ...market.tokens } };
  bot.records['5m'].quotes = {
    UP: quote('token-up', askUp, now),
    DOWN: quote('token-down', askDown, now),
  };
  return { bot, model };
}

function quote(tokenId, ask, now, size = 1000) {
  return {
    tokenId,
    updatedAt: now,
    exchangeAt: now,
    bestBid: Math.max(0.01, ask - 0.01),
    bestAsk: ask,
    asks: [{ price: ask, size }],
    bids: [{ price: Math.max(0.01, ask - 0.01), size }],
  };
}

test('price-under-50 alternate gate buys only the 15-minute candle side', () => {
  const { bot } = makeBot({ signalSide: 'UP', modelStatus: 'WAITING', askUp: 0.40, askDown: 0.20 });
  bot.consider('5m', market.start + 20_000);
  const account = bot.accounts['5m'];
  assert.equal(account.positions.length, 1);
  assert.equal(account.positions[0].side, 'UP');
  assert.equal(account.positions[0].initialShares, 100);
  assert.equal(account.positions[0].entryPrice, 0.40);
  assert.equal(account.positions[0].entryPriceGate, true);
  assert.equal(account.positions[0].entryModelGate, false);
  assert.equal(account.positions[0].stopLossPrice, undefined);
  assert.equal(account.positions[0].takeProfitPrice, undefined);
  assert.equal(bot.snapshot().currentWindow.entryCount, 1);
});

test('conservative model value can qualify the selected side above 50 cents', () => {
  const { bot } = makeBot({
    signalSide: 'UP', modelStatus: 'READY', lowerUp: 0.75, lowerDown: 0.25,
    askUp: 0.60, askDown: 0.20,
  });
  bot.consider('5m', market.start + 20_000);
  const position = bot.accounts['5m'].positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.entryPriceGate, false);
  assert.equal(position.entryModelGate, true);
  assert.equal(position.initialShares, 100);
});

test('an unattractive selected side is not replaced by the cheap opposite side', () => {
  const { bot } = makeBot({
    signalSide: 'UP', modelStatus: 'READY', lowerUp: 0.51, lowerDown: 0.95,
    askUp: 0.60, askDown: 0.10,
  });
  bot.consider('5m', market.start + 20_000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.records['5m'].decision.action, 'WAIT');
  assert.match(bot.records['5m'].decision.reason, /not below \$0\.50/);
});

test('an empty ask book is not treated as a zero-cent qualifying price', () => {
  const now = market.start + 20_000;
  const { bot } = makeBot({ signalSide: 'DOWN', askDown: 0.40 });
  bot.records['5m'].quotes.DOWN = {
    tokenId: 'token-down', updatedAt: now, exchangeAt: now,
    bestBid: null, bestAsk: null, bids: [], asks: [],
  };
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.records['5m'].decision.action, 'WAIT');
  assert.match(bot.records['5m'].decision.reason, /fresh DOWN ask/i);
});

test('only five successful buys are allowed and they must be 15 seconds apart', () => {
  let now = market.start + 10_000;
  const { bot } = makeBot({ signalSide: 'UP', askUp: 0.40, askDown: 0.70, now });
  for (let i = 0; i < 5; i += 1) {
    const size = (i + 1) * 100;
    bot.records['5m'].quotes.UP = quote('token-up', 0.40, now, size);
    bot.consider('5m', now);
    assert.equal(bot.accounts['5m'].positions.length, i + 1);
    if (i < 4) {
      now += 15_000;
      bot.records['5m'].quotes.UP = quote('token-up', 0.40, now, (i + 2) * 100);
    }
  }
  now += 15_000;
  bot.records['5m'].quotes.UP = quote('token-up', 0.40, now, 1000);
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 5);
  assert.equal(bot.records['5m'].decision.action, 'MAX_ENTRIES');
  assert.equal(bot.accounts['5m'].positions.reduce((sum, p) => sum + p.initialShares, 0), 500);
});

test('entries stay blocked until the 15-second spacing passes', () => {
  let now = market.start + 10_000;
  const { bot } = makeBot({ askUp: 0.40, askDown: 0.70, now });
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  now += 14_999;
  bot.records['5m'].quotes.UP = quote('token-up', 0.40, now, 2000);
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  now += 1;
  bot.records['5m'].quotes.UP = quote('token-up', 0.40, now, 3000);
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 2);
});

test('a doji direction blocks even a cheap ask', () => {
  const { bot } = makeBot({ askUp: 0.20 });
  bot.directionFeed.signalForWindow = () => ({
    status: 'DOJI_NO_DIRECTION', side: null, color: 'DOJI', reason: 'Doji has no side.',
    candle: { start: market.start - 900_000, end: market.start, open: 100, close: 100 },
  });
  bot.consider('5m', market.start + 20_000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.records['5m'].decision.action, 'WAIT');
});

test('reset archives prior totals and starts a clean $5,000 paper ledger', async () => {
  const { bot } = makeBot();
  const prior = {
    strategyId: 'old-strategy',
    accounts: { '5m': { history: [{ pnl: 12 }, { pnl: -4 }], positions: [{ id: 'open' }], cash: 4900 } },
  };
  bot.resetPaperHistory(prior, '/data/paper-ledger-archive-old.json');
  assert.equal(bot.accounts['5m'].initialCapital, 5000);
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.ledgerReset.archivedClosed, 2);
  assert.equal(bot.ledgerReset.archivedOpen, 1);
  assert.equal(bot.ledgerReset.archiveFile, 'paper-ledger-archive-old.json');

  let saved;
  bot.ledgerStore = { save: async value => { saved = value; } };
  await bot.flushLedger();
  assert.equal(saved.strategyId, FifteenMinuteValueBot.STRATEGY.id);
  assert.equal(saved.historyResetRequestId, FifteenMinuteValueBot.RESET_REQUEST_ID);
  const restored = makeBot().bot;
  restored.restoreLedger(saved);
  assert.equal(restored.accounts['5m'].cash, 5000);
  assert.equal(restored.historyResetRequestId, FifteenMinuteValueBot.RESET_REQUEST_ID);
});
