'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Bot = require('../btc-prewindow-ladder-bot');
const { selectPreWindowSide, WINDOW_MS, PREWINDOW_MS } = require('../btc-prewindow-ladder-strategy');
const { restoreOrResetLedger } = require('../index');

const START = 1_800_000_000_000;

function marketAt(start = START) {
  return {
    id: `market-${start}`,
    slug: `btc-updown-${start}`,
    title: 'BTC Up or Down',
    start,
    end: start + WINDOW_MS,
    tokens: { UP: `up-${start}`, DOWN: `down-${start}` },
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
    raw: { acceptingOrders: true },
  };
}

function fixture(options = {}) {
  let now = options.now ?? START + 1000;
  const market = options.market || marketAt(options.start ?? START);
  const quoteFor = (side, overrides = {}) => ({
    tokenId: market.tokens[side],
    marketId: market.id,
    updatedAt: now,
    exchangeAt: now,
    bestBid: 0.49,
    bestAsk: 0.50,
    bids: [
      { price: 0.40, size: 4 },
      { price: 0.30, size: 3 },
      { price: 0.25, size: 2 },
      { price: 0.20, size: 8 },
    ],
    asks: [{ price: 0.50, size: 1000 }],
    ...overrides,
  });
  const stream = { close() {} };
  let subscribedTokens = [];
  const marketData = {
    getBtcMarket: async start => marketAt(start),
    getBook: async tokenId => {
      const side = tokenId === market.tokens.UP ? 'UP' : 'DOWN';
      return {
        asset_id: tokenId,
        timestamp: now,
        bids: [{ price: '0.49', size: '100' }],
        asks: [{ price: '0.50', size: '100' }],
      };
    },
    connectMarketStream: (tokens, callbacks) => {
      subscribedTokens = tokens.map(String);
      callbacks.onStatus({ status: 'CONNECTED', reconnectCount: 0 });
      return stream;
    },
  };
  const bot = new Bot({ marketData, now: () => now, ...options.botOptions });
  const record = bot.records['5m'];
  record.targetStart = Number(market.start);
  record.market = market;
  record.quotes = { UP: quoteFor('UP'), DOWN: quoteFor('DOWN') };
  bot.marketByToken = new Map([
    [String(market.tokens.UP), market],
    [String(market.tokens.DOWN), market],
  ]);
  bot.marketStreamStatus = { status: 'CONNECTED', reconnectCount: 0 };
  bot.marketStreamConnectedAt = Number(market.start) - 20_000;
  const setTime = value => { now = value; };
  function emit(side, price, shares, action, at, tx = `${side}-${price}-${at}`) {
    now = Math.max(now, at);
    bot.handleMarketMessage({
      event_type: 'last_trade_price',
      asset_id: market.tokens[side],
      price: String(price),
      size: String(shares),
      side: action,
      timestamp: at,
      transaction_hash: tx,
    });
  }
  return {
    bot, record, market, quoteFor, setTime, emit,
    get subscribedTokens() { return subscribedTokens; },
    get now() { return now; },
  };
}

test('last crossing in a complete pre-window selects its side; strict $0.55 threshold', () => {
  const trades = [
    { side: 'UP', price: 0.55, at: 10, sequence: 1 },
    { side: 'UP', price: 0.56, at: 11, sequence: 2 },
    { side: 'DOWN', price: 0.58, at: 12, sequence: 3 },
    { side: 'UP', price: 0.54, at: 13, sequence: 4 },
  ];
  const signal = selectPreWindowSide(trades, 'DOWN');
  assert.equal(signal.side, 'DOWN');
  assert.equal(signal.source, 'THRESHOLD_CROSS');
  assert.equal(signal.crossingPrice, 0.58);
  assert.equal(signal.crossingCount, 2);
});

test('quiet pre-window reverses the previous valid side, but never invents a first signal', () => {
  assert.equal(selectPreWindowSide([], 'UP').side, 'DOWN');
  assert.equal(selectPreWindowSide([], 'DOWN').side, 'UP');
  assert.equal(selectPreWindowSide([], null).side, null);
});

