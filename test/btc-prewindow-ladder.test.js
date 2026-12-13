'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Bot = require('../btc-prewindow-ladder-bot');
const {
  selectPreWindowSide,
  WINDOW_MS,
  PREWINDOW_MS,
  ENTRY_WINDOW_MS,
  TAKE_PROFIT_PRICE,
} = require('../btc-prewindow-ladder-strategy');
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
  let spotPrice = options.spotPrice ?? 100005;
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
    getBinanceWindowStats: async start => ({
      startAt: start, endAt: start + 280_000, high: 100010, low: 100000,
      range: options.measuredRange ?? 5, volume: options.measuredVolume ?? 10,
      sampleCount: 280, source: 'TEST_BINANCE_1S',
    }),
    getBinanceCandles: async () => Array.from({ length: 20 }, (_, index) => ({
      openTime: START - (20 - index) * WINDOW_MS,
      open: 100000, high: 100020, low: 100000, close: 100010,
      volume: 50, closeTime: START - (19 - index) * WINDOW_MS - 1,
    })),
    getBtcPriceToBeat: async (_market, at) => ({
      price: 100000, at, referenceTimestamp: START, source: 'TEST_CHAINLINK_OPEN',
    }),
    connectMarketStream: (tokens, callbacks) => {
      subscribedTokens = tokens.map(String);
      callbacks.onStatus({ status: 'CONNECTED', reconnectCount: 0 });
      return stream;
    },
    ...options.marketData,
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
    setSpotPrice(value) { spotPrice = value; },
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

test('buzzer activates on a qualifying CLOB last trade during the final 60 seconds', () => {
  const f = fixture();
  const schedule = f.bot.scheduleFor(f.market);
  f.setTime(f.market.start + 1000);
  f.bot.evaluateBuzzerEntry(f.now);
  assert.equal(f.bot.orders.length, 0);
  assert.equal(schedule.buzzer.status, 'WAITING_FOR_FINAL_60_SECONDS');

  f.setTime(f.market.end - ENTRY_WINDOW_MS - 1);
  f.emit('UP', 0.50, 12, 'BUY', f.now);
  assert.equal(schedule.buzzer.activatedAt, null, 'a qualifying price before the final 60 seconds is ignored');

  f.setTime(f.market.end - ENTRY_WINDOW_MS + 1);
  f.emit('DOWN', 0.50, 12, 'BUY', f.now);
  assert.equal(schedule.buzzer.activatedAt, f.now);
  assert.equal(schedule.buzzer.status, 'ORDERS_RESTING');
  assert.deepEqual(schedule.buzzer.trigger, {
    side: 'DOWN', price: 0.5, at: f.now, source: 'CLOB_LAST_TRADE',
  });
  assert.equal(f.bot.orders.length, 6);
  assert.equal(f.bot.orders.filter(order => order.status === 'RESTING').length, 6);
});

test('either CLOB side triggers inclusively at $0.10 and $0.91 without BTC filters', () => {
  for (const [side, price] of [['UP', 0.10], ['DOWN', 0.91]]) {
    const f = fixture({ spotPrice: 100050, measuredRange: 500, measuredVolume: 9999 });
    f.setTime(f.market.end - ENTRY_WINDOW_MS + 10);
    f.emit(side, price, 12, 'BUY', f.now);
    const schedule = f.bot.scheduleFor(f.market);
    assert.equal(schedule.buzzer.trigger.side, side);
    assert.equal(schedule.buzzer.trigger.price, price);
    assert.equal(schedule.buzzer.status, 'ORDERS_RESTING');
    assert.equal(f.bot.orders.length, price === 0.10 ? 7 : 6);
    if (price === 0.10) {
      assert.equal(f.bot.orders.filter(order => order.side === 'UP' && order.status === 'FILLED').length, 3);
      assert.equal(f.bot.orders.filter(order => order.side === 'DOWN'
        && order.status === 'RESTING').length, 3);
      const takeProfit = f.bot.orders.find(order => order.type === 'LIMIT_SELL');
      assert.equal(takeProfit.limitPrice, TAKE_PROFIT_PRICE);
      assert.equal(takeProfit.requestedShares, 600);
    }
  }
});

test('prices outside the inclusive CLOB activation band do not place orders', () => {
  const f = fixture();
  f.setTime(f.market.end - ENTRY_WINDOW_MS + 10);
  f.emit('UP', 0.099, 12, 'BUY', f.now);
  f.setTime(f.now + 100);
  f.emit('DOWN', 0.911, 12, 'BUY', f.now);
  const schedule = f.bot.scheduleFor(f.market);
  assert.equal(schedule.buzzer.trigger, null);
  assert.equal(schedule.buzzer.status, 'WAITING_FOR_CLOB_PRICE_BAND');
  assert.equal(f.bot.orders.length, 0);
});

