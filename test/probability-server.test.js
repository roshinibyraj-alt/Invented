'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const PostOpenThresholdBot = require('../post-open-threshold-bot');
const startServer = require('../server');

function quote(side, now, ask, bid) {
  return {
    tokenId: side === 'UP' ? 'up-token' : 'down-token',
    bestAsk: ask,
    bestBid: bid,
    asks: [{ price: ask, size: 300 }],
    bids: [{ price: bid, size: 300 }],
    updatedAt: now,
    exchangeAt: now,
  };
}

test('new strategy dashboard replaces the old root page and remains available at /paired', async (t) => {
  const now = 1_800_000_000_000;
  const market = {
    id: 'threshold-market', slug: 'btc-threshold-test', title: 'BTC Up or Down · threshold',
    start: now, end: now + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false, raw: { acceptingOrders: true, closed: false },
  };
  const marketData = {
    async getMarket() { return { id: market.id, closed: false }; },
    resolvedWinner() { return null; },
  };
  const bot = new PostOpenThresholdBot({ now: () => now, marketData });
  bot.records['5m'].market = market;
  bot.records['5m'].quotes = {
    UP: quote('UP', now, 0.48, 0.47),
    DOWN: quote('DOWN', now, 0.53, 0.52),
  };
  bot.accounts['5m'].initialCapital = 5000;
  bot.accounts['5m'].cash = 5000;
  bot.status = 'RUNNING';

  const server = startServer(bot, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${url}/api/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mode, 'PAPER');
  const state = await (await fetch(`${url}/api/state`)).json();
  assert.equal(state.strategy.id, PostOpenThresholdBot.STRATEGY.id);
  assert.equal(state.strategy.version, 1);
  assert.equal(state.strategy.sharesPerEntry, 200);
  assert.equal(state.strategy.triggerPrice, 0.70);
  assert.equal(state.strategy.triggerMaxPrice, 0.73);
  assert.equal(state.strategy.marketBuyPriceCap, null);
  assert.equal(state.strategy.stopLossTrigger, 0.30);
  assert.equal(state.strategy.stopExecution, 'MARKET_SELL_FOK_NO_PRICE_CAP');
  assert.equal(state.strategy.maxFlipsPerWindow, 1);
  assert.equal(state.strategy.recoveryTargetNetProfit, 10);
  assert.equal(state.strategy.takeProfitLimitPrice, 0.99);
  assert.equal(state.strategy.maxEntriesPerWindow, 2);
  assert.equal(state.strategy.shadowStopLossesRequired, 2);
  assert.equal(state.strategy.paperTradeWindowsAfterQualification, 1);
  assert.equal(state.strategy.afterPaperTradeMode, 'SHADOW');
  assert.equal(state.executionMode, 'SHADOW');
  assert.equal(state.currentWindow.postOpenStrategy.executionMode, 'SHADOW');
  assert.equal(state.account.positions.length, 0);
  assert.equal(state.currentWindow.postOpenStrategy.phase, 'INITIAL_OBSERVATION');
  assert.equal(state.upcomingWindow.status, 'NO_PREWINDOW_ENTRY');

  const root = await (await fetch(url)).text();
  const separate = await (await fetch(`${url}/paired`)).text();
  assert.equal(root, separate);
  assert.match(root, /BTC 5-minute · Two-Stop Shadow Gate/);
  assert.match(root, /Mode gate/);
  assert.match(root, /Two simulated stop exits gate one paper-trading window/);
  assert.match(root, /Wait one minute/);
  assert.match(root, /One recovery flip/);
  assert.match(root, /\$0\.30 stop/i);
  assert.match(root, /execution can be below \$0\.30/i);
  assert.match(separate, /synthetic, not real proceeds/i);
  assert.match(separate, /color-scheme:\s*dark/i);
  assert.match(separate, /viewport-fit=cover/i);
  assert.match(separate, /Equity curve/);
  assert.doesNotMatch(separate, /legacy paired|legacy position|shadow history|ledger marker/i);
  assert.ok(separate.indexOf('Open positions') < separate.indexOf('Recent outcomes'));

  state.account.equity = 5100;
  state.account.equityCurve = [
    { at: now - 1000, equity: 5000 },
    { at: now - 500, equity: 4950 },
    { at: now, equity: 5100 },
  ];
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      innerHTML: '', textContent: '', style: {}, hidden: false, attributes: {},
      setAttribute(name, value) { this.attributes[name] = String(value); },
    });
    return nodes.get(id);
  };
  vm.runInContext(separate.match(/<script>([\s\S]*?)<\/script>/)[1], vm.createContext({
    document: { getElementById: node },
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval() {},
    Date,
    Intl,
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(node('mode').textContent, 'PAPER');
  assert.match(node('upAsk').textContent, /\$0\.48/);
  assert.match(node('downAsk').textContent, /\$0\.53/);
  assert.match(node('positions').innerHTML, /No open positions/);
  assert.match(node('windowNotice').textContent, /No orders for the first minute/);
  assert.equal(node('curveCurrent').textContent, '$5,100.00');
  assert.equal(node('maxDrawdown').textContent, '$50.00 · 1.00%');
  assert.equal(node('currentDrawdown').textContent, '$0.00');
  assert.equal(node('curveSamples').textContent, '3 points');
  assert.match(node('equityLine').attributes.d, /L/);
});
