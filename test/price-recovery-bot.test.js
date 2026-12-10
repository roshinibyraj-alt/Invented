'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Bot = require('../independent-price-recovery-bot');
const { RUNGS } = require('../price-recovery-strategy');

function setup() {
  let now = 1_800_000_000_000;
  const start = now;
  const market = {
    id: 'test-market',
    slug: 'btc-updown-5m-test',
    title: 'BTC Up or Down · test',
    start,
    end: start + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feeSchedule: { rate: 0.02, exponent: 1 },
    feesEnabled: true,
    raw: { acceptingOrders: true },
  };
  const bot = new Bot({ now: () => now, marketData: {} });
  bot.records['5m'].market = market;
  bot.records['5m'].targetStart = start;
  const setQuotes = (upAsk, downAsk, at = now, size = 1000) => {
    for (const [side, ask] of [['UP', upAsk], ['DOWN', downAsk]]) {
      if (ask == null) {
        delete bot.records['5m'].quotes[side];
        continue;
      }
      bot.records['5m'].quotes[side] = {
        tokenId: market.tokens[side],
        bestAsk: ask,
        bestBid: Math.max(0.01, ask - 0.01),
        asks: [{ price: ask, size }],
        bids: [{ price: Math.max(0.01, ask - 0.01), size }],
        updatedAt: at,
        exchangeAt: at,
      };
    }
  };
  return {
    bot,
    market,
    start,
    now: () => now,
    setNow: (value) => { now = value; },
    setQuotes,
    consider: () => bot.consider('5m', now),
  };
}

function fillFirst040Rung(t) {
  let now = t.start + 1_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now = t.start + 2_000;
  t.setNow(now);
  t.setQuotes(0.50, 0.70, now);
  t.consider();
  now += 501;
  t.setNow(now);
  t.setQuotes(0.51, 0.70, now);
  t.consider();
  return t.bot.accounts['5m'].positions.find((position) => position.rungKey === 'dip-040-first-050');
}

test('snapshot aggregates all entries in each window, including live floating P&L', () => {
  const t = setup();
  t.bot.accounts['5m'].history = Array.from({ length: 101 }, (_, index) => ({
    id: `resolved-${index}`,
    windowStart: t.start,
    windowEnd: t.start + 300_000,
    status: 'RESOLVED',
    pnl: 1,
  }));
  t.bot.accounts['5m'].positions = [{
    id: 'open-position',
    windowStart: t.start,
    windowEnd: t.start + 300_000,
    side: 'UP',
    initialShares: 200,
    shares: 200,
    cost: 50,
    entryFees: 2,
    proceeds: 0,
    mark: { value: 70, at: t.now() },
  }];

  const snapshot = t.bot.snapshot();
  const window = snapshot.account.windowSummaries.find((summary) => summary.windowStart === t.start);
  assert.equal(snapshot.account.history.length, 100);
  assert.equal(window.entryCount, 102);
  assert.equal(window.resolvedEntries, 101);
  assert.equal(window.openEntries, 1);
  assert.equal(window.realizedPnl, 101);
  assert.equal(window.floatingPnl, 18);
  assert.equal(window.combinedPnl, 119);
  assert.equal(window.status, 'OPEN');
});

test('paper history export pages the complete ledger beyond the public snapshot limit', () => {
  const t = setup();
  t.bot.accounts['5m'].history = Array.from({ length: 101 }, (_, index) => ({
    id: `resolved-${index}`,
    windowStart: t.start,
    windowEnd: t.start + 300_000,
    status: 'RESOLVED',
    openedAt: t.start + index,
    pnl: index,
  }));
  t.bot.accounts['5m'].positions = [{
    id: 'open-position',
    windowStart: t.start,
    windowEnd: t.start + 300_000,
    status: 'OPEN',
    openedAt: t.start + 200,
  }];
  t.bot.historyResetRequestId = Bot.RESET_REQUEST_ID;
  t.bot.ledgerReset = {
    requestId: Bot.RESET_REQUEST_ID,
    at: t.start,
    fromStrategyId: 'previous-strategy',
    toStrategyId: Bot.STRATEGY.id,
    initialCapital: 5000,
    archivedClosed: 7,
    archivedOpen: 1,
  };

  const first = t.bot.exportPaperHistory({ offset: 0, limit: 100 });
  const second = t.bot.exportPaperHistory({ offset: first.nextOffset, limit: 100 });
  assert.equal(first.totalClosed, 101);
  assert.equal(first.returnedClosed, 100);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 100);
  assert.equal(first.history[99].id, 'resolved-99');
  assert.equal(first.openPositions.length, 1);
  assert.equal(first.ledgerReset.archivedClosed, 7);
  assert.equal(second.offset, 100);
  assert.equal(second.returnedClosed, 1);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextOffset, null);
  assert.equal(second.history[0].id, 'resolved-100');
});

