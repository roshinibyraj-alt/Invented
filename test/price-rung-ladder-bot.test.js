'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PriceRungLadderBot = require('../price-rung-ladder-bot');
const { restoreOrResetLedger } = require('../index');

const START = 1_800_000_000_000;

function makeBot() {
  let now = START;
  const market = {
    id: 'price-rung-market',
    slug: 'btc-updown-5m-price-rung-test',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false,
    raw: {},
  };
  const bot = new PriceRungLadderBot({ now: () => now, marketData: {} });
  bot.records['5m'].market = market;
  const setNow = (elapsedSeconds) => { now = START + elapsedSeconds * 1000; };
  const setQuote = (side, ask, bid, nowValue = now, askDepth = 1000, bidDepth = 1000) => {
    bot.records['5m'].quotes[side] = {
      tokenId: market.tokens[side],
      updatedAt: nowValue,
      exchangeAt: nowValue,
      bestAsk: ask,
      bestBid: bid,
      asks: [{ price: ask, size: askDepth }],
      bids: [{ price: bid, size: bidDepth }],
    };
  };
  return { bot, market, setNow, setQuote, get now() { return now; } };
}

test('waits one minute, then a reached side rung buys 100 opposite shares at market once', () => {
  const { bot, setNow, setQuote, now: startNow } = makeBot();
  setNow(59);
  setQuote('UP', 0.70, 0.69);
  setQuote('DOWN', 0.31, 0.30);
  bot.consider('5m', startNow + 59_000);
  assert.equal(bot.stateFor(START).orders.length, 0);

  setNow(60);
  setQuote('UP', 0.70, 0.69);
  setQuote('DOWN', 0.31, 0.30);
  bot.consider('5m', startNow + 60_000);
  const state = bot.stateFor(START);
  assert.equal(state.orders.length, 3);
  assert.deepEqual(state.orders.map((order) => order.triggerPrice), [0.50, 0.60, 0.70]);
  assert.ok(state.orders.every((order) => order.signalSide === 'UP' && order.side === 'DOWN'));
  assert.ok(state.orders.every((order) => order.type === 'MARKET'
    && order.timeInForce === 'IOC' && order.status === 'FILLED'));
  assert.deepEqual(bot.accounts['5m'].positions.map((position) => position.side), ['DOWN', 'DOWN', 'DOWN']);
  assert.ok(bot.accounts['5m'].positions.every((position) => position.entryPrice === 0.31));
  assert.equal(bot.accounts['5m'].cash, 4907);
  bot.consider('5m', startNow + 60_000);
  assert.equal(state.orders.length, 3, 'same price conditions do not duplicate rung attempts');

  setNow(61);
  setQuote('UP', 0.70, 0.69, START + 61_000);
  setQuote('DOWN', 0.50, 0.49, START + 61_000);
  bot.consider('5m', START + 61_000);
  const downSignal = state.orders.find((order) => order.signalSide === 'DOWN');
  assert.equal(downSignal.rungId, 'R1');
  assert.equal(downSignal.side, 'UP');
  assert.equal(downSignal.averageFillPrice, 0.70);
});

test('applies every rung at or below a $0.90 trigger to an opposite-side market buy', () => {
  const { bot, setNow, setQuote } = makeBot();
  setNow(60);
  setQuote('UP', 0.90, 0.89);
  setQuote('DOWN', 0.10, 0.09);
  bot.consider('5m', START + 60_000);

  const orders = bot.stateFor(START).orders;
  assert.equal(orders.length, 5);
  assert.deepEqual(orders.map((order) => order.triggerPrice), [0.50, 0.60, 0.70, 0.80, 0.90]);
  assert.ok(orders.every((order) => order.signalSide === 'UP' && order.side === 'DOWN'));
  assert.ok(orders.every((order) => order.filledShares === 100 && order.averageFillPrice === 0.10));
  assert.equal(bot.accounts['5m'].positions.reduce((sum, position) => sum + position.initialShares, 0), 500);
});

