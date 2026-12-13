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
  const requestedUrls = [];
  const createNode = tagName => ({
    tagName,
    children: [],
    attributes: {},
    textContent: '',
    setAttribute(name, value) { this.attributes[name] = String(value); },
    appendChild(node) { this.children.push(node); },
    replaceChildren(...nodes) { this.children = nodes; },
  });
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, Object.assign(createNode(id === 'equityChart' ? 'svg' : 'div'), {
          textContent: '',
          className: '',
          innerHTML: '',
        }));
      }
      return elements.get(id);
    },
    createElementNS(_namespace, tagName) { return createNode(tagName); },
  };
  const context = {
    document,
    window: { devicePixelRatio: 1, addEventListener() {} },
    fetch: async url => {
      requestedUrls.push(url);
      return { ok: true, json: async () => state };
    },
    setInterval: () => 0,
    console,
  };
  vm.runInNewContext(script, context);
  return new Promise(resolve => setImmediate(() => {
    elements.requestedUrls = requestedUrls;
    resolve(elements);
  }));
}

test('dashboard shows the CLOB activation trigger, market prices, and rung execution details', async () => {
  const elements = await renderDashboard({
    now: 4000,
    mode: 'PAPER',
    status: 'RUNNING',
    strategy: { warning: 'Paper-only feed.' },
    account: {
      equity: 5000, cash: 4905, reservedCash: 95, realizedPnl: 0,
      positions: [], history: [], totalClosed: 0,
      equityCurve: [
        { at: 1000, equity: 4900 },
        { at: 2000, equity: 4960 },
        { at: 2500, equity: null },
        { at: 2750, equity: 4990 },
        { at: 3000, equity: 5000 },
      ],
    },
    accounts: {},
    events: [],
    marketStream: { status: 'CONNECTED' },
    orderSummary: { active: 3 },
    persistence: { enabled: true, error: null },
    currentWindow: {
      title: 'BTC Up or Down',
      secondsRemaining: 120,
      entryStatus: 'ORDERS_RESTING',
      buzzer: {
        status: 'ORDERS_RESTING',
        reason: 'DOWN CLOB last-trade price $0.44 entered the trigger band; all six limit rungs are active.',
        activatedAt: 3000,
        triggerPriceMin: 0.1,
        triggerPriceMax: 0.91,
        trigger: { side: 'DOWN', price: 0.44, at: 3600, source: 'CLOB_LAST_TRADE' },
      },
      quotes: {
        UP: { bestBid: 0.54, bestAsk: 0.56, lastTrade: { price: 0.55, at: 3500 } },
        DOWN: { bestBid: 0.43, bestAsk: 0.45, lastTrade: { price: 0.44, at: 3600 } },
      },
      orders: [{
        id: 'up-030', side: 'UP', rungId: 'rung-030', status: 'FILLED',
        requestedShares: 200, filledShares: 200, limitPrice: 0.3,
        averageFillPrice: 0.1, fees: 0.9, reason: 'Filled at the activation price.',
      }, {
        id: 'tp-up', type: 'LIMIT_SELL', side: 'UP', rungId: 'take-profit-085',
        status: 'RESTING', requestedShares: 200, filledShares: 0,
        limitPrice: 0.85, fees: 0,
      }],
    },
  });
  assert.equal(elements.get('upLast').textContent, '$0.55');
  assert.equal(elements.get('downLast').textContent, '$0.44');
  assert.match(elements.get('gateStatus').textContent, /ORDERS RESTING/);
  assert.equal(elements.get('triggerSide').textContent, 'DOWN');
  assert.equal(elements.get('triggerPrice').textContent, '$0.44');
  assert.ok(elements.get('triggerTime').textContent);
  assert.match(elements.get('orders').innerHTML, /Limit \$0\.30 · fill \$0\.10/);
  assert.match(elements.get('orders').innerHTML, /fees \$0\.90/);
  assert.match(elements.get('orders').innerHTML, /UP · TAKE PROFIT · 200 shares/);
  assert.match(elements.get('orders').innerHTML, /Limit \$0\.85/);
  assert.match(elements.get('gateClock').textContent, /trigger last 60s/);
  assert.equal(elements.get('modeText').textContent, 'PAPER · RUNNING');
  assert.deepEqual(elements.requestedUrls, ['/api/dashboard-state']);
  const chart = elements.get('equityChart');
  assert.equal(chart.tagName, 'svg');
  assert.equal(chart.attributes.viewBox, '0 0 800 220');
  assert.equal(chart.children.filter(child => child.tagName === 'polyline').length, 2);
  assert.match(chart.attributes['aria-label'], /4 valid samples and 1 unmarked gaps/);
});

test('dashboard is mobile-first and documents the CLOB-only ladder and paper-fill assumptions', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /<meta name="theme-color"/);
  assert.match(html, /final 60 seconds/i);
  assert.match(html, /CLOB last-trade price from \$0\.10 through \$0\.91 inclusive/i);
  assert.match(html, /No BTC spot, volatility, volume, or opening-reference gate applies/i);
  assert.match(html, /\$0\.30, \$0\.20, and \$0\.10/i);
  assert.match(html, /200 shares per rung/i);
  assert.match(html, /leaves every opposite-side rung active/i);
  assert.match(html, /resting \$0\.85 limit sell for all filled shares/i);
  assert.match(html, /fresh best bid stays at\/above \$0\.85 for 250 ms/i);
  assert.match(html, /settle at resolution/i);
  assert.match(html, /taker fees/i);
  assert.match(html, /queue position/);
  assert.match(html, /last-trade price/i);
});