test('snapshot and saved ledger omit shadow strategies while retaining active cutoff data', async () => {
  const t = setup();
  let savedPayload = null;
  t.bot.ledgerStore = { async save(payload) { savedPayload = structuredClone(payload); } };
  t.bot.restoreLedger({
    strategyId: Bot.STRATEGY.id,
    shadowComparison: { id: 'old-cutoff-shadow' },
    accounts: {
      '5m': { initialCapital: 5000, cash: 5000, positions: [], history: [], equityCurve: [] },
    },
    historyResetRequestId: 'existing-reset-marker',
  });
  await t.bot.flushLedger();
  const state = t.bot.snapshot();
  assert.equal(state.currentWindow.entryCutoffAt, t.start + 210_000);
  assert.equal(state.currentWindow.secondsUntilEntryCutoff, 210);
  assert.equal(state.currentWindow.entriesOpen, true);
  assert.equal(Object.hasOwn(state, 'shadowCutoffComparison'), false);
  assert.equal(Object.hasOwn(state, 'triggerPriceShadow'), false);
  assert.equal(Object.hasOwn(savedPayload, 'shadowComparison'), false);
  assert.equal(t.bot.accounts['5m'].initialCapital, 5000);
  assert.equal(t.bot.historyResetRequestId, 'existing-reset-marker');
});

test('window total stays pending when an open entry cannot be valued', () => {
  const t = setup();
  t.bot.accounts['5m'].positions = [{
    id: 'unpriced-position',
    windowStart: t.start,
    windowEnd: t.start + 300_000,
    side: 'DOWN',
    initialShares: 200,
    shares: 200,
    cost: 80,
    entryFees: 2,
    proceeds: 0,
    mark: null,
  }];

  const snapshot = t.bot.snapshot();
  const window = snapshot.account.windowSummaries.find((summary) => summary.windowStart === t.start);
  assert.equal(window.openEntries, 1);
  assert.equal(window.floatingPnl, null);
  assert.equal(window.combinedPnl, null);
  assert.equal(window.status, 'PENDING_RESOLUTION');
});

test('first trigger locks one side; 400-share add-ons fill after $0.65', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.19, 0.19, now);
  t.consider();
  const state = t.bot.windowState(t.start);
  for (const side of ['UP', 'DOWN']) {
    for (const rung of RUNGS) assert.equal(state.sides[side].rungs[rung.key].armed, true);
  }

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.50, 0.50, now);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(state.lockedSide, 'UP');
  assert.equal(t.bot.pendingEntries.size, 3);
  assert.ok([...t.bot.pendingEntries.values()].every((entry) => entry.rungKey.includes('first-050')));
  assert.ok([...t.bot.pendingEntries.values()].every((entry) => entry.side === 'UP'));
  assert.equal(state.entries + t.bot.pendingEntryCount(t.start), 3);

  now += 501;
  t.setNow(now);
  t.setQuotes(0.51, 0.51, now);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 3);
  assert.equal(state.entries, 3);
  assert.equal(state.entriesBySide.UP, 3);
  assert.equal(state.entriesBySide.DOWN, 0);
  assert.ok(t.bot.accounts['5m'].positions.every((position) => position.side === 'UP'));
  assert.equal(t.bot.accounts['5m'].positions.reduce((sum, p) => sum + p.shares, 0), 600);
  assert.ok(t.bot.accounts['5m'].positions.every((p) => p.initialShares === 200));
  assert.ok(t.bot.accounts['5m'].positions.every((p) => p.entryFees > 0));
  assert.ok(t.bot.accounts['5m'].cash < 1500);

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.35, 0.35, now);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.65, 0.65, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 3);
  assert.ok([...t.bot.pendingEntries.values()].every((entry) => entry.rungKey.includes('add-065')));
  now += 501;
  t.setNow(now);
  t.setQuotes(0.66, 0.66, now, 2000);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 6);
  assert.equal(state.entries, 6);
  assert.equal(t.bot.accounts['5m'].positions.reduce((sum, p) => sum + p.shares, 0), 1800);
  assert.equal(t.bot.accounts['5m'].positions.filter((p) => p.triggerStage === 'ADD_ON')
    .reduce((sum, p) => sum + p.shares, 0), 1200);
  assert.equal(t.bot.pendingEntries.size, 0);
  for (const rung of RUNGS) {
    assert.equal(state.sides.DOWN.rungs[rung.key].status, 'SIDE_LOCKED');
  }
});