test('pre-window monitor stores the target market prices and sends its signal to that market', () => {
  const f = fixture();
  const preStart = f.market.start - PREWINDOW_MS;
  f.setTime(f.market.start + 500);
  f.emit('UP', 0.57, 12, 'BUY', preStart + 1000, 'up-cross');
  f.emit('DOWN', 0.61, 20, 'SELL', preStart + 4000, 'down-cross');
  f.bot.marketStreamConnectedAt = preStart - 1000;
  f.bot.marketStreamStatus = { status: 'CONNECTED', reconnectCount: 0 };
  const signal = f.bot.finalizePreWindow(f.market);
  const schedule = f.bot.windowSchedules[String(f.market.start)];
  assert.equal(signal.side, 'DOWN');
  assert.equal(signal.coverage, 'COMPLETE');
  assert.equal(signal.crossingCount, 2);
  assert.equal(schedule.preWindow.latestTradePrice.UP.price, 0.57);
  assert.equal(schedule.preWindow.maximumTradePrice.DOWN.price, 0.61);
  assert.equal(schedule.incomingSignal.side, 'DOWN');
  assert.equal(f.bot.windowSignals[String(f.market.start)].side, 'DOWN');
});

test('pre-window latest price is selected by exchange timestamp, not late message arrival', () => {
  const f = fixture();
  const preStart = f.market.start - PREWINDOW_MS;
  f.setTime(f.market.start + 500);
  f.emit('UP', 0.62, 10, 'BUY', preStart + 7000, 'up-late');
  f.emit('UP', 0.58, 10, 'SELL', preStart + 3000, 'up-delayed');
  const schedule = f.bot.windowSchedules[String(f.market.start)];
  assert.equal(schedule.preWindow.latestTradePrice.UP.price, 0.62);
  assert.equal(schedule.preWindow.latestTradePrice.UP.at, preStart + 7000);
});

test('future signal is frozen one second before open and sweeps the same market', async () => {
  const f = fixture();
  const upcoming = marketAt(f.market.start + WINDOW_MS);
  await f.bot.refresh('5m', f.now);
  assert.ok(f.subscribedTokens.includes(upcoming.tokens.UP));
  assert.ok(f.subscribedTokens.includes(upcoming.tokens.DOWN));

  const signalAt = upcoming.start - 3000;
  f.setTime(signalAt);
  f.bot.handleMarketMessage({
    event_type: 'last_trade_price',
    asset_id: upcoming.tokens.UP,
    price: '0.58',
    size: '12',
    side: 'BUY',
    timestamp: signalAt,
    transaction_hash: 'upcoming-market-signal',
  });
  const upcomingSchedule = f.bot.windowSchedules[String(upcoming.start)];
  assert.equal(upcomingSchedule.preWindow.latestTradePrice.UP.price, 0.58);
  assert.equal(f.bot.lastTradePrices.UP, null, 'pre-start future trades do not overwrite current-market prices');
  assert.equal(f.bot.orders.length, 0, 'the entry waits for the final second before target start');

  const entryAt = upcoming.start - 1000;
  f.setTime(entryAt);
  f.bot.handleMarketMessage({
    event_type: 'book',
    asset_id: upcoming.tokens.UP,
    bids: [{ price: '0.48', size: '100' }],
    asks: [{ price: '0.50', size: '100' }, { price: '0.51', size: '200' }],
    timestamp: entryAt,
  });
  const orders = f.bot.orders.filter(order => order.windowStart === upcoming.start);
  assert.equal(upcomingSchedule.incomingSignal.side, 'UP');
  assert.equal(upcomingSchedule.incomingSignal.targetMarketStart, upcoming.start);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].execution, 'TAKER_SWEEP');
  assert.equal(orders[0].side, 'UP');
  assert.equal(orders[0].filledShares, 300);
  assert.equal(orders[0].placedAt, entryAt);
  assert.equal(f.bot.accounts['5m'].positions[0].marketId, upcoming.id);
});

