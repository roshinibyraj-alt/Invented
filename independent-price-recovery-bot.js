'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const defaultMarketData = require('./wick-market-data');
const {
  STRATEGY, RUNGS, WINDOW_MS, ENTRY_CUTOFF_MS,
} = require('./price-recovery-strategy');

const SIDES = ['UP', 'DOWN'];
const EPSILON = 1e-8;
const SHARE_SCALE = 1_000_000;
const SHARE_SCALE_EPSILON = 1e-8;
const RESET_REQUEST_ID = 'btc5m-independent-price-recovery-reset-20261210-v5';
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-independent-price-recovery-ladder-v4';
const STARTING_CAPITAL = 5000;
const CAPITAL_ADJUSTMENT_ID = 'btc5m-demo-capital-5000-adjustment-20261209-v1';
const MAX_EVENT_AGE_MS = 5000;

function normalizeTimestamp(value, fallback = null) {
  if (value == null || value === '') return fallback;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric > 0 && numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeLevels(rows, descending = false) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({ price: Number(row.price), size: Number(row.size) }))
    .filter((row) => Number.isFinite(row.price) && row.price > 0 && row.price < 1
      && Number.isFinite(row.size) && row.size > 0)
    .sort((a, b) => descending ? b.price - a.price : a.price - b.price);
}

function validFeeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0
    ? { rate, exponent }
    : null;
}

function planAllOrNonePurchase({ asks, cash, maxPrice, requestedShares, fees }) {
  const requestedUnits = Math.round(Number(requestedShares) * SHARE_SCALE);
  const cashAvailable = Number(cash);
  const priceCeiling = Number(maxPrice);
  if (!(requestedUnits > 0) || !Number.isFinite(cashAvailable) || cashAvailable < 0
    || !Number.isFinite(priceCeiling) || priceCeiling <= 0
    || !fees || !Number.isFinite(fees.rate) || fees.rate < 0
    || !Number.isFinite(fees.exponent) || fees.exponent < 0) {
    const requested = requestedUnits > 0 ? requestedUnits / SHARE_SCALE : 0;
    return {
      requestedShares: requested,
      shares: 0,
      cost: 0,
      entryFees: 0,
      fees: 0,
      fills: [],
      entryPrice: null,
      visibleShares: 0,
      visibleLevels: 0,
      worstVisibleAsk: null,
      filled: false,
      shortfallShares: requested,
      priceCeiling: Number.isFinite(priceCeiling) ? priceCeiling : null,
      cashAvailable: Number.isFinite(cashAvailable) ? cashAvailable : 0,
      worstFillPrice: null,
    };
  }

  const eligible = (Array.isArray(asks) ? asks : [])
    .map((level) => ({ price: Number(level.price), size: Number(level.size) }))
    .filter((level) => Number.isFinite(level.price) && level.price > 0
      && level.price <= priceCeiling + 1e-12
      && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => a.price - b.price);
  const visibleUnits = eligible.reduce((sum, level) => (
    sum + Math.max(0, Math.floor(level.size * SHARE_SCALE + SHARE_SCALE_EPSILON))
  ), 0);
  let remainingUnits = requestedUnits;
  let cost = 0;
  let entryFees = 0;
  const fills = [];

  for (const level of eligible) {
    if (remainingUnits <= 0) break;
    let availableUnits = Math.max(0,
      Math.floor(level.size * SHARE_SCALE + SHARE_SCALE_EPSILON));
    if (!availableUnits) continue;

    const perShareFee = fees.rate * Math.pow(
      level.price * (1 - level.price), fees.exponent,
    );
    const cashBeforeFill = Math.max(0, cashAvailable - cost - entryFees - 0.00001);
    const affordableUnits = Math.max(0, Math.floor(
      (cashBeforeFill / (level.price + perShareFee)) * SHARE_SCALE + SHARE_SCALE_EPSILON,
    ));
    let units = Math.min(remainingUnits, availableUnits, affordableUnits);
    if (!units) continue;

    const priorCost = cost;
    const priorFees = entryFees;
    let quantity = units / SHARE_SCALE;
    let fee = Number((quantity * perShareFee).toFixed(5));
    while (units > 0 && priorCost + quantity * level.price + priorFees + fee > cashAvailable + 1e-8) {
      units -= 1;
      quantity = units / SHARE_SCALE;
      fee = Number((quantity * perShareFee).toFixed(5));
    }
    if (!units) continue;

    fills.push({ price: level.price, shares: quantity, fee, allocation: 'BASE' });
    cost += quantity * level.price;
    entryFees += fee;
    remainingUnits -= units;
    availableUnits -= units;
  }

  const shares = (requestedUnits - remainingUnits) / SHARE_SCALE;
  return {
    requestedShares: requestedUnits / SHARE_SCALE,
    shares,
    cost,
    entryFees,
    fees: entryFees,
    fills,
    entryPrice: shares > 0 ? cost / shares : null,
    visibleShares: visibleUnits / SHARE_SCALE,
    visibleLevels: eligible.length,
    worstVisibleAsk: eligible.at(-1)?.price ?? null,
    filled: remainingUnits === 0,
    shortfallShares: remainingUnits / SHARE_SCALE,
    priceCeiling,
    cashAvailable,
    worstFillPrice: fills.at(-1)?.price ?? null,
  };
}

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
    lastSweep: null,
    positionIds: [],
    reason: 'Waiting for the ask to dip below its arming level.',
  };
}

function newWindowState(windowStart) {
  return {
    windowStart,
    entries: 0,
    entriesBySide: { UP: 0, DOWN: 0 },
    lockedSide: null,
    lockedAt: null,
    lockedByRungKey: null,
    lockSource: null,
    status: 'WATCHING',
    windowDone: false,
    secondDipExitTriggeredAt: null,
    secondDipExitTriggerAsk: null,
    secondDipExitTriggerBookAt: null,
    secondDipExitStatus: null,
    secondDipExitLastBookAt: null,
    lastEntryAt: null,
    sides: Object.fromEntries(SIDES.map((side) => [side, {
      side,
      entries: 0,
      rungs: Object.fromEntries(RUNGS.map((rung) => [rung.key, newRungState()])),
    }])),
  };
}

class IndependentPriceRecoveryBot extends CalibratedBot {
  constructor(options = {}) {
    const marketData = options.marketData || defaultMarketData;
    super({ ...options, marketData });
    this.marketData = marketData;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.windowTrades = {};
    this.pendingEntries = new Map();
    this.sweepDepthByQuote = new Map();
    this.ledgerReset = null;
    this.capitalAdjustment = null;
    this.historyResetRequestId = null;
    this.tokenRefs = new Map();
    this.streamBooks = Object.fromEntries(SIDES.map((side) => [side, { bids: [], asks: [] }]));
    this.bookSnapshotTokens = new Set();
    this.marketStream = null;
    this.streamSignature = '';
    this.streamGeneration = 0;
    this.websocket = {
      status: 'WAITING',
      connectedAt: null,
      lastMessageAt: null,
      reconnectCount: 0,
      error: null,
    };
    for (const record of Object.values(this.records)) record.decision = null;
  }