test('simultaneous 200-share triggers consume shared visible depth without double-counting', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.19, 0.19, now, 500);
  t.consider();

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.55, now, 500);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 3);

  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.56, now, 500);
  t.consider();

  const positions = t.bot.accounts['5m'].positions;
  const rungStates = RUNGS.slice(0, 3).map((rung) => t.bot.windowState(t.start).sides.UP.rungs[rung.key]);
  assert.equal(positions.length, 2);
  assert.equal(positions.reduce((sum, position) => sum + position.shares, 0), 400);
  assert.equal(t.bot.windowState(t.start).entries, 2);
  assert.equal(rungStates.filter((rung) => rung.status === 'BLOCKED').length, 1);
  assert.equal(rungStates.filter((rung) => rung.status === 'FILLED').length, 2);
  assert.equal(rungStates.find((rung) => rung.status === 'BLOCKED').lastSweep.visibleShares, 100);
});

test('a jump to $0.65 can queue both triggers for all armed dip levels together', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.19, 0.19, now, 2_000);
  t.consider();

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.70, 0.70, now, 2_000);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 6);
  assert.equal(t.bot.windowState(t.start).lockedSide, 'UP');
  assert.equal(t.bot.windowState(t.start).entries + t.bot.pendingEntryCount(t.start), 6);

  now += 501;
  t.setNow(now);
  t.setQuotes(0.71, 0.71, now, 2_000);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 6);
  assert.equal(t.bot.accounts['5m'].positions.reduce((sum, position) => sum + position.shares, 0), 1800);
  assert.equal(t.bot.windowState(t.start).entries, 6);
});

test('both sides arm without a candle filter, then the first trigger locks one side', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.19, 0.19, now);
  t.consider();
  const state = t.bot.windowState(t.start);
  assert.equal(state.sides.UP.rungs[RUNGS[0].key].armed, true);
  assert.equal(state.sides.DOWN.rungs[RUNGS[0].key].armed, true);
  assert.equal(Object.hasOwn(state, 'candleGate'), false);

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.55, now);
  t.bot.records['5m'].quotes.DOWN.updatedAt = now - 1;
  t.bot.records['5m'].quotes.DOWN.exchangeAt = now - 1;
  t.consider();
  assert.equal(state.lockedSide, 'DOWN');
  assert.equal(state.entriesBySide.DOWN, 0);
  assert.equal(t.bot.pendingEntries.has(`${t.start}:DOWN:${RUNGS[0].key}`), true);
  assert.equal(t.bot.pendingEntries.has(`${t.start}:UP:${RUNGS[0].key}`), false);
});

