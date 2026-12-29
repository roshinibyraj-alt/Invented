'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const MacdEma15mBot = require('../macd-ema-15m-bot');
const { calculateEmaCrossovers } = require('../macd-ema-indicator');
const { compactDashboardState } = require('../server');
const PaperLedgerStore = require('../paper-ledger-store');
const { restoreOrResetLedger } = require('../index');

const ONE_MINUTE = 60_000;

function makeCandles(closes) {
  const firstStart = 1_800_000_000_000;
  return closes.map((close, index) => ({
    start: firstStart + index * ONE_MINUTE,
    end: firstStart + (index + 1) * ONE_MINUTE,
    open: close,
    high: close,
    low: close,
    close,
    closeAt: firstStart + (index + 1) * ONE_MINUTE - 1,
    volume: 12 + index,
    source: 'BINANCE_SPOT_1M',
    receivedAt: firstStart + (index + 1) * ONE_MINUTE,
    status: 'CLOSED',
  }));
}

function emptyFeed() {
  return {
    status: 'CONNECTED',
    historyStatus: 'READY',
    lastMessageAt: null,
    reconnectCount: 0,
    error: null,
    candles: [],
    currentCandle: null,
    async start() {},
    stop() {},
  };
}

function makeMarket(now) {
  return {
    id: 'market-15m',
    slug: `btc-updown-15m-${Math.floor((now - 60_000) / 1000)}`,
    title: 'BTC Up or Down — 15 minutes',
    start: now - 60_000,
    end: now + 14 * 60_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false,
    raw: { acceptingOrders: true, closed: false },
  };
}

function quoteFor(tokenId, now, {
  ask = 0.4,
  askSize = 300,
  bid = 0.39,
  bidSize = 300,
} = {}) {
  return {
    tokenId,
    bestAsk: ask,
    bestBid: bid,
    asks: [{ price: ask, size: askSize }],
    bids: [{ price: bid, size: bidSize }],
    updatedAt: now,
    exchangeAt: now,
  };
}

function makeSignal(side, at) {
  return {
    id: `test-${side}-${at}`,
    side,
    entryType: 'CROSSOVER',
    audit: {
      source: 'BINANCE_SPOT_1M',
      interval: '1m',
      candleStart: at - ONE_MINUTE,
      candleEnd: at,
      candleCloseAt: at - 1,
      feedReceivedAt: at,
      candle: { open: 100, high: 101, low: 99, close: 100.5, volume: 10 },
      fastPeriod: 9,
      slowPeriod: 21,
      emaFast: side === 'UP' ? 101 : 99,
      emaSlow: 100,
      previousEmaFast: side === 'UP' ? 99 : 101,
      previousEmaSlow: 100,
      signal: side === 'UP' ? 'BUY' : 'SELL',
      side,
      detectedAt: at,
      initialization: MacdEma15mBot.STRATEGY.emaInitialization,
    },
    createdAt: at,
    expiresAt: at + 30_000,
  };
}

function shiftCandlesToSignalEnd(candles, targetSignalEnd, signalSide = 'BUY') {
  const row = calculateEmaCrossovers(candles).find(candle => candle.signal === signalSide);
  assert.ok(row, `test data needs a ${signalSide} EMA crossover`);
  const delta = Number(targetSignalEnd) - Number(row.signalAt);
  return candles.map(candle => ({
    ...candle,
    start: candle.start + delta,
    end: candle.end + delta,
    closeAt: candle.closeAt + delta,
    receivedAt: candle.receivedAt + delta,
  }));
}

test('9/21 EMA crossover waits for warm-up and marks closed-candle direction', () => {
  const risingThenFalling = [
    ...Array(30).fill(100),
    102, 104, 106, 108, 110, 112,
    108, 104, 100, 96, 92, 88, 84, 80, 76, 72, 68, 64,
  ];
  const candles = makeCandles(risingThenFalling);
  const rows = calculateEmaCrossovers(candles);
  assert.equal(rows.slice(0, 20).every(row => row.emaSlow == null), true);
  assert.equal(rows.some(row => row.signal === 'BUY' && row.signalSide === 'UP'), true);
  assert.equal(rows.some(row => row.signal === 'SELL' && row.signalSide === 'DOWN'), true);
  assert.equal(rows.filter(row => row.signalSide).at(-1).signalSide, 'DOWN');
});

