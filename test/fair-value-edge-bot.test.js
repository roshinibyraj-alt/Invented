'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const FairValueEdgeBot = require('../fair-value-edge-bot');
const { quote } = require('../calibrated-bot');
const { restoreOrResetLedger } = require('../index');

const START = Math.floor(1_800_000_000_000 / 300_000) * 300_000;

function makeFixture() {
  let now = START;
  const market = {
    id: 'btc-5m-band-martingale-test',
    slug: 'btc-updown-5m-band-martingale-test',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    raw: {},
  };
  const indicator = {
    evaluate: () => ({ status: 'NO_SIGNAL', reason: 'unused by the price-band strategy' }),
    start: () => Promise.resolve(),
    stop: () => {},
    feed: { onTick: () => () => {} },
    snapshot: () => ({ status: 'CONNECTED' }),
  };
  const bot = new FairValueEdgeBot({ now: () => now, indicator, marketData: {} });
  bot.records['5m'].market = market;

  function setBooks({
    upAsk = 0.66, upBid = 0.65, downAsk = 0.66, downBid = 0.65, depth = 10_000,
  } = {}) {
    for (const [side, bestAsk, bestBid] of [
      ['UP', upAsk, upBid], ['DOWN', downAsk, downBid],
    ]) {
      bot.records['5m'].quotes[side] = quote({
        asset_id: market.tokens[side],
        timestamp: now,
        asks: [{ price: String(bestAsk), size: String(depth) }],
        bids: [{ price: String(bestBid), size: String(depth) }],
      }, market, side, now);
    }
  }
  function tick(second, options = {}) {
    now = START + second * 1000;
    setBooks(options);
    bot.consider('5m', now);
    return bot.records['5m'].decision;
  }
  setBooks();
  return { bot, market, tick, setBooks, getNow: () => now };
}

test('strategy metadata states the new paper-only five-entry rules', () => {
  const strategy = FairValueEdgeBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.mode, 'PAPER');
  assert.equal(strategy.entryDelaySeconds, 30);
  assert.equal(strategy.triggerPriceMin, 0.65);
  assert.equal(strategy.triggerPriceMaxExclusive, 0.68);
  assert.equal(strategy.firstEntryShares, 5);
  assert.equal(strategy.maxEntriesPerWindow, 5);
  assert.equal(strategy.stopLossEntries, 2);
  assert.equal(strategy.stopLossBid, 0.36);
  assert.match(strategy.entryRule, /wait 30 seconds/i);
  assert.match(strategy.sizing, /5, 10, 20, 40, then 80/);
  assert.match(strategy.exitRule, /no stop-loss and no take-profit/i);
  assert.doesNotMatch(strategy.entryRule, /probability|edge|cooldown|three-minute/i);
});

test('waits for 30 seconds after open before buying', () => {
  const f = makeFixture();
  f.tick(29);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'ENTRY_DELAY');

  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].entryIndex, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 5);
});

