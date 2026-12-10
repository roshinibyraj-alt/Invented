'use strict';

const IndependentPriceRecoveryBot = require('./independent-price-recovery-bot');
const { quote } = require('./calibrated-bot');
const STRATEGY = require('./paired-binary-strategy');

const SIDES = ['UP', 'DOWN'];
const EPSILON = 1e-8;
const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'btc5m-paired-binary-reset-20261210-v2';
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-independent-price-recovery-ladder-v5';

function emptyTakeProfitOrder(side) {
  return {
    side,
    type: 'LIMIT_SELL',
    limitPrice: STRATEGY.takeProfitLimitPrice,
    requestedShares: STRATEGY.sharesPerSide,
    filledShares: 0,
    remainingShares: STRATEGY.sharesPerSide,
    averageFillPrice: null,
    status: 'NOT_PLACED',
    placedAt: null,
    lastBookAt: null,
    fills: [],
    depthByPrice: {},
  };
}

function newWindowState(windowStart) {
  return {
    windowStart,
    windowEnd: windowStart + STRATEGY.windowMs,
    status: 'WAITING_FOR_PAIR',
    pairEntryStatus: 'WAITING_FOR_QUOTES',
    pairEntry: null,
    lastPairQuoteKey: null,
    pairAttempts: 0,
    takeProfitWinner: null,
    takeProfitOrders: Object.fromEntries(SIDES.map((side) => [side, emptyTakeProfitOrder(side)])),
    profitReinvestment: null,
    lastDecision: null,
  };
}

function planDollarBudgetPurchase({ asks, cash, maxPrice, budgetUSD, fees }) {
  const budget = Number(budgetUSD);
  const cashAvailable = Number(cash);
  const ceiling = Number(maxPrice);
  const valid = Number.isFinite(budget) && budget > 0
    && Number.isFinite(cashAvailable) && cashAvailable >= 0
    && Number.isFinite(ceiling) && ceiling > 0
    && fees && Number.isFinite(fees.rate) && fees.rate >= 0
    && Number.isFinite(fees.exponent) && fees.exponent >= 0;
  if (!valid) {
    return {
      requestedBudgetUSD: Number.isFinite(budget) ? budget : 0,
      budgetUSD: 0,
      shares: 0,
      cost: 0,
      entryFees: 0,
      fills: [],
      entryPrice: null,
      visibleCost: 0,
      shortfallUSD: Number.isFinite(budget) ? Math.max(0, budget) : 0,
      filled: false,
      maxPrice: Number.isFinite(ceiling) ? ceiling : null,
    };
  }

  const eligible = (Array.isArray(asks) ? asks : [])
    .map((level) => ({ price: Number(level.price), size: Number(level.size) }))
    .filter((level) => Number.isFinite(level.price) && level.price > 0
      && level.price <= ceiling + 1e-12
      && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => a.price - b.price);
  const visibleCost = eligible.reduce((sum, level) => sum + level.price * level.size, 0);
  const fills = [];
  let cost = 0;
  let entryFees = 0;

  for (const level of eligible) {
    let remainingBudget = budget - cost;
    if (remainingBudget <= 0.00001) break;
    const perShareFee = fees.rate * Math.pow(
      level.price * (1 - level.price), fees.exponent,
    );
    const cashRemaining = Math.max(0, cashAvailable - cost - entryFees);
    let units = Math.floor(Math.min(
      level.size,
      remainingBudget / level.price,
      cashRemaining / (level.price + perShareFee),
    ) * 1_000_000 + 1e-7);
    if (units <= 0) continue;
    let shares = units / 1_000_000;
    let fee = Number((shares * perShareFee).toFixed(5));
    while (units > 0 && (cost + shares * level.price > budget + 1e-12
      || cost + shares * level.price + entryFees + fee > cashAvailable + 1e-8)) {
      units -= 1;
      shares = units / 1_000_000;
      fee = Number((shares * perShareFee).toFixed(5));
    }
    if (units <= 0) continue;
    fills.push({ price: level.price, shares, fee, allocation: 'PROFIT_REINVESTMENT' });
    cost += shares * level.price;
    entryFees += fee;
  }

  const shares = fills.reduce((sum, fill) => sum + fill.shares, 0);
  const shortfallUSD = Math.max(0, budget - cost);
  return {
    requestedBudgetUSD: budget,
    budgetUSD: cost,
    shares,
    cost,
    entryFees,
    fees: entryFees,
    fills,
    entryPrice: shares > EPSILON ? cost / shares : null,
    visibleCost,
    shortfallUSD,
    filled: shares > EPSILON && shortfallUSD <= 0.00001,
    maxPrice: ceiling,
    cashAvailable,
  };
}

class PairedBinaryBot extends IndependentPriceRecoveryBot {
  constructor(options = {}) {
    super(options);
    this.windowTrades = {};
    this.pendingEntries.clear();
    this.pairedStrategyId = STRATEGY.id;
    this.preWindow = {
      targetStart: null,
      market: null,
      quotes: {},
      nextLookupAt: 0,
      status: 'WAITING_FOR_PREWINDOW',
      decision: null,
    };
    this.preWindowBusy = false;
  }

  async refresh(timeframe, now) {
    await super.refresh(timeframe, now);
    if (timeframe === '5m') await this.prepareUpcomingWindow(this.now());
  }