test('first trigger wins by quote timestamp, with UP as the same-timestamp tie-break', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.19, 0.19, now);
  t.consider();

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.55, now);
  t.bot.records['5m'].quotes.DOWN.updatedAt = now - 1;
  t.bot.records['5m'].quotes.DOWN.exchangeAt = now - 1;
  t.consider();

  const state = t.bot.windowState(t.start);
  assert.equal(state.lockedSide, 'DOWN');
  assert.equal(t.bot.pendingEntries.has(`${t.start}:DOWN:${RUNGS[0].key}`), true);
  assert.equal(t.bot.pendingEntries.has(`${t.start}:UP:${RUNGS[0].key}`), false);

  const tied = setup();
  now = tied.start + 5_000;
  tied.setNow(now);
  tied.setQuotes(0.19, 0.19, now);
  tied.consider();
  now += 1_000;
  tied.setNow(now);
  tied.setQuotes(0.55, 0.55, now);
  tied.consider();
  assert.equal(tied.bot.windowState(tied.start).lockedSide, 'UP');
});

test('side lock survives a failed fill and blocks the opposite side for the window', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now, 25);
  t.consider();

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now, 25);
  t.consider();
  assert.equal(t.bot.windowState(t.start).lockedSide, 'UP');

  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now, 25);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key].status, 'BLOCKED');
  assert.equal(t.bot.windowState(t.start).lockedSide, 'UP');

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.49, 0.39, now, 1000);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.49, 0.48, now, 1000);
  t.consider();
  assert.equal(t.bot.pendingEntryCount(t.start), 0);
  assert.equal(t.bot.windowState(t.start).entriesBySide.DOWN, 0);
  assert.ok(RUNGS.every((rung) => t.bot.windowState(t.start).sides.DOWN.rungs[rung.key].status === 'SIDE_LOCKED'));
});

test('restores the current-window lock from saved triggers without resetting the ledger', () => {
  const t = setup();
  const state = t.bot.windowState(t.start);
  state.sides.DOWN.rungs[RUNGS[1].key].triggeredAt = t.start + 1_000;
  state.sides.UP.rungs[RUNGS[0].key].triggeredAt = t.start + 2_000;
  const reset = { at: t.start - 10_000, requestId: 'existing-reset' };
  const saved = {
    strategyId: Bot.STRATEGY.id,
    accounts: t.bot.accounts,
    events: [],
    windowTrades: t.bot.windowTrades,
    ledgerReset: reset,
    historyResetRequestId: 'existing-reset',
  };
  const restored = new Bot({ now: t.now, marketData: {} });
  restored.records['5m'].market = t.market;
  restored.restoreLedger(saved);

  const restoredState = restored.windowState(t.start);
  assert.equal(restoredState.lockedSide, 'DOWN');
  assert.equal(restoredState.lockSource, 'RESTORED_TRIGGER');
  assert.equal(restored.ledgerReset, reset);
  assert.equal(restored.historyResetRequestId, 'existing-reset');
});

test('strict dip boundaries do not arm, and recovery thresholds are inclusive', () => {
  const t = setup();
  let now = t.start + 4_000;
  t.setNow(now);
  t.setQuotes(0.40, 0.30, now);
  t.consider();
  const state = t.bot.windowState(t.start);
  assert.equal(state.sides.UP.rungs[RUNGS[0].key].armed, false);
  assert.equal(state.sides.DOWN.rungs[RUNGS[1].key].armed, false);

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.20, now);
  t.consider();
  assert.equal(state.sides.UP.rungs[RUNGS[0].key].armed, true);
  assert.equal(state.sides.DOWN.rungs[RUNGS[2].key].armed, false);

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.19, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.has(`${t.start}:UP:${RUNGS[0].key}`), true);
});

test('insufficient visible depth rejects the entire 200-share entry with no cash debit', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now, 25);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now, 25);
  t.consider();
  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now, 25);
  t.consider();
  const account = t.bot.accounts['5m'];
  const rung = t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key];
  assert.equal(account.positions.length, 0);
  assert.equal(account.cash, 1500);
  assert.equal(rung.fired, false);
  assert.equal(rung.armed, true);
  assert.equal(rung.filledShares, 0);
  assert.equal(rung.status, 'BLOCKED');
  assert.match(rung.reason, /all-or-none rejection/i);
  assert.match(rung.reason, /zero shares filled/i);
  assert.equal(rung.lastSweep.visibleShares, 25);
  assert.equal(rung.lastSweep.affordableShares, 25);
  assert.equal(rung.lastSweep.maxPrice, 0.99);
});

