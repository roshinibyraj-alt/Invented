'use strict';

const BtcDirectMoveBot = require('./btc-direct-move-bot');
const { quote } = require('./calibrated-bot');
const { buildSampleFeatures } = require('./hf-sample-features');
const {
  modelArtifact,
  predictProbability,
} = require('./hf-sample-lgbm');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'hf-btc5m-sample-model-paper-reset-20261216-v1';
const SIDES = Object.freeze(['UP', 'DOWN']);
const SAMPLE_INTERVAL_MS = 1000;
const HISTORY_LIMIT = 360;
const MAX_TRADE_AGE_MS = 30_000;
const OPEN_DATA_GRACE_MS = 12_000;

const STRATEGY = Object.freeze({
  id: 'hf-btc5m-sample-trained-swing-paper-v1',
  name: 'BTC 5m · sample-trained probability paper prototype',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  source: 'LightGBM prototype retrained from the public sample in philippotiger/btc-5min-polymarket-predictor',
  entryRule: 'Score UP and DOWN independently. On each side’s first midpoint at or below $0.35, buy at the visible ask only if the sample-trained probability of reaching $0.75 before expiry is at least 0.63.',
  sizing: 'Up to $10 notional per side, per 5-minute market; limited by available paper cash and visible ask depth.',
  execution: 'Paper taker buy against visible CLOB asks with the market fee schedule; no live orders.',
  exitRule: 'Hold filled shares to official market settlement. The $0.75 level is a model target only, not a take-profit order.',
  config: Object.freeze({
    midpointTrigger: 0.35,
    targetMidpoint: 0.75,
    probabilityThreshold: 0.63,
    fixedStakeUsd: 10,
    maxEntriesPerSidePerWindow: 1,
    sampleIntervalMs: SAMPLE_INTERVAL_MS,
    featureCount: modelArtifact.feature_cols.length,
  }),
  warning: 'Experimental paper-only model. It was retrained on the repository’s small public sample; its 41-market chronological holdout had 0.642 ROC-AUC and no scores at the 0.63 entry threshold. UP/DOWN mirroring and live feature reconstruction are unvalidated.',
});

function emptyAccount() {
  return {
    initialCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    positions: [],
    history: [],
    equityCurve: [],
  };
}

function normalizeLevels(rows, descending = false) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({ price: Number(row?.price), size: Number(row?.size) }))
    .filter((row) => Number.isFinite(row.price) && row.price > 0 && row.price < 1
      && Number.isFinite(row.size) && row.size > 0)
    .sort((a, b) => descending ? b.price - a.price : a.price - b.price);
}

function normalizeTimestamp(value, fallback) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return fallback;
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

function sideState(previousOpenMid = null) {
  return {
    attempted: false,
    status: 'WAITING_FOR_CHEAP_PRICE',
    openMid: null,
    previousOpenMid,
    points: [],
    trades: [],
    lastSampleBucket: null,
    probability: null,
    lastScoredAt: null,
    signal: false,
    targetReachedAt: null,
    entryPositionId: null,
    features: null,
  };
}

function planTakerBuy(record, side, now, cash, stake) {
  const market = record.market;
  const book = record.quotes?.[side];
  if (!market || !book || now - Number(book.updatedAt) > 3000
    || !Array.isArray(book.asks) || !book.asks.length) return null;

  const feeRate = market.feesEnabled === false ? 0
    : Number(market.feeSchedule?.rate ?? market.takerFeeRate ?? 0.05);
  const feeExponent = market.feesEnabled === false ? 1
    : Number(market.feeSchedule?.exponent ?? 1);
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 1
    || !Number.isFinite(feeExponent) || feeExponent < 0) return null;

  let remainingNotional = Math.min(Number(stake), Number(cash));
  let shares = 0;
  let cost = 0;
  let fees = 0;
  const fills = [];
  for (const level of [...book.asks].sort((a, b) => Number(a.price) - Number(b.price))) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!(price > 0 && price < 1) || !(depth > 0) || !Number.isFinite(depth)) continue;
    const feePerShare = feeRate * Math.pow(price * (1 - price), feeExponent);
    const availableCash = Math.max(0, cash - cost - fees);
    const quantity = Math.min(
      depth,
      remainingNotional / price,
      availableCash / (price + feePerShare),
    );
    if (quantity <= 1e-8) continue;
    const fee = Number((quantity * feePerShare).toFixed(5));
    const fillCost = quantity * price;
    shares += quantity;
    cost += fillCost;
    fees += fee;
    remainingNotional -= fillCost;
    fills.push({ price, shares: quantity, fee, liquidity: 'TAKER', at: now });
    if (remainingNotional <= 1e-6) break;
  }
  if (shares <= 1e-8) return null;
  return {
    shares,
    cost,
    fees,
    fills,
    feeRate,
    feeExponent,
    entryPrice: cost / shares,
    initialShares: shares,
    initialCost: cost,
    notional: cost,
    status: remainingNotional > 0.01 ? 'PARTIALLY_FILLED' : 'FILLED',
    unfilledNotional: Math.max(0, remainingNotional),
  };
}