test('a crossover candle closing exactly when a 15-minute market opens belongs to that market', () => {
  const marketStart = 1_800_000_900_000;
  const now = marketStart + 10_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(now),
    start: marketStart,
    end: marketStart + 15 * 60_000,
  };
  bot.records['15m'].market = market;
  const schedule = bot.scheduleFor(market);
  const candles = shiftCandlesToSignalEnd(
    makeCandles([...Array(30).fill(100), 102, 104, 106]),
    marketStart,
  );
  bot.feed.candles = candles;
  const signalRow = calculateEmaCrossovers(candles).find(row => row.signal === 'BUY');
  schedule.lastProcessedCandleStart = signalRow.start - ONE_MINUTE;

  bot.enqueueCrossovers(schedule, market, now);
  assert.equal(schedule.pendingSignals.length, 1);
  assert.equal(schedule.pendingSignals[0].audit.candleEnd, marketStart);
  assert.equal(schedule.pendingSignals[0].side, 'UP');
});

test('each new 15-minute window waits 2 minutes, then buys the EMA signal side at its capped ask', () => {
  const marketStart = 1_800_000_900_000;
  let now = marketStart - 1_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(marketStart + 1_000),
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  };
  const record = bot.records['15m'];
  record.market = market;
  const candles = shiftCandlesToSignalEnd(
    makeCandles([...Array(30).fill(100), 102, 104, 106, 108]),
    marketStart - 4 * ONE_MINUTE,
  );
  bot.feed.candles = candles;

  now = marketStart + 1_000;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.35, bid: 0.34 }),
    DOWN: quoteFor('down-token', now, { ask: 0.58, bid: 0.57 }),
  };
  bot.consider('15m', now);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.windowSchedules[String(marketStart)].lastDecision.status, 'ENTRY_DELAY');
  assert.equal(bot.snapshot().currentWindow.entryDelayRemainingSeconds, 119);

  now = marketStart + 2 * ONE_MINUTE;
  record.quotes.UP = quoteFor('up-token', now, { ask: 0.35, bid: 0.34 });
  record.quotes.DOWN = quoteFor('down-token', now, { ask: 0.58, bid: 0.57 });
  bot.consider('15m', now);
  const account = bot.accounts['15m'];
  const schedule = bot.windowSchedules[String(marketStart)];
  assert.equal(account.positions.length, 1);
  assert.equal(account.positions[0].side, 'UP');
  assert.equal(account.positions[0].signalSide, 'UP');
  assert.equal(account.positions[0].signalAsk, 0.35);
  assert.equal(account.positions[0].shares, 300);
  assert.equal(account.positions[0].entryPrice, 0.35);
  assert.equal(account.positions[0].entryMaxPrice, 0.35);
  assert.equal(schedule.lastDecision.status, 'TRADED');
  assert.equal(account.positions[0].signalCandle.trigger, 'WINDOW_OPEN_ACTIVE_BIAS');
  assert.equal(account.positions[0].signalCandle.signalTriggerMaxAsk, 0.35);
  assert.equal(account.positions[0].signalCandle.entrySide, 'UP');
  assert.equal(schedule.entriesOpened, 1);
  assert.equal(schedule.signalEvents[0].entryType, 'WINDOW_OPEN_BIAS');
  assert.equal(schedule.lastDecision.status, 'TRADED');

  now += 1_000;
  bot.consider('15m', now);
  assert.equal(account.positions.length, 1);
  assert.equal(schedule.entriesOpened, 1);
});

test('same-side entry requires full 300-share depth at or below the $0.35 cap', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: {
      ...quoteFor('up-token', now, { ask: 0.35, bid: 0.34 }),
      asks: [{ price: 0.35, size: 200 }, { price: 0.36, size: 100 }],
    },
    DOWN: quoteFor('down-token', now, { ask: 0.95, bid: 0.94 }),
  };
  const schedule = bot.scheduleFor(market);
  const signal = { ...makeSignal('UP', now), initialEntryCandidate: true, expiresAt: market.end };
  schedule.pendingSignals.push(signal);

  bot.processPendingSignals(record, market, schedule, now);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.match(schedule.lastDecision.reason, /full 300-share UP buy is not available at or below \$0\.35/i);
  assert.equal(schedule.pendingSignals.length, 1);

  record.quotes.UP = {
    ...quoteFor('up-token', now, { ask: 0.35, bid: 0.34 }),
    asks: [{ price: 0.35, size: 300 }, { price: 0.36, size: 1000 }],
  };
  bot.processPendingSignals(record, market, schedule, now);
  assert.equal(schedule.pendingSignals.length, 0);
  const outcome = schedule.signalEvents.at(-1).outcome;
  assert.equal(outcome.status, 'TRADED');
  assert.equal(outcome.signalSide, 'UP');
  assert.equal(outcome.signalAsk, 0.35);
  assert.equal(outcome.entrySide, 'UP');
  assert.equal(outcome.entryPriceCap, 0.35);
  assert.equal(bot.accounts['15m'].positions[0].entryPrice, 0.35);
  assert.equal(bot.accounts['15m'].positions[0].shares, 300);
  assert.equal(bot.accounts['15m'].positions[0].entryMaxPrice, 0.35);
  const compact = compactDashboardState(bot.snapshot());
  assert.equal(compact.strategy.signalTriggerMaxAsk, 0.35);
  assert.equal(compact.strategy.entryPriceCap, 0.35);
  assert.equal(compact.strategy.entryWindowStartsAfterSecondsElapsed, 120);
  assert.equal(compact.strategy.entryDelaySeconds, 120);
  assert.equal(compact.currentWindow.entryDelaySeconds, 120);
  assert.equal(compact.currentWindow.entryDelayRemainingSeconds, 60);
  assert.equal(compact.currentWindow.entriesAllowed, false);
  assert.equal(compact.currentWindow.entryPriceCap, 0.35);
  assert.equal(compact.accounts['15m'].positions[0].signalAsk, 0.35);
  assert.equal(compact.accounts['15m'].positions[0].entrySide, 'UP');
});

