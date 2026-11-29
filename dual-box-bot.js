'use strict';

const { ProbabilityBot } = require('./probability-bot');
const { CalibratedBot, quote } = require('./calibrated-bot');

const SIDES = ['UP', 'DOWN'];
const EPS = 1e-6;
const LIMIT_PRICE = 0.45;
const BASE_SHARES = 100;
const BASE_ORDER_VALUE = LIMIT_PRICE * BASE_SHARES;
const LATENCY_MS = 500;
const WINDOWS_PER_REVIEW = 10;
const WINDOW_MS = 300_000;
const MAKER_WEIGHTED_VOLUME_RATES = [
  [10_000_000, 0.15], [4_000_000, 0.10], [1_000_000, 0.07], [200_000, 0.03],
];
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-dual-box-maker-adaptive-v8',
  name: 'BTC 5m · Dual-box resting maker',
  version: 8,
  mode: 'PAPER',
  timeframes: ['5m'],
  limitPrice: LIMIT_PRICE,
  baseShares: BASE_SHARES,
  baseOrderValue: BASE_ORDER_VALUE,
  submissionLatencyMs: LATENCY_MS,
  reviewWindows: WINDOWS_PER_REVIEW,
  takeProfitBid: 0.99,
  takeProfitAccountingPrice: 1,
  stopLossBid: 0.01,
  fees: 'Paper fees are zero on entries and exits, per user instruction.',
  rebate: 'Estimated standard Polymarket maker rebates from this bot’s simulated rolling 30-day weighted volume only; actual eligibility and campaigns are not verified.',
  execution: 'Paper-only post-only resting buy limits at $0.45. Fills require public seller-initiated trades after queue-ahead depletion; quote touches alone never fill.',
  adaptation: 'Review the last 10 fully resolved windows. If one box is positive and the other negative, pause the profitable box for the next block and set the losing box order value to $45 plus winner-block profit divided by 10.',
  warning: 'Paper simulation only. Public trades and aggregate books cannot reveal exact private queue position. Simulated maker fills are estimates, not guaranteed execution or profitability.',
});

const finite = x => typeof x === 'number' && Number.isFinite(x);
const round = (x, digits = 8) => Number(Number(x).toFixed(digits));
const defaultBox = () => ({ baseOrderValue: BASE_ORDER_VALUE, orderValue: BASE_ORDER_VALUE,
  paused: false, cumulativePnl: 0, totalMakerRebateEstimate: 0 });
const standardRebateRate = weightedVolume => {
  for (const [threshold, rate] of MAKER_WEIGHTED_VOLUME_RATES) if (weightedVolume >= threshold) return rate;
  return 0;
};
const toMillis = value => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
};
const terminalOrder = status => ['FILLED', 'EXPIRED', 'POST_ONLY_REJECTED', 'SKIPPED_CASH',
  'SKIPPED_STALE_BOOK', 'PAUSED', 'SKIPPED_LATE_START', 'CANCELLED_RESTART'].includes(status);

class DualBoxBot extends ProbabilityBot {
  constructor(options = {}) {
    super(options);
    this.boxState = { UP: defaultBox(), DOWN: defaultBox() };
    this.boxWindows = {};
    this.boxResults = [];
    this.lastReview = null;
    this.reviewHistory = [];
    this.makerVolumeEvents = [];
    this.tradeEventIds = new Set();
    this.marketStream = null;
    this.marketStreamKey = null;
    this.marketStreamStatus = 'WAITING';
    this.marketStreamError = null;
    this.placementTimers = new Map();
    this.prefetchedMarkets = new Map();
    this.prefetchPromises = new Map();
    this.startedAt = this.now();
    this.processedMakerTradeCount = 0;
    this.rejectedMakerTradeCount = 0;
  }

  start() {
    this.startedAt = this.now();
    CalibratedBot.prototype.start.call(this);
  }

  stop() {
    for (const timer of this.placementTimers.values()) clearTimeout(timer);
    this.placementTimers.clear();
    this.marketStream?.close?.();
    this.marketStream = null;
    this.marketStreamKey = null;
    super.stop();
  }

