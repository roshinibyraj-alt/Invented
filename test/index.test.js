'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { restoreOrResetLedger } = require('../index');
const CrossPairBot = require('../cross-pair-bot');

function makeStubBot() {
  const calls = { restored: 0, flushed: 0, archived: 0, logs: [] };
  return {
    calls,
    ledgerStore: { async archive() { calls.archived += 1; } },
    restoreLedger() {
      calls.restored += 1;
    },
    async flushLedger() {
      calls.flushed += 1;
    },
    log(message, details) {
      calls.logs.push({ message, details });
    },
  };
}

test('paper startup banner describes the fair-value edge strategy and blocks live orders', () => {
  const source = fs.readFileSync(require.resolve('../index'), 'utf8')
    + fs.readFileSync(require.resolve('../fair-value-edge-bot'), 'utf8');
  assert.match(source, /adaptive fair-value edge strategy/i);
  assert.match(source, /at least 5¢ per share/i);
  assert.match(source, /exactly 300 shares per qualifying trigger/i);
  assert.match(source, /2% per-entry and 5% per-window exposure caps/i);
  assert.match(source, /is skipped rather than resizing the order/i);
  assert.match(source, /best ask of at least \$0\.25/i);
  assert.match(source, /at most one open position across all windows/i);
  assert.match(source, /No sale may reduce net proceeds below its entry cost and fees/i);
  assert.match(source, /15¢ trailing exit can sell only after the break-even floor is met/i);
  assert.match(source, /There is no hard stop or forced cutoff sale/i);
  assert.match(source, /At 3 minutes, entries stop/i);
  assert.match(source, /startingCapital: STARTING_CAPITAL/);
  assert.match(source, /no live orders are enabled/i);
  assert.match(source, /const Bot = FairValueEdgeBot/);
});

test('one-minute pattern archives the old ledger, resets to $5,000 once, then restores', async () => {
  const Bot = require('../btc-one-minute-pattern-bot');
  let archived = null;
  let saved = null;
  const store = {
    async archive(ledger) {
      archived = structuredClone(ledger);
      return '/data/paper-ledger.archive-before-one-minute-pattern.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: 'invented-btc5m-shadow-two-stop-gate-v1',
    accounts: { '5m': {
      initialCapital: 5000, cash: 4200, positions: [{ id: 'old-open' }],
      history: [{ id: 'old-1' }, { id: 'old-2' }], equityCurve: [{ at: 1, equity: 4200 }],
    } },
  };
  const bot = new Bot({ now: () => 1_800_000_000_000, marketData: {} });
  bot.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'reset');
  assert.equal(archived.accounts['5m'].history.length, 2);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
  assert.deepEqual(saved.accounts['5m'].equityCurve, []);
  assert.equal(saved.ledgerReset.archivedClosed, 2);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'paper-ledger.archive-before-one-minute-pattern.json');
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);

  const restarted = new Bot({ now: () => 1_800_000_000_001, marketData: {} });
  restarted.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(archived.accounts['5m'].history.length, 2, 'restart does not archive a second time');
  assert.equal(restarted.accounts['5m'].history.length, 0);
  assert.equal(restarted.accounts['5m'].cash, 5000);
});

test('startup restores history only for the current strategy id', async () => {
  const bot = makeStubBot();
  const status = await restoreOrResetLedger(
    bot,
    { snapshot: { strategy: { id: 'current-strategy' } } },
    'current-strategy',
  );
  assert.equal(status, 'restored');
  assert.equal(bot.calls.restored, 1);
  assert.equal(bot.calls.flushed, 1);
  assert.equal(bot.calls.logs.length, 0);
});

test('startup clears old strategy history and flushes a fresh ledger', async () => {
  const bot = makeStubBot();
  const status = await restoreOrResetLedger(
    bot,
    { snapshot: { strategy: { id: 'previous-strategy' }, positions: [{ id: 'old-position' }] } },
    'current-strategy',
  );
  assert.equal(status, 'reset');
  assert.equal(bot.calls.restored, 0);
  assert.equal(bot.calls.archived, 1);
  assert.equal(bot.calls.flushed, 1);
  assert.equal(bot.calls.logs[0].details.type, 'LEDGER_RESET');
});

