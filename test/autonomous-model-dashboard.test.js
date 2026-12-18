'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../public/autonomous-model-dashboard.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script);

function render(state) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        id, textContent: '', innerHTML: '', className: '', attributes: {},
        setAttribute(name, value) { this.attributes[name] = String(value); },
      });
      return elements.get(id);
    },
  };
  vm.runInNewContext(script, {
    document,
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval: () => 0,
    console,
  });
  return new Promise(resolve => setImmediate(() => resolve(elements)));
}

test('mobile dashboard renders CLOB prices, persistent dip signals, buys and paper positions', async () => {
  const elements = await render({
    status: 'RUNNING',
    mode: 'PAPER',
    strategy: { name: 'CLOB opening dip entries' },
    accounts: { '5m': {
      settledBalance: 5010,
      realizedPnl: 10,
      wins: 2,
      losses: 1,
      totalClosed: 3,
      equity: 5008,
      positions: [{
        side: 'UP', initialShares: 10, entryPrice: 0.4, cost: 4,
        entryFees: 0, openedAt: 1000, slotSecond: 20, unrealizedPnl: 1,
      }],
      history: [{
        side: 'DOWN', winner: 'DOWN', pnl: 10, initialShares: 10,
        entryPrice: 0.5, closedAt: 990, slotSecond: 30,
      }],
      equityCurve: [{ at: 1, equity: 5000 }, { at: 2, equity: 5008 }],
    } },
    model: { status: 'READY', type: 'CLOB price-only dip strategy' },
    feed: { source: 'Polymarket CLOB UP/DOWN best asks', btcPriceFeed: 'DISABLED' },
    currentWindow: {
      title: 'BTC Up or Down',
      start: 100,
      end: 300,
      secondsElapsed: 30,
      secondsRemaining: 270,
      phase: 'Bought UP shares',
      decision: { action: 'TRADED', reason: 'Bought 10 UP shares in the 30s slot.' },
      openingLows: {
        UP: { minimumAsk: 0.43, at: 1800 },
        DOWN: { minimumAsk: 0.6, at: 1500 },
      },
      selectedSide: 'UP',
      signalFinalized: true,
      nextEntryShares: 20,
      sizeMultiplier: 2,
      nextSizeCheckpointSecond: 140,
      signals: {
        UP: { firstDipAt: 1800, firstDipAsk: 0.43, minimumAsk: 0.43 },
        DOWN: null,
      },
      quotes: {
        UP: { bestAsk: 0.5 },
        DOWN: { bestAsk: 0.49 },
      },
      buysBySide: { UP: 2, DOWN: 0 },
    },
    events: [],
  });
  assert.equal(elements.get('status').textContent, 'RUNNING');
  assert.equal(elements.get('balance').textContent, '$5,010.00');
  assert.equal(elements.get('nextShares').textContent, '20 shares (2×)');
  assert.equal(elements.get('sizeCheckpoint').textContent, '140s · ask >$0.60');
  assert.equal(elements.get('upAsk').textContent, '$0.500');
  assert.match(elements.get('upSignal').textContent, /Selected · lowest \$0\.430/);
  assert.equal(elements.get('upCount').textContent, '2 buys this window');
  assert.match(elements.get('downSignal').textContent, /Not selected · opening low \$0\.600/);
  assert.equal(elements.get('openCount').textContent, '1');
  assert.match(elements.get('positions').innerHTML, /UP · 10 shares · entry \$0\.400/);
  assert.match(elements.get('positions').innerHTML, /\$1\.00/);
  assert.match(elements.get('history').innerHTML, /DOWN · WIN/);
});

test('dashboard explains the CLOB-only opening dip rules and stays paper-only', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /CLOB prices only/i);
  assert.match(html, /first 20 seconds/i);
  assert.match(html, /lower low/i);
  assert.match(html, /no fixed \$0\.48 signal threshold/i);
  assert.match(html, /every 10 seconds/i);
  assert.match(html, /at least \$0\.35 and below \$0\.90/i);
  assert.match(html, /60-second checkpoints/i);
  assert.match(html, /above \$0\.60/i);
  assert.match(html, /id="nextShares"/);
  assert.match(html, /BTC spot feed/i);
  assert.match(html, /Not used/);
  assert.match(html, /PAPER ONLY/i);
  assert.ok(html.indexOf('id="positions"') < html.indexOf('id="chart"'));
  assert.ok(html.indexOf('id="history"') < html.indexOf('id="chart"'));
});

test('dashboard shows that an already-open window waits for the next full window', async () => {
  const elements = await render({
    status: 'RUNNING',
    currentWindow: {
      secondsElapsed: 75,
      strategyActiveForWindow: false,
      decision: { action: 'WAIT', reason: 'Side selection begins with the next full window.' },
      openingLows: { UP: null, DOWN: null },
      signals: { UP: null, DOWN: null },
      quotes: { UP: null, DOWN: null },
    },
  });
  assert.equal(elements.get('nextCheck').textContent, 'Next full window');
  assert.equal(elements.get('upSignal').textContent, 'Waiting for next full window');
});