class HfSampleSwingBot extends BtcDirectMoveBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.windowState = {};
    this.tradeSequence = 0;
    this.marketStream = null;
    this.streamSignature = '';
    this.streamGeneration = 0;
    this.streamBooks = {};
    this.bookSnapshotTokens = new Set();
    this.tokenRefs = new Map();
    this.marketStreamStatus = { status: 'WAITING', error: null };
    this.sampleTimer = null;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.predictProbability = options.predictProbability || predictProbability;
    this.historyResetRequestId = null;
    this.ledgerReset = null;
  }

  start() {
    super.start();
    this.sampleTimer = setInterval(() => {
      if (!this.running) return;
      const now = this.now();
      this.captureSamples(now);
      this.consider('5m', now);
    }, SAMPLE_INTERVAL_MS);
    this.sampleTimer.unref?.();
  }

  stop() {
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    this.sampleTimer = null;
    this.closeMarketStream();
    super.stop();
  }

  async refresh(timeframe, now) {
    await super.refresh(timeframe, now);
    if (timeframe !== '5m') return;
    const market = this.records['5m']?.market;
    if (market) this.syncMarketStream(market);
    this.captureSamples(this.now());
    this.consider('5m', this.now());
  }

  stateFor(windowStart) {
    const start = Number(windowStart);
    const key = String(start);
    if (!this.windowState[key]) {
      const previous = Object.values(this.windowState)
        .filter((state) => Number(state.windowStart) < start)
        .sort((a, b) => Number(b.windowStart) - Number(a.windowStart))[0];
      const previousMid = (side) => previous?.sides?.[side]?.openMid != null
        && Number.isFinite(Number(previous.sides[side].openMid))
        ? Number(previous.sides[side].openMid) : null;
      this.windowState[key] = {
        windowStart: start,
        startedWithMarketOpen: this.now() <= start + OPEN_DATA_GRACE_MS,
        status: 'COLLECTING_MARKET_DATA',
        lastSignalSide: null,
        sides: {
          UP: sideState(previousMid('UP')),
          DOWN: sideState(previousMid('DOWN')),
        },
        decision: {
          at: this.now(),
          status: 'COLLECTING_MARKET_DATA',
          reason: 'Waiting for a complete current-window price and book sample.',
        },
      };
      const keep = Object.keys(this.windowState)
        .map(Number).sort((a, b) => b - a).slice(0, 3);
      for (const oldKey of Object.keys(this.windowState)) {
        if (!keep.includes(Number(oldKey))) delete this.windowState[oldKey];
      }
    }
    return this.windowState[key];
  }

  currentBtcHistory(market, now) {
    const points = (Array.isArray(this.btcFeed.priceHistory) ? this.btcFeed.priceHistory : [])
      .filter((point) => Number(point.at) >= Number(market.start) - 30_000
        && Number(point.at) <= now && Number(point.price) > 0)
      .map((point) => ({ at: Number(point.at), price: Number(point.price) }))
      .sort((a, b) => a.at - b.at);
    const latest = points.at(-1);
    if (this.btcFeed.price > 0 && now - Number(this.btcFeed.tickAt) <= 5000
      && (!latest || latest.at < Number(this.btcFeed.tickAt))) {
      points.push({ at: Number(this.btcFeed.tickAt), price: Number(this.btcFeed.price) });
    }
    return points;
  }

  captureSamples(now) {
    const record = this.records['5m'];
    const market = record?.market;
    if (!market || now < Number(market.start) || now >= Number(market.end)) return;
    const state = this.stateFor(market.start);
    const btcPoints = this.currentBtcHistory(market, now);
    const candle = this.btcFeed.currentCandle;
    if (!(Number(state.btcOpenPrice) > 0)) {
      if (Number(candle?.start) === Number(market.start) && Number(candle.open) > 0) {
        state.btcOpenPrice = Number(candle.open);
      } else {
        const first = btcPoints.find((point) => point.at >= Number(market.start));
        if (first) state.btcOpenPrice = first.price;
      }
    }
    for (const side of SIDES) {
      const book = record.quotes?.[side];
      const sideData = state.sides[side];
      if (!this.bookSnapshotTokens.has(String(market.tokens[side]))) continue;
      if (!book || now - Number(book.updatedAt) > 3000
        || book.tokenId !== market.tokens[side]
        || book.bestBid == null || book.bestAsk == null) continue;
      const bucket = Math.floor(now / 1000);
      if (sideData.lastSampleBucket === bucket) continue;
      const midpoint = (Number(book.bestBid) + Number(book.bestAsk)) / 2;
      if (!(midpoint > 0 && midpoint < 1)) continue;
      if (sideData.openMid == null || !Number.isFinite(Number(sideData.openMid))) {
        if (sideData.points.length === 0 && now > Number(market.start) + OPEN_DATA_GRACE_MS) {
          state.startedWithMarketOpen = false;
        }
        sideData.openMid = midpoint;
      }
      const firstTick = sideData.points.length === 0
        && state.startedWithMarketOpen
        && now <= Number(market.start) + OPEN_DATA_GRACE_MS;
      const point = {
        at: now,
        mid: midpoint,
        bestBid: Number(book.bestBid),
        bestAsk: Number(book.bestAsk),
        bids: (book.bids || []).slice(0, 5).map((level) => ({ price: Number(level.price), size: Number(level.size) })),
        asks: (book.asks || []).slice(0, 5).map((level) => ({ price: Number(level.price), size: Number(level.size) })),
        btcPrice: btcPoints.at(-1)?.price ?? null,
        isFirstTick: firstTick,
      };
      sideData.points.push(point);
      sideData.points = sideData.points.slice(-HISTORY_LIMIT);
      sideData.lastSampleBucket = bucket;
      sideData.isFirstTick = sideData.isFirstTick || firstTick;
      sideData.trades = (sideData.trades || [])
        .filter((trade) => now - Number(trade.at) <= MAX_TRADE_AGE_MS)
        .slice(-5000);
      if (midpoint >= STRATEGY.config.targetMidpoint && !sideData.targetReachedAt) {
        sideData.targetReachedAt = now;
        this.log(`${side} midpoint first reached $${STRATEGY.config.targetMidpoint.toFixed(2)}; this is a model target marker, not an exit.`);
        for (const position of this.accounts['5m'].positions) {
          if (position.windowStart === Number(market.start) && position.side === side) {
            position.modelTargetReachedAt = now;
            position.modelTargetReached = true;
          }
        }
        this.dirty = true;
      }
    }
  }

  syncMarketStream(market) {
    const tokens = SIDES.map((side) => String(market.tokens?.[side] || '')).filter(Boolean);
    const signature = `${market.start}|${tokens.slice().sort().join('|')}`;
    if (signature === this.streamSignature) return;
    this.closeMarketStream();
    this.streamSignature = signature;
    this.streamBooks = Object.fromEntries(SIDES.map((side) => [side, { bids: [], asks: [] }]));
    this.bookSnapshotTokens.clear();
    this.tokenRefs.clear();
    for (const side of SIDES) {
      const tokenId = String(market.tokens?.[side] || '');
      if (tokenId) this.tokenRefs.set(tokenId, side);
    }
    if (!tokens.length || typeof this.data.connectMarketStream !== 'function') {
      this.marketStreamStatus = {
        status: tokens.length ? 'ERROR' : 'WAITING',
        error: tokens.length ? 'CLOB market WebSocket is unavailable; REST books remain active.' : null,
      };
      return;
    }
    const generation = this.streamGeneration;
    this.marketStreamStatus = { status: 'CONNECTING', error: null };
    try {
      this.marketStream = this.data.connectMarketStream(tokens, {
        WebSocketImpl: this.WebSocketImpl,
        heartbeatMs: 10_000,
        reconnectMinMs: 1_000,
        reconnectMaxMs: 15_000,
        onStatus: (update) => {
          if (generation !== this.streamGeneration) return;
          if (update.status === 'CONNECTED') this.bookSnapshotTokens.clear();
          this.marketStreamStatus = {
            ...update,
            lastMessageAt: update.heartbeat ? this.now() : this.marketStreamStatus.lastMessageAt,
            error: update.error || null,
          };
        },
        onMessage: (message) => {
          if (generation === this.streamGeneration) this.handleMarketMessage(message);
        },
      });
    } catch (error) {
      this.marketStreamStatus = { status: 'ERROR', error: error?.message || 'Could not start CLOB market stream.' };
    }
  }

  closeMarketStream() {
    this.streamGeneration += 1;
    try { this.marketStream?.close?.(); } catch (_) {}
    this.marketStream = null;
    this.streamSignature = '';
    this.bookSnapshotTokens.clear();
    this.tokenRefs.clear();
  }

  handleMarketMessage(message) {
    if (Array.isArray(message)) {
      for (const item of message) this.handleMarketMessage(item);
      return;
    }
    if (!message || typeof message !== 'object') return;
    const record = this.records['5m'];
    const market = record?.market;
    if (!market) return;
    const now = this.now();
    const eventAt = normalizeTimestamp(message.timestamp, now);
    if (eventAt < Number(market.start) || eventAt >= Number(market.end)
      || eventAt > now + 1000 || now - eventAt > MAX_TRADE_AGE_MS) return;
    const type = String(message.event_type || message.eventType || '').toLowerCase();
    if (type === 'last_trade_price') {
      const tokenId = String(message.asset_id || message.assetId || '');
      const side = this.tokenRefs.get(tokenId);
      const tradeSide = String(message.side || '').toUpperCase();
      const shares = Number(message.size);
      const price = Number(message.price);
      if (!side || !['BUY', 'SELL'].includes(tradeSide)
        || !(shares > 0) || !(price > 0 && price < 1)) return;
      const state = this.stateFor(market.start);
      const trades = state.sides[side].trades;
      trades.push({ at: eventAt, action: tradeSide, shares, price });
      state.sides[side].trades = trades.slice(-5000);
      this.marketStreamStatus.lastMessageAt = now;
      return;
    }

    const applyBook = (tokenId, timestamp) => {
      const side = this.tokenRefs.get(String(tokenId));
      if (!side || String(market.tokens?.[side]) !== String(tokenId)) return;
      try {
        const book = this.streamBooks[side];
        const next = quote({
          asset_id: tokenId,
          timestamp,
          bids: book.bids,
          asks: book.asks,
        }, market, side, now);
        record.quotes[side] = next;
        record.status = 'Live Polymarket CLOB book updates';
        this.marketStreamStatus.lastMessageAt = now;
        this.captureSamples(now);
        this.consider('5m', now);
        this.dirty = true;
      } catch (error) {
        record.status = error.message;
      }
    };

    if (type === 'book') {
      const tokenId = String(message.asset_id || message.assetId || '');
      const side = this.tokenRefs.get(tokenId);
      if (!side) return;
      this.streamBooks[side] = {
        bids: normalizeLevels(message.bids, true),
        asks: normalizeLevels(message.asks),
      };
      this.bookSnapshotTokens.add(tokenId);
      applyBook(tokenId, eventAt);
      return;
    }
    if (type === 'price_change' || type === 'price_changes') {
      const changes = Array.isArray(message.price_changes) ? message.price_changes : [message];
      for (const change of changes) {
        const tokenId = String(change?.asset_id || change?.assetId || message.asset_id || message.assetId || '');
        const side = this.tokenRefs.get(tokenId);
        if (!side || !this.bookSnapshotTokens.has(tokenId)) continue;
        const book = this.streamBooks[side];
        const bookSide = String(change?.side || '').toUpperCase();
        const levels = bookSide === 'BUY' ? book.bids : bookSide === 'SELL' ? book.asks : null;
        const price = Number(change?.price);
        const size = Number(change?.size);
        if (!levels || !(price > 0 && price < 1) || !Number.isFinite(size) || size < 0) continue;
        const existing = levels.find((level) => Math.abs(level.price - price) < 1e-9);
        if (size <= 1e-9) {
          if (existing) levels.splice(levels.indexOf(existing), 1);
        } else if (existing) {
          existing.size = size;
        } else {
          levels.push({ price, size });
        }
        levels.sort((a, b) => bookSide === 'BUY' ? b.price - a.price : a.price - b.price);
        applyBook(tokenId, eventAt);
      }
    }
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)) {
      if (record) record.status = 'Waiting for current BTC 5-minute market';
      return;
    }
    const state = this.stateFor(market.start);
    this.captureSamples(now);
    const account = this.accounts['5m'];
    const elapsed = Math.max(0, (now - Number(market.start)) / 1000);
    const remaining = Math.max(0, (Number(market.end) - now) / 1000);

    if (now >= Number(market.end)) {
      this.setDecision(state, 'WINDOW_CLOSED', 'Window ended; filled positions remain open to official settlement.');
      record.status = 'Window closed; holding to settlement';
      return;
    }
    if (!state.startedWithMarketOpen) {
      this.setDecision(state, 'WAITING_FOR_NEXT_WINDOW',
        'This service joined after the market opened, so it will wait for a complete window before using open-relative model features.');
      record.status = 'Waiting for next full window';
      return;
    }

    const btcPoints = this.currentBtcHistory(market, now);
    const latestBtc = btcPoints.at(-1);
    const btcReady = Number(state.btcOpenPrice) > 0 && latestBtc
      && now >= Number(latestBtc.at) && now - Number(latestBtc.at) <= 5000;
    for (const side of SIDES) {
      const book = record.quotes?.[side];
      const sideData = state.sides[side];
      if (!this.bookSnapshotTokens.has(String(market.tokens[side]))) {
        sideData.status = 'WAITING_FOR_CLOB_STREAM';
        continue;
      }
      if (!btcReady) {
        sideData.status = 'WAITING_FOR_BTC_REFERENCE';
        continue;
      }
      const midpoint = book?.bestBid != null && book?.bestAsk != null
        ? (Number(book.bestBid) + Number(book.bestAsk)) / 2 : null;
      const fresh = book && now >= Number(book.updatedAt) && now - Number(book.updatedAt) <= 3000
        && book.tokenId === market.tokens[side] && midpoint > 0 && midpoint < 1;
      if (!fresh) {
        sideData.status = 'WAITING_FOR_FRESH_BOOK';
        continue;
      }
      const features = buildSampleFeatures({
        side,
        market,
        quote: book,
        points: sideData.points,
        trades: sideData.trades,
        btcPoints,
        btcOpen: state.btcOpenPrice,
        openMid: sideData.openMid,
        previousOpenMid: sideData.previousOpenMid,
        isFirstTick: sideData.isFirstTick,
        now,
      });
      if (!features) {
        sideData.status = 'WAITING_FOR_FEATURES';
        continue;
      }
      const probability = this.predictProbability(features);
      sideData.probability = probability;
      sideData.lastScoredAt = now;
      sideData.midpoint = midpoint;
      sideData.features = features;
      if (midpoint >= STRATEGY.config.targetMidpoint && !sideData.targetReachedAt) {
        sideData.targetReachedAt = now;
        this.log(`${side} midpoint first reached $${STRATEGY.config.targetMidpoint.toFixed(2)}; target marker only, no exit.`);
      }
      if (sideData.attempted || midpoint > STRATEGY.config.midpointTrigger) {
        sideData.status = sideData.attempted
          ? (sideData.signal ? 'ENTRY_USED' : 'NO_SIGNAL')
          : 'WAITING_FOR_CHEAP_PRICE';
        continue;
      }

      sideData.attempted = true;
      if (probability < STRATEGY.config.probabilityThreshold) {
        sideData.signal = false;
        sideData.status = 'BELOW_PROBABILITY_THRESHOLD';
        this.setDecision(state, 'BELOW_PROBABILITY_THRESHOLD',
          `${side} first reached midpoint $${midpoint.toFixed(3)}, but its model probability ${(probability * 100).toFixed(1)}% is below the 63% threshold.`,
          { side, midpoint, probability });
        continue;
      }

      const plan = planTakerBuy(record, side, now, account.cash, STRATEGY.config.fixedStakeUsd);
      if (!plan) {
        sideData.signal = true;
        sideData.status = 'NO_EXECUTABLE_ASK';
        this.setDecision(state, 'NO_EXECUTABLE_ASK',
          `${side} passed the model threshold, but no valid visible ask depth and fee schedule were available for the paper taker buy.`,
          { side, midpoint, probability });
        continue;
      }
      const position = {
        id: `hf5m-${market.start}-${side}-${++this.tradeSequence}`,
        strategyId: STRATEGY.id,
        timeframe: '5m',
        marketId: market.id,
        marketSlug: market.slug,
        title: market.title,
        tokenId: market.tokens[side],
        side,
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        ...plan,
        entryFees: plan.fees,
        exitFees: 0,
        proceeds: 0,
        sales: [],
        openedAt: now,
        mark: null,
        status: plan.status,
        signalProbability: probability,
        signalThreshold: STRATEGY.config.probabilityThreshold,
        signalTriggerMidpoint: midpoint,
        targetLevel: STRATEGY.config.targetMidpoint,
        modelTargetReached: false,
        modelTargetReachedAt: null,
        signalReason: `${side} midpoint first reached $${midpoint.toFixed(3)} with sample-model probability ${(probability * 100).toFixed(1)}% for touching $0.75 before expiry.`,
      };
      account.cash -= plan.cost + plan.fees;
      position.mark = this.mark(position, book, now);
      account.positions.unshift(position);
      sideData.entryPositionId = position.id;
      sideData.signal = true;
      sideData.status = plan.status;
      state.lastSignalSide = state.lastSignalSide && state.lastSignalSide !== side
        ? 'BOTH' : side;
      this.setDecision(state, 'FILLED',
        `${side} passed the sample-model threshold; paper taker buy filled at visible asks and will be held to settlement.`,
        { side, midpoint, probability, shares: plan.shares, entryPrice: plan.entryPrice, fees: plan.fees });
      record.status = 'Paper entry filled; holding to official settlement';
      this.log(`5m ${side}: ${plan.shares.toFixed(4)} shares at $${plan.entryPrice.toFixed(4)}; probability ${(probability * 100).toFixed(1)}%, $${plan.fees.toFixed(4)} taker fees.`);
    }
  }

  async settle(now) {
    const history = this.accounts['5m'].history;
    const before = new Set(history.map((position) => position.id));
    await super.settle(now);
    const newlyResolved = history.filter((position) => !before.has(position.id));
    for (const position of newlyResolved) {
      const state = this.windowState[String(position.windowStart)];
      const reachedAt = state?.sides?.[position.side]?.targetReachedAt || null;
      position.modelTargetReachedAt = reachedAt;
      position.modelTargetReached = reachedAt != null;
      position.settlementWinner = position.winner || null;
      this.dirty = true;
    }
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowState = {};
    this.tradeSequence = 0;
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: savedLedger?.accounts?.['5m']?.history?.length || 0,
      archivedOpen: savedLedger?.accounts?.['5m']?.positions?.length || 0,
      reason: 'User approved the sample-trained probability prototype and a fresh $5,000 paper ledger.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Prior ledger archived; started the experimental sample-trained BTC paper model with $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || account.initialCapital !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < 0
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid sample-trained BTC paper ledger.');
    }
    let expectedCash = STARTING_CAPITAL;
    const ids = new Set();
    for (const position of [...account.positions, ...account.history]) {
      if (!position || ids.has(position.id) || position.strategyId !== STRATEGY.id
        || !SIDES.includes(position.side) || !(Number(position.initialShares) > 0)
        || !(Number(position.cost) >= 0) || !Number.isFinite(Number(position.entryFees || 0))
        || !Number.isFinite(Number(position.payout || 0)) || !Number.isFinite(Number(position.proceeds || 0))) {
        throw new Error('Invalid position in sample-trained BTC paper ledger.');
      }
      ids.add(position.id);
      expectedCash -= Number(position.cost) + Number(position.entryFees || 0);
      expectedCash += account.positions.includes(position)
        ? Number(position.proceeds || 0) : Number(position.payout || 0);
    }
    if (Math.abs(expectedCash - Number(account.cash)) > 0.01) {
      throw new Error('Sample-trained BTC paper ledger cash reconciliation failed.');
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.windowState = saved.windowState && typeof saved.windowState === 'object' ? saved.windowState : {};
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId;
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts,
      events: this.events,
      windowState: this.windowState,
      tradeSequence: this.tradeSequence,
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

  exportPaperHistory({ offset = 0, limit = 500 } = {}) {
    const history = this.accounts['5m'].history;
    return {
      strategy: STRATEGY,
      modelValidation: modelArtifact.custom_metadata.outOfTimeValidation,
      offset,
      limit,
      total: history.length,
      trades: history.slice(offset, offset + limit),
      openPositions: offset === 0 ? this.accounts['5m'].positions : [],
    };
  }

  snapshot() {
    const now = this.now();
    const account = this.account('5m', now);
    const record = this.records['5m'];
    const market = record.market;
    const state = market ? this.stateFor(market.start) : null;
    const sideScores = state ? Object.fromEntries(SIDES.map((side) => {
      const sideData = state.sides[side];
      const quoteNow = record.quotes?.[side];
      const midpoint = quoteNow?.bestBid != null && quoteNow?.bestAsk != null
        ? (Number(quoteNow.bestBid) + Number(quoteNow.bestAsk)) / 2 : null;
      return [side, {
        status: sideData.status,
        midpoint,
        probability: sideData.probability,
        threshold: STRATEGY.config.probabilityThreshold,
        entryPriceTrigger: STRATEGY.config.midpointTrigger,
        signal: !!sideData.signal,
        attempted: !!sideData.attempted,
        lastScoredAt: sideData.lastScoredAt,
        samples: sideData.points.length,
        targetReachedAt: sideData.targetReachedAt,
      }];
    })) : {};
    const btc = market ? this.currentBtcHistory(market, now).at(-1) : null;
    const model = {
      status: !market ? 'WAITING_FOR_MARKET'
        : Object.values(sideScores).some((side) => side.probability != null)
          ? 'READY' : 'COLLECTING_LIVE_FEATURES',
      type: 'EXPERIMENTAL_SAMPLE_TRAINED_LIGHTGBM',
      threshold: STRATEGY.config.probabilityThreshold,
      entryMidpointTrigger: STRATEGY.config.midpointTrigger,
      targetMidpoint: STRATEGY.config.targetMidpoint,
      targetMeaning: 'Probability that token midpoint reaches $0.75 before expiry; not an exit target.',
      source: modelArtifact.custom_metadata.source,
      sampleMarkets: modelArtifact.custom_metadata.sampleMarkets,
      entrySnapshots: modelArtifact.custom_metadata.entrySnapshots,
      featureCount: modelArtifact.feature_cols.length,
      validation: modelArtifact.custom_metadata.outOfTimeValidation,
      limitations: modelArtifact.custom_metadata.limitations,
      upProbability: sideScores.UP?.probability ?? null,
      downProbability: sideScores.DOWN?.probability ?? null,
      sideScores,
      streamStatus: this.marketStreamStatus,
      lastError: this.lastError,
      btcPrice: btc?.price ?? null,
    };
    return {
      now,
      mode: 'PAPER',
      strategy: STRATEGY,
      status: this.status,
      lastError: this.lastError,
      model,
      accounts: { '5m': account },
      currentWindow: market ? {
        title: market.title,
        marketId: market.id,
        slug: market.slug,
        start: market.start,
        end: market.end,
        secondsElapsed: Math.max(0, Math.floor((now - Number(market.start)) / 1000)),
        secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
        signalSide: state?.lastSignalSide || null,
        status: record.status,
        decision: state?.decision || null,
        sideScores,
        quotes: record.quotes || {},
        entries: [...account.positions, ...account.history]
          .filter((position) => Number(position.windowStart) === Number(market.start))
          .map((position) => ({
            positionId: position.id,
            side: position.side,
            shares: position.initialShares,
            ask: position.entryPrice,
            openedAt: position.openedAt,
            probability: position.signalProbability,
            targetReachedAt: position.modelTargetReachedAt,
          })),
      } : null,
      markets: this.records,
      marketStream: this.marketStreamStatus,
      events: this.events,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      persistence: { enabled: !!this.ledgerStore, lastSavedAt: this.lastSavedAt, error: this.persistenceError },
    };
  }
}

HfSampleSwingBot.STRATEGY = STRATEGY;
HfSampleSwingBot.STARTING_CAPITAL = STARTING_CAPITAL;
HfSampleSwingBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
HfSampleSwingBot.PREVIOUS_STRATEGY_ID = BtcDirectMoveBot.STRATEGY.id;

module.exports = HfSampleSwingBot;
module.exports.planTakerBuy = planTakerBuy;
module.exports.normalizeTimestamp = normalizeTimestamp;