test('later rung fills need a 250ms confirmed price touch and keep the opposite ladder active', () => {
  const f = fixture();
  const schedule = f.bot.scheduleFor(f.market);
  f.setTime(f.market.end - ENTRY_WINDOW_MS);
  f.emit('UP', 0.35, 12, 'BUY', f.now);
  f.emit('DOWN', 0.65, 20, 'BUY', f.now);
  assert.equal(f.bot.orders.filter(order => order.status === 'RESTING').length, 6);

  f.setTime(f.now + 100);
  f.bot.lastTradePrices.UP = { price: 0.28, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);
  assert.equal(f.bot.orders.find(order => order.side === 'UP' && order.rungId === 'rung-030').status, 'RESTING');

  f.setTime(f.now + 200);
  f.bot.lastTradePrices.UP = { price: 0.28, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);
  assert.equal(f.bot.orders.find(order => order.side === 'UP' && order.rungId === 'rung-030').status, 'RESTING');

  f.setTime(f.now + 260);
  f.bot.lastTradePrices.UP = { price: 0.28, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);
  const filled = f.bot.orders.find(order => order.side === 'UP' && order.rungId === 'rung-030');
  const opposite = f.bot.orders.find(order => order.side === 'DOWN' && order.rungId === 'rung-030');
  const takeProfit = f.bot.orders.find(order => order.type === 'LIMIT_SELL' && order.side === 'UP');
  assert.equal(filled.status, 'FILLED');
  assert.equal(filled.averageFillPrice, 0.28);
  assert.equal(filled.fees, 0);
  assert.equal(opposite.status, 'RESTING');
  assert.equal(f.bot.orders.filter(order => order.type === 'LIMIT_BUY'
    && order.side === 'DOWN' && order.status === 'RESTING').length, 3);
  assert.equal(takeProfit.status, 'RESTING');
  assert.equal(takeProfit.requestedShares, 200);
  assert.equal(takeProfit.limitPrice, TAKE_PROFIT_PRICE);
  assert.equal(f.bot.orders.filter(order => order.status === 'RESTING').length, 6);
});

test('the $0.85 sell limit aggregates filled same-side shares and closes them after a confirmed bid touch', () => {
  const f = fixture();
  const schedule = f.bot.scheduleFor(f.market);
  f.setTime(f.market.end - ENTRY_WINDOW_MS);
  f.emit('UP', 0.35, 12, 'BUY', f.now);

  const buy030 = f.bot.orders.find(order => order.type === 'LIMIT_BUY'
    && order.side === 'UP' && order.rungId === 'rung-030');
  f.setTime(f.now + 100);
  f.bot.lastTradePrices.UP = { price: 0.28, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);
  f.setTime(f.now + 260);
  f.bot.lastTradePrices.UP = { price: 0.28, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);

  const buy020 = f.bot.orders.find(order => order.type === 'LIMIT_BUY'
    && order.side === 'UP' && order.rungId === 'rung-020');
  f.setTime(f.now + 100);
  f.bot.lastTradePrices.UP = { price: 0.18, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);
  f.setTime(f.now + 260);
  f.bot.lastTradePrices.UP = { price: 0.18, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);

  const takeProfit = f.bot.orders.find(order => order.type === 'LIMIT_SELL' && order.side === 'UP');
  assert.equal(buy030.status, 'FILLED');
  assert.equal(buy020.status, 'FILLED');
  assert.equal(takeProfit.requestedShares, 400);
  assert.equal(takeProfit.remainingShares, 400);
  assert.equal(f.bot.orders.find(order => order.type === 'LIMIT_BUY'
    && order.side === 'DOWN' && order.rungId === 'rung-030').status, 'RESTING');

  f.record.quotes.UP = f.quoteFor('UP', {
    bestBid: 0.85,
    bids: [{ price: 0.85, size: 1000 }],
  });
  f.setTime(f.now + 10);
  f.bot.processBuzzerOrders(f.market, schedule, f.now);
  assert.equal(takeProfit.status, 'RESTING');
  f.setTime(f.now + 260);
  f.bot.processBuzzerOrders(f.market, schedule, f.now);

  assert.equal(takeProfit.status, 'FILLED');
  assert.equal(takeProfit.filledShares, 400);
  assert.equal(takeProfit.averageFillPrice, 0.85);
  assert.equal(takeProfit.fees, 0);
  assert.equal(f.bot.accounts['5m'].positions.some(position => position.side === 'UP'), false);
  assert.equal(f.bot.accounts['5m'].history.filter(position => position.status === 'TAKE_PROFIT').length, 2);
  assert.equal(f.bot.accounts['5m'].cash, 5000 - (200 * 0.28 + 200 * 0.18) + 340);
});

