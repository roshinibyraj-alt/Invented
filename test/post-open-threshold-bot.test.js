'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Bot = require('../post-open-threshold-bot');

const START = 1_800_000_000_000;

function q(side, now, { bid = 0.40, ask = 0.42, bidSize = 500, askSize = 500, bids, asks } = {}) {
  return {
    tokenId: side === 'UP' ? 'up-token' : 'down-token',
    bestBid: bid,
    bestAsk: ask,
    bids: bids || [{ price: bid, size: bidSize }],
    asks: asks || [{ price: ask, size: askSize }],
    updatedAt: now,
    exchangeAt: now,
  };
}

function setup({ feesEnabled = true } = {}) {
  let now = START + 10_000;
  const market = {
    id: 'threshold-market',
    slug: 'btc-threshold-test',
    title: 'BTC Up or Down · threshold test',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled,
    feeSchedule: feesEnabled ? { rate: 0.02, exponent: 1 } : null,
    raw: { acceptingOrders: true, closed: false },
  };
  const marketData = {
    async getMarket() { return { id: market.id, closed: false }; },
    resolvedWinner() { return null; },
  };
  const bot = new Bot({ marketData, now: () => now });
  bot.records['5m'].market = market;
  bot.records['5m'].quotes = {
    UP: q('UP', now),
    DOWN: q('DOWN', now),
  };
  bot.accounts['5m'].initialCapital = 5000;
  bot.accounts['5m'].cash = 5000;
  return {
    bot, market,
    get now() { return now; },
    setNow(value) { now = value; },
    advance(ms) { now += ms; return now; },
    setQuote(side, options = {}) {
      bot.records['5m'].quotes[side] = q(side, now, options);
    },
    consider() { bot.consider('5m', now); },
  };
}

function signalUp(ctx, at = START + 20_000) {
  ctx.setNow(at);
  ctx.setQuote('UP', { bid: 0.81, ask: 0.83 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
}

function restInitialOrder(ctx) {
  signalUp(ctx);
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.80, ask: 0.82 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
  return ctx.bot.windowTrades[String(START)];
}

test('waits through the first minute and locks only the earliest side above 0.80', () => {
  const ctx = setup();
  ctx.setNow(START + 15_000);
  ctx.setQuote('DOWN', { bid: 0.82, ask: 0.84 });
  ctx.consider();
  ctx.setNow(START + 25_000);
  ctx.setQuote('UP', { bid: 0.83, ask: 0.85 });
  ctx.consider();

  const state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.firstSide, 'DOWN');
  assert.equal(state.entryOrder, null);
  assert.equal(state.status, 'FIRST_SIDE_RECORDED');

  ctx.setNow(START + 60_000);
  ctx.setQuote('DOWN', { bid: 0.79, ask: 0.82 });
  ctx.setQuote('UP', { bid: 0.81, ask: 0.83 });
  ctx.consider();
  assert.equal(state.entryOrder.side, 'DOWN');
  assert.equal(state.entryOrder.status, 'RESTING');
  assert.equal(state.entryOrder.limitPrice, 0.70);
});

test('keeps watching after the first minute if no side qualified', () => {
  const ctx = setup();
  ctx.setNow(START + 60_000);
  ctx.consider();
  let state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.phase, 'INITIAL_ENTRY_READY');
  assert.equal(state.entryOrder, null);

  ctx.setNow(START + 80_000);
  ctx.setQuote('DOWN', { bid: 0.81, ask: 0.84 });
  ctx.consider();
  assert.equal(state.firstSide, 'DOWN');
  assert.equal(state.entryOrder.side, 'DOWN');
  assert.equal(state.entryOrder.status, 'RESTING');
});

test('buys immediately at or below 0.70 only when all 200 shares and fees fit', () => {
  const ctx = setup();
  signalUp(ctx);
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', {
    bid: 0.68, ask: 0.69, asks: [{ price: 0.69, size: 200 }],
  });
  ctx.setQuote('DOWN', { bid: 0.20, ask: 0.22 });
  ctx.consider();

  const state = ctx.bot.windowTrades[String(START)];
  const position = ctx.bot.accounts['5m'].positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.shares, 200);
  assert.equal(position.execution, 'IMMEDIATE_MARKETABLE_LIMIT');
  assert.ok(position.entryFees > 0);
  assert.equal(state.entryOrder.status, 'FILLED');
});

test('resting maker limit waits for a full 200-share ask-through without partial entry', () => {
  const ctx = setup();
  const state = restInitialOrder(ctx);

  ctx.setNow(START + 70_000);
  ctx.setQuote('UP', { bid: 0.69, ask: 0.70, asks: [{ price: 0.70, size: 100 }] });
  ctx.consider();
  assert.equal(state.entryOrder.status, 'RESTING');
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);

  ctx.setNow(START + 80_000);
  ctx.setQuote('UP', { bid: 0.68, ask: 0.69, asks: [{ price: 0.69, size: 200 }] });
  ctx.consider();
  assert.equal(state.entryOrder.status, 'FILLED');
  assert.equal(ctx.bot.accounts['5m'].positions.length, 1);
  assert.equal(ctx.bot.accounts['5m'].positions[0].shares, 200);
  assert.equal(ctx.bot.accounts['5m'].positions[0].entryPrice, 0.70);
  assert.equal(ctx.bot.accounts['5m'].positions[0].entryFees, 0);
  assert.equal(ctx.bot.accounts['5m'].positions[0].makerRebateCredited, 0);
});

