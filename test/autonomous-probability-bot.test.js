'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AutonomousProbabilityBot = require('../autonomous-probability-bot');
const ChainlinkOnlyProbabilityFeed = require('../chainlink-only-probability-feed');
const { quote } = require('../calibrated-bot');
const { fit, featuresFromForecast } = require('../autonomous-learning-model');
const { restoreOrResetLedger } = require('../index');

const START = 1_750_000_000_000;

function readyModel(overrides = {}) {
  return {
    status: 'READY',
    reason: 'Synthetic test forecast.',
    at: START + 220_000,
    spot: 100_010,
    beatPrice: 100_000,
    distanceUsd: 10,
    momentumUsdPerSecond: 0.2,
    expectedRemainingMoveUsd: 40,
    sigmaPerRootSecond: 2,
    uncertaintyMargin: 0.08,
    up: 0.8,
    down: 0.2,
    lowerUp: 0.72,
    lowerDown: 0.12,
    ...overrides,
  };
}

function seedValidatedCalibration(bot, model, { winner = 'UP', raw = 0.5, candidate = 0.75, count = 120 } = {}) {
  const features = featuresFromForecast(model);
  bot.validationSamples = Array.from({ length: count }, (_, index) => ({
    windowStart: START - (index + 1) * 300_000,
    winner,
    learningFeatures: features,
    rawProbabilityUpAtCapture: raw,
    candidateProbabilityUpAtCapture: candidate,
  }));
  bot.learnerState = fit(bot.validationSamples);
}

function fixture({
  model = readyModel(),
  feesEnabled = false,
  cash = 5000,
  validated = false,
  calibration,
  priorLosses = 0,
} = {}) {
  let now = START + 220_000;
  const market = {
    id: 'btc-5m-autonomous-test',
    slug: 'btc-updown-5m-autonomous-test',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled,
    feeSchedule: feesEnabled ? { rate: 0.02, exponent: 1 } : null,
    raw: {},
  };
  const data = {
    getMarket: async () => ({ ...market, winner: market.winner, closed: !!market.winner }),
    resolvedWinner: resolved => resolved.winner || null,
  };
  const feed = {
    evaluate: () => model,
    snapshot: () => ({ chainlink: { status: 'READY' }, binance: { samples: 600 }, reference: null }),
    refreshHistory: async () => {},
    refreshReference: async () => {},
    start() {},
    stop() {},
  };
  const bot = new AutonomousProbabilityBot({ marketData: data, feed, now: () => now });
  if (validated) seedValidatedCalibration(bot, model, calibration);
  bot.accounts['5m'].cash = cash;
  bot.accounts['5m'].history = Array.from({ length: priorLosses }, (_, index) => ({
    id: `prior-loss-${index}`,
    side: 'UP',
    winner: 'DOWN',
    pnl: -1,
  }));
  const record = bot.records['5m'];
  record.market = market;

  function setBooks({
    upAsk = 0.60,
    downAsk = 0.42,
    upBid = upAsk - 0.01,
    downBid = downAsk - 0.01,
    upDepth = 1000,
    downDepth = 1000,
    exchangeAgeMs = 0,
  } = {}) {
    for (const [side, ask, bid, depth] of [
      ['UP', upAsk, upBid, upDepth],
      ['DOWN', downAsk, downBid, downDepth],
    ]) {
      record.quotes[side] = quote({
        asset_id: market.tokens[side],
        timestamp: now - exchangeAgeMs,
        bids: [{ price: String(bid), size: '1000' }],
        asks: [{ price: String(ask), size: String(depth) }],
      }, market, side, now);
    }
  }
  function at(second, options = {}) {
    now = START + second * 1000;
    setBooks(options);
    bot.consider('5m', now);
    return record.decision;
  }
  return { bot, market, record, at, setBooks, now: () => now };
}

test('strategy is paper-only, has bounded risk, and uses the specified decision window', () => {
  const strategy = AutonomousProbabilityBot.STRATEGY;
  assert.equal(strategy.id, 'invented-btc5m-autonomous-learning-v1');
  assert.equal(strategy.liveTradingEnabled, false);
  assert.deepEqual(strategy.decisionWindowSecondsRemaining, [60, 120]);
  assert.equal(strategy.maxStakePerWindowPct, 0.01);
  assert.equal(strategy.maxOpenExposurePct, 0.05);
  assert.equal(strategy.minimumConservativeEdge, 0.03);
  assert.equal(strategy.minimumEntryValidationSamples, 40);
  assert.equal(strategy.maximumEntryBrierScore, 0.30);
});

