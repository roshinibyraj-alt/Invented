'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'invented-btc5m-clob-dip-10s-reset-20261218-v1';
const PREVIOUS_STRATEGY_IDS = Object.freeze([
  'invented-btc5m-autonomous-learning-v1',
  'invented-btc5m-opposite-market-rung-ladder-v2',
]);
const SIDES = Object.freeze(['UP', 'DOWN']);
const EPS = 1e-7;
const MAX_SCHEDULES = 600;
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-clob-dip-10s-v1',
  name: 'BTC 5m · CLOB opening dip entries',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  signalWindowSeconds: 20,
  openingSelectionRule: 'Select only the side with the lowest observed best ask during the first 20 seconds; exact ties or missing data on either side produce no signal.',
  entryIntervalSeconds: 10,
  sharesPerEntry: 10,
  sizeStepIntervalSeconds: 60,
  sizeStepAskThreshold: 0.60,
  minimumEntryAsk: 0.35,
  maximumEntryAskExclusive: 0.90,
  entryRule: 'During the first 20 seconds, track both CLOB best asks and select only the side with the lower observed minimum. From second 20 onward, attempt a buy every 10 seconds when its current best ask is at least $0.35 and below $0.90. Every 60 seconds after trading begins, if the selected side ask is above $0.60, double the size of that checkpoint buy and subsequent buys.',
  execution: 'Paper taker buys sweep fresh visible CLOB asks, apply the market fee schedule, and require the full scheduled share amount to be available below $0.90. No BTC price feed, wallet, or live orders are used.',
  exitRule: 'Hold each paper position through official market resolution. No early take-profit or stop-loss.',
  warning: 'CLOB prices alone determine signals and entries. The side with the lower observed ask during the opening 20 seconds is selected for the window; exact ties or incomplete opening data produce no signal. Each later 10-second slot is checked independently. Prices below $0.35 or at/above $0.90 skip that slot. At 60-second checkpoints from the start of trading, an ask strictly above $0.60 doubles the scheduled size for that checkpoint and later slots.',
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

function feeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

function unitFee(price, fees) {
  return fees.rate * Math.pow(price * (1 - price), fees.exponent);
}

function buildBuyPlan(book, market, cash, targetShares = STRATEGY.sharesPerEntry) {
  const fees = feeSchedule(market);
  if (!book || !fees || !Number.isFinite(cash) || cash <= 0) return null;

  let shares = 0;
  let cost = 0;
  let totalFees = 0;
  const fills = [];
  for (const level of book.asks || []) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!Number.isFinite(price) || price < STRATEGY.minimumEntryAsk
      || price >= STRATEGY.maximumEntryAskExclusive || !Number.isFinite(depth) || depth <= 0) {
      continue;
    }
    const perShareFee = unitFee(price, fees);
    const quantity = Math.min(targetShares - shares, depth);
    if (quantity <= EPS) continue;
    const fee = Number((quantity * perShareFee).toFixed(5));
    fills.push({ price, shares: quantity, fee });
    shares += quantity;
    cost += quantity * price;
    totalFees += fee;
    if (shares >= targetShares - EPS) break;
  }

  if (shares < targetShares - EPS || cost + totalFees > cash + EPS) return null;
  return {
    shares: targetShares,
    cost: Number(cost.toFixed(6)),
    fees: Number(totalFees.toFixed(5)),
    totalCost: Number((cost + totalFees).toFixed(5)),
    fills,
    entryPrice: cost / targetShares,
    feeRate: fees.rate,
    feeExponent: fees.exponent,
  };
}

class ClobDipStrategyBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.strategyActivatedAt = this.now();
    this.accounts = { '5m': emptyAccount() };
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    this.records['5m'].decision = null;
    this.records['5m'].entryDepths = {};
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        openingLows: { UP: null, DOWN: null },
        signals: { UP: null, DOWN: null },
        selectedSide: null,
        signalFinalized: false,
        sizeMultiplier: 1,
        nextSizeCheckpointSecond: STRATEGY.signalWindowSeconds + STRATEGY.sizeStepIntervalSeconds,
        lastSizeCheckpointSecond: null,
        lastSizeCheckpointAsk: null,
        lastSizeCheckpointQualified: null,
        attempts: {},
      };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_SCHEDULES)) delete this.windowSchedules[old];
    }
    return this.windowSchedules[key];
  }

  freshQuote(record, market, side, now) {
    const current = record.quotes[side];
    return current && current.tokenId === market.tokens[side]
      && current.bestAsk != null && Number.isFinite(Number(current.bestAsk))
      && current.updatedAt <= now && now - current.updatedAt <= 3000
      && current.exchangeAt <= now && now - current.exchangeAt <= 3000;
  }

  entryBook(record, market, side) {
    const current = record.quotes[side];
    record.entryDepths = record.entryDepths || {};
    let depth = record.entryDepths[side];
    if (!depth || depth.start !== market.start) {
      depth = record.entryDepths[side] = { start: Number(market.start), at: 0, levels: {} };
    }
    if (current.exchangeAt > depth.at) {
      const nextLevels = {};
      for (const level of current.asks) {
        const key = String(level.price);
        const old = depth.levels[key];
        nextLevels[key] = {
          seen: level.size,
          available: old
            ? Math.min(level.size, old.available + Math.max(0, level.size - old.seen))
            : level.size,
        };
      }
      depth.at = current.exchangeAt;
      depth.levels = nextLevels;
    }
    return {
      ...current,
      asks: current.asks.map((level) => ({
        ...level,
        size: depth.levels[String(level.price)]?.available || 0,
      })),
    };
  }

  recordDecision(record, action, reason, details = {}) {
    record.status = reason;
    record.pending = null;
    record.decision = { at: this.now(), action, reason, ...details };
  }

  rememberOpeningLows(schedule, record, market, now) {
    const elapsedSeconds = (now - Number(market.start)) / 1000;
    if (elapsedSeconds < 0 || elapsedSeconds >= STRATEGY.signalWindowSeconds) return [];
    const found = [];
    for (const side of SIDES) {
      const current = record.quotes[side];
      if (!this.freshQuote(record, market, side, now)) continue;
      const ask = Number(current.bestAsk);
      const low = schedule.openingLows[side];
      if (!low || ask < low.minimumAsk) {
        schedule.openingLows[side] = { minimumAsk: ask, at: now };
        found.push(side);
        this.dirty = true;
        this.log(`${side} CLOB best ask made a new opening low of $${ask.toFixed(3)}.`);
      }
    }
    return found;
  }

  finalizeOpeningSelection(schedule) {
    if (schedule.signalFinalized) return schedule.selectedSide;
    schedule.signalFinalized = true;
    const upLow = schedule.openingLows.UP;
    const downLow = schedule.openingLows.DOWN;
    schedule.signals = { UP: null, DOWN: null };
    if (!upLow || !downLow) {
      schedule.selectedSide = null;
      this.dirty = true;
      return null;
    }
    if (Math.abs(upLow.minimumAsk - downLow.minimumAsk) <= EPS) {
      schedule.selectedSide = null;
      this.dirty = true;
      return null;
    }
    const selectedSide = upLow.minimumAsk < downLow.minimumAsk ? 'UP' : 'DOWN';
    const low = schedule.openingLows[selectedSide];
    schedule.selectedSide = selectedSide;
    schedule.signals[selectedSide] = {
      side: selectedSide,
      firstDipAt: low.at,
      firstDipAsk: low.minimumAsk,
      minimumAsk: low.minimumAsk,
    };
    this.dirty = true;
    this.log(`${selectedSide} selected after the opening 20 seconds with the lowest observed ask of $${low.minimumAsk.toFixed(3)}.`);
    return selectedSide;
  }

  attemptEntry(record, market, schedule, side, slotIndex, now) {
    const slotSecond = STRATEGY.signalWindowSeconds + slotIndex * STRATEGY.entryIntervalSeconds;
    const slotKey = `t${slotSecond}`;
    schedule.attempts[slotKey] = schedule.attempts[slotKey] || {};
    if (schedule.attempts[slotKey][side]) return;

    if (!this.freshQuote(record, market, side, now)) {
      this.recordDecision(record, 'WAIT', `Waiting for a fresh ${side} CLOB ask for the ${slotSecond}s check.`, {
        side, slotIndex, slotSecond,
      });
      return;
    }

    const quoteNow = record.quotes[side];
    const ask = Number(quoteNow.bestAsk);
    if (ask < STRATEGY.minimumEntryAsk || ask >= STRATEGY.maximumEntryAskExclusive) {
      const reason = ask < STRATEGY.minimumEntryAsk
        ? `${side} best ask is below $0.35; skipped the ${slotSecond}s check.`
        : `${side} best ask is at or above $0.90; skipped the ${slotSecond}s check.`;
      schedule.attempts[slotKey][side] = { status: 'SKIPPED', at: now, ask, reason };
      this.dirty = true;
      this.recordDecision(record, 'SKIPPED', reason, { side, ask, slotIndex, slotSecond });
      return;
    }

    const account = this.accounts['5m'];
    const availableBook = this.entryBook(record, market, side);
    const targetShares = STRATEGY.sharesPerEntry * schedule.sizeMultiplier;
    const plan = buildBuyPlan(availableBook, market, account.cash, targetShares);
    if (!plan) {
      const fees = feeSchedule(market);
      const reason = !fees
        ? 'The current Polymarket fee schedule is unavailable; skipped this check.'
        : `Could not fill all ${targetShares} ${side} shares from visible asks below $0.90 within available paper cash; skipped this check.`;
      schedule.attempts[slotKey][side] = { status: 'SKIPPED', at: now, ask, reason };
      this.dirty = true;
      this.recordDecision(record, 'SKIPPED', reason, { side, ask, slotIndex, slotSecond });
      return;
    }

    const signal = schedule.signals[side];
    const position = {
      id: `clob-dip-${market.start}-${slotIndex}-${side}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      timeframe: '5m',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[side],
      side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      status: 'OPEN',
      shares: plan.shares,
      initialShares: plan.shares,
      cost: plan.cost,
      initialCost: plan.cost,
      grossCost: plan.cost,
      totalCost: plan.totalCost,
      entryPrice: plan.entryPrice,
      feeRate: plan.feeRate,
      feeExponent: plan.feeExponent,
      entryFees: plan.fees,
      exitFees: 0,
      fees: plan.fees,
      proceeds: 0,
      payout: 0,
      sales: [],
      fills: plan.fills,
      openedAt: now,
      mark: null,
      signalAt: signal.firstDipAt,
      signalPrice: signal.firstDipAsk,
      signalMinimumPrice: signal.minimumAsk,
      slotIndex,
      slotSecond,
    };
    account.cash -= plan.totalCost;
    account.positions.unshift(position);
    position.mark = this.mark(position, quoteNow, now);
    for (const fill of plan.fills) {
      const level = record.entryDepths?.[side]?.levels?.[String(fill.price)];
      if (level) level.available = Math.max(0, Number(level.available) - fill.shares);
    }

    const reason = `Bought ${plan.shares} ${side} shares at a $${plan.entryPrice.toFixed(3)} average ask in the ${slotSecond}s slot; signal first dipped to $${signal.firstDipAsk.toFixed(3)}.`;
    schedule.attempts[slotKey][side] = {
      status: 'TRADED',
      at: now,
      ask,
      shares: plan.shares,
      averageEntryPrice: plan.entryPrice,
      fees: plan.fees,
      positionId: position.id,
      reason,
    };
    this.dirty = true;
    this.recordDecision(record, 'TRADED', reason, {
      side, ask, shares: plan.shares, averageEntryPrice: plan.entryPrice,
      fees: plan.fees, slotIndex, slotSecond, positionId: position.id,
    });
    this.log(`${side}: bought ${plan.shares} paper shares at $${plan.entryPrice.toFixed(4)} plus $${plan.fees.toFixed(4)} fees (${slotSecond}s slot).`);
  }

  updateShareScale(record, market, schedule, side, slotSecond, now) {
    const checkpoint = Number(schedule.nextSizeCheckpointSecond);
    if (!Number.isFinite(checkpoint) || slotSecond < checkpoint) return;

    if (slotSecond > checkpoint) {
      const missedIntervals = Math.floor((slotSecond - checkpoint) / STRATEGY.sizeStepIntervalSeconds) + 1;
      schedule.nextSizeCheckpointSecond = checkpoint + missedIntervals * STRATEGY.sizeStepIntervalSeconds;
      this.dirty = true;
      return;
    }

    if (!this.freshQuote(record, market, side, now)) return;

    const ask = Number(record.quotes[side].bestAsk);
    schedule.lastSizeCheckpointSecond = slotSecond;
    schedule.lastSizeCheckpointAsk = ask;
    schedule.lastSizeCheckpointQualified = ask > STRATEGY.sizeStepAskThreshold;
    if (schedule.lastSizeCheckpointQualified) {
      schedule.sizeMultiplier *= 2;
      this.log(`${side} ask was $${ask.toFixed(3)} at the ${slotSecond}s size checkpoint; buy size doubled to ${STRATEGY.sharesPerEntry * schedule.sizeMultiplier} shares.`);
    }
    schedule.nextSizeCheckpointSecond = slotSecond + STRATEGY.sizeStepIntervalSeconds;
    this.dirty = true;
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)
      || now >= Number(market.end) || market.raw?.closed || market.raw?.acceptingOrders === false) {
      if (record) this.recordDecision(record, 'WAIT', 'Waiting for the current open BTC five-minute market.');
      return;
    }
    if (Number(market.start) < this.strategyActivatedAt) {
      this.recordDecision(record, 'WAIT', 'This window started before the strategy update; side selection begins with the next full window.');
      return;
    }

    const schedule = this.scheduleFor(market);
    const elapsed = (now - Number(market.start)) / 1000;
    const newLows = this.rememberOpeningLows(schedule, record, market, now);
    if (elapsed < STRATEGY.signalWindowSeconds) {
      const lows = SIDES
        .filter((side) => schedule.openingLows[side])
        .map((side) => `${side} low $${schedule.openingLows[side].minimumAsk.toFixed(3)}`);
      this.recordDecision(record, 'MONITORING',
        `Comparing both sides through the opening 20 seconds${lows.length ? `; ${lows.join(', ')} so far` : ''}.`,
        {
          signalSides: [], newLows, openingLows: schedule.openingLows,
          secondsUntilEntryChecks: STRATEGY.signalWindowSeconds - elapsed,
        });
      return;
    }

    const selectedSide = this.finalizeOpeningSelection(schedule);
    const slotIndex = Math.floor((elapsed - STRATEGY.signalWindowSeconds) / STRATEGY.entryIntervalSeconds);
    if (!Number.isInteger(slotIndex) || slotIndex < 0) {
      this.recordDecision(record, 'WAIT', 'Waiting for the first 10-second entry check.', { signalSides: [] });
      return;
    }
    const slotSecond = STRATEGY.signalWindowSeconds + slotIndex * STRATEGY.entryIntervalSeconds;
    const signalSides = selectedSide ? [selectedSide] : [];
    if (!selectedSide) {
      const upLow = schedule.openingLows.UP?.minimumAsk;
      const downLow = schedule.openingLows.DOWN?.minimumAsk;
      const reason = !upLow || !downLow
        ? 'No side selected because both UP and DOWN need valid CLOB asks during the opening 20 seconds.'
        : `No side selected because UP and DOWN reached the same opening low of $${upLow.toFixed(3)}.`;
      this.recordDecision(record, 'NO_SIGNAL', reason, {
        signalSides, openingLows: schedule.openingLows, slotIndex, slotSecond,
      });
      return;
    }
    this.updateShareScale(record, market, schedule, selectedSide, slotSecond, now);
    for (const side of signalSides) {
      this.attemptEntry(record, market, schedule, side, slotIndex, now);
    }
    record.lastSlotIndex = slotIndex;
    const outcomes = schedule.attempts[`t${slotSecond}`] || {};
    const tradedSides = signalSides.filter((side) => outcomes[side]?.status === 'TRADED');
    const pendingSides = signalSides.filter((side) => !outcomes[side]);
    const skippedSides = signalSides.filter((side) => outcomes[side]?.status === 'SKIPPED');
    const detail = [
      ...tradedSides.map((side) => outcomes[side].reason),
      ...skippedSides.map((side) => outcomes[side].reason),
    ].join(' ');
    if (tradedSides.length) {
      this.recordDecision(record, 'TRADED', detail, {
        signalSides, tradedSides, skippedSides, slotIndex, slotSecond,
      });
    } else if (pendingSides.length) {
      this.recordDecision(record, 'WAIT', `Waiting for fresh CLOB books for ${pendingSides.join(' and ')} in the ${slotSecond}s slot.`, {
        signalSides, pendingSides, slotIndex, slotSecond,
      });
    } else {
      this.recordDecision(record, 'SKIPPED', detail, {
        signalSides, skippedSides, slotIndex, slotSecond,
      });
    }
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.records['5m'].entryDepths = {};
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: savedLedger?.accounts?.['5m']?.history?.length || 0,
      archivedOpen: savedLedger?.accounts?.['5m']?.positions?.length || 0,
      reason: 'User requested the CLOB-only dip-entry strategy and a complete paper-ledger reset.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived the previous paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)} for the CLOB-only dip-entry strategy.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid CLOB dip-strategy paper ledger.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (!trade || trade.strategyId !== STRATEGY.id || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees)) || !Number.isFinite(Number(trade.proceeds || 0))) {
        throw new Error('Invalid trade record in the CLOB dip-strategy ledger.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId;
    this.windowSchedules = {};
    for (const [key, schedule] of Object.entries(saved.windowSchedules || {})) {
      if (!schedule || !Number.isFinite(Number(schedule.windowStart))) continue;
      const hasOpeningLows = Boolean(schedule.openingLows);
      this.windowSchedules[key] = {
        windowStart: Number(schedule.windowStart),
        openingLows: {
          UP: schedule.openingLows?.UP || null,
          DOWN: schedule.openingLows?.DOWN || null,
        },
        signals: hasOpeningLows
          ? { UP: schedule.signals?.UP || null, DOWN: schedule.signals?.DOWN || null }
          : { UP: null, DOWN: null },
        selectedSide: hasOpeningLows && SIDES.includes(schedule.selectedSide) ? schedule.selectedSide : null,
        signalFinalized: hasOpeningLows && Boolean(schedule.signalFinalized),
        sizeMultiplier: Number.isInteger(schedule.sizeMultiplier) && schedule.sizeMultiplier > 0
          ? schedule.sizeMultiplier : 1,
        nextSizeCheckpointSecond: Number.isFinite(Number(schedule.nextSizeCheckpointSecond))
          ? Number(schedule.nextSizeCheckpointSecond)
          : STRATEGY.signalWindowSeconds + STRATEGY.sizeStepIntervalSeconds,
        lastSizeCheckpointSecond: schedule.lastSizeCheckpointSecond != null
          && Number.isFinite(Number(schedule.lastSizeCheckpointSecond))
          ? Number(schedule.lastSizeCheckpointSecond) : null,
        lastSizeCheckpointAsk: schedule.lastSizeCheckpointAsk != null
          && Number.isFinite(Number(schedule.lastSizeCheckpointAsk))
          ? Number(schedule.lastSizeCheckpointAsk) : null,
        lastSizeCheckpointQualified: typeof schedule.lastSizeCheckpointQualified === 'boolean'
          ? schedule.lastSizeCheckpointQualified : null,
        attempts: schedule.attempts && typeof schedule.attempts === 'object' ? schedule.attempts : {},
      };
    }
    this.records['5m'].entryDepths = saved.entryDepths || {};
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts,
      events: this.events,
      tradeSequence: this.tradeSequence,
      windowSchedules: this.windowSchedules,
      entryDepths: this.records['5m'].entryDepths || {},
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

  snapshot() {
    const base = super.snapshot();
    const now = this.now();
    const record = this.records['5m'];
    const market = record.market;
    const schedule = market ? this.windowSchedules[String(market.start)] || null : null;
    const account = this.accounts['5m'];
    const currentWindow = market ? {
      title: market.title,
      marketId: market.id,
      slug: market.slug,
      start: Number(market.start),
      end: Number(market.end),
      secondsElapsed: Math.max(0, Math.floor((now - Number(market.start)) / 1000)),
      secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
      strategyActiveForWindow: Number(market.start) >= this.strategyActivatedAt,
      phase: record.status,
      status: record.status,
      decision: record.decision || null,
      signalWindowSeconds: STRATEGY.signalWindowSeconds,
      signalSides: SIDES.filter((side) => schedule?.signals?.[side]),
      signals: schedule?.signals || { UP: null, DOWN: null },
       selectedSide: schedule?.selectedSide || null,
       signalFinalized: Boolean(schedule?.signalFinalized),
       openingLows: schedule?.openingLows || { UP: null, DOWN: null },
      nextEntryShares: STRATEGY.sharesPerEntry * (schedule?.sizeMultiplier || 1),
      sizeMultiplier: schedule?.sizeMultiplier || 1,
      nextSizeCheckpointSecond: schedule?.nextSizeCheckpointSecond ?? null,
      lastSizeCheckpointSecond: schedule?.lastSizeCheckpointSecond ?? null,
      lastSizeCheckpointAsk: schedule?.lastSizeCheckpointAsk ?? null,
      lastSizeCheckpointQualified: schedule?.lastSizeCheckpointQualified ?? null,
      currentSlotIndex: record.lastSlotIndex ?? null,
      slotAttempts: schedule?.attempts || {},
      quotes: Object.fromEntries(SIDES.map((side) => {
        const current = record.quotes[side];
        const fresh = this.freshQuote(record, market, side, now);
        return [side, fresh ? {
          bestBid: current.bestBid,
          bestAsk: current.bestAsk,
          updatedAt: current.updatedAt,
          exchangeAt: current.exchangeAt,
        } : null];
      })),
      buysBySide: Object.fromEntries(SIDES.map((side) => [side,
        [...account.positions, ...account.history].filter((trade) =>
          Number(trade.windowStart) === Number(market.start) && trade.side === side).length])),
      entries: [...account.positions, ...account.history]
        .filter((trade) => Number(trade.windowStart) === Number(market.start))
        .map((trade) => ({
          positionId: trade.id,
          side: trade.side,
          shares: trade.initialShares,
          ask: trade.entryPrice,
          openedAt: trade.openedAt,
          status: trade.status,
          slotSecond: trade.slotSecond,
        })),
    } : null;
    return {
      ...base,
      mode: 'PAPER',
      strategy: STRATEGY,
      model: {
        status: market ? 'READY' : 'WAITING',
        type: 'CLOB price-only dip strategy',
        reason: record.decision?.reason || 'Waiting for the current Polymarket CLOB market.',
      },
      feed: {
        source: 'Polymarket CLOB UP/DOWN best asks',
        btcPriceFeed: 'DISABLED',
      },
      currentWindow,
      schedule: schedule ? { ...schedule } : null,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      risk: { availableCash: account.cash },
    };
  }
}

ClobDipStrategyBot.STRATEGY = STRATEGY;
ClobDipStrategyBot.STARTING_CAPITAL = STARTING_CAPITAL;
ClobDipStrategyBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
ClobDipStrategyBot.PREVIOUS_STRATEGY_IDS = PREVIOUS_STRATEGY_IDS;
ClobDipStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_IDS[0];
ClobDipStrategyBot.buildBuyPlan = buildBuyPlan;
ClobDipStrategyBot.quote = quote;

module.exports = ClobDipStrategyBot;