  start() {
    super.start();
  }

  stop() {
    super.stop();
    this.closeMarketStream();
  }

  async refresh(timeframe, now) {
    await super.refresh(timeframe, now);
    if (timeframe !== '5m') return;
    const market = this.records['5m']?.market;
    if (market) this.syncMarketStream(market);
    else this.closeMarketStream();
  }

  windowState(windowStart) {
    const key = String(windowStart);
    if (!this.windowTrades[key]) this.windowTrades[key] = newWindowState(windowStart);
    const state = this.windowTrades[key];
    const currentMarket = this.records['5m']?.market;
    if (currentMarket?.start === windowStart) {
      if (!state.cutoffReached && this.now() < currentMarket.start + ENTRY_CUTOFF_MS) {
        for (const side of SIDES) {
          for (const rungState of Object.values(state.sides?.[side]?.rungs || {})) {
            if (rungState.status !== 'DETECTION_CLOSED' || rungState.armed || rungState.fired) continue;
            rungState.status = 'WAITING_FOR_DIP';
            rungState.reason = 'The separate 30-second dip cutoff was removed; this rung may arm on any qualifying dip before +3:30.';
            this.dirty = true;
          }
        }
      }
      if (this.restoreWindowSideLock(state, windowStart)) {
        this.blockOtherSideEntries(currentMarket, state, state.lockedSide);
        this.dirty = true;
      }
    }
    const keys = Object.keys(this.windowTrades).sort((a, b) => Number(a) - Number(b));
    for (const old of keys.slice(0, Math.max(0, keys.length - 40))) {
      delete this.windowTrades[old];
      for (const pendingKey of this.pendingEntries.keys()) {
        if (pendingKey.startsWith(`${old}:`)) this.pendingEntries.delete(pendingKey);
      }
    }
    return state;
  }

  restoreWindowSideLock(state, windowStart) {
    if (SIDES.includes(state.lockedSide)) return false;

    const triggers = [];
    for (const side of SIDES) {
      for (const [rungKey, rungState] of Object.entries(state.sides?.[side]?.rungs || {})) {
        if (rungState.triggeredAt == null) continue;
        const at = Number(rungState.triggeredAt);
        if (Number.isFinite(at)) triggers.push({ side, rungKey, at, source: 'RESTORED_TRIGGER' });
      }
    }
    triggers.sort((a, b) => a.at - b.at || SIDES.indexOf(a.side) - SIDES.indexOf(b.side));

    let first = triggers[0] || null;
    if (!first) {
      const account = this.accounts['5m'];
      const positions = [...(account?.positions || []), ...(account?.history || [])]
        .filter((position) => Number(position.windowStart) === Number(windowStart)
          && SIDES.includes(position.side))
        .sort((a, b) => Number(a.openedAt ?? a.closedAt ?? 0) - Number(b.openedAt ?? b.closedAt ?? 0));
      if (positions[0]) {
        first = {
          side: positions[0].side,
          rungKey: positions[0].rungKey || null,
          at: Number(positions[0].openedAt ?? positions[0].closedAt ?? 0),
          source: 'RESTORED_POSITION',
        };
      }
    }
    if (!first) return false;

    state.lockedSide = first.side;
    state.lockedAt = first.at || null;
    state.lockedByRungKey = first.rungKey;
    state.lockSource = first.source;
    return true;
  }

  blockOtherSideEntries(market, state, lockedSide) {
    const blockedSide = SIDES.find((side) => side !== lockedSide);
    if (!blockedSide) return;
    let changed = false;

    for (const rung of RUNGS) {
      const rungState = state.sides?.[blockedSide]?.rungs?.[rung.key];
      if (!rungState) continue;
      const key = this.pendingKey(market.start, blockedSide, rung.key);
      const pending = this.pendingEntries.get(key);
      if (pending) {
        this.pendingEntries.delete(key);
        changed = true;
      }
      if (rungState.fired) continue;

      const status = pending ? 'CANCELLED_BY_SIDE_LOCK' : 'SIDE_LOCKED';
      const reason = pending
        ? `Pending ${blockedSide} entry cancelled because this window locked to ${lockedSide} first.`
        : `${blockedSide} entries are blocked because this window locked to ${lockedSide} first.`;
      if (rungState.status !== status || rungState.armed || rungState.reason !== reason) changed = true;
      rungState.armed = false;
      rungState.status = status;
      rungState.reason = reason;
    }
    if (changed) this.dirty = true;
  }

  lockWindowSide(record, market, state, side, rung, now) {
    if (SIDES.includes(state.lockedSide)) return state.lockedSide === side;

    state.lockedSide = side;
    state.lockedAt = now;
    state.lockedByRungKey = rung.key;
    state.lockSource = 'FIRST_RECOVERY_TRIGGER';
    this.blockOtherSideEntries(market, state, side);
    this.setDecision(record, state, 'SIDE_LOCKED',
      `${side} produced the first recovery trigger; this window is locked to ${side}.`,
      { lockedSide: side, lockedAt: now, rungKey: rung.key });
    this.dirty = true;
    return true;
  }

  pendingKey(windowStart, side, rungKey) {
    return `${windowStart}:${side}:${rungKey}`;
  }

  pendingEntryCount(windowStart) {
    const prefix = `${windowStart}:`;
    let count = 0;
    for (const key of this.pendingEntries.keys()) {
      if (key.startsWith(prefix)) count += 1;
    }
    return count;
  }

  windowEntrySlotsUsed(windowStart, state) {
    return Math.max(0, Number(state?.entries) || 0) + this.pendingEntryCount(windowStart);
  }

  freshQuote(record, market, side, now) {
    const q = record?.quotes?.[side];
    return !!q
      && q.tokenId === market.tokens?.[side]
      && Number.isFinite(q.bestAsk)
      && q.bestAsk > 0 && q.bestAsk < 1
      && Number.isFinite(q.updatedAt)
      && q.updatedAt <= now && now - q.updatedAt <= 3000
      && Number.isFinite(q.exchangeAt)
      && q.exchangeAt <= now + 1000 && now - q.exchangeAt <= MAX_EVENT_AGE_MS;
  }

  setDecision(record, state, action, reason, details = {}) {
    record.status = reason;
    record.decision = {
      at: this.now(),
      windowStart: record.market?.start ?? null,
      action,
      reason,
      ...details,
    };
    if (state) state.status = reason;
  }

