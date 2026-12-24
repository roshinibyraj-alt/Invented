'use strict';

const ClobDipStrategyBot = require('./clob-dip-strategy-bot');
const { CalibratedBot } = require('./calibrated-bot');

const STARTING_CAPITAL = 20_000;
const RESET_REQUEST_ID = 'invented-btc5m-window-band-martingale-reversed-reset-20261224-v1';
const ENTRY_DELAY_SECONDS = 30;
const TRIGGER_PRICE_MIN = 0.65;
const TRIGGER_PRICE_MAX = 0.68;
const TAKE_PROFIT_BID = 0.99;
const TAKE_PROFIT_CREDIT_PER_SHARE = 1;
const NORMAL_ENTRY_SIZES = Object.freeze([80, 40, 20, 10, 5]);
const RECOVERY_ENTRY_SIZES = Object.freeze([800, 400, 200, 100, 50]);
const FIRST_ENTRY_SHARES = NORMAL_ENTRY_SIZES[0];
const RECOVERY_BASE_SHARES = RECOVERY_ENTRY_SIZES[0];
const LEGACY_RECOVERY_BASE_SHARES = 50;
const RECOVERY_PROFIT_TARGET_USD = 20;
const MAX_ENTRIES_PER_WINDOW = 5;
const STOP_LOSS_ENTRIES = 0;
const STOP_LOSS_BID = null;
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-window-band-martingale-v1';
const LEGACY_STRATEGY_ID = 'invented-btc5m-fair-value-edge-v2';
const PREVIOUS_STRATEGY_IDS = Object.freeze([
  PREVIOUS_STRATEGY_ID,
  LEGACY_STRATEGY_ID,
  ClobDipStrategyBot.STRATEGY.id,
  ...ClobDipStrategyBot.PREVIOUS_STRATEGY_IDS,
]);
const EPS = 1e-7;
const SIDES = ['UP', 'DOWN'];
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-window-band-martingale-reversed-v2',
  name: 'BTC 5m · reversed band martingale',
  mode: 'PAPER',
  liveTradingEnabled: false,
  version: 5,
  timeframes: Object.freeze(['5m']),
  windowDurationMs: 5 * 60_000,
  startingCapital: STARTING_CAPITAL,
  entryDelaySeconds: ENTRY_DELAY_SECONDS,
  triggerPriceMin: TRIGGER_PRICE_MIN,
  triggerPriceMaxExclusive: TRIGGER_PRICE_MAX,
  firstEntryShares: FIRST_ENTRY_SHARES,
  recoveryBaseShares: RECOVERY_BASE_SHARES,
  normalSizingLadder: NORMAL_ENTRY_SIZES,
  recoverySizingLadder: RECOVERY_ENTRY_SIZES,
  recoveryProfitTargetUsd: RECOVERY_PROFIT_TARGET_USD,
  maxEntriesPerWindow: MAX_ENTRIES_PER_WINDOW,
  stopLossEntries: 0,
  stopLossBid: null,
  takeProfitPrice: TAKE_PROFIT_BID,
  takeProfitCreditPerShare: TAKE_PROFIT_CREDIT_PER_SHARE,
  takeProfitTriggerSources: Object.freeze(['BEST_BID', 'LAST_TRADE']),
  expiryFallbackPayoutPerShare: 0,
  reconcileAtOfficialSettlement: true,
  continueWhileSettlementPending: true,
  sideMapping: 'An UP-side band signal buys DOWN; a DOWN-side band signal buys UP.',
  priceBandAppliesTo: 'The signal-side ask only; the opposite-side buy uses its current ask without the $0.65–<$0.68 band.',
  entryRule: 'For each BTC five-minute window, wait 30 seconds after open. When a fresh signal-side ask is at least $0.65 and below $0.68, buy the opposite side at its current fresh ask; the numeric band applies only to the signal side, not the purchased side. The first eligible signal side may be either side. Later entries signal from the side just bought and purchase the opposite side, so purchased sides alternate. Normal sizing uses 80, 40, 20, 10, then 5 shares; after a completed window with at least two entries has negative combined net P&L, including provisional $0 expiry outcomes, recovery sizing uses 800, 400, 200, 100, then 50 shares. Recovery sizing remains active until cumulative net P&L since the loss reaches that loss plus $20; normal sizing resumes on the following window. Stop after five total entries. There is no stop-loss.',
  sizing: 'Five total full-size tranches per window: normally 80, 40, 20, 10, then 5 shares; recovery mode uses 800, 400, 200, 100, then 50 shares. The $0.65–<$0.68 band applies to the signal-side ask only. The opposite-side buy sweeps current visible asks without that band, limited by available cash and depth. Fees reduce paper cash and are included in net P&L.',
  recoveryRule: 'A completed window with at least two filled entries and negative combined net P&L activates the descending 800, 400, 200, 100, 50-share recovery ladder. If official settlement is still pending at window end, use the provisional $0 payout loss for sizing immediately; reconcile the recovery state when the official result arrives. Keep recovery sizing until cumulative net P&L reaches the triggering loss plus $20; normal sizing resumes on the following window.',
  execution: 'Paper-only taker simulation against fresh visible asks on the opposite buy side, without applying the signal-side price band to that buy. Full requested shares must fill from visible depth and cash. A fresh held-side best bid or confirmed last trade at or above $0.99 triggers a synthetic $1-per-share take-profit. Shares that miss take-profit receive a provisional $0 payout at window end, remain pending official resolution, and are reconciled when the market result arrives. New windows can proceed using the provisional loss. No wallet signing or live order submission.',
  exitRule: 'Synthetic take-profit when the held-side fresh best bid or a confirmed last trade reaches $0.99, credited as $1 per share. Otherwise count a provisional $0 payout at window end and send the position to official resolution; reconcile to the official payout when it arrives. Continue new windows using the provisional loss. No stop-loss.',
  warning: 'Paper simulation only; fills depend on visible book depth and fees, and settlement can produce losses. Martingale sizing increases exposure quickly; this strategy is not a profitability guarantee.',
});

function oppositeSide(side) {
  return side === 'UP' ? 'DOWN' : side === 'DOWN' ? 'UP' : null;
}

function eventTimestampMs(value) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

function sharesForEntry(recoveryMode, entryIndex) {
  const ladder = recoveryMode ? RECOVERY_ENTRY_SIZES : NORMAL_ENTRY_SIZES;
  return ladder[entryIndex] ?? null;
}

