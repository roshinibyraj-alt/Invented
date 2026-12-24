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

test('mobile dashboard renders martingale sizing, band, stops, and paper positions', async () => {
  const elements = await render({
    status: 'RUNNING',
    mode: 'PAPER',
    strategy: { name: 'BTC 5m · reversed band martingale' },
    accounts: { '5m': {
      settledBalance: 20000,
      realizedPnl: 0,
      wins: 2,
      losses: 1,
      totalClosed: 3,
      equity: 19998,
      positions: [{
        side: 'DOWN', entryIndex: 2, shares: 10, initialShares: 10,
        signalSide: 'UP', signalPrice: 0.66,
        entryPrice: 0.66, cost: 6.6,
        entryFees: 0, openedAt: 1000, slotSecond: 31, riskBudget: 6.6, unrealizedPnl: -3,
        bestBidForExit: 0.35, stopLossBid: null, stopLossActive: false,
        takeProfitPrice: 0.99, takeProfitOrderActive: true,
        takeProfitPending: false,
        stopDistance: null, takeProfitDistance: null,
        triggerId: '100-DOWN-martingale-2', totalCost: 6.6,
      }],
      history: [{
        side: 'UP', winner: 'UP', pnl: 2, initialShares: 5,
        entryPrice: 0.66, closedAt: 990, slotSecond: 30, totalCost: 3.3,
      }],
      equityCurve: [{ at: 1, equity: 20000 }, { at: 2, equity: 20002 }],
    } },
    currentWindow: {
      title: 'BTC Up or Down',
      start: 100,
      end: 300,
      strategyActiveForWindow: true,
      entryDelayRemainingSeconds: 0,
      triggerPriceMin: 0.65,
      triggerPriceMaxExclusive: 0.68,
      maxEntriesPerWindow: 5,
      entriesTaken: 2,
      nextEntryShares: 20,
      requiredSide: 'UP',
      requiredSignalSide: 'DOWN',
      secondsElapsed: 32,
      secondsRemaining: 120,
      phase: 'Bought DOWN shares',
      decision: { action: 'TRADED', reason: 'Entry 2 bought DOWN.' },
      quotes: {
        UP: { bestAsk: 0.66, bestBid: 0.65, exchangeAt: 2000 },
        DOWN: { bestAsk: 0.66, bestBid: 0.35, exchangeAt: 2000 },
      },
      martingaleEntries: [],
    },
    events: [],
  });
  assert.equal(elements.get('status').textContent, 'RUNNING');
  assert.equal(elements.get('balance').textContent, '$20,000.00');
  assert.equal(elements.get('band').textContent, '≥ $0.650 and < $0.680');
  assert.equal(elements.get('entryProgress').textContent, '2 / 5');
  assert.equal(elements.get('nextEntry').textContent, 'UP · 20 shares');
  assert.equal(elements.get('entrySequence').textContent, '80 → 40 → 20 → 10 → 5 shares');
  assert.equal(elements.get('recoveryStatus').textContent, 'Normal · 80-share first entry');
  assert.equal(elements.get('upAsk').textContent, '$0.660');
  assert.match(elements.get('upQuoteMeta').textContent, /CLOB WS CONNECTED · quote/);
  assert.match(elements.get('upSignal').textContent, /Next signal DOWN → buy UP/);
  assert.match(elements.get('downSignal').textContent, /SIGNAL IN BAND → BUY UP · 20 shares/);
  assert.equal(elements.get('openCount').textContent, '1');
  assert.match(elements.get('positions').innerHTML, /Entry 2 · signal UP → buy DOWN · 10\.00 shares · entry \$0\.660/);
  assert.match(elements.get('positions').innerHTML, /TP held-side bid\/trade ≥ \$0\.990 · credits \$1\/share/);
  assert.doesNotMatch(elements.get('positions').innerHTML, /profit-only|cutoff/i);
  assert.match(elements.get('history').innerHTML, /UP · WIN/);
});

test('dashboard shows the recovery base, sequence, and remaining net recovery target', async () => {
  const elements = await render({
    status: 'RUNNING',
    mode: 'PAPER',
    recovery: { active: true, remainingUsd: 43.25 },
    accounts: { '5m': { positions: [], history: [], equityCurve: [] } },
    currentWindow: {
      title: 'BTC Up or Down',
      start: 100,
      end: 300,
      strategyActiveForWindow: true,
      entryDelayRemainingSeconds: 0,
      triggerPriceMin: 0.65,
      triggerPriceMaxExclusive: 0.68,
      maxEntriesPerWindow: 5,
      entriesTaken: 1,
      nextEntryShares: 400,
      baseShares: 800,
      recoveryMode: true,
      requiredSide: 'DOWN',
      requiredSignalSide: 'UP',
      secondsElapsed: 40,
      secondsRemaining: 200,
      quotes: {},
      martingaleEntries: [],
    },
    events: [],
  });
  assert.equal(elements.get('recoveryStatus').textContent, 'ACTIVE · 800-share first entry');
  assert.equal(elements.get('recoveryRemaining').textContent, '$43.25');
  assert.equal(elements.get('entrySequence').textContent, '800 → 400 → 200 → 100 → 50 shares');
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

test('dashboard explains the new band, martingale, take-profit, and settlement rules', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /five-minute UP\/DOWN · paper-only · signal one side, buy the other/i);
  assert.match(html, /Wait 30 seconds after the five-minute window opens/i);
  assert.match(html, /signal-side ask in the \$0\.65–&lt;\$0\.68 band buys the opposite token/i);
  assert.match(html, /Normal sizing is 80, 40, 20, 10, then 5 shares/i);
  assert.match(html, /800, 400, 200, 100, then 50 shares/i);
  assert.match(html, /fresh held-side bid or confirmed trade at or above \$0\.99/i);
  assert.match(html, /provisionally as a \$0 payout/i);
  assert.match(html, /reconcile the payout, account P&amp;L, and recovery state/i);
  assert.match(html, /no stop-loss is used/i);
  assert.match(html, /No three-minute entry cutoff applies/i);
  assert.match(html, /simulations based on visible book depth and fees/i);
  assert.doesNotMatch(html, /Shadow test · signals 2 and 3/);
  assert.match(html, /id="nextEntry"/);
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
      entryDelayRemainingSeconds: 0,
      quotes: { UP: { bestAsk: 0.66 }, DOWN: { bestAsk: 0.66 } },
    },
  });
  assert.equal(elements.get('upSignal').textContent, 'Strategy starts next full window');
});
