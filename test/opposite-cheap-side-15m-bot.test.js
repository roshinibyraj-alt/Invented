'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const OppositeCheapSide15mBot = require('../opposite-cheap-side-15m-bot');
const { restoreOrResetLedger } = require('../index');

const WINDOW = 15 * 60_000;
const START = Math.floor(1_800_000_450_000 / WINDOW) * WINDOW;

function makeHarness({
  feeSchedule = null,
  feesEnabled = false,
  ledgerStore = null,
  mode = 'ACTIVE',
  activeSharesPerEntry = 300,
} = {}) {
  let now = START + 1000;
  const market = {
    id: `btc-15m-${START}`,
    slug: `btc-updown-15m-${START}`,
    title: 'BTC Up or Down',
    start: START,
    end: START + WINDOW,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled,
    feeSchedule,
    raw: { acceptingOrders: true, closed: false },
  };
  const bot = new OppositeCheapSide15mBot({ now: () => now, marketData: {}, ledgerStore });
  bot.activationState.mode = mode;
  bot.activationState.activeSharesPerEntry = activeSharesPerEntry;
  const record = bot.records['15m'];
  record.market = market;

  function setQuote(side, ask, {
    bid = Math.max(0.01, ask - 0.01),
    depth = 5000,
    asks = null,
  } = {}) {
    record.quotes[side] = {
      tokenId: market.tokens[side],
      bestAsk: ask,
      bestBid: bid,
      asks: asks || [{ price: ask, size: depth }],
      bids: [{ price: bid, size: 5000 }],
      updatedAt: now,
      exchangeAt: now,
    };
  }

  function quoteBoth(offset, upAsk, downAsk, options = {}) {
    now = START + offset;
    setQuote('UP', upAsk, options.up || {});
    setQuote('DOWN', downAsk, options.down || {});
    bot.consider('15m', now);
  }

  return {
    bot,
    market,
    record,
    quoteBoth,
    setNow(value) { now = value; },
    setQuote,
    now: () => now,
  };
}

const open = bot => bot.accounts['15m'].positions;

test('uses the 15-minute window with a three-times-scaled entry schedule', () => {
  const strategy = OppositeCheapSide15mBot.STRATEGY;
  assert.equal(strategy.windowDurationMs, WINDOW);
  assert.equal(strategy.entryDelaySeconds, 540);
  assert.equal(strategy.entryIntervalSeconds, 45);
  assert.equal(strategy.entrySlotsPerWindow, 8);
  assert.equal(strategy.maxFilledEntriesPerWindow, 3);
  assert.equal(strategy.startingCapital, 10_000);
  assert.equal(strategy.liveTradingEnabled, false);
  assert.equal(strategy.baseSharesPerEntry, 300);
  assert.equal(strategy.winningSharesPerEntry, 600);
  assert.match(strategy.activationRule, /losing shadow window activates the next window/);
});

test('starts in shadow mode and records qualifying entries without changing the paper account', () => {
  const h = makeHarness({ mode: 'SHADOW' });
  h.quoteBoth(540_000, 0.30, 0.70);

  assert.equal(open(h.bot).length, 0);
  assert.equal(h.bot.shadowPositions.length, 1);
  assert.equal(h.bot.shadowPositions[0].shares, 300);
  assert.equal(h.bot.accounts['15m'].cash, 10_000);
  assert.equal(h.bot.snapshot().activation.mode, 'SHADOW');
  assert.equal(h.bot.snapshot().currentWindow.executionMode, 'SHADOW');
});

test('returns to shadow after the second consecutive active win', () => {
  const bot = new OppositeCheapSide15mBot({ now: () => START, marketData: {} });

  bot.applyWindowOutcome('SHADOW', START, -40);
  assert.equal(bot.activationState.mode, 'ACTIVE');
  assert.equal(bot.activationState.activeSharesPerEntry, 300);

  bot.applyWindowOutcome('ACTIVE', START + WINDOW, 22, 300);
  assert.equal(bot.activationState.mode, 'ACTIVE');
  assert.equal(bot.activationState.activeSharesPerEntry, 600);
  assert.equal(bot.activationState.consecutiveActiveWins, 1);

  bot.applyWindowOutcome('ACTIVE', START + 2 * WINDOW, 18, 600);
  assert.equal(bot.activationState.mode, 'SHADOW');
  assert.equal(bot.activationState.activeSharesPerEntry, 300);
  assert.equal(bot.activationState.consecutiveActiveWins, 0);
  assert.match(bot.activationState.modeReason, /two consecutive active windows won/i);

  bot.applyWindowOutcome('SHADOW', START + 3 * WINDOW, -12);
  assert.equal(bot.activationState.mode, 'ACTIVE');
  assert.equal(bot.activationState.activeSharesPerEntry, 300);
});

