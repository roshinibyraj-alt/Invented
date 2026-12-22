'use strict';

const ClobDipStrategyBot = require('./clob-dip-strategy-bot');
const { MINIMUM_SIDE_PROBABILITY } = require('./clob-btc-directional-indicator');

const STARTING_CAPITAL = 20_000;
const RESET_REQUEST_ID = 'invented-btc5m-flat-300-paper-history-reset-20261222-v1';
const MIN_NET_EDGE = 0.05;
const REARM_NET_EDGE = 0.025;
const SIDE_REENTRY_COOLDOWN_MS = 15_000;
const FIXED_SHARES_PER_TRIGGER = 300;
const MAX_ENTRY_EQUITY_FRACTION = 0.02;
const MAX_WINDOW_EQUITY_FRACTION = 0.05;
const MIN_ENTRY_PRICE = 0.25;
const EXIT_MOVE = 0.15;
const MAX_OPEN_POSITIONS = 1;
const TRAILING_COOLDOWN_MS = 15_000;
const WINDOW_CUTOFF_SECONDS = 180;
const PREVIOUS_STRATEGY_ID = ClobDipStrategyBot.STRATEGY.id;
const PREVIOUS_STRATEGY_IDS = Object.freeze([
  PREVIOUS_STRATEGY_ID,
  ...ClobDipStrategyBot.PREVIOUS_STRATEGY_IDS,
]);
const EPS = 1e-7;
const SIDES = ['UP', 'DOWN'];
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-fair-value-edge-v2',
  name: 'BTC 5m · adaptive fair-value edge',
  mode: 'PAPER',
  liveTradingEnabled: false,
  version: 8,
  timeframes: Object.freeze(['5m']),
  windowDurationMs: 5 * 60_000,
  startingCapital: STARTING_CAPITAL,
  minimumNetEdge: MIN_NET_EDGE,
  rearmNetEdge: REARM_NET_EDGE,
  sideReentryCooldownMs: SIDE_REENTRY_COOLDOWN_MS,
  sharesPerTrigger: FIXED_SHARES_PER_TRIGGER,
  maxOpenPositions: MAX_OPEN_POSITIONS,
  sellOnlyAtNonLoss: true,
  maxStakePerEntryPct: MAX_ENTRY_EQUITY_FRACTION,
  maxStakePerWindowPct: MAX_WINDOW_EQUITY_FRACTION,
  minimumEntryPrice: MIN_ENTRY_PRICE,
  takeProfitActivationMove: EXIT_MOVE,
  trailingDistance: EXIT_MOVE,
  trailingCooldownMs: TRAILING_COOLDOWN_MS,
  windowCutoffSeconds: WINDOW_CUTOFF_SECONDS,
  entryRule: 'Recalculate both sides on each fresh Binance BTC tick and Polymarket CLOB update. Never enter below a $0.25 best ask. Enter only when the conservative settlement estimate exceeds the executable ask plus taker fee by at least 5¢ per share. Keep at most one open position across all windows; do not open another until the current position is profitably closed or settled. Rearm a side after its edge falls below 2.5¢, then wait at least 15 seconds before another entry on that side.',
  sizing: 'Request a flat 300 shares for every qualifying trigger. Keep the existing maximum spend of 2% of settled equity per entry and 5% cumulative spend per five-minute window; skip rather than reduce size if 300 shares cannot fit the caps, available cash, fees, or visible edge-qualified ask depth. No Kelly sizing, compounding, or loss-chasing.',
  execution: 'Paper-only taker simulation against fresh visible asks and current Polymarket fees. Use only ask levels that individually retain at least the minimum net edge. There is no wallet signing or live order submission.',
  exitRule: 'Never sell below the per-share break-even price after entry and exit fees. The profit trail activates after a 15-second cooldown and a $0.15 rise from entry, then follows $0.15 below the post-cooldown peak; if triggered below break-even, wait until a profitable sale is available. Model-value exits also require net proceeds at or above break-even. At three minutes after window open, stop new entries but hold any unsold position for a profitable exit or official settlement. A resolved position can still lose at settlement.',
  warning: 'This is an uncalibrated paper model, not a profitability claim. No-loss selling does not prevent losses at official settlement, and a position awaiting settlement blocks all new entries. Binance is a spot proxy rather than Chainlink settlement data.',
});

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

