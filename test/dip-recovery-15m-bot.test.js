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

test('tracks a dip during the first 90 seconds and enters after the delay', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 20_000);
  setQuote('UP', 0.39);
  setQuote('DOWN', 0.80);
  bot.consider('15m', market.start + 20_000);

  const schedule = bot.windowSchedules[String(market.start)];
  assert.equal(schedule.sides.UP.armed, true);
  assert.equal(schedule.sides.UP.lowestAsk, 0.39);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setNow(market.start + 89_999);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 89_999);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setNow(market.start + 90_000);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 90_000);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].shares, 300);
  assert.equal(bot.accounts['15m'].positions[0].entryNumberInWindow, 1);
  assert.equal(bot.accounts['15m'].positions[0].entryAsk, 0.71);
  assert.equal(bot.accounts['15m'].positions[0].stopLossBid, 0.50);
});

test('entry requires a prior dip, an ask in the recovery band, and all 300 visible shares', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 100_000);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setQuote('UP', 0.39);
  bot.consider('15m', market.start + 100_000);
  setQuote('UP', 0.73);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.windowSchedules[String(market.start)].sides.UP.armed, true);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setQuote('UP', 0.70, 299);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setQuote('UP', 0.72, 300);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].requestedShares, 300);
  assert.equal(bot.accounts['15m'].positions[0].entryAsk, 0.72);
});

test('the first side entry uses the only slot and blocks the opposite side', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 100_000);
  setQuote('UP', 0.39);
  setQuote('DOWN', 0.39);
  bot.consider('15m', market.start + 100_000);
  setQuote('DOWN', 0.70);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.windowSchedules[String(market.start)].entriesOpened, 1);
  assert.equal(bot.accounts['15m'].positions[0].side, 'DOWN');
  assert.equal(bot.accounts['15m'].positions[0].entryNumberInWindow, 1);

  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].side, 'DOWN');
  assert.equal(bot.windowSchedules[String(market.start)].entriesOpened, 1);
  assert.equal(bot.windowSchedules[String(market.start)].sides.UP.entered, false);
  assert.equal(bot.windowSchedules[String(market.start)].sides.UP.armed, true);

  setQuote('DOWN', 0.71, 5_000, 0.50);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.accounts['15m'].history.length, 1);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.accounts['15m'].history.length, 1);
  assert.equal(bot.windowSchedules[String(market.start)].entriesOpened, 1);
});

test('when both sides qualify on the same evaluation, only one entry fills', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 100_000);
  setQuote('UP', 0.39);
  setQuote('DOWN', 0.39);
  bot.consider('15m', market.start + 100_000);
  setQuote('UP', 0.71);
  setQuote('DOWN', 0.70);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.windowSchedules[String(market.start)].entriesOpened, 1);
  assert.equal(bot.accounts['15m'].positions[0].side, 'UP');
  assert.equal(bot.accounts['15m'].positions[0].entryNumberInWindow, 1);
  assert.equal(bot.windowSchedules[String(market.start)].sides.DOWN.entered, false);
});

test('when both sides are ready, the earlier fresh quote gets the only entry slot', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 100_000);
  setQuote('UP', 0.39);
  setQuote('DOWN', 0.39);
  bot.consider('15m', market.start + 100_000);

  setQuote('DOWN', 0.70);
  setNow(market.start + 100_001);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 100_001);

  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].side, 'DOWN');
  assert.equal(bot.accounts['15m'].positions[0].entryNumberInWindow, 1);
  assert.equal(bot.windowSchedules[String(market.start)].sides.UP.entered, false);
});

test('best bid at $0.50 triggers a partial stop and retries remaining shares on a fresh book', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 100_000);
  setQuote('UP', 0.39);
  bot.consider('15m', market.start + 100_000);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 100_000);

  const position = bot.accounts['15m'].positions[0];
  setNow(market.start + 120_000);
  setQuote('UP', 0.51, 100, 0.50);
  bot.consider('15m', market.start + 120_000);
  assert.equal(position.stopLossTriggeredAt, market.start + 120_000);
  assert.equal(position.shares, 200);
  assert.equal(position.stopLossState, 'WAITING_FOR_REMAINING_DEPTH');

  setNow(market.start + 121_000);
  setQuote('UP', 0.50, 200, 0.49);
  bot.consider('15m', market.start + 121_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.accounts['15m'].history.length, 1);
  assert.equal(bot.accounts['15m'].history[0].status, 'STOPPED');
  assert.equal(bot.accounts['15m'].history[0].entryNumberInWindow, 1);
  assert.equal(bot.accounts['15m'].history[0].pnl, -65);

  delete bot.windowSchedules[String(market.start)];
  setNow(market.start + 122_000);
  setQuote('UP', 0.39);
  bot.consider('15m', market.start + 122_000);
  setQuote('UP', 0.90);
  bot.consider('15m', market.start + 122_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.accounts['15m'].history.length, 1);
});