test('the active bot defaults to Chainlink-only with Binance explicitly disabled', () => {
  const bot = new AutonomousProbabilityBot({ now: () => START });
  assert.ok(bot.feed instanceof ChainlinkOnlyProbabilityFeed);
  assert.equal(bot.feed.snapshot().chainlinkOnly, true);
  assert.equal(bot.feed.snapshot().fallbackDisabled, true);
  assert.equal(bot.feed.snapshot().binance.status, 'DISABLED');
  bot.feed.stop();
});

test('switching to Chainlink-only keeps paper trades and archives old Binance calibration', () => {
  const f = fixture();
  const oldSample = {
    windowStart: START - 300_000,
    winner: 'DOWN',
    learningFeatures: [0.5, 0.2, 0.1],
    rawProbabilityUpAtCapture: 0.7,
    candidateProbabilityUpAtCapture: 0.6,
  };
  const priorTrade = {
    id: 'prior-binance-trade',
    strategyId: AutonomousProbabilityBot.STRATEGY.id,
    side: 'DOWN',
    initialShares: 10,
    grossCost: 2,
    entryFees: 0.1,
    proceeds: 0,
    pnl: -2.1,
  };
  const saved = {
    strategyId: AutonomousProbabilityBot.STRATEGY.id,
    historyResetRequestId: AutonomousProbabilityBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4997.9,
        positions: [],
        history: [priorTrade],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 1,
    validationSamples: [oldSample],
    learnerState: fit([oldSample]),
    windowSchedules: {},
  };
  const restored = new AutonomousProbabilityBot({ feed: f.bot.feed, now: f.now });

  restored.restoreLedger(saved);

  assert.equal(restored.accounts['5m'].cash, 4997.9);
  assert.deepEqual(restored.accounts['5m'].history, [priorTrade]);
  assert.equal(restored.validationSamples.length, 0);
  assert.equal(restored.learnerState.sampleCount, 0);
  assert.deepEqual(
    restored.archivedValidationBySource['binance-btcusdt-aggtrade-v1'],
    [oldSample],
  );
  assert.match(restored.events[0].message, /paper trades, open positions, and balance are preserved/);
});

test('model remains blocked before calibration, then enters once after calibrated edge validation', () => {
  const unvalidated = fixture({ feesEnabled: true });
  unvalidated.at(220, { upAsk: 0.03, downAsk: 0.98 });
  assert.equal(unvalidated.bot.accounts['5m'].positions.length, 0);
  assert.equal(unvalidated.record.decision.action, 'NO_TRADE');
  assert.match(unvalidated.record.decision.reason, /Entries blocked/);

  const f = fixture({ feesEnabled: true, validated: true });
  f.at(80);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.record.decision.reason, /120 seconds remaining/);

  f.at(220);
  const account = f.bot.accounts['5m'];
  assert.equal(account.positions.length, 1);
  const position = account.positions[0];
  assert.equal(position.side, 'UP');
  assert.ok(position.initialShares > 1);
  assert.ok(position.totalCost <= 50.00001, 'per-window exposure must not exceed one percent of $5,000');
  assert.ok(position.entryFees > 0);
  assert.ok(position.entryModel.conservativeEdge >= 0.03);
  assert.ok(position.mark, 'the dashboard should have an entry-time mark');
  assert.equal(f.bot.validationSamples.length, 121);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.autonomous.action, 'TRADED');

  f.at(221, { upAsk: 0.59, downAsk: 0.41 });
  assert.equal(account.positions.length, 1, 'a window may only enter once');
});