test('opening-bias waits through the window for full same-side depth after the signal ask qualifies', () => {
  const marketStart = 1_800_000_900_000;
  let now = marketStart - 1_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(marketStart + 1_000),
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  };
  const record = bot.records['15m'];
  record.market = market;
  bot.feed.candles = shiftCandlesToSignalEnd(
    makeCandles([...Array(30).fill(100), 102, 104, 106, 108]),
    marketStart - ONE_MINUTE,
  );

  now = marketStart + 1_000;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.35, bid: 0.34 }),
    DOWN: {
      ...quoteFor('down-token', now, { ask: 0.58, bid: 0.57 }),
      asks: [{ price: 0.58, size: 150 }],
    },
  };
  bot.consider('15m', now);
  const schedule = bot.windowSchedules[String(marketStart)];
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(schedule.entriesOpened, 0);
  assert.equal(schedule.pendingSignals.length, 1);
  assert.equal(schedule.pendingSignals[0].expiresAt, market.end);
  assert.equal(schedule.lastDecision.status, 'ENTRY_DELAY');

  now = marketStart + 8 * ONE_MINUTE;
  record.quotes.UP = quoteFor('up-token', now, { ask: 0.35, bid: 0.34 });
  record.quotes.DOWN = quoteFor('down-token', now, { ask: 0.58, bid: 0.57 });
  bot.consider('15m', now);

  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].shares, 300);
  assert.equal(bot.accounts['15m'].positions[0].side, 'UP');
  assert.equal(bot.accounts['15m'].positions[0].entryPrice, 0.35);
  assert.equal(schedule.pendingSignals.length, 0);
  assert.equal(schedule.entriesOpened, 1);
  const dashboardState = compactDashboardState(bot.snapshot());
  assert.equal(dashboardState.strategy.signalTriggerMaxAsk, 0.35);
  assert.equal(dashboardState.strategy.entryPriceCap, 0.35);
  assert.equal(dashboardState.strategy.initialEntryMaxPrice, 0.35);
  assert.equal(dashboardState.strategy.entryMaxPrice, 0.35);
  assert.equal(dashboardState.strategy.exitAfterFilledCrossover, true);
  assert.equal(dashboardState.accounts['15m'].positions[0].entryMaxPrice, 0.35);
  assert.equal(dashboardState.accounts['15m'].positions[0].signalSide, 'UP');
  assert.equal(dashboardState.accounts['15m'].positions[0].entrySide, 'UP');
});

