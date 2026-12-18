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
  version: 6,
  name: 'BTC 5m · weighted BTC direction indicator',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  maxEntriesPerWindow: 1,
  shadowEntriesPerWindow: 2,
  shadowEntryRule: 'Track the second and third distinct directional signals (candidate-side changes) as independent paper-only entries; they never affect the main account.',
  riskBudgetPercent: 0.025,
  maximumBuyPrice: 0.99,
  modelUncertaintyHaircut: 0.05,
  minimumNetEdge: 0,
  entryRule: 'A confirmed directional indicator signal triggers one entry per window. On the next fresh CLOB book snapshot, buy only ask levels where the conservative side-probability estimate (after a 5-point uncertainty haircut) exceeds the ask plus actual fees. Sweep eligible asks up to $0.99 and cap total spend including fees at 2.5% of paper equity.',
  execution: 'Use public Binance BTCUSDT aggregate trades and one-minute klines as explicitly labeled spot proxies for the directional signal. Confirm paper execution against the next fresh Polymarket CLOB book snapshot. At each visible ask level, require conservative probability after the 5-point haircut to exceed price plus actual fees; sweep eligible levels only, up to $0.99, within the 2.5% paper-equity budget including fees, never above available cash. No live orders.',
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
  conservativeProbability,
  maxStakeUsd = cash,
) {
  const fees = feeSchedule(market);
  if (!book || !fees || !Number.isFinite(cash) || cash <= 0
    || !Number.isFinite(conservativeProbability)
    || !Number.isFinite(maxStakeUsd) || maxStakeUsd <= 0) return null;
  const spendingLimit = Math.min(cash, maxStakeUsd);

  let shares = 0;
  let cost = 0;
  let totalFees = 0;
  let minimumExpectedEdge = Infinity;
  const fills = [];
  for (const level of book.asks || []) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!Number.isFinite(price) || price <= 0 || price > STRATEGY.maximumBuyPrice
      || !Number.isFinite(depth) || depth <= 0) {
      continue;
    }
    const perShareFee = unitFee(price, fees);
    const expectedEdge = conservativeProbability - price - perShareFee;
    if (expectedEdge <= STRATEGY.minimumNetEdge) continue;
    const roundingBuffer = fees.rate > 0 ? 0.00001 : 0;
    const remainingBudget = spendingLimit - cost - totalFees - roundingBuffer;
    const affordableShares = Math.floor(
      (Math.max(0, remainingBudget) / (price + perShareFee)) * 1_000_000,
    ) / 1_000_000;
    const quantity = Math.floor(Math.min(affordableShares, depth) * 1_000_000) / 1_000_000;
    if (quantity <= EPS) continue;
    const fee = Number((quantity * perShareFee).toFixed(5));
    fills.push({ price, shares: quantity, fee, expectedEdge });
    shares += quantity;
    cost += quantity * price;
    totalFees += fee;
    minimumExpectedEdge = Math.min(minimumExpectedEdge, expectedEdge);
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
    this.shadowSequence = 0;
    this.shadowPositions = [];
    this.shadowHistory = [];
    this.lastShadowSettlement = 0;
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
        signalCount: 0,
        lastSignalSide: null,
        shadowSignals: [],
        pendingEntry: null,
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

  riskBudgetFor(account, now) {
    const summary = super.account('5m', now);
    const hasMarkedEquity = typeof summary.equity === 'number'
      && Number.isFinite(summary.equity);
    const equityBasis = hasMarkedEquity ? summary.equity : Number(summary.settledBalance);
    const safeEquityBasis = Number.isFinite(equityBasis) ? Math.max(0, equityBasis) : 0;
    return {
      amount: Math.min(Math.max(0, Number(account.cash) || 0), safeEquityBasis * STRATEGY.riskBudgetPercent),
      equityBasis: safeEquityBasis,
      basisType: hasMarkedEquity ? 'MARKED_EQUITY' : 'SETTLED_BALANCE',
    };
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

  attemptEntry(record, market, schedule, signal, now) {
    let pendingEntry = schedule.pendingEntry;
    if (!pendingEntry) {
      const triggerQuote = this.freshQuote(record, market, signal.side, now)
        ? record.quotes[signal.side]
        : null;
      pendingEntry = schedule.pendingEntry = {
        side: signal.side,
        signal: { ...signal },
        triggeredAt: now,
        triggerQuoteUpdatedAt: triggerQuote?.updatedAt ?? now,
        signalPrice: triggerQuote?.bestAsk ?? null,
      };
      this.dirty = true;
      const reason = `Signal confirmed for ${signal.side}; waiting for the next fresh CLOB book snapshot to confirm the sweep fill.`;
      schedule.attempts.last = {
        status: 'WAITING_FOR_NEXT_BOOK',
        at: now,
        side: signal.side,
        signalAt: signal.at,
        triggerQuoteUpdatedAt: pendingEntry.triggerQuoteUpdatedAt,
        reason,
      };
      this.recordDecision(record, 'WAITING_FOR_NEXT_BOOK', reason, {
        side: signal.side,
        indicator: signal,
      });
      return;
    }

    signal = pendingEntry.signal;
    const side = pendingEntry.side;
    if (!this.freshQuote(record, market, side, now)) {
      const reason = `Signal is pending; waiting for a fresh ${side} CLOB book snapshot before sizing the sweep.`;
      schedule.attempts.last = { status: 'WAITING_FOR_NEXT_BOOK', at: now, side, reason };
      this.recordDecision(record, 'WAITING_FOR_NEXT_BOOK', reason, {
        side, indicator: signal,
      });
      return;
    }

    const quoteNow = record.quotes[side];
    const ask = Number(quoteNow.bestAsk);
    if (!(quoteNow.updatedAt > Number(pendingEntry.triggerQuoteUpdatedAt))) {
      const reason = `Signal is pending; waiting for the next ${side} CLOB book tick to confirm executable prices.`;
      schedule.attempts.last = {
        status: 'WAITING_FOR_NEXT_BOOK',
        at: now,
        side,
        ask,
        triggerQuoteUpdatedAt: pendingEntry.triggerQuoteUpdatedAt,
        currentQuoteUpdatedAt: quoteNow.updatedAt,
        reason,
      };
      this.recordDecision(record, 'WAITING_FOR_NEXT_BOOK', reason, {
        side, ask, indicator: signal,
      });
      return;
    }

    const account = this.accounts['5m'];
    const availableBook = this.entryBook(record, market, side);
    const risk = this.riskBudgetFor(account, now);
    const riskBudget = risk.amount;
    const fees = feeSchedule(market);
    signal.bestAsk = ask;
    const conservativeProbability = Math.min(
      1,
      Math.max(0, Number(signal.sideProbability) - STRATEGY.modelUncertaintyHaircut),
    );

    if (!fees) {
      const reason = 'The current Polymarket fee schedule is unavailable; the signal remains pending until fees can be calculated.';
      schedule.attempts.last = { status: 'WAITING_FOR_FEES', at: now, side, ask, reason };
      this.recordDecision(record, 'WAIT', reason, { side, ask, indicator: signal, riskBudget });
      return;
    }

    const bestAskFee = ask > 0 ? unitFee(ask, fees) : null;
    const bestAskEdge = bestAskFee == null ? null : conservativeProbability - ask - bestAskFee;
    signal.conservativeProbability = conservativeProbability;
    signal.expectedEdge = bestAskEdge;
    if (!(ask > 0) || !(bestAskEdge > STRATEGY.minimumNetEdge)) {
      const reason = `Waiting: conservative ${side} probability ${(conservativeProbability * 100).toFixed(1)}% does not exceed the $${ask.toFixed(3)} ask plus actual fees. The signal stays active for the next fresh book.`;
      pendingEntry.triggerQuoteUpdatedAt = quoteNow.updatedAt;
      schedule.attempts.last = {
        status: 'WAITING_FOR_EDGE',
        at: now,
        side,
        ask,
        expectedEdge: bestAskEdge,
        conservativeProbability,
        reason,
      };
      this.recordDecision(record, 'WAITING_FOR_EDGE', reason, {
        side, ask, expectedEdge: bestAskEdge, conservativeProbability, indicator: signal, riskBudget,
      });
      return;
    }

    const plan = buildBuyPlan(
      availableBook, market, account.cash, conservativeProbability, riskBudget,
    );
    if (!plan) {
      const reason = `Signal remains pending until ${side} has eligible ask depth at or below $${STRATEGY.maximumBuyPrice.toFixed(2)} within the $${riskBudget.toFixed(2)} equity-based total-cost cap.`;
      schedule.attempts.last = { status: 'WAITING_FOR_DEPTH', at: now, side, ask, reason };
      this.recordDecision(record, 'WAITING_FOR_DEPTH', reason, {
        side, ask, riskBudget, indicator: signal,
      });
      return;
    }
    const position = {
      id: `btc-indicator-${market.start}-${Math.floor((now - Number(market.start)) / 1000)}-${side}-${++this.tradeSequence}`,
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
      conservativeProbability,
      expectedEdge: plan.expectedEdge,
      proceeds: 0,
      payout: 0,
      sales: [],
      fills: plan.fills,
      openedAt: now,
      mark: null,
      signalAt: signal.at,
      signalPrice: pendingEntry.signalPrice ?? ask,
      signalProbability: signal.sideProbability,
      signalConfidence: signal.confidence,
      signalReason: signal.reason,
      stakePercent: STRATEGY.riskBudgetPercent,
      riskBudget,
      riskEquityBasis: risk.equityBasis,
      riskBudgetBasis: risk.basisType,
      entryReason: 'Directional signal triggered a next-book paper sweep of asks with positive conservative edge after actual fees, capped at $0.99 and 2.5% of paper equity including fees.',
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

    const reason = `Swept ${plan.shares} ${side} shares at a $${plan.entryPrice.toFixed(3)} average ask; conservative probability ${(conservativeProbability * 100).toFixed(1)}% exceeded ask plus fees.`;
    schedule.attempts.last = {
      status: 'TRADED',
      at: now,
      side,
      ask,
      shares: plan.shares,
      averageEntryPrice: plan.entryPrice,
      fees: plan.fees,
      expectedEdge: plan.expectedEdge,
      conservativeProbability,
      riskBudget,
      riskEquityBasis: risk.equityBasis,
      positionId: position.id,
      reason,
    };
    schedule.selectedSide = side;
    schedule.signalFinalized = true;
    schedule.entryUsed = true;
    schedule.pendingEntry = null;
    schedule.signals = { UP: null, DOWN: null, [side]: { ...signal } };
    this.dirty = true;
    this.recordDecision(record, 'TRADED', reason, {
      side, ask, shares: plan.shares, averageEntryPrice: plan.entryPrice,
      fees: plan.fees,
      expectedEdge: plan.expectedEdge,
      conservativeProbability,
      riskEquityBasis: risk.equityBasis,
      riskBudget, slotIndex: null, slotSecond: position.slotSecond,
      positionId: position.id, indicator: signal,
    });
    this.log(`${side}: swept ${plan.shares.toFixed(4)} paper shares at a $${plan.entryPrice.toFixed(4)} average ask plus $${plan.fees.toFixed(4)} fees; conservative edge ${(plan.expectedEdge * 100).toFixed(2)}¢; equity-based total-cost cap $${riskBudget.toFixed(2)}.`);
  }

  trackDirectionalSignal(record, market, schedule, signal, now) {
    if (signal.status !== 'SIGNAL' || !SIDES.includes(signal.side)) return;

    if (!schedule.lastSignalSide) {
      schedule.lastSignalSide = signal.side;
      schedule.signalCount = 1;
      this.dirty = true;
      return;
    }
    if (schedule.lastSignalSide === signal.side) return;

    schedule.lastSignalSide = signal.side;
    schedule.signalCount = (Number(schedule.signalCount) || 1) + 1;
    this.dirty = true;
    if (schedule.signalCount === 2 || schedule.signalCount === 3) {
      this.attemptShadowEntry(record, market, schedule, signal, schedule.signalCount, now);
    }
  }

  attemptShadowEntry(record, market, schedule, signal, signalNumber, now) {
    const side = signal.side;
    const shadow = {
      id: `shadow-${market.start}-${signalNumber}-${++this.shadowSequence}`,
      signalNumber,
      side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      signalAt: now,
      signalConfidence: signal.confidence,
      signalProbability: Number(signal.sideProbability),
      status: 'NO_ENTRY',
      reason: '',
    };
    schedule.shadowSignals.push(shadow);

    const quoteNow = this.freshQuote(record, market, side, now)
      ? record.quotes[side]
      : null;
    const riskBudget = this.riskBudgetFor(this.accounts['5m'], now);
    Object.assign(shadow, {
      status: 'PENDING',
      reason: `Signal ${signalNumber} is pending the next fresh CLOB book; only asks below conservative probability after fees qualify, up to $0.99 and within 2.5% of paper equity.`,
      tokenId: market.tokens[side],
      riskBudget: riskBudget.amount,
      riskEquityBasis: riskBudget.equityBasis,
      riskBudgetBasis: riskBudget.basisType,
      triggerQuoteUpdatedAt: quoteNow?.updatedAt ?? now,
    });
    this.dirty = true;
  }

  confirmPendingShadowEntries(record, market, schedule, now) {
    for (const shadow of schedule.shadowSignals || []) {
      if (shadow.status !== 'PENDING') continue;
      const side = shadow.side;
      if (!this.freshQuote(record, market, side, now)) continue;
      const quoteNow = record.quotes[side];
      if (!(quoteNow.updatedAt > Number(shadow.triggerQuoteUpdatedAt))) continue;
      const fees = feeSchedule(market);
      if (!fees) {
        shadow.reason = 'Waiting for the current Polymarket fee schedule before confirming the paper fill.';
        continue;
      }
      const risk = this.riskBudgetFor(this.accounts['5m'], now);
      const riskBudget = risk.amount;
      const conservativeProbability = Math.min(
        1,
        Math.max(0, Number(shadow.signalProbability) - STRATEGY.modelUncertaintyHaircut),
      );
      const bestAsk = Number(quoteNow.bestAsk);
      const bestAskFee = bestAsk > 0 ? unitFee(bestAsk, fees) : null;
      const bestAskEdge = bestAskFee == null
        ? null
        : conservativeProbability - bestAsk - bestAskFee;
      const plan = buildBuyPlan(
        quoteNow, market, this.accounts['5m'].cash, conservativeProbability, riskBudget,
      );
      if (!plan) {
        shadow.triggerQuoteUpdatedAt = quoteNow.updatedAt;
        shadow.reason = bestAskEdge > STRATEGY.minimumNetEdge
          ? `Waiting for eligible ask depth at or below $${STRATEGY.maximumBuyPrice.toFixed(2)} within the 2.5% spend cap.`
          : 'Waiting for conservative probability to exceed the current ask plus actual fees.';
        continue;
      }
      Object.assign(shadow, {
        status: 'OPEN',
        reason: `Confirmed on the next fresh CLOB book; main account and cash unchanged.`,
        conservativeProbability,
        expectedEdge: plan.expectedEdge,
        riskEquityBasis: risk.equityBasis,
        riskBudgetBasis: risk.basisType,
        shares: plan.shares,
        initialShares: plan.shares,
        cost: plan.cost,
        totalCost: plan.totalCost,
        entryPrice: plan.entryPrice,
        feeRate: plan.feeRate,
        feeExponent: plan.feeExponent,
        entryFees: plan.fees,
        fees: plan.fees,
        exitFees: 0,
        payout: 0,
        fills: plan.fills,
        openedAt: now,
        riskBudget,
        mark: this.mark({
          ...shadow,
          shares: plan.shares,
          feeRate: plan.feeRate,
          feeExponent: plan.feeExponent,
        }, quoteNow, now),
      });
      this.shadowPositions.unshift(shadow);
      this.dirty = true;
      this.log(`Shadow #${shadow.signalNumber} ${side}: swept ${plan.shares.toFixed(4)} paper shares at $${plan.entryPrice.toFixed(4)}; main account unchanged.`);
    }
    this.dirty = true;
  }

  async settle(now) {
    await super.settle(now);
    if (now - this.lastShadowSettlement < 10_000) return;
    this.lastShadowSettlement = now;

    const marketCache = new Map();
    for (const position of [...this.shadowPositions]) {
      if (now < position.windowEnd) continue;
      position.status = 'AWAITING_RESOLUTION';
      position.mark = null;
      try {
        let market = marketCache.get(String(position.marketId));
        if (!market) {
          market = await this.data.getMarket(position.marketId);
          if (String(market.id) !== String(position.marketId)) {
            throw new Error('Shadow resolution market mismatch');
          }
          marketCache.set(String(position.marketId), market);
        }
        const winner = this.data.resolvedWinner(market);
        if (!winner) continue;

        const payout = winner === position.side ? position.initialShares : 0;
        position.closedAt = this.now();
        position.winner = winner;
        position.payout = payout;
        position.pnl = payout - position.cost - position.entryFees;
        position.exitPrice = winner === position.side ? 1 : 0;
        position.status = 'RESOLVED';
        position.shares = position.initialShares;
        this.shadowPositions = this.shadowPositions.filter(item => item.id !== position.id);
        this.shadowHistory.unshift(position);
        this.shadowHistory = this.shadowHistory.slice(0, 2000);
        for (const schedule of Object.values(this.windowSchedules)) {
          const row = schedule.shadowSignals?.find(item => item.id === position.id);
          if (row) Object.assign(row, {
            status: 'RESOLVED',
            winner,
            pnl: position.pnl,
            closedAt: position.closedAt,
          });
        }
        this.dirty = true;
        this.log(`Shadow #${position.signalNumber} ${position.side} resolved ${winner}: ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)}; main account unchanged.`);
      } catch (error) {
        this.lastError = `Shadow resolution: ${error.message}`;
      }
    }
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
    this.trackDirectionalSignal(record, market, schedule, indicator, now);
    this.confirmPendingShadowEntries(record, market, schedule, now);
    for (const position of this.shadowPositions) {
      if (Number(position.windowStart) !== Number(market.start)) continue;
      position.mark = this.mark(position, record.quotes[position.side], now);
    }

    const hasWindowTrade = [...this.accounts['5m'].positions, ...this.accounts['5m'].history]
      .some(trade => Number(trade.windowStart) === Number(market.start));
    if (schedule.entryUsed || hasWindowTrade) {
      schedule.entryUsed = true;
      this.recordDecision(record, 'ENTRY_USED', 'This window already has its one permitted indicator entry.', { indicator });
      return;
    }

    if (schedule.pendingEntry) {
      this.attemptEntry(record, market, schedule, schedule.pendingEntry.signal, now);
      return;
    }

    if (indicator.status !== 'SIGNAL' || !SIDES.includes(indicator.side)) {
      const action = indicator.status === 'NO_SIGNAL' ? 'NO_SIGNAL' : 'WAIT';
      this.recordDecision(record, action, indicator.reason || 'Waiting for an eligible BTC indicator signal.', {
        indicator,
      });
      return;
    }

    schedule.signals = { UP: null, DOWN: null, [indicator.side]: { ...indicator } };
    this.attemptEntry(record, market, schedule, indicator, now);
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.shadowSequence = 0;
    this.shadowPositions = [];
    this.shadowHistory = [];
    this.lastShadowSettlement = 0;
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
       || ![1, 2, 3, 4, 5, STRATEGY.version].includes(Number(saved?.strategyVersion))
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
    this.shadowSequence = Number(saved.shadowSequence) || 0;
    this.shadowPositions = Array.isArray(saved.shadowPositions) ? saved.shadowPositions : [];
    this.shadowHistory = Array.isArray(saved.shadowHistory) ? saved.shadowHistory : [];
    this.lastShadowSettlement = 0;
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
        signalCount: Math.max(0, Number(schedule.signalCount) || 0),
        lastSignalSide: SIDES.includes(schedule.lastSignalSide) ? schedule.lastSignalSide : null,
        shadowSignals: Array.isArray(schedule.shadowSignals) ? schedule.shadowSignals : [],
        pendingEntry: schedule.pendingEntry?.signal && SIDES.includes(schedule.pendingEntry.side)
          ? schedule.pendingEntry
          : null,
        attempts: {},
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
    this.shadowSequence = Number(saved.shadowSequence) || 0;
    this.shadowPositions = Array.isArray(saved.shadowPositions) ? saved.shadowPositions : [];
    this.shadowHistory = Array.isArray(saved.shadowHistory) ? saved.shadowHistory : [];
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
      shadowSequence: this.shadowSequence,
      shadowPositions: this.shadowPositions,
      shadowHistory: this.shadowHistory,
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
    const nextRisk = schedule?.entryUsed ? null : this.riskBudgetFor(account, now);
    const nextStakeUsd = nextRisk?.amount ?? null;
    const nextSide = schedule?.pendingEntry?.side
      || schedule?.indicator?.side
      || schedule?.indicator?.candidateSide;
    const nextQuote = nextSide && market && this.freshQuote(record, market, nextSide, now)
      ? record.quotes[nextSide] : null;
    const nextFees = market ? feeSchedule(market) : null;
    const nextAsk = Number(nextQuote?.bestAsk);
    const nextUnitFee = nextFees && nextAsk > 0 ? unitFee(nextAsk, nextFees) : null;
    const nextSignal = schedule?.pendingEntry?.signal || schedule?.indicator;
    const nextConservativeProbability = Number(nextSignal?.sideProbability) - STRATEGY.modelUncertaintyHaircut;
    const nextAskEdge = nextUnitFee == null
      ? null
      : nextConservativeProbability - nextAsk - nextUnitFee;
    const estimatedSharesAtBestAsk = nextStakeUsd != null && nextUnitFee != null
      && nextAskEdge > STRATEGY.minimumNetEdge
      ? Math.floor((nextStakeUsd / (nextAsk + nextUnitFee)) * 1_000_000) / 1_000_000
      : null;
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
      evaluationMode: 'Every fresh Binance trade tick and CLOB book refresh',
      maximumEntriesPerWindow: STRATEGY.maxEntriesPerWindow,
      maximumBuyPrice: STRATEGY.maximumBuyPrice,
      signalSides: SIDES.filter((side) => schedule?.signals?.[side]),
      signals: schedule?.signals || { UP: null, DOWN: null },
      selectedSide: schedule?.selectedSide || null,
      signalFinalized: Boolean(schedule?.signalFinalized),
      pendingEntry: schedule?.pendingEntry ? {
        side: schedule.pendingEntry.side,
        triggeredAt: schedule.pendingEntry.triggeredAt,
        signalPrice: schedule.pendingEntry.signalPrice,
      } : null,
      signalCount: Number(schedule?.signalCount) || 0,
      lastSignalSide: schedule?.lastSignalSide || null,
      shadowSignals: (schedule?.shadowSignals || []).map(shadow => ({
        ...shadow,
        unrealizedPnl: shadow.status === 'OPEN' && shadow.mark?.value != null
          ? shadow.mark.value - shadow.cost - shadow.entryFees
          : null,
      })),
      indicator: schedule?.indicator || null,
      nextEntryShares: estimatedSharesAtBestAsk,
      nextStakeUsd,
      riskBudgetPercent: STRATEGY.riskBudgetPercent,
      riskEquityBasis: nextRisk?.equityBasis ?? null,
      riskBudgetBasis: nextRisk?.basisType ?? null,
      conservativeProbability: Number.isFinite(nextConservativeProbability)
        ? nextConservativeProbability : null,
      entryAttempts: schedule?.attempts || {},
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
      shadowTesting: {
        summary: {
        totalSettled: this.shadowHistory.length,
          wins: this.shadowHistory.filter(position => position.pnl > 0).length,
          losses: this.shadowHistory.filter(position => position.pnl < 0).length,
          realizedPnl: this.shadowHistory.reduce((total, position) => total + (Number(position.pnl) || 0), 0),
        },
        currentWindowSignals: schedule?.shadowSignals || [],
        openPositions: this.shadowPositions.map(position => ({
          ...position,
          unrealizedPnl: position.mark?.value == null
            ? null
            : position.mark.value - position.cost - position.entryFees,
        })),
        recentHistory: this.shadowHistory.slice(0, 8),
      },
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