test('the simplified execution model resets the previous four-pair paper ledger', async () => {
  const bot = new CrossPairBot();
  bot.ledgerStore = { async archive() {}, async save() {} };
  const status = await restoreOrResetLedger(bot, {
    snapshot: {
      strategy: { id: 'btc-eth-four-pair-inverse-exit-tpsl-paper' },
      positions: [{ id: 'old-position' }],
      account: { cash: 5298 },
    },
  }, CrossPairBot.STRATEGY.id);
  assert.equal(status, 'reset');
  assert.equal(bot.positions.length, 0);
  assert.equal(bot.orders.length, 0);
  assert.equal(bot.crossPairCycles.length, 0);
  assert.equal(bot.cash, require('../config').DEMO_CAPITAL);
  const saved = bot.exportLedger();
  const nextBot = new CrossPairBot();
  assert.equal(await restoreOrResetLedger(nextBot, saved, CrossPairBot.STRATEGY.id), 'restored');
});

test('strategy change fails safely without archival storage', async () => {
  const bot = makeStubBot();
  bot.ledgerStore = null;
  await assert.rejects(restoreOrResetLedger(bot, {strategyId: 'old'}, 'new'), /archiving/);
  assert.equal(bot.calls.flushed, 0);
});
test('recovery strategy resets the old history once and restores future restarts', async () => {
  const Bot = require('../rung-ladder-bot');
  const bot = new Bot();
  let archived = 0;
  bot.ledgerStore = {async archive(){archived++;},async save(){}};
  assert.equal(await restoreOrResetLedger(bot,{
    snapshot:{strategy:{id:'btc-eth-independent-depth-ladders-wide-tp-once'},account:{cash:5000},orders:[{id:'old'}],positions:[{id:'old'}]},
  },Bot.STRATEGY.id),'reset');
  assert.equal(archived,1);
  assert.equal(bot.cash,require('../config').DEMO_CAPITAL);
  assert.equal(bot.positions.length,0);
  assert.equal(bot.orders.length,0);
  const copy = new Bot();
  assert.equal(await restoreOrResetLedger(copy,bot.exportLedger(),Bot.STRATEGY.id),'restored');
  assert.equal(copy.cash,bot.cash);
});

test('price-recovery deployment archives the old wick ledger and resets to $5,000 only once', async () => {
  const Bot = require('../independent-price-recovery-bot');
  let archived = 0;
  let saved = null;
  const store = {
    async archive(ledger) {
      archived += 1;
      assert.equal(ledger.strategyId, 'invented-btc5m-wick-reclaim-opposite-v2');
      return '/data/paper-ledger.json.archive-old-wick.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const bot = new Bot({ now: () => 1_800_000_000_000, marketData: {} });
  bot.ledgerStore = store;
  const oldLedger = {
    strategyId: 'invented-btc5m-wick-reclaim-opposite-v2',
    accounts: {
      '5m': {
        initialCapital: 1500,
        cash: 1200,
        positions: [],
        history: [{ id: 'old-1' }, { id: 'old-2' }],
        equityCurve: [],
      },
    },
  };
  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'reset');
  assert.equal(archived, 1);
   assert.equal(saved.accounts['5m'].cash, 5000);
   assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].positions.length, 0);
  assert.equal(saved.accounts['5m'].history.length, 0);
  assert.equal(saved.ledgerReset.archivedClosed, 2);
  assert.equal(saved.ledgerReset.archivedOpen, 0);
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);

  const restarted = new Bot({ now: () => 1_800_000_000_001, marketData: {} });
  restarted.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(archived, 1);
   assert.equal(restarted.accounts['5m'].cash, 5000);
  assert.equal(restarted.ledgerReset.requestId, Bot.RESET_REQUEST_ID);
});

