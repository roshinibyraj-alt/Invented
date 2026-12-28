'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const {
  BinanceOneMinuteCandleFeed,
} = require('./binance-one-minute-candle-feed');
const {
  calculateEmaCrossovers,
  FAST_PERIOD,
  SLOW_PERIOD,
  ONE_MINUTE_MS,
} = require('./macd-ema-indicator');

const STARTING_CAPITAL = 10_000;
const TIMEFRAME = '15m';
const TARGET_SHARES = 300;
const MAX_SIGNAL_AGE_MS = 30_000;
const SIGNAL_TRIGGER_MAX_ASK = 0.35;
const MAX_OPPOSITE_ENTRY_ASK = 0.70;
const ENTRY_DELAY_MS = 2 * ONE_MINUTE_MS;
const STOP_LOSS_BID = 0.30;
const MAX_SCHEDULES = 600;
const EPS = 1e-7;
const SIDES = Object.freeze(['UP', 'DOWN']);
const RESET_REQUEST_ID = 'invented-btc15m-ema-9-21-reset-20261228-v3';
const PREVIOUS_RESET_REQUEST_ID = 'invented-btc15m-ema-9-21-reset-20261227-v2';
const PREVIOUS_STRATEGY_IDS = Object.freeze([
  'invented-btc5m-window-band-martingale-reversed-v2',
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc15m-ema-crossover-paper-v1',
  name: 'BTC 15m · 1m 9/21 EMA crossover',
  mode: 'PAPER',
  liveTradingEnabled: false,
  version: 7,
  timeframes: Object.freeze([TIMEFRAME]),
  windowDurationMs: 15 * 60_000,
  startingCapital: STARTING_CAPITAL,
  fastEmaPeriod: FAST_PERIOD,
  slowEmaPeriod: SLOW_PERIOD,
  candleInterval: '1m',
  targetShares: TARGET_SHARES,
  entryBehavior: 'Do not open trades during the first 2 minutes of each 15-minute window. After that, when the signaled side best ask is at or below $0.35, buy 300 shares on the opposite side only when the full entry can fill at or below $0.70; keep waiting while its ask is higher. The opening-bias signal can wait through the window; later crossover signals remain actionable for 30 seconds.',
  signalTriggerMaxAsk: SIGNAL_TRIGGER_MAX_ASK,
  oppositeEntryPriceCap: MAX_OPPOSITE_ENTRY_ASK,
  initialEntryMaxPrice: MAX_OPPOSITE_ENTRY_ASK,
  entryMaxPrice: MAX_OPPOSITE_ENTRY_ASK,
  entryWindowStartsAfterSecondsElapsed: ENTRY_DELAY_MS / 1000,
  entryDelaySeconds: ENTRY_DELAY_MS / 1000,
  stopLossBid: STOP_LOSS_BID,
  stopLossRule: 'During the open 15-minute window, trigger when the held side best bid is at or below $0.30. Sell the full position across visible bids; if full depth is unavailable, keep the stop pending and retry on fresh books.',
  exitAfterFilledCrossover: true,
  entryRule: 'EMA 9 above EMA 21 signals UP; EMA 9 below EMA 21 signals DOWN. Do not enter during the first 120 seconds after each 15-minute window opens. After that, wait until the signaled side best ask is at or below $0.35, then buy exactly 300 shares on the opposite side with every consumed ask level at or below $0.70; if the opposite ask is higher, keep the signal pending and wait for it to fall. Require fresh quotes and full visible depth; no partial buys. The opening-bias signal may wait through the window; later crossovers expire after 30 seconds.',
  exitRule: 'While the 15-minute window is open, trigger a stop when the held side best bid is at or below $0.30 and sell the full position across visible bids; if full depth is unavailable, keep the stop pending and retry. Also, after a crossover-triggered opposite-side buy fully fills, sell all still-open positions opposite to the newly bought side in that window, regardless of profit or loss, if fresh visible bid depth covers every share. Unclosed positions settle against the official market result.',
  execution: 'Paper-only market simulation. Do not open new positions during the first 120 seconds of each window. Afterward the $0.35 condition applies to the signaled side best ask, while the opposite-side 300-share purchase is capped at $0.70 across every ask level consumed. If the opposite ask or required depth is unavailable below the cap, retain the signal and wait; do not record partial buys. Require sufficient cash including fees. The $0.30 stop remains active and sells the full position across visible bids, retrying on fresh books if depth is insufficient. Opening-bias signals can wait to window close; later crossovers expire after 30 seconds. No wallet signing or live order submission.',
  signalFreshnessMs: MAX_SIGNAL_AGE_MS,
  emaInitialization: 'Standard EMA seeded from the first period-length SMA of closed one-minute candle closes.',
  warning: 'This indicator can whipsaw. The entry pause and $0.70 cap can cause signals to expire without a trade. Crossovers can add 300-share positions. The $0.30 stop can fill below its trigger and remains pending if full visible bid depth is unavailable. Paper fills rely on visible depth; Binance spot is not Polymarket settlement data. This is not a profitability guarantee.',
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

function buildFixedShareBuyPlan(book, market, cash, requestedShares = TARGET_SHARES, maxPrice = Infinity) {
  const fees = feeSchedule(market);
  if (!book || !fees || !(cash > 0) || !(requestedShares > 0)) return null;
  let shares = 0;
  let cost = 0;
  let totalFees = 0;
  let remaining = requestedShares;
  const fills = [];
  const asks = [...(book.asks || [])].sort((a, b) => Number(a.price) - Number(b.price));

  for (const level of asks) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (price > maxPrice + EPS) break;
    if (!(price > 0 && price < 1) || !(depth > 0)) continue;
    const perShareFee = unitFee(price, fees);
    const roundingBuffer = fees.rate > 0 ? 0.00001 : 0;
    const affordable = Math.max(0, cash - cost - totalFees - roundingBuffer)
      / (price + perShareFee);
    const quantity = Math.floor(Math.min(remaining, affordable, depth) * 1_000_000) / 1_000_000;
    if (quantity <= EPS) continue;
    const fee = Number((quantity * perShareFee).toFixed(5));
    fills.push({ price, shares: quantity, fee });
    shares += quantity;
    remaining -= quantity;
    cost += price * quantity;
    totalFees += fee;
    if (remaining <= EPS) break;
  }

  if (remaining > EPS || shares < requestedShares - EPS
    || cost + totalFees > cash + EPS) return null;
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
  };
}