  expirePendingEntries(now) {
    for (const [key, pending] of [...this.pendingEntries.entries()]) {
      const windowEnd = Number(pending.windowEnd) || pending.windowStart + WINDOW_MS;
      if (now < windowEnd) continue;
      this.pendingEntries.delete(key);
      const state = this.windowTrades[String(pending.windowStart)];
      const rungState = state?.sides?.[pending.side]?.rungs?.[pending.rungKey];
      if (rungState && !rungState.fired) {
        rungState.status = 'CANCELLED_AT_WINDOW_END';
        rungState.reason = 'Pending entry was cancelled at the 5-minute market close.';
      }
      if (state) state.status = 'WINDOW_ENDED';
      this.dirty = true;
    }
  }

  applyEntryCutoff(record, market, state, now) {
    if (state.cutoffReached) return;
    const cutoffAt = market.start + ENTRY_CUTOFF_MS;
    for (const [key, pending] of [...this.pendingEntries.entries()]) {
      if (pending.windowStart !== market.start) continue;
      this.pendingEntries.delete(key);
      const rungState = state.sides?.[pending.side]?.rungs?.[pending.rungKey];
      if (rungState && !rungState.fired) {
        rungState.status = 'CANCELLED_AT_CUTOFF';
        rungState.reason = 'The +3:30 entry cutoff cancelled this pending 500 ms book check; no shares filled.';
      }
    }
    for (const side of SIDES) {
      for (const rungState of Object.values(state.sides?.[side]?.rungs || {})) {
        if (rungState.fired || rungState.status === 'CANCELLED_AT_CUTOFF') continue;
        rungState.status = 'CANCELLED_AT_CUTOFF';
        rungState.reason = 'The +3:30 entry cutoff passed; this rung cannot open a position in this window.';
      }
    }
    state.cutoffAt = cutoffAt;
    state.cutoffReached = true;
    this.setDecision(record, state, 'ENTRY_CUTOFF',
      'The +3:30 entry cutoff passed. No new entries or pending book checks remain; filled paper positions stay open for official market resolution.',
      { cutoffAt, entries: state.entries, pendingCancelled: true });
    state.status = 'ENTRY_CUTOFF';
    this.dirty = true;
  }

  consider(timeframe, now) {
    this.sweepDepthByQuote.clear();
    this.expirePendingEntries(now);
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || !this.accounts['5m']
      || now < market.start) {
      if (record) {
        record.decision = null;
        record.status = 'Waiting for the current 5-minute market';
      }
      return;
    }

    const state = this.windowState(market.start);
    if (now >= market.end) {
      this.setDecision(record, state, 'WINDOW_END',
        'The 5-minute market has ended. Pending entries are cancelled; open positions remain for official resolution.',
        { windowEnd: market.end, entries: state.entries });
      state.status = 'WINDOW_ENDED';
      return;
    }
    if (now >= market.start + ENTRY_CUTOFF_MS && !state.cutoffReached) {
      this.applyEntryCutoff(record, market, state, now);
    }
    if (this.manageSecondDipExit(record, market, state, now)) return;
    if (now >= market.start + ENTRY_CUTOFF_MS) {
      return;
    }

    const sideOrder = SIDES.includes(state.lockedSide)
      ? [state.lockedSide]
      : SIDES.slice().sort((a, b) => {
        const aAt = Number(record.quotes?.[a]?.updatedAt);
        const bAt = Number(record.quotes?.[b]?.updatedAt);
        const aHasTime = Number.isFinite(aAt);
        const bHasTime = Number.isFinite(bAt);
        if (aHasTime && bHasTime && aAt !== bAt) return aAt - bAt;
        if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;
        return SIDES.indexOf(a) - SIDES.indexOf(b);
      });
    for (const side of sideOrder) this.manageSide(record, market, state, side, now);

