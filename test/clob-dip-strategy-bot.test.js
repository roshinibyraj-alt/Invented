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
  assert.equal(strategy.signalPriceBelow, 0.48);
  assert.equal(strategy.entryIntervalSeconds, 10);
  assert.equal(strategy.sharesPerEntry, 10);
  assert.equal(strategy.minimumEntryAsk, 0.35);
  assert.equal(strategy.maximumEntryAskExclusive, 0.9);
  assert.match(strategy.execution, /No BTC price feed/);
  const bot = new ClobDipStrategyBot({ now: () => START });
  assert.equal(bot.snapshot().feed.btcPriceFeed, 'DISABLED');
  assert.match(bot.snapshot().feed.source, /CLOB/);
});

test('an opening dip signals a side, then buys 10 shares in each 10-second slot', () => {
  const f = fixture();
  f.at(5, { upAsk: 0.47, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].signals.UP.firstDipAsk, 0.47);

  f.at(20, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].initialShares, 10);
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.4);
  assert.equal(f.bot.records['5m'].decision.action, 'TRADED');

  f.at(22, { upAsk: 0.41, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1, 'a slot can fill only once');
  f.at(30, { upAsk: 0.5, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].slotSecond, 30);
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

test('both sides can qualify independently if both dip below $0.48 in the opening period', () => {
  const f = fixture();
  f.at(8, { upAsk: 0.47, downAsk: 0.46 });
  f.at(20, { upAsk: 0.4, downAsk: 0.45 });
  assert.deepEqual(f.bot.accounts['5m'].positions.map(position => position.side).sort(), ['DOWN', 'UP']);
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions.every(position => position.initialShares === 10), true);
});

test('the signal threshold is strict and opening dips are not accepted after 20 seconds', () => {
  const exactBoundary = fixture();
  exactBoundary.at(10, { upAsk: 0.48 });
  exactBoundary.at(20, { upAsk: 0.4 });
  assert.equal(exactBoundary.bot.windowSchedules[String(START)].signals.UP, null);
  assert.equal(exactBoundary.bot.accounts['5m'].positions.length, 0);

  const lateDip = fixture();
  lateDip.at(21, { upAsk: 0.47 });
  lateDip.at(30, { upAsk: 0.4 });
  assert.equal(lateDip.bot.windowSchedules[String(START)].signals.UP, null);
  assert.equal(lateDip.bot.accounts['5m'].positions.length, 0);
});

test('missing CLOB asks never act like a zero-price dip and a slot waits for fresh books', () => {
  const f = fixture();
  f.at(5, { upLevels: [] });
  assert.equal(f.bot.windowSchedules[String(START)].signals.UP, null);
  f.at(10, { upAsk: 0.47 });
  f.at(20, { upLevels: [] });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.records['5m'].decision.action, 'WAIT');
  f.at(22, { upAsk: 0.4 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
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
