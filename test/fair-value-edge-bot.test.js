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

test('strategy metadata states reversed sides, descending ladders, and paper-only execution', () => {
  const strategy = FairValueEdgeBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.mode, 'PAPER');
  assert.equal(strategy.version, 3);
  assert.equal(strategy.entryDelaySeconds, 30);
  assert.equal(strategy.triggerPriceMin, 0.65);
  assert.equal(strategy.triggerPriceMaxExclusive, 0.68);
  assert.equal(strategy.firstEntryShares, 80);
  assert.equal(strategy.recoveryBaseShares, 800);
  assert.deepEqual([...strategy.normalSizingLadder], [80, 40, 20, 10, 5]);
  assert.deepEqual([...strategy.recoverySizingLadder], [800, 400, 200, 100, 50]);
  assert.equal(strategy.recoveryProfitTargetUsd, 20);
  assert.equal(strategy.maxEntriesPerWindow, 5);
  assert.equal(strategy.stopLossEntries, 2);
  assert.equal(strategy.stopLossBid, 0.36);
  assert.match(strategy.entryRule, /wait 30 seconds/i);
  assert.match(strategy.sideMapping, /UP-side band signal buys DOWN/);
  assert.match(strategy.sizing, /80, 40, 20, 10, then 5/);
  assert.match(strategy.sizing, /800, 400, 200, 100, then 50/);
  assert.match(strategy.priceBandAppliesTo, /signal-side ask only/);
  assert.match(strategy.recoveryRule, /combined realized P&L after fees/i);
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
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].signalSide, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 80);
});

