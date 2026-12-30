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

const open = bot => bot.accounts['15m'].positions;
function at(h, offset, side, ask, bid, depth) {
  h.setNow(h.market.start + offset);
  h.setQuote(side, ask, depth, bid);
  h.bot.consider('15m', h.market.start + offset);
}

test('buys without any dip, only after 90 seconds and only in the band', () => {
  const h = makeHarness();
  at(h, 89_999, 'UP', 0.71);
  assert.equal(open(h.bot).length, 0);
  at(h, 90_000, 'UP', 0.73);
  at(h, 90_001, 'UP', 0.69);
  assert.equal(open(h.bot).length, 0);
  at(h, 90_002, 'UP', 0.71);
  assert.equal(open(h.bot)[0].shares, 300);
  at(h, 90_003, 'DOWN', 0.71);
  assert.equal(open(h.bot).length, 1);
});

test('a stop re-arms the same window with a size that recovers the loss plus $10', () => {
  const h = makeHarness();
  at(h, 100_000, 'UP', 0.71);
  at(h, 110_000, 'UP', 0.51, 0.50);
  const [stopped] = h.bot.accounts['15m'].history;
  assert.equal(stopped.pnl, -63);
  at(h, 111_000, 'DOWN', 0.71);
  const [next] = open(h.bot);
  assert.equal(next.side, 'DOWN');
  assert.equal(next.entryNumberInWindow, 2);
  assert.equal(next.isRecovery, true);
  assert.ok(next.shares * 0.29 >= 73 - 1e-6 && next.shares * 0.29 < 73.01);
  assert.equal(h.bot.accounts['15m'].recovery.netPnl, -63);
});

test('repeated stops grow the size with no cap and the total carries to the next window', () => {
  const h = makeHarness();
  at(h, 100_000, 'UP', 0.71);
  at(h, 101_000, 'UP', 0.51, 0.50);
  at(h, 102_000, 'UP', 0.71);
  at(h, 103_000, 'UP', 0.51, 0.50);
  at(h, 104_000, 'UP', 0.71);
  assert.ok(open(h.bot)[0].shares > 430);
  at(h, 105_000, 'UP', 0.51, 0.50);
  const recovery = h.bot.accounts['15m'].recovery;
  assert.equal(recovery.stopCount, 3);
  h.market.start += 900_000;
  h.market.end += 900_000;
  at(h, 100_000, 'UP', 0.71);
  assert.ok(open(h.bot)[0].shares > 740);
  assert.equal(open(h.bot)[0].isRecovery, true);
});

test('a settled win completes recovery and size returns to 300', () => {
  const h = makeHarness();
  at(h, 100_000, 'UP', 0.71);
  at(h, 101_000, 'UP', 0.51, 0.50);
  at(h, 102_000, 'UP', 0.71);
  const account = h.bot.accounts['15m'];
  h.market.start += 900_000;
  h.market.end += 900_000;
  at(h, 100_000, 'UP', 0.71);
  assert.equal(open(h.bot).length, 1, 'waits for the earlier recovery trade to settle');
  const [trade] = account.positions.splice(0, 1);
  account.history.unshift({ ...trade, status: 'RESOLVED', pnl: trade.shares * 0.29, closedAt: h.now() });
  at(h, 101_000, 'UP', 0.71);
  assert.equal(account.recovery.active, false);
  assert.equal(open(h.bot)[0].shares, 300);
});

test('no recovery buy while the bid is at the stop, and none after a plain winning window', () => {
  const h = makeHarness();
  at(h, 100_000, 'UP', 0.71);
  at(h, 101_000, 'UP', 0.71, 0.50);
  assert.equal(open(h.bot).length, 0);
  assert.equal(h.bot.accounts['15m'].history.length, 1);
});

test('recovery waits for full depth and survives a restart', () => {
  const h = makeHarness();
  at(h, 100_000, 'UP', 0.71);
  at(h, 101_000, 'UP', 0.51, 0.50);
  at(h, 102_000, 'UP', 0.71, 0.70, 10);
  assert.equal(open(h.bot).length, 0);
  const restored = new DipRecovery15mBot({ now: h.now, marketData: {} });
  restored.restoreLedger(JSON.parse(JSON.stringify({
    strategyId: DipRecovery15mBot.STRATEGY.id,
    historyResetRequestId: DipRecovery15mBot.RESET_REQUEST_ID,
    accounts: h.bot.accounts,
  })));
  assert.equal(restored.accounts['15m'].recovery.netPnl, -63);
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

