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
    fetch: async url => ({
      ok: true,
      json: async () => String(url).includes('/api/live-quotes')
        ? {
          now: state.now ?? 2000,
          websocket: { status: 'CONNECTED' },
          quotes: state.currentWindow?.quotes || {},
        }
        : state,
    }),
    setInterval: () => 0,
    console,
  });
  return new Promise(resolve => setImmediate(() => resolve(elements)));
}

test('mobile dashboard renders fair-value edges, adaptive sizing, exits and paper positions', async () => {
  const elements = await render({
    status: 'RUNNING',
    mode: 'PAPER',
    strategy: { name: 'BTC 5m · adaptive fair-value edge' },
    accounts: { '5m': {
      settledBalance: 5010,
      realizedPnl: 10,
      wins: 2,
      losses: 1,
      totalClosed: 3,
      equity: 5008,
      positions: [{
        side: 'UP', shares: 10, initialShares: 10, entryPrice: 0.4, cost: 4,
        entryFees: 0, openedAt: 1000, slotSecond: 20, riskBudget: 50, unrealizedPnl: 1,
        bestBidForExit: 0.44, minimumProfitableBid: 0.40,
        takeProfitActivationBid: 0.50, trailingActive: false,
        trailingExitPending: false,
        trailingCooldownRemainingMs: 10_000,
        stopDistance: null, takeProfitDistance: 0.06, secondsToCutoff: 120,
        triggerId: '100-UP-1', triggerThreshold: 0.3, totalCost: 4,
        projectedSecondsToBeat: 9.6, beatBufferUsd: 10, adjustedBeatPrice: 100060,
        conservativeWinProbability: 0.72, expectedEdge: 0.11,
      }],
      history: [{
        side: 'DOWN', winner: 'DOWN', pnl: 10, initialShares: 10,
        entryPrice: 0.5, closedAt: 990, slotSecond: 30, totalCost: 5,
      }],
      equityCurve: [{ at: 1, equity: 5000 }, { at: 2, equity: 5008 }],
    } },
    model: { status: 'WARMUP', type: 'Conservative settlement probability versus fee-adjusted executable price' },
    feed: {
      source: 'Polymarket CLOB books + Binance BTCUSDT',
      btcPriceFeed: 'BINANCE_SPOT_PROXY',
      indicator: { status: 'CONNECTED', historyCandles: 40, latestPrice: 100000 },
    },
    currentWindow: {
      title: 'BTC Up or Down',
      start: 100,
      end: 300,
      maximumEntriesPerWindow: 20,
      maxTriggerFiresPerSidePerWindow: 10,
      triggerCount: 3,
      triggerCooldownMs: 5000,
      secondsElapsed: 30,
      secondsRemaining: 120,
      phase: 'Bought UP shares',
      decision: { action: 'TRADED', reason: 'Bought UP after projected beat crossing.' },
      priceToBeat: 100050,
      selectedSide: 'UP',
      signalFinalized: true,
      nextEntryShares: 190,
      nextStakeUsd: 100,
      activeEntryThreshold: 0.5,
      minTriggerAsk: 0.05,
      momentumProjection: {
        velocityUsdPerSecond: 5.2,
        horizonVelocities: { '5s': 5.2 },
        beatBufferUsd: 10,
        adjustedUpBeatPrice: 100060,
        adjustedDownBeatPrice: 100040,
        distanceFromBeatUsd: -50,
        upSecondsToBeat: 9.6,
        downSecondsToBeat: null,
        upCanReachBeat: true,
        downCanReachBeat: false,
      },
      triggerStates: {
        UP: { armed: false, triggerCount: 2 },
        DOWN: { armed: true, triggerCount: 1 },
      },
      edgeBySide: { UP: 0.22, DOWN: -0.21 },
      windowSpentUsd: 50,
      windowBudgetUsd: 250,
      indicator: {
        status: 'WARMUP',
        reason: 'Legacy diagnostics warming up.',
        spot: 100000,
        conservativeUpProbability: 0.72,
        conservativeDownProbability: 0.28,
        minimumWinProbability: 0.55,
        momentumProjection: {
          velocityUsdPerSecond: 5.2,
          horizonVelocities: { '5s': 5.2 },
          beatBufferUsd: 10,
          distanceFromBeatUsd: -50,
          upSecondsToBeat: 9.6,
          upCanReachBeat: true,
        },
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
  assert.equal(elements.get('nextShares').textContent, '300 shares · exposure-capped');
  assert.equal(elements.get('indicatorScore').textContent, '+22.0¢');
  assert.match(elements.get('indicatorSummary').textContent, /UP 72\.0% \/ DOWN 28\.0% conservative probability/);
  assert.equal(elements.get('modelProbability').textContent, 'UP 72.0% · DOWN 28.0%');
  assert.equal(elements.get('netEdge').textContent, 'UP 22.0¢ · DOWN -21.0¢ · needs 5¢');
  assert.equal(elements.get('btcSpot').textContent, '$50.00 / $250.00');
  assert.equal(elements.get('upAsk').textContent, '$0.500');
  assert.match(elements.get('upQuoteMeta').textContent, /CLOB WS CONNECTED · quote/);
  assert.match(elements.get('upSignal').textContent, /22\.0¢ net edge · waiting for edge to reset/);
  assert.equal(elements.get('upCount').textContent, '2 buys this window');
  assert.match(elements.get('downSignal').textContent, /-21\.0¢ net edge/);
  assert.equal(elements.get('openCount').textContent, '1');
  assert.match(elements.get('positions').innerHTML, /UP · 10\.00 remaining \/ 10\.00 shares · entry \$0\.400/);
  assert.match(elements.get('positions').innerHTML, /bid \$0\.440 · profit-only sale floor \$0\.400/);
  assert.match(elements.get('positions').innerHTML, /TP trail in 10s · target \$0\.500 · 6\.0¢ to trigger/);
  assert.match(elements.get('positions').innerHTML, /entry cutoff in 2:00/);
  assert.match(elements.get('positions').innerHTML, /no loss sales/);
  assert.match(elements.get('positions').innerHTML, /model edge 11\.0¢/i);
  assert.match(elements.get('positions').innerHTML, /\$1\.00/);
  assert.match(elements.get('history').innerHTML, /DOWN · WIN/);
});

test('dashboard polls compact CLOB WebSocket quotes every 250ms', () => {
  assert.match(html, /id="upQuoteMeta"/);
  assert.match(html, /id="downQuoteMeta"/);
  assert.match(html, /api\/live-quotes/);
  assert.match(html, /setInterval\(refreshLiveQuotes,250\)/);
});

test('dashboard state refresh matches the quote cadence without overlapping requests', async () => {
  const elements = new Map();
  const intervals = [];
  const requests = [];
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        id, textContent: '', innerHTML: '', className: '', attributes: {},
        setAttribute(name, value) { this.attributes[name] = String(value); },
      });
      return elements.get(id);
    },
  };
  const pendingStateRequest = new Promise(() => {});
  vm.runInNewContext(script, {
    document,
    fetch: url => {
      const endpoint = String(url);
      requests.push(endpoint);
      return endpoint.includes('/api/dashboard-state')
        ? pendingStateRequest
        : Promise.resolve({
          ok: true,
          json: async () => ({ now: 2000, websocket: { status: 'CONNECTED' }, quotes: {} }),
        });
    },
    setInterval: (callback, delay) => {
      intervals.push({ callback, delay });
      return intervals.length;
    },
    console,
  });

  const statePoll = intervals.find(interval => interval.callback.name === 'refresh');
  assert.ok(statePoll);
  assert.equal(statePoll.delay, 250);
  assert.equal(requests.filter(url => url.includes('/api/dashboard-state')).length, 1);

  statePoll.callback();
  statePoll.callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.filter(url => url.includes('/api/dashboard-state')).length, 1);
});

