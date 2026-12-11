'use strict';

const IndependentPriceRecoveryBot = require('./independent-price-recovery-bot');
const STRATEGY = require('./post-open-threshold-strategy');

const SIDES = ['UP', 'DOWN'];
const EPSILON = 1e-8;
const SHARES = STRATEGY.sharesPerEntry;
const TRIGGER_PRICE = STRATEGY.triggerPrice;
const TRIGGER_MAX_PRICE = STRATEGY.triggerMaxPrice;
const STOP_PRICE = STRATEGY.stopLossTrigger;
const TP_PRICE = STRATEGY.takeProfitLimitPrice;
const RESET_REQUEST_ID = 'btc5m-shadow-two-stop-gate-reset-20261211-v1';
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-post-open-070-stop-flip-v1';
const PREVIOUS_PAIRED_STRATEGY_ID = 'invented-btc5m-paired-binary-tp-v1';
const STARTING_CAPITAL = 5000;

function emptyState(windowStart) {
  return {
    windowStart,
    windowEnd: windowStart + STRATEGY.windowMs,
    strategyMode: STRATEGY.id,
    executionMode: null,
    stopLossCount: 0,
    shadowQualificationAt: null,
    nextWindowMode: 'SHADOW',
    status: 'OBSERVING_FIRST_MINUTE',
    phase: 'INITIAL_OBSERVATION',
    observationEndsAt: windowStart + STRATEGY.observationMs,
    firstSide: null,
    firstSideAt: null,
    firstSideAsk: null,
    entryCycle: null,
    entryOrder: null,
    activePositionId: null,
    initialPositionId: null,
    oppositePositionId: null,
    initialTakeProfitComplete: false,
    stopLossTriggeredAt: null,
    flipCount: 0,
    recoveryTargetNetProfit: STRATEGY.recoveryTargetNetProfit,
    oppositeEntryOrder: {
      cycle: 'OPPOSITE',
      type: 'MARKET_BUY_FOK_NO_PRICE_CAP',
      triggerPrice: STOP_PRICE,
      priceCap: null,
      requestedShares: null,
      filledShares: 0,
      status: 'WAITING_FOR_INITIAL_FILL',
      side: null,
      triggeredAt: null,
      recoveryRequiredProfit: null,
      realizedWindowPnlBeforeFlip: null,
      expectedWindowNetAtTakeProfit: null,
      lastAttemptBookAt: null,
      fills: [],
    },
    lastDecision: null,
    events: [],
    takeProfitWinner: null,
    takeProfitOrders: {
      UP: { side: 'UP', status: 'NOT_PLACED', limitPrice: TP_PRICE },
      DOWN: { side: 'DOWN', status: 'NOT_PLACED', limitPrice: TP_PRICE },
    },
    profitReinvestment: null,
  };
}

function marketFokPurchase({ asks, cash, requestedShares, fees }) {
  const scale = 1_000_000;
  const requestedUnits = Math.round(Number(requestedShares) * scale);
  const availableCash = Number(cash);
  if (!(requestedUnits > 0) || !Number.isFinite(availableCash) || availableCash < 0
    || !fees || !Number.isFinite(fees.rate) || fees.rate < 0
    || !Number.isFinite(fees.exponent) || fees.exponent < 0) {
    return { filled: false, shares: 0, cost: 0, entryFees: 0, fills: [],
      visibleShares: 0, shortfallShares: Number(requestedShares) || 0, cashShortfall: false };
  }
  const levels = (Array.isArray(asks) ? asks : [])
    .map((level) => ({ price: Number(level.price), size: Number(level.size) }))
    .filter((level) => Number.isFinite(level.price) && level.price > 0 && level.price <= 1
      && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => a.price - b.price);
  const visibleUnits = levels.reduce((sum, level) => (
    sum + Math.max(0, Math.floor(level.size * scale + 1e-7))
  ), 0);
  let remainingUnits = requestedUnits;
  let cost = 0;
  let entryFees = 0;
  const fills = [];
  for (const level of levels) {
    if (remainingUnits <= 0) break;
    let units = Math.min(remainingUnits, Math.floor(level.size * scale + 1e-7));
    if (!units) continue;
    const perShareFee = fees.rate * Math.pow(level.price * (1 - level.price), fees.exponent);
    const cashBefore = Math.max(0, availableCash - cost - entryFees - 0.00001);
    units = Math.min(units, Math.floor((cashBefore / (level.price + perShareFee)) * scale + 1e-7));
    let quantity = units / scale;
    let fee = quantity > 0 ? Number((quantity * perShareFee).toFixed(5)) : 0;
    while (units > 0 && cost + quantity * level.price + entryFees + fee > availableCash + EPSILON) {
      units -= 1;
      quantity = units / scale;
      fee = quantity > 0 ? Number((quantity * perShareFee).toFixed(5)) : 0;
    }
    if (!units) continue;
    fills.push({ price: level.price, shares: quantity, fee, allocation: 'MARKET_FOK' });
    cost += quantity * level.price;
    entryFees += fee;
    remainingUnits -= units;
  }
  const filled = remainingUnits <= 0;
  if (!filled) {
    return {
      filled: false,
      shares: 0,
      cost: 0,
      entryFees: 0,
      fills: [],
      visibleShares: visibleUnits / scale,
      shortfallShares: remainingUnits / scale,
      worstVisibleAsk: levels.at(-1)?.price ?? null,
      cashShortfall: visibleUnits >= requestedUnits,
    };
  }
  const shares = requestedUnits / scale;
  return {
    filled: true,
    shares,
    cost,
    entryFees,
    entryPrice: cost / shares,
    fills,
    visibleShares: visibleUnits / scale,
    shortfallShares: 0,
    worstVisibleAsk: fills.at(-1)?.price ?? null,
    cashShortfall: false,
  };
}