test('all-or-none sweep crosses ask levels up to $0.99 for the full 200 shares', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now, 100);
  t.bot.records['5m'].quotes.UP.asks = [
    { price: 0.56, size: 100 },
    { price: 0.90, size: 100 },
    { price: 0.995, size: 1000 },
  ];
  t.consider();

  const position = t.bot.accounts['5m'].positions[0];
  assert.equal(position.shares, 200);
  assert.equal(position.initialShares, 200);
  assert.equal(position.entryPrice, 0.73);
  assert.deepEqual(position.fills.map(({ price, shares }) => ({ price, shares })), [
    { price: 0.56, shares: 100 },
    { price: 0.90, shares: 100 },
  ]);
  const rung = t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key];
  assert.equal(rung.lastSweep.maxPrice, 0.99);
  assert.equal(rung.lastSweep.visibleShares, 200);
  assert.equal(rung.lastSweep.visibleLevels, 2);
  assert.equal(position.fillModel, 'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH_ALL_OR_NONE_MAX_099');
});

test('integer micro-share accounting fills full size despite distributed fractional book depth', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now);
  t.bot.records['5m'].quotes.UP.asks = Array.from({ length: 52 }, (_, i) => ({
    price: Number((0.56 + i * 0.008).toFixed(3)),
    size: 3.846154,
  }));
  t.consider();

  const account = t.bot.accounts['5m'];
  const rung = t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key];
  assert.equal(account.positions.length, 1);
  assert.equal(account.positions[0].shares, 200);
  assert.equal(account.positions[0].initialShares, 200);
  assert.equal(rung.status, 'FILLED');
  assert.equal(rung.lastSweep.visibleShares, 200.000008);
  assert.equal(rung.lastSweep.affordableShares, 200);
});

test('asks above the $0.99 ceiling cannot make up for insufficient eligible depth', () => {
  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now);
  t.bot.records['5m'].quotes.UP.asks = [
    { price: 0.99, size: 199 },
    { price: 0.995, size: 1000 },
  ];
  t.consider();

  const account = t.bot.accounts['5m'];
  const rung = t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key];
  assert.equal(account.positions.length, 0);
  assert.equal(account.cash, 1500);
  assert.equal(rung.status, 'BLOCKED');
  assert.equal(rung.lastSweep.visibleShares, 199);
  assert.equal(rung.lastSweep.visibleLevels, 1);
  assert.match(rung.reason, /at or below \$0\.99/);
  assert.match(rung.reason, /199\.000000 visible/);
});

test('entries remain eligible until +3:30 while dips can arm throughout the window', () => {
  const t = setup();
  let now = t.start + 10_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now = t.start + 150_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 1);

  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 0);
  assert.equal(t.bot.accounts['5m'].positions.length, 1);
  assert.equal(t.bot.windowState(t.start).entries, 1);
  assert.equal(t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key].status, 'FILLED');
  assert.equal(Object.hasOwn(t.bot.windowState(t.start), 'cutoffReached'), false);
});

test('recovery at the +3:30 cutoff is blocked and marked closed', () => {
  const t = setup();
  const state = t.bot.windowState(t.start);
  const rung = state.sides.UP.rungs[RUNGS[0].key];
  Object.assign(rung, { armed: true, status: 'ARMED', lastAsk: 0.39, lowestAsk: 0.39 });
  const now = t.start + 210_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();

  const snapshot = t.bot.snapshot();
  assert.equal(state.cutoffAt, t.start + 210_000);
  assert.equal(state.cutoffReached, true);
  assert.equal(state.status, 'ENTRY_CUTOFF');
  assert.equal(rung.status, 'CANCELLED_AT_CUTOFF');
  assert.equal(t.bot.pendingEntries.size, 0);
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(snapshot.currentWindow.entriesOpen, false);
  assert.equal(snapshot.currentWindow.entryCutoffReached, true);
  assert.equal(snapshot.currentWindow.secondsUntilEntryCutoff, 0);
});

