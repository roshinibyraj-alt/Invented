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

test('tracks a dip during the first 30 seconds, then rests a limit until it fills', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 20_000);
  setQuote('UP', 0.39);
  setQuote('DOWN', 0.80);
  bot.consider('15m', market.start + 20_000);

  const schedule = bot.windowSchedules[String(market.start)];
  assert.equal(schedule.sides.UP.armed, true);
  assert.equal(schedule.sides.UP.lowestAsk, 0.39);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setNow(market.start + 29_999);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 29_999);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setNow(market.start + 30_000);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 30_000);
  const order = bot.windowSchedules[String(market.start)].sides.UP.limitOrder;
  assert.equal(order.status, 'RESTING');
  assert.equal(order.limitPrice, 0.50);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setNow(market.start + 31_000);
  setQuote('UP', 0.50);
  bot.consider('15m', market.start + 31_000);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].shares, 300);
  assert.equal(bot.accounts['15m'].positions[0].entryNumberInWindow, 1);
  assert.equal(bot.accounts['15m'].positions[0].entryPrice, 0.50);
  assert.equal(bot.accounts['15m'].positions[0].stopLossBid, 0.20);
  assert.equal(order.status, 'FILLED');
});

test('entry requires a prior dip and fills at $0.50 only with all 300 visible shares', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 100_000);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setQuote('UP', 0.39);
  bot.consider('15m', market.start + 100_000);
  setQuote('UP', 0.73);
  bot.consider('15m', market.start + 100_000);
  let order = bot.windowSchedules[String(market.start)].sides.UP.limitOrder;
  assert.equal(order.status, 'RESTING');
  assert.equal(order.triggerAsk, 0.73);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setQuote('UP', 0.50, 299);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);

  setQuote('UP', 0.50, 300);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 1);
  assert.equal(bot.accounts['15m'].positions[0].requestedShares, 300);
  assert.equal(bot.accounts['15m'].positions[0].entryAsk, 0.50);
  assert.equal(bot.accounts['15m'].positions[0].entryPrice, 0.50);
  order = bot.windowSchedules[String(market.start)].sides.UP.limitOrder;
  assert.equal(order.fillPrice, 0.50);
});

test('UP and DOWN place and fill independent limits once each', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 100_000);
  setQuote('UP', 0.39);
  setQuote('DOWN', 0.39);
  bot.consider('15m', market.start + 100_000);
  setQuote('UP', 0.71);
  setQuote('DOWN', 0.70);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.windowSchedules[String(market.start)].entriesOpened, 2);

  setQuote('UP', 0.50);
  setQuote('DOWN', 0.50);
  bot.consider('15m', market.start + 100_000);
  const positions = bot.accounts['15m'].positions;
  assert.equal(positions.length, 2);
  assert.deepEqual(positions.map(position => position.side), ['DOWN', 'UP']);
  assert.deepEqual(positions.map(position => position.entryNumberInWindow), [2, 1]);
  assert.equal(bot.windowSchedules[String(market.start)].entriesOpened, 2);

  setQuote('UP', 0.39);
  setQuote('DOWN', 0.39);
  bot.consider('15m', market.start + 100_000);
  assert.equal(bot.accounts['15m'].positions.length, 2);
  assert.equal(bot.accounts['15m'].history.length, 0);
  assert.equal(bot.windowSchedules[String(market.start)].entriesOpened, 2);
});

