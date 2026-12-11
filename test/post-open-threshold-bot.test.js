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

function setup({ feesEnabled = true, executionMode = 'PAPER_TRADING' } = {}) {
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
  if (executionMode === 'PAPER_TRADING') {
    bot.modeCycle.nextTradeWindowStart = START;
  }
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

function replaceCurrentMarket(ctx, start) {
  ctx.market.start = start;
  ctx.market.end = start + Bot.STRATEGY.windowMs;
  ctx.bot.records['5m'].market = ctx.market;
}

function signalUp(ctx, at = START + 20_000) {
  ctx.setNow(at);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
}

function fillInitial(ctx) {
  signalUp(ctx);
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
  return ctx.bot.windowTrades[String(START)];
}

test('waits through the first minute and buys the first side still in the trigger band', () => {
  const ctx = setup();
  ctx.setNow(START + 15_000);
  ctx.setQuote('DOWN', { bid: 0.71, ask: 0.72 });
  ctx.consider();
  ctx.setNow(START + 25_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.consider();

  const state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.firstSide, 'DOWN');
  assert.equal(state.entryOrder, null);
  assert.equal(state.status, 'BAND_SEEN_WAITING_FOR_MINUTE');

  ctx.setNow(START + 60_000);
  ctx.setQuote('DOWN', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.consider();
  assert.equal(state.entryOrder.side, 'DOWN');
  assert.equal(state.entryOrder.status, 'FILLED');
  assert.equal(state.entryOrder.type, 'MARKET_BUY_FOK_NO_PRICE_CAP');
  assert.equal(ctx.bot.accounts['5m'].positions[0].side, 'DOWN');
});

test('shadow simulates the existing entry without changing the paper-trading ledger', () => {
  const ctx = setup({ executionMode: 'SHADOW' });
  signalUp(ctx);
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();

  const state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.executionMode, 'SHADOW');
  assert.equal(ctx.bot.shadowAccount.positions.length, 1);
  assert.equal(ctx.bot.shadowAccount.positions[0].side, 'UP');
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
  assert.equal(ctx.bot.accounts['5m'].cash, 5000);
  assert.ok(state.events.every((event) => event.mode === 'SHADOW'));
});

test('shadow resolution records the simulated result without changing trading cash', async () => {
  const ctx = setup({ executionMode: 'SHADOW' });
  signalUp(ctx);
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
  ctx.bot.data.resolvedWinner = () => 'UP';

  ctx.setNow(START + Bot.STRATEGY.windowMs + 1);
  await ctx.bot.settle(ctx.now);

  assert.equal(ctx.bot.shadowAccount.positions.length, 0);
  assert.equal(ctx.bot.shadowAccount.history.length, 1);
  assert.equal(ctx.bot.shadowAccount.history[0].status, 'RESOLVED');
  assert.ok(ctx.bot.shadowAccount.history[0].pnl > 0);
  assert.equal(ctx.bot.accounts['5m'].cash, 5000);
  assert.equal(ctx.bot.accounts['5m'].history.length, 0);
});

test('a shadow stop trigger with insufficient full-size depth does not count toward the gate', () => {
  const ctx = setup({ executionMode: 'SHADOW' });
  signalUp(ctx);
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();

  ctx.setNow(START + 80_000);
  ctx.setQuote('UP', { bid: 0.30, ask: 0.31, bids: [{ price: 0.30, size: 100 }] });
  ctx.setQuote('DOWN', { bid: 0.41, ask: 0.42, asks: [{ price: 0.42, size: 10_000 }] });
  ctx.consider();

  const state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.stopLossCount, 0);
  assert.equal(state.phase, 'POSITION_OPEN');
  assert.equal(ctx.bot.shadowAccount.positions[0].stopOrder.status, 'WAITING_FOR_STOP_DEPTH');
  assert.equal(ctx.bot.modeCycle.nextTradeWindowStart, null);
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
});

