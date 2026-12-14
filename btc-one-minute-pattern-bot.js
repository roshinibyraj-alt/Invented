'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const { fixedSharePlan } = require('./probability-bot');
const { BinanceClosedCandleFeed, candleColor } = require('./binance-closed-candle-feed');
const { BinanceOneMinuteCandleFeed } = require('./binance-one-minute-candle-feed');
const {
  STRATEGY, STAGES, ENTRY_TRIGGERS, evaluateStages, sideForPreviousColor, recoverySharePlan,
} = require('./btc-one-minute-pattern-strategy');
const { tradingModeForWindow } = require('./btc-one-minute-pattern-schedule');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'btc5m-30s-entry-recovery-fresh-ledger-20261214-v11';
const SIDES = ['UP', 'DOWN'];
const CANDLE_MS = 60_000;
const ACTIVE_ORDER_STATUSES = new Set(['RESTING', 'PARTIAL']);
const LIMIT_PRICE = 0.40; // Legacy ledger validation only; current weekend entries do not use a limit.
const EPSILON = 1e-8;

function emptyAccount() {
  return { initialCapital: STARTING_CAPITAL, cash: STARTING_CAPITAL,
    positions: [], history: [], equityCurve: [] };
}

function feeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

class BtcOneMinutePatternBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.directionFeed = options.directionFeed || new BinanceClosedCandleFeed({
      now: this.now,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.WebSocketImpl,
    });
    this.minuteFeed = options.minuteFeed || new BinanceOneMinuteCandleFeed({
      now: this.now,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.WebSocketImpl,
    });
    this.windowSchedules = {};
    this.orders = [];
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
  }

  start() {
    void this.directionFeed.start().catch(error => {
      this.lastError = `5-minute candle feed: ${String(error?.message || error).slice(0, 180)}`;
    });
    super.start();
  }

  stop() {
    this.directionFeed.stop();
    this.minuteFeed.stop();
    super.stop();
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        tradingMode: tradingModeForWindow(market.start),
        stageAttempts: {},
        entryAttempts: {},
        recoveryAttempt: null,
        signalSide: null,
        lastEntryAt: null,
        entries: [],
        status: 'WAITING_FOR_PREVIOUS_5M_CANDLE',
      };
    }
    return this.windowSchedules[key];
  }

  entriesInWindow(market) {
    const account = this.accounts['5m'];
    return [...account.positions, ...account.history]
      .filter(position => Number(position.windowStart) === Number(market.start)
        && position.strategyId === STRATEGY.id);
  }

  pruneSchedules() {
    const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(a) - Number(b));
    for (const stale of keys.slice(0, Math.max(0, keys.length - 40))) delete this.windowSchedules[stale];
  }

  decide(record, action, reason, extra = {}) {
    record.status = reason;
    record.decision = { at: this.now(), action, reason, ...extra };
  }

  fresh(quote, market, side, now) {
    return quote?.tokenId === market.tokens[side]
      && quote.updatedAt <= now && now - quote.updatedAt <= 3000
      && quote.exchangeAt <= now && now - quote.exchangeAt <= 3000
      && quote.updatedAt >= market.start;
  }

  entryBook(record, market, side) {
    const quote = record.quotes[side];
    record.entryDepths = record.entryDepths || {};
    let depth = record.entryDepths[side];
    if (!depth || depth.start !== market.start) {
      depth = record.entryDepths[side] = { start: market.start, at: 0, levels: {} };
    }
    if (quote.exchangeAt > depth.at) {
      const next = {};
      for (const level of quote.asks) {
        const old = depth.levels[level.price];
        next[level.price] = {
          seen: level.size,
          available: old
            ? Math.min(level.size, old.available + Math.max(0, level.size - old.seen))
            : level.size,
        };
      }
      depth.at = quote.exchangeAt;
      depth.levels = next;
    }
    return {
      ...quote,
      asks: quote.asks.map(level => ({
        ...level,
        size: depth.levels[level.price]?.available || 0,
      })),
    };
  }

  previousCandleForWindow(windowStart) {
    const current = this.directionFeed.candles
      .find(candle => Number(candle.end) === Number(windowStart)) || null;
    if (!current) return { candle: null, color: null, usedFallback: false };
    let color = candleColor(current);
    if (color !== 'DOJI') return { candle: current, color, usedFallback: false };
    const prior = this.directionFeed.candles
      .filter(candle => Number(candle.end) <= Number(current.start))
      .sort((a, b) => Number(b.end) - Number(a.end))
      .find(candle => candleColor(candle) === 'GREEN' || candleColor(candle) === 'RED') || null;
    color = prior ? candleColor(prior) : null;
    return { candle: current, color, usedFallback: true, inheritedFrom: prior };
  }

  setStageAttempt(schedule, stage, attempt) {
    const key = stage.id;
    const previous = schedule.stageAttempts[key];
    if (JSON.stringify(previous) !== JSON.stringify(attempt)) {
      schedule.stageAttempts[key] = attempt;
      this.dirty = true;
    }
  }

  ordersInWindow(market) {
    return this.orders.filter(order => Number(order.windowStart) === Number(market.start))
      .sort((a, b) => Number(a.placedAt) - Number(b.placedAt));
  }

  reservedCash() {
    return this.orders.filter(order => ACTIVE_ORDER_STATUSES.has(order.status))
      .reduce((sum, order) => sum + Number(order.reservedCash || 0), 0);
  }

  availableCash(account = this.accounts['5m']) {
    return Math.max(0, Number(account.cash) - this.reservedCash());
  }

  reservedPerShare(fees) {
    return LIMIT_PRICE + fees.rate * Math.pow(LIMIT_PRICE * (1 - LIMIT_PRICE), fees.exponent);
  }

  stageOrderStatus(order) {
    if (order.remainingShares <= EPSILON) return 'FILLED';
    return order.filledShares > EPSILON ? 'PARTIAL' : 'ORDER_RESTING';
  }

  updateOrderStage(schedule, order, evaluation, stage, reason) {
    this.setStageAttempt(schedule, stage, {
      ...(schedule.stageAttempts[stage.id] || {}),
      status: this.stageOrderStatus(order),
      side: order.side,
      signalSide: order.signalSide,
      minute: stage.minute,
      shares: stage.shares,
      expectedColors: evaluation.expectedColors,
      actualColors: evaluation.actualColors,
      signalAt: order.signalAt,
      orderId: order.id,
      limitPrice: order.limitPrice,
      filledShares: order.filledShares,
      remainingShares: order.remainingShares,
      averageFillPrice: order.averageFillPrice,
      reason,
    });
  }

  placeWeekendLimitOrder(record, market, schedule, stage, evaluation, signalSide, now) {
    const side = signalSide === 'UP' ? 'DOWN' : 'UP';
    const quote = record.quotes?.[side];
    const signalAt = Number(market.start) + stage.minute * CANDLE_MS;
    if (!this.fresh(quote, market, side, now) || !Array.isArray(quote.asks)) {
      this.setStageAttempt(schedule, stage, {
        status: 'WAITING', side, signalSide, minute: stage.minute, shares: stage.shares,
        expectedColors: evaluation.expectedColors, actualColors: evaluation.actualColors, signalAt,
        reason: `Waiting for a fresh ${side} ask book to place the $${LIMIT_PRICE.toFixed(2)} weekend limit.`,
      });
      return null;
    }
    const fees = feeSchedule(market);
    if (!fees) {
      this.setStageAttempt(schedule, stage, {
        status: 'WAITING', side, signalSide, minute: stage.minute, shares: stage.shares,
        expectedColors: evaluation.expectedColors, actualColors: evaluation.actualColors, signalAt,
        reason: 'Waiting for the market fee schedule before placing a paper limit order.',
      });
      return null;
    }

    const reserve = stage.shares * this.reservedPerShare(fees);
    if (this.availableCash() + EPSILON < reserve) {
      this.setStageAttempt(schedule, stage, {
        status: 'WAITING', side, signalSide, minute: stage.minute, shares: stage.shares,
        expectedColors: evaluation.expectedColors, actualColors: evaluation.actualColors, signalAt,
        requiredReserve: reserve,
        reason: `Waiting for $${reserve.toFixed(2)} of available paper cash to reserve the weekend limit.`,
      });
      return null;
    }

    const order = {
      id: `pattern-weekend-limit-${market.start}-${stage.id}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      type: 'LIMIT_BUY',
      execution: 'RESTING_LIMIT',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[side],
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      stageId: stage.id,
      minute: stage.minute,
      signalSide,
      side,
      requestedShares: stage.shares,
      filledShares: 0,
      remainingShares: stage.shares,
      limitPrice: LIMIT_PRICE,
      averageFillPrice: null,
      cost: 0,
      fees: 0,
      reservedCash: reserve,
      status: 'RESTING',
      placedAt: Number(now),
      signalAt,
      fills: [],
      reason: `Weekend ${signalSide} signal; resting buy limit is on the opposite ${side} side at $${LIMIT_PRICE.toFixed(2)}.`,
    };
    this.orders.unshift(order);
    this.dirty = true;

    // If the ask is already at or below the limit, the order crosses immediately.
    // Fill at the observed ask (price improvement), with the market's taker fee.
    const marketable = quote.asks.some(level =>
      Number(level.price) > 0 && Number(level.price) <= LIMIT_PRICE);
    if (marketable) {
      this.fillWeekendOrder(order, record, market, schedule, stage, evaluation, now, true);
    } else {
      this.updateOrderStage(schedule, order, evaluation, stage, order.reason);
    }
    this.log(`${side} weekend $${LIMIT_PRICE.toFixed(2)} limit placed for ${stage.shares} shares opposite the ${signalSide} signal.`);
    return order;
  }

  fillWeekendOrder(order, record, market, schedule, stage, evaluation, now, marketableAtPlacement = false) {
    if (!ACTIVE_ORDER_STATUSES.has(order.status) || order.remainingShares <= EPSILON) return 0;
    const quote = record.quotes?.[order.side];
    if (!this.fresh(quote, market, order.side, now) || !Array.isArray(quote.asks)) return 0;
    const fees = feeSchedule(market);
    if (marketableAtPlacement && !fees) return 0;
    const applyTakerFee = !!marketableAtPlacement;
    const book = this.entryBook(record, market, order.side);
    const account = this.accounts['5m'];
    let remaining = Number(order.remainingShares);
    let filledNow = 0;
    let costNow = 0;
    let feesNow = 0;
    const fills = [];

    for (const level of book.asks.slice().sort((a, b) => Number(a.price) - Number(b.price))) {
      const price = Number(level.price);
      const available = Number(level.size);
      if (!(price > 0 && price <= order.limitPrice) || !(available > 0)) continue;
      const feePerShare = applyTakerFee && fees
        ? fees.rate * Math.pow(price * (1 - price), fees.exponent) : 0;
      const affordable = Math.max(0, account.cash - costNow - feesNow) / (price + feePerShare);
      const shares = Math.min(remaining, available, affordable);
      if (shares <= EPSILON) continue;
      const fee = Number((shares * feePerShare).toFixed(5));
      const fillCost = shares * price;
      fills.push({
        price, shares, fee, at: Number(now),
        liquidity: applyTakerFee ? 'TAKER' : 'MAKER',
      });
      remaining -= shares;
      filledNow += shares;
      costNow += fillCost;
      feesNow += fee;
      const depth = record.entryDepths?.[order.side]?.levels?.[price];
      if (depth) depth.available = Math.max(0, Number(depth.available) - shares);
      if (remaining <= EPSILON) break;
    }
    if (filledNow <= EPSILON) return 0;

    let position = order.positionId
      ? account.positions.find(item => item.id === order.positionId) : null;
    if (!position) {
      position = {
        id: `one-minute-pattern-${market.start}-${++this.tradeSequence}`,
        strategyId: STRATEGY.id,
        timeframe: '5m',
        marketId: market.id,
        marketSlug: market.slug,
        title: market.title,
        tokenId: market.tokens[order.side],
        side: order.side,
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        shares: 0,
        initialShares: 0,
        cost: 0,
        initialCost: 0,
        entryPrice: 0,
        entryFees: 0,
        exitFees: 0,
        fees: 0,
        proceeds: 0,
        sales: [],
        fills: [],
        feeRate: fees?.rate ?? 0,
        feeExponent: fees?.exponent ?? 1,
        openedAt: Number(now),
        mark: null,
        status: 'OPEN',
        signalStage: order.stageId,
        signalMinute: order.minute,
        signalAt: order.signalAt,
        previous5mColor: schedule.previousCandleColor || null,
        minutePattern: evaluation.actualColors,
        signalSide: order.signalSide,
        entryReason: `Weekend ${order.signalSide} pattern signal; opposite-side ${order.side} limit filled at observed ask price(s) at or below $${LIMIT_PRICE.toFixed(2)}.`,
      };
      account.positions.unshift(position);
      order.positionId = position.id;
    }
    position.fills.push(...fills);
    position.initialShares += filledNow;
    position.shares = position.initialShares;
    position.cost += costNow;
    position.initialCost = position.cost;
    position.entryFees += feesNow;
    position.fees += feesNow;
    position.entryPrice = position.cost / position.initialShares;
    position.mark = this.mark(position, quote, now);
    account.cash -= costNow + feesNow;

    order.fills.push(...fills);
    order.filledShares += filledNow;
    order.remainingShares = Math.max(0, Number(order.requestedShares) - order.filledShares);
    order.cost += costNow;
    order.fees += feesNow;
    order.averageFillPrice = order.cost / order.filledShares;
    const reserveFees = fees || { rate: 0, exponent: 1 };
    order.reservedCash = order.remainingShares * this.reservedPerShare(reserveFees);
    if (order.remainingShares <= EPSILON) {
      order.status = 'FILLED';
      order.reservedCash = 0;
      order.filledAt = Number(now);
    } else {
      order.status = 'PARTIAL';
    }

    this.updateOrderStage(schedule, order, evaluation, stage,
      `${order.filledShares.toFixed(2)} of ${order.requestedShares} shares filled at an average $${order.averageFillPrice.toFixed(4)}; any remainder stays resting at $${LIMIT_PRICE.toFixed(2)}.`);
    schedule.entries = this.entriesInWindow(market).map(item => ({
      positionId: item.id,
      side: item.side,
      shares: item.initialShares,
      ask: item.entryPrice,
      openedAt: item.openedAt,
      stage: item.signalStage,
      reason: item.entryReason,
    }));
    schedule.status = 'ACTIVE_WEEKEND_LIMITS';
    this.dirty = true;
    this.log(`${order.side} weekend limit filled ${filledNow.toFixed(2)} shares at observed ask(s), average $${(costNow / filledNow).toFixed(4)}${feesNow ? `; taker fees $${feesNow.toFixed(4)}` : '; no taker fee assumed for resting fills'}.`);
    return filledNow;
  }

  processWeekendOrders(record, market, schedule, now) {
    let changed = false;
    const previousColor = schedule.previousCandleColor || this.previousCandleForWindow(market.start).color;
    const pattern = evaluateStages(previousColor, this.minuteFeed.candlesForWindow(market.start, now));
    for (const order of this.ordersInWindow(market)) {
      if (!ACTIVE_ORDER_STATUSES.has(order.status)) continue;
      const stage = STAGES.find(item => item.id === order.stageId);
      const evaluation = pattern.stages.find(item => item.id === order.stageId);
      if (!stage || !evaluation) continue;
      if (this.fillWeekendOrder(order, record, market, schedule, stage, evaluation, now, false) > 0) {
        changed = true;
      }
    }
    return changed;
  }

  expireWeekendOrders(market, schedule, now, reason = 'Unfilled weekend limit remainder expired when the 5-minute window ended.') {
    for (const order of this.ordersInWindow(market)) {
      if (!ACTIVE_ORDER_STATUSES.has(order.status)) continue;
      order.status = reason.includes('cancelled') ? 'CANCELLED' : 'EXPIRED';
      order.expiredAt = Number(now);
      order.cancelledShares = Number(order.remainingShares);
      order.remainingShares = 0;
      order.reservedCash = 0;
      order.reason = reason;
      const stage = STAGES.find(item => item.id === order.stageId);
      if (stage) {
        this.setStageAttempt(schedule, stage, {
          ...(schedule.stageAttempts[stage.id] || {}),
          status: order.status,
          filledShares: order.filledShares,
          remainingShares: 0,
          reason,
        });
      }
      this.dirty = true;
    }
  }

  expireOrders(now) {
    for (const order of this.orders) {
      if (!ACTIVE_ORDER_STATUSES.has(order.status) || now < Number(order.windowEnd)) continue;
      order.status = 'EXPIRED';
      order.expiredAt = Number(now);
      order.cancelledShares = Number(order.remainingShares);
      order.remainingShares = 0;
      order.reservedCash = 0;
      order.reason = 'Unfilled weekend limit remainder expired when the 5-minute window ended.';
      const schedule = this.windowSchedules[String(order.windowStart)];
      const stage = STAGES.find(item => item.id === order.stageId);
      if (schedule && stage) {
        this.setStageAttempt(schedule, stage, {
          ...(schedule.stageAttempts[stage.id] || {}),
          status: 'EXPIRED',
          filledShares: order.filledShares,
          remainingShares: 0,
          reason: order.reason,
        });
      }
      this.dirty = true;
    }
  }

  async tick() {
    this.expireOrders(this.now());
    await super.tick();
  }

  considerLegacy(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    const account = this.accounts[timeframe];
    if (timeframe !== '5m' || !record || !market || !account || now < Number(market.start)) {
      if (record) this.decide(record, 'WAIT', 'Waiting for the current BTC 5-minute market.');
      return;
    }

    const schedule = this.scheduleFor(market);
    schedule.tradingMode = tradingModeForWindow(market.start);
    this.pruneSchedules();
    const previous = this.previousCandleForWindow(market.start);
    schedule.previousCandleColor = previous.color;
    const rawMinuteCandles = this.minuteFeed.candlesForWindow(market.start, now);
    const pattern = evaluateStages(previous.color, rawMinuteCandles);
    record.model = null;
    record.edges = Object.fromEntries(SIDES.map(side => {
      const quote = record.quotes?.[side];
      const isFresh = this.fresh(quote, market, side, now);
      const fees = feeSchedule(market);
      return [side, {
        ask: isFresh && Number.isFinite(Number(quote.bestAsk)) ? Number(quote.bestAsk) : null,
        bid: isFresh && Number.isFinite(Number(quote.bestBid)) ? Number(quote.bestBid) : null,
        feePerShare: isFresh && fees && Number.isFinite(Number(quote.bestAsk))
          ? fees.rate * Math.pow(Number(quote.bestAsk) * (1 - Number(quote.bestAsk)), fees.exponent)
          : null,
        fresh: !!isFresh,
      }];
    }));

    schedule.entries = this.entriesInWindow(market)
      .slice()
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt))
      .map(position => ({
        positionId: position.id,
        side: position.side,
        shares: position.initialShares,
        ask: position.entryPrice,
        openedAt: position.openedAt,
        stage: position.signalStage,
        reason: position.entryReason,
      }));

    if (now >= Number(market.end)) {
      this.expireWeekendOrders(market, schedule, now);
      schedule.status = 'WINDOW_CLOSED_HOLDING_TO_RESOLUTION';
      this.decide(record, 'WINDOW_CLOSED',
        'This 5-minute window has ended. Filled positions remain open for official resolution.',
        { entries: schedule.entries.length });
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      this.expireWeekendOrders(market, schedule, now,
        'Unfilled weekend limit remainder cancelled because the market stopped accepting orders.');
      schedule.status = 'MARKET_NOT_ACCEPTING_ORDERS';
      this.decide(record, 'WAIT', 'The market is not accepting orders; no new paper entry is placed.',
        { entries: schedule.entries.length });
      return;
    }
    if (!previous.color) {
      schedule.status = 'WAITING_FOR_PREVIOUS_DIRECTIONAL_CANDLE';
      this.decide(record, 'WAIT',
        'Waiting for the previous closed Binance 5-minute candle to provide a green or red direction.',
        { previousCandleColor: previous.candle ? candleColor(previous.candle) : null });
      return;
    }

    const fees = feeSchedule(market);
    let lastBought = null;
    for (const stage of STAGES) {
      if (schedule.stageAttempts[stage.id]
        && ['FILLED', 'NO_SIGNAL', 'MISSED', 'ORDER_RESTING', 'PARTIAL', 'EXPIRED', 'CANCELLED']
          .includes(schedule.stageAttempts[stage.id].status)) continue;

      const evaluation = pattern.stages.find(item => item.id === stage.id);
      if (!evaluation?.ready) break;

      const signalAt = stage.minute === 1
        ? Number(market.start)
        : Number(market.start) + stage.minute * CANDLE_MS;
      const deadlineAt = Math.min(signalAt + CANDLE_MS, Number(market.end));
      const side = evaluation.side;
      const shares = evaluation.shares;
      if (!evaluation.matches) {
        this.setStageAttempt(schedule, stage, {
          status: 'NO_SIGNAL',
          side,
          minute: stage.minute,
          shares,
          expectedColors: evaluation.expectedColors,
          actualColors: evaluation.actualColors,
          signalAt,
          reason: `Minute ${stage.minute} close has no directional color; no buy for this stage.`,
        });
        continue;
      }
      if (now > deadlineAt) {
        const wasWaitingForPrice = stage.minute >= 2
          && /above \$0\.50/.test(schedule.stageAttempts[stage.id]?.reason || '');
        this.setStageAttempt(schedule, stage, {
          status: 'MISSED',
          side,
          minute: stage.minute,
          shares,
          signalAt,
          deadlineAt,
          reason: wasWaitingForPrice
            ? `The ${side} ask did not reach $0.50 or below within 60 seconds; this entry was skipped.`
            : 'The fresh-book, depth, fee, or cash checks did not pass within the one-minute stage window.',
        });
        continue;
      }

      const quote = record.quotes?.[side];
      if (!this.fresh(quote, market, side, now) || !Number.isFinite(Number(quote.bestAsk))) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares,
          signalAt,
          deadlineAt,
          reason: `Waiting for a fresh ${side} ask after the minute ${stage.minute} signal.`,
        });
        break;
      }
      if (stage.minute >= 2 && Number(quote.bestAsk) > 0.50) {
        const reason = `The ${side} best ask is $${Number(quote.bestAsk).toFixed(2)}, above $0.50. Waiting for it to reach $0.50 or below before the 60-second signal window expires.`;
        if (now >= deadlineAt) {
          this.setStageAttempt(schedule, stage, {
            status: 'MISSED',
            side,
            minute: stage.minute,
            shares,
            signalAt,
            deadlineAt,
            lastAsk: Number(quote.bestAsk),
            reason: `The ${side} ask did not reach $0.50 or below within 60 seconds; this entry was skipped.`,
          });
        } else {
          this.setStageAttempt(schedule, stage, {
            ...(schedule.stageAttempts[stage.id] || {}),
            status: 'WAITING',
            side,
            minute: stage.minute,
            shares,
            signalAt,
            deadlineAt,
            lastAsk: Number(quote.bestAsk),
            reason,
          });
        }
        // A price-gated stage waits independently; later minute stages may still signal.
        continue;
      }
      if (!fees) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares,
          signalAt,
          deadlineAt,
          reason: 'The market taker-fee schedule is unavailable.',
        });
        break;
      }

      const book = this.entryBook(record, market, side);
      const plan = fixedSharePlan(book, account.cash, fees, () => true, shares);
      if (!plan) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares,
          signalAt,
          deadlineAt,
          reason: `Waiting for enough visible asks and paper cash for all ${shares} shares plus fees.`,
        });
        break;
      }

      const candleColor = evaluation.actualColors[0];
      const entryReason = stage.minute === 1
        ? `At the 5-minute window open, followed the previous ${previous.color} 5m candle and bought ${side} for 200 shares.`
        : `Minute ${stage.minute} closed ${candleColor}; bought the opposite side ${side} for ${shares} shares after its ask reached $0.50 or below. Previous ${previous.color} 5m assigns ${pattern.largeShareSide} 200 and ${pattern.smallShareSide} 100.`;
      const position = {
        id: `one-minute-pattern-${market.start}-${++this.tradeSequence}`,
        strategyId: STRATEGY.id,
        timeframe,
        marketId: market.id,
        marketSlug: market.slug,
        title: market.title,
        tokenId: market.tokens[side],
        side,
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        ...plan,
        initialShares: plan.shares,
        initialCost: plan.cost,
        entryFees: plan.fees,
        exitFees: 0,
        fees: plan.fees,
        proceeds: 0,
        sales: [],
        feeRate: fees.rate,
        feeExponent: fees.exponent,
        openedAt: now,
        mark: null,
        status: 'OPEN',
        signalStage: stage.id,
        signalMinute: stage.minute,
        signalAt,
        previous5mColor: previous.color,
        minutePattern: evaluation.actualColors,
        entryReason,
      };
      account.cash -= plan.cost + plan.fees;
      account.positions.unshift(position);
      for (const fill of plan.fills) {
        const depth = record.entryDepths?.[side]?.levels?.[fill.price];
        if (depth) depth.available = Math.max(0, Number(depth.available) - Number(fill.shares));
      }
      position.mark = this.mark(position, quote, now);
      schedule.entries.push({
        positionId: position.id,
        side,
        shares: position.initialShares,
        ask: position.entryPrice,
        openedAt: now,
        stage: stage.id,
        reason: entryReason,
      });
      this.setStageAttempt(schedule, stage, {
        status: 'FILLED',
        side,
        minute: stage.minute,
        shares,
        signalAt,
        filledAt: now,
        entryPrice: position.entryPrice,
        fee: position.entryFees,
        positionId: position.id,
        actualColors: evaluation.actualColors,
        reason: entryReason,
      });
      schedule.status = 'ACTIVE';
      this.dirty = true;
      this.decide(record, 'BOUGHT',
        stage.minute === 1
          ? `At window open, bought ${shares} ${side} shares following the previous ${previous.color} 5m candle at $${plan.entryPrice.toFixed(4)} VWAP.`
          : `Bought ${shares} ${side} shares after minute ${stage.minute} closed ${candleColor} at $${plan.entryPrice.toFixed(4)} VWAP.`,
        {
          side,
          shares: position.initialShares,
          entryPrice: position.entryPrice,
          stage: stage.id,
          entries: schedule.entries.length,
          maxEntries: STRATEGY.maxBuysPerWindow,
          reason: entryReason,
        });
      lastBought = {
        reason: stage.minute === 1
          ? `At window open, bought ${shares} ${side} following the previous ${previous.color} 5m candle at $${plan.entryPrice.toFixed(4)} VWAP.`
          : `Bought ${shares} ${side} shares after minute ${stage.minute} closed ${candleColor} at $${plan.entryPrice.toFixed(4)} VWAP.`,
        stage: stage.id,
        side,
        shares,
        entryPrice: plan.entryPrice,
      };
      this.log(`${side} BUY ${position.initialShares} shares at $${plan.entryPrice.toFixed(4)} VWAP; fees $${plan.fees.toFixed(4)}. ${entryReason}`);
    }

    const nextStage = STAGES.find(stage => !schedule.stageAttempts[stage.id]
      || !['FILLED', 'NO_SIGNAL', 'MISSED', 'ORDER_RESTING', 'PARTIAL', 'EXPIRED', 'CANCELLED']
        .includes(schedule.stageAttempts[stage.id].status));
    schedule.status = nextStage
      ? (schedule.stageAttempts[nextStage.id]?.status === 'WAITING'
        ? 'WAITING_FOR_EXECUTABLE_BOOK' : 'WAITING_FOR_MINUTE_CLOSE')
      : 'PATTERN_STAGES_COMPLETE';
    const totalShares = schedule.entries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0);
    this.decide(record, lastBought ? 'BOUGHT' : 'WAIT',
      lastBought ? lastBought.reason
        : nextStage
          ? schedule.stageAttempts[nextStage.id]?.reason
          || (nextStage.minute === 1
            ? `Following the ${previous.color} previous 5m candle at window open.`
            : `Using the ${previous.color} previous 5m candle; waiting for minute ${nextStage.minute} to close.`)
          : 'All four 1-minute candle entries are complete for this 5-minute window.',
      {
        side: lastBought?.side || schedule.stageAttempts[nextStage?.id]?.side || null,
        previousCandleColor: previous.color,
        entries: schedule.entries.length,
        maxEntries: STRATEGY.maxBuysPerWindow,
        sharesEntered: totalShares,
        nextStage: nextStage?.id || null,
        lastBought,
      });
  }

  setEntryAttempt(schedule, id, attempt) {
    const previous = schedule.entryAttempts[id];
    if (JSON.stringify(previous) !== JSON.stringify(attempt)) {
      schedule.entryAttempts[id] = attempt;
      this.dirty = true;
    }
  }

  setRecoveryAttempt(schedule, attempt) {
    if (JSON.stringify(schedule.recoveryAttempt) !== JSON.stringify(attempt)) {
      schedule.recoveryAttempt = attempt;
      this.dirty = true;
    }
  }

  createPaperPosition(record, market, schedule, side, plan, stage, signalAt, now, reason, targetNetProfit = null) {
    const account = this.accounts['5m'];
    const fees = feeSchedule(market);
    const isRecovery = stage === 'recovery';
    const position = {
      id: `candle-entry-${market.start}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      timeframe: '5m',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[side],
      side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      ...plan,
      initialShares: plan.shares,
      initialCost: plan.cost,
      entryFees: plan.fees,
      exitFees: 0,
      fees: plan.fees,
      proceeds: 0,
      sales: [],
      feeRate: fees.rate,
      feeExponent: fees.exponent,
      openedAt: now,
      mark: null,
      status: 'OPEN',
      signalStage: stage,
      signalMinute: null,
      signalAt,
      previous5mColor: schedule.previousCandleColor,
      signalSide: schedule.signalSide,
      isRecovery,
      recoveryTargetProfit: isRecovery ? targetNetProfit : null,
      entryReason: reason,
    };
    account.cash -= plan.cost + plan.fees;
    account.positions.unshift(position);
    for (const fill of plan.fills) {
      const depth = record.entryDepths?.[side]?.levels?.[fill.price];
      if (depth) depth.available = Math.max(0, Number(depth.available) - Number(fill.shares));
    }
    position.mark = this.mark(position, record.quotes?.[side], now);
    schedule.entries = this.entriesInWindow(market)
      .slice()
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt))
      .map(item => ({
        positionId: item.id,
        side: item.side,
        shares: item.initialShares,
        ask: item.entryPrice,
        openedAt: item.openedAt,
        stage: item.signalStage,
        kind: item.isRecovery ? 'RECOVERY' : 'ENTRY',
        reason: item.entryReason,
      }));
    if (!isRecovery) schedule.lastEntryAt = now;
    this.dirty = true;
    this.log(`${side} ${isRecovery ? 'RECOVERY ' : ''}BUY ${position.initialShares.toFixed(2)} shares at $${plan.entryPrice.toFixed(4)} VWAP; fees $${plan.fees.toFixed(4)}. ${reason}`);
    this.decide(record, isRecovery ? 'RECOVERY_BUY' : 'BOUGHT', reason, {
      side,
      shares: position.initialShares,
      entryPrice: position.entryPrice,
      stage,
      recovery: isRecovery,
    });
    return position;
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    const account = this.accounts[timeframe];
    if (timeframe !== '5m' || !record || !market || !account || now < Number(market.start)) {
      if (record) this.decide(record, 'WAIT', 'Waiting for the current BTC 5-minute market.');
      return;
    }

    const schedule = this.scheduleFor(market);
    schedule.tradingMode = tradingModeForWindow(market.start);
    this.pruneSchedules();
    const previous = this.previousCandleForWindow(market.start);
    schedule.previousCandleColor = previous.color;
    schedule.signalSide = sideForPreviousColor(previous.color);
    record.model = null;
    record.edges = Object.fromEntries(SIDES.map(side => {
      const quote = record.quotes?.[side];
      const isFresh = this.fresh(quote, market, side, now);
      const fees = feeSchedule(market);
      return [side, {
        ask: isFresh && Number.isFinite(Number(quote.bestAsk)) ? Number(quote.bestAsk) : null,
        bid: isFresh && Number.isFinite(Number(quote.bestBid)) ? Number(quote.bestBid) : null,
        feePerShare: isFresh && fees && Number.isFinite(Number(quote.bestAsk))
          ? fees.rate * Math.pow(Number(quote.bestAsk) * (1 - Number(quote.bestAsk)), fees.exponent)
          : null,
        fresh: !!isFresh,
      }];
    }));

    schedule.entries = this.entriesInWindow(market)
      .slice()
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt))
      .map(item => ({
        positionId: item.id,
        side: item.side,
        shares: item.initialShares,
        ask: item.entryPrice,
        openedAt: item.openedAt,
        stage: item.signalStage,
        kind: item.isRecovery ? 'RECOVERY' : 'ENTRY',
        reason: item.entryReason,
      }));

    if (now >= Number(market.end)) {
      const recovery = schedule.recoveryAttempt;
      if (recovery && !['FILLED', 'NO_BASE_POSITION', 'SKIPPED_INSUFFICIENT_CASH']
        .includes(recovery.status)) {
        this.setRecoveryAttempt(schedule, {
          ...recovery,
          status: recovery.triggeredAt ? 'EXPIRED_WINDOW_CLOSED' : 'MONITOR_ENDED_NO_TRIGGER',
          reason: recovery.triggeredAt
            ? 'The window closed before the recovery buy could be filled.'
            : recovery.status === 'WAITING_FOR_BASE_ENTRIES'
              ? 'The window closed before the remaining timed base buys could execute; no recovery position was available.'
            : 'The positioned side never fell below $0.40 before the window closed.',
        });
      }
      schedule.status = 'WINDOW_CLOSED_HOLDING_TO_RESOLUTION';
      this.decide(record, 'WINDOW_CLOSED',
        'This 5-minute window has ended. Filled positions remain open for official resolution.',
        { entries: schedule.entries.length });
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      schedule.status = 'MARKET_NOT_ACCEPTING_ORDERS';
      this.decide(record, 'WAIT', 'The market is not accepting orders; no new paper buy is placed.',
        { entries: schedule.entries.length });
      return;
    }
    if (!schedule.signalSide) {
      schedule.status = 'WAITING_FOR_PREVIOUS_DIRECTIONAL_CANDLE';
      this.decide(record, 'WAIT',
        'Waiting for the previous closed Binance 5-minute candle to provide a green or red direction.',
        { previousCandleColor: previous.candle ? candleColor(previous.candle) : null });
      return;
    }

    const elapsedSeconds = (now - Number(market.start)) / 1000;
    const forceRemainingEntries = elapsedSeconds >= STRATEGY.timedEntryForceSeconds;
    let lastBought = null;
    for (const trigger of ENTRY_TRIGGERS) {
      const triggerAt = Number(market.start) + trigger.atSeconds * 1000;
      const slotEnd = triggerAt + 30_000;
      const existing = schedule.entryAttempts[trigger.id];
      if (existing && ['FILLED', 'SKIPPED_INSUFFICIENT_CASH'].includes(existing.status)) continue;
      if (existing?.status === 'MISSED' && !forceRemainingEntries) continue;
      if (now < triggerAt) {
        if (!existing) this.setEntryAttempt(schedule, trigger.id, {
          status: 'WAITING',
          side: schedule.signalSide,
          shares: trigger.shares,
          triggerAt,
          atSeconds: trigger.atSeconds,
          reason: `Scheduled for ${Math.floor(trigger.atSeconds / 60)}:${String(trigger.atSeconds % 60).padStart(2, '0')} after window open.`,
        });
        continue;
      }
      if (!forceRemainingEntries && now >= slotEnd) {
        this.setEntryAttempt(schedule, trigger.id, {
          ...(existing || {}),
          status: 'MISSED',
          side: schedule.signalSide,
          shares: trigger.shares,
          triggerAt,
          atSeconds: trigger.atSeconds,
          reason: 'This 30-second entry interval ended without a qualifying fill.',
        });
        continue;
      }
      if (!forceRemainingEntries && schedule.lastEntryAt
        && now < Number(schedule.lastEntryAt) + 30_000) {
        this.setEntryAttempt(schedule, trigger.id, {
          ...(existing || {}),
          status: 'WAITING',
          side: schedule.signalSide,
          shares: trigger.shares,
          triggerAt,
          atSeconds: trigger.atSeconds,
          reason: 'Waiting until 30 seconds have passed since the previous buy.',
        });
        continue;
      }

      const quote = record.quotes?.[schedule.signalSide];
      if (!this.fresh(quote, market, schedule.signalSide, now)
        || !Number.isFinite(Number(quote.bestAsk))) {
        this.setEntryAttempt(schedule, trigger.id, {
          ...(existing || {}),
          status: forceRemainingEntries ? 'WAITING_FOR_TIMEOUT_FILL' : 'WAITING',
          side: schedule.signalSide,
          shares: trigger.shares,
          triggerAt,
          atSeconds: trigger.atSeconds,
          forcedAt: forceRemainingEntries ? Number(market.start) + STRATEGY.timedEntryForceSeconds * 1000 : null,
          reason: forceRemainingEntries
            ? 'The 2:30 cutoff passed; waiting for a fresh ask to buy this remaining scheduled entry regardless of price.'
            : 'Waiting for a fresh best ask during this 30-second entry interval.',
        });
        continue;
      }
      if (!forceRemainingEntries && !(Number(quote.bestAsk) < STRATEGY.entryPriceThreshold)) {
        this.setEntryAttempt(schedule, trigger.id, {
          ...(existing || {}),
          status: 'WAITING',
          side: schedule.signalSide,
          shares: trigger.shares,
          triggerAt,
          atSeconds: trigger.atSeconds,
          lastAsk: Number(quote.bestAsk),
          reason: `The ${schedule.signalSide} best ask must be strictly below $0.40 during this entry interval.`,
        });
        continue;
      }
      const fees = feeSchedule(market);
      if (!fees) {
        this.setEntryAttempt(schedule, trigger.id, {
          ...(existing || {}),
          status: forceRemainingEntries ? 'WAITING_FOR_TIMEOUT_FILL' : 'WAITING',
          side: schedule.signalSide,
          shares: trigger.shares,
          triggerAt,
          atSeconds: trigger.atSeconds,
          forcedAt: forceRemainingEntries ? Number(market.start) + STRATEGY.timedEntryForceSeconds * 1000 : null,
          reason: forceRemainingEntries
            ? 'The 2:30 cutoff passed; waiting for the market taker-fee schedule before buying this remaining entry.'
            : 'Waiting for the market taker-fee schedule.',
        });
        continue;
      }
      const book = this.entryBook(record, market, schedule.signalSide);
      const plan = fixedSharePlan(
        book,
        account.cash,
        fees,
        price => forceRemainingEntries || Number(price) < STRATEGY.entryPriceThreshold,
        trigger.shares,
      );
      if (!plan) {
        this.setEntryAttempt(schedule, trigger.id, {
          ...(existing || {}),
          status: forceRemainingEntries ? 'WAITING_FOR_TIMEOUT_FILL' : 'WAITING',
          side: schedule.signalSide,
          shares: trigger.shares,
          triggerAt,
          atSeconds: trigger.atSeconds,
          forcedAt: forceRemainingEntries ? Number(market.start) + STRATEGY.timedEntryForceSeconds * 1000 : null,
          lastAsk: Number(quote.bestAsk),
          reason: forceRemainingEntries
            ? 'The 2:30 cutoff passed; waiting for 200 visible shares and enough paper cash, including fees. The $0.40 price filter is bypassed.'
            : 'Waiting for 200 visible shares and enough paper cash, including fees.',
        });
        continue;
      }

      const reason = forceRemainingEntries
        ? `The 2:30 timeout force-bought remaining entry ${trigger.id.slice(-1)} on the ${schedule.signalSide} side, regardless of the $0.40 price filter, using visible asks and taker fees.`
        : `Previous ${previous.color} 5m candle selects ${schedule.signalSide}. Entry ${trigger.id.slice(-1)} fired ${trigger.atSeconds} seconds after window open at visible asks strictly below $0.40.`;
      const position = this.createPaperPosition(
        record, market, schedule, schedule.signalSide, plan, trigger.id,
        forceRemainingEntries ? now : triggerAt, now, reason,
      );
      this.setEntryAttempt(schedule, trigger.id, {
        status: 'FILLED',
        side: schedule.signalSide,
        shares: position.initialShares,
        triggerAt,
        atSeconds: trigger.atSeconds,
        forcedByTimeout: forceRemainingEntries,
        forcedAt: forceRemainingEntries ? Number(market.start) + STRATEGY.timedEntryForceSeconds * 1000 : null,
        executionType: forceRemainingEntries ? 'TIMEOUT_TAKER' : 'PRICE_GATED_TAKER',
        filledAt: now,
        entryPrice: position.entryPrice,
        fees: position.entryFees,
        positionId: position.id,
        reason,
      });
      lastBought = { side: position.side, shares: position.initialShares, entryPrice: position.entryPrice, stage: trigger.id, reason };
    }

    let recovery = schedule.recoveryAttempt;
    if (elapsedSeconds < STRATEGY.recoveryMonitorStartSeconds) {
      if (!recovery) {
        recovery = {
          status: 'WAITING_FOR_2_30',
          monitorStartsAt: Number(market.start) + STRATEGY.recoveryMonitorStartSeconds * 1000,
          reason: 'Recovery monitoring starts 2 minutes 30 seconds after window open.',
        };
        this.setRecoveryAttempt(schedule, recovery);
      }
    } else {
      const basePositions = this.entriesInWindow(market).filter(position => !position.isRecovery);
      const pendingBaseEntries = ENTRY_TRIGGERS.some(trigger => {
        const status = schedule.entryAttempts[trigger.id]?.status;
        return !['FILLED', 'SKIPPED_INSUFFICIENT_CASH'].includes(status);
      });
      const recoveryComplete = recovery?.status === 'FILLED'
        || recovery?.status === 'SKIPPED_INSUFFICIENT_CASH'
        || (recovery?.status === 'NO_BASE_POSITION' && !basePositions.length && !pendingBaseEntries);

      if (!recoveryComplete) {
        if (!basePositions.length) {
          recovery = pendingBaseEntries
            ? {
              ...(recovery || {}),
              status: 'WAITING_FOR_BASE_ENTRIES',
              monitorStartsAt: Number(market.start) + STRATEGY.recoveryMonitorStartSeconds * 1000,
              reason: 'Recovery stays enabled; waiting for the remaining 2:30 base buys to execute before monitoring its trigger.',
            }
            : {
              status: 'NO_BASE_POSITION',
              monitorStartsAt: Number(market.start) + STRATEGY.recoveryMonitorStartSeconds * 1000,
              reason: 'No base entry filled, so there is no positioned side to recover.',
            };
        } else {
          recovery = recovery || {
            status: 'MONITORING',
            monitorStartsAt: Number(market.start) + STRATEGY.recoveryMonitorStartSeconds * 1000,
          };
          if (!recovery.triggeredAt) {
            const heldQuote = record.quotes?.[schedule.signalSide];
            if (this.fresh(heldQuote, market, schedule.signalSide, now)
              && Number.isFinite(Number(heldQuote.bestBid))
              && Number(heldQuote.bestBid) < STRATEGY.entryPriceThreshold) {
              recovery = {
                ...recovery,
                triggeredAt: now,
                triggerBid: Number(heldQuote.bestBid),
                status: 'TRIGGERED_WAITING_FOR_BOOK',
                reason: `${schedule.signalSide} best bid fell below $0.40 after 2:30; preparing one opposite-side recovery buy.`,
              };
            } else {
              recovery = {
                ...recovery,
                status: 'MONITORING',
                heldSide: schedule.signalSide,
                lastHeldSideBid: this.fresh(heldQuote, market, schedule.signalSide, now)
                  ? Number(heldQuote.bestBid) : null,
                reason: `Monitoring the ${schedule.signalSide} best bid for a drop below $0.40 until window close.`,
              };
            }
          }
          if (recovery.triggeredAt && recovery.status !== 'FILLED'
            && recovery.status !== 'SKIPPED_INSUFFICIENT_CASH') {
            if (pendingBaseEntries) {
              recovery = {
                ...recovery,
                status: 'TRIGGERED_WAITING_FOR_BASE_ENTRIES',
                reason: 'Recovery trigger is latched; waiting for remaining forced base buys so recovery sizing includes their costs and fees.',
              };
            } else {
              const recoverySide = schedule.signalSide === 'UP' ? 'DOWN' : 'UP';
              const recoveryQuote = record.quotes?.[recoverySide];
              const fees = feeSchedule(market);
              if (!this.fresh(recoveryQuote, market, recoverySide, now)
                || !Number.isFinite(Number(recoveryQuote.bestAsk))) {
                recovery = {
                  ...recovery,
                  status: 'TRIGGERED_WAITING_FOR_BOOK',
                  recoverySide,
                  reason: 'Recovery triggered; waiting for a fresh opposite-side ask.',
                };
              } else if (!fees) {
                recovery = {
                  ...recovery,
                  status: 'TRIGGERED_WAITING_FOR_FEES',
                  recoverySide,
                  reason: 'Recovery triggered; waiting for the market taker-fee schedule.',
                };
              } else {
                const baseCost = basePositions.reduce((sum, position) =>
                  sum + Number(position.cost || 0) + Number(position.entryFees || 0), 0);
                const targetNet = baseCost + STRATEGY.recoveryTargetProfit;
                const recoveryBook = this.entryBook(record, market, recoverySide);
                const plan = recoverySharePlan(recoveryBook, account.cash, fees, targetNet);
                if (plan.reason === 'INSUFFICIENT_CASH') {
                  recovery = {
                    ...recovery,
                    status: 'SKIPPED_INSUFFICIENT_CASH',
                    recoverySide,
                    targetNet,
                    reason: 'The paper balance cannot fund enough opposite-side shares to recover base-entry costs plus $10.',
                  };
                } else if (!plan.shares) {
                  recovery = {
                    ...recovery,
                    status: 'TRIGGERED_WAITING_FOR_DEPTH',
                    recoverySide,
                    targetNet,
                    reason: 'Recovery triggered; waiting for enough visible opposite-side ask depth to target base-entry costs plus $10.',
                  };
                } else {
                  const reason = `Recovery triggered by ${schedule.signalSide} best bid $${Number(recovery.triggerBid).toFixed(2)} below $0.40. Bought ${recoverySide} using visible asks and fees, targeting $${STRATEGY.recoveryTargetProfit.toFixed(2)} net profit if the opposite side wins.`;
                  const position = this.createPaperPosition(
                    record, market, schedule, recoverySide, plan, 'recovery', recovery.triggeredAt, now, reason,
                    STRATEGY.recoveryTargetProfit,
                  );
                  recovery = {
                    ...recovery,
                    status: 'FILLED',
                    recoverySide,
                    targetNet,
                    shares: position.initialShares,
                    entryPrice: position.entryPrice,
                    cost: position.cost,
                    fees: position.entryFees,
                    positionId: position.id,
                    filledAt: now,
                    reason,
                  };
                  lastBought = { side: position.side, shares: position.initialShares, entryPrice: position.entryPrice, stage: 'recovery', reason };
                }
              }
            }
          }
        }
        this.setRecoveryAttempt(schedule, recovery);
      }
    }

    const baseEntries = schedule.entries.filter(entry => entry.kind !== 'RECOVERY');
    const filledTriggers = Object.values(schedule.entryAttempts).filter(attempt => attempt.status === 'FILLED').length;
    const nextTrigger = ENTRY_TRIGGERS.find(trigger => {
      const status = schedule.entryAttempts[trigger.id]?.status;
      return !['FILLED', 'SKIPPED_INSUFFICIENT_CASH'].includes(status)
        && (forceRemainingEntries || status !== 'MISSED');
    });
    schedule.status = schedule.recoveryAttempt?.status === 'FILLED'
      ? 'RECOVERY_FILLED_HOLDING_TO_RESOLUTION'
      : elapsedSeconds >= STRATEGY.recoveryMonitorStartSeconds
        ? schedule.recoveryAttempt?.status === 'MONITORING'
          ? 'MONITORING_FOR_RECOVERY' : schedule.recoveryAttempt?.status || 'RECOVERY_PENDING'
        : nextTrigger ? (filledTriggers ? 'ACTIVE_ENTRY_SCHEDULE' : 'WAITING_FOR_30_SECOND_ENTRY')
          : 'BASE_ENTRIES_COMPLETE';
    const reason = lastBought?.reason
      || (schedule.recoveryAttempt?.status === 'MONITORING'
        ? schedule.recoveryAttempt.reason
        : nextTrigger
          ? schedule.entryAttempts[nextTrigger.id]?.reason
            || `Next ${schedule.signalSide} buy is scheduled at ${nextTrigger.atSeconds} seconds after window open.`
          : schedule.recoveryAttempt?.reason || 'All three scheduled base-entry opportunities have passed.');
    this.decide(record, lastBought ? (lastBought.stage === 'recovery' ? 'RECOVERY_BUY' : 'BOUGHT') : 'WAIT',
      reason, {
        side: lastBought?.side || schedule.signalSide,
        previousCandleColor: previous.color,
        entries: baseEntries.length,
        maxEntries: ENTRY_TRIGGERS.length,
        sharesEntered: baseEntries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0),
        nextEntry: nextTrigger?.id || null,
        recoveryStatus: schedule.recoveryAttempt?.status || 'WAITING_FOR_2_30',
        lastBought,
      });
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.orders = [];
    this.tradeSequence = 0;
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: previous?.history?.length || 0,
      archivedOpen: previous?.positions?.length || 0,
      previousCash: previous?.cash ?? null,
      reason: 'User requested 30-second, price-gated entries, an opposite-side recovery target, and a clean $5,000 paper ledger.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived ${previous?.history?.length || 0} closed trades and ${previous?.positions?.length || 0} open positions; reset the paper ledger to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !saved.accounts?.['5m']) throw new Error('Wrong 1-minute pattern strategy ledger.');
    const account = saved.accounts['5m'];
    if (account.initialCapital !== STARTING_CAPITAL || !Number.isFinite(account.cash)
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) throw new Error('Invalid 1-minute pattern account.');

    let expectedCash = STARTING_CAPITAL;
    const ids = new Set();
    for (const position of [...account.positions, ...account.history]) {
      const recoverySharesValid = position?.isRecovery
        ? position.signalStage === 'recovery'
          && Number(position.initialShares) <= STARTING_CAPITAL / 0.01
        : ENTRY_TRIGGERS.some(trigger => trigger.id === position?.signalStage
          && Number(position.initialShares) <= trigger.shares + EPSILON);
      if (!position || ids.has(position.id) || position.strategyId !== STRATEGY.id
        || !SIDES.includes(position.side) || !(Number(position.initialShares) > 0)
        || !recoverySharesValid
        || !Number.isFinite(Number(position.cost)) || !Number.isFinite(Number(position.entryFees))
        || !Number.isFinite(Number(position.proceeds || 0))
        || !Number.isFinite(Number(position.exitFees || 0))) {
        throw new Error('Invalid or duplicated position in the timed-entry recovery ledger.');
      }
      ids.add(position.id);
      expectedCash -= Number(position.cost) + Number(position.entryFees);
      expectedCash += account.positions.includes(position)
        ? Number(position.proceeds || 0) : Number(position.payout || 0);
    }
    if (Math.abs(expectedCash - account.cash) > 0.001) {
      throw new Error('1-minute pattern ledger cash reconciliation failed.');
    }
    this.orders = Array.isArray(saved.orders) ? saved.orders : [];
    for (const order of this.orders) {
      if (order.strategyId !== STRATEGY.id || order.type !== 'LIMIT_BUY'
        || order.execution !== 'RESTING_LIMIT' || !SIDES.includes(order.side)
        || !SIDES.includes(order.signalSide) || Number(order.limitPrice) !== LIMIT_PRICE
        || !Number.isFinite(Number(order.requestedShares))
        || !Number.isFinite(Number(order.filledShares))
        || !Number.isFinite(Number(order.remainingShares))
        || !Number.isFinite(Number(order.reservedCash || 0))
        || !Array.isArray(order.fills)) {
        throw new Error('Invalid saved weekend limit order.');
      }
    }
    if (this.reservedCash() > Number(account.cash) + 0.01) {
      throw new Error('Saved resting orders reserve more than the available paper cash.');
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.windowSchedules = saved.windowSchedules && typeof saved.windowSchedules === 'object'
      ? saved.windowSchedules : {};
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
      windowSchedules: this.windowSchedules,
      orders: this.orders,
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

  snapshot() {
    const state = super.snapshot();
    const record = this.records['5m'];
    const market = record.market;
    const previous = market ? this.previousCandleForWindow(market.start)
      : { candle: null, color: null, usedFallback: false };
    const schedule = market
      ? this.windowSchedules[String(market.start)] || {
        windowStart: market.start, entries: [], stageAttempts: {}, entryAttempts: {},
        recoveryAttempt: null, status: 'WAITING_FOR_PREVIOUS_5M_CANDLE',
      }
      : null;
    const entries = schedule?.entries || [];
    const signalSide = schedule?.signalSide || sideForPreviousColor(previous.color);
    const entryAttempts = ENTRY_TRIGGERS.map(trigger => ({
      ...trigger,
      side: signalSide,
      triggerAt: market ? Number(market.start) + trigger.atSeconds * 1000 : null,
      ...(schedule?.entryAttempts?.[trigger.id] || {}),
    }));
    const nextTrigger = ENTRY_TRIGGERS.find(trigger => {
      const status = schedule?.entryAttempts?.[trigger.id]?.status;
      return !['FILLED', 'MISSED', 'SKIPPED_INSUFFICIENT_CASH'].includes(status);
    });
    const baseEntries = entries.filter(entry => entry.kind !== 'RECOVERY');
    const baseEntryCount = entryAttempts.filter(attempt => attempt.status === 'FILLED').length;
    const baseSharesEntered = baseEntries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0);
    const totalSharesEntered = entries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0);
    const recoveryAttempt = schedule?.recoveryAttempt || {
      status: 'WAITING_FOR_2_30',
      monitorStartsAt: market
        ? Number(market.start) + STRATEGY.recoveryMonitorStartSeconds * 1000 : null,
      reason: 'Recovery monitoring starts 2 minutes 30 seconds after window open.',
    };
    const tradingMode = market ? tradingModeForWindow(market.start) : null;
    const directionReason = previous.color
      ? `${previous.color} previous 5m candle selects ${signalSide}. The bot checks for 200-share buys at 0:30, 1:00, and 1:30 while the selected side's best ask is below $0.40. At 2:30 it force-buys any remaining scheduled entries regardless of price. The separate recovery monitor still watches the selected side's best bid below $0.40 until close and can place one opposite-side buy targeting filled base-entry costs plus $10.`
      : 'Waiting for the previous closed 5-minute candle.';
    const currentWindow = {
      title: market?.title || 'Waiting for the current BTC 5-minute window',
      marketId: market?.id || null,
      slug: market?.slug || null,
      start: market?.start ?? null,
      end: market?.end ?? null,
      secondsElapsed: market ? Math.max(0, Math.floor((state.now - market.start) / 1000)) : 0,
      secondsRemaining: market ? Math.max(0, Math.ceil((market.end - state.now) / 1000)) : null,
      quotes: record.quotes || {},
      decision: record.decision || null,
      status: record.status,
      entries,
      entryCount: baseEntryCount,
      maxEntries: STRATEGY.maxBuysPerWindow,
      baseSharesEntered,
      sharesEntered: baseSharesEntered,
      totalSharesEntered,
      plannedShares: nextTrigger ? nextTrigger.shares : null,
      nextEntry: nextTrigger ? {
        ...nextTrigger,
        side: signalSide,
        status: schedule?.entryAttempts?.[nextTrigger.id]?.status || 'WAITING',
      } : null,
      entryAttempts,
      recoveryAttempt,
      tradingMode,
      restingOrders: [],
      activeOrders: [],
      reservedCash: 0,
      scheduleStatus: schedule?.status || 'WAITING_FOR_PREVIOUS_5M_CANDLE',
      previousCandle: previous.candle ? {
        ...previous.candle,
        color: candleColor(previous.candle),
        effectiveColor: previous.color,
        inheritedFrom: previous.inheritedFrom ? {
          start: previous.inheritedFrom.start,
          end: previous.inheritedFrom.end,
          color: candleColor(previous.inheritedFrom),
        } : null,
      } : null,
      previousCandleColor: previous.color,
      previousCandleUsedFallback: previous.usedFallback,
      signalSide,
      largeShareSide: signalSide,
      smallShareSide: signalSide ? (signalSide === 'UP' ? 'DOWN' : 'UP') : null,
      side: signalSide,
      minuteCandles: [],
      stages: [],
      directionReason,
      edges: record.edges || {},
    };
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      account: state.accounts['5m'],
      currentWindow,
      directionSignal: {
        status: previous.color ? `${previous.color}_PREVIOUS_5M_CANDLE` : 'WAITING_FOR_PREVIOUS_CANDLE',
        side: signalSide,
        color: previous.color,
        candle: currentWindow.previousCandle,
        reason: currentWindow.directionReason,
      },
      candleFeed: this.directionFeed.snapshot(),
      minuteFeed: { status: 'NOT_USED', historyStatus: 'NOT_USED' },
      schedule,
      risk: {
        availableCash: this.availableCash(),
        buysThisWindow: baseEntryCount,
        maxBuysPerWindow: STRATEGY.maxBuysPerWindow,
        sharesEntered: baseSharesEntered,
        maxSharesPerWindow: STRATEGY.maxSharesPerWindow,
        nextEntry: currentWindow.nextEntry,
        recoveryStatus: recoveryAttempt.status,
      },
      orders: this.orders.slice(0, 200),
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
    };
  }
}

BtcOneMinutePatternBot.STRATEGY = STRATEGY;
BtcOneMinutePatternBot.STARTING_CAPITAL = STARTING_CAPITAL;
BtcOneMinutePatternBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
BtcOneMinutePatternBot.feeSchedule = feeSchedule;
BtcOneMinutePatternBot.STAGES = STAGES;
BtcOneMinutePatternBot.ENTRY_TRIGGERS = ENTRY_TRIGGERS;

module.exports = BtcOneMinutePatternBot;