test('a single 600-share active win does not end the cycle, while an active loss returns to shadow', () => {
  const bot = new OppositeCheapSide15mBot({ now: () => START, marketData: {} });
  bot.activationState.mode = 'ACTIVE';
  bot.activationState.activeSharesPerEntry = 600;

  bot.applyWindowOutcome('ACTIVE', START, 18, 600);
  assert.equal(bot.activationState.mode, 'ACTIVE');
  assert.equal(bot.activationState.activeSharesPerEntry, 600);
  assert.equal(bot.activationState.consecutiveActiveWins, 1);

  bot.applyWindowOutcome('ACTIVE', START + WINDOW, -12, 600);
  assert.equal(bot.activationState.mode, 'SHADOW');
  assert.equal(bot.activationState.activeSharesPerEntry, 300);
  assert.equal(bot.activationState.consecutiveActiveWins, 0);
});

test('a flat active window breaks the consecutive-win streak without changing stake', () => {
  const bot = new OppositeCheapSide15mBot({ now: () => START, marketData: {} });
  bot.activationState.mode = 'ACTIVE';

  bot.applyWindowOutcome('ACTIVE', START, 18, 300);
  bot.applyWindowOutcome('ACTIVE', START + WINDOW, 0, 600);
  bot.applyWindowOutcome('ACTIVE', START + 2 * WINDOW, 20, 600);

  assert.equal(bot.activationState.mode, 'ACTIVE');
  assert.equal(bot.activationState.activeSharesPerEntry, 600);
  assert.equal(bot.activationState.consecutiveActiveWins, 1);
});

test('restoring two consecutive active wins applies the shadow transition without resetting history', () => {
  const bot = new OppositeCheapSide15mBot({ now: () => START + 2 * WINDOW, marketData: {} });
  const savedHistory = [
    { id: 'active-300', windowStart: START, paperMode: 'ACTIVE', requestedShares: 300, pnl: 22 },
    { id: 'active-600', windowStart: START + WINDOW, paperMode: 'ACTIVE', requestedShares: 600, pnl: 18 },
  ];
  bot.restoreLedger({
    strategyId: OppositeCheapSide15mBot.STRATEGY.id,
    historyResetRequestId: OppositeCheapSide15mBot.RESET_REQUEST_ID,
    accounts: {
      '15m': {
        initialCapital: 10_000,
        cash: 9_000,
        positions: [],
        history: savedHistory,
        equityCurve: [],
      },
    },
    events: [],
    windowSchedules: {
      [START]: {
        windowStart: START, executionMode: 'ACTIVE', sharesPerEntry: 300,
        outcomeApplied: true, outcomePnl: 22,
      },
      [START + WINDOW]: {
        windowStart: START + WINDOW, executionMode: 'ACTIVE', sharesPerEntry: 600,
        outcomeApplied: true, outcomePnl: 18,
      },
    },
    activationState: {
      mode: 'ACTIVE',
      activeSharesPerEntry: 600,
      modeSinceAt: START,
      modeReason: 'Active window won $18.00; next active window uses 600 shares.',
      lastWindowMode: 'ACTIVE',
      lastWindowStart: START + WINDOW,
      lastWindowPnl: 18,
      lastTransitionAt: START,
      lastTransitionReason: 'Shadow window lost; activated at 300 shares.',
    },
    shadowPositions: [],
    shadowHistory: [],
  });

  assert.equal(bot.activationState.mode, 'SHADOW');
  assert.equal(bot.activationState.activeSharesPerEntry, 300);
  assert.equal(bot.activationState.consecutiveActiveWins, 0);
  assert.equal(bot.accounts['15m'].cash, 9_000);
  assert.deepEqual(bot.accounts['15m'].history, savedHistory);
  assert.match(bot.activationState.lastTransitionReason, /Two consecutive active windows won/);
});

test('a resolved losing shadow window activates the next window', async () => {
  const h = makeHarness({ mode: 'SHADOW' });
  h.quoteBoth(540_000, 0.30, 0.70);
  h.bot.data = {
    async getMarket(id) { return { id, winner: 'UP' }; },
    resolvedWinner(market) { return market.winner; },
  };

  h.setNow(START + WINDOW + 20_000);
  await h.bot.settle(h.now());

  assert.equal(h.bot.shadowPositions.length, 0);
  assert.equal(h.bot.shadowHistory.length, 1);
  assert.equal(h.bot.shadowHistory[0].pnl, -210);
  assert.equal(h.bot.activationState.mode, 'ACTIVE');
  assert.equal(h.bot.activationState.activeSharesPerEntry, 300);
  assert.equal(h.bot.windowSchedules[String(START)].outcomeApplied, true);
});

