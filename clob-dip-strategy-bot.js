'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const { ClobBtcDirectionalIndicator } = require('./clob-btc-directional-indicator');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'invented-btc5m-clob-dip-10s-reset-20261218-v1';
const PREVIOUS_STRATEGY_IDS = Object.freeze([
  'invented-btc5m-clob-dip-10s-v1',
  'invented-btc5m-autonomous-learning-v1',
  'invented-btc5m-opposite-market-rung-ladder-v2',
]);
const MIGRATABLE_STRATEGY_IDS = Object.freeze(['invented-btc5m-clob-dip-10s-v1']);
const SIDES = Object.freeze(['UP', 'DOWN']);
const EPS = 1e-7;
const MAX_SCHEDULES = 600;
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-btc-indicator-paper-v1',
  version: 1,
  name: 'BTC 5m · weighted BTC direction indicator',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  entryDelaySeconds: 15,
  firstEntrySecond: 20,
  entryIntervalSeconds: 10,
  sharesPerEntry: 10,
  maxEntriesPerWindow: 1,
  minimumRemainingSeconds: 90,
  confidenceThreshold: 70,
  minimumModelProbability: 0.40,
  maximumModelProbability: 0.55,
  modelUncertaintyHaircut: 0.05,
  minimumNetEdge: 0.03,
  openingRangeAtrMultiple: 0.75,
  entryRule: 'After a 15-second stabilization period, check the approximate weighted BTC indicator every 10 seconds from window second 20 through the point where 90 seconds remain. Require a 70/100 directional score, modeled side probability from 40% to 55%, and at least 3¢ conservative edge after fees and a 5-point uncertainty haircut. Buy at most once per window for 10 shares.',
  execution: 'Use Binance BTCUSDT public aggregate trades and one-minute klines as explicitly labeled spot proxies for indicator inputs. Use only fresh Polymarket CLOB asks for paper execution, visible depth, and actual market fees. Do not send live orders.',
  exitRule: 'Hold each paper position through official market resolution. No early take-profit or stop-loss.',
  warning: 'This is a documented-rule approximation, not an exact Pine Script port. The weighted technical score is not a measured win probability, and Binance BTCUSDT spot is not Polymarket Chainlink settlement data. Paper-only; no profitability is established.',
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

function buildBuyPlan(
  book,
  market,
  cash,
  targetShares = STRATEGY.sharesPerEntry,
  conservativeProbability = null,
) {
  const fees = feeSchedule(market);
  if (!book || !fees || !Number.isFinite(cash) || cash <= 0
    || !Number.isFinite(conservativeProbability)) return null;

  let shares = 0;
  let cost = 0;
  let totalFees = 0;
  let minimumExpectedEdge = Infinity;
  const fills = [];
  for (const level of book.asks || []) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!Number.isFinite(price) || price <= 0 || price >= 0.99
      || !Number.isFinite(depth) || depth <= 0) {
      continue;
    }
    const perShareFee = unitFee(price, fees);
    const expectedEdge = conservativeProbability - price - perShareFee;
    if (expectedEdge < STRATEGY.minimumNetEdge) continue;
    const quantity = Math.min(targetShares - shares, depth);
    if (quantity <= EPS) continue;
    const fee = Number((quantity * perShareFee).toFixed(5));
    fills.push({ price, shares: quantity, fee, expectedEdge });
    shares += quantity;
    cost += quantity * price;
    totalFees += fee;
    minimumExpectedEdge = Math.min(minimumExpectedEdge, expectedEdge);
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
    conservativeProbability,
    expectedEdge: minimumExpectedEdge,
  };
}

class ClobDipStrategyBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.strategyActivatedAt = this.now();
    this.indicator = options.indicator || new ClobBtcDirectionalIndicator({
      now: this.now,
      fetchImpl: options.fetchImpl,
      feed: options.btcFeed,
    });
    this.indicatorStartError = null;
    this.accounts = { '5m': emptyAccount() };
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    this.records['5m'].decision = null;
    this.records['5m'].entryDepths = {};
  }

  start() {
    Promise.resolve(this.indicator.start()).catch(error => {
      this.indicatorStartError = String(error?.message || error).slice(0, 180);
      this.log(`BTC indicator feed failed to start: ${this.indicatorStartError}`);
    });
    super.start();
  }

  stop() {
    super.stop();
    this.indicator.stop();
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        signals: { UP: null, DOWN: null },
        selectedSide: null,
        signalFinalized: false,
        indicator: null,
        probabilitySamples: [],
        entryUsed: false,
        lastEvaluatedSlotIndex: null,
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

  captureIndicator(schedule, market, now) {
    const indicator = this.indicator.evaluate(market, now, schedule.probabilitySamples);
    schedule.indicator = indicator;
    if (Number.isFinite(Number(indicator?.upProbability))) {
      const previous = schedule.probabilitySamples.at(-1);
      if (!previous || now - Number(previous.at) >= 1_000) {
        schedule.probabilitySamples.push({ at: now, upProbability: Number(indicator.upProbability) });
      }
      schedule.probabilitySamples = schedule.probabilitySamples
        .filter(sample => now - Number(sample.at) <= 30_000)
        .slice(-20);
    }
    return indicator;
  }

  attemptEntry(record, market, schedule, signal, slotIndex, now) {
    const side = signal.side;
    const slotSecond = STRATEGY.firstEntrySecond + slotIndex * STRATEGY.entryIntervalSeconds;
    const slotKey = `t${slotSecond}`;
    if (schedule.attempts[slotKey]) return;

    if (!this.freshQuote(record, market, side, now)) {
      this.recordDecision(record, 'WAIT', `Waiting for a fresh ${side} CLOB ask for the ${slotSecond}s check.`, {
        side, slotIndex, slotSecond, indicator: signal,
      });
      return;
    }

    const quoteNow = record.quotes[side];
    const ask = Number(quoteNow.bestAsk);
    const account = this.accounts['5m'];
    const availableBook = this.entryBook(record, market, side);
    const conservativeProbability = Math.max(0, Number(signal.sideProbability) - STRATEGY.modelUncertaintyHaircut);
    const fees = feeSchedule(market);
    const bestAskFee = fees && ask > 0 ? unitFee(ask, fees) : null;
    const bestAskEdge = bestAskFee == null ? null : conservativeProbability - ask - bestAskFee;
    signal.bestAsk = ask;
    signal.conservativeProbability = conservativeProbability;
    signal.expectedEdge = bestAskEdge;

    if (!fees) {
      const reason = 'The current Polymarket fee schedule is unavailable; skipped this signal.';
      schedule.attempts[slotKey] = { status: 'SKIPPED', at: now, side, ask, reason };
      this.dirty = true;
      this.recordDecision(record, 'SKIPPED', reason, { side, ask, slotIndex, slotSecond, indicator: signal });
      return;
    }
    if (!(ask > 0) || bestAskEdge < STRATEGY.minimumNetEdge) {
      const reason = `Skipped ${side}: its best ask leaves only ${((bestAskEdge || 0) * 100).toFixed(1)}¢ conservative edge after the uncertainty haircut and fees; require at least 3¢.`;
      schedule.attempts[slotKey] = { status: 'SKIPPED', at: now, side, ask, expectedEdge: bestAskEdge, reason };
      this.dirty = true;
      this.recordDecision(record, 'SKIPPED', reason, { side, ask, slotIndex, slotSecond, indicator: signal });
      return;
    }

    const targetShares = STRATEGY.sharesPerEntry;
    const plan = buildBuyPlan(availableBook, market, account.cash, targetShares, conservativeProbability);
    if (!plan) {
      const reason = `Could not fill all ${targetShares} ${side} shares from visible asks with at least 3¢ conservative edge within available paper cash; skipped this check.`;
      schedule.attempts[slotKey] = { status: 'SKIPPED', at: now, side, ask, expectedEdge: bestAskEdge, reason };
      this.dirty = true;
      this.recordDecision(record, 'SKIPPED', reason, { side, ask, slotIndex, slotSecond, indicator: signal });
      return;
    }

    const position = {
      id: `btc-indicator-${market.start}-${slotIndex}-${side}-${++this.tradeSequence}`,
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
      signalAt: signal.at,
      signalPrice: ask,
      signalProbability: signal.sideProbability,
      conservativeProbability,
      expectedEdge: plan.expectedEdge,
      signalConfidence: signal.confidence,
      signalReason: signal.reason,
      entryReason: 'Documented-rule BTC directional approximation; one flat-size CLOB paper entry for this window.',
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

    const reason = `Bought ${plan.shares} ${side} shares at a $${plan.entryPrice.toFixed(3)} average ask; indicator score ${signal.confidence.toFixed(1)}/100 and modeled side probability ${(signal.sideProbability * 100).toFixed(1)}%.`;
    schedule.attempts[slotKey] = {
      status: 'TRADED',
      at: now,
      side,
      ask,
      shares: plan.shares,
      averageEntryPrice: plan.entryPrice,
      fees: plan.fees,
      expectedEdge: plan.expectedEdge,
      positionId: position.id,
      reason,
    };
    schedule.selectedSide = side;
    schedule.signalFinalized = true;
    schedule.entryUsed = true;
    schedule.signals = { UP: null, DOWN: null, [side]: { ...signal } };
    this.dirty = true;
    this.recordDecision(record, 'TRADED', reason, {
      side, ask, shares: plan.shares, averageEntryPrice: plan.entryPrice,
      fees: plan.fees, expectedEdge: plan.expectedEdge,
      slotIndex, slotSecond, positionId: position.id, indicator: signal,
    });
    this.log(`${side}: bought ${plan.shares} paper shares at $${plan.entryPrice.toFixed(4)} plus $${plan.fees.toFixed(4)} fees; conservative modeled edge ${(plan.expectedEdge * 100).toFixed(1)}¢ (${slotSecond}s slot).`);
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
      this.recordDecision(record, 'WAIT', 'This window started before the strategy update; entries begin with the next full window.');
      return;
    }

    const schedule = this.scheduleFor(market);
    const elapsed = (now - Number(market.start)) / 1000;
    const indicator = this.captureIndicator(schedule, market, now);
    if (elapsed < STRATEGY.firstEntrySecond) {
      this.recordDecision(record, 'MONITORING',
        `Waiting until second ${STRATEGY.firstEntrySecond} for the first 10-second indicator entry check.`,
        { indicator, secondsUntilEntryChecks: STRATEGY.firstEntrySecond - elapsed });
      return;
    }

    const lastEntrySecond = STRATEGY.firstEntrySecond
      + Math.floor((300 - STRATEGY.minimumRemainingSeconds - STRATEGY.firstEntrySecond)
        / STRATEGY.entryIntervalSeconds) * STRATEGY.entryIntervalSeconds;
    if (elapsed > lastEntrySecond
      || Number(market.end) - now < STRATEGY.minimumRemainingSeconds * 1000) {
      this.recordDecision(record, 'TIME_CUTOFF',
        `No new entry is allowed with fewer than ${STRATEGY.minimumRemainingSeconds} seconds remaining.`,
        { indicator });
      return;
    }

    const hasWindowTrade = [...this.accounts['5m'].positions, ...this.accounts['5m'].history]
      .some(trade => Number(trade.windowStart) === Number(market.start));
    if (schedule.entryUsed || hasWindowTrade) {
      schedule.entryUsed = true;
      this.recordDecision(record, 'ENTRY_USED', 'This window already has its one permitted indicator entry.', { indicator });
      return;
    }

    const slotIndex = Math.floor((elapsed - STRATEGY.firstEntrySecond) / STRATEGY.entryIntervalSeconds);
    const slotSecond = STRATEGY.firstEntrySecond + slotIndex * STRATEGY.entryIntervalSeconds;
    const slotKey = `t${slotSecond}`;
    if (schedule.lastEvaluatedSlotIndex === slotIndex) {
      this.recordDecision(record, 'WAIT', `Waiting for the next scheduled ${STRATEGY.entryIntervalSeconds}-second indicator check.`, {
        indicator, slotIndex, slotSecond,
      });
      return;
    }
    schedule.lastEvaluatedSlotIndex = slotIndex;
    this.dirty = true;
    if (schedule.attempts[slotKey]) {
      const attempt = schedule.attempts[slotKey];
      this.recordDecision(record, attempt.status, attempt.reason || indicator.reason, {
        indicator, slotIndex, slotSecond, side: attempt.side,
      });
      return;
    }
    if (indicator.status !== 'SIGNAL' || !SIDES.includes(indicator.side)) {
      const action = indicator.status === 'NO_SIGNAL' ? 'NO_SIGNAL' : 'WAIT';
      this.recordDecision(record, action, indicator.reason || 'Waiting for an eligible BTC indicator signal.', {
        indicator, slotIndex, slotSecond,
      });
      return;
    }

    schedule.signals = { UP: null, DOWN: null, [indicator.side]: { ...indicator } };
    this.attemptEntry(record, market, schedule, indicator, slotIndex, now);
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.strategyMigration = null;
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
      reason: 'Paper-ledger reset for the BTC directional indicator strategy.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived the previous paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)} for the BTC directional indicator strategy.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || Number(saved?.strategyVersion) !== STRATEGY.version
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid CLOB dip-strategy paper ledger.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (!trade || ![STRATEGY.id, ...MIGRATABLE_STRATEGY_IDS].includes(trade.strategyId)
        || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees)) || !Number.isFinite(Number(trade.proceeds || 0))) {
        throw new Error('Invalid trade record in the BTC indicator paper ledger.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.strategyMigration = saved.strategyMigration || null;
    this.historyResetRequestId = saved.historyResetRequestId;
    this.windowSchedules = {};
    for (const [key, schedule] of Object.entries(saved.windowSchedules || {})) {
      if (!schedule || !Number.isFinite(Number(schedule.windowStart))) continue;
      this.windowSchedules[key] = {
        windowStart: Number(schedule.windowStart),
        signals: { UP: schedule.signals?.UP || null, DOWN: schedule.signals?.DOWN || null },
        selectedSide: SIDES.includes(schedule.selectedSide) ? schedule.selectedSide : null,
        signalFinalized: Boolean(schedule.signalFinalized),
        indicator: schedule.indicator || null,
        probabilitySamples: Array.isArray(schedule.probabilitySamples) ? schedule.probabilitySamples.slice(-20) : [],
        entryUsed: Boolean(schedule.entryUsed),
        lastEvaluatedSlotIndex: Number.isInteger(schedule.lastEvaluatedSlotIndex)
          ? schedule.lastEvaluatedSlotIndex : null,
        attempts: schedule.attempts && typeof schedule.attempts === 'object' ? schedule.attempts : {},
      };
    }
    this.records['5m'].entryDepths = {};
  }

  migrateLedger(saved, archiveFile = null) {
    const account = saved?.accounts?.['5m'];
    const sourceStrategyId = saved?.strategyId || saved?.snapshot?.strategy?.id;
    if (!MIGRATABLE_STRATEGY_IDS.includes(sourceStrategyId)
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Cannot safely migrate this paper ledger to the BTC indicator strategy.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (!trade || trade.strategyId !== sourceStrategyId || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees)) || !Number.isFinite(Number(trade.proceeds || 0))) {
        throw new Error('The existing paper ledger contains an invalid trade; migration stopped without changing it.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId || RESET_REQUEST_ID;
    this.windowSchedules = {};
    this.records['5m'].entryDepths = {};
    this.strategyMigration = {
      at: this.now(),
      fromStrategyId: sourceStrategyId,
      toStrategyId: STRATEGY.id,
      historyPreserved: true,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
    };
    this.dirty = true;
    this.log(`Migrated the existing paper ledger to the BTC indicator strategy; ${account.history.length} closed trades and ${account.positions.length} open positions were preserved.`);
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      strategyVersion: STRATEGY.version,
      historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts,
      events: this.events,
      tradeSequence: this.tradeSequence,
      windowSchedules: this.windowSchedules,
      entryDepths: this.records['5m'].entryDepths || {},
      ledgerReset: this.ledgerReset,
      strategyMigration: this.strategyMigration || null,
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
       entryDelaySeconds: STRATEGY.entryDelaySeconds,
       firstEntrySecond: STRATEGY.firstEntrySecond,
       entryIntervalSeconds: STRATEGY.entryIntervalSeconds,
       maximumEntriesPerWindow: STRATEGY.maxEntriesPerWindow,
      signalSides: SIDES.filter((side) => schedule?.signals?.[side]),
      signals: schedule?.signals || { UP: null, DOWN: null },
       selectedSide: schedule?.selectedSide || null,
       signalFinalized: Boolean(schedule?.signalFinalized),
       indicator: schedule?.indicator || null,
       openingLows: { UP: null, DOWN: null },
       nextEntryShares: schedule?.entryUsed ? null : STRATEGY.sharesPerEntry,
       sizeMultiplier: 1,
       nextSizeCheckpointSecond: null,
       lastSizeCheckpointSecond: null,
       lastSizeCheckpointAsk: null,
       lastSizeCheckpointQualified: null,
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
        status: schedule?.indicator?.status || (market ? 'WAITING' : 'WAITING'),
        type: 'Approximate TradingView-style BTC directional indicator',
        direction: schedule?.indicator?.side || null,
        upProbability: schedule?.indicator?.upProbability ?? null,
        downProbability: schedule?.indicator?.downProbability ?? null,
        sideScores: {
          UP: schedule?.indicator?.upScore ?? null,
          DOWN: schedule?.indicator?.downScore ?? null,
        },
        confidence: schedule?.indicator?.confidence ?? null,
        source: 'Documented-rule approximation; Binance BTCUSDT spot proxy',
        reason: record.decision?.reason || 'Waiting for the current Polymarket CLOB market and Binance indicator inputs.',
      },
      feed: {
        source: 'Polymarket CLOB books + Binance BTCUSDT aggregate trades and one-minute klines',
        btcPriceFeed: 'BINANCE_SPOT_PROXY',
        indicator: this.indicator.snapshot?.() || null,
        startError: this.indicatorStartError,
      },
      currentWindow,
      schedule: schedule ? { ...schedule } : null,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      strategyMigration: this.strategyMigration || null,
      risk: { availableCash: account.cash },
    };
  }
}

ClobDipStrategyBot.STRATEGY = STRATEGY;
ClobDipStrategyBot.STARTING_CAPITAL = STARTING_CAPITAL;
ClobDipStrategyBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
ClobDipStrategyBot.PREVIOUS_STRATEGY_IDS = PREVIOUS_STRATEGY_IDS;
ClobDipStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_IDS[0];
ClobDipStrategyBot.MIGRATABLE_STRATEGY_IDS = MIGRATABLE_STRATEGY_IDS;
ClobDipStrategyBot.buildBuyPlan = buildBuyPlan;
ClobDipStrategyBot.quote = quote;

module.exports = ClobDipStrategyBot;
