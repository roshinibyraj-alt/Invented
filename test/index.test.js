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

test('paper startup banner matches unfiltered two-stage entries and the $0.99 ask ceiling', () => {
  const source = fs.readFileSync(require.resolve('../index'), 'utf8');
  assert.match(source, /both UP and DOWN monitor Polymarket asks without a BTC candle filter/i);
  assert.match(source, /first recovery trigger locks the window/);
  assert.match(source, /200-share first trigger at >=\s*\$0\.50 and a separate 400-share add-on at >=\s*\$0\.65/i);
  assert.match(source, /up to six entries totaling 1,800 shares per window/i);
  assert.match(source, /shared fresh visible ask depth/i);
  assert.doesNotMatch(source, /Binance BTCUSDT closed 5-minute candle gates entries/i);
  assert.match(source, /demo capital \$5,000/i);
  assert.match(source, /Entries remain eligible until window close/);
  assert.match(source, /\$0\.99 maximum ask/);
  assert.doesNotMatch(source, /No new fills at or after 150 seconds/);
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

test('v4 deployment archives the open v3 ledger and resets once, preserving archive/reset marker', async () => {
  const Bot = require('../independent-price-recovery-bot');
  assert.match(Bot.STRATEGY.id, /ladder-v4$/);
  assert.match(Bot.RESET_REQUEST_ID, /v4$/);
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
