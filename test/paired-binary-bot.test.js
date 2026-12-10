'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PairedBinaryBot = require('../paired-binary-bot');

const START = 1_800_000_000_000;

function makeQuote(side, now, {
  ask = side === 'UP' ? 0.48 : 0.53,
  askSize = 500,
  asks,
  bid = side === 'UP' ? 0.47 : 0.52,
  bidSize = 500,
  bids,
} = {}) {
  return {
    tokenId: side === 'UP' ? 'up-token' : 'down-token',
    bestAsk: ask,
    bestBid: bid,
    asks: asks || [{ price: ask, size: askSize }],
    bids: bids || [{ price: bid, size: bidSize }],
    updatedAt: now,
    exchangeAt: now,
  };
}

function setup(options = {}) {
  let now = START - 45_000;
  const market = {
    id: 'btc-market-1',
    slug: 'btc-updown-5m-test',
    title: 'BTC Up or Down — test window',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: options.feesEnabled ?? false,
    feeSchedule: options.feesEnabled ? { rate: 0.02, exponent: 1 } : null,
    raw: { acceptingOrders: true, closed: false },
  };
  const data = {
    async getMarket() { return { id: market.id, closed: true }; },
    resolvedWinner() { return 'UP'; },
  };
  const bot = new PairedBinaryBot({ marketData: data, now: () => now });
  bot.accounts['5m'].initialCapital = 5000;
  bot.accounts['5m'].cash = 5000;
  bot.records['5m'].market = market;
  bot.records['5m'].quotes = {
    UP: makeQuote('UP', now, options.up),
    DOWN: makeQuote('DOWN', now, options.down),
  };
  return {
    bot,
    market,
    get now() { return now; },
    setNow(value) {
      now = value;
    },
    setQuote(side, config = {}) {
      bot.records['5m'].quotes[side] = makeQuote(side, now, config);
    },
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

function enterPair(ctx) {
  const state = ctx.bot.windowState(START);
  ctx.bot.tryPairEntry(ctx.bot.records['5m'], ctx.market, state, ctx.now);
}

function openWindow(ctx) {
  ctx.setNow(START + 1000);
  ctx.setQuote('UP');
  ctx.setQuote('DOWN');
  ctx.bot.consider('5m', ctx.now);
}

test('prebuys the upcoming window by T-minus 30 seconds and activates sell orders at open', async () => {
  let now = START - 45_000;
  const priorMarket = {
    id: 'prior-market',
    start: START - 300_000,
    end: START,
    tokens: { UP: 'prior-up', DOWN: 'prior-down' },
    raw: { acceptingOrders: true, closed: false },
  };
  const futureMarket = {
    id: 'future-market',
    slug: 'btc-updown-5m-future',
    title: 'BTC Up or Down · future window',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false,
    raw: { acceptingOrders: true, closed: false },
  };
  const books = {
    'up-token': {
      asset_id: 'up-token', timestamp: now,
      bids: [{ price: 0.47, size: 500 }], asks: [{ price: 0.48, size: 500 }],
    },
    'down-token': {
      asset_id: 'down-token', timestamp: now,
      bids: [{ price: 0.52, size: 500 }], asks: [{ price: 0.53, size: 500 }],
    },
  };
  const marketData = {
    async getBtcMarket(start, windowMs) {
      assert.equal(start, START);
      assert.equal(windowMs, 300_000);
      return futureMarket;
    },
    async getBook(tokenId) { return books[tokenId]; },
    async getMarket() { return { id: futureMarket.id, closed: false }; },
    resolvedWinner() { return null; },
  };
  const bot = new PairedBinaryBot({ marketData, now: () => now });
  bot.records['5m'].market = priorMarket;
  await bot.prepareUpcomingWindow(now);

  const state = bot.windowTrades[String(START)];
  assert.equal(state.pairEntryStatus, 'FILLED');
  assert.equal(state.pairEntry.filledBeforeWindowOpen, true);
  assert.equal(state.pairEntry.filledAt, START - 45_000);
  assert.ok(state.pairEntry.filledAt <= START - 30_000);
  assert.ok(bot.accounts['5m'].positions.every((position) => position.takeProfitOrder.status === 'NOT_PLACED'));

  now = START + 1000;
  bot.records['5m'].market = futureMarket;
  bot.records['5m'].quotes = {
    UP: makeQuote('UP', now),
    DOWN: makeQuote('DOWN', now),
  };
  bot.consider('5m', now);
  assert.equal(state.takeProfitOrders.UP.status, 'OPEN');
  assert.equal(state.takeProfitOrders.DOWN.status, 'OPEN');
  assert.equal(state.takeProfitsActivatedAt, now);
});

test('dollar-budget reinvestment fills the exact net-profit notional across visible asks', () => {
  const plan = PairedBinaryBot.planDollarBudgetPurchase({
    asks: [
      { price: 0.50, size: 50 },
      { price: 0.51, size: 100 },
    ],
    cash: 100,
    maxPrice: 0.52,
    budgetUSD: 44,
    fees: { rate: 0.02, exponent: 1 },
  });
  assert.equal(plan.filled, true);
  assert.ok(plan.cost <= 44);
  assert.ok(44 - plan.cost < 0.00001);
  assert.equal(plan.fills[0].shares, 50);
  assert.ok(plan.fills[1].shares > 0);
  assert.ok(plan.entryFees > 0);
  assert.ok(plan.cost + plan.entryFees <= 100);
});

test('dollar-budget reinvestment waits rather than entering a partial notional', () => {
  const plan = PairedBinaryBot.planDollarBudgetPurchase({
    asks: [{ price: 0.50, size: 50 }],
    cash: 100,
    maxPrice: 0.52,
    budgetUSD: 44,
    fees: { rate: 0, exponent: 1 },
  });
  assert.equal(plan.filled, false);
  assert.equal(plan.cost, 25);
  assert.equal(plan.shortfallUSD, 19);
});

test('enters both 200-share legs when each side has full depth within its slippage ceiling', () => {
  const ctx = setup();
  const startingCash = ctx.bot.accounts['5m'].cash;
  enterPair(ctx);
  const account = ctx.bot.accounts['5m'];
  const state = ctx.bot.windowTrades[String(START)];

  assert.equal(account.positions.length, 2);
  assert.deepEqual(account.positions.map((position) => position.side).sort(), ['DOWN', 'UP']);
  assert.ok(account.positions.every((position) => position.shares === 200));
  assert.equal(state.pairEntryStatus, 'FILLED');
  assert.equal(state.pairEntry.upAveragePrice, 0.48);
  assert.equal(state.pairEntry.downAveragePrice, 0.53);
  assert.equal(state.pairEntry.combinedAveragePrice, 1.01);
  assert.equal(state.pairEntry.filledBeforeWindowOpen, true);
  assert.equal(state.takeProfitOrders.UP.status, 'NOT_PLACED');
  assert.equal(state.takeProfitOrders.DOWN.status, 'NOT_PLACED');
  assert.ok(account.positions.every((position) => position.takeProfitOrder.status === 'NOT_PLACED'));
  assert.ok(account.cash < startingCash);
  assert.equal(state.takeProfitOrders.UP.limitPrice, 0.75);
  assert.equal(state.takeProfitOrders.DOWN.limitPrice, 0.75);

  openWindow(ctx);
  assert.equal(state.takeProfitOrders.UP.status, 'OPEN');
  assert.equal(state.takeProfitOrders.DOWN.status, 'OPEN');
  ctx.bot.consider('5m', ctx.now);
  assert.equal(account.positions.length, 2, 'repeated checks cannot open a second pair');
});

test('allows a combined average above the illustrative $1.01 when each leg is within its own cap', () => {
  const ctx = setup({
    up: {
      ask: 0.48,
      asks: [{ price: 0.48, size: 100 }, { price: 0.50, size: 100 }],
    },
  });
  enterPair(ctx);

  const state = ctx.bot.windowTrades[String(START)];
  assert.equal(ctx.bot.accounts['5m'].positions.length, 2);
  assert.equal(state.pairEntryStatus, 'FILLED');
  assert.equal(state.pairEntry.upAveragePrice, 0.49);
  assert.equal(state.pairEntry.downAveragePrice, 0.53);
  assert.equal(state.pairEntry.combinedAveragePrice, 1.02);
  assert.equal(state.pairEntry.upPriceCeiling, 0.5);
  assert.equal(state.pairEntry.downPriceCeiling, 0.55);
});

test('does not enter one side or partial size when either ask lacks full depth', () => {
  const ctx = setup({ down: { ask: 0.53, askSize: 199, bid: 0.52 } });
  enterPair(ctx);

  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
  assert.equal(ctx.bot.accounts['5m'].cash, 5000);
  assert.equal(ctx.bot.windowTrades[String(START)].pairEntryStatus, 'WAITING_FOR_DEPTH');
});

test('uses depth up to two cents above best ask but rejects depth beyond the per-side cap', () => {
  const ctx = setup({
    up: {
      ask: 0.48,
      asks: [{ price: 0.48, size: 100 }, { price: 0.51, size: 100 }],
    },
  });
  enterPair(ctx);

  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
  assert.equal(ctx.bot.windowTrades[String(START)].pairEntryStatus, 'WAITING_FOR_DEPTH');
  assert.equal(ctx.bot.records['5m'].decision.up.priceCeiling, 0.5);
  assert.equal(ctx.bot.records['5m'].decision.up.visibleShares, 100);
});

test('fills at the one-cent level when enough shares are available there', () => {
  const ctx = setup({
    up: {
      ask: 0.48,
      asks: [{ price: 0.48, size: 100 }, { price: 0.49, size: 100 }],
    },
  });
  enterPair(ctx);

  const state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.pairEntryStatus, 'FILLED');
  assert.equal(state.pairEntry.upAveragePrice, 0.485);
  assert.equal(state.pairEntry.upPriceCeiling, 0.5);
});

test('charges venue fees on both entry and take-profit fills', () => {
  const ctx = setup({ feesEnabled: true });
  enterPair(ctx);
  const state = ctx.bot.windowTrades[String(START)];
  const positions = ctx.bot.accounts['5m'].positions;
  assert.ok(state.pairEntry.combinedFees > 0);
  assert.ok(positions.every((position) => position.entryFees > 0));
  assert.equal(state.takeProfitOrders.UP.status, 'NOT_PLACED');

  openWindow(ctx);
  ctx.advance(1000);
  ctx.setQuote('UP', { bid: 0.76, bidSize: 200 });
  ctx.setQuote('DOWN', { bid: 0.52, bidSize: 500 });
  ctx.bot.consider('5m', ctx.now);
  const closed = ctx.bot.accounts['5m'].history[0];
  assert.equal(closed.status, 'TAKE_PROFIT_FILLED');
  assert.ok(closed.exitFees > 0);
  assert.ok(closed.fees >= closed.entryFees + closed.exitFees - 1e-9);
  const reinvestment = ctx.bot.windowTrades[String(START)].profitReinvestment;
  assert.equal(reinvestment.status, 'FILLED');
  assert.ok(reinvestment.realizedNetProfit > 0);
  assert.ok(reinvestment.entryFees > 0);
  assert.ok(reinvestment.actualNotionalUSD <= reinvestment.realizedNetProfit);
});

test('first full $0.75 take-profit cancels the other order and holds that leg for resolution', () => {
  const ctx = setup();
  enterPair(ctx);

  openWindow(ctx);
  ctx.advance(1000);
  ctx.setQuote('UP', { bid: 0.76, bidSize: 200 });
  ctx.setQuote('DOWN', { bid: 0.52, bidSize: 500 });
  ctx.bot.consider('5m', ctx.now);

  const state = ctx.bot.windowTrades[String(START)];
  const account = ctx.bot.accounts['5m'];
  assert.equal(state.takeProfitWinner, 'UP');
  assert.equal(state.takeProfitOrders.UP.status, 'FILLED');
  assert.equal(state.takeProfitOrders.DOWN.status, 'CANCELLED_AFTER_OPPOSITE_TP');
  assert.equal(account.history.length, 1);
  assert.equal(account.history[0].status, 'TAKE_PROFIT_FILLED');
  assert.equal(account.positions.length, 2);
  const originalOpposite = account.positions.find((position) => position.id === `paired-${START}-DOWN`);
  const reinvestment = account.positions.find((position) => position.triggerStage === 'PROFIT_REINVESTMENT');
  assert.equal(originalOpposite.side, 'DOWN');
  assert.equal(originalOpposite.shares, 200);
  assert.equal(originalOpposite.status, 'HOLD_TO_RESOLUTION_AFTER_OPPOSITE_TP');
  assert.equal(reinvestment.side, 'DOWN');
  assert.ok(reinvestment.cost <= state.profitReinvestment.realizedNetProfit);
  assert.equal(reinvestment.reinvestedProfitUSD, state.profitReinvestment.realizedNetProfit);
  assert.equal(state.profitReinvestment.status, 'FILLED');
  const snapshot = ctx.bot.snapshot();
  assert.equal(snapshot.currentWindow.profitReinvestment.status, 'FILLED');
  assert.equal(snapshot.currentWindow.profitReinvestment.targetSide, 'DOWN');
  assert.equal(snapshot.account.positions.find((position) =>
    position.triggerStage === 'PROFIT_REINVESTMENT').reinvestedProfitUSD,
  state.profitReinvestment.realizedNetProfit);
});

test('DOWN take-profit symmetrically reinvests its positive net profit into UP', () => {
  const ctx = setup();
  enterPair(ctx);
  openWindow(ctx);
  ctx.advance(1000);
  ctx.setQuote('UP', { bid: 0.47, bidSize: 500 });
  ctx.setQuote('DOWN', { bid: 0.76, bidSize: 200 });
  ctx.bot.consider('5m', ctx.now);

  const state = ctx.bot.windowTrades[String(START)];
  const added = ctx.bot.accounts['5m'].positions.find((position) =>
    position.triggerStage === 'PROFIT_REINVESTMENT');
  assert.equal(state.takeProfitWinner, 'DOWN');
  assert.equal(state.profitReinvestment.sourceSide, 'DOWN');
  assert.equal(state.profitReinvestment.targetSide, 'UP');
  assert.equal(state.profitReinvestment.status, 'FILLED');
  assert.equal(added.side, 'UP');
  assert.equal(added.takeProfitOrder.status, 'CANCELLED_AFTER_OPPOSITE_TP');
  assert.ok(added.reinvestedProfitUSD > 0);
  assert.ok(added.cost <= added.reinvestedProfitUSD);
});

test('non-positive net take-profit result does not create an opposite-side add', () => {
  const ctx = setup({ up: { ask: 0.98, bid: 0.97, askSize: 500 } });
  enterPair(ctx);
  openWindow(ctx);
  ctx.advance(1000);
  ctx.setQuote('UP', { bid: 0.76, bidSize: 200 });
  ctx.setQuote('DOWN', { bid: 0.52, bidSize: 500 });
  ctx.bot.consider('5m', ctx.now);

  const state = ctx.bot.windowTrades[String(START)];
  assert.ok(ctx.bot.accounts['5m'].history[0].pnl < 0);
  assert.equal(state.profitReinvestment.status, 'SKIPPED_NO_NET_PROFIT');
  assert.equal(ctx.bot.accounts['5m'].positions.length, 1);
  assert.equal(ctx.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(ctx.bot.accounts['5m'].positions[0].triggerStage, 'PAIRED_ENTRY');
});

test('limit sells fill only at or above $0.75 and do not reuse a book snapshot', () => {
  const ctx = setup();
  enterPair(ctx);

  openWindow(ctx);
  ctx.advance(1000);
  ctx.setQuote('UP', { bid: 0.74, bidSize: 500 });
  ctx.setQuote('DOWN', { bid: 0.52, bidSize: 500 });
  ctx.bot.consider('5m', ctx.now);
  let state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.takeProfitOrders.UP.filledShares, 0);
  assert.equal(state.takeProfitOrders.UP.status, 'OPEN');

  ctx.advance(1000);
  ctx.setQuote('UP', { bid: 0.76, bidSize: 100 });
  ctx.setQuote('DOWN', { bid: 0.52, bidSize: 500 });
  ctx.bot.consider('5m', ctx.now);
  state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.takeProfitOrders.UP.filledShares, 100);
  assert.equal(state.takeProfitOrders.UP.status, 'PARTIAL');
  assert.equal(ctx.bot.accounts['5m'].positions.find((p) => p.side === 'UP').shares, 100);

  ctx.bot.consider('5m', ctx.now);
  assert.equal(state.takeProfitOrders.UP.filledShares, 100, 'same quote cannot be reused');

  ctx.advance(1000);
  ctx.setQuote('UP', { bid: 0.76, bidSize: 200 });
  ctx.setQuote('DOWN', { bid: 0.52, bidSize: 500 });
  ctx.bot.consider('5m', ctx.now);
  assert.equal(state.takeProfitOrders.UP.filledShares, 200);
  assert.equal(state.takeProfitOrders.UP.status, 'FILLED');
  assert.equal(state.takeProfitOrders.DOWN.status, 'CANCELLED_AFTER_OPPOSITE_TP');
  assert.equal(state.profitReinvestment.status, 'FILLED');
});