    const pendingCount = [...this.pendingEntries.keys()]
      .filter((key) => key.startsWith(`${market.start}:`)).length;
    if (pendingCount) {
      state.status = 'ENTRY_PENDING';
      if (record.decision?.action !== 'PENDING') {
        this.setDecision(record, state, 'PENDING',
          `${pendingCount} recovery entry${pendingCount === 1 ? '' : 'ies'} waiting for the 500 ms fresh-book check.`,
          { pendingCount });
      }
    } else if (state.entries) {
      state.status = 'ACTIVE';
      if (!record.decision || !['FILLED', 'PARTIAL', 'BLOCKED', 'WAIT'].includes(record.decision.action)) {
        this.setDecision(record, state, 'WAIT',
          state.lockedSide
            ? `Window locked to ${state.lockedSide}; monitoring only that side's remaining recovery levels.`
            : 'Monitoring both UP and DOWN for recovery triggers; the first trigger will lock the window to that side.',
          { entries: state.entries, lockedSide: state.lockedSide });
      }
    } else if (!record.decision || !['WAIT', 'PENDING'].includes(record.decision.action)) {
      this.setDecision(record, state, 'WAIT',
        state.lockedSide
          ? `Window locked to ${state.lockedSide}; waiting for another qualifying recovery on that side.`
          : 'Monitoring both UP and DOWN for recovery triggers; the first trigger will lock the window to that side.',
        { entries: 0, lockedSide: state.lockedSide });
    }
  }

  manageSecondDipExit(record, market, state, now) {
    const account = this.accounts['5m'];
    const rungKey = 'dip-040-first-050';
    let triggerSide = SIDES.find((side) => state.sides?.[side]?.rungs?.[rungKey]?.fired);

    if (!state.windowDone && triggerSide) {
      const firstRung = state.sides[triggerSide].rungs[rungKey];
      const firstPositionId = firstRung.positionIds?.[0];
      const firstPosition = account.positions.find((position) =>
        position.id === firstPositionId
        && position.windowStart === market.start
        && position.rungKey === rungKey);
      const q = record.quotes?.[triggerSide];
      if (firstPosition && this.freshQuote(record, market, triggerSide, now)
        && q.bestAsk < 0.30
        && Number(q.updatedAt) > Number(firstPosition.openedAt)) {
        state.windowDone = true;
        state.secondDipExitTriggeredAt = now;
        state.secondDipExitTriggerAsk = q.bestAsk;
        state.secondDipExitTriggerBookAt = q.updatedAt;
        state.secondDipExitStatus = 'PENDING_FRESH_BOOK';
        state.secondDipExitLastBookAt = null;
        state.status = 'SECOND_DIP_EXIT_PENDING';
        state.secondDipExitReason = `The ${triggerSide} ask fell below $0.30 after the $0.40 first rung filled; all further entries are blocked and open positions are being sold.`;
        for (const [key, pending] of [...this.pendingEntries.entries()]) {
          if (pending.windowStart !== market.start) continue;
          this.pendingEntries.delete(key);
          const pendingRung = state.sides?.[pending.side]?.rungs?.[pending.rungKey];
          if (pendingRung && !pendingRung.fired) {
            pendingRung.status = 'CANCELLED_SECOND_DIP';
            pendingRung.reason = 'The post-fill second dip below $0.30 ended this window; no further entries are allowed.';
          }
        }
        for (const side of SIDES) {
          for (const rungState of Object.values(state.sides?.[side]?.rungs || {})) {
            if (rungState.fired || rungState.status === 'CANCELLED_SECOND_DIP') continue;
            rungState.status = 'CANCELLED_SECOND_DIP';
            rungState.reason = 'The post-fill second dip below $0.30 ended this window; no further entries are allowed.';
          }
        }
        this.setDecision(record, state, 'EXIT_PENDING', state.secondDipExitReason, {
          side: triggerSide,
          triggerAsk: q.bestAsk,
          triggerAt: now,
          pendingEntriesCancelled: true,
        });
        state.status = 'SECOND_DIP_EXIT_PENDING';
        this.log(`${triggerSide} second-dip exit triggered below $0.30 after the $0.40 first rung filled; entries stopped for this window.`);
        this.dirty = true;
      }
    }

    if (!state.windowDone) return false;
    if (state.secondDipExitStatus === 'COMPLETE') {
      state.status = 'SECOND_DIP_EXIT_COMPLETE';
      return true;
    }
    triggerSide = SIDES.find((side) => state.sides?.[side]?.rungs?.[rungKey]?.fired)
      || state.lockedSide;
    const openPositions = account.positions
      .filter((position) => position.windowStart === market.start
        && (!triggerSide || position.side === triggerSide))
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt));

    if (!openPositions.length) {
      state.secondDipExitStatus = 'COMPLETE';
      state.status = 'SECOND_DIP_EXIT_COMPLETE';
      const reason = `${state.secondDipExitReason || 'The second-dip exit is active.'} No open position remains; the window is done.`;
      this.setDecision(record, state, 'EXITED', reason, {
        side: triggerSide,
        exitStatus: 'COMPLETE',
        entries: state.entries,
      });
      state.status = 'SECOND_DIP_EXIT_COMPLETE';
      return true;
    }

    const q = triggerSide ? record.quotes?.[triggerSide] : null;
    if (!q || !this.freshQuote(record, market, triggerSide, now)
      || !Array.isArray(q.bids) || !q.bids.length) {
      state.secondDipExitStatus = 'WAITING_FOR_BIDS';
      state.status = 'SECOND_DIP_EXIT_PENDING';
      this.setDecision(record, state, 'EXIT_PENDING',
        'Second-dip exit is active; waiting for a fresh bid book. No further entries will be allowed this window.',
        { side: triggerSide, exitStatus: state.secondDipExitStatus, openPositions: openPositions.length });
      state.status = 'SECOND_DIP_EXIT_PENDING';
      return true;
    }
    if (now - state.secondDipExitTriggeredAt < STRATEGY.submissionLatencyMs
      || q.updatedAt <= state.secondDipExitTriggerBookAt
      || q.updatedAt <= state.secondDipExitLastBookAt) {
      state.secondDipExitStatus = 'PENDING_FRESH_BOOK';
      return true;
    }

    const fees = validFeeSchedule(market);
    if (!fees) {
      state.secondDipExitStatus = 'WAITING_FOR_FEE_SCHEDULE';
      state.status = 'SECOND_DIP_EXIT_PENDING';
      this.setDecision(record, state, 'EXIT_PENDING',
        'Second-dip exit is active, but the official market fee schedule is unavailable; no fee-free sale was assumed.',
        { side: triggerSide, exitStatus: state.secondDipExitStatus, openPositions: openPositions.length });
      state.status = 'SECOND_DIP_EXIT_PENDING';
      return true;
    }

    state.secondDipExitLastBookAt = q.updatedAt;
    const remainingBids = q.bids
      .map((level) => ({ price: Number(level.price), size: Number(level.size) }))
      .filter((level) => Number.isFinite(level.price) && level.price > 0
        && level.price < 1 && Number.isFinite(level.size) && level.size > 0)
      .sort((a, b) => b.price - a.price);
    let soldShares = 0;
    let exitFees = 0;
    for (const position of openPositions) {
      for (const level of remainingBids) {
        if (position.shares <= EPSILON || level.size <= EPSILON) break;
        const shares = Math.floor(Math.min(position.shares, level.size) * SHARE_SCALE + 1e-7) / SHARE_SCALE;
        if (shares <= EPSILON) continue;
        const fee = Number((shares * Number(position.feeRate ?? fees.rate)
          * Math.pow(level.price * (1 - level.price), Number(position.feeExponent ?? fees.exponent))).toFixed(5));
        const proceeds = shares * level.price - fee;
        position.shares -= shares;
        position.exitFees = Number(position.exitFees || 0) + fee;
        position.fees = Number(position.entryFees ?? position.fees ?? 0) + position.exitFees;
        position.proceeds = Number(position.proceeds || 0) + proceeds;
        position.sales = Array.isArray(position.sales) ? position.sales : [];
        position.sales.push({ price: level.price, shares, fee, at: now, reason: 'SECOND_DIP_EXIT' });
        position.status = 'EXIT_PARTIAL_SECOND_DIP';
        level.size -= shares;
        account.cash += proceeds;
        soldShares += shares;
        exitFees += fee;
      }

      if (position.shares <= 1 / SHARE_SCALE) {
        position.shares = 0;
        position.closedAt = now;
        position.exitPrice = (Number(position.proceeds || 0) + Number(position.exitFees || 0))
          / Number(position.initialShares || position.shares);
        position.pnl = Number(position.proceeds || 0) - Number(position.cost || 0)
          - Number(position.entryFees ?? position.fees ?? 0);
        position.payout = Number(position.proceeds || 0);
        position.status = 'EXITED_SECOND_DIP';
        position.exitReason = 'Post-fill same-side ask fell below $0.30 after the $0.40 first rung; sold at available bids.';
        position.mark = null;
        position.shares = Number(position.initialShares || position.shares);
        account.positions = account.positions.filter((open) => open.id !== position.id);
        account.history.unshift(position);
      } else {
        position.mark = this.mark(position, q, now);
      }
    }

    const remainingShares = account.positions
      .filter((position) => position.windowStart === market.start
        && (!triggerSide || position.side === triggerSide))
      .reduce((sum, position) => sum + Number(position.shares || 0), 0);
    state.secondDipExitStatus = remainingShares <= EPSILON ? 'COMPLETE' : soldShares > 0 ? 'PARTIAL' : 'WAITING_FOR_DEPTH';
    state.secondDipExitSoldShares = Number(state.secondDipExitSoldShares || 0) + soldShares;
    state.secondDipExitFees = Number(state.secondDipExitFees || 0) + exitFees;
    state.status = remainingShares <= EPSILON ? 'SECOND_DIP_EXIT_COMPLETE' : 'SECOND_DIP_EXIT_PENDING';
    const detail = remainingShares <= EPSILON
      ? `Sold all open ${triggerSide} shares at available bids; exit fees were $${exitFees.toFixed(2)}. No further entries this window.`
      : `Sold ${soldShares.toFixed(2)} ${triggerSide} shares at available bids; ${remainingShares.toFixed(2)} remain and will be retried on a fresh book. No further entries this window.`;
    this.setDecision(record, state, remainingShares <= EPSILON ? 'EXITED' : 'EXIT_PENDING', detail, {
      side: triggerSide,
      exitStatus: state.secondDipExitStatus,
      soldShares,
      remainingShares,
      exitFees,
    });
    state.status = remainingShares <= EPSILON ? 'SECOND_DIP_EXIT_COMPLETE' : 'SECOND_DIP_EXIT_PENDING';
    if (soldShares > 0) {
      this.log(`${triggerSide} second-dip exit sold ${soldShares.toFixed(2)} shares at available bids; fees $${exitFees.toFixed(4)}.`);
    }
    this.dirty = true;
    return true;
  }

  manageSide(record, market, state, side, now) {
    if (state.windowDone) return;
    if (SIDES.includes(state.lockedSide) && state.lockedSide !== side) {
      this.blockOtherSideEntries(market, state, state.lockedSide);
      return;
    }
    const sideState = state.sides[side];
    const q = record.quotes?.[side];
    if (!this.freshQuote(record, market, side, now)) {
      for (const rung of RUNGS) {
        const rungState = sideState.rungs[rung.key];
        if (rungState.fired) continue;
        const pending = this.pendingEntries.get(this.pendingKey(market.start, side, rung.key));
        if (pending && now - pending.requestedAt > 5000) {
          this.pendingEntries.delete(this.pendingKey(market.start, side, rung.key));
          rungState.status = rungState.armed ? 'ARMED' : 'WAITING_FOR_DIP';
          rungState.reason = 'No fresh post-latency ask book; waiting for another recovery crossing.';
          this.dirty = true;
        }
      }
      return;
    }

    for (const rung of RUNGS) {
      const rungState = sideState.rungs[rung.key];
      if (rungState.fired) continue;
      const key = this.pendingKey(market.start, side, rung.key);
      const pending = this.pendingEntries.get(key);

      if (pending) {
        if (now < pending.dueAt) continue;
        if (q.updatedAt <= pending.bookAt) continue;
        if (q.bestAsk < rung.triggerAtOrAbove) {
          this.pendingEntries.delete(key);
          rungState.lastAsk = q.bestAsk;
          rungState.status = rungState.armed ? 'ARMED' : 'WAITING_FOR_DIP';
          rungState.reason = `The ask fell below $${rung.triggerAtOrAbove.toFixed(2)} during the 500 ms delay; no buy was assumed.`;
          this.dirty = true;
          continue;
        }
        if (state.entries >= STRATEGY.maxEntriesPerWindow) {
          this.pendingEntries.delete(key);
          rungState.status = 'ARMED';
          rungState.reason = `Window cap reached: ${state.entries} filled entries of ${STRATEGY.maxEntriesPerWindow}; this rung remains armed but will not fire again in this window.`;
          this.setDecision(record, state, 'WAIT', rungState.reason, {
            entries: state.entries,
            maxEntriesPerWindow: STRATEGY.maxEntriesPerWindow,
          });
          this.dirty = true;
          continue;
        }
        this.executeEntry(record, market, state, side, rung, rungState, pending, q, now);
        continue;
      }

      const previousAsk = rungState.lastAsk;
      const dipEventAt = Number(q.exchangeAt);
      if (q.bestAsk < rung.dipBelow) {
        if (!rungState.armed) {
          rungState.armed = true;
          rungState.dippedAt = now;
          rungState.dipEventAt = dipEventAt;
        }
        rungState.lowestAsk = rungState.lowestAsk == null
          ? q.bestAsk
          : Math.min(rungState.lowestAsk, q.bestAsk);
        rungState.status = 'ARMED';
        rungState.reason = `Ask dipped below $${rung.dipBelow.toFixed(2)}; waiting for $${rung.triggerAtOrAbove.toFixed(2)} or higher.`;
      }

      const recovered = rungState.armed
        && q.bestAsk >= rung.triggerAtOrAbove
        && (previousAsk == null || previousAsk < rung.triggerAtOrAbove);
      rungState.lastAsk = q.bestAsk;
      if (!recovered) continue;

      if (!this.lockWindowSide(record, market, state, side, rung, now)) {
        this.blockOtherSideEntries(market, state, state.lockedSide);
        continue;
      }

      const pendingCount = this.pendingEntryCount(market.start);
      if (this.windowEntrySlotsUsed(market.start, state) >= STRATEGY.maxEntriesPerWindow) {
        rungState.status = 'ARMED';
        rungState.reason = `Window cap is full: ${state.entries} filled + ${pendingCount} pending of ${STRATEGY.maxEntriesPerWindow} slots; this rung remains armed, but no entry was queued.`;
        this.setDecision(record, state, 'WAIT', rungState.reason, {
          entries: state.entries,
          pendingEntries: pendingCount,
          maxEntriesPerWindow: STRATEGY.maxEntriesPerWindow,
        });
        this.dirty = true;
        continue;
      }

      const entry = {
        windowStart: market.start,
        side,
        rungKey: rung.key,
        requestedAt: now,
        dueAt: now + STRATEGY.submissionLatencyMs,
        bookAt: q.updatedAt,
        triggerAsk: q.bestAsk,
      windowEnd: market.end,
      };
      this.pendingEntries.set(key, entry);
      rungState.triggeredAt = now;
      rungState.triggerAsk = q.bestAsk;
      rungState.status = 'PENDING_LATENCY';
      rungState.reason = `Recovery reached $${rung.triggerAtOrAbove.toFixed(2)}; checking a fresh visible ask book after ${STRATEGY.submissionLatencyMs} ms.`;
      this.setDecision(record, state, 'PENDING',
        `${side} recovered to $${q.bestAsk.toFixed(3)} after dipping below $${rung.dipBelow.toFixed(2)}; pending ${rung.shares} shares at the $${rung.triggerAtOrAbove.toFixed(2)} trigger.`,
        { side, rungKey: rung.key, triggerAsk: q.bestAsk, dueAt: entry.dueAt });
      this.dirty = true;
    }
  }

  executeEntry(record, market, state, side, rung, rungState, pending, q, now) {
    const key = this.pendingKey(market.start, side, rung.key);
    const account = this.accounts['5m'];
    const fees = validFeeSchedule(market);
    if (!fees) {
      this.pendingEntries.delete(key);
      rungState.status = 'BLOCKED';
      rungState.reason = 'Official market fee schedule is unavailable; no fill was assumed.';
      rungState.lastAsk = q.bestAsk;
      this.setDecision(record, state, 'BLOCKED', rungState.reason, { side, rungKey: rung.key });
      this.dirty = true;
      return;
    }

    const bookKey = `${market.start}:${side}:${q.updatedAt}:${q.exchangeAt}`;
    const availableAsks = this.sweepDepthByQuote.get(bookKey)
      || q.asks.map((level) => ({ price: Number(level.price), size: Number(level.size) }));
    const plan = planAllOrNonePurchase({
      asks: availableAsks,
      cash: account.cash,
      maxPrice: STRATEGY.maxEntryPrice,
      requestedShares: rung.shares,
      fees,
    });
    this.pendingEntries.delete(key);
    const bookAgeMs = Number.isFinite(Number(q.exchangeAt))
      ? Math.max(0, now - Number(q.exchangeAt)) : null;
    const sweep = {
      requestedShares: plan.requestedShares,
      visibleShares: plan.visibleShares,
      affordableShares: plan.shares,
      shortfallShares: plan.shortfallShares,
      maxPrice: STRATEGY.maxEntryPrice,
      visibleLevels: plan.visibleLevels,
      worstVisibleAsk: plan.worstVisibleAsk,
      cashAvailable: Number(account.cash),
      plannedCost: plan.cost,
      estimatedFees: plan.entryFees,
      worstFillPrice: plan.worstFillPrice,
      bookAgeMs,
      bookExchangeAt: q.exchangeAt,
      bookUpdatedAt: q.updatedAt,
    };
    rungState.lastSweep = sweep;
    if (!plan.filled) {
      const visibleShares = plan.visibleShares.toFixed(6);
      const affordableShares = plan.shares.toFixed(6);
      const worstVisibleAsk = plan.worstVisibleAsk == null
        ? 'none' : `$${plan.worstVisibleAsk.toFixed(3)}`;
      rungState.status = 'BLOCKED';
      rungState.reason = `All-or-none rejection: requested ${rung.shares} shares; ${visibleShares} visible across ${plan.visibleLevels} asks at or below $${STRATEGY.maxEntryPrice.toFixed(2)}, ${affordableShares} affordable from $${Number(account.cash).toFixed(2)} cash. Worst visible ask ${worstVisibleAsk}; book age ${bookAgeMs ?? 'unknown'} ms. Zero shares filled; waiting for another recovery crossing.`;
      rungState.lastAsk = q.bestAsk;
      this.setDecision(record, state, 'BLOCKED', rungState.reason,
        { side, rungKey: rung.key, sweep });
      this.log(`${side} ${rung.key} sweep blocked: ${visibleShares} visible, ${affordableShares} affordable of ${rung.shares}; $${STRATEGY.maxEntryPrice.toFixed(2)} ceiling.`);
      this.dirty = true;
      return;
    }

    const position = {
      id: `recovery-${market.start}-${side}-${rung.key}`,
      strategyId: STRATEGY.id,
      timeframe: '5m',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[side],
      side,
      windowStart: market.start,
      windowEnd: market.end,
      rungKey: rung.key,
      triggerStage: rung.stage,
      dipBelow: rung.dipBelow,
      triggerAtOrAbove: rung.triggerAtOrAbove,
      triggerAsk: pending.triggerAsk,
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
      entryReason: `${side} ask dipped below $${rung.dipBelow.toFixed(2)} then recovered to $${pending.triggerAsk.toFixed(3)} (${rung.stage === 'ADD_ON' ? 'add-on' : 'first'} trigger ≥ $${rung.triggerAtOrAbove.toFixed(2)}); all ${rung.shares} shares swept across remaining visible asks up to $${STRATEGY.maxEntryPrice.toFixed(2)} after ${STRATEGY.submissionLatencyMs} ms.`,
      fillModel: 'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH_ALL_OR_NONE_MAX_099',
    };
    account.cash -= plan.cost + plan.entryFees;
    const residualAsks = availableAsks.map((level) => ({
      price: Number(level.price),
      size: Number(level.size),
    }));
    for (const fill of plan.fills) {
      let remaining = Number(fill.shares);
      for (const level of residualAsks) {
        if (Math.abs(level.price - Number(fill.price)) > 1e-12 || remaining <= 0) continue;
        const used = Math.min(level.size, remaining);
        level.size -= used;
        remaining -= used;
      }
    }
    this.sweepDepthByQuote.set(bookKey, residualAsks.filter((level) => level.size > EPSILON));
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);

    rungState.fired = true;
    rungState.armed = false;
    rungState.status = 'FILLED';
    rungState.reason = `All ${rung.shares} shares filled at $${plan.entryPrice.toFixed(3)} average across ${plan.fills.length} asks up to $${STRATEGY.maxEntryPrice.toFixed(2)}; fees $${plan.entryFees.toFixed(2)}.`;
    rungState.filledShares = plan.shares;
    rungState.positionIds = [position.id];
    rungState.lastAsk = q.bestAsk;
    state.entries += 1;
    state.entriesBySide[side] += 1;
    state.sides[side].entries += 1;
    state.lastEntryAt = now;
    state.status = 'ACTIVE';
    this.lastDecision = {
      at: now, side, rungKey: rung.key, positionId: position.id,
      shares: plan.shares, entryPrice: plan.entryPrice,
    };
    this.setDecision(record, state, rungState.status,
      `${side} ${rung.key}: filled ${plan.shares.toFixed(2)} shares at $${plan.entryPrice.toFixed(3)} average; fees $${plan.entryFees.toFixed(2)}.`,
      { side, rungKey: rung.key, positionId: position.id, shares: plan.shares, entryPrice: plan.entryPrice, sweep });
    this.log(`${side} ${rung.key} recovery entry: ${plan.shares.toFixed(2)} shares at $${plan.entryPrice.toFixed(4)} plus $${plan.entryFees.toFixed(4)} fees.`);
    this.dirty = true;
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

    if (!tokens.length || typeof this.marketData.connectMarketStream !== 'function') {
      this.websocket = {
        ...this.websocket,
        status: tokens.length ? 'ERROR' : 'WAITING',
        error: tokens.length ? 'Polymarket CLOB WebSocket support is unavailable; using REST books only.' : null,
      };
      return;
    }

    const generation = this.streamGeneration;
    this.websocket = { ...this.websocket, status: 'CONNECTING', error: null };
    try {
      this.marketStream = this.marketData.connectMarketStream(tokens, {
        WebSocketImpl: this.WebSocketImpl,
        heartbeatMs: 10_000,
        reconnectMinMs: 1_000,
        reconnectMaxMs: 15_000,
        onStatus: (update) => {
          if (generation !== this.streamGeneration) return;
          if (update.status === 'CONNECTED') this.bookSnapshotTokens.clear();
          this.websocket = {
            ...this.websocket,
            ...update,
            connectedAt: update.status === 'CONNECTED' ? this.now() : this.websocket.connectedAt,
            lastMessageAt: update.heartbeat ? this.now() : this.websocket.lastMessageAt,
            error: update.error || null,
          };
        },
        onMessage: (message) => {
          if (generation === this.streamGeneration) this.handleMarketMessage(message);
        },
      });
    } catch (error) {
      this.websocket = {
        ...this.websocket,
        status: 'ERROR',
        error: error?.message || 'Could not start the Polymarket market stream.',
      };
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

    const now = this.now();
    const market = this.records['5m']?.market;
    if (!market) return;
    const eventAt = normalizeTimestamp(message.timestamp);
    if (!Number.isFinite(eventAt) || eventAt < market.start
      || eventAt >= market.end || eventAt > now + 1000 || now - eventAt > MAX_EVENT_AGE_MS) return;
    const type = String(message.event_type || message.eventType || '').toLowerCase();

    const applyBook = (tokenId, eventTime) => {
      const side = this.tokenRefs.get(String(tokenId));
      if (!side || String(market.tokens?.[side]) !== String(tokenId)) return;
      const previous = this.records['5m'].quotes?.[side];
      if (Number.isFinite(previous?.exchangeAt) && eventTime < previous.exchangeAt) return;
      const book = this.streamBooks[side];
      try {
        const next = quote({
          asset_id: tokenId,
          timestamp: eventTime,
          bids: book.bids,
          asks: book.asks,
        }, market, side, now);
        this.records['5m'].quotes[side] = next;
        this.records['5m'].status = 'Live Polymarket book updates';
        for (const position of this.accounts['5m'].positions) {
          if (position.marketId === market.id && position.side === side) {
            position.mark = this.mark(position, next, now);
          }
        }
        this.websocket.lastMessageAt = now;
        this.consider('5m', now);
        this.dirty = true;
      } catch (error) {
        this.records['5m'].status = error.message;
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
    } else if (type === 'price_change' || type === 'price_changes') {
      const changes = Array.isArray(message.price_changes) ? message.price_changes : [message];
      for (const change of changes) {
        const tokenId = String(change?.asset_id || change?.assetId || message.asset_id || message.assetId || '');
        const side = this.tokenRefs.get(tokenId);
        if (!side || !this.bookSnapshotTokens.has(tokenId)) continue;
        const book = this.streamBooks[side];
        const sideName = String(change?.side || '').toUpperCase();
        const levels = sideName === 'BUY' ? book.bids : sideName === 'SELL' ? book.asks : null;
        const price = Number(change?.price);
        const size = Number(change?.size);
        if (!levels || !(price > 0 && price < 1) || !Number.isFinite(size) || size < 0) continue;
        const existing = levels.find((level) => Math.abs(level.price - price) < EPSILON);
        if (size <= EPSILON) {
          if (existing) levels.splice(levels.indexOf(existing), 1);
        } else if (existing) {
          existing.size = size;
        } else {
          levels.push({ price, size });
        }
        levels.sort((a, b) => sideName === 'BUY' ? b.price - a.price : a.price - b.price);
        applyBook(tokenId, eventAt);
      }
    }
  }

  async settle(now) {
    const history = this.accounts['5m'].history;
    const before = new Set(history.map((position) => position.id));
    await super.settle(now);
    const compatibleStrategyIds = new Set([STRATEGY.id, PREVIOUS_STRATEGY_ID]);
    const newlyResolved = history.filter((position) => !before.has(position.id)
      && compatibleStrategyIds.has(position.strategyId));
    for (const position of newlyResolved) {
      const state = this.windowTrades[String(position.windowStart)];
      if (state) {
        state.lastResolvedAt = position.closedAt;
        if (!this.accounts['5m'].positions.some((open) => open.windowStart === position.windowStart)) {
          state.status = 'RESOLVED';
        }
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
    this.capitalAdjustment = null;
    this.historyResetRequestId = requestId;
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
      reason: 'User requested a fresh $5,000 paper ledger and history reset after the strategy and dashboard update; the prior ledger was archived.',
    };
    this.log('Archived the prior paper history and started a fresh $5,000 two-step price-recovery ledger.');
    this.dirty = true;
  }

  ensureStartingCapital(target = STARTING_CAPITAL) {
    const account = this.accounts['5m'];
    if (!account || this.capitalAdjustment?.id === CAPITAL_ADJUSTMENT_ID) return false;
    const current = Number(account.initialCapital);
    if (!Number.isFinite(current) || current >= target) return false;
    const amountAdded = target - current;
    account.initialCapital = target;
    account.cash = Number(account.cash) + amountAdded;
    this.capitalAdjustment = {
      id: CAPITAL_ADJUSTMENT_ID,
      at: this.now(),
      previousInitialCapital: current,
      newInitialCapital: target,
      amountAdded,
      preservedClosedTrades: account.history.length,
      preservedOpenPositions: account.positions.length,
    };
    if (this.ledgerReset?.requestId === RESET_REQUEST_ID) {
      this.ledgerReset.initialCapital = target;
      this.ledgerReset.capitalAdjustmentId = CAPITAL_ADJUSTMENT_ID;
    }
    this.log(`Demo capital increased from $${current.toFixed(2)} to $${target.toFixed(2)}; existing history and positions were preserved.`);
    this.dirty = true;
    return true;
  }

  restoreLedger(saved) {
    const compatibleStrategyIds = new Set([STRATEGY.id, PREVIOUS_STRATEGY_ID]);
    if (!compatibleStrategyIds.has(saved?.strategyId) || !saved.accounts?.['5m']) {
      throw new Error('Wrong paper ledger for the independent price-recovery strategy');
    }
    const account = saved.accounts['5m'];
    if (!Number.isFinite(account.cash) || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || account.positions.some((position) => !compatibleStrategyIds.has(position.strategyId))
      || account.history.some((position) => !compatibleStrategyIds.has(position.strategyId))) {
      throw new Error('Invalid or mixed price-recovery paper ledger');
    }
    this.accounts = saved.accounts;
    this.events = saved.events || [];
    this.windowTrades = saved.windowTrades || {};
    this.ledgerReset = saved.ledgerReset || null;
    this.capitalAdjustment = saved.capitalAdjustment || null;
    this.historyResetRequestId = saved.historyResetRequestId || null;
    this.pendingEntries.clear();
    for (const state of Object.values(this.windowTrades)) {
      for (const side of SIDES) {
        for (const rungState of Object.values(state.sides?.[side]?.rungs || {})) {
          if (rungState.status === 'PENDING_LATENCY') {
            rungState.status = rungState.armed ? 'ARMED' : 'WAITING_FOR_DIP';
            rungState.lastAsk = null;
            rungState.reason = 'Restored after restart; waiting for a fresh ask before rechecking the recovery.';
          }
        }
      }
    }
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = structuredClone({
      strategyId: STRATEGY.id,
      accounts: this.accounts,
      events: this.events,
      windowTrades: this.windowTrades,
      ledgerReset: this.ledgerReset,
      capitalAdjustment: this.capitalAdjustment,
      historyResetRequestId: this.historyResetRequestId,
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

  buildWindowSummaries(account, strategyId = null) {
    const groups = new Map();
    const isIncluded = (position) => !strategyId || position.strategyId === strategyId;
    const getGroup = (position) => {
      const windowStart = Number(position.windowStart);
      if (!Number.isFinite(windowStart)) return null;
      if (!groups.has(windowStart)) {
        groups.set(windowStart, {
          windowStart,
          windowEnd: Number(position.windowEnd) || windowStart + WINDOW_MS,
          entryCount: 0,
          resolvedEntries: 0,
          openEntries: 0,
          realizedPnl: 0,
          floatingPnl: 0,
          missingRealizedPnl: 0,
          unpricedOpenEntries: 0,
        });
      }
      const group = groups.get(windowStart);
      group.windowEnd = Math.max(group.windowEnd, Number(position.windowEnd) || windowStart + WINDOW_MS);
      return group;
    };

    for (const position of this.accounts['5m'].history) {
      if (!isIncluded(position)) continue;
      const group = getGroup(position);
      if (!group) continue;
      group.entryCount += 1;
      group.resolvedEntries += 1;
      if (position.pnl != null && Number.isFinite(Number(position.pnl))) {
        group.realizedPnl += Number(position.pnl);
      } else {
        group.missingRealizedPnl += 1;
      }
    }

    for (const position of account.positions) {
      if (!isIncluded(position)) continue;
      const group = getGroup(position);
      if (!group) continue;
      group.entryCount += 1;
      group.openEntries += 1;
      if (position.unrealizedPnl != null && Number.isFinite(Number(position.unrealizedPnl))) {
        group.floatingPnl += Number(position.unrealizedPnl);
      } else {
        group.unpricedOpenEntries += 1;
      }
    }

    return [...groups.values()]
      .sort((a, b) => b.windowStart - a.windowStart)
      .map((group) => {
        const realizedComplete = group.missingRealizedPnl === 0;
        const floatingComplete = group.unpricedOpenEntries === 0;
        const complete = realizedComplete && floatingComplete;
        return {
          windowStart: group.windowStart,
          windowEnd: group.windowEnd,
          entryCount: group.entryCount,
          resolvedEntries: group.resolvedEntries,
          openEntries: group.openEntries,
          realizedPnl: realizedComplete ? group.realizedPnl : null,
          floatingPnl: group.openEntries === 0 || floatingComplete ? group.floatingPnl : null,
          combinedPnl: complete ? group.realizedPnl + group.floatingPnl : null,
          status: group.missingRealizedPnl > 0
            ? 'INCOMPLETE'
            : group.openEntries === 0
              ? 'RESOLVED'
              : floatingComplete ? 'OPEN' : 'PENDING_RESOLUTION',
        };
      });
  }

  exportPaperHistory({ offset = 0, limit = 500 } = {}) {
    const account = this.accounts['5m'];
    const history = account.history.slice(offset, offset + limit).map((position) => structuredClone(position));
    const totalClosed = account.history.length;
    const nextOffset = offset + history.length < totalClosed ? offset + history.length : null;
    const reset = this.ledgerReset;
    return {
      schemaVersion: 1,
      exportedAt: this.now(),
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      ledgerReset: reset ? {
        requestId: reset.requestId,
        at: reset.at,
        fromStrategyId: reset.fromStrategyId,
        toStrategyId: reset.toStrategyId,
        initialCapital: reset.initialCapital,
        archivedClosed: reset.archivedClosed,
        archivedOpen: reset.archivedOpen,
      } : null,
      initialCapital: account.initialCapital,
      totalClosed,
      totalOpen: account.positions.length,
      offset,
      limit,
      returnedClosed: history.length,
      hasMore: nextOffset != null,
      nextOffset,
      history,
      openPositions: offset === 0 ? account.positions.map((position) => structuredClone(position)) : [],
    };
  }

  snapshot() {
    const now = this.now();
    const account = this.account('5m', now);
    account.windowSummaries = this.buildWindowSummaries(account);
    account.strategyWindowSummaries = this.buildWindowSummaries(account, STRATEGY.id);
    const record = this.records['5m'];
    const market = record?.market;
    const state = market ? this.windowTrades[String(market.start)] || null : null;
    const currentWindow = market ? {
      start: market.start,
      end: market.end,
      title: market.title,
      secondsElapsed: Math.max(0, Math.floor((now - market.start) / 1000)),
      secondsRemaining: Math.max(0, Math.ceil((market.end - now) / 1000)),
      entryCutoffAt: market.start + ENTRY_CUTOFF_MS,
      secondsUntilEntryCutoff: Math.max(0, Math.ceil((market.start + ENTRY_CUTOFF_MS - now) / 1000)),
      entryCutoffReached: now >= market.start + ENTRY_CUTOFF_MS || !!state?.cutoffReached,
      entriesOpen: !state?.windowDone && now >= market.start && now < market.start + ENTRY_CUTOFF_MS && now < market.end,
      windowDone: !!state?.windowDone,
      secondDipExitStatus: state?.secondDipExitStatus || null,
      quotes: Object.fromEntries(SIDES.map((side) => {
        const q = record.quotes?.[side];
        return [side, q ? {
          bestBid: q.bestBid,
          bestAsk: q.bestAsk,
          updatedAt: q.updatedAt,
          exchangeAt: q.exchangeAt,
          tokenId: q.tokenId,
        } : null];
      })),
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
      markets: this.records,
      currentWindow,
      pendingEntries: [...this.pendingEntries.values()],
      windowTrades: this.windowTrades,
      websocket: this.websocket,
      ledgerReset: this.ledgerReset,
      capitalAdjustment: this.capitalAdjustment,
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

IndependentPriceRecoveryBot.STRATEGY = STRATEGY;
IndependentPriceRecoveryBot.RUNGS = RUNGS;
IndependentPriceRecoveryBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
IndependentPriceRecoveryBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
IndependentPriceRecoveryBot.STARTING_CAPITAL = STARTING_CAPITAL;
IndependentPriceRecoveryBot.CAPITAL_ADJUSTMENT_ID = CAPITAL_ADJUSTMENT_ID;
IndependentPriceRecoveryBot.normalizeTimestamp = normalizeTimestamp;
IndependentPriceRecoveryBot.validFeeSchedule = validFeeSchedule;
IndependentPriceRecoveryBot.planAllOrNonePurchase = planAllOrNonePurchase;
module.exports = IndependentPriceRecoveryBot;
