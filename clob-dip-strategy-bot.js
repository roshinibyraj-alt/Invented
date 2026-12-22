'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const {
  ClobBtcDirectionalIndicator,
  MINIMUM_SIDE_PROBABILITY,
} = require('./clob-btc-directional-indicator');

const STARTING_CAPITAL = 20_000;
const RESET_REQUEST_ID = 'invented-btc5m-65pct-speed-probability-reset-20261222-v1';
const TRIGGER_BUDGET_USD = 100;
const MIN_TRIGGER_ASK = 0.05;
const MAX_SWEEP_ASK = 0.99;
const ENTRY_START_SECONDS_ELAPSED = 0;
const ENTRY_WINDOW_MAX_SECONDS_REMAINING = (5 * 60) - ENTRY_START_SECONDS_ELAPSED;
const ENTRY_TRIGGER_MAX_ASK = 0.40;
const MAX_TRIGGER_FIRES_PER_WINDOW = 20;
const MAX_TRIGGER_FIRES_PER_SIDE_PER_WINDOW = 10;
const GLOBAL_TRIGGER_COOLDOWN_MS = 5_000;
const MINIMUM_WIN_PROBABILITY = MINIMUM_SIDE_PROBABILITY;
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
  name: 'BTC 5m · momentum-to-beat fresh-trigger',
  mode: 'PAPER',
  liveTradingEnabled: false,
  version: 11,
  timeframes: Object.freeze(['5m']),
  windowDurationMs: 5 * 60_000,
  startingCapital: STARTING_CAPITAL,
  maxEntriesPerWindow: MAX_TRIGGER_FIRES_PER_WINDOW,
  maxTriggerFiresPerSidePerWindow: MAX_TRIGGER_FIRES_PER_SIDE_PER_WINDOW,
  triggerCooldownMs: GLOBAL_TRIGGER_COOLDOWN_MS,
  triggerBudgetUsd: TRIGGER_BUDGET_USD,
  minTriggerAsk: MIN_TRIGGER_ASK,
  maxSweepAsk: MAX_SWEEP_ASK,
  entryWindowStartsAfterSecondsElapsed: ENTRY_START_SECONDS_ELAPSED,
  entryThresholds: Object.freeze({
    '0sElapsedToWindowClose': ENTRY_TRIGGER_MAX_ASK,
  }),
  minimumWinProbability: MINIMUM_WIN_PROBABILITY,
  entryRule: 'From the moment the five-minute window opens, evaluate every fresh BTC tick and CLOB quote through window close. Use five-second BTCUSDT velocity only for momentum and the trailing 15-second average-movement buffer. Estimate settlement probability using that speed, remaining time, and realized one-minute volatility. The momentum-projected side must have at least 65% conservative estimated chance to settle beyond its adjusted beat level (official opening reference ± the dynamic buffer) before it can enter. This Gaussian estimate uses Binance as a spot proxy and is not a historically calibrated guarantee. Either side still needs a fresh best ask of at least $0.05 and strictly below $0.40. Fire once per fresh qualifying transition, up to 10 UP and 10 DOWN fires per window, with at least five seconds between all fires.',
  execution: 'Paper-only. Each fresh trigger spends up to $100 total including the market fee, sweeping visible asks through $0.99. The activation ask must be at least $0.05 and strictly below $0.40; the sweep may continue through higher visible asks up to $0.99. Each side is capped at 10 trigger fires per window (20 combined), with a global five-second cooldown. Binance BTCUSDT ticks approximate movement; the official Polymarket opening reference supplies the beat. Hold to market resolution.',
  exitRule: 'Hold each paper position through official market resolution. No early take-profit or stop-loss.',
  warning: 'The 65% gate is a conservative Gaussian probability estimate, not an empirically calibrated win rate or guarantee. It uses five-second Binance momentum, a dynamic 15-second buffer, and realized one-minute volatility; Binance is a spot proxy, not Polymarket Chainlink settlement data. Paper-only; no live orders.',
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

function thresholdForSecondsRemaining(secondsRemaining) {
  if (!Number.isFinite(Number(secondsRemaining))
    || Number(secondsRemaining) <= 0
    || Number(secondsRemaining) > ENTRY_WINDOW_MAX_SECONDS_REMAINING) return null;
  return ENTRY_TRIGGER_MAX_ASK;
}