test('combines all active fills before deciding whether a window was a win or loss', () => {
  const h = makeHarness();
  h.quoteBoth(540_000, 0.30, 0.70);
  h.quoteBoth(585_000, 0.30, 0.70);
  const account = h.bot.accounts['15m'];
  const schedule = h.bot.windowSchedules[String(START)];
  const [first, second] = account.positions;
  account.history = [
    { ...first, pnl: 80 },
    { ...second, pnl: -25 },
  ];
  account.positions = [];

  h.bot.applyCompletedWindowOutcomes();

  assert.equal(schedule.outcomeApplied, true);
  assert.equal(schedule.outcomePnl, 55);
  assert.equal(h.bot.activationState.mode, 'ACTIVE');
  assert.equal(h.bot.activationState.activeSharesPerEntry, 600);
});

test('persists shadow positions and activation mode through a restart', async () => {
  let saved = null;
  const store = { async save(ledger) { saved = structuredClone(ledger); } };
  const h = makeHarness({ mode: 'SHADOW', ledgerStore: store });
  h.bot.archiveAndResetPaperHistory(null, null, OppositeCheapSide15mBot.RESET_REQUEST_ID);
  h.quoteBoth(540_000, 0.30, 0.70);
  await h.bot.flushLedger();

  const restored = new OppositeCheapSide15mBot({ now: h.now, marketData: {}, ledgerStore: store });
  restored.restoreLedger(saved);
  restored.records['15m'].market = h.market;
  restored.records['15m'].status = 'Restored current market';
  restored.consider('15m', START + 540_000);

  assert.equal(restored.activationState.mode, 'SHADOW');
  assert.equal(restored.shadowPositions.length, 1);
  assert.equal(restored.shadowPositions[0].shares, 300);
  assert.equal(restored.snapshot().currentWindow.entriesOpened, 1);
});

test('uses 600 shares per entry after an active winning window', () => {
  const h = makeHarness({ activeSharesPerEntry: 600 });
  h.quoteBoth(540_000, 0.30, 0.70);

  const [position] = open(h.bot);
  assert.equal(position.requestedShares, 600);
  assert.equal(position.shares, 600);
});

test('waits until 9:00, signals on the cheaper ask, and buys the opposite side', () => {
  const h = makeHarness();
  h.quoteBoth(539_999, 0.30, 0.70);
  assert.equal(open(h.bot).length, 0);

  h.quoteBoth(540_000, 0.30, 0.70);
  const position = open(h.bot)[0];
  assert.equal(position.side, 'DOWN');
  assert.equal(position.signalSide, 'UP');
  assert.equal(position.signalAsk, 0.30);
  assert.equal(position.entryAsk, 0.70, 'the bought side is not restricted to the signal band');
  assert.equal(position.shares, 300);
  assert.equal(position.triggerSlotIndex, 0);
  assert.equal(h.bot.snapshot().currentWindow.entriesOpened, 1);
});

test('requires a strict signal band and rejects tied asks', () => {
  for (const [up, down] of [
    [0.30, 0.30],
    [0.20, 0.70],
    [0.40, 0.70],
    [0.70, 0.40],
  ]) {
    const h = makeHarness();
    h.quoteBoth(540_000, up, down);
    assert.equal(open(h.bot).length, 0, `${up}/${down}`);
  }
});

test('keeps each 45-second signal active until its boundary and caps filled entries at three', () => {
  const h = makeHarness();
  h.quoteBoth(540_000, 0.45, 0.70);
  assert.equal(open(h.bot).length, 0);
  h.quoteBoth(584_999, 0.39, 0.70);
  assert.equal(open(h.bot).length, 1);
  h.quoteBoth(584_999, 0.39, 0.70);
  assert.equal(open(h.bot).length, 1, 'one slot cannot fill twice');

  h.quoteBoth(585_000, 0.39, 0.70);
  h.quoteBoth(630_000, 0.39, 0.70);
  h.quoteBoth(675_000, 0.39, 0.70);
  assert.equal(open(h.bot).length, 3);
  const state = h.bot.snapshot();
  assert.equal(state.currentWindow.entriesOpened, 3);
  assert.equal(state.currentWindow.maxFilledEntries, 3);
  assert.equal(state.currentWindow.entryCapReached, true);
  assert.match(state.currentWindow.status, /Three-trade cap reached/);
});

test('missed signal blocks do not count toward the cap', () => {
  const h = makeHarness();
  h.quoteBoth(540_000, 0.45, 0.70);
  h.quoteBoth(585_000, 0.45, 0.70);
  h.quoteBoth(600_000, 0.39, 0.70);
  assert.equal(open(h.bot).length, 1);
  assert.equal(open(h.bot)[0].triggerSlotIndex, 1);
  assert.equal(h.bot.snapshot().currentWindow.entriesOpened, 1);
});

