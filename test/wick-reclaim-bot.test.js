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
    currentCandle: { start: START, open: 1200, high: 1220, low: 1160, close: 1175 },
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
  assert.equal(WickReclaimBot.STRATEGY.maxEntryAsk, 0.30);
  assert.match(WickReclaimBot.STRATEGY.entryRule, /completed 5m candles/i);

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
  assert.equal(bot.windowTrades[String(market.start)].entries, 1);
});

test('waits for ask at or below $0.30 and never opens from price alone', () => {
  const { bot, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.31, DOWN: 0.31 });
  bot.consider('5m', getNow());
  assert.equal(bot.pendingEntry, null);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.match(bot.records['5m'].decision.reason, /waiting for \$0\.30 or lower/i);
});

test('opposite confirmed wick sells at visible bids and permits only one reversal', () => {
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
    currentCandle: { start: START, open: 1130, high: 1200, low: 1100, close: 1120 },
    candles: trendUpCandles(),
  };
  setSpot(opposite);
  now += 1000; setNow(now);
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 100 });
  bot.consider('5m', now);
  assert.equal(bot.pendingExit.heldSide, 'UP');

  now += 501; setNow(now);
  setSpot({ ...opposite, tickAt: now });
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 100 });
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].history[0].status, 'CLOSED_BY_OPPOSITE_WICK');
  assert.equal(bot.windowTrades[String(market.start)].reversals, 1);
  assert.ok(bot.accounts['5m'].history[0].exitFees > 0);

  now += 501; setNow(now);
  setSpot({ ...opposite, tickAt: now });
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 100 });
  bot.consider('5m', now);
  assert.equal(bot.pendingEntry.side, 'DOWN');
  now += 501; setNow(now);
  setSpot({ ...opposite, tickAt: now });
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 100 });
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(bot.windowTrades[String(market.start)].entries, 2);

  const anotherFlip = { ...opposite, price: 1175,
    currentCandle: { start: START, open: 1130, high: 1200, low: 1000, close: 1175 } };
  setSpot(anotherFlip);
  now += 1000; setNow(now);
  setQuotes(now, { UP: 0.30, DOWN: 0.40 }, { DOWN: 0.35 });
  bot.consider('5m', now);
  assert.equal(bot.pendingExit, null);
  assert.equal(bot.accounts['5m'].positions[0].side, 'DOWN');
});

test('partial opposite-signal exits credit net proceeds once and do not reuse unchanged bid depth', () => {
  const { bot, setNow, setSpot, setQuotes, getNow } = setup();
  setQuotes(getNow(), { UP: 0.30, DOWN: 0.30 }, { UP: 0.25 });
  bot.consider('5m', getNow());
  let now = getNow() + 501;
  setNow(now);
  setQuotes(now, { UP: 0.30, DOWN: 0.30 }, { UP: 0.25 });
  bot.consider('5m', now);
  const original = bot.accounts['5m'].positions[0];
  const startingCash = bot.accounts['5m'].cash;

  const opposite = {
    status: 'CONNECTED', historyStatus: 'READY', tickAt: now + 1, price: 1120,
    currentCandle: { start: START, open: 1130, high: 1200, low: 1100, close: 1120 },
    candles: trendUpCandles(),
  };
  setSpot(opposite);
  now += 1000; setNow(now);
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 40 });
  bot.consider('5m', now);
  now += 501; setNow(now);
  setSpot({ ...opposite, tickAt: now });
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 40 });
  bot.consider('5m', now);

  const afterPartial = bot.accounts['5m'].positions[0];
  assert.equal(afterPartial.id, original.id);
  assert.equal(afterPartial.shares, 60);
  assert.equal(afterPartial.sales.length, 1);
  const firstNetProceeds = 40 * 0.35
    - Number((40 * 0.05 * (0.35 * 0.65)).toFixed(5));
  assert.ok(Math.abs(bot.accounts['5m'].cash - (startingCash + firstNetProceeds)) < 1e-8);

  const cashAfterPartial = bot.accounts['5m'].cash;
  now += 501; setNow(now);
  setSpot({ ...opposite, tickAt: now });
  setQuotes(now, { UP: 0.40, DOWN: 0.30 }, { UP: 0.35, UPSize: 40 });
  bot.consider('5m', now);
  assert.equal(afterPartial.shares, 60);
  assert.equal(afterPartial.sales.length, 1);
  assert.equal(bot.accounts['5m'].cash, cashAfterPartial);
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
