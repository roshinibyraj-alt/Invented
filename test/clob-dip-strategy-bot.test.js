'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');
const { quote } = require('../calibrated-bot');
const { restoreOrResetLedger } = require('../index');

const START = Math.floor(1_750_000_000_000 / 300_000) * 300_000;
const OLD_STRATEGY_ID = 'invented-btc5m-clob-dip-10s-v1';

function signal(at, overrides = {}) {
  return {
    status: 'SIGNAL',
    reason: 'UP signal from indicator score 82.',
    at,
    side: 'UP',
    candidateSide: 'UP',
    confidence: 82,
    upScore: 82,
    downScore: 18,
    upProbability: 0.55,
    downProbability: 0.45,
    sideProbability: 0.55,
    spot: 100_100,
    windowOpen: 100_100,
    priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    components: {},
    ...overrides,
  };
}

function fixture({
  cash = 5000,
  feesEnabled = false,
  feeSchedule = null,
  indicatorResult,
} = {}) {
  let now = START;
  const market = {
    id: 'btc-5m-indicator-test',
    slug: 'btc-updown-5m-indicator-test',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled,
    feeSchedule,
    raw: {},
  };
  const marketData = {
    getMarket: async () => ({ ...market, winner: market.winner, closed: !!market.winner }),
    resolvedWinner: current => current.winner || null,
  };
  const indicator = {
    evaluate: (_market, at) => indicatorResult ? indicatorResult(at) : signal(at),
    start: () => Promise.resolve(),
    stop: () => {},
    feed: {
      onTick: listener => {
        indicatorTickListener = listener;
        return () => { indicatorTickListener = null; };
      },
    },
    snapshot: () => ({
      source: 'test Binance feed',
      priceSource: 'Binance proxy',
      status: 'CONNECTED',
      historyStatus: 'READY',
      historyCandles: 40,
      latestPrice: 100_100,
      tickAgeMs: 0,
    }),
  };
  let indicatorTickListener;
  const bot = new ClobDipStrategyBot({ marketData, now: () => now, indicator });
  bot.accounts['5m'].cash = cash;
  bot.records['5m'].market = market;

  function setBooks({
    upAsk = 0.4,
    downAsk = 0.4,
    upBid = upAsk - 0.01,
    downBid = downAsk - 0.01,
    upDepth = 1000,
    downDepth = 1000,
    upLevels,
    downLevels,
    exchangeAgeMs = 0,
  } = {}) {
    for (const [side, ask, bid, depth, levels] of [
      ['UP', upAsk, upBid, upDepth, upLevels],
      ['DOWN', downAsk, downBid, downDepth, downLevels],
    ]) {
      const asks = levels || [{ price: ask, size: depth }];
      bot.records['5m'].quotes[side] = quote({
        asset_id: market.tokens[side],
        timestamp: now - exchangeAgeMs,
        bids: [{ price: String(bid), size: '1000' }],
        asks: asks.map(level => ({ price: String(level.price), size: String(level.size) })),
      }, market, side, now);
    }
  }

  function at(second, options = {}) {
    quoteAt(second, options);
    bot.consider('5m', now);
    return bot.records['5m'].decision;
  }

  function quoteAt(second, options = {}) {
    now = START + second * 1000;
    setBooks(options);
  }

  function emitTick() {
    indicatorTickListener?.({ price: 100_100, at: now });
  }

  return { bot, market, at, quoteAt, emitTick, setBooks, now: () => now };
}

test('strategy is paper-only, signal-triggered, and risk-sized per window', () => {
  const strategy = ClobDipStrategyBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.version, 6);
  assert.equal(strategy.maxEntriesPerWindow, 1);
  assert.equal(strategy.shadowEntriesPerWindow, 2);
  assert.match(strategy.shadowEntryRule, /second and third distinct directional signals/i);
  assert.equal(strategy.riskBudgetPercent, 0.025);
  assert.equal(strategy.maximumBuyPrice, 0.99);
  assert.equal(strategy.modelUncertaintyHaircut, 0.05);
  assert.equal(strategy.minimumNetEdge, 0);
  assert.match(strategy.entryRule, /conservative side-probability estimate.*exceeds the ask plus actual fees/i);
  assert.match(strategy.entryRule, /2\.5% of paper equity/i);
  assert.match(strategy.execution, /Binance BTCUSDT/);
  assert.match(strategy.execution, /next fresh Polymarket CLOB book snapshot/i);
  assert.match(strategy.execution, /conservative probability.*actual fees/i);
  assert.match(strategy.execution, /2\.5% paper-equity budget/i);
  assert.match(strategy.warning, /not a measured win probability/i);
});