test('an active take-profit and unfilled opposite-side buys survive a paper-ledger restart', async () => {
  const f = fixture();
  const schedule = f.bot.scheduleFor(f.market);
  let saved = null;
  f.bot.ledgerStore = { async save(ledger) { saved = structuredClone(ledger); } };
  f.bot.historyResetRequestId = Bot.RESET_REQUEST_ID;
  f.setTime(f.market.end - ENTRY_WINDOW_MS);
  f.emit('UP', 0.35, 12, 'BUY', f.now);
  f.setTime(f.now + 100);
  f.bot.lastTradePrices.UP = { price: 0.28, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);
  f.setTime(f.now + 260);
  f.bot.lastTradePrices.UP = { price: 0.28, at: f.now, action: 'SELL' };
  f.bot.processBuzzerOrders(f.market, schedule, f.now);
  await f.bot.flushLedger();

  const restarted = new Bot({ now: () => f.now + 500 });
  restarted.restoreLedger(saved);
  assert.equal(restarted.accounts['5m'].positions.length, 1);
  assert.equal(restarted.orders.find(order => order.type === 'LIMIT_SELL').limitPrice, 0.85);
  assert.equal(restarted.orders.filter(order => order.type === 'LIMIT_BUY'
    && order.side === 'DOWN' && order.status === 'RESTING').length, 3);
  assert.equal(restarted.reservedCash(), 180);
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

test('the live strategy subscribes only to the current market and does not enter pre-open', async () => {
  const f = fixture();
  const upcoming = marketAt(f.market.start + WINDOW_MS);
  await f.bot.refresh('5m', f.now);
  assert.deepEqual(new Set(f.subscribedTokens), new Set(Object.values(f.market.tokens)));
  assert.equal(f.subscribedTokens.includes(upcoming.tokens.UP), false);

  const signalAt = upcoming.start - 1000;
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
  assert.equal(f.bot.windowSchedules[String(upcoming.start)], undefined);
  assert.equal(f.bot.lastTradePrices.UP, null, 'pre-start future trades do not overwrite current-market prices');
  assert.equal(f.bot.orders.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.upcomingMarket, null);
});

test('dashboard state reports CLOB-only activation status instead of a future lead-in', async () => {
  const f = fixture();
  await f.bot.refresh('5m', f.now);
  const state = f.bot.snapshot();
  assert.equal(state.currentWindow.title, f.market.title);
  assert.equal(state.currentWindow.buzzer.status, 'WAITING_FOR_FINAL_60_SECONDS');
  assert.equal('btcSpot' in state, false, 'BTC spot is not part of this CLOB-only strategy state');
  assert.equal(state.currentWindow.upcomingMarket, null);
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

test('closing trades update only their current market and never select the next market', async () => {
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
  assert.equal(targetSchedule, undefined);
  assert.equal(f.bot.lastTradePrices.UP.price, 0.99);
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
  assert.match(f.record.decision.reason, /holding 1 rung position/i);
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

test('unknown BTC ledger is left untouched instead of being silently reset', async () => {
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
  await assert.rejects(restoreOrResetLedger(bot, old, Bot.STRATEGY.id), /current ledger was left untouched/i);
  assert.equal(archived, null);
  assert.equal(saved, null);
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.accounts['5m'].history.length, 0);
});

test('an unexpected reset marker leaves the current BTC ledger untouched', async () => {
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
  await assert.rejects(restoreOrResetLedger(bot, old, Bot.STRATEGY.id), /current ledger was left untouched/i);
  assert.equal(archived, null);
  assert.equal(saved, null);
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.orders.length, 0);
});

test('an explicit buzzer reset archives the current ledger and starts fresh once', async () => {
  let archived = null;
  let saved = null;
  const ledgerStore = {
    async archive(ledger) {
      archived = structuredClone(ledger);
      return '/data/paper-ledger.archive-before-buzzer-reset.json';
    },
    async save(ledger) { saved = structuredClone(ledger); },
  };
  const oldLedger = {
    strategyId: Bot.STRATEGY.id,
    historyResetRequestId: Bot.PREVIOUS_ACTIVE_RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4203.09,
        positions: [],
        history: Array.from({ length: 102 }, (_, index) => ({ id: `closed-${index + 1}` })),
        equityCurve: [{ at: START, equity: 4203.09 }],
      },
    },
    orders: [{ id: 'old-order' }],
  };

  const bot = new Bot({ now: () => START + 1000, ledgerStore });
  assert.equal(await restoreOrResetLedger(bot, oldLedger, Bot.STRATEGY.id), 'reset');
  assert.equal(archived.accounts['5m'].history.length, 102);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
  assert.deepEqual(saved.accounts['5m'].equityCurve, []);
  assert.deepEqual(saved.orders, []);
  assert.equal(saved.ledgerReset.archivedClosed, 102);
  assert.equal(saved.ledgerReset.archivedOpen, 0);
  assert.equal(saved.ledgerReset.archivedOrders, 1);
  assert.equal(saved.ledgerReset.archiveFile, 'paper-ledger.archive-before-buzzer-reset.json');
  assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);

  const restarted = new Bot({ now: () => START + 2000, ledgerStore });
  assert.equal(await restoreOrResetLedger(restarted, saved, Bot.STRATEGY.id), 'restored');
  assert.equal(archived.accounts['5m'].history.length, 102, 'restart does not reset or archive twice');
  assert.equal(restarted.accounts['5m'].history.length, 0);
  assert.equal(restarted.accounts['5m'].cash, 5000);
});