function buildEdgeBuyPlan(
  book, market, cash, budgetUsd, probability,
  minEdge = MIN_NET_EDGE, minEntryPrice = MIN_ENTRY_PRICE,
  requestedShares = FIXED_SHARES_PER_TRIGGER,
) {
  const fees = feeSchedule(market);
  if (!book || !fees || !(cash > 0) || !(budgetUsd > 0)
    || !Number.isFinite(probability) || probability < 0 || probability > 1
    || !(requestedShares > 0)) return null;
  const spendingLimit = Math.min(cash, budgetUsd);
  let shares = 0;
  let remainingShares = requestedShares;
  let cost = 0;
  let totalFees = 0;
  const fills = [];
  const asks = [...(book.asks || [])].sort((a, b) => Number(a.price) - Number(b.price));
  for (const level of asks) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!(price > 0 && price < 1) || !(depth > 0)) continue;
    if (price < minEntryPrice) continue;
    const perShareFee = unitFee(price, fees);
    if (probability - price - perShareFee + EPS < minEdge) break;
    const roundingBuffer = fees.rate > 0 ? 0.00001 : 0;
    const affordable = Math.max(0, spendingLimit - cost - totalFees - roundingBuffer)
      / (price + perShareFee);
    const quantity = Math.floor(Math.min(remainingShares, affordable, depth) * 1_000_000) / 1_000_000;
    if (quantity <= EPS) continue;
    const fee = Number((quantity * perShareFee).toFixed(5));
    fills.push({ price, shares: quantity, fee });
    shares += quantity;
    remainingShares -= quantity;
    cost += price * quantity;
    totalFees += fee;
    if (remainingShares <= EPS) break;
  }
  if (shares <= EPS || remainingShares > EPS || cost + totalFees > spendingLimit + EPS) return null;
  return {
    shares,
    requestedShares,
    cost: Number(cost.toFixed(6)),
    fees: Number(totalFees.toFixed(5)),
    totalCost: Number((cost + totalFees).toFixed(5)),
    entryPrice: cost / shares,
    fills,
    feeRate: fees.rate,
    feeExponent: fees.exponent,
    probability,
    minimumNetEdge: minEdge,
    averageNetCostPerShare: (cost + totalFees) / shares,
  };
}

function minimumNetProceedsPerShare(position) {
  const shares = Number(position?.initialShares || position?.shares);
  const cost = Number(position?.cost);
  const entryFees = Number(position?.entryFees);
  if (!(shares > EPS) || !Number.isFinite(cost) || !Number.isFinite(entryFees)) return Infinity;
  return (cost + entryFees) / shares;
}

function minimumProfitableBid(position, market) {
  const fees = feeSchedule(market);
  const minimumNetPerShare = minimumNetProceedsPerShare(position);
  if (!fees || !Number.isFinite(minimumNetPerShare)
    || 1 - unitFee(1, fees) + EPS < minimumNetPerShare) return null;

  let low = 0;
  let high = 1;
  for (let iteration = 0; iteration < 48; iteration += 1) {
    const midpoint = (low + high) / 2;
    if (midpoint - unitFee(midpoint, fees) + EPS >= minimumNetPerShare) high = midpoint;
    else low = midpoint;
  }
  let tickPrice = Math.ceil((high - EPS) * 100) / 100;
  while (tickPrice <= 1 + EPS
    && tickPrice - unitFee(tickPrice, fees) + EPS < minimumNetPerShare) {
    tickPrice += 0.01;
  }
  return tickPrice <= 1 + EPS ? Number(Math.min(1, tickPrice).toFixed(2)) : null;
}

function buildSellPlan(book, market, quantity, minimumNetPerShare = -Infinity) {
  const fees = feeSchedule(market);
  if (!book || !fees || !(quantity > EPS)) return null;
  let remaining = quantity;
  let sold = 0;
  let grossProceeds = 0;
  let totalFees = 0;
  const fills = [];
  const bids = [...(book.bids || [])].sort((a, b) => Number(b.price) - Number(a.price));
  for (const level of bids) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!(price > 0 && price < 1) || !(depth > 0)) continue;
    const shares = Math.min(remaining, depth);
    if (shares <= EPS) continue;
    const fee = Number((shares * unitFee(price, fees)).toFixed(5));
    if (price - fee / shares + EPS < minimumNetPerShare) continue;
    fills.push({ price, shares, fee });
    sold += shares;
    grossProceeds += shares * price;
    totalFees += fee;
    remaining -= shares;
    if (remaining <= EPS) break;
  }
  if (sold <= EPS) return null;
  return {
    sold,
    grossProceeds: Number(grossProceeds.toFixed(6)),
    fees: Number(totalFees.toFixed(5)),
    netProceeds: Number((grossProceeds - totalFees).toFixed(5)),
    fills,
    remaining,
  };
}

function settledEquity(account) {
  const realized = (account.history || []).reduce((sum, trade) => sum + (Number(trade.pnl) || 0), 0);
  return Math.max(0, Number(account.initialCapital) + realized);
}

