'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate } = require('../wick-reclaim-strategy');
const { PROFILE, WickThresholdShadow } = require('../wick-threshold-shadow');

const START = 1_800_000_000_000;
const candles = [
  { start: START - 900_000, open: 900, high: 950, low: 850, close: 900 },
  { start: START - 600_000, open: 900, high: 1010, low: 900, close: 1000 },
  { start: START - 300_000, open: 1000, high: 1130, low: 1000, close: 1120 },
];
function spot(now) {
  return {
    status: 'CONNECTED',
    historyStatus: 'READY',
    tickAt: now,
    price: 1175,
    currentCandle: { start: START, open: 1200, high: 1220, low: 1150, close: 1175 },
    candles,
  };
}
function market() {
  return {
    id: `btc-${START}`,
    slug: `btc-updown-5m-${START}`,
    title: 'Bitcoin Up or Down · 5 minutes',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  };
}
function record(m, now) {
  return {
    quotes: {
      UP: {
        tokenId: m.tokens.UP, bestAsk: 0.30, bestBid: 0.29,
        asks: [{ price: 0.30, size: 1000 }], bids: [{ price: 0.29, size: 1000 }],
        updatedAt: now, exchangeAt: now,
      },
      DOWN: {
        tokenId: m.tokens.DOWN, bestAsk: 0.31, bestBid: 0.30,
        asks: [{ price: 0.31, size: 1000 }], bids: [{ price: 0.30, size: 1000 }],
        updatedAt: now, exchangeAt: now,
      },
    },
  };
}
function baseAccount() {
  return { initialCapital: 1500, cash: 1500, positions: [], history: [] };
}

test('shadow variant enters on a looser wick only in its virtual ledger and settles net of fees', async () => {
  let now = START + 60_000;
  const m = market();
  const baseline = baseAccount();
  const comparator = new WickThresholdShadow({ now: () => now });
  let books = record(m, now);
  const baseSignal = evaluate({ spot: spot(now), windowStart: START, now });

  assert.equal(baseSignal.ready, false);
  assert.equal(PROFILE.thresholds.alignedWickR, 0.20);
  assert.equal(PROFILE.thresholds.countertrendWickR, 0.25);
  comparator.consider({
    spot: spot(now), market: m, record: books, baselineSignal: baseSignal,
    baseAccount: baseline, now,
  });
  assert.equal(comparator.state.pendingEntry.side, 'UP');
  assert.equal(baseline.positions.length, 0);
  assert.equal(baseline.cash, 1500);

  now += 501;
  books = record(m, now);
  comparator.consider({
    spot: spot(now), market: m, record: books, baselineSignal: baseSignal,
    baseAccount: baseline, now,
  });
  assert.equal(comparator.state.account.positions.length, 1);
  const open = comparator.state.account.positions[0];
  assert.equal(open.side, 'UP');
  assert.equal(open.shares, 100);
  assert.equal(open.entryPrice, 0.30);
  assert.ok(open.entryFees > 0);
  assert.equal(open.fillModel, 'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH_SHADOW');
  assert.equal(baseline.positions.length, 0);
  assert.equal(baseline.history.length, 0);
  assert.equal(baseline.cash, 1500);

  const restored = new WickThresholdShadow({ now: () => now });
  restored.restore(comparator.serialize());
  assert.equal(restored.state.account.positions.length, 1);
  assert.equal(restored.state.pendingEntry, null);

  const resolvedAt = START + 301_000;
  now = resolvedAt;
  const changed = await restored.settle(resolvedAt, {
    async getMarket(id) { return { id }; },
    resolvedWinner() { return 'UP'; },
  }, () => resolvedAt);
  assert.equal(changed, true);
  assert.equal(restored.state.account.positions.length, 0);
  assert.equal(restored.state.account.history.length, 1);
  assert.ok(Math.abs(restored.state.account.history[0].pnl - 68.95) < 0.00001);
  const summary = restored.snapshot(baseline, resolvedAt);
  assert.equal(summary.baseline.closedTrades, 0);
  assert.equal(summary.shadow.closedTrades, 1);
  assert.ok(Math.abs(summary.shadow.realizedPnl - 68.95) < 0.00001);
});

test('shadow execution preserves the strict price gate and does not assume visible depth', () => {
  let now = START + 60_000;
  const m = market();
  const baseline = baseAccount();
  const comparator = new WickThresholdShadow({ now: () => now });
  const baseSignal = evaluate({ spot: spot(now), windowStart: START, now });
  let books = record(m, now);
  books.quotes.UP.bestAsk = 0.40;
  books.quotes.UP.asks = [{ price: 0.40, size: 1000 }];
  comparator.consider({
    spot: spot(now), market: m, record: books, baselineSignal: baseSignal,
    baseAccount: baseline, now,
  });
  assert.equal(comparator.state.pendingEntry, null);
  assert.equal(comparator.state.account.positions.length, 0);
  assert.equal(comparator.state.currentWindow.status, 'PRICE_GATE_BLOCKED');

  now += 501;
  books = record(m, now);
  books.quotes.UP.bestAsk = 0.30;
  books.quotes.UP.asks = [];
  comparator.consider({
    spot: spot(now), market: m, record: books, baselineSignal: baseSignal,
    baseAccount: baseline, now,
  });
  assert.equal(comparator.state.pendingEntry.side, 'UP');
  now += 501;
  books = record(m, now);
  books.quotes.UP.asks = [];
  comparator.consider({
    spot: spot(now), market: m, record: books, baselineSignal: baseSignal,
    baseAccount: baseline, now,
  });
  assert.equal(comparator.state.account.positions.length, 0);
  assert.equal(comparator.state.currentWindow.status, 'NO_VISIBLE_FILL');
  assert.equal(baseline.positions.length, 0);
});
