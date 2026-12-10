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

test('3:30 shadow comparison filters late fills without affecting active positions', () => {
  const t = setup();
  t.bot.shadowComparison = {
    id: 'btc5m-cutoff-shadow-210s-v1',
    mode: 'SHADOW_ONLY',
    cutoffSeconds: 210,
    startedAt: t.start,
    activatedAt: t.start - 1000,
  };
  t.bot.accounts['5m'].history = [
    { id: 'early-win', windowStart: t.start, openedAt: t.start + 150_000, status: 'RESOLVED', pnl: 12 },
    { id: 'late-loss', windowStart: t.start, openedAt: t.start + 240_000, status: 'RESOLVED', pnl: -7 },
  ];
  t.bot.accounts['5m'].positions = [{
    id: 'early-open', windowStart: t.start, windowEnd: t.start + 300_000,
    openedAt: t.start + 190_000, status: 'OPEN',
  }];

  const state = t.bot.snapshot();
  const shadow = state.shadowCutoffComparison;
  assert.equal(shadow.mode, 'SHADOW_ONLY');
  assert.equal(shadow.status, 'TRACKING');
  assert.equal(shadow.cutoffSeconds, 210);
  assert.equal(shadow.activeStrategyChanged, false);
  assert.equal(shadow.actual.fills, 3);
  assert.equal(shadow.actual.resolved, 2);
  assert.equal(shadow.actual.open, 1);
  assert.equal(shadow.actual.realizedNetPnl, 5);
  assert.equal(shadow.shadow.eligibleFills, 2);
  assert.equal(shadow.shadow.resolved, 1);
  assert.equal(shadow.shadow.open, 1);
  assert.equal(shadow.shadow.realizedNetPnl, 12);
  assert.equal(shadow.lateFills, 1);
  assert.equal(shadow.lateResolved, 1);
  assert.equal(shadow.lateRealizedNetPnl, -7);
  assert.equal(state.account.positions.length, 1);
  assert.equal(state.strategy.id, Bot.STRATEGY.id);
});

test('shadow start is saved and restored without resetting the paper ledger', async () => {
  const t = setup();
  let savedPayload = null;
  const bot = new Bot({
    now: t.now,
    marketData: {},
    ledgerStore: { async save(payload) { savedPayload = payload; } },
  });
  bot.ensureStartingCapital(Bot.STARTING_CAPITAL);
  bot.accounts['5m'].history = [{
    id: 'preserved-history', strategyId: Bot.STRATEGY.id, status: 'RESOLVED',
    openedAt: t.start - 1000, windowStart: t.start - 300_000, pnl: 4,
  }];
  bot.historyResetRequestId = Bot.RESET_REQUEST_ID;
  bot.ledgerReset = { requestId: Bot.RESET_REQUEST_ID, at: t.start - 1000, initialCapital: 5000 };
  const initialized = bot.initializeShadowComparison();
  assert.equal(initialized, true);
  assert.equal(bot.shadowComparison.startedAt, Math.ceil(t.now() / 300_000) * 300_000);
  await bot.flushLedger();
  assert.equal(savedPayload.shadowComparison.startedAt, bot.shadowComparison.startedAt);

  const restored = new Bot({ now: t.now, marketData: {} });
  restored.restoreLedger(savedPayload);
  assert.deepEqual(restored.shadowComparison, savedPayload.shadowComparison);
  assert.equal(restored.initializeShadowComparison(), false);
  assert.equal(restored.accounts['5m'].history.length, 1);
  assert.equal(restored.accounts['5m'].history[0].id, 'preserved-history');
  assert.equal(restored.historyResetRequestId, Bot.RESET_REQUEST_ID);
  assert.equal(restored.ledgerReset.requestId, Bot.RESET_REQUEST_ID);
  assert.equal(restored.accounts['5m'].initialCapital, 5000);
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
  t.setQuotes(0.19, 0.19, now);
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

test('entries remain eligible after the former 150-second mark until the window closes', () => {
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

test('an upgraded current window clears old cutoff markers and resumes armed rungs', () => {
  const t = setup();
  const state = t.bot.windowState(t.start);
  const rung = state.sides.UP.rungs[RUNGS[0].key];
  state.cutoffAt = t.start + 150_000;
  state.cutoffReached = true;
  state.status = 'ENTRY_CUTOFF';
  Object.assign(rung, {
    armed: true,
    status: 'CANCELLED_AT_CUTOFF',
    lastAsk: 0.39,
    lowestAsk: 0.39,
  });
  const now = t.start + 200_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();

  assert.equal(Object.hasOwn(state, 'cutoffAt'), false);
  assert.equal(Object.hasOwn(state, 'cutoffReached'), false);
  assert.notEqual(state.status, 'ENTRY_CUTOFF');
  assert.equal(rung.status, 'PENDING_LATENCY');
  assert.equal(t.bot.pendingEntries.size, 1);
});

test('pending entry is cancelled at the 5-minute window end and cannot fill after close', () => {
  const t = setup();
  let now = t.start + 10_000;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  now = t.market.end - 1_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 1);

  now = t.market.end;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now);
  t.consider();
  assert.equal(t.bot.pendingEntries.size, 0);
  assert.equal(t.bot.accounts['5m'].positions.length, 0);
  assert.equal(t.bot.windowState(t.start).status, 'WINDOW_ENDED');
  assert.equal(t.bot.windowState(t.start).sides.UP.rungs[RUNGS[0].key].status, 'CANCELLED_AT_WINDOW_END');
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


test('30s dip-detection: dip just before +30s arms and can recover long after +30s', () => {
  const t = setup();
  const key = RUNGS[0].key;
  let now = t.start + 29_999;
  t.setNow(now);
  t.setQuotes(0.39, 0.70, now);
  t.consider();
  const rung = t.bot.windowState(t.start).sides.UP.rungs[key];
  assert.equal(rung.armed, true);
  assert.equal(rung.dipEventAt, now);

  now = t.start + 200_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  assert.equal(rung.status, 'PENDING_LATENCY');
  now += 501;
  t.setNow(now);
  t.setQuotes(0.56, 0.70, now);
  t.consider();
  assert.equal(rung.status, 'FILLED');
});

test('30s dip-detection: dip at or after +30s does not arm and cannot trigger', () => {
  for (const offset of [30_000, 30_001, 120_000]) {
    const t = setup();
    const key = RUNGS[0].key;
    let now = t.start + offset;
    t.setNow(now);
    t.setQuotes(0.39, 0.70, now);
    t.consider();
    const rung = t.bot.windowState(t.start).sides.UP.rungs[key];
    assert.equal(rung.armed, false);
    assert.equal(rung.status, 'DETECTION_CLOSED');
    assert.match(rung.reason, /Dip detection period ended at \+30s/);
    now += 1_000;
    t.setNow(now);
    t.setQuotes(0.55, 0.70, now);
    t.consider();
    assert.equal(t.bot.pendingEntries.size, 0);
    assert.equal(rung.armed, false);
  }
});

test('30s dip-detection: quote event time (not processing time) decides arming; armed rungs stay armed after a later dip-free period', () => {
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
  assert.equal(rungs[RUNGS[1].key].armed, false);
  assert.equal(rungs[RUNGS[1].key].status, 'DETECTION_CLOSED');
  now = t.start + 250_000;
  t.setNow(now);
  t.setQuotes(0.55, 0.70, now);
  t.consider();
  assert.equal(rungs[early].status, 'PENDING_LATENCY');
  assert.equal(rungs[RUNGS[1].key].armed, false);
  assert.equal(t.bot.pendingEntries.has(`${t.start}:UP:${RUNGS[1].key}`), false);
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