function buildBuyPlan(book, market, cash, maxStakeUsd = TRIGGER_BUDGET_USD, maxAsk = MAX_SWEEP_ASK) {
  const fees = feeSchedule(market);
  if (!book || !fees || !Number.isFinite(cash) || cash <= 0
    || !Number.isFinite(maxStakeUsd) || maxStakeUsd <= 0
    || !Number.isFinite(maxAsk) || maxAsk <= 0 || maxAsk >= 1) return null;
  const spendingLimit = Math.min(cash, maxStakeUsd);

  let shares = 0;
  let cost = 0;
  let totalFees = 0;
  const fills = [];
  for (const level of book.asks || []) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!Number.isFinite(price) || price <= 0 || price >= 1
      || !Number.isFinite(depth) || depth <= 0) {
      continue;
    }
    if (price > maxAsk + EPS) continue;
    const perShareFee = unitFee(price, fees);
    const roundingBuffer = fees.rate > 0 ? 0.00001 : 0;
    const remainingBudget = spendingLimit - cost - totalFees - roundingBuffer;
    const affordableShares = Math.floor(
      (Math.max(0, remainingBudget) / (price + perShareFee)) * 1_000_000,
    ) / 1_000_000;
    const quantity = Math.floor(Math.min(affordableShares, depth) * 1_000_000) / 1_000_000;
    if (quantity <= EPS) continue;
    const fee = Number((quantity * perShareFee).toFixed(5));
    fills.push({ price, shares: quantity, fee });
    shares += quantity;
    cost += quantity * price;
    totalFees += fee;
  }

  if (shares <= EPS || cost + totalFees > spendingLimit + EPS) return null;
  return {
    shares,
    cost: Number(cost.toFixed(6)),
    fees: Number(totalFees.toFixed(5)),
    totalCost: Number((cost + totalFees).toFixed(5)),
    fills,
    entryPrice: cost / shares,
    feeRate: fees.rate,
    feeExponent: fees.exponent,
    maxAsk,
    budgetUsd: spendingLimit,
  };
}

class ClobDipStrategyBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.useClobQuoteStream = true;
    this.strategyActivatedAt = this.now();
    this.indicator = options.indicator || new ClobBtcDirectionalIndicator({
      now: this.now,
      fetchImpl: options.fetchImpl,
      feed: options.btcFeed,
    });
    this.indicatorStartError = null;
    this.openingReferences = new Map();
    this.openingReferenceRequests = new Map();
    this.openingReferenceRetryAt = new Map();
    this.openingReferenceErrors = new Map();
    this.accounts = { '5m': emptyAccount() };
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    this.records['5m'].decision = null;
    this.records['5m'].entryDepths = {};
    this.removeTickListener = this.indicator.feed?.onTick?.(() => {
      if (this.running && this.records['5m']?.market) this.consider('5m', this.now());
    }) || null;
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
    this.removeTickListener?.();
    this.removeTickListener = null;
  }

  async refresh(timeframe, now) {
    await super.refresh(timeframe, now);
    if (timeframe !== '5m') return;
    const market = this.records['5m']?.market;
    if (!market || this.now() < Number(market.start) || this.now() >= Number(market.end)) return;
    const start = Number(market.start);
    if (this.openingReferences.has(start) || this.openingReferenceRequests.has(start)
      || this.now() < (this.openingReferenceRetryAt.get(start) || 0)) return;
    if (typeof this.data.getBtcPriceToBeat !== 'function') {
      this.openingReferenceErrors.set(start, 'Polymarket opening-reference endpoint is unavailable.');
      this.openingReferenceRetryAt.set(start, this.now() + 10_000);
      return;
    }

    const request = Promise.resolve().then(() => this.data.getBtcPriceToBeat(market, this.now()));
    this.openingReferenceRequests.set(start, request);
    try {
      const reference = await request;
      if (Number(reference?.referenceTimestamp) !== start || !(Number(reference?.price) > 0)) {
        throw new Error('Polymarket returned a missing or mismatched price-to-beat reference.');
      }
      if (this.records['5m']?.market?.start !== start || this.now() >= Number(market.end)) return;
      this.openingReferences.set(start, {
        start,
        price: Number(reference.price),
        at: Number(reference.at),
        source: reference.source || 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
      });
      this.openingReferenceErrors.delete(start);
      this.openingReferenceRetryAt.delete(start);
      for (const key of this.openingReferences.keys()) {
        if (key < start - 2 * STRATEGY.windowDurationMs) this.openingReferences.delete(key);
      }
      this.dirty = true;
      this.consider('5m', this.now());
    } catch (error) {
      const message = String(error?.message || error).slice(0, 180);
      this.openingReferenceErrors.set(start, message);
      this.openingReferenceRetryAt.set(start, this.now() + 10_000);
      this.log(`Waiting for Polymarket price-to-beat: ${message}`);
    } finally {
      this.openingReferenceRequests.delete(start);
    }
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
        totalTriggerCount: 0,
        lastTriggerAt: null,
        triggerStates: Object.fromEntries(SIDES.map(side => [side, {
          armed: true,
          triggerCount: 0,
          lastTriggeredAt: null,
          lastTriggerId: null,
        }])),
        attempts: [],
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
    const start = Number(market.start);
    const indicator = this.indicator.evaluate(
      market,
      now,
      schedule.probabilitySamples,
      this.openingReferences.get(start) || null,
    );
    if (indicator.status === 'WAITING_FOR_REFERENCE') {
      const referenceError = this.openingReferenceErrors.get(start);
      if (referenceError) indicator.reason = `${indicator.reason} Latest error: ${referenceError}`;
    }
    schedule.indicator = indicator;
    if (Number.isFinite(Number(indicator?.upProbability))) {
      const previous = schedule.probabilitySamples.at(-1);
      let samplesChanged = false;
      if (!previous || now - Number(previous.at) >= 5_000) {
        schedule.probabilitySamples.push({ at: now, upProbability: Number(indicator.upProbability) });
        samplesChanged = true;
      }
      const retained = schedule.probabilitySamples
        .filter(sample => now - Number(sample.at) <= 30_000)
        .slice(-20);
      if (retained.length !== schedule.probabilitySamples.length) samplesChanged = true;
      schedule.probabilitySamples = retained;
      if (samplesChanged) this.dirty = true;
    }
    return indicator;
  }

  recordTriggerAttempt(schedule, attempt) {
    schedule.attempts = Array.isArray(schedule.attempts) ? schedule.attempts : [];
    schedule.attempts.unshift(attempt);
    schedule.attempts = schedule.attempts.slice(0, 200);
  }

  attemptEntry(record, market, schedule, signal, now, triggerThreshold, triggerId) {
    const side = signal.side;

    if (!this.freshQuote(record, market, side, now)) {
      const reason = `The ${side} trigger had no fresh CLOB ask; that trigger was skipped.`;
      this.recordTriggerAttempt(schedule, { triggerId, status: 'STALE_QUOTE', at: now, side, reason });
      this.recordDecision(record, 'WAIT', reason, { side, indicator: signal, triggerId });
      return;
    }

    const quoteNow = record.quotes[side];
    const ask = Number(quoteNow.bestAsk);
    const account = this.accounts['5m'];
    const availableBook = this.entryBook(record, market, side);
    const fees = feeSchedule(market);
    signal.bestAsk = ask;
    signal.triggerThreshold = triggerThreshold;
    signal.minTriggerAsk = MIN_TRIGGER_ASK;
    signal.maxSweepAsk = MAX_SWEEP_ASK;
    signal.triggerBudgetUsd = TRIGGER_BUDGET_USD;
    const exactWinProbability = side === 'UP'
      ? Number(signal.upProbability)
      : Number(signal.downProbability);
    const conservativeWinProbability = side === 'UP'
      ? Number(signal.conservativeUpProbability)
      : Number(signal.conservativeDownProbability);

    if (!fees) {
      const reason = 'The current Polymarket fee schedule is unavailable; skipped this trigger.';
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'WAITING_FOR_FEES', at: now, side, ask, triggerThreshold, reason,
      });
      this.recordDecision(record, 'WAITING_FOR_FEES', reason, { side, ask, indicator: signal, triggerId });
      return;
    }

    if (!Number.isFinite(ask) || ask < MIN_TRIGGER_ASK) {
      const reason = Number.isFinite(ask)
        ? `${side} best ask $${ask.toFixed(3)} is below the $${MIN_TRIGGER_ASK.toFixed(2)} minimum trigger price.`
        : `${side} best ask is unavailable; this trigger was skipped.`;
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'ASK_BELOW_MINIMUM', at: now, side, ask,
        triggerThreshold, minTriggerAsk: MIN_TRIGGER_ASK, reason,
      });
      this.recordDecision(record, 'WAIT', reason, {
        side, ask, triggerThreshold, minTriggerAsk: MIN_TRIGGER_ASK,
        indicator: signal, triggerId,
      });
      return null;
    }
    if (!(ask < triggerThreshold)) {
      const reason = `${side} best ask $${ask.toFixed(3)} is not below the active $${triggerThreshold.toFixed(2)} trigger threshold.`;
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'ASK_ABOVE_TRIGGER', at: now, side, ask, triggerThreshold, reason,
      });
      this.recordDecision(record, 'ASK_ABOVE_TRIGGER', reason, {
        side, ask, triggerThreshold, indicator: signal, triggerId,
      });
      return;
    }

    if (account.cash + EPS < TRIGGER_BUDGET_USD) {
      const reason = `Available paper cash is below the fixed $${TRIGGER_BUDGET_USD.toFixed(2)} trigger budget.`;
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'INSUFFICIENT_CASH', at: now, side, ask, triggerThreshold, reason,
      });
      this.recordDecision(record, 'INSUFFICIENT_CASH', reason, { side, ask, indicator: signal, triggerId });
      return;
    }

    const plan = buildBuyPlan(availableBook, market, account.cash, TRIGGER_BUDGET_USD, MAX_SWEEP_ASK);
    if (!plan) {
      const reason = `No visible ${side} ask depth at or below the $${MAX_SWEEP_ASK.toFixed(2)} sweep cap; trigger skipped.`;
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'NO_VISIBLE_DEPTH', at: now, side, ask, triggerThreshold, reason,
      });
      this.recordDecision(record, 'NO_VISIBLE_DEPTH', reason, {
        side, ask, triggerThreshold, indicator: signal, triggerId,
      });
      return;
    }

    const projection = signal.momentumProjection || {};
    const secondsToBeat = side === 'UP'
      ? projection.upSecondsToBeat
      : projection.downSecondsToBeat;
    const priceToBeat = this.openingReferences.get(Number(market.start))?.price ?? null;
    const adjustedBeatPrice = side === 'UP'
      ? projection.adjustedUpBeatPrice
      : projection.adjustedDownBeatPrice;
    const position = {
      id: `btc-momentum-${market.start}-${Math.floor((now - Number(market.start)) / 1000)}-${side}-${++this.tradeSequence}`,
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
      triggerId,
      signalAt: now,
      signalPrice: ask,
      triggerThreshold,
      maxSweepAsk: MAX_SWEEP_ASK,
      triggerBudgetUsd: TRIGGER_BUDGET_USD,
      priceToBeat,
      beatBufferUsd: projection.beatBufferUsd ?? null,
      adjustedBeatPrice: adjustedBeatPrice ?? null,
      momentumLookbackSeconds: projection.momentumLookbackSeconds ?? 5,
      bufferLookbackSeconds: projection.bufferLookbackSeconds ?? 15,
      momentumUsdPerSecond: projection.velocityUsdPerSecond ?? null,
      projectedSecondsToBeat: secondsToBeat ?? null,
      signalProbability: side === 'UP' ? signal.upProbability : signal.downProbability,
      estimatedWinProbability: Number.isFinite(exactWinProbability) ? exactWinProbability : null,
      conservativeWinProbability: Number.isFinite(conservativeWinProbability)
        ? conservativeWinProbability : null,
      minimumWinProbability: MINIMUM_WIN_PROBABILITY,
      signalConfidence: Number.isFinite(conservativeWinProbability)
        ? conservativeWinProbability : null,
      momentumDriftUsd: projection.momentumDriftUsd ?? signal.momentumDriftUsd ?? null,
      probabilityStdDevUsd: projection.forecastStdDevUsd ?? signal.forecastStdDevUsd ?? null,
      probabilityModel: '5s momentum shift + 1m realized volatility + adaptive 15s beat buffer',
      signalReason: signal.reason,
      riskBudget: TRIGGER_BUDGET_USD,
      entryReason: `Fresh ${side} momentum-to-beat trigger with ${(Number.isFinite(conservativeWinProbability) ? conservativeWinProbability * 100 : 0).toFixed(1)}% conservative estimated win probability (minimum ${(MINIMUM_WIN_PROBABILITY * 100).toFixed(0)}%); $${TRIGGER_BUDGET_USD.toFixed(2)} total-cost paper sweep.`,
      slotIndex: null,
      slotSecond: Math.floor((now - Number(market.start)) / 1000),
    };
    account.cash -= plan.totalCost;
    account.positions.unshift(position);
    position.mark = this.mark(position, quoteNow, now);
    for (const fill of plan.fills) {
      const level = record.entryDepths?.[side]?.levels?.[String(fill.price)];
      if (level) level.available = Math.max(0, Number(level.available) - fill.shares);
    }

    const reason = `Bought ${plan.shares.toFixed(4)} ${side} shares at $${plan.entryPrice.toFixed(3)} average for $${plan.totalCost.toFixed(2)} total; conservative estimated win probability ${(conservativeWinProbability * 100).toFixed(1)}% clears the ${(MINIMUM_WIN_PROBABILITY * 100).toFixed(0)}% minimum.`;
    this.recordTriggerAttempt(schedule, {
      triggerId,
      status: 'TRADED',
      at: now,
      side,
      ask,
      triggerThreshold,
      shares: plan.shares,
      averageEntryPrice: plan.entryPrice,
      fees: plan.fees,
      totalCost: plan.totalCost,
      riskBudget: TRIGGER_BUDGET_USD,
      projectedSecondsToBeat: secondsToBeat,
      estimatedWinProbability: position.estimatedWinProbability,
      conservativeWinProbability: position.conservativeWinProbability,
      minimumWinProbability: MINIMUM_WIN_PROBABILITY,
      positionId: position.id,
      reason,
    });
    schedule.selectedSide = side;
    schedule.signalFinalized = false;
    schedule.signals = { ...schedule.signals, [side]: { ...signal } };
    this.dirty = true;
    this.recordDecision(record, 'TRADED', reason, {
      side, ask, shares: plan.shares, averageEntryPrice: plan.entryPrice,
      fees: plan.fees, totalCost: plan.totalCost,
      riskBudget: TRIGGER_BUDGET_USD, slotIndex: null, slotSecond: position.slotSecond,
      positionId: position.id, triggerId, indicator: signal,
    });
    this.log(`${side}: fresh 5-second momentum trigger bought ${plan.shares.toFixed(4)} paper shares at $${plan.entryPrice.toFixed(4)}; total $${plan.totalCost.toFixed(2)} including $${plan.fees.toFixed(4)} fees; projected adjusted-beat crossing in ${Number(secondsToBeat).toFixed(1)}s.`);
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
    const indicator = this.captureIndicator(schedule, market, now);
    const secondsRemaining = Math.max(0, (Number(market.end) - now) / 1000);
    const triggerThreshold = thresholdForSecondsRemaining(secondsRemaining);
    const projection = indicator?.momentumProjection;
    if (schedule.totalTriggerCount >= MAX_TRIGGER_FIRES_PER_WINDOW) {
      this.recordDecision(record, 'TRIGGER_LIMIT_REACHED',
        `The combined ${MAX_TRIGGER_FIRES_PER_WINDOW}-trigger limit for this window has been reached.`, {
          indicator,
          secondsRemaining,
          triggerThreshold,
          triggerCount: schedule.totalTriggerCount,
          maximumEntriesPerWindow: MAX_TRIGGER_FIRES_PER_WINDOW,
          maxTriggerFiresPerSidePerWindow: MAX_TRIGGER_FIRES_PER_SIDE_PER_WINDOW,
        });
      return;
    }
    if (triggerThreshold == null) {
      for (const side of SIDES) schedule.triggerStates[side].armed = true;
      this.recordDecision(record, 'WAIT', 'Entries are eligible from the window open and remain active until the window closes.', {
        indicator, secondsRemaining,
      });
      return;
    }

    if (!projection) {
      for (const side of SIDES) schedule.triggerStates[side].armed = true;
      this.recordDecision(record, 'WAIT', indicator.reason || 'Waiting for fresh BTC momentum history and the official price-to-beat reference.', {
        indicator, secondsRemaining, triggerThreshold,
      });
      return;
    }

    const qualifyingSides = [];
    const coolingSides = [];
    const cappedSides = [];
    const lowProbabilitySides = [];
    for (const side of SIDES) {
      const canReachBeat = side === 'UP'
        ? projection.upCanReachBeat
        : projection.downCanReachBeat;
      const conservativeWinProbability = side === 'UP'
        ? Number(indicator?.conservativeUpProbability)
        : Number(indicator?.conservativeDownProbability);
      const probabilityQualified = Number.isFinite(conservativeWinProbability)
        && conservativeWinProbability >= MINIMUM_WIN_PROBABILITY;
      if (canReachBeat && !probabilityQualified) {
        lowProbabilitySides.push({
          side,
          estimatedWinProbability: Number.isFinite(conservativeWinProbability)
            ? conservativeWinProbability : null,
        });
      }
      const fresh = this.freshQuote(record, market, side, now);
      const ask = fresh ? Number(record.quotes[side].bestAsk) : null;
      const qualifies = canReachBeat && probabilityQualified && fresh
        && Number.isFinite(ask) && ask >= MIN_TRIGGER_ASK && ask < triggerThreshold;
      const triggerState = schedule.triggerStates[side];
      if (!qualifies) {
        triggerState.armed = true;
        continue;
      }
      if (triggerState.triggerCount >= MAX_TRIGGER_FIRES_PER_SIDE_PER_WINDOW) {
        cappedSides.push(side);
        continue;
      }
      if (!triggerState.armed) continue;
      if (schedule.lastTriggerAt != null
        && now - schedule.lastTriggerAt < GLOBAL_TRIGGER_COOLDOWN_MS) {
        coolingSides.push(side);
        continue;
      }
      triggerState.armed = false;
      triggerState.triggerCount += 1;
      triggerState.lastTriggeredAt = now;
      triggerState.lastTriggerId = `${market.start}-${side}-${triggerState.triggerCount}`;
      schedule.totalTriggerCount += 1;
      schedule.lastTriggerAt = now;
      const secondsToBeat = side === 'UP'
        ? projection.upSecondsToBeat
        : projection.downSecondsToBeat;
      const signal = {
        ...indicator,
        side,
        at: now,
        triggerThreshold,
        reason: `${side} 5-second momentum projection reaches the adjusted beat in ${Number(secondsToBeat).toFixed(1)}s; CLOB best ask is $${ask.toFixed(3)}.`,
      };
      schedule.signals[side] = signal;
      qualifyingSides.push({ side, signal, triggerId: triggerState.lastTriggerId });
    }

    if (!qualifyingSides.length) {
      if (coolingSides.length) {
        const cooldownRemainingMs = Math.max(
          0,
          GLOBAL_TRIGGER_COOLDOWN_MS - (now - schedule.lastTriggerAt),
        );
        this.recordDecision(record, 'TRIGGER_COOLDOWN',
          `The global trigger cooldown is active; the next trigger may fire in ${(cooldownRemainingMs / 1000).toFixed(1)}s if its setup remains valid.`, {
            indicator,
            secondsRemaining,
            triggerThreshold,
            coolingSides,
            triggerCount: schedule.totalTriggerCount,
            cooldownRemainingMs,
          });
        return;
      }
      if (cappedSides.length) {
        const sideCounts = Object.fromEntries(SIDES.map(side => [
          side,
          schedule.triggerStates[side].triggerCount,
        ]));
        this.recordDecision(record, 'SIDE_TRIGGER_LIMIT_REACHED',
          `${cappedSides.join(' and ')} reached its ${MAX_TRIGGER_FIRES_PER_SIDE_PER_WINDOW}-fire side limit; the other side may still trigger.`, {
            indicator,
            secondsRemaining,
            triggerThreshold,
            cappedSides,
            triggerCountsBySide: sideCounts,
            maxTriggerFiresPerSidePerWindow: MAX_TRIGGER_FIRES_PER_SIDE_PER_WINDOW,
            triggerCount: schedule.totalTriggerCount,
            maximumEntriesPerWindow: MAX_TRIGGER_FIRES_PER_WINDOW,
          });
        return;
      }
      const projectionSide = projection.upCanReachBeat
        ? 'UP'
        : projection.downCanReachBeat ? 'DOWN' : null;
      const projectedProbability = projectionSide === 'UP'
        ? Number(indicator?.conservativeUpProbability)
        : projectionSide === 'DOWN' ? Number(indicator?.conservativeDownProbability) : null;
      const freshQuote = projectionSide && this.freshQuote(record, market, projectionSide, now);
      const projectedAsk = freshQuote ? Number(record.quotes[projectionSide].bestAsk) : null;
      const reason = !projectionSide
        ? `BTC momentum does not project either side through the beat within ${Math.ceil(secondsRemaining)}s.`
        : !Number.isFinite(projectedProbability)
          ? 'Waiting for enough BTC history to estimate settlement probability; no entry without a probability estimate.'
          : projectedProbability < MINIMUM_WIN_PROBABILITY
            ? `${projectionSide} momentum projection estimates only ${(projectedProbability * 100).toFixed(1)}% conservative chance to win, below the ${(MINIMUM_WIN_PROBABILITY * 100).toFixed(0)}% minimum; entry blocked.`
        : !freshQuote
          ? `BTC projects ${projectionSide}, but waiting for a fresh CLOB ask.`
          : projectedAsk < MIN_TRIGGER_ASK
            ? `${projectionSide} best ask $${projectedAsk.toFixed(3)} is below the $${MIN_TRIGGER_ASK.toFixed(2)} minimum trigger price.`
            : projectedAsk >= triggerThreshold
            ? `${projectionSide} best ask $${projectedAsk.toFixed(3)} is not below the active $${triggerThreshold.toFixed(2)} threshold.`
            : `${projectionSide} fresh trigger is already consumed; it rearms after the setup becomes false.`;
      this.recordDecision(record, 'WAIT', reason, {
        indicator, secondsRemaining, triggerThreshold,
        projectedSide: projectionSide, ask: projectedAsk,
        projectedWinProbability: Number.isFinite(projectedProbability) ? projectedProbability : null,
        minimumWinProbability: MINIMUM_WIN_PROBABILITY,
        lowProbabilitySides,
      });
      return;
    }

    for (const trigger of qualifyingSides) {
      this.attemptEntry(
        record, market, schedule, trigger.signal, now, triggerThreshold, trigger.triggerId,
      );
    }
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.strategyMigration = null;
    this.records['5m'].entryDepths = {};
    this.openingReferences.clear();
    this.openingReferenceRequests.clear();
    this.openingReferenceRetryAt.clear();
    this.openingReferenceErrors.clear();
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: savedLedger?.accounts?.['5m']?.history?.length || 0,
      archivedOpen: savedLedger?.accounts?.['5m']?.positions?.length || 0,
      reason: 'Paper-ledger reset to $20,000 for the 65% conservative estimated-win-probability gate.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived the previous paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)} for the 65% BTC momentum probability strategy.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || ![1, 2, 4, 5, 6, 7, 8, 9, 10, STRATEGY.version].includes(Number(saved?.strategyVersion))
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
      const triggerStates = Object.fromEntries(SIDES.map(side => [side, {
        armed: schedule.triggerStates?.[side]?.armed !== false,
        triggerCount: Math.max(0, Number(schedule.triggerStates?.[side]?.triggerCount) || 0),
        lastTriggeredAt: Number(schedule.triggerStates?.[side]?.lastTriggeredAt) || null,
        lastTriggerId: schedule.triggerStates?.[side]?.lastTriggerId || null,
      }]));
      const legacyTriggerCount = SIDES.reduce(
        (total, side) => total + triggerStates[side].triggerCount,
        0,
      );
      const savedTriggerCount = Number(schedule.totalTriggerCount);
      const savedLastTriggerAt = Number(schedule.lastTriggerAt);
      const latestSideTriggerAt = Math.max(
        0,
        ...SIDES.map(side => triggerStates[side].lastTriggeredAt || 0),
      );
      this.windowSchedules[key] = {
        windowStart: Number(schedule.windowStart),
        signals: { UP: schedule.signals?.UP || null, DOWN: schedule.signals?.DOWN || null },
        selectedSide: SIDES.includes(schedule.selectedSide) ? schedule.selectedSide : null,
        signalFinalized: Boolean(schedule.signalFinalized),
        indicator: schedule.indicator || null,
        probabilitySamples: Array.isArray(schedule.probabilitySamples) ? schedule.probabilitySamples.slice(-20) : [],
        totalTriggerCount: Math.max(
          legacyTriggerCount,
          Number.isFinite(savedTriggerCount) ? Math.max(0, Math.floor(savedTriggerCount)) : 0,
        ),
        lastTriggerAt: Number.isFinite(savedLastTriggerAt) && savedLastTriggerAt > 0
          ? savedLastTriggerAt
          : latestSideTriggerAt || null,
        triggerStates,
        attempts: Array.isArray(schedule.attempts) ? schedule.attempts.slice(0, 200) : [],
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
    const secondsRemaining = market
      ? Math.max(0, Math.ceil((Number(market.end) - now) / 1000))
      : null;
    const activeThreshold = thresholdForSecondsRemaining(secondsRemaining);
    const nextStakeUsd = account.cash + EPS >= TRIGGER_BUDGET_USD
      ? TRIGGER_BUDGET_USD
      : null;
    const projection = schedule?.indicator?.momentumProjection || null;
    const nextSide = projection?.upCanReachBeat
      ? 'UP'
      : projection?.downCanReachBeat ? 'DOWN' : null;
    const nextQuote = nextSide && market && this.freshQuote(record, market, nextSide, now)
      ? record.quotes[nextSide] : null;
    const nextFees = market ? feeSchedule(market) : null;
    const nextAsk = Number(nextQuote?.bestAsk);
    const nextUnitFee = nextFees && nextAsk > 0 ? unitFee(nextAsk, nextFees) : null;
    const estimatedSharesAtBestAsk = nextStakeUsd != null && nextUnitFee != null
      && activeThreshold != null && nextAsk >= MIN_TRIGGER_ASK && nextAsk < activeThreshold
      ? Math.floor((nextStakeUsd / (nextAsk + nextUnitFee)) * 1_000_000) / 1_000_000
      : null;
    const currentWindow = market ? {
      title: market.title,
      marketId: market.id,
      slug: market.slug,
      start: Number(market.start),
      end: Number(market.end),
      secondsElapsed: Math.max(0, Math.floor((now - Number(market.start)) / 1000)),
      secondsRemaining,
      strategyActiveForWindow: Number(market.start) >= this.strategyActivatedAt,
      phase: record.status,
      status: record.status,
      decision: record.decision || null,
      evaluationMode: 'Every fresh Binance trade tick and CLOB WebSocket quote update',
      maximumEntriesPerWindow: MAX_TRIGGER_FIRES_PER_WINDOW,
      maxTriggerFiresPerSidePerWindow: MAX_TRIGGER_FIRES_PER_SIDE_PER_WINDOW,
      triggerCount: schedule?.totalTriggerCount || 0,
      triggerSlotsRemaining: Math.max(
        0,
        MAX_TRIGGER_FIRES_PER_WINDOW - (schedule?.totalTriggerCount || 0),
      ),
      triggerCooldownMs: GLOBAL_TRIGGER_COOLDOWN_MS,
      lastTriggerAt: schedule?.lastTriggerAt || null,
      entryBudgetUsd: TRIGGER_BUDGET_USD,
      minimumWinProbability: MINIMUM_WIN_PROBABILITY,
      minTriggerAsk: MIN_TRIGGER_ASK,
      maxSweepAsk: MAX_SWEEP_ASK,
      activeEntryThreshold: activeThreshold,
      triggerStates: schedule?.triggerStates || Object.fromEntries(SIDES.map(side => [side, {
        armed: true, triggerCount: 0, lastTriggeredAt: null, lastTriggerId: null,
      }])),
      momentumProjection: projection,
      signalSides: SIDES.filter((side) => schedule?.signals?.[side]),
      signals: schedule?.signals || { UP: null, DOWN: null },
      selectedSide: schedule?.selectedSide || null,
      signalFinalized: Boolean(schedule?.signalFinalized),
      indicator: schedule?.indicator || null,
      priceToBeat: this.openingReferences.get(Number(market.start))?.price ?? null,
      priceToBeatSource: this.openingReferences.get(Number(market.start))?.source ?? null,
      priceToBeatError: this.openingReferenceErrors.get(Number(market.start)) || null,
      nextEntryShares: estimatedSharesAtBestAsk,
      nextStakeUsd,
      entryAttempts: schedule?.attempts || [],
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
          entrySecond: trade.slotSecond,
          triggerId: trade.triggerId,
          triggerThreshold: trade.triggerThreshold,
          totalCost: trade.totalCost,
        })),
    } : null;
    return {
      ...base,
      mode: 'PAPER',
      strategy: STRATEGY,
      model: {
        status: schedule?.indicator?.status || (market ? 'WAITING' : 'WAITING'),
        type: 'Unvalidated BTC tick-momentum projection against Polymarket price-to-beat',
        direction: nextSide,
        upProbability: schedule?.indicator?.upProbability ?? null,
        downProbability: schedule?.indicator?.downProbability ?? null,
        momentumProjection: projection,
        sideScores: {
          UP: schedule?.indicator?.upScore ?? null,
          DOWN: schedule?.indicator?.downScore ?? null,
        },
        confidence: schedule?.indicator?.confidence ?? null,
        conservativeUpProbability: schedule?.indicator?.conservativeUpProbability ?? null,
        conservativeDownProbability: schedule?.indicator?.conservativeDownProbability ?? null,
        minimumWinProbability: MINIMUM_WIN_PROBABILITY,
        source: 'Polymarket Chainlink price-to-beat reference + Binance BTCUSDT movement proxy',
        reason: record.decision?.reason || 'Waiting for the current Polymarket CLOB market and Binance indicator inputs.',
      },
      feed: {
        source: 'Polymarket CLOB books + Binance BTCUSDT aggregate trades and one-minute klines',
        btcPriceFeed: 'BINANCE_SPOT_MOVEMENT_PROXY',
        indicator: this.indicator.snapshot?.() || null,
        startError: this.indicatorStartError,
      },
      marketStream: this.clobQuoteWebSocket,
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
ClobDipStrategyBot.MINIMUM_SIDE_PROBABILITY = MINIMUM_SIDE_PROBABILITY;
ClobDipStrategyBot.MINIMUM_WIN_PROBABILITY = MINIMUM_WIN_PROBABILITY;

module.exports = ClobDipStrategyBot;