test('does not buy when the approximate indicator has no confirmed signal', () => {
  const f = fixture({
    indicatorResult: at => ({
      status: 'NO_SIGNAL',
      reason: 'Directional score below threshold.',
      at,
      candidateSide: 'UP',
      confidence: 61,
      upProbability: 0.51,
      downProbability: 0.49,
    }),
  });
  f.at(1);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'NO_SIGNAL');
});

test('signal waits for the next book and sweeps only positive-edge asks within the 2.5% equity cap', () => {
  const f = fixture();
  f.at(1, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.last.status, 'WAITING_FOR_NEXT_BOOK');

  f.at(2, { upAsk: 0.4, downAsk: 0.6 });
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.initialShares, 312.5);
  assert.equal(position.signalConfidence, 82);
  assert.equal(position.signalProbability, 0.55);
  assert.equal(position.conservativeProbability, 0.5);
  assert.ok(position.expectedEdge > 0);
  assert.equal(position.riskBudget, 125);
  assert.equal(position.riskEquityBasis, 5000);
  assert.equal(position.riskBudgetBasis, 'MARKED_EQUITY');
  assert.equal(position.stakePercent, 0.025);
  assert.equal(f.bot.accounts['5m'].cash, 4875);
  assert.equal(f.bot.records['5m'].decision.action, 'TRADED');

  f.at(30, { upAsk: 0.35, downAsk: 0.65 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1, 'never adds a second entry in the same window');
  assert.equal(f.bot.records['5m'].decision.action, 'ENTRY_USED');
});

test('a signal waits for fresh book, rejects no-edge asks, then executes on a profitable refreshed ask', () => {
  const f = fixture();
  f.quoteAt(1, { upAsk: 0.4, downAsk: 0.6 });
  f.bot.running = true;
  f.emitTick();
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].pendingEntry.side, 'UP');

  f.quoteAt(2, { upAsk: 0.52, downAsk: 0.48 });
  f.emitTick();
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.last.status, 'WAITING_FOR_EDGE');

  f.quoteAt(3, {
    upAsk: 0.48,
    downAsk: 0.48,
    upLevels: [
      { price: 0.48, size: 300 },
      { price: 0.49, size: 300 },
      { price: 0.50, size: 300 },
      { price: 0.99, size: 300 },
    ],
  });
  f.emitTick();
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 3);
  assert.equal(f.bot.accounts['5m'].positions[0].signalPrice, 0.4);
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.48);
  assert.ok(f.bot.accounts['5m'].positions[0].totalCost <= 125);
  assert.ok(f.bot.accounts['5m'].positions[0].fills.every(fill => fill.price < 0.5));
});

