'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WickReclaimBot = require('../wick-reclaim-bot');
const { restoreOrResetLedger, WICK_HISTORY_RESET_REQUEST_ID } = require('../index');

const START = 1_800_000_000_000;
const makeMarket = () => ({
  id: `btc-${START}`, slug: `btc-updown-5m-${START}`,
  title: 'Bitcoin Up or Down · 5 minutes', start: START, end: START + 300_000,
  tokens: { UP: `up-${START}`, DOWN: `down-${START}` },
  feesEnabled: true, feeSchedule: { rate: 0.05, exponent: 1 },
  raw: { closed: false, acceptingOrders: true },
});
const prior = (start, open, high, low, close) => ({ start, open, high, low, close });
const trendUpCandles = () => [
  prior(START - 900_000, 900, 950, 850, 900),
  prior(START - 600_000, 900, 1010, 900, 1000),
  prior(START - 300_000, 1000, 1130, 1000, 1120),
];
function spotState(now) {
  return {
    status: 'CONNECTED', historyStatus: 'READY', tickAt: now, price: 1175,
     currentCandle: { start: START, open: 1200, high: 1220, low: 1080, close: 1175 },
    candles: trendUpCandles(),
  };
}
function makeQuote(market, side, now, ask, bid = 0.25, size = 1000) {
  return {
    tokenId: market.tokens[side], bestAsk: ask, bestBid: bid,
    asks: [{ price: ask, size }], bids: [{ price: bid, size }],
    updatedAt: now, exchangeAt: now,
  };
}
function setup() {
  let now = START + 60_000;
  let spot = spotState(now);
  const market = makeMarket();
  const fakeFeed = {
    start() {}, stop() {}, snapshot() { return structuredClone(spot); },
  };
  const data = {
    async getBtcMarket(start) { return { ...market, start, end: start + 300_000 }; },
    async getBook(tokenId) {
      const side = tokenId.startsWith('up-') ? 'UP' : 'DOWN';
      return { asset_id: tokenId, timestamp: now,
        asks: [{ price: side === 'UP' ? 0.30 : 0.35, size: 1000 }],
        bids: [{ price: side === 'UP' ? 0.25 : 0.30, size: 1000 }] };
    },
    async getMarket(id) { return { id, closed: false }; },
    resolvedWinner() { return null; },
  };
  const bot = new WickReclaimBot({ marketData: data, spotFeed: fakeFeed, now: () => now });
  bot.records['5m'].market = market;
  const setNow = value => { now = value; spot = { ...spot, tickAt: value }; };
  const setSpot = value => { spot = structuredClone(value); };
  const setQuotes = (at, prices = {}, bids = {}) => {
    bot.records['5m'].quotes = {
      UP: makeQuote(market, 'UP', at, prices.UP ?? 0.30, bids.UP ?? 0.25, bids.UPSize ?? 1000),
      DOWN: makeQuote(market, 'DOWN', at, prices.DOWN ?? 0.30, bids.DOWN ?? 0.25, bids.DOWNSize ?? 1000),
    };
  };
  return { bot, market, setNow, setSpot, setQuotes, getNow: () => now };
}

test('replaces price-only boxes with a fixed-size wick strategy and waits for post-latency books', () => {
  const { bot, market, setNow, setQuotes, getNow } = setup();
  assert.equal(WickReclaimBot.STRATEGY.baseShares, 100);
  assert.equal(WickReclaimBot.STRATEGY.maxEntryAsk, 0.40);
  assert.equal(WickReclaimBot.STRATEGY.maxEntriesPerWindow, 1);
  assert.equal(WickReclaimBot.STRATEGY.maxReversalsPerWindow, 0);
  assert.match(WickReclaimBot.STRATEGY.entryRule, /completed 5m candles/i);
  assert.match(WickReclaimBot.STRATEGY.exits, /never sells or reverses/i);

  setQuotes(getNow(), { UP: 0.30, DOWN: 0.31 });
  bot.consider('5m', getNow());
  assert.equal(bot.pendingEntry.side, 'UP');
  assert.equal(bot.accounts['5m'].positions.length, 0);

  const afterLatency = getNow() + 501;
  setNow(afterLatency);
  setQuotes(afterLatency, { UP: 0.30, DOWN: 0.31 });
  bot.consider('5m', afterLatency);
  const position = bot.accounts['5m'].positions[0];
  assert.ok(position);
  assert.equal(position.side, 'UP');
  assert.equal(position.shares, 100);
  assert.ok(position.entryFees > 0);
  assert.equal(position.fillModel, 'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH');
  assert.equal(position.openedAt, afterLatency);
  assert.equal(position.mark.at, afterLatency);
  assert.equal(position.mark.bid, 0.25);
  assert.equal(bot.windowTrades[String(market.start)].entries, 1);
});