  async prepareUpcomingWindow(now) {
    const current = this.records['5m']?.market;
    const currentStart = Number(current?.start)
      || Math.floor(now / STRATEGY.windowMs) * STRATEGY.windowMs;
    const targetStart = currentStart + STRATEGY.windowMs;
    if (this.preWindow.targetStart !== targetStart) {
      this.preWindow = {
        targetStart,
        market: null,
        quotes: {},
        nextLookupAt: 0,
        status: 'WAITING_FOR_PREWINDOW',
        decision: null,
      };
      this.preWindowBusy = false;
    }
    const deadline = targetStart - STRATEGY.preWindowEntryDeadlineMs;
    const scanStart = targetStart - STRATEGY.preWindowScanMs;
    const state = this.windowState(targetStart);

    if (state.pairEntryStatus === 'FILLED') {
      this.preWindow.status = now < targetStart
        ? 'PAIR_FILLED_WAITING_FOR_OPEN' : 'PREWINDOW_COMPLETE';
      return;
    }
    if (now > deadline) {
      if (state.pairEntryStatus !== 'MISSED_PREWINDOW_DEADLINE') {
        state.pairEntryStatus = 'MISSED_PREWINDOW_DEADLINE';
        state.status = 'MISSED_PREWINDOW_DEADLINE';
        this.preWindow.status = 'MISSED_PREWINDOW_DEADLINE';
        this.preWindow.decision = {
          at: now,
          action: 'SKIP',
          reason: 'No full paired fill was secured at least 30 seconds before the window opened; no late entry will be made.',
          windowStart: targetStart,
        };
        state.lastDecision = this.preWindow.decision;
        this.dirty = true;
      }
      return;
    }
    if (now < scanStart || this.preWindowBusy) return;

    this.preWindowBusy = true;
    try {
      if (!this.preWindow.market && now >= this.preWindow.nextLookupAt) {
        this.preWindow.nextLookupAt = now + 5_000;
        const market = await this.marketData.getBtcMarket(targetStart, STRATEGY.windowMs);
        if (!market) {
          this.preWindow.status = 'WAITING_FOR_FUTURE_MARKET';
          return;
        }
        if (Number(market.start) !== targetStart
          || Number(market.end) !== targetStart + STRATEGY.windowMs
          || !market.tokens?.UP || !market.tokens?.DOWN) {
          this.preWindow.status = 'FUTURE_MARKET_MISMATCH';
          this.preWindow.decision = {
            at: this.now(),
            action: 'SKIP',
            reason: 'Future market identity or window boundaries did not match; no entry was attempted.',
            windowStart: targetStart,
          };
          return;
        }
        this.preWindow.market = market;
      }

      const market = this.preWindow.market;
      if (!market || market.raw?.closed || market.raw?.acceptingOrders === false) {
        this.preWindow.status = 'WAITING_FOR_PREOPEN_BOOK';
        return;
      }
      const books = await Promise.all(['UP', 'DOWN'].map(async (side) => {
        try {
          const book = await this.marketData.getBook(market.tokens[side]);
          const fetchedAt = this.now();
          if (fetchedAt > deadline || fetchedAt >= targetStart) return [side, null];
          return [side, quote(book, market, side, fetchedAt)];
        } catch {
          return [side, null];
        }
      }));
      this.preWindow.quotes = Object.fromEntries(books.filter(([, q]) => q));
      const fetchedAt = this.now();
      if (fetchedAt > deadline || fetchedAt >= targetStart) {
        this.preWindow.status = 'MISSED_PREWINDOW_DEADLINE';
        return;
      }
      const record = {
        market,
        quotes: this.preWindow.quotes,
        status: this.preWindow.status,
        decision: this.preWindow.decision,
      };
      this.tryPairEntry(record, market, state, fetchedAt);
      this.preWindow.status = state.pairEntryStatus === 'FILLED'
        ? 'PAIR_FILLED_WAITING_FOR_OPEN' : state.pairEntryStatus;
      this.preWindow.decision = record.decision || state.lastDecision;
      for (const position of this.accounts['5m'].positions) {
        if (Number(position.windowStart) !== targetStart) continue;
        position.mark = this.mark(position, this.preWindow.quotes[position.side], fetchedAt);
      }
    } finally {
      this.preWindowBusy = false;
    }
  }

  windowState(windowStart) {
    const key = String(windowStart);
    if (!this.windowTrades[key]) this.windowTrades[key] = newWindowState(windowStart);
    const state = this.windowTrades[key];
    const existing = [
      ...this.accounts['5m'].positions,
      ...this.accounts['5m'].history,
    ].filter((position) => Number(position.windowStart) === Number(windowStart));
    if (existing.length && state.pairEntryStatus !== 'FILLED') {
      state.pairEntryStatus = 'FILLED';
      state.pairEntry = state.pairEntry || {
        filledAt: Math.min(...existing.map((position) => Number(position.openedAt) || Number(windowStart))),
        positions: existing.map((position) => ({
          id: position.id,
          side: position.side,
          shares: Number(position.initialShares || position.shares || 0),
          averagePrice: position.entryPrice ?? null,
        })),
        restoredFromLedger: true,
      };
      for (const side of SIDES) {
        const order = state.takeProfitOrders?.[side] || emptyTakeProfitOrder(side);
        const position = this.accounts['5m'].positions.find((item) =>
          Number(item.windowStart) === Number(windowStart) && item.side === side);
        const closed = this.accounts['5m'].history.find((item) =>
          Number(item.windowStart) === Number(windowStart) && item.side === side);
        if (position?.takeProfitOrder) state.takeProfitOrders[side] = { ...order, ...position.takeProfitOrder };
        else if (closed?.status === 'TAKE_PROFIT_FILLED') {
          order.status = 'FILLED';
          order.filledShares = Number(closed.initialShares || closed.shares || STRATEGY.sharesPerSide);
          order.remainingShares = 0;
          state.takeProfitOrders[side] = order;
          state.takeProfitWinner ||= side;
        } else if (!position && closed) {
          order.status = order.status === 'NOT_PLACED' ? 'CANCELLED_AT_RESOLUTION' : order.status;
          state.takeProfitOrders[side] = order;
        }
      }
      this.dirty = true;
    }
    const keys = Object.keys(this.windowTrades).sort((a, b) => Number(a) - Number(b));
    for (const old of keys.slice(0, Math.max(0, keys.length - 40))) delete this.windowTrades[old];
    return state;
  }

