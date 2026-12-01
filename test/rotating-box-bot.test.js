'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const RotatingBoxBot = require('../rotating-box-bot');
const { restoreOrResetLedger, BOX_HISTORY_RESET_REQUEST_ID } = require('../index');

const START = 1_700_000_000_000;
const makeMarket = (start = START) => ({
  id: `btc-${start}`, slug: `btc-updown-5m-${start}`,
  title: 'Bitcoin Up or Down · 5 minutes',
  start, end: start + 300_000, tokens: { UP: `up-${start}`, DOWN: `down-${start}` },
  feesEnabled: true, feeSchedule: { rate: 0.05, exponent: 1 },
  raw: { closed: false, acceptingOrders: true },
});
const makeQuote = (market, side, now, asks, bestAsk = asks[0]?.price ?? null) => ({
  tokenId: market.tokens[side], bestAsk, bestBid: 0.25,
  asks: asks.map(x => ({ ...x })), bids: [{ price: 0.25, size: 1000 }],
  updatedAt: now, exchangeAt: now,
});

function makeBot() {
  let now = START + 1000;
  let winner = null;
  const market = makeMarket();
  const data = {
    async getBtcMarket(start) { return makeMarket(start); },
    async getBook(tokenId) {
      const side = tokenId.startsWith('up-') ? 'UP' : 'DOWN';
      return {
        asset_id: tokenId, timestamp: now,
        asks: [{ price: side === 'UP' ? 0.70 : 0.30, size: 1000 }],
        bids: [{ price: side === 'UP' ? 0.69 : 0.29, size: 1000 }],
      };
    },
    async getMarket(id) { return { ...market, id, winner }; },
    resolvedWinner(value) { return value.winner; },
  };
  const bot = new RotatingBoxBot({ marketData: data, now: () => now });
  bot.records['5m'].market = market;
  const setNow = value => { now = value; };
  const setWinner = value => { winner = value; };
  const setQuotes = (m, at, prices = {}) => {
    const record = bot.records['5m'];
    record.market = m;
    record.quotes = {
      UP: makeQuote(m, 'UP', at, [{ price: prices.UP ?? 0.70, size: 1000 }]),
      DOWN: makeQuote(m, 'DOWN', at, [{ price: prices.DOWN ?? 0.45, size: 1000 }]),
    };
  };
  const enter = (side, price) => {
    const otherSide = side === 'UP' ? 'DOWN' : 'UP';
    const otherPrice = otherSide === 'UP' ? 0.75 : 0.35;
    const firstAt = now;
    setQuotes(market, firstAt, {
      UP: side === 'UP' ? price : otherPrice,
      DOWN: side === 'DOWN' ? price : otherPrice,
    });
    bot.consider('5m', firstAt);
    assert.equal(bot.windowEntries[String(market.start)].status, 'PENDING');
    setNow(firstAt + 501);
    setQuotes(market, now, {
      UP: side === 'UP' ? price : otherPrice,
      DOWN: side === 'DOWN' ? price : otherPrice,
    });
    bot.consider('5m', now);
    return { position: bot.accounts['5m'].positions[0] };
  };
  return { bot, market, setNow, setWinner, setQuotes, enter };
}

test('strategy replaces fractal entries with capped UP/DOWN boxes and one entry per window', () => {
  const { bot } = makeBot();
  assert.equal(RotatingBoxBot.STRATEGY.baseShares, 100);
  assert.deepEqual(RotatingBoxBot.STRATEGY.entryPrices, { UP: 0.70, DOWN: 0.30 });
  assert.equal(RotatingBoxBot.STRATEGY.maxEntriesPerWindow, 1);
  assert.match(RotatingBoxBot.STRATEGY.exits, /official market resolution/i);
  assert.match(RotatingBoxBot.STRATEGY.profitTransfer, /opposite box/i);
  assert.match(RotatingBoxBot.STRATEGY.exits, /no fractal signals, synthetic take-profit, stop-loss/i);
  bot.records['5m'].market = makeMarket();
  bot.records['5m'].quotes = {
    UP: makeQuote(makeMarket(), 'UP', START + 1000, [{ price: 0.70, size: 1000 }]),
    DOWN: makeQuote(makeMarket(), 'DOWN', START + 1000, [{ price: 0.45, size: 1000 }]),
  };
  bot.consider('5m', START + 1000);
  assert.equal(bot.windowEntries[String(START)].side, 'UP');
  assert.equal(bot.windowEntries[String(START)].status, 'PENDING');
});