test('two full shadow stops qualify exactly one next paper window, then shadow resumes', () => {
  const ctx = setup({ executionMode: 'SHADOW' });
  signalUp(ctx);
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
  const shadowState = ctx.bot.windowTrades[String(START)];

  ctx.setNow(START + 80_000);
  ctx.setQuote('UP', { bid: 0.30, ask: 0.31, bids: [{ price: 0.30, size: 500 }] });
  ctx.setQuote('DOWN', { bid: 0.41, ask: 0.42, asks: [{ price: 0.42, size: 10_000 }] });
  ctx.consider();
  assert.equal(shadowState.stopLossCount, 1);
  assert.equal(ctx.bot.modeCycle.nextTradeWindowStart, null);

  ctx.setNow(START + 100_000);
  ctx.setQuote('DOWN', { bid: 0.30, ask: 0.31, bids: [{ price: 0.30, size: 10_000 }] });
  ctx.setQuote('UP', { bid: 0.20, ask: 0.22 });
  ctx.consider();
  assert.equal(shadowState.stopLossCount, 2);
  assert.equal(ctx.bot.shadowAccount.history.length, 2);
  assert.equal(ctx.bot.modeCycle.nextTradeWindowStart, START + Bot.STRATEGY.windowMs);
  assert.equal(ctx.bot.accounts['5m'].history.length, 0);
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);

  const tradeStart = START + Bot.STRATEGY.windowMs;
  replaceCurrentMarket(ctx, tradeStart);
  ctx.setNow(tradeStart + 30_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
  const tradeState = ctx.bot.windowTrades[String(tradeStart)];
  assert.equal(tradeState.executionMode, 'PAPER_TRADING');
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);

  ctx.setNow(tradeStart + 60_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72 });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].positions.length, 1);
  assert.equal(ctx.bot.accounts['5m'].positions[0].entryCycle, 'INITIAL');
  assert.equal(ctx.bot.shadowAccount.positions.length, 0);

  ctx.setNow(tradeStart + Bot.STRATEGY.windowMs);
  ctx.consider();
  assert.equal(ctx.bot.modeCycle.activeMode, 'SHADOW');
  assert.equal(ctx.bot.snapshot().executionMode, 'SHADOW');
  assert.equal(tradeState.nextWindowMode, 'SHADOW');

  const followingStart = tradeStart + Bot.STRATEGY.windowMs;
  replaceCurrentMarket(ctx, followingStart);
  ctx.setNow(followingStart + 20_000);
  ctx.consider();
  assert.equal(ctx.bot.windowTrades[String(followingStart)].executionMode, 'SHADOW');
  assert.equal(ctx.bot.modeCycle.nextTradeWindowStart, null);
});

test('asks above $0.73 do not trigger and the bot waits for a fresh in-band ask', () => {
  const ctx = setup();
  ctx.setNow(START + 20_000);
  ctx.setQuote('UP', { bid: 0.74, ask: 0.75 });
  ctx.consider();
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.74, ask: 0.75 });
  ctx.consider();
  let state = ctx.bot.windowTrades[String(START)];
  assert.equal(state.phase, 'WAITING_FOR_FIRST_BAND');
  assert.equal(state.entryOrder, null);

  ctx.setNow(START + 80_000);
  ctx.setQuote('DOWN', { bid: 0.71, ask: 0.72 });
  ctx.consider();
  assert.equal(state.firstSide, 'DOWN');
  assert.equal(state.entryOrder.status, 'FILLED');
  assert.equal(ctx.bot.accounts['5m'].positions[0].side, 'DOWN');
});