test('provisional calibration permits paper entry while showing the weaker validation status', () => {
  const f = fixture({
    feesEnabled: true,
    validated: true,
    calibration: { winner: 'DOWN', raw: 0.54, candidate: 0.526, count: 120 },
  });
  f.at(220, { upAsk: 0.03, downAsk: 0.98 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.records['5m'].model.entryMode, 'PROVISIONAL');
  assert.match(f.bot.records['5m'].model.learningGuard, /Provisional entries enabled/);
});

test('the model abstains when neither side clears the conservative fee-adjusted edge', () => {
  const f = fixture({
    validated: true,
    model: readyModel({ up: 0.62, down: 0.38, lowerUp: 0.55, lowerDown: 0.31 }),
  });
  f.at(220, { upAsk: 0.95, downAsk: 0.35 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.autonomous.action, 'NO_TRADE');
  assert.match(f.record.decision.reason, /minimum 3\.0¢/);
});

test('DOWN can enter after prior losing UP trades when its validated conservative edge qualifies', () => {
  const model = readyModel({ up: 0.35, down: 0.65, lowerUp: 0.27, lowerDown: 0.57 });
  const f = fixture({
    model,
    validated: true,
    calibration: { winner: 'DOWN', raw: 0.5, candidate: 0.25, count: 120 },
    priorLosses: 9,
  });
  f.at(220, { upAsk: 0.55, downAsk: 0.35 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.windowSchedules[String(START)].attempts.autonomous.action, 'TRADED');
});

test('a missing UP ask cannot become a false zero-price edge', () => {
  const model = readyModel({ up: 0.35, down: 0.65, lowerUp: 0.27, lowerDown: 0.57 });
  const f = fixture({
    model,
    validated: true,
    calibration: { winner: 'DOWN', raw: 0.5, candidate: 0.25, count: 120 },
  });
  f.at(220, { upAsk: null, upBid: 0.01, downAsk: 0.35 });
  assert.equal(f.record.edges.UP.bestAsk, null);
  assert.equal(f.record.edges.UP.allInBestAsk, null);
  assert.equal(f.record.edges.UP.conservativeEdge, null);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.record.decision.action, 'WAIT');
  assert.match(f.record.decision.reason, /fresh UP and DOWN ask books/);
});

test('the bot waits for fresh two-sided books and retries until the decision window closes', () => {
  const f = fixture({ validated: true });
  f.at(220, { exchangeAgeMs: 4000 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.autonomous, undefined);
  assert.match(f.record.decision.reason, /fresh UP and DOWN/);
  f.at(230);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
});

test('missing BTC or opening-reference inputs fail closed without recording a fabricated probability', () => {
  const f = fixture({ model: { status: 'WAITING', reason: 'Binance feed unavailable.' } });
  f.at(220);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.validationSamples.length, 0);
  assert.match(f.record.decision.reason, /Binance feed unavailable/);
});

test('settled positions generate a non-causal review and are incorporated after confirmed resolution', async () => {
  const f = fixture({ validated: true });
  f.at(220);
  const position = f.bot.accounts['5m'].positions[0];
  f.market.winner = 'UP';
  await f.bot.settle(START + 300_001);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].winner, 'UP');
  assert.equal(f.bot.accounts['5m'].history[0].modelReview.outcome, 'WIN');

  await f.bot.settle(START + 330_001);
  const sample = f.bot.validationSamples[0];
  assert.equal(sample.winner, 'UP');
  assert.equal(f.bot.learnerState.sampleCount, 1);
  const settled = f.bot.accounts['5m'].history[0];
  assert.equal(settled.id, position.id);
  assert.equal(settled.modelReview.outcome, 'WIN');
  assert.match(settled.modelReview.summary, /does not prove what caused the result/);
});

test('replacement archives the previous full ledger, resets once to $5,000, then restores the new ledger', async () => {
  const f = fixture();
  const previousLedger = {
    strategyId: AutonomousProbabilityBot.PREVIOUS_STRATEGY_ID,
    accounts: { '5m': { initialCapital: 5000, cash: 0, history: [{ pnl: -5000 }], positions: [] } },
    events: [{ message: 'old history' }],
  };
  let archiveCalls = 0;
  let saved;
  f.bot.ledgerStore = {
    archive: async ledger => {
      archiveCalls += 1;
      assert.equal(ledger, previousLedger);
      return '/data/archives/previous-ledger.json';
    },
    save: async payload => { saved = payload; },
  };
  assert.equal(await restoreOrResetLedger(f.bot, previousLedger, AutonomousProbabilityBot.STRATEGY.id), 'reset');
  assert.equal(archiveCalls, 1);
  assert.equal(f.bot.accounts['5m'].cash, 5000);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(saved.ledgerReset.archiveFile, 'previous-ledger.json');
  assert.equal(saved.historyResetRequestId, AutonomousProbabilityBot.RESET_REQUEST_ID);

  const restored = fixture();
  restored.bot.ledgerStore = { save: async () => {}, archive: async () => { throw new Error('must not archive twice'); } };
  assert.equal(await restoreOrResetLedger(restored.bot, saved, AutonomousProbabilityBot.STRATEGY.id), 'restored');
  assert.equal(restored.bot.accounts['5m'].initialCapital, 5000);
  assert.equal(restored.bot.ledgerReset.requestId, AutonomousProbabilityBot.RESET_REQUEST_ID);
});