test('UP and DOWN entries never fill above their hard price caps', () => {
  for (const [side, threshold] of [['UP', 0.70], ['DOWN', 0.30]]) {
    const { bot, market, setNow, setQuotes } = makeBot();
    let now = START + 1000;
    const other = side === 'UP' ? 'DOWN' : 'UP';
    const otherPrice = other === 'UP' ? 0.75 : 0.35;
    const ask = threshold - 0.01;
    setQuotes(market, now, { [side]: ask, [other]: otherPrice });
    bot.consider('5m', now);
    now += 501; setNow(now);
    setQuotes(market, now, { [side]: ask, [other]: otherPrice });
    bot.consider('5m', now);
    const position = bot.accounts['5m'].positions[0];
    assert.ok(position, `${side} should have entered`);
    assert.equal(position.baseShares, 100);
    assert.ok(position.fills.every(fill => fill.price <= threshold));
    assert.ok(position.entryPrice <= threshold);
  }
});

test('both equally qualifying boxes do not cause an arbitrary two-sided entry', () => {
  const { bot, market } = makeBot();
  const now = START + 1000;
  bot.records['5m'].market = market;
  bot.records['5m'].quotes = {
    UP: makeQuote(market, 'UP', now, [{ price: 0.70, size: 1000 }]),
    DOWN: makeQuote(market, 'DOWN', now, [{ price: 0.30, size: 1000 }]),
  };
  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.windowEntries[String(START)].status, 'AVAILABLE');
  assert.match(bot.records['5m'].decision.reason, /qualify equally/i);
});

test('only one box may enter the same window even if the opposite threshold later qualifies', () => {
  const { bot, market, setNow, setQuotes } = makeBot();
  const firstAt = START + 1000;
  setQuotes(market, firstAt, { UP: 0.69, DOWN: 0.45 });
  bot.consider('5m', firstAt);
  setNow(firstAt + 501);
  setQuotes(market, firstAt + 501, { UP: 0.69, DOWN: 0.45 });
  bot.consider('5m', firstAt + 501);
  setNow(firstAt + 5000);
  setQuotes(market, firstAt + 5000, { UP: 0.69, DOWN: 0.29 });
  bot.consider('5m', firstAt + 5000);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].positions[0].side, 'UP');
});

test('boxes alternate, and the next entry waits for the prior official result', async () => {
  const { bot, market, setNow, setWinner, setQuotes, enter } = makeBot();
  const { position } = enter('UP', 0.69);
  assert.ok(position);
  assert.equal(bot.nextBoxToFire, 'DOWN');

  const nextMarket = makeMarket(market.end);
  setNow(nextMarket.start + 1000);
  setQuotes(nextMarket, nextMarket.start + 1000, { UP: 0.69, DOWN: 0.29 });
  bot.consider('5m', nextMarket.start + 1000);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.match(bot.records['5m'].decision.reason, /waiting for the official result/i);

  setWinner('UP');
  setNow(market.end + 1001);
  await bot.settle(market.end + 1001);
  const eligibleAt = nextMarket.start + 2000;
  setNow(eligibleAt);
  setQuotes(nextMarket, eligibleAt, { UP: 0.69, DOWN: 0.29 });
  bot.consider('5m', eligibleAt);
  assert.equal(bot.windowEntries[String(nextMarket.start)].side, 'DOWN');
  assert.ok(bot.boxes.DOWN.pendingProfit > 0);
});