test('market FOK sweeps above the trigger band without a price cap and charges fees', () => {
  const ctx = setup();
  signalUp(ctx);
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', {
    bid: 0.71, ask: 0.72, asks: [{ price: 0.72, size: 100 }, { price: 0.75, size: 100 }],
  });
  ctx.setQuote('DOWN', { bid: 0.20, ask: 0.22 });
  ctx.consider();

  const state = ctx.bot.windowTrades[String(START)];
  const position = ctx.bot.accounts['5m'].positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.shares, 200);
  assert.equal(position.execution, 'MARKET_FOK_NO_PRICE_CAP');
  assert.equal(position.entryPrice, 0.735);
  assert.ok(position.entryFees > 0);
  assert.equal(state.entryOrder.status, 'FILLED');
  assert.equal(state.entryOrder.priceCap, null);
});

test('both $0.70 and $0.73 are inclusive trigger-band boundaries', () => {
  for (const boundary of [0.70, 0.73]) {
    const ctx = setup();
    ctx.setNow(START + 60_000);
    ctx.setQuote('UP', { bid: boundary - 0.01, ask: boundary });
    ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
    ctx.consider();
    assert.equal(ctx.bot.accounts['5m'].positions[0].side, 'UP');
    assert.equal(ctx.bot.accounts['5m'].positions[0].entryPrice, boundary);
  }
});

test('market FOK does not assume a partial 200-share entry', () => {
  const ctx = setup();
  signalUp(ctx);
  const state = ctx.bot.windowTrades[String(START)];
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72, asks: [{ price: 0.72, size: 100 }] });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
  assert.equal(state.entryOrder.status, 'WAITING_FOR_FULL_SIZE');
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);

  ctx.setNow(START + 70_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72, asks: [{ price: 0.72, size: 100 }, { price: 0.74, size: 100 }] });
  ctx.consider();
  assert.equal(state.entryOrder.status, 'FILLED');
  assert.equal(ctx.bot.accounts['5m'].positions.length, 1);
  assert.equal(ctx.bot.accounts['5m'].positions[0].shares, 200);
  assert.equal(ctx.bot.accounts['5m'].positions[0].entryPrice, 0.73);
  assert.ok(ctx.bot.accounts['5m'].positions[0].entryFees > 0);
});

test('the opposite side does not enter on a band touch before the initial stop', () => {
  const ctx = setup();
  const state = fillInitial(ctx);
  const initial = ctx.bot.accounts['5m'].positions[0];
  assert.equal(initial.side, 'UP');

  ctx.setNow(START + 90_000);
  ctx.setQuote('UP', { bid: 0.50, ask: 0.52 });
  ctx.setQuote('DOWN', { bid: 0.71, ask: 0.72 });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].positions.length, 1);
  assert.equal(ctx.bot.accounts['5m'].history.length, 0);
  assert.equal(state.oppositeEntryOrder.status, 'WAITING_FOR_STOP');
});

test('the initial $0.30 stop closes with fees and dynamically sizes one opposite recovery buy', () => {
  const ctx = setup();
  const state = fillInitial(ctx);
  ctx.setNow(START + 80_000);
  ctx.setQuote('UP', {
    bid: 0.30, ask: 0.31, bids: [{ price: 0.30, size: 500 }],
  });
  ctx.setQuote('DOWN', {
    bid: 0.41, ask: 0.42, asks: [{ price: 0.42, size: 10_000 }],
  });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].history.length, 1);
  const stopped = ctx.bot.accounts['5m'].history[0];
  assert.equal(stopped.exitReason, 'STOP_LOSS');
  assert.equal(stopped.status, 'STOP_LOSS_FILLED');
  assert.equal(stopped.stopOrder.status, 'FILLED');
  assert.ok(stopped.exitFees > 0);
  const opposite = ctx.bot.accounts['5m'].positions.find((position) => position.entryCycle === 'OPPOSITE');
  assert.ok(opposite);
  assert.equal(opposite.side, 'DOWN');
  assert.ok(opposite.shares > 0);
  assert.notEqual(opposite.shares, 200);
  assert.equal(opposite.execution, 'MARKET_FOK_NO_PRICE_CAP');
  assert.ok(opposite.entryFees > 0);
  assert.equal(opposite.recoveryTargetNetProfit, 10);
  const netAtTp = stopped.pnl + opposite.shares
    * Bot.STRATEGY.takeProfitPaperCreditPerShare - opposite.cost - opposite.entryFees;
  assert.ok(netAtTp >= 10 - 1e-6, `projected window net ${netAtTp} should reach $10`);
  assert.ok(netAtTp < 10.01, `recovery sizing should not overshoot materially: ${netAtTp}`);
  assert.equal(state.oppositeEntryOrder.status, 'FILLED');
  assert.equal(state.flipCount, 1);
});

