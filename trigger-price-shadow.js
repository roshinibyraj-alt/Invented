'use strict';

const { RUNGS, STRATEGY, WINDOW_MS } = require('./price-recovery-strategy');

const ID = 'btc5m-trigger-shadow-050-065-v1';
const SIDES = ['UP', 'DOWN'];
const FIRST_TRIGGER = 0.50;
const ADD_TRIGGER = 0.65;
const STARTING_CAPITAL = 5000;
const TARGET_WINDOWS = 100;
const MAX_PENDING_AGE_MS = 5000;
const SAVE_DEBOUNCE_MS = 1000;
const SHADOW_RUNGS = RUNGS.map((rung) => ({
  ...rung,
  triggerAtOrAbove: rung.stage === 'ADD_ON' ? ADD_TRIGGER : FIRST_TRIGGER,
}));

function newRungState() {
  return {
    armed: false,
    fired: false,
    status: 'WAITING_FOR_DIP',
    lastAsk: null,
    lowestAsk: null,
    dippedAt: null,
    triggeredAt: null,
    triggerAsk: null,
    filledShares: 0,
    positionIds: [],
    pending: null,
  };
}

function newWindowState(windowStart, windowEnd) {
  return {
    windowStart,
    windowEnd,
    entries: 0,
    entriesBySide: { UP: 0, DOWN: 0 },
    lockedSide: null,
    lockedAt: null,
    lockedByRungKey: null,
    sampled: false,
    actualNetPnl: null,
    actualResolved: false,
    actualOpen: 0,
    status: 'WATCHING',
    sides: Object.fromEntries(SIDES.map((side) => [side, {
      side,
      entries: 0,
      rungs: Object.fromEntries(SHADOW_RUNGS.map((rung) => [rung.key, newRungState()])),
    }])),
  };
}

function sum(rows, field) {
  return rows.reduce((total, row) => total + Number(row[field] || 0), 0);
}

function metricsForWindows(rows) {
  const settled = rows.filter((row) => row.actualResolved && Number.isFinite(Number(row.actualNetPnl)));
  const values = settled.map((row) => Number(row.actualNetPnl));
  const wins = values.filter((value) => value > 0);
  const losses = values.filter((value) => value < 0);
  const winTotal = wins.reduce((a, b) => a + b, 0);
  const lossTotal = losses.reduce((a, b) => a + b, 0);
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const value of values) {
    cumulative += value;
    peak = Math.max(peak, cumulative);
    maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
  }
  return {
    resolvedWindows: settled.length,
    pendingWindows: rows.length - settled.length,
    realizedNetPnl: values.reduce((a, b) => a + b, 0),
    wins: wins.length,
    losses: losses.length,
    winRate: wins.length + losses.length ? wins.length / (wins.length + losses.length) : null,
    profitFactor: lossTotal ? winTotal / Math.abs(lossTotal) : null,
    maxDrawdown,
  };
}

class TriggerPriceShadow {
  constructor({
    now = Date.now,
    planPurchase,
    freshQuote,
    feesForMarket,
    store = null,
    startingCapital = STARTING_CAPITAL,
    targetWindows = TARGET_WINDOWS,
  } = {}) {
    this.now = now;
    this.planPurchase = planPurchase;
    this.freshQuote = freshQuote || ((record, market, side, at) => {
      const quote = record?.quotes?.[side];
      return !!quote
        && quote.tokenId === market.tokens?.[side]
        && Number.isFinite(quote.bestAsk)
        && quote.bestAsk > 0 && quote.bestAsk < 1
        && Number.isFinite(quote.updatedAt)
        && quote.updatedAt <= at && at - quote.updatedAt <= 3000
        && Number.isFinite(quote.exchangeAt)
        && quote.exchangeAt <= at + 1000
        && at - quote.exchangeAt <= 5000;
    });
    this.feesForMarket = feesForMarket || ((market) => {
      if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
      const rate = Number(market?.feeSchedule?.rate);
      const exponent = Number(market?.feeSchedule?.exponent);
      return Number.isFinite(rate) && rate >= 0 && rate <= 1
        && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
    });
    this.store = store;
    this.startingCapital = Number(startingCapital);
    this.targetWindows = Number(targetWindows);
    this.sweepDepthByQuote = new Map();
    this.lastResolutionAttempt = new Map();
    this.saveChain = Promise.resolve();
    this.persistTimer = null;
    this.persistenceError = null;
    this.state = this.newState(this.now());
  }