test('a resolved winning DOWN trade transfers net profit to the UP box as next-order value', async () => {
  const { bot, market, setNow, setWinner, enter } = makeBot();
  const { position } = enter('DOWN', 0.30);
  assert.ok(position);
  setWinner('DOWN');
  setNow(market.end + 1001);
  await bot.settle(market.end + 1001);

  const expectedNet = 100 - position.cost - position.entryFees;
  assert.ok(Math.abs(bot.boxes.UP.pendingProfit - expectedNet) < 0.00001);
  assert.equal(bot.boxes.DOWN.wins, 1);
  assert.equal(position.profitTransferredTo, 'UP');
  assert.ok(position.profitTransferred > 0);

  const nextMarket = makeMarket(market.end);
  const nextAt = nextMarket.start + 1000;
  setNow(nextAt);
  bot.records['5m'].market = nextMarket;
  bot.records['5m'].quotes = {
    UP: makeQuote(nextMarket, 'UP', nextAt, [{ price: 0.70, size: 1000 }]),
    DOWN: makeQuote(nextMarket, 'DOWN', nextAt, [{ price: 0.45, size: 1000 }]),
  };
  bot.consider('5m', nextAt);
  assert.equal(bot.windowEntries[String(nextMarket.start)].side, 'UP');
  assert.ok(Math.abs(bot.windowEntries[String(nextMarket.start)].requestedShares
    - (100 + expectedNet / 0.70)) < 0.00001);
  setNow(nextAt + 501);
  bot.records['5m'].quotes = {
    UP: makeQuote(nextMarket, 'UP', nextAt + 501, [{ price: 0.70, size: 1000 }]),
    DOWN: makeQuote(nextMarket, 'DOWN', nextAt + 501, [{ price: 0.45, size: 1000 }]),
  };
  bot.consider('5m', nextAt + 501);
  const compounded = bot.accounts['5m'].positions.find(p => p.windowStart === nextMarket.start);
  assert.ok(compounded.shares > 100);
  assert.ok(Math.abs(compounded.transferredProfitUsed - expectedNet) < 0.00001);
  assert.ok(bot.boxes.UP.pendingProfit < 0.00001);
});

test('a losing resolution does not transfer profit to the opposite box', async () => {
  const { bot, market, setNow, setWinner, enter } = makeBot();
  const { position } = enter('UP', 0.70);
  assert.ok(position);
  setWinner('DOWN');
  setNow(market.end + 1001);
  await bot.settle(market.end + 1001);
  assert.ok(position.pnl < 0);
  assert.equal(bot.boxes.UP.losses, 1);
  assert.equal(bot.boxes.DOWN.pendingProfit, 0);
  assert.equal(position.profitTransferred, 0);
});

test('the reset archives old paper history once, starts at $1,500, and restores after restart', async () => {
  const { bot } = makeBot();
  let archived = 0, saved;
  bot.ledgerStore = {
    async archive() { archived += 1; return '/data/archive-prior-paper-ledger.json'; },
    async save(payload) { saved = payload; },
  };
  const prior = {
    strategyId: 'invented-btc5m-fractal1m-v11',
    accounts: { '5m': { initialCapital: 1500, cash: 1400, positions: [], history: [{ id: 'old-1' }], equityCurve: [] } },
  };
  assert.equal(await restoreOrResetLedger(bot, prior, RotatingBoxBot.STRATEGY.id), 'reset');
  assert.equal(archived, 1);
  assert.equal(bot.accounts['5m'].cash, 1500);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.ledgerReset.archivedClosed, 1);
  assert.equal(bot.ledgerReset.requestId, BOX_HISTORY_RESET_REQUEST_ID);
  assert.equal(saved.historyResetRequestId, BOX_HISTORY_RESET_REQUEST_ID);

  const restored = new RotatingBoxBot({ now: () => START + 1000 });
  restored.ledgerStore = bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restored, saved, RotatingBoxBot.STRATEGY.id), 'restored');
  assert.equal(archived, 1);
  assert.equal(restored.accounts['5m'].cash, 1500);
  assert.equal(restored.historyResetRequestId, BOX_HISTORY_RESET_REQUEST_ID);
});
