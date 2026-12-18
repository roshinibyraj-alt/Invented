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
    strategy: { name: 'weighted BTC direction indicator' },
    accounts: { '5m': {
      settledBalance: 5010,
      realizedPnl: 10,
      wins: 2,
      losses: 1,
      totalClosed: 3,
      equity: 5008,
      positions: [{
        side: 'UP', initialShares: 10, entryPrice: 0.4, cost: 4,
        entryFees: 0, openedAt: 1000, slotSecond: 20, riskBudget: 50, unrealizedPnl: 1,
        signalConfidence: 82, expectedEdge: 0.08,
      }],
      history: [{
        side: 'DOWN', winner: 'DOWN', pnl: 10, initialShares: 10,
        entryPrice: 0.5, closedAt: 990, slotSecond: 30,
      }],
      equityCurve: [{ at: 1, equity: 5000 }, { at: 2, equity: 5008 }],
    } },
    model: { status: 'SIGNAL', type: 'Approximate TradingView-style BTC directional indicator' },
    feed: {
      source: 'Polymarket CLOB books + Binance BTCUSDT',
      btcPriceFeed: 'BINANCE_SPOT_PROXY',
      indicator: { status: 'CONNECTED', historyCandles: 40, latestPrice: 100000 },
    },
    currentWindow: {
      title: 'BTC Up or Down',
      start: 100,
      end: 300,
      secondsElapsed: 30,
      secondsRemaining: 270,
      phase: 'Bought UP shares',
      decision: { action: 'TRADED', reason: 'Signal triggered an UP sweep.' },
      openingLows: {
        UP: { minimumAsk: 0.43, at: 1800 },
        DOWN: { minimumAsk: 0.6, at: 1500 },
      },
      selectedSide: 'UP',
      signalFinalized: true,
      pendingEntry: { side: 'UP', triggeredAt: 1900, signalPrice: 0.5 },
      entryAttempts: { last: { status: 'WAITING_FOR_NEXT_BOOK' } },
      nextEntryShares: 100,
      nextStakeUsd: 50,
      indicator: {
        status: 'SIGNAL',
        reason: 'UP signal from score 82.',
        side: 'UP',
        candidateSide: 'UP',
        confidence: 82,
        sideProbability: 0.52,
        expectedEdge: 0.08,
        spot: 100000,
        components: {
          intrabarMomentum: { weight: 25, upSupport: 0.8, downSupport: 0.2 },
          volumePressure: { weight: 20, upSupport: 0.9, downSupport: 0.1 },
        },
      },
      signals: {
        UP: { at: 1800, confidence: 82 },
        DOWN: null,
      },
      quotes: {
        UP: { bestAsk: 0.5 },
        DOWN: { bestAsk: 0.49 },
      },
      buysBySide: { UP: 2, DOWN: 0 },
      signalCount: 2,
      lastSignalSide: 'DOWN',
      shadowSignals: [{
        id: 'shadow-1',
        signalNumber: 2,
        side: 'DOWN',
        status: 'OPEN',
        shares: 12,
        entryPrice: 0.4,
        signalAt: 1900,
        reason: 'Shadow entry for directional signal 2.',
      }],
    },
    shadowTesting: {
      summary: { totalSettled: 4, wins: 3, losses: 1, realizedPnl: 8.5 },
      currentWindowSignals: [{
        id: 'shadow-1',
        signalNumber: 2,
        side: 'DOWN',
        status: 'OPEN',
        shares: 12,
        entryPrice: 0.4,
        signalAt: 1900,
        reason: 'Shadow entry for directional signal 2.',
      }],
      openPositions: [],
      recentHistory: [],
    },
    events: [],
  });
  assert.equal(elements.get('status').textContent, 'RUNNING');
  assert.equal(elements.get('balance').textContent, '$5,010.00');
  assert.equal(elements.get('nextShares').textContent, '$50.00 max · 100.00 shares est.');
  assert.equal(elements.get('indicatorScore').textContent, '82.0/100 UP');
  assert.equal(elements.get('modelProbability').textContent, '52.0%');
  assert.equal(elements.get('signalState').textContent, 'Confirming UP next book');
  assert.equal(elements.get('btcSpot').textContent, '$100,000');
  assert.equal(elements.get('upAsk').textContent, '$0.500');
  assert.match(elements.get('upSignal').textContent, /Selected · score 82\.0/);
  assert.equal(elements.get('upCount').textContent, '2 buys this window');
  assert.match(elements.get('downSignal').textContent, /Not selected · other side scored higher/);
  assert.equal(elements.get('openCount').textContent, '1');
  assert.match(elements.get('positions').innerHTML, /UP · 10 shares · entry \$0\.400/);
  assert.match(elements.get('positions').innerHTML, /ask levels filled/);
  assert.match(elements.get('positions').innerHTML, /\$1\.00/);
  assert.match(elements.get('history').innerHTML, /DOWN · WIN/);
  assert.equal(elements.get('shadowRecord').textContent, '4 settled');
  assert.match(elements.get('shadowSummary').textContent, /3 wins \/ 1 losses · net \$8\.50/);
  assert.match(elements.get('shadowEntries').innerHTML, /Signal 2 · DOWN · OPEN/);
});

test('dashboard explains signal-driven sweeps, risk sizing, and paper-only execution', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /BTC indicator \+ CLOB paper fills/i);
  assert.match(html, /intrabar momentum 25%/i);
  assert.match(html, /probability acceleration 25%/i);
  assert.match(html, /higher weighted score selects direction/i);
  assert.match(html, /next fresh CLOB book/i);
  assert.match(html, /conservative probability.*5-point uncertainty haircut/i);
  assert.match(html, /positive conservative edge after fees, up to \$0\.99/i);
  assert.match(html, /2\.5% of paper equity/i);
  assert.match(html, /One sweep\/window · ≤\$0\.99/);
  assert.match(html, /id="nextShares"/);
  assert.match(html, /Shadow test · signals 2 and 3/);
  assert.match(html, /direction changes only/i);
  assert.match(html, /Binance proxy · not Chainlink/i);
  assert.match(html, /not a measured win probability/i);
  assert.match(html, /not an exact Pine port/i);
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
