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
  let now = START + 1000;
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

test('enters both 200-share legs when each side has full depth within its slippage ceiling', () => {
  const ctx = setup();
  const startingCash = ctx.bot.accounts['5m'].cash;
  ctx.bot.consider('5m', ctx.now);
  const account = ctx.bot.accounts['5m'];
  const state = ctx.bot.windowTrades[String(START)];

  assert.equal(account.positions.length, 2);
  assert.deepEqual(account.positions.map((position) => position.side).sort(), ['DOWN', 'UP']);
  assert.ok(account.positions.every((position) => position.shares === 200));
  assert.equal(state.pairEntryStatus, 'FILLED');
  assert.equal(state.pairEntry.upAveragePrice, 0.48);
  assert.equal(state.pairEntry.downAveragePrice, 0.53);
  assert.equal(state.pairEntry.combinedAveragePrice, 1.01);
  assert.ok(account.cash < startingCash);
  assert.equal(state.takeProfitOrders.UP.limitPrice, 0.75);
  assert.equal(state.takeProfitOrders.DOWN.limitPrice, 0.75);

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
  ctx.bot.consider('5m', ctx.now);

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
  ctx.bot.consider('5m', ctx.now);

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
  ctx.bot.consider('5m', ctx.now);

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
  ctx.bot.consider('5m', ctx.now);

  const state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.pairEntryStatus, 'FILLED');
  assert.equal(state.pairEntry.upAveragePrice, 0.485);
  assert.equal(state.pairEntry.upPriceCeiling, 0.5);
});

test('charges venue fees on both entry and take-profit fills', () => {
  const ctx = setup({ feesEnabled: true });
  ctx.bot.consider('5m', ctx.now);
  const state = ctx.bot.windowTrades[String(START)];
  const positions = ctx.bot.accounts['5m'].positions;
  assert.ok(state.pairEntry.combinedFees > 0);
  assert.ok(positions.every((position) => position.entryFees > 0));

  ctx.advance(1000);
  ctx.setQuote('UP', { bid: 0.76, bidSize: 200 });
  ctx.setQuote('DOWN', { bid: 0.52, bidSize: 500 });
  ctx.bot.consider('5m', ctx.now);
  const closed = ctx.bot.accounts['5m'].history[0];
  assert.equal(closed.status, 'TAKE_PROFIT_FILLED');
  assert.ok(closed.exitFees > 0);
  assert.ok(closed.fees >= closed.entryFees + closed.exitFees - 1e-9);
});

test('first full $0.75 take-profit cancels the other order and holds that leg for resolution', () => {
  const ctx = setup();
  ctx.bot.consider('5m', ctx.now);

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
  assert.equal(account.positions.length, 1);
  assert.equal(account.positions[0].side, 'DOWN');
  assert.equal(account.positions[0].shares, 200);
  assert.equal(account.positions[0].status, 'HOLD_TO_RESOLUTION_AFTER_OPPOSITE_TP');
});

test('limit sells fill only at or above $0.75 and do not reuse a book snapshot', () => {
  const ctx = setup();
  ctx.bot.consider('5m', ctx.now);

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
});

test('remaining shares settle at the official window result when take-profits do not fill', async () => {
  const ctx = setup();
  ctx.bot.consider('5m', ctx.now);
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

test('entry waits until the market window starts and requires synchronized fresh books', () => {
  const ctx = setup();
  ctx.setNow(START - 100);
  ctx.bot.consider('5m', ctx.now);
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);

  ctx.setNow(START + 5000);
  ctx.setQuote('UP');
  ctx.setQuote('DOWN');
  ctx.bot.records['5m'].quotes.DOWN.updatedAt -= 2500;
  ctx.bot.consider('5m', ctx.now);
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
  assert.equal(ctx.bot.windowTrades[String(START)].pairEntryStatus, 'WAITING_FOR_QUOTES');
});

