'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DipRecovery15mBot = require('../dip-recovery-15m-bot');
const { restoreOrResetLedger } = require('../index');

function makeHarness() {
  let now = 1_800_000_450_000;
  const start = Math.floor(now / DipRecovery15mBot.STRATEGY.windowDurationMs)
    * DipRecovery15mBot.STRATEGY.windowDurationMs;
  const market = {
    id: `btc-15m-${start}`,
    slug: `btc-updown-15m-${start}`,
    title: 'BTC Up or Down',
    start,
    end: start + DipRecovery15mBot.STRATEGY.windowDurationMs,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false,
    raw: { acceptingOrders: true, closed: false },
  };
  const bot = new DipRecovery15mBot({ now: () => now, marketData: {} });
  const record = bot.records['15m'];
  record.market = market;

  function setQuote(side, ask, depth = 5_000, bid = Math.max(0.01, ask - 0.01)) {
    const at = now;
    record.quotes[side] = {
      tokenId: market.tokens[side],
      bestAsk: ask,
      bestBid: bid,
      asks: [{ price: ask, size: depth }],
      bids: [{ price: bid, size: depth }],
      updatedAt: at,
      exchangeAt: at,
    };
  }

  return {
    bot,
    market,
    record,
    setQuote,
    setNow(value) { now = value; },
    now: () => now,
  };
}

test('arms only crossed dip rungs and buys the same side after recovery in the ask band', () => {
  const { bot, market, record, setQuote, now } = makeHarness();
  setQuote('UP', 0.299);
  setQuote('DOWN', 0.701);
  bot.consider('15m', now());

  const schedule = bot.windowSchedules[String(market.start)];
  assert.equal(schedule.levels.UP['0.40'].armed, true);
  assert.equal(schedule.levels.UP['0.35'].armed, true);
  assert.equal(schedule.levels.UP['0.30'].armed, true);
  assert.equal(schedule.levels.UP['0.25'].armed, false);
  assert.equal(schedule.levels.DOWN['0.40'].armed, false);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setQuote('UP', 0.55);
  bot.consider('15m', now());
  const opened = bot.accounts['15m'].positions;
  assert.deepEqual(opened.map(position => position.dipLevel), [0.30, 0.35, 0.40]);
  assert.deepEqual(opened.map(position => position.shares), [300, 200, 100]);
  assert.ok(opened.every(position => position.side === 'UP'));
  assert.ok(opened.every(position => position.entryPrice <= 0.60));
  assert.equal(schedule.lockedSide, 'UP');
  assert.equal(schedule.entriesOpened, 3);
  assert.equal(bot.accounts['15m'].cash, 9_670);
});

test('does not enter outside the recovery band or without full rung depth', () => {
  const { bot, market, record, setQuote, now } = makeHarness();
  setQuote('UP', 0.39);
  setQuote('DOWN', 0.61);
  bot.consider('15m', now());
  setQuote('UP', 0.601);
  bot.consider('15m', now());
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setQuote('UP', 0.55, 99);
  bot.consider('15m', now());
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.windowSchedules[String(market.start)].levels.UP['0.40'].armed, true);

  setQuote('UP', 0.60, 100);
  bot.consider('15m', now());
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].shares, 100);
  assert.equal(bot.accounts['15m'].positions[0].entryPrice, 0.60);
});

test('first filled side locks out the opposing side for the rest of the window', () => {
  const { bot, market, setQuote, now } = makeHarness();
  setQuote('UP', 0.39);
  setQuote('DOWN', 0.40);
  bot.consider('15m', now());
  setQuote('UP', 0.55);
  bot.consider('15m', now());

  const schedule = bot.windowSchedules[String(market.start)];
  assert.equal(schedule.lockedSide, 'UP');
  assert.ok(Object.values(schedule.levels.DOWN).every(rung => rung.blocked && !rung.armed));
  setQuote('DOWN', 0.20);
  bot.consider('15m', now());
  setQuote('DOWN', 0.55);
  bot.consider('15m', now());
  assert.ok(bot.accounts['15m'].positions.every(position => position.side === 'UP'));
});

test('strategy migration archives and preserves balance, full history, and open positions', async () => {
  let archiveCount = 0;
  let archivedLedger = null;
  let written = null;
  const store = {
    async archive(ledger) {
      archiveCount += 1;
      archivedLedger = structuredClone(ledger);
      return '/data/paper-ledger.archive-ema.json';
    },
    async save(ledger) { written = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: DipRecovery15mBot.PREVIOUS_STRATEGY_ID,
    accounts: {
      '15m': {
        initialCapital: 10_000,
        cash: 9_644.72872,
        positions: [{
          id: 'legacy-open',
          side: 'DOWN',
          status: 'OPEN',
          shares: 300,
          initialShares: 300,
          cost: 250,
          entryFees: 1,
          feeRate: 0.02,
          feeExponent: 1,
          windowStart: 1_800_000_000_000,
          windowEnd: 1_800_000_900_000,
        }],
        history: Array.from({ length: 14 }, (_, index) => ({
          id: `old-${index}`,
          pnl: index % 2 ? -5 : 7,
          fees: 0.2,
        })),
        equityCurve: [{ at: 1, equity: 9_700 }],
      },
    },
    events: [{ at: 1, message: 'prior activity' }],
  };
  const bot = new DipRecovery15mBot({ now: () => 1_800_000_450_000, marketData: {}, ledgerStore: store });
  const outcome = await restoreOrResetLedger(bot, oldLedger, DipRecovery15mBot.STRATEGY.id);

  assert.equal(outcome, 'migrated_preserving_history');
  assert.equal(archiveCount, 1);
  assert.deepEqual(archivedLedger, oldLedger);
  assert.equal(written.strategyId, DipRecovery15mBot.STRATEGY.id);
  assert.equal(written.accounts['15m'].initialCapital, 10_000);
  assert.equal(written.accounts['15m'].cash, 9_644.72872);
  assert.equal(written.accounts['15m'].history.length, 14);
  assert.equal(written.accounts['15m'].positions[0].id, 'legacy-open');
  assert.equal(written.strategyMigration.historyPreserved, true);
  assert.equal(written.strategyMigration.preservedClosedTrades, 14);
  assert.equal(written.strategyMigration.preservedOpenPositions, 1);

  const restarted = new DipRecovery15mBot({ now: () => 1_800_000_450_001, marketData: {}, ledgerStore: store });
  restarted.restoreLedger(written);
  assert.equal(restarted.accounts['15m'].cash, 9_644.72872);
  assert.equal(restarted.accounts['15m'].history.length, 14);
  assert.equal(restarted.accounts['15m'].positions[0].id, 'legacy-open');
});