test('the +3:30 cutoff cancels an in-flight 500 ms check without filling it', () => {
  const t = setup();
  let now = t.start + 10_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now = t.start + 209_750;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 1);

  now = t.start + 210_000;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now);
  t.consider();
  const rung = t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key];
  assert.equal(t.bot.pendingEntries.size, 0);
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(rung.status, 'CANCELLED_AT_CUTOFF');
  assert.match(rung.reason, /pending 500 ms book check/i);
  assert.equal(t.bot.windowState(t.start).entries, 0);
});

test('the +3:30 cutoff leaves previously filled positions open for settlement', () => {
  const t = setup();
  let now = t.start + 10_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 1);
  const original = t.bot.accounts['5m'].positions[0];

  now = t.start + 210_000;
  t.setNow(now);
  t.setQuotes(0.70, 0.30, now);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 1);
  assert.equal(t.bot.accounts['5m'].positions[0].id, original.id);
  assert.equal(t.bot.accounts['5m'].positions[0].status, 'OPEN');
  assert.equal(t.bot.windowState(t.start).status, 'ENTRY_CUTOFF');
});

test('a legacy pending entry is cancelled at the 5-minute window end and cannot fill after close', () => {
  const t = setup();
  const state = t.bot.windowState(t.start);
  const rung = state.sides.UP.rungs[RUNGS[0].key];
  Object.assign(rung, { armed: true, status: 'PENDING_LATENCY' });
  const now = t.market.end;
  t.bot.pendingEntries.set(`${t.start}:UP:${RUNGS[0].key}`, {
    windowStart: t.start, windowEnd: t.market.end, side: 'UP', rungKey: RUNGS[0].key,
  });
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 0);
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(state.status, 'WINDOW_ENDED');
  assert.equal(rung.status, 'CANCELLED_AT_WINDOW_END');
});

test('WebSocket book and price-change messages drive arm and recovery states', () => {
  const t = setup();
  const up = t.market.tokens.UP;
  t.bot.tokenRefs.set(up, 'UP');
  t.bot.records['5m'].market = t.market;
  let now = t.start + 10_000;
  t.setNow(now);
  t.bot.handleMarketMessage({
    event_type: 'book', timestamp: now, asset_id: up,
    bids: [{ price: '0.38', size: '1000' }],
    asks: [{ price: '0.39', size: '1000' }],
  });
  assert.equal(t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key].armed, true);

  now += 1_000;
  t.setNow(now);
  t.bot.handleMarketMessage({
    event_type: 'price_change', timestamp: now, asset_id: up,
    price_changes: [
      { asset_id: up, side: 'SELL', price: '0.39', size: '0' },
      { asset_id: up, side: 'SELL', price: '0.55', size: '1000' },
    ],
  });
  assert.equal(t.bot.pendingEntries.has(`${t.start}:UP:${RUNGS[0].key}`), true);
});


test('no 30s dip cutoff: qualifying dips arm at +30s and later until the +3:30 entry cutoff', () => {
  for (const offset of [30_000, 30_001, 120_000, 209_000]) {
    const t = setup();
    const key = RUNGS[0].key;
    const now = t.start + offset;
    t.setNow(now);
    t.setQuotes(0.39, 0.70, now);
    t.consider();
    const rung = t.bot.windowState(t.start).sides.UP.rungs[key];
    assert.equal(rung.armed, true);
    assert.equal(rung.status, 'ARMED');
    assert.equal(rung.dipEventAt, now);
  }
});

test('v4 DETECTION_CLOSED rung reopens before +3:30 and can arm on a later dip', () => {
  const t = setup();
  const key = RUNGS[0].key;
  const state = t.bot.windowState(t.start);
  const rung = state.sides.UP.rungs[key];
  Object.assign(rung, { status: 'DETECTION_CLOSED', reason: 'Legacy 30-second cutoff' });
  const now = t.start + 120_000;
  t.setNow(now);
  assert.equal(t.bot.windowState(t.start).sides.UP.rungs[key].status, 'WAITING_FOR_DIP');
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  assert.equal(rung.armed, true);
  assert.equal(rung.status, 'ARMED');
});

