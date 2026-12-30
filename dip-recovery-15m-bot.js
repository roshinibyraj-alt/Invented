'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const TIMEFRAME = '15m';
const STARTING_CAPITAL = 10_000;
const WINDOW_DURATION_MS = 15 * 60_000;
const ENTRY_DELAY_MS = 30_000;
const DIP_THRESHOLD = 0.40;
const RECOVERY_TRIGGER_ASK = 0.70;
const LIMIT_BUY_PRICE = 0.50;
const TARGET_SHARES = 300;
const STOP_LOSS_BID = 0.20;
const RESET_REQUEST_ID = 'invented-btc15m-independent-dip-recovery-stop-050-reset-20261230-v1';
const MAX_QUOTE_AGE_MS = 3_000;
const MAX_SCHEDULES = 600;
const EPS = 1e-7;
const SIDES = Object.freeze(['UP', 'DOWN']);
const STRATEGY = Object.freeze({
  id: 'invented-btc15m-independent-dip-recovery-limit-050-stop-020-paper-v2',
  name: 'BTC 15m · dip-recovery resting limit',
  mode: 'PAPER',
  liveTradingEnabled: false,
  version: 2,
  timeframes: Object.freeze([TIMEFRAME]),
  windowDurationMs: WINDOW_DURATION_MS,
  startingCapital: STARTING_CAPITAL,
  entryDelaySeconds: ENTRY_DELAY_MS / 1000,
  dipThreshold: DIP_THRESHOLD,
  recoveryTriggerAsk: RECOVERY_TRIGGER_ASK,
  limitBuyPrice: LIMIT_BUY_PRICE,
  sharesPerEntry: TARGET_SHARES,
  maxEntriesPerSide: 1,
  maxEntriesPerWindow: 2,
  stopLossBestBid: STOP_LOSS_BID,
  entryBehavior: 'Watch UP and DOWN independently from each window open. Arm a side only after its best ask falls strictly below $0.40. From 30 seconds after open, when that same side reaches an ask of $0.70 or higher, post a resting $0.50 limit buy for 300 shares.',
  entryRule: 'One UP and one DOWN entry are allowed per 15-minute window. A dip signal does not carry into another window. Both sides may enter independently.',
  execution: 'Paper-only. A recovery ask of at least $0.70 posts a resting $0.50 limit buy for 300 shares. Fill only when a fresh matching CLOB ask reaches $0.50 or lower and the full visible depth, cash, and fees are available; record all filled shares at exactly $0.50. Unfilled orders expire at window end.',
  exitRule: 'For new entries, a fresh same-side best bid at or below $0.20 activates a marketable paper sell through visible bids. Sell available depth at recorded prices and fees; leave any remainder open with the stop active. Unstopped shares settle against the official Polymarket result.',
  warning: 'This is a paper simulation, not a profitability guarantee. A resting limit can remain unfilled, and the $0.20 stop is a trigger rather than a guaranteed fill price; thin bid depth can leave shares open.',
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

function normalizePosition(position, defaultStatus = 'OPEN') {
  const entryFees = Number(position.entryFees ?? position.fees ?? 0);
  const exitFees = Number(position.exitFees ?? 0);
  return {
    ...position,
    entryFees: Number.isFinite(entryFees) ? entryFees : 0,
    exitFees: Number.isFinite(exitFees) ? exitFees : 0,
    fees: Number.isFinite(Number(position.fees))
      ? Number(position.fees)
      : (Number.isFinite(entryFees) ? entryFees : 0) + (Number.isFinite(exitFees) ? exitFees : 0),
    feeRate: Number.isFinite(Number(position.feeRate)) ? Number(position.feeRate) : 0,
    feeExponent: Number.isFinite(Number(position.feeExponent)) ? Number(position.feeExponent) : 1,
    initialShares: Number(position.initialShares ?? position.shares ?? 0),
    initialCost: Number(position.initialCost ?? position.cost ?? 0),
    status: position.status || defaultStatus,
  };
}

function blankSideState() {
  return {
    armed: false,
    dippedAt: null,
    lowestAsk: null,
    entered: false,
    entryNumberInWindow: null,
    enteredAt: null,
    positionId: null,
    limitOrder: null,
    stopLossTriggeredAt: null,
    stopLossState: null,
  };
}

function blankSideStates() {
  return Object.fromEntries(SIDES.map(side => [side, blankSideState()]));
}

function entryWinRates(history) {
  const result = {
    first: { closedTrades: 0, wins: 0, losses: 0, breakeven: 0, winRate: null },
    second: { closedTrades: 0, wins: 0, losses: 0, breakeven: 0, winRate: null },
  };
  for (const trade of history || []) {
    const number = Number(trade.entryNumberInWindow);
    const key = number === 1 ? 'first' : number === 2 ? 'second' : null;
    if (!key || !Number.isFinite(Number(trade.pnl))) continue;
    const bucket = result[key];
    bucket.closedTrades += 1;
    if (Number(trade.pnl) > EPS) bucket.wins += 1;
    else if (Number(trade.pnl) < -EPS) bucket.losses += 1;
    else bucket.breakeven += 1;
  }
  for (const bucket of Object.values(result)) {
    bucket.winRate = bucket.closedTrades
      ? Number((bucket.wins / bucket.closedTrades * 100).toFixed(1))
      : null;
  }
  return result;
}

function buildRestingLimitBuyPlan(book, market, cash, requestedShares = TARGET_SHARES) {
  const feeRate = market?.feesEnabled === false ? 0 : Number(market?.feeSchedule?.rate);
  const feeExponent = market?.feesEnabled === false ? 1 : Number(market?.feeSchedule?.exponent);
  if (!book || !Number.isFinite(feeRate) || feeRate < 0 || feeRate > 1
    || !Number.isFinite(feeExponent) || feeExponent < 0
    || !(cash > 0) || !(requestedShares > 0)) return null;

  const visibleDepth = (book.asks || []).reduce((total, level) => {
    const price = Number(level.price);
    const size = Number(level.size);
    return price > 0 && price <= LIMIT_BUY_PRICE + EPS && size > 0
      ? total + size : total;
  }, 0);
  if (visibleDepth < requestedShares - EPS) return null;

  const cost = LIMIT_BUY_PRICE * requestedShares;
  const fee = Number((requestedShares * feeRate
    * Math.pow(LIMIT_BUY_PRICE * (1 - LIMIT_BUY_PRICE), feeExponent)).toFixed(5));
  const totalCost = Number((cost + fee).toFixed(5));
  if (totalCost > cash + EPS) return null;

  return {
    shares: requestedShares,
    requestedShares,
    cost: Number(cost.toFixed(6)),
    fees: fee,
    totalCost,
    entryPrice: LIMIT_BUY_PRICE,
    fills: [{ price: LIMIT_BUY_PRICE, shares: requestedShares, fee }],
    feeRate,
    feeExponent,
  };
}

function buildPartialShareSellPlan(quote, market, requestedShares, feeRate, feeExponent) {
  const rate = market?.feesEnabled === false ? 0 : Number(feeRate ?? market?.feeSchedule?.rate);
  const exponent = market?.feesEnabled === false ? 1 : Number(feeExponent ?? market?.feeSchedule?.exponent);
  if (!quote || !Number.isFinite(rate) || rate < 0 || rate > 1
    || !Number.isFinite(exponent) || exponent < 0 || !(requestedShares > EPS)) return null;

  let sold = 0;
  let grossProceeds = 0;
  let fees = 0;
  const fills = [];
  const bids = [...(quote.bids || [])].sort((left, right) => Number(right.price) - Number(left.price));
  for (const level of bids) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!(price > 0 && price < 1) || !(depth > 0)) continue;
    const shares = Math.min(requestedShares - sold, depth);
    if (shares <= EPS) continue;
    const fee = Number((shares * rate * Math.pow(price * (1 - price), exponent)).toFixed(5));
    fills.push({ price, shares, fee });
    sold += shares;
    grossProceeds += price * shares;
    fees += fee;
    if (requestedShares - sold <= EPS) break;
  }
  if (sold <= EPS) return null;
  return {
    sold,
    grossProceeds: Number(grossProceeds.toFixed(6)),
    fees: Number(fees.toFixed(5)),
    netProceeds: Number((grossProceeds - fees).toFixed(5)),
    averagePrice: grossProceeds / sold,
    fills,
  };
}