function marketFokSale({ bids, requestedShares, fees }) {
  const scale = 1_000_000;
  const requestedUnits = Math.round(Number(requestedShares) * scale);
  if (!(requestedUnits > 0) || !fees || !Number.isFinite(fees.rate) || fees.rate < 0
    || !Number.isFinite(fees.exponent) || fees.exponent < 0) {
    return { filled: false, shares: 0, grossProceeds: 0, exitFees: 0, proceeds: 0,
      fills: [], visibleShares: 0, shortfallShares: Number(requestedShares) || 0 };
  }
  const levels = (Array.isArray(bids) ? bids : [])
    .map((level) => ({ price: Number(level.price), size: Number(level.size) }))
    .filter((level) => Number.isFinite(level.price) && level.price > 0 && level.price <= 1
      && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => b.price - a.price);
  const visibleUnits = levels.reduce((sum, level) => (
    sum + Math.max(0, Math.floor(level.size * scale + 1e-7))
  ), 0);
  let remainingUnits = requestedUnits;
  let grossProceeds = 0;
  let exitFees = 0;
  const fills = [];
  for (const level of levels) {
    if (remainingUnits <= 0) break;
    const units = Math.min(remainingUnits, Math.floor(level.size * scale + 1e-7));
    if (!units) continue;
    const shares = units / scale;
    const gross = shares * level.price;
    const perShareFee = fees.rate * Math.pow(level.price * (1 - level.price), fees.exponent);
    const fee = Number((shares * perShareFee).toFixed(5));
    fills.push({ price: level.price, shares, grossProceeds: gross, fee, allocation: 'MARKET_FOK' });
    grossProceeds += gross;
    exitFees += fee;
    remainingUnits -= units;
  }
  if (remainingUnits > 0) {
    return {
      filled: false, shares: 0, grossProceeds: 0, exitFees: 0, proceeds: 0, fills: [],
      visibleShares: visibleUnits / scale, shortfallShares: remainingUnits / scale,
    };
  }
  const shares = requestedUnits / scale;
  return {
    filled: true, shares, grossProceeds, exitFees, proceeds: grossProceeds - exitFees,
    fills, visibleShares: visibleUnits / scale, shortfallShares: 0,
    averagePrice: grossProceeds / shares,
  };
}

function recoverySharesForTarget({ asks, targetProfit, fees, takeProfitCredit }) {
  const scale = 1_000_000;
  let remainingProfit = Number(targetProfit);
  if (!(remainingProfit > 0) || !fees) {
    return { filled: false, shares: 0, visibleShares: 0, projectedNetProfit: 0 };
  }
  const levels = (Array.isArray(asks) ? asks : [])
    .map((level) => ({ price: Number(level.price), size: Number(level.size) }))
    .filter((level) => Number.isFinite(level.price) && level.price > 0 && level.price <= 1
      && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => a.price - b.price);
  const visibleShares = levels.reduce((sum, level) => (
    sum + Math.floor(level.size * scale + 1e-7) / scale
  ), 0);
  let unitsTotal = 0;
  let projectedNetProfit = 0;
  for (const level of levels) {
    const perShareFee = fees.rate * Math.pow(level.price * (1 - level.price), fees.exponent);
    const netPerShare = Number(takeProfitCredit) - level.price - perShareFee;
    if (!(netPerShare > 0)) continue;
    const availableUnits = Math.max(0, Math.floor(level.size * scale + 1e-7));
    const neededUnits = Math.max(1, Math.ceil((remainingProfit / netPerShare) * scale - 1e-7));
    const usedUnits = Math.min(availableUnits, neededUnits);
    if (!usedUnits) continue;
    const shares = usedUnits / scale;
    unitsTotal += usedUnits;
    const levelProfit = shares * netPerShare;
    projectedNetProfit += levelProfit;
    remainingProfit -= levelProfit;
    if (remainingProfit <= EPSILON) {
      return { filled: true, shares: unitsTotal / scale, visibleShares, projectedNetProfit };
    }
  }
  return { filled: false, shares: unitsTotal / scale, visibleShares, projectedNetProfit };
}

class PostOpenThresholdBot extends IndependentPriceRecoveryBot {
  constructor(options = {}) {
    super(options);
    this.postOpenStrategyId = STRATEGY.id;
    this.shadowAccount = this.emptyPaperAccount();
    this.modeCycle = {
      activeMode: 'SHADOW',
      currentWindowStart: null,
      nextTradeWindowStart: null,
      lastTradeWindowStart: null,
      lastTradeWindowCompletedAt: null,
      lastShadowQualifiedWindowStart: null,
    };
    this.shadowLastSettlement = 0;
  }