test('qualifying dip event time is recorded and armed rungs remain armed until the entry cutoff', () => {
  const t = setup();
  const early = RUNGS[0].key;
  let now = t.start + 10_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  // Late deep dip arms nothing new, but the early-armed rung is unaffected.
  now = t.start + 45_000;
  t.setNow(now);
  t.setQuotes(0.25, 0.70, now);
  t.consider();
  const rungs = t.bot.windowState(t.start).sides.UP.rungs;
  assert.equal(rungs[early].armed, true);
  assert.equal(rungs[RUNGS[1].key].armed, true);
  assert.equal(rungs[RUNGS[1].key].status, 'ARMED');
  assert.equal(rungs[RUNGS[1].key].dipEventAt, now);
  now = t.start + 200_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  assert.equal(rungs[early].status, 'PENDING_LATENCY');
  assert.equal(rungs[RUNGS[1].key].status, 'PENDING_LATENCY');
  assert.equal(t.bot.pendingEntries.has(`${t.start}:UP:${RUNGS[1].key}`), true);
});

test('a post-fill same-side ask below $0.30 closes the window and sells the open position after a fresh-book delay', () => {
  const t = setup();
  const position = fillFirst040Rung(t);
  assert.ok(position);
  assert.equal(position.side, 'UP');
  assert.equal(position.rungKey, 'dip-040-first-050');

  let now = t.start + 3_000;
  t.setNow(now);
  t.setQuotes(0.299, 0.70, now);
  t.consider();
  const state = t.bot.windowState(t.start);
  assert.equal(state.windowDone, true);
  assert.equal(state.secondDipExitStatus, 'PENDING_FRESH_BOOK');
  assert.equal(t.bot.pendingEntries.size, 0);
  assert.equal(t.bot.snapshot().currentWindow.entriesOpen, false);
  assert.equal(state.sides.UP.rungs['dip-040-add-065-400'].status, 'CANCELLED_SECOND_DIP');
  assert.equal(t.bot.accounts['5m'].positions.length, 1, 'exit waits for the 500 ms fresh-book check');

  now = t.start + 3_501;
  t.setNow(now);
  t.setQuotes(0.29, 0.70, now);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(t.bot.accounts['5m'].history.length, 1);
  const closed = t.bot.accounts['5m'].history[0];
  assert.equal(closed.status, 'EXITED_SECOND_DIP');
  assert.equal(closed.shares, 200);
  assert.equal(closed.sales.reduce((sum, sale) => sum + sale.shares, 0), 200);
  assert.ok(closed.exitFees > 0);
  assert.ok(closed.pnl < 0, 'the exit records the realized loss net of both sides of fees');
  assert.equal(state.secondDipExitStatus, 'COMPLETE');

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.51, 0.70, now);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(t.bot.accounts['5m'].history.length, 1);
  assert.equal(t.bot.windowState(t.start).entries, 1, 'no more buys can occur in the ended window');
});

test('second-dip exit sells only available bid depth and retries the remainder on a newer book', () => {
  const t = setup();
  assert.ok(fillFirst040Rung(t));
  let now = t.start + 3_000;
  t.setNow(now);
  t.setQuotes(0.29, 0.70, now);
  t.consider();

  now = t.start + 3_501;
  t.setNow(now);
  t.setQuotes(0.29, 0.70, now, 50);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions[0].shares, 150);
  assert.equal(t.bot.windowState(t.start).secondDipExitStatus, 'PARTIAL');

  t.setNow(now + 500);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions[0].shares, 150, 'the same quote depth is not reused');

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.29, 0.70, now, 150);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(t.bot.accounts['5m'].history[0].sales.reduce((sum, sale) => sum + sale.shares, 0), 200);
  assert.equal(t.bot.windowState(t.start).secondDipExitStatus, 'COMPLETE');
});

