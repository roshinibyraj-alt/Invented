'use strict';

const { ProbabilityBot, fixedSharePlan } = require('./probability-bot');
const { Binance15mCandleFeed } = require('./binance-15m-candle-feed');
const STRATEGY = require('./fifteen-minute-value-strategy');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'btc15m-candle-pattern-fresh-ledger-20261211-v2';
const SIDES = ['UP', 'DOWN'];

function emptyAccount() {
  return { initialCapital: STARTING_CAPITAL, cash: STARTING_CAPITAL,
    positions: [], history: [], equityCurve: [] };
}

function feeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

function feePerShare(price, fees) {
  return fees.rate * Math.pow(price * (1 - price), fees.exponent);
}

class FifteenMinuteValueBot extends ProbabilityBot {
  constructor(options = {}) {
    super(options);
    this.directionFeed = options.directionFeed || new Binance15mCandleFeed({
      now: this.now,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.WebSocketImpl,
    });
    this.accounts = { '5m': emptyAccount() };
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    this.validationSamples = [];
    this.validationError = null;
  }

  start() {
    void this.directionFeed.start().catch(error => {
      this.lastError = `15-minute candle feed: ${String(error?.message || error).slice(0, 180)}`;
    });
    super.start();
  }

  stop() {
    this.directionFeed.stop();
    super.stop();
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        entries: [],
        lastEntryAt: null,
        status: 'WAITING_FOR_SIGNAL',
      };
    }
    return this.windowSchedules[key];
  }

  entriesInWindow(market) {
    const account = this.accounts['5m'];
    return [...account.positions, ...account.history]
      .filter(position => Number(position.windowStart) === Number(market.start)
        && position.strategyId === STRATEGY.id);
  }

  pruneSchedules() {
    const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(a) - Number(b));
    for (const stale of keys.slice(0, Math.max(0, keys.length - 40))) delete this.windowSchedules[stale];
  }

  decide(r, action, reason, extra = {}) {
    r.status = reason;
    r.decision = { at: this.now(), action, reason, ...extra };
  }

  fresh(q, market, side, now) {
    return q?.bestAsk != null && Number.isFinite(Number(q.bestAsk))
      && Number(q.bestAsk) > 0 && Number(q.bestAsk) < 1
      && super.fresh(q, market, side, now);
  }

  consider(timeframe, now) {
    const r = this.records[timeframe];
    const market = r?.market;
    const account = this.accounts[timeframe];
    if (timeframe !== '5m' || !r || !market || !account || now < Number(market.start)) {
      if (r) this.decide(r, 'WAIT', 'Waiting for the current BTC 5-minute market.');
      return;
    }

    const schedule = this.scheduleFor(market);
    this.pruneSchedules();
    const direction = this.directionFeed.signalForWindow(market.start);
    const model = r.model = this.feed.evaluate(market);
    const fees = feeSchedule(market);
    r.edges = Object.fromEntries(SIDES.map(side => {
      const quote = r.quotes?.[side];
      const fresh = this.fresh(quote, market, side, now);
      const probability = model.status === 'READY' ? Number(side === 'UP' ? model[side.toLowerCase()] : model.down) : null;
      const lowerProbability = model.status === 'READY'
        ? Number(side === 'UP' ? model.lowerUp : model.lowerDown) : null;
      const validAsk = fresh && quote.bestAsk != null && Number.isFinite(Number(quote.bestAsk))
        && Number(quote.bestAsk) > 0 && Number(quote.bestAsk) < 1;
      const askFee = validAsk && fees
        ? feePerShare(Number(quote.bestAsk), fees) : null;
      return [side, {
        probability,
        lowerProbability,
        ask: validAsk ? Number(quote.bestAsk) : null,
        bid: fresh && quote.bestBid != null && Number.isFinite(Number(quote.bestBid))
          ? Number(quote.bestBid) : null,
        feePerShare: askFee,
        conservativeEdge: validAsk && askFee != null && Number.isFinite(lowerProbability)
          ? lowerProbability - Number(quote.bestAsk) - askFee : null,
        belowFifty: validAsk ? Number(quote.bestAsk) < 0.50 : false,
        fresh: !!fresh,
      }];
    }));
    const filledEntries = this.entriesInWindow(market);
    schedule.entries = filledEntries
      .slice()
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt))
      .map(position => ({
        positionId: position.id,
        side: position.side,
        shares: position.initialShares,
        ask: position.entryPrice,
        openedAt: position.openedAt,
        reason: position.entryReason,
      }));
    schedule.lastEntryAt = schedule.entries.length
      ? Number(schedule.entries[schedule.entries.length - 1].openedAt) : null;

    if (now >= Number(market.end)) {
      schedule.status = 'WINDOW_CLOSED_HOLDING_TO_RESOLUTION';
      this.decide(r, 'WINDOW_CLOSED',
        'This 5-minute window has ended. Filled positions remain open for official resolution.',
        { direction, entries: schedule.entries.length });
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      schedule.status = 'MARKET_NOT_ACCEPTING_ORDERS';
      this.decide(r, 'WAIT', 'The market is not accepting orders; no new paper entry is placed.',
        { direction, entries: schedule.entries.length });
      return;
    }
    if (!direction.side) {
      schedule.status = direction.status;
      this.decide(r, 'WAIT', direction.reason, {
        directionStatus: direction.status,
        candleColor: direction.color || direction.candle?.color || null,
        entries: schedule.entries.length,
      });
      return;
    }
    if (schedule.entries.length >= STRATEGY.maxBuysPerWindow) {
      schedule.status = 'MAX_ENTRIES_REACHED';
      this.decide(r, 'MAX_ENTRIES', 'The one-buy limit is reached for this 5-minute window.',
        { side: direction.side, entries: schedule.entries.length, maxEntries: STRATEGY.maxBuysPerWindow });
      return;
    }
    const q = r.quotes?.[direction.side];
    if (!this.fresh(q, market, direction.side, now) || !Number.isFinite(Number(q.bestAsk))) {
      schedule.status = 'WAITING_FOR_FRESH_ASK';
      this.decide(r, 'WAIT', `Waiting for a fresh ${direction.side} ask.`,
        { side: direction.side, entries: schedule.entries.length });
      return;
    }
    if (!fees) {
      schedule.status = 'WAITING_FOR_FEE_SCHEDULE';
      this.decide(r, 'WAIT', 'The market taker-fee schedule is unavailable; no entry is assumed fee-free.',
        { side: direction.side, ask: q.bestAsk });
      return;
    }

    const lowerProbability = model.status === 'READY'
      ? Number(direction.side === 'UP' ? model.lowerUp : model.lowerDown) : null;
    const topFee = feePerShare(Number(q.bestAsk), fees);
    const priceGate = Number(q.bestAsk) < 0.50;
    const modelGate = Number.isFinite(lowerProbability)
      && lowerProbability > Number(q.bestAsk) + topFee;
    if (!priceGate && !modelGate) {
      schedule.status = model.status === 'READY' ? 'WAITING_FOR_VALUE' : 'WAITING_FOR_MODEL_OR_CHEAP_ASK';
      const reason = model.status === 'READY'
        ? `${direction.side} ask $${Number(q.bestAsk).toFixed(3)} is not below $0.50 and conservative model value ${(lowerProbability * 100).toFixed(1)}% does not exceed ask plus taker fee.`
        : `The ${direction.side} ask is not below $0.50 and the time-value model is not ready: ${model.reason}`;
      this.decide(r, 'WAIT', reason, {
        side: direction.side, ask: q.bestAsk, lowerProbability,
        feePerShare: topFee, priceGate, modelGate, modelStatus: model.status,
        entries: schedule.entries.length,
      });
      return;
    }

    const book = this.entryBook(r, market, direction.side);
    const allowPrice = levelPrice => {
      if (levelPrice < 0.50) return true;
      if (!Number.isFinite(lowerProbability)) return false;
      return lowerProbability > levelPrice + feePerShare(levelPrice, fees);
    };
    const sharesForWindow = Number(direction.shares)
      || STRATEGY.sharesByWindow[Number(direction.slotIndex)];
    if (![100, 200].includes(sharesForWindow)) {
      schedule.status = 'WAITING_FOR_SEQUENCE_SLOT';
      this.decide(r, 'WAIT', 'The 15-minute candle sequence did not assign a valid share size to this window.',
        { side: direction.side, windowNumber: direction.windowNumber });
      return;
    }
    const plan = fixedSharePlan(book, account.cash, fees, allowPrice, sharesForWindow);
    if (!plan) {
      schedule.status = 'WAITING_FOR_CASH_OR_DEPTH';
      this.decide(r, 'WAIT',
        `A full ${sharesForWindow}-share ${direction.side} entry is not available within the qualifying asks, current cash and visible depth.`,
        { side: direction.side, ask: q.bestAsk, lowerProbability, priceGate, modelGate,
          entries: schedule.entries.length, cash: account.cash });
      return;
    }

    const reasonParts = [];
    if (priceGate) reasonParts.push('best ask below $0.50');
    if (modelGate) reasonParts.push('conservative time-value estimate exceeds executable ask plus fee');
    const entryReason = `15m ${direction.color.toLowerCase()} candle selects ${direction.side} in 5m window ${direction.windowNumber} of 3 at ${sharesForWindow} shares; ${reasonParts.join(' and ')}.`;
    const position = {
      id: `value-${market.start}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      timeframe,
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[direction.side],
      side: direction.side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      ...plan,
      initialShares: plan.shares,
      initialCost: plan.cost,
      entryFees: plan.fees,
      exitFees: 0,
      proceeds: 0,
      sales: [],
      feeRate: fees.rate,
      feeExponent: fees.exponent,
      openedAt: now,
      mark: null,
      status: 'OPEN',
      entryProbability: model.status === 'READY'
        ? Number(direction.side === 'UP' ? model.up : model.down) : null,
      entryLowerProbability: lowerProbability,
      entryModelStatus: model.status,
      entryPriceGate: priceGate,
      entryModelGate: modelGate,
      entryReason,
      signal15mColor: direction.color,
      signal15mStart: direction.candle.start,
      signal15mEnd: direction.candle.end,
      signal15mOpen: direction.candle.open,
      signal15mClose: direction.candle.close,
    };
    account.cash -= plan.cost + plan.fees;
    account.positions.unshift(position);
    for (const fill of plan.fills) {
      const depth = r.entryDepths?.[direction.side]?.levels?.[fill.price];
      if (depth) depth.available = Math.max(0, Number(depth.available) - Number(fill.shares));
    }
    position.mark = this.mark(position, q, now);
    schedule.entries.push({
      positionId: position.id, side: position.side, shares: position.initialShares,
      ask: position.entryPrice, openedAt: now, reason: entryReason,
    });
    schedule.lastEntryAt = now;
    schedule.status = schedule.entries.length >= STRATEGY.maxBuysPerWindow
      ? 'MAX_ENTRIES_REACHED' : 'ACTIVE';
    schedule.latestDecision = {
      at: now, side: direction.side, priceGate, modelGate, ask: q.bestAsk,
      lowerProbability, orderShares: position.initialShares, entryPrice: position.entryPrice,
    };
    this.dirty = true;
    this.decide(r, 'BOUGHT', `Bought ${sharesForWindow} ${direction.side} shares at $${plan.entryPrice.toFixed(4)} VWAP; ${schedule.entries.length}/${STRATEGY.maxBuysPerWindow} buy used.`,
      { side: direction.side, shares: position.initialShares, entryPrice: position.entryPrice,
        entries: schedule.entries.length, maxEntries: STRATEGY.maxBuysPerWindow,
        windowNumber: direction.windowNumber, priceGate, modelGate, lowerProbability, reason: entryReason });
    this.log(`${direction.side} BUY ${position.initialShares} shares at $${plan.entryPrice.toFixed(4)} VWAP; fees $${plan.fees.toFixed(4)}. ${entryReason}`);
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.validationSamples = [];
    this.validationError = null;
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: previous?.history?.length || 0,
      archivedOpen: previous?.positions?.length || 0,
      previousCash: previous?.cash ?? null,
      reason: 'User requested the three-window 15-minute candle pattern with a clean $5,000 paper ledger.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived ${previous?.history?.length || 0} closed trades and ${previous?.positions?.length || 0} open positions; reset the paper ledger to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !saved.accounts?.['5m']) throw new Error('Wrong 15-minute candle strategy ledger.');
    const account = saved.accounts['5m'];
    if (account.initialCapital !== STARTING_CAPITAL || !Number.isFinite(account.cash)
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) throw new Error('Invalid 15-minute value strategy account.');

    let expectedCash = STARTING_CAPITAL;
    const ids = new Set();
    for (const position of [...account.positions, ...account.history]) {
      if (!position || ids.has(position.id) || position.strategyId !== STRATEGY.id
        || !SIDES.includes(position.side) || !STRATEGY.sharesByWindow.includes(Number(position.initialShares))
        || !Number.isFinite(Number(position.cost)) || !Number.isFinite(Number(position.entryFees))
        || !Number.isFinite(Number(position.proceeds || 0))
        || !Number.isFinite(Number(position.exitFees || 0))) {
        throw new Error('Invalid or duplicated position in the 15-minute strategy ledger.');
      }
      ids.add(position.id);
      expectedCash -= Number(position.cost) + Number(position.entryFees);
      expectedCash += account.positions.includes(position)
        ? Number(position.proceeds || 0) : Number(position.payout || 0);
    }
    if (Math.abs(expectedCash - account.cash) > 0.001) {
      throw new Error('15-minute strategy ledger cash reconciliation failed.');
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.windowSchedules = saved.windowSchedules && typeof saved.windowSchedules === 'object'
      ? saved.windowSchedules : {};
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
      windowSchedules: this.windowSchedules,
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
    const page = history.slice(offset, offset + limit);
    const nextOffset = offset + page.length < history.length ? offset + page.length : null;
    return {
      strategy: STRATEGY,
      reset: this.ledgerReset,
      offset,
      limit,
      totalClosed: history.length,
      returnedClosed: page.length,
      hasMore: nextOffset != null,
      nextOffset,
      history: page,
      openPositions: offset === 0 ? this.accounts['5m'].positions : undefined,
    };
  }

  snapshot() {
    const state = super.snapshot();
    const record = this.records['5m'];
    const market = record.market;
    const direction = market
      ? this.directionFeed.signalForWindow(market.start)
      : { status: 'WAITING_FOR_MARKET', side: null, candle: null, reason: 'Waiting for the current market.' };
    const schedule = market
      ? this.windowSchedules[String(market.start)] || {
        windowStart: market.start, entries: [], lastEntryAt: null, status: 'WAITING_FOR_SIGNAL',
      }
      : null;
    const currentWindow = {
      title: market?.title || 'Waiting for the current BTC 5-minute window',
      marketId: market?.id || null,
      slug: market?.slug || null,
      start: market?.start ?? null,
      end: market?.end ?? null,
      secondsElapsed: market ? Math.max(0, Math.floor((state.now - market.start) / 1000)) : 0,
      secondsRemaining: market ? Math.max(0, Math.ceil((market.end - state.now) / 1000)) : null,
      quotes: record.quotes || {},
      decision: record.decision || null,
      status: record.status,
      entries: schedule?.entries || [],
      entryCount: schedule?.entries?.length || 0,
      maxEntries: STRATEGY.maxBuysPerWindow,
      plannedShares: direction?.shares ?? null,
      windowNumber: direction?.windowNumber ?? null,
      nextEntryAt: schedule?.entries?.length ? null : market?.start ?? null,
      scheduleStatus: schedule?.status || 'WAITING_FOR_SIGNAL',
      direction,
      model: record.model || null,
      edges: record.edges || {},
    };
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      account: state.accounts['5m'],
      currentWindow,
      directionSignal: direction,
      candleFeed: this.directionFeed.snapshot(),
      schedule,
      risk: {
        availableCash: this.accounts['5m'].cash,
        buysThisWindow: currentWindow.entryCount,
        maxBuysPerWindow: STRATEGY.maxBuysPerWindow,
        plannedShares: currentWindow.plannedShares,
        sharesByWindow: STRATEGY.sharesByWindow,
      },
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
    };
  }
}

FifteenMinuteValueBot.STRATEGY = STRATEGY;
FifteenMinuteValueBot.STARTING_CAPITAL = STARTING_CAPITAL;
FifteenMinuteValueBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
FifteenMinuteValueBot.feeSchedule = feeSchedule;
FifteenMinuteValueBot.feePerShare = feePerShare;

module.exports = FifteenMinuteValueBot;