function buildFullShareSellPlan(book, market, requestedShares) {
  const fees = feeSchedule(market);
  if (!book || !fees || !(requestedShares > EPS)) return null;
  let sold = 0;
  let grossProceeds = 0;
  let totalFees = 0;
  let remaining = requestedShares;
  const fills = [];
  const bids = [...(book.bids || [])].sort((a, b) => Number(b.price) - Number(a.price));

  for (const level of bids) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!(price > 0 && price < 1) || !(depth > 0)) continue;
    const quantity = Math.min(remaining, depth);
    if (quantity <= EPS) continue;
    const fee = Number((quantity * unitFee(price, fees)).toFixed(5));
    fills.push({ price, shares: quantity, fee });
    sold += quantity;
    remaining -= quantity;
    grossProceeds += quantity * price;
    totalFees += fee;
    if (remaining <= EPS) break;
  }

  if (remaining > EPS || sold < requestedShares - EPS) return null;
  return {
    sold,
    grossProceeds: Number(grossProceeds.toFixed(6)),
    fees: Number(totalFees.toFixed(5)),
    netProceeds: Number((grossProceeds - totalFees).toFixed(5)),
    averagePrice: grossProceeds / sold,
    fills,
  };
}

function auditForSignal(row, detectedAt) {
  return {
    source: row.source || 'BINANCE_SPOT_1M',
    interval: '1m',
    candleStart: Number(row.start),
    candleEnd: Number(row.end || Number(row.start) + ONE_MINUTE_MS),
    candleCloseAt: Number.isFinite(Number(row.closeAt)) ? Number(row.closeAt) : null,
    feedReceivedAt: Number.isFinite(Number(row.receivedAt)) ? Number(row.receivedAt) : null,
    candle: {
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number.isFinite(Number(row.volume)) ? Number(row.volume) : null,
    },
    fastPeriod: FAST_PERIOD,
    slowPeriod: SLOW_PERIOD,
    emaFast: Number(row.emaFast),
    emaSlow: Number(row.emaSlow),
    previousEmaFast: Number(row.previousEmaFast),
    previousEmaSlow: Number(row.previousEmaSlow),
    signal: row.signal,
    side: row.signalSide,
    detectedAt: Number(detectedAt),
    initialization: STRATEGY.emaInitialization,
  };
}

class MacdEma15mBot extends CalibratedBot {
  constructor(options = {}) {
    super({ ...options, timeframes: [TIMEFRAME] });
    this.accounts = { [TIMEFRAME]: emptyAccount() };
    this.useClobQuoteStream = true;
    this.strategyActivatedAt = Number(this.now());
    this.feed = options.feed || new BinanceOneMinuteCandleFeed({
      now: this.now,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.binanceWebSocketImpl,
    });
    this.feedStartError = null;
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
  }

  start() {
    Promise.resolve(this.feed.start()).catch(error => {
      this.feedStartError = String(error?.message || error).slice(0, 180);
      this.log(`Binance one-minute candle feed failed to start: ${this.feedStartError}`);
    });
    super.start();
  }

  stop() {
    super.stop();
    this.feed.stop?.();
  }

