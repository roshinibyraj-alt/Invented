'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const {
  WINDOW_MS,
  PREWINDOW_MS,
  ENTRY_CUTOFF_MS,
  SIGNAL_PRICE,
  SIGNAL_MIN_PRICE,
  SIGNAL_MAX_PRICE,
  TAKE_PROFIT_PRICE,
  TARGET_SHARES,
  ENTRY_WINDOW_MS,
  ENTRY_POLL_MS,
  FILL_CONFIRM_MS,
  RUNGS,
  PREVIOUS_STRATEGY_ID,
  PREVIOUS_RESET_REQUEST_ID,
  PREVIOUS_SINGLE_ENTRY_STRATEGY_ID,
  PREVIOUS_SINGLE_ENTRY_RESET_REQUEST_ID,
  PREVIOUS_STOP_STRATEGY_ID,
  PREVIOUS_STOP_RESET_REQUEST_ID,
  PREVIOUS_LADDER_STRATEGY_ID,
  PREVIOUS_LADDER_RESET_REQUEST_ID,
  LEGACY_RUNGS,
  STRATEGY,
  selectPreWindowSide,
} = require('./btc-prewindow-ladder-strategy');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'btc5m-buzzer-underdog-ladder-20261213-v9';
const PREVIOUS_ACTIVE_RESET_REQUEST_ID = 'btc5m-buzzer-underdog-ladder-20261213-v8';
const SIDES = ['UP', 'DOWN'];
const ACTIVE_ORDER_STATUSES = new Set(['RESTING', 'PARTIAL']);
const PRICE_EPSILON = 1e-8;
const MAX_TRADE_AGE_MS = 3000;

function emptyAccount() {
  return {
    initialCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    positions: [],
    history: [],
    equityCurve: [],
  };
}

function normalizeTimestamp(value, fallback) {
  let timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return fallback;
  if (timestamp < 1e12) timestamp *= 1000;
  return timestamp;
}

function activeOrder(order) {
  return order?.execution === 'POST_ONLY_MAKER' && ACTIVE_ORDER_STATUSES.has(order?.status);
}

function normalizedLevels(levels, descending = false) {
  return (Array.isArray(levels) ? levels : [])
    .map(level => ({ price: Number(level.price), size: Number(level.size) }))
    .filter(level => Number.isFinite(level.price) && level.price > 0 && level.price < 1
      && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => descending ? b.price - a.price : a.price - b.price);
}

function unitFee(price, rate, exponent) {
  return Number(rate) * Math.pow(Number(price) * (1 - Number(price)), Number(exponent));
}

class BtcPrewindowLadderBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.records = {
      '5m': {
        timeframe: '5m',
        market: null,
        quotes: {},
        nextLookup: 0,
        status: 'Discovering the current BTC 5-minute market',
        pending: null,
      },
    };
    this.orders = [];
    this.windowSchedules = {};
    this.windowSignals = {};
    this.previousPreWindowSide = null;
    this.orderSequence = 0;
    this.tradeSequence = 0;
    this.seenTradeIds = new Set();
    this.marketStream = null;
    this.marketStreamMarketId = null;
    this.marketStreamGeneration = 0;
    this.marketByToken = new Map();
    this.upcomingMarket = null;
    this.upcomingLookupAt = 0;
    this.marketStreamStatus = { status: 'WAITING', reconnectCount: 0 };
    this.marketStreamConnectedAt = null;
    this.lastTradePrices = { UP: null, DOWN: null };
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    this.strategyMigration = null;
  }

  start() {
    super.start();
    this.entryTimer = setInterval(() => this.evaluateBuzzerEntry(), ENTRY_POLL_MS);
    this.entryTimer.unref?.();
  }

  stop() {
    clearInterval(this.entryTimer);
    this.closeMarketStream();
    super.stop();
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        marketSlug: market.slug || null,
        marketTitle: market.title || null,
        incomingSignal: this.windowSignals[key] || null,
        ordersPlaced: false,
        ordersStatus: 'WAITING_FOR_WINDOW',
        priceLeadIn: {
          startAt: Number(market.start) - WINDOW_MS,
          endAt: Number(market.start),
          tradeCount: 0,
          latestTradePrice: { UP: null, DOWN: null },
          maximumTradePrice: { UP: null, DOWN: null },
          latestQuote: { UP: null, DOWN: null },
          latestBook: { UP: null, DOWN: null },
        },
        entryStatus: 'WAITING_FOR_CUTOFF',
        entry: null,
        preWindow: {
          startAt: Number(market.start) - PREWINDOW_MS,
          endAt: Number(market.start),
          trades: [],
          tradeCount: 0,
          crossingCount: 0,
          latestCross: null,
          latestTradePrice: { UP: null, DOWN: null },
          maximumTradePrice: { UP: null, DOWN: null },
          interrupted: false,
          finalized: false,
          status: 'WAITING_FOR_PRESTART_10_SECONDS',
          signalForThisWindow: null,
        },
        buzzer: {
          status: 'WAITING_FOR_FINAL_60_SECONDS',
          activatedAt: null,
          trigger: null,
          reason: null,
        },
      };
    }
    const schedule = this.windowSchedules[key];
    schedule.buzzer ||= {
      status: 'WAITING_FOR_FINAL_60_SECONDS',
      activatedAt: null,
      trigger: null,
      reason: null,
    };
    schedule.buzzer.trigger ??= null;
    if (!schedule.priceLeadIn) {
      schedule.priceLeadIn = {
        startAt: Number(market.start) - WINDOW_MS,
        endAt: Number(market.start),
        tradeCount: 0,
        latestTradePrice: { UP: null, DOWN: null },
        maximumTradePrice: { UP: null, DOWN: null },
        latestQuote: { UP: null, DOWN: null },
      };
    }
    schedule.priceLeadIn.latestTradePrice ||= { UP: null, DOWN: null };
    schedule.priceLeadIn.maximumTradePrice ||= { UP: null, DOWN: null };
    schedule.priceLeadIn.latestQuote ||= { UP: null, DOWN: null };
    schedule.priceLeadIn.latestBook ||= { UP: null, DOWN: null };
    schedule.entryStatus ||= 'WAITING_FOR_CUTOFF';
    return schedule;
  }

  pruneState() {
    const starts = Object.keys(this.windowSchedules).map(Number).sort((a, b) => a - b);
    for (const stale of starts.slice(0, Math.max(0, starts.length - 12))) {
      delete this.windowSchedules[String(stale)];
    }
    const signalStarts = Object.keys(this.windowSignals).map(Number).sort((a, b) => a - b);
    for (const stale of signalStarts.slice(0, Math.max(0, signalStarts.length - 20))) {
      delete this.windowSignals[String(stale)];
    }
    while (this.orders.length > 1000) this.orders.pop();
    while (this.seenTradeIds.size > 5000) {
      this.seenTradeIds.delete(this.seenTradeIds.values().next().value);
    }
  }

  fresh(quote, market, side, now = this.now(), maxAge = 3000) {
    return !!quote
      && quote.tokenId === market?.tokens?.[side]
      && Number.isFinite(Number(quote.updatedAt))
      && Number.isFinite(Number(quote.exchangeAt))
      && Number(quote.updatedAt) <= now
      && now - Number(quote.updatedAt) <= maxAge
      && Number(quote.exchangeAt) <= now
      && now - Number(quote.exchangeAt) <= maxAge;
  }

  decide(record, action, reason, extra = {}) {
    record.status = reason;
    record.decision = { at: this.now(), action, reason, ...extra };
  }

  async refresh(timeframe, now) {
    if (timeframe !== '5m') return;
    const record = this.records['5m'];
    const targetStart = Math.floor(Number(now) / WINDOW_MS) * WINDOW_MS;
    if (record.targetStart !== targetStart) {
      const previousMarket = record.market;
      if (previousMarket) this.expireOrders(now);
      this.closeMarketStream();
      this.marketStreamConnectedAt = null;
      this.lastTradePrices = { UP: null, DOWN: null };
      this.upcomingMarket = null;
      this.upcomingLookupAt = 0;
    }

    await super.refresh(timeframe, now);
    const market = record.market;
    if (market) {
      const schedule = this.scheduleFor(market);
      this.ensureMarketStream([market]);
      this.evaluateBuzzerEntry(this.now());
    }
    this.pruneState();
  }

  async updateUpcomingMarket(currentMarket, now) {
    const targetStart = Number(currentMarket.start) + WINDOW_MS;
    if (this.upcomingMarket && Number(this.upcomingMarket.start) !== targetStart) {
      this.upcomingMarket = null;
      this.upcomingLookupAt = 0;
    }
    if (!this.upcomingMarket && Number(now) >= this.upcomingLookupAt) {
      this.upcomingLookupAt = Number(now) + 15000;
      try {
        const market = await this.data.getBtcMarket(targetStart, WINDOW_MS);
        if (market && Number(market.start) === targetStart
          && Number(market.end) === targetStart + WINDOW_MS
          && market.tokens?.UP && market.tokens?.DOWN) {
          this.upcomingMarket = market;
          this.scheduleFor(market);
          this.dirty = true;
        }
      } catch (error) {
        this.records['5m'].upcomingMarketError = String(error?.message || error).slice(0, 180);
      }
    }
    return this.upcomingMarket;
  }

  ensureMarketStream(markets) {
    const uniqueMarkets = [...new Map((markets || [])
      .filter(market => market?.tokens?.UP && market?.tokens?.DOWN)
      .map(market => [String(market.start), market])).values()];
    const marketByToken = new Map();
    for (const market of uniqueMarkets) {
      for (const side of SIDES) marketByToken.set(String(market.tokens[side]), market);
    }
    const marketId = [...marketByToken.keys()].sort().join('|');
    if (this.marketStream && this.marketStreamMarketId === marketId) {
      this.marketByToken = marketByToken;
      return;
    }
    this.closeMarketStream();
    if (typeof this.data.connectMarketStream !== 'function') {
      this.marketStreamStatus = {
        status: 'UNAVAILABLE',
        reconnectCount: 0,
        error: 'Polymarket CLOB market WebSocket is unavailable.',
      };
      return;
    }
    this.marketStreamMarketId = marketId;
    this.marketByToken = marketByToken;
    const generation = ++this.marketStreamGeneration;
    this.marketStreamStatus = { status: 'CONNECTING', reconnectCount: 0 };
    try {
      this.marketStream = this.data.connectMarketStream(
        [...marketByToken.keys()],
        {
          onMessage: message => {
            if (generation === this.marketStreamGeneration) this.handleMarketMessage(message);
          },
          onStatus: status => {
            if (generation === this.marketStreamGeneration) this.handleMarketStreamStatus(status);
          },
        },
      );
    } catch (error) {
      this.marketStream = null;
      this.marketStreamStatus = {
        status: 'ERROR',
        reconnectCount: 0,
        error: String(error?.message || error).slice(0, 180),
      };
    }
  }

  closeMarketStream() {
    const stream = this.marketStream;
    this.marketStream = null;
    this.marketStreamMarketId = null;
    this.marketStreamGeneration += 1;
    this.marketStreamConnectedAt = null;
    this.marketByToken = new Map();
    if (stream) {
      try { stream.close(); } catch {}
    }
  }

  handleMarketStreamStatus(status = {}) {
    const now = this.now();
    const nextStatus = String(status.status || 'UNKNOWN').toUpperCase();
    const previousStatus = this.marketStreamStatus.status;
    for (const schedule of Object.values(this.windowSchedules)) {
      const monitor = schedule.preWindow;
      const inMonitor = now >= monitor.startAt && now < monitor.endAt;
      if (inMonitor && nextStatus !== 'CONNECTED') monitor.interrupted = true;
    }
    this.marketStreamStatus = {
      ...status,
      status: nextStatus,
      lastStatusAt: now,
    };
    if (nextStatus === 'CONNECTED') {
      if (previousStatus !== 'CONNECTED' || this.marketStreamConnectedAt == null) {
        this.marketStreamConnectedAt = now;
      }
      this.dirty = true;
    } else {
      this.marketStreamConnectedAt = null;
      this.dirty = true;
    }
  }

  handleMarketMessage(message) {
    if (Array.isArray(message)) {
      for (const item of message) this.handleMarketMessage(item);
      return;
    }
    if (!message || typeof message !== 'object') return;
    const type = String(message.event_type || message.eventType || message.type || '').toLowerCase();
    const payload = message.payload || message;
    if (type === 'book') {
      this.recordLeadInBook(payload);
      return;
    }
    if (type === 'best_bid_ask') {
      const bid = payload.best_bid ?? payload.bestBid;
      const ask = payload.best_ask ?? payload.bestAsk;
      this.recordLeadInQuote(payload, bid, ask);
      return;
    }
    if (type === 'price_change' || type === 'price_changes') {
      const changes = payload.price_changes || payload.priceChanges || [payload];
      for (const change of changes) {
        this.applyLeadInPriceChange(payload, change);
        if (change.best_bid != null || change.bestBid != null
          || change.best_ask != null || change.bestAsk != null) {
          this.recordLeadInQuote(
            { ...payload, ...change },
            change.best_bid ?? change.bestBid,
            change.best_ask ?? change.bestAsk,
          );
        }
      }
      return;
    }
    if (type !== 'last_trade_price') return;
    const token = String(payload.asset_id || payload.assetId || '');
    const market = this.marketByToken.get(token);
    if (!market) return;
    const side = SIDES.find(item => String(market.tokens[item]) === token);
    const price = Number(payload.price);
    const shares = Number(payload.size);
    const action = String(payload.side || '').toUpperCase();
    const at = normalizeTimestamp(payload.timestamp, this.now());
    if (!side || !(price > 0 && price < 1) || !(shares > 0)
      || !['BUY', 'SELL'].includes(action)
      || at < Number(market.start) - WINDOW_MS || at >= Number(market.end)
      || at > this.now() + 1000) return;

    const key = [
      payload.transaction_hash || payload.transactionHash || '',
      token,
      at,
      price,
      shares,
      action,
    ].join(':');
    if (this.seenTradeIds.has(key)) return;
    this.seenTradeIds.add(key);
    const trade = {
      id: key,
      side,
      tokenId: token,
      price,
      shares,
      action,
      at,
      sequence: ++this.tradeSequence,
    };
    const currentMarket = this.records['5m']?.market;
    if (currentMarket && Number(currentMarket.start) === Number(market.start)
      && at >= Number(market.start)) {
      this.lastTradePrices[side] = { price, at, action };
    }
    this.recordTradeForPreWindow(market, trade);
    if (currentMarket && Number(currentMarket.start) === Number(market.start)) {
      this.evaluateBuzzerEntry(this.now());
    }
    this.dirty = true;
  }

  recordLeadInBook(payload) {
    const token = String(payload?.asset_id || payload?.assetId || '');
    const market = this.marketByToken.get(token);
    if (!market) return;
    const side = SIDES.find(item => String(market.tokens[item]) === token);
    if (!side) return;
    const at = normalizeTimestamp(payload.timestamp, this.now());
    const bids = normalizedLevels(payload.bids, true);
    const asks = normalizedLevels(payload.asks);
    const currentMarket = this.records['5m']?.market;
    if (currentMarket && Number(currentMarket.start) === Number(market.start)
      && at >= Number(market.start)) {
      this.recordCurrentBook(market, side, bids, asks, at);
      return;
    }
    if (at < Number(market.start) - WINDOW_MS || at >= Number(market.start)
      || at > this.now() + 1000) return;
    const priceLeadIn = this.scheduleFor(market).priceLeadIn;
    const previous = priceLeadIn.latestBook[side];
    if (previous && Number(previous.at) > at) return;
    priceLeadIn.latestBook[side] = { bids, asks, at };
    const bestBid = bids[0]?.price ?? null;
    const bestAsk = asks[0]?.price ?? null;
    this.recordLeadInQuote(payload, bestBid, bestAsk, at, market, side);
  }

  recordCurrentBook(market, side, bids, asks, at) {
    const record = this.records['5m'];
    if (Number(record?.market?.start) !== Number(market.start)
      || at < Number(market.start) || at > this.now() + 1000) return;
    const previous = record.quotes[side];
    if (previous && Number(previous.exchangeAt) > at) return;
    record.quotes[side] = {
      tokenId: String(market.tokens[side]),
      bids,
      asks,
      bestBid: bids[0]?.price ?? null,
      bestAsk: asks[0]?.price ?? null,
      updatedAt: this.now(),
      exchangeAt: at,
    };
    this.dirty = true;
    this.consider('5m', this.now());
    this.evaluateBuzzerEntry(this.now());
  }

  applyLeadInPriceChange(payload, change) {
    const token = String(change?.asset_id || change?.assetId || '');
    const market = this.marketByToken.get(token);
    if (!market) return;
    const side = SIDES.find(item => String(market.tokens[item]) === token);
    if (!side) return;
    const at = normalizeTimestamp(payload.timestamp ?? change.timestamp, this.now());
    const currentMarket = this.records['5m']?.market;
    const isCurrent = Number(currentMarket?.start) === Number(market.start)
      && at >= Number(market.start);
    const schedule = isCurrent ? null : this.scheduleFor(market);
    const priorBook = isCurrent
      ? this.records['5m'].quotes[side]
      : schedule.priceLeadIn.latestBook[side];
    if (!priorBook || !Array.isArray(priorBook.bids) || !Array.isArray(priorBook.asks)) return;
    const changeSide = String(change.side || '').toUpperCase();
    const isBid = changeSide === 'BUY';
    if (!isBid && changeSide !== 'SELL') return;
    const price = Number(change.price);
    const size = Number(change.size);
    if (!Number.isFinite(price) || price <= 0 || price >= 1
      || !Number.isFinite(size) || size < 0) return;
    const nextBook = {
      bids: priorBook.bids.map(level => ({ ...level })),
      asks: priorBook.asks.map(level => ({ ...level })),
      at,
    };
    const levels = isBid ? nextBook.bids : nextBook.asks;
    const index = levels.findIndex(level => Math.abs(Number(level.price) - price) <= PRICE_EPSILON);
    if (size === 0) {
      if (index >= 0) levels.splice(index, 1);
    } else if (index >= 0) levels[index].size = size;
    else levels.push({ price, size });
    nextBook.bids = normalizedLevels(nextBook.bids, true);
    nextBook.asks = normalizedLevels(nextBook.asks);
    const bookPayload = {
      asset_id: token,
      timestamp: at,
      bids: nextBook.bids,
      asks: nextBook.asks,
    };
    if (isCurrent) this.recordCurrentBook(market, side, nextBook.bids, nextBook.asks, at);
    else this.recordLeadInBook(bookPayload);
  }

  recordLeadInQuote(payload, rawBid, rawAsk, timestamp = null, knownMarket = null, knownSide = null) {
    const token = String(payload?.asset_id || payload?.assetId || '');
    const market = knownMarket || this.marketByToken.get(token);
    if (!market) return;
    const side = knownSide || SIDES.find(item => String(market.tokens[item]) === token);
    if (!side) return;
    const at = timestamp ?? normalizeTimestamp(payload.timestamp, this.now());
    if (at < Number(market.start) - WINDOW_MS || at >= Number(market.start)
      || at > this.now() + 1000) return;
    const bidValue = Number(rawBid);
    const askValue = Number(rawAsk);
    const bestBid = Number.isFinite(bidValue) && bidValue > 0 && bidValue < 1 ? bidValue : null;
    const bestAsk = Number.isFinite(askValue) && askValue > 0 && askValue < 1 ? askValue : null;
    if (bestBid == null && bestAsk == null) return;

    const priceLeadIn = this.scheduleFor(market).priceLeadIn;
    const previous = priceLeadIn.latestQuote[side];
    if (previous && Number(previous.at) > at) return;
    priceLeadIn.latestQuote[side] = {
      bestBid,
      bestAsk,
      midpoint: bestBid != null && bestAsk != null ? (bestBid + bestAsk) / 2 : null,
      at,
    };
    this.dirty = true;
  }

  recordTradeForPreWindow(market, trade) {
    const schedule = this.scheduleFor(market);
    const priceLeadIn = schedule.priceLeadIn;
    const preWindow = schedule.preWindow;
    if (trade.at >= priceLeadIn.startAt && trade.at < priceLeadIn.endAt) {
      const previousLeadInTrade = priceLeadIn.latestTradePrice[trade.side];
      if (!previousLeadInTrade || Number(trade.at) > Number(previousLeadInTrade.at)
        || (Number(trade.at) === Number(previousLeadInTrade.at)
          && Number(trade.sequence) > Number(previousLeadInTrade.sequence || 0))) {
        priceLeadIn.latestTradePrice[trade.side] = {
          price: trade.price,
          at: trade.at,
          sequence: trade.sequence,
        };
      }
      const previousLeadInMaximum = priceLeadIn.maximumTradePrice[trade.side];
      if (!previousLeadInMaximum || Number(trade.price) > Number(previousLeadInMaximum.price)) {
        priceLeadIn.maximumTradePrice[trade.side] = { price: trade.price, at: trade.at };
      }
      priceLeadIn.tradeCount = Number(priceLeadIn.tradeCount || 0) + 1;
    }

    if (trade.at < preWindow.startAt || trade.at >= preWindow.endAt
      || preWindow.finalized) return;
    preWindow.trades.push({
      side: trade.side,
      price: trade.price,
      at: trade.at,
      sequence: trade.sequence,
    });
    const previousLatest = preWindow.latestTradePrice[trade.side];
    if (!previousLatest || Number(trade.at) > Number(previousLatest.at)
      || (Number(trade.at) === Number(previousLatest.at)
        && Number(trade.sequence) > Number(previousLatest.sequence || 0))) {
      preWindow.latestTradePrice[trade.side] = {
        price: trade.price,
        at: trade.at,
        sequence: trade.sequence,
      };
    }
    const previousMaximum = preWindow.maximumTradePrice[trade.side];
    if (!previousMaximum || Number(trade.price) > Number(previousMaximum.price)) {
      preWindow.maximumTradePrice[trade.side] = { price: trade.price, at: trade.at };
    }
    preWindow.tradeCount = Number(preWindow.tradeCount || 0) + 1;
    if (Number(trade.price) > SIGNAL_PRICE) {
      preWindow.crossingCount = Number(preWindow.crossingCount || 0) + 1;
      const latestCross = preWindow.latestCross;
      if (!latestCross || Number(trade.at) > Number(latestCross.at)
        || (Number(trade.at) === Number(latestCross.at)
          && Number(trade.sequence) > Number(latestCross.sequence))) {
        preWindow.latestCross = {
          side: trade.side,
          price: trade.price,
          at: trade.at,
          sequence: trade.sequence,
          crossingCount: preWindow.crossingCount,
        };
      } else {
        preWindow.latestCross.crossingCount = preWindow.crossingCount;
      }
    }
    if (preWindow.trades.length > 500) preWindow.trades.shift();
    preWindow.status = 'MONITORING_PRESTART_10_SECONDS';
  }

  finalizePreWindow(market, signalCutoff = Number(market.start)) {
    const schedule = this.scheduleFor(market);
    const preWindow = schedule.preWindow;
    if (preWindow.finalized) return preWindow.signalForThisWindow;
    const cutoff = Math.min(Number(signalCutoff), Number(preWindow.endAt));
    const intervalObserved = this.now() >= cutoff;
    const fullyCovered = intervalObserved
      && cutoff > Number(preWindow.startAt)
      && this.marketStreamConnectedAt != null
      && Number(this.marketStreamConnectedAt) <= Number(preWindow.startAt)
      && this.marketStreamStatus.status === 'CONNECTED'
      && !preWindow.interrupted;
    const signalTrades = preWindow.trades.filter(trade => Number(trade.at) <= cutoff);
    const signal = fullyCovered
      ? selectPreWindowSide(signalTrades, this.previousPreWindowSide)
      : {
        side: null,
        source: 'INCOMPLETE_PREWINDOW_DATA',
        threshold: SIGNAL_PRICE,
        crossingAt: null,
        crossingPrice: null,
        crossingCount: 0,
        previousSide: this.previousPreWindowSide,
        reason: 'The target market’s CLOB trade stream did not cover its full 10-second pre-start interval.',
      };
    signal.threshold = SIGNAL_PRICE;
    signal.monitorStartAt = preWindow.startAt;
    signal.monitorEndAt = cutoff;
    signal.entryCutoffAt = Number(market.start) - ENTRY_CUTOFF_MS;
    signal.tradeCount = signalTrades.length;
    signal.coverage = fullyCovered
      ? cutoff < Number(preWindow.endAt) ? 'COMPLETE_TO_ENTRY_CUTOFF' : 'COMPLETE'
      : 'INCOMPLETE';
    signal.targetMarketStart = Number(market.start);
    preWindow.finalized = true;
    preWindow.status = fullyCovered ? 'FINALIZED' : 'INCOMPLETE';
    preWindow.signalForThisWindow = signal;
    schedule.incomingSignal = signal;
    this.windowSignals[String(market.start)] = signal;
    if (fullyCovered && signal.side) this.previousPreWindowSide = signal.side;
    this.dirty = true;
    const summary = signal.side
      ? `${signal.side} selected for this same market from its pre-start interval (${signal.source}).`
      : 'No signal selected; the target market’s pre-start feed was incomplete or no prior valid signal exists.';
    this.log(`Pre-window completed: ${summary}`);
    return signal;
  }

  evaluateBuzzerEntry(now = this.now()) {
    const market = this.records['5m']?.market;
    if (!market || now < Number(market.start) || now >= Number(market.end)) return;
    const schedule = this.scheduleFor(market);
    const buzzer = schedule.buzzer;
    if (buzzer.activatedAt != null) {
      this.processBuzzerOrders(market, schedule, now);
      return;
    }
    if (this.accounts['5m'].positions.some(position =>
      Number(position.windowStart) === Number(market.start))) {
      buzzer.status = 'PRIOR_POSITION_CARRIED';
      buzzer.reason = 'This market already has a paper position from before the strategy change; no duplicate entry will be added.';
      return;
    }
    const remainingMs = Number(market.end) - now;
    const triggerWindowStart = Number(market.end) - ENTRY_WINDOW_MS;
    if (remainingMs > ENTRY_WINDOW_MS) {
      buzzer.status = 'WAITING_FOR_FINAL_60_SECONDS';
      buzzer.reason = 'Waiting for the final 60 seconds; only UP/DOWN CLOB prices can activate the ladder.';
      return;
    }
    if (!buzzer.trigger) {
      const validTriggers = SIDES.map(side => {
        const trade = this.lastTradePrices[side];
        return trade && {
          side,
          price: Number(trade.price),
          at: Number(trade.at),
          source: 'CLOB_LAST_TRADE',
        };
      }).filter(trigger => trigger
        && Number.isFinite(trigger.at)
        && trigger.at >= triggerWindowStart
        && trigger.at < Number(market.end)
        && trigger.price >= SIGNAL_MIN_PRICE
        && trigger.price <= SIGNAL_MAX_PRICE
        && trigger.at <= now + 1000)
        .sort((a, b) => a.at - b.at);
      if (validTriggers.length) {
        buzzer.trigger = validTriggers[0];
        this.dirty = true;
      }
    }
    if (!buzzer.trigger) {
      buzzer.status = 'WAITING_FOR_CLOB_PRICE_BAND';
      buzzer.reason = `No UP or DOWN CLOB last-trade price has entered the inclusive $${SIGNAL_MIN_PRICE.toFixed(2)}–$${SIGNAL_MAX_PRICE.toFixed(2)} band during the final 60 seconds.`;
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      buzzer.status = 'MARKET_NOT_ACCEPTING_ORDERS';
      buzzer.reason = 'The Polymarket market is not accepting orders.';
      return;
    }
    this.activateBuzzerLadder(market, schedule, now, buzzer.trigger);
    this.processBuzzerOrders(market, schedule, now, true);
  }

  activateBuzzerLadder(market, schedule, now, trigger) {
    const account = this.accounts['5m'];
    const requiredReserve = RUNGS.reduce((sum, rung) => sum + rung.price * rung.shares * SIDES.length, 0);
    if (requiredReserve > this.availableCash() + 1e-8) {
      schedule.buzzer.status = 'INSUFFICIENT_CASH';
      schedule.buzzer.reason = `The six ladder orders need $${requiredReserve.toFixed(2)} of reserved buying power.`;
      return;
    }
    const feeRate = market.feesEnabled === false ? 0 : Number(market.feeSchedule?.rate);
    const feeExponent = market.feesEnabled === false ? 1 : Number(market.feeSchedule?.exponent);
    if (!Number.isFinite(feeRate) || feeRate < 0
      || !Number.isFinite(feeExponent) || feeExponent <= 0) {
      schedule.buzzer.status = 'FEE_SCHEDULE_UNAVAILABLE';
      schedule.buzzer.reason = 'Polymarket fee parameters are unavailable; the bot will not guess taker fees for an immediately marketable fill.';
      return;
    }
    const condition = {
      source: trigger.source,
      triggerSide: trigger.side,
      triggerPrice: trigger.price,
      triggerAt: trigger.at,
      triggerBandMin: SIGNAL_MIN_PRICE,
      triggerBandMax: SIGNAL_MAX_PRICE,
      evaluatedAt: now,
    };
    for (const side of SIDES) {
      for (const rung of RUNGS) {
        const id = `buzzer-limit-${market.start}-${side}-${rung.id}-${++this.orderSequence}`;
        this.orders.unshift({
          id,
          strategyId: STRATEGY.id,
          type: 'LIMIT_BUY',
          execution: 'POST_ONLY_MAKER',
          marketId: String(market.id || market.slug),
          marketSlug: market.slug,
          marketTitle: market.title,
          tokenId: String(market.tokens[side]),
          side,
          rungId: rung.id,
          windowStart: Number(market.start),
          windowEnd: Number(market.end),
          requestedShares: rung.shares,
          filledShares: 0,
          remainingShares: rung.shares,
          limitPrice: rung.price,
          placedAt: now,
          status: 'RESTING',
          reservedCash: rung.price * rung.shares,
          fees: 0,
          feeRate: Number.isFinite(feeRate) ? feeRate : null,
          feeExponent: Number.isFinite(feeExponent) ? feeExponent : null,
          sourceCondition: condition,
          fills: [],
          crossedAt: null,
          reason: 'Resting until its observed token price reaches the limit, or until the 5-minute market ends.',
        });
      }
    }
    schedule.buzzer.activatedAt = now;
    schedule.buzzer.status = 'ORDERS_RESTING';
    schedule.buzzer.reason = `${trigger.side} CLOB last-trade price $${trigger.price.toFixed(2)} entered the trigger band; all six limit rungs are active.`;
    schedule.entryStatus = 'ORDERS_RESTING';
    schedule.entryReason = schedule.buzzer.reason;
    schedule.entry = {
      type: 'BOTH_SIDES_LIMIT_LADDER',
      orderCount: RUNGS.length * SIDES.length,
      activatedAt: now,
      rungShares: RUNGS.map(rung => ({ ...rung })),
      sourceCondition: condition,
    };
    account.reservedCash = this.reservedCash();
    this.dirty = true;
    this.log(`CLOB price trigger qualified on ${trigger.side} at $${trigger.price.toFixed(2)}; placed six limit rungs on UP and DOWN.`);
  }

  processBuzzerOrders(market, schedule, now = this.now(), activationPass = false) {
    const account = this.accounts['5m'];
    const active = this.orders.filter(order => activeOrder(order)
      && order.type === 'LIMIT_BUY'
      && Number(order.windowStart) === Number(market.start)
      && order.strategyId === STRATEGY.id)
      .sort((a, b) => {
        const rungRank = id => RUNGS.findIndex(rung => rung.id === id);
        return rungRank(a.rungId) - rungRank(b.rungId)
          || (a.side === 'UP' ? -1 : 1);
      });
    let changed = false;
    for (const order of active) {
      if (!activeOrder(order)) continue;
      const trade = this.lastTradePrices[order.side];
      const at = Number(trade?.at);
      const price = Number(trade?.price);
      if (!Number.isFinite(at) || now - at > MAX_TRADE_AGE_MS
        || !(price > 0 && price < 1)) {
        order.crossedAt = null;
        continue;
      }
      if (price > Number(order.limitPrice)) {
        order.crossedAt = null;
        continue;
      }
      const immediate = activationPass
        && Number(order.placedAt) === Number(schedule.buzzer.activatedAt);
      if (!immediate) {
        if (order.crossedAt == null || !Number.isFinite(Number(order.crossedAt))) {
          order.crossedAt = now;
          changed = true;
          continue;
        }
        if (now - Number(order.crossedAt) < FILL_CONFIRM_MS) continue;
        const latest = this.lastTradePrices[order.side];
        if (!latest || Number(latest.price) > Number(order.limitPrice)
          || now - Number(latest.at) > MAX_TRADE_AGE_MS) {
          order.crossedAt = null;
          continue;
        }
      }
      const fillPrice = Math.min(Number(order.limitPrice), price);
      const feeRate = order.feeRate == null ? NaN : Number(order.feeRate);
      const feeExponent = order.feeExponent == null ? NaN : Number(order.feeExponent);
      const perShareFee = immediate && Number.isFinite(feeRate) && Number.isFinite(feeExponent)
        ? unitFee(fillPrice, feeRate, feeExponent) : 0;
      const fillFee = Number((Number(order.remainingShares) * perShareFee).toFixed(5));
      const shares = Number(order.remainingShares);
      const cost = shares * fillPrice;
      const totalCost = cost + fillFee;
      const fillBudget = this.availableCash() + Number(order.reservedCash || 0);
      if (!Number.isFinite(totalCost) || totalCost > fillBudget + 1e-8) {
        order.status = 'CANCELLED_INSUFFICIENT_CASH';
        order.cancelledAt = now;
        order.cancelledShares = shares;
        order.remainingShares = 0;
        order.reservedCash = 0;
        order.reason = 'Order cancelled because available paper cash could not cover the fill and applicable taker fee.';
        changed = true;
        continue;
      }

      const fill = { price: fillPrice, shares, fee: fillFee, at: now, source: immediate ? 'MARKETABLE_AT_ACTIVATION' : 'CONFIRMED_PRICE_CROSS' };
      order.fills.push(fill);
      order.filledShares = Number(order.filledShares || 0) + shares;
      order.remainingShares = 0;
      order.reservedCash = 0;
      order.fees = Number(order.fees || 0) + fillFee;
      order.status = 'FILLED';
      order.averageFillPrice = fillPrice;
      order.filledAt = now;
      order.reason = immediate
        ? `Limit was already marketable at activation; filled ${shares} shares at the observed $${fillPrice.toFixed(2)} token price.`
        : `Price remained at/below the limit for ${FILL_CONFIRM_MS} ms; filled ${shares} shares at the observed $${fillPrice.toFixed(2)} token price.`;

      account.cash -= totalCost;
      const position = {
        id: `buzzer-position-${market.start}-${order.side}-${order.rungId}-${this.orderSequence}`,
        strategyId: STRATEGY.id,
        timeframe: '5m',
        marketId: String(market.id || market.slug),
        marketSlug: market.slug,
        title: market.title,
        tokenId: String(market.tokens[order.side]),
        side: order.side,
        rungId: order.rungId,
        orderId: order.id,
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        shares,
        initialShares: shares,
        cost,
        initialCost: cost,
        entryPrice: fillPrice,
        fees: fillFee,
        entryFees: fillFee,
        exitFees: 0,
        feeRate: Number.isFinite(feeRate) ? feeRate : 0,
        feeExponent: Number.isFinite(feeExponent) ? feeExponent : 1,
        proceeds: 0,
        sales: [],
        fills: [fill],
        takeProfitOrderId: null,
        takeProfitPrice: TAKE_PROFIT_PRICE,
        openedAt: now,
        mark: null,
        status: 'OPEN',
      };
      account.positions.unshift(position);
      this.upsertTakeProfitOrder(market, position, now);
      this.log(`${order.side} ${order.rungId} filled ${shares} shares at $${fillPrice.toFixed(2)}${fillFee ? ` plus $${fillFee.toFixed(4)} taker fee` : ' with no taker fee'}; opposite-side ladder remains active and a $${TAKE_PROFIT_PRICE.toFixed(2)} limit sell is resting.`);
      changed = true;
    }
    if (this.processBuzzerTakeProfitOrders(market, now)) changed = true;
    if (changed) {
      const activeCount = this.orders.filter(order => activeOrder(order)
        && Number(order.windowStart) === Number(market.start)
        && order.strategyId === STRATEGY.id).length;
      const activeRungCount = this.orders.filter(order => activeOrder(order)
        && order.type === 'LIMIT_BUY'
        && Number(order.windowStart) === Number(market.start)
        && order.strategyId === STRATEGY.id).length;
      const filledCount = this.orders.filter(order => order.strategyId === STRATEGY.id
        && order.type === 'LIMIT_BUY'
        && Number(order.windowStart) === Number(market.start)
        && Number(order.filledShares) > 0).length;
      schedule.buzzer.status = activeCount ? 'ORDERS_RESTING' : 'LADDER_COMPLETE';
      schedule.buzzer.activeRungs = activeRungCount;
      schedule.buzzer.activeOrders = activeCount;
      schedule.buzzer.filledRungs = filledCount;
      schedule.entryStatus = schedule.buzzer.status;
      schedule.entryReason = schedule.buzzer.reason;
      this.dirty = true;
    }
  }

  upsertTakeProfitOrder(market, position, now) {
    const active = this.orders.find(order => activeOrder(order)
      && order.type === 'LIMIT_SELL'
      && order.strategyId === STRATEGY.id
      && Number(order.windowStart) === Number(position.windowStart)
      && order.side === position.side);
    if (active) {
      active.positionIds ||= [];
      if (!active.positionIds.includes(position.id)) active.positionIds.push(position.id);
      active.requestedShares = Number(active.requestedShares || 0) + Number(position.shares);
      active.remainingShares = Number(active.remainingShares || 0) + Number(position.shares);
      active.crossedAt = null;
      position.takeProfitOrderId = active.id;
      active.reason = `Resting $${TAKE_PROFIT_PRICE.toFixed(2)} limit sell now covers ${active.remainingShares} filled shares on ${position.side}.`;
      return active;
    }

    const id = `buzzer-tp-${market.start}-${position.side}-${++this.orderSequence}`;
    const order = {
      id,
      strategyId: STRATEGY.id,
      type: 'LIMIT_SELL',
      execution: 'POST_ONLY_MAKER',
      marketId: String(market.id || market.slug),
      marketSlug: market.slug,
      marketTitle: market.title,
      tokenId: String(market.tokens[position.side]),
      side: position.side,
      rungId: 'take-profit-085',
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      requestedShares: Number(position.shares),
      filledShares: 0,
      remainingShares: Number(position.shares),
      limitPrice: TAKE_PROFIT_PRICE,
      placedAt: now,
      status: 'RESTING',
      reservedCash: 0,
      fees: 0,
      positionIds: [position.id],
      crossedAt: null,
      reason: `Resting $${TAKE_PROFIT_PRICE.toFixed(2)} limit sell for ${position.shares} filled ${position.side} shares; the opposite-side ladder remains active.`,
    };
    position.takeProfitOrderId = id;
    this.orders.unshift(order);
    this.dirty = true;
    return order;
  }

  processBuzzerTakeProfitOrders(market, now = this.now()) {
    const active = this.orders.filter(order => activeOrder(order)
      && order.type === 'LIMIT_SELL'
      && order.strategyId === STRATEGY.id
      && Number(order.windowStart) === Number(market.start));
    let changed = false;
    const account = this.accounts['5m'];
    for (const order of active) {
      const quote = this.records['5m']?.quotes?.[order.side];
      if (!this.fresh(quote, market, order.side, now, MAX_TRADE_AGE_MS)
        || quote.bestBid == null || Number(quote.bestBid) < TAKE_PROFIT_PRICE) {
        if (order.crossedAt != null) {
          order.crossedAt = null;
          changed = true;
        }
        continue;
      }
      if (order.crossedAt == null || !Number.isFinite(Number(order.crossedAt))) {
        order.crossedAt = now;
        changed = true;
        continue;
      }
      if (now - Number(order.crossedAt) < FILL_CONFIRM_MS) continue;

      const latestQuote = this.records['5m']?.quotes?.[order.side];
      if (!this.fresh(latestQuote, market, order.side, now, MAX_TRADE_AGE_MS)
        || latestQuote.bestBid == null || Number(latestQuote.bestBid) < TAKE_PROFIT_PRICE) {
        order.crossedAt = null;
        changed = true;
        continue;
      }
      const positionIds = new Set(order.positionIds || []);
      const positions = account.positions.filter(position => positionIds.has(position.id)
        && position.side === order.side
        && Number(position.windowStart) === Number(order.windowStart));
      const sharesToSell = Math.min(Number(order.remainingShares || 0),
        positions.reduce((sum, position) => sum + Number(position.shares || 0), 0));
      if (!(sharesToSell > 1e-8)) {
        order.status = 'CANCELLED_NO_OPEN_SHARES';
        order.cancelledAt = now;
        order.remainingShares = 0;
        order.reason = 'Cancelled because no open shares remain for this take-profit order.';
        changed = true;
        continue;
      }

      let remaining = sharesToSell;
      let proceeds = 0;
      const closed = [];
      for (const position of positions) {
        if (remaining <= 1e-8) break;
        const sold = Math.min(remaining, Number(position.shares || 0));
        if (!(sold > 1e-8)) continue;
        const saleProceeds = sold * TAKE_PROFIT_PRICE;
        position.shares = Number(position.shares) - sold;
        position.proceeds = Number(position.proceeds || 0) + saleProceeds;
        position.exitFees = Number(position.exitFees || 0);
        position.sales ||= [];
        position.sales.push({
          price: TAKE_PROFIT_PRICE,
          shares: sold,
          fee: 0,
          at: now,
          orderId: order.id,
          type: 'LIMIT_SELL',
        });
        proceeds += saleProceeds;
        remaining -= sold;
        if (position.shares <= 1e-8) {
          position.shares = Number(position.initialShares || sold);
          position.closedAt = now;
          position.exitPrice = (Number(position.proceeds) + position.exitFees)
            / (Number(position.initialShares) || sold);
          position.payout = Number(position.proceeds);
          position.pnl = Number(position.proceeds) - Number(position.cost)
            - Number(position.entryFees ?? position.fees ?? 0);
          position.status = 'TAKE_PROFIT';
          position.mark = null;
          closed.push(position);
        }
      }
      account.cash += proceeds;
      account.positions = account.positions.filter(position => !closed.includes(position));
      account.history.unshift(...closed);
      order.filledShares = Number(order.filledShares || 0) + sharesToSell;
      order.remainingShares = Math.max(0, Number(order.requestedShares) - order.filledShares);
      order.averageFillPrice = TAKE_PROFIT_PRICE;
      order.fees = 0;
      order.filledAt = now;
      order.status = order.remainingShares <= 1e-8 ? 'FILLED' : 'PARTIAL';
      order.reason = `Sold ${sharesToSell} shares at the $${TAKE_PROFIT_PRICE.toFixed(2)} limit after the fresh best bid stayed at/above the limit for ${FILL_CONFIRM_MS} ms; no maker fee was applied.`;
      changed = true;
      this.log(`${order.side} take-profit limit sold ${sharesToSell} shares at $${TAKE_PROFIT_PRICE.toFixed(2)} with no maker fee.`);
    }
    if (changed) this.dirty = true;
    return changed;
  }

  evaluatePreOpenEntry(now = this.now()) {
    const market = this.upcomingMarket;
    if (!market) return;
    const schedule = this.scheduleFor(market);
    const start = Number(market.start);
    const entryCutoff = start - ENTRY_CUTOFF_MS;
    if (now < entryCutoff) return;
    if (now >= start) {
      if (['WAITING_FOR_CUTOFF', 'WAITING_FOR_FRESH_BOOK'].includes(schedule.entryStatus)) {
        schedule.entryStatus = 'MISSED_ENTRY_CUTOFF';
        schedule.entryReason = 'The final-second entry window passed before a fresh ask book was available.';
        this.dirty = true;
      }
      return;
    }
    if (['FILLED', 'PARTIAL', 'NO_SIGNAL', 'NO_LIQUIDITY', 'NO_FEE_SCHEDULE',
      'INSUFFICIENT_CASH', 'MISSED_ENTRY_CUTOFF'].includes(schedule.entryStatus)) return;

    const signal = schedule.preWindow.finalized
      ? schedule.preWindow.signalForThisWindow
      : this.finalizePreWindow(market, now);
    if (!signal?.side || signal.coverage === 'INCOMPLETE') {
      schedule.entryStatus = 'NO_SIGNAL';
      schedule.entryReason = signal?.reason || 'No valid signal was available at the entry cutoff.';
      this.dirty = true;
      return;
    }

    const book = schedule.priceLeadIn.latestBook?.[signal.side];
    if (!book || !Number.isFinite(Number(book.at)) || now - Number(book.at) > 3000) {
      schedule.entryStatus = 'WAITING_FOR_FRESH_BOOK';
      schedule.entryReason = 'Waiting for a fresh visible ask book during the final second.';
      this.dirty = true;
      return;
    }
    if (!normalizedLevels(book.asks).length) {
      schedule.entryStatus = 'WAITING_FOR_FRESH_BOOK';
      schedule.entryReason = 'The selected side has no visible ask liquidity yet; waiting until the market opens.';
      this.dirty = true;
      return;
    }
    this.executeTakerEntry(market, schedule, signal, book, now);
  }

  executeTakerEntry(market, schedule, signal, book, now) {
    const account = this.accounts['5m'];
    const marketId = String(market.id || market.slug);
    const feeRate = market.feesEnabled === false ? 0 : Number(market.feeSchedule?.rate);
    const feeExponent = market.feesEnabled === false ? 1 : Number(market.feeSchedule?.exponent);
    const id = `preopen-taker-${market.start}-${++this.orderSequence}`;
    const order = {
      id,
      strategyId: STRATEGY.id,
      type: 'BUY_MARKET',
      execution: 'TAKER_SWEEP',
      marketId,
      marketSlug: market.slug,
      marketTitle: market.title,
      tokenId: String(market.tokens[signal.side]),
      side: signal.side,
      rungId: 'single-entry',
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      requestedShares: TARGET_SHARES,
      filledShares: 0,
      remainingShares: 0,
      limitPrice: null,
      placedAt: now,
      status: 'NO_LIQUIDITY',
      reservedCash: 0,
      fees: 0,
      feeRate: Number.isFinite(feeRate) ? feeRate : null,
      feeExponent: Number.isFinite(feeExponent) ? feeExponent : null,
      sourceSignal: { ...signal },
      fills: [],
      reason: null,
    };

    if (!Number.isFinite(feeRate) || feeRate < 0
      || !Number.isFinite(feeExponent) || feeExponent < 0) {
      order.status = 'NO_FEE_SCHEDULE';
      order.reason = 'The target market did not provide a valid taker fee schedule.';
      this.orders.unshift(order);
      schedule.entryStatus = 'NO_FEE_SCHEDULE';
      schedule.entryReason = order.reason;
      schedule.entry = { orderId: id, status: order.status, side: signal.side, targetShares: TARGET_SHARES };
      this.dirty = true;
      this.log(`${signal.side} entry skipped: no valid taker fee schedule.`);
      return;
    }

    let remaining = TARGET_SHARES;
    let cash = this.availableCash();
    let cost = 0;
    let fees = 0;
    const fills = [];
    for (const level of normalizedLevels(book.asks)) {
      if (remaining <= 1e-8 || cash <= 1e-8) break;
      const perShareFee = unitFee(level.price, feeRate, feeExponent);
      if (!Number.isFinite(perShareFee) || perShareFee < 0) break;
      const shares = Math.min(remaining, level.size, cash / (level.price + perShareFee));
      if (shares <= 1e-8) continue;
      const fillCost = shares * level.price;
      const fillFee = Number((shares * perShareFee).toFixed(5));
      if (fillCost + fillFee > cash + 1e-6) break;
      fills.push({ price: level.price, shares, fee: fillFee, at: now });
      remaining -= shares;
      cash -= fillCost + fillFee;
      cost += fillCost;
      fees += fillFee;
    }

    const shares = TARGET_SHARES - remaining;
    const averagePrice = shares > 0 ? cost / shares : null;
    order.filledShares = shares;
    order.remainingShares = 0;
    order.limitPrice = averagePrice;
    order.fees = fees;
    order.fills = fills;
    order.status = shares >= TARGET_SHARES - 1e-6 ? 'FILLED' : shares > 1e-8 ? 'PARTIAL' : 'NO_LIQUIDITY';
    order.reason = shares > 0
      ? `Swept visible asks for ${shares.toFixed(2)} of ${TARGET_SHARES} target shares.`
      : 'No executable ask depth was available at the entry cutoff.';
    this.orders.unshift(order);
    schedule.entryStatus = order.status;
    schedule.entryReason = order.reason;
    schedule.entry = {
      orderId: id,
      side: signal.side,
      status: order.status,
      targetShares: TARGET_SHARES,
      filledShares: shares,
      averagePrice,
      cost,
      fees,
      placedAt: now,
    };
    if (shares > 1e-8) {
      account.cash -= cost + fees;
      const position = {
        id: `preopen-position-${market.start}-${this.orderSequence}`,
        strategyId: STRATEGY.id,
        timeframe: '5m',
        marketId,
        marketSlug: market.slug,
        title: market.title,
        tokenId: String(market.tokens[signal.side]),
        side: signal.side,
        rungId: 'single-entry',
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        orderId: id,
        shares,
        initialShares: shares,
        cost,
        initialCost: cost,
        entryPrice: averagePrice,
        fees,
        entryFees: fees,
        exitFees: 0,
        feeRate,
        feeExponent,
        proceeds: 0,
        sales: [],
        fills,
        openedAt: now,
        mark: null,
        status: 'OPEN',
      };
      account.positions.unshift(position);
      this.log(`${signal.side} pre-open taker entry: ${shares.toFixed(2)} / ${TARGET_SHARES} shares at $${averagePrice.toFixed(4)} average; $${fees.toFixed(4)} fees; holding to resolution.`);
    } else {
      this.log(`${signal.side} pre-open entry skipped: no visible ask liquidity.`);
    }
    this.dirty = true;
  }

  reservedCash() {
    return this.orders.filter(activeOrder)
      .reduce((sum, order) => sum + Number(order.reservedCash || 0), 0);
  }

  availableCash() {
    return Math.max(0, Number(this.accounts['5m'].cash) - this.reservedCash());
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)) {
      if (record) this.decide(record, 'WAIT', 'Waiting for the current BTC 5-minute market.');
      return;
    }
    const schedule = this.scheduleFor(market);
    if (now >= Number(market.end)) {
      schedule.buzzer.status = 'WINDOW_ENDED';
      schedule.buzzer.reason ||= 'This 5-minute window ended; filled positions settle at official resolution.';
      this.decide(record, 'WINDOW_ENDED',
        schedule.buzzer.reason);
      return;
    }
    const positions = this.accounts['5m'].positions
      .filter(item => Number(item.windowStart) === Number(market.start));
    const activeOrders = this.orders.filter(order => activeOrder(order)
      && Number(order.windowStart) === Number(market.start)
      && order.strategyId === STRATEGY.id);
    const action = positions.length ? 'POSITION_OPEN'
      : activeOrders.length ? 'ORDERS_RESTING' : schedule.buzzer.status;
    const reason = positions.length
      ? `Holding ${positions.length} rung position(s); resting $${TAKE_PROFIT_PRICE.toFixed(2)} take-profit sell(s) are active where applicable.`
      : schedule.buzzer.reason || schedule.buzzer.status.replaceAll('_', ' ').toLowerCase();
    this.decide(record, action, reason, {
      entryStatus: schedule.buzzer.status,
      activeRungs: activeOrders.length,
      filledRungs: schedule.buzzer.filledRungs || 0,
      entry: schedule.entry,
    });
  }

  expireOrders(now) {
    for (const order of this.orders) {
      if (!activeOrder(order) || now < Number(order.windowEnd)) continue;
      order.status = 'EXPIRED';
      order.expiredAt = Number(now);
      order.cancelledShares = Number(order.remainingShares);
      order.remainingShares = 0;
      order.reservedCash = 0;
      order.reason = 'Unfilled remainder expired at the end of its 5-minute window.';
      this.dirty = true;
      this.log(`${order.side} ${order.rungId} remainder expired at the end of the window; filled shares remain open to resolution.`);
    }
  }

  async tick() {
    this.expireOrders(this.now());
    await super.tick();
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    this.accounts = { '5m': emptyAccount() };
    this.orders = [];
    this.events = [];
    this.windowSchedules = {};
    this.windowSignals = {};
    this.previousPreWindowSide = null;
    this.upcomingMarket = null;
    this.upcomingLookupAt = 0;
    this.marketByToken = new Map();
    this.orderSequence = 0;
    this.tradeSequence = 0;
    this.seenTradeIds.clear();
    this.lastTradePrices = { UP: null, DOWN: null };
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: previous?.history?.length || 0,
      archivedOpen: previous?.positions?.length || 0,
      archivedOrders: savedLedger?.orders?.length || savedLedger?.snapshot?.orders?.length || 0,
      previousCash: previous?.cash ?? null,
      reason: savedLedger
        ? 'User requested a fresh paper balance and history; the previous ledger was archived.'
        : 'Initialized the buzzer ladder paper account because no saved BTC ledger was available.',
    };
    this.historyResetRequestId = requestId;
    this.strategyMigration = null;
    this.dirty = true;
    this.log(savedLedger
      ? `Archived the previous buzzer paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)}.`
      : `Initialized a fresh buzzer paper ledger at $${STARTING_CAPITAL.toFixed(2)}; no previous saved ledger was available.`);
  }

  restoreLedger(saved) {
    const ledger = saved?.snapshot || saved;
    if (ledger?.strategyId !== STRATEGY.id
      || ledger?.historyResetRequestId !== RESET_REQUEST_ID
      || !ledger.accounts?.['5m']) {
      throw new Error('Wrong pre-open single-entry ledger.');
    }
    const account = ledger.accounts['5m'];
    if (Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash))
      || !Array.isArray(account.positions)
      || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid pre-open single-entry account.');
    }
    const ids = new Set();
    for (const position of [...account.positions, ...account.history]) {
      if (!position || ids.has(position.id)
        || ![STRATEGY.id, PREVIOUS_SINGLE_ENTRY_STRATEGY_ID, PREVIOUS_STOP_STRATEGY_ID, PREVIOUS_STRATEGY_ID].includes(position.strategyId)
        || !SIDES.includes(position.side)
        || !Number.isFinite(Number(position.cost))
        || !Number.isFinite(Number(position.shares))
        || !Number.isFinite(Number(position.fees || 0))) {
        throw new Error('Invalid or duplicated position in the single-entry paper ledger.');
      }
      ids.add(position.id);
    }
    const expectedCash = STARTING_CAPITAL
      - [...account.positions, ...account.history].reduce((sum, position) => sum
        + Number(position.cost || 0) + Number(position.entryFees || 0)
        - Number(position.payout || position.proceeds || 0), 0);
    if (Math.abs(expectedCash - Number(account.cash)) > 0.01) {
      throw new Error('Pre-window paper ledger cash reconciliation failed.');
    }

    this.accounts = ledger.accounts;
    this.events = Array.isArray(ledger.events) ? ledger.events : [];
    this.orders = Array.isArray(ledger.orders) ? ledger.orders : [];
    this.windowSchedules = ledger.windowSchedules && typeof ledger.windowSchedules === 'object'
      ? ledger.windowSchedules : {};
    this.windowSignals = ledger.windowSignals && typeof ledger.windowSignals === 'object'
      ? ledger.windowSignals : {};
    this.previousPreWindowSide = ['UP', 'DOWN'].includes(ledger.previousPreWindowSide)
      ? ledger.previousPreWindowSide : null;
    this.orderSequence = Number(ledger.orderSequence) || 0;
    this.tradeSequence = Number(ledger.tradeSequence) || 0;
    this.seenTradeIds = new Set(Array.isArray(ledger.seenTradeIds) ? ledger.seenTradeIds : []);
    this.lastTradePrices = ledger.lastTradePrices && typeof ledger.lastTradePrices === 'object'
      ? ledger.lastTradePrices : { UP: null, DOWN: null };
    this.ledgerReset = ledger.ledgerReset || null;
    this.historyResetRequestId = ledger.historyResetRequestId;
    this.strategyMigration = ledger.strategyMigration || null;
    for (const order of this.orders) {
      const legacyOrder = order.strategyId === PREVIOUS_STRATEGY_ID
        && LEGACY_RUNGS.some(rung => rung.id === order.rungId)
        && order.execution === 'POST_ONLY_MAKER';
      const singleEntry = [PREVIOUS_SINGLE_ENTRY_STRATEGY_ID, PREVIOUS_STOP_STRATEGY_ID].includes(order.strategyId)
        && order.rungId === 'single-entry'
        && order.execution === 'TAKER_SWEEP';
      const buzzerOrder = order.strategyId === STRATEGY.id
        && RUNGS.some(rung => rung.id === order.rungId)
        && order.execution === 'POST_ONLY_MAKER';
      const takeProfitOrder = order.strategyId === STRATEGY.id
        && order.type === 'LIMIT_SELL'
        && order.rungId === 'take-profit-085'
        && order.execution === 'POST_ONLY_MAKER';
      if ((!legacyOrder && !singleEntry && !buzzerOrder && !takeProfitOrder)
        || !SIDES.includes(order.side)
        || (order.limitPrice != null && !Number.isFinite(Number(order.limitPrice)))
        || !Number.isFinite(Number(order.requestedShares))
        || !Number.isFinite(Number(order.remainingShares))
        || !Number.isFinite(Number(order.fees || 0))
        || !Number.isFinite(Number(order.reservedCash || 0))) {
        throw new Error('Invalid saved paper entry.');
      }
    }
    const reserved = this.reservedCash();
    if (reserved > Number(account.cash) + 0.01) {
      throw new Error('Saved orders reserve more than available paper cash.');
    }
  }

  migratePreviousStrategyLedger(saved) {
    const ledger = saved?.snapshot || saved;
    const account = ledger?.accounts?.['5m'];
    if (ledger?.strategyId !== PREVIOUS_STRATEGY_ID
      || ledger?.historyResetRequestId !== PREVIOUS_RESET_REQUEST_ID
      || Number(account?.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account?.cash))
      || !Array.isArray(account?.positions)
      || !Array.isArray(account?.history)
      || !Array.isArray(account?.equityCurve)) {
      throw new Error('Cannot safely migrate the previous pre-window paper ledger.');
    }
    this.accounts = ledger.accounts;
    this.events = Array.isArray(ledger.events) ? ledger.events : [];
    this.orders = Array.isArray(ledger.orders) ? ledger.orders : [];
    this.windowSchedules = ledger.windowSchedules && typeof ledger.windowSchedules === 'object'
      ? ledger.windowSchedules : {};
    this.windowSignals = ledger.windowSignals && typeof ledger.windowSignals === 'object'
      ? ledger.windowSignals : {};
    this.previousPreWindowSide = ['UP', 'DOWN'].includes(ledger.previousPreWindowSide)
      ? ledger.previousPreWindowSide : null;
    this.orderSequence = Number(ledger.orderSequence) || 0;
    this.tradeSequence = Number(ledger.tradeSequence) || 0;
    this.seenTradeIds = new Set(Array.isArray(ledger.seenTradeIds) ? ledger.seenTradeIds : []);
    this.lastTradePrices = ledger.lastTradePrices || { UP: null, DOWN: null };
    this.ledgerReset = ledger.ledgerReset || null;
    this.historyResetRequestId = RESET_REQUEST_ID;

    let cancelledOrders = 0;
    for (const order of this.orders) {
      if (!LEGACY_RUNGS.some(rung => rung.id === order.rungId)
        || order.strategyId !== PREVIOUS_STRATEGY_ID) continue;
      if (activeOrder(order)) {
        order.status = 'CANCELLED_BY_STRATEGY_CHANGE';
        order.cancelledAt = this.now();
        order.cancelledShares = Number(order.remainingShares || 0);
        order.remainingShares = 0;
        order.reservedCash = 0;
        order.reason = 'Unfilled ladder remainder cancelled when the single-entry strategy replaced the ladder.';
        cancelledOrders += 1;
      }
    }
    for (const schedule of Object.values(this.windowSchedules)) {
      schedule.entryStatus = Number(schedule.windowStart) <= this.now()
        ? 'MISSED_ENTRY_CUTOFF'
        : 'WAITING_FOR_CUTOFF';
      schedule.entryReason = Number(schedule.windowStart) <= this.now()
        ? 'This market had already opened under the previous strategy.'
        : null;
    }
    this.strategyMigration = {
      fromStrategyId: PREVIOUS_STRATEGY_ID,
      toStrategyId: STRATEGY.id,
      at: this.now(),
      cancelledRestingOrders: cancelledOrders,
      preservedOpenPositions: account.positions.length,
      preservedClosedTrades: account.history.length,
    };
    this.dirty = true;
    this.log(`Strategy changed to the single-entry model; preserved ${account.positions.length} open and ${account.history.length} resolved records, cancelled ${cancelledOrders} resting ladder orders.`);
  }

  migratePreviousSingleEntryLedger(saved) {
    const ledger = saved?.snapshot || saved;
    const account = ledger?.accounts?.['5m'];
    if (ledger?.strategyId !== PREVIOUS_SINGLE_ENTRY_STRATEGY_ID
      || ledger?.historyResetRequestId !== PREVIOUS_SINGLE_ENTRY_RESET_REQUEST_ID
      || Number(account?.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account?.cash))
      || !Array.isArray(account?.positions)
      || !Array.isArray(account?.history)
      || !Array.isArray(account?.equityCurve)) {
      throw new Error('Cannot safely migrate the prior single-entry paper ledger.');
    }
    this.accounts = ledger.accounts;
    this.events = Array.isArray(ledger.events) ? ledger.events : [];
    this.orders = Array.isArray(ledger.orders) ? ledger.orders : [];
    this.windowSchedules = ledger.windowSchedules && typeof ledger.windowSchedules === 'object'
      ? ledger.windowSchedules : {};
    this.windowSignals = ledger.windowSignals && typeof ledger.windowSignals === 'object'
      ? ledger.windowSignals : {};
    this.previousPreWindowSide = ['UP', 'DOWN'].includes(ledger.previousPreWindowSide)
      ? ledger.previousPreWindowSide : null;
    this.orderSequence = Number(ledger.orderSequence) || 0;
    this.tradeSequence = Number(ledger.tradeSequence) || 0;
    this.seenTradeIds = new Set(Array.isArray(ledger.seenTradeIds) ? ledger.seenTradeIds : []);
    this.lastTradePrices = ledger.lastTradePrices || { UP: null, DOWN: null };
    this.ledgerReset = ledger.ledgerReset || null;
    this.historyResetRequestId = RESET_REQUEST_ID;

    for (const position of account.positions) {
      position.strategyId = STRATEGY.id;
      delete position.stopLossBid;
      delete position.stopTriggeredAt;
      delete position.lastStopBookAt;
      delete position.stopDepth;
    }
    let cancelledOrders = 0;
    for (const order of this.orders) {
      if (!activeOrder(order)) continue;
      order.status = 'CANCELLED_BY_STRATEGY_CHANGE';
      order.cancelledAt = this.now();
      order.cancelledShares = Number(order.remainingShares || 0);
      order.remainingShares = 0;
      order.reservedCash = 0;
      order.reason = 'Unfilled prior-strategy order cancelled when the buzzer strategy replaced the single-entry strategy.';
      cancelledOrders += 1;
    }
    for (const schedule of Object.values(this.windowSchedules)) {
      schedule.buzzer ||= {
        status: 'WAITING_FOR_FINAL_60_SECONDS',
        activatedAt: null,
        trigger: null,
        reason: null,
      };
      schedule.buzzer.trigger ??= null;
      if (account.positions.some(position => Number(position.windowStart) === Number(schedule.windowStart))) {
        schedule.buzzer.status = 'PRIOR_STRATEGY_POSITION_OPEN';
        schedule.buzzer.reason = 'This window already contains a position carried over from the prior strategy.';
      }
    }
    this.strategyMigration = {
      fromStrategyId: PREVIOUS_SINGLE_ENTRY_STRATEGY_ID,
      toStrategyId: STRATEGY.id,
      at: this.now(),
      cancelledRestingOrders: cancelledOrders,
      preservedOpenPositions: account.positions.length,
      preservedClosedTrades: account.history.length,
      historyReset: false,
    };
    this.dirty = true;
    this.log(`Buzzer strategy activated; preserved ${account.positions.length} open positions and ${account.history.length} closed records without resetting the ledger.`);
  }

  migrateStopLossRemovalLedger(saved) {
    const ledger = saved?.snapshot || saved;
    const account = ledger?.accounts?.['5m'];
    if (ledger?.strategyId !== PREVIOUS_STOP_STRATEGY_ID
      || ledger?.historyResetRequestId !== PREVIOUS_STOP_RESET_REQUEST_ID
      || Number(account?.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account?.cash))
      || !Array.isArray(account?.positions)
      || !Array.isArray(account?.history)
      || !Array.isArray(account?.equityCurve)) {
      throw new Error('Cannot safely migrate the single-entry paper ledger.');
    }
    this.accounts = ledger.accounts;
    this.events = Array.isArray(ledger.events) ? ledger.events : [];
    this.orders = Array.isArray(ledger.orders) ? ledger.orders : [];
    this.windowSchedules = ledger.windowSchedules && typeof ledger.windowSchedules === 'object'
      ? ledger.windowSchedules : {};
    this.windowSignals = ledger.windowSignals && typeof ledger.windowSignals === 'object'
      ? ledger.windowSignals : {};
    this.previousPreWindowSide = ['UP', 'DOWN'].includes(ledger.previousPreWindowSide)
      ? ledger.previousPreWindowSide : null;
    this.orderSequence = Number(ledger.orderSequence) || 0;
    this.tradeSequence = Number(ledger.tradeSequence) || 0;
    this.seenTradeIds = new Set(Array.isArray(ledger.seenTradeIds) ? ledger.seenTradeIds : []);
    this.lastTradePrices = ledger.lastTradePrices || { UP: null, DOWN: null };
    this.ledgerReset = ledger.ledgerReset || null;
    this.historyResetRequestId = RESET_REQUEST_ID;

    let preservedOpenPositions = 0;
    for (const position of account.positions) {
      if (position.strategyId !== PREVIOUS_STOP_STRATEGY_ID) continue;
      position.strategyId = STRATEGY.id;
      delete position.stopLossBid;
      delete position.stopTriggeredAt;
      delete position.lastStopBookAt;
      delete position.stopDepth;
      if (position.status === 'STOP_TRIGGERED') {
        position.status = Number(position.windowEnd) <= this.now()
          ? 'AWAITING_RESOLUTION'
          : 'OPEN';
      }
      preservedOpenPositions += 1;
    }
    for (const schedule of Object.values(this.windowSchedules)) {
      if (schedule.entry) delete schedule.entry.stopLossBid;
    }
    this.strategyMigration = {
      fromStrategyId: PREVIOUS_STOP_STRATEGY_ID,
      toStrategyId: STRATEGY.id,
      at: this.now(),
      preservedOpenPositions,
      preservedClosedTrades: account.history.length,
      reason: 'Removed the stop-loss rule; open positions now settle at market resolution.',
    };
    this.dirty = true;
    this.log(`Removed the stop-loss rule; preserved ${preservedOpenPositions} open positions and ${account.history.length} resolved records.`);
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      strategyMigration: this.strategyMigration,
      accounts: this.accounts,
      events: this.events,
      orders: this.orders,
      windowSchedules: this.windowSchedules,
      windowSignals: this.windowSignals,
      previousPreWindowSide: this.previousPreWindowSide,
      orderSequence: this.orderSequence,
      tradeSequence: this.tradeSequence,
      seenTradeIds: [...this.seenTradeIds].slice(-5000),
      lastTradePrices: this.lastTradePrices,
      ledgerReset: this.ledgerReset,
      savedAt: this.now(),
    }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try {
      await write;
      this.lastSavedAt = this.now();
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = error.message;
      throw error;
    }
  }

  snapshot() {
    const state = super.snapshot();
    const record = this.records['5m'];
    const market = record.market;
    const schedule = market ? this.windowSchedules[String(market.start)] || this.scheduleFor(market) : null;
    const account = state.accounts['5m'];
    const activeOrders = this.orders.filter(activeOrder);
    const quoteSnapshot = Object.fromEntries(SIDES.map(side => {
      const q = record.quotes[side];
      const isFresh = this.fresh(q, market, side, state.now, 5000);
      return [side, isFresh ? {
        bestBid: q.bestBid,
        bestAsk: q.bestAsk,
        midpoint: q.bestBid != null && q.bestAsk != null
          ? (Number(q.bestBid) + Number(q.bestAsk)) / 2 : null,
        updatedAt: q.updatedAt,
        exchangeAt: q.exchangeAt,
        lastTrade: this.lastTradePrices?.[side] || null,
      } : { bestBid: null, bestAsk: null, midpoint: null, updatedAt: null, lastTrade: this.lastTradePrices?.[side] || null }];
    }));
    const monitor = schedule?.preWindow || null;
    const monitorTrades = monitor?.trades || [];
    const maximums = Object.fromEntries(SIDES.map(side => [
      side, monitor?.maximumTradePrice?.[side] || null,
    ]));
    const completedSchedule = Object.values(this.windowSchedules)
      .filter(item => item.preWindow?.finalized)
      .sort((a, b) => Number(b.windowStart) - Number(a.windowStart))[0] || null;
    const completedPreWindow = completedSchedule ? {
      windowStart: completedSchedule.windowStart,
      windowEnd: completedSchedule.windowEnd,
      marketSlug: completedSchedule.marketSlug || null,
      tradeCount: completedSchedule.preWindow.tradeCount || completedSchedule.preWindow.trades.length,
      latestTradePrice: completedSchedule.preWindow.latestTradePrice,
      maximumTradePrice: completedSchedule.preWindow.maximumTradePrice,
      signalForThisWindow: completedSchedule.preWindow.signalForThisWindow,
      coverage: completedSchedule.preWindow.signalForThisWindow?.coverage || 'UNKNOWN',
    } : null;
    const upcomingMarket = this.upcomingMarket;
    const upcomingSchedule = upcomingMarket
      ? this.windowSchedules[String(upcomingMarket.start)] || this.scheduleFor(upcomingMarket)
      : null;
    const upcomingMonitor = upcomingSchedule?.preWindow || null;
    const upcomingLeadIn = upcomingSchedule?.priceLeadIn || null;
    const upcomingLeadInStatus = !upcomingLeadIn || state.now < Number(upcomingLeadIn.startAt)
      ? 'WAITING_FOR_LEAD_IN'
      : state.now >= Number(upcomingLeadIn.endAt)
        ? 'LEAD_IN_COMPLETE'
        : this.marketStreamStatus.status === 'CONNECTED'
          ? 'TRACKING_UPCOMING_PRICES'
          : 'PRICE_FEED_DISCONNECTED';
    const summary = {
      title: market?.title || 'Waiting for a BTC 5-minute market',
      marketId: market?.id || null,
      slug: market?.slug || null,
      start: market?.start ?? null,
      end: market?.end ?? null,
      secondsRemaining: market ? Math.max(0, Math.ceil((Number(market.end) - state.now) / 1000)) : null,
      incomingSignal: schedule?.incomingSignal || null,
      ordersStatus: schedule?.buzzer?.status || 'WAITING_FOR_MARKET',
      selectedSide: null,
      entryStatus: schedule?.buzzer?.status || 'WAITING_FOR_MARKET',
      entry: schedule?.entry || null,
      entryReason: schedule?.buzzer?.reason || null,
      buzzer: schedule?.buzzer ? {
        ...schedule.buzzer,
        remainingMs: market ? Math.max(0, Number(market.end) - state.now) : null,
        entryWindowStart: market ? Number(market.end) - ENTRY_WINDOW_MS : null,
        triggerPriceMin: SIGNAL_MIN_PRICE,
        triggerPriceMax: SIGNAL_MAX_PRICE,
      } : null,
      orders: this.orders.filter(order => Number(order.windowStart) === Number(market?.start)),
      quotes: quoteSnapshot,
      lastCompletedPreWindow: completedPreWindow,
      preWindow: market ? {
        marketSlug: market.slug,
        startAt: Number(market.start) - PREWINDOW_MS,
        endAt: Number(market.start),
        secondsUntilStart: 0,
        status: monitor?.status || 'WAITING_FOR_PRESTART_10_SECONDS',
        tradeCount: monitor?.tradeCount || monitorTrades.length,
        maximumTradePrice: maximums,
        latestTradePrice: monitor?.latestTradePrice || { UP: null, DOWN: null },
        signalForThisWindow: monitor?.signalForThisWindow || null,
      } : null,
      upcomingMarket: upcomingMarket ? {
        title: upcomingMarket.title,
        slug: upcomingMarket.slug,
        marketId: upcomingMarket.id,
        start: Number(upcomingMarket.start),
        end: Number(upcomingMarket.end),
        secondsUntilStart: Math.max(0, Math.ceil((Number(upcomingMarket.start) - state.now) / 1000)),
        entryStatus: upcomingSchedule?.entryStatus || 'WAITING_FOR_CUTOFF',
        entry: upcomingSchedule?.entry || null,
        entryReason: upcomingSchedule?.entryReason || null,
        leadIn: {
          startAt: upcomingLeadIn?.startAt ?? Number(upcomingMarket.start) - WINDOW_MS,
          endAt: upcomingLeadIn?.endAt ?? Number(upcomingMarket.start),
          status: upcomingLeadInStatus,
          tradeCount: upcomingLeadIn?.tradeCount || 0,
          latestTradePrice: upcomingLeadIn?.latestTradePrice || { UP: null, DOWN: null },
          maximumTradePrice: upcomingLeadIn?.maximumTradePrice || { UP: null, DOWN: null },
          latestQuote: upcomingLeadIn?.latestQuote || { UP: null, DOWN: null },
        },
        preWindow: {
          startAt: Number(upcomingMarket.start) - PREWINDOW_MS,
          endAt: Number(upcomingMarket.start),
          status: upcomingMonitor?.status || 'WAITING_FOR_PRESTART_10_SECONDS',
          tradeCount: upcomingMonitor?.tradeCount || upcomingMonitor?.trades?.length || 0,
          latestTradePrice: upcomingMonitor?.latestTradePrice || { UP: null, DOWN: null },
          maximumTradePrice: upcomingMonitor?.maximumTradePrice || { UP: null, DOWN: null },
          signalForThisWindow: upcomingMonitor?.signalForThisWindow || null,
        },
      } : null,
      decision: record.decision || null,
      status: record.status,
    };
    account.reservedCash = this.reservedCash();
    account.availableCash = this.availableCash();
    account.activeOrders = activeOrders.length;
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      account,
      currentWindow: summary,
      orders: this.orders.slice(0, 100),
      orderSummary: {
        active: activeOrders.length,
        reservedCash: this.reservedCash(),
        availableCash: this.availableCash(),
        noFees: false,
        feeModel: 'Variable taker fee on marketable activation fills; no taker fee assumed for resting fills.',
      },
      marketStream: this.marketStreamStatus,
      lastTradePrices: this.lastTradePrices,
      previousPreWindowSide: this.previousPreWindowSide,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      strategyMigration: this.strategyMigration,
      persistence: {
        enabled: !!this.ledgerStore,
        lastSavedAt: this.lastSavedAt,
        error: this.persistenceError,
      },
    };
  }
}

