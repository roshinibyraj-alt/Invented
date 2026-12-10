'use strict';

const IndependentPriceRecoveryBot = require('./independent-price-recovery-bot');
const STRATEGY = require('./post-open-threshold-strategy');

const SIDES = ['UP', 'DOWN'];
const EPSILON = 1e-8;
const SHARES = STRATEGY.sharesPerEntry;
const ENTRY_PRICE = STRATEGY.entryLimitPrice;
const STOP_PRICE = STRATEGY.stopLossTrigger;
const TP_PRICE = STRATEGY.takeProfitLimitPrice;
const RESET_REQUEST_ID = 'btc5m-postopen-80-rearm-reset-20261210-v1';
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-paired-binary-tp-v1';
const STARTING_CAPITAL = 5000;

function emptyState(windowStart) {
  return {
    windowStart,
    windowEnd: windowStart + STRATEGY.windowMs,
    strategyMode: STRATEGY.id,
    status: 'OBSERVING_FIRST_MINUTE',
    phase: 'INITIAL_OBSERVATION',
    observationEndsAt: windowStart + STRATEGY.observationMs,
    firstSide: null,
    firstSideAt: null,
    firstSideBid: null,
    rearmCount: 0,
    rearmUsed: false,
    rearmAvailable: false,
    rearmSide: null,
    rearmSignalAt: null,
    entryCycle: null,
    entryOrder: null,
    activePositionId: null,
    lastDecision: null,
    events: [],
    pairEntryStatus: 'WAITING_FOR_THRESHOLD',
    pairEntry: null,
    takeProfitWinner: null,
    takeProfitOrders: {
      UP: { side: 'UP', status: 'NOT_PLACED', limitPrice: TP_PRICE },
      DOWN: { side: 'DOWN', status: 'NOT_PLACED', limitPrice: TP_PRICE },
    },
    profitReinvestment: null,
  };
}

function makerFillDepth(asks, limitPrice) {
  return (Array.isArray(asks) ? asks : [])
    .filter((level) => Number(level.price) <= limitPrice + EPSILON)
    .reduce((sum, level) => sum + Math.max(0, Number(level.size) || 0), 0);
}

