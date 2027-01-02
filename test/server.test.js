'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const startServer = require('../server');

test('state endpoint returns the current strategy with no cache', async t => {
  const expected = { mode: 'DEMO ONLY', strategy: { id: 'btc-5m-combined-orderflow-accumulation' } };
  const server = startServer({ snapshot: () => expected }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state?ts=123`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('compact dashboard exposes reversed sizing and the preserved-ledger migration marker', async t => {
  const snapshot = {
    mode: 'PAPER',
    status: 'RUNNING',
    strategy: {
      id: 'invented-btc5m-window-band-martingale-reversed-v2',
      mode: 'PAPER',
      liveTradingEnabled: false,
      normalSizingLadder: [80, 40, 20, 10, 5],
      recoverySizingLadder: [800, 400, 200, 100, 50],
      sideMapping: 'UP signal buys DOWN',
      priceBandAppliesTo: 'signal-side ask only',
      takeProfitPrice: 0.99,
      takeProfitCreditPerShare: 1,
      takeProfitTriggerSources: ['BEST_BID', 'LAST_TRADE'],
      expiryFallbackPayoutPerShare: 0,
      reconcileAtOfficialSettlement: true,
      continueWhileSettlementPending: true,
    },
    historyResetRequestId: 'existing-reset-marker',
    strategyMigration: { fromStrategyId: 'old', preservedClosed: 17, preservedOpen: 1 },
    ledgerReset: { requestId: 'existing-reset-marker', permanentlyCleared: true },
    accounts: { '5m': {
      settledBalance: 19_488, provisionalLossCount: 1, provisionalLossPnl: -12,
      positions: [{
        id: 'pending-loss', status: 'AWAITING_RESOLUTION',
        provisionalLossRecorded: true, provisionalPayout: 0, provisionalPnl: -12,
      }],
      history: [{
        id: 'settled-loss', provisionalLossRecorded: true, provisionalPayout: 0,
        provisionalPnl: -12, provisionalSettlementAdjustment: 40, provisionalFinalPayout: 40,
      }],
      equityCurve: [],
    } },
    currentWindow: {
      requiredSignalSide: 'DOWN',
      requiredSide: 'UP',
      nextEntryShares: 40,
      sideMapping: 'UP signal buys DOWN',
      priceBandAppliesTo: 'signal-side ask only',
    },
  };
  const server = startServer({ snapshot: () => snapshot }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard-state`);
  const result = await response.json();
  assert.equal(result.strategy.id, snapshot.strategy.id);
  assert.deepEqual(result.strategy.normalSizingLadder, [80, 40, 20, 10, 5]);
  assert.deepEqual(result.strategy.recoverySizingLadder, [800, 400, 200, 100, 50]);
  assert.equal(result.strategy.takeProfitPrice, 0.99);
  assert.equal(result.strategy.takeProfitCreditPerShare, 1);
  assert.deepEqual(result.strategy.takeProfitTriggerSources, ['BEST_BID', 'LAST_TRADE']);
  assert.equal(result.strategy.continueWhileSettlementPending, true);
  assert.equal(result.strategy.liveTradingEnabled, false);
  assert.equal(result.currentWindow.requiredSignalSide, 'DOWN');
  assert.equal(result.currentWindow.requiredSide, 'UP');
  assert.equal(result.currentWindow.nextEntryShares, 40);
  assert.equal(result.accounts['5m'].provisionalLossCount, 1);
  assert.equal(result.accounts['5m'].provisionalLossPnl, -12);
  assert.equal(result.accounts['5m'].positions[0].provisionalLossRecorded, true);
  assert.equal(result.accounts['5m'].history[0].provisionalSettlementAdjustment, 40);
  assert.equal(result.historyResetRequestId, 'existing-reset-marker');
  assert.deepEqual(result.strategyMigration, snapshot.strategyMigration);
  assert.deepEqual(result.ledgerReset, snapshot.ledgerReset);
});