  resetPaperHistory(savedLedger, _archiveFile, requestId = RESET_REQUEST_ID) {
    const oldAccounts = savedLedger?.accounts || savedLedger?.snapshot?.accounts || {};
    const oldAccount = oldAccounts['5m']
      || Object.values(oldAccounts).find(account => Array.isArray(account?.history)
        || Array.isArray(account?.positions))
      || {};
    const oldHistory = Array.isArray(oldAccount.history) ? oldAccount.history : [];
    const oldPositions = Array.isArray(oldAccount.positions) ? oldAccount.positions : [];

    this.accounts = { [TIMEFRAME]: emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = {
      requestId,
      at: Number(this.now()),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      permanentlyCleared: true,
      clearedClosed: oldHistory.length,
      clearedOpen: oldPositions.length,
      clearedArchives: null,
      reason: 'User-approved permanent removal of the prior strategy ledger and reset to $10,000.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Permanently cleared ${oldHistory.length} closed trades and ${oldPositions.length} open positions; reset to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  archiveAndResetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const oldAccounts = savedLedger?.accounts || savedLedger?.snapshot?.accounts || {};
    const oldAccount = oldAccounts[TIMEFRAME]
      || oldAccounts['5m']
      || Object.values(oldAccounts).find(account => Array.isArray(account?.history)
        || Array.isArray(account?.positions))
      || {};
    const oldHistory = Array.isArray(oldAccount.history) ? oldAccount.history : [];
    const oldPositions = Array.isArray(oldAccount.positions) ? oldAccount.positions : [];

    this.accounts = { [TIMEFRAME]: emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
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
      reason: 'Archived the previous paper ledger and reset to $10,000 for the signal-side trigger, 2-minute entry pause, and $0.70 opposite-side cap.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived ${oldHistory.length} closed trades and ${oldPositions.length} open positions; reset to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.[TIMEFRAME];
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || Number(account?.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid 15-minute EMA crossover paper ledger.');
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.windowSchedules = saved.windowSchedules && typeof saved.windowSchedules === 'object'
      ? saved.windowSchedules : {};
    this.tradeSequence = Math.max(0, Number(saved.tradeSequence) || 0);
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId;
    if (Number(saved.strategyVersion) === STRATEGY.version
      && Number.isFinite(Number(saved.strategyActivatedAt))) {
      this.strategyActivatedAt = Number(saved.strategyActivatedAt);
    } else {
      this.strategyActivatedAt = Number(this.now());
      for (const schedule of Object.values(this.windowSchedules)) {
        if (!schedule || !Array.isArray(schedule.pendingSignals) || !schedule.pendingSignals.length) continue;
        schedule.signalEvents = Array.isArray(schedule.signalEvents) ? schedule.signalEvents : [];
        const pendingSignals = schedule.pendingSignals.splice(0);
        for (const signal of pendingSignals) {
          this.recordSignalOutcome(
            schedule,
            signal,
            'STRATEGY_VERSION_CHANGED',
            'The pending signal was canceled during strategy activation so it cannot trade under outdated entry rules.',
          );
        }
      }
    }
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      ledgerReset: this.ledgerReset,
      accounts: this.accounts,
      events: this.events,
      windowSchedules: this.windowSchedules,
      tradeSequence: this.tradeSequence,
      strategyVersion: STRATEGY.version,
      strategyActivatedAt: this.strategyActivatedAt,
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

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      const activationMinute = Math.floor(this.strategyActivatedAt / ONE_MINUTE_MS) * ONE_MINUTE_MS;
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        lastProcessedCandleStart: Math.max(Number(market.start) - ONE_MINUTE_MS, activationMinute - ONE_MINUTE_MS),
        windowOpenBiasProcessed: Number(market.start) < this.strategyActivatedAt,
        signalEvents: [],
        pendingSignals: [],
        entriesOpened: 0,
        exitsClosed: 0,
        lastDecision: null,
      };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_SCHEDULES)) delete this.windowSchedules[old];
      this.dirty = true;
    }
    const schedule = this.windowSchedules[key];
    schedule.lastProcessedCandleStart = Number(schedule.lastProcessedCandleStart)
      || Number(market.start) - ONE_MINUTE_MS;
    schedule.signalEvents = Array.isArray(schedule.signalEvents) ? schedule.signalEvents : [];
    schedule.pendingSignals = Array.isArray(schedule.pendingSignals) ? schedule.pendingSignals : [];
    if (typeof schedule.windowOpenBiasProcessed !== 'boolean') {
      schedule.windowOpenBiasProcessed = Number(market.start) < this.strategyActivatedAt;
    }
    schedule.entriesOpened = Math.max(0, Number(schedule.entriesOpened) || 0);
    schedule.exitsClosed = Math.max(0, Number(schedule.exitsClosed) || 0);
    return schedule;
  }

  freshQuote(record, market, side, now) {
    const current = record?.quotes?.[side];
    return Boolean(current
      && String(current.tokenId) === String(market?.tokens?.[side])
      && current.bestAsk != null && Number.isFinite(Number(current.bestAsk))
      && current.updatedAt <= now && now - current.updatedAt <= 3_000
      && current.exchangeAt <= now && now - current.exchangeAt <= 3_000);
  }

  freshExitQuote(record, market, side, now) {
    const current = record?.quotes?.[side];
    return Boolean(current
      && String(current.tokenId) === String(market?.tokens?.[side])
      && Array.isArray(current.bids)
      && current.updatedAt <= now && now - current.updatedAt <= 3_000
      && current.exchangeAt <= now && now - current.exchangeAt <= 3_000);
  }

  recordSignalOutcome(schedule, signal, status, reason, extra = {}) {
    const outcome = {
      status,
      reason,
      at: Number(this.now()),
      signalAt: Number(signal.audit.candleEnd),
      side: signal.side,
      candleStart: Number(signal.audit.candleStart),
      entryType: signal.entryType || 'CROSSOVER',
      ...extra,
    };
    schedule.signalEvents.push({ ...signal, outcome });
    schedule.signalEvents = schedule.signalEvents.slice(-100);
    schedule.lastDecision = outcome;
    this.dirty = true;
    const source = signal.entryType === 'WINDOW_OPEN_BIAS'
      ? `window-open ${signal.side} bias`
      : `${signal.audit.signal} crossover ${signal.side}`;
    this.log(`${source}: ${reason}`);
    return outcome;
  }

