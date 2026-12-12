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

test('dashboard distinguishes current prices and shows upcoming single-entry state', async () => {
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
      decision: { reason: 'UP selected; waiting for the final-second entry.' },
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
        entryStatus: 'WAITING_FOR_CUTOFF',
        leadIn: {
          startAt: -295000,
          endAt: 5000,
          status: 'TRACKING_UPCOMING_PRICES',
          tradeCount: 18,
          latestTradePrice: {
            UP: { price: 0.64, at: 3000 },
            DOWN: { price: 0.34, at: 3500 },
          },
          maximumTradePrice: {
            UP: { price: 0.66, at: 3100 },
            DOWN: { price: 0.45, at: 3200 },
          },
          latestQuote: {
            UP: { bestBid: 0.63, bestAsk: 0.65, midpoint: 0.64, at: 3500 },
            DOWN: { bestBid: 0.33, bestAsk: 0.35, midpoint: 0.34, at: 3600 },
          },
        },
        preWindow: {
          startAt: -5000,
          endAt: 5000,
          status: 'WAITING_FOR_PRESTART_10_SECONDS',
          tradeCount: 0,
          signalForThisWindow: { side: 'DOWN', source: 'THRESHOLD_CROSS', coverage: 'COMPLETE' },
          latestTradePrice: {
            UP: { price: 0.58, at: 3000 },
            DOWN: { price: 0.54, at: 3200 },
          },
          maximumTradePrice: {
            UP: { price: 0.59, at: 3100 },
            DOWN: { price: 0.54, at: 3150 },
          },
        },
      },
    },
  });
  assert.equal(elements.get('upLast').textContent, '$0.55');
  assert.equal(elements.get('downLast').textContent, '$0.44');
  assert.equal(elements.get('upcomingUpLast').textContent, '$0.63 / $0.65');
  assert.equal(elements.get('upcomingUpHigh').textContent, '$0.66');
  assert.match(elements.get('upcomingUpLastAt').textContent, /^\$0\.64 · /);
  assert.equal(elements.get('upcomingDownLast').textContent, '$0.33 / $0.35');
  assert.equal(elements.get('upcomingDownHigh').textContent, '$0.45');
  assert.match(elements.get('upcomingTitle').textContent, /upcoming/i);
  assert.match(elements.get('upcomingStatus').textContent, /TRACKING UPCOMING PRICES/);
  assert.match(elements.get('upcomingRange').textContent, /Live price lead-in/);
  assert.match(elements.get('upcomingRange').textContent, /Signal interval/);
  assert.match(elements.get('upcomingSignal').textContent, /same market: DOWN/);
  assert.equal(elements.get('modeText').textContent, 'PAPER · RUNNING');
});

test('dashboard is mobile-first and documents taker entry held to resolution', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /<meta name="theme-color"/);
  assert.match(html, /live best bid\/ask quotes plus last trades from the upcoming market throughout the preceding 5-minute window/i);
  assert.match(html, /final second before this market opens/i);
  assert.match(html, /sweeps asks for up to <b>300 shares<\/b>/i);
  assert.match(html, /holds filled shares through market resolution/i);
  assert.match(html, /No stop-loss or take-profit is used/i);
  assert.doesNotMatch(html, /best bid reaches <b>\$0\.15<\/b> or lower/i);
  assert.match(html, /taker fees/i);
  assert.match(html, /Single entry and exits/i);
  assert.match(html, /last-trade price/i);
});
