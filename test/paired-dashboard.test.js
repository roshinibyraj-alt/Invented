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

test('dashboard shows current and pre-window last-trade prices and highs for both sides', async () => {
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
      preWindow: {
        status: 'MONITORING_LAST_10_SECONDS',
        signalForNextWindow: { side: 'DOWN', source: 'THRESHOLD_CROSS', coverage: 'COMPLETE' },
        latestTradePrice: {
          UP: { price: 0.57, at: 3000 },
          DOWN: { price: 0.44, at: 3200 },
        },
        maximumTradePrice: {
          UP: { price: 0.61, at: 3100 },
          DOWN: { price: 0.48, at: 3150 },
        },
      },
      lastCompletedPreWindow: {
        coverage: 'COMPLETE',
        tradeCount: 5,
        latestTradePrice: {
          UP: { price: 0.52, at: 1200 },
          DOWN: { price: 0.59, at: 1300 },
        },
        maximumTradePrice: {
          UP: { price: 0.53, at: 1250 },
          DOWN: { price: 0.62, at: 1300 },
        },
        signalForNextWindow: { side: 'DOWN', source: 'THRESHOLD_CROSS' },
      },
    },
  });
  assert.equal(elements.get('upLast').textContent, '$0.55');
  assert.equal(elements.get('downLast').textContent, '$0.44');
  assert.equal(elements.get('upPreLast').textContent, '$0.57');
  assert.equal(elements.get('upPreHigh').textContent, '$0.61');
  assert.equal(elements.get('downPreLast').textContent, '$0.44');
  assert.equal(elements.get('downPreHigh').textContent, '$0.48');
  assert.equal(elements.get('completedDownLast').textContent, '$0.59');
  assert.equal(elements.get('completedDownHigh').textContent, '$0.62');
  assert.match(elements.get('completedRange').textContent, /Captured from/);
  assert.match(elements.get('completedSummary').textContent, /Signal generated from this capture: DOWN/);
  assert.match(elements.get('nextSignal').textContent, /DOWN/);
  assert.equal(elements.get('modeText').textContent, 'PAPER · RUNNING');
});

test('dashboard is mobile-first and documents maker-only, no-fee fill policy', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /<meta name="theme-color"/);
  assert.match(html, /final 10 seconds/i);
  assert.match(html, /not the current UP\/DOWN prices shown above/i);
  assert.match(html, /previous window’s final 10 seconds/i);
  assert.match(html, /\$0\.40/);
  assert.match(html, /\$0\.30/);
  assert.match(html, /\$0\.25/);
  assert.match(html, /seller-initiated CLOB trade volume/);
  assert.match(html, /no fees/i);
  assert.match(html, /last-trade prints/i);
});