test('explicit reset request archives the current ledger, starts at $5,000, and does not reset twice', async () => {
  const Bot = require('../independent-price-recovery-bot');
  let archived = null;
  let saved = null;
  const store = {
    async archive(ledger) {
      archived = structuredClone(ledger);
      return '/data/paper-ledger.archive-before-v5-reset.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: Bot.STRATEGY.id,
    historyResetRequestId: 'btc5m-independent-price-recovery-reset-20261210-v4',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4321.25,
        positions: [],
        history: Array.from({ length: 36 }, (_, index) => ({ id: `old-${index + 1}` })),
        equityCurve: [{ at: 1_800_000_000_000, equity: 6123.45 }],
      },
    },
    ledgerReset: {
      requestId: 'btc5m-independent-price-recovery-reset-20261210-v4',
      initialCapital: 5000,
    },
  };
  const bot = new Bot({ now: () => 1_800_000_100_000, marketData: {} });
  bot.ledgerStore = store;

  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'reset');
  assert.equal(archived.accounts['5m'].history.length, 36);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
  assert.deepEqual(saved.accounts['5m'].equityCurve, []);
  assert.equal(saved.ledgerReset.archivedClosed, 36);
  assert.equal(saved.ledgerReset.archivedOpen, 0);
  assert.equal(saved.ledgerReset.requestId, 'btc5m-independent-price-recovery-reset-20261210-v5');
  assert.equal(saved.ledgerReset.archiveFile, 'paper-ledger.archive-before-v5-reset.json');

  const restarted = new Bot({ now: () => 1_800_000_100_001, marketData: {} });
  restarted.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(archived.accounts['5m'].history.length, 36, 'restart does not archive/reset a second time');
  assert.equal(restarted.accounts['5m'].history.length, 0);
  assert.equal(restarted.accounts['5m'].cash, 5000);
});

test('unfiltered recovery update archives the active v2 ledger and resets to $5,000', async () => {
  const Bot = require('../independent-price-recovery-bot');
  let archivedLedger = null;
  let saved = null;
  const bot = new Bot({ now: () => 1_800_000_000_100, marketData: {} });
  bot.ledgerStore = {
    async archive(ledger) { archivedLedger = structuredClone(ledger); return '/data/old-ledger.archive.json'; },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: 'invented-btc5m-independent-price-recovery-ladder-v2',
    historyResetRequestId: 'btc5m-independent-price-recovery-reset-20261209-v2',
    accounts: {
      '5m': {
        initialCapital: 1500,
        cash: 8324.28,
        positions: [],
        history: Array.from({ length: 100 }, (_, index) => ({ id: `closed-${index}` })),
        equityCurve: [{ at: 1, equity: 8324.28 }],
      },
    },
    windowTrades: { '123': { entries: 2 } },
  };

  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'reset');
  assert.equal(archivedLedger.accounts['5m'].history.length, 100);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
  assert.deepEqual(saved.accounts['5m'].equityCurve, []);
  assert.deepEqual(saved.windowTrades, {});
  assert.equal(saved.ledgerReset.archivedClosed, 100);
  assert.equal(saved.ledgerReset.archivedOpen, 0);
  assert.equal(saved.ledgerReset.archiveFile, 'old-ledger.archive.json');
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);
});