test('a full market stop charges fees and permits one rearm on either side', () => {
  const ctx = setup();
  const state = restInitialOrder(ctx);
  ctx.setNow(START + 70_000);
  ctx.setQuote('UP', { bid: 0.69, ask: 0.69, asks: [{ price: 0.69, size: 200 }] });
  ctx.consider();

  ctx.setNow(START + 90_000);
  ctx.setQuote('UP', { bid: 0.50, ask: 0.52, bids: [{ price: 0.50, size: 200 }] });
  ctx.consider();
  assert.equal(state.phase, 'WAITING_FOR_REARM_CROSS');
  assert.equal(state.rearmAvailable, true);
  assert.equal(ctx.bot.accounts['5m'].history[0].status, 'STOPPED');
  assert.ok(ctx.bot.accounts['5m'].history[0].exitFees > 0);

  ctx.setNow(START + 100_000);
  ctx.setQuote('DOWN', { bid: 0.82, ask: 0.84 });
  ctx.consider();
  assert.equal(state.rearmSide, 'DOWN');
  assert.equal(state.rearmUsed, true);
  assert.equal(state.rearmCount, 1);
  assert.equal(state.entryOrder.status, 'RESTING');

  ctx.setNow(START + 110_000);
  ctx.setQuote('DOWN', { bid: 0.69, ask: 0.69, asks: [{ price: 0.69, size: 200 }] });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(ctx.bot.accounts['5m'].positions[0].entryCycle, 'REARM');

  ctx.setNow(START + 120_000);
  ctx.setQuote('DOWN', { bid: 0.49, ask: 0.51, bids: [{ price: 0.49, size: 200 }] });
  ctx.consider();
  assert.equal(state.phase, 'STOPPED_NO_REARM');
  assert.equal(ctx.bot.accounts['5m'].history.length, 2);

  ctx.setNow(START + 130_000);
  ctx.setQuote('UP', { bid: 0.85, ask: 0.87 });
  ctx.consider();
  assert.equal(state.entryOrder, null);
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
});

test('take-profit closes at 0.99 but credits the synthetic $1 per share', () => {
  const ctx = setup();
  restInitialOrder(ctx);
  ctx.setNow(START + 70_000);
  ctx.setQuote('UP', { bid: 0.69, ask: 0.69, asks: [{ price: 0.69, size: 200 }] });
  ctx.consider();
  ctx.setNow(START + 90_000);
  ctx.setQuote('UP', { bid: 0.99, ask: 0.995, bids: [{ price: 0.99, size: 200 }] });
  ctx.consider();

  const closed = ctx.bot.accounts['5m'].history[0];
  assert.equal(closed.status, 'TAKE_PROFIT_FILLED');
  assert.equal(closed.proceeds, 200);
  assert.equal(closed.pnl, 60);
  assert.equal(ctx.bot.windowTrades[String(START)].phase, 'COMPLETE_TP');
  assert.equal(ctx.bot.windowTrades[String(START)].rearmAvailable, false);
});

test('unfilled limit expires at window end and no paired pre-window entry remains', () => {
  const ctx = setup();
  const state = restInitialOrder(ctx);
  ctx.setNow(START + 300_000);
  ctx.consider();
  assert.equal(state.entryOrder.status, 'CANCELLED_AT_WINDOW_END');

  const other = setup();
  other.setNow(START + 20_000);
  other.setQuote('UP', { bid: 0.83, ask: 0.85 });
  other.consider();
  assert.equal(other.bot.accounts['5m'].positions.length, 0);
  assert.equal(other.bot.windowTrades[String(START)].entryOrder, null);
  assert.equal(other.bot.windowTrades[String(START)].strategyMode, Bot.STRATEGY.id);
});

test('new strategy keeps identity but archives and resets once on deployment', async () => {
  const { restoreOrResetLedger } = require('../index');
  const oldStrategyId = 'invented-btc5m-paired-binary-tp-v1';
  const oldResetRequestId = 'btc5m-paired-binary-reset-20261210-v2';
  assert.notEqual(Bot.STRATEGY.id, oldStrategyId);
  assert.equal(Bot.PREVIOUS_STRATEGY_ID, oldStrategyId);
  assert.notEqual(Bot.RESET_REQUEST_ID, oldResetRequestId);
  assert.equal(Bot.STARTING_CAPITAL, 5000);

  const ctx = setup();
  let archiveCount = 0;
  let archived = null;
  let saved = null;
  ctx.bot.ledgerStore = {
    async archive(ledger) { archiveCount += 1; archived = structuredClone(ledger); return '/archive/old-ledger.json'; },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: oldStrategyId,
    historyResetRequestId: oldResetRequestId,
    ledgerReset: { requestId: oldResetRequestId },
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4100,
        positions: [{ id: 'old-open', strategyId: oldStrategyId, windowStart: START }],
        history: [{ id: 'old-closed', strategyId: oldStrategyId, pnl: 25 }],
        equityCurve: [],
      },
    },
    events: [],
    windowTrades: {},
  };
  assert.equal(await restoreOrResetLedger(ctx.bot, oldLedger, Bot.STRATEGY.id), 'reset');
  assert.equal(archiveCount, 1);
  assert.equal(archived.accounts['5m'].history.length, 1);
  assert.equal(archived.accounts['5m'].positions.length, 1);
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.equal(saved.accounts['5m'].history.length, 0);
  assert.equal(saved.accounts['5m'].positions.length, 0);

  const restarted = setup().bot;
  restarted.ledgerStore = ctx.bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(archiveCount, 1);
  assert.equal(restarted.accounts['5m'].history.length, 0);
  assert.equal(restarted.historyResetRequestId, Bot.RESET_REQUEST_ID);
});
