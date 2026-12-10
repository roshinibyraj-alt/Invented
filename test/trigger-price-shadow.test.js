'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Bot = require('../independent-price-recovery-bot');
const TriggerPriceShadow = require('../trigger-price-shadow');
const TriggerPriceShadowStore = require('../trigger-price-shadow-store');

function setup({ targetWindows = 1 } = {}) {
  let now = 1_800_000_000_000;
  const start = now;
  const market = {
    id: 'shadow-test-market',
    slug: 'btc-updown-5m-shadow-test',
    title: 'BTC Up or Down · shadow test',
    start,
    end: start + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feeSchedule: { rate: 0.02, exponent: 1 },
    feesEnabled: true,
    raw: { acceptingOrders: true },
  };
  const bot = new Bot({ now: () => now, marketData: {} });
  const record = bot.records['5m'];
  record.market = market;
  record.targetStart = start;
  const shadow = new TriggerPriceShadow({
    now: () => now,
    planPurchase: Bot.planAllOrNonePurchase,
    freshQuote: bot.freshQuote.bind(bot),
    feesForMarket: Bot.validFeeSchedule,
    targetWindows,
  });
  bot.attachTriggerPriceShadow(shadow);

  function setQuotes(upAsk, downAsk, at = now, size = 10_000) {
    for (const [side, ask] of [['UP', upAsk], ['DOWN', downAsk]]) {
      if (ask == null) {
        delete record.quotes[side];
        continue;
      }
      record.quotes[side] = {
        tokenId: market.tokens[side],
        bestAsk: ask,
        bestBid: Math.max(0.01, ask - 0.01),
        asks: [{ price: ask, size }],
        bids: [{ price: Math.max(0.01, ask - 0.01), size }],
        updatedAt: at,
        exchangeAt: at,
      };
    }
  }

  return {
    bot,
    market,
    record,
    shadow,
    start,
    now: () => now,
    setNow: (value) => { now = value; },
    setQuotes,
    consider: () => bot.consider('5m', now),
  };
}

test('the $0.50 shadow trigger fills independently and now matches the active $0.50 strategy without changing the active ledger', async () => {
  const t = setup();
  await t.shadow.initialize();
  const originalCash = t.bot.accounts['5m'].cash;

  t.setNow(t.start + 1000);
  t.setQuotes(0.39, 0.39, t.now());
  t.consider();
  t.setNow(t.start + 2000);
  t.setQuotes(0.50, 0.39, t.now());
  t.consider();
  assert.equal(t.shadow.state.positions.length, 0, 'shadow waits for the 500 ms fresh-book check');
  assert.equal(t.bot.accounts['5m'].positions.length, 0, 'active strategy also waits for the 500 ms check');

  t.setNow(t.start + 2501);
  t.consider();
  assert.equal(t.shadow.state.positions.length, 0, 'the pre-trigger book cannot fill after latency');
  t.setNow(t.start + 2502);
  t.setQuotes(0.51, 0.39, t.now());
  t.consider();

  assert.equal(t.shadow.state.positions.length, 1);
  assert.equal(t.shadow.state.positions[0].shares, 200);
  assert.equal(t.shadow.state.positions[0].triggerAtOrAbove, 0.50);
  assert.equal(t.shadow.state.positions[0].entryFees > 0, true);
  assert.equal(t.bot.accounts['5m'].positions.length, 1, 'active strategy now uses the same $0.50 trigger');
  assert.equal(t.bot.accounts['5m'].positions[0].triggerAtOrAbove, 0.50);
  assert.ok(t.bot.accounts['5m'].cash < originalCash);
  assert.equal(t.bot.accounts['5m'].history.length, 0);
  const state = t.bot.snapshot();
  assert.equal(state.strategy.id, Bot.STRATEGY.id);
  assert.equal(state.triggerPriceShadow.id, TriggerPriceShadow.ID);
  assert.equal(state.triggerPriceShadow.mode, 'SHADOW_ONLY');
  assert.equal(state.triggerPriceShadow.ordersSubmitted, 0);
  let savedMainLedger = null;
  t.bot.ledgerStore = { async save(payload) { savedMainLedger = payload; } };
  await t.bot.flushLedger();
  assert.equal(Object.hasOwn(savedMainLedger, 'triggerPriceShadow'), false);
});

