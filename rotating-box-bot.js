'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const SIDES = ['UP', 'DOWN'];
const EPS = 1e-6;
const RESET_REQUEST_ID = 'rotating-boxes-fresh-paper-20261201-v1';

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-rotating-boxes-v12',
  version: 12,
  name: 'BTC 5m · Rotating UP/DOWN boxes',
  mode: 'PAPER',
  timeframes: ['5m'],
  baseShares: 100,
  entryPrices: Object.freeze({ UP: 0.70, DOWN: 0.30 }),
  maxEntriesPerWindow: 1,
  submissionLatencyMs: 500,
  orderType: 'TAKER_IOC_LIMITED_BY_BOX_PRICE',
  profitTransfer: 'Boxes alternate after a filled entry. Once the prior position officially resolves, its positive net P&L is added as order value to the opposite box. Each box keeps a 100-share base.',
  exits: 'Hold to official market resolution. No fractal signals, synthetic take-profit, stop-loss or intra-window exits.',
  entryRule: 'UP qualifies when a fresh UP best ask is at or below $0.70. DOWN qualifies when a fresh DOWN best ask is at or below $0.30. At most one box may enter per five-minute window; after a filled entry, the opposite box is next.',
  warning: 'Unproven paper-only strategy. Fees, visible asks, available cash and post-latency book freshness are included. Partial visible-depth fills are recorded at actual prices.',
});

function initialBoxes() {
  return Object.fromEntries(SIDES.map(side => [side, {
    side,
    baseShares: STRATEGY.baseShares,
    entryPrice: STRATEGY.entryPrices[side],
    pendingProfit: 0,
    realizedPnl: 0,
    trades: 0,
    wins: 0,
    losses: 0,
    profitReceived: 0,
    profitTransferred: 0,
    profitInvested: 0,
    lastResult: null,
  }]));
}

function validFeeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

function feePerShare(price, fees) {
  return fees.rate * Math.pow(price * (1 - price), fees.exponent);
}

function planPurchase({ asks, cash, threshold, baseShares, profitBudget, fees }) {
  let baseRemaining = baseShares;
  let profitRemaining = Math.max(0, profitBudget);
  let shares = 0, cost = 0, entryFees = 0, profitValueUsed = 0;
  const fills = [];

  for (const level of asks || []) {
    if (!Number.isFinite(level.price) || level.price <= 0 || level.price > threshold + EPS
      || !Number.isFinite(level.size) || level.size <= EPS) continue;
    let available = level.size;
    const perShareFee = feePerShare(level.price, fees);

    if (baseRemaining > EPS) {
      const affordable = Math.max(0, cash - cost - entryFees - 0.00001)
        / (level.price + perShareFee);
      const quantity = Math.floor(Math.min(baseRemaining, available, affordable) * 1e6) / 1e6;
      if (quantity > EPS) {
        const fee = Number((quantity * perShareFee).toFixed(5));
        fills.push({ price: level.price, shares: quantity, fee, allocation: 'BASE' });
        shares += quantity; cost += quantity * level.price; entryFees += fee;
        baseRemaining -= quantity; available -= quantity;
      }
    }

    if (baseRemaining <= EPS && profitRemaining > EPS && available > EPS) {
      const affordable = Math.max(0, cash - cost - entryFees - 0.00001)
        / (level.price + perShareFee);
      const quantity = Math.floor(Math.min(available, profitRemaining / level.price, affordable) * 1e6) / 1e6;
      if (quantity > EPS) {
        const grossValue = quantity * level.price;
        const fee = Number((quantity * perShareFee).toFixed(5));
        fills.push({ price: level.price, shares: quantity, fee, allocation: 'TRANSFERRED_PROFIT' });
        shares += quantity; cost += grossValue; entryFees += fee;
        profitRemaining -= grossValue; profitValueUsed += grossValue;
      }
    }
  }

  if (shares <= EPS) return null;
  return {
    shares, cost, entryFees, fees: entryFees, fills,
    entryPrice: cost / shares,
    baseSharesFilled: Math.min(baseShares, shares - fills.filter(f => f.allocation === 'TRANSFERRED_PROFIT')
      .reduce((sum, f) => sum + f.shares, 0)),
    baseSharesUnfilled: Math.max(0, baseRemaining),
    profitValueUsed,
    profitValueUnspent: Math.max(0, profitRemaining),
  };
}

class RotatingBoxBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.boxes = initialBoxes();
    this.windowEntries = {};
    this.entryOrders = [];
    this.transfers = [];
    this.tradeSequence = 0;
    this.nextBoxToFire = null;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    for (const record of Object.values(this.records)) {
      record.decision = null;
      record.selectedBox = null;
    }
  }

  fresh(q, market, side, now) {
    return !!q && q.tokenId === market.tokens[side]
      && Number.isFinite(q.bestAsk)
      && q.updatedAt <= now && now - q.updatedAt <= 3000
      && q.exchangeAt <= now && now - q.exchangeAt <= 3000
      && q.updatedAt >= market.start;
  }

  windowEntry(start) {
    const key = String(start);
    if (!this.windowEntries[key]) {
      this.windowEntries[key] = { windowStart: start, status: 'AVAILABLE', side: null };
    }
    return this.windowEntries[key];
  }

  trimWindowEntries() {
    const keys = Object.keys(this.windowEntries).sort((a, b) => Number(a) - Number(b));
    for (const key of keys.slice(0, Math.max(0, keys.length - 40))) delete this.windowEntries[key];
  }

  setDecision(record, action, reason, extra = {}) {
    record.status = reason;
    record.decision = { at: this.now(), windowStart: record.market?.start ?? null, action, reason, ...extra };
  }

  selectBox(record, market, now) {
    const allowedSides = this.nextBoxToFire ? [this.nextBoxToFire] : SIDES;
    const eligible = allowedSides.filter(side => {
      const q = record.quotes[side];
      return this.fresh(q, market, side, now)
        && q.bestAsk <= STRATEGY.entryPrices[side] + EPS;
    });
    if (eligible.length === 0) return {
      side: null,
      reason: this.nextBoxToFire
        ? `${this.nextBoxToFire} is next; waiting for its ask to reach $${STRATEGY.entryPrices[this.nextBoxToFire].toFixed(2)} or lower.`
        : 'Waiting for UP ask ≤ $0.70 or DOWN ask ≤ $0.30.',
    };
    if (eligible.length === 1) return { side: eligible[0] };

    const scored = eligible.map(side => ({
      side,
      discount: (STRATEGY.entryPrices[side] - record.quotes[side].bestAsk) / STRATEGY.entryPrices[side],
    })).sort((a, b) => b.discount - a.discount);
    if (Math.abs(scored[0].discount - scored[1].discount) <= EPS) {
      return { side: null, reason: 'Both boxes qualify equally; skipping this window rather than choosing a side arbitrarily.' };
    }
    return { side: scored[0].side, tieBreak: 'Greater percentage discount to its box entry price.' };
  }

  consider(timeframe, now) {
    const record = this.records[timeframe], market = record?.market, account = this.accounts[timeframe];
    if (timeframe !== '5m' || !record || !market || !account || now < market.start || now >= market.end) {
      if (record) record.status = 'Waiting for the current five-minute window';
      return;
    }

    if (record.decision && record.decision.windowStart !== market.start) {
      record.decision = null;
      record.selectedBox = null;
    }
    this.trimWindowEntries();
    const state = this.windowEntry(market.start);
    const heldThisWindow = account.positions.find(p => p.windowStart === market.start);
    if (heldThisWindow) {
      this.setDecision(record, 'HOLD', `${heldThisWindow.side} box already entered this window; holding to official resolution.`, {
        side: heldThisWindow.side, positionId: heldThisWindow.id,
      });
      return;
    }
    const awaitingOfficialResult = account.positions.find(p => p.windowEnd <= now);
    if (awaitingOfficialResult) {
      this.setDecision(record, 'WAIT',
        `Waiting for the official result of the prior ${awaitingOfficialResult.side} trade before opening the next box.`);
      return;
    }
    if (state.status === 'FILLED' || state.status === 'PARTIALLY_FILLED'
      || state.status === 'NO_FILL' || state.status === 'CANCELLED') {
      record.selectedBox = state.side;
      this.setDecision(record, ['FILLED', 'PARTIALLY_FILLED'].includes(state.status) ? 'BOUGHT' : 'WAIT',
        state.reason || 'One entry request has already been used this window.', { side: state.side });
      return;
    }

    if (state.status === 'PENDING') {
      const side = state.side, q = record.quotes[side], dueAt = state.dueAt;
      if (now < dueAt) {
        this.setDecision(record, 'PENDING', `${side} trigger reached; waiting 500 ms for a fresh executable book.`, {
          side, dueAt, entryPrice: state.entryPrice,
        });
        return;
      }
      if (!this.fresh(q, market, side, now) || q.updatedAt < dueAt || q.exchangeAt < dueAt) {
        if (now - state.requestedAt <= 5000) {
          this.setDecision(record, 'PENDING', `Waiting for a matching ${side} order book published after the 500 ms latency.`, {
            side, dueAt, entryPrice: state.entryPrice,
          });
          return;
        }
        state.status = 'CANCELLED';
        state.reason = 'No fresh post-latency book; the one window entry request was cancelled.';
        this.dirty = true;
        this.setDecision(record, 'WAIT', state.reason, { side });
        return;
      }
      if (q.bestAsk > state.entryPrice + EPS) {
        state.status = 'CANCELLED';
        state.reason = `${side} ask moved above its $${state.entryPrice.toFixed(2)} limit after latency; no fill and no opposite-box retry this window.`;
        this.dirty = true;
        this.setDecision(record, 'WAIT', state.reason, { side });
        return;
      }
      this.executeEntry(timeframe, record, market, state, q, now);
      return;
    }

    const selected = this.selectBox(record, market, now);
    if (!selected.side) {
      this.setDecision(record, 'WAIT', selected.reason);
      return;
    }
    const side = selected.side, threshold = STRATEGY.entryPrices[side];
    const fees = validFeeSchedule(market);
    if (!fees) {
      this.setDecision(record, 'WAIT', 'Official entry fee schedule unavailable; no order placed.', { side });
      return;
    }
    const q = record.quotes[side];
    state.status = 'PENDING';
    state.side = side;
    state.requestedAt = now;
    state.dueAt = now + STRATEGY.submissionLatencyMs;
    state.entryPrice = threshold;
    state.profitBudget = this.boxes[side].pendingProfit;
    state.requestedShares = STRATEGY.baseShares + state.profitBudget / threshold;
    state.tieBreak = selected.tieBreak || null;
    record.selectedBox = side;
    this.dirty = true;
    this.setDecision(record, 'PENDING',
      `${side} box triggered at or below $${threshold.toFixed(2)}; post-latency limit entry pending.`,
      { side, entryPrice: threshold, requestedShares: state.requestedShares, dueAt: state.dueAt });
  }

  executeEntry(timeframe, record, market, state, q, now) {
    const account = this.accounts[timeframe], side = state.side, box = this.boxes[side];
    const fees = validFeeSchedule(market);
    if (!fees) {
      state.status = 'NO_FILL'; state.reason = 'Official entry fee schedule unavailable; no fill.';
      this.dirty = true; this.setDecision(record, 'WAIT', state.reason, { side });
      return;
    }
    const plan = planPurchase({
      asks: q.asks, cash: account.cash, threshold: state.entryPrice,
      baseShares: STRATEGY.baseShares, profitBudget: state.profitBudget, fees,
    });
    if (!plan) {
      state.status = 'NO_FILL';
      state.reason = `No executable ${side} shares at or below $${state.entryPrice.toFixed(2)}; window entry used.`;
      this.entryOrders.unshift({
        id: `box-${market.start}-${side}-${++this.tradeSequence}`, windowStart: market.start,
        side, status: 'NO_FILL', requestedShares: state.requestedShares,
        filledShares: 0, limitPrice: state.entryPrice, requestedAt: state.requestedAt,
        executedAt: now, fees: 0,
      });
      this.entryOrders = this.entryOrders.slice(0, 200);
      this.dirty = true; this.setDecision(record, 'WAIT', state.reason, { side });
      return;
    }

    const id = `box-${market.start}-${side}-${++this.tradeSequence}`;
    const position = {
      id, strategyId: STRATEGY.id, timeframe, marketId: market.id, marketSlug: market.slug,
      title: market.title, tokenId: market.tokens[side], side, boxSide: side,
      windowStart: market.start, windowEnd: market.end,
      ...plan, initialShares: plan.shares, initialCost: plan.cost, entryFees: plan.entryFees,
      exitFees: 0, proceeds: 0, payout: 0, feeRate: fees.rate, feeExponent: fees.exponent,
      baseShares: STRATEGY.baseShares, baseSharesRequested: STRATEGY.baseShares,
      transferredProfitAtEntry: state.profitBudget, transferredProfitUsed: plan.profitValueUsed,
      openedAt: now, mark: null, status: 'OPEN',
      entryReason: `${side} box: best ask at or below $${state.entryPrice.toFixed(2)}.`,
      fillModel: 'POST_LATENCY_TAKER_IOC_LIMITED_VISIBLE_DEPTH',
    };
    account.cash -= plan.cost + plan.entryFees;
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);

    box.pendingProfit = Math.max(0, box.pendingProfit - plan.profitValueUsed);
    box.profitInvested += plan.profitValueUsed;
    const order = {
      id, windowStart: market.start, side, status: plan.shares >= state.requestedShares - EPS ? 'FILLED' : 'PARTIALLY_FILLED',
      requestedAt: state.requestedAt, executedAt: now, actualLatencyMs: now - state.requestedAt,
      requestedShares: state.requestedShares, filledShares: plan.shares,
      baseSharesFilled: plan.baseSharesFilled, profitOrderValue: plan.profitValueUsed,
      profitOrderValueUnspent: plan.profitValueUnspent, limitPrice: state.entryPrice,
      averagePrice: plan.entryPrice, fees: plan.entryFees, fills: plan.fills,
    };
    this.entryOrders.unshift(order);
    this.entryOrders = this.entryOrders.slice(0, 200);
    state.status = plan.shares >= state.requestedShares - EPS ? 'FILLED' : 'PARTIALLY_FILLED';
    state.positionId = id; state.actualShares = plan.shares;
    state.averagePrice = plan.entryPrice; state.fees = plan.entryFees;
    state.reason = `${side} entered; no second box entry this window.`;
    this.nextBoxToFire = side === 'UP' ? 'DOWN' : 'UP';
    this.dirty = true;
    this.setDecision(record, 'BOUGHT', state.reason, {
      side, positionId: id, shares: plan.shares, baseSharesFilled: plan.baseSharesFilled,
      entryPrice: plan.entryPrice, profitValueUsed: plan.profitValueUsed,
    });
    this.log(`${side} box bought ${plan.shares.toFixed(2)} shares at $${plan.entryPrice.toFixed(4)}; transferred order value used $${plan.profitValueUsed.toFixed(2)}; entry fees $${plan.entryFees.toFixed(4)}.`);
  }

  async settle(now) {
    const history = this.accounts['5m'].history;
    const before = new Set(history.map(p => p.id));
    await super.settle(now);
    const newlyResolved = history.filter(p => !before.has(p.id) && p.strategyId === STRATEGY.id);
    for (const position of newlyResolved) {
      const side = position.boxSide || position.side;
      const box = this.boxes[side], recipientSide = side === 'UP' ? 'DOWN' : 'UP';
      if (!box) continue;
      box.trades += 1;
      box.realizedPnl += position.pnl || 0;
      const won = position.pnl > 0;
      if (won) box.wins += 1;
      else if (position.pnl < 0) box.losses += 1;
      box.lastResult = {
        at: position.closedAt, marketTitle: position.title, positionId: position.id,
        side, winner: position.winner, shares: position.initialShares, entryPrice: position.entryPrice,
        pnl: position.pnl, outcome: won ? 'WIN' : position.pnl < 0 ? 'LOSS' : 'BREAKEVEN',
      };
      position.profitTransferred = 0;
      position.profitTransferredTo = null;
      if (position.pnl > EPS) {
        const recipient = this.boxes[recipientSide];
        recipient.pendingProfit += position.pnl;
        recipient.profitReceived += position.pnl;
        box.profitTransferred += position.pnl;
        position.profitTransferred = position.pnl;
        position.profitTransferredTo = recipientSide;
        this.transfers.unshift({
          at: position.closedAt, fromBox: side, toBox: recipientSide,
          amount: position.pnl, sourceTradeId: position.id, status: 'READY_FOR_NEXT_ELIGIBLE_WINDOW',
        });
        this.transfers = this.transfers.slice(0, 200);
        this.log(`${side} box net profit $${position.pnl.toFixed(2)} transferred to ${recipientSide} for its next eligible window.`);
      } else {
        this.transfers.unshift({
          at: position.closedAt, fromBox: side, toBox: recipientSide,
          amount: 0, sourceTradeId: position.id, status: 'NO_PROFIT_TO_TRANSFER',
        });
        this.transfers = this.transfers.slice(0, 200);
      }
      this.dirty = true;
    }
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const now = this.now();
    const previous = savedLedger?.accounts?.['5m'];
    this.accounts = { '5m': { initialCapital: 1500, cash: 1500, positions: [], history: [], equityCurve: [] } };
    this.events = [];
    this.boxes = initialBoxes();
    this.windowEntries = {};
    this.entryOrders = [];
    this.transfers = [];
    this.tradeSequence = 0;
    this.nextBoxToFire = null;
    this.historyResetRequestId = requestId;
    this.ledgerReset = {
      requestId, at: now, fromStrategyId: savedLedger?.strategyId || null, toStrategyId: STRATEGY.id,
      initialCapital: 1500, archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: previous?.history?.length || 0, archivedOpen: previous?.positions?.length || 0,
      previousCash: previous?.cash ?? null,
      reason: 'User requested a new paper history for the rotating two-box strategy.',
    };
    this.log(savedLedger
      ? 'Archived the prior paper ledger and reset this strategy to $1,500; the archive was preserved.'
      : 'Started a fresh $1,500 paper ledger for the rotating two-box strategy.');
    this.dirty = true;
  }

  restoreLedger(saved) {
    if (saved.strategyId !== STRATEGY.id || !saved.accounts?.['5m']) {
      throw new Error('Wrong paper ledger for rotating two-box strategy');
    }
    const account = saved.accounts['5m'];
    if (!Number.isFinite(account.cash) || !Array.isArray(account.positions) || !Array.isArray(account.history)) {
      throw new Error('Invalid saved rotating-box account');
    }
    if (account.positions.some(p => p.strategyId !== STRATEGY.id)
      || account.history.some(p => p.strategyId !== STRATEGY.id)) {
      throw new Error('Saved paper ledger contains positions from another strategy');
    }
    this.accounts = saved.accounts;
    this.events = saved.events || [];
    this.boxes = saved.boxes || initialBoxes();
    for (const side of SIDES) {
      if (!this.boxes[side] || this.boxes[side].side !== side
        || !Number.isFinite(this.boxes[side].pendingProfit) || this.boxes[side].pendingProfit < 0) {
        throw new Error(`Invalid ${side} box state in saved paper ledger`);
      }
    }
    this.windowEntries = saved.windowEntries || {};
    this.entryOrders = saved.entryOrders || [];
    this.transfers = saved.transfers || [];
    this.tradeSequence = Number.isInteger(saved.tradeSequence) ? saved.tradeSequence : 0;
    this.nextBoxToFire = saved.nextBoxToFire || null;
    if (this.nextBoxToFire !== null && !SIDES.includes(this.nextBoxToFire)) {
      throw new Error('Invalid next-box selector in saved paper ledger');
    }
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId || null;
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = structuredClone({
      strategyId: STRATEGY.id, accounts: this.accounts, events: this.events,
      boxes: this.boxes, windowEntries: this.windowEntries, entryOrders: this.entryOrders,
      transfers: this.transfers, tradeSequence: this.tradeSequence, nextBoxToFire: this.nextBoxToFire,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId, savedAt: this.now(),
    });
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try {
      await write; this.lastSavedAt = this.now(); this.persistenceError = null;
    } catch (error) {
      this.persistenceError = error.message;
      throw error;
    }
  }

  snapshot() {
    const now = this.now();
    const accounts = { '5m': this.account('5m', now) };
    const record = this.records['5m'];
    return {
      now, mode: 'PAPER', strategy: STRATEGY, status: this.status, lastError: this.lastError,
      account: accounts['5m'], accounts, markets: this.records, boxes: this.boxes,
      nextBoxToFire: this.nextBoxToFire,
      windowEntries: this.windowEntries, orders: this.entryOrders.slice(0, 100),
      transfers: this.transfers.slice(0, 100), events: this.events,
      currentWindow: record?.market ? {
        start: record.market.start, end: record.market.end, title: record.market.title,
        secondsElapsed: Math.max(0, Math.floor((now - record.market.start) / 1000)),
        secondsRemaining: Math.max(0, Math.ceil((record.market.end - now) / 1000)),
        selectedBox: record.selectedBox || null,
        decision: record.decision || null,
        quotes: Object.fromEntries(SIDES.map(side => {
          const q = record.quotes[side];
          return [side, q ? { bestBid: q.bestBid, bestAsk: q.bestAsk,
            updatedAt: q.updatedAt, exchangeAt: q.exchangeAt, tokenId: q.tokenId } : null];
        })),
      } : null,
      ledgerReset: this.ledgerReset, historyResetRequestId: this.historyResetRequestId,
      persistence: { enabled: !!this.ledgerStore, lastSavedAt: this.lastSavedAt, error: this.persistenceError },
    };
  }
}

RotatingBoxBot.STRATEGY = STRATEGY;
RotatingBoxBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
RotatingBoxBot.planPurchase = planPurchase;
RotatingBoxBot.quote = quote;
module.exports = RotatingBoxBot;
