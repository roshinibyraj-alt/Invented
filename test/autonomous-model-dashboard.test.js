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

test('mobile dashboard renders side probabilities, net edges, feed state, outcomes and learning quality', async () => {
  const elements = await render({
    status: 'RUNNING',
    mode: 'PAPER',
    strategy: { name: 'autonomous probability model' },
    now: 1000,
    accounts: { '5m': {
      settledBalance: 5000,
      realizedPnl: 12,
      wins: 2,
      losses: 1,
      totalClosed: 3,
      equity: 5012,
      cash: 5012,
      positions: [],
      history: [{
        side: 'UP', winner: 'UP', pnl: 12, initialShares: 50, closedAt: 990,
        modelReview: { summary: 'UP won from a moderate positive distance.' },
      }],
      equityCurve: [{ at: 1, equity: 5000 }, { at: 2, equity: 5012 }],
    } },
    model: {
      status: 'READY',
      up: 0.72,
      down: 0.28,
      lowerUp: 0.64,
      lowerDown: 0.20,
      tradeEligible: false,
      learningGuard: 'Entries blocked: collecting 39 more paired resolved forecasts before validation.',
      distanceUsd: 9,
      momentumUsdPerSecond: 0.1,
      learnerConfidence: 0.2,
      priceSource: 'CHAINLINK_DATA_STREAMS_ONLY',
    },
    validation: {
      status: 'LEARNING',
      settledWindows: 40,
      pendingWindows: 2,
      rawBrierScore: 0.18,
      learnedBrierScore: 0.15,
    },
    feed: {
      source: 'Polymarket Chainlink Data Streams',
      chainlinkOnly: true,
      fallbackDisabled: true,
      chainlink: { status: 'READY', samples: 600 },
      binance: { status: 'DISABLED', samples: 0 },
    },
    currentWindow: {
      title: 'BTC Up or Down',
      start: 100,
      end: 300,
      secondsElapsed: 220,
      secondsRemaining: 80,
      decision: { action: 'TRADED', reason: 'UP selected with 4¢ edge.' },
      sideScores: {
        UP: { probability: 0.72, lowerProbability: 0.64, bestAsk: 0.58, feePerShare: 0.01, allInBestAsk: 0.59, conservativeEdge: 0.05 },
        DOWN: { probability: 0.28, lowerProbability: 0.20, bestAsk: 0.4, feePerShare: 0.01, allInBestAsk: 0.41, conservativeEdge: -0.21 },
      },
      quotes: {
        UP: { bestBid: 0.57 },
        DOWN: { bestBid: 0.39 },
      },
      entries: [],
    },
    events: [],
  });
  assert.equal(elements.get('status').textContent, 'RUNNING');
  assert.equal(elements.get('upProb').textContent, '72.0%');
  assert.match(elements.get('upDetail').textContent, /Conservative 64\.0%/);
  assert.equal(elements.get('upEdge').textContent, 'Conservative edge +5.00¢/share');
  assert.equal(elements.get('learningStatus').textContent, 'ENTRY BLOCKED');
  assert.equal(elements.get('learningStatus').className, 'badge warn');
  assert.match(elements.get('learningGuard').textContent, /collecting 39 more/);
  assert.equal(elements.get('settledSamples').textContent, '40');
  assert.equal(elements.get('rawBrier').textContent, '0.180');
  assert.equal(elements.get('learnedBrier').textContent, '0.150');
  assert.equal(elements.get('feeds').textContent, 'Chainlink READY · 600 pts · Binance disabled');
  assert.equal(elements.get('settlementBasis').textContent, 'Chainlink only');
  assert.match(elements.get('history').innerHTML, /UP won from a moderate positive distance/);
});

test('dashboard is mobile-first, paper-only, and does not claim model quality before validation', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /paper only/i);
  assert.match(html, /Binance is disabled/);
  assert.match(html, /ten minutes of Chainlink history/);
  assert.match(html, /not proof that any trade will be profitable/i);
  assert.match(html, /60–120s left/);
  assert.match(html, /quarter-Kelly/i);
});

test('dashboard labels eligible but not fully calibrated entries as provisional', async () => {
  const elements = await render({
    status: 'RUNNING',
    mode: 'PAPER',
    accounts: { '5m': { positions: [], history: [], equityCurve: [] } },
    model: {
      status: 'READY',
      tradeEligible: true,
      entryMode: 'PROVISIONAL',
      learningGuard: 'Provisional entries enabled: candidate Brier 0.277 is below the 0.300 ceiling.',
    },
    validation: { settledWindows: 49, pendingWindows: 0 },
    feed: { binance: { status: 'CONNECTED', samples: 600 } },
    currentWindow: { decision: { action: 'WAIT' }, sideScores: {} },
    events: [],
  });
  assert.equal(elements.get('learningStatus').textContent, 'PROVISIONAL ENTRY');
  assert.equal(elements.get('learningStatus').className, 'badge warn');
  assert.match(elements.get('learningGuard').textContent, /0\.300 ceiling/);
});
