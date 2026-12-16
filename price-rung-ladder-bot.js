'use strict';

const HfSampleSwingBot = require('./hf-sample-swing-bot');
const { CalibratedBot } = require('./calibrated-bot');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'invented-btc5m-price-rung-ladder-reset-20261216-v4';
const SIDES = Object.freeze(['UP', 'DOWN']);
const ENTRY_START_SECONDS = 60;
const ENTRY_CUTOFF_SECONDS = 240;
const WINDOW_SECONDS = 300;
const SHARES_PER_RUNG = 100;
const EXIT_BID_FLOOR = 0.50;
const EXIT_BID = 0.90;
const RUNGS = Object.freeze([
  { trigger: 0.50 },
  { trigger: 0.60 },
  { trigger: 0.70 },
  { trigger: 0.80 },
  { trigger: 0.90 },
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-opposite-market-rung-ladder-v2',
  name: 'BTC 5m · opposite-side market rung ladder',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  source: 'Polymarket CLOB best-ask and best-bid observations',
  entryRule: 'After 1:00, when either side best ask reaches or exceeds $0.50/$0.60/$0.70/$0.80/$0.90, immediately buy 100 shares of the opposite side at market. Each trigger-side rung can fire once per window.',
  sizing: '100 shares per rung, per trigger side, per 5-minute market; market buys use available paper cash.',
  execution: 'Paper market buys sweep fresh visible asks on the opposite token, record actual available ask prices and apply the market taker fee schedule. Any unfilled remainder is canceled immediately.',
  exitRule: 'Stop new entries at 4:00. During the final minute, sell each position only when its best bid is between $0.50 and $0.90 inclusive; below $0.50, keep monitoring and wait for recovery into the range. Remaining shares settle at official resolution.',
  config: Object.freeze({
    entryStartSeconds: ENTRY_START_SECONDS,
    entryCutoffSeconds: ENTRY_CUTOFF_SECONDS,
    windowSeconds: WINDOW_SECONDS,
    sharesPerRung: SHARES_PER_RUNG,
    exitBestBidMin: EXIT_BID_FLOOR,
    exitBestBid: EXIT_BID,
    priceReference: 'best ask on trigger side; opposite-side visible asks for market buys; best bid for exits',
    fees: 'current market taker fee schedule on market buys and exits',
    rungs: RUNGS,
    maxRungsPerSidePerWindow: RUNGS.length,
  }),
  warning: 'Paper-only simulation. Market buys sweep currently visible opposite-side asks; real execution may differ because of latency, changing depth, and market impact.',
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
  return order?.type === 'RESTING_LIMIT'
    && ['OPEN', 'PARTIALLY_FILLED'].includes(order.status)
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
    for (const signalSide of SIDES) {
      const signalQuote = record.quotes?.[signalSide];
      if (!this.freshAskQuote(record, market, signalSide, now)) {
        state.sides[signalSide].status = 'WAITING_FOR_FRESH_BOOK';
        continue;
      }
      const ask = Number(signalQuote.bestAsk);
      state.sides[signalSide].lastBestAsk = ask;
      state.sides[signalSide].lastBestBid = Number(signalQuote.bestBid);
      state.sides[signalSide].lastQuoteAt = signalQuote.updatedAt;
      state.sides[signalSide].status = 'MONITORING_PRICE_RUNGS';
      for (let index = 0; index < RUNGS.length; index += 1) {
        const rung = RUNGS[index];
        const rungId = `R${index + 1}`;
        const exists = state.orders.some((order) =>
          order.signalSide === signalSide && order.rungId === rungId);
        if (exists || ask + 1e-9 < rung.trigger) continue;
        const buySide = signalSide === 'UP' ? 'DOWN' : 'UP';
        if (!this.freshAskQuote(record, market, buySide, now)) {
          state.sides[signalSide].status = 'WAITING_FOR_OPPOSITE_BOOK';
          continue;
        }
        this.executeMarketBuy(state, market, record, signalSide, buySide, rung, rungId, now);
      }
    }
  }

  executeMarketBuy(state, market, record, signalSide, buySide, rung, rungId, now) {
    const account = this.accounts['5m'];
    const quote = record.quotes?.[buySide];
    const order = {
      id: `pm-${market.start}-${signalSide}-${rungId}`,
      type: 'MARKET',
      timeInForce: 'IOC',
      strategyId: STRATEGY.id,
      side: buySide,
      signalSide,
      rungId,
      triggerPrice: rung.trigger,
      triggerSidePrice: Number(record.quotes[signalSide].bestAsk),
      marketPrice: Number(quote?.bestAsk),
      requestedShares: SHARES_PER_RUNG,
      filledShares: 0,
      remainingShares: SHARES_PER_RUNG,
      averageFillPrice: null,
      fees: 0,
      fills: [],
      status: 'SKIPPED_NO_LIQUIDITY_OR_CASH',
      placedAt: now,
      reason: '',
    };
    state.orders.push(order);
    state.sides[signalSide].ordersPlaced += 1;

    const levels = Array.isArray(quote?.asks)
      ? this.depthPool(state, buySide, 'asks', quote.asks).sort((a, b) => a.price - b.price)
      : [];
    const fee = this.takerFeeRate(market);
    let position = null;
    for (const level of levels) {
      if (order.remainingShares <= 1e-7 || level.available <= 1e-7) continue;
      const price = Number(level.price);
      const feePerShare = fee.rate * Math.pow(price * (1 - price), fee.exponent);
      const affordableShares = Math.max(0, account.cash) / (price + feePerShare);
      const shares = Math.min(order.remainingShares, Number(level.available), affordableShares);
      if (shares <= 1e-7) continue;

      const cost = shares * price;
      const feeAmount = Number((shares * feePerShare).toFixed(5));
      if (cost + feeAmount > account.cash + 1e-7) continue;
      level.available -= shares;
      level.ledger.available = Math.max(0, level.ledger.available - shares);
      account.cash -= cost + feeAmount;
      order.filledShares += shares;
      order.remainingShares = Math.max(0, order.requestedShares - order.filledShares);
      order.fees += feeAmount;
      order.fills.push({ price, shares, fee: feeAmount, at: now, liquidity: 'TAKER' });

      if (!position) {
        position = {
          id: `plp-${market.start}-${signalSide}-${rungId}`,
          strategyId: STRATEGY.id,
          orderId: order.id,
          rungId,
          signalSide,
          triggerPrice: rung.trigger,
          timeframe: '5m',
          marketId: market.id,
          marketSlug: market.slug,
          title: market.title,
          tokenId: market.tokens[buySide],
          side: buySide,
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
          feeRate: fee.rate,
          feeExponent: fee.exponent,
          proceeds: 0,
          payout: 0,
          sales: [],
          openedAt: now,
          mark: null,
          status: 'OPEN',
          signalReason: `${signalSide} best ask reached $${rung.trigger.toFixed(2)}; immediately bought ${buySide} at market.`,
        };
        account.positions.unshift(position);
      }
      position.initialShares += shares;
      position.shares += shares;
      position.cost += cost;
      position.initialCost = position.cost;
      position.entryFees += feeAmount;
      position.fees += feeAmount;
      position.entryPrice = position.cost / position.initialShares;
      position.lastFillAt = now;
      position.mark = this.mark(position, quote, now);
      this.dirty = true;
    }

    order.remainingShares = Math.max(0, order.requestedShares - order.filledShares);
    order.completedAt = now;
    order.averageFillPrice = order.filledShares > 0
      ? order.fills.reduce((sum, fill) => sum + fill.price * fill.shares, 0) / order.filledShares
      : null;
    if (order.filledShares > 0) {
      order.status = order.remainingShares > 1e-7 ? 'PARTIALLY_FILLED' : 'FILLED';
      order.reason = order.status === 'FILLED'
        ? `Bought ${buySide} by sweeping visible asks after ${signalSide} reached $${rung.trigger.toFixed(2)}.`
        : `Bought ${order.filledShares.toFixed(2)} shares of ${buySide}; the unfilled IOC remainder was canceled.`;
      position.status = order.status;
      this.log(`${signalSide} ${rungId} triggered a ${buySide} market buy: ${order.filledShares.toFixed(2)} shares at $${order.averageFillPrice.toFixed(3)} average, $${order.fees.toFixed(5)} taker fees.`);
    } else {
      order.reason = 'The opposite-side market buy had no executable visible ask depth within available paper cash; no shares were bought.';
      this.log(`${signalSide} ${rungId} reached $${rung.trigger.toFixed(2)}, but the opposite-side market buy had no executable depth or available cash.`);
    }
    this.dirty = true;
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
          'At 4:00 neither side had crossed above $0.90; stop new entries and monitor exits only in the $0.50–$0.90 best-bid range.',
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
    state.status = state.orders.some((order) => order.filledShares > 0)
      ? 'POSITIONS_OPEN'
      : 'MONITORING_RUNGS';
    this.setDecision(state, state.status,
      'Monitoring both best asks for five triggers; each reached rung immediately buys 100 shares on the opposite side at market.',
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
      marketOrders: (state?.orders || []).map((order) => ({ ...order })),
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
PriceRungLadderBot.PREVIOUS_STRATEGY_IDS = Object.freeze([
  HfSampleSwingBot.STRATEGY.id,
  'invented-btc5m-price-rung-ladder-v1',
]);

module.exports = PriceRungLadderBot;
