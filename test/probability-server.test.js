'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const Bot = require('../independent-price-recovery-bot');
const { RUNGS } = require('../price-recovery-strategy');
const startServer = require('../server');

test('root serves the first-triggered-side price-recovery state, health endpoint and mobile dashboard', async t => {
  const bot = new Bot({
    now: () => 1_700_000_000_000,
  });
  bot.status = 'RUNNING';
  const market = {
    id: 'market-example', slug: 'btc-updown-5m-example', title: 'BTC Up or Down · example',
    start: 1_699_999_800_000, end: 1_700_000_100_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feeSchedule: { rate: 0.02, exponent: 1 }, feesEnabled: true,
  };
  bot.records['5m'].market = market;
  bot.records['5m'].quotes = {
    UP: { tokenId: 'up-token', bestAsk: 0.25, bestBid: 0.24, updatedAt: 1_700_000_000_000,
      exchangeAt: 1_700_000_000_000, asks: [{ price: 0.25, size: 100 }], bids: [{ price: 0.24, size: 100 }] },
    DOWN: { tokenId: 'down-token', bestAsk: 0.76, bestBid: 0.75, updatedAt: 1_700_000_000_000,
      exchangeAt: 1_700_000_000_000, asks: [{ price: 0.76, size: 100 }], bids: [{ price: 0.75, size: 100 }] },
  };
  const window = bot.windowState(market.start);
  window.sides.UP.rungs[RUNGS[0].key] = {
    ...window.sides.UP.rungs[RUNGS[0].key], armed: true, status: 'ARMED',
    lowestAsk: 0.22, reason: 'Waiting for recovery',
  };
  bot.accounts['5m'].positions = [{
    id: 'open-example', strategyId: Bot.STRATEGY.id, timeframe: '5m',
    title: 'Open BTC 5m example', side: 'UP', rungKey: RUNGS[0].key, shares: 100, initialShares: 100,
    entryPrice: 0.25, openedAt: 1_699_999_990_000,
    cost: 25, entryFees: 1, proceeds: 0,
    windowEnd: 1_700_000_100_000,
    mark: { at: 1_700_000_000_000, bid: 0.24, value: 23 },
    feeRate: 0.02, feeExponent: 1,
  }];
  bot.accounts['5m'].history = [{
    id: 'closed-example', strategyId: Bot.STRATEGY.id, timeframe: '5m',
    side: 'DOWN', rungKey: RUNGS[1].key, winner: 'DOWN', initialShares: 100, shares: 100,
    entryPrice: 0.30, openedAt: 1_699_999_980_000, windowStart: market.start, windowEnd: market.end,
    exitPrice: 1, closedAt: 1_699_999_995_000, pnl: 68, fees: 1,
  }];
  bot.accounts['5m'].history.push({
    id: 'legacy-v4-closed', strategyId: Bot.PREVIOUS_STRATEGY_ID, timeframe: '5m',
    side: 'UP', rungKey: 'legacy-v4-rung', winner: 'DOWN', initialShares: 100, shares: 100,
    entryPrice: 0.30, openedAt: 1_699_999_680_000, windowStart: 1_699_999_500_000,
    windowEnd: 1_699_999_800_000, exitPrice: 0, closedAt: 1_699_999_795_000, pnl: -30, fees: 1,
  });
  bot.accounts['5m'].equityCurve = [
    { at: 1_699_999_990_000, equity: 1498 },
    { at: 1_700_000_000_000, equity: 1523 },
  ];
  const server = startServer(bot, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${url}/api/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mode, 'PAPER');
  const state = await (await fetch(`${url}/api/state`)).json();
  assert.equal(state.strategy.id, Bot.STRATEGY.id);
  assert.equal(state.strategy.rungs.length, 6);
  assert.equal(state.strategy.rungs[0].shares, 200);
  assert.equal(state.strategy.rungs[3].shares, 400);
  assert.equal(state.strategy.maxSharesPerWindow, 1800);
  assert.equal(state.strategy.candleGate, undefined);
  assert.equal(state.btcCandleFeed, undefined);
  assert.equal(state.strategy.oneSidePerWindow, true);
  assert.equal(state.currentWindow.trades.lockedSide, null);
  assert.equal(state.strategy.entryCutoffSeconds, 210);
  assert.equal(state.strategy.dipDetectionWindowMs, null);
  assert.equal(state.currentWindow.entriesOpen, true);
  assert.equal(state.currentWindow.entryCutoffReached, false);
  assert.equal(state.currentWindow.entryCutoffAt, market.start + 210_000);
  assert.equal(state.strategy.fillPolicy, 'ALL_OR_NONE');
  assert.match(state.strategy.executionRule, /fill-or-kill/i);
  assert.equal(Object.hasOwn(state, 'shadowCutoffComparison'), false);
  assert.equal(Object.hasOwn(state, 'triggerPriceShadow'), false);
  assert.equal(state.account.positions[0].openedAt, 1_699_999_990_000);
  assert.equal(state.account.positions[0].mark.at, 1_700_000_000_000);
  assert.equal(state.account.history[0].closedAt, 1_699_999_995_000);
  assert.equal(state.account.history.length, 2, 'the v4 row remains in the full account ledger');
  assert.equal(state.account.windowSummaries.length, 2, 'full-ledger summaries remain available');
  assert.equal(state.account.strategyWindowSummaries.length, 1, 'dashboard summaries are scoped to v5');

  const html = await (await fetch(url)).text();
  assert.match(html, /BTC 5-minute paper bot/i);
  assert.match(html, /ask falls strictly below/);
  assert.match(html, /Dips can arm throughout the window; there is no separate 30-second cutoff/i);
  assert.match(html, /new entries stop at \+3:30/i);
  assert.match(html, /pending 500 ms checks are cancelled at \+3:30/i);
  assert.match(html, /Entry cutoff in/);
  assert.doesNotMatch(html, /150-second cutoff|cutoff blocks all strategy entries|Entry cutoff timer/i);
  assert.match(html, /color-scheme:\s*dark/);
  assert.match(html, /viewport/);
  assert.match(html, /UP ladder/);
  assert.match(html, /DOWN ladder/);
  assert.match(html, /First recovery trigger locks one side/i);
  assert.match(html, /After the \$0\.40 first rung fills, a later same-side ask below \$0\.30 ends the window/i);
  assert.match(html, /fresh-book delay/i);
  assert.match(html, /available bids with fees/i);
  assert.ok(html.indexOf('aria-label="Paper account"') < html.indexOf('<h2>Current 5-minute window</h2>'));
  assert.ok(html.indexOf('<h2>Current 5-minute window</h2>') < html.indexOf('<h2>Open positions</h2>'));
  assert.ok(html.indexOf('<h2>Open positions</h2>') < html.indexOf('<h2>Equity curve</h2>'));
  assert.doesNotMatch(html, /SHADOW ONLY|Shadow test|triggerPriceShadow|shadowCutoffComparison/i);
  assert.match(html, /id="equityChart"/);
  assert.match(html, /id="equityLine"/);
  assert.ok(html.indexOf('<h2>How it trades</h2>') > html.indexOf('<h2>Bot events</h2>'));
  assert.match(html, /positions remain through official market resolution/i);
  assert.match(html, /Both UP and DOWN sides monitor Polymarket asks/i);
  assert.doesNotMatch(html, /Binance BTCUSDT|candle gate|doji/i);
  assert.doesNotMatch(html, /wick|Rotating boxes|profit transfers/i);

  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      innerHTML: '', textContent: '', style: {}, clientWidth: 390,
      value: '', setAttribute(name, value) { this[name] = value; }, addEventListener() {},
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
  assert.match(node('upAsk').textContent, /\$0\.250/);
  assert.match(node('cash').textContent, /\$1,?500\.00/);
  assert.match(node('decision').innerHTML, /Waiting/);
  assert.match(node('positions').innerHTML, /UP/);
  assert.match(node('positions').innerHTML, /dip-040-first-050/);
  assert.match(node('history').innerHTML, /dip-030-first-050/);
  assert.doesNotMatch(node('history').innerHTML, /legacy-v4-rung/);
  assert.equal(node('closedCount').textContent, '1 shown');
  assert.equal(node('windowResultCount').textContent, '1 current-strategy windows');
  assert.doesNotMatch(node('windowResults').innerHTML, /legacy-v4/);
  assert.equal(node('equityChart').hidden, false);
  assert.match(node('equityLine').d, /^M/);
  assert.match(node('equityCurveNote').textContent, /2 saved samples/);

  bot.status = 'ERROR';
  assert.equal((await fetch(`${url}/api/healthz`)).status, 503);
});