test('a stop waits for full bid depth before closing or opening the recovery flip', () => {
  const ctx = setup();
  const state = fillInitial(ctx);
  ctx.setNow(START + 80_000);
  ctx.setQuote('UP', {
    bid: 0.30, ask: 0.31, bids: [{ price: 0.30, size: 100 }],
  });
  ctx.setQuote('DOWN', {
    bid: 0.41, ask: 0.42, asks: [{ price: 0.42, size: 10_000 }],
  });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].positions.length, 1);
  assert.equal(ctx.bot.accounts['5m'].history.length, 0);
  assert.equal(ctx.bot.accounts['5m'].positions[0].stopOrder.status, 'WAITING_FOR_STOP_DEPTH');
  assert.notEqual(state.oppositeEntryOrder.status, 'FILLED');

  ctx.setNow(START + 90_000);
  ctx.setQuote('UP', {
    bid: 0.35, ask: 0.36, bids: [{ price: 0.35, size: 500 }],
  });
  ctx.setQuote('DOWN', {
    bid: 0.41, ask: 0.42, asks: [{ price: 0.42, size: 10_000 }],
  });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].positions.length, 1);
  assert.equal(ctx.bot.accounts['5m'].history.length, 1);
  assert.equal(state.oppositeEntryOrder.status, 'FILLED');
});

test('market stop sweeps lower bid levels and includes their fees in realized loss', () => {
  const ctx = setup();
  fillInitial(ctx);
  ctx.setNow(START + 80_000);
  ctx.setQuote('UP', {
    bid: 0.30, ask: 0.31,
    bids: [{ price: 0.30, size: 100 }, { price: 0.29, size: 100 }],
  });
  ctx.setQuote('DOWN', {
    bid: 0.41, ask: 0.42, asks: [{ price: 0.42, size: 10_000 }],
  });
  ctx.consider();
  const stopped = ctx.bot.accounts['5m'].history[0];
  assert.equal(stopped.exitPrice, 0.295);
  assert.ok(stopped.exitFees > 0);
  assert.ok(stopped.pnl < -80);
  assert.equal(ctx.bot.accounts['5m'].positions[0].entryCycle, 'OPPOSITE');
});

test('the recovery flip has the same stop and cannot create a third entry', () => {
  const ctx = setup();
  const state = fillInitial(ctx);
  ctx.setNow(START + 80_000);
  ctx.setQuote('UP', { bid: 0.30, ask: 0.31, bids: [{ price: 0.30, size: 500 }] });
  ctx.setQuote('DOWN', { bid: 0.41, ask: 0.42, asks: [{ price: 0.42, size: 10_000 }] });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].positions.length, 1);
  const flip = ctx.bot.accounts['5m'].positions[0];
  assert.equal(flip.entryCycle, 'OPPOSITE');
  assert.equal(flip.stopLossPrice, 0.30);

  ctx.setNow(START + 100_000);
  ctx.setQuote('DOWN', {
    bid: 0.30, ask: 0.31, bids: [{ price: 0.30, size: 10_000 }],
  });
  ctx.setQuote('UP', { bid: 0.20, ask: 0.22 });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
  assert.equal(ctx.bot.accounts['5m'].history.length, 2);
  assert.equal(state.phase, 'STOPPED_AFTER_FLIP');
  assert.equal(state.flipCount, 1);
  assert.equal(state.oppositeEntryOrder.status, 'FLIP_STOPPED');
});