test('market buys sweep opposite asks, charge taker fees, and share visible depth across rungs', () => {
  const { bot, setNow, setQuote } = makeBot();
  const market = bot.records['5m'].market;
  market.feesEnabled = true;
  market.feeSchedule = { rate: 0.05, exponent: 1 };
  setNow(60);
  setQuote('UP', 0.70, 0.69);
  setQuote('DOWN', 0.30, 0.29, START + 60_000, 40);
  bot.records['5m'].quotes.DOWN.asks = [
    { price: 0.30, size: 40 },
    { price: 0.31, size: 1000 },
  ];
  bot.consider('5m', START + 60_000);

  const orders = bot.stateFor(START).orders;
  assert.equal(orders.length, 3);
  assert.equal(orders[0].averageFillPrice, 0.306);
  assert.equal(orders[0].fees, 1.0617);
  assert.equal(orders[1].averageFillPrice, 0.31);
  assert.equal(orders[1].fees, 1.0695);
  assert.equal(orders[2].averageFillPrice, 0.31);
  assert.equal(orders[2].fees, 1.0695);
  assert.ok(Math.abs(bot.accounts['5m'].cash - 4904.1993) < 1e-8);
  assert.ok(bot.accounts['5m'].positions.every((position) => position.entryFees > 0));
});

test('cancels an unfilled market-order remainder and does not reuse observed depth', () => {
  const { bot, setNow, setQuote } = makeBot();
  setNow(60);
  setQuote('UP', 0.60, 0.59);
  setQuote('DOWN', 0.30, 0.29, START + 60_000, 40);
  bot.consider('5m', START + 60_000);
  const orders = bot.stateFor(START).orders;
  assert.equal(orders.length, 2);
  assert.equal(orders[0].status, 'PARTIALLY_FILLED');
  assert.equal(orders[0].filledShares, 40);
  assert.equal(orders[0].remainingShares, 60);
  assert.equal(orders[1].status, 'SKIPPED_NO_LIQUIDITY_OR_CASH');
  bot.consider('5m', START + 60_000);
  assert.equal(orders.length, 2);
  assert.equal(bot.accounts['5m'].positions.reduce((sum, position) => sum + position.shares, 0), 40);
});

test('at 4:00 starts exit monitoring but waits below $0.50 before selling', () => {
  const { bot, setNow, setQuote } = makeBot();
  setNow(60);
  setQuote('UP', 0.55, 0.54);
  setQuote('DOWN', 0.31, 0.30);
  bot.consider('5m', START + 60_000);

  setNow(61);
  setQuote('UP', 0.40, 0.39, START + 61_000);
  setQuote('DOWN', 0.31, 0.30, START + 61_000);
  bot.consider('5m', START + 61_000);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].positions[0].side, 'DOWN');

  setNow(240);
  setQuote('UP', 0.85, 0.84, START + 240_000);
  setQuote('DOWN', 0.31, 0.49, START + 240_000, 1000, 100);
  bot.consider('5m', START + 240_000);
  const state = bot.stateFor(START);
  assert.equal(state.exitTriggered, true);
  assert.equal(state.crossedAboveNinety, false);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(state.status, 'WAITING_FOR_EXIT_PRICE_BAND');

  setNow(241);
  setQuote('UP', 0.85, 0.84, START + 241_000);
  setQuote('DOWN', 0.31, 0.50, START + 241_000, 1000, 100);
  bot.consider('5m', START + 241_000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].history.length, 1);
  assert.equal(bot.accounts['5m'].history[0].status, 'SOLD');
  assert.equal(bot.accounts['5m'].history[0].exitPrice, 0.5);
  assert.equal(bot.accounts['5m'].history[0].pnl, 19);
});

