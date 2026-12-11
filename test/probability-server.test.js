'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const FifteenMinuteValueBot = require('../fifteen-minute-value-bot');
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

test('the active state and mobile dashboard show 15m direction, value checks and paper equity', async t => {
  const now = 1_800_000_000_000;
  const market = {
    id: 'value-market', slug: 'btc-value-test', title: 'BTC Up or Down · value test',
    start: now, end: now + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false, feeSchedule: { rate: 0, exponent: 1 },
    raw: { acceptingOrders: true, closed: false },
  };
  const model = { status: 'WAITING', reason: 'Waiting for a new oracle reference.' };
  const feed = {
    evaluate: () => model, refreshHistory: async () => {}, refreshReference: async () => {},
    start: () => {}, stop: () => {}, snapshot: () => ({ status: 'WAITING' }),
  };
  const directionFeed = {
    start: async () => ({}), stop: () => {},
    snapshot: () => ({ status: 'CONNECTED', historyStatus: 'READY' }),
    signalForWindow: () => ({
      status: 'GREEN_15M_CANDLE_SLOT_1', side: 'DOWN', color: 'GREEN',
      slotIndex: 0, windowNumber: 1, shares: 100,
      reason: 'The previous 15-minute candle is green; this is 5-minute window 1 of 3, so the strategy selects DOWN for 100 shares.',
      candle: { start: now - 900_000, end: now, open: 100, close: 101, color: 'GREEN' },
    }),
  };
  const bot = new FifteenMinuteValueBot({ now: () => now, marketData: {}, feed, directionFeed });
  bot.records['5m'].market = market;
  bot.records['5m'].quotes = {
    UP: quote('UP', now, 0.48, 0.47),
    DOWN: quote('DOWN', now, 0.53, 0.52),
  };
  bot.records['5m'].model = model;
  bot.records['5m'].decision = { action: 'WAIT', reason: 'Waiting for a qualifying selected-side ask.' };
  bot.status = 'RUNNING';

  const server = startServer(bot, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${url}/api/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mode, 'PAPER');
  const state = await (await fetch(`${url}/api/state`)).json();
  assert.equal(state.strategy.id, FifteenMinuteValueBot.STRATEGY.id);
  assert.equal(state.strategy.signalTimeframe, '15m');
  assert.deepEqual(state.strategy.sharesByWindow, [100, 100, 200]);
  assert.equal(state.strategy.maxBuysPerWindow, 1);
  assert.equal(state.account.initialCapital, 5000);
  assert.equal(state.account.equity, 5000);
  assert.equal(state.directionSignal.side, 'DOWN');
  assert.equal(state.currentWindow.quotes.UP.bestAsk, 0.48);
  assert.equal(state.currentWindow.entryCount, 0);

  const root = await (await fetch(url)).text();
  const paired = await (await fetch(`${url}/paired`)).text();
  assert.equal(root, paired);
  assert.match(root, /BTC 5-minute · 15m Candle Pattern/);
  assert.match(root, /Previous 15-minute candle/);
  assert.match(root, /Time-aware value check/);
  assert.match(root, /One buy per 5-minute window/);
  assert.match(root, /No intra-window take-profit, stop-loss or recovery buy/);
  assert.match(root, /Paper equity curve/);
  assert.doesNotMatch(root, /Two-Stop Shadow Gate|Recovery flip/);

  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      innerHTML: '', textContent: '', style: {}, hidden: false, attributes: {},
      setAttribute(name, value) { this.attributes[name] = String(value); },
    });
    return nodes.get(id);
  };
  vm.runInNewContext(root.match(/<script>([\s\S]*?)<\/script>/)[1], vm.createContext({
    document: { getElementById: node },
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval() {},
    Date,
    Intl,
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node('mode').textContent, 'PAPER ONLY');
  assert.equal(node('allowedSide').textContent, 'DOWN');
  assert.equal(node('candleColor').textContent, 'GREEN');
  assert.match(node('upAsk').textContent, /\$0\.48/);
  assert.match(node('downAsk').textContent, /\$0\.53/);
  assert.equal(node('buyCount').textContent, '0 / 1');
  assert.match(node('windowNotice').textContent, /qualifying selected-side ask/i);
  assert.equal(node('equity').textContent, '$5,000.00');
});