test('upcoming-market prices display throughout the preceding window, before signal capture starts', async () => {
  const f = fixture();
  const upcoming = marketAt(f.market.start + WINDOW_MS);
  await f.bot.refresh('5m', f.now);

  const leadInAt = upcoming.start - 120_000;
  f.setTime(leadInAt);
  f.bot.handleMarketMessage({
    event_type: 'book',
    asset_id: upcoming.tokens.UP,
    bids: [{ price: '0.61', size: '25' }],
    asks: [{ price: '0.63', size: '30' }],
    timestamp: leadInAt,
  });
  f.bot.handleMarketMessage({
    event_type: 'best_bid_ask',
    asset_id: upcoming.tokens.DOWN,
    best_bid: '0.37',
    best_ask: '0.39',
    timestamp: leadInAt,
  });
  f.bot.handleMarketMessage({
    event_type: 'last_trade_price',
    asset_id: upcoming.tokens.UP,
    price: '0.63',
    size: '20',
    side: 'BUY',
    timestamp: leadInAt,
    transaction_hash: 'lead-in-up-price',
  });
  const upcomingSchedule = f.bot.windowSchedules[String(upcoming.start)];
  assert.equal(upcomingSchedule.priceLeadIn.latestQuote.UP.bestBid, 0.61);
  assert.equal(upcomingSchedule.priceLeadIn.latestQuote.UP.bestAsk, 0.63);
  assert.equal(upcomingSchedule.priceLeadIn.latestQuote.DOWN.midpoint, 0.38);
  assert.equal(upcomingSchedule.priceLeadIn.latestTradePrice.UP.price, 0.63);
  assert.equal(upcomingSchedule.priceLeadIn.tradeCount, 1);
  assert.equal(upcomingSchedule.preWindow.tradeCount, 0, 'lead-in prices do not enter final-10-second signal logic');

  const state = f.bot.snapshot();
  assert.equal(state.currentWindow.upcomingMarket.leadIn.latestTradePrice.UP.price, 0.63);
  assert.equal(state.currentWindow.upcomingMarket.leadIn.latestQuote.UP.midpoint, 0.62);
  assert.equal(state.currentWindow.upcomingMarket.leadIn.startAt, f.market.start);
  assert.equal(state.currentWindow.upcomingMarket.preWindow.latestTradePrice.UP, null);
});

test('persisted lead-in schedules are upgraded before live quote updates', () => {
  const f = fixture();
  f.bot.windowSchedules[String(f.market.start)] = {
    windowStart: f.market.start,
    windowEnd: f.market.end,
    priceLeadIn: {
      startAt: f.market.start - WINDOW_MS,
      endAt: f.market.start,
      tradeCount: 0,
      latestTradePrice: { UP: null, DOWN: null },
      maximumTradePrice: { UP: null, DOWN: null },
    },
    preWindow: { startAt: f.market.start - PREWINDOW_MS, endAt: f.market.start },
  };
  const schedule = f.bot.scheduleFor(f.market);
  assert.deepEqual(schedule.priceLeadIn.latestQuote, { UP: null, DOWN: null });
});

test('current market closing trades cannot select the next market signal', async () => {
  const f = fixture();
  const upcoming = marketAt(f.market.start + WINDOW_MS);
  await f.bot.refresh('5m', f.now);
  f.bot.previousPreWindowSide = 'UP';

  const closeAt = upcoming.start - 2000;
  f.setTime(closeAt);
  f.bot.handleMarketMessage({
    event_type: 'last_trade_price',
    asset_id: f.market.tokens.UP,
    price: '0.99',
    size: '10',
    side: 'BUY',
    timestamp: closeAt,
    transaction_hash: 'current-market-closing-print',
  });
  const targetSchedule = f.bot.windowSchedules[String(upcoming.start)];
  assert.equal(targetSchedule.preWindow.tradeCount, 0);

  f.setTime(upcoming.start);
  await f.bot.refresh('5m', upcoming.start);
  assert.equal(targetSchedule.incomingSignal.side, 'DOWN');
  assert.equal(targetSchedule.incomingSignal.source, 'OPPOSITE_PREVIOUS');
  assert.equal(targetSchedule.entryStatus, 'MISSED_ENTRY_CUTOFF');
  assert.equal(f.bot.orders.some(order => order.windowStart === upcoming.start), false);
});

test('an interrupted pre-start interval skips orders and preserves the prior valid signal', () => {
  const f = fixture();
  f.bot.previousPreWindowSide = 'UP';
  const schedule = f.bot.scheduleFor(f.market);
  schedule.preWindow.interrupted = true;
  f.bot.marketStreamConnectedAt = schedule.preWindow.startAt - 500;
  f.bot.marketStreamStatus = { status: 'DISCONNECTED', reconnectCount: 1 };
  const signal = f.bot.finalizePreWindow(f.market);
  assert.equal(signal.side, null);
  assert.equal(signal.source, 'INCOMPLETE_PREWINDOW_DATA');
  assert.equal(f.bot.previousPreWindowSide, 'UP');
});

