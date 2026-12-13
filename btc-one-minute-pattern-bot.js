'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const { fixedSharePlan } = require('./probability-bot');
const { BinanceClosedCandleFeed, candleColor } = require('./binance-closed-candle-feed');
const { BinanceOneMinuteCandleFeed } = require('./binance-one-minute-candle-feed');
const { STRATEGY, STAGES, evaluateStages } = require('./btc-one-minute-pattern-strategy');
const { tradingModeForWindow } = require('./btc-one-minute-pattern-schedule');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'btc5m-weekday-weekend-pattern-fresh-ledger-20261213-v4';
const SIDES = ['UP', 'DOWN'];
const CANDLE_MS = 60_000;
const ACTIVE_ORDER_STATUSES = new Set(['RESTING', 'PARTIAL']);
const LIMIT_PRICE = STRATEGY.weekendLimitPrice;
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
    void this.minuteFeed.start().catch(error => {
      this.lastError = `1-minute candle feed: ${String(error?.message || error).slice(0, 180)}`;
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
        entries: [],
        status: 'WAITING_FOR_CANDLES',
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
    if (schedule.tradingMode.mode === 'WEEKEND_LIMIT') {
      this.processWeekendOrders(record, market, schedule, now);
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

    const side = pattern.side;
    const fees = feeSchedule(market);
    let lastBought = null;
    let lastOrderPlaced = null;
    for (const stage of STAGES) {
      if (schedule.stageAttempts[stage.id]
        && ['FILLED', 'NO_SIGNAL', 'MISSED', 'ORDER_RESTING', 'PARTIAL', 'EXPIRED', 'CANCELLED']
          .includes(schedule.stageAttempts[stage.id].status)) continue;

      const evaluation = pattern.stages.find(item => item.id === stage.id);
      if (!evaluation?.ready) break;

      const signalAt = Number(market.start) + stage.minute * CANDLE_MS;
      const deadlineAt = Math.min(signalAt + CANDLE_MS, Number(market.end));
      if (!evaluation.matches) {
        this.setStageAttempt(schedule, stage, {
          status: 'NO_SIGNAL',
          side,
          minute: stage.minute,
          shares: stage.shares,
          expectedColors: evaluation.expectedColors,
          actualColors: evaluation.actualColors,
          signalAt,
          reason: `Minute ${stage.minute} pattern did not match; no buy for this stage.`,
        });
        continue;
      }
      if (schedule.tradingMode.mode === 'WEEKEND_LIMIT') {
        const order = this.placeWeekendLimitOrder(
          record, market, schedule, stage, evaluation, side, now,
        );
        if (order) {
          lastOrderPlaced = {
            side: order.side,
            signalSide: side,
            stage: stage.id,
            shares: order.requestedShares,
            limitPrice: order.limitPrice,
            status: order.status,
          };
        }
        if (!order) break;
        continue;
      }
      if (now >= deadlineAt) {
        this.setStageAttempt(schedule, stage, {
          status: 'MISSED',
          side,
          minute: stage.minute,
          shares: stage.shares,
          signalAt,
          deadlineAt,
          reason: 'The fresh-book, depth, fee, or cash checks did not pass within the one-minute stage window.',
        });
        continue;
      }

      const quote = record.quotes?.[side];
      if (!this.fresh(quote, market, side, now) || !Number.isFinite(Number(quote.bestAsk))) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares: stage.shares,
          signalAt,
          deadlineAt,
          reason: `Waiting for a fresh ${side} ask after the minute ${stage.minute} signal.`,
        });
        break;
      }
      if (!fees) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares: stage.shares,
          signalAt,
          deadlineAt,
          reason: 'The market taker-fee schedule is unavailable.',
        });
        break;
      }

      const book = this.entryBook(record, market, side);
      const plan = fixedSharePlan(book, account.cash, fees, () => true, stage.shares);
      if (!plan) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares: stage.shares,
          signalAt,
          deadlineAt,
          reason: `Waiting for enough visible asks and paper cash for all ${stage.shares} shares plus fees.`,
        });
        break;
      }

      const entryReason = `Previous 5m candle ${previous.color}; minute ${stage.minute} pattern ${evaluation.expectedColors.join('+')} matched; stage buys ${stage.shares} ${side} shares.`;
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
        shares: stage.shares,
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
        `Bought ${stage.shares} ${side} shares for minute ${stage.minute} pattern stage at $${plan.entryPrice.toFixed(4)} VWAP.`,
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
        reason: `Bought ${stage.shares} ${side} shares for minute ${stage.minute} pattern stage at $${plan.entryPrice.toFixed(4)} VWAP.`,
        stage: stage.id,
        shares: stage.shares,
        entryPrice: plan.entryPrice,
      };
      this.log(`${side} BUY ${position.initialShares} shares at $${plan.entryPrice.toFixed(4)} VWAP; fees $${plan.fees.toFixed(4)}. ${entryReason}`);
    }

    const nextStage = STAGES.find(stage => !schedule.stageAttempts[stage.id]
      || !['FILLED', 'NO_SIGNAL', 'MISSED', 'ORDER_RESTING', 'PARTIAL', 'EXPIRED', 'CANCELLED']
        .includes(schedule.stageAttempts[stage.id].status));
    const windowOrders = this.ordersInWindow(market);
    const activeWeekendOrders = windowOrders.filter(order => ACTIVE_ORDER_STATUSES.has(order.status));
    const filledWeekendShares = windowOrders.reduce((sum, order) => sum + Number(order.filledShares || 0), 0);
    schedule.status = schedule.tradingMode.mode === 'WEEKEND_LIMIT' && activeWeekendOrders.length
      ? 'WEEKEND_LIMITS_RESTING'
      : nextStage
        ? (schedule.stageAttempts[nextStage.id]?.status === 'WAITING'
          ? 'WAITING_FOR_EXECUTABLE_BOOK' : 'WAITING_FOR_MINUTE_CLOSE')
        : 'PATTERN_STAGES_COMPLETE';
    const totalShares = schedule.entries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0);
    this.decide(record, lastBought ? 'BOUGHT' : lastOrderPlaced ? 'ORDER_PLACED'
      : activeWeekendOrders.length ? 'ORDERS_RESTING' : 'WAIT',
      lastBought ? lastBought.reason : lastOrderPlaced
        ? `Placed a $${lastOrderPlaced.limitPrice.toFixed(2)} ${lastOrderPlaced.side} resting buy limit for ${lastOrderPlaced.shares} shares, opposite the ${lastOrderPlaced.signalSide} pattern signal.`
        : activeWeekendOrders.length
          ? `${activeWeekendOrders.length} weekend opposite-side limit order(s) remain resting at $${LIMIT_PRICE.toFixed(2)} until fill or window end.`
        : nextStage
          ? schedule.stageAttempts[nextStage.id]?.reason
            || `Following the ${previous.color} previous 5m candle pattern; waiting for minute ${nextStage.minute} to close.`
          : 'All three minute-pattern stages are complete for this 5-minute window.',
      {
        side,
        previousCandleColor: previous.color,
        entries: schedule.entries.length,
        maxEntries: STRATEGY.maxBuysPerWindow,
        sharesEntered: totalShares,
        weekendOrders: windowOrders.length,
        weekendFilledShares: filledWeekendShares,
        weekendReservedCash: activeWeekendOrders.reduce((sum, order) => sum + Number(order.reservedCash || 0), 0),
        nextStage: nextStage?.id || null,
        lastBought,
        lastOrderPlaced,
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
      reason: 'User requested weekday candle-pattern entries, weekend opposite-side resting limits, and a clean $5,000 paper ledger.',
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
      if (!position || ids.has(position.id) || position.strategyId !== STRATEGY.id
        || !SIDES.includes(position.side) || !(Number(position.initialShares) > 0)
        || Number(position.initialShares) > STRATEGY.maxSharesPerWindow
        || !Number.isFinite(Number(position.cost)) || !Number.isFinite(Number(position.entryFees))
        || !Number.isFinite(Number(position.proceeds || 0))
        || !Number.isFinite(Number(position.exitFees || 0))) {
        throw new Error('Invalid or duplicated position in the 1-minute pattern ledger.');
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
      throw new Error('Saved weekend orders reserve more than the available paper cash.');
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
    const minuteCandles = market ? this.minuteFeed.candlesForWindow(market.start, state.now) : [];
    const pattern = evaluateStages(previous.color, minuteCandles);
    const schedule = market
      ? this.windowSchedules[String(market.start)] || {
        windowStart: market.start, entries: [], stageAttempts: {}, status: 'WAITING_FOR_CANDLES',
      }
      : null;
    const entries = schedule?.entries || [];
    const nextStage = STAGES.find(stage => !schedule?.stageAttempts?.[stage.id]
      || !['FILLED', 'NO_SIGNAL', 'MISSED', 'ORDER_RESTING', 'PARTIAL', 'EXPIRED', 'CANCELLED']
        .includes(schedule.stageAttempts[stage.id].status));
    const tradingMode = market ? tradingModeForWindow(market.start) : null;
    const activeOrders = market
      ? this.ordersInWindow(market).filter(order => ACTIVE_ORDER_STATUSES.has(order.status)) : [];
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
      entryCount: entries.length,
      maxEntries: STRATEGY.maxBuysPerWindow,
      sharesEntered: entries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0),
      plannedShares: nextStage?.shares ?? null,
      nextStage: nextStage ? { ...nextStage, status: schedule?.stageAttempts?.[nextStage.id]?.status || 'WAITING' } : null,
      tradingMode,
      restingOrders: market ? this.ordersInWindow(market) : [],
      activeOrders,
      reservedCash: activeOrders.reduce((sum, order) => sum + Number(order.reservedCash || 0), 0),
      scheduleStatus: schedule?.status || 'WAITING_FOR_CANDLES',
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
      side: pattern.side,
      minuteCandles: pattern.minutes,
      stages: pattern.stages.map(stage => ({
        ...stage,
        status: schedule?.stageAttempts?.[STAGES[stage.minute - 1]?.id]?.status
          || (stage.ready ? (stage.matches ? 'SIGNAL' : 'NO_SIGNAL') : 'WAITING'),
        attempt: schedule?.stageAttempts?.[STAGES[stage.minute - 1]?.id] || null,
      })),
      directionReason: pattern.side
        ? `${previous.color} previous 5m candle selects ${pattern.side}; each minute close is checked against the three-stage pattern.`
        : 'Waiting for the previous closed 5-minute candle.',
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
        side: pattern.side,
        color: previous.color,
        candle: currentWindow.previousCandle,
        reason: currentWindow.directionReason,
      },
      candleFeed: this.directionFeed.snapshot(),
      minuteFeed: this.minuteFeed.snapshot(),
      schedule,
      risk: {
        availableCash: this.availableCash(),
        buysThisWindow: currentWindow.entryCount,
        maxBuysPerWindow: STRATEGY.maxBuysPerWindow,
        sharesEntered: currentWindow.sharesEntered,
        maxSharesPerWindow: STRATEGY.maxSharesPerWindow,
        nextStage: currentWindow.nextStage,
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

module.exports = BtcOneMinutePatternBot;
