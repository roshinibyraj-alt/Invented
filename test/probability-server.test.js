'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const PairedBinaryBot = require('../paired-binary-bot');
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

test('paired dashboard is separate at /paired while the existing root dashboard remains unchanged', async (t) => {
  const now = 1_800_000_000_000;
  const bot = new PairedBinaryBot({ now: () => now, marketData: {} });
  const market = {
    id: 'paired-market', slug: 'btc-updown-test', title: 'BTC Up or Down · test',
    start: now - 1000, end: now + 299_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false, raw: { acceptingOrders: true, closed: false },
  };
  bot.records['5m'].market = market;
  bot.records['5m'].quotes = {
    UP: quote('UP', now, 0.48, 0.47),
    DOWN: quote('DOWN', now, 0.53, 0.52),
  };
  bot.accounts['5m'].initialCapital = 5000;
  bot.accounts['5m'].cash = 5000;
  bot.consider('5m', now);
  bot.status = 'RUNNING';

  const server = startServer(bot, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${url}/api/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mode, 'PAPER');
  const state = await (await fetch(`${url}/api/state`)).json();
  assert.equal(state.strategy.id, PairedBinaryBot.STRATEGY.id);
  assert.equal(state.strategy.sharesPerSide, 200);
  assert.equal(state.strategy.maxSlippagePerSide, 0.02);
  assert.equal(state.strategy.maxPricePerLeg, 0.99);
  assert.equal(state.strategy.takeProfitLimitPrice, 0.75);
  assert.equal(state.account.positions.length, 2);
  assert.equal(state.currentWindow.pairEntryStatus, 'FILLED');
  assert.equal(state.currentWindow.takeProfitOrders.UP.limitPrice, 0.75);

  const root = await (await fetch(url)).text();
  const separate = await (await fetch(`${url}/paired`)).text();
  assert.match(root, /BTC Two-Step Price-Recovery Ladder · Paper Bot/);
  assert.match(root, /First recovery trigger locks one side/i);
  assert.match(separate, /BTC Pair Paper Bot/);
  assert.match(separate, /Both \$0\.75 take-profit orders are placed/i);
  assert.match(separate, /color-scheme:\s*dark/i);
  assert.match(separate, /viewport-fit=cover/i);
  assert.ok(separate.indexOf('Open positions') < separate.indexOf('Recent transactions'));

  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', style: {}, hidden: false });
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
  assert.match(node('mode').innerHTML, /PAPER ONLY/);
  assert.match(node('upAsk').textContent, /\$0\.480/);
  assert.match(node('downAsk').textContent, /\$0\.530/);
  assert.match(node('legs').innerHTML, /UP position/);
  assert.match(node('orders').innerHTML, /0\.750 limit sell/);
});