test('opposite crossover replaces a waiting opening signal and each entry buys its signal side', () => {
  const marketStart = 1_800_000_900_000;
  let now = marketStart - 1_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(marketStart + 1_000),
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  };
  const record = bot.records['15m'];
  record.market = market;
  bot.feed.candles = shiftCandlesToSignalEnd(
    makeCandles([...Array(30).fill(100), 102, 104, 106, 108, 80, 60, 40, 20, 10, 5, 2]),
    marketStart - ONE_MINUTE,
  );

  now = marketStart + 1_000;
  record.quotes = {
    UP: quoteFor('up-token', now - 4_000, { ask: 0.40, bid: 0.39 }),
    DOWN: quoteFor('down-token', now, { ask: 0.60, bid: 0.59 }),
  };
  bot.consider('15m', now);
  const schedule = bot.windowSchedules[String(marketStart)];
  assert.equal(schedule.pendingSignals.length, 1);
  assert.equal(schedule.lastDecision.status, 'ENTRY_DELAY');

  now = marketStart + 3 * ONE_MINUTE + 1_000;
  record.quotes.UP = quoteFor('up-token', now, { ask: 0.40, bid: 0.39 });
  record.quotes.DOWN = quoteFor('down-token', now, { ask: 0.60, bid: 0.59 });
  bot.consider('15m', now);

  assert.equal(schedule.pendingSignals.length, 1);
  assert.equal(schedule.pendingSignals[0].side, 'DOWN');
  assert.equal(schedule.pendingSignals[0].initialEntryCandidate, true);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(schedule.signalEvents.some(event =>
    event.entryType === 'WINDOW_OPEN_BIAS'
      && event.outcome?.status === 'INITIAL_ENTRY_SIGNAL_SUPERSEDED'), true);

  now = marketStart + 8 * ONE_MINUTE;
  record.quotes.UP = quoteFor('up-token', now, { ask: 0.40, bid: 0.39 });
  record.quotes.DOWN = quoteFor('down-token', now, { ask: 0.35, bid: 0.34 });
  bot.consider('15m', now);

  assert.equal(schedule.pendingSignals.length, 0);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].side, 'DOWN');
  assert.equal(bot.accounts['15m'].positions[0].signalSide, 'DOWN');
  assert.equal(bot.accounts['15m'].positions[0].entryPrice, 0.35);
  assert.equal(bot.accounts['15m'].positions[0].entryMaxPrice, 0.35);

  now += 1_000;
  record.quotes.UP = quoteFor('up-token', now, { ask: 0.60, bid: 0.59 });
  record.quotes.DOWN = quoteFor('down-token', now, { ask: 0.35, bid: 0.34 });
  const blockedCross = bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);
  assert.equal(blockedCross.waiting, true);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].side, 'DOWN');

  record.quotes.UP = quoteFor('up-token', now, { ask: 0.35, bid: 0.34 });
  const laterCross = bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);
  assert.equal(laterCross.status, 'TRADED');
  assert.equal(bot.accounts['15m'].positions[0].side, 'UP');
  assert.equal(bot.accounts['15m'].positions[0].entryPrice, 0.35);
  assert.equal(bot.accounts['15m'].positions[0].entryMaxPrice, 0.35);
  assert.equal(bot.accounts['15m'].history.length, 1);
  assert.equal(bot.accounts['15m'].history[0].side, 'DOWN');
  assert.equal(bot.accounts['15m'].history[0].pnl, -3);
  assert.equal(bot.accounts['15m'].history[0].exitReason, 'FULL_DEPTH_EMA_CROSSOVER_AFTER_ENTRY');
});

test('a held-side bid at or below 10 cents triggers a full-depth stop and retries when depth is short', () => {
  const marketStart = 1_800_000_900_000;
  let now = marketStart + 1_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(marketStart + 60_000),
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  };
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.35, bid: 0.34 }),
    DOWN: quoteFor('down-token', now, { ask: 0.66, bid: 0.65 }),
  };
  const schedule = bot.scheduleFor(market);
  const entry = bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);
  assert.equal(entry.status, 'TRADED');
  assert.equal(bot.accounts['15m'].positions[0].side, 'UP');
  assert.equal(bot.accounts['15m'].positions[0].stopLossBid, 0.10);

  now += 1_000;
  record.quotes.UP = quoteFor('up-token', now, { ask: 0.12, bid: 0.11, bidSize: 300 });
  bot.consider('15m', now);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].stopLossTriggeredAt, null);

  now += 1_000;
  record.quotes.UP = quoteFor('up-token', now, { ask: 0.11, bid: 0.10, bidSize: 100 });
  bot.consider('15m', now);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].stopLossState, 'WAITING_FOR_FULL_DEPTH');
  assert.equal(bot.accounts['15m'].positions[0].stopLossTriggerBid, 0.10);

  now += 1_000;
  record.quotes.UP = quoteFor('up-token', now, { ask: 0.09, bid: 0.08, bidSize: 300 });
  bot.consider('15m', now);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.accounts['15m'].history.length, 1);
  assert.equal(bot.accounts['15m'].history[0].status, 'STOPPED');
  assert.equal(bot.accounts['15m'].history[0].exitReason, 'STOP_LOSS_BID_AT_OR_BELOW_0_10');
  assert.equal(bot.accounts['15m'].history[0].exitPrice, 0.08);
  assert.equal(bot.accounts['15m'].history[0].pnl, -81);
  assert.equal(bot.accounts['15m'].history[0].stopLossState, 'FILLED');

  const compact = compactDashboardState(bot.snapshot());
  assert.equal(compact.strategy.stopLossBid, 0.10);
  assert.equal(compact.accounts['15m'].wins, 0);
  assert.equal(compact.accounts['15m'].losses, 1);
  assert.equal(compact.accounts['15m'].history[0].stopLossState, 'FILLED');
});