test('single entry sweeps visible asks for 300 shares and charges variable taker fees', () => {
  const f = fixture();
  const schedule = f.bot.scheduleFor(f.market);
  f.bot.executeTakerEntry(f.market, schedule, {
    side: 'UP', source: 'THRESHOLD_CROSS', crossingPrice: 0.58,
  }, {
    at: f.now,
    asks: [{ price: 0.50, size: 100 }, { price: 0.51, size: 200 }],
    bids: [],
  }, f.now);
  const order = f.bot.orders[0];
  const position = f.bot.accounts['5m'].positions[0];
  assert.equal(order.execution, 'TAKER_SWEEP');
  assert.equal(order.requestedShares, 300);
  assert.equal(order.filledShares, 300);
  assert.equal(order.status, 'FILLED');
  assert.equal(order.limitPrice, 152 / 300);
  assert.equal(order.fees, 3.749);
  assert.equal(position.cost, 152);
  assert.equal(position.entryFees, 3.749);
  assert.equal(position.stopLossBid, undefined);
  assert.equal(f.bot.accounts['5m'].cash, 5000 - 152 - 3.749);
  assert.equal(f.bot.reservedCash(), 0);
});

test('single-entry positions stay open through price drops and settle at resolution', () => {
  const f = fixture();
  const schedule = f.bot.scheduleFor(f.market);
  f.bot.executeTakerEntry(f.market, schedule, { side: 'UP', source: 'THRESHOLD_CROSS' }, {
    at: f.now,
    asks: [{ price: 0.50, size: 100 }, { price: 0.51, size: 200 }],
    bids: [],
  }, f.now);
  const position = f.bot.accounts['5m'].positions[0];
  const cashAfterEntry = f.bot.accounts['5m'].cash;
  f.record.quotes.UP = {
    tokenId: f.market.tokens.UP,
    updatedAt: f.now + 100,
    exchangeAt: f.now + 100,
    bestBid: 0.01,
    bestAsk: 0.02,
    bids: [{ price: 0.01, size: 1000 }],
    asks: [{ price: 0.02, size: 1000 }],
  };
  f.setTime(f.now + 100);
  f.bot.consider('5m', f.now + 100);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(position.shares, 300);
  assert.equal(position.proceeds, 0);
  assert.deepEqual(position.sales, []);
  assert.equal(f.bot.accounts['5m'].cash, cashAfterEntry);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.match(f.record.decision.reason, /no stop-loss is active/i);
});

test('previous strategy migration preserves records and cancels unfilled ladder orders', async () => {
  let saved = null;
  const ledgerStore = { async save(ledger) { saved = ledger; } };
  const oldPosition = {
    id: 'legacy-open',
    strategyId: Bot.PREVIOUS_STRATEGY_ID,
    side: 'DOWN',
    windowStart: START - WINDOW_MS,
    windowEnd: START,
    shares: 50,
    cost: 20,
    fees: 0,
    entryFees: 0,
  };
  const oldTrade = {
    id: 'legacy-closed',
    strategyId: Bot.PREVIOUS_STRATEGY_ID,
    side: 'UP',
    shares: 100,
    cost: 10,
    payout: 20,
    pnl: 10,
    fees: 0,
    entryFees: 0,
  };
  const oldOrder = {
    id: 'legacy-resting',
    strategyId: Bot.PREVIOUS_STRATEGY_ID,
    execution: 'POST_ONLY_MAKER',
    rungId: 'rung-049',
    side: 'DOWN',
    windowStart: START,
    windowEnd: START + WINDOW_MS,
    requestedShares: 300,
    filledShares: 0,
    remainingShares: 300,
    limitPrice: 0.49,
    reservedCash: 147,
    fees: 0,
    status: 'RESTING',
  };
  const oldLedger = {
    strategyId: Bot.PREVIOUS_STRATEGY_ID,
    historyResetRequestId: Bot.PREVIOUS_RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4990,
        positions: [oldPosition],
        history: [oldTrade],
        equityCurve: [],
      },
    },
    orders: [oldOrder],
    windowSchedules: {},
    windowSignals: {},
  };
  const bot = new Bot({ now: () => START + 1000, ledgerStore });
  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'migrated');
  assert.equal(bot.accounts['5m'].cash, 4990);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].history.length, 1);
  assert.equal(bot.orders[0].status, 'CANCELLED_BY_STRATEGY_CHANGE');
  assert.equal(bot.orders[0].reservedCash, 0);
  assert.equal(bot.reservedCash(), 0);
  assert.equal(bot.strategyMigration.cancelledRestingOrders, 1);
  const restarted = new Bot({ now: () => START + 2000, ledgerStore });
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(restarted.accounts['5m'].positions.length, 1);
  assert.equal(restarted.accounts['5m'].history.length, 1);
});