  newState(now) {
    return {
      schemaVersion: 1,
      id: ID,
      mode: 'SHADOW_ONLY',
      status: 'TRACKING',
      startedAt: Math.ceil(now / WINDOW_MS) * WINDOW_MS,
      activatedAt: now,
      targetWindows: this.targetWindows,
      startingCapital: this.startingCapital,
      cash: this.startingCapital,
      positions: [],
      history: [],
      windows: {},
      sampledWindowStarts: [],
      collectionEndWindowStart: null,
      nextPositionId: 1,
    };
  }

  async initialize(savedState = null) {
    if (savedState) {
      if (savedState.id !== ID || savedState.schemaVersion !== 1
        || !Array.isArray(savedState.positions) || !Array.isArray(savedState.history)
        || !Array.isArray(savedState.sampledWindowStarts)) {
        throw new Error('Saved trigger-shadow state has an unexpected identity or schema.');
      }
      this.state = structuredClone(savedState);
      this.targetWindows = Number(this.state.targetWindows) || this.targetWindows;
      this.startingCapital = Number(this.state.startingCapital) || this.startingCapital;
      this.recoverPendingEntries();
    } else {
      this.state = this.newState(this.now());
    }
    await this.flush();
    return this.snapshot(null, this.now());
  }

  recoverPendingEntries() {
    let changed = false;
    for (const window of Object.values(this.state.windows || {})) {
      for (const side of SIDES) {
        for (const rungState of Object.values(window.sides?.[side]?.rungs || {})) {
          if (!rungState.pending) continue;
          rungState.pending = null;
          rungState.lastAsk = null;
          rungState.status = rungState.armed ? 'ARMED' : 'WAITING_FOR_DIP';
          changed = true;
        }
      }
    }
    if (changed) this.schedulePersist();
  }

  disable(error) {
    this.state.status = 'ERROR';
    this.state.error = String(error?.message || error || 'Trigger shadow unavailable');
    this.schedulePersist();
  }

