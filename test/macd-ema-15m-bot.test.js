'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const MacdEma15mBot = require('../macd-ema-15m-bot');
const { calculateEmaCrossovers } = require('../macd-ema-indicator');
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

test('every crossover enters a full 300 shares and profitable full-depth reversal opens the new side', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.4, bid: 0.39 }),
    DOWN: quoteFor('down-token', now, { ask: 0.5, bid: 0.49 }),
  };
  const schedule = bot.scheduleFor(market);

  const first = bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);
  assert.equal(first.status, 'TRADED');
  assert.equal(bot.accounts['15m'].positions[0].side, 'UP');
  assert.equal(bot.accounts['15m'].positions[0].shares, 300);
  assert.equal(bot.accounts['15m'].positions[0].signalCandle.source, 'BINANCE_SPOT_1M');

  record.quotes.UP = quoteFor('up-token', now, { ask: 0.51, bid: 0.5 });
  const reversal = bot.executeSignal(record, market, schedule, makeSignal('DOWN', now + 1), now);
  assert.equal(reversal.status, 'TRADED');
  assert.equal(bot.accounts['15m'].history.length, 1);
  assert.equal(bot.accounts['15m'].history[0].side, 'UP');
  assert.equal(bot.accounts['15m'].history[0].pnl, 30);
  assert.equal(bot.accounts['15m'].history[0].exitReason, 'PROFITABLE_FULL_DEPTH_EMA_CROSSOVER');
  assert.equal(bot.accounts['15m'].positions[0].side, 'DOWN');
  assert.equal(bot.accounts['15m'].positions[0].shares, 300);
});

test('every crossover enters the new side while an unprofitable opposite position remains open', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.4, bid: 0.39 }),
    DOWN: quoteFor('down-token', now, { ask: 0.5, bid: 0.49 }),
  };
  const schedule = bot.scheduleFor(market);
  bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);

  record.quotes.UP = quoteFor('up-token', now, { ask: 0.4, bid: 0.3 });
  const reversal = bot.executeSignal(record, market, schedule, makeSignal('DOWN', now + 1), now);
  assert.equal(reversal.status, 'TRADED');
  assert.deepEqual(bot.accounts['15m'].positions.map(position => position.side).sort(), ['DOWN', 'UP']);
  assert.equal(bot.accounts['15m'].history.length, 0);
  assert.equal(reversal.details.retainedOppositePositions[0].status, 'NOT_NET_PROFITABLE');
});

test('every crossover still enters when visible bid depth cannot close the opposite position', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.4, bid: 0.39 }),
    DOWN: quoteFor('down-token', now, { ask: 0.5, bid: 0.49 }),
  };
  const schedule = bot.scheduleFor(market);
  bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);

  record.quotes.UP = quoteFor('up-token', now, { ask: 0.51, bid: 0.5, bidSize: 299 });
  const reversal = bot.executeSignal(record, market, schedule, makeSignal('DOWN', now + 1), now);
  assert.equal(reversal.status, 'TRADED');
  assert.deepEqual(bot.accounts['15m'].positions.map(position => position.side).sort(), ['DOWN', 'UP']);
  assert.equal(bot.accounts['15m'].history.length, 0);
  assert.equal(reversal.details.retainedOppositePositions[0].status, 'FULL_DEPTH_UNAVAILABLE');
});

test('a later crossover adds another position even when the signal side is already held', () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  const market = makeMarket(now);
  const record = bot.records['15m'];
  record.market = market;
  record.quotes = {
    UP: quoteFor('up-token', now, { ask: 0.4, bid: 0.3 }),
    DOWN: quoteFor('down-token', now, { ask: 0.5, bid: 0.49 }),
  };
  const schedule = bot.scheduleFor(market);
  bot.executeSignal(record, market, schedule, makeSignal('UP', now), now);
  bot.executeSignal(record, market, schedule, makeSignal('DOWN', now + 1), now);

  const repeatedUp = bot.executeSignal(record, market, schedule, makeSignal('UP', now + 2), now);
  assert.equal(repeatedUp.status, 'TRADED');
  assert.equal(bot.accounts['15m'].positions.filter(position => position.side === 'UP').length, 2);
  assert.equal(bot.accounts['15m'].positions.reduce((sum, position) => sum + position.shares, 0), 900);
});

test('approved reset permanently clears confirmed history without archiving and restores $10,000 once', async () => {
  const now = 1_800_000_900_000;
  const bot = new MacdEma15mBot({ now: () => now, feed: emptyFeed(), marketData: {} });
  let saved = null;
  let archiveClearCalls = 0;
  bot.ledgerStore = {
    async permanentlyClearArchives() { archiveClearCalls += 1; return 2; },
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
  assert.equal(archiveClearCalls, 1);
  assert.equal(saved.accounts['15m'].initialCapital, 10_000);
  assert.equal(saved.accounts['15m'].cash, 10_000);
  assert.deepEqual(saved.accounts['15m'].positions, []);
  assert.deepEqual(saved.accounts['15m'].history, []);
  assert.equal(saved.ledgerReset.clearedClosed, 987);
  assert.equal(saved.ledgerReset.clearedOpen, 1);
  assert.equal(saved.ledgerReset.clearedArchives, 2);
  assert.equal(saved.historyResetRequestId, MacdEma15mBot.RESET_REQUEST_ID);

  const restarted = new MacdEma15mBot({ now: () => now + 1, feed: emptyFeed(), marketData: {} });
  restarted.ledgerStore = bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restarted, saved, MacdEma15mBot.STRATEGY.id), 'restored');
  assert.equal(archiveClearCalls, 1);
  assert.equal(restarted.accounts['15m'].cash, 10_000);
});

test('reset refuses to delete when the live ledger no longer matches confirmed counts', async () => {
  const bot = new MacdEma15mBot({ feed: emptyFeed(), marketData: {} });
  let clearCalls = 0;
  bot.ledgerStore = {
    async permanentlyClearArchives() { clearCalls += 1; return 0; },
    async save() { assert.fail('must not write after reset count drift'); },
  };
  const changedLedger = {
    strategyId: MacdEma15mBot.PREVIOUS_STRATEGY_IDS[0],
    accounts: { '5m': {
      cash: 19_000,
      positions: [{ id: 'still-open' }],
      history: Array.from({ length: 979 }, (_, index) => ({ id: `closed-${index}` })),
    } },
  };
  await assert.rejects(
    restoreOrResetLedger(bot, changedLedger, MacdEma15mBot.STRATEGY.id),
    /changed since reset confirmation/,
  );
  assert.equal(clearCalls, 0);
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