test('after a $0.90 crossing, waits below $0.50 and sells at the inclusive $0.90 boundary', () => {
  const { bot, setNow, setQuote } = makeBot();
  setNow(60);
  setQuote('UP', 0.70, 0.69);
  setQuote('DOWN', 0.31, 0.30);
  bot.consider('5m', START + 60_000);
  setNow(61);
  setQuote('UP', 0.75, 0.74, START + 61_000);
  setQuote('DOWN', 0.31, 0.30, START + 61_000);
  bot.consider('5m', START + 61_000);
  assert.equal(bot.accounts['5m'].positions.length, 3);

  setNow(240);
  setQuote('UP', 0.95, 0.94, START + 240_000);
  setQuote('DOWN', 0.31, 0.30, START + 240_000);
  bot.consider('5m', START + 240_000);
  assert.equal(bot.stateFor(START).crossedAboveNinety, true);
  assert.equal(bot.stateFor(START).exitTriggered, false);
  assert.equal(bot.accounts['5m'].positions.length, 3);

  setNow(270);
  setQuote('UP', 0.50, 0.49, START + 270_000);
  setQuote('DOWN', 0.31, 0.49, START + 270_000);
  bot.consider('5m', START + 270_000);
  assert.equal(bot.stateFor(START).exitTriggered, false);
  assert.equal(bot.accounts['5m'].positions.length, 3);
  assert.equal(bot.stateFor(START).status, 'WAITING_FOR_EXIT_PRICE_BAND');

  setNow(271);
  setQuote('UP', 0.91, 0.90, START + 271_000);
  setQuote('DOWN', 0.31, 0.90, START + 271_000, 1000, 1000);
  bot.consider('5m', START + 271_000);
  assert.equal(bot.stateFor(START).exitTriggered, true);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].history.length, 3);
  assert.equal(bot.accounts['5m'].history[0].exitPrice, 0.9);
  assert.match(bot.accounts['5m'].history[0].exitReason, /\$0\.50–\$0\.90/);
});

test('reset archives the current model ledger, starts clean at $5,000 and restores without resetting twice', async () => {
  let archived = null;
  let saved = null;
  const store = {
    async archive(ledger) { archived = structuredClone(ledger); return '/data/old-ledger.json'; },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: 'invented-btc5m-price-rung-ladder-v1',
    accounts: { '5m': { initialCapital: 5000, cash: 4200, positions: [], history: [{ id: 'old-trade' }], equityCurve: [] } },
  };
  const bot = new PriceRungLadderBot({ ledgerStore: store, now: () => START });
  assert.equal(await restoreOrResetLedger(bot, oldLedger, PriceRungLadderBot.STRATEGY.id), 'reset');
  assert.equal(archived.accounts['5m'].history.length, 1);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
  assert.equal(saved.historyResetRequestId, PriceRungLadderBot.RESET_REQUEST_ID);

  const restarted = new PriceRungLadderBot({ ledgerStore: store, now: () => START + 1 });
  assert.equal(await restoreOrResetLedger(restarted, saved, PriceRungLadderBot.STRATEGY.id), 'restored');
  assert.equal(archived.accounts['5m'].history.length, 1, 'restart does not archive the prior ledger twice');

  const paperTestLedger = {
    strategyId: PriceRungLadderBot.STRATEGY.id,
    historyResetRequestId: 'invented-btc5m-price-rung-ladder-reset-20261216-v3',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4853,
        positions: [{ id: 'test-fill', side: 'UP', shares: 100, entryPrice: 0.39 }],
        history: [],
        equityCurve: [],
      },
    },
  };
  const corrected = new PriceRungLadderBot({ ledgerStore: store, now: () => START + 2 });
  assert.equal(await restoreOrResetLedger(corrected, paperTestLedger, PriceRungLadderBot.STRATEGY.id), 'reset');
  assert.equal(archived.accounts['5m'].positions[0].id, 'test-fill');
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.equal(saved.historyResetRequestId, PriceRungLadderBot.RESET_REQUEST_ID);
});