test('post-open strategy archives the old ledger and resets once', async () => {
  const Bot = require('../post-open-threshold-bot');
  let archived = null;
  let saved = null;
  const store = {
    async archive(ledger) {
      archived = structuredClone(ledger);
      return '/data/paper-ledger.archive-before-paired.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldStrategyId = 'invented-btc5m-independent-price-recovery-ladder-v5';
  const oldLedger = {
    strategyId: oldStrategyId,
    historyResetRequestId: 'btc5m-independent-price-recovery-reset-20261210-v5',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 3103.36,
        positions: [
          { id: 'old-open-1', strategyId: oldStrategyId, side: 'DOWN', shares: 400, windowStart: 123 },
          { id: 'old-open-2', strategyId: oldStrategyId, side: 'DOWN', shares: 200, windowStart: 123 },
        ],
        history: Array.from({ length: 41 }, (_, index) => ({
          id: `old-closed-${index}`, strategyId: oldStrategyId, pnl: 1,
        })),
        equityCurve: [{ at: 456, equity: 4321 }],
      },
    },
    events: [{ at: 100, message: 'old event' }],
    windowTrades: { '123': { status: 'old strategy' } },
  };
  const bot = new Bot({ now: () => 1_800_000_100_000, marketData: {} });
  bot.ledgerStore = store;

  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'reset');
  assert.equal(archived.accounts['5m'].history.length, 41);
  assert.equal(archived.accounts['5m'].positions.length, 2);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
  assert.deepEqual(saved.accounts['5m'].equityCurve, []);
  assert.equal(saved.shadowAccount.initialCapital, 5000);
  assert.equal(saved.shadowAccount.cash, 5000);
  assert.deepEqual(saved.shadowAccount.positions, []);
  assert.deepEqual(saved.shadowAccount.history, []);
  assert.equal(saved.modeCycle.activeMode, 'SHADOW');
  assert.deepEqual(saved.windowTrades, {});
  assert.equal(saved.ledgerReset.archivedClosed, 41);
  assert.equal(saved.ledgerReset.archivedOpen, 2);
  assert.equal(saved.ledgerReset.toStrategyId, Bot.STRATEGY.id);
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);

  const restarted = new Bot({ now: () => 1_800_000_100_001, marketData: {} });
  restarted.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(restarted.accounts['5m'].cash, 5000);
  assert.equal(restarted.accounts['5m'].history.length, 0);
  assert.equal(restarted.ledgerReset.requestId, Bot.RESET_REQUEST_ID);
  assert.equal(archived.accounts['5m'].history.length, 41, 'restart does not archive/reset twice');
});

test('post-open strategy restart restores its current ledger without resetting again', async () => {
  const Bot = require('../post-open-threshold-bot');
  let archived = 0;
  let flushed = null;
  const position = { id: 'active-down', strategyId: Bot.STRATEGY.id, side: 'DOWN', shares: 200 };
  const closedTrade = { id: 'closed-up', strategyId: Bot.STRATEGY.id, side: 'UP', pnl: 12.5 };
  const ledger = {
    strategyId: Bot.STRATEGY.id,
    historyResetRequestId: Bot.RESET_REQUEST_ID,
    ledgerReset: { requestId: Bot.RESET_REQUEST_ID, initialCapital: 5000 },
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4800,
        positions: [position],
        history: [closedTrade],
      },
    },
    shadowAccount: {
      initialCapital: 5000,
      cash: 5_000,
      positions: [],
      history: [],
      equityCurve: [],
    },
    modeCycle: {
      activeMode: 'PAPER_TRADING',
      currentWindowStart: 1_800_000_000_000,
      nextTradeWindowStart: null,
      lastTradeWindowStart: 1_800_000_000_000,
      lastTradeWindowCompletedAt: null,
      lastShadowQualifiedWindowStart: null,
    },
    events: [],
    windowTrades: { '123': { pairEntryStatus: 'FILLED' } },
  };
  const bot = new Bot({ now: () => 1_800_000_100_000, marketData: {} });
  bot.ledgerStore = {
    async archive() { archived += 1; throw new Error('execution update must not archive'); },
    async save(value) { flushed = structuredClone(value); },
  };

  assert.equal(await restoreOrResetLedger(bot, ledger, Bot.STRATEGY.id), 'restored');
  assert.equal(archived, 0);
  assert.deepEqual(bot.accounts['5m'].positions, [position]);
  assert.deepEqual(bot.accounts['5m'].history, [closedTrade]);
  assert.deepEqual(bot.windowTrades, { '123': { pairEntryStatus: 'FILLED' } });
  assert.equal(bot.historyResetRequestId, Bot.RESET_REQUEST_ID);
  assert.deepEqual(flushed.accounts['5m'].positions, [position]);
  assert.equal(bot.modeCycle.activeMode, 'PAPER_TRADING');
});

