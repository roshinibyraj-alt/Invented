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
    getBtcPriceToBeat: async current => ({
      price: 100_050,
      at: now,
      referenceTimestamp: current.start,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    }),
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

test('strategy is paper-only, tick-driven, value-gated and risk-sized per window', () => {
  const strategy = ClobDipStrategyBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.version, 3);
  assert.equal(strategy.maxEntriesPerWindow, 1);
  assert.equal(strategy.riskBudgetPercent, 0.01);
  assert.equal(strategy.minimumSideProbability, 0.5);
  assert.equal(Object.hasOwn(strategy, 'shadowEntriesPerWindow'), false);
  assert.equal(Object.hasOwn(strategy, 'maximumBuyPrice'), false);
  assert.equal(strategy.minimumNetEdge, 0);
  assert.equal(strategy.modelUncertaintyHaircut, 0.05);
  assert.match(strategy.entryRule, /fresh Binance trade tick and CLOB WebSocket quote update/i);
  assert.match(strategy.execution, /Binance BTCUSDT/);
  assert.match(strategy.warning, /not a measured win probability/i);
});

test('refresh loads and passes the exact Polymarket beat reference to the indicator', async () => {
  const f = fixture();
  const observedReferences = [];
  f.bot.indicator.evaluate = (_market, _at, _samples, reference) => {
    observedReferences.push(reference);
    return {
      status: 'NO_SIGNAL',
      reason: 'Waiting for indicator confirmation.',
      candidateSide: 'UP',
    };
  };
  f.bot.records['5m'].targetStart = START;
  f.quoteAt(1);

  await f.bot.refresh('5m', f.now());

  assert.equal(f.bot.openingReferences.get(START).price, 100_050);
  assert.ok(observedReferences.some(reference => reference?.price === 100_050));
  assert.ok(observedReferences.every(reference => reference == null
    || reference.start === START));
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

test('buys at the first qualifying tick and caps the order at 1% of available cash', () => {
  const f = fixture();
  f.at(1, { upAsk: 0.4, downAsk: 0.6 });
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.initialShares, 125);
  assert.equal(position.signalConfidence, 82);
  assert.equal(position.signalProbability, 0.55);
  assert.equal(position.conservativeProbability, 0.5);
  assert.ok(Math.abs(position.expectedEdge - 0.1) < 1e-9);
  assert.equal(position.riskBudget, 50);
  assert.equal(position.stakePercent, 0.01);
  assert.equal(f.bot.accounts['5m'].cash, 4950);
  assert.equal(f.bot.records['5m'].decision.action, 'TRADED');

  f.at(30, { upAsk: 0.35, downAsk: 0.65 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1, 'never adds a second entry in the same window');
  assert.equal(f.bot.records['5m'].decision.action, 'ENTRY_USED');
});

test('buy planning has no separate slippage ceiling', () => {
  const f = fixture({ feesEnabled: false });
  const plan = ClobDipStrategyBot.buildBuyPlan(
    { asks: [{ price: 0.995, size: 100 }] },
    f.market,
    5000,
    1,
    50,
  );
  assert.ok(plan);
  assert.equal(plan.fills[0].price, 0.995);
  assert.ok(plan.totalCost <= 50);
});

test('new Binance ticks trigger evaluation immediately using the latest CLOB book', () => {
  const f = fixture();
  f.quoteAt(1, { upAsk: 0.4, downAsk: 0.6 });
  f.bot.running = true;
  f.emitTick();
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 1);
});

test('a signal with no positive edge waits and can enter on a later fresh quote', () => {
  const f = fixture();
  f.at(20, { upAsk: 0.51, downAsk: 0.52 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.last.status, 'NO_EDGE');

  f.at(21, { upAsk: 0.48, downAsk: 0.55 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 21);
});

test('conservative edge is checked at every visible ask level and respects fees', () => {
  const f = fixture({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  f.at(1, {
    upAsk: 0.4,
    downAsk: 0.6,
    upLevels: [{ price: 0.4, size: 4 }, { price: 0.42, size: 50 }, { price: 0.47, size: 100 }],
  });
  const position = f.bot.accounts['5m'].positions[0];
  assert.ok(position.initialShares > 100);
  assert.ok(position.fills.reduce((sum, fill) => sum + fill.shares, 0) > 100);
  assert.ok(position.fills.every(fill => fill.expectedEdge > 0));
  assert.ok(position.totalCost <= 50);
  assert.ok(position.entryFees > 0);
});

test('never exceeds the cash-based cap and sizes down to available positive-edge depth', () => {
  const lowCash = fixture({ cash: 1 });
  lowCash.at(1, { upAsk: 0.4, downAsk: 0.6 });
  if (lowCash.bot.accounts['5m'].positions.length) {
    assert.ok(lowCash.bot.accounts['5m'].positions[0].totalCost <= 0.01);
  }

  const lowDepth = fixture();
  lowDepth.at(1, { upAsk: 0.4, downAsk: 0.6, upDepth: 5 });
  assert.equal(lowDepth.bot.accounts['5m'].positions.length, 1);
  assert.equal(lowDepth.bot.accounts['5m'].positions[0].initialShares, 5);
  assert.ok(lowDepth.bot.accounts['5m'].positions[0].totalCost <= 50);
});

test('a positive-edge signal can enter late in the window without a fixed time cutoff', () => {
  const f = fixture();
  f.at(211, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 211);
});

test('paper position settles at the official market winner and preserves the ledger', async () => {
  const f = fixture({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  f.at(1, { upAsk: 0.4, downAsk: 0.6 });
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
  assert.equal(saved.strategyVersion, 3);
  assert.equal(saved.ledgerReset.archivedClosed, 1);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'old-ledger.json');
  assert.equal(saved.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
  assert.notEqual(saved.historyResetRequestId, previous.historyResetRequestId);
});

test('reset archives the current shadow-era ledger and starts the 1% strategy fresh', async () => {
  const f = fixture();
  const previous = {
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: 4,
    historyResetRequestId: 'invented-btc5m-clob-dip-10s-reset-20261218-v1',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 3000,
        positions: [{
          id: 'current-open',
          strategyId: ClobDipStrategyBot.STRATEGY.id,
          side: 'UP',
          initialShares: 20,
          shares: 20,
          cost: 10,
          entryFees: 0.2,
          proceeds: 0,
        }],
        history: [{
          id: 'current-closed',
          strategyId: ClobDipStrategyBot.STRATEGY.id,
          side: 'DOWN',
          initialShares: 10,
          cost: 5,
          entryFees: 0.1,
          proceeds: 0,
          pnl: -5.1,
        }],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 22,
    shadowPositions: [{ id: 'shadow-open' }],
    shadowHistory: [{ id: 'shadow-closed' }],
  };
  let archivedLedger;
  let saved;
  f.bot.ledgerStore = {
    archive: async ledger => {
      archivedLedger = ledger;
      return '/data/archives/shadow-era-ledger.json';
    },
    save: async payload => { saved = payload; },
  };

  assert.equal(
    await restoreOrResetLedger(f.bot, previous, ClobDipStrategyBot.STRATEGY.id),
    'reset',
  );
  assert.equal(archivedLedger, previous);
  assert.equal(f.bot.accounts['5m'].cash, 5000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(saved.strategyVersion, 3);
  assert.equal(saved.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
  assert.equal(saved.ledgerReset.archivedClosed, 1);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'shadow-era-ledger.json');
  assert.equal(Object.hasOwn(saved, 'shadowPositions'), false);
  assert.equal(Object.hasOwn(saved, 'shadowHistory'), false);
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
  assert.equal(persisted.strategyVersion, 3);
  assert.equal(persisted.accounts['5m'].positions[0].id, 'v1-open');
});

test('version-two indicator ledger upgrades without archiving or resetting history', async () => {
  const f = fixture();
  const trade = {
    id: 'v2-closed',
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    side: 'DOWN',
    initialShares: 12,
    shares: 12,
    cost: 6,
    entryFees: 0,
    proceeds: 0,
    pnl: -6,
  };
  const saved = {
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: 2,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4994,
        positions: [],
        history: [trade],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 1,
    windowSchedules: {},
  };
  let archived = false;
  let persisted;
  f.bot.ledgerStore = {
    archive: async () => { archived = true; },
    save: async payload => { persisted = payload; },
  };

  assert.equal(await restoreOrResetLedger(f.bot, saved, ClobDipStrategyBot.STRATEGY.id), 'restored');
  assert.equal(archived, false);
  assert.equal(f.bot.accounts['5m'].history[0].id, 'v2-closed');
  assert.equal(f.bot.accounts['5m'].cash, 4994);
  assert.equal(persisted.strategyVersion, 3);
  assert.equal(persisted.accounts['5m'].history[0].id, 'v2-closed');
});

test('requested reset archives the existing same-strategy ledger and starts at $5,000', async () => {
  const f = fixture();
  const priorTrade = {
    id: 'pre-reset-trade',
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    side: 'UP',
    initialShares: 10,
    shares: 10,
    cost: 5,
    entryFees: 0,
    proceeds: 0,
    pnl: -5,
  };
  const previous = {
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: 2,
    historyResetRequestId: 'invented-btc5m-first-indicator-1pct-reset-20261219-v1',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4995,
        positions: [],
        history: [priorTrade],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 1,
    windowSchedules: {},
  };
  let archived;
  let persisted;
  f.bot.ledgerStore = {
    archive: async ledger => { archived = ledger; return '/data/archives/before-beat-gate-reset.json'; },
    save: async payload => { persisted = payload; },
  };

  assert.equal(await restoreOrResetLedger(f.bot, previous, ClobDipStrategyBot.STRATEGY.id), 'reset');
  assert.equal(archived, previous);
  assert.equal(f.bot.accounts['5m'].cash, 5000);
  assert.equal(f.bot.accounts['5m'].initialCapital, 5000);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(persisted.strategyVersion, 3);
  assert.equal(persisted.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
  assert.equal(persisted.ledgerReset.archivedClosed, 1);
  assert.equal(persisted.ledgerReset.archiveFile, 'before-beat-gate-reset.json');
});

test('CLOB WebSocket updates both live quotes without changing entry rules or using REST books', async () => {
  let now = START + 5_000;
  const market = {
    id: 'btc-ws-test',
    slug: 'btc-updown-5m-ws-test',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    feeSchedule: null,
    raw: {},
  };
  let handlers;
  let subscribedTokens;
  let restBookCalls = 0;
  let evaluatorCalls = 0;
  let streamClosed = false;
  const marketData = {
    getBtcMarket: async () => market,
    getBtcPriceToBeat: async (_market, at) => ({
      price: 100_000,
      at,
      referenceTimestamp: START,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    }),
    getBook: async () => {
      restBookCalls += 1;
      throw new Error('The active quote path must not poll REST books');
    },
    getMarket: async () => null,
    resolvedWinner: () => null,
    connectMarketStream: (tokens, options) => {
      subscribedTokens = tokens;
      handlers = options;
      return { close: () => { streamClosed = true; } };
    },
  };
  const indicator = {
    evaluate: (_market, at) => signal(at),
    start: async () => {},
    stop: () => {},
    snapshot: () => ({ status: 'CONNECTED', tickAgeMs: 0 }),
    feed: { onTick: () => () => {} },
  };
  const bot = new ClobDipStrategyBot({ marketData, now: () => now, indicator });
  bot.consider = () => { evaluatorCalls += 1; };
  bot.running = true;

  try {
    await bot.refresh('5m', now);
    assert.deepEqual(subscribedTokens, ['token-up', 'token-down']);
    handlers.onStatus({ status: 'CONNECTED', reconnectCount: 0 });
    const initialChecks = evaluatorCalls;
    handlers.onMessage({
      event_type: 'book',
      asset_id: 'token-up',
      timestamp: String(now),
      bids: [{ price: '0.50', size: '500' }],
      asks: [{ price: '0.52', size: '500' }],
    });
    handlers.onMessage({
      event_type: 'book',
      asset_id: 'token-down',
      timestamp: String(now),
      bids: [{ price: '0.47', size: '500' }],
      asks: [{ price: '0.48', size: '500' }],
    });

    assert.equal(bot.records['5m'].quotes.UP.bestAsk, 0.52);
    assert.equal(bot.records['5m'].quotes.DOWN.bestAsk, 0.48);
    assert.equal(evaluatorCalls, initialChecks + 2);
    assert.equal(restBookCalls, 0);

    now += 500;
    handlers.onMessage({
      event_type: 'price_change',
      timestamp: String(now),
      price_changes: [
        { asset_id: 'token-up', side: 'SELL', price: '0.52', size: '0' },
        { asset_id: 'token-up', side: 'SELL', price: '0.53', size: '700' },
        { asset_id: 'token-down', side: 'SELL', price: '0.48', size: '0' },
        { asset_id: 'token-down', side: 'SELL', price: '0.49', size: '700' },
      ],
    });
    assert.equal(bot.records['5m'].quotes.UP.bestAsk, 0.53);
    assert.equal(bot.records['5m'].quotes.DOWN.bestAsk, 0.49);

    now += 100;
    handlers.onMessage({
      event_type: 'best_bid_ask',
      asset_id: 'token-up',
      timestamp: String(now),
      best_bid: '0.51',
      best_ask: '0.52',
    });
    const live = bot.liveQuotesSnapshot();
    assert.equal(live.websocket.status, 'CONNECTED');
    assert.equal(live.quotes.UP.bestAsk, 0.52);
    assert.equal(live.quotes.DOWN.bestAsk, 0.49);
    assert.equal(ClobDipStrategyBot.STRATEGY.maxEntriesPerWindow, 1);
    assert.equal(ClobDipStrategyBot.STRATEGY.riskBudgetPercent, 0.01);
    assert.equal(restBookCalls, 0);
  } finally {
    bot.stop();
  }

  assert.equal(streamClosed, true);
});
