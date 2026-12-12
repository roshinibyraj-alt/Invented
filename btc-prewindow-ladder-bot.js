'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const {
  WINDOW_MS,
  PREWINDOW_MS,
  ENTRY_CUTOFF_MS,
  SIGNAL_PRICE,
  TARGET_SHARES,
  STOP_BID,
  PREVIOUS_STRATEGY_ID,
  PREVIOUS_RESET_REQUEST_ID,
  LEGACY_RUNGS,
  STRATEGY,
  selectPreWindowSide,
} = require('./btc-prewindow-ladder-strategy');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'btc5m-prestart-single-buy-sl15-20261213-v4';
const SIDES = ['UP', 'DOWN'];
const ACTIVE_ORDER_STATUSES = new Set(['RESTING', 'PARTIAL']);
const PRICE_EPSILON = 1e-8;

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
    this.entryTimer = setInterval(() => this.evaluatePreOpenEntry(), 50);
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
      };
    }
    const schedule = this.windowSchedules[key];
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
      if (this.upcomingMarket && Number(this.upcomingMarket.start) === targetStart) {
        const targetSchedule = this.scheduleFor(this.upcomingMarket);
        this.finalizePreWindow(this.upcomingMarket, targetStart);
        if (['WAITING_FOR_CUTOFF', 'WAITING_FOR_FRESH_BOOK'].includes(targetSchedule.entryStatus)) {
          targetSchedule.entryStatus = 'MISSED_ENTRY_CUTOFF';
          targetSchedule.entryReason = 'The target market opened before a pre-open entry completed.';
        }
      } else if (!this.windowSignals[String(targetStart)]) {
        this.windowSignals[String(targetStart)] = {
          side: null,
          source: 'MISSED_PREWINDOW',
          threshold: SIGNAL_PRICE,
          crossingCount: 0,
          previousSide: this.previousPreWindowSide,
          reason: 'The target market’s own pre-start interval was not fully observed.',
          coverage: 'INCOMPLETE',
        };
      }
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
      if (Number(now) >= Number(market.start) && !schedule.preWindow.finalized) {
        this.finalizePreWindow(market);
      }
      await this.updateUpcomingMarket(market, now);
      this.ensureMarketStream([market, this.upcomingMarket].filter(Boolean));
      this.evaluatePreOpenEntry(this.now());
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
    this.evaluatePreOpenEntry(this.now());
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
      stopLossBid: STOP_BID,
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
        stopLossBid: STOP_BID,
        stopTriggeredAt: null,
        lastStopBookAt: null,
        stopDepth: {},
        mark: null,
        status: 'OPEN',
      };
      account.positions.unshift(position);
      this.log(`${signal.side} pre-open taker entry: ${shares.toFixed(2)} / ${TARGET_SHARES} shares at $${averagePrice.toFixed(4)} average; $${fees.toFixed(4)} fees; stop bid $${STOP_BID.toFixed(2)}.`);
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
      if (schedule.entryStatus === 'WAITING_FOR_CUTOFF'
        || schedule.entryStatus === 'WAITING_FOR_FRESH_BOOK') {
        schedule.entryStatus = 'MISSED_ENTRY_CUTOFF';
      }
      this.decide(record, 'WINDOW_ENDED',
        'This window ended; open positions settle at official resolution.');
      return;
    }
    if (schedule.entryStatus === 'WAITING_FOR_CUTOFF'
      || schedule.entryStatus === 'WAITING_FOR_FRESH_BOOK') {
      schedule.entryStatus = 'MISSED_ENTRY_CUTOFF';
      schedule.entryReason = 'The target market opened before a pre-open entry completed.';
      this.dirty = true;
    }

    this.manageStopLosses(market, now);
    const position = this.accounts['5m'].positions
      .find(item => Number(item.windowStart) === Number(market.start)
        && item.strategyId === STRATEGY.id);
    const side = schedule.incomingSignal?.side || schedule.entry?.side || null;
    const action = position ? position.stopTriggeredAt ? 'STOP_EXIT_PENDING' : 'HOLD'
      : schedule.entryStatus === 'FILLED' || schedule.entryStatus === 'PARTIAL' ? 'POSITION_OPEN'
        : 'WAIT';
    const reason = position
      ? position.stopTriggeredAt
        ? `Stop triggered at $${STOP_BID.toFixed(2)} best bid; selling against visible bids.`
        : `Holding ${position.shares.toFixed(2)} ${position.side} shares; stop at $${STOP_BID.toFixed(2)} best bid.`
      : schedule.entryReason || schedule.entryStatus.replaceAll('_', ' ').toLowerCase();
    this.decide(record, action, reason, {
      side,
      signalSource: schedule.incomingSignal?.source || null,
      entryStatus: schedule.entryStatus,
      entry: schedule.entry,
      stopLossBid: STOP_BID,
    });
  }

  manageStopLosses(market, now) {
    const account = this.accounts['5m'];
    for (const position of [...account.positions]) {
      if (position.strategyId !== STRATEGY.id
        || Number(position.windowStart) !== Number(market.start)
        || Number(position.shares) <= 1e-8) continue;
      const quote = this.records['5m'].quotes[position.side];
      if (!this.fresh(quote, market, position.side, now, 5000)) continue;
      if (!position.stopTriggeredAt) {
        if (quote.bestBid == null || Number(quote.bestBid) > STOP_BID) continue;
        position.stopTriggeredAt = now;
        position.status = 'STOP_TRIGGERED';
        this.log(`${position.side} stop triggered: best bid $${Number(quote.bestBid).toFixed(2)} reached $${STOP_BID.toFixed(2)} or lower.`);
        this.dirty = true;
      }
      if (Number(quote.exchangeAt) <= Number(position.lastStopBookAt || 0)) continue;

      position.stopDepth ||= {};
      const fills = [];
      for (const level of quote.bids || []) {
        const price = Number(level.price);
        const size = Number(level.size);
        if (!(price > 0 && price < 1 && size > 0)) continue;
        const key = String(price);
        const depth = position.stopDepth[key] || { seen: 0, available: 0 };
        depth.available = Math.min(size, depth.available + Math.max(0, size - depth.seen));
        depth.seen = size;
        position.stopDepth[key] = depth;
        const shares = Math.min(Number(position.shares), depth.available);
        if (!(shares > 1e-8)) continue;
        const fee = Number((shares * unitFee(price, position.feeRate, position.feeExponent)).toFixed(5));
        const proceeds = shares * price - fee;
        position.shares -= shares;
        depth.available -= shares;
        position.exitFees = Number(position.exitFees || 0) + fee;
        position.fees = Number(position.fees || 0) + fee;
        position.proceeds = Number(position.proceeds || 0) + proceeds;
        account.cash += proceeds;
        fills.push({ price, shares, fee, proceeds, at: now });
      }
      for (const [price, depth] of Object.entries(position.stopDepth)) {
        if (!(quote.bids || []).some(level => String(level.price) === price)) {
          depth.seen = 0;
          depth.available = 0;
        }
      }
      position.sales ||= [];
      position.sales.push(...fills);
      position.lastStopBookAt = Number(quote.exchangeAt);
      position.mark = this.mark(position, quote, now);
      if (fills.length) this.dirty = true;
      if (position.shares <= 1e-8) {
        position.shares = 0;
        position.closedAt = now;
        position.payout = Number(position.proceeds || 0);
        position.pnl = position.payout - Number(position.cost) - Number(position.entryFees || 0);
        position.exitPrice = (position.proceeds + position.exitFees) / Number(position.initialShares || 1);
        position.status = 'STOPPED';
        position.shares = Number(position.initialShares || 0);
        position.mark = null;
        account.positions = account.positions.filter(item => item.id !== position.id);
        account.history.unshift(position);
        this.log(`${position.side} stop sale completed: ${position.initialShares} shares, net P&L ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)}.`);
        this.dirty = true;
      }
    }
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
      reason: 'User requested a single 300-share pre-open entry with a 15-cent stop.',
    };
    this.historyResetRequestId = requestId;
    this.strategyMigration = null;
    this.dirty = true;
    this.log(`Archived the previous paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)} with no positions, orders, or history.`);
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
        || ![STRATEGY.id, PREVIOUS_STRATEGY_ID].includes(position.strategyId)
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
      const singleEntry = order.strategyId === STRATEGY.id
        && order.rungId === 'single-entry'
        && order.execution === 'TAKER_SWEEP';
      if ((!legacyOrder && !singleEntry)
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
    this.log(`Strategy changed to the single-entry stop model; preserved ${account.positions.length} open and ${account.history.length} resolved records, cancelled ${cancelledOrders} resting ladder orders.`);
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
      ordersStatus: schedule?.entryStatus || 'WAITING_FOR_MARKET',
      selectedSide: schedule?.selectedSide || schedule?.incomingSignal?.side || null,
      entryStatus: schedule?.entryStatus || 'WAITING_FOR_MARKET',
      entry: schedule?.entry || null,
      entryReason: schedule?.entryReason || null,
      stopLossBid: STOP_BID,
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
        feeModel: 'Polymarket variable taker fees',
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
BtcPrewindowLadderBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
BtcPrewindowLadderBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
BtcPrewindowLadderBot.WINDOW_MS = WINDOW_MS;
BtcPrewindowLadderBot.PREWINDOW_MS = PREWINDOW_MS;
BtcPrewindowLadderBot.ENTRY_CUTOFF_MS = ENTRY_CUTOFF_MS;
BtcPrewindowLadderBot.TARGET_SHARES = TARGET_SHARES;
BtcPrewindowLadderBot.STOP_BID = STOP_BID;
BtcPrewindowLadderBot.activeOrder = activeOrder;

module.exports = BtcPrewindowLadderBot;