test('remaining shares settle at the official window result when take-profits do not fill', async () => {
  const ctx = setup();
  enterPair(ctx);
  openWindow(ctx);
  const state = ctx.bot.windowTrades[String(START)];
  ctx.setNow(ctx.market.end + 1000);
  await ctx.bot.settle(ctx.now);

  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
  assert.equal(ctx.bot.accounts['5m'].history.length, 2);
  assert.ok(ctx.bot.accounts['5m'].history.every((position) => position.status === 'RESOLVED'));
  assert.equal(ctx.bot.accounts['5m'].history.find((position) => position.side === 'UP').payout, 200);
  assert.equal(ctx.bot.accounts['5m'].history.find((position) => position.side === 'DOWN').payout, 0);
  assert.equal(state.status, 'RESOLVED');
});

test('window start does not create a late pair when no pre-window pair was secured', () => {
  const ctx = setup();
  ctx.setNow(START - 100);
  ctx.bot.consider('5m', ctx.now);
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);

  ctx.setNow(START + 5000);
  ctx.setQuote('UP');
  ctx.setQuote('DOWN');
  ctx.bot.consider('5m', ctx.now);
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
  assert.equal(ctx.bot.windowTrades[String(START)].pairEntryStatus, 'MISSED_PREWINDOW_DEADLINE');
});