test('a boundary crossover is counted as the opening entry only once', () => {
  const marketStart = 1_800_000_900_000;
  let now = marketStart - 1_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(marketStart + 1_000),
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  };
  const record = bot.records['15m'];
  record.market = market;
  const candles = shiftCandlesToSignalEnd(
    makeCandles([...Array(30).fill(100), 102, 104, 106, 108]),
    marketStart,
  );
  bot.feed.candles = candles;
  now = marketStart + 2 * ONE_MINUTE;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.35, bid: 0.34 }),
    DOWN: quoteFor('down-token', now, { ask: 0.58, bid: 0.57 }),
  };

  bot.consider('15m', now);
  const schedule = bot.windowSchedules[String(marketStart)];
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].side, 'UP');
  assert.equal(schedule.entriesOpened, 1);
  assert.equal(schedule.signalEvents.filter(event => event.outcome?.status === 'TRADED').length, 1);
  assert.equal(schedule.signalEvents.filter(event => event.entryType === 'CROSSOVER').length, 0);
});

test('a stale closed candle cannot carry an old EMA bias into a new window', () => {
  const marketStart = 1_800_000_900_000;
  let now = marketStart - 1_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(marketStart + 1_000),
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  };
  const record = bot.records['15m'];
  record.market = market;
  bot.feed.candles = shiftCandlesToSignalEnd(
    makeCandles([...Array(30).fill(100), 102, 104, 106, 108]),
    marketStart - 6 * ONE_MINUTE,
  );
  now = marketStart + 1_000;
  record.quotes = {
    UP: quoteFor('up-token', now),
    DOWN: quoteFor('down-token', now, { ask: 0.58, bid: 0.57 }),
  };

  bot.consider('15m', now);
  const schedule = bot.windowSchedules[String(marketStart)];
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(schedule.openBiasStatus, 'STALE_CLOSED_CANDLE_BIAS');
  assert.equal(schedule.windowOpenBiasProcessed, true);
});

test('a running deployment does not backfill an opening-bias buy mid-window', () => {
  const marketStart = 1_800_000_900_000;
  let now = marketStart + 2 * ONE_MINUTE;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(now),
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  };
  const record = bot.records['15m'];
  record.market = market;
  bot.feed.candles = shiftCandlesToSignalEnd(
    makeCandles([...Array(30).fill(100), 102, 104, 106, 108]),
    marketStart - 4 * ONE_MINUTE,
  );
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.42, bid: 0.41 }),
    DOWN: quoteFor('down-token', now, { ask: 0.58, bid: 0.57 }),
  };

  bot.consider('15m', now);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.windowSchedules[String(marketStart)].windowOpenBiasProcessed, true);
  assert.equal(bot.windowSchedules[String(marketStart)].entriesOpened, 0);
});

test('same-version restart keeps the original activation time for window-open entries', () => {
  const marketStart = 1_800_000_900_000;
  const activatedAt = marketStart - 5 * ONE_MINUTE;
  const saved = {
    strategyId: MacdEma15mBot.STRATEGY.id,
    historyResetRequestId: MacdEma15mBot.RESET_REQUEST_ID,
    strategyVersion: MacdEma15mBot.STRATEGY.version,
    strategyActivatedAt: activatedAt,
    accounts: { '15m': {
      initialCapital: 10_000,
      cash: 10_000,
      positions: [],
      history: [],
      equityCurve: [],
    } },
    events: [],
    windowSchedules: {},
    tradeSequence: 0,
  };
  const restarted = new MacdEma15mBot({
    now: () => marketStart + 2 * ONE_MINUTE,
    feed: emptyFeed(),
    marketData: {},
  });
  restarted.restoreLedger(saved);
  const schedule = restarted.scheduleFor({
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  });
  assert.equal(restarted.strategyActivatedAt, activatedAt);
  assert.equal(schedule.windowOpenBiasProcessed, false);
});

test('a strategy-version deployment does not backfill the already-open window', () => {
  const marketStart = 1_800_000_900_000;
  const now = marketStart + 2 * ONE_MINUTE;
  const saved = {
    strategyId: MacdEma15mBot.STRATEGY.id,
    historyResetRequestId: MacdEma15mBot.RESET_REQUEST_ID,
    strategyVersion: MacdEma15mBot.STRATEGY.version - 1,
    strategyActivatedAt: marketStart - 15 * ONE_MINUTE,
    accounts: { '15m': {
      initialCapital: 10_000,
      cash: 10_000,
      positions: [],
      history: [],
      equityCurve: [],
    } },
    events: [],
  };
  const restarted = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  restarted.restoreLedger(saved);
  const schedule = restarted.scheduleFor({
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  });
  assert.equal(restarted.strategyActivatedAt, now);
  assert.equal(schedule.windowOpenBiasProcessed, true);
});