test('a partial visible-depth fill counts as one entry and records taker fees', () => {
  const h = makeHarness({
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  });
  h.quoteBoth(540_000, 0.30, 0.70, {
    down: { depth: 120 },
  });
  const [position] = open(h.bot);
  assert.equal(position.shares, 120);
  assert.equal(position.requestedShares, 300);
  assert.equal(position.unfilledShares, 180);
  assert.equal(position.isPartialFill, true);
  assert.equal(position.entryFees, 1.26);
  assert.equal(h.bot.snapshot().currentWindow.entriesOpened, 1);
});

test('reset archives the existing 15-minute history and starts a clean $10,000 account', async () => {
  let archived = null;
  let saved = null;
  const store = {
    async archive(ledger) {
      archived = structuredClone(ledger);
      return '/data/paper-ledger.archive-prior-15m-history.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const previousLedger = {
    strategyId: 'invented-btc15m-opposite-cheap-side-45s-paper-v1',
    historyResetRequestId: 'invented-btc15m-opposite-cheap-side-15m-reset-20270101-v1',
    accounts: {
      '15m': {
        initialCapital: 10_000,
        cash: 4_862.59,
        positions: [],
        history: [{ id: 'old-trade-1', pnl: -100 }, { id: 'old-trade-2', pnl: -50 }],
        equityCurve: [{ at: START, equity: 4_862.59 }],
      },
    },
  };
  const bot = new OppositeCheapSide15mBot({ now: () => START, marketData: {}, ledgerStore: store });
  const result = await restoreOrResetLedger(bot, previousLedger, OppositeCheapSide15mBot.STRATEGY.id);
  assert.equal(result, 'reset');
  assert.equal(archived.accounts['15m'].history.length, 2);
  assert.equal(saved.accounts['15m'].initialCapital, 10_000);
  assert.equal(saved.accounts['15m'].cash, 10_000);
  assert.deepEqual(saved.accounts['15m'].positions, []);
  assert.deepEqual(saved.accounts['15m'].history, []);
  assert.equal(saved.ledgerReset.archivedClosed, 2);
  assert.equal(saved.ledgerReset.archiveFile, 'paper-ledger.archive-prior-15m-history.json');
  assert.equal(saved.historyResetRequestId, OppositeCheapSide15mBot.RESET_REQUEST_ID);
  assert.equal(saved.activationState.mode, 'SHADOW');
  assert.equal(saved.activationState.activeSharesPerEntry, 300);
  assert.deepEqual(saved.shadowPositions, []);
  assert.deepEqual(saved.shadowHistory, []);

  const restarted = new OppositeCheapSide15mBot({ now: () => START + 1, marketData: {}, ledgerStore: store });
  assert.equal(
    await restoreOrResetLedger(restarted, saved, OppositeCheapSide15mBot.STRATEGY.id),
    'restored',
  );
  assert.equal(restarted.accounts['15m'].cash, 10_000);
  assert.equal(restarted.accounts['15m'].history.length, 0);
});

test('refuses to archive an unrecognized paper ledger during the strategy replacement', async () => {
  let archiveCalls = 0;
  const bot = new OppositeCheapSide15mBot({
    now: () => START,
    marketData: {},
    ledgerStore: { async archive() { archiveCalls += 1; } },
  });
  await assert.rejects(
    restoreOrResetLedger(bot, { strategyId: 'unrecognized-ledger', accounts: {} }, OppositeCheapSide15mBot.STRATEGY.id),
    /unexpected paper ledger/,
  );
  assert.equal(archiveCalls, 0);
});

test('a restarted window keeps its three-entry cap', async () => {
  let saved = null;
  const store = { async save(ledger) { saved = structuredClone(ledger); } };
  const h = makeHarness({ ledgerStore: store });
  h.bot.archiveAndResetPaperHistory(null, null, OppositeCheapSide15mBot.RESET_REQUEST_ID);
  h.bot.activationState.mode = 'ACTIVE';
  for (let index = 0; index < 3; index += 1) {
    h.quoteBoth(540_000 + index * 45_000, 0.30, 0.70);
  }
  await h.bot.flushLedger();

  const restored = new OppositeCheapSide15mBot({ now: h.now, marketData: {}, ledgerStore: store });
  restored.restoreLedger(saved);
  restored.records['15m'].market = h.market;
  restored.records['15m'].status = 'Restored current market';
  restored.consider('15m', START + 675_000);
  assert.equal(open(restored).length, 3);
  assert.equal(restored.snapshot().currentWindow.entriesOpened, 3);
  assert.equal(restored.snapshot().currentWindow.entryCapReached, true);
});