test('requires the ask to be strictly below $0.40 and never opens from price alone', () => {
  const { bot, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.40, DOWN: 0.40 });
  bot.consider('5m', getNow());
  assert.equal(bot.pendingEntry, null);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.match(bot.records['5m'].decision.reason, /waiting for an ask below \$0\.40/i);
});

test('strict $0.40 gate excludes the boundary level but can fill cheaper visible depth', () => {
  const { bot, market, setNow, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.39, DOWN: 0.41 }, { UP: 0.25, UPSize: 50 });
  bot.records['5m'].quotes.UP.asks = [
    { price: 0.39, size: 50 },
    { price: 0.40, size: 1000 },
  ];
  bot.consider('5m', getNow());
  const afterLatency = getNow() + 501;
  setNow(afterLatency);
  setQuotes(afterLatency, { UP: 0.39, DOWN: 0.41 }, { UP: 0.25, UPSize: 50 });
  bot.records['5m'].quotes.UP.asks = [
    { price: 0.39, size: 50 },
    { price: 0.40, size: 1000 },
  ];
  bot.consider('5m', afterLatency);
  const position = bot.accounts['5m'].positions[0];
  assert.equal(position.shares, 50);
  assert.equal(position.entryPrice, 0.39);
  assert.equal(position.cost, 19.5);
  assert.equal(bot.windowTrades[String(market.start)].entries, 1);
});

test('opposite wick is informational and does not exit or reverse an open position', () => {
  const { bot, market, setNow, setSpot, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.30, DOWN: 0.30 }, { UP: 0.25 });
  bot.consider('5m', getNow());
  let now = getNow() + 501;
  setNow(now);
  setQuotes(now, { UP: 0.30, DOWN: 0.30 }, { UP: 0.25 });
  bot.consider('5m', now);
  const original = bot.accounts['5m'].positions[0];
  assert.equal(original.side, 'UP');

  const opposite = {
    status: 'CONNECTED', historyStatus: 'READY', tickAt: now + 1, price: 1120,
     currentCandle: { start: START, open: 1130, high: 1240, low: 1100, close: 1120 },
    candles: trendUpCandles(),
  };
  setSpot(opposite);
  now += 1000; setNow(now);
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 100 });
  bot.consider('5m', now);
  const state = bot.windowTrades[String(market.start)];
  assert.equal(bot.pendingExit, undefined);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].positions[0].id, original.id);
  assert.equal(bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(bot.accounts['5m'].positions[0].sales.length, 0);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(state.entries, 1);
  assert.equal(state.reversals, 0);
  assert.equal(bot.pendingEntry, null);
  assert.equal(bot.records['5m'].decision.action, 'HOLD');
  assert.match(bot.records['5m'].decision.reason, /does not exit or reverse/i);
});

test('closed trade records actual entry and resolution exit prices with timestamps', async () => {
  const { bot, market, setNow, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.30, DOWN: 0.30 }, { UP: 0.25 });
  bot.consider('5m', getNow());
  let now = getNow() + 501;
  setNow(now);
  setQuotes(now, { UP: 0.30, DOWN: 0.30 }, { UP: 0.25 });
  bot.consider('5m', now);
  const position = bot.accounts['5m'].positions[0];
  const entryAt = position.openedAt;
  assert.equal(position.mark.at, entryAt);
  assert.equal(bot.accounts['5m'].history.length, 0);

  bot.data.resolvedWinner = () => 'UP';
  now = market.end + 1000;
  setNow(now);
  await bot.settle(now);
  const closed = bot.accounts['5m'].history[0];
  assert.ok(closed);
  assert.equal(closed.openedAt, entryAt);
  assert.equal(closed.closedAt, now);
  assert.equal(closed.exitPrice, 1);
  assert.equal(bot.accounts['5m'].positions.length, 0);
});

