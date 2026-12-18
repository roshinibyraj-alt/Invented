'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');
const { quote } = require('../calibrated-bot');
const { restoreOrResetLedger } = require('../index');

const START = 1_750_000_000_000;

function fixture({ cash = 5000, feesEnabled = false, feeSchedule = null } = {}) {
  let now = START;
  const market = {
    id: 'btc-5m-clob-dip-test',
    slug: 'btc-updown-5m-clob-dip-test',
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
  const bot = new ClobDipStrategyBot({ marketData, now: () => now });
  bot.accounts['5m'].cash = cash;
  bot.records['5m'].market = market;

  function setBooks({
    upAsk = 0.6,
    downAsk = 0.6,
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

test('strategy uses only CLOB prices and declares the requested schedule', () => {
  const strategy = ClobDipStrategyBot.STRATEGY;
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.signalWindowSeconds, 20);
  assert.match(strategy.openingSelectionRule, /lowest observed best ask/i);
  assert.equal(strategy.entryIntervalSeconds, 10);
  assert.equal(strategy.sharesPerEntry, 10);
  assert.equal(strategy.sizeStepIntervalSeconds, 60);
  assert.equal(strategy.sizeStepAskThreshold, 0.6);
  assert.equal(strategy.minimumEntryAsk, 0.35);
  assert.equal(strategy.maximumEntryAskExclusive, 0.9);
  assert.match(strategy.execution, /No BTC price feed/);
  const bot = new ClobDipStrategyBot({ now: () => START });
  assert.equal(bot.snapshot().feed.btcPriceFeed, 'DISABLED');
  assert.match(bot.snapshot().feed.source, /CLOB/);
});

test('buys double at 60-second trading checkpoints only when selected ask is above $0.60', () => {
  const f = fixture();
  f.at(5, { upAsk: 0.4, downAsk: 0.5 });
  f.at(20, { upAsk: 0.5, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.at(-1).initialShares, 10);

  f.at(80, { upAsk: 0.61, downAsk: 0.6 });
  let schedule = f.bot.windowSchedules[String(START)];
  assert.equal(schedule.lastSizeCheckpointSecond, 80);
  assert.equal(schedule.lastSizeCheckpointAsk, 0.61);
  assert.equal(schedule.lastSizeCheckpointQualified, true);
  assert.equal(schedule.sizeMultiplier, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 20);

  f.at(140, { upAsk: 0.6, downAsk: 0.59 });
  schedule = f.bot.windowSchedules[String(START)];
  assert.equal(schedule.lastSizeCheckpointSecond, 140);
  assert.equal(schedule.lastSizeCheckpointQualified, false);
  assert.equal(schedule.sizeMultiplier, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 20);

  f.at(200, { upAsk: 0.61, downAsk: 0.59 });
  schedule = f.bot.windowSchedules[String(START)];
  assert.equal(schedule.sizeMultiplier, 4);
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 40);
  assert.equal(f.bot.snapshot().currentWindow.nextEntryShares, 40);
});

test('the lower opening low selects one side even when both prices stay above $0.48', () => {
  const f = fixture();
  f.at(5, { upAsk: 0.72, downAsk: 0.69 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  f.at(10, { upAsk: 0.71, downAsk: 0.68 });
  f.at(19, { upAsk: 0.73, downAsk: 0.7 });
  assert.equal(f.bot.windowSchedules[String(START)].signals.DOWN, null);

  f.at(20, { upAsk: 0.73, downAsk: 0.8 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.windowSchedules[String(START)].selectedSide, 'DOWN');
  assert.equal(f.bot.windowSchedules[String(START)].signals.DOWN.minimumAsk, 0.68);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 10);
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.8);
  assert.equal(f.bot.records['5m'].decision.action, 'TRADED');

  f.at(22, { upAsk: 0.73, downAsk: 0.79 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1, 'a slot can fill only once');
  f.at(30, { upAsk: 0.73, downAsk: 0.67 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 30);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
});

test('the $0.35 floor and strict $0.90 cap apply separately at every slot', () => {
  const f = fixture();
  f.at(5, { upAsk: 0.47 });
  f.at(20, { upAsk: 0.34 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.t20.UP.status, 'SKIPPED');
  f.at(30, { upAsk: 0.9 });
  assert.equal(f.bot.windowSchedules[String(START)].attempts.t30.UP.status, 'SKIPPED');
  f.at(40, { upAsk: 0.35 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.at(50, { upAsk: 0.899 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  f.at(60, { upAsk: 0.9 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  f.at(70, { upAsk: 0.36 });
  assert.equal(f.bot.accounts['5m'].positions.length, 3);
});

test('the selected side follows whichever side reaches the lower minimum by second 20', () => {
  const f = fixture();
  f.at(8, { upAsk: 0.47, downAsk: 0.46 });
  f.at(12, { upAsk: 0.39, downAsk: 0.43 });
  f.at(19, { upAsk: 0.4, downAsk: 0.42 });
  f.at(20, { upAsk: 0.41, downAsk: 0.41 });
  assert.equal(f.bot.windowSchedules[String(START)].selectedSide, 'UP');
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 10);
});

test('equal opening lows produce no signal, and asks after second 20 cannot change the selection', () => {
  const tie = fixture();
  tie.at(5, { upAsk: 0.4, downAsk: 0.4 });
  tie.at(20, { upAsk: 0.3, downAsk: 0.5 });
  assert.equal(tie.bot.windowSchedules[String(START)].selectedSide, null);
  assert.equal(tie.bot.records['5m'].decision.action, 'NO_SIGNAL');
  assert.equal(tie.bot.accounts['5m'].positions.length, 0);

  const abovePriorThreshold = fixture();
  abovePriorThreshold.at(5, { upAsk: 0.52, downAsk: 0.6 });
  abovePriorThreshold.at(10, { upAsk: 0.55, downAsk: 0.58 });
  abovePriorThreshold.at(20, { upAsk: 0.51, downAsk: 0.59 });
  assert.equal(abovePriorThreshold.bot.windowSchedules[String(START)].selectedSide, 'UP');
  assert.equal(abovePriorThreshold.bot.accounts['5m'].positions.length, 1);

  const lateDip = fixture();
  lateDip.at(21, { upAsk: 0.3, downAsk: 0.9 });
  assert.equal(lateDip.bot.windowSchedules[String(START)].selectedSide, null);
  assert.equal(lateDip.bot.accounts['5m'].positions.length, 0);
});

test('missing opening data on either side prevents an unfair lowest-ask selection', () => {
  const f = fixture();
  f.at(5, { upLevels: [], downAsk: 0.6 });
  f.at(10, { upLevels: [], downAsk: 0.55 });
  f.at(20, { upAsk: 0.2, downAsk: 0.5 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].selectedSide, null);
  assert.equal(f.bot.records['5m'].decision.action, 'NO_SIGNAL');
  f.at(22, { upAsk: 0.4 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0, 'later quotes cannot repair missing opening data');
});

test('a window already open at deployment waits for the next full window', () => {
  const f = fixture();
  f.bot.strategyActivatedAt = START + 10_000;
  f.at(5, { upAsk: 0.2, downAsk: 0.8 });
  f.at(20, { upAsk: 0.2, downAsk: 0.8 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].decision.reason, /next full window/);
});

test('restored threshold-based signals are cleared without resetting account history', () => {
  const source = fixture();
  const saved = {
    strategyId: ClobDipStrategyBot.STRATEGY.id,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        ...source.bot.accounts['5m'],
        history: [{
          id: 'kept-history',
          strategyId: ClobDipStrategyBot.STRATEGY.id,
          side: 'UP',
          initialShares: 10,
          cost: 4,
          entryFees: 0,
          proceeds: 10,
        }],
      },
    },
    events: [],
    tradeSequence: 0,
    windowSchedules: {
      [String(START)]: {
        windowStart: START,
        signals: {
          UP: { side: 'UP', firstDipAt: START + 5000, firstDipAsk: 0.47, minimumAsk: 0.43 },
          DOWN: null,
        },
        attempts: { t20: { UP: { status: 'TRADED' } } },
      },
    },
    entryDepths: {},
  };
  const restored = fixture();
  restored.bot.strategyActivatedAt = START + 10_000;
  restored.bot.restoreLedger(saved);
  const schedule = restored.bot.windowSchedules[String(START)];
  assert.deepEqual(schedule.signals, { UP: null, DOWN: null });
  assert.equal(schedule.selectedSide, null);
  assert.equal(schedule.signalFinalized, false);
  restored.at(30, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(restored.bot.accounts['5m'].positions.length, 0);
  assert.equal(restored.bot.accounts['5m'].history[0].id, 'kept-history');
  assert.equal(restored.bot.records['5m'].decision.action, 'WAIT');
});

test('all 10 shares require visible asks strictly below $0.90 and sufficient cash', () => {
  const f = fixture();
  f.at(5, { upAsk: 0.47 });
  f.at(20, {
    upAsk: 0.89,
    upLevels: [{ price: 0.89, size: 5 }, { price: 0.9, size: 100 }],
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts.t20.UP.status, 'SKIPPED');
  assert.match(f.bot.windowSchedules[String(START)].attempts.t20.UP.reason, /all 10/);

  const lowCash = fixture({ cash: 1 });
  lowCash.at(5, { upAsk: 0.47 });
  lowCash.at(20, { upAsk: 0.4 });
  assert.equal(lowCash.bot.accounts['5m'].positions.length, 0);
});

test('paper entries use the market fee schedule and hold through official resolution', async () => {
  const f = fixture({ feesEnabled: true, feeSchedule: { rate: 0.05, exponent: 1 } });
  f.at(5, { upAsk: 0.47 });
  f.at(20, { upAsk: 0.5 });
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(position.entryFees, 0.125);
  assert.equal(f.bot.accounts['5m'].cash, 4994.875);

  f.market.winner = 'UP';
  await f.bot.settle(START + 300_001);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].winner, 'UP');
  assert.equal(f.bot.accounts['5m'].history[0].pnl, 4.875);
});

test('requested reset archives the prior full ledger and starts a fresh $5,000 account once', async () => {
  const f = fixture();
  const previousLedger = {
    strategyId: 'invented-btc5m-autonomous-learning-v1',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4170.32,
        history: Array.from({ length: 100 }, (_, index) => ({ id: `old-${index}`, pnl: -1 })),
        positions: [{ id: 'old-open', shares: 10 }],
      },
    },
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

  assert.equal(await restoreOrResetLedger(f.bot, previousLedger, ClobDipStrategyBot.STRATEGY.id), 'reset');
  assert.equal(archiveCalls, 1);
  assert.equal(f.bot.accounts['5m'].initialCapital, 5000);
  assert.equal(f.bot.accounts['5m'].cash, 5000);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(saved.ledgerReset.archivedClosed, 100);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'previous-ledger.json');
  assert.equal(saved.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);

  const restored = fixture();
  restored.bot.ledgerStore = {
    save: async () => {},
    archive: async () => { throw new Error('must not archive the same reset twice'); },
  };
  assert.equal(await restoreOrResetLedger(restored.bot, saved, ClobDipStrategyBot.STRATEGY.id), 'restored');
  assert.equal(restored.bot.accounts['5m'].cash, 5000);
  assert.equal(restored.bot.ledgerReset.archivedClosed, 100);
});
