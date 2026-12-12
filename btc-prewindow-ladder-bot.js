'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const { WINDOW_MS, PREWINDOW_MS, RUNGS, STRATEGY, selectPreWindowSide } = require('./btc-prewindow-ladder-strategy');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'btc5m-prestart-maker-ladder-reset-20261213-v3';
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
  return ACTIVE_ORDER_STATUSES.has(order?.status);
}

function exactLevelSize(levels, price) {
  return (levels || []).filter(level => Math.abs(Number(level.price) - price) <= PRICE_EPSILON)
    .reduce((sum, level) => sum + Math.max(0, Number(level.size) || 0), 0);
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
  }

  start() {
    super.start();
  }

  stop() {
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
        },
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
        this.finalizePreWindow(this.upcomingMarket);
      } else if (!this.windowSignals[String(targetStart)]) {
        this.windowSignals[String(targetStart)] = {
          side: null,
          source: 'MISSED_PREWINDOW',
          threshold: 0.55,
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
    if (at >= Number(market.start) && action === 'SELL') this.processMakerTrade(market, trade);
    this.dirty = true;
  }

  recordLeadInBook(payload) {
    const token = String(payload?.asset_id || payload?.assetId || '');
    const market = this.marketByToken.get(token);
    if (!market) return;
    const side = SIDES.find(item => String(market.tokens[item]) === token);
    if (!side) return;
    const at = normalizeTimestamp(payload.timestamp, this.now());
    const bidLevels = Array.isArray(payload.bids) ? payload.bids : [];
    const askLevels = Array.isArray(payload.asks) ? payload.asks : [];
    const bestBid = bidLevels.map(level => Number(level.price))
      .filter(price => Number.isFinite(price) && price > 0 && price < 1)
      .reduce((best, price) => best == null || price > best ? price : best, null);
    const bestAsk = askLevels.map(level => Number(level.price))
      .filter(price => Number.isFinite(price) && price > 0 && price < 1)
      .reduce((best, price) => best == null || price < best ? price : best, null);
    this.recordLeadInQuote(payload, bestBid, bestAsk, at, market, side);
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
    if (Number(trade.price) > 0.55) {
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

  finalizePreWindow(market) {
    const schedule = this.scheduleFor(market);
    const preWindow = schedule.preWindow;
    if (preWindow.finalized) return preWindow.signalForThisWindow;
    const intervalEnded = this.now() >= Number(preWindow.endAt);
    const fullyCovered = intervalEnded
      && this.marketStreamConnectedAt != null
      && Number(this.marketStreamConnectedAt) <= Number(preWindow.startAt)
      && this.marketStreamStatus.status === 'CONNECTED'
      && !preWindow.interrupted;
    const signal = fullyCovered
      ? selectPreWindowSide(preWindow.trades, this.previousPreWindowSide, preWindow.latestCross)
      : {
        side: null,
        source: 'INCOMPLETE_PREWINDOW_DATA',
        threshold: 0.55,
        crossingAt: null,
        crossingPrice: null,
        crossingCount: 0,
        previousSide: this.previousPreWindowSide,
        reason: 'The target market’s CLOB trade stream did not cover its full 10-second pre-start interval.',
      };
    signal.threshold = 0.55;
    signal.monitorStartAt = preWindow.startAt;
    signal.monitorEndAt = preWindow.endAt;
    signal.tradeCount = preWindow.tradeCount || preWindow.trades.length;
    signal.coverage = fullyCovered ? 'COMPLETE' : 'INCOMPLETE';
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

  reservedCash() {
    return this.orders.filter(activeOrder)
      .reduce((sum, order) => sum + Number(order.reservedCash || 0), 0);
  }

  availableCash() {
    return Math.max(0, Number(this.accounts['5m'].cash) - this.reservedCash());
  }

  placeLadder(market, schedule, now) {
    const account = this.accounts['5m'];
    const signal = schedule.incomingSignal;
    const side = signal?.side;
    const quote = this.records['5m'].quotes[side];
    if (!['UP', 'DOWN'].includes(side)) return false;
    if (!this.fresh(quote, market, side, now)) {
      schedule.ordersStatus = 'WAITING_FOR_FRESH_BOOK';
      return false;
    }
    if (!Number.isFinite(Number(quote.bestAsk))) {
      schedule.ordersStatus = 'WAITING_FOR_EXECUTABLE_ASK';
      return false;
    }

    const marketId = String(market.id || market.slug);
    for (const rung of RUNGS) {
      if (this.orders.some(order => order.windowStart === Number(market.start)
        && order.rungId === rung.id)) continue;
      const availableCash = this.availableCash();
      const order = {
        id: `prewindow-limit-${market.start}-${rung.id}-${++this.orderSequence}`,
        strategyId: STRATEGY.id,
        type: 'BUY_LIMIT',
        execution: 'POST_ONLY_MAKER',
        marketId,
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
        queueAheadRemaining: exactLevelSize(quote.bids, rung.price),
        visibleAtLimit: exactLevelSize(quote.bids, rung.price),
        queueQuoteAt: Number(quote.updatedAt),
        noFee: true,
        sourceSignal: {
          side,
          source: signal.source,
          previousSide: signal.previousSide,
          crossingPrice: signal.crossingPrice,
          crossingAt: signal.crossingAt,
        },
        fills: [],
      };
      if (availableCash + 1e-8 < order.reservedCash) {
        order.status = 'INSUFFICIENT_CASH';
        order.remainingShares = 0;
        order.reservedCash = 0;
        order.reason = 'Insufficient unreserved paper cash for the full rung.';
      } else if (Number(quote.bestAsk) <= rung.price + PRICE_EPSILON) {
        order.status = 'POST_ONLY_REJECTED';
        order.remainingShares = 0;
        order.reservedCash = 0;
        order.reason = 'The ask was at or below the limit, so this buy would take liquidity instead of resting.';
      } else {
        account.cash = Number(account.cash);
        order.reason = `Resting ${rung.shares} ${side} shares at the fixed $${rung.price.toFixed(2)} maker limit.`;
      }
      this.orders.unshift(order);
      this.log(order.status === 'RESTING'
        ? `${side} maker limit placed: ${rung.shares} shares at $${rung.price.toFixed(2)}; zero fees.`
        : `${side} ${rung.id} not placed: ${order.reason}`);
    }
    schedule.ordersPlaced = true;
    schedule.ordersStatus = 'LADDER_PLACED';
    schedule.selectedSide = side;
    schedule.placedAt = now;
    schedule.orderIds = this.orders
      .filter(order => order.windowStart === Number(market.start))
      .map(order => order.id);
    this.dirty = true;
    return true;
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)) {
      if (record) this.decide(record, 'WAIT', 'Waiting for the current BTC 5-minute market.');
      return;
    }
    const schedule = this.scheduleFor(market);
    const preWindow = schedule.preWindow;
    if (now >= Number(market.end)) {
      schedule.ordersStatus = 'WINDOW_ENDED';
      this.decide(record, 'WINDOW_ENDED',
        'This window ended; any unfilled maker-order remainder is expired.');
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      schedule.ordersStatus = 'MARKET_NOT_ACCEPTING';
      this.decide(record, 'WAIT', 'The market is not accepting orders; no paper order was placed.');
      return;
    }
    this.updateQueueAhead(market, now);
    if (!schedule.ordersPlaced && schedule.incomingSignal?.side) {
      this.placeLadder(market, schedule, now);
    } else if (!schedule.incomingSignal?.side && !schedule.ordersPlaced) {
      schedule.ordersStatus = schedule.incomingSignal?.source === 'INCOMPLETE_PREWINDOW_DATA'
        ? 'NO_SIGNAL_INCOMPLETE_PREWINDOW'
        : 'WAITING_FOR_PREWINDOW_SIGNAL';
    }

    const orderSummary = this.orders
      .filter(order => order.windowStart === Number(market.start))
      .map(order => `${order.rungId} ${order.status.toLowerCase()}`);
    const currentStatus = schedule.ordersStatus === 'LADDER_PLACED'
      ? `Signal ${schedule.selectedSide}; ${orderSummary.join(', ') || 'orders pending'}.`
      : schedule.ordersStatus.replaceAll('_', ' ').toLowerCase();
    this.decide(record, schedule.ordersPlaced ? 'ORDERS_PLACED' : 'WAIT',
      schedule.incomingSignal?.side
        ? currentStatus
        : 'No usable signal from this market’s own pre-start interval; no ladder is placed.',
      {
        side: schedule.incomingSignal?.side || null,
        signalSource: schedule.incomingSignal?.source || null,
        orders: orderSummary,
        preWindowStatus: preWindow.status,
      });
  }

  updateQueueAhead(market, now) {
    for (const side of SIDES) {
      const quote = this.records['5m'].quotes[side];
      if (!this.fresh(quote, market, side, now, 5000)) continue;
      for (const order of this.orders) {
        if (!activeOrder(order) || order.marketId !== String(market.id || market.slug)
          || order.side !== side || Number(quote.updatedAt) <= Number(order.queueQuoteAt || 0)) continue;
        const visible = exactLevelSize(quote.bids, Number(order.limitPrice));
        const reduction = Math.max(0, Number(order.visibleAtLimit || 0) - visible);
        order.queueAheadRemaining = Math.max(0, Number(order.queueAheadRemaining || 0) - reduction);
        order.visibleAtLimit = visible;
        order.queueQuoteAt = Number(quote.updatedAt);
        this.dirty = true;
      }
    }
  }

  processMakerTrade(market, trade) {
    let availableTradeShares = Number(trade.shares);
    const candidates = this.orders
      .filter(order => activeOrder(order)
        && order.marketId === String(market.id || market.slug)
        && order.side === trade.side
        && Number(trade.at) > Number(order.placedAt)
        && Number(trade.at) < Number(order.windowEnd)
        && Number(trade.price) <= Number(order.limitPrice) + PRICE_EPSILON)
      .sort((a, b) => Number(b.limitPrice) - Number(a.limitPrice));
    for (const order of candidates) {
      if (availableTradeShares <= 0) break;
      const queued = Math.min(Number(order.queueAheadRemaining || 0), availableTradeShares);
      order.queueAheadRemaining = Math.max(0, Number(order.queueAheadRemaining || 0) - queued);
      availableTradeShares -= queued;
      if (availableTradeShares <= 0) continue;
      const fillShares = Math.min(Number(order.remainingShares), availableTradeShares);
      if (fillShares <= 0) continue;
      this.fillMakerOrder(order, fillShares, trade);
      availableTradeShares -= fillShares;
    }
  }

  fillMakerOrder(order, shares, trade) {
    const account = this.accounts['5m'];
    const fillShares = Math.min(Number(shares), Number(order.remainingShares));
    if (!(fillShares > 0)) return;
    const cost = fillShares * Number(order.limitPrice);
    if (cost > account.cash + 1e-6) {
      order.status = 'INSUFFICIENT_CASH';
      order.reservedCash = 0;
      order.remainingShares = 0;
      order.reason = 'The paper account no longer has enough cash to honor this fill.';
      this.dirty = true;
      return;
    }
    let position = account.positions.find(item => item.orderId === order.id);
    if (!position) {
      position = {
        id: `prewindow-position-${order.windowStart}-${order.rungId}`,
        strategyId: STRATEGY.id,
        timeframe: '5m',
        marketId: order.marketId,
        marketSlug: order.marketSlug,
        title: order.marketTitle,
        tokenId: order.tokenId,
        side: order.side,
        rungId: order.rungId,
        windowStart: order.windowStart,
        windowEnd: order.windowEnd,
        orderId: order.id,
        cost: 0,
        fees: 0,
        entryFees: 0,
        exitFees: 0,
        proceeds: 0,
        sales: [],
        fills: [],
        shares: 0,
        initialShares: 0,
        initialCost: 0,
        feeRate: 0,
        feeExponent: 1,
        entryPrice: Number(order.limitPrice),
        openedAt: Number(trade.at),
        mark: null,
        status: 'OPEN',
        fillRule: 'Subsequent seller-initiated CLOB trades consume estimated visible queue; maker fill is recorded at the exact limit price with zero fees.',
      };
      account.positions.unshift(position);
    }
    const roundedShares = Number(fillShares.toFixed(8));
    const roundedCost = roundedShares * Number(order.limitPrice);
    account.cash -= roundedCost;
    position.shares = Number((Number(position.shares) + roundedShares).toFixed(8));
    position.initialShares = position.shares;
    position.cost += roundedCost;
    position.initialCost = position.cost;
    position.entryPrice = position.cost / position.shares;
    position.fills.push({
      price: Number(order.limitPrice),
      shares: roundedShares,
      fee: 0,
      liquidity: 'MAKER',
      at: Number(trade.at),
      sourceTradePrice: Number(trade.price),
      tradeId: trade.id,
    });
    order.filledShares = Number((Number(order.filledShares) + roundedShares).toFixed(8));
    order.remainingShares = Number(Math.max(0, Number(order.requestedShares) - order.filledShares).toFixed(8));
    order.reservedCash = order.remainingShares * Number(order.limitPrice);
    order.status = order.remainingShares <= 1e-8 ? 'FILLED' : 'PARTIAL';
    order.lastFillAt = Number(trade.at);
    order.fills.push({
      shares: roundedShares,
      price: Number(order.limitPrice),
      fee: 0,
      at: Number(trade.at),
      sourceTradePrice: Number(trade.price),
      sourceTradeShares: Number(trade.shares),
    });
    this.dirty = true;
    this.log(`${order.side} maker fill: ${roundedShares} shares at fixed $${Number(order.limitPrice).toFixed(2)}; $0 fees. ${order.filledShares}/${order.requestedShares} filled.`);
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
      reason: 'User requested the same-market pre-start $0.55 signal and zero-fee maker ladder.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived the previous paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)} with no positions, orders, or history.`);
  }

  restoreLedger(saved) {
    const ledger = saved?.snapshot || saved;
    if (ledger?.strategyId !== STRATEGY.id
      || ledger?.historyResetRequestId !== RESET_REQUEST_ID
      || !ledger.accounts?.['5m']) {
      throw new Error('Wrong pre-window maker-ladder ledger.');
    }
    const account = ledger.accounts['5m'];
    if (Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash))
      || !Array.isArray(account.positions)
      || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid pre-window maker-ladder account.');
    }
    const ids = new Set();
    for (const position of [...account.positions, ...account.history]) {
      if (!position || ids.has(position.id)
        || position.strategyId !== STRATEGY.id
        || !SIDES.includes(position.side)
        || !Number.isFinite(Number(position.cost))
        || !Number.isFinite(Number(position.shares))
        || Number(position.fees || 0) !== 0) {
        throw new Error('Invalid or duplicated position in the pre-window ledger.');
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
    for (const order of this.orders) {
      if (!RUNGS.some(rung => rung.id === order.rungId)
        || !SIDES.includes(order.side)
        || !Number.isFinite(Number(order.limitPrice))
        || !Number.isFinite(Number(order.requestedShares))
        || !Number.isFinite(Number(order.remainingShares))
        || Number(order.fees || 0) !== 0
        || !Number.isFinite(Number(order.reservedCash || 0))) {
        throw new Error('Invalid saved maker order.');
      }
    }
    const reserved = this.reservedCash();
    if (reserved > Number(account.cash) + 0.01) {
      throw new Error('Saved maker orders reserve more than available paper cash.');
    }
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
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
      ordersStatus: schedule?.ordersStatus || 'WAITING_FOR_MARKET',
      selectedSide: schedule?.selectedSide || schedule?.incomingSignal?.side || null,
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
        noFees: true,
      },
      marketStream: this.marketStreamStatus,
      lastTradePrices: this.lastTradePrices,
      previousPreWindowSide: this.previousPreWindowSide,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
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
BtcPrewindowLadderBot.WINDOW_MS = WINDOW_MS;
BtcPrewindowLadderBot.PREWINDOW_MS = PREWINDOW_MS;
BtcPrewindowLadderBot.RUNGS = RUNGS;
BtcPrewindowLadderBot.activeOrder = activeOrder;

module.exports = BtcPrewindowLadderBot;