function sharesForScheduleEntry(schedule, entryIndex) {
  if (Number(schedule?.sizingVersion) >= 3) {
    return sharesForEntry(Boolean(schedule.recoveryModeAtOpen), entryIndex);
  }
  const legacyBase = Number(schedule?.baseShares);
  return legacyBase > 0 ? legacyBase * (2 ** entryIndex) : sharesForEntry(false, entryIndex);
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

function buildOppositeSideBuyPlan(book, market, cash, requestedShares) {
  const fees = feeSchedule(market);
  if (!book || !fees || !(cash > 0) || !(requestedShares > 0)) return null;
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
    const perShareFee = unitFee(price, fees);
    const roundingBuffer = fees.rate > 0 ? 0.00001 : 0;
    const affordable = Math.max(0, cash - cost - totalFees - roundingBuffer)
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
  if (shares <= EPS || remainingShares > EPS || cost + totalFees > cash + EPS) return null;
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

function buildSellPlan(
  book, market, quantity, minimumNetPerShare = -Infinity, minimumPrice = -Infinity,
) {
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
    if (price + EPS < minimumPrice) continue;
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
  const provisional = (account.positions || [])
    .filter(position => position.provisionalLossRecorded)
    .reduce((sum, position) => sum + (Number(position.provisionalPnl) || 0), 0);
  return Math.max(0, Number(account.initialCapital) + realized + provisional);
}

function ledgerPnlThrough(account, windowStart = Infinity) {
  const realized = (account.history || [])
    .filter(trade => Number(trade.windowStart) <= windowStart)
    .reduce((sum, trade) => sum + (Number(trade.pnl) || 0), 0);
  const provisional = (account.positions || [])
    .filter(position => position.provisionalLossRecorded && Number(position.windowStart) <= windowStart)
    .reduce((sum, position) => sum + (Number(position.provisionalPnl) || 0), 0);
  return realized + provisional;
}

class FairValueEdgeBot extends ClobDipStrategyBot {
  constructor(options = {}) {
    super(options);
    this.strategyActivatedAt = this.now();
    this.recoveryState = this.defaultRecoveryState();
    this.records['5m'].exitDepths = {};
    this.historyResetRequestId = RESET_REQUEST_ID;
    this.removeTickListener?.();
    this.removeTickListener = null;
  }

  defaultRecoveryState() {
    return {
      trackingStartedAt: this.now(),
      active: false,
      sourceWindowStart: null,
      sourceWindowNetPnl: null,
      lossToRecoverUsd: 0,
      targetNetPnlUsd: 0,
      realizedBaselineUsd: null,
      startedAt: null,
      completedAt: null,
      recoveredNetPnlUsd: null,
      lastProcessedWindowStart: null,
    };
  }

  normalizeRecoveryState(value) {
    const fallback = this.defaultRecoveryState();
    if (!value || typeof value !== 'object') return fallback;
    const finiteOr = (candidate, otherwise = null) => Number.isFinite(Number(candidate))
      ? Number(candidate) : otherwise;
    const active = Boolean(value.active)
      && Number.isFinite(Number(value.realizedBaselineUsd))
      && Number(value.targetNetPnlUsd) > 0
      && Number(value.lossToRecoverUsd) > 0;
    return {
      ...fallback,
      trackingStartedAt: finiteOr(value.trackingStartedAt, fallback.trackingStartedAt),
      active,
      sourceWindowStart: finiteOr(value.sourceWindowStart),
      sourceWindowNetPnl: finiteOr(value.sourceWindowNetPnl),
      lossToRecoverUsd: active ? Number(value.lossToRecoverUsd) : 0,
      targetNetPnlUsd: active ? Number(value.targetNetPnlUsd) : 0,
      realizedBaselineUsd: active ? Number(value.realizedBaselineUsd) : null,
      startedAt: finiteOr(value.startedAt),
      completedAt: finiteOr(value.completedAt),
      recoveredNetPnlUsd: finiteOr(value.recoveredNetPnlUsd),
      lastProcessedWindowStart: finiteOr(value.lastProcessedWindowStart),
    };
  }

  recoverySnapshot() {
    const state = this.recoveryState || this.defaultRecoveryState();
    const account = this.accounts['5m'];
    const realized = ledgerPnlThrough(account);
    const recovered = state.active && Number.isFinite(Number(state.realizedBaselineUsd))
      ? realized - Number(state.realizedBaselineUsd)
      : Number(state.recoveredNetPnlUsd) || 0;
    return {
      active: Boolean(state.active),
      normalBaseShares: FIRST_ENTRY_SHARES,
      recoveryBaseShares: RECOVERY_BASE_SHARES,
      activeBaseShares: state.active ? RECOVERY_BASE_SHARES : FIRST_ENTRY_SHARES,
      normalSizingLadder: [...NORMAL_ENTRY_SIZES],
      recoverySizingLadder: [...RECOVERY_ENTRY_SIZES],
      targetNetPnlUsd: Number(state.targetNetPnlUsd) || 0,
      lossToRecoverUsd: Number(state.lossToRecoverUsd) || 0,
      recoveredSinceStartUsd: Number(recovered.toFixed(5)),
      remainingUsd: state.active
        ? Number(Math.max(0, Number(state.targetNetPnlUsd) - recovered).toFixed(5))
        : 0,
      sourceWindowStart: state.sourceWindowStart,
      sourceWindowNetPnl: state.sourceWindowNetPnl,
      startedAt: state.startedAt,
      completedAt: state.completedAt,
      trackingStartedAt: state.trackingStartedAt,
    };
  }

  updateRecoveryState(now = this.now()) {
    const account = this.accounts['5m'];
    const state = this.recoveryState;
    let changed = false;
    const pendingProvisionalStarts = [];
    const schedules = Object.values(this.windowSchedules || {})
      .filter(schedule => schedule && Number.isFinite(Number(schedule.windowStart)))
      .sort((left, right) => Number(left.windowStart) - Number(right.windowStart));
    const historyById = new Map((account.history || []).map(trade => [trade.id, trade]));
    const positionsById = new Map((account.positions || []).map(position => [position.id, position]));

    for (const schedule of schedules) {
      const windowStart = Number(schedule.windowStart);
      const windowEnd = windowStart + STRATEGY.windowDurationMs;
      if (schedule.recoveryOutcomeProcessed || windowEnd > now
        || windowEnd <= Number(state.trackingStartedAt || this.strategyActivatedAt)) continue;

      const entriesTaken = Math.max(0, Number(schedule.entriesTaken) || 0);
      const entries = Array.isArray(schedule.martingaleEntries) ? schedule.martingaleEntries : [];
      const entryIds = [...new Set(entries.map(entry => entry?.positionId).filter(Boolean))];
      if (entriesTaken > 0 && entryIds.length < entriesTaken) continue;
      const allEntriesAccounted = entryIds.every(id => historyById.has(id)
        || positionsById.get(id)?.provisionalLossRecorded);
      if (!allEntriesAccounted) continue;

      const provisionalEntries = entryIds
        .map(id => positionsById.get(id))
        .filter(position => position?.provisionalLossRecorded);
      const hasProvisionalEntries = provisionalEntries.length > 0;
      const earlierPending = pendingProvisionalStarts.some(start => start < windowStart);
      const pnlForEntry = (id) => {
        const settled = historyById.get(id);
        if (settled) return Number(settled.pnl) || 0;
        return Number(positionsById.get(id)?.provisionalPnl) || 0;
      };
      const windowNetPnl = entryIds.reduce((sum, id) => sum + pnlForEntry(id), 0);

      if (hasProvisionalEntries) {
        if (!schedule.provisionalOutcomeProcessed) {
          schedule.provisionalOutcomeProcessed = true;
          schedule.provisionalWindowNetPnl = Number(windowNetPnl.toFixed(5));
          changed = true;
        }
        if (!earlierPending && !schedule.provisionalRecoveryApplied) {
          schedule.provisionalRecoveryApplied = true;
          schedule.provisionalRecoveryActivated = false;
          const realizedThroughWindow = ledgerPnlThrough(account, windowStart);
          if (state.active
            && realizedThroughWindow - Number(state.realizedBaselineUsd) + EPS >= Number(state.targetNetPnlUsd)) {
            state.active = false;
            state.completedAt = now;
            state.recoveredNetPnlUsd = Number((realizedThroughWindow - Number(state.realizedBaselineUsd)).toFixed(5));
            this.log(`Recovery sizing complete using provisional expiry losses: net recovery reached $${state.recoveredNetPnlUsd.toFixed(2)} against a $${Number(state.targetNetPnlUsd).toFixed(2)} target.`);
          }
          if (!state.active && entriesTaken >= 2 && windowNetPnl < -EPS) {
            state.active = true;
            state.sourceWindowStart = windowStart;
            state.sourceWindowNetPnl = Number(windowNetPnl.toFixed(5));
            state.lossToRecoverUsd = Number(Math.abs(windowNetPnl).toFixed(5));
            state.targetNetPnlUsd = Number((Math.abs(windowNetPnl) + RECOVERY_PROFIT_TARGET_USD).toFixed(5));
            state.realizedBaselineUsd = realizedThroughWindow;
            state.startedAt = now;
            state.completedAt = null;
            state.recoveredNetPnlUsd = null;
            schedule.provisionalRecoveryActivated = true;
            this.log(`Window provisionally counted at -$${state.lossToRecoverUsd.toFixed(2)}; next windows use 800/400/200/100/50-share recovery sizing until the loss plus $20 is recovered.`);
          }
          state.lastProcessedWindowStart = windowStart;
          changed = true;
        }
        pendingProvisionalStarts.push(windowStart);
        continue;
      }

      if (earlierPending) continue;
      const realizedThroughWindow = ledgerPnlThrough(account, windowStart);

      if (schedule.provisionalOutcomeProcessed) {
        schedule.provisionalSettlementAdjustment = Number((windowNetPnl
          - Number(schedule.provisionalWindowNetPnl || 0)).toFixed(5));
        schedule.provisionalOutcomeReconciledAt = now;
        schedule.windowNetPnl = Number(windowNetPnl.toFixed(5));
        schedule.recoveryOutcomeProcessed = true;
        state.lastProcessedWindowStart = windowStart;

        if (schedule.provisionalRecoveryActivated && state.sourceWindowStart === windowStart) {
          if (windowNetPnl < -EPS) {
            state.sourceWindowNetPnl = Number(windowNetPnl.toFixed(5));
            state.lossToRecoverUsd = Number(Math.abs(windowNetPnl).toFixed(5));
            state.targetNetPnlUsd = Number((Math.abs(windowNetPnl) + RECOVERY_PROFIT_TARGET_USD).toFixed(5));
            state.realizedBaselineUsd = realizedThroughWindow;
            state.active = true;
            state.completedAt = null;
            const recovered = ledgerPnlThrough(account) - realizedThroughWindow;
            if (recovered + EPS >= state.targetNetPnlUsd) {
              state.active = false;
              state.completedAt = now;
              state.recoveredNetPnlUsd = Number(recovered.toFixed(5));
            }
          } else {
            state.active = false;
            state.sourceWindowStart = null;
            state.sourceWindowNetPnl = Number(windowNetPnl.toFixed(5));
            state.lossToRecoverUsd = 0;
            state.targetNetPnlUsd = 0;
            state.realizedBaselineUsd = null;
            state.completedAt = now;
            state.recoveredNetPnlUsd = 0;
          }
        }
        if (state.active
          && ledgerPnlThrough(account) - Number(state.realizedBaselineUsd) + EPS >= Number(state.targetNetPnlUsd)) {
          state.active = false;
          state.completedAt = now;
          state.recoveredNetPnlUsd = Number((ledgerPnlThrough(account)
            - Number(state.realizedBaselineUsd)).toFixed(5));
          this.log(`Recovery sizing complete after official settlement reconciliation: net recovery reached $${state.recoveredNetPnlUsd.toFixed(2)} against a $${Number(state.targetNetPnlUsd).toFixed(2)} target.`);
        }
        changed = true;
        this.log(`Window final result reconciled its provisional $${Number(schedule.provisionalWindowNetPnl || 0).toFixed(2)} net to $${windowNetPnl.toFixed(2)}.`);
        continue;
      }

      schedule.recoveryOutcomeProcessed = true;
      schedule.windowNetPnl = Number(windowNetPnl.toFixed(5));
      state.lastProcessedWindowStart = windowStart;
      changed = true;

      if (state.active
        && realizedThroughWindow - Number(state.realizedBaselineUsd) + EPS >= Number(state.targetNetPnlUsd)) {
        state.active = false;
        state.completedAt = now;
        state.recoveredNetPnlUsd = Number((realizedThroughWindow - Number(state.realizedBaselineUsd)).toFixed(5));
        this.log(`Recovery sizing complete: net recovery reached $${state.recoveredNetPnlUsd.toFixed(2)} against a $${Number(state.targetNetPnlUsd).toFixed(2)} target; normal 80/40/20/10/5 sizing resumes next window.`);
      }

      if (!state.active && entriesTaken >= 2 && windowNetPnl < -EPS) {
        state.active = true;
        state.sourceWindowStart = windowStart;
        state.sourceWindowNetPnl = Number(windowNetPnl.toFixed(5));
        state.lossToRecoverUsd = Number(Math.abs(windowNetPnl).toFixed(5));
        state.targetNetPnlUsd = Number((Math.abs(windowNetPnl) + RECOVERY_PROFIT_TARGET_USD).toFixed(5));
        state.realizedBaselineUsd = realizedThroughWindow;
        state.startedAt = now;
        state.completedAt = null;
        state.recoveredNetPnlUsd = null;
        this.log(`Double-trigger window resolved at -$${state.lossToRecoverUsd.toFixed(2)} net; next windows use 800/400/200/100/50-share recovery sizing until cumulative net recovery reaches $${state.targetNetPnlUsd.toFixed(2)}.`);
      }
    }

    if (changed) this.dirty = true;
    return changed;
  }

  async settle(now) {
    this.markExpiredPositionsAsProvisional(now);
    await super.settle(now);
    this.reconcileProvisionalSettlement(now);
    this.updateRecoveryState(now);
  }

  account(timeframe, now) {
    const snapshot = super.account(timeframe, now);
    if (timeframe !== '5m') return snapshot;
    const account = this.accounts['5m'];
    const provisionalPositions = (account.positions || [])
      .filter(position => position.provisionalLossRecorded);
    const provisionalLossPnl = provisionalPositions
      .reduce((sum, position) => sum + (Number(position.provisionalPnl) || 0), 0);
    const valuationComplete = snapshot.positions.every(position => position.provisionalLossRecorded
      || position.mark?.value != null);
    const positions = snapshot.positions.map(position => position.provisionalLossRecorded
      ? {
        ...position,
        mark: { value: 0, at: position.provisionalLossAt, source: 'PROVISIONAL_ZERO_PAYOUT' },
        unrealizedPnl: null,
      }
      : position);
    const realizedPnl = Number((snapshot.realizedPnl + provisionalLossPnl).toFixed(5));
    const losses = snapshot.losses + provisionalPositions
      .filter(position => Number(position.provisionalPnl) < -EPS).length;
    const unrealizedPnl = valuationComplete
      ? positions.filter(position => !position.provisionalLossRecorded)
        .reduce((sum, position) => sum + (Number(position.unrealizedPnl) || 0), 0)
      : null;
    return {
      ...snapshot,
      positions,
      settledBalance: Number((snapshot.initialCapital + realizedPnl).toFixed(5)),
      realizedPnl,
      provisionalLossPnl: Number(provisionalLossPnl.toFixed(5)),
      provisionalLossCount: provisionalPositions.length,
      losses,
      valuationComplete,
      equity: valuationComplete ? Number((snapshot.cash + snapshot.knownPositionValue).toFixed(5)) : null,
      unrealizedPnl,
    };
  }

  start() {
    // Keep the parent CLOB market/book machinery, but do not start the old
    // directional indicator or its Binance/Chainlink decision feed.
    CalibratedBot.prototype.start.call(this);
  }

  stop() {
    CalibratedBot.prototype.stop.call(this);
    this.indicator?.stop?.();
  }

  async refresh(timeframe, now) {
    await CalibratedBot.prototype.refresh.call(this, timeframe, now);
  }

  resetPaperHistory(savedLedger, _archiveFile, requestId = RESET_REQUEST_ID) {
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
    this.recoveryState = this.defaultRecoveryState();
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
      permanentlyCleared: true,
      clearedClosed: savedLedger?.accounts?.['5m']?.history?.length || 0,
      clearedOpen: savedLedger?.accounts?.['5m']?.positions?.length || 0,
      reason: 'User-requested permanent paper-ledger and position reset for the BTC band martingale strategy.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Permanently cleared ${this.ledgerReset.clearedClosed} closed trades and ${this.ledgerReset.clearedOpen} open positions; reset to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  recordDecision(record, action, reason, details = {}) {
    // Decisions are historical snapshots. Never retain references to the
    // mutable schedule edge map or indicator data that changes on later ticks.
    super.recordDecision(record, action, reason, structuredClone(details));
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        signals: { UP: null, DOWN: null },
        selectedSide: null,
        signalFinalized: true,
        totalTriggerCount: 0,
        lastTriggerAt: null,
        triggerStates: Object.fromEntries(SIDES.map(side => [side, {
          armed: true, triggerCount: 0, lastTriggeredAt: null, lastTriggerId: null,
        }])),
        attempts: [],
        entriesTaken: 0,
        lastEntrySide: null,
        martingaleEntries: [],
        baseShares: this.recoveryState.active ? RECOVERY_BASE_SHARES : FIRST_ENTRY_SHARES,
        sizingVersion: STRATEGY.version,
        recoveryModeAtOpen: Boolean(this.recoveryState.active),
        recoveryOutcomeProcessed: false,
        provisionalOutcomeProcessed: false,
        provisionalRecoveryApplied: false,
        provisionalRecoveryActivated: false,
        provisionalWindowNetPnl: null,
        provisionalOutcomeReconciledAt: null,
        windowEquity: settledEquity(this.accounts['5m']),
        windowSpentUsd: 0,
        exitPolicy: STRATEGY.exitRule,
      };
    }
    const schedule = this.windowSchedules[key];
    schedule.entriesTaken = Math.max(0, Math.min(
      MAX_ENTRIES_PER_WINDOW,
      Number(schedule.entriesTaken) || Number(schedule.totalTriggerCount) || 0,
    ));
    schedule.lastEntrySide = SIDES.includes(schedule.lastEntrySide)
      ? schedule.lastEntrySide
      : null;
    schedule.martingaleEntries = Array.isArray(schedule.martingaleEntries)
      ? schedule.martingaleEntries.slice(0, MAX_ENTRIES_PER_WINDOW)
      : [];
    schedule.baseShares = Number(schedule.baseShares) > 0
      ? Number(schedule.baseShares)
      : this.recoveryState.active ? RECOVERY_BASE_SHARES : FIRST_ENTRY_SHARES;
    schedule.recoveryModeAtOpen = Boolean(schedule.recoveryModeAtOpen)
      || schedule.baseShares === RECOVERY_BASE_SHARES
      || schedule.baseShares === LEGACY_RECOVERY_BASE_SHARES;
    schedule.sizingVersion = Number(schedule.sizingVersion) || 0;
    schedule.recoveryOutcomeProcessed = Boolean(schedule.recoveryOutcomeProcessed);
    schedule.provisionalOutcomeProcessed = Boolean(schedule.provisionalOutcomeProcessed);
    schedule.provisionalRecoveryApplied = Boolean(schedule.provisionalRecoveryApplied);
    schedule.provisionalRecoveryActivated = Boolean(schedule.provisionalRecoveryActivated);
    schedule.provisionalWindowNetPnl = Number.isFinite(Number(schedule.provisionalWindowNetPnl))
      ? Number(schedule.provisionalWindowNetPnl) : null;
    schedule.windowSpentUsd = Math.max(0, Number(schedule.windowSpentUsd) || 0);
    schedule.exitPolicy = STRATEGY.exitRule;
    return schedule;
  }

  freshExitQuote(record, market, side, now) {
    const current = record?.quotes?.[side];
    return Boolean(current
      && String(current.tokenId) === String(market?.tokens?.[side])
      && current.bestBid != null && Number.isFinite(Number(current.bestBid))
      && current.updatedAt <= now && now - current.updatedAt <= 3000
      && current.exchangeAt <= now && now - current.exchangeAt <= 3000);
  }

  attemptEntry(record, market, schedule, triggerSide, now) {
    const account = this.accounts['5m'];
    const side = oppositeSide(triggerSide);
    const state = schedule.triggerStates[side];
    const entryIndex = schedule.entriesTaken;
    if (entryIndex === 0) {
      schedule.baseShares = this.recoveryState.active ? RECOVERY_BASE_SHARES : FIRST_ENTRY_SHARES;
      schedule.recoveryModeAtOpen = Boolean(this.recoveryState.active);
      schedule.sizingVersion = STRATEGY.version;
    }
    const requestedShares = sharesForScheduleEntry(schedule, entryIndex);
    const triggerId = `${market.start}-${side}-martingale-${entryIndex + 1}`;
    if (!side || !this.freshQuote(record, market, triggerSide, now)) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'STALE_SIGNAL_QUOTE', at: now, side, signalSide: triggerSide,
        entryIndex: entryIndex + 1, requestedShares,
        reason: `Waiting for a fresh CLOB quote on the ${triggerSide} signal side.`,
      });
      return false;
    }
    const triggerQuote = record.quotes[triggerSide];
    const triggerAsk = Number(triggerQuote.bestAsk);
    if (!(triggerAsk >= TRIGGER_PRICE_MIN && triggerAsk < TRIGGER_PRICE_MAX)) {
      this.recordTriggerAttempt(schedule, {
        triggerId,
        status: triggerAsk < TRIGGER_PRICE_MIN ? 'SIGNAL_ASK_BELOW_TRIGGER_BAND' : 'SIGNAL_ASK_ABOVE_TRIGGER_BAND',
        at: now, side, signalSide: triggerSide, signalAsk: triggerAsk,
        entryIndex: entryIndex + 1, requestedShares,
        triggerPriceMin: TRIGGER_PRICE_MIN, triggerPriceMaxExclusive: TRIGGER_PRICE_MAX,
      });
      return false;
    }
    if (!this.freshQuote(record, market, side, now)) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'STALE_BUY_QUOTE', at: now, side, signalSide: triggerSide,
        signalAsk: triggerAsk, entryIndex: entryIndex + 1, requestedShares,
        reason: `Waiting for a fresh CLOB quote on the opposite ${side} buy side.`,
      });
      return false;
    }
    const quoteNow = record.quotes[side];
    const ask = Number(quoteNow.bestAsk);
    if (!feeSchedule(market)) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'WAITING_FOR_FEES', at: now, side, signalSide: triggerSide,
        signalAsk: triggerAsk, ask,
        entryIndex: entryIndex + 1, requestedShares,
        reason: 'The current Polymarket fee schedule is unavailable.',
      });
      return false;
    }
    if (!(account.cash > 0)) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'INSUFFICIENT_CASH', at: now, side, signalSide: triggerSide,
        signalAsk: triggerAsk, ask,
        entryIndex: entryIndex + 1, requestedShares,
      });
      return false;
    }

    const plan = buildOppositeSideBuyPlan(
      this.entryBook(record, market, side), market, account.cash, requestedShares,
    );
    if (!plan) {
      this.recordTriggerAttempt(schedule, {
        triggerId, status: 'FULL_SIZE_NOT_FILLED', at: now, side, signalSide: triggerSide,
        signalAsk: triggerAsk, ask,
        entryIndex: entryIndex + 1, requestedShares,
        reason: `Could not fill all ${requestedShares} opposite-side shares from the current visible asks within available paper cash.`,
      });
      return false;
    }

    const position = {
      id: `band-martingale-${market.start}-${side}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      timeframe: '5m',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[side],
      side,
      signalSide: triggerSide,
      entryIndex: entryIndex + 1,
      martingaleIndex: entryIndex,
      baseShares: schedule.baseShares,
      sizingVersion: STRATEGY.version,
      recoveryMode: Boolean(schedule.recoveryModeAtOpen),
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
      signalPrice: triggerAsk,
      buyAsk: ask,
      entryModel: 'Reversed fixed-price-band martingale',
      riskBudget: plan.totalCost,
      entryReason: `Entry ${entryIndex + 1}: ${triggerSide} signal ask $${triggerAsk.toFixed(3)} entered the $${TRIGGER_PRICE_MIN.toFixed(2)}–<$${TRIGGER_PRICE_MAX.toFixed(2)} band; bought ${plan.shares} ${side} shares at the opposite side's current ask${schedule.recoveryModeAtOpen ? ' using the descending recovery ladder' : ' using the descending normal ladder'}.`,
      peakBid: null,
      stopLossBid: null,
      stopLossActive: false,
      takeProfitPrice: TAKE_PROFIT_BID,
      takeProfitOrderActive: true,
      takeProfitPending: false,
      lastObservedBid: null,
      lastObservedBidAt: null,
      peakBid: null,
      peakBidAt: null,
      lastTradePrice: null,
      lastTradeAt: null,
      peakTradePrice: null,
      peakTradeAt: null,
      takeProfitTriggerPrice: null,
      takeProfitTriggerSource: null,
      takeProfitTriggeredAt: null,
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
    schedule.entriesTaken += 1;
    schedule.lastEntrySide = side;
    schedule.martingaleEntries.unshift({
      entryIndex: entryIndex + 1, side, signalSide: triggerSide, shares: plan.shares,
      ask, signalAsk: triggerAsk, averageEntryPrice: plan.entryPrice, totalCost: plan.totalCost,
      at: now, positionId: position.id,
      baseShares: schedule.baseShares,
      sizingVersion: STRATEGY.version,
      recoveryMode: Boolean(schedule.recoveryModeAtOpen),
      stopLossBid: null,
    });
    schedule.martingaleEntries = schedule.martingaleEntries.slice(0, MAX_ENTRIES_PER_WINDOW);
    schedule.signals[side] = { side, at: now };
    this.dirty = true;

    this.recordTriggerAttempt(schedule, {
      triggerId, status: 'TRADED', at: now, side, signalSide: triggerSide,
      signalAsk: triggerAsk, ask, entryIndex: entryIndex + 1,
      shares: plan.shares, averageEntryPrice: plan.entryPrice,
      fees: plan.fees, totalCost: plan.totalCost,
      positionId: position.id,
    });
    this.recordDecision(record, 'TRADED', position.entryReason, {
      side, signalSide: triggerSide, signalAsk: triggerAsk, ask,
      entryIndex: entryIndex + 1, shares: plan.shares,
      averageEntryPrice: plan.entryPrice, fees: plan.fees, totalCost: plan.totalCost,
      stopLossBid: null, positionId: position.id,
      triggerId, evaluationAt: now,
    });
    this.log(`Entry ${entryIndex + 1}/5: ${triggerSide} signal at $${triggerAsk.toFixed(3)} triggered a ${side} buy of ${plan.shares} paper shares at $${plan.entryPrice.toFixed(3)} average; total $${plan.totalCost.toFixed(2)} including fees; take-profit armed at a $0.99 bid for a synthetic $1/share credit; no stop-loss.`);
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

  closePosition(position, record, market, now, reason, { allowLoss = false } = {}) {
    const account = this.accounts['5m'];
    const sellBook = this.exitBook(record, market, position.side);
    const plan = buildSellPlan(
      sellBook, market, position.shares,
      allowLoss ? -Infinity : minimumNetProceedsPerShare(position),
      allowLoss ? -Infinity : TRIGGER_PRICE_MAX,
    );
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
      position.takeProfitOrderActive = false;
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

  closeAtSyntheticTakeProfit(position, now, triggerSource = 'BID', triggerPrice = TAKE_PROFIT_BID) {
    const account = this.accounts['5m'];
    const remainingShares = Math.max(0, Number(position.shares) || 0);
    if (remainingShares <= EPS) return false;
    const credit = Number((remainingShares * TAKE_PROFIT_CREDIT_PER_SHARE).toFixed(5));
    const reason = `SYNTHETIC_TAKE_PROFIT_${triggerSource}_0.99_CREDIT_1.00`;
    position.proceeds = Number((Number(position.proceeds || 0) + credit).toFixed(5));
    position.payout = position.proceeds;
    position.exitReason = reason;
    position.takeProfitTriggerPrice = Number(triggerPrice);
    position.takeProfitTriggerSource = triggerSource;
    position.takeProfitTriggeredAt = now;
    position.closedAt = now;
    position.status = 'CLOSED_BY_TAKE_PROFIT';
    position.takeProfitPrice = TAKE_PROFIT_BID;
    position.takeProfitOrderActive = false;
    position.takeProfitPending = false;
    position.sales = [...(position.sales || []), {
      price: TAKE_PROFIT_BID,
      creditPerShare: TAKE_PROFIT_CREDIT_PER_SHARE,
      shares: remainingShares,
      at: now,
      reason,
      synthetic: true,
    }];
    position.pnl = Number((position.payout - position.cost - position.entryFees).toFixed(5));
    position.exitPrice = (position.payout + Number(position.exitFees || 0))
      / (Number(position.initialShares) || remainingShares);
    position.shares = Number(position.initialShares) || remainingShares;
    position.mark = null;
    if (position.provisionalLossRecorded) {
      position.provisionalSettlementAdjustment = Number((position.pnl
        - Number(position.provisionalPnl || 0)).toFixed(5));
      position.provisionalFinalPayout = Number(position.payout || 0);
      position.provisionalReconciledAt = this.now();
      position.provisionalReconciliationSource = 'LATE_LAST_TRADE_TAKE_PROFIT';
      position.provisionalLossReason = 'LATE_CONFIRMED_TAKE_PROFIT_TRADE';
    }
    account.cash += credit;
    account.positions = account.positions.filter(item => item.id !== position.id);
    account.history.unshift(position);
    this.dirty = true;
    this.log(`${position.side}: ${triggerSource === 'LAST_TRADE' ? 'confirmed last trade' : 'fresh best bid'} reached $${Number(triggerPrice).toFixed(3)}; synthetic take-profit credited $1.00 per remaining share and realized ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)} net.`);
    return true;
  }

  handleClobQuoteMessage(message, market = this.records['5m']?.market) {
    if (Array.isArray(message)) {
      for (const item of message) this.handleClobQuoteMessage(item, market);
      return;
    }
    super.handleClobQuoteMessage(message, market);
    if (!message || typeof message !== 'object'
      || String(message.event_type || message.eventType || '') !== 'last_trade_price'
      || !market) return;

    const tokenId = String(message.asset_id || message.assetId || '');
    const side = SIDES.find(candidate => String(market.tokens?.[candidate]) === tokenId);
    const price = Number(message.price);
    const shares = Number(message.size);
    const at = eventTimestampMs(message.timestamp);
    const now = this.now();
    if (!side || !(price > 0 && price < 1) || !(shares > 0)
      || at == null || at < Number(market.start) || at >= Number(market.end)
      || at > now + 1000 || now - at > 10_000) return;

    this.clobQuoteWebSocket.lastMessageAt = now;
    this.clobQuoteWebSocket.lastTradeAt = now;
    this.clobQuoteWebSocket.error = null;
    let closedOnTrade = false;
    for (const position of [...(this.accounts['5m'].positions || [])]) {
      if (position.marketId !== market.id || position.side !== side
        || String(position.tokenId) !== tokenId || at + 1000 < Number(position.openedAt || 0)) continue;
      let tradeChanged = false;
      if (position.lastTradeAt == null || at - Number(position.lastTradeAt) >= 1000) {
        position.lastTradePrice = price;
        position.lastTradeAt = at;
        tradeChanged = true;
      }
      if (position.peakTradePrice == null || price > Number(position.peakTradePrice)) {
        position.peakTradePrice = price;
        position.peakTradeAt = at;
        tradeChanged = true;
      }
      if (tradeChanged) this.dirty = true;
      if (price >= TAKE_PROFIT_BID) {
        closedOnTrade = this.closeAtSyntheticTakeProfit(position, at, 'LAST_TRADE', price)
          || closedOnTrade;
      }
    }
    if (closedOnTrade) this.updateRecoveryState(now);
  }

  markExpiredPositionsAsProvisional(now) {
    let changed = false;
    for (const position of this.accounts['5m'].positions || []) {
      if (position.strategyId !== STRATEGY.id
        || !(Number(position.windowEnd) <= now)
        || position.provisionalLossRecorded) continue;
      const priorProceeds = Number(position.proceeds) || 0;
      position.provisionalPayout = Number(priorProceeds.toFixed(5));
      position.provisionalPnl = Number((position.provisionalPayout
        - (Number(position.cost) || 0)
        - (Number(position.entryFees ?? position.fees) || 0)).toFixed(5));
      position.provisionalLossRecorded = true;
      position.provisionalLossAt = Number(position.windowEnd);
      position.provisionalUnpaidShares = Math.max(0, Number(position.shares) || 0);
      position.provisionalLossReason = 'NO_TAKE_PROFIT_BEFORE_WINDOW_END';
      position.status = 'AWAITING_RESOLUTION';
      position.takeProfitPrice = TAKE_PROFIT_BID;
      position.takeProfitOrderActive = false;
      position.takeProfitPending = false;
      position.mark = null;
      changed = true;
      this.log(`${position.side}: window ended without the $0.99 take-profit; provisionally counted remaining shares at $0 and sent for official resolution.`);
    }
    if (changed) this.dirty = true;
    return changed;
  }

  reconcileProvisionalSettlement(now) {
    let changed = false;
    for (const trade of this.accounts['5m'].history || []) {
      if (!trade.provisionalLossRecorded || trade.provisionalReconciledAt != null) continue;
      trade.provisionalSettlementAdjustment = Number((Number(trade.pnl || 0)
        - Number(trade.provisionalPnl || 0)).toFixed(5));
      trade.provisionalFinalPayout = Number(trade.payout || 0);
      trade.provisionalReconciledAt = now;
      trade.provisionalReconciliationSource = 'OFFICIAL_SETTLEMENT';
      changed = true;
      this.log(`${trade.side}: official settlement reconciled provisional $${Number(trade.provisionalPayout || 0).toFixed(2)} payout to $${Number(trade.payout || 0).toFixed(2)}; final net P&L ${Number(trade.pnl || 0) >= 0 ? '+' : ''}$${Number(trade.pnl || 0).toFixed(2)}.`);
    }
    if (changed) this.dirty = true;
    return changed;
  }

  managePositions(record, market, schedule, _indicator, now) {
    for (const position of [...(this.accounts['5m'].positions || [])]) {
      const hadLegacyExitMarker = position.stopLossBid != null || position.stopLossActive
        || position.activeStopBid != null;
      const hadTakeProfitActive = Boolean(position.takeProfitOrderActive);
      const hadTakeProfitPrice = Number(position.takeProfitPrice);
      position.stopLossBid = null;
      position.stopLossActive = false;
      position.stopLossCooldownRemainingMs = 0;
      position.activeStopBid = null;
      position.stopDistance = null;
      position.minimumProfitableBid = null;
      const takeProfitEligible = Number(position.windowStart) === Number(market.start)
        && now < Number(position.windowEnd) && !position.provisionalLossRecorded;
      position.takeProfitPrice = TAKE_PROFIT_BID;
      position.takeProfitOrderActive = takeProfitEligible;
      position.takeProfitPending = false;
      if (hadLegacyExitMarker || takeProfitEligible !== hadTakeProfitActive
        || hadTakeProfitPrice !== TAKE_PROFIT_BID) {
        this.dirty = true;
      }
      if (!takeProfitEligible || !this.freshExitQuote(record, market, position.side, now)) continue;
      const bid = Number(record.quotes[position.side]?.bestBid);
      if (!Number.isFinite(bid)) continue;
      const bidAt = Number(record.quotes[position.side]?.exchangeAt);
      let bidChanged = false;
      if (position.lastObservedBid == null || bid !== Number(position.lastObservedBid)) {
        position.lastObservedBid = bid;
        position.lastObservedBidAt = Number.isFinite(bidAt) ? bidAt : now;
        bidChanged = true;
      }
      if (position.peakBid == null || bid > Number(position.peakBid)) {
        position.peakBid = bid;
        position.peakBidAt = Number.isFinite(bidAt) ? bidAt : now;
        bidChanged = true;
      }
      if (bidChanged) this.dirty = true;
      if (bid >= TAKE_PROFIT_BID) {
        this.closeAtSyntheticTakeProfit(position, now, 'BID', bid);
      }
    }
    schedule.exitPolicy = STRATEGY.exitRule;
  }

  consider(timeframe, now) {
    if (timeframe === '5m') this.markExpiredPositionsAsProvisional(now);
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)
      || now >= Number(market.end) || market.raw?.closed || market.raw?.acceptingOrders === false) {
      if (record) this.recordDecision(record, 'WAIT', 'Waiting for the active BTC five-minute market.');
      return;
    }
    this.updateRecoveryState(now);
    const pendingPriorResolution = (this.accounts['5m'].positions || [])
      .some(position => position.strategyId === STRATEGY.id
        && Number(position.windowEnd) <= now && !position.provisionalLossRecorded);
    if (pendingPriorResolution) {
      this.recordDecision(record, 'WAIT_FOR_PRIOR_RESOLUTION',
        'Waiting for the previous window to resolve before choosing this window’s recovery base.', {
          evaluationAt: now,
        });
      return;
    }
    const schedule = this.scheduleFor(market);
    if (schedule.entriesTaken === 0) {
      schedule.baseShares = this.recoveryState.active ? RECOVERY_BASE_SHARES : FIRST_ENTRY_SHARES;
      schedule.recoveryModeAtOpen = Boolean(this.recoveryState.active);
      schedule.sizingVersion = STRATEGY.version;
    }
    this.managePositions(record, market, schedule, null, now);
    if (Number(market.start) < this.strategyActivatedAt) {
      this.recordDecision(record, 'WAIT', 'This window opened before the new strategy; existing positions remain managed, and new entries start next window.');
      return;
    }
    const secondsElapsed = Math.max(0, (now - Number(market.start)) / 1000);
    if (secondsElapsed < ENTRY_DELAY_SECONDS) {
      const remainingSeconds = Math.max(0, ENTRY_DELAY_SECONDS - secondsElapsed);
      this.recordDecision(record, 'ENTRY_DELAY',
        `Waiting ${remainingSeconds.toFixed(1)}s for the 30-second post-open delay to finish.`, {
          secondsElapsed, entryDelaySeconds: ENTRY_DELAY_SECONDS,
          evaluationAt: now,
        });
      return;
    }
    if (schedule.entriesTaken >= MAX_ENTRIES_PER_WINDOW) {
      this.recordDecision(record, 'MAX_ENTRIES_REACHED',
        `The five-entry limit for this window has been reached.`, {
          entriesTaken: schedule.entriesTaken,
          maxEntriesPerWindow: MAX_ENTRIES_PER_WINDOW,
          evaluationAt: now,
        });
      return;
    }

    const requiredSide = schedule.entriesTaken === 0
      ? 'EITHER'
      : oppositeSide(schedule.lastEntrySide);
    const eligibleSignalSides = schedule.entriesTaken === 0
      ? SIDES
      : [oppositeSide(requiredSide)];
    const eligible = eligibleSignalSides.filter(signalSide => this.freshQuote(record, market, signalSide, now)
      && Number(record.quotes[signalSide].bestAsk) >= TRIGGER_PRICE_MIN
      && Number(record.quotes[signalSide].bestAsk) < TRIGGER_PRICE_MAX);
    if (eligible.length > 1) {
      eligible.sort((left, right) => Number(record.quotes[left].exchangeAt) - Number(record.quotes[right].exchangeAt)
        || SIDES.indexOf(left) - SIDES.indexOf(right));
    }
    if (!eligible.length) {
      const requiredSignalSide = eligibleSignalSides.length === 1 ? eligibleSignalSides[0] : null;
      const quotes = Object.fromEntries(eligibleSignalSides.map(signalSide => [signalSide, {
        fresh: this.freshQuote(record, market, signalSide, now),
        ask: Number(record.quotes[signalSide]?.bestAsk),
      }]));
      const reason = schedule.entriesTaken === 0
        ? `Waiting for either signal-side ask to enter the $${TRIGGER_PRICE_MIN.toFixed(2)}–<$${TRIGGER_PRICE_MAX.toFixed(2)} band; a qualifying signal buys the opposite side.`
        : `Entry ${schedule.entriesTaken + 1} waits for a ${requiredSignalSide} signal in the $${TRIGGER_PRICE_MIN.toFixed(2)}–<$${TRIGGER_PRICE_MAX.toFixed(2)} band to buy ${requiredSide}.`;
      this.recordDecision(record, 'WAIT_FOR_PRICE_BAND', reason, {
        entriesTaken: schedule.entriesTaken,
        nextEntryShares: sharesForScheduleEntry(schedule, schedule.entriesTaken),
        requiredSide, requiredSignalSide, quotes, entryDelaySeconds: ENTRY_DELAY_SECONDS,
        baseShares: schedule.baseShares, recoveryMode: Boolean(schedule.recoveryModeAtOpen),
        triggerPriceMin: TRIGGER_PRICE_MIN, triggerPriceMaxExclusive: TRIGGER_PRICE_MAX,
        evaluationAt: now,
      });
      return;
    }
    this.attemptEntry(record, market, schedule, eligible[0], now);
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
    for (const position of this.accounts['5m'].positions) {
      position.stopLossBid = null;
      position.stopLossActive = false;
      position.stopLossCooldownRemainingMs = 0;
      position.activeStopBid = null;
      position.stopDistance = null;
    }
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = RESET_REQUEST_ID;
    this.strategyMigration = saved.strategyMigration || null;
    this.recoveryState = this.normalizeRecoveryState(saved.recoveryState);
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
        entriesTaken: Math.max(0, Math.min(MAX_ENTRIES_PER_WINDOW, Number(prior.entriesTaken) || 0)),
        lastEntrySide: SIDES.includes(prior.lastEntrySide) ? prior.lastEntrySide : null,
        martingaleEntries: Array.isArray(prior.martingaleEntries)
          ? prior.martingaleEntries.slice(0, MAX_ENTRIES_PER_WINDOW)
            .map(entry => ({ ...entry, stopLossBid: null })) : [],
        baseShares: Number(prior.baseShares) > 0
          ? Number(prior.baseShares)
          : this.recoveryState.active ? RECOVERY_BASE_SHARES : FIRST_ENTRY_SHARES,
        recoveryModeAtOpen: Boolean(prior.recoveryModeAtOpen)
          || Number(prior.baseShares) === RECOVERY_BASE_SHARES
          || Number(prior.baseShares) === LEGACY_RECOVERY_BASE_SHARES,
        sizingVersion: Number(prior.sizingVersion) || 0,
        recoveryOutcomeProcessed: Boolean(prior.recoveryOutcomeProcessed),
        provisionalOutcomeProcessed: Boolean(prior.provisionalOutcomeProcessed),
        provisionalRecoveryApplied: Boolean(prior.provisionalRecoveryApplied),
        provisionalRecoveryActivated: Boolean(prior.provisionalRecoveryActivated),
        provisionalWindowNetPnl: prior.provisionalWindowNetPnl != null
          && Number.isFinite(Number(prior.provisionalWindowNetPnl))
          ? Number(prior.provisionalWindowNetPnl) : null,
        provisionalOutcomeReconciledAt: prior.provisionalOutcomeReconciledAt != null
          && Number.isFinite(Number(prior.provisionalOutcomeReconciledAt))
          ? Number(prior.provisionalOutcomeReconciledAt) : null,
        windowEquity: Number.isFinite(Number(prior.windowEquity))
          ? Number(prior.windowEquity) : settledEquity(account),
        windowBudgetUsd: Number.isFinite(Number(prior.windowBudgetUsd))
          ? Number(prior.windowBudgetUsd) : null,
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
      recoveryState: this.recoveryState,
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
    return {
      ...state,
      strategy: STRATEGY,
      historyResetRequestId: RESET_REQUEST_ID,
      strategyMigration: this.strategyMigration || null,
      recovery: this.recoverySnapshot(),
      model: {
        status: market ? 'PRICE_BAND' : 'WAITING_FOR_MARKET',
        type: 'Reversed five-entry price-band martingale',
        source: 'Polymarket CLOB books only',
        reason: currentWindow.decision?.reason || 'Waiting for the first qualifying price-band entry.',
      },
      feed: {
        source: 'Polymarket CLOB WebSocket books',
        btcPriceFeed: 'NOT_USED',
        indicator: null,
        startError: null,
      },
      currentWindow: {
        ...currentWindow,
        strategyActiveForWindow: market
          ? Number(market.start) >= this.strategyActivatedAt : false,
        decision: currentWindow.decision ? structuredClone(currentWindow.decision) : null,
        evaluationMode: 'Fresh Polymarket CLOB quotes after the 30-second post-open delay',
        secondsElapsed: market ? Math.max(0, Math.floor((now - Number(market.start)) / 1000)) : null,
        secondsRemaining: market ? Math.max(0, Math.ceil((Number(market.end) - now) / 1000)) : null,
        entryDelaySeconds: ENTRY_DELAY_SECONDS,
        entryDelayRemainingSeconds: market
          ? Math.max(0, ENTRY_DELAY_SECONDS - Math.max(0, Math.floor((now - Number(market.start)) / 1000))) : null,
        triggerPriceMin: TRIGGER_PRICE_MIN,
        triggerPriceMaxExclusive: TRIGGER_PRICE_MAX,
        maxEntriesPerWindow: MAX_ENTRIES_PER_WINDOW,
        entriesTaken: schedule?.entriesTaken ?? 0,
        baseShares: schedule?.baseShares ?? (this.recoveryState.active ? RECOVERY_BASE_SHARES : FIRST_ENTRY_SHARES),
        recoveryMode: Boolean(schedule?.recoveryModeAtOpen ?? this.recoveryState.active),
        recoveryRemainingUsd: this.recoverySnapshot().remainingUsd,
        nextEntryShares: schedule && schedule.entriesTaken < MAX_ENTRIES_PER_WINDOW
          ? sharesForScheduleEntry(schedule, schedule.entriesTaken)
          : this.recoveryState.active ? RECOVERY_ENTRY_SIZES[0] : NORMAL_ENTRY_SIZES[0],
        requiredSide: !schedule || schedule.entriesTaken === 0
          ? 'EITHER'
          : oppositeSide(schedule.lastEntrySide),
        requiredSignalSide: !schedule || schedule.entriesTaken === 0
          ? 'EITHER'
          : schedule.lastEntrySide,
        sideMapping: STRATEGY.sideMapping,
        priceBandAppliesTo: STRATEGY.priceBandAppliesTo,
        martingaleEntries: (schedule?.martingaleEntries || [])
          .map(entry => ({ ...entry, stopLossBid: null })),
        windowSpentUsd: schedule?.windowSpentUsd ?? 0,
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
            entryIndex: position.entryIndex, stopLossBid: null,
            exitReason: position.exitReason,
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
              && this.freshExitQuote(record, marketNow, position.side, now)
              ? record.quotes[position.side] : null;
            const bestBid = quoteNow?.bestBid != null && Number.isFinite(Number(quoteNow.bestBid))
              ? Number(quoteNow.bestBid) : null;
            return {
              ...position,
              bestBidForExit: bestBid,
              stopLossActive: false,
              stopLossCooldownRemainingMs: 0,
              stopLossBid: null,
              minimumProfitableBid: null,
              takeProfitPending: false,
              activeStopBid: null,
              stopDistance: null,
              takeProfitDistance: null,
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
FairValueEdgeBot.buildSellPlan = buildSellPlan;
FairValueEdgeBot.minimumNetProceedsPerShare = minimumNetProceedsPerShare;
FairValueEdgeBot.minimumProfitableBid = minimumProfitableBid;
FairValueEdgeBot.ENTRY_DELAY_SECONDS = ENTRY_DELAY_SECONDS;
FairValueEdgeBot.TRIGGER_PRICE_MIN = TRIGGER_PRICE_MIN;
FairValueEdgeBot.TRIGGER_PRICE_MAX = TRIGGER_PRICE_MAX;
FairValueEdgeBot.FIRST_ENTRY_SHARES = FIRST_ENTRY_SHARES;
FairValueEdgeBot.MAX_ENTRIES_PER_WINDOW = MAX_ENTRIES_PER_WINDOW;
FairValueEdgeBot.STOP_LOSS_ENTRIES = STOP_LOSS_ENTRIES;
FairValueEdgeBot.STOP_LOSS_BID = STOP_LOSS_BID;

module.exports = FairValueEdgeBot;