test('dashboard explains fair-value entries, bounded sizing, exits, and data limitations', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /300-share paper entries · one open position/i);
  assert.match(html, /BTC 5s movement/i);
  assert.match(html, /estimated advantage is at least 5¢ per share/i);
  assert.match(html, /Request exactly 300 shares per qualifying trigger/i);
  assert.match(html, /2% per-entry and 5% per-window exposure caps/i);
  assert.match(html, /skip instead of reducing size/i);
  assert.match(html, /No Kelly sizing or compounding/i);
  assert.match(html, /Keep at most one open position across all windows/i);
  assert.match(html, /Skip any side below a \$0\.25 best ask/i);
  assert.match(html, /Never sell below the per-share break-even floor after entry and exit fees/i);
  assert.match(html, /15-second cooldown and 15¢ rise activate the trailing exit/i);
  assert.match(html, /At 3:00 after the window opens, stop new entries but keep monitoring/i);
  assert.match(html, /Entry cutoff/);
  assert.match(html, /Settlement can still produce a loss/i);
  assert.doesNotMatch(html, /Shadow test · signals 2 and 3/);
  assert.match(html, /id="nextShares"/);
  assert.match(html, /Binance spot is a proxy for Chainlink settlement/i);
  assert.match(html, /uncalibrated paper model/i);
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