test('strategy version change cancels pending old signals without resetting the paper ledger', () => {
  const now = 1_800_000_900_000;
  const marketStart = now - ONE_MINUTE;
  const pending = {
    ...makeSignal('UP', now - 1_000),
    entryType: 'WINDOW_OPEN_BIAS',
    initialEntryCandidate: true,
    expiresAt: now + ONE_MINUTE,
  };
  const saved = {
    strategyId: MacdEma15mBot.STRATEGY.id,
    historyResetRequestId: MacdEma15mBot.RESET_REQUEST_ID,
    strategyVersion: MacdEma15mBot.STRATEGY.version - 1,
    strategyActivatedAt: now - 15 * ONE_MINUTE,
    accounts: { '15m': {
      initialCapital: 10_000,
      cash: 9_700,
      positions: [{ id: 'existing-position', side: 'UP', shares: 300 }],
      history: [{ id: 'existing-trade', pnl: 12 }],
      equityCurve: [{ at: now - 1, equity: 10_012 }],
    } },
    events: [],
    windowSchedules: {
      [String(marketStart)]: {
        windowStart: marketStart,
        lastProcessedCandleStart: marketStart - ONE_MINUTE,
        windowOpenBiasProcessed: true,
        signalEvents: [{ ...pending, outcome: { status: 'SIGNAL_DETECTED' } }],
        pendingSignals: [pending],
        entriesOpened: 0,
        exitsClosed: 0,
      },
    },
    tradeSequence: 8,
    ledgerReset: { requestId: MacdEma15mBot.RESET_REQUEST_ID, initialCapital: 10_000 },
  };
  const restarted = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  restarted.restoreLedger(saved);

  const schedule = restarted.windowSchedules[String(marketStart)];
  assert.deepEqual(restarted.accounts['15m'].positions, saved.accounts['15m'].positions);
  assert.deepEqual(restarted.accounts['15m'].history, saved.accounts['15m'].history);
  assert.equal(restarted.accounts['15m'].cash, 9_700);
  assert.equal(restarted.ledgerReset.requestId, MacdEma15mBot.RESET_REQUEST_ID);
  assert.equal(schedule.pendingSignals.length, 0);
  assert.equal(schedule.signalEvents.at(-1).outcome.status, 'STRATEGY_VERSION_CHANGED');
});

test('a crossover older than its freshness window is logged but never traded', () => {
  const marketStart = 1_800_000_900_000;
  const now = marketStart + 3 * ONE_MINUTE;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = {
    ...makeMarket(now),
    start: marketStart,
    end: marketStart + 15 * ONE_MINUTE,
  };
  const record = bot.records['15m'];
  record.market = market;
  const schedule = bot.scheduleFor(market);
  const signalEnd = marketStart + ONE_MINUTE;
  const candles = shiftCandlesToSignalEnd(
    makeCandles([...Array(30).fill(100), 102, 104, 106]),
    signalEnd,
  );
  bot.feed.candles = candles;
  const signalRow = calculateEmaCrossovers(candles).find(row => row.signal === 'BUY');
  schedule.lastProcessedCandleStart = signalRow.start - ONE_MINUTE;

  bot.enqueueCrossovers(schedule, market, now);
  assert.equal(schedule.pendingSignals.length, 1);
  assert.ok(schedule.pendingSignals[0].expiresAt < now);
  bot.processPendingSignals(record, market, schedule, now);
  assert.equal(schedule.pendingSignals.length, 0);
  assert.equal(schedule.lastDecision.status, 'STALE_SIGNAL_SKIPPED');
  assert.equal(bot.accounts['15m'].positions.length, 0);
});

test('EMA crossover ignores forming candles and does not create a cross across a missing minute', () => {
  const candles = makeCandles([...Array(30).fill(100), 102, 104, 106]);
  candles.at(-1).status = 'FORMING';
  const formingFiltered = calculateEmaCrossovers(candles);
  assert.equal(formingFiltered.at(-1).start, candles.at(-2).start);

  const withGap = makeCandles([...Array(30).fill(100), 102, 104, 106]);
  withGap.at(-1).start += ONE_MINUTE;
  const rows = calculateEmaCrossovers(withGap);
  assert.equal(rows.at(-1).signal, null);
});

test('a filled crossover-side entry closes positions on the other side even at a loss', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.35, bid: 0.30 }),
    DOWN: quoteFor('down-token', now, { ask: 0.35, bid: 0.34 }),
  };
  const schedule = bot.scheduleFor(market);

  const first = bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);
  assert.equal(first.status, 'TRADED');
  assert.equal(bot.accounts['15m'].positions[0].side, 'UP');
  assert.equal(bot.accounts['15m'].positions[0].shares, 300);
  assert.equal(bot.accounts['15m'].positions[0].signalCandle.source, 'BINANCE_SPOT_1M');

  const reversal = bot.executeSignal(record, market, schedule, makeSignal('DOWN', now + 1), now);
  assert.equal(reversal.status, 'TRADED');
  assert.equal(bot.accounts['15m'].history.length, 1);
  assert.equal(bot.accounts['15m'].history[0].side, 'UP');
  assert.equal(bot.accounts['15m'].history[0].pnl, -15);
  assert.equal(bot.accounts['15m'].history[0].exitReason, 'FULL_DEPTH_EMA_CROSSOVER_AFTER_ENTRY');
  assert.equal(bot.accounts['15m'].positions[0].side, 'DOWN');
  assert.equal(bot.accounts['15m'].positions[0].shares, 300);
});