  emptyPaperAccount() {
    return { initialCapital: STARTING_CAPITAL, cash: STARTING_CAPITAL,
      positions: [], history: [], equityCurve: [] };
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    this.accounts = {
      '5m': this.emptyPaperAccount(),
    };
    this.shadowAccount = this.emptyPaperAccount();
    this.modeCycle = {
      activeMode: 'SHADOW',
      currentWindowStart: null,
      nextTradeWindowStart: null,
      lastTradeWindowStart: null,
      lastTradeWindowCompletedAt: null,
      lastShadowQualifiedWindowStart: null,
    };
    this.shadowLastSettlement = 0;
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
      archivedShadowClosed: savedLedger?.shadowAccount?.history?.length || 0,
      archivedShadowOpen: savedLedger?.shadowAccount?.positions?.length || 0,
      reason: 'User requested an archive and fresh $5,000 paper and shadow ledgers for the two-stop shadow gate.',
    };
    this.historyResetRequestId = requestId;
    this.capitalAdjustment = null;
    this.log(`Archived ${previous?.history?.length || 0} closed trades and ${previous?.positions?.length || 0} open positions; reset paper and shadow ledgers to $${STARTING_CAPITAL.toFixed(2)} and started in SHADOW mode.`);
    this.dirty = true;
  }

  modeForWindow(windowStart) {
    if (this.modeCycle.currentWindowStart === windowStart) {
      return this.modeCycle.activeMode || 'SHADOW';
    }

    let mode = 'SHADOW';
    if (Number(this.modeCycle.nextTradeWindowStart) === Number(windowStart)) {
      mode = 'PAPER_TRADING';
      this.modeCycle.nextTradeWindowStart = null;
      this.modeCycle.lastTradeWindowStart = windowStart;
    } else if (this.modeCycle.nextTradeWindowStart != null
      && Number(this.modeCycle.nextTradeWindowStart) < Number(windowStart)) {
      // Qualification is for exactly the next window; never carry a missed gate forward.
      this.modeCycle.nextTradeWindowStart = null;
    }
    this.modeCycle.activeMode = mode;
    this.modeCycle.currentWindowStart = windowStart;
    this.dirty = true;
    return mode;
  }

  windowState(windowStart) {
    const key = String(windowStart);
    if (!this.windowTrades[key]) this.windowTrades[key] = emptyState(windowStart);
    const state = this.windowTrades[key];
    if (!state.executionMode) state.executionMode = this.modeForWindow(windowStart);
    const account = state.executionMode === 'SHADOW'
      ? this.shadowAccount : this.accounts['5m'];
    const positions = [
      ...account.positions,
      ...account.history,
    ].filter((position) => Number(position.windowStart) === Number(windowStart)
      && position.strategyId === STRATEGY.id);
    const openIds = new Set(account.positions.map((position) => position.id));
    state.stopLossCount = positions.filter((position) => position.exitReason === 'STOP_LOSS').length;
    const initial = positions.find((position) => position.entryCycle === 'INITIAL');
    const opposite = positions.find((position) => position.entryCycle === 'OPPOSITE');
    if (initial) state.initialPositionId = initial.id;
    if (opposite) state.oppositePositionId = opposite.id;
    state.initialTakeProfitComplete ||= positions.some((position) =>
      position.entryCycle === 'INITIAL' && position.exitReason === 'TAKE_PROFIT');
    const active = positions.filter((position) => openIds.has(position.id));
    state.activePositionId = active.at(-1)?.id || active[0]?.id || null;
    if (active.length) {
      state.phase = 'POSITION_OPEN';
      state.status = active.length > 1 ? 'BOTH_SIDES_OPEN' : 'POSITION_OPEN';
      if (initial && openIds.has(initial.id)
        && ['WAITING_FOR_INITIAL_FILL', 'WAITING_FOR_LATER_TRIGGER'].includes(state.oppositeEntryOrder?.status)) {
        const oppositeSide = initial.side === 'UP' ? 'DOWN' : 'UP';
        state.oppositeEntryOrder.status = 'WAITING_FOR_STOP';
        state.oppositeEntryOrder.side = oppositeSide;
      }
      if (opposite && openIds.has(opposite.id)) state.flipCount = Math.max(1, Number(state.flipCount) || 0);
    } else {
      const initialStopped = positions.some((position) =>
        position.exitReason === 'STOP_LOSS' && position.entryCycle === 'INITIAL');
      const flipStopped = positions.some((position) =>
        position.exitReason === 'STOP_LOSS' && position.entryCycle === 'OPPOSITE');
      if (flipStopped) state.phase = 'STOPPED_AFTER_FLIP';
      else if (state.initialTakeProfitComplete) state.phase = 'COMPLETE_TP';
      else if (initialStopped && state.oppositeEntryOrder?.status !== 'FILLED') {
        state.phase = 'RECOVERY_FLIP_PENDING';
      }
      if (state.phase === 'STOPPED_AFTER_FLIP' || state.phase === 'RECOVERY_FLIP_PENDING'
        || state.phase === 'COMPLETE_TP') state.status = state.phase;
    }
    state.nextWindowMode = this.modeCycle.nextTradeWindowStart === Number(state.windowEnd)
      ? 'PAPER_TRADING' : 'SHADOW';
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
    const shadowAccount = saved.shadowAccount;
    if (!Number.isFinite(account.cash) || !Array.isArray(account.positions)
      || !Array.isArray(account.history)
      || account.positions.some((position) => position.strategyId !== STRATEGY.id)
      || account.history.some((position) => position.strategyId !== STRATEGY.id)
      || !shadowAccount || !Number.isFinite(shadowAccount.cash)
      || !Array.isArray(shadowAccount.positions) || !Array.isArray(shadowAccount.history)
      || shadowAccount.positions.some((position) => position.strategyId !== STRATEGY.id)
      || shadowAccount.history.some((position) => position.strategyId !== STRATEGY.id)
      || !saved.modeCycle || !['SHADOW', 'PAPER_TRADING'].includes(saved.modeCycle.activeMode)) {
      throw new Error('Invalid or mixed post-open threshold ledger');
    }
    this.accounts = saved.accounts;
    this.shadowAccount = shadowAccount;
    this.modeCycle = saved.modeCycle;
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
      shadowAccount: this.shadowAccount,
      modeCycle: this.modeCycle,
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
    await this.settleShadow(now);
  }

  async settleShadow(now) {
    if (now - this.shadowLastSettlement < 10_000) return;
    this.shadowLastSettlement = now;
    for (const position of [...this.shadowAccount.positions]) {
      if (now < Number(position.windowEnd)) continue;
      position.status = 'AWAITING_RESOLUTION';
      position.mark = null;
      try {
        const market = await this.data.getMarket(position.marketId);
        if (String(market.id) !== String(position.marketId)) {
          throw new Error('Shadow resolution market mismatch');
        }
        const winner = this.data.resolvedWinner(market);
        if (!winner) continue;
        const payout = winner === position.side ? position.shares : 0;
        position.closedAt = this.now();
        position.exitPrice = winner === position.side ? 1 : 0;
        position.winner = winner;
        position.payout = payout + (position.proceeds || 0);
        position.pnl = position.payout - position.cost - (position.entryFees ?? position.fees);
        position.status = 'RESOLVED';
        position.settlementPrice = position.exitPrice;
        position.exitPrice = (position.payout + (position.exitFees || 0))
          / (position.initialShares || position.shares);
        position.shares = position.initialShares || position.shares;
        this.shadowAccount.cash += payout;
        this.shadowAccount.positions = this.shadowAccount.positions
          .filter((item) => item.id !== position.id);
        this.shadowAccount.history.unshift(position);
        const state = this.windowTrades[String(position.windowStart)];
        if (state) {
          state.lastResolvedAt = position.closedAt;
          if (!this.shadowAccount.positions.some((open) =>
            Number(open.windowStart) === Number(position.windowStart))) {
            state.status = 'RESOLVED';
            state.phase = 'RESOLVED';
          }
        }
        this.dirty = true;
        this.log(`[SHADOW] 5m ${position.side} resolved ${winner}: ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)}.`);
      } catch (error) {
        this.lastError = `Shadow resolution: ${error.message}`;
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
    if (state.executionMode !== 'SHADOW') {
      this.considerStrategy(timeframe, now);
      return;
    }

    const tradingAccount = this.accounts['5m'];
    this.accounts['5m'] = this.shadowAccount;
    try {
      this.considerStrategy(timeframe, now);
      this.shadowAccount = this.accounts['5m'];
    } finally {
      this.accounts['5m'] = tradingAccount;
    }
  }

  considerStrategy(timeframe, now) {
    if (timeframe !== '5m') return;
    const record = this.records['5m'];
    const market = record?.market;
    if (!record || !market || !this.accounts['5m'] || now < Number(market.start)) return;

    const state = this.windowState(Number(market.start));

    if (now >= Number(market.end)) {
      this.cancelEntryAtClose(state, now);
      state.status = 'WINDOW_ENDED';
      state.phase = 'WINDOW_ENDED';
      if (state.executionMode === 'PAPER_TRADING') {
        this.modeCycle.activeMode = 'SHADOW';
        this.modeCycle.lastTradeWindowCompletedAt = now;
        this.modeCycle.nextTradeWindowStart = null;
        state.nextWindowMode = 'SHADOW';
        this.addStateEvent(state, 'PAPER_TRADE_WINDOW_COMPLETE_SHADOW_RESUMED', {
          at: now, resultIndependent: true,
        });
      }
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

    const openPositions = this.findWindowPositions(state);
    if (openPositions.length) {
      for (const position of openPositions) {
        this.managePosition(record, market, state, position, now);
      }
      if (!this.findWindowPositions(state).length && state.phase === 'RECOVERY_FLIP_PENDING') {
        this.tryRecoveryFlip(record, market, state, now);
      }
      return;
    }
    if (state.phase === 'RECOVERY_FLIP_PENDING') {
      this.tryRecoveryFlip(record, market, state, now);
      return;
    }
    if (state.initialTakeProfitComplete
      || ['COMPLETE_TP', 'STOPPED_AFTER_FLIP', 'RECOVERY_TARGET_MET', 'WINDOW_ENDED', 'RESOLVED']
        .includes(state.phase)) {
      state.phase = state.initialTakeProfitComplete ? 'COMPLETE_TP' : state.phase;
      state.status = state.phase;
      return;
    }

    if (state.phase === 'INITIAL_OBSERVATION') {
      if (now < state.observationEndsAt) {
        if (!state.firstSide) this.captureFirstQualifyingSide(record, market, state, now);
        state.status = state.firstSide ? 'BAND_SEEN_WAITING_FOR_MINUTE' : 'OBSERVING_FIRST_MINUTE';
        this.decide(record, state, state.status,
          state.firstSide
            ? `${state.firstSide} entered the $0.70–$0.73 trigger band; no order until the first minute ends.`
            : 'Observing both sides for the first 60 seconds; no orders are placed.',
          this.signalDetails(state, now), now);
        return;
      }
      state.phase = 'INITIAL_ENTRY_READY';
    }

    if (state.phase === 'INITIAL_ENTRY_READY' || state.phase === 'WAITING_FOR_FIRST_BAND') {
      if (state.firstSide) {
        const candidate = this.freshBook(record, market, state.firstSide, now, true);
        if (!candidate || !this.askInTriggerBand(candidate.bestAsk)) {
          state.firstSide = null;
          state.firstSideAt = null;
          state.firstSideAsk = null;
        }
      }
      if (!state.firstSide) this.captureFirstQualifyingSide(record, market, state, now);
      if (!state.firstSide) {
        state.phase = 'WAITING_FOR_FIRST_BAND';
        state.status = 'WAITING_FOR_FIRST_BAND';
        this.decide(record, state, 'WAITING_FOR_FIRST_BAND',
          'After the no-order minute, waiting for a fresh best ask inside $0.70–$0.73.',
          this.signalDetails(state, now), now);
        return;
      }
      if (state.entryOrder && ['WAITING_FOR_FULL_SIZE', 'WAITING_FOR_FEES', 'WAITING_FOR_CASH']
        .includes(state.entryOrder.status)) {
        this.retryInitialEntry(record, market, state, now);
      } else {
        this.beginInitialEntry(record, market, state, state.firstSide, now);
      }
    }
  }

  askInTriggerBand(ask) {
    return Number(ask) + EPSILON >= TRIGGER_PRICE
      && Number(ask) <= TRIGGER_MAX_PRICE + EPSILON;
  }

  captureFirstQualifyingSide(record, market, state, now) {
    const candidates = SIDES
      .map((side) => ({ side, quote: this.freshBook(record, market, side, now, true) }))
      .filter(({ quote }) => quote && this.askInTriggerBand(quote.bestAsk))
      .sort((a, b) => Number(a.quote.exchangeAt) - Number(b.quote.exchangeAt)
        || SIDES.indexOf(a.side) - SIDES.indexOf(b.side));
    const chosen = candidates[0];
    if (!chosen) return null;

    if (state.firstSide) return state.firstSide;
    state.firstSide = chosen.side;
    state.firstSideAt = Number(chosen.quote.exchangeAt) || now;
    state.firstSideAsk = Number(chosen.quote.bestAsk);
    this.addStateEvent(state, 'FIRST_SIDE_ENTERED_TRIGGER_BAND', {
      side: chosen.side, ask: state.firstSideAsk, at: state.firstSideAt,
    });
    this.dirty = true;
    return chosen.side;
  }

  beginInitialEntry(record, market, state, side, now) {
    const q = this.freshBook(record, market, side, now, true);
    if (!q || !this.askInTriggerBand(q.bestAsk)) {
      state.firstSide = null;
      state.firstSideAt = null;
      state.firstSideAsk = null;
      state.phase = 'WAITING_FOR_FIRST_BAND';
      state.status = 'WAITING_FOR_FIRST_BAND';
      this.decide(record, state, 'WAITING_FOR_FIRST_BAND',
        'The candidate left the $0.70–$0.73 band before execution; waiting for another in-band ask.',
        { side }, now);
      return;
    }
    if (!state.entryOrder || state.entryOrder.side !== side
      || state.entryOrder.status === 'CANCELLED_AT_WINDOW_END') {
      state.entryOrder = {
        id: `post-open-market-${market.start}-initial`,
        side,
        cycle: 'INITIAL',
        type: 'MARKET_BUY_FOK_NO_PRICE_CAP',
        triggerPrice: TRIGGER_PRICE,
        triggerMaxPrice: TRIGGER_MAX_PRICE,
        priceCap: null,
        requestedShares: SHARES,
        filledShares: 0,
        remainingShares: SHARES,
        status: 'SUBMITTED',
        createdAt: now,
        lastAttemptBookAt: null,
        fills: [],
      };
      state.entryCycle = 'INITIAL';
    }
    this.executeMarketEntry(record, market, state, state.entryOrder, q, now);
  }

  retryInitialEntry(record, market, state, now) {
    const order = state.entryOrder;
    const q = order && this.freshBook(record, market, order.side, now, true);
    if (!q || !this.askInTriggerBand(q.bestAsk)) {
      state.entryOrder = null;
      state.firstSide = null;
      state.firstSideAt = null;
      state.firstSideAsk = null;
      state.phase = 'WAITING_FOR_FIRST_BAND';
      state.status = 'WAITING_FOR_FIRST_BAND';
      return;
    }
    if (Number(q.updatedAt) <= Number(order.lastAttemptBookAt || 0)) return;
    this.executeMarketEntry(record, market, state, order, q, now);
  }

  tryRecoveryFlip(record, market, state, now) {
    const order = state.oppositeEntryOrder;
    if (!order || state.flipCount >= STRATEGY.maxFlipsPerWindow
      || ['FILLED', 'FLIP_STOPPED', 'CANCELLED_AT_WINDOW_END', 'CANCELLED_INITIAL_TP',
        'NOT_NEEDED'].includes(order.status)) return;
    const initial = this.accounts['5m'].history.find((position) =>
      position.id === state.initialPositionId
      && Number(position.windowStart) === Number(state.windowStart));
    const initialSide = initial?.side || state.firstSide;
    if (!initialSide) return;
    const side = initialSide === 'UP' ? 'DOWN' : 'UP';
    const q = this.freshBook(record, market, side, now, true);
    if (!q) {
      order.status = 'WAITING_FOR_RECOVERY_BOOK';
      state.status = order.status;
      return;
    }
    if (Number(q.updatedAt) <= Number(order.lastAttemptBookAt || 0)) return;
    order.side = side;
    order.triggeredAt ||= now;
    order.lastObservedAsk = Number(q.bestAsk);
    order.lastAttemptBookAt = Number(q.updatedAt);
    const fees = IndependentPriceRecoveryBot.validFeeSchedule(market);
    if (!fees) {
      order.status = 'WAITING_FOR_FEES';
      state.status = order.status;
      this.decide(record, state, order.status,
        'The taker fee schedule is unavailable; the recovery market buy is not sized or assumed fee-free.',
        { side, stopPrice: STOP_PRICE }, now);
      this.dirty = true;
      return;
    }
    const realizedWindowPnl = this.accounts['5m'].history
      .filter((position) => Number(position.windowStart) === Number(state.windowStart)
        && position.strategyId === STRATEGY.id)
      .reduce((sum, position) => sum + Number(position.pnl || 0), 0);
    const requiredProfit = STRATEGY.recoveryTargetNetProfit - realizedWindowPnl;
    order.realizedWindowPnlBeforeFlip = realizedWindowPnl;
    order.recoveryRequiredProfit = requiredProfit;
    if (requiredProfit <= EPSILON) {
      order.status = 'NOT_NEEDED';
      state.phase = 'RECOVERY_TARGET_MET';
      state.status = state.phase;
      this.decide(record, state, state.phase,
        'The window already meets the configured net recovery target; no opposite entry is needed.',
        { realizedWindowPnl, recoveryTargetNetProfit: STRATEGY.recoveryTargetNetProfit }, now);
      this.addStateEvent(state, 'RECOVERY_FLIP_NOT_NEEDED', {
        realizedWindowPnl, targetNetProfit: STRATEGY.recoveryTargetNetProfit, at: now,
      });
      return;
    }

    const sizing = recoverySharesForTarget({
      asks: q.asks,
      targetProfit: requiredProfit,
      fees,
      takeProfitCredit: STRATEGY.takeProfitPaperCreditPerShare,
    });
    order.visibleShares = sizing.visibleShares;
    order.projectedNetProfit = sizing.projectedNetProfit;
    if (!sizing.filled) {
      order.status = 'WAITING_FOR_RECOVERY_DEPTH';
      state.status = order.status;
      this.decide(record, state, order.status,
        'Visible profitable asks cannot size the full recovery target; no partial recovery buy is recorded.',
        { side, requiredProfit, visibleShares: sizing.visibleShares,
          projectedNetProfit: sizing.projectedNetProfit, bestAsk: q.bestAsk }, now);
      this.dirty = true;
      return;
    }

    let requestedShares = sizing.shares;
    let plan = null;
    let expectedWindowNetAtTakeProfit = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      plan = marketFokPurchase({
        asks: q.asks,
        cash: this.accounts['5m'].cash,
        requestedShares,
        fees,
      });
      if (!plan.filled) break;
      expectedWindowNetAtTakeProfit = realizedWindowPnl
        + plan.shares * STRATEGY.takeProfitPaperCreditPerShare
        - plan.cost - plan.entryFees;
      if (expectedWindowNetAtTakeProfit + EPSILON >= STRATEGY.recoveryTargetNetProfit) break;
      requestedShares = Math.ceil((requestedShares + 0.000001) * 1_000_000) / 1_000_000;
    }
    if (!plan?.filled || expectedWindowNetAtTakeProfit == null
      || expectedWindowNetAtTakeProfit + EPSILON < STRATEGY.recoveryTargetNetProfit) {
      order.status = plan?.cashShortfall ? 'WAITING_FOR_CASH' : 'WAITING_FOR_RECOVERY_DEPTH';
      order.requestedShares = requestedShares;
      order.visibleShares = plan?.visibleShares ?? sizing.visibleShares;
      order.shortfallShares = plan?.shortfallShares ?? null;
      state.status = order.status;
      this.decide(record, state, order.status,
        'The full recovery buy cannot reach the +$10 window target with current visible depth and cash; no partial order was recorded.',
        { side, requestedShares, requiredProfit, visibleShares: order.visibleShares,
          shortfallShares: order.shortfallShares, expectedWindowNetAtTakeProfit }, now);
      this.dirty = true;
      return;
    }

    Object.assign(order, {
      status: 'SUBMITTED',
      requestedShares,
      recoveryTargetNetProfit: STRATEGY.recoveryTargetNetProfit,
      expectedWindowNetAtTakeProfit,
      feeSchedule: fees,
      priceCap: null,
    });
    this.addStateEvent(state, 'RECOVERY_FLIP_SIZED', {
      side, shares: requestedShares, realizedWindowPnl,
      expectedWindowNetAtTakeProfit,
      targetNetProfit: STRATEGY.recoveryTargetNetProfit, at: now,
    });
    this.executeMarketEntry(record, market, state, order, q, now);
  }

  executeMarketEntry(record, market, state, order, q, now) {
    const fees = IndependentPriceRecoveryBot.validFeeSchedule(market);
    order.lastAttemptBookAt = Number(q.updatedAt);
    order.lastObservedAsk = Number(q.bestAsk);
    order.priceCap = null;
    order.feeSchedule = fees;
    if (!fees) {
      order.status = 'WAITING_FOR_FEES';
      state.status = 'WAITING_FOR_FEES';
      this.decide(record, state, 'WAITING_FOR_FEES',
        'The official taker fee schedule is unavailable; no fee-free market buy is assumed.',
        { side: order.side, cycle: order.cycle, triggerPrice: order.triggerPrice,
          triggerMaxPrice: order.triggerMaxPrice ?? null, priceCap: null }, now);
      this.dirty = true;
      return;
    }
    const requestedShares = Number(order.requestedShares || SHARES);
    const plan = marketFokPurchase({
      asks: q.asks,
      cash: this.accounts['5m'].cash,
      requestedShares,
      fees,
    });
    if (!plan.filled) {
      const status = plan.cashShortfall ? 'WAITING_FOR_CASH'
        : order.cycle === 'OPPOSITE' ? 'WAITING_FOR_RECOVERY_DEPTH' : 'WAITING_FOR_FULL_SIZE';
      order.status = status;
      order.visibleShares = plan.visibleShares;
      order.shortfallShares = plan.shortfallShares;
      order.worstVisibleAsk = plan.worstVisibleAsk ?? null;
      state.status = status;
      this.decide(record, state, status,
        `The no-cap market FOK could not fill all ${requestedShares} shares with fee-inclusive cash; no partial fill was recorded.`,
        { side: order.side, cycle: order.cycle, visibleShares: plan.visibleShares,
          shortfallShares: plan.shortfallShares, cashShortfall: plan.cashShortfall,
          triggerPrice: order.triggerPrice, triggerMaxPrice: order.triggerMaxPrice ?? null,
          priceCap: null }, now);
      this.dirty = true;
      return;
    }
    const cycle = order.cycle || 'OPPOSITE';
    const position = this.createPosition(record, market, state, order.side, cycle, {
      shares: plan.shares,
      entryPrice: plan.entryPrice,
      cost: plan.cost,
      entryFees: plan.entryFees,
      fills: plan.fills.map((fill) => ({ ...fill, liquidity: 'TAKER_MARKET', at: now })),
      execution: 'MARKET_FOK_NO_PRICE_CAP',
      quote: q,
      recoveryTargetNetProfit: order.recoveryTargetNetProfit ?? null,
      recoveryRequiredProfit: order.recoveryRequiredProfit ?? null,
      realizedWindowPnlBeforeFlip: order.realizedWindowPnlBeforeFlip ?? null,
      expectedWindowNetAtTakeProfit: order.expectedWindowNetAtTakeProfit ?? null,
    }, now);
    order.status = 'FILLED';
    order.filledShares = plan.shares;
    order.remainingShares = 0;
    order.fills = position.fills;
    order.filledAt = now;
    order.averageFillPrice = plan.entryPrice;
    order.entryFees = plan.entryFees;
    order.worstFillPrice = plan.worstVisibleAsk;
    order.priceCap = null;
    this.finishEntryState(record, state, position, order, now);
    const modeTag = state.executionMode === 'SHADOW' ? '[SHADOW] ' : '[PAPER TRADE] ';
    this.log(`${modeTag}${position.side} ${cycle.toLowerCase()} no-cap market FOK filled ${plan.shares} shares at $${plan.entryPrice.toFixed(4)} average; fees $${plan.entryFees.toFixed(4)}.`);
  }

  createPosition(record, market, state, side, cycle, plan, now) {
    const account = this.accounts['5m'];
    const position = {
      id: `post-open-market-${market.start}-${cycle.toLowerCase()}-${side}`,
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
      triggerStage: cycle === 'OPPOSITE' ? 'POST_OPEN_030_RECOVERY_FLIP' : 'POST_OPEN_070_INITIAL',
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
      stopLossPrice: STOP_PRICE,
      stopOrder: {
        type: 'MARKET_SELL_FOK_NO_PRICE_CAP',
        triggerPrice: STOP_PRICE,
        status: 'ARMED',
        requestedShares: plan.shares,
        filledShares: 0,
        remainingShares: plan.shares,
        lastAttemptBookAt: null,
        fills: [],
      },
      recoveryTargetNetProfit: plan.recoveryTargetNetProfit,
      recoveryRequiredProfit: plan.recoveryRequiredProfit,
      realizedWindowPnlBeforeFlip: plan.realizedWindowPnlBeforeFlip,
      expectedWindowNetAtTakeProfit: plan.expectedWindowNetAtTakeProfit,
      entryReason: cycle === 'OPPOSITE'
        ? `Recovery flip after the first leg's $0.30 stop; dynamically sized for +$${Number(plan.recoveryTargetNetProfit).toFixed(2)} whole-window net at the synthetic $1 take-profit, after entry fees.`
        : `${side} best ask entered $0.70–$0.73 after the no-order minute; 200-share market FOK with no price cap.`,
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
    };
    account.cash = Number(account.cash) - plan.cost - plan.entryFees;
    position.mark = this.mark(position, plan.quote, now);
    account.positions.unshift(position);
    state.takeProfitOrders[side] = position.takeProfitOrder;
    state.activePositionId = position.id;
    state.entryCycle = cycle;
    state.status = 'POSITION_OPEN';
    state.phase = 'POSITION_OPEN';
    if (cycle === 'INITIAL') state.initialPositionId = position.id;
    if (cycle === 'OPPOSITE') state.oppositePositionId = position.id;
    this.dirty = true;
    return position;
  }

  finishEntryState(record, state, position, order, now) {
    order.status = 'FILLED';
    state.activePositionId = position.id;
    state.entryCycle = position.entryCycle;
    state.status = 'POSITION_OPEN';
    state.phase = 'POSITION_OPEN';
    if (position.entryCycle === 'INITIAL') {
      state.initialPositionId = position.id;
      const oppositeSide = position.side === 'UP' ? 'DOWN' : 'UP';
      const oppositeQuote = this.freshBook(record, record.market, oppositeSide, now, true);
      Object.assign(state.oppositeEntryOrder, {
        status: 'WAITING_FOR_STOP',
        side: oppositeSide,
        armedAt: now,
        armedBookAt: Number(oppositeQuote?.updatedAt) || now,
        lastObservedAsk: Number(oppositeQuote?.bestAsk) || null,
      });
    } else {
      state.oppositePositionId = position.id;
      state.flipCount = 1;
    }
    state.lastDecision = {
      at: now,
      windowStart: state.windowStart,
      action: 'ENTRY_FILLED',
      reason: `${position.entryCycle} ${position.side} ${position.shares.toFixed(3)}-share entry filled.`,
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
    if (position.stopOrder?.triggeredAt
      || Number(q.bestBid) <= STOP_PRICE + EPSILON) {
      return this.stopLossPosition(record, market, state, position, q, now);
    }
    if (Number(q.bestBid) + EPSILON >= TP_PRICE) {
      this.limitTakeProfit(record, state, position, q, now);
      return position.shares <= EPSILON ? 'TP_FILLED' : 'TP_ACTIVE';
    }
    position.mark = this.mark(position, q, now);
    position.unrealizedPnl = Number(position.mark?.unrealizedPnl ?? 0);
    state.status = 'POSITION_OPEN';
    this.decide(record, state, 'POSITION_OPEN',
      `${position.side} ${position.shares.toFixed(2)} shares remain open. Stop at $${STOP_PRICE.toFixed(2)}; take-profit at $${TP_PRICE.toFixed(2)} (synthetic $1 paper credit).`,
      { side: position.side, shares: position.shares, bestBid: q.bestBid,
        stopLossPrice: STOP_PRICE, takeProfitPrice: TP_PRICE }, now);
    this.dirty = true;
    return 'OPEN';
  }

  stopLossPosition(record, market, state, position, q, now) {
    const stopOrder = position.stopOrder || {
      type: 'MARKET_SELL_FOK_NO_PRICE_CAP',
      triggerPrice: STOP_PRICE,
      status: 'ARMED',
      requestedShares: position.shares,
      filledShares: 0,
      remainingShares: position.shares,
      fills: [],
    };
    position.stopOrder = stopOrder;
    if (!stopOrder.triggeredAt) {
      stopOrder.triggeredAt = Number(q.exchangeAt) || now;
      stopOrder.triggerBestBid = Number(q.bestBid);
      stopOrder.status = 'TRIGGERED';
      position.stopLossTriggeredAt = stopOrder.triggeredAt;
      state.stopLossTriggeredAt = stopOrder.triggeredAt;
      this.addStateEvent(state, 'STOP_LOSS_TRIGGERED', {
        side: position.side, cycle: position.entryCycle, bestBid: Number(q.bestBid),
        triggerPrice: STOP_PRICE, at: stopOrder.triggeredAt,
      });
    }
    if (Number(q.updatedAt) <= Number(stopOrder.lastAttemptBookAt || 0)) return 'WAITING_FOR_STOP_BOOK';
    stopOrder.lastAttemptBookAt = Number(q.updatedAt);
    const fees = IndependentPriceRecoveryBot.validFeeSchedule(market);
    if (!fees) {
      stopOrder.status = 'WAITING_FOR_FEES';
      state.status = stopOrder.status;
      this.decide(record, state, stopOrder.status,
        'The market-sell fee schedule is unavailable; the triggered stop remains open until it can be modeled.',
        { side: position.side, shares: position.shares, triggerPrice: STOP_PRICE }, now);
      this.dirty = true;
      return stopOrder.status;
    }
    const plan = marketFokSale({
      bids: q.bids,
      requestedShares: position.shares,
      fees,
    });
    if (!plan.filled) {
      stopOrder.status = 'WAITING_FOR_STOP_DEPTH';
      stopOrder.visibleShares = plan.visibleShares;
      stopOrder.shortfallShares = plan.shortfallShares;
      state.status = stopOrder.status;
      this.decide(record, state, stopOrder.status,
        'The $0.30 stop is active, but visible bids cannot fill the entire remaining position; no partial stop sale or flip is recorded.',
        { side: position.side, shares: position.shares, visibleShares: plan.visibleShares,
          shortfallShares: plan.shortfallShares, triggerPrice: STOP_PRICE }, now);
      this.dirty = true;
      return stopOrder.status;
    }

    position.proceeds = Number(position.proceeds || 0) + plan.grossProceeds;
    position.exitFees = Number(position.exitFees || 0) + plan.exitFees;
    this.accounts['5m'].cash += plan.proceeds;
    position.sales.push(...plan.fills.map((fill) => ({
      ...fill, at: now, liquidity: 'TAKER_MARKET_STOP',
    })));
    stopOrder.filledShares += plan.shares;
    stopOrder.remainingShares = 0;
    stopOrder.fills.push(...plan.fills.map((fill) => ({ ...fill, at: now })));
    stopOrder.averageFillPrice = plan.averagePrice;
    stopOrder.exitFees = Number(stopOrder.exitFees || 0) + plan.exitFees;
    stopOrder.status = 'FILLED';
    position.shares = Math.max(0, position.shares - plan.shares);
    position.takeProfitOrder.status = 'CANCELLED_STOP_LOSS';
    position.takeProfitOrder.remainingShares = 0;
    this.closePosition(state, position, now, 'STOP_LOSS_FILLED', 'STOP_LOSS', q);
    state.stopLossCount = Number(state.stopLossCount || 0) + 1;
    if (state.executionMode === 'SHADOW'
      && state.stopLossCount >= STRATEGY.shadowStopLossesRequired
      && state.shadowQualificationAt == null) {
      state.shadowQualificationAt = now;
      state.nextWindowMode = 'PAPER_TRADING';
      this.modeCycle.nextTradeWindowStart = Number(state.windowEnd);
      this.modeCycle.lastShadowQualifiedWindowStart = Number(state.windowStart);
      this.addStateEvent(state, 'SHADOW_GATE_QUALIFIED', {
        stopLossCount: state.stopLossCount,
        requiredStopLosses: STRATEGY.shadowStopLossesRequired,
        nextWindowStart: state.windowEnd,
        at: now,
      });
      this.log(`[SHADOW] Two full stop-loss exits in window ${state.windowStart}; next window is PAPER_TRADING.`);
    }
    if (position.entryCycle === 'INITIAL') {
      state.phase = 'RECOVERY_FLIP_PENDING';
      state.status = state.phase;
      state.oppositeEntryOrder.status = 'WAITING_FOR_RECOVERY_BOOK';
      state.oppositeEntryOrder.side = position.side === 'UP' ? 'DOWN' : 'UP';
      state.oppositeEntryOrder.triggeredAt = stopOrder.triggeredAt;
      state.oppositeEntryOrder.lastAttemptBookAt = null;
      state.oppositeEntryOrder.stopLossPnl = position.pnl;
      this.addStateEvent(state, 'INITIAL_STOP_CLOSED', {
        side: position.side, pnl: position.pnl, exitFees: position.exitFees, at: now,
      });
      this.decide(record, state, state.phase,
        `The initial leg closed at the $0.30 stop with net ${position.pnl < 0 ? 'loss' : 'P&L'} ${position.pnl.toFixed(2)}; sizing the one opposite recovery buy for +$${STRATEGY.recoveryTargetNetProfit.toFixed(2)} whole-window net at TP.`,
        { side: state.oppositeEntryOrder.side, stoppedPnl: position.pnl,
          recoveryTargetNetProfit: STRATEGY.recoveryTargetNetProfit }, now);
    } else {
      state.flipCount = STRATEGY.maxFlipsPerWindow;
      state.phase = 'STOPPED_AFTER_FLIP';
      state.status = state.phase;
      state.oppositeEntryOrder.status = 'FLIP_STOPPED';
      this.addStateEvent(state, 'RECOVERY_FLIP_STOPPED', {
        side: position.side, pnl: position.pnl, exitFees: position.exitFees, at: now,
      });
      this.decide(record, state, state.phase,
        'The recovery flip also hit its $0.30 stop; this window is finished with no third entry.',
        { side: position.side, stoppedPnl: position.pnl, flipsUsed: state.flipCount }, now);
    }
    this.dirty = true;
    return 'STOP_LOSS_FILLED';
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
    if (position.stopOrder) position.stopOrder.remainingShares = Math.max(0, position.shares);
    if (position.shares <= EPSILON) {
      position.takeProfitOrder.status = 'FILLED';
      position.status = 'TAKE_PROFIT_FILLED';
      this.closePosition(state, position, now, 'TAKE_PROFIT_FILLED', 'TAKE_PROFIT',
        'The $0.99 limit sell filled; this paper strategy credits the requested synthetic $1.00 per share.', q);
      state.takeProfitWinner = position.side;
      if (position.entryCycle === 'INITIAL') {
        state.initialTakeProfitComplete = true;
        if (state.oppositeEntryOrder?.status !== 'FILLED') {
          state.oppositeEntryOrder.status = 'CANCELLED_INITIAL_TP';
        }
      }
      const stillOpen = this.findWindowPositions(state);
      state.activePositionId = stillOpen[0]?.id || null;
      if (stillOpen.length) {
        state.phase = 'POSITION_OPEN';
        state.status = 'POSITION_OPEN';
        this.decide(record, state, 'LEG_TAKE_PROFIT_FILLED',
          `The ${position.side} leg reached its $0.99 take-profit; the other position remains open with its $0.30 stop.`,
          { side: position.side, shares: sold, remainingPositions: stillOpen.length,
            syntheticCreditPerShare: STRATEGY.takeProfitPaperCreditPerShare }, now);
      } else {
        state.phase = 'COMPLETE_TP';
        state.status = 'TAKE_PROFIT_FILLED';
        this.decide(record, state, 'TAKE_PROFIT_FILLED',
          `All filled legs reached take-profit; the ledger credited the requested synthetic $${STRATEGY.takeProfitPaperCreditPerShare.toFixed(2)} per share.`,
          { side: position.side, shares: sold, syntheticCreditPerShare: STRATEGY.takeProfitPaperCreditPerShare }, now);
      }
    } else {
      position.takeProfitOrder.status = 'PARTIAL';
      position.status = 'OPEN';
      state.status = 'TAKE_PROFIT_PARTIAL';
      this.decide(record, state, 'TAKE_PROFIT_PARTIAL',
        `${sold.toFixed(2)} shares sold at the $0.99 TP; ${position.shares.toFixed(2)} remain open for TP or resolution.`,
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
      - Number(position.entryFees || 0) - Number(position.exitFees || 0);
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
    const stillOpen = this.findWindowPositions(state);
    state.activePositionId = stillOpen[0]?.id || null;
    this.dirty = true;
  }

  findWindowPositions(state) {
    return this.accounts['5m'].positions
      .filter((position) => Number(position.windowStart) === Number(state.windowStart)
        && position.strategyId === STRATEGY.id);
  }

  cancelEntryAtClose(state, now) {
    const order = state.entryOrder;
    if (order && ['SUBMITTED', 'RESTING', 'WAITING_FOR_FULL_SIZE', 'WAITING_FOR_FEES', 'WAITING_FOR_CASH']
      .includes(order.status)) {
      order.status = 'CANCELLED_AT_WINDOW_END';
      order.cancelledAt = now;
      order.remainingShares = order.requestedShares - order.filledShares;
      state.status = 'ENTRY_CANCELLED_AT_WINDOW_END';
      this.addStateEvent(state, 'ENTRY_CANCELLED_AT_WINDOW_END', { at: now, side: order.side });
    }
    if (state.oppositeEntryOrder
      && !['FILLED', 'CANCELLED_AT_WINDOW_END', 'FLIP_STOPPED', 'NOT_NEEDED',
        'CANCELLED_INITIAL_TP'].includes(state.oppositeEntryOrder.status)) {
      state.oppositeEntryOrder.status = 'CANCELLED_AT_WINDOW_END';
      state.oppositeEntryOrder.cancelledAt = now;
    }
    this.dirty = true;
  }

  signalDetails(state, now) {
    return {
      observationEndsAt: state.observationEndsAt,
      firstSide: state.firstSide,
      firstSideAt: state.firstSideAt,
      firstSideAsk: state.firstSideAsk,
      oppositeEntryOrder: state.oppositeEntryOrder,
      secondsElapsed: Math.max(0, Math.floor((now - state.windowStart) / 1000)),
    };
  }

  addStateEvent(state, type, details) {
    state.events = Array.isArray(state.events) ? state.events : [];
    state.events.unshift({ type, mode: state.executionMode || null, ...details });
    state.events = state.events.slice(0, 40);
    this.dirty = true;
  }

  snapshot() {
    const now = this.now();
    const account = this.account('5m', now);
    account.windowSummaries = this.buildWindowSummaries(account);
    account.strategyWindowSummaries = this.buildWindowSummaries(account, STRATEGY.id);
    const tradingAccount = this.accounts['5m'];
    let shadowAccount;
    try {
      this.accounts['5m'] = this.shadowAccount;
      shadowAccount = this.account('5m', now);
      shadowAccount.windowSummaries = this.buildWindowSummaries(shadowAccount);
      shadowAccount.strategyWindowSummaries = this.buildWindowSummaries(shadowAccount, STRATEGY.id);
    } finally {
      this.accounts['5m'] = tradingAccount;
    }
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
      executionMode: this.modeCycle.activeMode,
      quotes,
      postOpenStrategy: state ? {
        executionMode: state.executionMode,
        stopLossCount: state.stopLossCount,
        shadowStopLossesRequired: STRATEGY.shadowStopLossesRequired,
        shadowQualificationAt: state.shadowQualificationAt,
        nextWindowMode: state.nextWindowMode,
        status: state.status,
        phase: state.phase,
        observationEndsAt: state.observationEndsAt,
        firstSide: state.firstSide,
        firstSideAt: state.firstSideAt,
        firstSideAsk: state.firstSideAsk,
        entryOrder: state.entryOrder,
        oppositeEntryOrder: state.oppositeEntryOrder,
        initialPositionId: state.initialPositionId,
        oppositePositionId: state.oppositePositionId,
        initialTakeProfitComplete: state.initialTakeProfitComplete,
        stopLossTriggeredAt: state.stopLossTriggeredAt,
        flipCount: state.flipCount,
        recoveryTargetNetProfit: state.recoveryTargetNetProfit,
        activePositionId: state.activePositionId,
        events: state.events,
        lastDecision: state.lastDecision,
      } : null,
      decision: record.decision || null,
    } : null;
    const upcomingStart = market
      ? Number(market.start) + STRATEGY.windowMs
      : Math.floor(now / STRATEGY.windowMs) * STRATEGY.windowMs + STRATEGY.windowMs;
    const upcomingMode = Number(this.modeCycle.nextTradeWindowStart) === Number(upcomingStart)
      ? 'PAPER_TRADING' : 'SHADOW';
    return {
      now,
      mode: 'PAPER',
      executionMode: this.modeCycle.activeMode,
      modeCycle: {
        ...this.modeCycle,
        nextWindowMode: upcomingMode,
        shadowStopLossesRequired: STRATEGY.shadowStopLossesRequired,
        paperTradeWindowsAfterQualification: STRATEGY.paperTradeWindowsAfterQualification,
      },
      strategy: STRATEGY,
      status: this.status,
      lastError: this.lastError,
      account,
      accounts: { '5m': account },
      shadowAccount,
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
        executionMode: upcomingMode,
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
