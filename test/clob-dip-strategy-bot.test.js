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
    now = START + second * 1000;
    setBooks(options);
    bot.consider('5m', now);
    return bot.records['5m'].decision;
  }

  return { bot, market, at, setBooks, now: () => now };
}

test('strategy is paper-only, weighted-indicator based, and fixed-size per window', () => {
  const strategy = ClobDipStrategyBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.entryDelaySeconds, 15);
  assert.equal(strategy.firstEntrySecond, 20);
  assert.equal(strategy.entryIntervalSeconds, 10);
  assert.equal(strategy.sharesPerEntry, 10);
  assert.equal(strategy.maxEntriesPerWindow, 1);
  assert.equal(strategy.minimumRemainingSeconds, 90);
  assert.equal(strategy.confidenceThreshold, 70);
  assert.equal(strategy.minimumModelProbability, 0.4);
  assert.equal(strategy.maximumModelProbability, 0.55);
  assert.equal(strategy.minimumNetEdge, 0.03);
  assert.match(strategy.execution, /Binance BTCUSDT/);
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
  f.at(20);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'NO_SIGNAL');
});

test('buys one flat 10-share position when score, probability, edge, and CLOB depth qualify', () => {
  const f = fixture();
  f.at(10, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0, 'no entry during stabilization');

  f.at(20, { upAsk: 0.4, downAsk: 0.6 });
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.initialShares, 10);
  assert.equal(position.signalConfidence, 82);
  assert.equal(position.signalProbability, 0.55);
  assert.equal(position.conservativeProbability, 0.5);
  assert.ok(Math.abs(position.expectedEdge - 0.1) < 1e-9);
  assert.equal(f.bot.accounts['5m'].cash, 4996);
  assert.equal(f.bot.records['5m'].decision.action, 'TRADED');

  f.at(30, { upAsk: 0.35, downAsk: 0.65 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1, 'never adds a second entry in the same window');
  assert.equal(f.bot.records['5m'].decision.action, 'ENTRY_USED');
});

test('a signal with insufficient edge skips that slot but can qualify at the next 10-second check', () => {
  const f = fixture();
  f.at(20, { upAsk: 0.48, downAsk: 0.52 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.t20.status, 'SKIPPED');
  assert.match(f.bot.windowSchedules[String(START)].attempts.t20.reason, /require at least 3¢/);

  f.at(30, { upAsk: 0.45, downAsk: 0.55 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 30);
});

test('conservative edge is checked at every visible ask level and respects fees', () => {
  const f = fixture({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  f.at(20, {
    upAsk: 0.4,
    downAsk: 0.6,
    upLevels: [{ price: 0.4, size: 4 }, { price: 0.42, size: 20 }, { price: 0.47, size: 20 }],
  });
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(position.initialShares, 10);
  assert.equal(position.fills.reduce((sum, fill) => sum + fill.shares, 0), 10);
  assert.ok(position.fills.every(fill => fill.expectedEdge >= 0.03));
  assert.equal(position.entryFees, 0.12108);
});

test('does not reduce scheduled shares silently when cash or edge-qualified depth is insufficient', () => {
  const lowCash = fixture({ cash: 1 });
  lowCash.at(20, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(lowCash.bot.accounts['5m'].positions.length, 0);
  assert.equal(lowCash.bot.windowSchedules[String(START)].attempts.t20.status, 'SKIPPED');

  const lowDepth = fixture();
  lowDepth.at(20, { upAsk: 0.4, downAsk: 0.6, upDepth: 5 });
  assert.equal(lowDepth.bot.accounts['5m'].positions.length, 0);
});

test('the entry cutoff blocks trades once fewer than 90 seconds remain', () => {
  const f = fixture();
  f.at(211, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'TIME_CUTOFF');
});

test('paper position settles at the official market winner and preserves the ledger', async () => {
  const f = fixture({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  f.at(20, { upAsk: 0.4, downAsk: 0.6 });
  f.market.winner = 'UP';
  await f.bot.settle(START + 300_001);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].winner, 'UP');
  assert.equal(f.bot.accounts['5m'].history[0].pnl, 5.88);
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
  assert.equal(saved.strategyVersion, 1);
  assert.equal(saved.ledgerReset.archivedClosed, 1);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'old-ledger.json');
  assert.equal(saved.historyResetRequestId, previous.historyResetRequestId);
});
