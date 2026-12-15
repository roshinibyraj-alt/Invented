'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const BinanceTickFeed = require('./binance-tick-feed');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'jury-repo-configured-btc-direct-paper-reset-20261216-v1';
const STRATEGY = Object.freeze({
  id: 'jury-repo-configured-btc-direct-paper-v1',
  name: 'BTC 5m · configured direct-move paper strategy',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  source: 'Configured direct BTC-move mode from jinwovo/polymarket-btc-updown-jury-bot',
  entryRule: 'From 100 to 240 seconds into each window (DOWN entries end at 200 seconds), use BTC move from the window open for direction, subject to the configured BB, R², market, sample, and movement filters.',
  sizing: 'Fixed $10 notional stake per entry; one entry maximum per 5-minute window.',
  execution: 'Paper taker buy against visible CLOB asks, including the market fee schedule; hold to official settlement.',
  exitRule: 'No early exit. Settle at $1 per winning share or $0 per losing share.',
  config: Object.freeze({
    fixedStakeUsd: 10,
    entryStartSeconds: 100,
    entryEndSeconds: 240,
    downEntryEndSeconds: 200,
    minimumSecondsRemaining: 30,
    minimumTickSamples: 100,
    minimumOddsSamples: 16,
    maximumAskDifference: 0.20,
    maximumEntryAsk: 0.55,
    minimumDownAsk: 0.35,
    maximumAskDrift: 0.08,
    minimumDirectBollingerPosition: 0.75,
    maximumDirectBollingerPosition: 2.5,
    minimumDirectPathR2: 0.10,
    upBoundaryMovePct: 0.015,
    downBoundaryMovePct: 0.015,
    recentMoveLookbackSeconds: 20,
    minimumRecentMovePct: 0.006,
    trendLookbackSeconds: 75,
    maximumOpposingTrendPct: 0.004,
    pposOverrideThreshold: 0.80,
    maximumOppositeAsk: 0.65,
  }),
  warning: 'Paper-only. No wallet connection, signing, or live order execution is enabled.',
});

function accountEmpty() {
  return { initialCapital: STARTING_CAPITAL, cash: STARTING_CAPITAL, positions: [], history: [], equityCurve: [] };
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function linearR2(values) {
  if (values.length < 3) return null;
  const n = values.length;
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((sum, value) => sum + value, 0) / n;
  let xy = 0, xx = 0, yy = 0;
  for (let index = 0; index < n; index += 1) {
    const dx = index - meanX;
    const dy = values[index] - meanY;
    xy += dx * dy;
    xx += dx * dx;
    yy += dy * dy;
  }
  return xx > 0 && yy > 0 ? (xy * xy) / (xx * yy) : null;
}

function movementPct(points, now, seconds, startPrice) {
  const target = now - seconds * 1000;
  let before = null;
  for (const point of points) {
    if (point.at <= target) before = point;
    else break;
  }
  const current = points.at(-1);
  if (!before || !current || target - before.at > 5000 || !(before.price > 0)) return null;
  return ((current.price - before.price) / startPrice) * 100;
}

function metricsFor(points) {
  if (points.length < 20) return { bbPosition: null, rangePosition: null, pathR2: null };
  const recent = points.slice(-Math.min(60, points.length)).map(point => point.price);
  const mean = recent.reduce((sum, value) => sum + value, 0) / recent.length;
  const variance = recent.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / recent.length;
  const std = Math.sqrt(variance);
  const prices = points.map(point => point.price);
  const high = Math.max(...prices);
  const low = Math.min(...prices);
  return {
    bbPosition: std > 0.01 ? (prices.at(-1) - mean) / (2 * std) : null,
    rangePosition: high - low > 0.01 ? (prices.at(-1) - low) / (high - low) : null,
    pathR2: linearR2(prices),
  };
}

function planTakerBuy(record, side, now, cash, stake) {
  const market = record.market;
  const quote = record.quotes?.[side];
  if (!market || !quote || now - Number(quote.updatedAt) > 3000 || !Array.isArray(quote.asks)) return null;
  const feeRate = market.feesEnabled === false ? 0
    : Number(market.feeSchedule?.rate ?? market.takerFeeRate ?? 0.05);
  const feeExponent = market.feesEnabled === false ? 1
    : Number(market.feeSchedule?.exponent ?? 1);
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 1
    || !Number.isFinite(feeExponent) || feeExponent < 0) return null;
  let remainingNotional = Math.min(stake, cash);
  let shares = 0, cost = 0, fees = 0;
  const fills = [];
  for (const level of [...quote.asks].sort((a, b) => Number(a.price) - Number(b.price))) {
    const price = Number(level.price), depth = Number(level.size);
    if (!(price > 0 && price < 1) || !(depth > 0) || !Number.isFinite(depth)) continue;
    const feePerShare = feeRate * Math.pow(price * (1 - price), feeExponent);
    const availableCash = Math.max(0, cash - cost - fees);
    const quantity = Math.min(depth, remainingNotional / price, availableCash / (price + feePerShare));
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
    shares, cost, fees, fills, feeRate, feeExponent,
    entryPrice: cost / shares, initialShares: shares, initialCost: cost,
    notional: cost, status: remainingNotional > 0.01 ? 'PARTIALLY_FILLED' : 'FILLED',
    unfilledNotional: Math.max(0, remainingNotional),
  };
}

class BtcDirectMoveBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': accountEmpty() };
    this.btcFeed = options.btcFeed || new BinanceTickFeed({
      now: this.now, fetchImpl: options.fetchImpl, WebSocketImpl: options.WebSocketImpl,
    });
    this.windowState = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
  }

  start() {
    void Promise.resolve(this.btcFeed.start()).catch(error => {
      this.lastError = `Binance BTC feed: ${String(error?.message || error).slice(0, 180)}`;
    });
    super.start();
  }

  stop() {
    this.btcFeed.stop();
    super.stop();
  }

  stateFor(windowStart) {
    const key = String(windowStart);
    if (!this.windowState[key]) this.windowState[key] = {
      windowStart: Number(windowStart), initialAsks: null, initialAskAt: null,
      oddsSamples: 0, lastOddsAt: 0, status: 'WAITING_FOR_WINDOW_DATA',
      decision: null, signalSide: null,
    };
    return this.windowState[key];
  }

  freshQuote(record, market, side, now) {
    const quote = record.quotes?.[side];
    return quote && quote.tokenId === market.tokens[side]
      && Number.isFinite(Number(quote.updatedAt)) && now >= Number(quote.updatedAt)
      && now - Number(quote.updatedAt) <= 3000
      && Number.isFinite(Number(quote.bestAsk)) && quote.bestAsk > 0 && quote.bestAsk < 1;
  }

  currentPrices(market, now) {
    const history = Array.isArray(this.btcFeed.priceHistory) ? this.btcFeed.priceHistory : [];
    const points = history.filter(point => Number(point.at) >= Number(market.start)
      && Number(point.at) <= now && Number(point.price) > 0)
      .map(point => ({ at: Number(point.at), price: Number(point.price) }))
      .sort((a, b) => a.at - b.at);
    const latest = points.at(-1);
    const candle = this.btcFeed.currentCandle;
    const startPrice = candle && Number(candle.start) === Number(market.start)
      ? Number(candle.open) : null;
    const price = latest && now - latest.at <= 5000 ? latest.price
      : this.btcFeed.price && now - Number(this.btcFeed.tickAt) <= 5000 ? Number(this.btcFeed.price) : null;
    return { points, startPrice: startPrice > 0 ? startPrice : null, price };
  }

  hasTrade(windowStart) {
    const account = this.accounts['5m'];
    return [...account.positions, ...account.history]
      .some(position => Number(position.windowStart) === Number(windowStart)
        && position.strategyId === STRATEGY.id);
  }

  setDecision(state, status, reason, extra = {}) {
    const changed = state.status !== status || state.decision?.reason !== reason;
    state.status = status;
    state.decision = { ...(state.decision || {}), at: this.now(), status, reason, ...extra };
    if (changed) this.dirty = true;
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)) {
      if (record) record.status = 'Waiting for current BTC 5-minute market';
      return;
    }
    const state = this.stateFor(market.start);
    const account = this.accounts['5m'];
    const elapsed = (now - Number(market.start)) / 1000;
    const remaining = (Number(market.end) - now) / 1000;
    const upFresh = this.freshQuote(record, market, 'UP', now);
    const downFresh = this.freshQuote(record, market, 'DOWN', now);
    const prices = this.currentPrices(market, now);
    const ticks = prices.points;
    const metrics = metricsFor(ticks);
    const upAsk = upFresh ? Number(record.quotes.UP.bestAsk) : null;
    const downAsk = downFresh ? Number(record.quotes.DOWN.bestAsk) : null;
    if (upFresh && downFresh) {
      const newest = Math.min(Number(record.quotes.UP.updatedAt), Number(record.quotes.DOWN.updatedAt));
      if (newest > state.lastOddsAt) {
        state.oddsSamples += 1;
        state.lastOddsAt = newest;
        if (!state.initialAsks) {
          state.initialAsks = { UP: upAsk, DOWN: downAsk };
          state.initialAskAt = newest;
        }
      }
    }

    const movePct = prices.startPrice && prices.price
      ? ((prices.price - prices.startPrice) / prices.startPrice) * 100 : null;
    const recentMove = prices.startPrice
      ? movementPct(ticks, now, 20, prices.startPrice) : null;
    const trendMove = prices.startPrice
      ? movementPct(ticks, now, 75, prices.startPrice) : null;
    let signalSide = movePct == null || movePct === 0 ? null : movePct > 0 ? 'UP' : 'DOWN';
    if (STRATEGY.config.pposOverrideThreshold && metrics.rangePosition != null) {
      if (metrics.rangePosition >= STRATEGY.config.pposOverrideThreshold) signalSide = 'UP';
      else if (metrics.rangePosition <= 1 - STRATEGY.config.pposOverrideThreshold) signalSide = 'DOWN';
    }
    state.signalSide = signalSide;
    record.model = {
      status: movePct == null ? 'WAITING' : 'READY',
      direction: signalSide,
      btcStartPrice: prices.startPrice,
      btcPrice: prices.price,
      btcMovePct: movePct,
      recentMovePct: recentMove,
      trendMovePct: trendMove,
      bbPosition: metrics.bbPosition,
      rangePosition: metrics.rangePosition,
      pathR2: metrics.pathR2,
      tickSamples: ticks.length,
      oddsSamples: state.oddsSamples,
      source: 'Binance BTCUSDT aggregate trades',
    };
    state.metrics = { ...record.model };
    record.edges = Object.fromEntries(['UP', 'DOWN'].map(side => {
      const fresh = side === 'UP' ? upFresh : downFresh;
      const quote = record.quotes[side];
      return [side, {
        ask: fresh ? Number(quote.bestAsk) : null,
        bid: fresh && quote.bestBid != null ? Number(quote.bestBid) : null,
        fresh: !!fresh,
      }];
    }));

    if (now >= Number(market.end)) {
      this.setDecision(state, 'WINDOW_CLOSED', 'Window ended; any filled position is held to official settlement.');
      record.status = 'Window closed; hold to settlement';
      return;
    }
    if (this.hasTrade(market.start)) {
      if (!state.entry) {
        this.setDecision(state, 'TRADE_ALREADY_USED', 'This window already has its single entry.');
        record.status = 'Entry already used for this window';
      } else {
        record.status = 'Paper entry filled; holding to settlement';
      }
      return;
    }
    if (elapsed < STRATEGY.config.entryStartSeconds) {
      this.setDecision(state, 'WAITING_FOR_ENTRY_WINDOW', 'Entry window starts at 100 seconds.');
      record.status = 'Waiting for entry window';
      return;
    }
    const latestEntry = signalSide === 'DOWN'
      ? STRATEGY.config.downEntryEndSeconds : STRATEGY.config.entryEndSeconds;
    if (elapsed > latestEntry || remaining < STRATEGY.config.minimumSecondsRemaining) {
      this.setDecision(state, 'ENTRY_WINDOW_ENDED', 'The configured entry window has ended.');
      record.status = 'Entry window ended';
      return;
    }
    if (!prices.startPrice || !prices.price || movePct == null || !signalSide) {
      this.setDecision(state, 'WAITING_FOR_BTC_PRICE', 'Waiting for a fresh BTC price and the current window open.');
      record.status = 'Waiting for BTC price';
      return;
    }
    if (ticks.length < STRATEGY.config.minimumTickSamples
      || state.oddsSamples < STRATEGY.config.minimumOddsSamples) {
      this.setDecision(state, 'WAITING_FOR_SAMPLES', 'Waiting for the configured BTC and CLOB sample minimums.', {
        ticks: ticks.length, requiredTicks: STRATEGY.config.minimumTickSamples,
        odds: state.oddsSamples, requiredOdds: STRATEGY.config.minimumOddsSamples,
      });
      record.status = 'Waiting for market samples';
      return;
    }
    if (!upFresh || !downFresh) {
      this.setDecision(state, 'WAITING_FOR_FRESH_BOOK', 'Both outcome books must be fresh before entry.');
      record.status = 'Waiting for fresh CLOB books';
      return;
    }

    const ask = signalSide === 'UP' ? upAsk : downAsk;
    const oppositeAsk = signalSide === 'UP' ? downAsk : upAsk;
    const askSpread = Math.abs(upAsk - downAsk);
    const initialAsk = state.initialAsks?.[signalSide];
    const askDrift = initialAsk == null ? null : ask - initialAsk;
    const boundary = signalSide === 'UP'
      ? STRATEGY.config.upBoundaryMovePct : STRATEGY.config.downBoundaryMovePct;
    const directionMove = signalSide === 'UP' ? movePct : -movePct;
    const factor = directionMove >= 0.06 ? Math.max(0, 1 - (directionMove - 0.06) / 0.06) : 1;
    const minRecentMove = STRATEGY.config.minimumRecentMovePct * factor;
    const directBbPass = metrics.bbPosition != null && (signalSide === 'UP'
      ? metrics.bbPosition >= STRATEGY.config.minimumDirectBollingerPosition
        && metrics.bbPosition < STRATEGY.config.maximumDirectBollingerPosition
      : metrics.bbPosition > -STRATEGY.config.maximumDirectBollingerPosition
        && metrics.bbPosition <= -STRATEGY.config.minimumDirectBollingerPosition);
    const checks = [
      [Math.abs(movePct) >= boundary, `BTC move is below the ${boundary.toFixed(3)}% direction threshold.`],
      [!(signalSide === 'DOWN' && movePct >= 0.05) && !(signalSide === 'UP' && movePct <= -0.05),
        'BTC move conflicts with the selected side.'],
      [oppositeAsk < STRATEGY.config.maximumOppositeAsk, 'Opposite-side ask is too high.'],
      [askSpread <= STRATEGY.config.maximumAskDifference, 'UP/DOWN ask difference exceeds 0.20.'],
      [ask <= STRATEGY.config.maximumEntryAsk, 'Selected-side ask exceeds $0.55.'],
      [signalSide !== 'DOWN' || ask >= STRATEGY.config.minimumDownAsk, 'DOWN ask is below its $0.35 minimum.'],
      [ask >= 0.22 && oppositeAsk <= 0.78, 'Market-implied side range is outside configured limits.'],
      [askDrift != null && state.initialAskAt != null
        && state.initialAskAt <= Number(market.start) + 30_000
        && askDrift <= STRATEGY.config.maximumAskDrift,
      'Ask-drift baseline is missing or price has drifted more than $0.08.'],
      [metrics.pathR2 != null && metrics.pathR2 >= STRATEGY.config.minimumDirectPathR2,
        'BTC price path R² is below 0.10.'],
      [directBbPass, 'Bollinger position is outside the configured direct-mode band.'],
      [recentMove != null && (signalSide === 'UP'
        ? recentMove >= minRecentMove
        : recentMove <= -minRecentMove), 'Recent BTC movement does not confirm the selected side.'],
      [trendMove != null && (signalSide === 'UP'
        ? trendMove >= -STRATEGY.config.maximumOpposingTrendPct / Math.max(factor, 0.05)
        : trendMove <= STRATEGY.config.maximumOpposingTrendPct / Math.max(factor, 0.05)),
      '75-second BTC trend conflicts with the selected side.'],
    ];
    const failed = checks.find(([passed]) => !passed);
    if (failed) {
      this.setDecision(state, 'FILTERED', failed[1], {
        signalSide, ask, oppositeAsk, askSpread, askDrift,
        movePct, recentMovePct: recentMove, trendMovePct: trendMove,
        bbPosition: metrics.bbPosition, pathR2: metrics.pathR2,
      });
      record.status = failed[1];
      return;
    }

    const plan = planTakerBuy(record, signalSide, now, account.cash, STRATEGY.config.fixedStakeUsd);
    if (!plan) {
      this.setDecision(state, 'WAITING_FOR_EXECUTABLE_DEPTH', 'No executable ask depth or valid market fee schedule is available.');
      record.status = 'Waiting for executable ask depth';
      return;
    }
    const position = {
      id: `btc5m-${market.start}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      timeframe: '5m', marketId: market.id, marketSlug: market.slug, title: market.title,
      tokenId: market.tokens[signalSide], side: signalSide,
      windowStart: Number(market.start), windowEnd: Number(market.end),
      ...plan, entryFees: plan.fees, exitFees: 0, proceeds: 0, sales: [],
      openedAt: now, mark: null, status: plan.status,
      signalReason: `BTC move ${movePct >= 0 ? '+' : ''}${movePct.toFixed(4)}%; configured direct-move filters passed.`,
      signalMetrics: { movePct, recentMovePct: recentMove, trendMovePct: trendMove,
        bbPosition: metrics.bbPosition, pathR2: metrics.pathR2, askSpread, askDrift },
    };
    account.cash -= plan.cost + plan.fees;
    position.mark = this.mark(position, record.quotes[signalSide], now);
    account.positions.unshift(position);
    state.entry = { side: signalSide, shares: plan.shares, entryPrice: plan.entryPrice,
      notional: plan.cost, fees: plan.fees, at: now, status: plan.status };
    this.setDecision(state, 'FILLED', 'Configured direct BTC-move filters passed; paper taker buy filled against visible asks.', {
      side: signalSide, shares: plan.shares, entryPrice: plan.entryPrice,
      notional: plan.cost, fees: plan.fees,
    });
    record.status = 'Paper entry filled; holding to settlement';
    this.log(`BTC 5m ${signalSide}: ${plan.shares.toFixed(4)} shares for $${plan.cost.toFixed(2)} plus $${plan.fees.toFixed(4)} fees.`);
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': accountEmpty() };
    this.events = [];
    this.windowState = {};
    this.tradeSequence = 0;
    this.ledgerReset = {
      requestId, at: this.now(), fromStrategyId: savedLedger?.strategyId || null,
      toStrategyId: STRATEGY.id, initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: savedLedger?.accounts?.['5m']?.history?.length || 0,
      archivedOpen: savedLedger?.accounts?.['5m']?.positions?.length || 0,
      reason: 'User approved replacing the configured strategy and archiving/resetting the old paper ledger.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Prior ledger archived; started the configured BTC-move paper strategy with $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || account.initialCapital !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < 0
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) throw new Error('Invalid configured BTC-move paper ledger.');
    let expectedCash = STARTING_CAPITAL;
    const ids = new Set();
    for (const position of [...account.positions, ...account.history]) {
      if (!position || ids.has(position.id) || position.strategyId !== STRATEGY.id
        || !['UP', 'DOWN'].includes(position.side)
        || !(Number(position.initialShares) > 0) || !(Number(position.cost) >= 0)
        || !Number.isFinite(Number(position.entryFees || 0))
        || !Number.isFinite(Number(position.payout || 0))
        || !Number.isFinite(Number(position.proceeds || 0))) {
        throw new Error('Invalid position in configured BTC-move ledger.');
      }
      ids.add(position.id);
      expectedCash -= Number(position.cost) + Number(position.entryFees || 0);
      expectedCash += account.positions.includes(position)
        ? Number(position.proceeds || 0) : Number(position.payout || 0);
    }
    if (Math.abs(expectedCash - Number(account.cash)) > 0.01) {
      throw new Error('Configured BTC-move ledger cash reconciliation failed.');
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
      strategyId: STRATEGY.id, historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts, events: this.events, windowState: this.windowState,
      tradeSequence: this.tradeSequence, ledgerReset: this.ledgerReset, savedAt: this.now(),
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
    return { strategy: STRATEGY, offset, limit, total: history.length,
      trades: history.slice(offset, offset + limit),
      openPositions: offset === 0 ? this.accounts['5m'].positions : [] };
  }

  snapshot() {
    const now = this.now();
    const account = this.account('5m', now);
    const record = this.records['5m'];
    const market = record.market;
    const windowState = market ? this.stateFor(market.start) : null;
    const model = record.model || {};
    return {
      now, mode: 'PAPER', strategy: STRATEGY, status: this.status,
      lastError: this.lastError, model,
      accounts: { '5m': account },
      currentWindow: market ? {
        title: market.title, marketId: market.id, slug: market.slug,
        start: market.start, end: market.end,
        secondsElapsed: Math.max(0, Math.floor((now - market.start) / 1000)),
        secondsRemaining: Math.max(0, Math.ceil((market.end - now) / 1000)),
        signalSide: windowState?.signalSide || null,
        status: record.status,
        decision: windowState?.decision || null,
        btc: model,
        initialAsks: windowState?.initialAsks || null,
        quotes: record.quotes || {},
        entries: [...account.positions, ...account.history]
          .filter(position => Number(position.windowStart) === Number(market.start))
          .map(position => ({ positionId: position.id, side: position.side,
            shares: position.initialShares, ask: position.entryPrice, openedAt: position.openedAt })),
      } : null,
      markets: this.records, events: this.events,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      persistence: { enabled: !!this.ledgerStore, lastSavedAt: this.lastSavedAt, error: this.persistenceError },
    };
  }
}

BtcDirectMoveBot.STRATEGY = STRATEGY;
BtcDirectMoveBot.STARTING_CAPITAL = STARTING_CAPITAL;
BtcDirectMoveBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
module.exports = BtcDirectMoveBot;