test('only direction changes two and three create independent shadow entries', async () => {
  const f = fixture({
    indicatorResult: at => {
      const signalNumber = Math.floor((at - START) / 1000);
      const side = signalNumber === 2 ? 'DOWN' : 'UP';
      return signal(at, {
        side,
        candidateSide: side,
        sideProbability: 0.55,
        reason: `${side} direction signal.`,
      });
    },
  });

  f.at(1);
  f.at(2, { upAsk: 0.4, downAsk: 0.4 });
  const cashAfterMainEntry = f.bot.accounts['5m'].cash;
  f.at(3, { upAsk: 0.4, downAsk: 0.4 });
  f.at(4, { upAsk: 0.4, downAsk: 0.4 });

  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].cash, cashAfterMainEntry, 'shadow trades do not debit main cash');
  assert.deepEqual(
    f.bot.shadowPositions.map(position => [position.signalNumber, position.side]),
    [[3, 'UP'], [2, 'DOWN']],
  );
  assert.ok(f.bot.shadowPositions.every(position => position.status === 'OPEN'));
  assert.ok(f.bot.shadowPositions.every(position => position.riskBudget <= 125));
  assert.equal(f.bot.windowSchedules[String(START)].signalCount, 3);
  assert.equal(f.bot.windowSchedules[String(START)].shadowSignals.length, 2);

  f.market.winner = 'DOWN';
  await f.bot.settle(START + 300_001);
  assert.equal(f.bot.shadowPositions.length, 0);
  assert.deepEqual(
    [...f.bot.shadowHistory]
      .sort((left, right) => left.signalNumber - right.signalNumber)
      .map(position => [position.signalNumber, position.winner]),
    [[2, 'DOWN'], [3, 'DOWN']],
  );
  assert.ok(f.bot.shadowHistory.find(position => position.signalNumber === 2).pnl > 0);
  assert.ok(f.bot.shadowHistory.find(position => position.signalNumber === 3).pnl < 0);
  assert.equal(f.bot.accounts['5m'].cash, cashAfterMainEntry, 'shadow settlement never changes main cash');
});

test('same-side reevaluations do not consume the second or third signal slots', () => {
  const f = fixture();
  f.at(1);
  f.at(2);
  f.at(3);
  assert.equal(f.bot.windowSchedules[String(START)].signalCount, 1);
  assert.equal(f.bot.windowSchedules[String(START)].shadowSignals.length, 0);
});

test('shadow entries and signal counts survive a restart without migrating main cash', async () => {
  const f = fixture({
    indicatorResult: at => signal(at, {
      side: Math.floor((at - START) / 1000) === 2 ? 'DOWN' : 'UP',
      candidateSide: Math.floor((at - START) / 1000) === 2 ? 'DOWN' : 'UP',
    }),
  });
  f.at(1);
  f.at(2);
  f.at(3);
  const mainCash = f.bot.accounts['5m'].cash;
  f.bot.historyResetRequestId = ClobDipStrategyBot.RESET_REQUEST_ID;
  let saved;
  f.bot.ledgerStore = { save: async payload => { saved = payload; } };
  await f.bot.flushLedger();

  const restored = fixture();
  restored.bot.restoreLedger(saved);
  assert.equal(restored.bot.accounts['5m'].cash, mainCash);
  assert.equal(restored.bot.accounts['5m'].positions.length, 1);
  assert.equal(restored.bot.shadowPositions.length, 1);
  assert.equal(restored.bot.shadowPositions[0].signalNumber, 2);
  assert.equal(restored.bot.windowSchedules[String(START)].signalCount, 3);
  assert.equal(restored.bot.windowSchedules[String(START)].shadowSignals[0].status, 'OPEN');

  saved.strategyVersion = 2;
  const legacyVersion = fixture();
  legacyVersion.bot.restoreLedger(saved);
  assert.equal(legacyVersion.bot.accounts['5m'].cash, mainCash);

  saved.strategyVersion = 3;
  const previousVersion = fixture();
  previousVersion.bot.restoreLedger(saved);
  assert.equal(previousVersion.bot.accounts['5m'].cash, mainCash);

  saved.strategyVersion = 5;
  const justBeforeCurrent = fixture();
  justBeforeCurrent.bot.restoreLedger(saved);
  assert.equal(justBeforeCurrent.bot.accounts['5m'].cash, mainCash);
});