class FairValueEdgeBot extends ClobDipStrategyBot {
  constructor(options = {}) {
    super(options);
    this.strategyActivatedAt = this.now();
    this.records['5m'].exitDepths = {};
    this.historyResetRequestId = RESET_REQUEST_ID;
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': {
      initialCapital: STARTING_CAPITAL,
      cash: STARTING_CAPITAL,
      positions: [],
      history: [],
      equityCurve: [],
    } };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.strategyMigration = null;
    this.records['5m'].entryDepths = {};
    this.records['5m'].exitDepths = {};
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
      reason: 'User-requested paper-history reset for the fair-value edge strategy.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived ${this.ledgerReset.archivedClosed} closed trades and ${this.ledgerReset.archivedOpen} open positions; reset to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  recordDecision(record, action, reason, details = {}) {
    // Decisions are historical snapshots. Never retain references to the
    // mutable schedule edge map or indicator data that changes on later ticks.
    super.recordDecision(record, action, reason, structuredClone(details));
  }

  cooldownState(schedule, now) {
    return Object.fromEntries(SIDES.map(side => {
      const lastTriggeredAt = Number(schedule.triggerStates[side]?.lastTriggeredAt);
      const elapsedMs = Number.isFinite(lastTriggeredAt) && lastTriggeredAt > 0
        ? Math.max(0, now - lastTriggeredAt)
        : SIDE_REENTRY_COOLDOWN_MS;
      const remainingMs = Math.max(0, SIDE_REENTRY_COOLDOWN_MS - elapsedMs);
      return [side, {
        remainingMs: Math.ceil(remainingMs),
        until: remainingMs > 0 ? lastTriggeredAt + SIDE_REENTRY_COOLDOWN_MS : null,
      }];
    }));
  }

  scheduleFor(market) {
    const schedule = super.scheduleFor(market);
    if (!Number.isFinite(Number(schedule.windowEquity))) {
      schedule.windowEquity = settledEquity(this.accounts['5m']);
      schedule.windowBudgetUsd = schedule.windowEquity * MAX_WINDOW_EQUITY_FRACTION;
      schedule.windowSpentUsd = 0;
    }
    schedule.edgeBySide = schedule.edgeBySide || { UP: null, DOWN: null };
    schedule.edgeBySideUpdatedAt = Number.isFinite(Number(schedule.edgeBySideUpdatedAt))
      ? Number(schedule.edgeBySideUpdatedAt) : null;
    schedule.edgeIndicator = schedule.edgeIndicator || null;
    schedule.exitPolicy = STRATEGY.exitRule;
    return schedule;
  }

  currentEdge(indicator, side, ask, market) {
    const probability = Number(side === 'UP'
      ? indicator?.conservativeUpProbability
      : indicator?.conservativeDownProbability);
    const fees = feeSchedule(market);
    if (!Number.isFinite(probability) || !fees || !Number.isFinite(ask)) return null;
    return {
      probability,
      feePerShare: unitFee(ask, fees),
      netEdge: probability - ask - unitFee(ask, fees),
    };
  }

  attemptEntry(record, market, schedule, signal, now, _triggerThreshold, triggerId) {
    const side = signal.side;
    const account = this.accounts['5m'];
    const state = schedule.triggerStates[side];
    if (account.positions.length >= MAX_OPEN_POSITIONS) {
      const held = account.positions[0];
      const reason = `Holding the existing ${held.side} position; this signal is skipped until it is profitably closed or settled.`;
      state.armed = false;
      state.lastTriggerId = triggerId;
      this.dirty = true;
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'ONE_POSITION_LIMIT', at: now, side,
        heldPositionId: held.id, heldSide: held.side,
        requestedShares: FIXED_SHARES_PER_TRIGGER, reason,
      });
      this.recordDecision(record, 'ONE_POSITION_LIMIT', reason, {
        side, heldPositionId: held.id, heldSide: held.side,
        openPositions: account.positions.length, maxOpenPositions: MAX_OPEN_POSITIONS,
        triggerId, indicator: signal, evaluationAt: now,
      });
      return false;
    }
    if (!this.freshQuote(record, market, side, now)) return false;
    const quoteNow = record.quotes[side];
    const ask = Number(quoteNow.bestAsk);
    const edge = this.currentEdge(signal, side, ask, market);
    const equity = settledEquity(account);
    const cooldown = this.cooldownState(schedule, now)[side];
    if (ask < MIN_ENTRY_PRICE) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'ENTRY_PRICE_BELOW_MINIMUM', at: now, side, ask,
        minimumEntryPrice: MIN_ENTRY_PRICE, netEdge: edge?.netEdge ?? null,
      });
      return false;
    }
    if (!edge || edge.netEdge + EPS < MIN_NET_EDGE) return false;
    if (cooldown.remainingMs > 0) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'SIDE_COOLDOWN', at: now, side, ask,
        netEdge: edge.netEdge, cooldownRemainingMs: cooldown.remainingMs,
      });
      return false;
    }

    const entryBudget = equity * MAX_ENTRY_EQUITY_FRACTION;
    const windowRemaining = Math.max(0, schedule.windowBudgetUsd - schedule.windowSpentUsd);
    const budget = Math.min(account.cash, entryBudget, windowRemaining);
    if (!(budget > 0.01)) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'RISK_BUDGET_EXHAUSTED', at: now, side, ask,
        netEdge: edge.netEdge, entryBudget, windowRemaining,
      });
      return false;
    }

    const plan = buildEdgeBuyPlan(
      this.entryBook(record, market, side), market, account.cash, budget, edge.probability,
      MIN_NET_EDGE, MIN_ENTRY_PRICE, FIXED_SHARES_PER_TRIGGER,
    );
    if (!plan) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'FIXED_SIZE_NOT_FILLED', at: now, side, ask,
        netEdge: edge.netEdge, riskBudget: budget,
        requestedShares: FIXED_SHARES_PER_TRIGGER,
        reason: `The full ${FIXED_SHARES_PER_TRIGGER} shares could not fit the exposure cap, available cash, fees, and visible asks that retain the minimum edge.`,
      });
      return false;
    }

    const position = {
      id: `fair-edge-${market.start}-${side}-${++this.tradeSequence}`,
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
      requestedShares: plan.requestedShares,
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
      estimatedWinProbability: edge.probability,
      conservativeWinProbability: edge.probability,
      entryProbability: edge.probability,
      expectedEdge: edge.netEdge,
      entryModel: 'conservative fair probability minus executable ask and market fee',
      probabilityModel: 'Binance spot movement and Polymarket opening reference; not calibrated',
      riskBudget: plan.totalCost,
      stakePercent: equity > 0 ? plan.totalCost / equity : null,
      entryReason: `${side}: estimated settlement probability ${(edge.probability * 100).toFixed(1)}% exceeds average fee-inclusive entry cost ${(plan.averageNetCostPerShare * 100).toFixed(1)}% by ${(edge.netEdge * 100).toFixed(1)} points.`,
      peakBid: null,
      trailingActive: false,
      trailingEligibleAt: now + TRAILING_COOLDOWN_MS,
      trailingCooldownRemainingMs: TRAILING_COOLDOWN_MS,
      stopLossBid: null,
      takeProfitActivationBid: plan.entryPrice + EXIT_MOVE <= 1
        ? plan.entryPrice + EXIT_MOVE : null,
      trailingStopBid: null,
      lastExitEvaluationAt: null,
      slotSecond: Math.floor((now - Number(market.start)) / 1000),
    };

    account.cash -= plan.totalCost;
    account.positions.unshift(position);
    position.mark = this.mark(position, quoteNow, now);
    schedule.windowSpentUsd += plan.totalCost;
    state.armed = false;
    state.triggerCount += 1;
    state.lastTriggeredAt = now;
    state.lastTriggerId = triggerId;
    schedule.totalTriggerCount += 1;
    schedule.lastTriggerAt = now;
    schedule.signals[side] = { ...signal, side, at: now, netEdge: edge.netEdge };
    schedule.edgeBySide[side] = edge.netEdge;
    schedule.edgeBySideUpdatedAt = now;
    schedule.edgeIndicator = structuredClone(signal);
    this.dirty = true;

    this.recordTriggerAttempt(schedule, {
      triggerId, status: 'TRADED', at: now, side, ask, shares: plan.shares,
      averageEntryPrice: plan.entryPrice, totalCost: plan.totalCost,
      riskBudget: plan.totalCost, stakePercent: position.stakePercent,
      estimatedWinProbability: edge.probability, netEdge: edge.netEdge,
      positionId: position.id,
    });
    this.recordDecision(record, 'TRADED', position.entryReason, {
      side, ask, shares: plan.shares, averageEntryPrice: plan.entryPrice,
      totalCost: plan.totalCost, riskBudget: plan.totalCost,
      estimatedWinProbability: edge.probability, netEdge: edge.netEdge,
      positionId: position.id, triggerId, evaluationAt: now,
      indicator: signal, edgeBySide: schedule.edgeBySide,
      cooldownBySide: this.cooldownState(schedule, now),
      sideReentryCooldownMs: SIDE_REENTRY_COOLDOWN_MS,
    });
    this.log(`${side}: bought ${plan.shares.toFixed(4)} paper shares for $${plan.totalCost.toFixed(2)}; fee-adjusted model edge ${(edge.netEdge * 100).toFixed(1)} points.`);
    return true;
  }

  exitBook(record, market, side) {
    const current = record.quotes[side];
    record.exitDepths = record.exitDepths || {};
    let depth = record.exitDepths[side];
    if (!depth || depth.start !== market.start) {
      depth = record.exitDepths[side] = { start: Number(market.start), at: 0, levels: {} };
    }
    if (current.exchangeAt > depth.at) {
      const nextLevels = {};
      for (const level of current.bids || []) {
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
      bids: (current.bids || []).map(level => ({
        ...level,
        size: depth.levels[String(level.price)]?.available || 0,
      })),
    };
  }

  closePosition(position, record, market, now, reason) {
    const account = this.accounts['5m'];
    const sellBook = this.exitBook(record, market, position.side);
    const minNetPerShare = minimumNetProceedsPerShare(position);
    const plan = buildSellPlan(sellBook, market, position.shares, minNetPerShare);
    if (!plan) return false;

    let sold = plan.sold;
    for (const fill of plan.fills) {
      const level = record.exitDepths?.[position.side]?.levels?.[String(fill.price)];
      if (level) level.available = Math.max(0, level.available - fill.shares);
    }
    position.shares = Math.max(0, position.shares - sold);
    position.proceeds = Number((Number(position.proceeds || 0) + plan.netProceeds).toFixed(5));
    position.exitFees = Number((Number(position.exitFees || 0) + plan.fees).toFixed(5));
    position.fees = Number((Number(position.fees || 0) + plan.fees).toFixed(5));
    position.sales = [...(position.sales || []), ...plan.fills.map(fill => ({ ...fill, at: now, reason }))];
    account.cash += plan.netProceeds;
    position.exitReason = reason;
    position.lastExitEvaluationAt = now;
    position.mark = this.mark(position, record.quotes[position.side], now);
    this.dirty = true;

    if (position.shares <= EPS) {
      position.closedAt = now;
      position.status = 'CLOSED_BY_STRATEGY';
      position.pnl = Number((position.proceeds - position.cost - position.entryFees).toFixed(5));
      position.payout = position.proceeds;
      position.exitPrice = (position.proceeds + position.exitFees) / position.initialShares;
      position.shares = position.initialShares;
      position.mark = null;
      account.positions = account.positions.filter(item => item.id !== position.id);
      account.history.unshift(position);
      this.log(`${position.side}: sold position after ${reason}; realized ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)} net.`);
    } else {
      this.log(`${position.side}: sold ${sold.toFixed(4)} of ${position.initialShares.toFixed(4)} shares after ${reason}; ${position.shares.toFixed(4)} remain.`);
    }
    return true;
  }

  managePositions(record, market, schedule, indicator, now) {
    const account = this.accounts['5m'];
    const fees = feeSchedule(market);
    if (!fees) return;
    for (const position of [...account.positions]) {
      if (position.windowStart !== Number(market.start)
        || position.strategyId !== STRATEGY.id
        || !this.freshQuote(record, market, position.side, now)) continue;
      const quoteNow = record.quotes[position.side];
      const bid = Number(quoteNow.bestBid);
      if (!Number.isFinite(bid)) continue;
      let trailingEligibleAt = Number(position.trailingEligibleAt);
      if (!Number.isFinite(trailingEligibleAt)) {
        const openedAt = Number(position.filledAt ?? position.openedAt ?? now);
        trailingEligibleAt = openedAt + TRAILING_COOLDOWN_MS;
        position.trailingEligibleAt = trailingEligibleAt;
        // Older open positions may have accumulated a peak before the cooldown
        // existed. Start their trail from a fresh post-cooldown observation.
        position.peakBid = null;
      }
      position.trailingCooldownRemainingMs = Math.max(0, Math.ceil(trailingEligibleAt - now));
      if (now >= trailingEligibleAt) {
        position.peakBid = Math.max(Number(position.peakBid) || 0, bid);
      }
      const netBid = bid - unitFee(bid, fees);
      const estimated = Number(position.side === 'UP'
        ? indicator?.conservativeUpProbability
        : indicator?.conservativeDownProbability);
      position.stopLossBid = null;
      position.stopLossActive = false;
      position.stopLossCooldownRemainingMs = 0;
      position.takeProfitActivationBid = Number(position.entryPrice) + EXIT_MOVE <= 1
        ? Number(position.entryPrice) + EXIT_MOVE : null;
      position.trailingActive = now >= trailingEligibleAt
        && position.takeProfitActivationBid != null
        && position.peakBid >= position.takeProfitActivationBid;
      position.trailingStopBid = position.trailingActive
        ? Math.max(0, Number(position.peakBid) - EXIT_MOVE)
        : null;
      const minimumNetPerShare = minimumNetProceedsPerShare(position);
      const minimumBid = minimumProfitableBid(position, market);
      position.minimumProfitableBid = minimumBid;
      if (position.trailingActive && bid <= position.trailingStopBid) {
        position.trailingExitPending = true;
      }
      const canSellWithoutLoss = netBid + EPS >= minimumNetPerShare;
      let reason = null;
      if (position.trailingExitPending && canSellWithoutLoss) {
        reason = 'profitable trailing exit';
      } else if (canSellWithoutLoss && Number.isFinite(estimated) && netBid >= estimated - 0.01) {
        reason = 'profitable model-value exit';
      }
      if (reason) this.closePosition(position, record, market, now, reason);
      position.lastExitEvaluationAt = now;
    }
    schedule.exitPolicy = STRATEGY.exitRule;
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)
      || now >= Number(market.end) || market.raw?.closed || market.raw?.acceptingOrders === false) {
      if (record) this.recordDecision(record, 'WAIT', 'Waiting for the active BTC five-minute market.');
      return;
    }
    if (Number(market.start) < this.strategyActivatedAt) {
      this.recordDecision(record, 'WAIT', 'This window opened before the new strategy; entries start next window.');
      return;
    }

    const schedule = this.scheduleFor(market);
    const indicator = this.captureIndicator(schedule, market, now);
    const secondsRemaining = Math.max(0, (Number(market.end) - now) / 1000);
    this.managePositions(record, market, schedule, indicator, now);
    const secondsElapsed = Math.max(0, (now - Number(market.start)) / 1000);
    if (secondsElapsed >= WINDOW_CUTOFF_SECONDS) {
      const remaining = this.accounts['5m'].positions;
      const reason = remaining.length
        ? `Three-minute entry cutoff reached; holding the open position until a profitable exit or official settlement.`
        : 'Three-minute entry cutoff reached; no new positions will open this window.';
      this.recordDecision(record, 'WINDOW_CUTOFF', reason, {
        indicator,
        secondsElapsed,
        cutoffSeconds: WINDOW_CUTOFF_SECONDS,
        openPositions: remaining.length,
        maxOpenPositions: MAX_OPEN_POSITIONS,
        evaluationAt: now,
      });
      return;
    }
    const candidates = [];
    const cooldownBySide = this.cooldownState(schedule, now);
    const cooldownBlocked = [];
    const rearmBlocked = [];
    const priceBlocked = [];
    for (const side of SIDES) {
      const state = schedule.triggerStates[side];
      const fresh = this.freshQuote(record, market, side, now);
      const ask = fresh ? Number(record.quotes[side].bestAsk) : NaN;
      const edge = this.currentEdge(indicator, side, ask, market);
      schedule.edgeBySide[side] = edge?.netEdge ?? null;
      if (!edge || edge.netEdge < REARM_NET_EDGE) state.armed = true;
      if (edge && edge.netEdge >= MIN_NET_EDGE && ask < MIN_ENTRY_PRICE && state.armed && fresh) {
        priceBlocked.push({ side, ask, edge });
      } else if (edge && edge.netEdge >= MIN_NET_EDGE && state.armed && fresh) {
        if (cooldownBySide[side].remainingMs > 0) {
          cooldownBlocked.push({ side, ask, edge, remainingMs: cooldownBySide[side].remainingMs });
        } else {
          candidates.push({ side, ask, edge });
        }
      } else if (edge && edge.netEdge >= MIN_NET_EDGE && !state.armed && fresh) {
        rearmBlocked.push({ side, edge });
      }
    }
    schedule.edgeBySideUpdatedAt = now;
    schedule.edgeIndicator = structuredClone(indicator);

    if (!candidates.length) {
      const best = Object.entries(schedule.edgeBySide)
        .filter(([, edge]) => Number.isFinite(edge))
        .sort((a, b) => b[1] - a[1])[0];
      const priceFloor = priceBlocked.sort((a, b) => b.edge.netEdge - a.edge.netEdge)[0];
      const cooldown = cooldownBlocked.sort((a, b) => b.edge.netEdge - a.edge.netEdge)[0];
      const waitingForRearm = rearmBlocked.sort((a, b) => b.edge.netEdge - a.edge.netEdge)[0];
      const heldPosition = this.accounts['5m'].positions[0];
      const reason = heldPosition
        ? `Holding the existing ${heldPosition.side} position; no new position until it is profitably closed or settled.`
        : priceFloor
        ? `${priceFloor.side} best ask is below the $${MIN_ENTRY_PRICE.toFixed(2)} minimum entry price.`
        : cooldown
        ? `${cooldown.side} same-side cooldown; eligible in ${(cooldown.remainingMs / 1000).toFixed(1)}s.`
        : waitingForRearm
          ? `${waitingForRearm.side} trigger already used; its edge must fall below ${(REARM_NET_EDGE * 100).toFixed(1)}¢ before rearming.`
          : !best
            ? indicator?.reason || 'Waiting for fresh market quotes and a usable conservative probability estimate.'
            : `${best[0]} fee-adjusted edge is ${(best[1] * 100).toFixed(1)}¢; needs at least ${(MIN_NET_EDGE * 100).toFixed(0)}¢.`;
      this.recordDecision(record, 'WAIT', reason, {
        indicator, secondsRemaining, edgeBySide: schedule.edgeBySide,
        minimumNetEdge: MIN_NET_EDGE, minimumEntryPrice: MIN_ENTRY_PRICE,
        rearmNetEdge: REARM_NET_EDGE,
        cooldownBySide, sideReentryCooldownMs: SIDE_REENTRY_COOLDOWN_MS, evaluationAt: now,
      });
      return;
    }

    candidates.sort((a, b) => b.edge.netEdge - a.edge.netEdge
      || a.ask - b.ask
      || SIDES.indexOf(a.side) - SIDES.indexOf(b.side));
    for (const candidate of candidates) {
      const state = schedule.triggerStates[candidate.side];
      const triggerId = `${market.start}-${candidate.side}-edge-${state.triggerCount + 1}`;
      const signal = {
        ...indicator,
        side: candidate.side,
        netEdge: candidate.edge.netEdge,
        reason: `${candidate.side} estimated net edge ${(candidate.edge.netEdge * 100).toFixed(1)}¢ after fees.`,
      };
      if (this.attemptEntry(record, market, schedule, signal, now, null, triggerId)) break;
    }
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || Number(account?.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid fair-value edge paper ledger.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (!trade || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees)) || !Number.isFinite(Number(trade.proceeds || 0))) {
        throw new Error('Invalid position or trade in the preserved paper ledger.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = RESET_REQUEST_ID;
    this.strategyMigration = saved.strategyMigration || null;
    this.windowSchedules = {};
    for (const [key, prior] of Object.entries(saved.windowSchedules || {})) {
      const priorStates = prior.triggerStates || {};
      this.windowSchedules[key] = {
        windowStart: Number(prior.windowStart),
        signals: { UP: prior.signals?.UP || null, DOWN: prior.signals?.DOWN || null },
        selectedSide: SIDES.includes(prior.selectedSide) ? prior.selectedSide : null,
        signalFinalized: Boolean(prior.signalFinalized),
        indicator: prior.indicator || null,
        probabilitySamples: Array.isArray(prior.probabilitySamples) ? prior.probabilitySamples.slice(-20) : [],
        totalTriggerCount: Math.max(0, Number(prior.totalTriggerCount) || 0),
        lastTriggerAt: Number(prior.lastTriggerAt) || null,
        triggerStates: Object.fromEntries(SIDES.map(side => [side, {
          armed: priorStates[side]?.armed !== false,
          triggerCount: Math.max(0, Number(priorStates[side]?.triggerCount) || 0),
          lastTriggeredAt: Number(priorStates[side]?.lastTriggeredAt) || null,
          lastTriggerId: priorStates[side]?.lastTriggerId || null,
        }])),
        attempts: Array.isArray(prior.attempts) ? prior.attempts.slice(0, 200) : [],
        windowEquity: Number.isFinite(Number(prior.windowEquity))
          ? Number(prior.windowEquity) : settledEquity(account),
        windowBudgetUsd: Number.isFinite(Number(prior.windowBudgetUsd))
          ? Number(prior.windowBudgetUsd) : settledEquity(account) * MAX_WINDOW_EQUITY_FRACTION,
        windowSpentUsd: Math.max(0, Number(prior.windowSpentUsd) || 0),
        edgeBySide: prior.edgeBySide
          ? { UP: Number(prior.edgeBySide.UP) || null, DOWN: Number(prior.edgeBySide.DOWN) || null }
          : { UP: null, DOWN: null },
        edgeBySideUpdatedAt: Number.isFinite(Number(prior.edgeBySideUpdatedAt))
          ? Number(prior.edgeBySideUpdatedAt) : null,
        edgeIndicator: prior.edgeIndicator ? structuredClone(prior.edgeIndicator) : null,
        exitPolicy: prior.exitPolicy || null,
      };
    }
    this.records['5m'].entryDepths = saved.entryDepths || {};
    this.records['5m'].exitDepths = saved.exitDepths || {};
    this.dirty = true;
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      strategyVersion: STRATEGY.version,
      historyResetRequestId: RESET_REQUEST_ID,
      accounts: this.accounts,
      events: this.events,
      tradeSequence: this.tradeSequence,
      windowSchedules: this.windowSchedules,
      entryDepths: this.records['5m'].entryDepths || {},
      exitDepths: this.records['5m'].exitDepths || {},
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
    const state = super.snapshot();
    const now = this.now();
    const market = this.records['5m'].market;
    const schedule = market ? this.windowSchedules[String(market.start)] : null;
    const currentWindow = state.currentWindow || {};
    const edgeSnapshot = schedule ? {
      at: schedule.edgeBySideUpdatedAt,
      indicator: schedule.edgeIndicator ? structuredClone(schedule.edgeIndicator) : null,
      edgeBySide: { ...schedule.edgeBySide },
    } : null;
    return {
      ...state,
      strategy: STRATEGY,
      model: {
        ...state.model,
        type: 'Conservative settlement probability versus fee-adjusted executable price',
        source: 'Polymarket Chainlink opening reference + Binance BTCUSDT movement proxy',
        reason: currentWindow.decision?.reason || 'Waiting for a fresh edge signal.',
      },
      currentWindow: {
        ...currentWindow,
        decision: currentWindow.decision ? structuredClone(currentWindow.decision) : null,
        evaluationMode: 'Each fresh Binance tick and Polymarket CLOB WebSocket update',
        secondsElapsed: market ? Math.max(0, Math.floor((now - Number(market.start)) / 1000)) : null,
        secondsRemaining: market ? Math.max(0, Math.ceil((Number(market.end) - now) / 1000)) : null,
        windowCutoffSeconds: WINDOW_CUTOFF_SECONDS,
        windowCutoffReached: market
          ? now >= Number(market.start) + WINDOW_CUTOFF_SECONDS * 1000 : false,
        minimumNetEdge: MIN_NET_EDGE,
        minimumEntryPrice: MIN_ENTRY_PRICE,
        rearmNetEdge: REARM_NET_EDGE,
        maxStakePerEntryPct: MAX_ENTRY_EQUITY_FRACTION,
        maxStakePerWindowPct: MAX_WINDOW_EQUITY_FRACTION,
        sideReentryCooldownMs: SIDE_REENTRY_COOLDOWN_MS,
        windowBudgetUsd: schedule?.windowBudgetUsd ?? null,
        windowSpentUsd: schedule?.windowSpentUsd ?? 0,
        edgeBySide: schedule ? { ...schedule.edgeBySide } : { UP: null, DOWN: null },
        edgeBySideUpdatedAt: schedule?.edgeBySideUpdatedAt ?? null,
        edgeSnapshot,
        cooldownBySide: schedule ? this.cooldownState(schedule, now) : null,
        exitPolicy: STRATEGY.exitRule,
        triggerStates: schedule?.triggerStates || currentWindow.triggerStates,
        triggerCount: schedule?.totalTriggerCount || 0,
        entryAttempts: schedule?.attempts || [],
        entries: [...(this.accounts['5m'].positions || []), ...(this.accounts['5m'].history || [])]
          .filter(position => Number(position.windowStart) === Number(market?.start))
          .map(position => ({
            positionId: position.id, side: position.side, shares: position.initialShares,
            ask: position.entryPrice, openedAt: position.openedAt, status: position.status,
            entrySecond: position.slotSecond, totalCost: position.totalCost,
            netEdge: position.expectedEdge, exitReason: position.exitReason,
          })),
      },
      accounts: {
        ...state.accounts,
        '5m': {
          ...state.accounts['5m'],
          positions: (state.accounts['5m']?.positions || []).map(position => {
            const record = this.records['5m'];
            const marketNow = record.market;
            const quoteNow = marketNow
              && Number(marketNow.start) === Number(position.windowStart)
              && this.freshQuote(record, marketNow, position.side, now)
              ? record.quotes[position.side] : null;
            const bestBid = quoteNow?.bestBid != null && Number.isFinite(Number(quoteNow.bestBid))
              ? Number(quoteNow.bestBid) : null;
            const takeProfitActivationBid = Number(position.entryPrice) + EXIT_MOVE <= 1
              ? Number(position.entryPrice) + EXIT_MOVE : null;
            const storedEligibleAt = Number(position.trailingEligibleAt);
            const trailingEligibleAt = Number.isFinite(storedEligibleAt)
              ? storedEligibleAt
              : Number(position.filledAt ?? position.openedAt ?? now) + TRAILING_COOLDOWN_MS;
            const trailingCooldownRemainingMs = Math.max(0, Math.ceil(trailingEligibleAt - now));
            const peakBid = Number.isFinite(storedEligibleAt)
              ? Number(position.peakBid)
              : (trailingCooldownRemainingMs === 0 ? bestBid : null);
            const trailingActive = now >= trailingEligibleAt
              && takeProfitActivationBid != null
              && peakBid != null
              && peakBid >= takeProfitActivationBid;
            const trailingStopBid = trailingActive
              ? Math.max(0, peakBid - EXIT_MOVE) : null;
            const minimumProfitablePrice = minimumProfitableBid(position, marketNow);
            return {
              ...position,
              bestBidForExit: bestBid,
              trailingEligibleAt,
              trailingCooldownRemainingMs,
              trailingCooldownActive: trailingCooldownRemainingMs > 0,
              stopLossActive: false,
              stopLossCooldownRemainingMs: 0,
              stopLossBid: null,
              minimumProfitableBid: minimumProfitablePrice,
              takeProfitActivationBid,
              trailingActive,
              trailingExitPending: Boolean(position.trailingExitPending),
              trailingStopBid,
              activeStopBid: null,
              stopDistance: null,
              takeProfitDistance: bestBid == null || takeProfitActivationBid == null
                ? null : Number((takeProfitActivationBid - bestBid).toFixed(5)),
              trailingDistance: bestBid == null || trailingStopBid == null
                ? null : Number((bestBid - trailingStopBid).toFixed(5)),
              secondsToCutoff: Math.max(0, Math.ceil(
                (Number(position.windowStart) + WINDOW_CUTOFF_SECONDS * 1000 - now) / 1000,
              )),
            };
          }),
        },
      },
    };
  }
}

