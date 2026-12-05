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
  assert.equal(WickReclaimBot.STRATEGY.maxEntryAsk, 0.50);
  assert.equal(WickReclaimBot.STRATEGY.maxEntriesPerWindow, 1);
  assert.equal(WickReclaimBot.STRATEGY.maxReversalsPerWindow, 0);
  assert.match(WickReclaimBot.STRATEGY.entryRule, /completed 5m candles/i);
  assert.match(WickReclaimBot.STRATEGY.entryRule, /opposite outcome side/i);
  assert.match(WickReclaimBot.STRATEGY.exits, /never sells or reverses/i);

  setQuotes(getNow(), { UP: 0.30, DOWN: 0.31 });
  bot.consider('5m', getNow());
  assert.equal(bot.pendingEntry.side, 'DOWN');
  assert.equal(bot.windowTrades[String(market.start)].capturedSignal.signalSide, 'UP');
  assert.equal(bot.accounts['5m'].positions.length, 0);

  const afterLatency = getNow() + 501;
  setNow(afterLatency);
  setQuotes(afterLatency, { UP: 0.30, DOWN: 0.31 });
  bot.consider('5m', afterLatency);
  const position = bot.accounts['5m'].positions[0];
  assert.ok(position);
  assert.equal(position.side, 'DOWN');
  assert.equal(position.signalSide, 'UP');
  assert.equal(position.shares, 100);
  assert.ok(position.entryFees > 0);
  assert.equal(position.fillModel, 'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH');
  assert.equal(position.openedAt, afterLatency);
  assert.equal(position.mark.at, afterLatency);
  assert.equal(position.mark.bid, 0.25);
  assert.equal(bot.windowTrades[String(market.start)].entries, 1);
});

test('saves the signal and waits when the opposite ask is exactly $0.50', () => {
  const { bot, market, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.30, DOWN: 0.50 });
  bot.consider('5m', getNow());
  assert.equal(bot.pendingEntry, null);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  const captured = bot.windowTrades[String(market.start)].capturedSignal;
  assert.equal(captured.signalSide, 'UP');
  assert.equal(captured.entrySide, 'DOWN');
  assert.match(bot.records['5m'].decision.reason, /strictly below \$0\.50/i);
});

test('strict $0.50 gate excludes boundary depth but fills cheaper opposite-side depth', () => {
  const { bot, market, setNow, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.30, DOWN: 0.49 }, { DOWN: 0.25, DOWNSize: 50 });
  bot.records['5m'].quotes.DOWN.asks = [
    { price: 0.49, size: 50 },
    { price: 0.50, size: 1000 },
  ];
  bot.consider('5m', getNow());
  const afterLatency = getNow() + 501;
  setNow(afterLatency);
  setQuotes(afterLatency, { UP: 0.30, DOWN: 0.49 }, { DOWN: 0.25, DOWNSize: 50 });
  bot.records['5m'].quotes.DOWN.asks = [
    { price: 0.49, size: 50 },
    { price: 0.50, size: 1000 },
  ];
  bot.consider('5m', afterLatency);
  const position = bot.accounts['5m'].positions[0];
  assert.equal(position.shares, 50);
  assert.equal(position.side, 'DOWN');
  assert.equal(position.entryPrice, 0.49);
  assert.equal(position.cost, 24.5);
  assert.equal(bot.windowTrades[String(market.start)].entries, 1);
});

test('keeps the first captured signal while price waits and signal later fades', () => {
  const { bot, market, setNow, setSpot, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.30, DOWN: 0.55 });
  bot.consider('5m', getNow());
  const state = bot.windowTrades[String(market.start)];
  assert.equal(state.capturedSignal.signalSide, 'UP');
  assert.equal(state.capturedSignal.entrySide, 'DOWN');
  assert.equal(bot.pendingEntry, null);

  const faded = spotState(getNow());
  faded.historyStatus = 'WAITING';
  setSpot(faded);
  let now = getNow() + 1000;
  setNow(now);
  setQuotes(now, { UP: 0.30, DOWN: 0.49 });
  bot.consider('5m', now);
  assert.equal(state.capturedSignal.signalSide, 'UP');
  assert.equal(bot.pendingEntry.side, 'DOWN');

  now += 501;
  setNow(now);
  setSpot({ ...faded, tickAt: now });
  setQuotes(now, { UP: 0.30, DOWN: 0.49 });
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(bot.accounts['5m'].positions[0].signalSide, 'UP');
});

test('retains a blocked captured signal in the ledger across restart', () => {
  const first = setup();
  first.setQuotes(first.getNow(), { UP: 0.30, DOWN: 0.55 });
  first.bot.consider('5m', first.getNow());
  const saved = {
    strategyId: WickReclaimBot.STRATEGY.id,
    historyResetRequestId: WICK_HISTORY_RESET_REQUEST_ID,
    accounts: first.bot.accounts,
    events: first.bot.events,
    windowTrades: first.bot.windowTrades,
  };
  const second = setup();
  second.bot.restoreLedger(saved);
  second.setQuotes(second.getNow(), { UP: 0.30, DOWN: 0.49 });
  second.bot.consider('5m', second.getNow());
  assert.equal(second.bot.pendingEntry.side, 'DOWN');
  assert.equal(second.bot.windowTrades[String(second.market.start)].capturedSignal.signalSide, 'UP');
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
  assert.equal(original.side, 'DOWN');

  now += 1000; setNow(now);
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 100 });
  bot.consider('5m', now);
  const state = bot.windowTrades[String(market.start)];
  assert.equal(bot.pendingExit, undefined);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].positions[0].id, original.id);
  assert.equal(bot.accounts['5m'].positions[0].side, 'DOWN');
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

  bot.data.resolvedWinner = () => 'DOWN';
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

test('startup archives the previous wick ledger and starts the opposite-side strategy fresh', async () => {
  const { bot } = setup();
  let archived = 0, saved;
  bot.ledgerStore = {
    async archive() { archived += 1; return '/data/archive-wick-v1.json'; },
    async save(payload) { saved = payload; },
  };
  const old = {
    strategyId: 'invented-btc5m-wick-reclaim-v1',
    historyResetRequestId: 'wick-reclaim-fresh-paper-20261205-v1',
    accounts: { '5m': {
      initialCapital: 1500, cash: 1400, positions: [{ id: 'old-open' }],
      history: [{ id: 'old-closed' }], equityCurve: [],
    } },
  };
  assert.equal(await restoreOrResetLedger(bot, old, WickReclaimBot.STRATEGY.id), 'reset');
  assert.equal(archived, 1);
  assert.equal(bot.accounts['5m'].cash, 1500);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.ledgerReset.archivedClosed, 1);
  assert.equal(bot.ledgerReset.archivedOpen, 1);
  assert.equal(saved.historyResetRequestId, WICK_HISTORY_RESET_REQUEST_ID);
});