  freshBook(record, market, side, now, requireAsks = false) {
    const q = record?.quotes?.[side];
    const validBase = !!q
      && q.tokenId === String(market.tokens?.[side])
      && Number.isFinite(Number(q.updatedAt))
      && Number(q.updatedAt) <= now
      && now - Number(q.updatedAt) <= STRATEGY.quoteFreshnessMs
      && Number.isFinite(Number(q.exchangeAt))
      && Number(q.exchangeAt) <= now + 1000
      && now - Number(q.exchangeAt) <= 5000
      && Array.isArray(q.bids);
    if (!validBase) return null;
    if (requireAsks && (!Array.isArray(q.asks) || !Number.isFinite(Number(q.bestAsk))
      || Number(q.bestAsk) <= 0 || Number(q.bestAsk) >= 1)) return null;
    return q;
  }

  decide(record, state, action, reason, details = {}, now = this.now()) {
    record.status = reason;
    record.decision = { at: now, windowStart: record.market?.start ?? null, action, reason, ...details };
    state.lastDecision = record.decision;
  }

  consider(timeframe, now) {
    if (timeframe !== '5m') return;
    const record = this.records['5m'];
    const market = record?.market;
    if (!record || !market || !this.accounts['5m'] || now < Number(market.start)) {
      if (record) {
        record.status = 'Waiting for the next 5-minute market';
        record.decision = { at: now, action: 'WAIT', reason: record.status };
      }
      return;
    }

    const state = this.windowState(Number(market.start));
    if (now >= Number(market.end)) {
      state.status = 'WINDOW_ENDED';
      this.decide(record, state, 'RESOLUTION_PENDING',
        'This window has closed. Any shares without a filled take-profit remain for official resolution.',
        { windowEnd: market.end }, now);
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      state.status = 'MARKET_CLOSED';
      this.decide(record, state, 'WAIT',
        'The current market is not accepting orders; no new pair or take-profit fill is assumed.',
        { marketId: market.id }, now);
      return;
    }

    if (state.pairEntryStatus !== 'FILLED') {
      if (state.pairEntryStatus !== 'MISSED_PREWINDOW_DEADLINE') {
        state.pairEntryStatus = 'MISSED_PREWINDOW_DEADLINE';
        state.status = 'MISSED_PREWINDOW_ENTRY';
        this.decide(record, state, 'SKIP',
          'This window can only be entered before it opens; no after-open entry will be made.',
          { entryDeadline: Number(market.start) - STRATEGY.preWindowEntryDeadlineMs }, now);
      }
      return;
    }
    this.activateTakeProfits(market, state, now);
    this.processTakeProfits(record, market, state, now);
  }

  activateTakeProfits(market, state, now) {
    if (now < Number(market.start) || state.takeProfitWinner) return;
    let activated = false;
    for (const side of SIDES) {
      const order = state.takeProfitOrders?.[side];
      if (order?.status !== 'NOT_PLACED') continue;
      const position = this.accounts['5m'].positions.find((item) =>
        Number(item.windowStart) === Number(market.start) && item.side === side);
      if (!position) continue;
      order.status = 'OPEN';
      order.placedAt = now;
      position.status = 'OPEN';
      position.takeProfitOrder = {
        ...position.takeProfitOrder,
        status: 'OPEN',
        placedAt: now,
      };
      activated = true;
    }
    if (activated) {
      state.takeProfitsActivatedAt = now;
      state.status = 'TAKE_PROFITS_RESTING';
      this.log(`Window opened; activated both $0.75 limit-sell orders for ${new Date(market.start).toISOString()}.`);
      this.dirty = true;
    }
  }

