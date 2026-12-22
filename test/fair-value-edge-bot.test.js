'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const FairValueEdgeBot = require('../fair-value-edge-bot');
const { quote } = require('../calibrated-bot');
const { restoreOrResetLedger } = require('../index');

const START = Math.floor(1_800_000_000_000 / 300_000) * 300_000;

function makeFixture({ probability = 0.8, upAsk = 0.45, upBid = 0.44 } = {}) {
  let now = START;
  let upProbability = probability;
  let downProbability = 1 - probability;
  const market = {
    id: 'btc-5m-fair-value-test',
    slug: 'btc-updown-5m-fair-value-test',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    raw: {},
  };
  const indicator = {
    evaluate: (_market, at) => ({
      status: 'NO_SIGNAL',
      at,
      reason: 'test probability available without directional status',
      conservativeUpProbability: upProbability,
      conservativeDownProbability: downProbability,
      upProbability,
      downProbability,
      momentumProjection: { velocityUsdPerSecond: 2, beatBufferUsd: 10 },
    }),
    start: () => Promise.resolve(),
    stop: () => {},
    feed: { onTick: () => () => {} },
    snapshot: () => ({ status: 'CONNECTED', latestPrice: 100_100 }),
  };
  const bot = new FairValueEdgeBot({ now: () => now, indicator, marketData: {} });
  bot.records['5m'].market = market;
  bot.openingReferences.set(START, {
    start: START, price: 100_050, at: START, source: 'test-reference',
  });
  let exchangeAt = now;
  function setBooks({
    ask = upAsk,
    bid = upBid,
    downAsk: dnAsk = 1 - upBid,
    downBid: dnBid = 1 - upAsk,
    depth = 10_000,
  } = {}) {
    for (const [side, bestAsk, bestBid] of [
      ['UP', ask, bid],
      ['DOWN', dnAsk, dnBid],
    ]) {
      bot.records['5m'].quotes[side] = quote({
        asset_id: market.tokens[side],
        timestamp: exchangeAt,
        asks: [{ price: String(bestAsk), size: String(depth) }],
        bids: [{ price: String(bestBid), size: String(depth) }],
      }, market, side, now);
    }
  }
  function tick(second, options) {
    now = START + second * 1000;
    exchangeAt = now;
    setBooks(options);
    bot.consider('5m', now);
    return bot.records['5m'].decision;
  }
  function setProbability(up, down = 1 - up) {
    upProbability = up;
    downProbability = down;
  }
  setBooks();
  return { bot, market, tick, setBooks, setProbability, getNow: () => now };
}

test('new strategy uses fair value, variable fractional-Kelly sizing, and explicit exposure caps', () => {
  const strategy = FairValueEdgeBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.version, 3);
  assert.equal(strategy.minimumNetEdge, 0.05);
  assert.equal(strategy.kellyFraction, 0.1);
  assert.equal(strategy.maxStakePerEntryPct, 0.02);
  assert.equal(strategy.maxStakePerWindowPct, 0.05);
  assert.match(strategy.sizing, /Never increase size to recover a loss/);
  assert.match(strategy.entryRule, /no fixed token-price band/);
  assert.match(strategy.exitRule, /25% gain/);
  assert.match(strategy.exitRule, /fee-adjusted entry cost/);
});

test('restored windows and snapshots replace the previous exit-policy label', () => {
  const f = makeFixture();
  const schedule = f.bot.scheduleFor(f.market);
  schedule.exitPolicy = 'trailing stop after 18% peak gain';

  const snapshot = f.bot.snapshot().currentWindow;
  assert.equal(snapshot.exitPolicy, FairValueEdgeBot.STRATEGY.exitRule);
  assert.equal(f.bot.scheduleFor(f.market).exitPolicy, FairValueEdgeBot.STRATEGY.exitRule);
});

test('Kelly size rises with edge but never exceeds entry cap', () => {
  const smallEdge = FairValueEdgeBot.kellyStakeFraction(0.65, 0.60);
  const largerEdge = FairValueEdgeBot.kellyStakeFraction(0.75, 0.60);
  assert.ok(largerEdge > smallEdge);
  assert.ok(largerEdge <= 0.02);
  assert.equal(FairValueEdgeBot.kellyStakeFraction(0.55, 0.60), 0);
});