class DipRecovery15mBot extends CalibratedBot {
  constructor(options = {}) {
    super({ ...options, timeframes: [TIMEFRAME] });
    this.accounts = { [TIMEFRAME]: emptyAccount() };
    this.useClobQuoteStream = true;
    this.windowSchedules = {};
    this.events = [];
    this.ledgerReset = null;
    this.strategyMigration = null;
    this.historyResetRequestId = null;
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      const account = this.accounts[TIMEFRAME];
      const windowEntries = [...account.positions, ...account.history]
        .filter(position => Number(position.windowStart) === Number(market.start));
      const orderedPositions = [...new Map(windowEntries.map(position => [position.id, position])).values()]
        .sort((left, right) =>
          Number(left.openedAt || 0) - Number(right.openedAt || 0));
      const sides = blankSideStates();
      orderedPositions.forEach((position, index) => {
        if (!SIDES.includes(position.side)) return;
        const sideState = sides[position.side];
        sideState.entered = true;
        sideState.positionId ||= position.id;
        sideState.entryNumberInWindow = Number(position.entryNumberInWindow)
          || index + 1;
        sideState.enteredAt = Number(position.openedAt) || null;
        sideState.armed = false;
        sideState.stopLossTriggeredAt = Number(position.stopLossTriggeredAt) || null;
        sideState.stopLossState = position.stopLossState || null;
      });
      const schedule = {
        windowStart: Number(market.start),
        sides,
        entriesOpened: Math.min(STRATEGY.maxEntriesPerWindow, orderedPositions.length),
        lastDecision: null,
      };
      this.windowSchedules[key] = schedule;
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const oldKey of keys.slice(MAX_SCHEDULES)) delete this.windowSchedules[oldKey];
      this.dirty = true;
    }
    const schedule = this.windowSchedules[key];
    schedule.sides ||= blankSideStates();
    for (const side of SIDES) {
      schedule.sides[side] = { ...blankSideState(), ...schedule.sides[side] };
    }
    schedule.entriesOpened = Math.max(0, Number(schedule.entriesOpened) || 0);
    return schedule;
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID || !saved.accounts) {
      throw new Error('Wrong 15-minute dip-recovery paper ledger.');
    }
    const account = saved.accounts[TIMEFRAME];
    if (!account || !Number.isFinite(Number(account.cash))
      || !Array.isArray(account.positions) || !Array.isArray(account.history)) {
      throw new Error('Invalid 15-minute dip-recovery paper account.');
    }
    this.accounts = {
      [TIMEFRAME]: {
        initialCapital: Number(account.initialCapital) || STARTING_CAPITAL,
        cash: Number(account.cash),
        positions: account.positions.map(normalizePosition),
        history: account.history.map(position => normalizePosition(position, 'RESOLVED')),
        equityCurve: Array.isArray(account.equityCurve) ? account.equityCurve : [],
      },
    };
    this.events = Array.isArray(saved.events) ? JSON.parse(JSON.stringify(saved.events)) : [];
    this.windowSchedules = saved.windowSchedules && typeof saved.windowSchedules === 'object'
      ? saved.windowSchedules : {};
    this.ledgerReset = saved.ledgerReset || null;
    this.strategyMigration = saved.strategyMigration || null;
    this.historyResetRequestId = saved.historyResetRequestId;
  }

  migrateLedger(saved, backupFile = null) {
    const fromStrategyId = saved?.strategyId;
    if (fromStrategyId !== DipRecovery15mBot.PREVIOUS_STRATEGY_ID
      || saved?.historyResetRequestId !== RESET_REQUEST_ID) {
      throw new Error('Cannot preserve this paper ledger because its strategy version or history marker is unexpected.');
    }

    this.restoreLedger({ ...saved, strategyId: STRATEGY.id });
    const account = this.accounts[TIMEFRAME];
    for (const position of account.positions) {
      position.stopLossBid = STOP_LOSS_BID;
      position.stopLossActive = true;
      if (!position.stopLossTriggeredAt) position.stopLossState = 'ARMED';
    }
    this.strategyMigration = {
      fromStrategyId,
      toStrategyId: STRATEGY.id,
      at: Number(this.now()),
      preservedClosed: account.history.length,
      preservedOpen: account.positions.length,
      updatedOpenStopsTo: STOP_LOSS_BID,
      backupFile,
    };
    this.dirty = true;
  }

  archiveAndResetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const oldAccounts = savedLedger?.accounts || savedLedger?.snapshot?.accounts || {};
    const oldAccount = oldAccounts[TIMEFRAME]
      || Object.values(oldAccounts).find(account => Array.isArray(account?.history)
        || Array.isArray(account?.positions))
      || {};
    const oldHistory = Array.isArray(oldAccount.history) ? oldAccount.history : [];
    const oldPositions = Array.isArray(oldAccount.positions) ? oldAccount.positions : [];

    this.accounts = { [TIMEFRAME]: emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.ledgerReset = {
      requestId,
      at: Number(this.now()),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      permanentlyCleared: false,
      archivedClosed: oldHistory.length,
      archivedOpen: oldPositions.length,
      archiveFile: archiveFile || null,
      reason: 'Archived the previous paper ledger and reset the active paper account to $10,000.',
    };
    this.strategyMigration = null;
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived ${oldHistory.length} closed trades and ${oldPositions.length} open positions; reset to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      accounts: this.accounts,
      events: this.events,
      windowSchedules: this.windowSchedules,
      ledgerReset: this.ledgerReset,
      strategyMigration: this.strategyMigration,
      historyResetRequestId: this.historyResetRequestId,
      savedAt: Number(this.now()),
    }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try {
      await write;
      this.lastSavedAt = Number(this.now());
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = String(error?.message || error).slice(0, 180);
      throw error;
    }
  }

  freshEntryQuote(record, market, side, now) {
    const quote = record?.quotes?.[side];
    return Boolean(quote
      && String(quote.tokenId) === String(market?.tokens?.[side])
      && Array.isArray(quote.asks)
      && quote.bestAsk != null
      && Number.isFinite(Number(quote.bestAsk))
      && quote.updatedAt <= now && now - quote.updatedAt <= MAX_QUOTE_AGE_MS
      && quote.exchangeAt <= now && now - quote.exchangeAt <= MAX_QUOTE_AGE_MS);
  }

  processStopLosses(record, market, schedule, now) {
    const account = this.accounts[TIMEFRAME];
    let pendingStop = false;
    const positions = account.positions.filter(position =>
      Number(position.windowStart) === Number(market.start)
      && position.status !== 'STOPPED');

    for (const position of positions) {
      const quote = record.quotes[position.side];
      const storedStop = Number(position.stopLossBid);
      const stopLossBid = Number.isFinite(storedStop) ? storedStop : STOP_LOSS_BID;
      const fresh = this.freshEntryQuote(record, market, position.side, now)
        && Array.isArray(quote?.bids);
      if (!position.stopLossTriggeredAt) {
        if (!fresh || quote.bestBid == null
          || Number(quote.bestBid) > stopLossBid + EPS) continue;
        position.stopLossTriggeredAt = now;
        position.stopLossTriggerBid = Number(quote.bestBid);
        position.stopLossState = 'TRIGGERED';
        schedule.sides[position.side].stopLossTriggeredAt = now;
        schedule.sides[position.side].stopLossState = 'TRIGGERED';
        this.dirty = true;
        this.log(`${position.side} stop triggered at best bid $${Number(quote.bestBid).toFixed(4)} (threshold $${stopLossBid.toFixed(2)}).`);
      }

      if (!fresh) {
        pendingStop = true;
        if (position.stopLossState !== 'WAITING_FOR_FRESH_BOOK') {
          position.stopLossState = 'WAITING_FOR_FRESH_BOOK';
          schedule.sides[position.side].stopLossState = position.stopLossState;
          this.dirty = true;
        }
        continue;
      }
      if (Number(position.stopLossLastBookAt) >= Number(quote.updatedAt)) {
        pendingStop = true;
        continue;
      }

      const plan = buildPartialShareSellPlan(
        quote,
        market,
        Number(position.shares),
        position.feeRate,
        position.feeExponent,
      );
      position.stopLossLastBookAt = Number(quote.updatedAt);
      if (!plan) {
        pendingStop = true;
        if (position.stopLossState !== 'WAITING_FOR_BID_DEPTH') {
          position.stopLossState = 'WAITING_FOR_BID_DEPTH';
          schedule.sides[position.side].stopLossState = position.stopLossState;
          this.dirty = true;
          this.log(`${position.side} stop is pending; no visible bid depth is available for the remaining ${position.shares} shares.`);
        }
        continue;
      }

      position.initialShares = Number(position.initialShares ?? position.shares);
      position.soldShares = Number(position.soldShares || 0) + plan.sold;
      position.shares = Math.max(0, Number((Number(position.shares) - plan.sold).toFixed(6)));
      position.remainingShares = position.shares;
      position.grossExitProceeds = Number((Number(position.grossExitProceeds || 0)
        + plan.grossProceeds).toFixed(6));
      position.proceeds = Number((Number(position.proceeds || 0) + plan.netProceeds).toFixed(5));
      position.exitFees = Number((Number(position.exitFees || 0) + plan.fees).toFixed(5));
      position.fees = Number((Number(position.entryFees || 0) + position.exitFees).toFixed(5));
      position.exitFills = [...(position.exitFills || []), ...plan.fills.map(fill => ({
        ...fill,
        at: now,
      }))];
      position.exitPrice = position.grossExitProceeds / position.soldShares;
      account.cash = Number((account.cash + plan.netProceeds).toFixed(5));
      position.mark = this.mark(position, quote, now);
      this.dirty = true;

      if (position.shares <= EPS) {
        position.shares = position.initialShares;
        position.remainingShares = 0;
        position.pnl = Number((position.proceeds - Number(position.cost || 0)
          - Number(position.entryFees || 0)).toFixed(5));
        position.payout = position.proceeds;
        position.closedAt = now;
        position.stopLossState = 'FILLED';
        position.status = 'STOPPED';
        position.exitReason = `BEST_BID_AT_OR_BELOW_0_${Math.round(stopLossBid * 100).toString().padStart(2, '0')}`;
        position.mark = null;
        account.positions = account.positions.filter(item => item.id !== position.id);
        account.history.unshift(position);
        const sideState = schedule.sides[position.side];
        sideState.stopLossState = 'FILLED';
        sideState.positionId = position.id;
        const pnlText = position.pnl < 0
          ? `-$${Math.abs(position.pnl).toFixed(2)}`
          : `+$${position.pnl.toFixed(2)}`;
        this.log(`${position.side} stop filled at average $${position.exitPrice.toFixed(4)}; realized P&L ${pnlText}.`);
      } else {
        pendingStop = true;
        position.stopLossState = 'WAITING_FOR_REMAINING_DEPTH';
        schedule.sides[position.side].stopLossState = position.stopLossState;
        this.log(`${position.side} stop sold ${plan.sold} shares; ${position.shares} remain under the active stop.`);
      }
    }
    return pendingStop;
  }

  expirePendingLimitOrders(now) {
    for (const [start, schedule] of Object.entries(this.windowSchedules)) {
      if (now < Number(start) + WINDOW_DURATION_MS) continue;
      for (const side of SIDES) {
        const order = schedule.sides?.[side]?.limitOrder;
        if (order?.status !== 'RESTING') continue;
        order.status = 'EXPIRED';
        order.completedAt = now;
        order.reason = 'Window ended before the $0.50 limit was touched and filled.';
        this.dirty = true;
        this.log(`${side} resting $${LIMIT_BUY_PRICE.toFixed(2)} limit expired at the end of its 15-minute window.`);
      }
    }
  }

  processRestingLimitOrders(record, market, schedule, now) {
    const account = this.accounts[TIMEFRAME];
    for (const side of SIDES) {
      const sideState = schedule.sides[side];
      const order = sideState.limitOrder;
      if (order?.status !== 'RESTING'
        || !this.freshEntryQuote(record, market, side, now)) continue;

      const quote = record.quotes[side];
      if (Number(quote.bestAsk) > LIMIT_BUY_PRICE + EPS) {
        if (order.fillStatus !== 'WAITING_FOR_LIMIT_TOUCH') {
          order.fillStatus = 'WAITING_FOR_LIMIT_TOUCH';
          order.reason = `Waiting for the ask to reach $${LIMIT_BUY_PRICE.toFixed(2)} or lower.`;
          this.dirty = true;
        }
        continue;
      }
      const plan = buildRestingLimitBuyPlan(
        quote,
        market,
        Number(account.cash),
        TARGET_SHARES,
      );
      if (!plan) {
        const fillStatus = 'WAITING_FOR_FULL_DEPTH_OR_CASH';
        const reason = `The ask touched $${LIMIT_BUY_PRICE.toFixed(2)}, but full ${TARGET_SHARES}-share depth, fee data, or paper cash is not available.`;
        if (order.fillStatus !== fillStatus || order.reason !== reason) {
          order.fillStatus = fillStatus;
          order.reason = reason;
          this.dirty = true;
        }
        continue;
      }

      const entryNumberInWindow = Number(order.entryNumberInWindow);
      const id = `dip15m-${market.start}-${side}-${entryNumberInWindow}`;
      const position = {
        id,
        strategyId: STRATEGY.id,
        timeframe: TIMEFRAME,
        marketId: market.id,
        marketSlug: market.slug,
        title: market.title,
        tokenId: market.tokens[side],
        side,
        signalSide: side,
        entrySide: side,
        entryNumberInWindow,
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        status: 'OPEN',
        requestedShares: TARGET_SHARES,
        shares: plan.shares,
        remainingShares: plan.shares,
        initialShares: plan.shares,
        soldShares: 0,
        cost: plan.cost,
        initialCost: plan.cost,
        totalCost: plan.totalCost,
        entryPrice: LIMIT_BUY_PRICE,
        entryAsk: Number(quote.bestAsk),
        triggerPrice: DIP_THRESHOLD,
        dipThreshold: DIP_THRESHOLD,
        recoveryTriggerAsk: RECOVERY_TRIGGER_ASK,
        limitPrice: LIMIT_BUY_PRICE,
        limitOrderId: order.id,
        feeRate: plan.feeRate,
        feeExponent: plan.feeExponent,
        entryFees: plan.fees,
        exitFees: 0,
        fees: plan.fees,
        proceeds: 0,
        grossExitProceeds: 0,
        payout: 0,
        exitFills: [],
        fills: plan.fills,
        openedAt: now,
        stopLossBid: STOP_LOSS_BID,
        stopLossActive: true,
        stopLossState: 'ARMED',
        stopLossTriggeredAt: null,
        stopLossTriggerBid: null,
        entryModel: '15-minute independent CLOB dip-recovery resting limit',
        entryReason: `The ${side} ask dipped below $${DIP_THRESHOLD.toFixed(2)}, later reached $${RECOVERY_TRIGGER_ASK.toFixed(2)} or higher, and the resting $${LIMIT_BUY_PRICE.toFixed(2)} limit filled for ${TARGET_SHARES} shares.`,
        mark: null,
      };

      account.cash = Number((account.cash - plan.totalCost).toFixed(5));
      position.mark = this.mark(position, quote, now);
      account.positions.unshift(position);
      sideState.entered = true;
      sideState.enteredAt = now;
      sideState.positionId = id;
      sideState.armed = false;
      order.status = 'FILLED';
      order.fillStatus = 'FILLED';
      order.filledAt = now;
      order.filledShares = plan.shares;
      order.remainingShares = 0;
      order.fillPrice = LIMIT_BUY_PRICE;
      order.fees = plan.fees;
      order.fills = plan.fills;
      order.reason = `Filled all ${TARGET_SHARES} shares at the $${LIMIT_BUY_PRICE.toFixed(2)} limit after a fresh ask touch and full visible depth.`;
      schedule.lastDecision = {
        status: 'LIMIT_ORDER_FILLED',
        side,
        entryNumberInWindow,
        dipThreshold: DIP_THRESHOLD,
        recoveryTriggerAsk: order.triggerAsk,
        limitPrice: LIMIT_BUY_PRICE,
        shares: plan.shares,
        averageEntryPrice: LIMIT_BUY_PRICE,
        fees: plan.fees,
        positionId: id,
        at: now,
      };
      this.dirty = true;
      this.log(`15m ${side} resting limit ${entryNumberInWindow} filled ${TARGET_SHARES} shares at $${LIMIT_BUY_PRICE.toFixed(2)} after the ask touched the limit; stop at $${STOP_LOSS_BID.toFixed(2)}.`);
    }
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== TIMEFRAME || !record || !market) return;
    const schedule = this.scheduleFor(market);
    this.expirePendingLimitOrders(now);
    if (now < Number(market.start) || now >= Number(market.end)) {
      record.status = now < Number(market.start)
        ? 'Waiting for the 15-minute window to open'
        : 'Window ended; positions await official resolution';
      return;
    }

    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      record.status = 'Market is not accepting orders';
      return;
    }

    const pendingStop = this.processStopLosses(record, market, schedule, now);
    this.processRestingLimitOrders(record, market, schedule, now);
    const entryDelayRemainingSeconds = Math.max(0,
      Math.ceil((Number(market.start) + ENTRY_DELAY_MS - now) / 1000));

    for (const side of SIDES) {
      const quote = record.quotes[side];
      if (!this.freshEntryQuote(record, market, side, now)) continue;
      const ask = Number(quote.bestAsk);
      const sideState = schedule.sides[side];
      if (!sideState.entered && !sideState.limitOrder && ask < DIP_THRESHOLD - EPS) {
        sideState.armed = true;
        sideState.dippedAt ||= now;
        sideState.lowestAsk = sideState.lowestAsk == null
          ? ask : Math.min(Number(sideState.lowestAsk), ask);
        schedule.lastDecision = {
          status: 'DIP_ARMED',
          side,
          dipThreshold: DIP_THRESHOLD,
          ask,
          at: now,
        };
        this.dirty = true;
      }
    }

    if (entryDelayRemainingSeconds > 0) {
      record.status = `Monitoring both sides for dips; entries unlock in ${entryDelayRemainingSeconds}s`;
      return;
    }

    for (const side of SIDES) {
      if (schedule.entriesOpened >= STRATEGY.maxEntriesPerWindow) break;
      const sideState = schedule.sides[side];
      if (sideState.entered || sideState.limitOrder || !sideState.armed
        || !this.freshEntryQuote(record, market, side, now)) continue;
      const quote = record.quotes[side];
      const ask = Number(quote.bestAsk);
      if (ask < RECOVERY_TRIGGER_ASK - EPS) continue;

      const entryNumberInWindow = schedule.entriesOpened + 1;
      const order = {
        id: `dip15m-${market.start}-${side}-limit-${entryNumberInWindow}`,
        side,
        type: 'LIMIT_BUY',
        status: 'RESTING',
        fillStatus: 'WAITING_FOR_LIMIT_TOUCH',
        requestedShares: TARGET_SHARES,
        filledShares: 0,
        remainingShares: TARGET_SHARES,
        triggerAsk: ask,
        triggerThreshold: RECOVERY_TRIGGER_ASK,
        limitPrice: LIMIT_BUY_PRICE,
        entryNumberInWindow,
        placedAt: now,
        expiresAt: Number(market.end),
        fillPrice: null,
        fees: 0,
        reason: `The side reached the $${RECOVERY_TRIGGER_ASK.toFixed(2)} recovery trigger; waiting for its ask to reach $${LIMIT_BUY_PRICE.toFixed(2)} with full visible depth.`,
      };
      sideState.limitOrder = order;
      sideState.entryNumberInWindow = entryNumberInWindow;
      sideState.armed = false;
      schedule.entriesOpened += 1;
      schedule.lastDecision = {
        status: 'LIMIT_ORDER_RESTING',
        side,
        entryNumberInWindow,
        dipThreshold: DIP_THRESHOLD,
        triggerAsk: ask,
        limitPrice: LIMIT_BUY_PRICE,
        shares: TARGET_SHARES,
        orderId: order.id,
        at: now,
      };
      this.dirty = true;
      this.log(`15m ${side} resting limit ${entryNumberInWindow}: posted ${TARGET_SHARES} shares at $${LIMIT_BUY_PRICE.toFixed(2)} after ask reached $${RECOVERY_TRIGGER_ASK.toFixed(2)} following a dip below $${DIP_THRESHOLD.toFixed(2)}.`);
    }

    const openCount = this.accounts[TIMEFRAME].positions
      .filter(position => Number(position.windowStart) === Number(market.start)).length;
    const restingOrders = SIDES
      .map(side => schedule.sides[side].limitOrder)
      .filter(order => order?.status === 'RESTING');
    if (pendingStop) {
      record.status = 'Stop triggered; selling visible bids and keeping any unsold shares under the stop';
    } else if (schedule.entriesOpened >= STRATEGY.maxEntriesPerWindow) {
      record.status = restingOrders.length
        ? `Both side entry slots used; ${restingOrders.length} resting limit order(s) remain`
        : 'Both side entry slots used for this 15-minute window';
    } else if (restingOrders.length) {
      record.status = `Resting $${LIMIT_BUY_PRICE.toFixed(2)} limit; waiting for the ask touch and full depth`;
    } else if (openCount) {
      record.status = `${openCount} position(s) open; waiting for the other side or a stop trigger`;
    } else if (schedule.entriesOpened) {
      record.status = 'One side entry used; the other side remains eligible';
    } else {
      record.status = `Waiting for an armed side to reach $${RECOVERY_TRIGGER_ASK.toFixed(2)} or higher`;
    }
  }

  snapshot() {
    const state = super.snapshot();
    const now = Number(this.now());
    const record = this.records[TIMEFRAME];
    const market = record?.market;
    const schedule = market ? this.windowSchedules[String(market.start)] || null : null;
    const quotes = Object.fromEntries(SIDES.map(side => {
      const value = record?.quotes?.[side];
      return [side, value ? {
        bestBid: value.bestBid,
        bestAsk: value.bestAsk,
        updatedAt: value.updatedAt,
        exchangeAt: value.exchangeAt,
      } : null];
    }));
    const elapsedSeconds = market
      ? Math.max(0, Math.floor((now - Number(market.start)) / 1000))
      : null;
    const entryDelayRemainingSeconds = market
      ? Math.max(0, Math.ceil((Number(market.start) + ENTRY_DELAY_MS - now) / 1000))
      : null;
    const account = {
      ...state.accounts[TIMEFRAME],
      entryWinRates: entryWinRates(this.accounts[TIMEFRAME].history),
    };
    const sideStates = schedule?.sides || blankSideStates();
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      account,
      accounts: { [TIMEFRAME]: account },
      strategyMigration: this.strategyMigration,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      currentWindow: {
        title: market?.title || 'Finding the current BTC 15-minute market',
        marketId: market?.id || null,
        slug: market?.slug || null,
        start: market?.start ?? null,
        end: market?.end ?? null,
        secondsElapsed: elapsedSeconds,
        secondsRemaining: market ? Math.max(0, Math.ceil((Number(market.end) - now) / 1000)) : null,
        status: record?.status || 'Discovering current 15-minute market',
        quotes,
        entryDelaySeconds: ENTRY_DELAY_MS / 1000,
        entryDelayRemainingSeconds,
        entriesAllowed: STRATEGY.maxEntriesPerWindow,
        entriesOpened: schedule?.entriesOpened || 0,
        entriesRemaining: Math.max(0, STRATEGY.maxEntriesPerWindow - (schedule?.entriesOpened || 0)),
        sides: Object.fromEntries(SIDES.map(side => [side, {
          ...blankSideState(),
          ...sideStates[side],
          entered: Boolean(sideStates[side]?.entered),
        }])),
        decision: schedule?.lastDecision || null,
        marketAcceptingOrders: market?.raw?.acceptingOrders !== false && market?.raw?.closed !== true,
      },
      feed: {
        source: 'POLYMARKET_CLOB_WEBSOCKET',
        status: this.clobQuoteWebSocket.status,
        lastBookAt: this.clobQuoteWebSocket.lastBookAt,
        error: this.clobQuoteWebSocket.error,
      },
    };
  }

  liveQuotesSnapshot() {
    return super.liveQuotesSnapshot(TIMEFRAME);
  }

  exportPaperHistory({ offset = 0, limit = 500 } = {}) {
    const account = this.accounts[TIMEFRAME];
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 500));
    return {
      exportedAt: Number(this.now()),
      strategy: STRATEGY,
      startingCapital: account.initialCapital,
      totalClosed: account.history.length,
      offset: safeOffset,
      limit: safeLimit,
      history: account.history.slice(safeOffset, safeOffset + safeLimit),
      openPositions: account.positions,
      strategyMigration: this.strategyMigration,
    };
  }
}

DipRecovery15mBot.STRATEGY = STRATEGY;
DipRecovery15mBot.STARTING_CAPITAL = STARTING_CAPITAL;
DipRecovery15mBot.PREVIOUS_STRATEGY_ID = 'invented-btc15m-independent-dip-recovery-stop-050-paper-v1';
DipRecovery15mBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
DipRecovery15mBot.buildRestingLimitBuyPlan = buildRestingLimitBuyPlan;

module.exports = DipRecovery15mBot;