test('a high-price signal waits until a later book price falls below its conservative edge', () => {
  const f = fixture();
  f.at(20, { upAsk: 0.51, downAsk: 0.52 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.last.status, 'WAITING_FOR_NEXT_BOOK');

  f.at(21, { upAsk: 0.52, downAsk: 0.55 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.last.status, 'WAITING_FOR_EDGE');

  f.at(22, { upAsk: 0.48, downAsk: 0.55 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 22);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].signalPrice, 0.51);
  assert.ok(f.bot.accounts['5m'].positions[0].totalCost <= 125);
});

test('only positive-edge ask levels fill, with fees inside the equity cap', () => {
  const f = fixture({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  f.at(1, {
    upAsk: 0.4,
    downAsk: 0.6,
    upLevels: [{ price: 0.4, size: 4 }, { price: 0.42, size: 50 }, { price: 0.47, size: 100 }],
  });
  f.at(2, {
    upAsk: 0.4,
    downAsk: 0.6,
    upLevels: [{ price: 0.4, size: 4 }, { price: 0.42, size: 50 }, { price: 0.47, size: 100 }],
  });
  const position = f.bot.accounts['5m'].positions[0];
  assert.ok(position.initialShares > 100);
  assert.ok(position.fills.reduce((sum, fill) => sum + fill.shares, 0) > 100);
  assert.ok(position.fills.every(fill => fill.price <= 0.99));
  assert.ok(position.totalCost <= 125);
  assert.ok(position.entryFees > 0);
});

test('never exceeds 2.5% of paper equity or available cash', () => {
  const lowCash = fixture({ cash: 1 });
  lowCash.at(1, { upAsk: 0.4, downAsk: 0.6 });
  lowCash.at(2, { upAsk: 0.4, downAsk: 0.6 });
  if (lowCash.bot.accounts['5m'].positions.length) {
    assert.ok(lowCash.bot.accounts['5m'].positions[0].totalCost <= 0.025);
  }

  const lowDepth = fixture();
  lowDepth.at(1, { upAsk: 0.4, downAsk: 0.6, upDepth: 5 });
  lowDepth.at(2, { upAsk: 0.4, downAsk: 0.6, upDepth: 5 });
  assert.equal(lowDepth.bot.accounts['5m'].positions.length, 1);
  assert.equal(lowDepth.bot.accounts['5m'].positions[0].initialShares, 5);
  assert.ok(lowDepth.bot.accounts['5m'].positions[0].totalCost <= 125);
});

test('uses settled balance as the equity basis when open positions cannot be fully marked', () => {
  const f = fixture();
  f.bot.accounts['5m'].positions.push({
    id: 'unpriced',
    side: 'UP',
    shares: 100,
    cost: 40,
    entryFees: 0,
    windowEnd: START + 300_000,
    mark: null,
  });
  const risk = f.bot.riskBudgetFor(f.bot.accounts['5m'], START + 1000);
  assert.equal(risk.basisType, 'SETTLED_BALANCE');
  assert.equal(risk.equityBasis, 5000);
  assert.equal(risk.amount, 125);
});

test('hard $0.99 ask ceiling rejects higher prices even if the estimate qualifies', () => {
  const plan = ClobDipStrategyBot.buildBuyPlan({
    asks: [
      { price: 0.99, size: 10 },
      { price: 1, size: 10 },
    ],
  }, { feesEnabled: false }, 100, 1, 100);
  assert.deepEqual(plan.fills.map(fill => fill.price), [0.99]);
});

test('a positive-edge signal can enter late in the window without a fixed time cutoff', () => {
  const f = fixture();
  f.at(211, { upAsk: 0.4, downAsk: 0.6 });
  f.at(212, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 212);
});

test('paper position settles at the official market winner and preserves the ledger', async () => {
  const f = fixture({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  f.at(1, { upAsk: 0.4, downAsk: 0.6 });
  f.at(2, { upAsk: 0.4, downAsk: 0.6 });
  f.market.winner = 'UP';
  await f.bot.settle(START + 300_001);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].winner, 'UP');
  assert.ok(f.bot.accounts['5m'].history[0].pnl > 0);
});

test('strategy replacement archives and clears the prior ledger at $5,000', async () => {
  const f = fixture();
  const previous = {
    strategyId: OLD_STRATEGY_ID,
    historyResetRequestId: 'invented-btc5m-clob-dip-10s-reset-20261218-v1',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4300,
        positions: [{
          id: 'old-open',
          strategyId: OLD_STRATEGY_ID,
          side: 'DOWN',
          initialShares: 10,
          shares: 10,
          cost: 6,
          entryFees: 0,
          proceeds: 0,
        }],
        history: [{
          id: 'old-closed',
          strategyId: OLD_STRATEGY_ID,
          side: 'UP',
          initialShares: 10,
          cost: 5,
          entryFees: 0,
          proceeds: 8,
          pnl: 3,
        }],
        equityCurve: [{ at: START, equity: 5003 }],
      },
    },
    events: [],
    tradeSequence: 18,
    windowSchedules: { [String(START)]: { windowStart: START, sizeMultiplier: 8 } },
  };
  let archived = 0;
  let saved;
  f.bot.ledgerStore = {
    archive: async ledger => {
      archived += 1;
      assert.equal(ledger, previous);
      return '/data/archives/old-ledger.json';
    },
    save: async payload => { saved = payload; },
  };

  assert.equal(await restoreOrResetLedger(f.bot, previous, ClobDipStrategyBot.STRATEGY.id), 'reset');
  assert.equal(archived, 1);
  assert.equal(f.bot.accounts['5m'].cash, 5000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.accounts['5m'].initialCapital, 5000);
  assert.deepEqual(f.bot.windowSchedules, {});
  assert.equal(saved.strategyId, ClobDipStrategyBot.STRATEGY.id);
  assert.equal(saved.strategyVersion, 6);
  assert.equal(saved.ledgerReset.archivedClosed, 1);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'old-ledger.json');
  assert.equal(saved.historyResetRequestId, previous.historyResetRequestId);
});