test('initial take-profit completes the window without opening an opposite position', () => {
  const ctx = setup({ feesEnabled: false });
  const state = fillInitial(ctx);
  ctx.setNow(START + 90_000);
  ctx.setQuote('UP', { bid: 0.99, ask: 1, bids: [{ price: 0.99, size: 200 }] });
  ctx.setQuote('DOWN', { bid: 0.71, ask: 0.72 });
  ctx.consider();
  assert.equal(ctx.bot.accounts['5m'].history.length, 1);
  assert.equal(ctx.bot.accounts['5m'].positions.length, 0);
  assert.equal(state.phase, 'COMPLETE_TP');
  assert.equal(state.oppositeEntryOrder.status, 'CANCELLED_INITIAL_TP');
});

test('take-profit closes at 0.99 but credits the synthetic $1 per share', () => {
  const ctx = setup({ feesEnabled: false });
  const state = fillInitial(ctx);
  ctx.setNow(START + 90_000);
  ctx.setQuote('UP', { bid: 0.99, ask: 0.995, bids: [{ price: 0.99, size: 200 }] });
  ctx.consider();

  const closed = ctx.bot.accounts['5m'].history[0];
  assert.equal(closed.status, 'TAKE_PROFIT_FILLED');
  assert.equal(closed.proceeds, 200);
  assert.equal(closed.pnl, 56);
  assert.equal(state.phase, 'COMPLETE_TP');
  assert.equal(state.initialTakeProfitComplete, true);
  assert.equal(state.oppositeEntryOrder.status, 'CANCELLED_INITIAL_TP');
});

test('unfilled market FOK is canceled at window end and no pre-window entry remains', () => {
  const ctx = setup();
  signalUp(ctx);
  const state = ctx.bot.windowTrades[String(START)];
  ctx.setNow(START + 60_000);
  ctx.setQuote('UP', { bid: 0.71, ask: 0.72, asks: [{ price: 0.72, size: 100 }] });
  ctx.setQuote('DOWN', { bid: 0.18, ask: 0.20 });
  ctx.consider();
  assert.equal(state.entryOrder.status, 'WAITING_FOR_FULL_SIZE');
  ctx.setNow(START + 300_000);
  ctx.consider();
  assert.equal(state.entryOrder.status, 'CANCELLED_AT_WINDOW_END');

  const other = setup();
  other.setNow(START + 20_000);
  other.setQuote('UP', { bid: 0.71, ask: 0.72 });
  other.consider();
  assert.equal(other.bot.accounts['5m'].positions.length, 0);
  assert.equal(other.bot.windowTrades[String(START)].entryOrder, null);
  assert.equal(other.bot.windowTrades[String(START)].strategyMode, Bot.STRATEGY.id);
});

test('new strategy archives and resets to $5,000 once on deployment', async () => {
  const { restoreOrResetLedger } = require('../index');
  const oldStrategyId = Bot.PREVIOUS_STRATEGY_ID;
  const oldResetRequestId = 'btc5m-postopen-070-stop-flip-reset-20261211-v1';
  assert.notEqual(Bot.STRATEGY.id, oldStrategyId);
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
  assert.equal(saved.shadowAccount.initialCapital, 5000);
  assert.equal(saved.shadowAccount.cash, 5000);
  assert.equal(saved.shadowAccount.history.length, 0);
  assert.equal(saved.shadowAccount.positions.length, 0);
  assert.equal(saved.modeCycle.activeMode, 'SHADOW');
  assert.equal(saved.modeCycle.nextTradeWindowStart, null);

  const restarted = setup().bot;
  restarted.ledgerStore = ctx.bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(archiveCount, 1);
  assert.equal(restarted.accounts['5m'].history.length, 0);
  assert.equal(restarted.historyResetRequestId, Bot.RESET_REQUEST_ID);
  assert.equal(restarted.shadowAccount.cash, 5000);
  assert.equal(restarted.modeCycle.activeMode, 'SHADOW');
});