test('the recovery ask must remain within the $0.70–$0.72 entry band', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 89_999);
  setQuote('DOWN', 0.39);
  bot.consider('15m', market.start + 89_999);
  setNow(market.start + 90_000);
  setQuote('DOWN', 0.73);
  bot.consider('15m', market.start + 90_000);
  setQuote('DOWN', 0.69);
  bot.consider('15m', market.start + 90_000);
  assert.equal(bot.windowSchedules[String(market.start)].sides.DOWN.armed, true);
  assert.equal(bot.accounts['15m'].positions.length, 0);
});

test('dashboard separates win rates by first and second entries across stop and settlement closes', () => {
  const { bot } = makeHarness();
  bot.accounts['15m'].history = [
    { entryNumberInWindow: 1, pnl: 12 },
    { entryNumberInWindow: 1, pnl: -3 },
    { entryNumberInWindow: 2, pnl: 0 },
    { entryNumberInWindow: 2, pnl: 8 },
  ];
  const rates = bot.snapshot().accounts['15m'].entryWinRates;
  assert.deepEqual(rates.first, {
    closedTrades: 2, wins: 1, losses: 1, breakeven: 0, winRate: 50,
  });
  assert.deepEqual(rates.second, {
    closedTrades: 2, wins: 1, losses: 0, breakeven: 1, winRate: 50,
  });
});

test('the approved reset archives existing history, starts at $10,000, and runs only once', async () => {
  let archiveCount = 0;
  let archived = null;
  let written = null;
  const store = {
    async archive(ledger) {
      archiveCount += 1;
      archived = structuredClone(ledger);
      return '/data/paper-ledger.archive-before-first-entry-reset.json';
    },
    async save(ledger) { written = structuredClone(ledger); },
  };
  const priorLedger = {
    strategyId: DipRecovery15mBot.STRATEGY.id,
    historyResetRequestId: DipRecovery15mBot.PREVIOUS_RESET_REQUEST_ID,
    accounts: {
      '15m': {
        initialCapital: 10_000,
        cash: 10_042.3873,
        positions: [],
        history: Array.from({ length: 31 }, (_, index) => ({
          id: `prior-${index}`,
          pnl: index ? 1 : 12.38731,
        })),
        equityCurve: [{ at: 1, equity: 10_042.3873 }],
      },
    },
    events: [{ type: 'prior-event' }],
    windowSchedules: { 'prior-window': { windowStart: 1, entriesOpened: 1 } },
  };
  const now = 1_800_000_450_000;
  const bot = new DipRecovery15mBot({ now: () => now, marketData: {}, ledgerStore: store });
  const outcome = await restoreOrResetLedger(bot, priorLedger, DipRecovery15mBot.STRATEGY.id);

  assert.equal(outcome, 'reset');
  assert.equal(archiveCount, 1);
  assert.deepEqual(archived, priorLedger);
  assert.equal(written.strategyId, DipRecovery15mBot.STRATEGY.id);
  assert.equal(written.historyResetRequestId, DipRecovery15mBot.RESET_REQUEST_ID);
  assert.equal(written.accounts['15m'].initialCapital, 10_000);
  assert.equal(written.accounts['15m'].cash, 10_000);
  assert.deepEqual(written.accounts['15m'].positions, []);
  assert.deepEqual(written.accounts['15m'].history, []);
  assert.deepEqual(written.accounts['15m'].equityCurve, []);
  assert.equal(written.ledgerReset.archivedClosed, 31);
  assert.equal(written.ledgerReset.archivedOpen, 0);
  assert.match(written.ledgerReset.archiveFile, /paper-ledger\.archive-before-first-entry-reset\.json/);

  const restarted = new DipRecovery15mBot({ now: () => now + 1, marketData: {}, ledgerStore: store });
  const secondOutcome = await restoreOrResetLedger(restarted, written, DipRecovery15mBot.STRATEGY.id);
  assert.equal(secondOutcome, 'restored');
  assert.equal(archiveCount, 1);
  assert.equal(restarted.accounts['15m'].cash, 10_000);
  assert.equal(restarted.accounts['15m'].history.length, 0);
  assert.equal(restarted.accounts['15m'].positions.length, 0);
});