test('approved post-open ledger reset archives current activity once and restarts at $5,000', async () => {
  const Bot = require('../post-open-threshold-bot');
  const previousResetId = 'btc5m-paired-binary-reset-20261210-v2';
  const position = { id: 'pre-reset-open', strategyId: Bot.PREVIOUS_STRATEGY_ID, side: 'UP', shares: 200 };
  const trade = { id: 'pre-reset-trade', strategyId: Bot.PREVIOUS_STRATEGY_ID, side: 'DOWN', pnl: -8 };
  const oldLedger = {
    strategyId: Bot.PREVIOUS_STRATEGY_ID,
    historyResetRequestId: previousResetId,
    ledgerReset: { requestId: previousResetId, initialCapital: 5000 },
    accounts: { '5m': { initialCapital: 5000, cash: 4400, positions: [position], history: [trade] } },
    windowTrades: { '456': { pairEntryStatus: 'FILLED' } },
  };
  let archived = null;
  let saved = null;
  let archiveCount = 0;
  const store = {
    async archive(ledger) { archiveCount += 1; archived = structuredClone(ledger); return '/data/paper-ledger.archive-reset-test.json'; },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const bot = new Bot({ now: () => 1_800_000_100_000, marketData: {} });
  bot.ledgerStore = store;

  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'reset');
  assert.deepEqual(archived.accounts['5m'].positions, [position]);
  assert.deepEqual(archived.accounts['5m'].history, [trade]);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
  assert.deepEqual(saved.windowTrades, {});
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archivedClosed, 1);
  assert.equal(archiveCount, 1);

  const restarted = new Bot({ now: () => 1_800_000_100_100, marketData: {} });
  restarted.ledgerStore = { async archive() { throw new Error('reset must not repeat'); }, async save(value) { saved = structuredClone(value); } };
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(archiveCount, 1);
  assert.deepEqual(restarted.accounts['5m'].positions, []);
  assert.deepEqual(restarted.accounts['5m'].history, []);
  assert.equal(restarted.historyResetRequestId, Bot.RESET_REQUEST_ID);
});

test('capital increase tops the active $1,500 ledger to $5,000 once without clearing activity', async () => {
  const Bot = require('../independent-price-recovery-bot');
  let saved = null;
  const store = {
    async archive() { throw new Error('same-strategy capital increase must not archive'); },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const historyTrade = { id: 'closed-after-reset', strategyId: Bot.STRATEGY.id, pnl: 7 };
  const openPosition = { id: 'open-after-reset', strategyId: Bot.STRATEGY.id, side: 'UP' };
  const oldLedger = {
    strategyId: Bot.STRATEGY.id,
    historyResetRequestId: Bot.RESET_REQUEST_ID,
    ledgerReset: { requestId: Bot.RESET_REQUEST_ID, initialCapital: 1500 },
    accounts: {
      '5m': {
        initialCapital: 1500,
        cash: 1200,
        positions: [openPosition],
        history: [historyTrade],
        equityCurve: [{ at: 1, equity: 1250 }],
      },
    },
  };

  const bot = new Bot({ now: () => 1_800_000_010_000, marketData: {} });
  bot.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'restored');
  assert.equal(bot.ensureStartingCapital(), true);
  await bot.flushLedger();
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 4700);
  assert.deepEqual(saved.accounts['5m'].positions, [openPosition]);
  assert.deepEqual(saved.accounts['5m'].history, [historyTrade]);
  assert.equal(saved.capitalAdjustment.amountAdded, 3500);
  assert.equal(saved.ledgerReset.initialCapital, 5000);

  const restarted = new Bot({ now: () => 1_800_000_010_001, marketData: {} });
  restarted.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(restarted.ensureStartingCapital(), false);
  assert.equal(restarted.accounts['5m'].cash, 4700);
  assert.equal(restarted.accounts['5m'].positions.length, 1);
  assert.equal(restarted.accounts['5m'].history.length, 1);
});