test('version-one indicator ledger upgrades without resetting balance or trades', async () => {
  const f = fixture();
  const priorPosition = {
    id: 'v1-open',
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    side: 'UP',
    windowStart: START,
    initialShares: 100,
    shares: 100,
    cost: 40,
    entryFees: 0.5,
    proceeds: 0,
  };
  const saved = {
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: 1,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4959.5,
        positions: [priorPosition],
        history: [],
        equityCurve: [],
      },
    },
    tradeSequence: 4,
    events: [],
    windowSchedules: {
      [String(START)]: {
        windowStart: START,
        entryUsed: true,
        lastEvaluatedSlotIndex: 3,
        probabilitySamples: [],
      },
    },
  };
  let persisted;
  let archives = 0;
  f.bot.ledgerStore = {
    archive: async () => { archives += 1; },
    save: async payload => { persisted = payload; },
  };
  assert.equal(await restoreOrResetLedger(f.bot, saved, ClobDipStrategyBot.STRATEGY.id), 'restored');
  assert.equal(archives, 0);
  assert.equal(f.bot.accounts['5m'].cash, 4959.5);
  assert.equal(f.bot.accounts['5m'].positions[0].id, 'v1-open');
  assert.equal(persisted.strategyVersion, 6);
  assert.equal(persisted.accounts['5m'].positions[0].id, 'v1-open');
});

test('startup upgrades a version-five ledger without archiving or resetting it', async () => {
  const source = fixture();
  source.at(1);
  source.at(2);
  source.bot.accounts['5m'].history.push({
    id: 'preserved-closed',
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    side: 'DOWN',
    initialShares: 10,
    shares: 10,
    cost: 4,
    entryFees: 0,
    proceeds: 6,
    pnl: 2,
    fees: 0,
  });
  source.bot.historyResetRequestId = ClobDipStrategyBot.RESET_REQUEST_ID;
  let saved;
  source.bot.ledgerStore = { save: async payload => { saved = payload; } };
  await source.bot.flushLedger();
  saved.strategyVersion = 5;

  const target = fixture();
  let archived = false;
  let persisted;
  target.bot.ledgerStore = {
    archive: async () => { archived = true; },
    save: async payload => { persisted = payload; },
  };
  assert.equal(
    await restoreOrResetLedger(target.bot, saved, ClobDipStrategyBot.STRATEGY.id),
    'restored',
  );
  assert.equal(archived, false);
  assert.equal(target.bot.accounts['5m'].cash, source.bot.accounts['5m'].cash);
  assert.equal(target.bot.accounts['5m'].positions.length, 1);
  assert.equal(target.bot.accounts['5m'].history[0].id, 'preserved-closed');
  assert.equal(persisted.strategyVersion, 6);
});