test('dashboard state route serves the same live strategy snapshot', async t => {
  const expected = { mode: 'DEMO ONLY', strategy: { id: 'btc-5m-combined-orderflow-accumulation' } };
  const server = startServer({ snapshot: () => expected }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/strategy/state`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('compact dashboard keeps CLOB health, independent dip states, and entry win rates', async t => {
  const sides = {
    UP: {
      armed: false, dippedAt: 100, lowestAsk: 0.39, entered: false,
    },
    DOWN: { armed: false, entered: true, entryNumberInWindow: 1, stopLossState: 'ARMED' },
  };
  const server = startServer({ snapshot: () => ({
    mode: 'PAPER',
    status: 'RUNNING',
    strategy: {
      id: 'dip-recovery-15m', timeframes: ['15m'], entryDelaySeconds: 90,
      entryMinAsk: 0.70, entryMaxAsk: 0.72, stopLossBestBid: 0.50,
    },
    feed: { source: 'POLYMARKET_CLOB_WEBSOCKET', status: 'CONNECTED', lastBookAt: 123, error: null },
    accounts: {
      '15m': {
        positions: [{ id: 'up-entry', entryNumberInWindow: 1, stopLossState: 'ARMED' }],
        history: [],
        equityCurve: [],
        entryWinRates: {
          first: { closedTrades: 2, wins: 1, losses: 1, breakeven: 0, winRate: 50 },
          second: { closedTrades: 1, wins: 1, losses: 0, breakeven: 0, winRate: 100 },
        },
      },
    },
    currentWindow: {
      entryDelayRemainingSeconds: 90, entriesAllowed: 2, entriesOpened: 1,
      entriesRemaining: 1, sides, quotes: {},
    },
  }) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await (await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard-state`)).json();
  assert.equal(result.feed.source, 'POLYMARKET_CLOB_WEBSOCKET');
  assert.equal(result.feed.status, 'CONNECTED');
  assert.equal(result.feed.lastBookAt, 123);
  assert.equal(result.currentWindow.entryDelayRemainingSeconds, 90);
  assert.equal(result.currentWindow.entriesAllowed, 2);
  assert.deepEqual(result.currentWindow.sides, sides);
  assert.equal(result.strategy.entryMinAsk, 0.70);
  assert.equal(result.strategy.entryMaxAsk, 0.72);
  assert.equal(result.strategy.stopLossBestBid, 0.50);
  assert.deepEqual(result.accounts['15m'].entryWinRates.second, {
    closedTrades: 1, wins: 1, losses: 0, breakeven: 0, winRate: 100,
  });
  assert.equal(result.accounts['15m'].positions[0].entryNumberInWindow, 1);
  assert.equal(result.accounts['15m'].positions[0].stopLossState, 'ARMED');
});