test('a crossover does not exit the old position if the full same-side buy cannot fill', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.35, bid: 0.30 }),
    DOWN: quoteFor('down-token', now, { ask: 0.60, bid: 0.59 }),
  };
  const schedule = bot.scheduleFor(market);
  const first = bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);
  assert.equal(first.status, 'TRADED');
  assert.equal(bot.accounts['15m'].positions[0].side, 'UP');

  record.quotes.DOWN = {
    ...quoteFor('down-token', now, { ask: 0.35, bid: 0.34 }),
    asks: [{ price: 0.35, size: 299 }],
  };
  const reversal = bot.executeSignal(record, market, schedule, makeSignal('DOWN', now + 1), now);
  assert.equal(reversal.waiting, true);
  assert.deepEqual(bot.accounts['15m'].positions.map(position => position.side), ['UP']);
  assert.equal(bot.accounts['15m'].history.length, 0);
});

test('every crossover still enters when visible bid depth cannot close the opposite position', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.35, bid: 0.34, bidSize: 299 }),
    DOWN: quoteFor('down-token', now, { ask: 0.35, bid: 0.34, bidSize: 299 }),
  };
  const schedule = bot.scheduleFor(market);
  bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);

  record.quotes.DOWN = quoteFor('down-token', now, { ask: 0.35, bid: 0.30, bidSize: 299 });
  const reversal = bot.executeSignal(record, market, schedule, makeSignal('DOWN', now + 1), now);
  assert.equal(reversal.status, 'TRADED');
  assert.deepEqual(bot.accounts['15m'].positions.map(position => position.side).sort(), ['DOWN', 'UP']);
  assert.equal(bot.accounts['15m'].history.length, 0);
  assert.equal(reversal.details.retainedOppositePositions[0].status, 'FULL_DEPTH_UNAVAILABLE');
});

test('repeated crossovers can accumulate same-side opposite entries', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.35, bid: 0.30, bidSize: 299 }),
    DOWN: quoteFor('down-token', now, { ask: 0.35, bid: 0.30, bidSize: 299 }),
  };
  const schedule = bot.scheduleFor(market);
  bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);
  bot.executeSignal(record, market, schedule, makeSignal('DOWN', now + 1), now);

  const repeatedUp = bot.executeSignal(record, market, schedule, makeSignal('UP', now + 2), now);
  assert.equal(repeatedUp.status, 'TRADED');
  assert.equal(bot.accounts['15m'].positions.filter(position => position.side === 'UP').length, 2);
  assert.equal(bot.accounts['15m'].positions.filter(position => position.side === 'DOWN').length, 1);
  assert.equal(bot.accounts['15m'].positions.reduce((sum, position) => sum + position.shares, 0), 900);
});

test('approved legacy strategy reset archives history and restores $10,000 once', async () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  let archived = null;
  let saved = null;
  let archiveCalls = 0;
  bot.ledgerStore = {
    async archive(ledger) {
      archiveCalls += 1;
      archived = structuredClone(ledger);
      return '/data/legacy-ledger.archive.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: MacdEma15mBot.PREVIOUS_STRATEGY_IDS[0],
    accounts: { '5m': {
      initialCapital: 20_000,
      cash: 19_000,
      positions: [{ id: 'old-open' }],
      history: Array.from({ length: 987 }, (_, index) => ({ id: `old-${index}` })),
      equityCurve: [],
    } },
  };
  assert.equal(await restoreOrResetLedger(bot, oldLedger, MacdEma15mBot.STRATEGY.id), 'reset');
  assert.equal(archiveCalls, 1);
  assert.equal(archived.accounts['5m'].history.length, 987);
  assert.equal(archived.accounts['5m'].positions.length, 1);
  assert.equal(saved.accounts['15m'].initialCapital, 10_000);
  assert.equal(saved.accounts['15m'].cash, 10_000);
  assert.deepEqual(saved.accounts['15m'].positions, []);
  assert.deepEqual(saved.accounts['15m'].history, []);
  assert.equal(saved.ledgerReset.permanentlyCleared, false);
  assert.equal(saved.ledgerReset.archivedClosed, 987);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'legacy-ledger.archive.json');
  assert.equal(saved.historyResetRequestId, MacdEma15mBot.RESET_REQUEST_ID);

  const restarted = new MacdEma15mBot({ now: () => now + 1, feed: emptyFeed(), marketData: {} });
  restarted.ledgerStore = bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restarted, saved, MacdEma15mBot.STRATEGY.id), 'restored');
  assert.equal(archiveCalls, 1);
  assert.equal(restarted.accounts['15m'].cash, 10_000);
});

