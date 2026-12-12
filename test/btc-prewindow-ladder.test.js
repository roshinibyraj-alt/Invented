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

test('future market prices are captured before start and place its own ladder at start', async () => {
  const f = fixture();
  const upcoming = marketAt(f.market.start + WINDOW_MS);
  await f.bot.refresh('5m', f.now);
  assert.ok(f.subscribedTokens.includes(upcoming.tokens.UP));
  assert.ok(f.subscribedTokens.includes(upcoming.tokens.DOWN));

  const signalAt = upcoming.start - 2500;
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
  assert.equal(f.bot.orders.length, 0, 'the ladder waits until the target window starts');

  f.setTime(upcoming.start);
  await f.bot.refresh('5m', upcoming.start);
  const orders = f.bot.orders.filter(order => order.windowStart === upcoming.start);
  assert.equal(upcomingSchedule.incomingSignal.side, 'UP');
  assert.equal(upcomingSchedule.incomingSignal.targetMarketStart, upcoming.start);
  assert.equal(orders.length, 4);
  assert.ok(orders.every(order => order.marketId === upcoming.id && order.side === 'UP'));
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

test('current market closing trades cannot become the upcoming market signal', async () => {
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
  const orders = f.bot.orders.filter(order => order.windowStart === upcoming.start);
  assert.ok(orders.every(order => order.side === 'DOWN'));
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

test('a selected side gets four fixed maker orders with zero fees', () => {
  const f = fixture();
  f.bot.windowSignals[String(f.market.start)] = {
    side: 'UP', source: 'THRESHOLD_CROSS', previousSide: null, crossingPrice: 0.57,
  };
  f.bot.consider('5m', f.now);
  const orders = f.bot.orders.filter(order => order.windowStart === f.market.start);
  assert.equal(orders.length, 4);
  assert.deepEqual(orders.map(order => [order.limitPrice, order.requestedShares]), [
    [0.25, 100], [0.30, 100], [0.40, 100], [0.49, 300],
  ]);
  assert.ok(orders.every(order => order.side === 'UP' && order.status === 'RESTING'));
  assert.equal(f.bot.reservedCash(), 242);
  assert.equal(f.bot.availableCash(), 4758);
  assert.equal(f.bot.accounts['5m'].cash, 5000);
});

test('seller trades fill the highest eligible rung first and preserve each fixed price', () => {
  const f = fixture();
  f.bot.windowSignals[String(f.market.start)] = { side: 'UP', source: 'THRESHOLD_CROSS' };
  f.bot.consider('5m', f.now);
  const topOrder = f.bot.orders.find(item => item.rungId === 'rung-049');
  const order = f.bot.orders.find(item => item.rungId === 'rung-040');

  f.emit('UP', 0.40, 4, 'SELL', f.now + 100, 'queue-only');
  assert.equal(topOrder.filledShares, 4);
  assert.equal(order.filledShares, 0);
  assert.equal(order.queueAheadRemaining, 4);

  f.emit('UP', 0.40, 296, 'SELL', f.now + 200, 'finish-top-rung');
  assert.equal(topOrder.status, 'FILLED');
  assert.equal(topOrder.filledShares, 300);
  assert.equal(order.filledShares, 0);

  f.emit('UP', 0.40, 30, 'SELL', f.now + 300, 'partial-fill');
  assert.equal(order.status, 'PARTIAL');
  assert.equal(order.filledShares, 26);
  const topPosition = f.bot.accounts['5m'].positions.find(position => position.rungId === 'rung-049');
  const position = f.bot.accounts['5m'].positions.find(item => item.rungId === 'rung-040');
  assert.equal(topPosition.fills[0].price, 0.49);
  assert.equal(topPosition.fees, 0);
  assert.equal(topPosition.cost, 147);
  assert.equal(position.fills[0].price, 0.40);
  assert.equal(position.fees, 0);
  assert.equal(position.cost, 10.4);

  f.emit('UP', 0.39, 74, 'SELL', f.now + 400, 'finish-fill');
  assert.equal(order.status, 'FILLED');
  assert.equal(order.filledShares, 100);
  assert.equal(position.cost, 40);
  assert.equal(f.bot.accounts['5m'].cash, 4813);
  assert.equal(position.fees, 0);
  assert.equal(position.fills.reduce((sum, fill) => sum + fill.shares, 0), 100);
});

test('maker buy ignores buyer-initiated prints and orders expire at their own window end', () => {
  const f = fixture();
  f.bot.windowSignals[String(f.market.start)] = { side: 'UP', source: 'THRESHOLD_CROSS' };
  f.bot.consider('5m', f.now);
  const order = f.bot.orders.find(item => item.rungId === 'rung-040');
  f.emit('UP', 0.39, 100, 'BUY', f.now + 100, 'taker-buy-does-not-fill-bid');
  assert.equal(order.filledShares, 0);
  f.bot.expireOrders(f.market.end);
  assert.equal(order.status, 'EXPIRED');
  assert.equal(order.reservedCash, 0);
});

test('post-only rung is rejected if it would cross the ask; other fixed rungs remain', () => {
  const f = fixture();
  f.record.quotes.UP = f.quoteFor('UP', { bestAsk: 0.39 });
  f.bot.windowSignals[String(f.market.start)] = { side: 'UP', source: 'THRESHOLD_CROSS' };
  f.bot.consider('5m', f.now);
  const orderByRung = Object.fromEntries(f.bot.orders.map(order => [order.rungId, order]));
  assert.equal(orderByRung['rung-049'].status, 'POST_ONLY_REJECTED');
  assert.equal(orderByRung['rung-040'].status, 'POST_ONLY_REJECTED');
  assert.equal(orderByRung['rung-030'].status, 'RESTING');
  assert.equal(orderByRung['rung-025'].status, 'RESTING');
  assert.equal(f.bot.reservedCash(), 55);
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