  enqueueWindowOpenBias(schedule, market, now) {
    if (schedule.windowOpenBiasProcessed) return;
    schedule.windowOpenBiasProcessed = true;
    this.dirty = true;

    // A deployment partway through an already-open window must not create a
    // late opening trade. The carry-forward entry starts with the next window.
    if (Number(market.start) < this.strategyActivatedAt) return;

    const rows = calculateEmaCrossovers(this.feed.candles, {
      fastPeriod: FAST_PERIOD,
      slowPeriod: SLOW_PERIOD,
    });
    const openingRow = [...rows].reverse().find(row => {
      const closeAt = Number(row.end || Number(row.start) + ONE_MINUTE_MS);
      return closeAt <= Number(market.start)
        && row.emaFast != null && row.emaSlow != null;
    });
    const openingCandleEnd = openingRow
      ? Number(openingRow.end || Number(openingRow.start) + ONE_MINUTE_MS)
      : null;
    if (!openingRow || Number(market.start) - openingCandleEnd > ONE_MINUTE_MS) {
      schedule.openBiasStatus = openingRow ? 'STALE_CLOSED_CANDLE_BIAS' : 'NO_CLOSED_CANDLE_BIAS';
      if (now < Number(market.start) + MAX_SIGNAL_AGE_MS && this.feed.historyStatus !== 'READY') {
        schedule.windowOpenBiasProcessed = false;
      }
      return;
    }

    const side = openingRow.emaFast > openingRow.emaSlow
      ? 'UP'
      : openingRow.emaFast < openingRow.emaSlow ? 'DOWN' : null;
    if (!side) {
      schedule.openBiasStatus = 'NEUTRAL';
      return;
    }

    const direction = side === 'UP' ? 'BUY' : 'SELL';
    const audit = auditForSignal({
      ...openingRow,
      signal: direction,
      signalSide: side,
    }, now);
    audit.trigger = 'WINDOW_OPEN_ACTIVE_BIAS';
    audit.biasAtOpen = side;
    audit.windowStart = Number(market.start);

    const signal = {
      id: `${market.start}-window-open-${side}`,
      side,
      entryType: 'WINDOW_OPEN_BIAS',
      initialEntryCandidate: true,
      audit,
      createdAt: now,
      expiresAt: Number(market.end),
    };
    signal.audit.signalTriggerMaxAsk = SIGNAL_TRIGGER_MAX_ASK;
    signal.audit.entrySide = side === 'UP' ? 'DOWN' : 'UP';
    schedule.pendingSignals.push(signal);
    schedule.signalEvents.push({
      ...signal,
      outcome: {
        status: 'SIGNAL_DETECTED',
        reason: `The 15-minute window opened with active ${side} bias from the latest closed Binance candle.`,
        at: now,
      },
    });
    schedule.signalEvents = schedule.signalEvents.slice(-100);
    schedule.lastDecision = {
      status: 'SIGNAL_DETECTED',
      reason: `Window opened with active ${side} 9/21 EMA bias.`,
      at: now,
      signalAt: Number(openingRow.end || Number(openingRow.start) + ONE_MINUTE_MS),
      side,
      entryType: 'WINDOW_OPEN_BIAS',
    };
    schedule.openBiasStatus = side;

    // A crossover closing exactly at the window boundary is represented by
    // this single opening entry rather than being duplicated as a second buy.
    if (openingCandleEnd === Number(market.start)) {
      schedule.lastProcessedCandleStart = Math.max(
        Number(schedule.lastProcessedCandleStart),
        Number(openingRow.start),
      );
    }
    this.log(`15-minute window opened with active ${side} 9/21 EMA bias from the latest closed candle.`);
  }

  enqueueCrossovers(schedule, market, now) {
    const indicatorRows = calculateEmaCrossovers(this.feed.candles, {
      fastPeriod: FAST_PERIOD,
      slowPeriod: SLOW_PERIOD,
    });
    for (const row of indicatorRows) {
      if (Number(row.start) <= Number(schedule.lastProcessedCandleStart)) continue;
      if (Number(row.end || row.start + ONE_MINUTE_MS) > now) continue;
      schedule.lastProcessedCandleStart = Number(row.start);
      this.dirty = true;

      const signalAt = Number(row.signalAt || row.end || row.start + ONE_MINUTE_MS);
      if (!row.signal || signalAt < Number(market.start) || signalAt >= Number(market.end)) continue;
      const audit = auditForSignal(row, now);
      const signal = {
        id: `${market.start}-${row.start}-${row.signal}`,
        side: row.signalSide,
        entryType: 'CROSSOVER',
        initialEntryCandidate: schedule.entriesOpened === 0
          && now < Math.min(Number(market.end), signalAt + MAX_SIGNAL_AGE_MS),
        audit,
        createdAt: now,
        expiresAt: schedule.entriesOpened === 0
          && now < Math.min(Number(market.end), signalAt + MAX_SIGNAL_AGE_MS)
          ? Number(market.end)
          : Math.min(Number(market.end), signalAt + MAX_SIGNAL_AGE_MS),
      };
      const supersededInitialSignals = schedule.pendingSignals.filter(pending =>
        pending.initialEntryCandidate === true && pending.side !== signal.side);
      if (supersededInitialSignals.length) {
        schedule.pendingSignals = schedule.pendingSignals.filter(pending =>
          !supersededInitialSignals.includes(pending));
        for (const pending of supersededInitialSignals) {
          this.recordSignalOutcome(
            schedule,
            pending,
            'INITIAL_ENTRY_SIGNAL_SUPERSEDED',
            `The pending first-entry ${pending.side} signal was superseded by a ${signal.audit.signal} crossover before the $0.35 entry condition was met.`,
          );
        }
      }
      signal.audit.signalTriggerMaxAsk = SIGNAL_TRIGGER_MAX_ASK;
      signal.audit.entrySide = row.signalSide === 'UP' ? 'DOWN' : 'UP';
      schedule.pendingSignals.push(signal);
      schedule.signalEvents.push({
        id: signal.id,
        side: signal.side,
        entryType: signal.entryType,
        audit,
        outcome: { status: 'SIGNAL_DETECTED', reason: `${row.signal} 9/21 EMA crossover on a closed Binance 1-minute candle.`, at: now },
      });
      schedule.signalEvents = schedule.signalEvents.slice(-100);
      schedule.lastDecision = {
        status: 'SIGNAL_DETECTED',
        reason: `${row.signal} 9/21 EMA crossover on a closed Binance 1-minute candle.`,
        at: now,
        signalAt,
        side: signal.side,
        entryType: signal.entryType,
      };
      this.log(`${row.signal} 9/21 EMA crossover on Binance 1m candle; Polymarket side ${signal.side} is eligible.`);
    }
  }

  processPendingSignals(record, market, schedule, now) {
    for (let index = 0; index < schedule.pendingSignals.length;) {
      const signal = schedule.pendingSignals[index];
      if (now >= Number(signal.expiresAt)) {
        schedule.pendingSignals.splice(index, 1);
        this.recordSignalOutcome(schedule, signal, 'STALE_SIGNAL_SKIPPED',
          signal.initialEntryCandidate
            ? 'The signaled-side ask never reached $0.35 or a full 300-share opposite-side buy was unavailable before the 15-minute window closed.'
            : 'The signaled-side ask did not reach $0.35 or a full 300-share opposite-side buy was unavailable within 30 seconds of the closed-candle crossover.');
        continue;
      }
      const result = this.executeSignal(record, market, schedule, signal, now);
      if (result.waiting) {
        if (result.deferToNextSignal) {
          index += 1;
          continue;
        }
        break;
      }
      schedule.pendingSignals.splice(index, 1);
      this.recordSignalOutcome(schedule, signal, result.status, result.reason, result.details);
    }
  }