test('asks above the former $0.50 ceiling can qualify when net edge remains', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.75, upBid: 0.74 });
  f.tick(40);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.75);
  assert.ok(f.bot.accounts['5m'].positions[0].expectedEdge > 0.05);
});

test('does not enter when fee-adjusted edge is below five cents', () => {
  const f = makeFixture({ probability: 0.49, upAsk: 0.45, upBid: 0.44 });
  f.tick(45);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].decision.reason, /needs at least 5¢/);
});

test('a side rearms only after its edge resets, then cumulative window spend remains capped', () => {
  const f = makeFixture({ probability: 0.8, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.setProbability(0.47, 0.53);
  f.tick(40);
  assert.equal(f.bot.windowSchedules[String(START)].triggerStates.UP.armed, true);
  f.setProbability(0.8, 0.2);
  f.tick(50);
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  f.setProbability(0.47, 0.53);
  f.tick(60);
  f.setProbability(0.8, 0.2);
  f.tick(70);
  const schedule = f.bot.windowSchedules[String(START)];
  assert.ok(schedule.windowSpentUsd <= schedule.windowBudgetUsd + 1e-4);
  assert.ok(schedule.windowBudgetUsd <= 1_000);
});

test('same-side re-entry waits 15 seconds after rearming and edge snapshots stay immutable', () => {
  const f = makeFixture({ probability: 0.8, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);

  f.setProbability(0.47, 0.53);
  f.tick(31);
  assert.equal(f.bot.windowSchedules[String(START)].triggerStates.UP.armed, true);

  f.setProbability(0.8, 0.2);
  f.tick(35);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  const decision = f.bot.records['5m'].decision;
  assert.match(decision.reason, /UP same-side cooldown/);
  assert.ok(Math.abs(decision.edgeBySide.UP - 0.35) < 1e-9);
  assert.equal(decision.indicator.conservativeUpProbability, 0.8);
  assert.equal(decision.evaluationAt, START + 35_000);

  f.bot.windowSchedules[String(START)].edgeBySide.UP = -1;
  assert.ok(Math.abs(decision.edgeBySide.UP - 0.35) < 1e-9);

  f.tick(46);
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  const snapshot = f.bot.snapshot().currentWindow.edgeSnapshot;
  assert.equal(snapshot.at, START + 46_000);
  assert.ok(Math.abs(snapshot.edgeBySide.UP - 0.35) < 1e-9);
  assert.equal(snapshot.indicator.conservativeUpProbability, 0.8);
});

test('position exits through visible bids after a trailing giveback and realizes net P&L', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);
  const position = f.bot.accounts['5m'].positions[0];
  assert.ok(position);
  f.tick(40, { ask: 0.72, bid: 0.70 });
  assert.equal(position.trailingActive, true);
  assert.ok(Math.abs(position.trailingStopBid - 0.56) < 1e-9);
  f.tick(50, { ask: 0.57, bid: 0.55 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].status, 'CLOSED_BY_STRATEGY');
  assert.equal(f.bot.accounts['5m'].history[0].exitReason, 'trailing profit protection');
  assert.ok(f.bot.accounts['5m'].history[0].pnl > 0);
});

test('wider trailing stop waits for 25% gain and floors its trigger at fee-adjusted breakeven', () => {
  const f = makeFixture({ probability: 0.95, upAsk: 0.45, upBid: 0.44 });
  f.market.feesEnabled = true;
  f.market.feeSchedule = { rate: 0.25, exponent: 1 };
  f.tick(30);
  const position = f.bot.accounts['5m'].positions[0];
  assert.ok(position);
  const entryCostPerShare = position.totalCost / position.initialShares;

  // A persisted active flag from the old 18% rule must not bypass the new 25% threshold.
  position.trailingActive = true;
  f.tick(40, { ask: 0.58, bid: 0.55 });
  assert.equal(position.trailingActive, false);
  assert.equal(position.trailingStopBid, null);

  f.tick(45, { ask: 0.72, bid: 0.70 });
  assert.equal(position.trailingActive, true);
  assert.ok(position.trailingStopBid > 0.56);
  const netAtStop = position.trailingStopBid
    - 0.25 * position.trailingStopBid * (1 - position.trailingStopBid);
  assert.ok(netAtStop >= entryCostPerShare - 1e-9);

  const stopBid = position.trailingStopBid;
  f.tick(50, { ask: stopBid + 0.01, bid: stopBid });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history[0].exitReason, 'trailing profit protection');
  assert.ok(f.bot.accounts['5m'].history[0].pnl >= -1e-6);
});

