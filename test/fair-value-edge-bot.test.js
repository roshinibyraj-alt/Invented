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

test('new strategy uses fair value, fixed shares, and explicit exposure caps', () => {
  const strategy = FairValueEdgeBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.version, 8);
  assert.equal(strategy.minimumNetEdge, 0.05);
  assert.equal(strategy.minimumEntryPrice, 0.25);
  assert.equal(strategy.sharesPerTrigger, 300);
  assert.equal(strategy.maxOpenPositions, 1);
  assert.equal(strategy.sellOnlyAtNonLoss, true);
  assert.equal(strategy.kellyFraction, undefined);
  assert.equal(strategy.stopLossMove, undefined);
  assert.equal(strategy.takeProfitActivationMove, 0.15);
  assert.equal(strategy.trailingDistance, 0.15);
  assert.equal(strategy.trailingCooldownMs, 15_000);
  assert.equal(strategy.windowCutoffSeconds, 180);
  assert.equal(strategy.maxStakePerEntryPct, 0.02);
  assert.equal(strategy.maxStakePerWindowPct, 0.05);
  assert.match(strategy.sizing, /flat 300 shares for every qualifying trigger/);
  assert.match(strategy.sizing, /skip rather than reduce size/);
  assert.match(strategy.sizing, /No Kelly sizing/);
  assert.match(strategy.entryRule, /never enter below a \$0\.25 best ask/i);
  assert.match(strategy.entryRule, /at most one open position across all windows/i);
  assert.match(strategy.exitRule, /Never sell below the per-share break-even price/i);
  assert.match(strategy.exitRule, /if triggered below break-even, wait/i);
  assert.match(strategy.exitRule, /three minutes after window open, stop new entries/i);
  assert.match(strategy.warning, /losses at official settlement/i);
});

test('restored windows and snapshots replace the previous exit-policy label', () => {
  const f = makeFixture();
  const schedule = f.bot.scheduleFor(f.market);
  schedule.exitPolicy = 'trailing stop after 18% peak gain';

  const snapshot = f.bot.snapshot().currentWindow;
  assert.equal(snapshot.exitPolicy, FairValueEdgeBot.STRATEGY.exitRule);
  assert.equal(f.bot.scheduleFor(f.market).exitPolicy, FairValueEdgeBot.STRATEGY.exitRule);
});

test('every successful trigger uses 300 shares, regardless of its edge strength', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].shares, 300);
  assert.equal(f.bot.accounts['5m'].positions[0].requestedShares, 300);
});

test('asks above the former $0.50 ceiling can qualify when net edge remains', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.75, upBid: 0.74 });
  f.tick(40);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.75);
  assert.equal(f.bot.accounts['5m'].positions[0].shares, 300);
  assert.ok(f.bot.accounts['5m'].positions[0].expectedEdge > 0.05);
});

test('fixed-size triggers skip instead of placing a partial order', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.tick(30, { depth: 250 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  const schedule = f.bot.windowSchedules[String(START)];
  assert.equal(schedule.attempts.at(-1).status, 'FIXED_SIZE_NOT_FILLED');
  assert.equal(schedule.attempts.at(-1).requestedShares, 300);

  f.tick(31, { depth: 300 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].shares, 300);

  const capped = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  capped.bot.accounts['5m'].initialCapital = 100;
  capped.bot.accounts['5m'].cash = 100;
  capped.tick(30);
  assert.equal(capped.bot.accounts['5m'].positions.length, 0);
  assert.equal(capped.bot.windowSchedules[String(START)].attempts.at(-1).status, 'FIXED_SIZE_NOT_FILLED');
});

test('fixed-size buy plan combines ask levels to exactly 300 shares or rejects it', () => {
  const market = { feesEnabled: false };
  const plan = FairValueEdgeBot.buildEdgeBuyPlan({
    asks: [
      { price: '0.45', size: '150' },
      { price: '0.46', size: '150' },
    ],
  }, market, 1000, 1000, 0.9);
  assert.equal(plan.shares, 300);
  assert.equal(plan.requestedShares, 300);
  assert.equal(plan.fills.length, 2);
  assert.ok(Math.abs(plan.entryPrice - 0.455) < 1e-12);

  const shortPlan = FairValueEdgeBot.buildEdgeBuyPlan({
    asks: [{ price: '0.45', size: '299' }],
  }, market, 1000, 1000, 0.9);
  assert.equal(shortPlan, null);
});

test('does not enter when fee-adjusted edge is below five cents', () => {
  const f = makeFixture({ probability: 0.49, upAsk: 0.45, upBid: 0.44 });
  f.tick(45);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].decision.reason, /needs at least 5¢/);
});