  markInitialEntryWaiting(schedule, signal, now, reason = null) {
    const outcome = {
      status: 'WAITING_FOR_ENTRY_PRICE',
      reason: reason || (signal.initialEntryCandidate
        ? 'Waiting for a fresh signaled-side ask at or below $0.35 and full opposite-side depth for 300 shares; the opening signal stays pending through the window.'
        : 'Waiting for a fresh signaled-side ask at or below $0.35 and full opposite-side depth for 300 shares; this crossover expires after 30 seconds.'),
      at: Number(now),
      signalAt: Number(signal.audit.candleEnd),
      side: signal.side,
      entryType: signal.entryType,
    };
    const signalEvent = [...schedule.signalEvents].reverse()
      .find(event => event.id === signal.id);
    if (signalEvent) signalEvent.outcome = outcome;
    schedule.lastDecision = outcome;
    this.dirty = true;
  }

  executeSignal(record, market, schedule, signal, now) {
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      return { status: 'MARKET_NOT_ACCEPTING', reason: 'The 15-minute market is not accepting orders.' };
    }

    const account = this.accounts[TIMEFRAME];
    const isInitialEntry = signal.initialEntryCandidate === true && schedule.entriesOpened === 0;
    const signalSide = signal.side;
    const entrySide = signalSide === 'UP' ? 'DOWN' : 'UP';
    if (!this.freshQuote(record, market, signalSide, now)) {
      this.markInitialEntryWaiting(schedule, signal, now);
      return { waiting: true, deferToNextSignal: isInitialEntry };
    }
    const signalQuote = record.quotes[signalSide];
    const signalAsk = Number(signalQuote.bestAsk);
    if (!Number.isFinite(signalAsk) || signalAsk > SIGNAL_TRIGGER_MAX_ASK + EPS) {
      this.markInitialEntryWaiting(schedule, signal, now);
      return { waiting: true, deferToNextSignal: isInitialEntry };
    }
    signal.audit.signalTriggerMaxAsk = SIGNAL_TRIGGER_MAX_ASK;
    signal.audit.triggerAsk = signalAsk;
    signal.audit.triggerSide = signalSide;
    signal.audit.entrySide = entrySide;
    if (!this.freshQuote(record, market, entrySide, now)) {
      this.markInitialEntryWaiting(schedule, signal, now);
      return { waiting: true, deferToNextSignal: isInitialEntry };
    }
    const quoteNow = record.quotes[entrySide];
    if (!Number.isFinite(Number(quoteNow.bestAsk))
      || Number(quoteNow.bestAsk) > MAX_OPPOSITE_ENTRY_ASK + EPS) {
      const reason = `${entrySide} ask is ${Number.isFinite(Number(quoteNow.bestAsk))
        ? `$${Number(quoteNow.bestAsk).toFixed(4)}` : 'unavailable'}; keep waiting until it is at or below $${MAX_OPPOSITE_ENTRY_ASK.toFixed(2)}.`;
      this.markInitialEntryWaiting(
        schedule,
        signal,
        now,
        reason,
      );
      return { waiting: true, reason, deferToNextSignal: isInitialEntry };
    }
    const buyPlan = buildFixedShareBuyPlan(
      quoteNow,
      market,
      account.cash,
      TARGET_SHARES,
      MAX_OPPOSITE_ENTRY_ASK,
    );
    if (!buyPlan) {
      const reason = `A full 300-share ${entrySide} buy is not available at or below $${MAX_OPPOSITE_ENTRY_ASK.toFixed(2)} with current cash and fees; wait for eligible depth.`;
      this.markInitialEntryWaiting(
        schedule,
        signal,
        now,
        reason,
      );
      return { waiting: true, reason, deferToNextSignal: isInitialEntry };
    }