class PostOpenThresholdBot extends IndependentPriceRecoveryBot {
  constructor(options = {}) {
    super(options);
    this.postOpenStrategyId = STRATEGY.id;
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
      reason: 'User requested a one-time archive and reset to $5,000 for the post-open $0.80 threshold paper strategy.',
    };
    this.historyResetRequestId = requestId;
    this.capitalAdjustment = null;
    this.log(`Archived ${previous?.history?.length || 0} closed trades and ${previous?.positions?.length || 0} open positions; started a fresh $${STARTING_CAPITAL.toFixed(2)} post-open threshold paper ledger.`);
    this.dirty = true;
  }

  windowState(windowStart) {
    const key = String(windowStart);
    if (!this.windowTrades[key]) this.windowTrades[key] = emptyState(windowStart);
    const state = this.windowTrades[key];
    const positions = [
      ...this.accounts['5m'].positions,
      ...this.accounts['5m'].history,
    ].filter((position) => Number(position.windowStart) === Number(windowStart));
    if (!state.activePositionId) {
      const active = positions.find((position) =>
        String(position.triggerStage || '').startsWith('POST_OPEN_80_')
        && this.accounts['5m'].positions.some((open) => open.id === position.id));
      if (active) {
        state.activePositionId = active.id;
        state.entryCycle = active.entryCycle || 'INITIAL';
        state.phase = 'POSITION_OPEN';
        state.status = 'POSITION_OPEN';
        state.pairEntryStatus = 'FILLED';
      }
    }
    const keys = Object.keys(this.windowTrades).sort((a, b) => Number(a) - Number(b));
    for (const old of keys.slice(0, Math.max(0, keys.length - 40))) delete this.windowTrades[old];
    return state;
  }

  freshBook(record, market, side, now, requireAsks = false) {
    const q = record?.quotes?.[side];
    const valid = !!q
      && q.tokenId === String(market.tokens?.[side])
      && Number.isFinite(Number(q.updatedAt))
      && Number(q.updatedAt) <= now
      && now - Number(q.updatedAt) <= STRATEGY.quoteFreshnessMs
      && Number.isFinite(Number(q.exchangeAt))
      && Number(q.exchangeAt) <= now + 1000
      && now - Number(q.exchangeAt) <= 5000
      && Array.isArray(q.bids);
    if (!valid) return null;
    if (requireAsks && (!Array.isArray(q.asks) || !Number.isFinite(Number(q.bestAsk))
      || Number(q.bestAsk) <= 0 || Number(q.bestAsk) >= 1)) return null;
    return q;
  }

  decide(record, state, action, reason, details = {}, now = this.now()) {
    record.status = reason;
    record.decision = {
      at: now,
      windowStart: record.market?.start ?? null,
      action,
      reason,
      ...details,
    };
    state.lastDecision = record.decision;
    state.status = action;
    this.dirty = true;
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id || !saved.accounts?.['5m']) {
      throw new Error('Wrong ledger for the post-open threshold paper strategy');
    }
    const account = saved.accounts['5m'];
    if (!Number.isFinite(account.cash) || !Array.isArray(account.positions)
      || !Array.isArray(account.history)
      || account.positions.some((position) => position.strategyId !== STRATEGY.id)
      || account.history.some((position) => position.strategyId !== STRATEGY.id)) {
      throw new Error('Invalid or mixed post-open threshold ledger');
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

  async settle(now) {
    const history = this.accounts['5m'].history;
    const before = new Set(history.map((position) => position.id));
    await IndependentPriceRecoveryBot.prototype.settle.call(this, now);
    for (const position of history) {
      if (before.has(position.id) || position.strategyId !== STRATEGY.id) continue;
      const state = this.windowTrades[String(position.windowStart)];
      if (state) {
        state.lastResolvedAt = position.closedAt;
        if (!this.accounts['5m'].positions.some((open) =>
          Number(open.windowStart) === Number(position.windowStart))) {
          state.status = 'RESOLVED';
          state.phase = 'RESOLVED';
        }
        this.dirty = true;
      }
    }
  }

  exportPaperHistory({ offset = 0, limit = 500 } = {}) {
    const history = this.accounts['5m'].history.slice(offset, offset + limit)
      .map((position) => structuredClone(position));
    return {
      schemaVersion: 1,
      exportedAt: this.now(),
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      ledgerReset: this.ledgerReset,
      offset,
      limit,
      totalClosed: this.accounts['5m'].history.length,
      nextOffset: offset + history.length < this.accounts['5m'].history.length
        ? offset + history.length : null,
      history,
    };
  }

  consider(timeframe, now) {
    if (timeframe !== '5m') return;
    const record = this.records['5m'];
    const market = record?.market;
    if (!record || !market || !this.accounts['5m'] || now < Number(market.start)) return;

    const state = this.windowState(Number(market.start));

    if (now >= Number(market.end)) {
      this.cancelEntryAtClose(state, now);
      state.status = 'WINDOW_ENDED';
      state.phase = 'WINDOW_ENDED';
      this.decide(record, state, 'WINDOW_ENDED',
        'The window ended; any open position remains for official resolution.',
        { windowEnd: market.end }, now);
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      this.cancelEntryAtClose(state, now);
      state.status = 'MARKET_NOT_ACCEPTING_ORDERS';
      this.decide(record, state, 'WAIT',
        'The current market is not accepting orders; no new fill is assumed.',
        { marketId: market.id }, now);
      return;
    }

    const activePosition = this.findActivePosition(state);
    if (activePosition) {
      const result = this.managePosition(record, market, state, activePosition, now);
      if (result === 'STOPPED') return;
      return;
    }
    if (state.phase === 'COMPLETE_TP' || state.phase === 'STOPPED_NO_REARM'
      || state.phase === 'WINDOW_ENDED') return;

    if (state.entryOrder && ['RESTING', 'WAITING_FOR_FULL_SIZE', 'WAITING_FOR_FEES', 'WAITING_FOR_CASH']
      .includes(state.entryOrder.status)) {
      const result = this.manageEntryOrder(record, market, state, now);
      if (result === 'FILLED' || result === 'RESTING') return;
      if (state.entryOrder?.status === 'CANCELLED_AT_WINDOW_END') return;
    }

    if (state.phase === 'INITIAL_OBSERVATION') {
      if (!state.firstSide) this.captureFirstQualifyingSide(record, market, state, now, 'INITIAL');
      if (now < state.observationEndsAt) {
        state.status = state.firstSide ? 'FIRST_SIDE_RECORDED' : 'OBSERVING_FIRST_MINUTE';
        this.decide(record, state, state.status,
          state.firstSide
            ? `${state.firstSide} first crossed above $0.80 during the observation minute; entry remains disabled until the full minute ends.`
            : 'Observing both sides for the first 60 seconds; no orders are placed.',
          this.signalDetails(state, now), now);
        return;
      }
      state.phase = 'INITIAL_ENTRY_READY';
    }

    if (state.phase === 'INITIAL_ENTRY_READY') {
      if (!state.firstSide) this.captureFirstQualifyingSide(record, market, state, now, 'INITIAL');
      if (!state.firstSide) {
        state.status = 'WAITING_FOR_FIRST_CROSS';
        this.decide(record, state, 'WAITING_FOR_80',
          'No side crossed above $0.80 in the first minute; waiting for the first later crossing.',
          this.signalDetails(state, now), now);
        return;
      }
      this.beginEntry(record, market, state, state.firstSide, 'INITIAL', now);
      return;
    }

    if (state.phase === 'WAITING_FOR_REARM_CROSS' && !state.rearmUsed) {
      const side = this.captureFirstQualifyingSide(record, market, state, now, 'REARM');
      if (!side) {
        state.status = 'WAITING_FOR_REARM_CROSS';
        this.decide(record, state, 'WAITING_FOR_REARM_CROSS',
          'The initial trade stopped out; watching either side for one new crossing above $0.80.',
          this.signalDetails(state, now), now);
        return;
      }
      state.rearmUsed = true;
      state.rearmCount = 1;
      state.rearmAvailable = false;
      state.phase = 'REARM_ENTRY_READY';
    }

    if (state.phase === 'REARM_ENTRY_READY') {
      if (!state.rearmSide) return;
      this.beginEntry(record, market, state, state.rearmSide, 'REARM', now);
    }
  }

  captureFirstQualifyingSide(record, market, state, now, cycle) {
    const candidates = SIDES
      .map((side) => ({ side, quote: this.freshBook(record, market, side, now, true) }))
      .filter(({ quote }) => quote && Number(quote.bestBid) > STRATEGY.triggerPrice)
      .sort((a, b) => Number(a.quote.exchangeAt) - Number(b.quote.exchangeAt)
        || SIDES.indexOf(a.side) - SIDES.indexOf(b.side));
    const chosen = candidates[0];
    if (!chosen) return null;

    if (cycle === 'INITIAL') {
      if (state.firstSide) return state.firstSide;
      state.firstSide = chosen.side;
      state.firstSideAt = Number(chosen.quote.exchangeAt) || now;
      state.firstSideBid = Number(chosen.quote.bestBid);
      state.phase = now < state.observationEndsAt ? 'INITIAL_OBSERVATION' : 'INITIAL_ENTRY_READY';
      state.status = now < state.observationEndsAt ? 'FIRST_SIDE_RECORDED' : 'INITIAL_ENTRY_READY';
      this.addStateEvent(state, 'FIRST_SIDE_CROSSED_80', {
        side: chosen.side, bid: Number(chosen.quote.bestBid), at: state.firstSideAt,
      });
      this.dirty = true;
      return chosen.side;
    }

    if (state.rearmSide || state.rearmUsed) return state.rearmSide;
    state.rearmSide = chosen.side;
    state.rearmSignalAt = Number(chosen.quote.exchangeAt) || now;
    state.rearmSignalBid = Number(chosen.quote.bestBid);
    this.addStateEvent(state, 'REARM_SIDE_CROSSED_80', {
      side: chosen.side, bid: state.rearmSignalBid, at: state.rearmSignalAt,
    });
    this.dirty = true;
    return chosen.side;
  }

  beginEntry(record, market, state, side, cycle, now) {
    const q = this.freshBook(record, market, side, now, true);
    if (!q) {
      state.status = 'WAITING_FOR_FRESH_ENTRY_BOOK';
      this.decide(record, state, 'WAITING_FOR_FRESH_BOOK',
        `Waiting for a fresh ${side} ask book before the 200-share $0.70 entry.`,
        { side, cycle }, now);
      return;
    }
    if (!state.entryOrder || state.entryOrder.cycle !== cycle) {
      state.entryOrder = {
        id: `post-open-80-${market.start}-${cycle.toLowerCase()}`,
        side,
        cycle,
        type: 'LIMIT_BUY',
        limitPrice: ENTRY_PRICE,
        requestedShares: SHARES,
        filledShares: 0,
        remainingShares: SHARES,
        status: 'CREATED',
        createdAt: now,
        placedAt: null,
        lastBookAt: null,
        fills: [],
      };
      state.entryCycle = cycle;
    }

    if (Number(q.bestAsk) <= ENTRY_PRICE + EPSILON) {
      this.tryImmediateTakerEntry(record, market, state, q, now);
      return;
    }

    if (Number(this.accounts['5m'].cash) + EPSILON < SHARES * ENTRY_PRICE) {
      state.entryOrder.status = 'WAITING_FOR_CASH';
      state.status = 'WAITING_FOR_CASH';
      this.decide(record, state, 'WAITING_FOR_CASH',
        `The $${(SHARES * ENTRY_PRICE).toFixed(2)} maker order cannot be reserved from available paper cash.`,
        { side, cycle }, now);
      return;
    }
    state.entryOrder.status = 'RESTING';
    state.entryOrder.placedAt = now;
    state.entryOrder.lastBookAt = Number(q.updatedAt);
    state.entryOrder.liquidity = 'MAKER';
    state.phase = cycle === 'INITIAL' ? 'INITIAL_ENTRY_RESTING' : 'REARM_ENTRY_RESTING';
    state.status = 'LIMIT_BUY_RESTING';
    state.entryOrder.reason = 'Resting 200-share $0.70 maker limit; waiting for a full-size strict ask-through.';
    this.decide(record, state, 'LIMIT_BUY_RESTING',
      `Resting 200-share ${side} limit buy at $0.70; entry requires the complete size.`,
      { side, cycle, limitPrice: ENTRY_PRICE, shares: SHARES }, now);
    this.dirty = true;
  }

  manageEntryOrder(record, market, state, now) {
    const order = state.entryOrder;
    if (!order || !['RESTING', 'WAITING_FOR_FULL_SIZE', 'WAITING_FOR_FEES', 'WAITING_FOR_CASH']
      .includes(order.status)) return null;
    if (now >= Number(market.end)) {
      this.cancelEntryAtClose(state, now);
      return 'CANCELLED';
    }
    const q = this.freshBook(record, market, order.side, now, true);
    if (!q || Number(q.updatedAt) <= Number(order.lastBookAt || order.placedAt || 0)) return 'RESTING';

    if (order.status === 'RESTING') {
      if (Number(q.bestAsk) <= ENTRY_PRICE + EPSILON
        && makerFillDepth(q.asks, ENTRY_PRICE) + EPSILON >= order.requestedShares) {
        const position = this.createPosition(record, market, state, order.side, order.cycle, {
          shares: order.requestedShares,
          entryPrice: ENTRY_PRICE,
          cost: order.requestedShares * ENTRY_PRICE,
          entryFees: 0,
          fills: [{ price: ENTRY_PRICE, shares: order.requestedShares, fee: 0, liquidity: 'MAKER', at: now }],
          execution: 'RESTING_MAKER_LIMIT',
          quote: q,
        }, now);
        order.status = 'FILLED';
        order.filledShares = order.requestedShares;
        order.remainingShares = 0;
        order.fills = position.fills;
        order.filledAt = now;
        order.averageFillPrice = ENTRY_PRICE;
        order.rebateCredited = 0;
        this.finishEntryState(record, state, position, order, now);
        this.log(`${order.side} maker limit fully filled: ${SHARES} shares at $${ENTRY_PRICE.toFixed(2)}; no fee or unverified rebate was credited.`);
        return 'FILLED';
      }
      order.lastBookAt = Number(q.updatedAt);
      state.status = 'LIMIT_BUY_RESTING';
      this.decide(record, state, 'LIMIT_BUY_RESTING',
        `The $0.70 ${order.side} maker limit is resting; current depth does not support all 200 shares.`,
        { side: order.side, visibleThroughShares: makerFillDepth(q.asks, ENTRY_PRICE), requiredShares: SHARES },
        now);
      this.dirty = true;
      return 'RESTING';
    }

    if (Number(q.bestAsk) <= ENTRY_PRICE + EPSILON) {
      this.tryImmediateTakerEntry(record, market, state, q, now);
    } else {
      if (Number(this.accounts['5m'].cash) + EPSILON < SHARES * ENTRY_PRICE) {
        order.status = 'WAITING_FOR_CASH';
        state.status = 'WAITING_FOR_CASH';
        order.lastBookAt = Number(q.updatedAt);
        this.decide(record, state, 'WAITING_FOR_CASH',
          'The $140 resting buy cannot be reserved from available paper cash.',
          { side: order.side, cycle: order.cycle }, now);
        return 'RESTING';
      }
      order.status = 'RESTING';
      order.placedAt = now;
      order.lastBookAt = Number(q.updatedAt);
      order.liquidity = 'MAKER';
      state.phase = order.cycle === 'INITIAL' ? 'INITIAL_ENTRY_RESTING' : 'REARM_ENTRY_RESTING';
      state.status = 'LIMIT_BUY_RESTING';
      this.dirty = true;
    }
    return order.status === 'FILLED' ? 'FILLED' : 'RESTING';
  }

  tryImmediateTakerEntry(record, market, state, q, now) {
    const fees = IndependentPriceRecoveryBot.validFeeSchedule(market);
    if (!fees) {
      state.entryOrder.status = 'WAITING_FOR_FEES';
      state.entryOrder.lastBookAt = Number(q.updatedAt);
      state.status = 'WAITING_FOR_FEES';
      this.decide(record, state, 'WAITING_FOR_FEES',
        'No official taker fee schedule is available; the immediate buy is not assumed fee-free.',
        { side: state.entryOrder.side, cycle: state.entryOrder.cycle }, now);
      return;
    }
    const plan = IndependentPriceRecoveryBot.planAllOrNonePurchase({
      asks: q.asks,
      cash: this.accounts['5m'].cash,
      maxPrice: ENTRY_PRICE,
      requestedShares: SHARES,
      fees,
    });
    state.entryOrder.lastBookAt = Number(q.updatedAt);
    state.entryOrder.liquidity = 'TAKER';
    state.entryOrder.feeSchedule = fees;
    if (!plan.filled) {
      const status = Number(this.accounts['5m'].cash) + EPSILON < SHARES * ENTRY_PRICE
        ? 'WAITING_FOR_CASH' : 'WAITING_FOR_FULL_SIZE';
      state.entryOrder.status = status;
      state.status = status;
      this.decide(record, state, status,
        `The immediate $0.70-capped taker buy did not have fee-inclusive cash and visible depth for all ${SHARES} shares; no partial entry was recorded.`,
        { side: state.entryOrder.side, cycle: state.entryOrder.cycle,
          visibleShares: plan.visibleShares, shortfallShares: plan.shortfallShares },
        now);
      this.dirty = true;
      return;
    }
    const position = this.createPosition(record, market, state, state.entryOrder.side, state.entryOrder.cycle, {
      shares: plan.shares,
      entryPrice: plan.entryPrice,
      cost: plan.cost,
      entryFees: plan.entryFees,
      fills: plan.fills.map((fill) => ({ ...fill, liquidity: 'TAKER', at: now })),
      execution: 'IMMEDIATE_MARKETABLE_LIMIT',
      quote: q,
    }, now);
    state.entryOrder.status = 'FILLED';
    state.entryOrder.filledShares = plan.shares;
    state.entryOrder.remainingShares = 0;
    state.entryOrder.fills = position.fills;
    state.entryOrder.filledAt = now;
    state.entryOrder.averageFillPrice = plan.entryPrice;
    state.entryOrder.entryFees = plan.entryFees;
    state.entryOrder.priceCeiling = ENTRY_PRICE;
    this.finishEntryState(record, state, position, state.entryOrder, now);
    this.log(`${position.side} immediate taker entry fully filled: ${SHARES} shares at $${plan.entryPrice.toFixed(4)} average; entry fees $${plan.entryFees.toFixed(4)}.`);
  }

  createPosition(record, market, state, side, cycle, plan, now) {
    const account = this.accounts['5m'];
    const position = {
      id: `post-open-80-${market.start}-${cycle.toLowerCase()}-${side}`,
      strategyId: STRATEGY.id,
      timeframe: '5m',
      asset: 'BTC',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: String(market.tokens[side]),
      side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      entryCycle: cycle,
      triggerStage: cycle === 'REARM' ? 'POST_OPEN_80_REARM' : 'POST_OPEN_80_INITIAL',
      initialShares: plan.shares,
      shares: plan.shares,
      cost: plan.cost,
      initialCost: plan.cost,
      entryPrice: plan.entryPrice,
      entryFees: plan.entryFees,
      fees: plan.entryFees,
      exitFees: 0,
      proceeds: 0,
      payout: 0,
      sales: [],
      fills: plan.fills,
      feeRate: Number(IndependentPriceRecoveryBot.validFeeSchedule(market)?.rate ?? 0),
      feeExponent: Number(IndependentPriceRecoveryBot.validFeeSchedule(market)?.exponent ?? 1),
      openedAt: now,
      status: 'OPEN',
      mark: null,
      unrealizedPnl: null,
      execution: plan.execution,
      entryReason: `${cycle} entry after ${side} best bid crossed above $0.80; 200 shares at or below $0.70.`,
      makerRebateCredited: 0,
      makerRebateRateVerified: false,
      syntheticTakeProfitCreditPerShare: 1,
      takeProfitOrder: {
        side,
        status: 'RESTING',
        type: 'LIMIT_SELL',
        limitPrice: TP_PRICE,
        requestedShares: plan.shares,
        filledShares: 0,
        remainingShares: plan.shares,
        placedAt: now,
        fills: [],
      },
      stopLoss: {
        triggerPrice: STOP_PRICE,
        type: 'MARKET_SELL',
        status: 'ARMED',
      },
    };
    account.cash = Number(account.cash) - plan.cost - plan.entryFees;
    position.mark = this.mark(position, plan.quote, now);
    account.positions.unshift(position);
    state.takeProfitOrders[side] = position.takeProfitOrder;
    state.activePositionId = position.id;
    state.entryCycle = cycle;
    state.status = 'POSITION_OPEN';
    state.phase = 'POSITION_OPEN';
    state.pairEntryStatus = 'FILLED';
    this.dirty = true;
    return position;
  }

  finishEntryState(record, state, position, order, now) {
    order.status = 'FILLED';
    state.activePositionId = position.id;
    state.entryCycle = position.entryCycle;
    state.status = 'POSITION_OPEN';
    state.phase = 'POSITION_OPEN';
    state.pairEntryStatus = 'FILLED';
    state.lastDecision = {
      at: now,
      windowStart: state.windowStart,
      action: 'ENTRY_FILLED',
      reason: `${position.entryCycle} ${position.side} 200-share entry filled.`,
      side: position.side,
      shares: position.shares,
      averagePrice: position.entryPrice,
      entryFees: position.entryFees,
      execution: position.execution,
    };
    record.status = state.lastDecision.reason;
    record.decision = state.lastDecision;
    this.addStateEvent(state, 'ENTRY_FILLED', {
      side: position.side, cycle: position.entryCycle, shares: position.shares,
      price: position.entryPrice, fees: position.entryFees, at: now,
    });
    this.dirty = true;
  }

  managePosition(record, market, state, position, now) {
    const q = this.freshBook(record, market, position.side, now, false);
    if (!q) return 'WAITING_FOR_BOOK';
    if (Number(q.bestBid) <= STOP_PRICE + EPSILON) {
      const stopped = this.marketStopExit(record, market, state, position, q, now);
      if (stopped === 'STOPPED') return 'STOPPED';
      return stopped;
    }
    if (Number(q.bestBid) + EPSILON >= TP_PRICE) {
      this.limitTakeProfit(record, state, position, q, now);
      return position.shares <= EPSILON ? 'TP_FILLED' : 'TP_ACTIVE';
    }
    position.mark = this.mark(position, q, now);
    position.unrealizedPnl = Number(position.mark?.unrealizedPnl ?? 0);
    state.status = 'POSITION_OPEN';
    this.decide(record, state, 'POSITION_OPEN',
      `${position.side} ${position.shares.toFixed(2)} shares remain open; stop is $0.50 and take-profit is $0.99 (synthetic $1 paper credit).`,
      { side: position.side, shares: position.shares, bestBid: q.bestBid,
        stopPrice: STOP_PRICE, takeProfitPrice: TP_PRICE }, now);
    this.dirty = true;
    return 'OPEN';
  }

  marketStopExit(record, market, state, position, q, now) {
    const fees = IndependentPriceRecoveryBot.validFeeSchedule(market);
    if (!fees) {
      state.status = 'STOP_WAITING_FOR_FEES';
      this.decide(record, state, 'STOP_WAITING_FOR_FEES',
        'Stop condition is active, but the official taker fee schedule is unavailable; no fee-free exit was assumed.',
        { side: position.side, bestBid: q.bestBid }, now);
      return 'WAITING_FOR_FEES';
    }
    if (Number(q.updatedAt) <= Number(position.lastStopBookAt || 0)) return 'STOP_PARTIAL';
    position.lastStopBookAt = Number(q.updatedAt);
    const account = this.accounts['5m'];
    let sold = 0;
    let gross = 0;
    let exitFees = 0;
    for (const level of [...q.bids].sort((a, b) => Number(b.price) - Number(a.price))) {
      if (position.shares - sold <= EPSILON) break;
      const available = Math.max(0, Number(level.size) || 0);
      const shares = Math.min(position.shares - sold, available);
      if (shares <= EPSILON) continue;
      const price = Number(level.price);
      const fee = Number((shares * fees.rate
        * Math.pow(price * (1 - price), fees.exponent)).toFixed(5));
      const proceeds = shares * price - fee;
      sold += shares;
      gross += shares * price;
      exitFees += fee;
      account.cash += proceeds;
      position.proceeds = Number(position.proceeds || 0) + proceeds;
      position.exitFees = Number(position.exitFees || 0) + fee;
      position.fees = Number(position.entryFees || 0) + position.exitFees;
      position.shares -= shares;
      position.sales.push({ price, shares, fee, at: now, liquidity: 'TAKER_MARKET_STOP' });
    }
    if (sold <= EPSILON) return 'STOP_PARTIAL';
    if (position.shares <= EPSILON) {
      position.takeProfitOrder.status = 'CANCELLED_AFTER_STOP';
      this.closePosition(state, position, now, 'STOPPED', 'STOP_LOSS',
        `The $0.50 stop triggered a market sell; average fill ${(gross / sold).toFixed(4)}.`, q);
      state.rearmAvailable = state.rearmCount < 1;
      if (state.rearmAvailable) {
        state.phase = 'WAITING_FOR_REARM_CROSS';
        state.status = 'REARM_AVAILABLE';
        state.activePositionId = null;
        state.entryOrder = null;
        this.addStateEvent(state, 'REARM_ARMED_AFTER_STOP', { at: now, completedRearms: state.rearmCount });
      } else {
        state.phase = 'STOPPED_NO_REARM';
        state.status = 'STOPPED_NO_REARM';
      }
      this.decide(record, state, state.rearmAvailable ? 'REARM_AVAILABLE' : 'STOPPED_NO_REARM',
        state.rearmAvailable
          ? 'The position stopped out; one rearm remains. Either side must cross above $0.80 again.'
          : 'The rearm has already been used; no further entry is allowed this window.',
        { side: position.side, soldShares: sold, averageFillPrice: gross / sold,
          exitFees, rearmAvailable: state.rearmAvailable }, now);
      return 'STOPPED';
    }
    position.status = 'OPEN';
    position.exitStatus = 'STOP_PARTIAL';
    position.mark = this.mark(position, q, now);
    position.unrealizedPnl = Number(position.mark?.unrealizedPnl ?? 0);
    state.status = 'STOP_PARTIAL';
    this.decide(record, state, 'STOP_PARTIAL',
      `${sold.toFixed(2)} shares sold at market after the $0.50 stop; the remaining ${position.shares.toFixed(2)} stay under the stop.`,
      { side: position.side, soldShares: sold, remainingShares: position.shares,
        averageFillPrice: gross / sold, exitFees }, now);
    this.dirty = true;
    return 'STOP_PARTIAL';
  }

  limitTakeProfit(record, state, position, q, now) {
    if (Number(q.updatedAt) <= Number(position.lastTpBookAt || 0)) return;
    position.lastTpBookAt = Number(q.updatedAt);
    let sold = 0;
    const levels = [...q.bids]
      .filter((level) => Number(level.price) + EPSILON >= TP_PRICE)
      .sort((a, b) => Number(b.price) - Number(a.price));
    for (const level of levels) {
      if (position.shares - sold <= EPSILON) break;
      const shares = Math.min(position.shares - sold, Math.max(0, Number(level.size) || 0));
      if (shares <= EPSILON) continue;
      sold += shares;
      position.shares -= shares;
      const syntheticProceeds = shares * STRATEGY.takeProfitPaperCreditPerShare;
      position.proceeds = Number(position.proceeds || 0) + syntheticProceeds;
      this.accounts['5m'].cash += syntheticProceeds;
      position.sales.push({
        price: TP_PRICE,
        shares,
        fee: 0,
        at: now,
        liquidity: 'PAPER_LIMIT_TP',
        syntheticCreditPerShare: STRATEGY.takeProfitPaperCreditPerShare,
      });
      position.takeProfitOrder.filledShares += shares;
      position.takeProfitOrder.remainingShares = Math.max(0, position.shares);
      position.takeProfitOrder.fills.push({
        price: TP_PRICE, creditPerShare: STRATEGY.takeProfitPaperCreditPerShare,
        shares, fee: 0, at: now,
      });
    }
    if (sold <= EPSILON) return;
    if (position.shares <= EPSILON) {
      position.takeProfitOrder.status = 'FILLED';
      position.status = 'TAKE_PROFIT_FILLED';
      this.closePosition(state, position, now, 'TAKE_PROFIT_FILLED', 'TAKE_PROFIT',
        'The $0.99 limit sell filled; this paper strategy credits the requested synthetic $1.00 per share.', q);
      state.takeProfitWinner = position.side;
      state.phase = 'COMPLETE_TP';
      state.status = 'TAKE_PROFIT_FILLED';
      state.activePositionId = null;
      this.decide(record, state, 'TAKE_PROFIT_FILLED',
        `The $0.99 take-profit completed; the paper ledger credited $${STRATEGY.takeProfitPaperCreditPerShare.toFixed(2)} per share. No rearm follows a take-profit.`,
        { side: position.side, shares: sold, syntheticCreditPerShare: 1 }, now);
    } else {
      position.takeProfitOrder.status = 'PARTIAL';
      position.status = 'OPEN';
      state.status = 'TAKE_PROFIT_PARTIAL';
      this.decide(record, state, 'TAKE_PROFIT_PARTIAL',
        `${sold.toFixed(2)} shares sold at the $0.99 TP; ${position.shares.toFixed(2)} remain under the stop and TP.`,
        { side: position.side, soldShares: sold, remainingShares: position.shares,
          syntheticCreditPerShare: 1 }, now);
    }
    this.dirty = true;
  }

  closePosition(state, position, now, status, exitReason, quote) {
    position.closedAt = now;
    position.exitReason = exitReason;
    position.status = status;
    position.exitPrice = position.initialShares > 0
      ? Number(position.proceeds || 0) / Number(position.initialShares) : null;
    position.pnl = Number(position.proceeds || 0) - Number(position.cost || 0)
      - Number(position.entryFees || 0);
    position.payout = Number(position.proceeds || 0);
    position.unrealizedPnl = null;
    position.mark = null;
    position.closedShares = Number(position.initialShares || 0);
    position.shares = 0;
    this.accounts['5m'].positions = this.accounts['5m'].positions
      .filter((item) => item.id !== position.id);
    position.shares = position.closedShares;
    this.accounts['5m'].history.unshift(position);
    this.addStateEvent(state, exitReason, {
      side: position.side, cycle: position.entryCycle, pnl: position.pnl, at: now,
      quoteAt: quote?.updatedAt ?? null,
    });
    if (exitReason === 'STOP_LOSS') {
      state.activePositionId = null;
      state.entryOrder = null;
    }
    this.dirty = true;
  }

  findActivePosition(state) {
    return this.accounts['5m'].positions.find((position) =>
      position.id === state.activePositionId);
  }

  cancelEntryAtClose(state, now) {
    const order = state.entryOrder;
    if (!order || !['RESTING', 'WAITING_FOR_FULL_SIZE', 'WAITING_FOR_FEES', 'WAITING_FOR_CASH']
      .includes(order.status)) return;
    order.status = 'CANCELLED_AT_WINDOW_END';
    order.cancelledAt = now;
    order.remainingShares = order.requestedShares - order.filledShares;
    state.status = 'ENTRY_CANCELLED_AT_WINDOW_END';
    this.addStateEvent(state, 'ENTRY_CANCELLED_AT_WINDOW_END', { at: now, side: order.side });
    this.dirty = true;
  }

  signalDetails(state, now) {
    return {
      observationEndsAt: state.observationEndsAt,
      firstSide: state.firstSide,
      firstSideAt: state.firstSideAt,
      firstSideBid: state.firstSideBid,
      rearmCount: state.rearmCount,
      rearmUsed: state.rearmUsed,
      secondsElapsed: Math.max(0, Math.floor((now - state.windowStart) / 1000)),
    };
  }

  addStateEvent(state, type, details) {
    state.events = Array.isArray(state.events) ? state.events : [];
    state.events.unshift({ type, ...details });
    state.events = state.events.slice(0, 40);
    this.dirty = true;
  }

  snapshot() {
    const now = this.now();
    const account = this.account('5m', now);
    account.windowSummaries = this.buildWindowSummaries(account);
    account.strategyWindowSummaries = this.buildWindowSummaries(account, STRATEGY.id);
    const record = this.records['5m'];
    const market = record?.market;
    const state = market ? this.windowState(Number(market.start)) : null;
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
      quotes,
      postOpenStrategy: state ? {
        status: state.status,
        phase: state.phase,
        observationEndsAt: state.observationEndsAt,
        firstSide: state.firstSide,
        firstSideAt: state.firstSideAt,
        firstSideBid: state.firstSideBid,
        rearmCount: state.rearmCount,
        rearmUsed: state.rearmUsed,
        rearmAvailable: state.rearmAvailable,
        rearmSide: state.rearmSide,
        entryOrder: state.entryOrder,
        activePositionId: state.activePositionId,
        events: state.events,
        lastDecision: state.lastDecision,
      } : null,
      decision: record.decision || null,
    } : null;
    const upcomingStart = market
      ? Number(market.start) + STRATEGY.windowMs
      : Math.floor(now / STRATEGY.windowMs) * STRATEGY.windowMs + STRATEGY.windowMs;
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
        status: 'NO_PREWINDOW_ENTRY',
        secondsUntilStart: Math.max(0, Math.ceil((upcomingStart - now) / 1000)),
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

PostOpenThresholdBot.STRATEGY = STRATEGY;
PostOpenThresholdBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
PostOpenThresholdBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
PostOpenThresholdBot.STARTING_CAPITAL = STARTING_CAPITAL;

module.exports = PostOpenThresholdBot;
