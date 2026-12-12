'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../public/btc-prewindow-ladder-dashboard.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'dashboard script should exist');

function renderDashboard(state) {
  const elements = new Map();
  const canvasContext = {
    scale() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {},
  };
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          textContent: '',
          className: '',
          innerHTML: '',
          attributes: {},
          width: 0,
          height: 0,
          setAttribute(name, value) { this.attributes[name] = String(value); },
          getBoundingClientRect() { return { width: 360, height: 190 }; },
          getContext() { return canvasContext; },
        });
      }
      return elements.get(id);
    },
  };
  const context = {
    document,
    window: { devicePixelRatio: 1, addEventListener() {} },
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval: () => 0,
    console,
  };
  vm.runInNewContext(script, context);
  return new Promise(resolve => setImmediate(() => resolve(elements)));
}

test('dashboard distinguishes current quotes from the upcoming market pre-start capture', async () => {
  const elements = await renderDashboard({
    now: 4000,
    mode: 'PAPER',
    status: 'RUNNING',
    strategy: { warning: 'Paper-only feed.' },
    account: {
      equity: 5000, cash: 4905, reservedCash: 95, realizedPnl: 0,
      positions: [], history: [], totalClosed: 0, equityCurve: [],
    },
    accounts: {},
    events: [],
    marketStream: { status: 'CONNECTED' },
    orderSummary: { active: 3 },
    persistence: { enabled: true, error: null },
    currentWindow: {
      title: 'BTC Up or Down',
      secondsRemaining: 120,
      incomingSignal: { side: 'UP', source: 'THRESHOLD_CROSS' },
      decision: { reason: 'UP selected; three maker limits resting.' },
      quotes: {
        UP: { bestBid: 0.54, bestAsk: 0.56, lastTrade: { price: 0.55, at: 3500 } },
        DOWN: { bestBid: 0.43, bestAsk: 0.45, lastTrade: { price: 0.44, at: 3600 } },
      },
      orders: [],
      upcomingMarket: {
        title: 'BTC Up or Down · upcoming',
        slug: 'btc-updown-5m-20000',
        start: 5000,
        end: 305000,
        secondsUntilStart: 1,
        preWindow: {
          startAt: -5000,
          endAt: 5000,
          status: 'MONITORING_PRESTART_10_SECONDS',
          tradeCount: 5,
          signalForThisWindow: { side: 'DOWN', source: 'THRESHOLD_CROSS', coverage: 'COMPLETE' },
          latestTradePrice: {
            UP: { price: 0.57, at: 3000 },
            DOWN: { price: 0.44, at: 3200 },
          },
          maximumTradePrice: {
            UP: { price: 0.61, at: 3100 },
            DOWN: { price: 0.48, at: 3150 },
          },
        },
      },
    },
  });
  assert.equal(elements.get('upLast').textContent, '$0.55');
  assert.equal(elements.get('downLast').textContent, '$0.44');
  assert.equal(elements.get('upcomingUpLast').textContent, '$0.57');
  assert.equal(elements.get('upcomingUpHigh').textContent, '$0.61');
  assert.equal(elements.get('upcomingDownLast').textContent, '$0.44');
  assert.equal(elements.get('upcomingDownHigh').textContent, '$0.48');
  assert.match(elements.get('upcomingTitle').textContent, /upcoming/i);
  assert.match(elements.get('upcomingSignal').textContent, /same market: DOWN/);
  assert.equal(elements.get('modeText').textContent, 'PAPER · RUNNING');
});

test('dashboard is mobile-first and documents maker-only, no-fee fill policy', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /<meta name="theme-color"/);
  assert.match(html, /upcoming market itself before it starts/i);
  assert.match(html, /same market once it goes live/i);
  assert.match(html, /\$0\.40/);
  assert.match(html, /\$0\.30/);
  assert.match(html, /\$0\.25/);
  assert.match(html, /seller-initiated CLOB trade volume/);
  assert.match(html, /no fees/i);
  assert.match(html, /last-trade prices/i);
});