  async refresh(tf, now) {
    const r = this.records[tf], duration = parseInt(tf, 10) * 60_000;
    const start = Math.floor(now / duration) * duration;
    if (r.targetStart !== start) {
      r.targetStart = start; r.market = null; r.quotes = {};
      r.pending = null; r.nextLookup = 0; r.status = 'Discovering current market';
    }
    if (!r.market && now >= r.nextLookup) {
      r.nextLookup = now + 3000;
      r.market = this.prefetchedMarkets.get(start) || await this.data.getBtcMarket(start, duration);
      this.prefetchedMarkets.delete(start);
      if (r.market && (r.market.start !== start || r.market.end !== start + duration)) {
        r.market = null; throw new Error('Market discovery returned wrong window');
      }
    }
    if (!r.market) return;
    const market = r.market;
    this.ensureMarketStream(market);
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      r.status = 'Market not accepting orders'; r.pending = null;
      this.ensureMarketStream(market);
      return;
    }
    await Promise.all(SIDES.map(async side => {
      // WebSocket is primary; HTTP only seeds missing books or recovers stale feeds.
      if (this.fresh(r.quotes[side], market, side, this.now())) return;
      try {
        const book = await this.data.getBook(market.tokens[side]);
        if (r.market !== market || this.now() >= market.end || this.now() < market.start) return;
        const next = quote(book, market, side, this.now());
        if (!r.quotes[side] || next.exchangeAt >= r.quotes[side].exchangeAt) r.quotes[side] = next;
      } catch (error) {
        r.status = error.message;
      }
    }));
    for (const position of this.accounts[tf].positions) {
      if (position.marketId === market.id && position.windowStart === market.start) {
        position.mark = this.mark(position, r.quotes[position.side], now);
      }
    }
    this.ensureMarketStream(market);
    this.consider(tf, this.now());
    if (now >= market.end - 15_000) void this.prefetchMarket(market.end, duration);
  }

  async prefetchMarket(start, duration) {
    if (this.prefetchedMarkets.has(start) || this.prefetchPromises.has(start)) return;
    const promise = this.data.getBtcMarket(start, duration).then(market => {
      if (market && market.start === start && market.end === start + duration) this.prefetchedMarkets.set(start, market);
    }).catch(() => {}).finally(() => this.prefetchPromises.delete(start));
    this.prefetchPromises.set(start, promise);
    await promise;
  }

  ensureMarketStream(market) {
    const key = `${market.id}:${market.start}:${market.tokens.UP}:${market.tokens.DOWN}`;
    if (this.marketStreamKey === key) return;
    this.marketStream?.close?.();
    this.marketStream = null; this.marketStreamKey = key; this.marketStreamStatus = 'CONNECTING';
    this.marketStreamError = null;
    if (typeof this.data.connectMarketStream !== 'function') {
      this.marketStreamStatus = 'UNAVAILABLE'; return;
    }
    try {
      this.marketStream = this.data.connectMarketStream([market.tokens.UP, market.tokens.DOWN], {
        onMessage: message => { if (this.marketStreamKey === key) this.handleMarketMessage(message); },
        onStatus: status => {
          if (this.marketStreamKey !== key) return;
          this.marketStreamStatus = String(status?.status || 'UNKNOWN').toUpperCase();
          this.marketStreamError = status?.error || null;
        },
      });
    } catch (error) {
      this.marketStreamStatus = 'ERROR';
      this.marketStreamError = String(error?.message || 'Market stream failed.');
    }
  }

  windowFor(market) {
    const key = String(market.start);
    if (this.boxWindows[key]) return this.boxWindows[key];
    const window = { windowStart: market.start, windowEnd: market.end,
      marketId: String(market.id), marketSlug: market.slug, orders: {}, skippedLate: false, completed: false };
    const tooLateToStart = this.now() > market.start + 10_000;
    for (const side of SIDES) {
      const box = this.boxState[side];
      const requestedShares = round(box.orderValue / LIMIT_PRICE, 6);
      window.orders[side] = {
        id: `box-${market.start}-${side}`,
        strategyId: STRATEGY.id,
        side, marketId: String(market.id), marketSlug: market.slug,
        windowStart: market.start, windowEnd: market.end,
        limitPrice: LIMIT_PRICE, orderValue: box.orderValue,
        requestedShares, remainingShares: requestedShares, filledShares: 0,
        status: tooLateToStart ? 'SKIPPED_LATE_START' : box.paused ? 'PAUSED' : 'SCHEDULED',
        reason: tooLateToStart ? 'Bot started after this market window opened; orders begin next window.'
          : box.paused ? 'This box is paused for the current 10-window review block.' : 'Waiting for 500 ms submission latency.',
        queueAheadShares: null, queueHigherVisible: null, reservedCash: 0,
        requestedAt: null, placedAt: null, lastFillAt: null,
      };
    }
    window.skippedLate = tooLateToStart;
    this.boxWindows[key] = window;
    if (!tooLateToStart) this.schedulePlacement(window, this.now());
    this.dirty = true;
    return window;
  }

  schedulePlacement(window, now) {
    const key = String(window.windowStart);
    if (this.placementTimers.has(key) || window.completed) return;
    const scheduled = Object.values(window.orders).some(order => order.status === 'SCHEDULED');
    if (!scheduled) return;
    const delay = LATENCY_MS;
    for (const order of Object.values(window.orders)) {
      if (order.status === 'SCHEDULED') { order.requestedAt = now; order.dueAt = now + delay; }
    }
    const timer = setTimeout(() => {
      this.placementTimers.delete(key);
      this.activateWindowOrders(window.windowStart);
    }, delay);
    timer.unref?.();
    this.placementTimers.set(key, timer);
  }

  activateWindowOrders(windowStart) {
    const r = this.records['5m'], market = r.market;
    const window = this.boxWindows[String(windowStart)];
    const now = this.now();
    if (!window || !market || market.start !== windowStart || now >= window.windowEnd || now < windowStart) return;
    const a = this.accounts['5m'];
    for (const side of SIDES) {
      const order = window.orders[side];
      if (order.status !== 'SCHEDULED') continue;
      if (now < order.dueAt) continue;
      const q = r.quotes[side];
      if (!this.fresh(q, market, side, now) || !finite(q.bestAsk) || !Array.isArray(q.bids)) {
        order.status = 'SKIPPED_STALE_BOOK'; order.reason = 'No fresh matching book after the 500 ms submission delay.';
        continue;
      }
      if (q.bestAsk <= LIMIT_PRICE) {
        order.status = 'POST_ONLY_REJECTED';
        order.reason = 'Post-only $0.45 buy would cross the current ask; no taker fill or rebate is assumed.';
        continue;
      }
      const reserved = this.reservedOrderCash();
      if (a.cash - reserved + EPS < order.orderValue) {
        order.status = 'SKIPPED_CASH'; order.reason = 'Insufficient unreserved paper cash for the box order.';
        continue;
      }
      const eligible = q.bids.filter(level => level.price >= LIMIT_PRICE - EPS);
      order.queueAheadShares = round(eligible.reduce((sum, level) => sum + level.size, 0));
      order.queueHigherVisible = round(eligible.filter(level => level.price > LIMIT_PRICE + EPS)
        .reduce((sum, level) => sum + level.size, 0));
      order.status = 'RESTING';
      order.placedAt = now;
      order.reservedCash = round(order.remainingShares * LIMIT_PRICE);
      order.reason = 'Resting post-only at $0.45; public seller trades must clear estimated queue ahead.';
      this.log(`${side} box posted ${order.requestedShares} shares at $0.45 after ${LATENCY_MS} ms latency.`, {
        type: 'BOX_LIMIT_PLACED', side, now,
      });
    }
    this.dirty = true;
    this.consider('5m', now);
  }

  reservedOrderCash() {
    return Object.values(this.boxWindows).reduce((sum, window) => sum
      + Object.values(window.orders).filter(order => ['RESTING', 'PARTIAL'].includes(order.status))
        .reduce((inner, order) => inner + order.reservedCash, 0), 0);
  }

  handleMarketMessage(message) {
    for (const event of Array.isArray(message) ? message : [message]) {
      if (!event || typeof event !== 'object') continue;
      const type = event.event_type || event.eventType || event.type;
      const payload = event.payload || event;
      if (type === 'book') this.applyBookMessage(payload);
      else if (type === 'price_change') this.applyPriceChangeMessage(payload);
      else if (type === 'best_bid_ask') this.applyBestBidAskMessage(payload);
      else if (type === 'last_trade_price') this.handleMakerTrade(payload);
    }
  }

  sideForToken(token) {
    const market = this.records['5m'].market;
    if (!market || token == null) return null;
    if (String(token) === String(market.tokens.UP)) return 'UP';
    if (String(token) === String(market.tokens.DOWN)) return 'DOWN';
    return null;
  }

  applyBookMessage(payload) {
    const side = this.sideForToken(payload.asset_id || payload.assetId);
    const market = this.records['5m'].market;
    if (!side || !market) return;
    const now = this.now(), timestamp = toMillis(payload.timestamp) || now;
    const bids = payload.bids || payload.buys || [];
    const asks = payload.asks || payload.sells || [];
    try {
      if (timestamp < (this.records['5m'].quotes[side]?.exchangeAt || 0)) return;
      this.records['5m'].quotes[side] = quote({
        asset_id: market.tokens[side], timestamp,
        bids: bids.map(level => ({ price: String(level.price), size: String(level.size) })),
        asks: asks.map(level => ({ price: String(level.price), size: String(level.size) })),
      }, market, side, now);
      this.updateQueueFromBook(side, this.records['5m'].quotes[side]);
      this.consider('5m', now);
    } catch (error) {
      this.records['5m'].status = `WebSocket book ignored: ${error.message}`;
    }
  }

  applyPriceChangeMessage(payload) {
    const market = this.records['5m'].market;
    if (!market) return;
    const changes = payload.price_changes || payload.priceChanges || [payload];
    const bySide = new Map();
    for (const change of changes) {
      const side = this.sideForToken(change.asset_id || change.assetId);
      if (!side) continue;
      const current = bySide.get(side) || this.records['5m'].quotes[side];
      if (!current) continue;
      if ((toMillis(payload.timestamp) || 0) < (current.exchangeAt || 0)) continue;
      const isBid = String(change.side).toUpperCase() === 'BUY';
      const levels = (isBid ? current.bids : current.asks).map(level => ({ ...level }));
      const price = Number(change.price), size = Number(change.size);
      if (!finite(price) || !finite(size) || price <= 0 || price >= 1 || size < 0) continue;
      const index = levels.findIndex(level => Math.abs(level.price - price) < 1e-8);
      if (size === 0) { if (index >= 0) levels.splice(index, 1); }
      else if (index >= 0) levels[index].size = size;
      else levels.push({ price, size });
      levels.sort((a, b) => isBid ? b.price - a.price : a.price - b.price);
      const next = { ...current, [isBid ? 'bids' : 'asks']: levels };
      bySide.set(side, next);
    }
    const now = this.now(), timestamp = toMillis(payload.timestamp) || now;
    for (const [side, book] of bySide) {
      try {
        this.records['5m'].quotes[side] = quote({
          asset_id: market.tokens[side], timestamp,
          bids: book.bids.map(level => ({ price: String(level.price), size: String(level.size) })),
          asks: book.asks.map(level => ({ price: String(level.price), size: String(level.size) })),
        }, market, side, now);
        this.updateQueueFromBook(side, this.records['5m'].quotes[side]);
      } catch (_) {}
    }
    this.consider('5m', now);
  }

  applyBestBidAskMessage(payload) {
    const side = this.sideForToken(payload.asset_id || payload.assetId);
    const current = side && this.records['5m'].quotes[side];
    if (!current) return;
    const now = this.now();
    const bid = payload.best_bid ?? payload.bestBid;
    const ask = payload.best_ask ?? payload.bestAsk;
    // Top-of-book messages carry no depth. Never make an old full-depth book look fresh.
    // book/price_change events drive executable marks, fills and exits.
    this.lastTopOfBook = { side, bid, ask, at: now, exchangeAt: toMillis(payload.timestamp) };
  }

  updateQueueFromBook(side, q) {
    for (const window of Object.values(this.boxWindows)) {
      const order = window.orders?.[side];
      if (!order || !['RESTING', 'PARTIAL'].includes(order.status) || order.placedAt == null) continue;
      const highNow = q.bids.filter(level => level.price > order.limitPrice + EPS)
        .reduce((sum, level) => sum + level.size, 0);
      const highIncrease = Math.max(0, highNow - (order.queueHigherVisible || 0));
      if (highIncrease > 0) {
        order.queueAheadShares = round((order.queueAheadShares || 0) + highIncrease);
        order.queueHigherVisible = round(highNow);
        order.reason = 'Resting; estimated queue ahead increased when higher-priced bids joined.';
        this.dirty = true;
      }
      order.queueHigherVisible = round(highNow);
    }
  }

  handleMakerTrade(event) {
    const side = this.sideForToken(event.asset_id || event.assetId);
    const price = Number(event.price), size = Number(event.size);
    const at = toMillis(event.timestamp);
    const action = String(event.side || '').toUpperCase();
    const key = [event.transaction_hash || event.transactionHash || '', side, at, price, size, action].join(':');
    if (!side || !at || !['BUY', 'SELL'].includes(action) || !finite(price) || !(size > 0)
      || at > this.now() + 1000 || this.now() - at > 10_000 || this.tradeEventIds.has(key)) return;
    this.tradeEventIds.add(key);
    if (this.tradeEventIds.size > 4096) this.tradeEventIds.delete(this.tradeEventIds.values().next().value);
    if (action !== 'SELL') return;
    const window = this.boxWindows[String(this.records['5m'].market?.start)];
    const order = window?.orders?.[side];
    if (!order || !['RESTING', 'PARTIAL'].includes(order.status) || at <= order.placedAt
      || at >= order.windowEnd || this.now() >= order.windowEnd || order.remainingShares <= EPS) return;
    if (price > LIMIT_PRICE + EPS) {
      order.queueAheadShares = round(Math.max(0, (order.queueAheadShares || 0) - size));
      this.dirty = true;
      return;
    }
    let fillable = size;
    if (Math.abs(price - LIMIT_PRICE) <= EPS) {
      const ahead = Math.min(order.queueAheadShares || 0, fillable);
      order.queueAheadShares = round(Math.max(0, (order.queueAheadShares || 0) - ahead));
      fillable = Math.max(0, fillable - ahead);
      if (fillable <= EPS) { this.dirty = true; return; }
    } else {
      // A confirmed seller trade through $0.45 means the resting $0.45 bid was executable first.
      // Keep the paper fill at the submitted limit; never re-mark it to the later lower quote.
      order.queueAheadShares = 0;
    }
    const quantity = Math.min(order.remainingShares, fillable);
    if (quantity > EPS) this.fillMakerOrder(order, quantity, at, { tradePrice: price, tradeSize: size });
  }

  makerVolume30d(now) {
    const cutoff = now - 30 * 24 * 60 * 60 * 1000;
    this.makerVolumeEvents = this.makerVolumeEvents.filter(event => event.at >= cutoff && event.at <= now + 1000);
    return this.makerVolumeEvents.reduce((sum, event) => sum + event.weightedVolume, 0);
  }

  fillMakerOrder(order, quantity, now, trade) {
    const a = this.accounts['5m'], r = this.records['5m'];
    const available = this.makerVolume30d(now);
    const rebateRate = standardRebateRate(available);
    const weightedVolume = quantity * order.limitPrice * (1 - order.limitPrice);
    const feeEquivalent = quantity * 0.05 * order.limitPrice * (1 - order.limitPrice);
    const rebate = feeEquivalent * rebateRate;
    let position = a.positions.find(p => p.boxOrderId === order.id && p.strategyId === STRATEGY.id);
    if (!position) {
      position = {
        id: `dualbox-${order.windowStart}-${order.side}-${++this.tradeSequence}`,
        strategyId: STRATEGY.id, boxOrderId: order.id, boxSide: order.side,
        timeframe: '5m', marketId: order.marketId, marketSlug: order.marketSlug,
        title: r.market?.title || 'BTC Up or Down', tokenId: r.market?.tokens?.[order.side],
        side: order.side, windowStart: order.windowStart, windowEnd: order.windowEnd,
        shares: 0, initialShares: 0, cost: 0, initialCost: 0, entryPrice: LIMIT_PRICE,
        entryFees: 0, fees: 0, exitFees: 0, proceeds: 0, payout: 0, sales: [], fills: [],
        feeRate: 0, feeExponent: 1, makerRebateAccrued: 0,
        openedAt: now, mark: null, status: 'OPEN',
        entryReason: 'Resting post-only $0.45 limit; public seller trades cleared the estimated queue.',
        fillModel: 'maker-limit-at-fixed-price', exitReason: null,
      };
      a.positions.unshift(position);
    }
    const cost = quantity * LIMIT_PRICE;
    position.shares = round(position.shares + quantity, 6);
    position.initialShares = round(position.initialShares + quantity, 6);
    position.cost = round(position.cost + cost, 8);
    position.initialCost = round(position.initialCost + cost, 8);
    position.entryPrice = LIMIT_PRICE;
    position.makerRebateAccrued = round((position.makerRebateAccrued || 0) + rebate, 8);
    position.fills.push({ at: now, price: LIMIT_PRICE, shares: quantity, fee: 0,
      makerRebateEstimate: rebate, makerRebateRate: rebateRate,
      fillReason: trade.tradePrice < LIMIT_PRICE ? 'seller-trade-through' : 'seller-trade-after-queue' });
    a.cash = round(a.cash - cost + rebate, 8);
    order.filledShares = round(order.filledShares + quantity, 6);
    order.remainingShares = round(Math.max(0, order.requestedShares - order.filledShares), 6);
    order.reservedCash = round(order.remainingShares * LIMIT_PRICE, 8);
    order.lastFillAt = now;
    order.status = order.remainingShares <= EPS ? 'FILLED' : 'PARTIAL';
    order.queueAheadShares = round(order.queueAheadShares || 0);
    order.reason = `Filled ${order.filledShares.toFixed(2)}/${order.requestedShares.toFixed(2)} at fixed $0.45; rebate estimate ${(rebateRate * 100).toFixed(0)}% of fee-equivalent.`;
    this.makerVolumeEvents.push({ at: now, side: order.side, windowStart: order.windowStart,
      weightedVolume, feeEquivalent, rebateRate, rebate });
    position.mark = this.mark(position, r.quotes[order.side], now);
    this.boxState[order.side].totalMakerRebateEstimate = round(
      this.boxState[order.side].totalMakerRebateEstimate + rebate, 8);
    this.processedMakerTradeCount++;
    this.dirty = true;
    this.decide(r, 'BOUGHT', `${order.side} maker fill at fixed $0.45; ${quantity.toFixed(2)} shares.`, {
      side: order.side, limitPrice: LIMIT_PRICE, shares: quantity, maker: true,
    });
    this.log(`${order.side} resting maker fill ${quantity.toFixed(2)} shares at $0.45; rebate estimate $${rebate.toFixed(5)}.`, {
      type: 'BOX_MAKER_FILL', side: order.side, now,
    });
  }

  consider(tf, now) {
    const r = this.records[tf], market = r.market, a = this.accounts[tf];
    if (!market || now < market.start || now >= market.end || market.raw?.closed
      || market.raw?.acceptingOrders === false) {
      r.pending = null;
      this.decide(r, 'WAIT', 'Waiting for an open BTC five-minute market.');
      return;
    }
    if (this.manageExits(r, a, now)) return;
    const pendingBlock = Object.values(this.boxWindows).filter(w => !w.skippedLate && !w.reviewed);
    if (!this.boxWindows[String(market.start)] && pendingBlock.length >= WINDOWS_PER_REVIEW) {
      this.decide(r, 'WAIT', 'Ten-window block finished; waiting for all remaining positions to resolve before sizing the next block.');
      return;
    }
    const window = this.windowFor(market);
    this.expireWindowOrders(now);
    const states = SIDES.map(side => window.orders[side]);
    if (states.some(order => order.status === 'SCHEDULED')) this.schedulePlacement(window, now);
    const active = states.filter(order => ['RESTING', 'PARTIAL'].includes(order.status));
    if (active.length) {
      const summary = active.map(order => `${order.side} ${order.status.toLowerCase()} at $0.45; queue ahead ${Number(order.queueAheadShares || 0).toFixed(1)}`).join(' · ');
      this.decide(r, 'WAIT', summary, { makerOrders: active.length });
    } else if (states.every(order => terminalOrder(order.status))) {
      this.decide(r, 'WAIT', states.map(order => `${order.side}: ${order.status.toLowerCase()}`).join(' · '));
    } else {
      this.decide(r, 'WAIT', 'Two independent $0.45 maker orders are waiting for the 500 ms submission point.');
    }
  }

  expireWindowOrders(now) {
    for (const window of Object.values(this.boxWindows)) {
      if (now < window.windowEnd) continue;
      for (const order of Object.values(window.orders)) {
        if (!['RESTING', 'PARTIAL', 'SCHEDULED'].includes(order.status)) continue;
        order.status = 'EXPIRED';
        order.cancelledShares = order.remainingShares;
        order.remainingShares = 0; order.reservedCash = 0; order.cancelledAt = now;
        order.reason = 'Unfilled remainder expired at five-minute window close.';
        this.dirty = true;
      }
    }
  }

  manageExits(r, a, now) {
    // The new simulation treats all entries and exits as fee-free, as requested.
    for (const p of a.positions) p.feeRate = 0;
    return super.manageExits(r, a, now);
  }

  closePaperPosition(p, r, a, now, status) {
    p.closedAt = now; p.status = status; p.payout = p.proceeds;
    p.exitPrice = (p.proceeds + (p.exitFees || 0)) / (p.initialShares || p.shares);
    p.pnl = p.proceeds - p.cost - (p.entryFees || 0) - (p.exitFees || 0) + (p.makerRebateAccrued || 0);
    p.shares = p.initialShares || p.shares; p.mark = null;
    a.positions = a.positions.filter(x => x.id !== p.id); a.history.unshift(p);
    this.dirty = true;
    this.decide(r, 'SOLD', `${p.side} ${status === 'TAKE_PROFIT' ? 'take-profit credited at synthetic $1/share' : 'stop-loss filled at available bids'}; all fees $0; estimated rebate $${(p.makerRebateAccrued || 0).toFixed(4)}; net P&L $${p.pnl.toFixed(2)}.`, { side: p.side });
    this.log(`${p.side} ${status}: net P&L $${p.pnl.toFixed(2)} including estimated rebate.`, {
      type: `BOX_${status}`, side: p.side, now,
    });
  }

  async settle(now) {
    await super.settle(now);
    const a = this.accounts['5m'];
    for (const p of a.history) {
      if (p.strategyId !== this.constructor.STRATEGY.id || p.rebateIncludedInPnl) continue;
      p.pnl = p.payout - p.cost - (p.entryFees || 0) - (p.exitFees || 0) + (p.makerRebateAccrued || 0);
      p.rebateIncludedInPnl = true;
      this.dirty = true;
    }
    this.expireWindowOrders(now);
    this.finalizeWindows(now);
  }

  finalizeWindows(now) {
    const a = this.accounts['5m'];
    for (const window of Object.values(this.boxWindows).sort((x, y) => x.windowStart - y.windowStart)) {
      if (window.completed || window.skippedLate || now < window.windowEnd) continue;
      if (!SIDES.every(side => terminalOrder(window.orders[side].status))) continue;
      const unresolved = a.positions.some(p => p.strategyId === this.constructor.STRATEGY.id && p.windowStart === window.windowStart);
      if (unresolved) continue;
      const pnl = Object.fromEntries(SIDES.map(side => [side, round(a.history
        .filter(p => p.strategyId === this.constructor.STRATEGY.id && p.boxSide === side && p.windowStart === window.windowStart)
        .reduce((sum, p) => sum + (p.pnl || 0), 0), 8)]));
      window.completed = true; window.completedAt = now; window.pnl = pnl;
      this.boxResults.push({ windowStart: window.windowStart, completedAt: now, pnl });
      for (const side of SIDES) this.boxState[side].cumulativePnl = round(this.boxState[side].cumulativePnl + pnl[side], 8);
      this.dirty = true;
    }
    this.reviewCompletedWindows();
  }

  reviewCompletedWindows() {
    const sorted = Object.values(this.boxWindows).filter(window => !window.skippedLate)
      .sort((a, b) => a.windowStart - b.windowStart);
    for (;;) {
      const pendingIndex = sorted.findIndex(window => !window.reviewed);
      if (pendingIndex < 0) return;
      const block = sorted.slice(pendingIndex, pendingIndex + WINDOWS_PER_REVIEW);
      if (block.length < WINDOWS_PER_REVIEW || block.some(window => !window.completed)) return;
      const upPnl = round(block.reduce((sum, window) => sum + window.pnl.UP, 0), 8);
      const downPnl = round(block.reduce((sum, window) => sum + window.pnl.DOWN, 0), 8);
      const previous = this.lastReview;
      let action = 'Both boxes continue at base order value.';
      if (upPnl > 0 && downPnl < 0) {
        this.boxState.UP.paused = true;
        this.boxState.DOWN.paused = false;
        this.boxState.DOWN.orderValue = round(BASE_ORDER_VALUE + upPnl / WINDOWS_PER_REVIEW, 6);
        action = `Pause UP; set DOWN order value to $${this.boxState.DOWN.orderValue.toFixed(2)}.`;
      } else if (downPnl > 0 && upPnl < 0) {
        this.boxState.DOWN.paused = true;
        this.boxState.UP.paused = false;
        this.boxState.UP.orderValue = round(BASE_ORDER_VALUE + downPnl / WINDOWS_PER_REVIEW, 6);
        action = `Pause DOWN; set UP order value to $${this.boxState.UP.orderValue.toFixed(2)}.`;
      } else if (previous?.pausedSide === 'UP' && Math.abs(upPnl) < 1e-8 && downPnl < 0) {
        this.boxState.UP.paused = true; this.boxState.DOWN.paused = false;
        this.boxState.DOWN.orderValue = previous.scaledOrderValue;
        action = `Keep UP paused; continue DOWN at $${this.boxState.DOWN.orderValue.toFixed(2)}.`;
      } else if (previous?.pausedSide === 'DOWN' && Math.abs(downPnl) < 1e-8 && upPnl < 0) {
        this.boxState.DOWN.paused = true; this.boxState.UP.paused = false;
        this.boxState.UP.orderValue = previous.scaledOrderValue;
        action = `Keep DOWN paused; continue UP at $${this.boxState.UP.orderValue.toFixed(2)}.`;
      } else {
        this.boxState.UP.paused = false; this.boxState.DOWN.paused = false;
        this.boxState.UP.orderValue = BASE_ORDER_VALUE; this.boxState.DOWN.orderValue = BASE_ORDER_VALUE;
      }
      for (const window of block) window.reviewed = true;
      const pausedSide = this.boxState.UP.paused ? 'UP' : this.boxState.DOWN.paused ? 'DOWN' : null;
      const scaledSide = pausedSide ? (pausedSide === 'UP' ? 'DOWN' : 'UP') : null;
      this.lastReview = {
        at: this.now(), windowStarts: block.map(window => window.windowStart),
        upPnl, downPnl, action, pausedSide,
        scaledSide, scaledOrderValue: scaledSide ? this.boxState[scaledSide].orderValue : null,
      };
      this.reviewHistory.unshift(this.lastReview);
      this.reviewHistory = this.reviewHistory.slice(0, 100);
      this.log(`10-window review: UP ${upPnl >= 0 ? '+' : ''}$${upPnl.toFixed(2)}, DOWN ${downPnl >= 0 ? '+' : ''}$${downPnl.toFixed(2)}. ${action}`, {
        type: 'BOX_REVIEW', now: this.now(),
      });
      this.dirty = true;
    }
  }

  restoreLedger(saved) {
    const oldId = ProbabilityBot.STRATEGY.id;
    const compatibleOldIds = [oldId, 'invented-btc5m-independent-phases-tpsl-v6'];
    if (saved.strategyId !== this.constructor.STRATEGY.id && !compatibleOldIds.includes(saved.strategyId)) {
      throw new Error('Wrong dual-box paper ledger.');
    }
    const a = saved.accounts?.['5m'];
    if (!a || !Array.isArray(a.positions) || !Array.isArray(a.history) || !Array.isArray(a.equityCurve)
      || a.initialCapital !== 1500 || !Number.isFinite(a.cash) || a.cash < -EPS) {
      throw new Error('Invalid dual-box paper account.');
    }
    const ids = new Set();
    let reconciledCash = 1500;
    for (const p of [...a.positions, ...a.history]) {
      if (!p || !p.id || ids.has(p.id) || !SIDES.includes(p.side)
        || !(p.initialShares > 0) || !finite(p.cost) || p.cost < 0
        || !finite(p.entryFees) || p.entryFees < 0 || !finite(p.proceeds) || p.proceeds < 0
        || !finite(p.exitFees) || p.exitFees < 0
        || !finite(p.feeRate) || p.feeRate < 0 || p.feeRate > 1
        || !finite(p.feeExponent) || p.feeExponent < 0) {
        throw new Error('Invalid or duplicated dual-box position.');
      }
      ids.add(p.id);
      reconciledCash -= p.cost + p.entryFees;
      reconciledCash += a.positions.includes(p) ? p.proceeds : p.payout;
      reconciledCash += p.makerRebateAccrued || 0;
    }
    if (Math.abs(reconciledCash - a.cash) > 0.0001) {
      throw new Error('Dual-box paper ledger cash reconciliation failed.');
    }
    this.accounts = saved.accounts; this.events = saved.events || [];
    this.ledgerReset = saved.ledgerReset || null;
    this.tradeSequence = saved.tradeSequence || 0;
    this.validationSamples = Array.isArray(saved.validationSamples) ? saved.validationSamples : [];
    this.windowSchedules = saved.windowSchedules || {};
    const current = this.records['5m'];
    current.lastExitAt = Math.max(0, ...a.history.map(p => p.closedAt || 0));
    current.entryDepths = saved.entryDepths || {};
    current.exitDepths = saved.exitDepths || {};
    this.boxState = saved.boxState || { UP: defaultBox(), DOWN: defaultBox() };
    this.boxWindows = saved.boxWindows || {};
    this.boxResults = saved.boxResults || [];
    this.lastReview = saved.lastReview || null;
    this.reviewHistory = saved.reviewHistory || (this.lastReview ? [this.lastReview] : []);
    this.makerVolumeEvents = Array.isArray(saved.makerVolumeEvents) ? saved.makerVolumeEvents : [];
    this.processedMakerTradeCount = saved.processedMakerTradeCount || 0;
    this.rejectedMakerTradeCount = saved.rejectedMakerTradeCount || 0;
    for (const side of SIDES) this.boxState[side] = { ...defaultBox(), ...(this.boxState[side] || {}) };
    const r = this.records['5m'];
    for (const window of Object.values(this.boxWindows)) {
      for (const order of Object.values(window.orders || {})) {
        if (['RESTING', 'PARTIAL', 'SCHEDULED'].includes(order.status)) {
          order.status = order.windowEnd <= this.now() ? 'EXPIRED' : 'CANCELLED_RESTART';
          order.cancelledShares = order.remainingShares;
          order.remainingShares = 0; order.reservedCash = 0;
          order.reason = 'Unfilled remainder cancelled on restart; fills during downtime and queue priority are unknown.';
        }
      }
    }
    r.exitDepths = saved.exitDepths || r.exitDepths || {};
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: this.constructor.STRATEGY.id, accounts: this.accounts, events: this.events,
      tradeSequence: this.tradeSequence, entryDepths: this.records['5m'].entryDepths || {},
      exitDepths: this.records['5m'].exitDepths || {}, validationSamples: this.validationSamples,
      ledgerReset: this.ledgerReset, boxState: this.boxState, boxWindows: this.boxWindows,
      boxResults: this.boxResults, lastReview: this.lastReview, reviewHistory: this.reviewHistory,
      makerVolumeEvents: this.makerVolumeEvents, processedMakerTradeCount: this.processedMakerTradeCount,
      rejectedMakerTradeCount: this.rejectedMakerTradeCount, savedAt: this.now(),
    }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try { await write; this.lastSavedAt = this.now(); this.persistenceError = null; }
    catch (error) { this.persistenceError = error.message; throw error; }
  }

  snapshot() {
    const state = super.snapshot(), a = state.accounts['5m'], market = this.records['5m'].market;
    const window = market ? this.boxWindows[String(market.start)] : null;
    const boxes = Object.fromEntries(SIDES.map(side => {
      const positions = a.positions.filter(p => p.strategyId === this.constructor.STRATEGY.id && p.boxSide === side);
      const shares = positions.reduce((sum, p) => sum + p.shares, 0);
      const quoteNow = this.records['5m'].quotes[side];
      const fresh = market && this.fresh(quoteNow, market, side, state.now);
      const order = window?.orders?.[side] || null;
      const box = this.boxState[side];
      return [side, {
        ...box, shares, averageEntryPrice: shares
          ? positions.reduce((sum, p) => sum + p.shares * p.entryPrice, 0) / shares : null,
        openPnl: positions.every(p => p.mark?.value != null)
          ? positions.reduce((sum, p) => sum + (p.mark?.value || 0) + (p.proceeds || 0) - p.cost
            + (p.makerRebateAccrued || 0), 0) : null,
        positionCount: positions.length,
        liveBid: fresh ? quoteNow.bestBid : null, liveAsk: fresh ? quoteNow.bestAsk : null,
        priceAt: fresh ? quoteNow.updatedAt : null,
        currentOrder: order ? { ...order, queueLevelSizes: undefined } : null,
        activeOrders: Object.values(this.boxWindows).filter(w => !w.completed)
          .map(w => w.orders?.[side]).filter(o => o && ['RESTING', 'PARTIAL'].includes(o.status))
          .map(o => ({ windowStart: o.windowStart, status: o.status, remainingShares: o.remainingShares,
            queueAheadShares: o.queueAheadShares, limitPrice: o.limitPrice })),
      }];
    }));
    const volume30d = this.makerVolume30d(state.now);
    const estimatedRebates = this.makerVolumeEvents.reduce((sum, event) => sum + event.rebate, 0);
    return {
      ...state, strategy: { ...STRATEGY }, boxes, currentWindow: market ? {
        title: market.title, start: market.start, end: market.end, status: this.records['5m'].status,
      } : null,
      boxReview: { windowsPerReview: WINDOWS_PER_REVIEW, completedWindows: this.boxResults.length,
        blockCompletedWindows: Object.values(this.boxWindows).filter(w => !w.reviewed && w.completed && !w.skippedLate).length,
        pendingWindows: Object.values(this.boxWindows).filter(w => !w.skippedLate && !w.completed).length,
        last: this.lastReview, recent: this.reviewHistory.slice(0, 10) },
      makerRebate: {
        estimated: true, standardRate: standardRebateRate(volume30d), weightedVolume30d: volume30d,
        estimatedAccruedAllTime: estimatedRebates, feeDebits: 0,
        tierRates: { under200k: 0, '200k': .03, '1m': .07, '4m': .10, '10m': .15 },
        source: 'Polymarket standard public maker-rebate tier table; wallet tier/campaign not verified.',
      },
      marketStream: { status: this.marketStreamStatus, error: this.marketStreamError,
        connected: this.marketStreamStatus === 'CONNECTED',
        processedSellerTrades: this.processedMakerTradeCount,
        skippedEvents: this.rejectedMakerTradeCount },
    };
  }
}

DualBoxBot.STRATEGY = STRATEGY;
DualBoxBot._test = { standardRebateRate, terminalOrder, toMillis };
module.exports = { DualBoxBot, STRATEGY, standardRebateRate };
