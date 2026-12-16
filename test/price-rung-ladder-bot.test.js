'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PriceRungLadderBot = require('../price-rung-ladder-bot');
const HfSampleSwingBot = require('../hf-sample-swing-bot');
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

test('waits one minute, then places each qualifying rung once for both sides', () => {
  const { bot, setNow, setQuote, now: startNow } = makeBot();
  setNow(59);
  setQuote('UP', 0.95, 0.94);
  setQuote('DOWN', 0.75, 0.74);
  bot.consider('5m', startNow + 59_000);
  assert.equal(bot.stateFor(START).orders.length, 0);

  setNow(60);
  setQuote('UP', 0.95, 0.94);
  setQuote('DOWN', 0.75, 0.74);
  bot.consider('5m', startNow + 60_000);
  const state = bot.stateFor(START);
  assert.equal(state.orders.filter((order) => order.side === 'UP').length, 5);
  assert.equal(state.orders.filter((order) => order.side === 'DOWN').length, 3);
  assert.deepEqual(
    state.orders.filter((order) => order.side === 'UP').map((order) => order.limitPrice),
    [0.4, 0.5, 0.6, 0.7, 0.8],
  );
  bot.consider('5m', startNow + 60_000);
  assert.equal(state.orders.length, 8, 'same price conditions do not duplicate rung orders');
});

test('confirms a resting buy one cent below its limit but records the exact rung price without fees', () => {
  const { bot, setNow, setQuote } = makeBot();
  setNow(60);
  setQuote('UP', 0.95, 0.94);
  setQuote('DOWN', 0.50, 0.49);
  bot.consider('5m', START + 60_000);

  setNow(61);
  setQuote('UP', 0.79, 0.78, START + 61_000, 100);
  setQuote('DOWN', 0.50, 0.49, START + 61_000);
  bot.consider('5m', START + 61_000);
  const account = bot.accounts['5m'];
  const position = account.positions.find((item) => item.rungId === 'R5');
  const order = bot.stateFor(START).orders.find((item) => item.side === 'UP' && item.rungId === 'R5');
  assert.ok(position);
  assert.equal(position.initialShares, 100);
  assert.equal(position.entryPrice, 0.8);
  assert.equal(position.entryFees, 0);
  assert.equal(account.cash, 4920);
  assert.equal(order.status, 'FILLED');
  assert.equal(order.averageFillPrice, 0.8);
  assert.equal(order.fills[0].evidencePrice, 0.79);
});

test('at 4:00 starts exit monitoring but waits below $0.50 before selling', () => {
  const { bot, setNow, setQuote } = makeBot();
  setNow(60);
  setQuote('UP', 0.75, 0.74);
  setQuote('DOWN', 0.50, 0.49);
  bot.consider('5m', START + 60_000);

  setNow(61);
  setQuote('UP', 0.59, 0.58, START + 61_000, 100);
  setQuote('DOWN', 0.50, 0.49, START + 61_000);
  bot.consider('5m', START + 61_000);
  assert.equal(bot.accounts['5m'].positions.length, 1);

  setNow(240);
  setQuote('UP', 0.85, 0.49, START + 240_000, 1000, 100);
  setQuote('DOWN', 0.50, 0.49, START + 240_000);
  bot.consider('5m', START + 240_000);
  const state = bot.stateFor(START);
  assert.equal(state.exitTriggered, true);
  assert.equal(state.crossedAboveNinety, false);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(state.status, 'WAITING_FOR_EXIT_PRICE_BAND');
  assert.ok(state.orders.filter((order) => order.status === 'CANCELLED_AT_4_MINUTES').length > 0);

  setNow(241);
  setQuote('UP', 0.85, 0.50, START + 241_000, 1000, 100);
  setQuote('DOWN', 0.50, 0.49, START + 241_000);
  bot.consider('5m', START + 241_000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].history.length, 1);
  assert.equal(bot.accounts['5m'].history[0].status, 'SOLD');
  assert.equal(bot.accounts['5m'].history[0].exitPrice, 0.5);
  assert.equal(bot.accounts['5m'].history[0].pnl, -10);
});

test('after a $0.90 crossing, waits below $0.50 and sells at the inclusive $0.90 boundary', () => {
  const { bot, setNow, setQuote } = makeBot();
  setNow(60);
  setQuote('UP', 0.95, 0.94);
  setQuote('DOWN', 0.50, 0.49);
  bot.consider('5m', START + 60_000);
  setNow(61);
  setQuote('UP', 0.79, 0.78, START + 61_000, 100);
  setQuote('DOWN', 0.50, 0.49, START + 61_000);
  bot.consider('5m', START + 61_000);
  assert.equal(bot.accounts['5m'].positions.length, 1);

  setNow(240);
  setQuote('UP', 0.95, 0.94, START + 240_000, 1000, 100);
  setQuote('DOWN', 0.50, 0.49, START + 240_000);
  bot.consider('5m', START + 240_000);
  assert.equal(bot.stateFor(START).crossedAboveNinety, true);
  assert.equal(bot.stateFor(START).exitTriggered, false);
  assert.equal(bot.accounts['5m'].positions.length, 1);

  setNow(270);
  setQuote('UP', 0.50, 0.49, START + 270_000, 1000, 100);
  setQuote('DOWN', 0.50, 0.49, START + 270_000);
  bot.consider('5m', START + 270_000);
  assert.equal(bot.stateFor(START).exitTriggered, false);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.stateFor(START).status, 'WAITING_FOR_EXIT_PRICE_BAND');

  setNow(271);
  setQuote('UP', 0.91, 0.90, START + 271_000, 1000, 100);
  setQuote('DOWN', 0.50, 0.49, START + 271_000);
  bot.consider('5m', START + 271_000);
  assert.equal(bot.stateFor(START).exitTriggered, true);
  assert.equal(bot.accounts['5m'].positions.length, 0);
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
    strategyId: HfSampleSwingBot.STRATEGY.id,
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
    historyResetRequestId: 'invented-btc5m-price-rung-ladder-reset-20261216-v2',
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
