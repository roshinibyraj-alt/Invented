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
    upProbability: 0.85,
    downProbability: 0.15,
    sideProbability: 0.85,
    conservativeUpProbability: 0.8,
    conservativeDownProbability: 0.2,
    conservativeSideProbability: 0.8,
    minimumWinProbability: 0.55,
    spot: 100_100,
    windowOpen: 100_100,
    momentumProjection: {
      velocityUsdPerSecond: 1.5,
      horizonVelocities: { '5s': 1.2, '10s': 1.5, '20s': 1.7 },
      positiveHorizonCount: 3,
      negativeHorizonCount: 0,
      distanceFromBeatUsd: -15,
      upSecondsToBeat: 10,
      downSecondsToBeat: null,
      upCanReachBeat: true,
      downCanReachBeat: false,
    },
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

test('strategy is paper-only with fixed fresh-trigger budgets and one uniform ask threshold', () => {
  const strategy = ClobDipStrategyBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.version, 11);
  assert.equal(strategy.startingCapital, 20_000);
  assert.equal(strategy.maxEntriesPerWindow, 20);
  assert.equal(strategy.maxTriggerFiresPerSidePerWindow, 10);
  assert.equal(strategy.triggerCooldownMs, 5000);
  assert.equal(strategy.triggerBudgetUsd, 100);
  assert.equal(strategy.minTriggerAsk, 0.05);
  assert.equal(strategy.maxSweepAsk, 0.99);
  assert.equal(strategy.entryWindowStartsAfterSecondsElapsed, 0);
  assert.equal(strategy.minimumWinProbability, 0.55);
  assert.equal(strategy.entryThresholds['0sElapsedToWindowClose'], 0.7);
  assert.equal(Object.hasOwn(strategy, 'shadowEntriesPerWindow'), false);
  assert.match(strategy.entryRule, /five-second BTCUSDT velocity only for momentum/i);
  assert.match(strategy.entryRule, /trailing 15-second average-movement buffer/i);
  assert.match(strategy.entryRule, /from the moment the five-minute window opens/i);
  assert.match(strategy.entryRule, /at or below \$0\.70/i);
  assert.match(strategy.entryRule, /up to 10 UP and 10 DOWN fires per window/i);
  assert.match(strategy.entryRule, /at least five seconds between all fires/i);
  assert.match(strategy.entryRule, /at least 55% conservative estimated chance/i);
  assert.match(strategy.execution, /Binance BTCUSDT/);
  assert.match(strategy.warning, /conservative Gaussian probability estimate/i);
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

test('does not buy when no momentum-to-beat projection exists', () => {
  const f = fixture({
    indicatorResult: at => ({
      status: 'NO_SIGNAL',
      reason: 'Waiting for directional momentum.',
      at,
      candidateSide: 'UP',
      confidence: 61,
      upProbability: 0.51,
      downProbability: 0.49,
    }),
  });
  f.at(180, { upAsk: 0.25 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'WAIT');
});

test('does not require the old weighted SIGNAL status when the new projection qualifies', () => {
  const f = fixture({
    indicatorResult: at => signal(at, { status: 'NO_SIGNAL', side: null }),
  });
  f.at(180, { upAsk: 0.25, downAsk: 0.55 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
});

test('a projected side is blocked when its conservative probability is below 55%', () => {
  const f = fixture({
    indicatorResult: at => signal(at, {
      upProbability: 0.58,
      downProbability: 0.42,
      conservativeUpProbability: 0.549,
      conservativeDownProbability: 0.31,
    }),
  });
  f.at(180, { upAsk: 0.25, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].decision.reason, /54\.9%.*below the 55% minimum/i);
  assert.equal(f.bot.windowSchedules[String(START)].triggerStates.UP.triggerCount, 0);
});

test('a projected side at exactly 55% passes the probability gate', () => {
  const f = fixture({
    indicatorResult: at => signal(at, {
      upProbability: 0.7,
      downProbability: 0.3,
      conservativeUpProbability: 0.55,
      conservativeDownProbability: 0.25,
    }),
  });
  f.at(180, { upAsk: 0.25, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].conservativeWinProbability, 0.55);
  assert.equal(f.bot.accounts['5m'].positions[0].minimumWinProbability, 0.55);
});

test('a fast DOWN projection cannot bypass a low DOWN probability when UP probability is high', () => {
  const f = fixture({
    indicatorResult: at => signal(at, {
      upProbability: 0.9,
      downProbability: 0.1,
      conservativeUpProbability: 0.84,
      conservativeDownProbability: 0.12,
      momentumProjection: {
        ...signal(at).momentumProjection,
        velocityUsdPerSecond: -3,
        upCanReachBeat: false,
        downCanReachBeat: true,
        upSecondsToBeat: null,
        downSecondsToBeat: 10,
      },
    }),
  });
  f.at(180, { upAsk: 0.6, downAsk: 0.25 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].decision.reason, /DOWN momentum projection estimates only 12\.0%/i);
});

test('buys $100 including fees when a projected UP cross has an ask below the $0.70 ceiling', () => {
  const f = fixture();
  f.at(180, { upAsk: 0.25, downAsk: 0.6 });
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.initialShares, 400);
  assert.equal(position.riskBudget, 100);
  assert.equal(position.triggerBudgetUsd, 100);
  assert.equal(position.triggerThreshold, 0.7);
  assert.equal(position.maxSweepAsk, 0.99);
  assert.equal(position.totalCost, 100);
  assert.equal(f.bot.accounts['5m'].cash, 4900);
  assert.equal(f.bot.records['5m'].decision.action, 'TRADED');
});

test('a continuing qualifying setup fires once and rearms only after becoming false', () => {
  const f = fixture();
  f.at(180, { upAsk: 0.25, downAsk: 0.6 });
  f.at(181, { upAsk: 0.25, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.at(182, { upAsk: 0.701, downAsk: 0.6 });
  f.at(185, { upAsk: 0.25, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].triggerId, `${START}-UP-2`);
});

test('global cooldown applies across UP and DOWN and permits a valid signal at five seconds', () => {
  const f = fixture({
    indicatorResult: at => {
      const side = at - START < 184_000 ? 'UP' : 'DOWN';
      const base = signal(at);
      return {
        ...base,
        side,
        upProbability: side === 'UP' ? 0.85 : 0.15,
        downProbability: side === 'DOWN' ? 0.85 : 0.15,
        conservativeUpProbability: side === 'UP' ? 0.8 : 0.2,
        conservativeDownProbability: side === 'DOWN' ? 0.8 : 0.2,
        momentumProjection: {
          ...base.momentumProjection,
          upCanReachBeat: side === 'UP',
          downCanReachBeat: side === 'DOWN',
          upSecondsToBeat: side === 'UP' ? 10 : null,
          downSecondsToBeat: side === 'DOWN' ? 10 : null,
        },
      };
    },
  });

  f.at(180, { upAsk: 0.25, downAsk: 0.25 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.at(184, { upAsk: 0.25, downAsk: 0.25 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.records['5m'].decision.action, 'TRIGGER_COOLDOWN');
  assert.equal(f.bot.windowSchedules[String(START)].triggerStates.DOWN.armed, true);
  f.at(185, { upAsk: 0.25, downAsk: 0.25 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.windowSchedules[String(START)].totalTriggerCount, 2);
});

test('each side gets ten fires and the combined window cap is twenty', () => {
  const f = fixture({
    indicatorResult: at => {
      const side = Math.floor((at - START - 180_000) / 6_000) % 2 === 0 ? 'UP' : 'DOWN';
      const base = signal(at);
      return {
        ...base,
        side,
        upProbability: side === 'UP' ? 0.85 : 0.15,
        downProbability: side === 'DOWN' ? 0.85 : 0.15,
        conservativeUpProbability: side === 'UP' ? 0.8 : 0.2,
        conservativeDownProbability: side === 'DOWN' ? 0.8 : 0.2,
        momentumProjection: {
          ...base.momentumProjection,
          upCanReachBeat: side === 'UP',
          downCanReachBeat: side === 'DOWN',
          upSecondsToBeat: side === 'UP' ? 10 : null,
          downSecondsToBeat: side === 'DOWN' ? 10 : null,
        },
      };
    },
  });

  for (let index = 0; index < 20; index += 1) {
    f.at(180 + index * 6, { upAsk: 0.25, downAsk: 0.25, upDepth: 10_000, downDepth: 10_000 });
  }
  const schedule = f.bot.windowSchedules[String(START)];
  assert.equal(f.bot.accounts['5m'].positions.length, 20);
  assert.equal(schedule.totalTriggerCount, 20);
  assert.equal(schedule.triggerStates.UP.triggerCount, 10);
  assert.equal(schedule.triggerStates.DOWN.triggerCount, 10);

  f.at(299, { upAsk: 0.25, downAsk: 0.25, upDepth: 10_000, downDepth: 10_000 });
  assert.equal(f.bot.accounts['5m'].positions.length, 20);
  assert.equal(f.bot.records['5m'].decision.action, 'TRIGGER_LIMIT_REACHED');
});

test('reaching the UP limit still allows DOWN and blocks only further UP fires', () => {
  const f = fixture({
    indicatorResult: at => {
      const offset = Math.round((at - START) / 1000) - 180;
      const side = offset <= 54
        ? offset % 6 === 0 ? 'UP' : null
        : offset === 60 ? 'DOWN'
          : offset === 66 ? 'UP' : null;
      const base = signal(at);
      return {
        ...base,
        side,
        upProbability: side === 'UP' ? 0.85 : 0.15,
        downProbability: side === 'DOWN' ? 0.85 : 0.15,
        conservativeUpProbability: side === 'UP' ? 0.8 : 0.2,
        conservativeDownProbability: side === 'DOWN' ? 0.8 : 0.2,
        momentumProjection: {
          ...base.momentumProjection,
          upCanReachBeat: side === 'UP',
          downCanReachBeat: side === 'DOWN',
          upSecondsToBeat: side === 'UP' ? 10 : null,
          downSecondsToBeat: side === 'DOWN' ? 10 : null,
        },
      };
    },
  });

  for (let i = 0; i < 10; i += 1) {
    f.at(180 + i * 6, { upAsk: 0.25, downAsk: 0.25, upDepth: 10_000 });
    if (i < 9) f.at(181 + i * 6, { upAsk: 0.25, downAsk: 0.25, upDepth: 10_000 });
  }
  f.at(240, { upAsk: 0.25, downAsk: 0.25, downDepth: 10_000 });
  assert.equal(f.bot.windowSchedules[String(START)].triggerStates.UP.triggerCount, 10);
  assert.equal(f.bot.windowSchedules[String(START)].triggerStates.DOWN.triggerCount, 1);
  assert.equal(f.bot.accounts['5m'].positions.length, 11);

  f.at(246, { upAsk: 0.25, downAsk: 0.25, upDepth: 10_000, downDepth: 10_000 });
  assert.equal(f.bot.accounts['5m'].positions.length, 11);
  assert.equal(f.bot.records['5m'].decision.action, 'SIDE_TRIGGER_LIMIT_REACHED');
});

test('a trigger latch survives restart and only rearms after the setup becomes false', () => {
  const first = fixture();
  first.at(180, { upAsk: 0.25, downAsk: 0.6 });
  const saved = structuredClone({
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: ClobDipStrategyBot.STRATEGY.version,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: first.bot.accounts,
    events: first.bot.events,
    tradeSequence: first.bot.tradeSequence,
    windowSchedules: first.bot.windowSchedules,
  });
  saved.strategyVersion = 7;
  delete saved.windowSchedules[String(START)].totalTriggerCount;
  delete saved.windowSchedules[String(START)].lastTriggerAt;

  const restarted = fixture();
  restarted.bot.restoreLedger(saved);
  assert.equal(restarted.bot.windowSchedules[String(START)].totalTriggerCount, 1);
  assert.equal(restarted.bot.windowSchedules[String(START)].lastTriggerAt, START + 180_000);
  restarted.at(181, { upAsk: 0.25, downAsk: 0.6 });
  assert.equal(restarted.bot.accounts['5m'].positions.length, 1);
  restarted.at(182, { upAsk: 0.701, downAsk: 0.6 });
  restarted.at(184, { upAsk: 0.25, downAsk: 0.6 });
  assert.equal(restarted.bot.accounts['5m'].positions.length, 1);
  restarted.at(185, { upAsk: 0.25, downAsk: 0.6 });
  assert.equal(restarted.bot.accounts['5m'].positions.length, 2);
});

test('the at-or-below-$0.70 trigger applies to DOWN late in the window', () => {
  const f = fixture({
    indicatorResult: at => signal(at, {
      side: null,
      upProbability: 0.15,
      downProbability: 0.85,
      conservativeUpProbability: 0.2,
      conservativeDownProbability: 0.8,
      momentumProjection: {
        velocityUsdPerSecond: -2,
        horizonVelocities: { '5s': -1.8, '10s': -2, '20s': -2.2 },
        positiveHorizonCount: 0,
        negativeHorizonCount: 3,
        distanceFromBeatUsd: 10,
        upSecondsToBeat: null,
        downSecondsToBeat: 5,
        upCanReachBeat: false,
        downCanReachBeat: true,
      },
    }),
  });
  f.at(240, { upAsk: 0.7, downAsk: 0.701 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  f.at(241, { upAsk: 0.7, downAsk: 0.70 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].triggerThreshold, 0.7);
});

test('entry is eligible immediately at window open with a best ask at the $0.70 ceiling', () => {
  const f = fixture();
  f.at(0, { upAsk: 0.70, downAsk: 0.7 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].triggerThreshold, 0.7);
});

test('the $0.70 activation threshold remains in force from window open through close', () => {
  const f = fixture();
  f.at(0, { upAsk: 0.701, downAsk: 0.7 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  f.at(299, { upAsk: 0.70, downAsk: 0.7 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].triggerThreshold, 0.7);
});

test('a best ask below $0.05 is blocked, while exactly $0.05 remains eligible', () => {
  const f = fixture();
  f.at(180, { upAsk: 0.049, downAsk: 0.7 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].decision.reason, /below the \$0\.05 minimum trigger price/i);
  assert.equal(f.bot.windowSchedules[String(START)].triggerStates.UP.armed, true);

  f.at(181, { upAsk: 0.05, downAsk: 0.7 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.05);
});

test('sweep uses visible depth up to $0.99 and includes Polymarket fees in the $100 cap', () => {
  const f = fixture({ feesEnabled: false });
  const plan = ClobDipStrategyBot.buildBuyPlan(
    { asks: [
      { price: 0.25, size: 20 },
      { price: 0.75, size: 200 },
      { price: 0.995, size: 200 },
    ] },
    f.market,
    5000,
    100,
    0.99,
  );
  assert.ok(plan);
  assert.deepEqual(plan.fills.map(fill => fill.price), [0.25, 0.75]);
  assert.equal(plan.fills[0].shares, 20);
  assert.ok(plan.fills.every(fill => fill.price <= 0.99));
  assert.ok(plan.totalCost <= 100);
});

test('new Binance ticks trigger evaluation immediately using the latest CLOB book', () => {
  const f = fixture();
  f.quoteAt(180, { upAsk: 0.25, downAsk: 0.6 });
  f.bot.running = true;
  f.emitTick();
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 180);
});

test('does not downsize below the fixed $100 budget when cash is insufficient', () => {
  const f = fixture({ cash: 99.99 });
  f.at(180, { upAsk: 0.25 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'INSUFFICIENT_CASH');
});

test('visible depth can partially fill a trigger without exceeding its $100 budget', () => {
  const f = fixture();
  f.at(180, { upAsk: 0.25, downAsk: 0.6, upDepth: 5 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 5);
  assert.equal(f.bot.accounts['5m'].positions[0].totalCost, 1.25);
});

test('the trigger budget includes actual market fees', () => {
  const f = fixture({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  f.at(180, {
    upAsk: 0.25,
    downAsk: 0.6,
    upLevels: [{ price: 0.25, size: 1000 }],
  });
  const position = f.bot.accounts['5m'].positions[0];
  assert.ok(position.initialShares > 100);
  assert.ok(position.totalCost <= 100);
  assert.ok(position.entryFees > 0);
});

test('does not enter at or after the window close', () => {
  const f = fixture();
  f.at(300, { upAsk: 0.25, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
});

test('paper position settles at the official market winner and preserves the ledger', async () => {
  const f = fixture({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  f.at(180, { upAsk: 0.25, downAsk: 0.6 });
  f.market.winner = 'UP';
  await f.bot.settle(START + 300_001);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].winner, 'UP');
  assert.ok(f.bot.accounts['5m'].history[0].pnl > 0);
});

test('strategy replacement archives the prior ledger and starts at $20,000', async () => {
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
  assert.equal(f.bot.accounts['5m'].cash, 20_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.accounts['5m'].initialCapital, 20_000);
  assert.deepEqual(f.bot.windowSchedules, {});
  assert.equal(saved.strategyId, ClobDipStrategyBot.STRATEGY.id);
  assert.equal(saved.strategyVersion, 11);
  assert.equal(saved.ledgerReset.archivedClosed, 1);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.initialCapital, 20_000);
  assert.equal(saved.ledgerReset.archiveFile, 'old-ledger.json');
  assert.equal(saved.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
  assert.notEqual(saved.historyResetRequestId, previous.historyResetRequestId);
});

test('reset archives the current ledger and starts the $100-trigger strategy at $20,000', async () => {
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
  assert.equal(f.bot.accounts['5m'].cash, 20_000);
  assert.equal(f.bot.accounts['5m'].initialCapital, 20_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(saved.strategyVersion, 11);
  assert.equal(saved.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
  assert.equal(saved.ledgerReset.initialCapital, 20_000);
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
        initialCapital: 20_000,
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
  assert.equal(persisted.strategyVersion, 11);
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
        initialCapital: 20_000,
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
  assert.equal(persisted.strategyVersion, 11);
  assert.equal(persisted.accounts['5m'].history[0].id, 'v2-closed');
});

test('version-four paper ledger preserves balance and history through the minimum-price update', async () => {
  const f = fixture();
  const priorTrade = {
    id: 'v4-closed',
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    side: 'UP',
    initialShares: 20,
    cost: 8,
    entryFees: 0,
    proceeds: 20,
    pnl: 12,
  };
  const saved = {
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: 4,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 20_000,
        cash: 5012,
        positions: [],
        history: [priorTrade],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 1,
    windowSchedules: {},
  };
  let persisted;
  f.bot.ledgerStore = {
    archive: async () => { throw new Error('A rule update must not archive history.'); },
    save: async payload => { persisted = payload; },
  };

  assert.equal(await restoreOrResetLedger(f.bot, saved, ClobDipStrategyBot.STRATEGY.id), 'restored');
  assert.equal(f.bot.accounts['5m'].cash, 5012);
  assert.equal(f.bot.accounts['5m'].history[0].id, 'v4-closed');
  assert.equal(persisted.strategyVersion, 11);
});

test('restores the current version-5 ledger without archiving or resetting it', async () => {
  const f = fixture();
  const priorTrade = {
    id: 'v5-closed',
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    side: 'UP',
    initialShares: 20,
    cost: 8,
    entryFees: 0,
    proceeds: 20,
    pnl: 12,
  };
  const saved = {
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: 5,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 20_000,
        cash: 5012,
        positions: [],
        history: [priorTrade],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 1,
    windowSchedules: {},
  };
  let persisted;
  f.bot.ledgerStore = {
    archive: async () => { throw new Error('A strategy update must preserve the existing ledger.'); },
    save: async payload => { persisted = payload; },
  };

  assert.equal(await restoreOrResetLedger(f.bot, saved, ClobDipStrategyBot.STRATEGY.id), 'restored');
  assert.equal(f.bot.accounts['5m'].cash, 5012);
  assert.equal(f.bot.accounts['5m'].history[0].id, 'v5-closed');
  assert.equal(persisted.strategyVersion, 11);
});

test('restores the deployed version-6 ledger without archiving or resetting it', async () => {
  const f = fixture();
  const priorTrade = {
    id: 'v6-closed',
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    side: 'DOWN',
    initialShares: 12,
    cost: 6,
    entryFees: 0,
    proceeds: 12,
    pnl: 6,
  };
  const saved = {
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: 6,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 20_000,
        cash: 5006,
        positions: [],
        history: [priorTrade],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 1,
    windowSchedules: {},
  };
  let persisted;
  f.bot.ledgerStore = {
    archive: async () => { throw new Error('A timing update must preserve the existing ledger.'); },
    save: async payload => { persisted = payload; },
  };

  assert.equal(await restoreOrResetLedger(f.bot, saved, ClobDipStrategyBot.STRATEGY.id), 'restored');
  assert.equal(f.bot.accounts['5m'].cash, 5006);
  assert.equal(f.bot.accounts['5m'].history[0].id, 'v6-closed');
  assert.equal(persisted.strategyVersion, 11);
});

test('restores the deployed version-7 ledger and derives its shared count and cooldown', async () => {
  const source = fixture();
  source.at(180, { upAsk: 0.25, downAsk: 0.6 });
  const saved = structuredClone({
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    strategyVersion: 7,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: source.bot.accounts,
    events: source.bot.events,
    tradeSequence: source.bot.tradeSequence,
    windowSchedules: source.bot.windowSchedules,
  });
  const oldSchedule = saved.windowSchedules[String(START)];
  delete oldSchedule.totalTriggerCount;
  delete oldSchedule.lastTriggerAt;

  const target = fixture();
  let persisted;
  target.bot.ledgerStore = {
    archive: async () => { throw new Error('A trigger-limit update must not archive history.'); },
    save: async payload => { persisted = payload; },
  };

  assert.equal(
    await restoreOrResetLedger(target.bot, saved, ClobDipStrategyBot.STRATEGY.id),
    'restored',
  );
  assert.equal(target.bot.accounts['5m'].cash, 4900);
  assert.equal(target.bot.accounts['5m'].positions.length, 1);
  assert.equal(target.bot.windowSchedules[String(START)].totalTriggerCount, 1);
  assert.equal(target.bot.windowSchedules[String(START)].lastTriggerAt, START + 180_000);
  assert.equal(persisted.strategyVersion, 11);
});

test('requested reset archives the existing same-strategy ledger and starts at $20,000', async () => {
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
    strategyVersion: 9,
    historyResetRequestId: 'invented-btc5m-momentum-cross-reset-20261222-v2',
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
  assert.equal(f.bot.accounts['5m'].cash, 20_000);
  assert.equal(f.bot.accounts['5m'].initialCapital, 20_000);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(persisted.strategyVersion, 11);
  assert.equal(persisted.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
  assert.equal(persisted.ledgerReset.initialCapital, 20_000);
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
    assert.equal(ClobDipStrategyBot.STRATEGY.maxEntriesPerWindow, 20);
    assert.equal(ClobDipStrategyBot.STRATEGY.triggerBudgetUsd, 100);
    assert.equal(restBookCalls, 0);
  } finally {
    bot.stop();
  }

  assert.equal(streamClosed, true);
});