FairValueEdgeBot.STRATEGY = STRATEGY;
FairValueEdgeBot.STARTING_CAPITAL = STARTING_CAPITAL;
FairValueEdgeBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
FairValueEdgeBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
FairValueEdgeBot.PREVIOUS_STRATEGY_IDS = PREVIOUS_STRATEGY_IDS;
FairValueEdgeBot.buildEdgeBuyPlan = buildEdgeBuyPlan;
FairValueEdgeBot.buildSellPlan = buildSellPlan;
FairValueEdgeBot.minimumNetProceedsPerShare = minimumNetProceedsPerShare;
FairValueEdgeBot.minimumProfitableBid = minimumProfitableBid;
FairValueEdgeBot.MINIMUM_SIDE_PROBABILITY = MINIMUM_SIDE_PROBABILITY;
FairValueEdgeBot.SIDE_REENTRY_COOLDOWN_MS = SIDE_REENTRY_COOLDOWN_MS;
FairValueEdgeBot.EXIT_MOVE = EXIT_MOVE;
FairValueEdgeBot.MIN_ENTRY_PRICE = MIN_ENTRY_PRICE;
FairValueEdgeBot.FIXED_SHARES_PER_TRIGGER = FIXED_SHARES_PER_TRIGGER;
FairValueEdgeBot.TRAILING_COOLDOWN_MS = TRAILING_COOLDOWN_MS;
FairValueEdgeBot.WINDOW_CUTOFF_SECONDS = WINDOW_CUTOFF_SECONDS;
FairValueEdgeBot.MAX_OPEN_POSITIONS = MAX_OPEN_POSITIONS;

module.exports = FairValueEdgeBot;