test('same-strategy restart preserves open position and history without archiving or resetting', async () => {
  const { bot } = setup();
  let archiveCalls = 0;
  let saved;
  bot.ledgerStore = {
    async archive() { archiveCalls += 1; return '/data/should-not-archive.json'; },
    async save(payload) { saved = payload; },
  };
  const open = {
    id: 'open-existing', strategyId: WickReclaimBot.STRATEGY.id,
    side: 'UP', shares: 100, entryPrice: 0.27, openedAt: START + 12_345,
  };
  const closed = {
    id: 'closed-existing', strategyId: WickReclaimBot.STRATEGY.id,
    side: 'DOWN', entryPrice: 0.31, openedAt: START - 10_000,
    exitPrice: 1, closedAt: START - 1_000, pnl: 60,
  };
  const priorLedger = {
    strategyId: WickReclaimBot.STRATEGY.id,
    historyResetRequestId: WICK_HISTORY_RESET_REQUEST_ID,
    ledgerReset: { requestId: WICK_HISTORY_RESET_REQUEST_ID },
    accounts: { '5m': {
      initialCapital: 1500, cash: 1200, positions: [open], history: [closed],
    } },
    windowTrades: { [String(START)]: { windowStart: START, entries: 1, reversals: 0 } },
  };

  assert.equal(await restoreOrResetLedger(bot, priorLedger, WickReclaimBot.STRATEGY.id), 'restored');
  assert.equal(archiveCalls, 0);
  assert.equal(bot.accounts['5m'].cash, 1200);
  assert.deepEqual(bot.accounts['5m'].positions, [open]);
  assert.deepEqual(bot.accounts['5m'].history, [closed]);
  assert.equal(bot.historyResetRequestId, WICK_HISTORY_RESET_REQUEST_ID);
  assert.equal(saved.ledgerReset.requestId, WICK_HISTORY_RESET_REQUEST_ID);
});

test('threshold comparison persists beside the active ledger without changing its reset marker', async () => {
  const { bot, getNow } = setup();
  const resetMarker = { requestId: 'preserve-existing-reset-marker', initialCapital: 1500 };
  let saved;
  bot.ledgerReset = resetMarker;
  bot.historyResetRequestId = resetMarker.requestId;
  bot.ledgerStore = { async save(payload) { saved = payload; } };
  bot.thresholdShadow.ensureState(bot.accounts['5m'], getNow());
  await bot.flushLedger();

  const restored = new WickReclaimBot({
    spotFeed: { start() {}, stop() {}, snapshot: () => ({}) },
  });
  restored.restoreLedger(saved);
  assert.equal(restored.historyResetRequestId, resetMarker.requestId);
  assert.equal(restored.ledgerReset.requestId, resetMarker.requestId);
  assert.equal(restored.thresholdShadow.state.startedAt, getNow());
  assert.equal(restored.accounts['5m'].cash, 1500);
  assert.equal(restored.accounts['5m'].history.length, 0);
  assert.equal(restored.accounts['5m'].positions.length, 0);
});

test('startup archives the prior rotating-box ledger, resets to $1,500, then restores once', async () => {
  const { bot } = setup();
  let archived = 0, saved;
  bot.ledgerStore = {
    async archive() { archived += 1; return '/data/archive-previous.json'; },
    async save(payload) { saved = payload; },
  };
  const old = {
    strategyId: 'invented-btc5m-rotating-boxes-v12',
    historyResetRequestId: 'rotating-boxes-fresh-paper-20261201-v1',
    accounts: { '5m': {
      initialCapital: 1500, cash: 0.00001, positions: [],
      history: Array.from({ length: 119 }, (_, i) => ({ id: `old-${i}` })),
      equityCurve: [],
    } },
  };
  assert.equal(await restoreOrResetLedger(bot, old, WickReclaimBot.STRATEGY.id), 'reset');
  assert.equal(archived, 1);
  assert.equal(bot.accounts['5m'].cash, 1500);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.ledgerReset.archivedClosed, 119);
  assert.equal(bot.ledgerReset.archivedOpen, 0);
  assert.equal(saved.historyResetRequestId, WICK_HISTORY_RESET_REQUEST_ID);

  const restored = new WickReclaimBot({ spotFeed: { start() {}, stop() {}, snapshot: () => ({}) } });
  restored.ledgerStore = bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restored, saved, WickReclaimBot.STRATEGY.id), 'restored');
  assert.equal(archived, 1);
  assert.equal(restored.accounts['5m'].cash, 1500);
  assert.equal(restored.historyResetRequestId, WICK_HISTORY_RESET_REQUEST_ID);
});
