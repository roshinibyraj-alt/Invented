'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const Bot = require('../wick-reclaim-bot');
const startServer = require('../server');

test('root serves the wick-reclaim state, health endpoint and mobile dashboard', async t => {
  const bot = new Bot({
    now: () => 1_700_000_000_000,
    spotFeed: { start() {}, stop() {}, snapshot: () => ({ status: 'WAITING', historyStatus: 'WAITING' }) },
  });
  bot.status = 'RUNNING';
  bot.accounts['5m'].positions = [{
    id: 'open-example', strategyId: Bot.STRATEGY.id, timeframe: '5m',
    title: 'Open BTC 5m example', side: 'UP', shares: 100, initialShares: 100,
    entryPrice: 0.25, openedAt: 1_699_999_990_000,
    cost: 25, entryFees: 1, proceeds: 0,
    windowEnd: 1_700_000_100_000,
    mark: { at: 1_699_999_999_000, bid: 0.40, value: 40 },
  }];
  bot.accounts['5m'].history = [{
    id: 'closed-example', strategyId: Bot.STRATEGY.id, timeframe: '5m',
    side: 'DOWN', winner: 'DOWN', initialShares: 100, shares: 100,
    entryPrice: 0.30, openedAt: 1_699_999_980_000,
    exitPrice: 1, closedAt: 1_699_999_995_000, pnl: 68,
  }];
  const server = startServer(bot, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${url}/api/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mode, 'PAPER');
  const state = await (await fetch(`${url}/api/state`)).json();
  assert.equal(state.strategy.id, Bot.STRATEGY.id);
  assert.equal(state.strategy.maxEntryAsk, 0.50);
  assert.equal(state.strategy.baseShares, 100);
  assert.equal(state.strategy.maxReversalsPerWindow, 0);
  assert.equal(state.account.positions[0].openedAt, 1_699_999_990_000);
  assert.equal(state.account.positions[0].mark.at, 1_699_999_999_000);
  assert.equal(state.account.history[0].closedAt, 1_699_999_995_000);

  const html = await (await fetch(url)).text();
  assert.match(html, /BTC wick.*opposite side/i);
  assert.match(html, /Captured signal/);
  assert.match(html, /strictly below \$0\.50/i);
  assert.match(html, /color-scheme:\s*dark/);
  assert.match(html, /viewport/);
  assert.match(html, /Bottom wick/);
  assert.match(html, /Top wick/);
  assert.match(html, /Binance.*5-minute/i);
  assert.doesNotMatch(html, /Rotating boxes|profit transfers/i);
  assert.doesNotMatch(html, /Williams fractal|btcChart|synthetic \$1\/share/i);

  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      innerHTML: '', textContent: '', style: {}, clientWidth: 390,
      value: '', setAttribute() {}, addEventListener() {},
    });
    return nodes.get(id);
  };
  const context = vm.createContext({
    document: { getElementById: node },
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval() {},
    Date, Intl, console,
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], context);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(node('spot-price').textContent, /—/);
  assert.match(node('cash').textContent, /\$1,?500\.00/);
  assert.match(node('decision').innerHTML, /Discovering current market/);
  assert.match(node('positions').innerHTML, /Entry price \/ time/);
  assert.match(node('positions').innerHTML, /Latest bid \/ mark time/);
  assert.match(node('positions').innerHTML, /Open · no exit fill yet/);
  assert.match(node('trades').innerHTML, /Exit avg \/ time/);
  assert.match(node('trades').innerHTML, /\$1\.000/);

  bot.status = 'ERROR';
  assert.equal((await fetch(`${url}/api/healthz`)).status, 503);
});