test('requested reset archives old history and starts clean at $20,000 exactly once', async () => {
  const store = {
    archived: null,
    saved: null,
    async archive(ledger) {
      this.archived = structuredClone(ledger);
      return '/data/paper-ledger.archive-fair-edge.json';
    },
    async save(ledger) { this.saved = structuredClone(ledger); },
  };
  const previousId = FairValueEdgeBot.STRATEGY.id;
  const prior = {
    strategyId: previousId,
    strategyVersion: 1,
    historyResetRequestId: 'invented-btc5m-fair-value-edge-reset-20261222-v1',
    accounts: { '5m': {
      initialCapital: 20_000,
      cash: 19_500,
      positions: [{
        id: 'legacy-open', strategyId: previousId, side: 'UP',
        initialShares: 100, shares: 100, cost: 50, entryFees: 0, proceeds: 0,
      }],
      history: [{
        id: 'legacy-closed', strategyId: previousId, side: 'DOWN',
        initialShares: 20, shares: 20, cost: 10, entryFees: 0, proceeds: 0, pnl: 2,
      }],
      equityCurve: [{ at: START, equity: 19_500 }],
    } },
    events: [],
    windowSchedules: {},
  };
  const bot = new FairValueEdgeBot({ now: () => START, marketData: {} });
  bot.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(bot, prior, FairValueEdgeBot.STRATEGY.id), 'reset');
  assert.equal(store.archived.accounts['5m'].history.length, 1);
  assert.equal(store.archived.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].initialCapital, 20_000);
  assert.equal(bot.accounts['5m'].cash, 20_000);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.ledgerReset.archivedClosed, 1);
  assert.equal(bot.ledgerReset.archivedOpen, 1);
  assert.equal(bot.ledgerReset.initialCapital, 20_000);
  assert.equal(store.saved.strategyId, FairValueEdgeBot.STRATEGY.id);
  const resetAt = bot.ledgerReset.at;

  const restarted = new FairValueEdgeBot({ now: () => START + 60_000, marketData: {} });
  restarted.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(restarted, store.saved, FairValueEdgeBot.STRATEGY.id), 'restored');
  assert.equal(restarted.ledgerReset.at, resetAt);
  assert.equal(restarted.accounts['5m'].cash, 20_000);
});

test('restart preserves the current window spend limit and trigger state', () => {
  const f = makeFixture();
  const original = f.bot.scheduleFor(f.market);
  original.windowEquity = 18_000;
  original.windowBudgetUsd = 900;
  original.windowSpentUsd = 650;
  original.triggerStates.UP.armed = false;
  original.triggerStates.UP.triggerCount = 3;
  original.triggerStates.UP.lastTriggeredAt = START + 30_000;
  const payload = {
    strategyId: FairValueEdgeBot.STRATEGY.id,
    historyResetRequestId: FairValueEdgeBot.RESET_REQUEST_ID,
    accounts: f.bot.accounts,
    events: [],
    windowSchedules: f.bot.windowSchedules,
    entryDepths: {},
    exitDepths: {},
  };
  const restarted = new FairValueEdgeBot({ now: () => f.getNow(), marketData: {} });
  restarted.restoreLedger(payload);
  const restored = restarted.windowSchedules[String(START)];
  assert.equal(restored.windowBudgetUsd, 900);
  assert.equal(restored.windowSpentUsd, 650);
  assert.equal(restored.triggerStates.UP.armed, false);
  assert.equal(restored.triggerStates.UP.triggerCount, 3);
  assert.equal(restored.triggerStates.UP.lastTriggeredAt, START + 30_000);
});
