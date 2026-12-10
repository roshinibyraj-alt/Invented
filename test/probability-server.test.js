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
  let now = 1_800_000_000_000;
  const targetStart = now + 45_000;
  const priorMarket = {
    id: 'prior-market', slug: 'btc-updown-prior', title: 'BTC Up or Down · prior',
    start: targetStart - 300_000, end: targetStart,
    tokens: { UP: 'prior-up', DOWN: 'prior-down' },
    feesEnabled: false, raw: { acceptingOrders: true, closed: false },
  };
  const market = {
    id: 'paired-market', slug: 'btc-updown-test', title: 'BTC Up or Down · upcoming',
    start: targetStart, end: targetStart + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false, raw: { acceptingOrders: true, closed: false },
  };
  const books = {
    'up-token': { asset_id: 'up-token', timestamp: now, bids: [{ price: .47, size: 300 }], asks: [{ price: .48, size: 300 }] },
    'down-token': { asset_id: 'down-token', timestamp: now, bids: [{ price: .52, size: 300 }], asks: [{ price: .53, size: 300 }] },
  };
  const marketData = {
    async getBtcMarket(start, windowMs) { assert.equal(start, targetStart); assert.equal(windowMs, 300_000); return market; },
    async getBook(tokenId) { return books[tokenId]; },
  };
  const pairedBot = new PairedBinaryBot({ now: () => now, marketData });
  pairedBot.records['5m'].market = priorMarket;
  pairedBot.records['5m'].quotes = {
    UP: quote('UP', now, 0.48, 0.47),
    DOWN: quote('DOWN', now, 0.53, 0.52),
  };
  pairedBot.accounts['5m'].initialCapital = 5000;
  pairedBot.accounts['5m'].cash = 5000;
  await pairedBot.prepareUpcomingWindow(now);
  pairedBot.status = 'RUNNING';

  const server = startServer(pairedBot, 0);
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
  assert.equal(state.strategy.preWindowEntryDeadlineMs, 30_000);
  assert.equal(state.strategy.takeProfitLimitPrice, 0.75);
  assert.equal(state.account.positions.length, 2);
  assert.equal(state.upcomingWindow.pairEntryStatus, 'FILLED');
  assert.equal(state.upcomingWindow.pairEntry.filledBeforeWindowOpen, true);
  assert.equal(state.windowTrades[String(targetStart)].takeProfitOrders.UP.status, 'NOT_PLACED');

  const root = await (await fetch(url)).text();
  const separate = await (await fetch(`${url}/paired`)).text();
  assert.match(root, /BTC Two-Step Price-Recovery Ladder · Paper Bot/);
  assert.match(root, /First recovery trigger locks one side/i);
  assert.match(separate, /BTC Pair Paper Bot/);
  assert.match(separate, /Upcoming market pre-entry/i);
  assert.match(separate, /take-profit orders stay unplaced until that window opens/i);
  assert.match(separate, /After a full take-profit, positive realized net profit after fees is used as a dollar buy on the opposite side/i);
  assert.match(separate, /Profit-funded add/i);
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