test('stop-loss removal migrates the current ledger and preserves open positions and history', async () => {
  let saved = null;
  const ledgerStore = { async save(ledger) { saved = ledger; } };
  const openPosition = {
    id: 'stop-version-open',
    strategyId: Bot.PREVIOUS_STOP_STRATEGY_ID,
    side: 'DOWN',
    windowStart: START,
    windowEnd: START + WINDOW_MS,
    shares: 80,
    initialShares: 100,
    cost: 40,
    entryFees: 2,
    fees: 3,
    exitFees: 1,
    proceeds: 12,
    status: 'STOP_TRIGGERED',
    stopLossBid: 0.15,
    stopTriggeredAt: START + 500,
    lastStopBookAt: START + 500,
    stopDepth: { '0.15': { seen: 100, available: 0 } },
  };
  const closedTrade = {
    id: 'stop-version-closed',
    strategyId: Bot.PREVIOUS_STOP_STRATEGY_ID,
    side: 'UP',
    shares: 100,
    cost: 20,
    entryFees: 1,
    fees: 1,
    payout: 30,
    pnl: 9,
  };
  const oldLedger = {
    strategyId: Bot.PREVIOUS_STOP_STRATEGY_ID,
    historyResetRequestId: Bot.PREVIOUS_STOP_RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4979,
        positions: [openPosition],
        history: [closedTrade],
        equityCurve: [],
      },
    },
    orders: [{
      id: 'stop-version-entry',
      strategyId: Bot.PREVIOUS_STOP_STRATEGY_ID,
      execution: 'TAKER_SWEEP',
      rungId: 'single-entry',
      side: 'DOWN',
      windowStart: START,
      windowEnd: START + WINDOW_MS,
      requestedShares: 300,
      filledShares: 300,
      remainingShares: 0,
      limitPrice: 0.65,
      reservedCash: 0,
      fees: 3.4125,
      status: 'FILLED',
    }],
  };
  const bot = new Bot({ now: () => START + 1000, ledgerStore });
  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'migrated');
  assert.equal(bot.accounts['5m'].cash, 4979);
  assert.equal(bot.accounts['5m'].history.length, 1);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(openPosition.strategyId, Bot.STRATEGY.id);
  assert.equal(openPosition.status, 'OPEN');
  assert.equal(openPosition.stopLossBid, undefined);
  assert.equal(openPosition.stopTriggeredAt, undefined);
  assert.equal(openPosition.stopDepth, undefined);
  assert.equal(bot.orders[0].strategyId, Bot.PREVIOUS_STOP_STRATEGY_ID);

  const restarted = new Bot({ now: () => START + 2000, ledgerStore });
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(restarted.accounts['5m'].positions[0].shares, 80);
  assert.equal(restarted.accounts['5m'].history.length, 1);
});

test('requested reset archives the prior ledger and starts once with $5,000', async () => {
  let saved = null;
  let archived = null;
  const ledgerStore = {
    async archive(ledger) { archived = ledger; return '/data/paper-ledger.archive-old.json'; },
    async save(ledger) { saved = ledger; },
  };
  const bot = new Bot({ now: () => START, ledgerStore });
  const old = {
    strategyId: 'old-strategy',
    accounts: {
      '5m': { initialCapital: 1500, cash: 1475, positions: [], history: [{ id: 'old-result' }] },
    },
  };
  const result = await restoreOrResetLedger(bot, old, Bot.STRATEGY.id);
  assert.equal(result, 'reset');
  assert.equal(archived, old);
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);
  assert.equal(saved.ledgerReset.archivedClosed, 1);

  const restarted = new Bot({ now: () => START + 1, ledgerStore });
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(restarted.accounts['5m'].cash, 5000);
});

test('a reset marker change archives the current ledger and clears it only once', async () => {
  let saved = null;
  let archived = null;
  const ledgerStore = {
    async archive(ledger) { archived = ledger; return '/data/paper-ledger.archive-current.json'; },
    async save(ledger) { saved = ledger; },
  };
  const old = {
    strategyId: Bot.STRATEGY.id,
    historyResetRequestId: Bot.PREVIOUS_STOP_RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4440.03,
        positions: [{ id: 'position-to-clear' }],
        history: [{ id: 'trade-to-clear' }],
        equityCurve: [{ at: START, equity: 4440.03 }],
      },
    },
    orders: [{ id: 'order-to-clear' }],
  };
  const bot = new Bot({ now: () => START, ledgerStore });
  assert.equal(await restoreOrResetLedger(bot, old, Bot.STRATEGY.id), 'reset');
  assert.equal(archived, old);
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.orders.length, 0);
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);

  const restarted = new Bot({ now: () => START + 1, ledgerStore });
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(restarted.accounts['5m'].cash, 5000);
  assert.equal(restarted.accounts['5m'].history.length, 0);
});