test('restoring the prior strategy archives v2, preserves the ledger, and cancels resting orders', async () => {
  let archiveCount = 0;
  let archivedLedger = null;
  let written = null;
  const store = {
    async archive(ledger) {
      archiveCount += 1;
      archivedLedger = structuredClone(ledger);
      return '/data/paper-ledger.archive-old.json';
    },
    async save(ledger) { written = structuredClone(ledger); },
  };
  const now = 1_800_000_450_000;
  const windowStart = Math.floor(now / DipRecovery15mBot.STRATEGY.windowDurationMs)
    * DipRecovery15mBot.STRATEGY.windowDurationMs;
  const oldLedger = {
    strategyId: DipRecovery15mBot.PREVIOUS_STRATEGY_ID,
    historyResetRequestId: DipRecovery15mBot.PREVIOUS_RESET_REQUEST_ID,
    ledgerReset: { requestId: DipRecovery15mBot.PREVIOUS_RESET_REQUEST_ID, initialCapital: 10_000 },
    accounts: {
      '15m': {
        initialCapital: 10_000,
        cash: 9_644.72872,
        positions: [{
          id: 'legacy-open',
          shares: 300,
          side: 'DOWN',
          windowStart,
          openedAt: now - 1_000,
          entryNumberInWindow: 1,
          stopLossBid: 0.20,
        }],
        history: Array.from({ length: 14 }, (_, index) => ({
          id: `old-${index}`,
          pnl: index % 2 ? -5 : 7,
        })),
      },
    },
    events: [],
    windowSchedules: {
      [String(windowStart)]: {
        windowStart,
        entriesOpened: 2,
        sides: {
          UP: {
            armed: false,
            dippedAt: now - 2_000,
            lowestAsk: 0.31,
            entered: false,
            limitOrder: { status: 'RESTING', limitPrice: 0.50 },
          },
          DOWN: { entered: true, positionId: 'legacy-open', entryNumberInWindow: 1 },
        },
      },
    },
  };
  const bot = new DipRecovery15mBot({ now: () => now, marketData: {}, ledgerStore: store });
  const outcome = await restoreOrResetLedger(bot, oldLedger, DipRecovery15mBot.STRATEGY.id);

  assert.equal(outcome, 'migrated');
  assert.equal(archiveCount, 1);
  assert.deepEqual(archivedLedger, oldLedger);
  assert.equal(written.strategyId, DipRecovery15mBot.STRATEGY.id);
  assert.equal(written.historyResetRequestId, DipRecovery15mBot.RESET_REQUEST_ID);
  assert.equal(written.accounts['15m'].initialCapital, 10_000);
  assert.equal(written.accounts['15m'].cash, 9_644.72872);
  assert.equal(written.accounts['15m'].history.length, 14);
  assert.equal(written.accounts['15m'].positions.length, 1);
  assert.equal(written.accounts['15m'].positions[0].stopLossBid, 0.50);
  assert.equal(written.ledgerReset.initialCapital, 10_000);
  assert.equal(written.strategyMigration.preservedClosed, 14);
  assert.equal(written.strategyMigration.preservedOpen, 1);
  assert.equal(written.strategyMigration.updatedOpenStopsTo, 0.50);
  assert.equal(written.strategyMigration.canceledRestingOrders, 1);
  assert.match(written.strategyMigration.backupFile, /paper-ledger\.archive-old\.json/);
  assert.equal(written.windowSchedules[String(windowStart)].entriesOpened, 1);
  assert.equal(written.windowSchedules[String(windowStart)].sides.UP.limitOrder, null);
  assert.equal(written.windowSchedules[String(windowStart)].sides.UP.armed, true);

  const restarted = new DipRecovery15mBot({ now: () => now + 1, marketData: {}, ledgerStore: store });
  const secondOutcome = await restoreOrResetLedger(restarted, written, DipRecovery15mBot.STRATEGY.id);
  assert.equal(secondOutcome, 'restored');
  assert.equal(archiveCount, 1);
  assert.equal(restarted.accounts['15m'].cash, 9_644.72872);
  assert.equal(restarted.accounts['15m'].history.length, 14);
  assert.equal(restarted.accounts['15m'].positions.length, 1);
  assert.equal(restarted.accounts['15m'].positions[0].stopLossBid, 0.50);
});
