'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../public/btc-one-minute-pattern-dashboard.html'), 'utf8');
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

test('dashboard prints all five minute candles and shows additive stage buys', async () => {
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
    minuteFeed: { status: 'CONNECTED', historyStatus: 'READY' },
    directionSignal: {
      status: 'GREEN_PREVIOUS_5M_CANDLE', side: 'UP', color: 'GREEN',
      reason: 'Green previous 5m candle selects UP.',
      candle: { open: 100, close: 101, end: 3_000 },
    },
    currentWindow: {
      title: 'BTC 5m test',
      secondsRemaining: 180,
      entryCount: 1,
      sharesEntered: 100,
      maxEntries: 3,
      nextStage: { shares: 100 },
      side: 'UP',
      previousCandleColor: 'GREEN',
      previousCandle: { open: 100, close: 101, end: 3_000 },
      directionReason: 'Green previous 5m candle selects UP.',
      minuteCandles: [
        { minute: 1, status: 'CLOSED', open: 100, high: 101, low: 99, close: 99, color: 'RED', effectiveColor: 'RED' },
        { minute: 2, status: 'CLOSED', open: 99, high: 100, low: 98, close: 99, color: 'DOJI', rawColor: 'DOJI', effectiveColor: 'RED' },
        { minute: 3, status: 'FORMING', open: 99, high: 101, low: 99, close: 101, color: 'GREEN' },
        { minute: 4, status: 'WAITING', color: null },
        { minute: 5, status: 'WAITING', color: null },
      ],
      stages: [
        { id: 'minute-1', minute: 1, shares: 100, expectedColors: ['RED'], actualColors: ['RED'], ready: true, matches: true, status: 'FILLED', attempt: { status: 'FILLED', reason: 'Filled.' } },
        { id: 'minute-2', minute: 2, shares: 100, expectedColors: ['RED', 'RED'], actualColors: ['RED', 'RED'], ready: true, matches: true, status: 'SIGNAL' },
        { id: 'minute-3', minute: 3, shares: 300, expectedColors: ['RED', 'RED', 'GREEN'], actualColors: [], ready: false, matches: false, status: 'WAITING' },
      ],
      quotes: {
        UP: { bestAsk: 0.48, bestBid: 0.47 },
        DOWN: { bestAsk: 0.53, bestBid: 0.52 },
      },
      decision: { action: 'WAIT', reason: 'Waiting for minute 2 to close.' },
    },
  });
  assert.equal(elements.get('mode').textContent, 'PAPER ONLY');
  assert.equal(elements.get('allowedSide').textContent, 'UP');
  assert.equal(elements.get('candleColor').textContent, 'GREEN');
  assert.equal(elements.get('buyCount').textContent, '1 / 3');
  assert.equal(elements.get('sharesEntered').textContent, '100 / 500');
  assert.equal(elements.get('nextBuy').textContent, '100 shares');
  assert.equal(elements.get('upAsk').textContent, '$0.48');
  assert.match(elements.get('minuteCandles').innerHTML, /MIN 5/);
  assert.match(elements.get('minuteCandles').innerHTML, /Doji → RED/);
  assert.match(elements.get('stages').innerHTML, /RED \+ RED \+ GREEN/);
  assert.match(elements.get('windowNotice').textContent, /minute 2/i);
});