test('v5 deployment archives the open v3 ledger and resets once, preserving archive/reset marker', async () => {
  const Bot = require('../independent-price-recovery-bot');
  assert.match(Bot.STRATEGY.id, /ladder-v5$/);
  assert.match(Bot.RESET_REQUEST_ID, /v5$/);
  let archived = null;
  let saved = null;
  const store = {
    async archive(ledger) { archived = structuredClone(ledger); return '/data/v3.archive.json'; },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const bot = new Bot({ now: () => 1_800_000_000_100, marketData: {} });
  bot.ledgerStore = store;
  const v3 = {
    strategyId: 'invented-btc5m-independent-price-recovery-ladder-v3',
    historyResetRequestId: 'btc5m-independent-price-recovery-reset-20261209-v3',
    accounts: { '5m': {
      initialCapital: 5000, cash: 4100,
      positions: [{ id: 'open-1', strategyId: 'invented-btc5m-independent-price-recovery-ladder-v3' }],
      history: [{ id: 'closed-1' }, { id: 'closed-2' }], equityCurve: [{ at: 1, equity: 5000 }],
    } },
    windowTrades: { '1': { entries: 1 } },
  };
  assert.equal(await restoreOrResetLedger(bot, v3, Bot.STRATEGY.id), 'reset');
  assert.equal(archived.accounts['5m'].positions.length, 1);
  assert.equal(saved.strategyId, Bot.STRATEGY.id);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
  assert.deepEqual(saved.windowTrades, {});
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.archivedClosed, 2);
  assert.equal(saved.ledgerReset.archiveFile, 'v3.archive.json');
  assert.equal(saved.ledgerReset.fromStrategyId, 'invented-btc5m-independent-price-recovery-ladder-v3');

  // Restart: marker preserved, no second archive/reset.
  const again = new Bot({ now: () => 1_800_000_000_200, marketData: {} });
  again.ledgerStore = { async archive() { throw new Error('must not archive again'); }, async save(l) { saved = structuredClone(l); } };
  assert.equal(await restoreOrResetLedger(again, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(again.ledgerReset.archiveFile, 'v3.archive.json');
  assert.equal(again.historyResetRequestId, Bot.RESET_REQUEST_ID);
});

test('v5 migration preserves the active v4 ledger, reset marker and open positions without archiving', async () => {
  const Bot = require('../independent-price-recovery-bot');
  const previousId = Bot.PREVIOUS_STRATEGY_ID;
  let archived = 0;
  let saved = null;
  const store = {
    async archive() { archived += 1; throw new Error('v4 ledger must not be archived'); },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const position = {
    id: 'v4-open-position', strategyId: previousId, windowStart: 1_799_999_700_000,
    windowEnd: 1_800_000_000_000, status: 'OPEN', side: 'UP',
  };
  const history = {
    id: 'v4-closed-position', strategyId: previousId, windowStart: 1_799_999_400_000,
    windowEnd: 1_799_999_700_000, status: 'RESOLVED', pnl: 12,
  };
  const ledger = {
    strategyId: previousId,
    historyResetRequestId: Bot.RESET_REQUEST_ID,
    ledgerReset: { requestId: Bot.RESET_REQUEST_ID, toStrategyId: previousId, initialCapital: 5000 },
    shadowComparison: { id: 'obsolete-shadow-metadata' },
    accounts: { '5m': {
      initialCapital: 5000, cash: 4700, positions: [position], history: [history],
      equityCurve: [{ at: 1_800_000_000_000, equity: 4920 }],
    } },
    events: [{ at: 1_800_000_000_000, message: 'kept event' }],
    windowTrades: { '1': { entries: 1 } },
  };
  const bot = new Bot({ now: () => 1_800_000_000_100, marketData: {} });
  bot.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(bot, ledger, Bot.STRATEGY.id), 'migrated');
  assert.equal(archived, 0);
  assert.equal(bot.accounts['5m'].cash, 4700);
  assert.deepEqual(bot.accounts['5m'].positions, [position]);
  assert.deepEqual(bot.accounts['5m'].history, [history]);
  assert.deepEqual(bot.accounts['5m'].equityCurve, ledger.accounts['5m'].equityCurve);
  assert.deepEqual(bot.events, ledger.events);
  assert.deepEqual(bot.windowTrades, ledger.windowTrades);
  assert.equal(bot.historyResetRequestId, Bot.RESET_REQUEST_ID);
  assert.equal(bot.ledgerReset.toStrategyId, previousId);
  assert.equal(saved.strategyId, Bot.STRATEGY.id);
  assert.equal(Object.hasOwn(saved, 'shadowComparison'), false);
});
