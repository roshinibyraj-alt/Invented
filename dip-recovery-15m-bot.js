'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const { buildFixedShareBuyPlan } = require('./macd-ema-15m-bot');
const TIMEFRAME = '15m';
const STARTING_CAPITAL = 10_000;
const WINDOW_DURATION_MS = 15 * 60_000;
const ENTRY_DELAY_MS = 90_000;
const ENTRY_MIN_ASK = 0.70;
const ENTRY_MAX_ASK = 0.72;
const TARGET_SHARES = 300;
const STOP_LOSS_BID = 0.50;
const PREVIOUS_RESET_REQUEST_ID = 'invented-btc15m-first-entry-only-reset-20261230-v1';
const RESET_REQUEST_ID = 'invented-btc15m-no-dip-recovery-reset-20261231-v1';
const RECOVERY_PROFIT_TARGET = 10;
const MAX_QUOTE_AGE_MS = 3_000;
const MAX_SCHEDULES = 600;
const EPS = 1e-7;
const SIDES = Object.freeze(['UP', 'DOWN']);
const STRATEGY = Object.freeze({
  id: 'invented-btc15m-independent-dip-recovery-stop-050-paper-v1',
  name: 'BTC 15m · $0.70 entry with loss recovery',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze([TIMEFRAME]),
  windowDurationMs: WINDOW_DURATION_MS,
  startingCapital: STARTING_CAPITAL,
  entryDelaySeconds: ENTRY_DELAY_MS / 1000,
  entryMinAsk: ENTRY_MIN_ASK,
  entryMaxAsk: ENTRY_MAX_ASK,
  sharesPerEntry: TARGET_SHARES,
  recoveryProfitTargetUsd: RECOVERY_PROFIT_TARGET,
  stopLossBestBid: STOP_LOSS_BID,
  entryBehavior: 'After the first 90 seconds, buy the first side with an ask from $0.70 through $0.72. The normal size is 300 shares. After a stop, the bot can buy again in the same window.',
  entryRule: 'One position at a time and one trade per window unless a stop starts recovery. A recovery buy is sized so that a $1 win repays all stopped losses plus $10 after fees, with no size limit. An unfinished recovery carries into later windows.',
  execution: 'Paper-only. Require a fresh matching CLOB book, full visible ask depth for the whole order at or below $0.72, and enough cash including market fees. Do not record partial buys.',
  exitRule: 'A fresh same-side best bid at or below $0.50 activates a marketable paper sell through visible bids. Sell available depth at recorded prices and fees; leave any remainder open with the stop active. Unstopped shares settle against the official Polymarket result.',
  warning: 'This is a paper simulation, not a profitability guarantee. The $0.50 stop is a trigger, not a guaranteed fill price; thin bid depth can leave shares open.',
});

function emptyRecovery() {
  return { active: false, netPnl: 0, stopCount: 0 };
}

function emptyAccount() {
  return {
    initialCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    positions: [],
    history: [],
    equityCurve: [],
    recovery: emptyRecovery(),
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
    entered: false,
    entryNumberInWindow: null,
    enteredAt: null,
    positionId: null,
    stopLossTriggeredAt: null,
    stopLossState: null,
  };
}

function blankSideStates() {
  return Object.fromEntries(SIDES.map(side => [side, blankSideState()]));
}

// Shares whose $1 win nets targetProfit after buying up the visible asks.
function recoveryShares(quote, market, targetProfit) {
  const rate = market?.feesEnabled === false ? 0 : Number(market?.feeSchedule?.rate);
  const exponent = market?.feesEnabled === false ? 1 : Number(market?.feeSchedule?.exponent);
  let shares = 0;
  let needed = targetProfit;
  for (const level of [...(quote.asks || [])].sort((a, b) => Number(a.price) - Number(b.price))) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (price > ENTRY_MAX_ASK + EPS) break;
    if (!(price > 0 && price < 1) || !(depth > 0)) continue;
    const edge = 1 - price - rate * Math.pow(price * (1 - price), exponent);
    const take = Math.min(depth, needed / edge);
    shares += take;
    needed -= take * edge;
    if (needed <= EPS) return Math.ceil(shares * 100 - 1e-6) / 100;
  }
  return null;
}