    const position = {
      id: `ema15m-${market.start}-${signal.side}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      timeframe: TIMEFRAME,
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[entrySide],
      side: entrySide,
      signalSide,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      status: 'OPEN',
      requestedShares: TARGET_SHARES,
      shares: buyPlan.shares,
      initialShares: buyPlan.shares,
      entrySide,
      signalAsk,
      cost: buyPlan.cost,
      initialCost: buyPlan.cost,
      totalCost: buyPlan.totalCost,
      entryPrice: buyPlan.entryPrice,
      feeRate: buyPlan.feeRate,
      feeExponent: buyPlan.feeExponent,
      entryFees: buyPlan.fees,
      exitFees: 0,
      fees: buyPlan.fees,
      proceeds: 0,
      payout: 0,
      fills: buyPlan.fills,
      openedAt: now,
      entryMaxPrice: MAX_OPPOSITE_ENTRY_ASK,
      stopLossBid: STOP_LOSS_BID,
      stopLossActive: true,
      stopLossState: 'ARMED',
      stopLossTriggeredAt: null,
      stopLossTriggerBid: null,
      mark: null,
      signalAt: Number(signal.audit.candleEnd),
      signalCandle: structuredClone(signal.audit),
      entryModel: 'Closed 1-minute 9/21 EMA crossover',
      entryReason: `${isInitialEntry ? 'First entry in the 15-minute window' : signal.entryType === 'WINDOW_OPEN_BIAS' ? `Window-open active ${signalSide} EMA bias` : `${signal.audit.signal} ${signalSide} crossover`}; ${signalSide} ask $${signalAsk.toFixed(4)} triggered the $0.35 threshold; bought ${entrySide} at or below the $0.70 cap, average $${buyPlan.entryPrice.toFixed(4)} including $${buyPlan.fees.toFixed(4)} entry fees.`,
    };

    account.cash = Number((account.cash - buyPlan.totalCost).toFixed(5));
    position.mark = this.mark(position, quoteNow, now);
    account.positions.unshift(position);
    schedule.entriesOpened += 1;
    this.dirty = true;
    const oppositePositions = account.positions
      .filter(openPosition => Number(openPosition.windowStart) === Number(market.start)
        && openPosition.status === 'OPEN' && openPosition.side !== entrySide)
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt));
    const exitResults = this.closeOppositePositionsAfterEntry(
      record, market, schedule, signal, oppositePositions, account, now,
    );
    return {
      status: 'TRADED',
      reason: `${isInitialEntry ? 'Entered on the first eligible signal in the 15-minute window' : signal.entryType === 'WINDOW_OPEN_BIAS' ? 'Entered on the active EMA bias after the entry pause' : 'Bought after the confirmed 9/21 EMA crossover'}: ${signalSide} ask $${signalAsk.toFixed(4)} met the $0.35 trigger; bought all ${buyPlan.shares} ${entrySide} shares at or below $${MAX_OPPOSITE_ENTRY_ASK.toFixed(2)}.${exitResults.held.length ? ` Retained ${exitResults.held.length} position${exitResults.held.length === 1 ? '' : 's'} opposite to the new ${entrySide} entry because full fresh bid depth was unavailable.` : ''}`,
      details: {
        positionId: position.id,
        signalSide,
        signalAsk,
        entrySide,
        entryPriceCap: MAX_OPPOSITE_ENTRY_ASK,
        shares: buyPlan.shares,
        averageEntryPrice: buyPlan.entryPrice,
        fees: buyPlan.fees,
        totalCost: buyPlan.totalCost,
        closedOppositePositions: exitResults.closed,
        retainedOppositePositions: exitResults.held.map(item => ({
          positionId: item.position.id,
          side: item.position.side,
          estimatedNetPnl: item.netPnl,
          status: item.status,
        })),
      },
    };
  }

  closeOppositePositionsAfterEntry(record, market, schedule, signal, positions, account, now) {
    const quote = positions.length ? record.quotes[positions[0].side] : null;
    const fresh = positions.length && this.freshExitQuote(record, market, positions[0].side, now);
    const availableBids = fresh
      ? (quote.bids || []).map(level => ({ price: Number(level.price), size: Number(level.size) }))
      : [];
    const closed = [];
    const held = [];

    for (const position of positions) {
      if (!fresh) {
        held.push({ position, status: 'EXIT_QUOTE_STALE', netPnl: null });
        continue;
      }
      const plan = buildFullShareSellPlan({ bids: availableBids }, market, Number(position.shares));
      if (!plan) {
        held.push({ position, status: 'FULL_DEPTH_UNAVAILABLE', netPnl: null });
        continue;
      }
      const netPnl = Number((plan.netProceeds + Number(position.proceeds || 0)
        - Number(position.cost || 0)
        - Number(position.entryFees ?? position.fees ?? 0)).toFixed(5));
      this.closeForCrossoverAfterEntry(position, signal, plan, account, schedule, now);
      this.consumeBidDepth(availableBids, plan.fills);
      closed.push({ positionId: position.id, netPnl });
    }

    return { closed, held };
  }

  consumeBidDepth(bookLevels, fills) {
    for (const fill of fills) {
      const level = bookLevels.find(item => Math.abs(Number(item.price) - Number(fill.price)) <= EPS);
      if (level) level.size = Math.max(0, Number(level.size) - Number(fill.shares));
    }
  }

  closeForCrossoverAfterEntry(position, signal, plan, account, schedule, now) {
    const netPnl = Number((plan.netProceeds + Number(position.proceeds || 0)
      - Number(position.cost || 0)
      - Number(position.entryFees ?? position.fees ?? 0)).toFixed(5));
    position.exitFees = Number((Number(position.exitFees || 0) + plan.fees).toFixed(5));
    position.fees = Number((Number(position.entryFees || 0) + position.exitFees).toFixed(5));
    position.proceeds = Number((Number(position.proceeds || 0) + plan.netProceeds).toFixed(5));
    position.pnl = netPnl;
    position.payout = position.proceeds;
    position.closedAt = now;
    position.exitPrice = plan.averagePrice;
    position.exitReason = 'FULL_DEPTH_EMA_CROSSOVER_AFTER_ENTRY';
    position.exitSignal = structuredClone(signal.audit);
    position.exitFills = plan.fills;
    position.shares = position.initialShares;
    position.status = 'CLOSED_CROSSOVER_AFTER_ENTRY';
    position.mark = null;
    account.cash = Number((account.cash + plan.netProceeds).toFixed(5));
    account.positions = account.positions.filter(item => item.id !== position.id);
    account.history.unshift(position);
    schedule.exitsClosed += 1;
    this.dirty = true;
    const pnlText = netPnl < 0
      ? `-$${Math.abs(netPnl).toFixed(2)}`
      : `+$${netPnl.toFixed(2)}`;
    this.log(`Closed ${position.side} after the new opposite-to-signal crossover entry filled; realized P&L ${pnlText}; full ${plan.sold}-share bid depth was available.`);
  }

  processStopLosses(record, market, schedule, now) {
    let pendingStop = false;
    const account = this.accounts[TIMEFRAME];
    const openPositions = account.positions.filter(position =>
      Number(position.windowStart) === Number(market.start)
      && position.status === 'OPEN');

    for (const position of openPositions) {
      const quote = record.quotes[position.side];
      const hasFreshBook = this.freshExitQuote(record, market, position.side, now);
      if (!position.stopLossTriggeredAt) {
        if (!hasFreshBook || quote.bestBid == null || !Number.isFinite(Number(quote.bestBid))
          || Number(quote.bestBid) > STOP_LOSS_BID + EPS) continue;
        position.stopLossTriggeredAt = now;
        position.stopLossTriggerBid = Number(quote.bestBid);
        position.stopLossState = 'TRIGGERED';
        this.dirty = true;
        this.log(`${position.side} stop triggered at best bid $${Number(quote.bestBid).toFixed(4)} (threshold $${STOP_LOSS_BID.toFixed(2)}).`);
      }

      if (!hasFreshBook) {
        pendingStop = true;
        if (position.stopLossState !== 'WAITING_FOR_FRESH_BOOK') {
          position.stopLossState = 'WAITING_FOR_FRESH_BOOK';
          this.dirty = true;
        }
        continue;
      }

      const plan = buildFullShareSellPlan(
        { bids: quote.bids || [] },
        market,
        Number(position.shares),
      );
      if (!plan) {
        pendingStop = true;
        if (position.stopLossState !== 'WAITING_FOR_FULL_DEPTH') {
          position.stopLossState = 'WAITING_FOR_FULL_DEPTH';
          this.dirty = true;
          this.log(`${position.side} stop is pending; full bid depth for ${position.shares} shares is not available.`);
        }
        continue;
      }

      this.closeForStopLoss(position, plan, account, schedule, now);
    }

    return pendingStop;
  }

  closeForStopLoss(position, plan, account, schedule, now) {
    position.exitFees = Number((Number(position.exitFees || 0) + plan.fees).toFixed(5));
    position.fees = Number((Number(position.entryFees || 0) + position.exitFees).toFixed(5));
    position.proceeds = Number((Number(position.proceeds || 0) + plan.netProceeds).toFixed(5));
    position.pnl = Number((position.proceeds - Number(position.cost || 0)
      - Number(position.entryFees || 0)).toFixed(5));
    position.payout = position.proceeds;
    position.closedAt = now;
    position.exitPrice = plan.averagePrice;
    position.exitReason = 'STOP_LOSS_BID_AT_OR_BELOW_0_30';
    position.exitFills = plan.fills;
    position.stopLossState = 'FILLED';
    position.status = 'STOPPED';
    position.shares = position.initialShares;
    position.mark = null;
    account.cash = Number((account.cash + plan.netProceeds).toFixed(5));
    account.positions = account.positions.filter(item => item.id !== position.id);
    account.history.unshift(position);
    schedule.exitsClosed += 1;
    this.dirty = true;
    const pnlText = position.pnl < 0
      ? `-$${Math.abs(position.pnl).toFixed(2)}`
      : `+$${position.pnl.toFixed(2)}`;
    this.log(`${position.side} stop filled at average $${plan.averagePrice.toFixed(4)}; realized P&L ${pnlText}.`);
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== TIMEFRAME || !record || !market) return;
    const schedule = this.scheduleFor(market);
    if (now < Number(market.start) || now >= Number(market.end)) {
      if (schedule.pendingSignals.length) {
        const expired = schedule.pendingSignals.splice(0);
        for (const signal of expired) {
          this.recordSignalOutcome(schedule, signal, 'WINDOW_CLOSED',
            signal.initialEntryCandidate
        ? 'The 15-minute market closed before the signal-side ask reached $0.35 or a full opposite-side 300-share buy was available.'
              : 'The 15-minute market closed before a full-size paper execution was available.');
        }
      }
      record.status = now < Number(market.start) ? 'Waiting for the 15-minute window' : 'Window ended; waiting for resolution';
      return;
    }
    if (this.processStopLosses(record, market, schedule, now)) {
      record.status = `Stop triggered at or below $${STOP_LOSS_BID.toFixed(2)}; waiting for a fresh book with full sell depth.`;
      return;
    }
    this.enqueueWindowOpenBias(schedule, market, now);
    this.enqueueCrossovers(schedule, market, now);
    const entriesOpenAt = Number(market.start) + ENTRY_DELAY_MS;
    if (now < entriesOpenAt) {
      const reason = 'Entry pause: no trades during the first 2 minutes of this window; normal trading starts at 2:00.';
      if (schedule.lastDecision?.status !== 'ENTRY_DELAY') {
        schedule.lastDecision = {
          status: 'ENTRY_DELAY',
          reason,
          at: now,
          entryEligibleAt: entriesOpenAt,
          secondsRemaining: Math.ceil((entriesOpenAt - now) / 1000),
        };
        this.dirty = true;
      }
      record.status = reason;
      return;
    }
    this.processPendingSignals(record, market, schedule, now);
    if (schedule.lastDecision) record.status = schedule.lastDecision.reason;
    else {
      const latest = calculateEmaCrossovers(this.feed.candles).filter(row => row.emaFast != null && row.emaSlow != null).at(-1);
      record.status = latest
        ? `Waiting for the next closed 1-minute 9/21 EMA crossover; current bias ${latest.emaFast > latest.emaSlow ? 'UP' : latest.emaFast < latest.emaSlow ? 'DOWN' : 'NEUTRAL'}.`
        : `Waiting for ${SLOW_PERIOD} completed Binance 1-minute candles to initialize the EMA.`;
    }
  }

  indicatorSnapshot(now = Number(this.now())) {
    const rows = calculateEmaCrossovers(this.feed.candles);
    const latest = [...rows].reverse().find(row => row.emaFast != null && row.emaSlow != null) || null;
    const recentSignals = rows.filter(row => row.signal).slice(-50);
    return {
      source: 'BINANCE_SPOT_1M',
      interval: '1m',
      status: this.feed.historyStatus === 'READY' ? this.feed.status : this.feed.historyStatus,
      historyStatus: this.feed.historyStatus,
      streamStatus: this.feed.status,
      historyCandles: this.feed.candles.length,
      historyUpdatedAt: this.feed.lastMessageAt,
      lastCandleAt: rows.at(-1)?.end || null,
      fastPeriod: FAST_PERIOD,
      slowPeriod: SLOW_PERIOD,
      fastLabel: `EMA ${FAST_PERIOD}`,
      slowLabel: `EMA ${SLOW_PERIOD}`,
      emaFast: latest?.emaFast ?? null,
      emaSlow: latest?.emaSlow ?? null,
      bias: latest ? latest.emaFast > latest.emaSlow ? 'UP' : latest.emaFast < latest.emaSlow ? 'DOWN' : 'NEUTRAL' : null,
      currentCandle: this.feed.currentCandle ? { ...this.feed.currentCandle } : null,
      candles: rows.slice(-120).map(row => ({
        start: row.start,
        end: row.end || row.start + ONE_MINUTE_MS,
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        volume: row.volume ?? null,
        emaFast: row.emaFast,
        emaSlow: row.emaSlow,
        signal: row.signal,
        signalSide: row.signalSide,
        signalAt: row.signalAt,
      })),
      signals: recentSignals.map(row => ({
        at: row.signalAt,
        candleStart: row.start,
        signal: row.signal,
        side: row.signalSide,
        emaFast: row.emaFast,
        emaSlow: row.emaSlow,
      })),
      latestSignal: recentSignals.length ? {
        at: recentSignals.at(-1).signalAt,
        signal: recentSignals.at(-1).signal,
        side: recentSignals.at(-1).signalSide,
      } : null,
      tickAgeMs: this.feed.lastMessageAt == null ? null : Math.max(0, now - this.feed.lastMessageAt),
      error: this.feed.error || this.feedStartError,
    };
  }

  snapshot() {
    const state = super.snapshot();
    const now = Number(this.now());
    const record = this.records[TIMEFRAME];
    const market = record?.market;
    const schedule = market ? this.windowSchedules[String(market.start)] || null : null;
    const indicator = this.indicatorSnapshot(now);
    const account = state.accounts[TIMEFRAME];
    const quotes = Object.fromEntries(SIDES.map(side => {
      const value = record?.quotes?.[side];
      return [side, value ? {
        bestBid: value.bestBid,
        bestAsk: value.bestAsk,
        updatedAt: value.updatedAt,
        exchangeAt: value.exchangeAt,
      } : null];
    }));
    const currentWindow = {
      title: market?.title || 'Finding current BTC 15-minute market',
      marketId: market?.id || null,
      slug: market?.slug || null,
      start: market?.start ?? null,
      end: market?.end ?? null,
      secondsElapsed: market ? Math.max(0, Math.floor((now - market.start) / 1000)) : null,
      secondsRemaining: market ? Math.max(0, Math.ceil((market.end - now) / 1000)) : null,
      entryDelaySeconds: ENTRY_DELAY_MS / 1000,
      entryDelayRemainingSeconds: market
        ? Math.max(0, Math.ceil((Number(market.start) + ENTRY_DELAY_MS - now) / 1000))
        : null,
      entriesAllowed: market ? now >= Number(market.start) + ENTRY_DELAY_MS : false,
      oppositeEntryPriceCap: MAX_OPPOSITE_ENTRY_ASK,
      status: record?.status || 'Discovering the current 15-minute market',
      quotes,
      entriesOpened: schedule?.entriesOpened || 0,
      exitsClosed: schedule?.exitsClosed || 0,
      pendingSignals: schedule?.pendingSignals?.length || 0,
      windowOpenBiasProcessed: Boolean(schedule?.windowOpenBiasProcessed),
      openBiasStatus: schedule?.openBiasStatus || null,
      lastSignal: schedule?.signalEvents?.at(-1) || null,
      signalEvents: (schedule?.signalEvents || []).slice(-30),
      decision: schedule?.lastDecision || null,
      marketAcceptingOrders: market?.raw?.acceptingOrders !== false && market?.raw?.closed !== true,
    };

    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      indicator,
      currentWindow,
      account,
      accounts: { [TIMEFRAME]: account },
      historyResetRequestId: this.historyResetRequestId,
      ledgerReset: this.ledgerReset,
      feed: {
        source: indicator.source,
        startError: this.feedStartError,
        indicator: {
          source: indicator.source,
          status: indicator.status,
          historyStatus: indicator.historyStatus,
          historyCandles: indicator.historyCandles,
          historyUpdatedAt: indicator.historyUpdatedAt,
          lastCandleAt: indicator.lastCandleAt,
          fastPeriod: FAST_PERIOD,
          slowPeriod: SLOW_PERIOD,
          latestPrice: this.feed.candles.at(-1)?.close ?? null,
          streamError: indicator.error,
          reconnectCount: this.feed.reconnectCount,
        },
      },
    };
  }

  liveQuotesSnapshot() {
    return super.liveQuotesSnapshot(TIMEFRAME);
  }

  exportPaperHistory({ offset = 0, limit = 500 } = {}) {
    const account = this.accounts[TIMEFRAME];
    const normalizedOffset = Math.max(0, Number(offset) || 0);
    const normalizedLimit = Math.max(1, Math.min(1000, Number(limit) || 500));
    return {
      exportedAt: Number(this.now()),
      strategy: STRATEGY,
      startingCapital: STARTING_CAPITAL,
      totalClosed: account.history.length,
      offset: normalizedOffset,
      limit: normalizedLimit,
      history: account.history.slice(normalizedOffset, normalizedOffset + normalizedLimit),
      openPositions: account.positions,
      ledgerReset: this.ledgerReset,
    };
  }
}

MacdEma15mBot.STRATEGY = STRATEGY;
MacdEma15mBot.STARTING_CAPITAL = STARTING_CAPITAL;
MacdEma15mBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
MacdEma15mBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
MacdEma15mBot.PREVIOUS_STRATEGY_IDS = PREVIOUS_STRATEGY_IDS;
MacdEma15mBot.buildFixedShareBuyPlan = buildFixedShareBuyPlan;
MacdEma15mBot.buildFullShareSellPlan = buildFullShareSellPlan;
MacdEma15mBot.SIGNAL_TRIGGER_MAX_ASK = SIGNAL_TRIGGER_MAX_ASK;
MacdEma15mBot.STOP_LOSS_BID = STOP_LOSS_BID;

module.exports = MacdEma15mBot;
