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
  return { bot, market, tick, setBooks, getNow: () => now, setNow: value => { now = value; } };
}

test('strategy metadata states reversed sides, synthetic take-profit, and paper-only execution', () => {
  const strategy = FairValueEdgeBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.mode, 'PAPER');
  assert.equal(strategy.version, 5);
  assert.equal(strategy.entryDelaySeconds, 30);
  assert.equal(strategy.triggerPriceMin, 0.65);
  assert.equal(strategy.triggerPriceMaxExclusive, 0.68);
  assert.equal(strategy.firstEntryShares, 80);
  assert.equal(strategy.recoveryBaseShares, 800);
  assert.deepEqual([...strategy.normalSizingLadder], [80, 40, 20, 10, 5]);
  assert.deepEqual([...strategy.recoverySizingLadder], [800, 400, 200, 100, 50]);
  assert.equal(strategy.recoveryProfitTargetUsd, 20);
  assert.equal(strategy.maxEntriesPerWindow, 5);
  assert.equal(strategy.stopLossEntries, 0);
  assert.equal(strategy.stopLossBid, null);
  assert.equal(strategy.takeProfitPrice, 0.99);
  assert.equal(strategy.takeProfitCreditPerShare, 1);
  assert.deepEqual([...strategy.takeProfitTriggerSources], ['BEST_BID', 'LAST_TRADE']);
  assert.equal(strategy.expiryFallbackPayoutPerShare, 0);
  assert.equal(strategy.continueWhileSettlementPending, true);
  assert.match(strategy.entryRule, /wait 30 seconds/i);
  assert.match(strategy.sideMapping, /UP-side band signal buys DOWN/);
  assert.match(strategy.sizing, /80, 40, 20, 10, then 5/);
  assert.match(strategy.sizing, /800, 400, 200, 100, then 50/);
  assert.match(strategy.priceBandAppliesTo, /signal-side ask only/);
  assert.match(strategy.recoveryRule, /negative combined net P&L/i);
  assert.match(strategy.exitRule, /best bid or a confirmed last trade reaches \$0\.99/i);
  assert.match(strategy.exitRule, /provisional \$0 payout/i);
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
  assert.ok(positions.every(p => p.stopLossBid == null && p.stopLossActive === false));
  assert.ok(positions.every(p => p.takeProfitPrice === 0.99 && p.takeProfitOrderActive === true));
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

test('first two entries remain open when the bid falls below $0.36', () => {
  const f = makeFixture();
  f.tick(30, { upAsk: 0.66, downAsk: 0.66 });
  f.tick(31, { upAsk: 0.66, downAsk: 0.66, downBid: 0.65 });
  f.tick(32, { upAsk: 0.50, downAsk: 0.50, upBid: 0.35, downBid: 0.35 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.ok(f.bot.accounts['5m'].positions.every(p =>
    p.stopLossBid == null && p.stopLossActive === false && p.status === 'OPEN'));
});

test('all entries remain open below $0.36 with the synthetic $0.99 target armed', () => {
  const f = makeFixture();
  for (let i = 0; i < 5; i += 1) f.tick(30 + i);
  f.tick(36, { upAsk: 0.70, downAsk: 0.70, upBid: 0.30, downBid: 0.30 });
  const positions = f.bot.accounts['5m'].positions;
  assert.equal(positions.length, 5);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.ok(positions.every(p =>
    p.stopLossBid == null && p.takeProfitPrice === 0.99
      && p.takeProfitOrderActive === true && p.status === 'OPEN'));
});

test('a fresh $0.99 bid closes the position with a synthetic $1-per-share credit', () => {
  const f = makeFixture();
  f.tick(30);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].takeProfitOrderActive, true);

  f.tick(31, { upAsk: 0.66, downAsk: 0.995, downBid: 0.99 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  const [trade] = f.bot.accounts['5m'].history;
  assert.equal(trade.status, 'CLOSED_BY_TAKE_PROFIT');
  assert.equal(trade.exitReason, 'SYNTHETIC_TAKE_PROFIT_BID_0.99_CREDIT_1.00');
  assert.equal(trade.payout, 80);
  assert.equal(trade.exitPrice, 1);
  assert.ok(Math.abs(trade.pnl - (80 - trade.cost - trade.entryFees)) < 0.00001);
  assert.equal(trade.sales.at(-1).price, 0.99);
  assert.equal(trade.sales.at(-1).creditPerShare, 1);
});

test('a fresh bid-only book can trigger take-profit even when the ask side is empty', () => {
  const f = makeFixture();
  f.tick(30);
  const now = START + 31_000;
  f.setNow(now);
  const record = f.bot.records['5m'];
  record.quotes.DOWN = quote({
    asset_id: f.market.tokens.DOWN,
    timestamp: now,
    asks: [],
    bids: [{ price: '0.99', size: '100' }],
  }, f.market, 'DOWN', now);
  assert.equal(f.bot.freshQuote(record, f.market, 'DOWN', now), false);
  assert.equal(f.bot.snapshot(now).accounts['5m'].positions[0].bestBidForExit, 0.99);

  f.bot.managePositions(record, f.market, f.bot.scheduleFor(f.market), null, now);
  const [trade] = f.bot.accounts['5m'].history;
  assert.equal(trade.status, 'CLOSED_BY_TAKE_PROFIT');
  assert.equal(trade.takeProfitTriggerSource, 'BID');
  assert.equal(trade.takeProfitTriggerPrice, 0.99);
  assert.equal(trade.payout, 80);
});

test('a confirmed held-side last trade above $0.99 triggers synthetic take-profit without a book quote', () => {
  const f = makeFixture();
  f.tick(30);
  const now = START + 31_000;
  f.setNow(now);
  f.bot.records['5m'].quotes.DOWN = quote({
    asset_id: f.market.tokens.DOWN,
    timestamp: now,
    asks: [],
    bids: [],
  }, f.market, 'DOWN', now);

  f.bot.handleClobQuoteMessage({
    event_type: 'last_trade_price',
    asset_id: f.market.tokens.DOWN,
    price: '0.9995',
    size: '12',
    side: 'BUY',
    timestamp: now,
  }, f.market);

  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  const [trade] = f.bot.accounts['5m'].history;
  assert.equal(trade.status, 'CLOSED_BY_TAKE_PROFIT');
  assert.equal(trade.takeProfitTriggerSource, 'LAST_TRADE');
  assert.equal(trade.takeProfitTriggerPrice, 0.9995);
  assert.equal(trade.payout, 80);
  assert.equal(trade.exitPrice, 1);
  assert.equal(trade.pnl, 27.2);
});

test('a delayed pre-expiry last trade corrects the provisional $0 loss instead of waiting for settlement', async () => {
  const f = makeFixture();
  f.tick(30);
  f.bot.data = {
    getMarket: async id => ({ id }),
    resolvedWinner: () => null,
  };
  await f.bot.settle(START + 300_000);
  assert.equal(f.bot.accounts['5m'].positions[0].provisionalLossRecorded, true);

  const receivedAt = START + 302_000;
  f.setNow(receivedAt);
  f.bot.handleClobQuoteMessage({
    event_type: 'last_trade_price',
    asset_id: f.market.tokens.DOWN,
    price: '0.9995',
    size: '12',
    side: 'BUY',
    timestamp: START + 299_000,
  }, f.market);

  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  const [trade] = f.bot.accounts['5m'].history;
  assert.equal(trade.status, 'CLOSED_BY_TAKE_PROFIT');
  assert.equal(trade.provisionalLossRecorded, true);
  assert.equal(trade.provisionalPayout, 0);
  assert.equal(trade.provisionalFinalPayout, 80);
  assert.equal(trade.provisionalSettlementAdjustment, 80);
  assert.equal(trade.provisionalReconciledAt, receivedAt);
  assert.equal(trade.provisionalReconciliationSource, 'LATE_LAST_TRADE_TAKE_PROFIT');
  assert.equal(trade.provisionalLossReason, 'LATE_CONFIRMED_TAKE_PROFIT_TRADE');
  assert.equal(trade.pnl, 27.2);
});

test('missed take-profit counts provisionally at $0, permits the next window, and reconciles official payout', async () => {
  const f = makeFixture();
  f.tick(30, { upAsk: 0.66, downAsk: 0.10, downBid: 0.09 });
  f.tick(31, { upAsk: 0.10, upBid: 0.09, downAsk: 0.66 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);

  f.bot.data = {
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => null,
  };
  await f.bot.settle(START + 300_000);

  const provisional = f.bot.accounts['5m'].positions;
  assert.equal(provisional.length, 2);
  assert.ok(provisional.every(position => position.status === 'AWAITING_RESOLUTION'
    && position.provisionalLossRecorded && position.provisionalPayout === 0));
  const counted = f.bot.account('5m', START + 300_000);
  assert.equal(counted.provisionalLossCount, 2);
  assert.equal(counted.losses, 2);
  assert.equal(counted.totalClosed, 0);
  assert.ok(Math.abs(counted.provisionalLossPnl + 12) < 0.00001);
  assert.ok(Math.abs(counted.settledBalance - 19_988) < 0.00001);
  assert.equal(f.bot.recoveryState.active, true);
  assert.equal(f.bot.recoveryState.targetNetPnlUsd, 32);

  const nextMarket = { ...f.market, start: START + 300_000, end: START + 600_000 };
  const record = f.bot.records['5m'];
  record.market = nextMarket;
  const nextNow = nextMarket.start + 30_000;
  for (const [side, ask, bid] of [['UP', 0.66, 0.65], ['DOWN', 0.10, 0.09]]) {
    record.quotes[side] = quote({
      asset_id: nextMarket.tokens[side], timestamp: nextNow,
      asks: [{ price: String(ask), size: '10000' }],
      bids: [{ price: String(bid), size: '10000' }],
    }, nextMarket, side, nextNow);
  }
  f.bot.consider('5m', nextNow);
  assert.notEqual(record.decision.action, 'WAIT_FOR_PRIOR_RESOLUTION');
  const recoveryEntry = f.bot.accounts['5m'].positions.find(position =>
    Number(position.windowStart) === nextMarket.start);
  assert.equal(recoveryEntry.initialShares, 800);
  assert.equal(recoveryEntry.recoveryMode, true);

  f.setNow(START + 450_000);
  f.bot.data = {
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => 'UP',
  };
  await f.bot.settle(START + 450_000);
  assert.equal(f.bot.recoveryState.active, false);
  assert.equal(f.bot.accounts['5m'].positions.some(position =>
    position.provisionalLossRecorded && Number(position.windowStart) === START), false);
  const reconciled = f.bot.accounts['5m'].history.filter(trade =>
    Number(trade.windowStart) === START);
  assert.equal(reconciled.length, 2);
  assert.ok(Math.abs(reconciled.reduce((sum, trade) => sum + trade.pnl, 0) - 28) < 0.00001);
  assert.ok(reconciled.some(trade => trade.provisionalSettlementAdjustment === 40));
  assert.ok(reconciled.every(trade => trade.provisionalReconciledAt != null));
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
    cost: 33, entryFees: 0, proceeds: 0, stopLossBid: 0.36, stopLossActive: true,
    status: 'AWAITING_RESOLUTION', provisionalLossRecorded: true,
    provisionalPayout: 0, provisionalPnl: -33, provisionalLossAt: START,
    provisionalUnpaidShares: 50, provisionalLossReason: 'NO_TAKE_PROFIT_BEFORE_WINDOW_END',
  });
  f.bot.windowSchedules[String(START)] = {
    windowStart: START, entriesTaken: 2, martingaleEntries: [],
    sizingVersion: 3, recoveryOutcomeProcessed: false,
    provisionalOutcomeProcessed: true, provisionalRecoveryApplied: true,
    provisionalRecoveryActivated: true, provisionalWindowNetPnl: -33,
  };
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
  assert.equal(restarted.accounts['5m'].positions[0].stopLossBid, null);
  assert.equal(restarted.accounts['5m'].positions[0].stopLossActive, false);
  assert.equal(restarted.accounts['5m'].positions[0].provisionalLossRecorded, true);
  assert.equal(restarted.accounts['5m'].positions[0].provisionalPnl, -33);
  assert.equal(restarted.windowSchedules[String(START)].provisionalOutcomeProcessed, true);
  assert.equal(restarted.windowSchedules[String(START)].provisionalRecoveryActivated, true);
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