test('compact dashboard exposes the 15-minute opposite-side schedule and filled-entry cap', async t => {
  const server = startServer({ snapshot: () => ({
    mode: 'PAPER',
    status: 'RUNNING',
    strategy: {
      id: 'invented-btc15m-shadow-loss-300-600-paper-v1',
      name: 'BTC 15m · shadow-loss 300/600',
      timeframes: ['15m'],
      liveTradingEnabled: false,
      entryDelaySeconds: 540,
      entryIntervalSeconds: 45,
      entrySlotsPerWindow: 8,
      entryMinAsk: 0.20,
      entryMaxAsk: 0.40,
      sharesPerEntry: 300,
      baseSharesPerEntry: 300,
      winningSharesPerEntry: 600,
      activationRule: 'Wait for a shadow loss.',
      maxFilledEntriesPerWindow: 3,
      entryRule: 'Buy the opposite side, at most three entries.',
    },
    feed: { source: 'POLYMARKET_CLOB_WEBSOCKET', status: 'CONNECTED' },
    activation: {
      mode: 'ACTIVE', activeSharesPerEntry: 300, modeReason: 'First active window.',
      shadowOpenPositions: 0, shadowClosedPositions: 1, nextEntryShares: 300,
    },
    accounts: {
      '15m': {
        initialCapital: 10_000, cash: 9_915, settledBalance: 10_000,
        realizedPnl: 0, fees: 1.25, wins: 0, losses: 0, totalClosed: 0,
        positions: [{
          id: 'partial-1', side: 'DOWN', signalSide: 'UP', signalAsk: 0.30,
          shares: 120, requestedShares: 300, unfilledShares: 180, isPartialFill: true,
          triggerSlotIndex: 0, signalSlotStartedAt: 1, signalSlotExpiresAt: 2,
        }],
        history: [],
        equityCurve: [
          { at: 1_700_000_000_000, equity: 10_000, settledBalance: 10_000 },
          { at: 1_700_000_015_000, equity: null, settledBalance: 10_000 },
          { at: 1_700_000_030_000, equity: 10_120, settledBalance: 10_000 },
        ],
      },
    },
    currentWindow: {
      start: 0, end: 900_000, secondsElapsed: 540, secondsRemaining: 360,
      status: '1/3 filled entries this window',
      entryDelaySeconds: 540, entryDelayRemainingSeconds: 0,
      entryIntervalSeconds: 45, entrySlotsPerWindow: 8,
      entriesOpened: 1, maxFilledEntries: 3, entryCapReached: false,
      executionMode: 'ACTIVE', sharesPerEntry: 300, shadowEntriesOpened: 0,
      activeEntrySlotIndex: 0, lastEntrySlotIndex: 0,
      quotes: {},
      decision: { status: 'FILLED', side: 'DOWN', signalSide: 'UP', signalAsk: 0.30, shares: 120 },
    },
  }) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const html = await (await fetch(base)).text();
  const state = await (await fetch(`${base}/api/dashboard-state`)).json();
  assert.match(html, /maximum 3 filled entries/i);
  assert.match(html, /first consecutive active win/i);
  assert.match(html, /second consecutive active win returns the following window to shadow mode/i);
  assert.match(html, /<svg id="equityChart"/);
  assert.equal(state.strategy.entryIntervalSeconds, 45);
  assert.equal(state.strategy.entrySlotsPerWindow, 8);
  assert.equal(state.strategy.maxFilledEntriesPerWindow, 3);
  assert.equal(state.strategy.winningSharesPerEntry, 600);
  assert.equal(state.activation.mode, 'ACTIVE');
  assert.equal(state.activation.nextEntryShares, 300);
  assert.equal(state.currentWindow.entriesOpened, 1);
  assert.equal(state.currentWindow.maxFilledEntries, 3);
  assert.equal(state.currentWindow.entryCapReached, false);
  assert.equal(state.currentWindow.executionMode, 'ACTIVE');
  assert.equal(state.currentWindow.sharesPerEntry, 300);
  assert.equal(state.accounts['15m'].positions[0].isPartialFill, true);
  assert.equal(state.accounts['15m'].positions[0].signalAsk, 0.30);
  assert.deepEqual(state.accounts['15m'].equityCurve, [
    { at: 1_700_000_000_000, equity: 10_000, settledBalance: 10_000 },
    { at: 1_700_000_015_000, equity: null, settledBalance: 10_000 },
    { at: 1_700_000_030_000, equity: 10_120, settledBalance: 10_000 },
  ]);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', className: '', hidden: false });
      return elements.get(id);
    },
  };
  vm.runInNewContext(script, {
    document, fetch: async () => ({ ok: true, json: async () => state }),
    setInterval: () => 0, Date, Intl, Number, Math, String, console,
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  const chart = elements.get('equityChart').innerHTML;
  assert.equal((chart.match(/class="chartLine"/g) || []).length, 2, 'unknown equity samples split the solid line');
  assert.match(chart, /class="chartSettled"/);
  assert.match(elements.get('equityChartStatus').textContent, /2 fully marked · 1 unknown valuation/);
  assert.match(elements.get('equityNow').textContent, /Current marked equity unavailable · settled balance \$10000\.00/);
  assert.doesNotMatch(chart, /NaN|Infinity|undefined/);
});

test('compact dashboard state exposes persisted recovery sizing without dropping the strategy rule', async t => {
  const server = startServer({ snapshot: () => ({
    now: 1000,
    mode: 'PAPER',
    status: 'RUNNING',
    strategy: {
      id: 'window-band-martingale',
      firstEntryShares: 5,
      recoveryBaseShares: 50,
      recoveryProfitTargetUsd: 20,
      recoveryRule: 'Recover the resolved double-trigger net loss plus $20.',
    },
    recovery: { active: true, remainingUsd: 37.5 },
    accounts: { '5m': { positions: [], history: [], equityCurve: [] } },
    currentWindow: {
      baseShares: 50, recoveryMode: true, recoveryRemainingUsd: 37.5,
      entriesTaken: 1, nextEntryShares: 100,
    },
  }) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard-state`);
  const state = await response.json();
  assert.equal(state.recovery.active, true);
  assert.equal(state.recovery.remainingUsd, 37.5);
  assert.equal(state.strategy.recoveryBaseShares, 50);
  assert.equal(state.strategy.recoveryProfitTargetUsd, 20);
  assert.match(state.strategy.recoveryRule, /double-trigger net loss plus \$20/);
  assert.equal(state.currentWindow.baseShares, 50);
  assert.equal(state.currentWindow.recoveryMode, true);
  assert.equal(state.currentWindow.recoveryRemainingUsd, 37.5);
});

test('live quote route serves compact WebSocket prices without caching', async t => {
  const expected = {
    now: 123,
    windowStart: 0,
    websocket: { status: 'CONNECTED' },
    quotes: { UP: { bestAsk: 0.42 }, DOWN: { bestAsk: 0.58 } },
  };
  const server = startServer({ snapshot: () => ({}), liveQuotesSnapshot: () => expected }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/live-quotes`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('compact dashboard state includes opposite-side market buys, phase and exit state', async t => {
  const server = startServer({ snapshot: () => ({
    now: 1000,
    mode: 'PAPER',
    status: 'RUNNING',
    strategy: {
      id: 'price-rung-test', name: 'Price rungs', liveTradingEnabled: false,
      sideReentryCooldownMs: 15_000,
      minimumEntryPrice: 0.25,
      sharesPerTrigger: 300,
       allowOverlappingPositions: true,
       takeProfitPrice: 0.99,
       sellOnlyAtNonLoss: true,
    },
    accounts: { '5m': {
      initialCapital: 5000, cash: 4900, settledBalance: 5000, realizedPnl: 0,
      equity: 5000, reservedCash: 40, availableCash: 4860, activeOrders: 1,
      positions: [{ id: 'position-1', side: 'UP', rungId: 'R1', shares: 100,
        initialShares: 100, entryPrice: 0.39, mark: { bid: 0.38 }, unrealizedPnl: -1,
          minimumProfitableBid: 0.41, takeProfitOrderActive: true,
          takeProfitPending: false, takeProfitPrice: 0.99,
          stopLossBid: null, activeStopBid: null,
          bestBidForExit: 0.38, stopDistance: null, takeProfitDistance: 0.61,
          stopLossActive: false, stopLossCooldownRemainingMs: 0, secondsToCutoff: 75 }],
      history: [], equityCurve: [],
    } },
    currentWindow: {
      title: 'BTC Up or Down', secondsElapsed: 65, secondsRemaining: 235,
      windowCutoffSeconds: 180, windowCutoffReached: false,
      phase: 'POSITIONS_OPEN', crossedAboveNinety: true, exitTriggered: false,
      exitReason: null,
      sideReentryCooldownMs: 15_000,
      cooldownBySide: { UP: { remainingMs: 0, until: null }, DOWN: { remainingMs: 6500, until: 9000 } },
      edgeSnapshot: {
        at: 2500,
        edgeBySide: { UP: 0.12, DOWN: null },
        indicator: {
          status: 'SIGNAL', at: 2500, reason: 'test estimate',
          conservativeUpProbability: 0.62, conservativeDownProbability: 0.38,
          privateDetail: 'not for dashboard',
        },
      },
      edgeBySideUpdatedAt: 2500,
      quotes: { UP: { bestAsk: 0.55, bestBid: 0.54 }, DOWN: { bestAsk: 0.45, bestBid: 0.44 } },
      marketOrders: [{ id: 'order-1', type: 'MARKET', signalSide: 'UP', side: 'DOWN',
        rungId: 'R1', triggerPrice: 0.5, triggerSidePrice: 0.5, marketPrice: 0.3,
        requestedShares: 100, filledShares: 100, remainingShares: 0,
        status: 'FILLED', averageFillPrice: 0.3, fees: 0.8 }],
    },
    events: [],
    persistence: { enabled: true },
  }) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard-state`);
  const state = await response.json();
  assert.equal(state.currentWindow.phase, 'POSITIONS_OPEN');
  assert.equal(state.currentWindow.marketOrders[0].signalSide, 'UP');
  assert.equal(state.currentWindow.marketOrders[0].side, 'DOWN');
  assert.equal(state.currentWindow.marketOrders[0].triggerPrice, 0.5);
  assert.equal(state.currentWindow.marketOrders[0].averageFillPrice, 0.3);
  assert.equal(state.currentWindow.crossedAboveNinety, true);
  assert.equal(state.currentWindow.edgeSnapshot.at, 2500);
  assert.equal(state.currentWindow.edgeSnapshot.edgeBySide.UP, 0.12);
  assert.equal(state.currentWindow.edgeSnapshot.indicator.conservativeUpProbability, 0.62);
  assert.equal(state.currentWindow.edgeSnapshot.indicator.privateDetail, undefined);
  assert.equal(state.currentWindow.cooldownBySide.DOWN.remainingMs, 6500);
  assert.equal(state.strategy.sideReentryCooldownMs, 15_000);
  assert.equal(state.strategy.minimumEntryPrice, 0.25);
  assert.equal(state.strategy.sharesPerTrigger, 300);
  assert.equal(state.strategy.allowOverlappingPositions, true);
  assert.equal(state.strategy.sellOnlyAtNonLoss, true);
  assert.equal(state.strategy.takeProfitPrice, 0.99);
  assert.equal(state.currentWindow.windowCutoffSeconds, 180);
  assert.equal(state.currentWindow.windowCutoffReached, false);
  assert.equal(state.accounts['5m'].reservedCash, 40);
  assert.equal(state.accounts['5m'].positions[0].rungId, 'R1');
  assert.equal(state.accounts['5m'].positions[0].minimumProfitableBid, 0.41);
  assert.equal(state.accounts['5m'].positions[0].takeProfitOrderActive, true);
  assert.equal(state.accounts['5m'].positions[0].takeProfitPending, false);
  assert.equal(state.accounts['5m'].positions[0].takeProfitPrice, 0.99);
  assert.equal(state.accounts['5m'].positions[0].stopLossActive, false);
  assert.equal(state.accounts['5m'].positions[0].stopLossCooldownRemainingMs, 0);
  assert.equal(state.accounts['5m'].positions[0].activeStopBid, null);
  assert.equal(state.accounts['5m'].positions[0].stopDistance, null);
  assert.equal(state.accounts['5m'].positions[0].takeProfitDistance, 0.61);
  assert.equal(state.accounts['5m'].positions[0].secondsToCutoff, 75);
});

test('compact dashboard state keeps chart extrema and avoids returning the full paper ledger', async t => {
  const equityCurve = Array.from({ length: 1500 }, (_, index) => ({
    at: 1000 + index * 1000,
    equity: 5000 + Math.sin(index / 20) * 10,
    settledBalance: index >= 900 ? 5125 : 5000,
  }));
  equityCurve[321].equity = 4400;
  equityCurve[977].equity = 5600;
  for (let index = 700; index <= 730; index += 1) equityCurve[index].equity = null;
  const snapshot = {
    now: 2000,
    mode: 'PAPER',
    status: 'RUNNING',
    strategy: {
      id: 'momentum', warning: 'Paper only', schedule: 'Every tick',
      entryRule: 'Median BTC momentum projection', maxBuysPerWindow: null,
      maxEntriesPerWindow: null, triggerBudgetUsd: 100, minTriggerAsk: 0.05, maxSweepAsk: 0.99,
      entryWindowStartsAfterSecondsElapsed: 0,
      entryThresholds: { '0sElapsedToWindowClose': 0.5 },
      version: 7,
      evaluationMode: 'Every fresh Binance trade tick and CLOB book refresh',
      maxSharesPerWindow: 800, privateDetail: 'not for dashboard',
    },
    accounts: { '5m': {
      initialCapital: 5000,
      cash: 4200,
      equity: 5000,
      positions: [],
      history: Array.from({ length: 80 }, (_, index) => ({ id: `trade-${index}`, pnl: index })),
      totalClosed: 80,
      equityCurve,
    } },
    orders: Array.from({ length: 300 }, (_, index) => ({ id: `order-${index}`, fills: Array(10).fill({ price: 0.3 }) })),
    currentWindow: {
      title: 'BTC window',
      strategyActiveForWindow: true,
      secondsRemaining: 10,
      tradingMode: { mode: 'WEEKDAY_PATTERN', label: 'Pattern rules · every day' },
      previousCandleColor: 'GREEN',
      largeShareSide: 'UP',
      smallShareSide: 'DOWN',
      directionReason: 'The previous 5m candle sets the size.',
      entries: [{ positionId: 'p1', side: 'UP', shares: 200, ask: 0.55, openedAt: 1900, stage: 'minute-1', reason: 'red close' }],
        evaluationMode: 'Every fresh Binance trade tick and CLOB book refresh',
        maximumEntriesPerWindow: 20,
        maxTriggerFiresPerSidePerWindow: 10,
        triggerCount: 3,
        triggerSlotsRemaining: 17,
        triggerCooldownMs: 5000,
        lastTriggerAt: 1900,
        entryBudgetUsd: 100,
        minTriggerAsk: 0.05,
        activeEntryThreshold: 0.5,
        maxSweepAsk: 0.99,
        priceToBeat: 100050,
        momentumProjection: {
          velocityUsdPerSecond: -2,
          horizonVelocities: { '5s': -2, '10s': -1.8, '20s': -2.2 },
          downCanReachBeat: true,
          downSecondsToBeat: 15,
        },
        triggerStates: {
          UP: { armed: true, triggerCount: 0 },
          DOWN: { armed: false, triggerCount: 1 },
        },
        nextStakeUsd: 100,
        nextEntryShares: 100,
      signalSides: ['UP'],
       signals: { UP: { at: 1900, confidence: 82 }, DOWN: null },
       openingLows: {
         UP: { minimumAsk: 0.43, at: 1850 },
         DOWN: { minimumAsk: 0.6, at: 1800 },
       },
       selectedSide: 'UP',
       signalFinalized: true,
       indicator: {
         status: 'SIGNAL',
         side: 'UP',
         candidateSide: 'UP',
         confidence: 82,
         sideProbability: 0.52,
         upScore: 82,
         downScore: 18,
         components: { volumePressure: { weight: 20, upSupport: 0.8, downSupport: 0.2 } },
          momentumProjection: {
            velocityUsdPerSecond: -2,
            downCanReachBeat: true,
            downSecondsToBeat: 15,
          },
       },
      currentSlotIndex: 1,
      slotAttempts: { t20: { UP: { status: 'TRADED' } } },
      buysBySide: { UP: 2, DOWN: 0 },
      buzzer: { status: 'ORDERS_RESTING', trigger: { side: 'UP', price: 0.25, at: 1999 } },
      quotes: { UP: { bestBid: 0.2, bestAsk: 0.3, lastTrade: { price: 0.25, at: 1999 } } },
      orders: [
        { id: 'current', type: 'LIMIT_BUY', side: 'UP', rungId: 'rung-030', status: 'RESTING', fills: Array(30).fill({ price: 0.3 }) },
        { id: 'tp', type: 'LIMIT_SELL', side: 'UP', rungId: 'take-profit-085', status: 'RESTING', requestedShares: 200, filledShares: 0, remainingShares: 200, limitPrice: 0.85 },
      ],
    },
    events: Array.from({ length: 100 }, (_, index) => ({ at: index, message: `event-${index}` })),
    persistence: { enabled: true, error: null },
    orderSummary: { active: 3, reservedCash: 120 },
    marketStream: { status: 'CONNECTED', debugFrames: Array(500).fill('unused') },
     feed: {
       source: 'Polymarket CLOB + Binance',
       btcPriceFeed: 'BINANCE_SPOT_PROXY',
       indicator: {
         source: 'Binance tick stream',
         priceSource: 'Binance spot proxy',
         status: 'CONNECTED',
         historyCandles: 40,
         latestPrice: 100000,
         secret: 'must not expose',
       },
       secret: 'must not expose',
     },
  };
  const server = startServer({ snapshot: () => snapshot }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard-state`);
  const result = await response.json();
  const account = result.accounts['5m'];
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(account.equityCurve[0].at, equityCurve[0].at);
  assert.equal(account.equityCurve.at(-1).at, equityCurve.at(-1).at);
  assert.ok(account.equityCurve.some(point => point.equity === 4400));
  assert.ok(account.equityCurve.some(point => point.equity === 5600));
  assert.ok(account.equityCurve.some(point => point.equity === null));
  assert.ok(account.equityCurve.some(point => point.at === equityCurve[900].at && point.settledBalance === 5125));
  assert.ok(!account.equityCurve.some(point => point.equity === 0));
  assert.ok(account.equityCurve.length <= 400);
  assert.equal(account.history.length, 12);
  assert.equal(account.totalClosed, 80);
  assert.equal(result.currentWindow.orders.length, 2);
  assert.equal(result.currentWindow.orders[1].type, 'LIMIT_SELL');
  assert.equal(result.currentWindow.orders[1].limitPrice, 0.85);
  assert.equal(result.currentWindow.buzzer.trigger.side, 'UP');
  assert.equal(result.currentWindow.largeShareSide, 'UP');
  assert.equal(result.currentWindow.entries[0].shares, 200);
  assert.equal(result.currentWindow.strategyActiveForWindow, true);
    assert.equal(result.currentWindow.nextStakeUsd, 100);
    assert.equal(result.currentWindow.nextEntryShares, 100);
    assert.equal(result.currentWindow.entryBudgetUsd, 100);
    assert.equal(result.currentWindow.minTriggerAsk, 0.05);
     assert.equal(result.currentWindow.activeEntryThreshold, 0.5);
    assert.equal(result.currentWindow.maxSweepAsk, 0.99);
    assert.equal(result.currentWindow.maximumEntriesPerWindow, 20);
    assert.equal(result.currentWindow.maxTriggerFiresPerSidePerWindow, 10);
    assert.equal(result.currentWindow.triggerCount, 3);
    assert.equal(result.currentWindow.triggerSlotsRemaining, 17);
    assert.equal(result.currentWindow.triggerCooldownMs, 5000);
    assert.equal(result.currentWindow.lastTriggerAt, 1900);
    assert.equal(result.currentWindow.priceToBeat, 100050);
    assert.equal(result.currentWindow.momentumProjection.velocityUsdPerSecond, -2);
    assert.equal(result.currentWindow.triggerStates.DOWN.triggerCount, 1);
  assert.deepEqual(result.currentWindow.signalSides, ['UP']);
   assert.equal(result.currentWindow.signals.UP.confidence, 82);
   assert.equal(result.currentWindow.indicator.sideProbability, 0.52);
  assert.equal(result.currentWindow.openingLows.UP.minimumAsk, 0.43);
  assert.equal(result.currentWindow.selectedSide, 'UP');
  assert.equal(result.currentWindow.signalFinalized, true);
  assert.equal(result.currentWindow.buysBySide.UP, 2);
  assert.equal(result.strategy.entryRule, 'Median BTC momentum projection');
    assert.equal(result.strategy.entryWindowStartsAfterSecondsElapsed, 0);
    assert.equal(result.strategy.version, 7);
    assert.equal(result.strategy.maxEntriesPerWindow, null);
    assert.equal(result.strategy.triggerBudgetUsd, 100);
    assert.equal(result.strategy.minTriggerAsk, 0.05);
    assert.equal(result.strategy.maxSweepAsk, 0.99);
    assert.deepEqual(result.strategy.entryThresholds, {
       '0sElapsedToWindowClose': 0.5,
    });
   assert.equal(result.feed.source, 'Polymarket CLOB + Binance');
   assert.equal(result.feed.btcPriceFeed, 'BINANCE_SPOT_PROXY');
   assert.equal(result.feed.indicator.latestPrice, 100000);
   assert.equal(result.feed.indicator.secret, undefined);
  assert.equal(result.feed.secret, undefined);
  assert.equal(result.events.length, 8);
  assert.equal(result.orders, undefined);
  assert.equal(result.strategy.privateDetail, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 50000);
  assert.equal(snapshot.accounts['5m'].equityCurve.length, 1500, 'the durable ledger must not be changed');
});

test('health endpoint reports the demo service without secrets', async t => {
  const server = startServer({ snapshot: () => ({ mode: 'DEMO ONLY', status: 'scanning', now: 123 }) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, mode: 'DEMO ONLY', status: 'scanning', now: 123 });
});

test('health endpoint reports strategy errors as unhealthy', async t => {
  const server = startServer({ snapshot: () => ({ status: 'ERROR', now: 123 }) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, status: 'ERROR', now: 123 });
});

test('history export stays disabled unless configured with a secret', async t => {
  let exportCalls = 0;
  const server = startServer({ exportPaperHistory: () => { exportCalls += 1; return {}; } }, 0, {
    historyExportToken: '',
  });
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/history-export`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: 'history_export_disabled' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(exportCalls, 0);
});

test('history export requires a bearer token and returns paginated no-cache data', async t => {
  const token = 'test-only-history-export-token';
  const all = Array.from({ length: 101 }, (_, index) => ({ id: `trade-${index}` }));
  const calls = [];
  const server = startServer({
    exportPaperHistory: ({ offset, limit }) => {
      calls.push({ offset, limit });
      const history = all.slice(offset, offset + limit);
      const nextOffset = offset + history.length < all.length ? offset + history.length : null;
      return {
        offset,
        limit,
        totalClosed: all.length,
        returnedClosed: history.length,
        hasMore: nextOffset != null,
        nextOffset,
        history,
      };
    },
  }, 0, { historyExportToken: token });
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/admin/history-export`;

  const missing = await fetch(url);
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).error, 'unauthorized');
  assert.equal(calls.length, 0);

  const queryToken = await fetch(`${url}?offset=100&limit=10&token=${encodeURIComponent(token)}`);
  assert.equal(queryToken.status, 401);
  assert.equal(calls.length, 0);

  const invalidPage = await fetch(`${url}?offset=-1`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(invalidPage.status, 400);
  assert.equal(calls.length, 0);

  const response = await fetch(`${url}?offset=100&limit=10`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(await response.json(), {
    offset: 100,
    limit: 10,
    totalClosed: 101,
    returnedClosed: 1,
    hasMore: false,
    nextOffset: null,
    history: [{ id: 'trade-100' }],
  });
  assert.deepEqual(calls, [{ offset: 100, limit: 10 }]);
});

test('root and paired routes serve the mobile 15-minute opposite-cheap-side dashboard', async t => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(base);
  const html = await response.text();
  const paired = await (await fetch(`${base}/paired`)).text();
  assert.equal(response.status, 200);
  assert.equal(html, paired);
  assert.match(html, /BTC 15-minute opposite-side bot/i);
  assert.match(html, /Polymarket CLOB/i);
  assert.match(html, /9:00 start/i);
  assert.match(html, /45-second signal blocks/i);
  assert.match(html, /strictly above \$0\.20 and below \$0\.40/i);
  assert.match(html, /maximum 3 filled entries/i);
  assert.match(html, /partial fill counts once/i);
  assert.doesNotMatch(html, /losses plus \$10|recovery running|\$0\.50/i);
  assert.match(html, /id="upAsk"/);
  assert.match(html, /id="downAsk"/);
  assert.match(html, /id="entryCount"/);
  assert.match(html, /id="tradeCount"/);
  assert.match(html, /official market resolution/i);
  assert.match(html, /setInterval\(refresh, 1500\)/);
  assert.doesNotMatch(html, /EMA crossover/i);
  assert.match(html, /not a profitability guarantee/i);
  assert.match(html, /PAPER ONLY/i);
  assert.match(html, /color-scheme:\s*dark/i);
  assert.match(html, /viewport/);
  assert.match(html, /paper only/i);
  assert.ok(html.indexOf('id="positions"') < html.indexOf('id="history"'));
  assert.match(html, /mobile-first|grid-template-columns:repeat\(2/);
});

test('dashboard renders active and filled rungs, closed trades, and floating P&L', async () => {
  const html = fs.readFileSync(require.resolve('../public/btc-direct-move-dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', className: '', setAttribute() {} });
      return elements.get(id);
    },
  };
  const sample = {
    status: 'RUNNING',
    strategy: { name: 'Price rungs' },
    accounts: { '5m': {
      settledBalance: 5020, equity: 5018, realizedPnl: 20, unrealizedPnl: -2,
      wins: 1, losses: 0, activeOrders: 1, reservedCash: 40,
      positions: [{ side: 'DOWN', signalSide: 'UP', triggerPrice: 0.9,
        rungId: 'R5', shares: 100, entryPrice: 0.8,
        status: 'OPEN', mark: { bid: 0.78 }, unrealizedPnl: -2 }],
      history: [{ side: 'DOWN', signalSide: 'UP', triggerPrice: 0.9,
        rungId: 'R5', shares: 100, initialShares: 100,
        status: 'RESOLVED', entryPrice: 0.8, exitPrice: 1, pnl: 20, closedAt: Date.now() }],
      totalClosed: 1, equityCurve: [],
    } },
    currentWindow: {
      title: 'BTC Up or Down', start: Date.now(), secondsElapsed: 90, secondsRemaining: 210,
      phase: 'POSITIONS_OPEN', crossedAboveNinety: false, exitTriggered: false,
      quotes: { UP: { bestAsk: 0.8, bestBid: 0.78 }, DOWN: { bestAsk: 0.4, bestBid: 0.39 } },
      marketOrders: [
        { side: 'DOWN', signalSide: 'UP', rungId: 'R1', type: 'MARKET', triggerPrice: 0.5,
          triggerSidePrice: 0.5, requestedShares: 100, filledShares: 40,
          status: 'PARTIALLY_FILLED', averageFillPrice: 0.4, fees: 0.4 },
        { side: 'UP', signalSide: 'DOWN', rungId: 'R5', type: 'MARKET', triggerPrice: 0.9,
          triggerSidePrice: 0.9, requestedShares: 100, filledShares: 100,
          status: 'FILLED', averageFillPrice: 0.8, fees: 0.8 },
      ],
    },
    events: [],
  };
  const context = {
    document,
    fetch: async () => ({ ok: true, json: async () => sample }),
    setInterval: () => 0,
    Date,
    Number,
    Math,
    String,
    console,
  };
  vm.runInNewContext(script, context);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(elements.get('rungs').innerHTML, /buy DOWN · MARKET/);
  assert.match(elements.get('rungs').innerHTML, /partially filled/);
  assert.match(elements.get('rungs').innerHTML, /filled/);
  assert.match(elements.get('rungs').innerHTML, /avg \$0\.800/);
  assert.match(elements.get('positions').innerHTML, /\$-2\.00/);
  assert.match(elements.get('positions').innerHTML, /Signal UP ≥ \$0\.900/);
  assert.equal(elements.get('floatingPnl').textContent, '$-2.00');
  assert.match(elements.get('history').innerHTML, /RESOLVED/);
  assert.match(elements.get('history').innerHTML, /\$20\.00/);
});

test('unknown dashboard paths still return 404', async t => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