  schedulePersist() {
    if (!this.store || !this.state || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flush();
    }, SAVE_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  async flush() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.store || !this.state) return;
    const payload = structuredClone(this.state);
    const write = this.saveChain.catch(() => {}).then(() => this.store.save(payload));
    this.saveChain = write;
    try {
      await write;
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = error.message;
    }
  }

  getWindow(market) {
    const key = String(market.start);
    if (!this.state.windows[key]) {
      this.state.windows[key] = newWindowState(market.start, market.end);
    }
    return this.state.windows[key];
  }

  pendingCount(window) {
    let count = 0;
    for (const side of SIDES) {
      for (const rungState of Object.values(window.sides[side].rungs)) {
        if (rungState.pending) count += 1;
      }
    }
    return count;
  }

  slotsUsed(window) {
    return window.entries + this.pendingCount(window);
  }

  consider(record, market, now) {
    if (!this.state || !['TRACKING', 'SETTLING'].includes(this.state.status)
      || !record || !market || now < market.start || market.start < this.state.startedAt
      || (this.state.collectionEndWindowStart != null
        && market.start > this.state.collectionEndWindowStart)) return;

    let pruned = false;
    for (const [key, oldWindow] of Object.entries(this.state.windows)) {
      if (!oldWindow.sampled && now >= oldWindow.windowEnd) {
        delete this.state.windows[key];
        pruned = true;
      }
    }
    const window = this.getWindow(market);
    if (now >= market.end) {
      for (const side of SIDES) {
        for (const rungState of Object.values(window.sides[side].rungs)) {
          if (rungState.pending) {
            rungState.pending = null;
            rungState.status = 'CANCELLED_AT_WINDOW_END';
          }
        }
      }
      if (!window.sampled) delete this.state.windows[String(market.start)];
      else window.status = 'WINDOW_ENDED';
      this.schedulePersist();
      return;
    }

    this.sweepDepthByQuote.clear();
    const sideOrder = SIDES.includes(window.lockedSide)
      ? [window.lockedSide]
      : SIDES.slice().sort((a, b) => {
        const aAt = Number(record.quotes?.[a]?.updatedAt);
        const bAt = Number(record.quotes?.[b]?.updatedAt);
        const aHasTime = Number.isFinite(aAt);
        const bHasTime = Number.isFinite(bAt);
        if (aHasTime && bHasTime && aAt !== bAt) return aAt - bAt;
        if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;
        return SIDES.indexOf(a) - SIDES.indexOf(b);
      });

    let changed = false;
    for (const side of sideOrder) {
      changed = this.manageSide(record, market, window, side, now) || changed;
    }
    if (changed || pruned) {
      this.updateStatus();
      this.schedulePersist();
    }
  }

  manageSide(record, market, window, side, now) {
    if (SIDES.includes(window.lockedSide) && window.lockedSide !== side) return false;
    const sideState = window.sides[side];
    const quote = record.quotes?.[side];
    if (!this.freshQuote(record, market, side, now)) {
      let changed = false;
      for (const rungState of Object.values(sideState.rungs)) {
        if (rungState.pending && now - rungState.pending.requestedAt > MAX_PENDING_AGE_MS) {
          rungState.pending = null;
          rungState.status = rungState.armed ? 'ARMED' : 'WAITING_FOR_DIP';
          rungState.lastAsk = null;
          changed = true;
        }
      }
      return changed;
    }

    let changed = false;
    for (const rung of SHADOW_RUNGS) {
      const rungState = sideState.rungs[rung.key];
      if (rungState.fired) continue;
      const pending = rungState.pending;
      if (pending) {
        if (now < pending.dueAt || quote.updatedAt <= pending.bookAt) continue;
        if (quote.bestAsk < rung.triggerAtOrAbove) {
          rungState.pending = null;
          rungState.lastAsk = quote.bestAsk;
          rungState.status = rungState.armed ? 'ARMED' : 'WAITING_FOR_DIP';
          changed = true;
          continue;
        }
        if (window.entries >= STRATEGY.maxEntriesPerWindow) {
          rungState.pending = null;
          rungState.status = 'ARMED';
          changed = true;
          continue;
        }
        this.executeEntry(market, window, side, rung, rungState, quote, now);
        changed = true;
        continue;
      }

      const previousAsk = rungState.lastAsk;
      if (quote.bestAsk < rung.dipBelow) {
        if (!rungState.armed) {
          rungState.armed = true;
          rungState.dippedAt = now;
          changed = true;
        }
        const lowest = rungState.lowestAsk == null
          ? quote.bestAsk : Math.min(rungState.lowestAsk, quote.bestAsk);
        if (lowest !== rungState.lowestAsk) {
          rungState.lowestAsk = lowest;
          changed = true;
        }
        rungState.status = 'ARMED';
      }

      const recovered = rungState.armed
        && quote.bestAsk >= rung.triggerAtOrAbove
        && (previousAsk == null || previousAsk < rung.triggerAtOrAbove);
      if (rungState.lastAsk !== quote.bestAsk) {
        rungState.lastAsk = quote.bestAsk;
        changed = true;
      }
      if (!recovered) continue;

      if (!window.lockedSide) {
        window.lockedSide = side;
        window.lockedAt = now;
        window.lockedByRungKey = rung.key;
        this.blockOtherSide(window, side);
        changed = true;
      } else if (window.lockedSide !== side) {
        continue;
      }

      if (this.slotsUsed(window) >= STRATEGY.maxEntriesPerWindow) {
        rungState.status = 'ARMED';
        continue;
      }
      rungState.pending = {
        requestedAt: now,
        dueAt: now + STRATEGY.submissionLatencyMs,
        bookAt: quote.updatedAt,
        triggerAsk: quote.bestAsk,
      };
      rungState.triggeredAt = now;
      rungState.triggerAsk = quote.bestAsk;
      rungState.status = 'PENDING_LATENCY';
      changed = true;
    }
    return changed;
  }

  blockOtherSide(window, lockedSide) {
    const blockedSide = SIDES.find((side) => side !== lockedSide);
    if (!blockedSide) return;
    for (const rungState of Object.values(window.sides[blockedSide].rungs)) {
      if (rungState.fired) continue;
      rungState.pending = null;
      rungState.armed = false;
      rungState.status = 'SIDE_LOCKED';
    }
  }

  executeEntry(market, window, side, rung, rungState, quote, now) {
    const pending = rungState.pending;
    const fees = this.feesForMarket(market);
    if (!fees || typeof this.planPurchase !== 'function') {
      rungState.pending = null;
      rungState.status = 'BLOCKED';
      rungState.lastAsk = quote.bestAsk;
      return;
    }

    const bookKey = `${market.start}:${side}:${quote.updatedAt}:${quote.exchangeAt}`;
    const availableAsks = this.sweepDepthByQuote.get(bookKey)
      || (Array.isArray(quote.asks) ? quote.asks.map((level) => ({
        price: Number(level.price), size: Number(level.size),
      })) : []);
    const plan = this.planPurchase({
      asks: availableAsks,
      cash: this.state.cash,
      maxPrice: STRATEGY.maxEntryPrice,
      requestedShares: rung.shares,
      fees,
    });
    rungState.pending = null;
    rungState.lastAsk = quote.bestAsk;
    rungState.lastSweep = {
      requestedShares: plan.requestedShares,
      visibleShares: plan.visibleShares,
      shortfallShares: plan.shortfallShares,
      worstVisibleAsk: plan.worstVisibleAsk,
      worstFillPrice: plan.worstFillPrice,
      entryFees: plan.entryFees,
      bookUpdatedAt: quote.updatedAt,
      bookExchangeAt: quote.exchangeAt,
    };
    if (!plan.filled) {
      rungState.status = 'BLOCKED';
      return;
    }

    const position = {
      id: `trigger-shadow-${market.start}-${side}-${rung.key}`,
      marketId: market.id,
      marketSlug: market.slug,
      tokenId: market.tokens[side],
      windowStart: market.start,
      windowEnd: market.end,
      side,
      rungKey: rung.key,
      stage: rung.stage,
      dipBelow: rung.dipBelow,
      triggerAtOrAbove: rung.triggerAtOrAbove,
      triggerAsk: pending.triggerAsk,
      requestedShares: rung.shares,
      shares: plan.shares,
      cost: plan.cost,
      entryFees: plan.entryFees,
      fees: plan.entryFees,
      entryPrice: plan.entryPrice,
      fills: plan.fills,
      openedAt: now,
      status: 'OPEN',
      sampled: true,
    };
    this.state.cash -= plan.cost + plan.entryFees;
    this.state.positions.unshift(position);
    this.state.nextPositionId += 1;
    this.consumeDepth(availableAsks, plan.fills);
    this.sweepDepthByQuote.set(bookKey, availableAsks.filter((level) => level.size > 1e-8));
    rungState.fired = true;
    rungState.armed = false;
    rungState.status = 'FILLED';
    rungState.filledShares = plan.shares;
    rungState.positionIds = [position.id];
    window.entries += 1;
    window.entriesBySide[side] += 1;
    window.sides[side].entries += 1;

    if (!window.sampled) {
      window.sampled = true;
      this.state.sampledWindowStarts.push(window.windowStart);
      this.state.sampledWindowStarts.sort((a, b) => a - b);
      if (this.state.sampledWindowStarts.length >= this.state.targetWindows
        && this.state.collectionEndWindowStart == null) {
        this.state.collectionEndWindowStart = window.windowStart;
      }
    }
  }

  consumeDepth(asks, fills) {
    for (const fill of fills) {
      let remaining = Number(fill.shares);
      for (const level of asks) {
        if (Math.abs(Number(level.price) - Number(fill.price)) > 1e-12 || remaining <= 0) continue;
        const used = Math.min(Number(level.size), remaining);
        level.size = Number(level.size) - used;
        remaining -= used;
      }
    }
  }

  async settle(now, marketData, activeAccount) {
    let changed = false;
    const winners = new Map();
    for (const position of activeAccount?.history || []) {
      if (position.status === 'RESOLVED' && position.winner) {
        winners.set(String(position.marketId), position.winner);
      }
    }

    const marketIds = [...new Set(this.state.positions
      .filter((position) => now >= position.windowEnd)
      .map((position) => String(position.marketId)))];
    for (const marketId of marketIds) {
      let winner = winners.get(marketId);
      if (!winner && typeof marketData?.getMarket === 'function'
        && typeof marketData?.resolvedWinner === 'function') {
        const lastTry = this.lastResolutionAttempt.get(marketId) || 0;
        if (now - lastTry < 10_000) continue;
        this.lastResolutionAttempt.set(marketId, now);
        try {
          const market = await marketData.getMarket(marketId);
          if (String(market?.id) !== marketId) continue;
          winner = marketData.resolvedWinner(market);
        } catch (_) {
          continue;
        }
      }
      if (!SIDES.includes(winner)) continue;

      const settling = this.state.positions.filter((position) => String(position.marketId) === marketId);
      for (const position of settling) {
        const payout = winner === position.side ? position.shares : 0;
        position.winner = winner;
        position.payout = payout;
        position.pnl = payout - position.cost - position.entryFees;
        position.closedAt = now;
        position.status = 'RESOLVED';
        this.state.cash += payout;
        this.state.positions = this.state.positions.filter((item) => item.id !== position.id);
        this.state.history.unshift(position);
        const window = this.state.windows[String(position.windowStart)];
        if (window && !this.state.positions.some((item) => item.windowStart === position.windowStart)) {
          window.status = 'RESOLVED';
        }
        changed = true;
      }
    }

    changed = this.updateActualWindows(activeAccount, now) || changed;
    this.updateStatus(activeAccount, now);
    if (changed) this.schedulePersist();
  }

  updateActualWindows(activeAccount, now) {
    let changed = false;
    const sampled = new Set(this.state.sampledWindowStarts);
    const closedByWindow = new Map();
    const openByWindow = new Map();
    for (const position of activeAccount?.history || []) {
      const start = Number(position.windowStart);
      if (!sampled.has(start)) continue;
      closedByWindow.set(start, (closedByWindow.get(start) || 0) + Number(position.pnl || 0));
    }
    for (const position of activeAccount?.positions || []) {
      const start = Number(position.windowStart);
      if (!sampled.has(start)) continue;
      openByWindow.set(start, (openByWindow.get(start) || 0) + 1);
    }
    for (const start of this.state.sampledWindowStarts) {
      const window = this.state.windows[String(start)];
      if (!window) continue;
      const actualOpen = openByWindow.get(start) || 0;
      const actualResolved = now >= window.windowEnd && actualOpen === 0;
      const actualNetPnl = actualResolved
        ? closedByWindow.get(start) || 0
        : null;
      if (window.actualOpen !== actualOpen || window.actualResolved !== actualResolved
        || window.actualNetPnl !== actualNetPnl) {
        window.actualOpen = actualOpen;
        window.actualResolved = actualResolved;
        window.actualNetPnl = actualNetPnl;
        changed = true;
      }
    }
    return changed;
  }

  updateStatus(activeAccount, now) {
    if (this.state.status === 'ERROR') return;
    if (this.state.sampledWindowStarts.length < this.state.targetWindows) {
      this.state.status = 'TRACKING';
      return;
    }
    const shadowOpen = this.state.positions.length > 0;
    const actualOpen = this.state.sampledWindowStarts.some((start) => (
      this.state.windows[String(start)]?.actualOpen > 0
    ));
    const actualPending = this.state.sampledWindowStarts.some((start) => (
      !this.state.windows[String(start)]?.actualResolved
    ));
    this.state.status = !shadowOpen && !actualOpen && !actualPending ? 'COMPLETE' : 'SETTLING';
  }

  snapshot(activeAccount = null, now = this.now()) {
    if (!this.state) return null;
    this.updateActualWindows(activeAccount, now);
    const starts = this.state.sampledWindowStarts.slice();
    const sampled = new Set(starts);
    const windows = starts.map((start) => this.state.windows[String(start)]).filter(Boolean);
    const shadowHistory = this.state.history.filter((position) => sampled.has(position.windowStart));
    const shadowOpen = this.state.positions.filter((position) => sampled.has(position.windowStart));
    const shadowPnlByWindow = new Map();
    for (const position of shadowHistory) {
      shadowPnlByWindow.set(position.windowStart,
        (shadowPnlByWindow.get(position.windowStart) || 0) + Number(position.pnl || 0));
    }
    const resolvedShadowWindows = windows.filter((window) => (
      !shadowOpen.some((position) => position.windowStart === window.windowStart)
    ));
    const shadowValues = resolvedShadowWindows.map((window) => shadowPnlByWindow.get(window.windowStart) || 0);
    const shadowWins = shadowValues.filter((value) => value > 0).length;
    const shadowLosses = shadowValues.filter((value) => value < 0).length;
    let cumulative = 0;
    let peak = 0;
    let maxDrawdown = 0;
    for (const value of shadowValues) {
      cumulative += value;
      peak = Math.max(peak, cumulative);
      maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
    }
    const actualMetrics = metricsForWindows(windows);
    const historyAndOpen = [...shadowHistory, ...shadowOpen];
    const shadowRealizedNetPnl = shadowHistory.reduce((total, position) => total + Number(position.pnl || 0), 0);
    const actualReady = actualMetrics.pendingWindows === 0;

    return {
      id: ID,
      mode: 'SHADOW_ONLY',
      status: this.state.status,
      activeStrategyChanged: false,
      ordersSubmitted: 0,
      thresholds: { first: FIRST_TRIGGER, addOn: ADD_TRIGGER },
      sizes: { firstShares: STRATEGY.firstTriggerShares, addOnShares: STRATEGY.addOnSharesPerRung },
      startedAt: this.state.startedAt,
      targetWindows: this.state.targetWindows,
      sampledWindows: starts.length,
      completedWindows: resolvedShadowWindows.length,
      collectionEndWindowStart: this.state.collectionEndWindowStart,
      startingCapital: this.state.startingCapital,
      actual: {
        realizedNetPnl: actualMetrics.realizedNetPnl,
        comparableNetPnl: actualReady ? actualMetrics.realizedNetPnl : null,
        resolvedWindows: actualMetrics.resolvedWindows,
        pendingWindows: actualMetrics.pendingWindows,
        wins: actualMetrics.wins,
        losses: actualMetrics.losses,
        winRate: actualMetrics.winRate,
        profitFactor: actualMetrics.profitFactor,
        maxDrawdown: actualMetrics.maxDrawdown,
        openPositions: windows.reduce((total, window) => total + Number(window.actualOpen || 0), 0),
      },
      shadow: {
        fills: historyAndOpen.length,
        resolved: shadowHistory.length,
        openPositions: shadowOpen.length,
        realizedNetPnl: shadowRealizedNetPnl,
        fees: historyAndOpen.reduce((total, position) => total + Number(position.entryFees || 0), 0),
        cash: this.state.cash,
        wins: shadowWins,
        losses: shadowLosses,
        winRate: shadowWins + shadowLosses ? shadowWins / (shadowWins + shadowLosses) : null,
        maxDrawdown,
      },
      persistenceError: this.persistenceError,
      error: this.state.error || null,
      note: 'Shadow-only virtual fills use the same 500 ms fresh-book check, $0.99 ask ceiling, all-or-none share sizes, and recorded market fees. No orders are submitted.',
    };
  }
}

TriggerPriceShadow.ID = ID;
TriggerPriceShadow.TARGET_WINDOWS = TARGET_WINDOWS;
module.exports = TriggerPriceShadow;
