'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../public/fifteen-minute-value-dashboard.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'dashboard script should exist');

function renderDashboard(state) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          textContent: '',
          className: '',
          innerHTML: '',
          attributes: {},
          setAttribute(name, value) { this.attributes[name] = String(value); },
        });
      }
      return elements.get(id);
    },
  };
  const context = {
    document,
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval: () => 0,
    console,
  };
  vm.runInNewContext(script, context);
  return new Promise((resolve) => setImmediate(() => resolve(elements)));
}

test('equity chart skips null samples and computes drawdown from real values', async () => {
  const elements = await renderDashboard({
    now: 4_000,
    mode: 'PAPER',
    status: 'RUNNING',
    account: {
      equity: 900,
      cash: 800,
      realizedPnl: -100,
      positions: [],
      history: [],
      equityCurve: [
        { at: 1_000, equity: 1_000 },
        { at: 2_000, equity: null },
        { at: 3_000, equity: 950 },
      ],
    },
    currentWindow: { quotes: {}, postOpenStrategy: null },
  });
  const line = elements.get('equityLine').attributes.d;
  assert.match(line, /^M /);
  assert.doesNotMatch(line, /NaN|Infinity/);
  assert.equal(elements.get('curveSamples').textContent, '3 points');
  assert.match(elements.get('maxDrawdown').textContent, /^\$100\.00/);
  assert.equal(elements.get('currentDrawdown').textContent, '$100.00');
  assert.equal(elements.get('equityLow').textContent.startsWith('$'), true);
});

test('equity chart clears stale paths when there are no valid samples', async () => {
  const elements = await renderDashboard({
    now: 4_000,
    mode: 'PAPER',
    status: 'RUNNING',
    account: {
      equity: null,
      cash: 5_000,
      realizedPnl: 0,
      positions: [],
      history: [],
      equityCurve: [{ at: 1_000, equity: null }],
    },
    currentWindow: { quotes: {}, postOpenStrategy: null },
  });
  assert.equal(elements.get('equityLine').attributes.d, '');
  assert.equal(elements.get('curveSamples').textContent, 'No samples');
  assert.equal(elements.get('curveCurrent').textContent, '$5,000.00');
  assert.equal(elements.get('maxDrawdown').textContent, '—');
});

test('dashboard clearly shows the candle pattern side, model status and one-entry window cap', async () => {
  const elements = await renderDashboard({
    now: 4_000,
    mode: 'PAPER',
    status: 'RUNNING',
    account: {
      equity: 5_000,
      cash: 5_000,
      realizedPnl: 0,
      positions: [],
      history: [],
      equityCurve: [],
    },
    events: [],
    candleFeed: { status: 'CONNECTED', historyStatus: 'READY' },
    directionSignal: {
      status: 'GREEN_15M_CANDLE_SLOT_3', side: 'UP', color: 'GREEN',
      windowNumber: 3, shares: 200,
      reason: 'Latest closed candle is green; third slot selects UP at 200 shares.',
      candle: { open: 100, close: 101, end: 3_000 },
    },
    currentWindow: {
      title: 'BTC 5m test',
      secondsRemaining: 180,
      entryCount: 1,
      maxEntries: 1,
      plannedShares: 200,
      quotes: {
        UP: { bestAsk: 0.48, bestBid: 0.47 },
        DOWN: { bestAsk: 0.53, bestBid: 0.52 },
      },
      model: { status: 'WAITING', reason: 'Reference not ready.' },
      edges: {},
      decision: { action: 'WAIT', reason: 'Waiting for the selected-side entry.' },
    },
  });
  assert.equal(elements.get('mode').textContent, 'PAPER ONLY');
  assert.equal(elements.get('allowedSide').textContent, 'UP');
  assert.equal(elements.get('candleColor').textContent, 'GREEN');
  assert.equal(elements.get('buyCount').textContent, '1 / 1');
  assert.equal(elements.get('windowPlan').textContent, '3 of 3 · 200 sh');
  assert.equal(elements.get('nextBuy').textContent, '200 shares');
  assert.equal(elements.get('upAsk').textContent, '$0.48');
  assert.match(elements.get('windowNotice').textContent, /selected-side entry/i);
});