test('the $0.65 add-on threshold allows six shadow fills, matching the active strategy', async () => {
  const t = setup();
  await t.shadow.initialize();
  t.setNow(t.start + 1000);
  t.setQuotes(0.19, 0.19, t.now());
  t.consider();

  t.setNow(t.start + 2000);
  t.setQuotes(0.50, 0.19, t.now());
  t.consider();
  t.setNow(t.start + 2501);
  t.setQuotes(0.51, 0.19, t.now());
  t.consider();
  assert.equal(t.shadow.state.positions.length, 3);
  assert.equal(t.bot.accounts['5m'].positions.length, 3);

  t.setNow(t.start + 3000);
  t.setQuotes(0.65, 0.19, t.now());
  t.consider();
  t.setNow(t.start + 3501);
  t.setQuotes(0.66, 0.19, t.now());
  t.consider();

  assert.equal(t.shadow.state.positions.length, 6);
  assert.equal(t.shadow.state.positions.filter((position) => position.stage === 'FIRST').length, 3);
  assert.equal(t.shadow.state.positions.filter((position) => position.stage === 'ADD_ON').length, 3);
  assert.equal(t.shadow.state.positions.filter((position) => position.triggerAtOrAbove === 0.65).length, 3);
  assert.equal(t.bot.accounts['5m'].positions.length, 6);
  assert.equal(t.shadow.state.windows[String(t.start)].entries, 6);
});

test('shadow fills remain all-or-none when visible asks cannot cover the rung', async () => {
  const t = setup();
  await t.shadow.initialize();
  t.setNow(t.start + 1000);
  t.setQuotes(0.39, 0.39, t.now(), 100);
  t.consider();
  t.setNow(t.start + 2000);
  t.setQuotes(0.50, 0.39, t.now(), 100);
  t.consider();
  t.setNow(t.start + 2501);
  t.setQuotes(0.51, 0.39, t.now(), 100);
  t.consider();

  assert.equal(t.shadow.state.positions.length, 0);
  assert.equal(t.shadow.state.cash, 5000);
  const up = t.shadow.state.windows[String(t.start)].sides.UP.rungs;
  assert.equal(up['dip-040-first-050'].status, 'BLOCKED');
  assert.equal(up['dip-040-first-050'].lastSweep.shortfallShares, 100);
});

test('shadow resolution records fee-net P&L and saves separately from the active ledger', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trigger-shadow-'));
  const activeLedgerPath = path.join(directory, 'paper-ledger.json');
  const shadowPath = path.join(directory, 'trigger-price-shadow.json');
  const activeLedger = JSON.stringify({ strategyId: 'unchanged', account: { cash: 5000 } });
  fs.writeFileSync(activeLedgerPath, activeLedger);
  const store = new TriggerPriceShadowStore(shadowPath);
  const t = setup();
  t.shadow.store = store;
  await t.shadow.initialize();
  t.setNow(t.start + 1000);
  t.setQuotes(0.39, 0.39, t.now());
  t.consider();
  t.setNow(t.start + 2000);
  t.setQuotes(0.50, 0.39, t.now());
  t.consider();
  t.setNow(t.start + 2501);
  t.setQuotes(0.51, 0.39, t.now());
  t.consider();
  await t.shadow.flush();

  const open = t.shadow.state.positions[0];
  t.setNow(t.market.end + 1000);
  await t.shadow.settle(t.now(), {
    async getMarket(marketId) { return { id: marketId }; },
    resolvedWinner() { return 'UP'; },
  }, { positions: [], history: [] });
  await t.shadow.flush();

  const closed = t.shadow.state.history[0];
  assert.equal(closed.status, 'RESOLVED');
  assert.equal(closed.pnl, closed.shares - closed.cost - closed.entryFees);
  assert.equal(t.shadow.state.cash, 5000 - open.cost - open.entryFees + closed.shares);
  assert.equal(t.shadow.snapshot(null, t.now()).shadow.realizedNetPnl, closed.pnl);
  assert.equal(fs.readFileSync(activeLedgerPath, 'utf8'), activeLedger);
  assert.equal(store.load().history.length, 1);
  assert.equal(store.load().mode, 'SHADOW_ONLY');

  const resumed = new TriggerPriceShadow({
    now: () => t.now(),
    planPurchase: Bot.planAllOrNonePurchase,
    freshQuote: t.bot.freshQuote.bind(t.bot),
    feesForMarket: Bot.validFeeSchedule,
    store,
  });
  await resumed.initialize(store.load());
  assert.equal(resumed.state.history.length, 1);
  assert.equal(resumed.state.history[0].pnl, closed.pnl);
  assert.equal(resumed.state.sampledWindowStarts.length, 1);
  assert.equal(resumed.state.status, 'COMPLETE');
});

test('dashboard identifies the trigger comparator as a distinct paper-only test', () => {
  const dashboard = fs.readFileSync(path.join(__dirname, '..', 'public', 'price-recovery-dashboard.html'), 'utf8');
  assert.match(dashboard, /Shadow test · \$0\.50 first \/ \$0\.65 add-on/);
  assert.match(dashboard, /renderTriggerPriceShadow\(state\.triggerPriceShadow\)/);
  assert.match(dashboard, /No orders are sent; the active strategy and account ledger stay unchanged/);
});