BtcPrewindowLadderBot.STRATEGY = STRATEGY;
BtcPrewindowLadderBot.STARTING_CAPITAL = STARTING_CAPITAL;
BtcPrewindowLadderBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
BtcPrewindowLadderBot.PREVIOUS_ACTIVE_RESET_REQUEST_ID = PREVIOUS_ACTIVE_RESET_REQUEST_ID;
BtcPrewindowLadderBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
BtcPrewindowLadderBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
BtcPrewindowLadderBot.PREVIOUS_SINGLE_ENTRY_STRATEGY_ID = PREVIOUS_SINGLE_ENTRY_STRATEGY_ID;
BtcPrewindowLadderBot.PREVIOUS_SINGLE_ENTRY_RESET_REQUEST_ID = PREVIOUS_SINGLE_ENTRY_RESET_REQUEST_ID;
BtcPrewindowLadderBot.PREVIOUS_STOP_STRATEGY_ID = PREVIOUS_STOP_STRATEGY_ID;
BtcPrewindowLadderBot.PREVIOUS_STOP_RESET_REQUEST_ID = PREVIOUS_STOP_RESET_REQUEST_ID;
BtcPrewindowLadderBot.WINDOW_MS = WINDOW_MS;
BtcPrewindowLadderBot.PREWINDOW_MS = PREWINDOW_MS;
BtcPrewindowLadderBot.ENTRY_CUTOFF_MS = ENTRY_CUTOFF_MS;
BtcPrewindowLadderBot.TARGET_SHARES = TARGET_SHARES;
BtcPrewindowLadderBot.TAKE_PROFIT_PRICE = TAKE_PROFIT_PRICE;
BtcPrewindowLadderBot.activeOrder = activeOrder;

module.exports = BtcPrewindowLadderBot;