test('signal-side band includes $0.65 and excludes $0.68; the opposite buy is not band-filtered', () => {
  const f = makeFixture();
  f.tick(30, { upAsk: 0.65, downAsk: 0.68 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.68);
  assert.equal(f.bot.accounts['5m'].positions[0].signalPrice, 0.65);
  assert.equal(f.bot.accounts['5m'].positions[0].buyAsk, 0.68);

  const blocked = makeFixture();
  blocked.tick(30, { upAsk: 0.68, downAsk: 0.69 });
  assert.equal(blocked.bot.accounts['5m'].positions.length, 0);
  assert.equal(blocked.bot.records['5m'].decision.action, 'WAIT_FOR_PRICE_BAND');
});

test('opposite-side buy requires the full size but is not constrained to the signal band', () => {
  const f = makeFixture();
  f.tick(30, { upAsk: 0.65, downAsk: 0.70, depth: 79.99 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.at(-1).status, 'FULL_SIZE_NOT_FILLED');

  f.tick(31, { upAsk: 0.65, downAsk: 0.70, depth: 80 });
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(position.side, 'DOWN');
  assert.equal(position.initialShares, 80);
  assert.equal(position.entryPrice, 0.70);
});

test('five entries reverse sides and descend from 80 to 5 shares, then stop', () => {
  const f = makeFixture();
  for (let i = 0; i < 5; i += 1) f.tick(30 + i);
  const positions = f.bot.accounts['5m'].positions.slice().reverse();
  assert.deepEqual(positions.map(p => p.entryIndex), [1, 2, 3, 4, 5]);
  assert.deepEqual(positions.map(p => p.side), ['DOWN', 'UP', 'DOWN', 'UP', 'DOWN']);
  assert.deepEqual(positions.map(p => p.initialShares), [80, 40, 20, 10, 5]);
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
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  f.tick(31, { upAsk: 0.66, downAsk: 0.70 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.records['5m'].decision.requiredSide, 'UP');
  assert.equal(f.bot.records['5m'].decision.requiredSignalSide, 'DOWN');
  assert.match(f.bot.records['5m'].decision.reason, /DOWN signal.*buy UP/i);

  f.tick(32, { upAsk: 0.66, downAsk: 0.66 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 40);
});

test('first two entries stop at or below a $0.36 bid using available bid depth', () => {
  const f = makeFixture();
  f.tick(30, { upAsk: 0.66, downAsk: 0.66 });
  f.tick(31, { upAsk: 0.66, downAsk: 0.66, downBid: 0.65 });
  const second = f.bot.accounts['5m'].positions.find(p => p.entryIndex === 2);
  assert.ok(second);
  f.tick(32, { upAsk: 0.66, downAsk: 0.66, upBid: 0.35, downBid: 0.35 });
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

test('a completed losing double-entry window activates a persisted 50-share recovery base', () => {
  const f = makeFixture();
  const schedule = f.bot.scheduleFor(f.market);
  schedule.entriesTaken = 2;
  schedule.martingaleEntries = [
    { positionId: 'loss-2', entryIndex: 2, side: 'DOWN', shares: 10 },
    { positionId: 'loss-1', entryIndex: 1, side: 'UP', shares: 5 },
  ];
  f.bot.accounts['5m'].history = [
    { id: 'loss-2', windowStart: START, pnl: -8 },
    { id: 'loss-1', windowStart: START, pnl: -12 },
  ];

  f.bot.updateRecoveryState(START + 300_000);
  assert.equal(f.bot.recoveryState.active, true);
  assert.equal(f.bot.recoveryState.lossToRecoverUsd, 20);
  assert.equal(f.bot.recoveryState.targetNetPnlUsd, 40);

  const nextMarket = { ...f.market, start: START + 300_000, end: START + 600_000 };
  const nextSchedule = f.bot.scheduleFor(nextMarket);
  assert.equal(nextSchedule.baseShares, 800);
  assert.equal(nextSchedule.recoveryModeAtOpen, true);

  const record = f.bot.records['5m'];
  record.market = nextMarket;
  const now = nextMarket.start + 30_000;
  for (const [side, ask, bid] of [['UP', 0.66, 0.65], ['DOWN', 0.66, 0.65]]) {
    record.quotes[side] = quote({
      asset_id: nextMarket.tokens[side], timestamp: now,
      asks: [{ price: String(ask), size: '10000' }],
      bids: [{ price: String(bid), size: '10000' }],
    }, nextMarket, side, now);
  }
  assert.equal(f.bot.attemptEntry(record, nextMarket, nextSchedule, 'UP', now), true);
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 800);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.attemptEntry(record, nextMarket, nextSchedule, 'DOWN', now + 1000), true);
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 400);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
});

test('recovery ends only after net P&L covers the loss plus $20, then normal sizing resumes next window', () => {
  const f = makeFixture();
  const first = f.bot.scheduleFor(f.market);
  first.entriesTaken = 2;
  first.martingaleEntries = [
    { positionId: 'loss-1' }, { positionId: 'loss-2' },
  ];
  f.bot.accounts['5m'].history = [
    { id: 'loss-1', windowStart: START, pnl: -20 },
    { id: 'loss-2', windowStart: START, pnl: 0 },
  ];
  f.bot.updateRecoveryState(START + 300_000);
  assert.equal(f.bot.recoveryState.active, true);

  const recoveryWindowStart = START + 300_000;
  const recoveryWindow = { ...f.market, start: recoveryWindowStart, end: recoveryWindowStart + 300_000 };
  const recoverySchedule = f.bot.scheduleFor(recoveryWindow);
  recoverySchedule.entriesTaken = 1;
  recoverySchedule.martingaleEntries = [{ positionId: 'recovery-win' }];
  f.bot.accounts['5m'].history.unshift({
    id: 'recovery-win', windowStart: recoveryWindowStart, pnl: 41,
  });
  f.bot.updateRecoveryState(recoveryWindowStart + 300_000);
  assert.equal(f.bot.recoveryState.active, false);
  assert.equal(f.bot.recoveryState.recoveredNetPnlUsd, 41);

  const nextWindowStart = recoveryWindowStart + 300_000;
  const nextWindow = { ...f.market, start: nextWindowStart, end: nextWindowStart + 300_000 };
  assert.equal(f.bot.scheduleFor(nextWindow).baseShares, 80);
});

test('recovery state and current paper ledger restore without resetting marker or positions', async () => {
  const f = makeFixture();
  f.bot.recoveryState = {
    trackingStartedAt: START,
    active: true,
    sourceWindowStart: START,
    sourceWindowNetPnl: -20,
    lossToRecoverUsd: 20,
    targetNetPnlUsd: 40,
    realizedBaselineUsd: -20,
    startedAt: START + 300_000,
    completedAt: null,
    recoveredNetPnlUsd: null,
    lastProcessedWindowStart: START,
  };
  f.bot.accounts['5m'].positions.push({
    id: 'preserved-open', side: 'UP', initialShares: 50, shares: 50,
    cost: 33, entryFees: 0, proceeds: 0,
  });
  f.bot.ledgerReset = { requestId: FairValueEdgeBot.RESET_REQUEST_ID, permanentlyCleared: true };
  let saved;
  f.bot.ledgerStore = { async save(value) { saved = structuredClone(value); } };
  await f.bot.flushLedger();

  const restarted = makeFixture().bot;
  restarted.ledgerStore = f.bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restarted, saved, FairValueEdgeBot.STRATEGY.id), 'restored');
  assert.equal(restarted.recoveryState.active, true);
  assert.equal(restarted.recoveryState.targetNetPnlUsd, 40);
  assert.equal(restarted.accounts['5m'].positions[0].id, 'preserved-open');
  assert.equal(restarted.ledgerReset.requestId, FairValueEdgeBot.RESET_REQUEST_ID);
});

test('approved permanent reset clears a legacy ledger without archiving it', async () => {
  const bot = makeFixture().bot;
  const oldStrategyId = FairValueEdgeBot.PREVIOUS_STRATEGY_ID;
  const saved = {
    strategyId: oldStrategyId,
    strategyVersion: 2,
    historyResetRequestId: 'invented-btc5m-window-band-martingale-reset-20261223-v1',
    accounts: { '5m': {
      initialCapital: 20_000,
      cash: 19_500,
      positions: [{
        id: 'still-open', strategyId: oldStrategyId, side: 'UP',
        initialShares: 50, shares: 50, cost: 33, entryFees: 1,
        proceeds: 0, windowStart: START, windowEnd: START + 300_000,
      }],
      history: [{
        id: 'already-closed', strategyId: oldStrategyId, side: 'DOWN',
        initialShares: 5, shares: 5, cost: 3.3, entryFees: 0.1,
        proceeds: 0, pnl: -3.4, windowStart: START - 300_000,
      }],
      equityCurve: [{ at: START, equity: 19_500 }],
    } },
    events: [{ at: START, type: 'ENTRY', message: 'kept' }],
    tradeSequence: 2,
    windowSchedules: {},
    recoveryState: {
      trackingStartedAt: START - 600_000,
      active: true,
      lossToRecoverUsd: 12,
      targetNetPnlUsd: 32,
      realizedBaselineUsd: -42,
      sourceWindowStart: START - 300_000,
      sourceWindowNetPnl: -12,
      startedAt: START,
    },
    ledgerReset: {
      requestId: 'invented-btc5m-window-band-martingale-reset-20261223-v1',
      permanentlyCleared: true,
      initialCapital: 20_000,
    },
  };
  let persisted;
  let archiveCalls = 0;
  bot.ledgerStore = {
    async save(value) { persisted = structuredClone(value); },
    async archive() { archiveCalls += 1; },
  };

  assert.equal(await restoreOrResetLedger(bot, saved, FairValueEdgeBot.STRATEGY.id), 'reset');
  assert.equal(archiveCalls, 0);
  assert.equal(bot.accounts['5m'].cash, 20_000);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.recoveryState.active, false);
  assert.equal(bot.ledgerReset.requestId, FairValueEdgeBot.RESET_REQUEST_ID);
  assert.equal(bot.ledgerReset.clearedClosed, 1);
  assert.equal(bot.ledgerReset.clearedOpen, 1);
  assert.equal(persisted.strategyId, FairValueEdgeBot.STRATEGY.id);
  assert.equal(persisted.historyResetRequestId, FairValueEdgeBot.RESET_REQUEST_ID);
  assert.equal(persisted.accounts['5m'].history.length, 0);
  assert.equal(persisted.accounts['5m'].positions.length, 0);
  assert.equal(persisted.recoveryState.active, false);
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
    strategyId: FairValueEdgeBot.STRATEGY.id,
    historyResetRequestId: 'invented-btc5m-window-band-martingale-reset-20261223-v1',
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
  assert.equal(f.bot.ledgerReset.fromStrategyId, FairValueEdgeBot.STRATEGY.id);
  assert.equal(persisted.historyResetRequestId, FairValueEdgeBot.RESET_REQUEST_ID);

  const restarted = makeFixture().bot;
  restarted.ledgerStore = f.bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restarted, persisted, FairValueEdgeBot.STRATEGY.id), 'restored');
  assert.equal(restarted.ledgerReset.requestId, FairValueEdgeBot.RESET_REQUEST_ID);
  assert.equal(restarted.ledgerReset.clearedClosed, 100);
  assert.equal(restarted.ledgerReset.clearedOpen, 11);
  assert.equal(restarted.accounts['5m'].positions.length, 0);
  assert.equal(restarted.accounts['5m'].history.length, 0);
  assert.equal(archiveCalled, false);
});