  tryPairEntry(record, market, state, now) {
    const up = this.freshBook(record, market, 'UP', now, true);
    const down = this.freshBook(record, market, 'DOWN', now, true);
    if (!up || !down) {
      state.status = 'WAITING_FOR_PAIR';
      state.pairEntryStatus = 'WAITING_FOR_QUOTES';
      this.decide(record, state, 'WAIT',
        'Waiting for fresh, matching UP and DOWN ask books before entering both 200-share legs.',
        { freshUp: !!up, freshDown: !!down }, now);
      return;
    }
    const quoteSkewMs = Math.abs(Number(up.updatedAt) - Number(down.updatedAt));
    if (quoteSkewMs > STRATEGY.quoteFreshnessMs) {
      state.status = 'WAITING_FOR_PAIR';
      state.pairEntryStatus = 'WAITING_FOR_QUOTES';
      this.decide(record, state, 'WAIT',
        'UP and DOWN books are not fresh together; waiting for aligned quotes.',
        { quoteSkewMs }, now);
      return;
    }

    const quoteKey = `${up.updatedAt}:${up.exchangeAt}|${down.updatedAt}:${down.exchangeAt}`;
    if (state.lastPairQuoteKey === quoteKey) return;
    state.lastPairQuoteKey = quoteKey;
    state.pairAttempts += 1;
    const fees = PairedBinaryBot.validFeeSchedule(market);
    if (!fees) {
      state.status = 'WAITING_FOR_FEES';
      state.pairEntryStatus = 'WAITING_FOR_FEES';
      this.decide(record, state, 'WAIT',
        'The official market fee schedule is unavailable; no fee-free pair fill was assumed.', {}, now);
      return;
    }
    const account = this.accounts['5m'];
    const upPriceCeiling = Math.min(
      Number(up.bestAsk) + STRATEGY.maxSlippagePerSide,
      STRATEGY.maxPricePerLeg,
    );
    const downPriceCeiling = Math.min(
      Number(down.bestAsk) + STRATEGY.maxSlippagePerSide,
      STRATEGY.maxPricePerLeg,
    );
    const upPlan = PairedBinaryBot.planAllOrNonePurchase({
      asks: up.asks,
      cash: account.cash,
      maxPrice: upPriceCeiling,
      requestedShares: STRATEGY.sharesPerSide,
      fees,
    });
    const downCash = account.cash - upPlan.cost - upPlan.entryFees;
    const downPlan = upPlan.filled ? PairedBinaryBot.planAllOrNonePurchase({
      asks: down.asks,
      cash: downCash,
      maxPrice: downPriceCeiling,
      requestedShares: STRATEGY.sharesPerSide,
      fees,
    }) : null;
    if (!upPlan.filled || !downPlan?.filled) {
      state.status = 'WAITING_FOR_PAIR_DEPTH';
      state.pairEntryStatus = 'WAITING_FOR_DEPTH';
      this.decide(record, state, 'WAIT',
        'Both legs must have full visible ask depth and fee-inclusive cash; no one-sided or partial pair was entered.',
        {
          maxSlippagePerSide: STRATEGY.maxSlippagePerSide,
          maxPricePerLeg: STRATEGY.maxPricePerLeg,
          up: {
            filled: upPlan.filled, visibleShares: upPlan.visibleShares,
            affordableShares: upPlan.shares, startingAsk: Number(up.bestAsk),
            priceCeiling: upPriceCeiling,
          },
          down: downPlan ? {
            filled: downPlan.filled, visibleShares: downPlan.visibleShares,
            affordableShares: downPlan.shares, startingAsk: Number(down.bestAsk),
            priceCeiling: downPriceCeiling,
          } : null,
        }, now);
      return;
    }

    const combinedAveragePrice = upPlan.entryPrice + downPlan.entryPrice;
    const combinedFees = upPlan.entryFees + downPlan.entryFees;
    const combinedCost = upPlan.cost + downPlan.cost;
    const preWindow = now < Number(market.start);
    const initialOrderStatus = preWindow ? 'NOT_PLACED' : 'OPEN';
    const initialPositionStatus = preWindow ? 'PREWINDOW_PAIR_FILLED' : 'OPEN';
    const plans = { UP: upPlan, DOWN: downPlan };
    for (const side of SIDES) {
      const plan = plans[side];
      const position = {
        id: `paired-${market.start}-${side}`,
        strategyId: STRATEGY.id,
        timeframe: '5m',
        marketId: market.id,
        marketSlug: market.slug,
        title: market.title,
        tokenId: String(market.tokens[side]),
        side,
        windowStart: market.start,
        windowEnd: market.end,
        rungKey: `paired-${side}`,
        triggerStage: 'PAIRED_ENTRY',
        ...plan,
        initialShares: plan.shares,
        initialCost: plan.cost,
        entryFees: plan.entryFees,
        fees: plan.entryFees,
        exitFees: 0,
        proceeds: 0,
        payout: 0,
        sales: [],
        feeRate: fees.rate,
        feeExponent: fees.exponent,
        openedAt: now,
        mark: null,
         status: initialPositionStatus,
        entryReason: `Bought ${STRATEGY.sharesPerSide} ${side} shares as the paired entry; swept from $${Number(side === 'UP' ? up.bestAsk : down.bestAsk).toFixed(4)} up to $${(side === 'UP' ? upPriceCeiling : downPriceCeiling).toFixed(4)} maximum.`,
        fillModel: 'PAPER_PAIRED_VISIBLE_ASK_ALL_OR_NONE',
        takeProfitOrder: {
          type: 'LIMIT_SELL',
          limitPrice: STRATEGY.takeProfitLimitPrice,
          requestedShares: STRATEGY.sharesPerSide,
          filledShares: 0,
          remainingShares: STRATEGY.sharesPerSide,
          status: initialOrderStatus,
          placedAt: preWindow ? null : now,
        },
      };
      account.cash -= plan.cost + plan.entryFees;
      position.mark = this.mark(position, record.quotes?.[side], now);
      account.positions.unshift(position);
      const tp = emptyTakeProfitOrder(side);
      tp.status = initialOrderStatus;
      tp.placedAt = preWindow ? null : now;
      state.takeProfitOrders[side] = tp;
    }

    state.pairEntryStatus = 'FILLED';
    state.status = preWindow ? 'PAIR_FILLED_WAITING_FOR_OPEN' : 'PAIR_ACTIVE';
    state.pairEntry = {
      filledAt: now,
      filledBeforeWindowOpen: preWindow,
      sharesPerSide: STRATEGY.sharesPerSide,
      upAveragePrice: upPlan.entryPrice,
      downAveragePrice: downPlan.entryPrice,
      combinedAveragePrice,
      upStartingAsk: Number(up.bestAsk),
      downStartingAsk: Number(down.bestAsk),
      upPriceCeiling,
      downPriceCeiling,
      maxSlippagePerSide: STRATEGY.maxSlippagePerSide,
      combinedCost,
      combinedFees,
      combinedCashOutlay: combinedCost + combinedFees,
      quoteSkewMs,
      upBookAt: up.updatedAt,
      downBookAt: down.updatedAt,
      upExchangeAt: up.exchangeAt,
      downExchangeAt: down.exchangeAt,
      positionIds: { UP: `paired-${market.start}-UP`, DOWN: `paired-${market.start}-DOWN` },
    };
    this.decide(record, state, preWindow ? 'PAIR_FILLED_PREWINDOW' : 'PAIR_FILLED',
      preWindow
        ? `Bought 200 UP and 200 DOWN at combined average $${combinedAveragePrice.toFixed(4)} before open; both $0.75 limit-sell orders will activate when the window starts.`
        : `Bought 200 UP and 200 DOWN at combined average $${combinedAveragePrice.toFixed(4)} using up to $${STRATEGY.maxSlippagePerSide.toFixed(2)} ask slippage per side; both $0.75 limit-sell orders are active.`,
      state.pairEntry, now);
    state.status = preWindow ? 'PAIR_FILLED_WAITING_FOR_OPEN' : 'PAIR_ACTIVE';
    this.log(`${preWindow ? 'Pre-window paired entry' : 'Paired entry'}: 200 UP at $${upPlan.entryPrice.toFixed(4)} and 200 DOWN at $${downPlan.entryPrice.toFixed(4)}; combined $${combinedAveragePrice.toFixed(4)}, fees $${combinedFees.toFixed(4)}.`);
    this.dirty = true;
  }