function entryWinRates(history) {
  const result = {
    first: { closedTrades: 0, wins: 0, losses: 0, breakeven: 0, winRate: null },
    second: { closedTrades: 0, wins: 0, losses: 0, breakeven: 0, winRate: null },
  };
  for (const trade of history || []) {
    const number = Number(trade.entryNumberInWindow);
    const key = number === 1 ? 'first' : number >= 2 ? 'second' : null;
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
        sideState.stopLossTriggeredAt = Number(position.stopLossTriggeredAt) || null;
        sideState.stopLossState = position.stopLossState || null;
      });
      const schedule = {
        windowStart: Number(market.start),
        sides,
        entriesOpened: orderedPositions.length,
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
        recovery: { ...emptyRecovery(), ...account.recovery },
      },
    };
    this.events = Array.isArray(saved.events) ? JSON.parse(JSON.stringify(saved.events)) : [];
    this.windowSchedules = saved.windowSchedules && typeof saved.windowSchedules === 'object'
      ? JSON.parse(JSON.stringify(saved.windowSchedules)) : {};
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId;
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

  // Folds each closed trade into the recovery total once. A stopped loss starts
  // recovery; every later result counts until the total reaches the target.
  applyRecovery() {
    const account = this.accounts[TIMEFRAME];
    const closed = account.history
      .filter(trade => trade.recoveryEligible && !trade.recoveryApplied
        && trade.pnl != null && Number.isFinite(Number(trade.pnl)))
      .sort((a, b) => Number(a.closedAt) - Number(b.closedAt));
    for (const trade of closed) {
      trade.recoveryApplied = true;
      this.dirty = true;
      const recovery = account.recovery;
      const pnl = Number(trade.pnl);
      if (!recovery.active && !(trade.stopLossTriggeredAt && pnl < 0)) continue;
      recovery.active = true;
      recovery.netPnl = Number((recovery.netPnl + pnl).toFixed(5));
      if (trade.stopLossTriggeredAt) recovery.stopCount += 1;
      if (recovery.netPnl >= RECOVERY_PROFIT_TARGET - EPS) {
        this.log(`Recovery complete at +$${recovery.netPnl.toFixed(2)}; size returns to ${TARGET_SHARES} shares.`);
        account.recovery = emptyRecovery();
      }
    }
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

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== TIMEFRAME || !record || !market) return;
    const schedule = this.scheduleFor(market);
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
    const entryDelayRemainingSeconds = Math.max(0,
      Math.ceil((Number(market.start) + ENTRY_DELAY_MS - now) / 1000));

    this.applyRecovery();

    if (entryDelayRemainingSeconds > 0) {
      record.status = `Entries unlock in ${entryDelayRemainingSeconds}s`;
      return;
    }

    const entrySideOrder = [...SIDES].sort((left, right) => {
      const leftAt = Number(record.quotes[left]?.updatedAt);
      const rightAt = Number(record.quotes[right]?.updatedAt);
      const leftOrder = Number.isFinite(leftAt) ? leftAt : Number.POSITIVE_INFINITY;
      const rightOrder = Number.isFinite(rightAt) ? rightAt : Number.POSITIVE_INFINITY;
      return leftOrder - rightOrder || SIDES.indexOf(left) - SIDES.indexOf(right);
    });
    const account = this.accounts[TIMEFRAME];
    const windowOpen = () => account.positions
      .some(position => Number(position.windowStart) === Number(market.start));
    // A recovery size depends on every earlier result being known.
    const unsettled = account.recovery.active && account.positions
      .some(position => Number(position.windowStart) < Number(market.start));
    for (const side of entrySideOrder) {
      if (unsettled || windowOpen()
        || (schedule.entriesOpened > 0 && !account.recovery.active)) break;
      const sideState = schedule.sides[side];
      if (!this.freshEntryQuote(record, market, side, now)) continue;
      const quote = record.quotes[side];
      const ask = Number(quote.bestAsk);
      if (ask < ENTRY_MIN_ASK - EPS || ask > ENTRY_MAX_ASK + EPS) continue;
      // Buying with the bid already at the stop would sell straight back.
      if (quote.bestBid == null || Number(quote.bestBid) <= STOP_LOSS_BID + EPS) continue;

      const marketFeesValid = market.feesEnabled === false
        || (Number.isFinite(Number(market.feeSchedule?.rate))
          && Number.isFinite(Number(market.feeSchedule?.exponent)));
      if (!marketFeesValid) {
        record.status = 'Waiting for the market fee schedule';
        continue;
      }
      const recoveryTargetProfit = account.recovery.active
        ? Number((RECOVERY_PROFIT_TARGET - account.recovery.netPnl).toFixed(5)) : null;
      const targetShares = recoveryTargetProfit == null
        ? TARGET_SHARES : recoveryShares(quote, market, recoveryTargetProfit);
      const plan = targetShares && buildFixedShareBuyPlan(
        quote,
        market,
        Number(account.cash),
        targetShares,
        ENTRY_MAX_ASK,
      );
      if (!plan) {
        record.status = `Waiting for enough ${side} depth and cash at or below $${ENTRY_MAX_ASK.toFixed(2)} for the ${targetShares ? `${targetShares}-share` : 'recovery'} order`;
        schedule.lastDecision = {
          status: 'WAITING_FOR_FULL_FILL',
          side,
          shares: targetShares,
          ask,
          at: now,
        };
        continue;
      }

      const entryNumberInWindow = schedule.entriesOpened + 1;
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
        requestedShares: targetShares,
        shares: plan.shares,
        remainingShares: plan.shares,
        initialShares: plan.shares,
        soldShares: 0,
        cost: plan.cost,
        initialCost: plan.cost,
        totalCost: plan.totalCost,
        entryPrice: plan.entryPrice,
        entryAsk: ask,
        recoveryEligible: true,
        isRecovery: recoveryTargetProfit != null,
        recoveryTargetProfit,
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
        entryModel: '15-minute Polymarket CLOB entry band',
        entryReason: `The ${side} ask was in the $${ENTRY_MIN_ASK.toFixed(2)}–$${ENTRY_MAX_ASK.toFixed(2)} band; bought ${plan.shares} shares${recoveryTargetProfit == null ? '' : ` to recover $${recoveryTargetProfit.toFixed(2)}`}.`,
        mark: null,
      };

      account.cash = Number((account.cash - plan.totalCost).toFixed(5));
      position.mark = this.mark(position, quote, now);
      account.positions.unshift(position);
      sideState.entered = true;
      sideState.entryNumberInWindow = entryNumberInWindow;
      sideState.enteredAt = now;
      sideState.positionId = id;
      sideState.stopLossTriggeredAt = null;
      sideState.stopLossState = null;
      schedule.entriesOpened += 1;
      schedule.lastDecision = {
        status: 'TRADED',
        side,
        entryNumberInWindow,
        shares: plan.shares,
        triggerAsk: ask,
        averageEntryPrice: plan.entryPrice,
        fees: plan.fees,
        positionId: id,
        at: now,
      };
      this.dirty = true;
      this.log(`15m ${side} entry ${entryNumberInWindow}: ${plan.shares} shares; average fill $${plan.entryPrice.toFixed(4)} plus $${plan.fees.toFixed(4)} fees.`);
    }

    const openCount = this.accounts[TIMEFRAME].positions
      .filter(position => Number(position.windowStart) === Number(market.start)).length;
    if (pendingStop) {
      record.status = 'Stop triggered; selling visible bids and keeping any unsold shares under the stop';
    } else if (openCount) {
      record.status = `${openCount} position(s) open; waiting for a stop trigger`;
    } else if (unsettled) {
      record.status = 'Waiting for the earlier recovery trade to settle before sizing the next one';
    } else if (account.recovery.active) {
      record.status = 'Recovery armed; waiting for an ask from $0.70 to $0.72';
    } else if (schedule.entriesOpened) {
      record.status = 'This window has had its trade';
    } else {
      record.status = 'Waiting for an ask from $0.70 to $0.72';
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
      recovery: { ...this.accounts[TIMEFRAME].recovery },
    };
    const sideStates = schedule?.sides || blankSideStates();
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      account,
      accounts: { [TIMEFRAME]: account },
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
        entriesOpened: schedule?.entriesOpened || 0,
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
    };
  }
}

DipRecovery15mBot.STRATEGY = STRATEGY;
DipRecovery15mBot.STARTING_CAPITAL = STARTING_CAPITAL;
DipRecovery15mBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
DipRecovery15mBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
DipRecovery15mBot.buildFixedShareBuyPlan = buildFixedShareBuyPlan;

module.exports = DipRecovery15mBot;