test('a side rearms after its edge resets but cannot add while one position remains open', () => {
  const f = makeFixture({ probability: 0.8, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.setProbability(0.47, 0.53);
  f.tick(40);
  assert.equal(f.bot.windowSchedules[String(START)].triggerStates.UP.armed, true);
  f.setProbability(0.8, 0.2);
  f.tick(50);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.windowSchedules[String(START)].attempts[0].status, 'ONE_POSITION_LIMIT');
  f.setProbability(0.47, 0.53);
  f.tick(60);
  f.setProbability(0.8, 0.2);
  f.tick(70);
  const schedule = f.bot.windowSchedules[String(START)];
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.ok(schedule.windowSpentUsd <= schedule.windowBudgetUsd + 1e-4);
  assert.ok(schedule.windowBudgetUsd <= 1_000);
});

test('rearmed same-side signals stay blocked while the existing position is open', () => {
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
  assert.match(decision.reason, /Holding the existing UP position/);
  assert.ok(Math.abs(decision.edgeBySide.UP - 0.35) < 1e-9);
  assert.equal(decision.indicator.conservativeUpProbability, 0.8);
  assert.equal(decision.evaluationAt, START + 35_000);

  f.bot.windowSchedules[String(START)].edgeBySide.UP = -1;
  assert.ok(Math.abs(decision.edgeBySide.UP - 0.35) < 1e-9);

  f.tick(46);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.records['5m'].decision.action, 'ONE_POSITION_LIMIT');
  const snapshot = f.bot.snapshot().currentWindow.edgeSnapshot;
  assert.equal(snapshot.at, START + 46_000);
  assert.ok(Math.abs(snapshot.edgeBySide.UP - 0.35) < 1e-9);
  assert.equal(snapshot.indicator.conservativeUpProbability, 0.8);
});

test('trailing stop waits 15 seconds, then tracks post-cooldown peaks and exits against visible bids', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);
  const position = f.bot.accounts['5m'].positions[0];
  assert.ok(position);
  assert.equal(position.stopLossBid, null);
  assert.ok(Math.abs(position.takeProfitActivationBid - 0.60) < 1e-9);
  assert.equal(position.trailingCooldownRemainingMs, 15_000);
  // Simulate an open position restored from the prior release, which has no
  // cooldown metadata and may have an old pre-cooldown peak.
  delete position.trailingEligibleAt;
  position.peakBid = 0.80;
  f.tick(40, { ask: 0.61, bid: 0.60 });
  assert.equal(position.trailingActive, false);
  assert.equal(position.peakBid, null);
  f.tick(45, { ask: 0.51, bid: 0.50 });
  assert.equal(position.trailingActive, false);
  assert.equal(position.trailingCooldownRemainingMs, 0);
  assert.equal(position.peakBid, 0.50);
  f.tick(46, { ask: 0.61, bid: 0.60 });
  assert.equal(position.trailingActive, true);
  assert.ok(Math.abs(position.trailingStopBid - 0.45) < 1e-9);
  f.tick(50, { ask: 0.76, bid: 0.75 });
  assert.ok(Math.abs(position.trailingStopBid - 0.60) < 1e-9);
  f.tick(55, { ask: 0.60, bid: 0.59 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].status, 'CLOSED_BY_STRATEGY');
  assert.equal(f.bot.accounts['5m'].history[0].exitReason, 'profitable trailing exit');
  assert.ok(f.bot.accounts['5m'].history[0].pnl > 0);
});