  syncDepth(order, q) {
    const current = new Set();
    for (const level of q.bids || []) {
      const price = Number(level.price);
      const size = Number(level.size);
      if (!Number.isFinite(price) || price + EPSILON < order.limitPrice
        || price >= 1 || !Number.isFinite(size) || size <= 0) continue;
      const key = price.toFixed(6);
      current.add(key);
      const depth = order.depthByPrice[key] || { seenSize: 0, availableSize: 0 };
      depth.availableSize = Math.min(size,
        depth.availableSize + Math.max(0, size - depth.seenSize));
      depth.seenSize = size;
      order.depthByPrice[key] = depth;
    }
    for (const [key, depth] of Object.entries(order.depthByPrice)) {
      if (current.has(key)) continue;
      depth.seenSize = 0;
      depth.availableSize = 0;
    }
  }

  startProfitReinvestment(record, market, state, sourcePosition, now) {
    if (state.profitReinvestment) return;
    const sourceSide = sourcePosition.side;
    const targetSide = SIDES.find((side) => side !== sourceSide);
    const realizedNetProfit = Number(sourcePosition.pnl || 0);
    const requestedBudgetUSD = Math.floor(Math.max(0, realizedNetProfit) * 100 + 1e-8) / 100;
    state.profitReinvestment = {
      sourceSide,
      sourcePositionId: sourcePosition.id,
      targetSide,
      realizedNetProfit,
      requestedBudgetUSD,
      status: requestedBudgetUSD > EPSILON ? 'PENDING' : 'SKIPPED_NO_NET_PROFIT',
      createdAt: now,
      attempts: 0,
      reason: requestedBudgetUSD > EPSILON
        ? 'Using only the fully closed TP leg’s realized P&L after entry and exit fees.'
        : 'The fully closed TP leg had less than one cent of positive net profit to reinvest.',
    };
    state.status = 'TAKE_PROFIT_FILLED';
    this.dirty = true;
    this.processProfitReinvestment(record, market, state, now);
  }