test('second-dip exit closes every filled position on the locked side', () => {
  const t = setup();
  let now = t.start + 1_000;
  t.setNow(now);
  t.setQuotes(0.29, 0.70, now);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.50, 0.70, now);
  t.consider();
  now += 501;
  t.setNow(now);
  t.setQuotes(0.51, 0.70, now);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 2);

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.29, 0.70, now);
  t.consider();
  now += 501;
  t.setNow(now);
  t.setQuotes(0.29, 0.70, now);
  t.consider();
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(t.bot.accounts['5m'].history.length, 2);
  assert.equal(t.bot.accounts['5m'].history.reduce((sum, position) => sum + position.initialShares, 0), 400);
  assert.ok(t.bot.accounts['5m'].history.every((position) => position.status === 'EXITED_SECOND_DIP'));
});

test('a below-$0.30 dip before the $0.40 first rung fills does not activate the exit', () => {
  const t = setup();
  const now = t.start + 1_000;
  t.setNow(now);
  t.setQuotes(0.29, 0.70, now);
  t.consider();
  const state = t.bot.windowState(t.start);
  assert.equal(state.sides.UP.rungs['dip-040-first-050'].armed, true);
  assert.equal(state.sides.UP.rungs['dip-040-first-050'].fired, false);
  assert.equal(state.windowDone, false);
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
});

test('new thresholds: FIRST triggers at exactly $0.50, not at $0.499; ADD_ON at exactly $0.65, not at $0.649', () => {
  assert.deepEqual([...new Set(RUNGS.filter((r) => r.stage === 'FIRST').map((r) => r.triggerAtOrAbove))], [0.50]);
  assert.deepEqual([...new Set(RUNGS.filter((r) => r.stage === 'ADD_ON').map((r) => r.triggerAtOrAbove))], [0.65]);
  assert.deepEqual([...new Set(RUNGS.map((r) => r.dipBelow))], [0.40, 0.30, 0.20]);
  assert.deepEqual([...new Set(RUNGS.map((r) => r.shares))], [200, 400]);

  const t = setup();
  let now = t.start + 5_000;
  t.setNow(now);
  t.setQuotes(0.19, 0.70, now);
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.499, 0.70, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 0, '$0.499 is below the FIRST trigger');
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.50, 0.70, now);
  t.consider();
  const pending = [...t.bot.pendingEntries.values()];
  assert.equal(pending.length, 3);
  assert.ok(pending.every((entry) => entry.rungKey.includes('first-050')));

  now += 501;
  t.setNow(now);
  t.setQuotes(0.52, 0.70, now);
  t.consider();
  const positions = t.bot.accounts['5m'].positions;
  assert.equal(positions.length, 3);
  assert.ok(positions.every((p) => p.shares === 200 && p.triggerAtOrAbove === 0.50 && p.triggerStage === 'FIRST'));

  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.649, 0.70, now, 2000);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 0, '$0.649 is below the ADD_ON trigger');
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.65, 0.70, now, 2000);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 3);
  assert.ok([...t.bot.pendingEntries.values()].every((entry) => entry.rungKey.includes('add-065')));
  now += 501;
  t.setNow(now);
  t.setQuotes(0.66, 0.70, now, 2000);
  t.consider();
  const adds = t.bot.accounts['5m'].positions.filter((p) => p.triggerStage === 'ADD_ON');
  assert.equal(adds.length, 3);
  assert.ok(adds.every((p) => p.shares === 400 && p.triggerAtOrAbove === 0.65));
});

test('new thresholds: a rung armed before +30s recovers at $0.50 after +30s; a late dip still cannot arm', () => {
  const t = setup();
  let now = t.start + 29_999;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now = t.start + 100_000;
  t.setNow(now);
  t.setQuotes(0.30, 0.70, now); // late deeper dip: dip-030 must not arm
  t.consider();
  now += 1_000;
  t.setNow(now);
  t.setQuotes(0.50, 0.70, now);
  t.consider();
  const keys = [...t.bot.pendingEntries.values()].map((e) => e.rungKey);
  assert.deepEqual(keys, [RUNGS[0].key]);
});