test('adverse bids never sell a position below its fee-adjusted break-even floor', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);
  const position = f.bot.accounts['5m'].positions[0];
  assert.ok(position);
  const cashAfterEntry = f.bot.accounts['5m'].cash;
  f.tick(40, { ask: 0.16, bid: 0.15 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(position.stopLossActive, false);
  assert.equal(position.trailingCooldownRemainingMs, 5_000);
  f.tick(44, { ask: 0.16, bid: 0.15 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(position.trailingCooldownRemainingMs, 1_000);
  f.tick(45, { ask: 0.31, bid: 0.30 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.accounts['5m'].cash, cashAfterEntry);
  assert.equal(position.minimumProfitableBid, 0.45);
});

test('direct exit attempts sell only profitable visible depth and keep the same position otherwise', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.market.feesEnabled = true;
  f.market.feeSchedule = { rate: 0.25, exponent: 2 };
  f.tick(30);
  const position = f.bot.accounts['5m'].positions[0];
  const cashAfterEntry = f.bot.accounts['5m'].cash;

  f.tick(40, { ask: 0.45, bid: 0.44 });
  assert.equal(f.bot.closePosition(
    position, f.bot.records['5m'], f.market, START + 40_000, 'test exit',
  ), false);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].cash, cashAfterEntry);

  f.tick(41, { ask: 0.47, bid: 0.46 });
  assert.equal(f.bot.closePosition(
    position, f.bot.records['5m'], f.market, START + 41_000, 'test exit',
  ), false);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].cash, cashAfterEntry);

  f.tick(42, { ask: 0.51, bid: 0.50 });
  assert.equal(f.bot.closePosition(
    position, f.bot.records['5m'], f.market, START + 42_000, 'test exit',
  ), true);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.ok(f.bot.accounts['5m'].history[0].pnl > 0);
});

test('live snapshot shows the profit-only floor and trailing target for an open position', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);

  const snapshot = f.bot.snapshot();
  const position = snapshot.accounts['5m'].positions[0];
  assert.equal(position.bestBidForExit, 0.44);
  assert.equal(position.trailingCooldownRemainingMs, 15_000);
  assert.equal(position.stopLossCooldownRemainingMs, 0);
  assert.equal(position.stopLossActive, false);
  assert.equal(position.activeStopBid, null);
  assert.equal(position.stopDistance, null);
  assert.equal(position.trailingCooldownActive, true);
  assert.equal(position.trailingActive, false);
  assert.equal(position.stopLossBid, null);
  assert.equal(position.minimumProfitableBid, 0.45);
  assert.ok(Math.abs(position.takeProfitActivationBid - 0.60) < 1e-9);
  assert.equal(position.stopLossActive, false);
  assert.equal(position.activeStopBid, null);
  assert.equal(position.stopDistance, null);
  assert.ok(Math.abs(position.takeProfitDistance - 0.16) < 1e-9);
  assert.equal(snapshot.currentWindow.windowCutoffSeconds, 180);
  assert.equal(snapshot.currentWindow.windowCutoffReached, false);
});

test('best asks below 25¢ are blocked and the armed signal can enter at 25¢', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.20, upBid: 0.19 });
  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].decision.reason, /below the \$0\.25 minimum entry price/);

  f.tick(31, { ask: 0.25, bid: 0.24 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.25);
});

test('three-minute cutoff stops entries but holds an underwater position for settlement', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);

  f.tick(180, { ask: 0.40, bid: 0.39 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'WINDOW_CUTOFF');
  assert.match(f.bot.records['5m'].decision.reason, /holding the open position until a profitable exit or official settlement/i);
  assert.equal(f.bot.snapshot().currentWindow.windowCutoffReached, true);

  f.tick(181, { ask: 0.40, bid: 0.39 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'WINDOW_CUTOFF');
});

test('only one side can open even when UP and DOWN qualify together', () => {
  const f = makeFixture({ probability: 0.9, upAsk: 0.45, upBid: 0.44 });
  f.setProbability(0.9, 0.9);
  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  f.tick(31);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.ok(f.bot.windowSchedules[String(START)].attempts
    .some(attempt => attempt.status === 'ONE_POSITION_LIMIT' && attempt.side === 'DOWN'));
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
    historyResetRequestId: 'invented-btc5m-fixed-10c-exits-3m-cutoff-reset-20261222-v1',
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
  assert.equal(store.saved.historyResetRequestId, FairValueEdgeBot.RESET_REQUEST_ID);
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