  processProfitReinvestment(record, market, state, now) {
    const reinvestment = state.profitReinvestment;
    if (!reinvestment || !['PENDING', 'WAITING_FOR_QUOTES', 'WAITING_FOR_FEES', 'WAITING_FOR_DEPTH', 'WAITING_FOR_CASH'].includes(reinvestment.status)) {
      return;
    }
    if (now >= Number(market.end)) {
      reinvestment.status = 'SKIPPED_WINDOW_ENDED';
      reinvestment.reason = 'The window ended before a full profit-funded add could be filled.';
      reinvestment.updatedAt = now;
      this.dirty = true;
      return;
    }
    const q = this.freshBook(record, market, reinvestment.targetSide, now, true);
    if (!q) {
      this.updateReinvestmentWait(state, 'WAITING_FOR_QUOTES',
        `Waiting for a fresh ${reinvestment.targetSide} ask book; no profit-funded add was assumed.`, now);
      return;
    }
    const fees = PairedBinaryBot.validFeeSchedule(market);
    if (!fees) {
      this.updateReinvestmentWait(state, 'WAITING_FOR_FEES',
        'The official fee schedule is unavailable; no fee-free profit-funded add was assumed.', now);
      return;
    }
    const priceCeiling = Math.min(
      Number(q.bestAsk) + STRATEGY.maxSlippagePerSide,
      STRATEGY.maxPricePerLeg,
    );
    const account = this.accounts['5m'];
    const plan = planDollarBudgetPurchase({
      asks: q.asks,
      cash: account.cash,
      maxPrice: priceCeiling,
      budgetUSD: reinvestment.requestedBudgetUSD,
      fees,
    });
    reinvestment.attempts += 1;
    reinvestment.lastAttemptAt = now;
    reinvestment.bestAsk = Number(q.bestAsk);
    reinvestment.priceCeiling = priceCeiling;
    reinvestment.visibleCost = plan.visibleCost;
    if (!plan.filled) {
      const status = plan.visibleCost + 0.00001 < reinvestment.requestedBudgetUSD
        ? 'WAITING_FOR_DEPTH' : 'WAITING_FOR_CASH';
      this.updateReinvestmentWait(state, status,
        `The $${reinvestment.requestedBudgetUSD.toFixed(2)} notional could not be fully filled within visible asks up to $${priceCeiling.toFixed(2)}; no partial add was entered.`, now);
      return;
    }

    const positionId = `paired-reinvest-${market.start}-${reinvestment.targetSide}`;
    const position = {
      id: positionId,
      strategyId: STRATEGY.id,
      timeframe: '5m',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: String(market.tokens[reinvestment.targetSide]),
      side: reinvestment.targetSide,
      windowStart: market.start,
      windowEnd: market.end,
      rungKey: 'profit-reinvestment',
      triggerStage: 'PROFIT_REINVESTMENT',
      requestedShares: plan.shares,
      shares: plan.shares,
      initialShares: plan.shares,
      cost: plan.cost,
      initialCost: plan.cost,
      entryPrice: plan.entryPrice,
      cashAvailable: account.cash,
      entryFees: plan.entryFees,
      fees: plan.entryFees,
      exitFees: 0,
      proceeds: 0,
      payout: 0,
      fills: plan.fills,
      sales: [],
      feeRate: fees.rate,
      feeExponent: fees.exponent,
      openedAt: now,
      mark: null,
      status: 'HOLD_TO_RESOLUTION_AFTER_OPPOSITE_TP',
      reinvestedProfitUSD: reinvestment.realizedNetProfit,
      entryReason: `Reinvested $${reinvestment.realizedNetProfit.toFixed(2)} realized net ${reinvestment.sourceSide} TP profit into ${plan.shares.toFixed(6)} ${reinvestment.targetSide} shares; $${plan.cost.toFixed(4)} notional plus $${plan.entryFees.toFixed(4)} entry fees.`,
      fillModel: 'PAPER_PROFIT_REINVESTMENT_VISIBLE_ASK_ALL_OR_NONE',
      priceCeiling,
      worstFillPrice: plan.fills.at(-1)?.price ?? null,
      visibleShares: q.asks
        .filter((level) => Number(level.price) <= priceCeiling + 1e-12)
        .reduce((sum, level) => sum + Number(level.size || 0), 0),
      takeProfitOrder: {
        ...emptyTakeProfitOrder(reinvestment.targetSide),
        requestedShares: plan.shares,
        remainingShares: plan.shares,
        status: 'CANCELLED_AFTER_OPPOSITE_TP',
        cancelledAt: now,
        cancelReason: `${reinvestment.sourceSide} take-profit filled first; added ${reinvestment.targetSide} shares are held for resolution.`,
      },
    };
    account.cash -= plan.cost + plan.entryFees;
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);
    reinvestment.status = 'FILLED';
    reinvestment.filledAt = now;
    reinvestment.positionId = positionId;
    reinvestment.shares = plan.shares;
    reinvestment.averagePrice = plan.entryPrice;
    reinvestment.actualNotionalUSD = plan.cost;
    reinvestment.entryFees = plan.entryFees;
    reinvestment.quoteAt = q.updatedAt;
    reinvestment.exchangeAt = q.exchangeAt;
    reinvestment.reason = `Bought ${plan.shares.toFixed(6)} ${reinvestment.targetSide} shares for $${plan.cost.toFixed(4)} notional using the $${reinvestment.realizedNetProfit.toFixed(2)} realized net profit budget; entry fees were charged separately.`;
    state.status = 'TAKE_PROFIT_FILLED';
    this.decide(record, state, 'PROFIT_REINVESTMENT_FILLED', reinvestment.reason, reinvestment, now);
    this.log(`${reinvestment.sourceSide} TP net profit $${reinvestment.realizedNetProfit.toFixed(4)} reinvested: ${plan.shares.toFixed(6)} ${reinvestment.targetSide} shares for $${plan.cost.toFixed(4)} plus $${plan.entryFees.toFixed(4)} fees.`);
    this.dirty = true;
  }

  updateReinvestmentWait(state, status, reason, now) {
    const reinvestment = state.profitReinvestment;
    const changed = reinvestment.status !== status || reinvestment.reason !== reason;
    reinvestment.status = status;
    reinvestment.reason = reason;
    reinvestment.updatedAt = now;
    if (changed) {
      const record = this.records['5m'];
      this.decide(record, state, 'PROFIT_REINVESTMENT_WAITING', reason, {
        side: reinvestment.targetSide,
        budgetUSD: reinvestment.requestedBudgetUSD,
        status,
      }, now);
    }
    this.dirty = true;
  }

  processTakeProfits(record, market, state, now) {
    if (state.takeProfitWinner) {
      this.cancelOppositeTakeProfit(state, market, state.takeProfitWinner, now);
      this.processProfitReinvestment(record, market, state, now);
      return;
    }
    const order = ['UP', 'DOWN']
      .map((side) => ({ side, order: state.takeProfitOrders[side], quote: record.quotes?.[side] }))
      .filter(({ order: tp }) => ['OPEN', 'PARTIAL'].includes(tp?.status))
      .sort((a, b) => Number(a.quote?.updatedAt || Infinity) - Number(b.quote?.updatedAt || Infinity)
        || SIDES.indexOf(a.side) - SIDES.indexOf(b.side));
    for (const { side, order: tp } of order) {
      const position = this.accounts['5m'].positions.find((item) =>
        Number(item.windowStart) === Number(market.start) && item.side === side);
      if (!position || tp.remainingShares <= EPSILON) continue;
      const q = this.freshBook(record, market, side, now, false);
      if (!q || !Array.isArray(q.bids) || q.updatedAt <= Number(tp.lastBookAt || 0)) continue;

      tp.lastBookAt = q.updatedAt;
      this.syncDepth(tp, q);
      let filledNow = 0;
      let grossProceeds = 0;
      let fees = 0;
      const levels = [...q.bids]
        .filter((level) => Number(level.price) + EPSILON >= tp.limitPrice)
        .sort((a, b) => Number(b.price) - Number(a.price));
      for (const level of levels) {
        if (tp.remainingShares <= EPSILON || position.shares <= EPSILON) break;
        const key = Number(level.price).toFixed(6);
        const depth = tp.depthByPrice[key];
        const shares = Math.floor(Math.min(tp.remainingShares, position.shares, depth?.availableSize || 0) * 1_000_000 + 1e-7) / 1_000_000;
        if (shares <= EPSILON) continue;
        const price = Number(level.price);
        const fee = Number((shares * Number(position.feeRate || 0)
          * Math.pow(price * (1 - price), Number(position.feeExponent ?? 1))).toFixed(5));
        const net = shares * price - fee;
        position.shares -= shares;
        position.exitFees = Number(position.exitFees || 0) + fee;
        position.fees = Number(position.entryFees || 0) + position.exitFees;
        position.proceeds = Number(position.proceeds || 0) + net;
        position.sales = Array.isArray(position.sales) ? position.sales : [];
        position.sales.push({
          price, shares, fee, at: now, limitPrice: tp.limitPrice,
          orderType: 'LIMIT_SELL', liquidity: 'TAKER_VISIBLE_BID',
        });
        tp.fills.push({ price, shares, fee, at: now });
        tp.filledShares += shares;
        tp.remainingShares -= shares;
        depth.availableSize -= shares;
        filledNow += shares;
        grossProceeds += shares * price;
        fees += fee;
        this.accounts['5m'].cash += net;
      }
      tp.averageFillPrice = tp.filledShares > EPSILON
        ? tp.fills.reduce((sum, fill) => sum + fill.price * fill.shares, 0) / tp.filledShares
        : null;
      position.takeProfitOrder = {
        ...position.takeProfitOrder,
        status: tp.remainingShares <= EPSILON ? 'FILLED' : filledNow > 0 ? 'PARTIAL' : 'OPEN',
        limitPrice: tp.limitPrice,
        filledShares: tp.filledShares,
        remainingShares: Math.max(0, tp.remainingShares),
        averageFillPrice: tp.averageFillPrice,
        placedAt: tp.placedAt,
      };

      if (tp.remainingShares <= EPSILON || position.shares <= EPSILON) {
        tp.remainingShares = 0;
        tp.status = 'FILLED';
        position.shares = 0;
        position.closedAt = now;
        position.exitPrice = (Number(position.proceeds || 0) + Number(position.exitFees || 0))
          / Number(position.initialShares || STRATEGY.sharesPerSide);
        position.pnl = Number(position.proceeds || 0) - Number(position.cost || 0)
          - Number(position.entryFees || 0);
        position.payout = Number(position.proceeds || 0);
        position.status = 'TAKE_PROFIT_FILLED';
        position.exitReason = `The $${tp.limitPrice.toFixed(2)} limit-sell was fully filled against visible bids at or above its limit.`;
        position.mark = null;
        position.shares = Number(position.initialShares || STRATEGY.sharesPerSide);
        this.accounts['5m'].positions = this.accounts['5m'].positions.filter((item) => item.id !== position.id);
        this.accounts['5m'].history.unshift(position);
        state.takeProfitWinner = side;
        state.status = 'TAKE_PROFIT_FILLED';
        this.cancelOppositeTakeProfit(state, market, side, now);
        this.startProfitReinvestment(record, market, state, position, now);
        this.decide(record, state, 'TAKE_PROFIT_FILLED',
          `${side} filled its $0.75 take-profit; the opposite take-profit was cancelled, its shares are held for resolution, and positive net profit is reinvested on that opposite side.`,
          { side, filledShares: tp.filledShares, averageFillPrice: tp.averageFillPrice, grossProceeds, fees }, now);
        state.status = 'TAKE_PROFIT_FILLED';
        this.log(`${side} $0.75 take-profit filled ${tp.filledShares.toFixed(2)} shares at $${tp.averageFillPrice.toFixed(4)} average; exit fees $${Number(position.exitFees || 0).toFixed(4)}.`);
        this.dirty = true;
        return;
      }

      if (filledNow > 0) {
        tp.status = 'PARTIAL';
        position.status = 'TAKE_PROFIT_PARTIAL';
        position.mark = this.mark(position, q, now);
        state.status = 'TAKE_PROFIT_PARTIAL';
        this.decide(record, state, 'TAKE_PROFIT_PARTIAL',
          `${side} limit-sell partially filled ${filledNow.toFixed(2)} shares; ${tp.remainingShares.toFixed(2)} remain at $0.75.`,
          { side, filledShares: tp.filledShares, remainingShares: tp.remainingShares, averageFillPrice: tp.averageFillPrice, fees }, now);
        this.log(`${side} $0.75 take-profit partial: ${filledNow.toFixed(2)} shares filled; ${tp.remainingShares.toFixed(2)} remain.`);
        this.dirty = true;
      }
    }
    if (!state.takeProfitWinner) {
      state.status = Object.values(state.takeProfitOrders).some((tp) => tp.status === 'PARTIAL')
        ? 'TAKE_PROFIT_PARTIAL' : 'TAKE_PROFITS_RESTING';
      if (!record.decision || record.decision.windowStart !== market.start
        || !['TAKE_PROFIT_PARTIAL', 'TAKE_PROFITS_RESTING'].includes(record.decision.action)) {
        this.decide(record, state, 'TAKE_PROFITS_RESTING',
          'Both $0.75 limit-sell take-profits remain active; fills require visible bids at or above $0.75.',
          { orders: state.takeProfitOrders }, now);
      }
    }
  }

  cancelOppositeTakeProfit(state, market, filledSide, now) {
    const otherSide = SIDES.find((side) => side !== filledSide);
    if (!otherSide) return;
    const order = state.takeProfitOrders[otherSide];
    if (!order || !['OPEN', 'PARTIAL', 'NOT_PLACED'].includes(order.status)) return;
    order.status = 'CANCELLED_AFTER_OPPOSITE_TP';
    order.cancelledAt = now;
    order.cancelReason = `${filledSide} take-profit filled first; ${otherSide} shares remain for resolution.`;
    const position = this.accounts['5m'].positions.find((item) =>
      Number(item.windowStart) === Number(market.start) && item.side === otherSide);
    if (position) {
      position.takeProfitOrder = {
        ...position.takeProfitOrder,
        status: order.status,
        cancelledAt: now,
        cancelReason: order.cancelReason,
        remainingShares: position.shares,
      };
      position.status = 'HOLD_TO_RESOLUTION_AFTER_OPPOSITE_TP';
      position.exitReason = order.cancelReason;
    }
    this.dirty = true;
  }

  async settle(now) {
    await super.settle(now);
    for (const state of Object.values(this.windowTrades)) {
      const windowEnd = Number(state.windowEnd || state.windowStart + STRATEGY.windowMs);
      if (now < windowEnd) continue;
      if (state.profitReinvestment
        && ['PENDING', 'WAITING_FOR_QUOTES', 'WAITING_FOR_FEES', 'WAITING_FOR_DEPTH', 'WAITING_FOR_CASH']
          .includes(state.profitReinvestment.status)) {
        state.profitReinvestment.status = 'SKIPPED_WINDOW_ENDED';
        state.profitReinvestment.updatedAt = now;
        state.profitReinvestment.reason = 'The window ended before a full profit-funded add could be filled.';
        this.dirty = true;
      }
      const remaining = this.accounts['5m'].positions.some((position) =>
        Number(position.windowStart) === Number(state.windowStart));
      if (!remaining && state.pairEntryStatus === 'FILLED' && state.status !== 'TAKE_PROFIT_FILLED') {
        state.status = 'RESOLVED';
        state.resolvedAt = this.now();
        this.dirty = true;
      }
    }
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    this.accounts = {
      '5m': { initialCapital: STARTING_CAPITAL, cash: STARTING_CAPITAL, positions: [], history: [], equityCurve: [] },
    };
    this.events = [];
    this.windowTrades = {};
    this.pendingEntries.clear();
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: previous?.history?.length || 0,
      archivedOpen: previous?.positions?.length || 0,
      previousCash: previous?.cash ?? null,
      reason: 'User requested a complete paper-ledger reset for the paired UP/DOWN strategy.',
    };
    this.historyResetRequestId = requestId;
    this.capitalAdjustment = null;
    this.log(`Archived ${previous?.history?.length || 0} closed trades and ${previous?.positions?.length || 0} open positions; started a fresh $${STARTING_CAPITAL.toFixed(2)} paired-strategy paper ledger.`);
    this.dirty = true;
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id || !saved.accounts?.['5m']) {
      throw new Error('Wrong paper ledger for the paired UP/DOWN strategy');
    }
    const account = saved.accounts['5m'];
    const compatible = (position) => position.strategyId === STRATEGY.id;
    if (!Number.isFinite(account.cash) || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || account.positions.some((position) => !compatible(position))
      || account.history.some((position) => !compatible(position))) {
      throw new Error('Invalid or mixed paired-strategy paper ledger');
    }
    this.accounts = saved.accounts;
    this.events = saved.events || [];
    this.windowTrades = saved.windowTrades || {};
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId || null;
    this.capitalAdjustment = saved.capitalAdjustment || null;
    this.pendingEntries.clear();
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = structuredClone({
      strategyId: STRATEGY.id,
      accounts: this.accounts,
      events: this.events,
      windowTrades: this.windowTrades,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      capitalAdjustment: this.capitalAdjustment,
      savedAt: this.now(),
    });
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
    const account = this.accounts['5m'];
    const history = account.history.slice(offset, offset + limit).map((position) => structuredClone(position));
    const totalClosed = account.history.length;
    return {
      schemaVersion: 1,
      exportedAt: this.now(),
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      ledgerReset: this.ledgerReset,
      offset,
      limit,
      totalClosed,
      nextOffset: offset + history.length < totalClosed ? offset + history.length : null,
      history,
    };
  }

  snapshot() {
    const now = this.now();
    const account = this.account('5m', now);
    account.windowSummaries = this.buildWindowSummaries(account);
    account.strategyWindowSummaries = this.buildWindowSummaries(account, STRATEGY.id);
    const record = this.records['5m'];
    const market = record?.market;
    const state = market ? this.windowTrades[String(market.start)] || this.windowState(market.start) : null;
    const upcomingStart = this.preWindow.targetStart
      || (market ? Number(market.start) + STRATEGY.windowMs
        : Math.floor(now / STRATEGY.windowMs) * STRATEGY.windowMs + STRATEGY.windowMs);
    const upcomingState = this.windowTrades[String(upcomingStart)] || null;
    const upcomingMarket = this.preWindow.market;
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const q = record?.quotes?.[side];
      return [side, q ? {
        bestBid: q.bestBid,
        bestAsk: q.bestAsk,
        updatedAt: q.updatedAt,
        exchangeAt: q.exchangeAt,
        tokenId: q.tokenId,
      } : null];
    }));
    const currentWindow = market ? {
      start: market.start,
      end: market.end,
      title: market.title,
      secondsElapsed: Math.max(0, Math.floor((now - market.start) / 1000)),
      secondsRemaining: Math.max(0, Math.ceil((market.end - now) / 1000)),
      pairEntryStatus: state.pairEntryStatus,
      pairEntry: state.pairEntry,
      maxSlippagePerSide: STRATEGY.maxSlippagePerSide,
      maxPricePerLeg: STRATEGY.maxPricePerLeg,
      takeProfitLimitPrice: STRATEGY.takeProfitLimitPrice,
      takeProfitWinner: state.takeProfitWinner,
      takeProfitOrders: state.takeProfitOrders,
      profitReinvestment: state.profitReinvestment,
      pairActive: state.pairEntryStatus === 'FILLED',
      quotes,
      trades: state,
      decision: record.decision || null,
    } : null;
    return {
      now,
      mode: 'PAPER',
      strategy: STRATEGY,
      status: this.status,
      lastError: this.lastError,
      account,
      accounts: { '5m': account },
      markets: {
        '5m': {
          timeframe: '5m',
          market: market ? {
            id: market.id, slug: market.slug, title: market.title,
            start: market.start, end: market.end, tokens: market.tokens,
            feesEnabled: market.feesEnabled, feeSchedule: market.feeSchedule,
          } : null,
          quotes,
          status: record?.status || 'Waiting for market',
          decision: record?.decision || null,
        },
      },
      currentWindow,
      upcomingWindow: {
        start: upcomingStart,
        end: upcomingStart + STRATEGY.windowMs,
        title: upcomingMarket?.title || 'Next BTC 5-minute window',
        secondsUntilStart: Math.max(0, Math.ceil((upcomingStart - now) / 1000)),
        entryDeadlineAt: upcomingStart - STRATEGY.preWindowEntryDeadlineMs,
        pairEntryStatus: upcomingState?.pairEntryStatus || 'WAITING_FOR_PREWINDOW',
        pairEntry: upcomingState?.pairEntry || null,
        status: this.preWindow.status,
        decision: this.preWindow.decision || upcomingState?.lastDecision || null,
        quotes: Object.fromEntries(SIDES.map((side) => {
          const q = this.preWindow.quotes?.[side];
          return [side, q ? {
            bestAsk: q.bestAsk,
            updatedAt: q.updatedAt,
            exchangeAt: q.exchangeAt,
            tokenId: q.tokenId,
          } : null];
        })),
      },
      windowTrades: this.windowTrades,
      websocket: this.websocket,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      persistence: {
        enabled: !!this.ledgerStore,
        lastSavedAt: this.lastSavedAt,
        error: this.persistenceError,
      },
      events: this.events,
    };
  }
}

PairedBinaryBot.STRATEGY = STRATEGY;
PairedBinaryBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
PairedBinaryBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
PairedBinaryBot.STARTING_CAPITAL = STARTING_CAPITAL;
PairedBinaryBot.validFeeSchedule = IndependentPriceRecoveryBot.validFeeSchedule;
PairedBinaryBot.planAllOrNonePurchase = IndependentPriceRecoveryBot.planAllOrNonePurchase;
PairedBinaryBot.planDollarBudgetPurchase = planDollarBudgetPurchase;

module.exports = PairedBinaryBot;
