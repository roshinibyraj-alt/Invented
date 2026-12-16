'use strict';

const HfSampleSwingBot = require('./hf-sample-swing-bot');
const { CalibratedBot } = require('./calibrated-bot');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'invented-btc5m-price-rung-ladder-reset-20261216-v3';
const SIDES = Object.freeze(['UP', 'DOWN']);
const ENTRY_START_SECONDS = 60;
const ENTRY_CUTOFF_SECONDS = 240;
const WINDOW_SECONDS = 300;
const SHARES_PER_RUNG = 100;
const FILL_TICK = 0.01;
const EXIT_BID_FLOOR = 0.50;
const EXIT_BID = 0.90;
const RUNGS = Object.freeze([
  { trigger: 0.50, limit: 0.40 },
  { trigger: 0.60, limit: 0.50 },
  { trigger: 0.70, limit: 0.60 },
  { trigger: 0.80, limit: 0.70 },
  { trigger: 0.90, limit: 0.80 },
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-price-rung-ladder-v1',
  name: 'BTC 5m · two-sided price-rung ladder',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  source: 'Polymarket CLOB best-ask and best-bid observations',
  entryRule: 'After 1:00, each side independently places one 100-share resting limit buy at each rung whose best ask is strictly above its trigger: $0.50→$0.40, $0.60→$0.50, $0.70→$0.60, $0.80→$0.70, and $0.90→$0.80.',
  sizing: '100 shares per rung, per side, per 5-minute market; available paper cash is reserved for open orders.',
  execution: 'Paper resting buys are eligible when a fresh best ask reaches at least $0.01 below the rung limit; visible asks confirm available shares, which are recorded at the exact posted limit with no maker fee.',
  exitRule: 'Stop placing entries and cancel unfilled rungs at 4:00. During the final minute, sell each position only when its best bid is between $0.50 and $0.90 inclusive; below $0.50, keep monitoring and wait for recovery into the range. Remaining shares settle at official resolution.',
  config: Object.freeze({
    entryStartSeconds: ENTRY_START_SECONDS,
    entryCutoffSeconds: ENTRY_CUTOFF_SECONDS,
    windowSeconds: WINDOW_SECONDS,
    sharesPerRung: SHARES_PER_RUNG,
    fillBelowLimitBy: FILL_TICK,
    exitBestBidMin: EXIT_BID_FLOOR,
    exitBestBid: EXIT_BID,
    priceReference: 'best ask for triggers and buy-fill confirmation; best bid for exits',
    fees: 'zero on modeled resting buys; current market taker fee schedule on exits',
    rungs: RUNGS,
    maxRungsPerSidePerWindow: RUNGS.length,
  }),
  warning: 'Paper-only simulation. Resting-order fills are inferred from fresh visible asks and depth; queue position and unobserved trades are not available.',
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

function emptySide() {
  return {
    status: 'WAITING_FOR_ENTRY_WINDOW',
    trades: [],
    lastBestAsk: null,
    lastBestBid: null,
    lastQuoteAt: null,
    ordersPlaced: 0,
  };
}

function validLevel(level) {
  const price = Number(level?.price);
  const size = Number(level?.size);
  return Number.isFinite(price) && price > 0 && price < 1
    && Number.isFinite(size) && size > 0;
}

function restingOrderActive(order) {
  return order && ['OPEN', 'PARTIALLY_FILLED'].includes(order.status)
    && Number(order.remainingShares) > 1e-7;
}

class PriceRungLadderBot extends HfSampleSwingBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.windowState = {};
    this.tradeSequence = 0;
    this.historyResetRequestId = null;
    this.ledgerReset = null;
  }

  // The parent class supplies the live CLOB stream; its experimental model is not used.
  captureSamples() {}

  start() {
    CalibratedBot.prototype.start.call(this);
    this.sampleTimer = setInterval(() => {
      if (this.running) this.consider('5m', this.now());
    }, 1000);
    this.sampleTimer.unref?.();
  }

  stop() {
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    this.sampleTimer = null;
    this.closeMarketStream();
    this.btcFeed.stop();
    CalibratedBot.prototype.stop.call(this);
  }

  stateFor(windowStart) {
    const start = Number(windowStart);
    const key = String(start);
    if (!this.windowState[key]) {
      this.windowState[key] = {
        windowStart: start,
        status: 'WAITING_FOR_ENTRY_WINDOW',
        decision: {
          at: this.now(),
          status: 'WAITING_FOR_ENTRY_WINDOW',
          reason: 'Waiting for the first minute of the 5-minute market.',
        },
        sides: { UP: emptySide(), DOWN: emptySide() },
        orders: [],
        crossedAboveNinety: false,
        crossedAboveNinetyAt: null,
        exitTriggered: false,
        exitReason: null,
        exitTriggeredAt: null,
        depthLedger: { UP: { asks: {}, bids: {} }, DOWN: { asks: {}, bids: {} } },
      };
      const keep = Object.keys(this.windowState)
        .map(Number).sort((a, b) => b - a).slice(0, 3);
      for (const oldKey of Object.keys(this.windowState)) {
        if (!keep.includes(Number(oldKey))) delete this.windowState[oldKey];
      }
    }
    return this.windowState[key];
  }

  freshBook(record, market, side, now) {
    const q = record?.quotes?.[side];
    return q && String(q.tokenId) === String(market.tokens?.[side])
      && Number.isFinite(Number(q.updatedAt)) && now >= Number(q.updatedAt)
      && now - Number(q.updatedAt) <= 3000;
  }

  freshAskQuote(record, market, side, now) {
    const q = record?.quotes?.[side];
    return this.freshBook(record, market, side, now)
      && Number.isFinite(Number(q.bestAsk)) && Number(q.bestAsk) > 0 && Number(q.bestAsk) < 1;
  }

  freshBidQuote(record, market, side, now) {
    const q = record?.quotes?.[side];
    return this.freshBook(record, market, side, now)
      && Number.isFinite(Number(q.bestBid)) && Number(q.bestBid) > 0 && Number(q.bestBid) < 1;
  }

  allActiveOrders() {
    return Object.values(this.windowState).flatMap((state) =>
      (state.orders || []).filter(restingOrderActive));
  }

  reservedCash() {
    return this.allActiveOrders().reduce((sum, order) =>
      sum + Number(order.remainingShares) * Number(order.limitPrice), 0);
  }

  cancelOpenOrders(state, reason, now) {
    let changed = false;
    for (const order of state.orders) {
      if (!restingOrderActive(order)) continue;
      order.status = reason === 'EXIT' ? 'CANCELLED_FOR_EXIT' : 'CANCELLED_AT_4_MINUTES';
      order.cancelledAt = now;
      order.cancelReason = reason;
      changed = true;
    }
    if (changed) this.dirty = true;
  }

  placeTriggeredOrders(state, market, record, now, elapsed) {
    if (elapsed < ENTRY_START_SECONDS || elapsed >= ENTRY_CUTOFF_SECONDS || state.exitTriggered) return;
    const account = this.accounts['5m'];
    for (const side of SIDES) {
      const q = record.quotes?.[side];
      if (!this.freshAskQuote(record, market, side, now)) {
        state.sides[side].status = 'WAITING_FOR_FRESH_BOOK';
        continue;
      }
      const ask = Number(q.bestAsk);
      state.sides[side].lastBestAsk = ask;
      state.sides[side].lastBestBid = Number(q.bestBid);
      state.sides[side].lastQuoteAt = q.updatedAt;
      state.sides[side].status = 'MONITORING_PRICE_RUNGS';
      for (let index = 0; index < RUNGS.length; index += 1) {
        const rung = RUNGS[index];
        const rungId = `R${index + 1}`;
        const exists = state.orders.some((order) =>
          order.side === side && order.rungId === rungId);
        if (exists || !(ask > rung.trigger)) continue;
        const reservedByOthers = this.reservedCash();
        const available = Math.max(0, account.cash - reservedByOthers);
        const reserveRequired = SHARES_PER_RUNG * rung.limit;
        if (available + 1e-7 < reserveRequired) {
          state.orders.push({
            id: `plr-${market.start}-${side}-${rungId}`,
            strategyId: STRATEGY.id,
            side,
            rungId,
            triggerPrice: rung.trigger,
            limitPrice: rung.limit,
            requestedShares: SHARES_PER_RUNG,
            filledShares: 0,
            remainingShares: SHARES_PER_RUNG,
            averageFillPrice: null,
            fills: [],
            status: 'SKIPPED_INSUFFICIENT_CASH',
            placedAt: now,
            reason: `Needed $${reserveRequired.toFixed(2)} collateral; only $${available.toFixed(2)} was free.`,
          });
          this.log(`${side} ${rungId} not placed because paper cash could not reserve $${reserveRequired.toFixed(2)}.`);
          this.dirty = true;
          continue;
        }
        state.orders.push({
          id: `plr-${market.start}-${side}-${rungId}`,
          strategyId: STRATEGY.id,
          side,
          rungId,
          triggerPrice: rung.trigger,
          limitPrice: rung.limit,
          requestedShares: SHARES_PER_RUNG,
          filledShares: 0,
          remainingShares: SHARES_PER_RUNG,
          averageFillPrice: null,
          fills: [],
          status: 'OPEN',
          placedAt: now,
          reason: `Best ask $${ask.toFixed(3)} exceeded the $${rung.trigger.toFixed(2)} trigger.`,
        });
        state.sides[side].ordersPlaced += 1;
        this.log(`${side} ${rungId}: placed a paper resting buy for 100 shares at $${rung.limit.toFixed(2)} after the ask exceeded $${rung.trigger.toFixed(2)}.`);
        this.dirty = true;
      }
    }
  }

  depthPool(state, side, bookSide, levels) {
    const ledger = state.depthLedger[side][bookSide];
    const activePrices = new Set();
    const pool = [];
    for (const level of levels.filter(validLevel)) {
      const priceKey = Number(level.price).toFixed(5);
      activePrices.add(priceKey);
      const previous = ledger[priceKey] || { seen: 0, available: 0 };
      previous.available = Math.min(
        Number(level.size),
        previous.available + Math.max(0, Number(level.size) - previous.seen),
      );
      previous.seen = Number(level.size);
      ledger[priceKey] = previous;
      pool.push({ price: Number(level.price), available: previous.available, ledger: previous });
    }
    for (const [priceKey, previous] of Object.entries(ledger)) {
      if (activePrices.has(priceKey)) continue;
      previous.seen = 0;
      previous.available = 0;
    }
    return pool;
  }

  fillEligibleOrders(state, market, record, now) {
    const account = this.accounts['5m'];
    const pending = state.orders
      .filter(restingOrderActive)
      .sort((a, b) => Number(b.limitPrice) - Number(a.limitPrice)
        || Number(a.placedAt) - Number(b.placedAt));
    for (const order of pending) {
      const q = record.quotes?.[order.side];
      if (!this.freshAskQuote(record, market, order.side, now)
        || Number(q.bestAsk) > Number(order.limitPrice) - FILL_TICK + 1e-9) continue;
      const levels = this.depthPool(state, order.side, 'asks', q.asks)
        .filter((level) => level.price <= Number(order.limitPrice) - FILL_TICK + 1e-9)
        .sort((a, b) => a.price - b.price);
      let position = account.positions.find((candidate) =>
        candidate.orderId === order.id && candidate.marketId === market.id);
      for (const level of levels) {
        if (order.remainingShares <= 1e-7) break;
        const reservedByOthers = this.reservedCash() - order.remainingShares * order.limitPrice;
        const spendableForOrder = Math.max(0, account.cash - Math.max(0, reservedByOthers));
        const fillPrice = Number(order.limitPrice);
        const shares = Math.min(
          Number(order.remainingShares),
          Number(level.available),
          spendableForOrder / fillPrice,
        );
        if (shares <= 1e-7) continue;
        const cost = shares * fillPrice;
        level.available -= shares;
        level.ledger.available = Math.max(0, level.ledger.available - shares);
        account.cash -= cost;
        order.filledShares += shares;
        order.remainingShares = Math.max(0, order.requestedShares - order.filledShares);
        order.fills.push({
          price: fillPrice,
          evidencePrice: level.price,
          shares,
          at: now,
          liquidity: 'RESTING_LIMIT',
        });
        const priorShares = position?.initialShares || 0;
        const priorCost = position?.cost || 0;
        if (!position) {
          position = {
            id: `plp-${market.start}-${order.side}-${order.rungId}`,
            strategyId: STRATEGY.id,
            orderId: order.id,
            rungId: order.rungId,
            timeframe: '5m',
            marketId: market.id,
            marketSlug: market.slug,
            title: market.title,
            tokenId: market.tokens[order.side],
            side: order.side,
            windowStart: Number(market.start),
            windowEnd: Number(market.end),
            initialShares: 0,
            shares: 0,
            entryPrice: 0,
            cost: 0,
            initialCost: 0,
            fees: 0,
            entryFees: 0,
            exitFees: 0,
            feeRate: this.takerFeeRate(market).rate,
            feeExponent: this.takerFeeRate(market).exponent,
            proceeds: 0,
            payout: 0,
            sales: [],
            openedAt: now,
            mark: null,
            status: 'OPEN',
            signalReason: `Best ask reached $${(order.limitPrice - FILL_TICK).toFixed(2)} or lower for ${order.rungId}.`,
          };
          account.positions.unshift(position);
        }
        position.initialShares = priorShares + shares;
        position.shares = Number(position.shares || 0) + shares;
        position.cost = priorCost + cost;
        position.initialCost = position.cost;
        position.entryPrice = position.cost / position.initialShares;
        position.lastFillAt = now;
        position.mark = this.mark(position, q, now);
        order.averageFillPrice = order.fills.reduce((sum, fill) =>
          sum + fill.price * fill.shares, 0) / order.filledShares;
        if (order.remainingShares <= 1e-7) {
          order.remainingShares = 0;
          order.status = 'FILLED';
          order.filledAt = now;
        } else {
          order.status = 'PARTIALLY_FILLED';
        }
        order.positionId = position.id;
        this.dirty = true;
      }
      if (order.filledShares > 0) {
        this.log(`${order.side} ${order.rungId}: filled ${order.filledShares.toFixed(2)} of 100 shares at an average $${order.averageFillPrice.toFixed(3)}; resting-buy fees $0.`);
      }
    }
  }

  takerFeeRate(market) {
    if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
    const rate = Number(market?.feeSchedule?.rate ?? market?.takerFeeRate ?? 0.05);
    const exponent = Number(market?.feeSchedule?.exponent ?? 1);
    return {
      rate: Number.isFinite(rate) && rate >= 0 && rate < 1 ? rate : 0.05,
      exponent: Number.isFinite(exponent) && exponent >= 0 ? exponent : 1,
    };
  }

  triggerExit(state, reason, now) {
    if (!state.exitTriggered) {
      state.exitTriggered = true;
      state.exitReason = reason;
      state.exitTriggeredAt = now;
      state.status = 'SELLING_OPEN_POSITIONS';
      this.cancelOpenOrders(state, 'EXIT', now);
      this.setDecision(state, 'EXIT_TRIGGERED', reason);
      this.log(reason);
      this.dirty = true;
    }
  }

  sellOpenPositions(state, market, record, now) {
    const account = this.accounts['5m'];
    const positions = account.positions
      .filter((position) => position.marketId === market.id && Number(position.shares) > 1e-7)
      .slice()
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt));
    for (const position of positions) {
      const q = record.quotes?.[position.side];
      if (!this.freshBidQuote(record, market, position.side, now)
        || !Array.isArray(q.bids) || !q.bids.length) continue;
      const fee = this.takerFeeRate(market);
      const levels = this.depthPool(state, position.side, 'bids', q.bids)
        .filter((level) => level.price >= EXIT_BID_FLOOR && level.price <= EXIT_BID)
        .sort((a, b) => b.price - a.price);
      for (const level of levels) {
        if (position.shares <= 1e-7) break;
        const shares = Math.min(Number(position.shares), Number(level.available));
        if (shares <= 1e-7) continue;
        const gross = shares * level.price;
        const feeAmount = Number((shares * fee.rate
          * Math.pow(level.price * (1 - level.price), fee.exponent)).toFixed(5));
        const net = Math.max(0, gross - feeAmount);
        level.available -= shares;
        level.ledger.available = Math.max(0, level.ledger.available - shares);
        position.shares = Math.max(0, position.shares - shares);
        position.proceeds += net;
        position.exitFees += feeAmount;
        position.fees += feeAmount;
        position.sales.push({
          price: level.price,
          shares,
          fee: feeAmount,
          at: now,
          liquidity: 'TAKER',
          reason: state.exitReason,
        });
        account.cash += net;
        this.dirty = true;
      }
      position.mark = this.mark(position, q, now);
      if (position.shares <= 1e-7) {
        position.shares = 0;
        position.closedAt = now;
        position.exitPrice = position.initialShares > 0
          ? (position.proceeds + position.exitFees) / position.initialShares : null;
        position.payout = position.proceeds;
        position.pnl = position.proceeds - position.cost - position.entryFees;
        position.status = 'SOLD';
        position.exitReason = state.exitReason;
        position.shares = position.initialShares;
        position.mark = null;
        account.positions = account.positions.filter((candidate) => candidate.id !== position.id);
        account.history.unshift(position);
        this.log(`${position.side} ${position.rungId} sold at available bids: ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)} net.`);
      } else if (position.sales.length) {
        position.status = 'EXIT_PARTIALLY_FILLED';
      }
    }
    const stillOpen = account.positions.some((position) =>
      position.marketId === market.id && Number(position.shares) > 1e-7);
    if (stillOpen) {
      state.status = 'WAITING_FOR_EXIT_PRICE_BAND';
      this.setDecision(state, 'WAITING_FOR_EXIT_PRICE_BAND',
        'The exit is active; waiting for each held-side bid to be within $0.50–$0.90 with visible depth.');
    } else {
      state.status = 'EXIT_COMPLETE';
      this.setDecision(state, 'EXIT_COMPLETE', state.exitReason || 'All open positions were sold.');
    }
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)) {
      if (record) record.status = 'Waiting for current BTC 5-minute market';
      return;
    }

    const state = this.stateFor(market.start);
    const elapsed = Math.max(0, (now - Number(market.start)) / 1000);
    const remaining = Math.max(0, (Number(market.end) - now) / 1000);
    const account = this.accounts['5m'];
    for (const side of SIDES) {
      const q = record.quotes?.[side];
      if (!this.freshAskQuote(record, market, side, now)) continue;
      state.sides[side].lastBestAsk = Number(q.bestAsk);
      state.sides[side].lastBestBid = Number(q.bestBid);
      state.sides[side].lastQuoteAt = q.updatedAt;
      if (elapsed <= ENTRY_CUTOFF_SECONDS && Number(q.bestAsk) > 0.90
        && !state.crossedAboveNinety) {
        state.crossedAboveNinety = true;
        state.crossedAboveNinetyAt = now;
        this.dirty = true;
      }
    }

    for (const oldState of Object.values(this.windowState)) {
      if (Number(oldState.windowStart) < Number(market.start)) {
        this.cancelOpenOrders(oldState, 'EXIT', now);
      }
    }

    if (now >= Number(market.end)) {
      this.cancelOpenOrders(state, 'EXIT', now);
      state.status = state.exitTriggered ? 'WINDOW_CLOSED_AFTER_EXIT' : 'WINDOW_CLOSED_TO_SETTLEMENT';
      this.setDecision(state, 'WINDOW_CLOSED',
        'Window ended; any remaining shares stay open for official market settlement.');
      record.status = 'Window closed; remaining shares settle at resolution';
      return;
    }

    if (elapsed >= ENTRY_CUTOFF_SECONDS) {
      this.cancelOpenOrders(state, 'CUTOFF', now);
      const currentPositions = account.positions.filter((position) =>
        position.marketId === market.id && Number(position.shares) > 1e-7);
      const positionsInExitBand = currentPositions.some((position) => {
        const q = record.quotes?.[position.side];
        const bid = Number(q?.bestBid);
        return this.freshBidQuote(record, market, position.side, now)
          && bid >= EXIT_BID_FLOOR && bid <= EXIT_BID;
      });
      const heldSideBelowExitFloor = currentPositions.some((position) => {
        const q = record.quotes?.[position.side];
        return this.freshBidQuote(record, market, position.side, now)
          && Number(q.bestBid) < EXIT_BID_FLOOR;
      });
      if (!state.crossedAboveNinety) {
        this.triggerExit(state,
          'At 4:00 neither side had crossed above $0.90; cancel remaining buys and monitor exits only in the $0.50–$0.90 best-bid range.',
          now);
      } else if (remaining <= 60 && positionsInExitBand) {
        this.triggerExit(state,
          'During the final minute a held-side best bid entered the $0.50–$0.90 exit range; sell eligible positions.',
          now);
      }
      if (state.exitTriggered) this.sellOpenPositions(state, market, record, now);
      else if (remaining <= 60 && heldSideBelowExitFloor) {
        state.status = 'WAITING_FOR_EXIT_PRICE_BAND';
        this.setDecision(state, state.status,
          'A held-side best bid is below $0.50; wait for it to recover into the $0.50–$0.90 sell range.');
      }
      else {
        state.status = elapsed >= ENTRY_CUTOFF_SECONDS
          ? 'HOLDING_TO_SETTLEMENT'
          : 'LAST_MINUTE_MONITORING';
        this.setDecision(state, state.status,
          'A side crossed above $0.90 before 4:00; during the final minute, sell a position only when its best bid is $0.50–$0.90.');
      }
      record.status = state.status;
      this.updateMarks(account, market, record, now);
      return;
    }

    if (elapsed < ENTRY_START_SECONDS) {
      state.status = 'WAITING_FOR_ENTRY_WINDOW';
      this.setDecision(state, 'WAITING_FOR_ENTRY_WINDOW',
        'Waiting until 1:00 before placing any rung orders.');
      record.status = 'Waiting for the 1-minute entry start';
      this.updateMarks(account, market, record, now);
      return;
    }

    this.placeTriggeredOrders(state, market, record, now, elapsed);
    this.fillEligibleOrders(state, market, record, now);
    state.status = state.orders.some(restingOrderActive)
      ? 'LADDER_ACTIVE'
      : state.orders.some((order) => order.filledShares > 0)
        ? 'POSITIONS_OPEN'
        : 'MONITORING_RUNGS';
    this.setDecision(state, state.status,
      'Monitoring both best asks for the five price-rung triggers; each rung can place once per side this window.',
      { elapsedSeconds: Math.floor(elapsed) });
    record.status = state.status;
    this.updateMarks(account, market, record, now);
  }

  updateMarks(account, market, record, now) {
    for (const position of account.positions) {
      if (position.marketId !== market.id) continue;
      const q = record.quotes?.[position.side];
      position.mark = this.freshBidQuote(record, market, position.side, now)
        ? this.mark(position, q, now) : null;
    }
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowState = {};
    this.tradeSequence = 0;
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: savedLedger?.accounts?.['5m']?.history?.length || 0,
      archivedOpen: savedLedger?.accounts?.['5m']?.positions?.length || 0,
      reason: 'User requested the new price-rung strategy with a fresh paper history and balance.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived the previous paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)} for the price-rung strategy.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < 0
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid BTC price-rung paper ledger.');
    }
    for (const position of [...account.positions, ...account.history]) {
      if (!position || position.strategyId !== STRATEGY.id
        || !SIDES.includes(position.side)
        || !(Number(position.initialShares) > 0)
        || !(Number(position.cost) >= 0)
        || !Number.isFinite(Number(position.entryFees || 0))
        || !Number.isFinite(Number(position.exitFees || 0))
        || !Number.isFinite(Number(position.proceeds || 0))) {
        throw new Error('Invalid trade in BTC price-rung paper ledger.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.windowState = saved.windowState && typeof saved.windowState === 'object'
      ? saved.windowState : {};
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId;
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts,
      events: this.events,
      windowState: this.windowState,
      tradeSequence: this.tradeSequence,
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

  exportPaperHistory({ offset = 0, limit = 500 } = {}) {
    const history = this.accounts['5m'].history;
    return {
      strategy: STRATEGY,
      offset,
      limit,
      total: history.length,
      trades: history.slice(offset, offset + limit),
      openPositions: offset === 0 ? this.accounts['5m'].positions : [],
    };
  }

  snapshot() {
    const now = this.now();
    const account = this.account('5m', now);
    const record = this.records['5m'];
    const market = record?.market;
    const state = market ? this.stateFor(market.start) : null;
    const reservedCash = this.reservedCash();
    account.reservedCash = reservedCash;
    account.availableCash = Math.max(0, account.cash - reservedCash);
    account.activeOrders = this.allActiveOrders().length;
    const currentWindow = market ? {
      title: market.title,
      marketId: market.id,
      slug: market.slug,
      start: market.start,
      end: market.end,
      secondsElapsed: Math.max(0, Math.floor((now - Number(market.start)) / 1000)),
      secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
      phase: state?.status || record.status,
      status: record.status,
      decision: state?.decision || null,
      crossedAboveNinety: !!state?.crossedAboveNinety,
      crossedAboveNinetyAt: state?.crossedAboveNinetyAt || null,
      exitTriggered: !!state?.exitTriggered,
      exitReason: state?.exitReason || null,
      restingOrders: (state?.orders || []).map((order) => ({ ...order })),
      quotes: Object.fromEntries(SIDES.map((side) => {
        const q = record.quotes?.[side];
        return [side, q ? {
          bestBid: q.bestBid,
          bestAsk: q.bestAsk,
          updatedAt: q.updatedAt,
          exchangeAt: q.exchangeAt,
        } : null];
      })),
      entries: [...account.positions, ...account.history]
        .filter((position) => Number(position.windowStart) === Number(market.start))
        .map((position) => ({
          positionId: position.id,
          side: position.side,
          rungId: position.rungId,
          shares: position.initialShares,
          ask: position.entryPrice,
          openedAt: position.openedAt,
          status: position.status,
        })),
    } : null;
    return {
      now,
      mode: 'PAPER',
      strategy: STRATEGY,
      status: this.status,
      lastError: this.lastError,
      model: { status: 'NOT_USED', type: 'CLOB_PRICE_RUNG_LADDER' },
      accounts: { '5m': account },
      currentWindow,
      markets: this.records,
      marketStream: this.marketStreamStatus,
      events: this.events,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      persistence: { enabled: !!this.ledgerStore, lastSavedAt: this.lastSavedAt, error: this.persistenceError },
    };
  }
}

PriceRungLadderBot.STRATEGY = STRATEGY;
PriceRungLadderBot.STARTING_CAPITAL = STARTING_CAPITAL;
PriceRungLadderBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
PriceRungLadderBot.PREVIOUS_STRATEGY_ID = HfSampleSwingBot.STRATEGY.id;

module.exports = PriceRungLadderBot;