test('same-strategy reset archives active history, resets to $10,000, and restores only once', async () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  let archived = null;
  let saved = null;
  let archiveCalls = 0;
  bot.ledgerStore = {
    async archive(ledger) {
      archiveCalls += 1;
      archived = structuredClone(ledger);
      return '/data/ledger.json.archive-ema-20261227.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: MacdEma15mBot.STRATEGY.id,
    historyResetRequestId: MacdEma15mBot.PREVIOUS_RESET_REQUEST_ID,
    accounts: { '15m': {
      initialCapital: 10_000,
      cash: 9_500,
      positions: [{ id: 'open-position' }],
      history: Array.from({ length: 4 }, (_, index) => ({ id: `old-${index}` })),
      equityCurve: [{ at: now - 1, equity: 9_500 }],
    } },
    events: [{ at: now - 1, message: 'old event' }],
    windowSchedules: {},
    tradeSequence: 12,
  };

  assert.equal(await restoreOrResetLedger(bot, oldLedger, MacdEma15mBot.STRATEGY.id), 'reset');
  assert.equal(archiveCalls, 1);
  assert.equal(archived.accounts['15m'].history.length, 4);
  assert.equal(archived.accounts['15m'].positions.length, 1);
  assert.equal(saved.accounts['15m'].initialCapital, 10_000);
  assert.equal(saved.accounts['15m'].cash, 10_000);
  assert.deepEqual(saved.accounts['15m'].positions, []);
  assert.deepEqual(saved.accounts['15m'].history, []);
  assert.equal(saved.ledgerReset.permanentlyCleared, false);
  assert.equal(saved.ledgerReset.archivedClosed, 4);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'ledger.json.archive-ema-20261227.json');
  assert.equal(saved.historyResetRequestId, MacdEma15mBot.RESET_REQUEST_ID);

  const restarted = new MacdEma15mBot({ now: () => now + 1, feed: emptyFeed(), marketData: {} });
  restarted.ledgerStore = bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restarted, saved, MacdEma15mBot.STRATEGY.id), 'restored');
  assert.equal(archiveCalls, 1);
  assert.equal(restarted.accounts['15m'].cash, 10_000);
  assert.deepEqual(restarted.accounts['15m'].history, []);
});

test('archive-and-reset does not require a stale exact trade count confirmation', async () => {
  const bot = new MacdEma15mBot({ feed: emptyFeed(), marketData: {} });
  let archived = null;
  let saved = null;
  bot.ledgerStore = {
    async archive(ledger) {
      archived = structuredClone(ledger);
      return '/data/ema-paper-ledger.archive-current.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const changedLedger = {
    strategyId: MacdEma15mBot.PREVIOUS_STRATEGY_IDS[0],
    accounts: { '5m': {
      cash: 19_000,
      positions: [{ id: 'still-open' }],
      history: Array.from({ length: 979 }, (_, index) => ({ id: `closed-${index}` })),
    } },
  };
  assert.equal(await restoreOrResetLedger(bot, changedLedger, MacdEma15mBot.STRATEGY.id), 'reset');
  assert.equal(archived.accounts['5m'].history.length, 979);
  assert.equal(archived.accounts['5m'].positions.length, 1);
  assert.equal(saved.accounts['15m'].initialCapital, 10_000);
  assert.equal(saved.accounts['15m'].cash, 10_000);
  assert.deepEqual(saved.accounts['15m'].history, []);
  assert.deepEqual(saved.accounts['15m'].positions, []);
  assert.equal(saved.ledgerReset.permanentlyCleared, false);
  assert.equal(saved.ledgerReset.archivedClosed, 979);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
});

test('permanent archive clearing removes only ledger archive files', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ema-ledger-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'paper-ledger.json');
  const archiveA = `${filePath}.archive-old-1.json`;
  const archiveB = `${filePath}.archive-old-2.json`;
  const unrelated = path.join(directory, 'other.json');
  await Promise.all([
    fs.writeFile(archiveA, '{}'),
    fs.writeFile(archiveB, '{}'),
    fs.writeFile(unrelated, '{}'),
  ]);
  const store = new PaperLedgerStore(filePath);
  assert.equal(await store.permanentlyClearArchives(), 2);
  await assert.rejects(fs.access(archiveA));
  await assert.rejects(fs.access(archiveB));
  await fs.access(unrelated);
});
