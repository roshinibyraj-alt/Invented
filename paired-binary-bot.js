'use strict';

const IndependentPriceRecoveryBot = require('./independent-price-recovery-bot');
const STRATEGY = require('./paired-binary-strategy');

const SIDES = ['UP', 'DOWN'];
const EPSILON = 1e-8;
const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'btc5m-paired-binary-reset-20261210-v1';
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
    lastDecision: null,
  };
}

class PairedBinaryBot extends IndependentPriceRecoveryBot {
  constructor(options = {}) {
    super(options);
    this.windowTrades = {};
    this.pendingEntries.clear();
    this.pairedStrategyId = STRATEGY.id;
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
      this.tryPairEntry(record, market, state, now);
    }
    if (state.pairEntryStatus === 'FILLED') {
      this.processTakeProfits(record, market, state, now);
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
    const bestAskSum = Number(up.bestAsk) + Number(down.bestAsk);
    if (bestAskSum > STRATEGY.combinedEntryPriceLimit + EPSILON) {
      state.status = 'WAITING_FOR_SPREAD';
      state.pairEntryStatus = 'WAITING_FOR_SPREAD';
      this.decide(record, state, 'WAIT',
        `Combined best asks are $${bestAskSum.toFixed(3)}; waiting for $${STRATEGY.combinedEntryPriceLimit.toFixed(2)} or less.`,
        { upAsk: up.bestAsk, downAsk: down.bestAsk, combinedBestAsk: bestAskSum }, now);
      return;
    }

    const fees = PairedBinaryBot.validFeeSchedule(market);
    if (!fees) {
      state.status = 'WAITING_FOR_FEES';
      state.pairEntryStatus = 'WAITING_FOR_FEES';
      this.decide(record, state, 'WAIT',
        'The official market fee schedule is unavailable; no fee-free pair fill was assumed.', {}, now);
      return;
    }
    const account = this.accounts['5m'];
    const upPlan = PairedBinaryBot.planAllOrNonePurchase({
      asks: up.asks,
      cash: account.cash,
      maxPrice: STRATEGY.maxPricePerLeg,
      requestedShares: STRATEGY.sharesPerSide,
      fees,
    });
    const downCash = account.cash - upPlan.cost - upPlan.entryFees;
    const downPlan = upPlan.filled ? PairedBinaryBot.planAllOrNonePurchase({
      asks: down.asks,
      cash: downCash,
      maxPrice: STRATEGY.maxPricePerLeg,
      requestedShares: STRATEGY.sharesPerSide,
      fees,
    }) : null;
    if (!upPlan.filled || !downPlan?.filled) {
      state.status = 'WAITING_FOR_PAIR_DEPTH';
      state.pairEntryStatus = 'WAITING_FOR_DEPTH';
      this.decide(record, state, 'WAIT',
        'Both legs must have full visible ask depth and fee-inclusive cash; no one-sided or partial pair was entered.',
        {
          up: { filled: upPlan.filled, visibleShares: upPlan.visibleShares, affordableShares: upPlan.shares },
          down: downPlan ? { filled: downPlan.filled, visibleShares: downPlan.visibleShares, affordableShares: downPlan.shares } : null,
        }, now);
      return;
    }

    const combinedAveragePrice = upPlan.entryPrice + downPlan.entryPrice;
    const combinedFees = upPlan.entryFees + downPlan.entryFees;
    const combinedCost = upPlan.cost + downPlan.cost;
    if (combinedAveragePrice > STRATEGY.combinedEntryPriceLimit + EPSILON) {
      state.status = 'WAITING_FOR_SPREAD';
      state.pairEntryStatus = 'WAITING_FOR_SPREAD';
      this.decide(record, state, 'WAIT',
        `Actual swept averages total $${combinedAveragePrice.toFixed(4)}; this exceeds the $${STRATEGY.combinedEntryPriceLimit.toFixed(2)} pair-price limit.`,
        { upAverage: upPlan.entryPrice, downAverage: downPlan.entryPrice, combinedAveragePrice }, now);
      return;
    }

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
        status: 'OPEN',
        entryReason: `Bought ${STRATEGY.sharesPerSide} ${side} shares as the paired entry; combined executed averages were $${combinedAveragePrice.toFixed(4)} (limit $${STRATEGY.combinedEntryPriceLimit.toFixed(2)}).`,
        fillModel: 'PAPER_PAIRED_VISIBLE_ASK_ALL_OR_NONE',
        takeProfitOrder: {
          type: 'LIMIT_SELL',
          limitPrice: STRATEGY.takeProfitLimitPrice,
          requestedShares: STRATEGY.sharesPerSide,
          filledShares: 0,
          remainingShares: STRATEGY.sharesPerSide,
          status: 'OPEN',
          placedAt: now,
        },
      };
      account.cash -= plan.cost + plan.entryFees;
      position.mark = this.mark(position, record.quotes?.[side], now);
      account.positions.unshift(position);
      const tp = emptyTakeProfitOrder(side);
      tp.status = 'OPEN';
      tp.placedAt = now;
      state.takeProfitOrders[side] = tp;
    }

    state.pairEntryStatus = 'FILLED';
    state.status = 'PAIR_ACTIVE';
    state.pairEntry = {
      filledAt: now,
      sharesPerSide: STRATEGY.sharesPerSide,
      upAveragePrice: upPlan.entryPrice,
      downAveragePrice: downPlan.entryPrice,
      combinedAveragePrice,
      combinedCost,
      combinedFees,
      combinedCashOutlay: combinedCost + combinedFees,
      quoteSkewMs,
      upBookAt: up.updatedAt,
      downBookAt: down.updatedAt,
      positionIds: { UP: `paired-${market.start}-UP`, DOWN: `paired-${market.start}-DOWN` },
    };
    this.decide(record, state, 'PAIR_FILLED',
      `Bought 200 UP and 200 DOWN at combined average $${combinedAveragePrice.toFixed(4)}; both $0.75 limit-sell orders are active.`,
      state.pairEntry, now);
    state.status = 'PAIR_ACTIVE';
    this.log(`Paired entry: 200 UP at $${upPlan.entryPrice.toFixed(4)} and 200 DOWN at $${downPlan.entryPrice.toFixed(4)}; combined $${combinedAveragePrice.toFixed(4)}, fees $${combinedFees.toFixed(4)}.`);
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

  processTakeProfits(record, market, state, now) {
    if (state.takeProfitWinner) {
      this.cancelOppositeTakeProfit(state, market, state.takeProfitWinner, now);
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
        this.decide(record, state, 'TAKE_PROFIT_FILLED',
          `${side} filled its $0.75 take-profit; the opposite take-profit was cancelled and its remaining shares are held for official resolution.`,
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
      if (now < Number(state.windowEnd || state.windowStart + STRATEGY.windowMs)) continue;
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
      combinedEntryPriceLimit: STRATEGY.combinedEntryPriceLimit,
      takeProfitLimitPrice: STRATEGY.takeProfitLimitPrice,
      takeProfitWinner: state.takeProfitWinner,
      takeProfitOrders: state.takeProfitOrders,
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

module.exports = PairedBinaryBot;