test('best bid at $0.20 triggers a partial stop and retries remaining shares on a fresh book', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 100_000);
  setQuote('UP', 0.39);
  bot.consider('15m', market.start + 100_000);
  setQuote('UP', 0.71);
  bot.consider('15m', market.start + 100_000);
  setQuote('UP', 0.50);
  bot.consider('15m', market.start + 100_000);

  const position = bot.accounts['15m'].positions[0];
  setNow(market.start + 120_000);
  setQuote('UP', 0.21, 100, 0.20);
  bot.consider('15m', market.start + 120_000);
  assert.equal(position.stopLossTriggeredAt, market.start + 120_000);
  assert.equal(position.shares, 200);
  assert.equal(position.stopLossState, 'WAITING_FOR_REMAINING_DEPTH');

  setNow(market.start + 121_000);
  setQuote('UP', 0.20, 200, 0.19);
  bot.consider('15m', market.start + 121_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.accounts['15m'].history.length, 1);
  assert.equal(bot.accounts['15m'].history[0].status, 'STOPPED');
  assert.equal(bot.accounts['15m'].history[0].entryNumberInWindow, 1);
  assert.equal(bot.accounts['15m'].history[0].pnl, -92);

  delete bot.windowSchedules[String(market.start)];
  setNow(market.start + 122_000);
  setQuote('UP', 0.39);
  bot.consider('15m', market.start + 122_000);
  setQuote('UP', 0.90);
  bot.consider('15m', market.start + 122_000);
  assert.equal(bot.accounts['15m'].positions.length, 0);
  assert.equal(bot.accounts['15m'].history.length, 1);
});

test('a resting order expires at window end without creating a position', () => {
  const { bot, market, setQuote, setNow } = makeHarness();
  setNow(market.start + 10_000);
  setQuote('DOWN', 0.39);
  bot.consider('15m', market.start + 10_000);
  setNow(market.start + 30_000);
  setQuote('DOWN', 0.70);
  bot.consider('15m', market.start + 30_000);

  const order = bot.windowSchedules[String(market.start)].sides.DOWN.limitOrder;
  assert.equal(order.status, 'RESTING');
  setNow(market.end);
  bot.consider('15m', market.end);
  assert.equal(order.status, 'EXPIRED');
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

test('strategy migration archives a backup but preserves cash, history, and the open position', async () => {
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
  const oldLedger = {
    strategyId: DipRecovery15mBot.PREVIOUS_STRATEGY_ID,
    historyResetRequestId: DipRecovery15mBot.RESET_REQUEST_ID,
    ledgerReset: { requestId: DipRecovery15mBot.RESET_REQUEST_ID, initialCapital: 10_000 },
    accounts: {
      '15m': {
        initialCapital: 10_000,
        cash: 9_644.72872,
        positions: [{ id: 'legacy-open', shares: 300, side: 'DOWN', stopLossBid: 0.50 }],
        history: Array.from({ length: 14 }, (_, index) => ({
          id: `old-${index}`,
          pnl: index % 2 ? -5 : 7,
        })),
      },
    },
    events: [],
    windowSchedules: {},
  };
  const bot = new DipRecovery15mBot({ now: () => 1_800_000_450_000, marketData: {}, ledgerStore: store });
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
  assert.equal(written.accounts['15m'].positions[0].stopLossBid, 0.20);
  assert.equal(written.ledgerReset.initialCapital, 10_000);
  assert.equal(written.strategyMigration.preservedClosed, 14);
  assert.equal(written.strategyMigration.preservedOpen, 1);
  assert.equal(written.strategyMigration.updatedOpenStopsTo, 0.20);
  assert.match(written.strategyMigration.backupFile, /paper-ledger\.archive-old\.json/);

  const restarted = new DipRecovery15mBot({ now: () => 1_800_000_450_001, marketData: {}, ledgerStore: store });
  const secondOutcome = await restoreOrResetLedger(restarted, written, DipRecovery15mBot.STRATEGY.id);
  assert.equal(secondOutcome, 'restored');
  assert.equal(archiveCount, 1);
  assert.equal(restarted.accounts['15m'].cash, 9_644.72872);
  assert.equal(restarted.accounts['15m'].history.length, 14);
  assert.equal(restarted.accounts['15m'].positions.length, 1);
  assert.equal(restarted.accounts['15m'].positions[0].stopLossBid, 0.20);
});