test('trigger band includes $0.65 and excludes $0.68', () => {
  const f = makeFixture();
  f.tick(30, { upAsk: 0.65, downAsk: 0.68 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');

  const blocked = makeFixture();
  blocked.tick(30, { upAsk: 0.68, downAsk: 0.69 });
  assert.equal(blocked.bot.accounts['5m'].positions.length, 0);
  assert.equal(blocked.bot.records['5m'].decision.action, 'WAIT_FOR_PRICE_BAND');
});

test('a tranche requires its full size from asks within the trigger band', () => {
  const plan = FairValueEdgeBot.buildBandBuyPlan({
    asks: [
      { price: '0.65', size: '2' },
      { price: '0.67', size: '3' },
      { price: '0.68', size: '100' },
    ],
  }, { feesEnabled: false }, 100, 5);
  assert.equal(plan.shares, 5);
  assert.deepEqual(plan.fills.map(fill => fill.shares), [2, 3]);

  const incomplete = FairValueEdgeBot.buildBandBuyPlan({
    asks: [{ price: '0.66', size: '4.99' }, { price: '0.68', size: '100' }],
  }, { feesEnabled: false }, 100, 5);
  assert.equal(incomplete, null);
});

test('five entries alternate sides and double to 80 shares, then stop', () => {
  const f = makeFixture();
  for (let i = 0; i < 5; i += 1) f.tick(30 + i);
  const positions = f.bot.accounts['5m'].positions.slice().reverse();
  assert.deepEqual(positions.map(p => p.entryIndex), [1, 2, 3, 4, 5]);
  assert.deepEqual(positions.map(p => p.side), ['UP', 'DOWN', 'UP', 'DOWN', 'UP']);
  assert.deepEqual(positions.map(p => p.initialShares), [5, 10, 20, 40, 80]);
  assert.deepEqual(positions.map(p => p.stopLossBid), [0.36, 0.36, null, null, null]);
  assert.ok(positions.every(p => p.takeProfitPrice == null && p.takeProfitOrderActive === false));
  assert.equal(f.bot.windowSchedules[String(START)].entriesTaken, 5);

  f.tick(36);
  assert.equal(f.bot.accounts['5m'].positions.length, 5);
  assert.equal(f.bot.records['5m'].decision.action, 'MAX_ENTRIES_REACHED');
});

test('each follow-on entry waits for the opposite side', () => {
  const f = makeFixture();
  f.tick(30, { upAsk: 0.66, downAsk: 0.70 });
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  f.tick(31, { upAsk: 0.66, downAsk: 0.70 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.records['5m'].decision.requiredSide, 'DOWN');
  assert.match(f.bot.records['5m'].decision.reason, /waits for DOWN/i);

  f.tick(32, { upAsk: 0.66, downAsk: 0.66 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 10);
});

test('first two entries stop at or below a $0.36 bid using available bid depth', () => {
  const f = makeFixture();
  f.tick(30, { downAsk: 0.70 });
  f.tick(31, { upAsk: 0.70, downAsk: 0.66, downBid: 0.65 });
  const second = f.bot.accounts['5m'].positions.find(p => p.entryIndex === 2);
  assert.ok(second);
  f.tick(32, { upAsk: 0.70, downAsk: 0.66, upBid: 0.35, downBid: 0.35 });
  const first = f.bot.accounts['5m'].history.find(p => p.entryIndex === 1);
  const stoppedSecond = f.bot.accounts['5m'].history.find(p => p.entryIndex === 2);
  assert.ok(first);
  assert.ok(stoppedSecond);
  assert.equal(first.exitReason, '$0.36 stop-loss market sell');
  assert.equal(stoppedSecond.exitReason, '$0.36 stop-loss market sell');
  assert.equal(stoppedSecond.sales[0].price, 0.35);
  assert.ok(Number.isFinite(stoppedSecond.pnl));
});

test('entries three through five have no stop or take-profit even below $0.36', () => {
  const f = makeFixture();
  for (let i = 0; i < 5; i += 1) f.tick(30 + i);
  f.tick(36, { upAsk: 0.70, downAsk: 0.70, upBid: 0.30, downBid: 0.30 });
  const later = f.bot.accounts['5m'].positions.filter(p => p.entryIndex >= 3);
  assert.equal(later.length, 3);
  assert.ok(later.every(p => p.stopLossBid == null && p.takeProfitPrice == null));
  assert.ok(later.every(p => p.status === 'OPEN'));
});

test('there is no old three-minute entry cutoff', () => {
  const f = makeFixture();
  f.tick(30, { downAsk: 0.70 });
  f.tick(181, { upAsk: 0.70, downAsk: 0.66 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].entryIndex, 2);
});

test('permanent reset clears old positions and history once without archiving', async () => {
  const f = makeFixture();
  let persisted;
  let archiveCalled = false;
  f.bot.ledgerStore = {
    async save(value) { persisted = structuredClone(value); },
    async archive() { archiveCalled = true; throw new Error('archive must not be called'); },
  };
  const oldLedger = {
    strategyId: 'invented-btc5m-fair-value-edge-v2',
    historyResetRequestId: 'prior-reset-marker',
    accounts: {
      '5m': {
        initialCapital: 20_000,
        cash: 17_235.42,
        positions: Array.from({ length: 11 }, (_, i) => ({ id: `open-${i}`, side: 'UP', initialShares: 5, cost: 3, entryFees: 0, proceeds: 0 })),
        history: Array.from({ length: 100 }, (_, i) => ({ id: `closed-${i}`, side: 'DOWN', initialShares: 5, cost: 3, entryFees: 0, proceeds: 2 })),
        equityCurve: [],
      },
    },
  };

  assert.equal(await restoreOrResetLedger(f.bot, oldLedger, FairValueEdgeBot.STRATEGY.id), 'reset');
  assert.equal(archiveCalled, false);
  assert.equal(f.bot.accounts['5m'].cash, 20_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.ledgerReset.permanentlyCleared, true);
  assert.equal(f.bot.ledgerReset.clearedClosed, 100);
  assert.equal(f.bot.ledgerReset.clearedOpen, 11);
  assert.equal(f.bot.ledgerReset.initialCapital, 20_000);
  assert.equal(persisted.historyResetRequestId, FairValueEdgeBot.RESET_REQUEST_ID);

  const restarted = makeFixture().bot;
  restarted.ledgerStore = f.bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restarted, persisted, FairValueEdgeBot.STRATEGY.id), 'restored');
  assert.equal(restarted.ledgerReset.requestId, FairValueEdgeBot.RESET_REQUEST_ID);
  assert.equal(restarted.accounts['5m'].positions.length, 0);
  assert.equal(restarted.accounts['5m'].history.length, 0);
  assert.equal(archiveCalled, false);
});
